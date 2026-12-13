// "לפרק לצעדים": a big goal ("לארגן יום הולדת", "לסדר את הדירה") becomes steps in its
// list, each with its time. The note comes up at its next step's time, and every tick
// moves it on to the one after. Runs the function in-process against the local database,
// with the offline stand-in for Claude:
//
//   deno run -A tests/plan_steps_test.ts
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
Deno.env.set("NUDNIK_FAKE_AI_MODULE", new URL("../web/parse-heuristic.js", import.meta.url).href);
Deno.env.delete("ANTHROPIC_API_KEY");
const { handle, nagBody, runTick, cleanSubtasks, freshSubtasks } = await import("../supabase/functions/nudnik/app.ts");
const { timeSteps, PLAN_SYSTEM } = await import("../supabase/functions/nudnik/ai.ts");

// ---------------------------------------------------------------- the times, as code checks them
const steps = (...when: (string | null)[]) => when.map((w, i) => ({ text: `צעד ${i + 1}`, when: w }));
const at = (s: { at_local: string | null }[]) => s.map((x) => x.at_local);
const NOW = "2026-12-13T14:10";
const quiet = { from: "22:30", to: "07:30" };
let t = timeSteps(steps("2026-12-13T15:00", "2026-12-14T19:00", "2026-12-16T10:00"), NOW, { quiet });
check(JSON.stringify(at(t)) === JSON.stringify(["2026-12-13T15:00", "2026-12-14T19:00", "2026-12-16T10:00"]), "good times stay as they are", at(t));
t = timeSteps(steps("2026-12-13T14:12", "2026-12-14T19:00"), NOW, { quiet });
check(t[0].at_local === "2026-12-13T14:45" && t[1].at_local === "2026-12-14T19:00",
  "a first step too soon (or with none) comes up in half an hour, on a quarter hour", at(t));
t = timeSteps(steps(null, null), "2026-12-13T22:20", { quiet });
check(t[0].at_local === "2026-12-14T07:30" && t[1].at_local === null, "…and never in the quiet hours", at(t));
t = timeSteps(steps("2026-12-13T15:00", "2026-12-13T23:15", "2026-12-14T19:00"), NOW, { quiet });
check(t[1].at_local === "2026-12-14T07:30", "a step Claude put in the quiet hours moves to when they end", at(t));
t = timeSteps(steps("2026-12-13T15:00", "2026-12-15T19:00", "2026-12-14T19:00", "2026-12-16T19:00"), NOW, { quiet });
check(t[2].at_local === null && t[3].at_local === "2026-12-16T19:00", "a step out of order loses its time (it follows the one before)", at(t));
t = timeSteps(steps("2026-12-13T15:00", "2026-12-20T19:00", "2026-12-26T10:00"), NOW, { quiet, due_local: "2026-12-24T17:00" });
check(t[1].at_local === "2026-12-20T19:00" && t[2].at_local === "2026-12-24T17:00", "no step after the task's own time", at(t));
t = timeSteps(steps("2026-12-13T15:00", "nonsense", "2026-12-13"), NOW, { quiet });
check(t[1].at_local === null && t[2].at_local === null, "anything that isn't a local time is dropped", at(t));
t = timeSteps(steps("2026-12-13T15:00", "2026-12-14T19:00"), NOW, { quiet, timed: false });
check(t.every((x) => x.at_local === null), "a task without a time of its own gets steps without times", at(t));
t = timeSteps(steps(null, "2026-12-13T14:30"), NOW, { quiet, due_local: "2026-12-13T14:35" });
check(t[0].at_local === "2026-12-13T14:35", "a task due very soon: the first step at its time, not after it", at(t));
check(PLAN_SYSTEM.length < 6000, "the instructions stay short", PLAN_SYSTEM.length);

// The list keeps a step's time; the next time of a repeating note starts without them.
const kept = cleanSubtasks([{ id: "abcd1234", text: "א", done: false, at: "2026-12-14T17:00:00.000Z" }, { text: "ב", at: "not a time" }])!;
check(kept[0].at === "2026-12-14T17:00:00.000Z" && kept[1].at === undefined, "a step's time is kept, a bad one dropped", kept);
check(freshSubtasks(kept).every((x) => !("at" in x) && !x.done), "a repeating note's next time has no step times", freshSubtasks(kept));

// ---------------------------------------------------------------- the account
const tz = "Asia/Jerusalem";
const KEY = "nd-test-plan-" + "x".repeat(40);
async function api(path: string, method = "GET", body?: unknown) {
  const res = await handle(new Request(`http://local/functions/v1/nudnik${path}`, {
    method,
    headers: { "x-nudnik-key": KEY, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }));
  const text = await res.text();
  return { status: res.status, data: text.trim() ? JSON.parse(text) : null };
}
const inHours = (n: number) => new Date(Date.now() + n * 3600_000).toISOString();
const ms = (iso: string | null) => (iso ? new Date(iso).getTime() : NaN);

const [signupBefore] = await sql`select value from nudnik.config where key = 'signup_mode'`;
await sql`insert into nudnik.config (key, value) values ('signup_mode', 'open') on conflict (key) do update set value = 'open'`;
await sql`delete from nudnik.users`;
check((await api("/session", "POST", { tz })).status === 200, "the account is made");
await api("/settings", "PUT", { settings: { quiet: { enabled: false } } });

// ---------------------------------------------------------------- a big goal with a date
const party = (await api("/reminders", "POST", { items: [{ title: "לארגן יום הולדת לנועה", due_at: inHours(24 * 10) }] })).data.reminders[0];
await api(`/reminders/${party.id}`, "PATCH", { snooze_until: inHours(24 * 10 + 2) }); // put off once
let res = await api(`/reminders/${party.id}/steps`, "POST", { plan: true });
check(res.status === 200 && res.data.steps.length >= 3, "Claude plans it in steps", res.data);
let r = res.data.reminder;
const plan = res.data.plan as { text: string; at: string | null }[];
check(r.subtasks.length === plan.length && r.subtasks.every((x: any, i: number) => x.text === plan[i].text && !x.done && (x.at ?? null) === plan[i].at),
  "the steps, with their times, are its list", r.subtasks);
const times = plan.map((x) => x.at).filter(Boolean) as string[];
check(times.length >= 3 && times.every((x, i) => i === 0 || ms(x) >= ms(times[i - 1])), "the steps have times, in order", times);
check(times.every((x) => ms(x) > Date.now() && ms(x) <= ms(party.due_at) + 3600_000 * 2), "all of them ahead, none after its date", times);
check(ms(r.due_at) === ms(plan[0].at) && ms(r.next_nag_at) === ms(plan[0].at) && r.nag_count === 0,
  "the note comes up at the first step's time", { due: r.due_at, first: plan[0].at });
check(r.progress === `הצעד הבא: ${plan[0].text}` && r.postponed === 0, "the notifications say which step is next; the count starts over", r);
check(nagBody({ ...r, nag_count: 0 }).includes(`📝 הצעד הבא: ${plan[0].text}`), "the notification names the step");

// A tick: on to the next step's time, not counted as putting it off.
r = (await api(`/reminders/${party.id}`, "PATCH", { check: { id: r.subtasks[0].id, done: true } })).data.reminder;
check(ms(r.due_at) === ms(plan[1].at) && r.nag_count === 0 && !r.done_at, "a tick moves the note to the next step's time", r.due_at);
check(r.progress === `הצעד הבא: ${plan[1].text}` && r.postponed === 0, "…names that step, and isn't a put-off", r);
// Taken back right away: back to the first step's time (still ahead).
r = (await api(`/reminders/${party.id}`, "PATCH", { check: { id: r.subtasks[0].id, done: false } })).data.reminder;
check(ms(r.due_at) === ms(plan[0].at), "unticking goes back to that step's time", r.due_at);
// The next step's time changed by hand (the list saved as a whole): the note follows.
const later = new Date(ms(plan[0].at) + 3 * 3600_000).toISOString();
let list = r.subtasks.map((x: any, i: number) => (i === 0 ? { ...x, at: later } : x));
r = (await api(`/reminders/${party.id}`, "PATCH", { subtasks: list })).data.reminder;
check(ms(r.due_at) === ms(later) && r.subtasks[0].at === later, "a step's new time moves the note with it", r.due_at);
// Its time set by hand wins over the step's.
const mine = inHours(5);
r = (await api(`/reminders/${party.id}`, "PATCH", { due_at: mine, subtasks: list })).data.reminder;
check(ms(r.due_at) === ms(mine), "a time set by hand is kept", r.due_at);
// A step whose time has passed doesn't pull the note back.
list = r.subtasks.map((x: any, i: number) => (i === 0 ? { ...x, at: inHours(-3) } : x));
r = (await api(`/reminders/${party.id}`, "PATCH", { subtasks: list })).data.reminder;
check(ms(r.due_at) === ms(mine), "a step time already passed leaves the note's time alone", r.due_at);
// Ticking every step closes the note, like "בוצע".
for (const x of r.subtasks) r = (await api(`/reminders/${party.id}`, "PATCH", { check: { id: x.id, done: true } })).data.reminder;
check(Boolean(r.done_at) && r.progress === null, "the last step closes it", r);
check((await api(`/reminders/${party.id}/steps`, "POST", { plan: true })).status === 409, "nothing to plan in a done note");

// ---------------------------------------------------------------- a goal with no date, and the undo
const flat = (await api("/reminders", "POST", { items: [{ title: "לסדר את הדירה", notes: "לפני שההורים באים", due_at: null }] })).data.reminders[0];
check(!flat.due_at, "a note with no time");
res = await api(`/reminders/${flat.id}/steps`, "POST", { plan: true });
r = res.data.reminder;
check(res.status === 200 && Boolean(r.due_at) && ms(r.due_at) === ms(res.data.plan[0].at), "planning gives it a time: the first step's", r.due_at);
check(ms(r.due_at) - Date.now() < 2 * 3600_000, "the first step is soon", r.due_at);
// "ביטול": the list, the time and where it stood come back, and it's not a put-off.
r = (await api(`/reminders/${flat.id}`, "PATCH", { subtasks: [], due_at: null, progress: null, restore: true })).data.reminder;
check(r.subtasks.length === 0 && r.due_at === null && r.progress === null && r.postponed === 0, "the undo puts it back as it was", r);
const soon = (await api("/reminders", "POST", { items: [{ title: "לשפץ את המרפסת", due_at: inHours(30) }] })).data.reminders[0];
await api(`/reminders/${soon.id}/progress`, "POST", { text: "קיבלתי הצעת מחיר אחת" });
const before = (await api("/state")).data.reminders.find((x: any) => x.id === soon.id);
res = await api(`/reminders/${soon.id}/steps`, "POST", { plan: true });
check(ms(res.data.reminder.due_at) < ms(soon.due_at), "planning moves it earlier, to its first step", res.data.reminder.due_at);
r = (await api(`/reminders/${soon.id}`, "PATCH", { subtasks: [], due_at: before.due_at, progress: before.progress, restore: true })).data.reminder;
check(ms(r.due_at) === ms(soon.due_at) && r.progress === before.progress && r.postponed === 0,
  "…and the undo moves it back later without counting a put-off, with its progress line", r);

// ---------------------------------------------------------------- notes without a time of their own
const weekly = (await api("/reminders", "POST", {
  items: [{ title: "לנקות את הבית", due_at: inHours(20), repeat: { freq: "weekly", interval: 1 } }],
})).data.reminders[0];
res = await api(`/reminders/${weekly.id}/steps`, "POST", { plan: true });
r = res.data.reminder;
check(res.status === 200 && r.subtasks.length >= 3 && r.subtasks.every((x: any) => !x.at), "a repeating note gets steps without times", r.subtasks);
check(ms(r.due_at) === ms(weekly.due_at), "…and keeps its own time", r.due_at);
const place = (await api("/reminders", "POST", { items: [{ title: "לסדר את המחסן", place: "arrive:home" }] })).data.reminders[0];
res = await api(`/reminders/${place.id}/steps`, "POST", { plan: true });
check(res.status === 200 && res.data.reminder.subtasks.every((x: any) => !x.at) && res.data.reminder.place === "arrive:home",
  "a note that waits for a place keeps waiting, steps without times", res.data.reminder);

// A repeating note's missed time rolls on: its list starts over, without step times.
await sql`update nudnik.reminders set subtasks = ${sql.json([{ id: "abcd1234", text: "א", done: true, at: inHours(-30) }] as any)},
  due_at = now() - interval '8 days', next_nag_at = null,
  repeat = repeat || jsonb_build_object('anchor', to_char(now() - interval '9 days', 'YYYY-MM-DD')) where id = ${weekly.id}`;
await runTick(sql);
const [rolled] = await sql`select subtasks from nudnik.reminders where id = ${weekly.id}`;
check(rolled.subtasks.length === 1 && rolled.subtasks[0].done === false && !("at" in rolled.subtasks[0]), "rolled on: unticked, no step time", rolled.subtasks);

// A list with open items: the first open one is broken down, the rest stay.
const pack = (await api("/reminders", "POST", {
  items: [{ title: "לארגן את הטיול לצפון", due_at: inHours(24 * 5), subtasks: ["להזמין צימר", "לתכנן מסלול"] }],
})).data.reminders[0];
res = await api(`/reminders/${pack.id}/steps`, "POST", { plan: true });
const texts = res.data.reminder.subtasks.map((x: any) => x.text);
check(texts.at(-1) === "לתכנן מסלול" && !texts.includes("להזמין צימר") && texts[0].includes("להזמין צימר"),
  "steps take the place of the first open item; the rest of the list stays", texts);

// The old "תקוע?" call (no body) is unchanged: steps without times, the first in half an hour.
const stuck = (await api("/reminders", "POST", { items: [{ title: "להגיש את הדוח", due_at: inHours(-1) }] })).data.reminders[0];
res = await api(`/reminders/${stuck.id}/steps`, "POST", {});
check(res.status === 200 && res.data.reminder.subtasks.every((x: any) => !x.at) && !("plan" in res.data), "״תקוע?״ works as before", res.data);

// Counted as Claude calls, under "steps" in the tokens.
const [{ ai_calls }] = await sql`select ai_calls from nudnik.users`;
check(ai_calls >= 6, "each plan counts as a call to Claude", ai_calls);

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
