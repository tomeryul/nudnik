// Deleting a repeating reminder: only this time, or this time and every one after it.
// tomer, Dec 7: "אם אני מוחק משימה קבועה אז זה ישאל אותי אם את כל המשימות הבאות או רק את זו".
// Only this time of an open one is a skip (its next time comes, the rule stays as it was),
// with an undo (`unskip`) that puts it back without moving the series. "From here on"
// deletes the open time, and for a time already marked done, the times after it as well.
// Runs the function in-process against the local database:
//
//   deno run -A tests/repeat_delete_test.ts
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
Deno.env.set("NUDNIK_FAKE_AI", "1");
Deno.env.delete("ANTHROPIC_API_KEY");
const { handle } = await import("../supabase/functions/nudnik/app.ts");
const { addDays, localDateTimeStr, zonedToUtc } = await import("../supabase/functions/nudnik/time.ts");

const tz = "Asia/Jerusalem";
const KEY = "nd-test-repdel-" + "x".repeat(40);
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
const at = (l: string) => zonedToUtc(l, tz).toISOString();
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

await sql`delete from nudnik.users`;
const s = await api("/session", "POST", { tz });
check(s.status === 200, "the account is made", s.data);
await api("/settings", "PUT", { settings: { heads_up: { enabled: false }, summary: { enabled: false }, wrap: { enabled: false }, plan: { enabled: false } } });
async function make(item: Record<string, unknown>) {
  const res = await api("/reminders", "POST", { items: [item] });
  return res.data.reminders[0];
}
const rows = async () => (await api("/state")).data.reminders as any[];
const row = async (id: string) => (await rows()).find((x) => x.id === id);

// The coming Sunday, at least two days ahead, so every time below is in the future.
const today = local(new Date()).slice(0, 10);
let sunday = addDays(today, 2);
while (new Date(`${sunday}T12:00:00Z`).getUTCDay() !== 0) sunday = addDays(sunday, 1);

// ---------------------------------------------------------------- only this time (open)
const trash = await make({
  title: "להוציא את הזבל", due_at: at(`${sunday}T20:00`), repeat: { freq: "weekly", weekdays: [0] },
  subtasks: ["פח ירוק", "פח כתום"],
});
check(trash.repeat?.freq === "weekly" && local(trash.due_at) === `${sunday}T20:00`, "a weekly note, Sunday 20:00", trash);
const ticked = (await api(`/reminders/${trash.id}`, "PATCH", { check: { id: trash.subtasks[0].id, done: true } })).data.reminder;
await sql`update nudnik.reminders set nag_count = 2 where id = ${trash.id}`;

let res = await api(`/reminders/${trash.id}`, "PATCH", { skip: true });
let r = res.data.reminder;
check(res.status === 200 && local(r.due_at) === `${addDays(sunday, 7)}T20:00`, "only this time: the next Sunday comes instead", local(r.due_at));
check(same(r.repeat, trash.repeat), "the series stays as it was", r.repeat);
check(r.done_at === null && r.nag_count === 0 && local(r.next_nag_at) === `${addDays(sunday, 7)}T20:00`, "not done; it nags from its next time", r);
check(r.subtasks.length === 2 && r.subtasks.every((x: any) => !x.done), "its list starts over, unticked", r.subtasks);
check((await rows()).filter((x) => x.title === "להוציא את הזבל").length === 1, "still one note: nothing new was made");

// Undo: back to this Sunday, the list as it was, and the series untouched.
res = await api(`/reminders/${trash.id}`, "PATCH", { unskip: trash.due_at, subtasks: ticked.subtasks });
r = res.data.reminder;
check(res.status === 200 && local(r.due_at) === `${sunday}T20:00`, "undo: back to this Sunday", local(r.due_at));
check(same(r.repeat, trash.repeat), "undo leaves the series' rule alone", r.repeat);
check(r.subtasks[0].done === true && r.subtasks[1].done === false, "undo brings the ticks back", r.subtasks);
check(local(r.next_nag_at) === `${sunday}T20:00`, "it nags at its own time again", r.next_nag_at);

// unskip only does something to an open repeating note.
const plain = await make({ title: "חד פעמי", due_at: at(`${sunday}T10:00`) });
r = (await api(`/reminders/${plain.id}`, "PATCH", { unskip: at(`${sunday}T08:00`) })).data.reminder;
check(local(r.due_at) === `${sunday}T10:00`, "unskip on a note that doesn't repeat changes nothing", local(r.due_at));

// The 31st: the undo of a skip keeps "the 31st", where moving the time by hand would make it "the 28th".
const rent = await make({ title: "שכר דירה", due_at: at("2027-01-31T10:00"), repeat: { freq: "monthly" } });
r = (await api(`/reminders/${rent.id}`, "PATCH", { skip: true })).data.reminder;
check(local(r.due_at) === "2027-02-28T10:00", "monthly on the 31st, skipped: February's last day", local(r.due_at));
const feb = r.due_at;
r = (await api(`/reminders/${rent.id}`, "PATCH", { skip: true })).data.reminder;
check(local(r.due_at) === "2027-03-31T10:00", "skipped again: back to the 31st", local(r.due_at));
r = (await api(`/reminders/${rent.id}`, "PATCH", { unskip: feb })).data.reminder;
check(local(r.due_at) === "2027-02-28T10:00" && r.repeat.day === 31, "undo to February keeps the 31st", { due: local(r.due_at), day: r.repeat.day });
r = (await api(`/reminders/${rent.id}`, "PATCH", { skip: true })).data.reminder;
check(local(r.due_at) === "2027-03-31T10:00", "…so March is the 31st again", local(r.due_at));

// ---------------------------------------------------------------- this time and all after it
// A daily series with two times done: A (done) → B (done) → C (open).
const pillsStart = `${addDays(today, -2)}T08:00`;
const a = await make({ title: "כדורים", due_at: at(pillsStart), repeat: { freq: "daily" } });
const doneA = (await api(`/reminders/${a.id}`, "PATCH", { done: true })).data;
const b = doneA.next;
const doneB = (await api(`/reminders/${b.id}`, "PATCH", { done: true })).data;
const c = doneB.next;
check(Boolean(b && c && !c.done_at), "a series: two times done, the next one open", { b: b?.id, c: c?.id });
const series = async () => (await rows()).filter((x) => x.title === "כדורים").map((x) => x.id);

// Only this time, done: just that one goes; the one before now leads past it.
res = await api(`/reminders/${b.id}`, "DELETE");
check(res.status === 200 && res.data.deleted?.id === b.id && res.data.following === undefined, "deleting one done time deletes just it", res.data);
check(same((await series()).sort(), [a.id, c.id].sort()), "the time before it and the open one stay", await series());
const [link] = await sql`select series_next from nudnik.reminders where id = ${a.id}`;
check(link.series_next === c.id, "the series holds together: the time before leads to the open one", link);

// From a done time on: it and every time after it, the open one too.
res = await api(`/reminders/${a.id}?following=1`, "DELETE");
check(res.status === 200 && res.data.deleted?.id === a.id, "this and all after it: answers with this one", res.data);
check(same(res.data.following?.map((x: any) => x.id), [c.id]), "…and the ones after it, in order", res.data.following);
check((await series()).length === 0, "the whole series from there on is gone", await series());
check(res.data.deleted.done_at !== null && res.data.deleted.repeat?.freq === "daily", "what came back is enough for an undo", res.data.deleted);

// Undo: the app makes them again with their own ids.
const back = await api("/reminders", "POST", { items: [res.data.deleted, ...res.data.following] });
check(back.status === 201 && same(back.data.reminders.map((x: any) => x.id).sort(), [a.id, c.id].sort()), "undo brings them back", back.data);
check(Boolean((await row(a.id))?.done_at) && !(await row(c.id))?.done_at, "the done one done, the open one open", null);

// An open time with times done before it: from here on is just it; the ones before stay.
const gym = await make({ title: "אימון", due_at: at(`${addDays(today, -1)}T07:00`), repeat: { freq: "daily" } });
const gymNext = (await api(`/reminders/${gym.id}`, "PATCH", { done: true })).data.next;
res = await api(`/reminders/${gymNext.id}?following=1`, "DELETE");
check(res.status === 200 && same(res.data.following, []), "an open time: nothing after it to delete", res.data);
const gymLeft = (await rows()).filter((x) => x.title === "אימון");
check(gymLeft.length === 1 && gymLeft[0].id === gym.id && gymLeft[0].done_at, "the times already done stay as they were", gymLeft);

// Not found, and other accounts' notes, stay not found.
res = await api(`/reminders/${crypto.randomUUID()}?following=1`, "DELETE");
check(res.status === 404, "an unknown note: 404", res.status);

await sql.end();
if (failures) {
  console.error(`${failures} failed`);
  Deno.exit(1);
}
