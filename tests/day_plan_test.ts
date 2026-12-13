// "סידור בוקר": each morning, what was left undone on an earlier day moves by itself to a
// sensible time today, and a note or two with no date gets a time when the day has room.
// Rules in code (dayplan.ts), no Claude. The morning message says what moved, /state hands
// the moves to the note on home, and "ביטול" puts everything back.
// tomer, Dec 13: "סידור יום אוטומטי בבוקר: אם נשארו משימות שלא נעשו אתמול, הוא מזיז אותן
// לעצמו לשעה סבירה היום, ולא מחכה שתיתקל בהן".
//
//   deno run -A tests/day_plan_test.ts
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
const { handle, runTick, runDayPlans } = await import("../supabase/functions/nudnik/app.ts");
const { db } = await import("../supabase/functions/nudnik/db.ts");
const { planDay, planLine, PLAN } = await import("../supabase/functions/nudnik/dayplan.ts");
const { addDays, localDateStr, localDateTimeStr, zonedToUtc } = await import("../supabase/functions/nudnik/time.ts");

// ---------------------------------------------------------------- the rules alone

const NOW = "2026-12-16T08:05"; // a Wednesday morning
const quiet = { enabled: true, from: "22:30", to: "07:30" };
const opts = { undated: true, quiet };
let n = 0;
const item = (title: string, due_local: string | null, more: Record<string, unknown> = {}) => ({
  id: `id-${++n}`, title, due_local, repeat: null, place: null, priority: "normal",
  created_at: `2026-12-0${(n % 9) + 1}T10:00:00.000Z`, ...more,
}) as any;
const to = (moves: any[], it: any) => moves.find((m) => m.id === it.id);

{
  const bill = item("לשלם חשבון חשמל", "2026-12-15T18:00");
  const bank = item("להתקשר לבנק", "2026-12-15T07:00");
  const late = item("לכתוב לבעל הבית", "2026-12-15T23:15");
  const today = item("פגישה עם רואה החשבון", "2026-12-16T09:30");
  const later = item("משהו של מחר", "2026-12-17T10:00");
  const moves = planDay([bill, bank, late, today, later], NOW, opts);
  check(to(moves, bill)?.to_local === "2026-12-16T18:00" && to(moves, bill)?.kind === "left",
    "a task left yesterday at 18:00 is at 18:00 today (its own hour, still ahead)", to(moves, bill));
  check(to(moves, bank)?.to_local === "2026-12-16T10:00",
    "one whose hour already passed gets the first free round hour (09:00 has the accountant)", to(moves, bank));
  check(to(moves, late)?.to_local === "2026-12-16T11:00", "one whose own hour is in the quiet hours gets a free hour too", to(moves, late));
  check(!to(moves, today) && !to(moves, later), "today's and tomorrow's own tasks stay where they are", moves);
}
{
  const a = item("רגיל ישן", "2026-12-14T06:00");
  const b = item("חשוב", "2026-12-15T06:30", { priority: "high" });
  const c = item("רגיל", "2026-12-15T06:00");
  const moves = planDay([a, b, c], NOW, opts);
  check(to(moves, b)?.to_local === "2026-12-16T09:00" && to(moves, a)?.to_local === "2026-12-16T10:00" &&
    to(moves, c)?.to_local === "2026-12-16T11:00",
    "the important one gets the first hour; then the oldest; one task an hour", moves);
  check(to(moves, a)?.kind === "left", "one left from two days ago moves today too", to(moves, a));
}
{
  const pill = item("לקחת ויטמין", "2026-12-15T20:00", {
    repeat: { freq: "daily", every: 1, anchor: "2026-12-01", time: "20:00", label: "כל יום" },
  });
  const bins = item("להוציא את הפח", "2026-12-15T18:00", {
    repeat: { freq: "weekly", every: 1, weekdays: [2], anchor: "2026-12-01", time: "18:00", label: "כל יום ג׳" },
  });
  const plants = item("להשקות עציצים", "2026-12-14T09:00", {
    repeat: { freq: "daily", every: 4, anchor: "2026-12-10", time: "09:00", label: "כל 4 ימים מהביצוע", from_done: true },
  });
  const moves = planDay([pill, bins, plants], NOW, opts);
  check(to(moves, pill)?.to_local === "2026-12-16T20:00" && to(moves, pill)?.kind === "series",
    "a daily one left yesterday becomes today's own time (series)", to(moves, pill));
  check(to(moves, bins)?.to_local === "2026-12-16T18:00" && to(moves, bins)?.kind === "left",
    "a weekly one missed yesterday comes today at its hour; the series keeps its day", to(moves, bins));
  check(to(moves, plants)?.to_local === "2026-12-16T09:00", "one counted from when it's done moves to today too", to(moves, plants));
}
{
  const home = item("להוציא כביסה", "2026-12-15T10:00", { place: "arrive:home" });
  const moves = planDay([home], NOW, opts);
  check(!moves.length, "one reminded by place stays as it is", moves);
}
{
  const old = item("לתקן את הברז", null, { priority: "low", created_at: "2026-11-01T10:00:00.000Z" });
  const gift = item("לקנות מתנה לנועה", null, { created_at: "2026-12-10T10:00:00.000Z" });
  const urgent = item("לחדש דרכון", null, { priority: "high", created_at: "2026-12-12T10:00:00.000Z" });
  const shop = item("לקנות נורות", null, { place: "arrive:home" });
  const moves = planDay([old, gift, urgent, shop], NOW, opts);
  check(moves.length === PLAN.undatedMax && to(moves, urgent)?.to_local === "2026-12-16T09:00" &&
    to(moves, gift)?.to_local === "2026-12-16T10:00" && to(moves, urgent)?.kind === "undated",
    "two notes with no date get a free hour: the important one first, then by priority and age", moves);
  check(!to(moves, old) && !to(moves, shop), "…not a third, and not one reminded by place", moves);
  check(!planDay([old, gift], NOW, { ...opts, undated: false }).length, "with notes with no date switched off, they stay", null);
  const busy = Array.from({ length: PLAN.dayFull }, (_, i) => item(`משימה ${i}`, `2026-12-16T1${i}:00`));
  check(!planDay([...busy, gift], NOW, opts).length, `a day with ${PLAN.dayFull} timed things gets no note with no date`, null);
}
{
  const late = planDay([item("א", "2026-12-15T07:00")], "2026-12-16T20:30", opts);
  check(!late.length, "too late in the day for any hour: it stays where it was (no 21:00+, no quiet hours)", late);
  const own = planDay([item("ב", "2026-12-15T21:45")], "2026-12-16T20:30", opts);
  check(own[0]?.to_local === "2026-12-16T21:45", "…but its own hour later tonight is still kept", own);
  const many = Array.from({ length: 13 }, (_, i) => item(`ישן ${i}`, `2026-12-15T0${i % 7}:00`));
  const all = planDay(many, NOW, { undated: false, quiet });
  const hours = all.map((m) => m.to_local.slice(11, 13));
  check(all.length === 13 && hours.filter((h) => h === "09").length === 2 && new Set(hours).size === 12,
    "more tasks than hours: one an hour from 09:00 to 20:00, then they share", hours);
}
{
  const line = planLine([
    { title: "לשלם חשבון", kind: "left", to_local: "2026-12-16T18:00" },
    { title: "להתקשר לבנק", kind: "left", to_local: "2026-12-16T10:00" },
    { title: "לחדש דרכון", kind: "undated", to_local: "2026-12-16T11:00" },
  ]);
  check(line === "↪️ 2 משימות שנשארו פתוחות עברו להיום: להתקשר לבנק (10:00), לשלם חשבון (18:00). ומצאתי זמן היום לפתק בלי תאריך: לחדש דרכון (11:00).",
    "the morning message's line: what moved, by hour", line);
  const one = planLine([{ title: "לחדש דרכון", kind: "undated", to_local: "2026-12-16T11:00" }]);
  check(one === "↪️ מצאתי זמן היום לפתק בלי תאריך: לחדש דרכון (11:00).", "…and alone", one);
}

// ---------------------------------------------------------------- the whole morning, on the local database

const tz = "Asia/Jerusalem";
const KEY = "nd-test-plan-" + "x".repeat(40);
async function api(path: string, method = "GET", body?: unknown, key = KEY) {
  const res = await handle(new Request(`http://local/functions/v1/nudnik${path}`, {
    method,
    headers: { "x-nudnik-key": key, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }));
  const text = await res.text();
  return { status: res.status, data: text.trim() ? JSON.parse(text) : null };
}
const push = Deno.serve({ port: 0, hostname: "127.0.0.1", onListen() {} }, async (req) => {
  await req.arrayBuffer();
  return new Response(null, { status: 201 });
});

await sql`delete from nudnik.users`;
const [signupBefore] = await sql`select value from nudnik.config where key = 'signup_mode'`;
await sql`insert into nudnik.config (key, value) values ('signup_mode', 'open') on conflict (key) do update set value = 'open'`;
const s = await api("/session", "POST", { tz });
check(s.status === 200, "the account is made", s.data);
check(s.data.settings?.plan?.enabled === true && s.data.settings.plan.undated === true, "the morning plan is on by default", s.data.settings?.plan);
await api("/settings", "PUT", { settings: { summary: { enabled: true, at: "08:00" }, wrap: { enabled: false }, heads_up: { enabled: false } } });
await api("/push/subscribe", "POST", {
  subscription: {
    endpoint: `http://127.0.0.1:${push.addr.port}/push/fake`,
    keys: {
      p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
      auth: "BTBZMqHH6r4Tts7J_aSIgg",
    },
  },
});

const today = localDateStr(new Date(), tz);
const yesterday = addDays(today, -1);
const at = (local: string) => zonedToUtc(local, tz).toISOString();
const morning = zonedToUtc(`${today}T08:05`, tz);
const made = await api("/reminders", "POST", {
  items: [
    { title: "לשלם חשבון חשמל", due_at: at(`${yesterday}T18:00`) },
    { title: "להתקשר לבנק", due_at: at(`${yesterday}T07:00`), priority: "high" },
    { title: "לחדש דרכון", priority: "high" },
    { title: "לקחת ויטמין", due_at: at(`${yesterday}T20:00`), repeat: { freq: "daily", every: 1 }, subtasks: ["ויטמין D", "ברזל"] },
    { title: "פגישה עם רואה החשבון", due_at: at(`${today}T09:30`) },
    { title: "כבר נעשה", due_at: at(`${yesterday}T12:00`), done_at: at(`${yesterday}T12:30`) },
    { title: "להוציא כביסה", place: "arrive:home" },
  ],
});
check(made.status === 201 && made.data.reminders.length === 7, "the notes are written", made.status);
const id = (t: string) => made.data.reminders.find((r: any) => r.title === t).id;
const row = async (t: string) => (await sql`select * from nudnik.reminders where id = ${id(t)}`)[0];
// Yesterday's pill: one item ticked, and nagged a few times already.
await sql`update nudnik.reminders set subtasks = jsonb_set(subtasks, '{0,done}', 'true'), nag_count = 4,
  last_nagged_at = ${new Date(Date.now() - 3600_000)} where id = ${id("לקחת ויטמין")}`;
await sql`update nudnik.reminders set nag_count = 7, next_nag_at = ${new Date(Date.now() - 60_000)} where id = ${id("להתקשר לבנק")}`;

// 1. Before the morning's hour, nothing moves.
check(await runDayPlans(db(), zonedToUtc(`${today}T07:40`, tz)) === 0, "before the morning's hour (08:00), nothing moves", null);

// 2. The morning: three left from yesterday and one with no date move.
check(await runDayPlans(db(), morning) === 4, "at 08:05: four move", (await sql`select moves from nudnik.day_plans`)[0]);
const local = (d: Date | null) => (d ? localDateTimeStr(d, tz) : null);
const bill = await row("לשלם חשבון חשמל"), bank = await row("להתקשר לבנק");
const passport = await row("לחדש דרכון"), pill = await row("לקחת ויטמין");
check(local(bill.due_at) === `${today}T18:00`, "yesterday's 18:00 bill is at 18:00 today", local(bill.due_at));
check(local(bank.due_at) === `${today}T10:00`, "the bank (its 07:00 passed; 09:00 has the accountant) is at 10:00", local(bank.due_at));
check(local(pill.due_at) === `${today}T20:00`, "the daily pill is today's 20:00", local(pill.due_at));
check(local(passport.due_at) === `${today}T11:00`, "the passport (no date, important) got the next free hour, 11:00", local(passport.due_at));
check(bank.next_nag_at?.getTime() === bank.due_at.getTime() && bank.nag_count === 0 && bank.last_nagged_at === null,
  "a moved task nags afresh from its new time, not now", { next: bank.next_nag_at, n: bank.nag_count });
check(bill.postponed === 1 && bank.postponed === 1 && passport.postponed === 0 && pill.postponed === 0,
  "a task left undone counts as put off once; the series and the note with no date don't",
  [bill.postponed, bank.postponed, passport.postponed, pill.postponed]);
check(pill.subtasks.every((x: any) => !x.done) && pill.subtasks.length === 2, "the pill's list starts over, as today's", pill.subtasks);
check(pill.repeat?.time === "20:00", "the series keeps its rule", pill.repeat);
const acc = await row("פגישה עם רואה החשבון"), wash = await row("להוציא כביסה"), done = await row("כבר נעשה");
check(local(acc.due_at) === `${today}T09:30` && wash.due_at === null && local(done.due_at) === `${yesterday}T12:00`,
  "today's own task, the one by place and the done one stay as they are", [local(acc.due_at), wash.due_at, local(done.due_at)]);

// 3. Once a day.
check(await runDayPlans(db(), new Date(morning.getTime() + 20 * 60_000)) === 0, "once a day: twenty minutes later nothing moves", null);

// 4. The app gets the moves for the note on home.
let st = (await api("/state")).data;
let plan = st.day_plan;
check(plan?.day === today && plan.undone === false && plan.moves.length === 4, "/state hands back today's plan", plan);
const mv = (t: string) => plan.moves.find((m: any) => m.title === t);
check(mv("להתקשר לבנק")?.kind === "left" && mv("לחדש דרכון")?.kind === "undated" && mv("לקחת ויטמין")?.kind === "series",
  "…each with why it moved", plan.moves.map((m: any) => m.kind));
check(mv("לחדש דרכון")?.from === null && local(new Date(mv("להתקשר לבנק").from)) === `${yesterday}T07:00` &&
  local(new Date(mv("להתקשר לבנק").to)) === `${today}T10:00`, "…and from when to when", mv("להתקשר לבנק"));
check(!("was" in mv("להתקשר לבנק")), "…not what's kept for the undo", mv("להתקשר לבנק"));

// 5. The morning message says what moved first, then the rest of today.
const t = await runTick(db(), morning) as any;
check(t.summaries === 1, "the morning message goes out", t);
const [msg] = await sql`select body, url from nudnik.daily_messages where kind = 'summary'`;
check(msg?.body.startsWith(
  "↪️ 3 משימות שנשארו פתוחות עברו להיום: להתקשר לבנק (10:00), לשלם חשבון חשמל (18:00), לקחת ויטמין (20:00). ומצאתי זמן היום לפתק בלי תאריך: לחדש דרכון (11:00).\n"),
  "the morning message opens with what moved, by hour", msg?.body);
check(msg?.body.includes("ועוד תזכורת אחת להיום: פגישה עם רואה החשבון") && !msg?.body.includes("בלי מועד"),
  "…then what else is on today, without naming the moved ones again", msg?.body);

// 6. "ביטול": everything goes back, except what was changed since.
await api(`/reminders/${id("לשלם חשבון חשמל")}`, "PATCH", { done: true });
const undo = await api("/plan/undo", "POST", {});
check(undo.status === 200 && undo.data.reminders.length === 3 && undo.data.kept === 1, "ביטול: three go back, the one done since stays done", undo.data);
check(undo.data.day_plan?.undone === true, "…and the plan says it was undone", undo.data.day_plan);
const bank2 = await row("להתקשר לבנק"), pass2 = await row("לחדש דרכון"), pill2 = await row("לקחת ויטמין"), bill2 = await row("לשלם חשבון חשמל");
check(local(bank2.due_at) === `${yesterday}T07:00` && bank2.nag_count === 7 && bank2.postponed === 0,
  "the bank is back at yesterday's 07:00, with its notifications as they were", { due: local(bank2.due_at), n: bank2.nag_count, p: bank2.postponed });
check(bank2.next_nag_at > new Date(), "…its next nag isn't this minute", bank2.next_nag_at);
check(pass2.due_at === null && pass2.next_nag_at === null, "the passport has no date again", pass2.due_at);
check(local(pill2.due_at) === `${yesterday}T20:00` && pill2.nag_count === 4, "the pill is yesterday's again", local(pill2.due_at));
check(bill2.done_at !== null, "the bill stays done", bill2.done_at);
check((await api("/plan/undo", "POST", {})).status === 404, "a second ביטול finds nothing to undo", null);
check(await runDayPlans(db(), new Date(morning.getTime() + 60 * 60_000)) === 0, "after ביטול, the plan doesn't run again today", null);
st = (await api("/state")).data;
check(st.day_plan?.undone === true, "/state says it was undone (the note on home hides it)", st.day_plan);

// 7. The next morning it runs again, from the plan's own day.
const tomorrow = zonedToUtc(`${addDays(today, 1)}T08:10`, tz);
const again = await runDayPlans(db(), tomorrow);
check(again >= 2 && local((await row("להתקשר לבנק")).due_at)!.startsWith(addDays(today, 1)),
  "the next morning, what's still left moves to that day", { again, bank: local((await row("להתקשר לבנק")).due_at) });

// 8. Switched off, nothing moves.
await sql`delete from nudnik.day_plans`;
await api("/settings", "PUT", { settings: { plan: { enabled: false } } });
const before = local((await row("להתקשר לבנק")).due_at);
check(await runDayPlans(db(), zonedToUtc(`${addDays(today, 2)}T08:10`, tz)) === 0 &&
  local((await row("להתקשר לבנק")).due_at) === before, "with the morning plan switched off, nothing moves", before);
const off = (await api("/settings", "PUT", { settings: { plan: { undated: false } } })).data.settings.plan;
check(off.enabled === false && off.undated === false, "each switch is kept on its own", off);

// 9. Deleting the account deletes its plans.
await api("/settings", "PUT", { settings: { plan: { enabled: true } } });
await runDayPlans(db(), zonedToUtc(`${addDays(today, 3)}T08:10`, tz));
await sql`delete from nudnik.users`;
const [{ left }] = await sql`select count(*)::int as left from nudnik.day_plans`;
check(left === 0, "deleting the account deletes its plans", left);

if (signupBefore) await sql`update nudnik.config set value = ${signupBefore.value} where key = 'signup_mode'`;
else await sql`delete from nudnik.config where key = 'signup_mode'`;
await push.shutdown();
await sql.end();
await db().end();
console.log(failures ? `\n${failures} failed` : "\nall passed");
Deno.exit(failures ? 1 : 0);
