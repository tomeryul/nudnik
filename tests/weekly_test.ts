// The weekly summary on Fridays: what was done this week, what keeps being put off, and
// what is maybe not needed anymore. Rules in code (weekly.ts), no Claude. Kept for the
// home screen and sent as one notification, at the hour in Settings (10:00).
// tomer, Dec 13 2026: "תקציר שבועי בימי שישי".
// Runs the rules on their own, then the function in-process against the local database:
//
//   deno run -A tests/weekly_test.ts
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
const { weeklySummary, weeklyMessage, whyText, spanText } = await import("../supabase/functions/nudnik/weekly.ts");
const { handle, sendWeeklies } = await import("../supabase/functions/nudnik/app.ts");
const { db } = await import("../supabase/functions/nudnik/db.ts");
const { zonedToUtc } = await import("../supabase/functions/nudnik/time.ts");

// ------------------------------------------------------------ the rules alone
const DAY = 86_400_000;
const NOW = new Date("2026-12-11T08:30:00Z"); // Friday 10:30 in Israel
const ago = (d: number) => new Date(NOW.getTime() - d * DAY);
let n = 0;
const open = (title: string, x: Record<string, unknown> = {}) => ({
  id: `o${++n}`, title, due_at: null, created_at: ago(3), updated_at: ago(3), postponed: 0, priority: "normal",
  repeat: false, place: null, mine: true, progress_at: null, ...x,
} as any);
const done = (title: string, d: number, x: Record<string, unknown> = {}) =>
  ({ id: `d${++n}`, title, done_at: ago(d), priority: "normal", repeat: false, ...x } as any);

const s = weeklySummary(
  [
    done("להשקות עציצים", 1, { repeat: true }), done("להשקות עציצים", 4, { repeat: true }),
    done("לשלם ארנונה", 2), done("להתקשר לבנק", 3, { priority: "high" }), done("לאסוף חבילה", 0.5),
  ],
  3,
  [
    open("לסדר את המחסן", { postponed: 3, due_at: ago(1), updated_at: ago(1) }),
    open("להחזיר את המקדחה", { due_at: ago(5) }),
    open("להזמין מונית", { due_at: ago(1) }), // late one day: nothing to say yet
    open("לתקן את המדף", { due_at: ago(20), created_at: ago(25), updated_at: ago(20) }),
    open("לברר על חוג", { created_at: ago(30), updated_at: ago(30) }),
    open("לבטל מנוי", { postponed: 6, due_at: ago(1), updated_at: ago(1) }),
    open("לחדש דרכון", { due_at: ago(20), created_at: ago(25), updated_at: ago(20), priority: "high" }),
    open("לנקות מזגן", { due_at: ago(20), created_at: ago(25), updated_at: ago(20), repeat: true }),
    open("תרגיל בפיזיותרפיה", { due_at: ago(20), created_at: ago(25), updated_at: ago(2) }),
    open("לכתוב לסבתא", { due_at: ago(20), created_at: ago(25), updated_at: ago(20), progress_at: ago(2) }),
    open("של דקל", { due_at: ago(20), created_at: ago(25), updated_at: ago(20), mine: false }),
    open("לקנות מקרר", { created_at: ago(30), updated_at: ago(30), place: "arrive:home" }),
  ],
  NOW,
);
const ids = (l: { title: string }[]) => l.map((x) => x.title).join(" | ");
check(s.done.count === 5 && s.done.last_week === 3, "done: every time counts, with last week's number", s.done);
check(s.done.titles[0] === "להתקשר לבנק" && s.done.titles.includes("להשקות עציצים ×2"),
  "done: the important one first, a repeating one once with how many times", s.done.titles);
check(s.done.titles.indexOf("להשקות עציצים ×2") === s.done.titles.length - 1, "…and the repeating ones last", s.done.titles);
check(ids(s.stale) === "לבטל מנוי | לתקן את המדף | לברר על חוג",
  "maybe not needed: put off 6 times, 20 days late and untouched, a month with no day", ids(s.stale));
check(ids(s.postponed) === "לסדר את המחסן | לחדש דרכון | לנקות מזגן | תרגיל בפיזיותרפיה | לכתוב לסבתא | של דקל",
  "keeps being put off: twice or more first, then late by days (most first)", ids(s.postponed));
check(!s.postponed.some((p) => p.title === "להזמין מונית") && !s.stale.some((p) => p.title === "להזמין מונית"),
  "a note one day late is in neither", ids(s.postponed));
check(!s.stale.some((p) => ["לחדש דרכון", "לנקות מזגן", "תרגיל בפיזיותרפיה", "לכתוב לסבתא", "של דקל"].includes(p.title)),
  "never to delete: important, repeating, touched this week, worked on this week, or the partner's", ids(s.stale));
check(!s.stale.some((p) => p.title === "לקנות מקרר") && !s.postponed.some((p) => p.title === "לקנות מקרר"),
  "a note that waits for a place isn't forgotten", ids(s.stale));
check(s.postponed.length === 6, "at most six of each", s.postponed.length);
check(s.from === ago(7).toISOString() && s.to === NOW.toISOString(), "the week is the seven days up to now", [s.from, s.to]);

check(whyText({ why: "postponed", n: 4 }) === "נדחה 4 פעמים" && whyText({ why: "postponed", n: 2 }) === "נדחה פעמיים",
  "why: put off", whyText({ why: "postponed", n: 4 }));
check(whyText({ why: "overdue", n: 20 }) === "באיחור של 3 שבועות" && whyText({ why: "forgotten", n: 30 }) === "בלי תאריך כבר חודש",
  "why: late, and with no day", [whyText({ why: "overdue", n: 20 }), whyText({ why: "forgotten", n: 30 })]);
check([1, 2, 5, 7, 14, 21, 30, 45, 100].map(spanText).join(",") === "יום,יומיים,5 ימים,שבוע,שבועיים,3 שבועות,חודש,חודשיים,3 חודשים",
  "how long, the way people say it", [1, 2, 5, 7, 14, 21, 30, 45, 100].map(spanText));

const m = weeklyMessage(s)!;
const lines = m.body.split("\n");
check(m.title === "🗓️ סיכום השבוע" && m.url === "./?week=1", "the notification's title, and it opens the list", m);
check(lines[0] === "✅ 5 פתקים נסגרו השבוע, יותר משבוע שעבר 💪: להתקשר לבנק, לאסוף חבילה ועוד 3.", "line 1: what was done", lines[0]);
check(lines[1] === "🔁 נדחה שוב ושוב: לסדר את המחסן (3 פעמים), לחדש דרכון (באיחור של 3 שבועות) ועוד 4.", "line 2: put off", lines[1]);
check(lines[2] === "🗑️ אולי כבר לא צריך: לבטל מנוי, לתקן את המדף ועוד 1. למחוק?", "line 3: maybe to delete", lines[2]);

const quiet = weeklySummary([done("לשלם ארנונה", 2)], 4, [], NOW);
const qm = weeklyMessage(quiet)!;
check(qm.body === "✅ פתק אחד נסגר השבוע: לשלם ארנונה." && qm.url === "./", "only done (fewer than last week): one line, opens home", qm);
check(weeklyMessage(weeklySummary([], 0, [open("חדש", { created_at: ago(1) })], NOW)) === null, "nothing to say: no message");

// ------------------------------------------------------------ on Fridays, from the tick
const tz = "Asia/Jerusalem";
const KEY = "nd-test-weekly-" + "x".repeat(40);
const OTHER = "nd-test-weekly-other-" + "y".repeat(40);
const THIRD = "nd-test-weekly-third-" + "z".repeat(40);
async function api(path: string, method = "GET", body?: unknown, key = KEY) {
  const res = await handle(new Request(`http://local/functions/v1/nudnik${path}`, {
    method,
    headers: { "x-nudnik-key": key, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }));
  const text = await res.text();
  return { status: res.status, data: text.trim() ? JSON.parse(text) : null };
}
const topics: string[] = [];
const push = Deno.serve({ port: 0, hostname: "127.0.0.1", onListen() {} }, async (req) => {
  await req.arrayBuffer();
  topics.push(req.headers.get("topic") ?? "");
  return new Response(null, { status: 201 });
});

await sql`delete from nudnik.users`;
const [signupBefore] = await sql`select value from nudnik.config where key = 'signup_mode'`;
await sql`insert into nudnik.config (key, value) values ('signup_mode', 'open') on conflict (key) do update set value = 'open'`;

check((await api("/session", "POST", { tz })).status === 200, "the account is made");
const [me] = await sql`select id, settings from nudnik.users`;
check((await api("/state")).data.settings.weekly?.enabled === true && (await api("/state")).data.settings.weekly.at === "10:00",
  "on by default, Fridays at 10:00", (await api("/state")).data.settings.weekly);
await api("/settings", "PUT", { settings: { quiet: { enabled: true, from: "22:30", to: "07:30" }, shabbat: { enabled: false } } });
await api("/push/subscribe", "POST", {
  subscription: {
    endpoint: `http://127.0.0.1:${push.addr.port}/push/fake`,
    keys: {
      p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
      auth: "BTBZMqHH6r4Tts7J_aSIgg",
    },
  },
});
const o = await api("/session", "POST", { tz }, OTHER);
const [other] = await sql`select id from nudnik.users where id <> ${me.id}`;
check(o.status === 200 && Boolean(other), "and the partner's (no notifications on that phone)");
const t = await api("/session", "POST", { tz }, THIRD);
const [third] = await sql`select id from nudnik.users where id not in (${me.id}, ${other.id})`;
check(t.status === 200 && Boolean(third), "and a third account, with nothing in it");

// The week, as rows: written straight into the table, with times around a Friday.
const row = (x: Record<string, unknown>) => ({
  user_id: me.id, title: "x", priority: "normal", created_at: ago(3), updated_at: ago(3), postponed: 0,
  done_at: null, done_by: null, assignee_id: null, due_at: null, ...x,
});
await sql`insert into nudnik.reminders ${
  sql([
    row({ title: "לשלם ארנונה", done_at: ago(2), done_by: me.id }),
    row({ title: "להתקשר לבנק", done_at: ago(1), done_by: me.id, priority: "high" }),
    row({ title: "לאסוף את הילדים", user_id: other.id, assignee_id: me.id, done_at: ago(3), done_by: me.id }),
    row({ title: "דקל סגרה את זה", done_at: ago(2), done_by: other.id }),
    row({ title: "משבוע שעבר", done_at: ago(10), done_by: me.id }),
    row({ title: "לסדר את המחסן", due_at: ago(1), postponed: 3 }),
    row({ title: "לתקן את המדף", due_at: ago(20), created_at: ago(25), updated_at: ago(20) }),
    row({ title: "הפתק של דקל אליי", user_id: other.id, assignee_id: me.id, due_at: ago(20), created_at: ago(25), updated_at: ago(20) }),
  ] as any)
}`;

const at = (local: string) => zonedToUtc(local, tz);
let sent = await sendWeeklies(db(), at("2026-12-10T10:30")); // Thursday
check(sent === 0, "not on a Thursday", sent);
sent = await sendWeeklies(db(), at("2026-12-11T09:59")); // Friday, a minute early
check(sent === 0, "not before its hour", sent);
sent = await sendWeeklies(db(), at("2026-12-11T13:31")); // Friday, more than three hours late
check(sent === 0, "not hours after it (a tick that missed it doesn't send it in the evening)", sent);

sent = await sendWeeklies(db(), NOW);
check(sent === 2, "Friday 10:30: mine and the partner's (who closed one), not the empty account's", sent);
for (let i = 0; i < 40 && !topics.length; i++) await new Promise((r) => setTimeout(r, 50));
check(topics.length === 1, "…as a notification to the phone", topics);
const [kept] = await sql`select week_of::text, title, body, url, data, sent_at from nudnik.weekly_summaries where user_id = ${me.id}`;
check(kept?.week_of === "2026-12-11" && kept.url === "./?week=1", "kept for that Friday, opening the list", kept);
check(kept?.data.done.count === 3 && kept.data.done.titles.includes("לאסוף את הילדים") && !kept.data.done.titles.includes("דקל סגרה את זה"),
  "done: what I closed, also on the partner's note, not what the partner closed", kept?.data.done);
check(kept?.data.done.last_week === 1, "…and last week's number", kept?.data.done);
check(ids(kept?.data.stale ?? []) === "לתקן את המדף", "maybe not needed: my own forgotten note", kept?.data.stale);
check(ids(kept?.data.postponed ?? []) === "לסדר את המחסן | הפתק של דקל אליי",
  "keeps being put off: mine, and the partner's handed to me (not mine to delete)", kept?.data.postponed);
check(kept?.body.startsWith("✅ 3 פתקים נסגרו השבוע, יותר משבוע שעבר 💪: להתקשר לבנק,"), "the notification's words are kept", kept?.body);
const [theirs] = await sql`select data from nudnik.weekly_summaries where user_id = ${other.id}`;
check(theirs?.data.done.count === 1 && theirs.data.done.titles[0] === "דקל סגרה את זה",
  "the partner's: what they closed, kept for home with no phone to send it to", theirs?.data.done);
const [{ n: empty }] = await sql`select count(*)::int as n from nudnik.weekly_summaries where user_id = ${third.id}`;
check(empty === 0, "nothing this week: nothing kept or sent", empty);

sent = await sendWeeklies(db(), new Date(NOW.getTime() + 15 * 60_000));
check(sent === 0 && topics.length === 1, "once a week: the next tick that Friday sends none", sent);

// /state hands it to the app (moved to now: the app shows it on the day it came and the day after).
await sql`update nudnik.weekly_summaries set sent_at = now()`;
const st = (await api("/state")).data.weekly;
check(st?.week_of === "2026-12-11" && st.data.stale[0].title === "לתקן את המדף" && st.body === kept.body,
  "/state hands back the last one, with its notes", st);
check((await api("/state", "GET", undefined, OTHER)).data.weekly?.data.done.titles[0] === "דקל סגרה את זה",
  "each account sees its own", (await api("/state", "GET", undefined, OTHER)).data.weekly);
await sql`update nudnik.weekly_summaries set sent_at = now() - interval '5 days'`;
check((await api("/state")).data.weekly === null, "a week later it's gone from /state");

// GET /weekly: the summary as it stands now, for "לראות עכשיו". Nothing sent or kept.
const live = await api("/weekly");
check(live.status === 200 && live.data.title === "🗓️ סיכום השבוע" && Array.isArray(live.data.data.stale),
  "GET /weekly: the summary right now", live.data);
const [{ n: rows }] = await sql`select count(*)::int as n from nudnik.weekly_summaries`;
check(rows === 2 && topics.length === 1, "…sends nothing and keeps nothing", { rows, topics });

// The quiet hours: a time inside them waits for them to end (within its three hours).
await sql`update nudnik.users set weekly_sent_on = null where id = ${me.id}`;
await api("/settings", "PUT", { settings: { weekly: { at: "07:00" }, quiet: { enabled: true, from: "22:30", to: "07:30" } } });
sent = await sendWeeklies(db(), at("2026-12-11T07:05"));
check(sent === 0, "07:00 in the quiet hours: not yet", sent);
sent = await sendWeeklies(db(), at("2026-12-11T07:31"));
check(sent === 1, "…it comes when they end", sent);

// Off: nothing.
await sql`update nudnik.users set weekly_sent_on = null where id = ${me.id}`;
await api("/settings", "PUT", { settings: { weekly: { enabled: false, at: "10:00" } } });
check((await sendWeeklies(db(), NOW)) === 0, "switched off: nothing sent", sent);
check((await api("/state")).data.settings.weekly.enabled === false, "…and the setting is kept");

// Shabbat mode on: a regular Friday morning is before candle lighting, so it still goes out.
await sql`update nudnik.users set weekly_sent_on = null where id = ${me.id}`;
await api("/settings", "PUT", { settings: { weekly: { enabled: true }, shabbat: { enabled: true, city: "jerusalem" } } });
check((await sendWeeklies(db(), NOW)) === 1, "Shabbat mode: a Friday morning is before candle lighting, it goes out");

// It goes with the account.
await sql`delete from nudnik.users`;
const [{ left }] = await sql`select count(*)::int as left from nudnik.weekly_summaries`;
check(left === 0, "deleting the account deletes its summaries", left);

if (signupBefore) await sql`update nudnik.config set value = ${signupBefore.value} where key = 'signup_mode'`;
else await sql`delete from nudnik.config where key = 'signup_mode'`;
await push.shutdown();
await sql.end();
await db().end();
console.log(failures ? `\n${failures} failed` : "\nall passed");
Deno.exit(failures ? 1 : 0);
