// "Every N days", counted from the day it was done (tomer, Dec 7 2026): "a task every 7
// days that I did 3 days late should come back 7 days after I did it". A rule with
// `from_done` makes its next time when it's marked done, from that day; until then it
// stays as it is (no rolling on to the series' next day). "Every N days" (N ≥ 2) counts
// this way unless told otherwise; any other rule only when switched on in the note.
// Runs the function in-process against the local database:
//
//   deno run -A tests/from_done_test.ts
// It empties nudnik.users in the local database, so it refuses any other database.
import postgres from "npm:postgres@3.4.10";
import { canCountFromDone, makeRepeat, nextFromDone } from "../supabase/functions/nudnik/repeat.ts";

const DB = Deno.env.get("NUDNIK_DB_URL") ?? "postgres://postgres:postgres@127.0.0.1:5432/nudnik_dev";
if (!/@(127\.0\.0\.1|localhost)[:/]/.test(DB)) throw new Error("local database only");
const sql = postgres(DB, { onnotice: () => {} });

let failures = 0;
const check = (ok: boolean, msg: string, got?: unknown) => {
  console.log(ok ? "✔" : "✘", msg, ok || got === undefined ? "" : JSON.stringify(got));
  if (!ok) failures++;
};

// ---------------------------------------------------------------- the rule
const every29 = makeRepeat({ freq: "daily", every: 29, from_done: true }, "2026-12-22T18:00")!;
check(every29.from_done === true && every29.label === "כל 29 ימים מהביצוע", "every 29 days from when it's done", every29);
check(nextFromDone(every29, "2026-12-25") === "2027-01-23T18:00", "done 3 days late: 29 days after that, at its hour",
  nextFromDone(every29, "2026-12-25"));
check(nextFromDone(every29, "2026-12-20") === "2027-01-18T18:00", "done 2 days early: 29 days after that", nextFromDone(every29, "2026-12-20"));
const plain29 = makeRepeat({ freq: "daily", every: 29 }, "2026-12-22T18:00")!;
check(!("from_done" in plain29) && plain29.label === "כל 29 ימים", "without it: the calendar's rule, as before", plain29);
check(makeRepeat({ freq: "daily", every: 2, from_done: true }, "2026-12-22T08:00")!.label === "כל יומיים מהביצוע", "every other day");
check(makeRepeat({ freq: "daily", every: 1, from_done: true }, "2026-12-22T08:00")!.label === "כל יום מהביצוע", "every day");

// weekly: the day follows this time's date, whatever day the rule had
const weekly = makeRepeat({ freq: "weekly", every: 1, weekdays: [0], from_done: true }, "2026-12-10T19:00")!; // a Thursday
check(weekly.from_done === true && weekly.weekdays?.join() === "4" && weekly.label === "כל שבוע מהביצוע", "weekly from when it's done", weekly);
check(nextFromDone(weekly, "2026-12-12") === "2026-12-19T19:00", "a week after a Saturday is a Saturday", nextFromDone(weekly, "2026-12-12"));
check(makeRepeat({ freq: "weekly", every: 2, from_done: true }, "2026-12-10T19:00")!.label === "כל שבועיים מהביצוע", "every two weeks");
const sunTue = makeRepeat({ freq: "weekly", weekdays: [0, 2], from_done: true }, "2026-12-06T09:00")!;
check(!sunTue.from_done && sunTue.label === "בימים א׳, ג׳", "several weekdays are a fixed week: not from when it's done", sunTue);
check(!canCountFromDone(sunTue) && canCountFromDone(weekly) && canCountFromDone(every29), "canCountFromDone");

// monthly and yearly: the same day of the month as the day it was done, cut to a short month
const monthly = makeRepeat({ freq: "monthly", every: 1, from_done: true }, "2027-01-31T10:00")!;
check(monthly.label === "כל חודש מהביצוע", "monthly label", monthly.label);
check(nextFromDone(monthly, "2027-01-31") === "2027-02-28T10:00", "a month after the 31st of January: February 28", nextFromDone(monthly, "2027-01-31"));
check(nextFromDone(makeRepeat({ freq: "monthly", every: 3, from_done: true }, "2026-12-01T09:00")!, "2026-12-04") === "2027-03-04T09:00",
  "every 3 months from the 4th");
const yearly = makeRepeat({ freq: "yearly", every: 1, from_done: true }, "2026-12-01T09:00")!;
check(yearly.label === "כל שנה מהביצוע" && nextFromDone(yearly, "2026-12-09") === "2027-12-09T09:00", "yearly from when it's done", yearly);
const hebrew = makeRepeat({ freq: "yearly", cal: "hebrew", from_done: true }, "2027-01-23T09:00")!;
check(!hebrew.from_done && hebrew.cal === "hebrew", "a Hebrew date stays on its day", hebrew);

// ---------------------------------------------------------------- the API
Deno.env.set("NUDNIK_DB_URL", DB);
Deno.env.set("NUDNIK_FAKE_AI", "1");
// No Claude: the "model" reads every note as "לשטוף את האוטו כל 3 ימים", like Claude does (daily, every 3).
const FAKE = `export async function heuristicParse(text, nowLocal) {
  return [{ title: "לשטוף את האוטו", notes: null, due_local: null, repeat: { freq: "daily", every: 3, weekdays: [], hebrew: false },
    hebrew_date: null, place: null, category_id: null, new_category: null, priority: "normal", nag_every_min: null, subtasks: [] }];
}`;
Deno.env.set("NUDNIK_FAKE_AI_MODULE", `data:text/javascript,${encodeURIComponent(FAKE)}`);
Deno.env.delete("ANTHROPIC_API_KEY");
const { handle, runTick } = await import("../supabase/functions/nudnik/app.ts");
const { addDays, localDateTimeStr, zonedToUtc } = await import("../supabase/functions/nudnik/time.ts");

const tz = "Asia/Jerusalem";
const KEY = "nd-test-from-done-" + "x".repeat(40);
async function api(path: string, method = "GET", body?: unknown) {
  const res = await handle(new Request(`http://local/functions/v1/nudnik${path}`, {
    method,
    headers: { "x-nudnik-key": KEY, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }));
  const text = await res.text();
  return { status: res.status, data: text.trim() ? JSON.parse(text) : null };
}
const local = (d: Date | string) => localDateTimeStr(new Date(d), tz);
const today = () => local(new Date()).slice(0, 10);
/** A local time `n` days from today, at `hm`, as an ISO instant. */
const dayAt = (n: number, hm: string) => zonedToUtc(`${addDays(today(), n)}T${hm}`, tz).toISOString();

const [signupBefore] = await sql`select value from nudnik.config where key = 'signup_mode'`;
await sql`insert into nudnik.config (key, value) values ('signup_mode', 'open') on conflict (key) do update set value = 'open'`;
await sql`delete from nudnik.users`;
const s = await api("/session", "POST", { tz });
check(s.status === 200, "the account is made", s.data);
await api("/settings", "PUT", { settings: { summary: { enabled: false }, wrap: { enabled: false }, heads_up: { enabled: false }, plan: { enabled: false } } });
const res0 = (r: { status: number; data: any }) => { if (r.status !== 200) throw new Error(JSON.stringify(r.data)); return r.data; };
async function make(item: Record<string, unknown>) {
  const res = await api("/reminders", "POST", { items: [item] });
  return res.data.reminders[0];
}

// What it counts by when nothing says: "every N days" from when it's done, any other rule by the calendar.
const refill = await make({ title: "לחדש מנוי", due_at: dayAt(10, "18:00"), repeat: { freq: "daily", every: 29 } });
check(refill.repeat.from_done === true && refill.repeat.label === "כל 29 ימים מהביצוע", "every 29 days: from when it's done", refill.repeat);
const fixed = await make({ title: "קבוע", due_at: dayAt(10, "18:00"), repeat: { freq: "daily", every: 29, from_done: false } });
check(!fixed.repeat.from_done && fixed.repeat.label === "כל 29 ימים", "unless the app says no", fixed.repeat);
const daily = await make({ title: "כדור", due_at: dayAt(1, "08:00"), repeat: { freq: "daily", every: 1 } });
check(!daily.repeat.from_done, "every day: by the calendar", daily.repeat);
const sundays = await make({ title: "זבל", due_at: dayAt(1, "20:00"), repeat: { freq: "weekly", every: 1 } });
check(!sundays.repeat.from_done, "every week: by the calendar", sundays.repeat);
const parsed = await api("/parse", "POST", { text: "לשטוף את האוטו כל 3 ימים", tz });
const parsedRule = parsed.data?.items?.[0]?.repeat;
check(parsedRule?.every === 3 && parsedRule.from_done === true && parsedRule.label === "כל 3 ימים מהביצוע",
  "a note that says 'כל 3 ימים' counts from when it's done", parsed.data);

// Done 3 days late: the next one is 29 days from today, at its hour. Moved there by hand,
// so the series starts then; the calendar's every-day one too.
res0(await api(`/reminders/${refill.id}`, "PATCH", { due_at: dayAt(-3, "18:00") }));
res0(await api(`/reminders/${daily.id}`, "PATCH", { due_at: dayAt(-3, "08:00") }));
// The tick leaves it waiting, overdue; the calendar's one rolls on to its latest time, as before.
await runTick(sql as any);
const [waiting]: any[] = await sql`select due_at, repeat from nudnik.reminders where id = ${refill.id}`;
check(waiting.due_at.toISOString() === dayAt(-3, "18:00") && waiting.repeat.from_done === true,
  "not done: it waits, overdue, and doesn't roll on", waiting);
const [rolled]: any[] = await sql`select due_at from nudnik.reminders where id = ${daily.id}`;
check(rolled.due_at > new Date(dayAt(-2, "08:00")), "the calendar's every-day one rolls on, as before", rolled.due_at);
let res = await api(`/reminders/${refill.id}`, "PATCH", { done: true });
check(Boolean(res.data.reminder.done_at) && res.data.next?.due_at === dayAt(29, "18:00"), "done 3 days late: next time 29 days from today",
  [res.data.next?.due_at, dayAt(29, "18:00")]);
check(res.data.next?.repeat?.from_done === true && res.data.next.repeat.anchor === addDays(today(), 29) && res.data.next.repeat.time === "18:00",
  "the next one counts the same way, from its own date", res.data.next?.repeat);
const nextId = res.data.next.id;
res = await api(`/reminders/${refill.id}`, "PATCH", { done: false });
check(res.data.removed === nextId && !res.data.reminder.done_at, "undo takes the next one back", res.data);

// Done early: from that day too.
await sql`update nudnik.reminders set due_at = ${dayAt(5, "18:00")}, next_nag_at = ${dayAt(5, "18:00")} where id = ${refill.id}`;
res = await api(`/reminders/${refill.id}`, "PATCH", { done: true });
check(res.data.next?.due_at === dayAt(29, "18:00"), "done 5 days early: 29 days from today", res.data.next?.due_at);
const second = res.data.next;

// Skip: overdue → from today; not yet due → from its own day.
await sql`update nudnik.reminders set due_at = ${dayAt(-2, "18:00")}, next_nag_at = ${dayAt(-2, "18:00")} where id = ${second.id}`;
res = await api(`/reminders/${second.id}`, "PATCH", { skip: true });
check(res.data.reminder.due_at === dayAt(29, "18:00") && !res.data.reminder.done_at, "skipped when 2 days late: 29 days from today", res.data.reminder.due_at);
await sql`update nudnik.reminders set due_at = ${dayAt(3, "18:00")}, next_nag_at = ${dayAt(3, "18:00")} where id = ${second.id}`;
res = await api(`/reminders/${second.id}`, "PATCH", { skip: true });
check(res.data.reminder.due_at === dayAt(32, "18:00"), "skipped ahead of its day: 29 days from that day", res.data.reminder.due_at);

// The note's switch: off, then on again.
res = await api(`/reminders/${second.id}`, "PATCH", { repeat: { ...res.data.reminder.repeat, from_done: false } });
check(!res.data.reminder.repeat.from_done && res.data.reminder.repeat.label === "כל 29 ימים" && res.data.reminder.repeat.every === 29,
  "switched off: every 29 days by the calendar", res.data.reminder.repeat);
res = await api(`/reminders/${second.id}`, "PATCH", { repeat: { ...res.data.reminder.repeat, from_done: true } });
check(res.data.reminder.repeat.from_done === true && res.data.reminder.repeat.label === "כל 29 ימים מהביצוע", "and on again", res.data.reminder.repeat);
// A new time by hand keeps it.
res = await api(`/reminders/${second.id}`, "PATCH", { due_at: dayAt(4, "07:30") });
check(res.data.reminder.repeat.from_done === true && res.data.reminder.repeat.time === "07:30", "moved by hand: still from when it's done", res.data.reminder.repeat);

// Switched on for a weekly one, done on another weekday: a week from that day.
res = await api(`/reminders/${sundays.id}`, "PATCH", { repeat: { freq: "weekly", every: 1, from_done: true } });
check(res.data.reminder.repeat.from_done === true && res.data.reminder.repeat.label === "כל שבוע מהביצוע", "a weekly one switched on", res.data.reminder.repeat);
res = await api(`/reminders/${sundays.id}`, "PATCH", { done: true });
check(res.data.next?.due_at === dayAt(7, "20:00"), "done a day early: a week from today", res.data.next?.due_at);
check(res.data.next?.repeat?.weekdays?.[0] === new Date(`${addDays(today(), 7)}T12:00Z`).getUTCDay(), "on today's weekday now", res.data.next?.repeat);


await sql`delete from nudnik.users`;
if (signupBefore) await sql`update nudnik.config set value = ${signupBefore.value} where key = 'signup_mode'`;
else await sql`delete from nudnik.config where key = 'signup_mode'`;
await sql.end();
const { db } = await import("../supabase/functions/nudnik/db.ts");
await db().end?.();
if (failures) {
  console.error(`${failures} failed`);
  Deno.exit(1);
}
console.log("all good");
Deno.exit(0);
