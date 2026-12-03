// The phone-call step of escalation, against the local dev server and a fake
// Twilio API: settings, the call after N ignored notifications (once per round),
// the key pressed during the call, the test call and the daily cap.
//
//   NUDNIK_TWILIO_API=http://127.0.0.1:8797 NUDNIK_TWILIO_SID=ACtest NUDNIK_TWILIO_TOKEN=secret \
//   NUDNIK_TWILIO_FROM=+15550001111 NUDNIK_PUBLIC_URL=http://127.0.0.1:8787/functions/v1/nudnik ./dev/run.sh
//   deno run -A tests/call_test.ts
import postgres from "npm:postgres@3.4.10";
import { callTwiml, normalizePhone } from "../supabase/functions/nudnik/call.ts";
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
check(normalizePhone("+1 (555) 000-1111") === "+15550001111", "international number");
check(normalizePhone("12345") === null && normalizePhone("abc") === null, "junk is refused");
check(spokenTitle("🏠 לשלם ארנונה ‼️") === "לשלם ארנונה", "emoji and marks are not read aloud", spokenTitle("🏠 לשלם ארנונה ‼️"));
const tw = callTwiml("חלב & <ביצים>", "https://x/call/answer?r=1&s=2");
check(tw.includes("חלב &amp; &lt;ביצים&gt;") && tw.includes('action="https://x/call/answer?r=1&amp;s=2"') && tw.includes("<Gather"), "TwiML is escaped and gathers a key");
const st = (after: number, enabled = true, phone: string | null = "+972501234567") =>
  ({ escalate: { enabled: true, after: 2, only_high: false, call: { enabled, phone, after } } }) as any;
check(!shouldCall({ priority: "normal", ignored_nags: 3, called_at: null }, st(4)), "no call before the threshold");
check(shouldCall({ priority: "normal", ignored_nags: 4, called_at: null }, st(4)), "call at the threshold");
check(!shouldCall({ priority: "normal", ignored_nags: 9, called_at: new Date() }, st(4)), "one call per round");
check(!shouldCall({ priority: "normal", ignored_nags: 9, called_at: null }, st(4, true, null)), "no call without a number");

// ---------------------------------------------------------------- fake Twilio
const calls: URLSearchParams[] = [];
const fake = Deno.serve({ port: 8797, hostname: "127.0.0.1", onListen() {} }, async (req) => {
  const ok = new URL(req.url).pathname === "/2010-04-01/Accounts/ACtest/Calls.json" &&
    req.headers.get("authorization") === `Basic ${btoa("ACtest:secret")}`;
  if (!ok) return Response.json({ message: "Authenticate" }, { status: 401 });
  calls.push(new URLSearchParams(await req.text()));
  return Response.json({ sid: `CA${calls.length}` }, { status: 201 });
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

await sql`delete from nudnik.users where id = encode(sha256(${KEY}::bytea), 'hex')`;
await api("/session", "POST", { tz: "Asia/Jerusalem" });
const st0 = await api("/state");
check(st0.call?.available === true && st0.call.from === "+15550001111", "the app sees calls are available", st0.call);
const saved = await api("/settings", "PUT", {
  settings: { quiet: { enabled: false }, summary: { enabled: false }, escalate: { call: { enabled: true, phone: "050-1234567", after: 3 } } },
});
check(saved.settings.escalate.call.phone === "+972501234567" && saved.settings.escalate.after === 2, "phone saved, other escalation settings kept", saved.settings.escalate);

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
check(t4.calls === 1 && calls.length === 1, "the fourth one rings the phone", t4);
const c = calls[0];
check(c?.get("To") === "+972501234567" && c.get("From") === "+15550001111", "calls the saved number from the Twilio number");
const twiml = c?.get("Twiml") ?? "";
check(twiml.includes("לשלם ארנונה") && !twiml.includes("🏠"), "reads the title, without the emoji");
const action = /action="([^"]+)"/.exec(twiml)?.[1].replaceAll("&amp;", "&") ?? "";
check(action.startsWith("http://127.0.0.1:8787/functions/v1/nudnik/call/answer?r="), "answer goes back to this function", action);
await nagNow();
await tick();
check(calls.length === 1, "no second call in the same round");

// Pressing a key during the call.
const press = async (url: string, digit: string) => {
  const res = await fetch(url, { method: "POST", body: new URLSearchParams({ Digits: digit, CallSid: "CA1" }) });
  return { status: res.status, text: await res.text() };
};
check((await press(action.replace(/s=\w+/, "s=" + "0".repeat(32)), "1")).status === 403, "a forged answer is refused");
const two = await press(action, "2");
const [after2] = await sql`select done_at, ignored_nags, called_at, next_nag_at from nudnik.reminders where id = ${rid}`;
check(/בעוד שעה/.test(two.text) && !after2.done_at && after2.ignored_nags === 0 && after2.called_at === null &&
  after2.next_nag_at > new Date(Date.now() + 55 * 60_000), "2 = an hour later, and a new round", after2);
const one = await press(action, "1");
const [after1] = await sql`select done_at from nudnik.reminders where id = ${rid}`;
check(/בוצע/.test(one.text) && after1.done_at, "1 = done");

// Test call and the daily cap.
const test = await api("/call/test", "POST", {});
check(test.ok === true && calls.at(-1)?.get("To") === "+972501234567" && !/Gather/.test(calls.at(-1)?.get("Twiml") ?? ""), "test call");
await sql`update nudnik.users set call_day = current_date, call_count = 99 where id = encode(sha256(${KEY}::bytea), 'hex')`;
const capped = await api("/call/test", "POST", {}, false);
check(capped.status === 429 && capped.error === "call_daily_limit", "daily cap");

await sql`delete from nudnik.users where id = encode(sha256(${KEY}::bytea), 'hex')`;
await sql.end();
await fake.shutdown();
console.log(failures ? `${failures} FAILED` : "all passed");
Deno.exit(failures ? 1 : 0);
