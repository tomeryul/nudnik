// "אחר כך" (snooze) puts a reminder off to the time picked: its time moves, so it
// leaves the fridge and shows on its new day, and its notifications start over from
// there. tomer, Dec 5 at 01:01: "הבוקר ב־09:00" on a note from 20:45 the evening
// before left it at "אתמול 20:45", overdue. A repeating one moves just this time.
// Runs the function in-process against the local database:
//
//   deno run -A tests/snooze_test.ts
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
Deno.env.set("NUDNIK_FAKE_AI", "1"); // nothing here calls Claude; a tick's daily check must not either
Deno.env.delete("ANTHROPIC_API_KEY");
const { handle, runTick } = await import("../supabase/functions/nudnik/app.ts");
const { db } = await import("../supabase/functions/nudnik/db.ts");
const { escalationMessage, nextMorning } = await import("../supabase/functions/nudnik/telegram.ts");
const { addDays, localDateTimeStr, zonedToUtc } = await import("../supabase/functions/nudnik/time.ts");

const tz = "Asia/Jerusalem";
const KEY = "nd-test-snooze-" + "x".repeat(40);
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
const iso = (d: Date | string | null) => (d ? new Date(d).toISOString() : null);
const minutes = (n: number) => new Date(Date.now() + n * 60_000);
/** A local time on the hour, `h` hours from now, safely in the future. */
const laterLocal = (h: number) => local(new Date(Math.ceil((Date.now() + h * 3600_000) / 3600_000) * 3600_000));
const near = (a: Date | string, b: Date, ms = 5000) => Math.abs(new Date(a).getTime() - b.getTime()) <= ms;

// ---------------------------------------------------------------- the morning button in Telegram
const night = new Date("2026-12-04T23:01:00Z"); // Saturday 01:01 in Israel
check(local(nextMorning(tz, night)) === "2026-12-05T09:00", "after midnight the morning button is this morning, not the next", local(nextMorning(tz, night)));
check(local(nextMorning(tz, new Date("2026-12-04T19:00:00Z"))) === "2026-12-05T09:00", "in the evening it is tomorrow morning");
check(local(nextMorning(tz, new Date("2026-12-05T03:30:00Z"))) === "2026-12-06T09:00", "from 05:00 the next morning is tomorrow's");
const button = (now: Date) => (escalationMessage(
  { id: "0f8fad5b-d9cb-469f-a165-70867728950e", title: "א", emoji: null, priority: "normal", due_at: null, ignored: 2 },
  "עדיין מחכה", tz, null, now,
).reply_markup.inline_keyboard[1][2] as { text: string }).text;
check(button(night) === "הבוקר ב-09:00" && button(new Date("2026-12-04T19:00:00Z")) === "מחר ב-09:00", "…and its label says which", [button(night)]);

// ---------------------------------------------------------------- the app's "אחר כך"
await sql`delete from nudnik.users`;
const s = await api("/session", "POST", { tz });
check(s.status === 200, "the account is made", s.data);
// As on tomer's phone: quiet hours 22:30–07:30. No morning summary, wrap-up, heads-ups or Telegram.
await api("/settings", "PUT", {
  settings: {
    quiet: { enabled: true, from: "22:30", to: "07:30" }, summary: { enabled: false }, wrap: { enabled: false },
    heads_up: { enabled: false }, escalate: { enabled: false },
  },
});
async function make(item: Record<string, unknown>) {
  const res = await api("/reminders", "POST", { items: [item] });
  return res.data.reminders[0];
}
const row = async (id: string) => (await api("/state")).data.reminders.find((x: any) => x.id === id);

// 1. tomer's note: due last evening at 20:45, nagged 10 times, "הבוקר ב־09:00".
const wedding = await make({ title: "לשלוח למלווים הודעה על ימי החתונה", due_at: iso(minutes(-255)), nag_every_min: 10 });
await sql`
  update nudnik.reminders set nag_count = 10, last_nagged_at = ${minutes(-160)}, next_nag_at = ${minutes(1)}
  where id = ${wedding.id}`;
const morning = zonedToUtc(laterLocal(8), tz);
let res = await api(`/reminders/${wedding.id}`, "PATCH", { snooze_until: morning.toISOString() });
check(res.status === 200, "the snooze answers 200", res.data);
let r = res.data.reminder;
check(iso(r.due_at) === iso(morning), "its time moves to the morning (not left at last evening's 20:45)", { due: r.due_at, want: morning });
check(iso(r.next_nag_at) === iso(morning) && r.nag_count === 0 && r.last_nagged_at === null,
  "the next notification is then, as a first one", r);
check(new Date(r.due_at) > new Date(), "so it is no longer overdue (off the fridge)");
check(iso((await row(wedding.id)).due_at) === iso(morning), "…and the app reads it so after a refresh");

// 2. A tick in the quiet hours or not: nothing goes out before the morning, and the time stays.
await runTick(db());
r = await row(wedding.id);
check(r.nag_count === 0 && iso(r.next_nag_at) === iso(morning) && iso(r.due_at) === iso(morning), "a tick leaves it alone until then", r);

// 3. The other choices: in 10 / 30 / 60 minutes, and "this evening at 19:00".
for (const min of [10, 30, 60]) {
  const late = await make({ title: `באיחור ${min}`, due_at: iso(minutes(-90)) });
  const t0 = new Date();
  r = (await api(`/reminders/${late.id}`, "PATCH", { snooze_min: min })).data.reminder;
  const want = new Date(t0.getTime() + min * 60_000);
  check(near(r.due_at, want) && near(r.next_nag_at, want), `"עוד ${min} דקות" moves it ${min} minutes from now`, r.due_at);
}
const evening = zonedToUtc(laterLocal(5), tz);
const late2 = await make({ title: "באיחור לערב", due_at: iso(minutes(-30)) });
r = (await api(`/reminders/${late2.id}`, "PATCH", { snooze_until: evening.toISOString() })).data.reminder;
check(iso(r.due_at) === iso(evening), "a set time moves it there", r.due_at);
// A reminder with no time gets one.
const undated = await make({ title: "בלי זמן" });
r = (await api(`/reminders/${undated.id}`, "PATCH", { snooze_min: 30 })).data.reminder;
check(near(r.due_at, minutes(30)), "a note with no time gets the snooze's time", r.due_at);

// 4. "Later" never brings a note forward: before its own time it is only an early nag.
const ahead = await make({ title: "מחר", due_at: iso(minutes(24 * 60)) });
r = (await api(`/reminders/${ahead.id}`, "PATCH", { snooze_min: 10 })).data.reminder;
check(iso(r.due_at) === iso(ahead.due_at) && near(r.next_nag_at, minutes(10)), "a note still ahead keeps its time", r);
r = (await api(`/reminders/${ahead.id}`, "PATCH", { snooze_until: iso(minutes(25 * 60)) })).data.reminder;
check(near(r.due_at, minutes(25 * 60)), "…and goes later when the time picked is later", r.due_at);

// 5. A repeating one: this time moves, the series keeps its days and hour.
const pills = await make({ title: "כדורים", due_at: iso(minutes(-30)), repeat: { freq: "daily", every: 1 } });
const hour = pills.repeat.time as string;
const later2 = laterLocal(2);
r = (await api(`/reminders/${pills.id}`, "PATCH", { snooze_until: zonedToUtc(later2, tz).toISOString() })).data.reminder;
check(local(r.due_at) === later2 && r.repeat.time === hour && r.repeat.anchor === pills.repeat.anchor,
  "repeating: this time moves, the series keeps its hour", { due: local(r.due_at), repeat: r.repeat });
await runTick(db());
r = await row(pills.id);
check(local(r.due_at) === later2, "a tick doesn't roll it back to the series' last time", local(r.due_at));
// Skipping now goes to the series' own next time after the moved one (the same day, if it crossed midnight).
const nextOwn = (after: string) =>
  after.slice(11) < hour ? `${after.slice(0, 10)}T${hour}` : `${addDays(after.slice(0, 10), 1)}T${hour}`;
r = (await api(`/reminders/${pills.id}`, "PATCH", { skip: true })).data.reminder;
check(local(r.due_at) === nextOwn(later2), "skip after a snooze: the series' next time", { due: local(r.due_at), want: nextOwn(later2) });

// 6. Snoozed and then ignored past the series' next time: it rolls on to that time as usual.
const gym = await make({ title: "אימון", due_at: iso(minutes(-30)), repeat: { freq: "daily", every: 1 } });
const today = local(gym.due_at); // the series' time today, 30 minutes ago
const moved = zonedToUtc(`${addDays(today.slice(0, 10), -1)}T${today.slice(11)}`, tz).getTime() + 3 * 3600_000; // yesterday's, put off 3 hours
await sql`update nudnik.reminders set due_at = ${new Date(moved)}, next_nag_at = ${new Date(moved)} where id = ${gym.id}`;
await runTick(db());
r = await row(gym.id);
check(local(r.due_at) === today, "a snoozed time that was missed rolls on to the series' latest time", { due: local(r.due_at), today });

// 7. Done after a snooze that left this time before the series' own time that day (as after
// midnight): the next one is that day's own time, not the day after.
const walkAt = laterLocal(2);
const walk = await make({ title: "הליכה", due_at: zonedToUtc(walkAt, tz).toISOString(), repeat: { freq: "daily", every: 1 } });
const before = new Date(zonedToUtc(walkAt, tz).getTime() - 3600_000); // an hour before its own time
await sql`update nudnik.reminders set due_at = ${before}, next_nag_at = ${before} where id = ${walk.id}`;
res = await api(`/reminders/${walk.id}`, "PATCH", { done: true });
check(local(res.data.next?.due_at) === walkAt, "done: the next is the series' own time that day", { next: res.data.next?.due_at, walkAt });

await sql`delete from nudnik.users`;
await sql.end();
await db().end();
console.log(failures ? `\n${failures} failed` : "\nall passed");
Deno.exit(failures ? 1 : 0);
