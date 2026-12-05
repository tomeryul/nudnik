// "מה התקדם?": a progress update on one reminder, in the user's words. Claude says
// whether it's done, where it stands and when to remind next; the reminder moves
// there (a repeating one only this time), the next notifications say where it stands,
// and a reply to the reminder's Telegram message does the same. Runs the function
// in-process against the local database, a fake Claude and a fake Telegram:
//
//   deno run -A tests/progress_test.ts
// It empties nudnik.users and the Telegram settings in the local database, so it refuses any other database.
import postgres from "npm:postgres@3.4.10";

const DB = Deno.env.get("NUDNIK_DB_URL") ?? "postgres://postgres:postgres@127.0.0.1:5432/nudnik_dev";
if (!/@(127\.0\.0\.1|localhost)[:/]/.test(DB)) throw new Error("local database only");
const sql = postgres(DB, { onnotice: () => {} });

let failures = 0;
const check = (ok: boolean, msg: string, got?: unknown) => {
  console.log(ok ? "✔" : "✘", msg, ok || got === undefined ? "" : JSON.stringify(got));
  if (!ok) failures++;
};

// ---- a fake Claude: a progress call gets the next scripted answer (and its prompt is kept);
// any other call gets an empty, valid object for its schema.
const answers: ({ done: boolean; status: string | null; next_local: string | null; said_when?: boolean } | "fail")[] = [];
const prompts: { system: string; user: string; effort: string }[] = [];
const empty = (schema: any): unknown => {
  if (schema?.anyOf) return null;
  if (schema?.type === "array") return [];
  if (schema?.type === "object") {
    return Object.fromEntries((schema.required ?? []).map((k: string) => [k, empty(schema.properties[k])]));
  }
  return schema?.type === "boolean" ? false : "";
};
let calls = 0;
const claude = Deno.serve({ port: 8797, hostname: "127.0.0.1", onListen() {} }, async (req) => {
  const b = await req.json();
  calls++;
  const system = typeof b.system === "string" ? b.system : "";
  const progress = system.startsWith("You keep one reminder up to date");
  if (progress) prompts.push({ system, user: b.messages[0].content, effort: b.output_config?.effort });
  const out = progress ? answers.shift() ?? { done: false, status: null, next_local: null } : empty(b.output_config?.format?.schema);
  if (out === "fail") return Response.json({ type: "error", error: { type: "invalid_request_error", message: "nope" } }, { status: 400 });
  return Response.json({
    id: `msg_${calls}`, type: "message", role: "assistant", model: b.model,
    content: [{ type: "text", text: JSON.stringify(out) }],
    stop_reason: "end_turn", stop_sequence: null,
    usage: { input_tokens: 1500, output_tokens: 200, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  });
});

// ---- a fake Telegram Bot API
const TOKEN = "123456789:AAH-fake_token_for_tests_0123456789ab";
const CHAT = 777000222;
const tgCalls: { method: string; body: any }[] = [];
let nextMessageId = 500;
const tg = Deno.serve({ port: 8799, hostname: "127.0.0.1", onListen() {} }, async (req) => {
  const m = /^\/bot([^/]+)\/(\w+)$/.exec(new URL(req.url).pathname);
  if (!m || m[1] !== TOKEN) return Response.json({ ok: false, error_code: 401, description: "Unauthorized" }, { status: 401 });
  const body = await req.json().catch(() => ({}));
  tgCalls.push({ method: m[2], body });
  if (m[2] === "sendMessage") return Response.json({ ok: true, result: { message_id: ++nextMessageId, chat: { id: body.chat_id } } });
  return Response.json({ ok: true, result: true });
});
const sentBy = (method: string) => tgCalls.filter((c) => c.method === method);

Deno.env.set("NUDNIK_DB_URL", DB);
Deno.env.set("ANTHROPIC_API_KEY", "sk-test");
Deno.env.set("ANTHROPIC_BASE_URL", "http://127.0.0.1:8797");
Deno.env.set("NUDNIK_TELEGRAM_API", "http://127.0.0.1:8799");
Deno.env.delete("NUDNIK_FAKE_AI");
Deno.env.delete("CLAUDE_MODEL");
Deno.env.delete("CLAUDE_PROGRESS_EFFORT");
const { handle, nagBody, defaultNext } = await import("../supabase/functions/nudnik/app.ts");
const { closedMessage } = await import("../supabase/functions/nudnik/telegram.ts");
const { outOfQuiet } = await import("../supabase/functions/nudnik/ai.ts");
const { localDateTimeStr, zonedToUtc } = await import("../supabase/functions/nudnik/time.ts");

const tz = "Asia/Jerusalem";
const KEY = "nd-test-progress-" + "x".repeat(40);
async function api(path: string, method = "GET", body?: unknown) {
  const res = await handle(new Request(`http://local/functions/v1/nudnik${path}`, {
    method,
    headers: { "x-nudnik-key": KEY, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }));
  const text = await res.text();
  return { status: res.status, data: text.trim() ? JSON.parse(text) : null };
}
const local = (d: Date) => localDateTimeStr(d, tz);
const iso = (d: Date | string | null) => (d ? new Date(d).toISOString() : null);
const minutes = (n: number) => new Date(Date.now() + n * 60_000);
/** A local time on the hour, `h` hours from now, safely in the future. */
const laterLocal = (h: number) => local(new Date(Math.ceil((Date.now() + h * 3600_000) / 3600_000) * 3600_000));

// ---------------------------------------------------------------- pure parts
check(nagBody({ nag_count: 0, nag_lines: [], notes: "בתיק הכחול", progress: null }) === "⏰ הגיע הזמן · בתיק הכחול",
  "first notification without progress: as before");
check(nagBody({ nag_count: 0, nag_lines: [], notes: "בתיק הכחול", progress: "נשאר הסיכום" }) === "⏰ הגיע הזמן!\n📝 נשאר הסיכום",
  "first notification after progress says where it stands (instead of the notes)");
check(nagBody({ nag_count: 0, nag_lines: [], notes: null, progress: "נשאר הסיכום" }, "מתומר") === "⏰ הגיע הזמן · מתומר\n📝 נשאר הסיכום",
  "…and still says whose it is");
check(nagBody({ nag_count: 2, nag_lines: ["א", "ב", "ג"], notes: null, progress: "נשאר הסיכום" }) === "ב\n📝 נשאר הסיכום",
  "a later nag keeps its line and adds where it stands");
const at = new Date("2026-12-04T13:20:00Z"); // 15:20 in Israel
check(iso(defaultNext(at, tz, { enabled: true, from: "22:30", to: "07:30" })) === "2026-12-04T15:20:00.000Z", "default next: in two hours");
check(local(defaultNext(new Date("2026-12-04T19:40:00Z"), tz, { enabled: true, from: "22:30", to: "07:30" })) === "2026-12-05T07:30",
  "default next that falls in the quiet hours waits for the morning");
check(iso(defaultNext(new Date("2026-12-04T19:40:00Z"), tz, { enabled: false, from: "22:30", to: "07:30" })) === "2026-12-04T21:40:00.000Z",
  "…unless quiet hours are off");
const Q = { from: "22:30", to: "07:30" };
check(outOfQuiet("2026-12-04T22:40", Q) === "2026-12-05T07:30", "a pick late at night moves to the morning");
check(outOfQuiet("2026-12-05T06:00", Q) === "2026-12-05T07:30", "a pick before the quiet hours end moves to when they end");
check(outOfQuiet("2026-12-04T19:00", Q) === "2026-12-04T19:00" && outOfQuiet("2026-12-04T22:40", null) === "2026-12-04T22:40",
  "outside the quiet hours (or with none) it stays");
check(outOfQuiet("2026-12-04T14:00", { from: "13:00", to: "16:00" }) === "2026-12-04T16:00", "a daytime quiet window works too");
const id0 = "0f8fad5b-d9cb-469f-a165-70867728950e";
const pm = closedMessage("לסיים <דוח>", "💼", { until: new Date("2026-12-04T17:00:00Z"), tz, progress: "נשאר הסיכום" }, at, id0);
check(pm.text === "📝 <b>💼 לסיים &lt;דוח&gt;</b>\nנשאר הסיכום\n<i>⏰ אזכיר היום ב-19:00</i>", "Telegram message after an update", pm.text);
check(pm.reply_markup.inline_keyboard[0][0].callback_data === `d:${id0.replaceAll("-", "")}`, "…keeps a ✓ button");

// ---------------------------------------------------------------- the app's "מה התקדם?"
await sql`delete from nudnik.users`;
await sql`delete from nudnik.config where key like 'telegram_%'`;
const s = await api("/session", "POST", { tz });
check(s.status === 200, "the account is made", s.data);
await api("/settings", "PUT", { settings: { quiet: { enabled: false }, summary: { enabled: false }, wrap: { enabled: false } } });
const userId = (await sql`select id from nudnik.users`)[0].id as string;

async function make(item: Record<string, unknown>) {
  const res = await api("/reminders", "POST", { items: [item] });
  return res.data.reminders[0];
}

// 1. Overdue, ignored three times; "half done, more this evening".
const report = await make({ title: "לסיים את הדוח לרו״ח", due_at: iso(minutes(-90)), notes: "בתיק הכחול" });
await sql`update nudnik.reminders set nag_count = 3, ignored_nags = 3, next_nag_at = ${minutes(5)} where id = ${report.id}`;
const evening = laterLocal(3);
answers.push({ done: false, status: "חצי מהדוח מוכן · נשאר הסיכום", next_local: evening });
let res = await api(`/reminders/${report.id}/progress`, "POST", { text: "עשיתי חצי, נשאר רק הסיכום. אמשיך בערב" });
check(res.status === 200, "progress answers 200", res.data);
let r = res.data.reminder;
check(iso(r.due_at) === iso(zonedToUtc(evening, tz)) && iso(r.next_nag_at) === iso(r.due_at), "its time moved to when Claude said", r);
check(r.nag_count === 0 && r.progress === "חצי מהדוח מוכן · נשאר הסיכום" && r.progress_at, "nags start over; where it stands is kept", r);
check(res.data.done === false && res.data.kept === false && iso(res.data.next_at) === iso(r.due_at), "answer: not done, next time", res.data);
check(/^📝 חצי מהדוח מוכן · נשאר הסיכום\n⏰ אזכיר /.test(res.data.reply), "a one-line answer for Telegram", res.data.reply);
let row = (await sql`select ignored_nags, progress_log from nudnik.reminders where id = ${report.id}`)[0];
check(row.ignored_nags === 0, "escalation counts from zero again");
check(row.progress_log.length === 1 && row.progress_log[0].said === "עשיתי חצי, נשאר רק הסיכום. אמשיך בערב" && row.progress_log[0].done === false,
  "the update is in the log", row.progress_log);
let p = prompts.at(-1)!;
check(p.user.includes('Reminder: "לסיים את הדוח לרו״ח"') && p.user.includes("(passed)") && p.user.includes("Notes: בתיק הכחול"),
  "Claude sees the reminder, that its time passed, and its notes", p.user);
check(p.user.includes("עשיתי חצי, נשאר רק הסיכום") && !p.user.includes("Earlier updates"),
  "…the words, and no earlier updates yet", p.user);
check(p.effort === "low", "low effort by default", p.effort);
check((p.user.match(/^- \d{4}-\d{2}-\d{2} /gm) ?? []).length === 9, "a week and a bit of calendar, not two", p.user);
const usage = await sql`select kind, input_tokens, output_tokens from nudnik.ai_usage where user_id = ${userId}`;
check(usage.length === 1 && usage[0].kind === "progress" && usage[0].input_tokens === 1500, "the call's tokens are counted as progress", usage);

// 2. A second update: Claude sees the first; no time said → two hours from now.
answers.push({ done: false, status: "נשאר רק לשלוח", next_local: null });
await sql`update nudnik.reminders set due_at = ${minutes(-1)}, next_nag_at = ${minutes(9)} where id = ${report.id}`;
const before = Date.now();
res = await api(`/reminders/${report.id}/progress`, "POST", { text: "הסיכום מוכן, רק לשלוח" });
r = res.data.reminder;
p = prompts.at(-1)!;
check(p.user.includes("Earlier updates, oldest first:") && p.user.includes('"עשיתי חצי, נשאר רק הסיכום. אמשיך בערב" → חצי מהדוח מוכן · נשאר הסיכום'),
  "Claude sees the earlier update", p.user);
const two = new Date(r.due_at).getTime() - before;
check(two >= 2 * 3600_000 - 5000 && two <= 2 * 3600_000 + 5000, "no time said, its time passed: in two hours", r.due_at);
check(r.progress === "נשאר רק לשלוח", "where it stands is replaced", r.progress);

// 3. A time in the past from Claude is not used.
answers.push({ done: false, status: null, next_local: "2020-01-01T09:00" });
res = await api(`/reminders/${report.id}/progress`, "POST", { text: "עוד לא" });
check(new Date(res.data.reminder.due_at) > new Date(), "a time in the past is not used", res.data.reminder.due_at);
check(res.data.reminder.progress === "נשאר רק לשלוח", "no status from Claude keeps the last one", res.data.reminder.progress);

// 4. Done in words.
answers.push({ done: true, status: null, next_local: null });
res = await api(`/reminders/${report.id}/progress`, "POST", { text: "שלחתי לו הכל" });
check(res.data.done === true && res.data.reminder.done_at && res.data.reminder.next_nag_at === null, "done in words marks it done", res.data);
check(res.data.reply === "✓ סומן בוצע. כל הכבוד!", "done answer", res.data.reply);
row = (await sql`select progress, progress_log from nudnik.reminders where id = ${report.id}`)[0];
check(row.progress === "נשאר רק לשלוח" && row.progress_log.length === 4 && row.progress_log[3].done === true, "the log has all four", row);
res = await api(`/reminders/${report.id}/progress`, "POST", { text: "עוד משהו" });
check(res.status === 409 && res.data.error === "already_done", "a done reminder takes no more updates", res);
res = await api(`/reminders/${report.id}/progress`, "POST", { text: "  " });
check(res.status === 400, "an empty update is refused", res);
res = await api(`/reminders/0f8fad5b-d9cb-469f-a165-70867728950e/progress`, "POST", { text: "בדיקה" });
check(res.status === 404, "an unknown reminder is 404", res);

// 4b. No Claude right now: the words are kept as they are, and it comes again in two hours.
const call = await make({ title: "להתקשר לבנק", due_at: iso(minutes(-20)) });
answers.push("fail");
const t0 = Date.now();
res = await api(`/reminders/${call.id}/progress`, "POST", { text: "התקשרתי,   אין מענה" });
check(res.status === 200 && res.data.ai === false && res.data.reminder.progress === "התקשרתי, אין מענה",
  "without Claude the words are kept as they are", res.data);
const gap = new Date(res.data.reminder.due_at).getTime() - t0;
check(gap >= 2 * 3600_000 - 5000 && gap <= 2 * 3600_000 + 5000, "…and it comes again in two hours", res.data.reminder.due_at);

// 5. A repeating reminder is snoozed: this time moves, and the series keeps its days and hour.
const gym = await make({ title: "אימון כושר", due_at: iso(minutes(-30)), repeat: { freq: "daily", every: 1 } });
const later2 = laterLocal(2);
answers.push({ done: false, status: "חצי אימון", next_local: later2 });
res = await api(`/reminders/${gym.id}/progress`, "POST", { text: "עשיתי חצי, אשלים אחר כך" });
r = res.data.reminder;
check(iso(r.due_at) === iso(zonedToUtc(later2, tz)) && iso(r.next_nag_at) === iso(zonedToUtc(later2, tz)), "repeating: this time moves to the new one", r);
check(r.repeat?.freq === "daily" && r.repeat.time === gym.repeat.time && r.repeat.anchor === gym.repeat.anchor, "…and the series keeps its hour", r.repeat);
answers.push({ done: true, status: null, next_local: null });
res = await api(`/reminders/${gym.id}/progress`, "POST", { text: "סיימתי" });
// The next one is the series' own hour after the moved time: the same day if it crossed midnight.
const gymNext = later2.slice(11) < gym.repeat.time ? `${later2.slice(0, 10)}T${gym.repeat.time}`
  : `${local(new Date(zonedToUtc(`${later2.slice(0, 10)}T12:00`, tz).getTime() + 86_400_000)).slice(0, 10)}T${gym.repeat.time}`;
check(res.data.done && res.data.next?.due_at && local(new Date(res.data.next.due_at)) === gymNext, "done: the next time of the series is made", { next: res.data.next, gymNext });
check(/^✓ סומן בוצע\. כל הכבוד! הפעם הבאה /.test(res.data.reply), "…and the answer says when", res.data.reply);
check(prompts.at(-2)!.user.includes("Repeats: "), "Claude is told it repeats", prompts.at(-2)!.user);

// 6. Still ahead, getting ready: Claude keeps its time.
const test = await make({ title: "טסט לאוטו", due_at: iso(minutes(24 * 60)) }); // tomorrow, whatever the hour now
answers.push({ done: false, status: "הרישיון מוכן", next_local: null });
res = await api(`/reminders/${test.id}/progress`, "POST", { text: "הכנתי את הרישיון והביטוח" });
check(res.data.kept === true && iso(res.data.reminder.due_at) === iso(test.due_at), "a reminder still ahead keeps its time", res.data);
check(/^📝 הרישיון מוכן\n⏰ אזכיר מחר ב-/.test(res.data.reply), "…and the answer says when it comes", res.data.reply);
check(prompts.at(-1)!.user.includes("(still ahead)"), "Claude is told its time is ahead", prompts.at(-1)!.user);

// 7. A time Claude picked keeps out of the quiet hours; a time the user asked for stays.
await api("/settings", "PUT", { settings: { quiet: { enabled: true, from: "23:00", to: "06:45" } } });
const day = laterLocal(24).slice(0, 10);
const night = `${day}T23:30`;
const morning = local(new Date(zonedToUtc(`${day}T12:00`, tz).getTime() + 86_400_000)).slice(0, 10) + "T06:45";
const late = await make({ title: "לסדר את הארון", due_at: iso(minutes(-10)) });
answers.push({ done: false, status: null, next_local: night, said_when: false });
res = await api(`/reminders/${late.id}/progress`, "POST", { text: "כמעט" });
check(local(new Date(res.data.reminder.due_at)) === morning, "Claude's pick in the quiet hours waits for the morning", res.data.reminder.due_at);
answers.push({ done: false, status: null, next_local: night, said_when: true });
res = await api(`/reminders/${late.id}/progress`, "POST", { text: "תזכיר לי מחר ב-23:30" });
check(local(new Date(res.data.reminder.due_at)) === night, "a time the user asked for stays, even in the quiet hours", res.data.reminder.due_at);
check(!prompts.at(-1)!.user.includes("Quiet"), "the quiet hours are not sent to Claude (the code handles them)");
await api("/settings", "PUT", { settings: { quiet: { enabled: false } } });

// ---------------------------------------------------------------- Telegram: a reply to the reminder's message
const SECRET = "s".repeat(40);
await sql`insert into nudnik.config (key, value) values
  ('telegram_token', ${TOKEN}), ('telegram_bot', 'nudnik_test_bot'), ('telegram_secret', ${SECRET}), ('telegram_owner', ${userId})`;
await sql`insert into nudnik.telegram_links (user_id, chat_id, name) values (${userId}, ${CHAT}, 'תומר')`;
await api("/settings", "PUT", { settings: { escalate: { enabled: true, after: 0 } } });
async function hook(update: unknown) {
  const res = await handle(new Request("http://local/functions/v1/nudnik/telegram/webhook", {
    method: "POST",
    headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": SECRET },
    body: JSON.stringify(update),
  }));
  await res.body?.cancel();
  return res.status;
}
const [{ value: cronSecret }] = await sql`select value from nudnik.config where key = 'cron_secret'`;
const tick = async () => {
  const res = await handle(new Request("http://local/functions/v1/nudnik/tick", { method: "POST", headers: { "x-cron-secret": cronSecret } }));
  return await res.json();
};

// 8. A reminder with progress escalates: its Telegram message says where it stands and how to reply.
const bill = await make({ title: "לשלם ארנונה", due_at: iso(minutes(-5)) });
await sql`update nudnik.reminders set progress = 'מחכה לחשבון מהעירייה', next_nag_at = ${minutes(-1)} where id = ${bill.id}`;
const t = await tick();
check(t.telegram === 1, "the reminder went to Telegram", t);
const esc = sentBy("sendMessage").at(-1)!.body;
check(esc.text.includes("📝 מחכה לחשבון מהעירייה") && esc.text.includes("אפשר לענות להודעה הזאת"), "its message says where it stands and that a reply works", esc.text);
const live = (await sql`select message_id from nudnik.telegram_messages where reminder_id = ${bill.id}`)[0];
check(Boolean(live), "its message is the live one");

// 9. Reply to it (as iPhone's Telegram does from the notification).
const tomorrow10 = local(new Date(zonedToUtc(laterLocal(24).slice(0, 10) + "T10:00", tz)));
answers.push({ done: false, status: "מחכה לחשבון מהעירייה", next_local: tomorrow10 });
const n0 = tgCalls.length;
await hook({
  update_id: 10,
  message: {
    message_id: 900, chat: { id: CHAT, type: "private" }, text: "עדיין לא הגיע, מחר",
    reply_to_message: { message_id: Number(live.message_id), from: { id: 123456789, is_bot: true }, text: "…" },
  },
});
const after = tgCalls.slice(n0);
const answer = after.find((c) => c.method === "sendMessage")?.body;
check(answer?.text?.startsWith("📝 מחכה לחשבון מהעירייה\n⏰ אזכיר מחר ב-10:00") && answer.reply_parameters?.message_id === 900,
  "the bot answers the reply with where it stands and when", answer);
const edited = after.find((c) => c.method === "editMessageText")?.body;
check(edited?.message_id === Number(live.message_id) && edited.text.startsWith("📝 <b>לשלם ארנונה</b>") &&
  edited.reply_markup.inline_keyboard[0][0].text === "✓ בוצע", "its message now shows the update, with ✓", edited);
r = (await sql`select due_at, progress from nudnik.reminders where id = ${bill.id}`)[0];
check(local(r.due_at) === tomorrow10, "the reminder moved to tomorrow 10:00", r);
check((await sql`select 1 from nudnik.telegram_messages where reminder_id = ${bill.id}`).length === 1,
  "the message stays the reminder's (a second reply still reaches it)");
check(prompts.at(-1)!.user.includes('Reminder: "לשלם ארנונה"'), "Claude read it as an update on that reminder");

// 10. A reply to a message whose row is gone still finds the reminder by its ✓ button.
await sql`delete from nudnik.telegram_messages where reminder_id = ${bill.id}`;
answers.push({ done: true, status: null, next_local: null });
await hook({
  update_id: 11,
  message: {
    message_id: 901, chat: { id: CHAT, type: "private" }, text: "שילמתי",
    reply_to_message: {
      message_id: 42, from: { id: 123456789, is_bot: true }, text: "…",
      reply_markup: { inline_keyboard: [[{ text: "✓ בוצע", callback_data: `d:${bill.id.replaceAll("-", "")}` }]] },
    },
  },
});
check(sentBy("sendMessage").at(-1)!.body.text === "✓ סומן בוצע. כל הכבוד!", "done by a reply", sentBy("sendMessage").at(-1)!.body);
check(Boolean((await sql`select done_at from nudnik.reminders where id = ${bill.id}`)[0].done_at), "…and it is done");

// 11. A reply to a done reminder says so; a plain message is still a note.
await hook({
  update_id: 12,
  message: {
    message_id: 902, chat: { id: CHAT, type: "private" }, text: "עוד משהו",
    reply_to_message: {
      message_id: 42, from: { id: 123456789, is_bot: true }, text: "…",
      reply_markup: { inline_keyboard: [[{ text: "✓ בוצע", callback_data: `d:${bill.id.replaceAll("-", "")}` }]] },
    },
  },
});
check(sentBy("sendMessage").at(-1)!.body.text === "הפתק הזה כבר סומן בוצע ✓", "a reply to a done reminder", sentBy("sendMessage").at(-1)!.body);
const progressCalls = prompts.length;
await hook({ update_id: 13, message: { message_id: 903, chat: { id: CHAT, type: "private" }, text: "מחר לקנות חלב" } });
// (The fake Claude finds nothing in it, so the bot says it found nothing to save.)
check(prompts.length === progressCalls && /לשמור/.test(sentBy("sendMessage").at(-1)!.body.text),
  "a plain message goes to the note reader, not read as progress", sentBy("sendMessage").at(-1)!.body.text);
// A reply to the bot's other messages (the test message) is a note too.
await hook({
  update_id: 14,
  message: {
    message_id: 904, chat: { id: CHAT, type: "private" }, text: "לקנות לחם",
    reply_to_message: { message_id: 43, from: { id: 123456789, is_bot: true }, text: "…", reply_markup: { inline_keyboard: [[{ text: "✓", callback_data: "t" }]] } },
  },
});
check(prompts.length === progressCalls, "a reply to the test message is not progress");

await sql`delete from nudnik.users`;
await sql`delete from nudnik.config where key like 'telegram_%'`;
await sql.end();
await claude.shutdown();
await tg.shutdown();
console.log(failures ? `\n${failures} failed` : "\nall passed");
Deno.exit(failures ? 1 : 0);
