// A reminder with a list ("רשימת אריזה"): items ticked one by one, the last tick closes
// it, a repeat starts the list over, and the notifications say what's left. Also: the
// nags are fixed lines and the early heads-ups are rules in code, so a tick never calls
// Claude (tomer, Dec 5 2026). Runs the function in-process against the local database:
//
//   deno run -A tests/subtasks_test.ts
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
// The parser in this test is the offline one; no Claude anywhere, and the tick must not need it.
Deno.env.set("NUDNIK_FAKE_AI", "1");
Deno.env.set("NUDNIK_FAKE_AI_MODULE", new URL("../web/parse-heuristic.js", import.meta.url).href);
Deno.env.delete("ANTHROPIC_API_KEY");
const { handle, runTick, nagBody, nagLine, listLine, cleanSubtasks, VOICES } = await import("../supabase/functions/nudnik/app.ts");
const { localDateTimeStr } = await import("../supabase/functions/nudnik/time.ts");

const tz = "Asia/Jerusalem";
const KEY = "nd-test-subtasks-" + "x".repeat(40);
async function api(path: string, method = "GET", body?: unknown) {
  const res = await handle(new Request(`http://local/functions/v1/nudnik${path}`, {
    method,
    headers: { "x-nudnik-key": KEY, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }));
  const text = await res.text();
  return { status: res.status, data: text.trim() ? JSON.parse(text) : null };
}
const days = (n: number, h = 10) => {
  const d = new Date(Date.now() + n * 86_400_000);
  d.setUTCHours(h - 2, 0, 0, 0); // about h:00 in Israel
  return d.toISOString();
};

// ---------------------------------------------------------------- notification text, no Claude
check(nagBody({ nag_count: 0, nag_lines: [], notes: null }) === "⏰ הגיע הזמן!", "first notification unchanged");
const lines = [1, 2, 3, 4, 5, 9].map((n) => nagLine(n, "0f8fad5b-d9cb-469f-a165-70867728950e"));
check(lines.every((l) => l && l.length <= 70), "a fixed line for every nag", lines);
check(new Set(lines).size === lines.length, "no line twice in a row of nags", lines);
check(nagLine(1, "a") !== nagLine(1, "b") || nagLine(1, "c") !== nagLine(1, "a"), "different reminders get different variants");
check(!lines.some((l) => /(?:^|\s)(?:אתה|את)(?:\s|$)|תתקשר|תעשה|תסיים/.test(l)), "no gendered 'you'", lines);
// The voices (settings ← "איך הוא מציק"): fixed lines too, and the classic one is what nobody picked.
for (const [key, v] of Object.entries(VOICES) as [string, any][]) {
  const all = [v.now, v.alone, ...v.steps.flat(), ...v.loop];
  check(v.steps.length === 3 && v.steps.every((x: string[]) => x.length === 3) && v.loop.length >= 6, `${key}: three steps of three, and a loop`);
  check(all.every((l) => l && l.length <= 70) && new Set(all).size === all.length, `${key}: short lines, none twice`, all);
  // "את" only as the object marker ("סוגרים את זה"), never as "you".
  check(!all.some((l) => /(?:^|\s)אתה(?:\s|$)|(?:^|\s)את(?!\s+(?:זה|שלהם))(?:[\s,.?!]|$)|תתקשר|תעשה|תסיים|תעשי|תסיימי/.test(l)),
    `${key}: no gendered 'you'`, all.filter((l) => /(?:^|\s)את(?:\s|$)/.test(l)));
  const run = [1, 2, 3, 4, 5, 9].map((n) => nagLine(n, "0f8fad5b-d9cb-469f-a165-70867728950e", key));
  check(new Set(run).size === run.length && run.every((l) => all.includes(l)), `${key}: its own lines, in order`, run);
  check(nagBody({ nag_count: 0, nag_lines: [], notes: "בתיק" }, null, key) === `⏰ ${v.now} · בתיק`, `${key}: its first notification`);
}
check(nagLine(4, "x", "nonsense") === nagLine(4, "x") && nagLine(4, "x", "classic") === nagLine(4, "x"), "no voice, or an unknown one: the classic nudnik");
check(nagBody({ nag_count: 0, nag_lines: [], notes: null }, null, "coach") === "⏰ הגיע הזמן! יאללה, מתחילים 💪", "the coach starts the workout");
check(nagBody({ nag_count: 2, nag_lines: ["א", "ב", "ג", "ד"], notes: null }) === "ב", "an older reminder keeps Claude's lines");
check(nagBody({ nag_count: 6, nag_lines: ["א", "ב", "ג", "ד"], notes: null, id: "x" }) === nagLine(6, "x"), "…and fixed lines after them");
const list = [{ id: "a1b2", text: "חליפה", done: true }, { id: "c3d4", text: "גרביים", done: false }, { id: "e5f6", text: "מטען", done: false }];
check(listLine(list) === "\n📋 נשארו 2 מתוך 3: גרביים, מטען", "what's left on the list", listLine(list));
check(listLine(list.map((x) => ({ ...x, done: false }))) === "\n📋 3 פריטים: חליפה, גרביים, מטען", "a fresh list", listLine(list.map((x) => ({ ...x, done: false }))));
check(nagBody({ nag_count: 0, nag_lines: [], notes: "בתיק הגדול", subtasks: list }) === "⏰ הגיע הזמן!\n📋 נשארו 2 מתוך 3: גרביים, מטען", "first notification: the list instead of notes");
const long = Array.from({ length: 12 }, (_, i) => ({ id: `id${i}aa`, text: `פריט ארוך מספר ${i + 1}`, done: false }));
check(listLine(long).length < 90 && listLine(long).endsWith("…"), "a long list is cut", listLine(long));
const cleaned = cleanSubtasks(["  חליפה ", "", { text: "גרביים", done: true, id: "bad id!" }, 5])!;
check(cleaned.length === 2 && cleaned[0].text === "חליפה" && cleaned[1].done && /^[a-z0-9]{8}$/.test(cleaned[1].id), "lists are cleaned", cleaned);

// ---------------------------------------------------------------- the API
const [signupBefore] = await sql`select value from nudnik.config where key = 'signup_mode'`;
await sql`insert into nudnik.config (key, value) values ('signup_mode', 'open') on conflict (key) do update set value = 'open'`;
await sql`delete from nudnik.users`;
const s = await api("/session", "POST", { tz });
check(s.status === 200, "the account is made", s.data);
await api("/settings", "PUT", {
  settings: { summary: { enabled: false }, wrap: { enabled: false }, heads_up: { enabled: true }, plan: { enabled: false } },
});

// The offline parser turns a list into one reminder with subtasks (Claude does the same, by its instructions).
const parsed = await api("/parse", "POST", { text: "לארוז לחתונה מחר: חליפה, 3 חולצות, גרביים ומטען", tz });
check(parsed.status === 200 && parsed.data.items.length === 1 && parsed.data.items[0].subtasks.length === 4,
  "a packing list is one reminder with its items", parsed.data);
check(!("nag_lines" in parsed.data.items[0]) || parsed.data.items[0].nag_lines.length === 0, "no nag lines from the parser", parsed.data.items[0]);

const made = await api("/reminders", "POST", {
  items: [{ title: "לארוז לסופ״ש", due_at: days(2), subtasks: ["חליפה", "גרביים", "מטען"] }],
});
const r = made.data.reminders[0];
check(r.subtasks.length === 3 && r.subtasks.every((x: any) => !x.done && x.id), "saved with ids, none ticked", r.subtasks);

let res = await api(`/reminders/${r.id}`, "PATCH", { check: { id: r.subtasks[0].id, done: true } });
check(res.data.reminder.subtasks[0].done && !res.data.reminder.done_at, "one tick: ticked, still open", res.data.reminder);

const edited = [...res.data.reminder.subtasks, { id: "new12345", text: "משקפי שמש", done: false }];
res = await api(`/reminders/${r.id}`, "PATCH", { subtasks: edited });
check(res.data.reminder.subtasks.length === 4 && res.data.reminder.subtasks[3].id === "new12345", "an item added, its id kept", res.data.reminder.subtasks);

res = await api(`/reminders/${r.id}`, "PATCH", { check: { id: "nope1234", done: true } });
check(res.status === 200 && !res.data.reminder.done_at, "an unknown item changes nothing");

for (const x of res.data.reminder.subtasks.slice(1, 3)) await api(`/reminders/${r.id}`, "PATCH", { check: { id: x.id, done: true } });
res = await api(`/reminders/${r.id}`, "PATCH", { check: { id: "new12345", done: true } });
check(Boolean(res.data.reminder.done_at) && res.data.reminder.subtasks.every((x: any) => x.done), "the last tick closes the reminder", res.data.reminder);

res = await api(`/reminders/${r.id}`, "PATCH", { done: false, check: { id: "new12345", done: false } });
check(!res.data.reminder.done_at && !res.data.reminder.subtasks[3].done, "undo: open again, the last item unticked", res.data.reminder);

// A repeating one: the next time starts with a fresh list.
const weekly = (await api("/reminders", "POST", {
  items: [{ title: "קניות לשבת", due_at: days(1), repeat: { freq: "weekly", every: 1 }, subtasks: ["חלות", "יין"] }],
})).data.reminders[0];
await api(`/reminders/${weekly.id}`, "PATCH", { check: { id: weekly.subtasks[0].id, done: true } });
res = await api(`/reminders/${weekly.id}`, "PATCH", { check: { id: weekly.subtasks[1].id, done: true } });
check(Boolean(res.data.reminder.done_at) && res.data.next?.subtasks.length === 2 && res.data.next.subtasks.every((x: any) => !x.done),
  "a repeating list: done, and next week's list starts over", res.data.next);

// ---------------------------------------------------------------- the tick: nags and heads-ups by rules
const flight = (await api("/reminders", "POST", { items: [{ title: "טיסה לאתונה", due_at: days(5, 7) }] })).data.reminders[0];
const call = (await api("/reminders", "POST", { items: [{ title: "להתקשר לאמא", due_at: days(3) }] })).data.reminders[0];
const gift = (await api("/reminders", "POST", { items: [{ title: "יום הולדת לנועה", due_at: days(6) }] })).data.reminders[0];
await api("/reminders", "POST", { items: [{ title: "לקנות מתנה לנועה", due_at: days(4) }] });
const [before] = await sql`select count(*)::int as n from nudnik.ai_usage`;
const tick = await runTick(sql as any);
check(tick.heads_up_check && (tick.heads_up_check as any).checked >= 3, "the tick decides heads-ups itself", tick.heads_up_check);
const state = (await api("/state")).data.reminders;
const get = (id: string) => state.find((x: any) => x.id === id);
check(get(flight.id).heads_up_state === "set" && get(flight.id).heads_up_lead === "1e" && get(flight.id).heads_up_note,
  "a flight: the evening before, with what to get ready", get(flight.id));
const evening = localDateTimeStr(new Date(get(flight.id).heads_up_at), tz);
check(evening.endsWith("T20:00"), "at 20:00 local", evening);
check(get(call.id).heads_up_state === "none", "a phone call needs nothing ahead", get(call.id));
check(get(gift.id).heads_up_state === "none", "a birthday whose gift is already a reminder: no heads-up", get(gift.id));
const [after] = await sql`select count(*)::int as n from nudnik.ai_usage`;
check(after.n === before.n, "no Claude call was counted", [before.n, after.n]);

// A nag of a reminder with a list says what's left.
await sql`update nudnik.reminders set next_nag_at = now() - interval '1 minute', nag_count = 1 where id = ${r.id}`;
const [row]: any[] = await sql`select id, nag_count, nag_lines, notes, progress, subtasks from nudnik.reminders where id = ${r.id}`;
check(nagBody(row).includes("📋 נשארו 1 מתוך 4: משקפי שמש"), "the nag lists what's left", nagBody(row));

// A repeating list left half done: when its next time comes and it rolls on, the list starts
// over too. Yesterday's ticks are not today's ("כדורים של הבוקר": one taken yesterday, not today).
const pills = (await api("/reminders", "POST", {
  items: [{ title: "כדורים של הבוקר", due_at: days(-3), repeat: { freq: "daily", every: 1 }, subtasks: ["ויטמין D", "אומגה 3", "ברזל"] }],
})).data.reminders[0];
await api(`/reminders/${pills.id}`, "PATCH", { check: { id: pills.subtasks[0].id, done: true } });
const [missed]: any[] = await sql`select due_at, subtasks from nudnik.reminders where id = ${pills.id}`;
check(missed.subtasks[0].done, "before: one item ticked on a time that was missed", missed.subtasks);
await runTick(sql as any);
const [rolled]: any[] = await sql`select due_at, nag_count, subtasks, done_at from nudnik.reminders where id = ${pills.id}`;
check(rolled.due_at > missed.due_at && !rolled.done_at, "the missed time rolls on", [missed.due_at, rolled.due_at]);
check(rolled.subtasks.length === 3 && rolled.subtasks.every((x: any) => !x.done),
  "…and its list starts over, all unticked", rolled.subtasks);
check(JSON.stringify(rolled.subtasks.map((x: any) => [x.id, x.text])) === JSON.stringify(pills.subtasks.map((x: any) => [x.id, x.text])),
  "…with the same items, in order", rolled.subtasks);
check(nagBody({ ...rolled, id: pills.id, nag_count: 0, notes: null }).includes("📋 3 פריטים: ויטמין D, אומגה 3, ברזל"),
  "its notification lists all of them again", nagBody({ ...rolled, id: pills.id, nag_count: 0, notes: null }));
const [packing]: any[] = await sql`select subtasks from nudnik.reminders where id = ${r.id}`;
check(packing.subtasks.filter((x: any) => x.done).length === 3, "a list that doesn't repeat keeps its ticks through a tick", packing.subtasks);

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
