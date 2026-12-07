// Without a connection, deleting only this time of a repeating note (a skip) shows at once:
// the app moves it to its next time, roughly, until the server's answer comes. And back on undo.
//   deno run -A tests/outbox_skip_test.ts
import { applyOp, roughNext } from "../web/outbox.js";

let failures = 0;
const check = (ok: boolean, msg: string, got?: unknown) => {
  console.log(ok ? "✔" : "✘", msg, ok || got === undefined ? "" : JSON.stringify(got));
  if (!ok) failures++;
};
const day = (iso: string) => new Date(iso).getDay();

// Sunday 6.12.2026, 10:30 in the local zone of the machine; the times below are local too.
const now = new Date(2026, 11, 6, 10, 30);
const sunday20 = new Date(2026, 11, 6, 20, 0).toISOString();

const sundays = { freq: "weekly", every: 1, weekdays: [0] };
check(new Date(roughNext(sundays, sunday20, now)).getDate() === 13, "weekly on Sunday: the next Sunday", roughNext(sundays, sunday20, now));
const sunTue = { freq: "weekly", every: 1, weekdays: [0, 2] };
check(day(roughNext(sunTue, sunday20, now)) === 2, "Sundays and Tuesdays: Tuesday comes next", roughNext(sunTue, sunday20, now));
const daily = { freq: "daily", every: 1 };
const lastWeek = new Date(2026, 10, 29, 8, 0).toISOString();
const n = new Date(roughNext(daily, lastWeek, now));
check(n > now && n.getDate() === 7 && n.getHours() === 8, "daily, from long ago: the next one after now", n);
check(new Date(roughNext({ freq: "monthly", every: 1 }, sunday20, now)).getMonth() === 0, "monthly: next month");

const r = {
  id: "a", title: "זבל", due_at: sunday20, next_nag_at: sunday20, done_at: null, nag_count: 3, repeat: sundays,
  subtasks: [{ id: "s1", text: "פח ירוק", done: true }, { id: "s2", text: "פח כתום", done: false }],
};
let list = applyOp([r], { kind: "update", id: "a", patch: { skip: true } }, now);
check(new Date(list[0].due_at).getDate() === 13 && list[0].nag_count === 0, "a skip offline: the next time shows at once", list[0]);
check(list[0].subtasks.every((x: any) => !x.done), "its list unticked", list[0].subtasks);
check(r.due_at === sunday20, "the list it came from is untouched");
list = applyOp(list, { kind: "update", id: "a", patch: { unskip: sunday20, subtasks: r.subtasks } }, now);
check(list[0].due_at === sunday20 && list[0].subtasks[0].done === true, "undo offline: back, with its ticks", list[0]);
const once = { ...r, id: "b", repeat: null };
list = applyOp([once], { kind: "update", id: "b", patch: { skip: true } }, now);
check(list[0].due_at === sunday20, "a note that doesn't repeat: a skip does nothing");
list = applyOp([r, once], { kind: "delete", id: "a", following: true }, now);
check(list.length === 1 && list[0].id === "b", "from here on, offline: this one leaves the list");

if (failures) {
  console.error(`${failures} failed`);
  Deno.exit(1);
}
