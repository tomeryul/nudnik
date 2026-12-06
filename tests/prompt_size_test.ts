// What each call to Claude carries: only the rules, fields and calendar a note needs
// (every token is paid for), and the command reader only for messages that name an
// open reminder. Runs against a fake Claude that records each request:
//
//   deno run -A tests/prompt_size_test.ts
import { addDays } from "../supabase/functions/nudnik/time.ts";

const eq = (a: unknown, b: unknown, msg: string) => { if (String(a) !== String(b)) { console.error("✘", msg, a, "!==", b); Deno.exit(1); } console.log("✔", msg); };

// ---- a fake Claude: records the request, answers with the reply the test sets
let last: any = null;
let reply: unknown = { reminders: [] };
const claude = Deno.serve({ port: 8797, hostname: "127.0.0.1", onListen() {} }, async (req) => {
  last = await req.json();
  return Response.json({
    id: "msg_1", type: "message", role: "assistant", model: last.model,
    content: [{ type: "text", text: JSON.stringify(reply) }],
    stop_reason: "end_turn", stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  });
});
Deno.env.set("ANTHROPIC_API_KEY", "sk-test");
Deno.env.set("ANTHROPIC_BASE_URL", "http://127.0.0.1:8797");
Deno.env.delete("NUDNIK_FAKE_AI");
const ai = await import("../supabase/functions/nudnik/ai.ts");

const now = {
  local: "2026-12-03T15:31", weekday: 4, tz: "Asia/Jerusalem",
  upcoming: Array.from({ length: 14 }, (_, i) => ({ date: addDays("2026-12-03", i + 1), weekday: (4 + i + 1) % 7 })),
  hebrew: "כ״ג כסלו תשפ״ז",
  holidays: ["- 2027-04-21 (Wed) ערב פסח", "- 2027-04-22 (Thu) פסח א׳"],
};
const fields = () => Object.keys(last.output_config.format.schema.properties.reminders.items.properties);
const user = () => typeof last.messages[0].content === "string" ? last.messages[0].content : last.messages[0].content.at(-1).text;

// ---- which optional rules a note gets
const needs = (t: string) => Object.entries(ai.noteNeeds(t)).filter(([, v]) => v).map(([k]) => k).join(",");
eq(needs("להתקשר לאמא מחר בשמונה"), "", "a plain note needs no optional rule");
eq(needs("לקנות חלב, ביצים ולחם"), "", "a shopping list neither");
eq(needs("כל יום ראשון ב-9 להוציא את הפח"), "repeat", "every Sunday: the repeat rules");
eq(needs("כל בוקר לקחת כדור"), "repeat", "every morning");
eq(needs("פעם בחודש לשלם לגנן"), "repeat", "once a month");
eq(needs("לפני פסח לנקות את המטבח"), "hebrew", "before Passover: the holiday list");
eq(needs("כל שנה בי״ח בתשרי יום הולדת לסבתא"), "repeat,hebrew", "a yearly Hebrew date");
eq(needs("לקנות לאבא מתנה"), "", "'אבא' is not the month אב");
eq(needs("כשאגיע הביתה להוציא את הכביסה"), "place", "arriving home: the place rules");
eq(needs("באוטו להתקשר לביטוח"), "place", "in the car");
eq(needs("תציק לי כל חצי שעה לסיים את הדוח"), "nag", "how often to nag");
eq(Object.values(ai.noteNeeds("", true)).join(","), "true,false,false,false", "a picture gets the repeat rules only");

// ---- a plain note: the core rules, a short calendar, no holidays, no optional fields
reply = {
  reminders: [{
    title: "להתקשר לאמא", notes: null, due_local: "2026-12-04T08:00", category: "c1", new_category: null,
    priority: "normal", subtasks: [],
  }],
};
const plain = await ai.parseNote("להתקשר לאמא מחר בשמונה", now, [{ id: "cat-family", name: "משפחה", emoji: "❤️" }]);
eq(fields().join(","), "title,notes,due_local,category,new_category,priority,subtasks", "the answer has only the everyday fields");
eq(last.system.includes("nag_lines") || last.system.includes("notification lines"), false, "no nag lines asked for: the app's own lines are used");
eq(last.system.includes("## subtasks") && last.system.includes("packing list"), true, "lists for one goal become subtasks");
eq(last.system.includes("## repeat") || last.system.includes("## place") || last.system.includes("Hebrew dates"), false, "no optional rules in the instructions");
eq(user().includes("Holidays") || user().includes("Hebrew date"), false, "no holiday list or Hebrew date");
eq(user().includes("- 2026-12-04 Fri = מחר (tomorrow), סוף השבוע"), true, "the calendar marks tomorrow and the weekend");
eq(user().includes("- 2026-12-06 Sun = השבוע הבא"), true, "and next week");
const r = plain.reminders[0];
eq([r.repeat, r.hebrew_date, r.place, r.nag_every_min].join("|"), "|||", "fields not asked for come back null");
eq(r.category_id, "cat-family", "the category handle maps back to its id");
eq(r.due_local, "2026-12-04T08:00", "the time is kept");

// ---- a note with cues gets their rules and fields
reply = { reminders: [] };
await ai.parseNote("כל שנה בי״ח בתשרי יום הולדת לסבתא, ולפני פסח לנקות", now, []);
eq(fields().includes("repeat") && fields().includes("hebrew_date") && !fields().includes("place"), true, "repeat and hebrew_date fields, no place");
eq(last.system.includes("## repeat") && last.system.includes("Hebrew dates"), true, "their rules are sent");
eq(user().includes("Holidays in Israel") && user().includes("ערב פסח") && user().includes("Hebrew date: כ״ג כסלו"), true, "with the holiday list and today's Hebrew date");
await ai.parseNote("להוציא את הכביסה", now, [], { needs: ai.ALL_NEEDS });
eq(fields().includes("place") && fields().includes("nag_every_min"), true, "needs: all sends every optional field");

// ---- a chat keeps its candidates list
reply = { candidates: [], reminders: [] };
await ai.parseNote("נועה: תקנה חלב\nתומר: בסדר", now, [], { chat: true });
eq(Object.keys(last.output_config.format.schema.properties).join(","), "candidates,reminders", "a chat answer lists candidates first");

// ---- the list comes back as subtasks
reply = { reminders: [{ title: "לארוז לסופ״ש", notes: null, due_local: null, category: null, new_category: null, priority: "normal", subtasks: ["חליפה", "גרביים", "מטען"] }] };
const packed = await ai.parseNote("לארוז לסופ״ש: חליפה, גרביים, מטען", now, []);
eq(packed.reminders[0].subtasks.join(","), "חליפה,גרביים,מטען", "subtasks are kept in order");
eq("planHeadsUps" in ai, false, "no Claude call for early heads-ups any more (rules in headsup.ts)");

// ---- the command reader runs only for messages that name an open reminder
const open = [
  { title: "לשלם חשבון חשמל" }, { title: "להתקשר לאמא" }, { title: "לקבוע תור לרופא שיניים" },
  { title: "להוציא את הכביסה" }, { title: "לקחת את האוטו לטסט" },
];
const named = (t: string) => ai.remindersMentioned(t, open).map((x: { title: string }) => x.title).join(" | ");
eq(named("שילמתי את החשמל ותזיז את אמא למחר"), "לשלם חשבון חשמל | להתקשר לאמא", "done and move: both reminders");
eq(named("קבעתי תור לרופא"), "לקבוע תור לרופא שיניים", "a paraphrase that shares the object");
eq(named("סיימתי את הכביסה"), "להוציא את הכביסה", "a prefix letter on the object (הכביסה)");
eq(named("תמחק את הטסט של האוטו"), "לקחת את האוטו לטסט", "delete");
eq(named("להתקשר לאחותי מחר בבוקר"), "", "a new note that only shares the opening verb: no command call");
eq(named("קניתי חלב היום"), "", "nothing open about milk");

// ---- "תקוע?": a small call about one task, and steps that come back clean
reply = { steps: ["1. לפנות מדף אחד.", "למיין לשלוש ערמות", "למיין לשלוש ערמות", "", "להוריד לפח"] };
const st = await ai.breakSteps({ title: "לסדר את המחסן", notes: null, progress: null, open_items: [], postponed: 4 });
eq(st.steps.join(" | "), "לפנות מדף אחד | למיין לשלוש ערמות | להוריד לפח", "steps lose numbering, periods and repeats");
eq(last.output_config.effort, "low", "steps: low effort");
eq(user().includes("Put off 4 times") && !user().includes("Calendar"), true, "steps: the task alone, no calendar");
eq(last.system.length < 2000, true, `steps: a short prompt (${last.system.length} chars)`);
reply = { steps: ["10 דקות רק להתחיל: מדף אחד", "2) למיין", "- 3 ערמות", "• 15 דקות לזרוק"] };
eq((await ai.breakSteps({ title: "לסדר את המחסן", notes: null, progress: null, open_items: [], postponed: 3 })).steps.join(" | "),
  "10 דקות רק להתחיל: מדף אחד | למיין | 3 ערמות | 15 דקות לזרוק", "a number that is part of the step stays");
reply = { steps: ["רק אחד"] };
let thrown = "";
try { await ai.breakSteps({ title: "x", notes: null, progress: null, open_items: [], postponed: 3 }); } catch (e) { thrown = (e as any).code; }
eq(thrown, "ai_bad_output", "one step is no breakdown");

// ---- a question in the search: handles in, ids out, changes only as suggestions
const asked = [
  { id: "id-open-1", title: "לשלם ארנונה", due_local: "2026-12-04T10:00", done_local: null, repeat: null, progress: null, place: null },
  { id: "id-open-2", title: "לקנות חלה", due_local: "2026-12-04T12:00", done_local: null, repeat: null, progress: null, place: null },
];
const doneOnes = [{ id: "id-done-1", title: "לשלם ארנונה", due_local: "2026-11-04T10:00", done_local: "2026-11-05T09:12", repeat: null, progress: null, place: null }];
reply = {
  answer: "להעביר 2 תזכורות משישי לראשון",
  refs: ["r1", "r2", "r9"],
  actions: [
    { reminder: "r1", action: "move", due_local: "2026-12-06T10:00" },
    { reminder: "r2", action: "move", due_local: "2026-12-01T12:00" }, // in the past: dropped
    { reminder: "d1", action: "delete", due_local: null }, // done ones are not changed
  ],
};
const ans = await ai.askNudnik("תזיז את כל מה שבשישי לראשון", now, asked, doneOnes);
eq(ans.refs.join(","), "id-open-1,id-open-2", "refs: handles become ids, unknown ones are dropped");
eq(JSON.stringify(ans.actions), JSON.stringify([{ reminder_id: "id-open-1", action: "move", due_local: "2026-12-06T10:00" }]), "only sound changes on open reminders");
eq(user().includes("- r1: לשלם ארנונה · 2026-12-04 10:00") && user().includes("- d1: לשלם ארנונה · 2026-11-04 10:00 · done 2026-11-05 09:12"), true, "open and done listed with handles");
eq(user().includes("Holidays"), false, "ask: no holiday list");
eq(last.output_config.effort, "low", "ask: low effort");

await claude.shutdown();
console.log("all good");
