// The call step of escalation (CallMeBot rings on Telegram), against the local
// dev server and a fake CallMeBot: settings, the call after N ignored
// notifications (once per round), the test call, errors and the daily cap.
//
//   NUDNIK_CALLMEBOT_API=http://127.0.0.1:8797 ./dev/run.sh
//   deno run -A tests/call_test.ts
import postgres from "npm:postgres@3.4.10";
import { callText, normalizeCallee, normalizePhone } from "../supabase/functions/nudnik/call.ts";
import { shouldCall, spokenTitle } from "../supabase/functions/nudnik/app.ts";

const API = Deno.env.get("API") ?? "http://127.0.0.1:8787/functions/v1/nudnik";
const KEY = "calltestkey_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const sql = postgres(Deno.env.get("NUDNIK_DB_URL") ?? "postgres://postgres:postgres@127.0.0.1:5432/nudnik_dev");

let failures = 0;
const check = (ok: boolean, msg: string, extra?: unknown) => {
  console.log(ok ? "✔" : "✘", msg, ok || extra === undefined ? "" : JSON.stringify(extra));
  if (!ok) failures++;
};

// ---------------------------------------------------------------- pure parts
check(normalizePhone("050-123 4567") === "+972501234567", "Israeli mobile becomes E.164");
check(normalizePhone("00972501234567") === "+972501234567", "00 prefix");
check(normalizeCallee("tomer_y") === "@tomer_y" && normalizeCallee("@tomer_y") === "@tomer_y", "a Telegram username gets its @");
check(normalizeCallee("https://t.me/tomer_y") === "@tomer_y", "a t.me link works too");
check(normalizeCallee("050-1234567") === "+972501234567", "or a phone number");
check(normalizeCallee("@ab") === null && normalizeCallee("hello world") === null && normalizeCallee("12345") === null, "junk is refused");
check(spokenTitle("🏠 לשלם ארנונה ‼️") === "לשלם ארנונה", "emoji and marks are not read aloud", spokenTitle("🏠 לשלם ארנונה ‼️"));
check(callText("לשלם ארנונה") === "נודניק מזכיר: לשלם ארנונה." && callText("א".repeat(400)).length <= 256, "call text, within 256 characters");
const st = (after: number, enabled = true, user: string | null = "@tomer_y") =>
  ({ escalate: { enabled: true, after: 2, only_high: false, call: { enabled, user, after } } }) as any;
check(!shouldCall({ priority: "normal", ignored_nags: 3, called_at: null }, st(4)), "no call before the threshold");
check(shouldCall({ priority: "normal", ignored_nags: 4, called_at: null }, st(4)), "call at the threshold");
check(!shouldCall({ priority: "normal", ignored_nags: 9, called_at: new Date() }, st(4)), "one call per round");
check(!shouldCall({ priority: "normal", ignored_nags: 9, called_at: null }, st(4, true, null)), "no call without someone to call");

// ---------------------------------------------------------------- fake CallMeBot
const calls: URLSearchParams[] = [];
const fake = Deno.serve({ port: 8797, hostname: "127.0.0.1", onListen() {} }, (req) => {
  const u = new URL(req.url);
  if (u.pathname !== "/start.php") return new Response("not found", { status: 404 });
  calls.push(u.searchParams);
  const page = (body: string) => new Response(`<html><script>gtag("x")</script><body>${body}</body></html>`, { headers: { "content-type": "text/html" } });
  if (u.searchParams.get("user") === "@not_allowed") return page("Error: You need to authorize CallMeBot to call you.");
  return page(`Call to ${u.searchParams.get("user")} queued.`);
});

async function api(path: string, method = "GET", body?: unknown, ok = true) {
  const res = await fetch(API + path, {
    method,
    headers: { "x-nudnik-key": KEY, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  if (ok && !res.ok) throw new Error(`${path} ${res.status} ${JSON.stringify(data)}`);
  return { status: res.status, ...data };
}
const [{ value: cronSecret }] = await sql`select value from nudnik.config where key = 'cron_secret'`;
const tick = async () => await (await fetch(API + "/tick", { method: "POST", headers: { "x-cron-secret": cronSecret } })).json();

// Signup is opened for the run, so accounts other tests left behind don't keep this one out.
const [signupBefore] = await sql`select value from nudnik.config where key = 'signup_mode'`;
await sql`insert into nudnik.config (key, value) values ('signup_mode', 'open') on conflict (key) do update set value = 'open'`;
await sql`delete from nudnik.users where id = encode(sha256(${KEY}::bytea), 'hex')`;
await api("/session", "POST", { tz: "Asia/Jerusalem" });
const saved = await api("/settings", "PUT", {
  settings: { quiet: { enabled: false }, summary: { enabled: false }, escalate: { call: { enabled: true, user: "tomer_y", after: 3 } } },
});
check(saved.settings.escalate.call.user === "@tomer_y" && saved.settings.escalate.after === 2, "who to call saved, other escalation settings kept", saved.settings.escalate);

const rid = (await api("/reminders", "POST", {
  items: [{ title: "🏠 לשלם ארנונה", due_at: new Date(Date.now() - 60_000).toISOString(), nag_every_min: 10 }],
})).reminders[0].id;
const nagNow = () => sql`update nudnik.reminders set next_nag_at = now() - interval '1 second' where id = ${rid}`;
for (let i = 0; i < 3; i++) {
  await nagNow();
  await tick();
}
check(calls.length === 0, "three ignored notifications: no call yet");
await nagNow();
const t4 = await tick();
check(t4.calls === 1 && calls.length === 1, "the fourth one rings", t4);
const c = calls[0];
check(c?.get("user") === "@tomer_y" && c.get("lang") === "he-IL-Standard-A" && c.get("rpt") === "2", "calls the saved user in Hebrew, twice");
check(c?.get("text") === "נודניק מזכיר: לשלם ארנונה.", "reads the title, without the emoji", c?.get("text"));
await nagNow();
await tick();
check(calls.length === 1, "no second call in the same round");

// A snooze starts a new round.
await api(`/reminders/${rid}`, "PATCH", { snooze_min: 10 });
const [snoozed] = await sql`select ignored_nags, called_at from nudnik.reminders where id = ${rid}`;
check(snoozed.ignored_nags === 0 && snoozed.called_at === null, "a snooze resets the round", snoozed);

// Test call, an unauthorized user, and the daily cap.
const test = await api("/call/test", "POST", {});
check(test.ok === true && calls.at(-1)?.get("user") === "@tomer_y" && /ניסיון/.test(calls.at(-1)?.get("text") ?? ""), "test call");
await api("/settings", "PUT", { settings: { escalate: { call: { user: "@not_allowed" } } } });
const denied = await api("/call/test", "POST", {}, false);
check(denied.status === 502 && /CallMeBot_txtbot/.test(denied.message), "CallMeBot's error comes back with how to allow it", denied);
await sql`update nudnik.users set call_day = current_date, call_count = 99 where id = encode(sha256(${KEY}::bytea), 'hex')`;
const capped = await api("/call/test", "POST", {}, false);
check(capped.status === 429 && capped.error === "call_daily_limit", "daily cap");

await sql`delete from nudnik.users where id = encode(sha256(${KEY}::bytea), 'hex')`;
if (signupBefore) await sql`update nudnik.config set value = ${signupBefore.value} where key = 'signup_mode'`;
else await sql`delete from nudnik.config where key = 'signup_mode'`;
await sql.end();
await fake.shutdown();
console.log(failures ? `${failures} FAILED` : "all passed");
Deno.exit(failures ? 1 : 0);
