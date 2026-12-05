// The call step of escalation (CallMeBot rings on Telegram), against the local
// dev server and a fake CallMeBot: settings, the call after N ignored
// notifications, again every N minutes while still ignored, several reminders in
// one call, the budget (only calls that went out count, test calls apart, a gap
// between calls), the test call and its errors.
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
check(callText(["לשלם ארנונה", "להתקשר לאמא"]) === "נודניק מזכיר: לשלם ארנונה. וגם: להתקשר לאמא.", "two reminders in one call", callText(["לשלם ארנונה", "להתקשר לאמא"]));
check(callText(Array.from({ length: 9 }, (_, i) => `משימה ארוכה מאוד מספר ${i} עם עוד כמה מילים`)).length <= 256, "many reminders still fit in 256 characters");
const st = (after: number, enabled = true, user: string | null = "@tomer_y", every = 30) =>
  ({ escalate: { enabled: true, after: 2, only_high: false, call: { enabled, user, after, every } } }) as any;
const minAgo = (m: number) => new Date(Date.now() - m * 60_000);
check(!shouldCall({ priority: "normal", ignored_nags: 3, called_at: null }, st(4)), "no call before the threshold");
check(shouldCall({ priority: "normal", ignored_nags: 4, called_at: null }, st(4)), "call at the threshold");
check(!shouldCall({ priority: "normal", ignored_nags: 9, called_at: minAgo(10) }, st(4)), "no second call 10 minutes later");
check(shouldCall({ priority: "normal", ignored_nags: 9, called_at: minAgo(30) }, st(4)), "it rings again after 30 minutes");
check(!shouldCall({ priority: "normal", ignored_nags: 9, called_at: minAgo(300) }, st(4, true, "@tomer_y", 0)), "every = 0: one call per round");
check(!shouldCall({ priority: "normal", ignored_nags: 9, called_at: null }, st(4, true, null)), "no call without someone to call");

// ---------------------------------------------------------------- fake CallMeBot
const calls: URLSearchParams[] = [];
let busy = false; // CallMeBot answers "Too many requests" (as it did on Dec 4 2026)
const fake = Deno.serve({ port: 8797, hostname: "127.0.0.1", onListen() {} }, (req) => {
  const u = new URL(req.url);
  if (u.pathname !== "/start.php") return new Response("not found", { status: 404 });
  calls.push(u.searchParams);
  const page = (body: string) => new Response(`<html><script>gtag("x")</script><body>${body}</body></html>`, { headers: { "content-type": "text/html" } });
  if (u.searchParams.get("user") === "@not_allowed") return page("Error: You need to authorize CallMeBot to call you.");
  if (u.searchParams.get("user") === "@flood_user") {
    // What CallMeBot answered (HTTP 200) when Telegram limited its free calling account, Dec 4-5 2026.
    return page("Checking Authorization for @flood_user... Using bot: @CallMeBot_API16 Autorization OK User:@flood_user Starting Telegram Audio Call. Checking if line is busy... Script started! Script ended before Timeout. Error: FLOOD - Too many users making calls at this time");
  }
  if (u.searchParams.get("user") === "@not_authorized") {
    // What CallMeBot really answers (HTTP 200) when the person never allowed it, Dec 4 2026.
    return page("Checking Authorization for @not_authorized... Using bot: @CallMeBot_API Authorization for user @not_authorized is not received. Warning! User not authorized. Click here to authorize CallMeBot to contact you.");
  }
  if (busy) {
    return new Response("<html><body>Oops! Too many requests... You have called to the API to often. Please review your script/code/app.</body></html>",
      { status: 503, headers: { "content-type": "text/html" } });
  }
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
const UID = sql`encode(sha256(${KEY}::bytea), 'hex')`;
const saved = await api("/settings", "PUT", {
  settings: { quiet: { enabled: false }, summary: { enabled: false }, escalate: { call: { enabled: true, user: "tomer_y", after: 3 } } },
});
check(saved.settings.escalate.call.user === "@tomer_y" && saved.settings.escalate.after === 2, "who to call saved, other escalation settings kept", saved.settings.escalate);
check(saved.settings.escalate.call.every === 30, "by default a call comes again every 30 minutes", saved.settings.escalate.call);

const rid = (await api("/reminders", "POST", {
  items: [{ title: "🏠 לשלם ארנונה", due_at: new Date(Date.now() - 60_000).toISOString(), nag_every_min: 10 }],
})).reminders[0].id;
const nagNow = (id = rid) => sql`update nudnik.reminders set next_nag_at = now() - interval '1 second' where id = ${id}`;
// Two calls to the same person keep a gap (CallMeBot refuses calls too close); the test steps over it.
const gapOver = () => sql`update nudnik.users set last_call_at = now() - interval '10 minutes' where id = ${UID}`;
const lastCallAgo = (id: string, min: number) => sql`update nudnik.reminders set called_at = now() - make_interval(mins => ${min}) where id = ${id}`;
const user = async () => (await sql`select call_count, call_day, test_call_count, last_call_at, tz from nudnik.users where id = ${UID}`)[0];
const reminder = async (id = rid) => (await sql`select ignored_nags, called_at from nudnik.reminders where id = ${id}`)[0];

for (let i = 0; i < 3; i++) {
  await nagNow();
  await tick();
}
check(calls.length === 0, "three ignored notifications: no call yet");

// CallMeBot is busy on the fourth: nothing went out, so nothing is counted and the next one tries again.
busy = true;
await nagNow();
const tBusy = await tick();
busy = false;
const afterBusy = await user();
check(tBusy.calls === 0 && calls.length === 1, "CallMeBot refused the call", { tBusy, n: calls.length });
check(afterBusy.call_count === 0, "a call that didn't go out isn't counted", afterBusy);
check((await reminder()).called_at === null, "and the reminder is still waiting for its call");
await gapOver();
await nagNow();
const t4 = await tick();
check(t4.calls === 1 && calls.length === 2, "the next notification rings", t4);
const c = calls.at(-1);
check(c?.get("user") === "@tomer_y" && c.get("lang") === "he-IL-Standard-A" && c.get("rpt") === "2", "calls the saved user in Hebrew, twice");
check(c?.get("text") === "נודניק מזכיר: לשלם ארנונה.", "reads the title, without the emoji", c?.get("text"));
const u1 = await user();
const localDay = new Intl.DateTimeFormat("en-CA", { timeZone: u1.tz }).format(new Date());
check(u1.call_count === 1 && new Intl.DateTimeFormat("en-CA", { timeZone: "UTC" }).format(u1.call_day) === localDay, "one call counted, on the person's own day", u1);

await gapOver();
await nagNow();
await tick();
check(calls.length === 2, "no second call 10 minutes later");

// Still ignored half an hour after the call: it rings again.
await lastCallAgo(rid, 31);
await gapOver();
await nagNow();
const tAgain = await tick();
check(tAgain.calls === 1 && calls.length === 3, "still ignored after 30 minutes: it rings again", tAgain);

// Right after another call (a test, say), it waits instead of ringing back to back, and tries again later.
await lastCallAgo(rid, 31);
await sql`update nudnik.users set last_call_at = now() where id = ${UID}`;
await nagNow();
const tSoon = await tick();
check(tSoon.calls === 0 && calls.length === 3, "a call a moment ago: this one waits", tSoon);
const waited = await reminder();
check(waited.called_at && Date.now() - new Date(waited.called_at).getTime() > 30 * 60_000, "and its last call time stays, so the next nag rings", waited);

// Two reminders due a call at the same time: one call reads both.
const rid2 = (await api("/reminders", "POST", {
  items: [{ title: "להתקשר לאמא", due_at: new Date(Date.now() - 60_000).toISOString(), nag_every_min: 10 }],
})).reminders[0].id;
await sql`update nudnik.reminders set ignored_nags = 5 where id = ${rid2}`;
await gapOver();
await nagNow();
await nagNow(rid2);
const tBoth = await tick();
const both = calls.at(-1)?.get("text") ?? "";
check(tBoth.calls === 1 && calls.length === 4 && /לשלם ארנונה/.test(both) && /להתקשר לאמא/.test(both) && /\. וגם: /.test(both), "two reminders, one call (in either order)", { tBoth, both });
const [r1, r2] = [await reminder(), await reminder(rid2)];
check(Boolean(r1.called_at && r2.called_at), "both count as called", { r1, r2 });

// every = 0: once per round, as before.
await api("/settings", "PUT", { settings: { escalate: { call: { every: 0 } } } });
await lastCallAgo(rid, 120);
await gapOver();
await nagNow();
await tick();
check(calls.length === 4, "every = 0: no second call in the same round");
await api("/settings", "PUT", { settings: { escalate: { call: { every: 30 } } } });

// A snooze starts a new round.
await api(`/reminders/${rid}`, "PATCH", { snooze_min: 10 });
const snoozed = await reminder();
check(snoozed.ignored_nags === 0 && snoozed.called_at === null, "a snooze resets the round", snoozed);
await api(`/reminders/${rid2}`, "PATCH", { done: true });

// The daily cap counts only calls that went out; when it's full, the reminder waits for tomorrow's budget.
await sql`update nudnik.users set call_day = (now() at time zone tz)::date, call_count = 12 where id = ${UID}`;
const rid3 = (await api("/reminders", "POST", {
  items: [{ title: "לשלם חשמל", due_at: new Date(Date.now() - 60_000).toISOString(), nag_every_min: 10 }],
})).reminders[0].id;
await sql`update nudnik.reminders set ignored_nags = 5 where id = ${rid3}`;
await gapOver();
await nagNow(rid3);
const tCap = await tick();
check(tCap.calls === 0 && calls.length === 4 && (await user()).call_count === 12, "daily cap: no call, nothing more counted", tCap);
check((await reminder(rid3)).called_at === null, "the capped reminder wasn't marked as called");
const state = await api("/state");
check(state.calls?.today === 12 && state.calls?.per_day === 12 && state.calls?.tests_left === 5, "Settings sees today's calls", state.calls);

// Test calls have their own budget: a full day of real calls doesn't block them, and they don't use it.
await gapOver();
const test = await api("/call/test", "POST", {});
check(test.ok === true && calls.at(-1)?.get("user") === "@tomer_y" && /ניסיון/.test(calls.at(-1)?.get("text") ?? ""), "test call, even with the real calls used up");
check(test.calls?.tests_left === 4 && (await user()).call_count === 12, "it comes from the test budget", test.calls);
check(/queued/.test(test.answer ?? ""), "the app gets CallMeBot's own answer", test.answer);
const again = await api("/call/test", "POST", {}, false);
check(again.status === 429 && again.error === "call_wait", "a second tap right away waits (CallMeBot refuses calls too close)", again);
await gapOver();
busy = true;
const tooMany = await api("/call/test", "POST", {}, false);
busy = false;
check(tooMany.status === 503 && tooMany.error === "call_busy" && (await user()).test_call_count === 1, "CallMeBot busy: said plainly, and not counted", tooMany);
await api("/settings", "PUT", { settings: { escalate: { call: { user: "@not_allowed" } } } });
await gapOver();
const denied = await api("/call/test", "POST", {}, false);
check(denied.status === 502 && /api2\.callmebot\.com/.test(denied.message), "CallMeBot's error comes back with how to allow it", denied);
// An unauthorized user: HTTP 200 from CallMeBot, but nothing rings. It is a failure, not counted, with the link.
await api("/settings", "PUT", { settings: { escalate: { call: { user: "@not_authorized" } } } });
await gapOver();
const testsBefore = (await user()).test_call_count;
const unauth = await api("/call/test", "POST", {}, false);
check(unauth.status === 409 && unauth.error === "call_not_authorized" && /api2\.callmebot\.com\/txt\/login\.php/.test(unauth.message), "unauthorized (HTTP 200 from CallMeBot): a failure with the link", unauth);
check((await user()).test_call_count === testsBefore, "…and it isn't counted");
await sql`update nudnik.users set call_count = 0 where id = ${UID}`;
const rid4 = (await api("/reminders", "POST", {
  items: [{ title: "לשלם ביטוח", due_at: new Date(Date.now() - 60_000).toISOString(), nag_every_min: 10 }],
})).reminders[0].id;
await sql`update nudnik.reminders set ignored_nags = 5 where id = ${rid4}`;
await gapOver();
await nagNow(rid4);
const tUnauth = await tick();
check(tUnauth.calls === 0 && (await user()).call_count === 0 && (await reminder(rid4)).called_at === null, "a real call to an unauthorized user isn't counted either", { tUnauth, u: await user() });

// Authorized, but Telegram limits CallMeBot's free calling account (FLOOD, HTTP 200): busy, not counted, tried again later.
await api("/settings", "PUT", { settings: { escalate: { call: { user: "@flood_user" } } } });
await gapOver();
const testsBeforeFlood = (await user()).test_call_count;
const flood = await api("/call/test", "POST", {}, false);
check(flood.status === 503 && flood.error === "call_busy" && /עמוס/.test(flood.message), "FLOOD: said as busy, not as a missing authorization", flood);
check((await user()).test_call_count === testsBeforeFlood, "…and not counted");
await gapOver();
await nagNow(rid4);
const tFlood = await tick();
check(tFlood.calls === 0 && (await user()).call_count === 0 && (await reminder(rid4)).called_at === null, "a real call that hit FLOOD isn't counted, and tries again at the next notification", { tFlood, u: await user() });
await sql`update nudnik.users set test_call_day = (now() at time zone tz)::date, test_call_count = 5, last_call_at = null where id = ${UID}`;
const capped = await api("/call/test", "POST", {}, false);
check(capped.status === 429 && capped.error === "call_test_limit", "test calls have a daily limit of their own", capped);
const status = await api("/call/status");
check(status.calls?.tests_left === 0 && status.calls?.today === 0, "GET /call/status", status);

await sql`delete from nudnik.users where id = encode(sha256(${KEY}::bytea), 'hex')`;
if (signupBefore) await sql`update nudnik.config set value = ${signupBefore.value} where key = 'signup_mode'`;
else await sql`delete from nudnik.config where key = 'signup_mode'`;
await sql.end();
await fake.shutdown();
console.log(failures ? `${failures} FAILED` : "all passed");
Deno.exit(failures ? 1 : 0);
