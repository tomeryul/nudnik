// The morning and evening messages stay on the home screen: each one is kept word for
// word when it goes out, and /state hands back the recent ones for the note on home.
// tomer, Dec 5: "את הודעת הבוקר והודעת הערב תשמור לי בעמוד הראשי".
// Runs the function in-process against the local database:
//
//   deno run -A tests/daily_note_test.ts
// It empties nudnik.users in the local database, so it refuses any other database.
import postgres from "npm:postgres@3.4.10";

const DB = Deno.env.get("NUDNIK_DB_URL") ?? "postgres://postgres:postgres@127.0.0.1:5432/nudnik_dev";
if (!/@(127\.0\.0\.1|localhost)[:/]/.test(DB)) throw new Error("local database only");
const sql = postgres(DB, { onnotice: () => {} });

let failures = 0;
const check = (ok: boolean, msg: string, got?: unknown) => {
  console.log(ok ? "✔" : "✘", msg, ok || got === undefined ? "" : JSON.stringify(got));
  if (!ok) failures++;
};

Deno.env.set("NUDNIK_DB_URL", DB);
Deno.env.set("NUDNIK_FAKE_AI", "1"); // nothing here calls Claude
Deno.env.set("NUDNIK_ALLOW_ANY_PUSH_ENDPOINT", "1");
Deno.env.delete("ANTHROPIC_API_KEY");
const { handle, runTick } = await import("../supabase/functions/nudnik/app.ts");
const { db } = await import("../supabase/functions/nudnik/db.ts");
const { localDateTimeStr } = await import("../supabase/functions/nudnik/time.ts");

const tz = "Asia/Jerusalem";
const KEY = "nd-test-daily-" + "x".repeat(40);
const OTHER = "nd-test-daily-other-" + "y".repeat(40);
async function api(path: string, method = "GET", body?: unknown, key = KEY) {
  const res = await handle(new Request(`http://local/functions/v1/nudnik${path}`, {
    method,
    headers: { "x-nudnik-key": key, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }));
  const text = await res.text();
  return { status: res.status, data: text.trim() ? JSON.parse(text) : null };
}
const minutes = (n: number) => new Date(Date.now() + n * 60_000);
const daily = async (key = KEY) => (await api("/state", "GET", undefined, key)).data.daily as any[];
const tick = async () => await runTick(db()) as any;

// A fake push service: notes the topic of each notification that reaches the phone.
const topics: string[] = [];
const push = Deno.serve({ port: 0, hostname: "127.0.0.1", onListen() {} }, async (req) => {
  await req.arrayBuffer();
  topics.push(req.headers.get("topic") ?? "");
  return new Response(null, { status: 201 });
});

await sql`delete from nudnik.users`;
const [signupBefore] = await sql`select value from nudnik.config where key = 'signup_mode'`;
await sql`insert into nudnik.config (key, value) values ('signup_mode', 'open') on conflict (key) do update set value = 'open'`;

const s = await api("/session", "POST", { tz });
check(s.status === 200, "the account is made", s.data);
// Both daily messages are due right now (from this minute, for three hours).
const nowHm = localDateTimeStr(new Date(), tz).slice(11, 16);
await api("/settings", "PUT", {
  settings: {
    quiet: { enabled: false }, summary: { enabled: true, at: nowHm }, wrap: { enabled: true, at: nowHm },
    heads_up: { enabled: false }, shabbat: { enabled: false },
    plan: { enabled: false }, // the morning plan has its own test (day_plan_test)
  },
});
const sub = await api("/push/subscribe", "POST", {
  subscription: {
    endpoint: `http://127.0.0.1:${push.addr.port}/push/fake`,
    // The user agent's key and secret from RFC 8291's example, so the message can be encrypted for it.
    keys: {
      p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
      auth: "BTBZMqHH6r4Tts7J_aSIgg",
    },
  },
});
check(sub.status === 200, "a phone gets notifications", sub.data);

await api("/reminders", "POST", {
  items: [
    { title: "להתקשר לאינסטלטור", due_at: minutes(-30).toISOString() },
    { title: "לקנות מתנה לדקל" },
  ],
});

check((await daily()).length === 0, "before anything went out, /state has no daily messages", await daily());

// 1. The tick sends the morning and the evening message, and keeps both.
let t = await tick();
check(t.summaries === 1 && t.wraps === 1, "the tick sends the morning and the evening message", t);
let list = await daily();
const morning = list.find((d) => d.kind === "summary");
const evening = list.find((d) => d.kind === "wrap");
check(list.length === 2 && list[0].kind === "summary", "/state hands back both, the morning first", list);
check(morning?.title === "☀️ בוקר טוב" && morning.body.includes("להתקשר לאינסטלטור") && morning.body.includes("לקנות מתנה לדקל"),
  "the morning one, word for word: today's notes and the ones with no time", morning);
check(morning?.url === "./?plan=1", "…with where its notification leads (planning the notes with no time)", morning?.url);
check(evening?.title === "🌙 סוגרים את היום" && evening.body.startsWith("נשאר פתק אחד פתוח מהיום: להתקשר לאינסטלטור."),
  "the evening one, word for word", evening);
check(evening?.url === "./?wrap=1", "…leading to closing the day", evening?.url);
check(!Number.isNaN(Date.parse(morning?.sent_at)) && Math.abs(Date.parse(morning.sent_at) - Date.now()) < 60_000,
  "each says when it was sent", morning?.sent_at);
const dailyTopics = () => topics.filter((x) => x === "summary" || x === "wrap").sort().join();
for (let i = 0; i < 40 && dailyTopics() !== "summary,wrap"; i++) await new Promise((r) => setTimeout(r, 50));
check(dailyTopics() === "summary,wrap", "and both went to the phone as notifications", topics);

// 2. Another tick the same day sends nothing new and keeps the same two.
t = await tick();
check(t.summaries === 0 && t.wraps === 0, "once a day: the next tick sends none", t);
check((await daily()).length === 2, "…and the two are still there", await daily());

// 3. The next day's message replaces the old one (one of each kind is kept).
await sql`update nudnik.users set summary_sent_on = null`;
await api("/reminders", "POST", { items: [{ title: "לאסוף את החבילה", due_at: minutes(-10).toISOString() }] });
t = await tick();
const [{ n }] = await sql`select count(*)::int as n from nudnik.daily_messages`;
const again = (await daily()).find((d) => d.kind === "summary");
check(t.summaries === 1 && n === 2, "a new morning message replaces the last one, not added beside it", { t, n });
check(again?.body.includes("לאסוף את החבילה"), "…and the note says the new one", again?.body);

// 4. A notification that doesn't arrive still leaves the note.
await sql`update nudnik.push_subscriptions set endpoint = 'http://127.0.0.1:9/push/dead'`;
await sql`update nudnik.users set wrap_sent_on = null`;
await sql`update nudnik.daily_messages set body = 'old' where kind = 'wrap'`;
t = await tick();
const kept = (await daily()).find((d) => d.kind === "wrap");
check(t.wraps === 1 && kept?.body.startsWith("נשארו 2 פתקים פתוחים"), "a push that fails still keeps the evening message", { t, kept });

// 5. Old ones aren't sent: the app shows today's, and yesterday evening's is enough.
await sql`update nudnik.daily_messages set sent_at = now() - interval '40 hours' where kind = 'summary'`;
list = await daily();
check(list.length === 1 && list[0].kind === "wrap", "a message from two days ago isn't sent to the app", list);

// 6. Off: no message, nothing kept.
await sql`delete from nudnik.daily_messages`;
await sql`update nudnik.users set summary_sent_on = null, wrap_sent_on = null`;
await api("/settings", "PUT", { settings: { summary: { enabled: false }, wrap: { enabled: false } } });
t = await tick();
check(t.summaries === 0 && t.wraps === 0 && (await daily()).length === 0, "with both turned off, nothing is sent or kept", t);

// 7. Each person sees only their own.
await api("/settings", "PUT", { settings: { summary: { enabled: true, at: nowHm } } });
await sql`update nudnik.users set summary_sent_on = null`;
await tick();
const o = await api("/session", "POST", { tz }, OTHER);
check(o.status === 200 && (await daily()).length === 1 && (await daily(OTHER)).length === 0,
  "another account doesn't see my messages", { me: await daily(), other: await daily(OTHER) });

// 8. Deleting the account deletes them.
await sql`delete from nudnik.users`;
const [{ left }] = await sql`select count(*)::int as left from nudnik.daily_messages`;
check(left === 0, "they go with the account", left);

if (signupBefore) await sql`update nudnik.config set value = ${signupBefore.value} where key = 'signup_mode'`;
else await sql`delete from nudnik.config where key = 'signup_mode'`;
await push.shutdown();
await sql.end();
await db().end();
console.log(failures ? `\n${failures} failed` : "\nall passed");
Deno.exit(failures ? 1 : 0);
