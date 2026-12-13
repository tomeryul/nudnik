// "תקוע?" and the search. A reminder put off again and again counts its times, and one
// tap breaks it into steps for its list (the notifications then say which step is next).
// The search finds done ones from long ago, and a question gets an answer and changes to
// confirm, never made by itself. Runs the function in-process against the local database,
// with the offline stand-in for Claude:
//
//   deno run -A tests/stuck_ask_test.ts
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
const { handle, nagBody, nagUrl, stuckLine, isStuck, STUCK_AFTER, STUCK_QUESTION } = await import("../supabase/functions/nudnik/app.ts");

const tz = "Asia/Jerusalem";
const KEY = "nd-test-stuck-" + "x".repeat(40);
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

const [signupBefore] = await sql`select value from nudnik.config where key = 'signup_mode'`;
await sql`insert into nudnik.config (key, value) values ('signup_mode', 'open') on conflict (key) do update set value = 'open'`;
await sql`delete from nudnik.users`;
check((await api("/session", "POST", { tz })).status === 200, "the account is made");
await api("/settings", "PUT", { settings: { quiet: { enabled: false } } });

// ---------------------------------------------------------------- counting the times it was put off
const garage = (await api("/reminders", "POST", { items: [{ title: "לסדר את המחסן", due_at: inHours(-1) }] })).data.reminders[0];
check(garage.postponed === 0, "a new reminder was never put off", garage.postponed);
let r = (await api(`/reminders/${garage.id}`, "PATCH", { snooze_min: 60 })).data.reminder;
check(r.postponed === 1, "״אחר כך״ puts it off once", r.postponed);
r = (await api(`/reminders/${garage.id}`, "PATCH", { due_at: inHours(26) })).data.reminder;
check(r.postponed === 2, "moving its time later, twice", r.postponed);
r = (await api(`/reminders/${garage.id}`, "PATCH", { due_at: inHours(25) })).data.reminder;
check(r.postponed === 2, "moving it earlier is not putting it off", r.postponed);
r = (await api(`/reminders/${garage.id}`, "PATCH", { title: "לסדר את המחסן בבית" })).data.reminder;
check(r.postponed === 2, "nor is renaming it", r.postponed);
await api(`/reminders/${garage.id}/progress`, "POST", { text: "התחלתי, אמשיך מחר" });
r = (await api("/state")).data.reminders.find((x: any) => x.id === garage.id);
check(r.postponed === 2, "a progress update is progress, not putting it off", r.postponed);
r = (await api(`/reminders/${garage.id}`, "PATCH", { snooze_until: inHours(50) })).data.reminder;
check(r.postponed === STUCK_AFTER, `the ${STUCK_AFTER}rd time: stuck`, r.postponed);

// ---------------------------------------------------------------- breaking it into steps
const before = Date.now();
let res = await api(`/reminders/${garage.id}/steps`, "POST", {});
check(res.status === 200 && res.data.steps.length >= 3, "Claude breaks it into steps", res.data);
r = res.data.reminder;
check(r.subtasks.length === res.data.steps.length && r.subtasks.every((x: any, i: number) => x.text === res.data.steps[i] && !x.done),
  "the steps are its list", r.subtasks);
check(r.progress === `הצעד הבא: ${res.data.steps[0]}`, "the notifications say which step is next", r.progress);
check(r.postponed === 0, "and the count starts over", r.postponed);
const firstAt = new Date(r.due_at).getTime() - before;
check(firstAt > 25 * 60_000 && firstAt < 35 * 60_000 && r.nag_count === 0, "the first step comes up in half an hour", r.due_at);
const body = nagBody({ ...r, nag_count: 0 });
check(body.includes(`📝 הצעד הבא: ${res.data.steps[0]}`) && body.includes("📋"), "the notification names the next step", body);
r = (await api(`/reminders/${garage.id}`, "PATCH", { check: { id: r.subtasks[0].id, done: true } })).data.reminder;
check(r.progress === `הצעד הבא: ${res.data.steps[1]}` && !r.done_at, "a tick moves on to the next step", r.progress);
const [{ ai_calls }] = await sql`select ai_calls from nudnik.users`;
check(ai_calls >= 1, "breaking it down counts as a call to Claude", ai_calls);

// A reminder with a list: the first open item is the one it is stuck on, and steps take its place.
const pack = (await api("/reminders", "POST", {
  items: [{ title: "לארוז לטיסה", due_at: inHours(48), subtasks: ["דרכון", "לקנות מתאם לחשמל", "מטען"] }],
})).data.reminders[0];
await api(`/reminders/${pack.id}`, "PATCH", { check: { id: pack.subtasks[0].id, done: true } });
res = await api(`/reminders/${pack.id}/steps`, "POST", {});
const texts = res.data.reminder.subtasks.map((x: any) => x.text);
check(texts[0] === "דרכון" && texts.at(-1) === "מטען" && !texts.includes("לקנות מתאם לחשמל") && texts[1].includes("לקנות מתאם לחשמל"),
  "steps replace the open item it is stuck on; the rest of the list stays", texts);
const done = (await api("/reminders", "POST", { items: [{ title: "משהו שנגמר", due_at: inHours(-2) }] })).data.reminders[0];
await api(`/reminders/${done.id}`, "PATCH", { done: true });
check((await api(`/reminders/${done.id}/steps`, "POST", {})).status === 409, "nothing to break down in a done reminder");

// ---------------------------------------------------------------- "לוותר, לפרק או לקבוע שעה אמיתית?"
const gym = (await api("/reminders", "POST", { items: [{ title: "להירשם לחדר כושר", due_at: inHours(1) }] })).data.reminders[0];
for (const n of [3, 5]) await api(`/reminders/${gym.id}`, "PATCH", { due_at: inHours(n) });
r = (await api("/state")).data.reminders.find((x: any) => x.id === gym.id);
check(!isStuck(r) && !stuckLine(r) && nagUrl(r) === `./?r=${gym.id}&update=1`,
  "put off twice: no question yet, a tap still opens \"מה התקדם?\"", [r.postponed, nagUrl(r)]);
r = (await api(`/reminders/${gym.id}`, "PATCH", { snooze_until: inHours(8) })).data.reminder;
check(isStuck(r) && r.postponed === STUCK_AFTER, "the third time: stuck", r.postponed);
let asks = nagBody({ ...r, nag_count: 0 });
check(asks === `⏰ הגיע הזמן!\n🤔 נדחה כבר 3 פעמים. ${STUCK_QUESTION}`, "its notification asks what to do with it", asks);
asks = nagBody({ ...r, nag_count: 4, subtasks: [{ id: "aaaa1111", text: "לבחור מכון", done: false }] });
check(asks.includes(`\n🤔 נדחה כבר 3 פעמים. ${STUCK_QUESTION}\n📋`), "every nag asks, above what's left on its list", asks);
check(nagUrl(r) === `./?r=${gym.id}&stuck=1`, "a tap on it opens the question in the app", nagUrl(r));
check(!stuckLine({ ...r, done_at: new Date() }), "a done one asks nothing");
// A real time, earlier than the last "later": it is its time now, and the count starts over.
const real = inHours(6);
r = (await api(`/reminders/${gym.id}`, "PATCH", { real_time: real })).data.reminder;
check(new Date(r.due_at).toISOString() === real && new Date(r.next_nag_at).toISOString() === real && r.nag_count === 0,
  "a real time is its time, even before the last one", [r.due_at, r.next_nag_at, r.nag_count]);
check(r.postponed === 0 && !isStuck(r) && !stuckLine(r), "picking it is not putting it off: the count starts over", r.postponed);
r = (await api(`/reminders/${gym.id}`, "PATCH", { real_time: inHours(30) })).data.reminder;
check(r.postponed === 0, "nor is a later real time", r.postponed);
check((await api(`/reminders/${gym.id}`, "PATCH", { real_time: "מחר" })).status === 400, "a real time must be a time");
// A repeating one: only this time moves; its series keeps its days and hour.
const run = (await api("/reminders", "POST", {
  items: [{ title: "לרוץ", due_at: inHours(2), repeat: { freq: "weekly", every: 1 } }],
})).data.reminders[0];
for (const n of [3, 4, 5]) await api(`/reminders/${run.id}`, "PATCH", { snooze_until: inHours(n) });
const runAt = inHours(7);
r = (await api(`/reminders/${run.id}`, "PATCH", { real_time: runAt })).data.reminder;
check(JSON.stringify(r.repeat) === JSON.stringify(run.repeat), "a repeating one keeps its series", [run.repeat, r.repeat]);
check(new Date(r.due_at).toISOString() === runAt && r.postponed === 0, "…and only this time moves", [r.due_at, r.postponed]);
// Done already: nothing to keep.
await api(`/reminders/${gym.id}`, "PATCH", { done: true });
const doneAt = (await api("/state")).data.reminders.find((x: any) => x.id === gym.id).due_at;
r = (await api(`/reminders/${gym.id}`, "PATCH", { real_time: inHours(50) })).data.reminder;
check(r.due_at === doneAt, "a done one keeps its time", [doneAt, r.due_at]);

// ---------------------------------------------------------------- the search
const arnona = (await api("/reminders", "POST", { items: [{ title: "לשלם ארנונה", notes: "דרך האתר של העירייה", due_at: inHours(-24 * 60) }] })).data.reminders[0];
await api(`/reminders/${arnona.id}`, "PATCH", { done: true });
await sql`update nudnik.reminders set done_at = now() - interval '58 days' where id = ${arnona.id}`;
await api("/reminders", "POST", { items: [{ title: "לשלם ארנונה לחודש הבא", due_at: inHours(30) }] });
check(!(await api("/state")).data.reminders.some((x: any) => x.id === arnona.id), "a reminder done two months ago is not in the app's state");
let found = (await api(`/search?q=${encodeURIComponent("ארנונה")}`)).data.reminders;
check(found.length === 2 && found[0].done_at === null && found[1].id === arnona.id, "the search finds it, open ones first", found.map((x: any) => x.title));
found = (await api(`/search?q=${encodeURIComponent("העירייה ארנונה")}`)).data.reminders;
check(found.length === 1 && found[0].id === arnona.id, "every word must match, in the notes too", found.map((x: any) => x.title));
found = (await api(`/search?q=${encodeURIComponent("מתאם")}`)).data.reminders;
check(found.length === 1 && found[0].id === pack.id, "…and in the list", found.map((x: any) => x.title));
check((await api(`/search?q=${encodeURIComponent("100%_")}`)).data.reminders.length === 0, "% and _ are plain characters");
// Only the words of the list count, not how it is stored (its ids, "text", "done", true/false).
const idBit = pack.subtasks[0].id.slice(0, 4);
for (const q of ["text", "done", "false", idBit]) {
  found = (await api(`/search?q=${encodeURIComponent(q)}`)).data.reminders;
  check(!found.some((x: any) => x.id === pack.id), `a search for "${q}" doesn't find a note by its list's insides`, found.map((x: any) => x.title));
}
// Like the search on the phone: "בארנונה" finds "ארנונה" (a one-letter prefix of a longer word).
found = (await api(`/search?q=${encodeURIComponent("בארנונה")}`)).data.reminders;
check(found.some((x: any) => x.id === arnona.id), "a word with a prefix finds the old one too, like on the phone", found.map((x: any) => x.title));
found = (await api(`/search?q=${encodeURIComponent("למתאם")}`)).data.reminders;
check(found.length === 1 && found[0].id === pack.id, "…in the list too", found.map((x: any) => x.title));

// ---------------------------------------------------------------- a question
res = await api("/ask", "POST", { text: "מתי שילמתי ארנונה?" });
check(res.status === 200 && res.data.answer.includes("סומן בוצע") && res.data.reminders[0]?.id === arnona.id,
  "a question about a done one: when it was done", res.data);
// Friday's two reminders, moved to Sunday: only suggested.
const fri = (() => {
  const d = new Date();
  for (let i = 1; i <= 7; i++) {
    const x = new Date(d.getTime() + i * 86_400_000);
    if (new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short" }).format(x) === "Fri") return x.toISOString().slice(0, 10);
  }
  return "";
})();
const challah = (await api("/reminders", "POST", { items: [{ title: "לקנות חלה", due_at: `${fri}T09:00:00Z` }] })).data.reminders[0];
const flowers = (await api("/reminders", "POST", { items: [{ title: "לקנות פרחים", due_at: `${fri}T10:00:00Z` }] })).data.reminders[0];
res = await api("/ask", "POST", { text: "תזיז את כל מה שבשישי לראשון" });
const moves = res.data.actions ?? [];
check(moves.length === 2 && moves.every((a: any) => a.action === "move" && a.due_at && a.title)
    && moves.some((a: any) => a.reminder_id === challah.id) && moves.some((a: any) => a.reminder_id === flowers.id),
  "a change request comes back as moves to confirm", res.data);
const sunday = moves.find((a: any) => a.reminder_id === challah.id)?.due_at;
check(sunday && new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short" }).format(new Date(sunday)) === "Sun"
    && sunday.slice(11, 16) === "09:00", "to Sunday, at the same hour", sunday);
const still = (await api("/state")).data.reminders.find((x: any) => x.id === challah.id);
check(still.due_at.slice(0, 10) === fri, "nothing changed before the user confirms", still.due_at);
check((await api("/ask", "POST", { text: "" })).status === 400, "an empty question is refused");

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
