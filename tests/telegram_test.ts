// Escalation to Telegram, end to end against the local dev server and a fake
// Telegram Bot API: connect a bot, link a chat with /start <code>, let a
// reminder be ignored until it escalates, then tap its buttons.
//
//   NUDNIK_TELEGRAM_API=http://127.0.0.1:8798 NUDNIK_PUBLIC_URL=http://127.0.0.1:8787/functions/v1/nudnik ./dev/run.sh
//   deno run -A tests/telegram_test.ts
import postgres from "npm:postgres@3.4.10";
import { closedMessage, escalationMessage, parseButton, whenLabel } from "../supabase/functions/nudnik/telegram.ts";
import { shouldEscalate } from "../supabase/functions/nudnik/app.ts";

const API = Deno.env.get("API") ?? "http://127.0.0.1:8787/functions/v1/nudnik";
const KEY = Deno.env.get("KEY") ?? "tgtestkey_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const TOKEN = "123456789:AAH-fake_token_for_tests_0123456789ab";
const CHAT = 777000111;
const sql = postgres(Deno.env.get("NUDNIK_DB_URL") ?? "postgres://postgres:postgres@127.0.0.1:5432/nudnik_dev");

let failures = 0;
const check = (ok: boolean, msg: string, extra?: unknown) => {
  console.log(ok ? "✔" : "✘", msg, ok || extra === undefined ? "" : JSON.stringify(extra));
  if (!ok) failures++;
};

// ---------------------------------------------------------------- pure parts
const tz = "Asia/Jerusalem";
const now = new Date("2026-12-03T16:00:00Z"); // 18:00 in Israel
check(whenLabel(new Date("2026-12-03T15:30:00Z"), tz, now) === "היום ב-17:30", "today label");
check(whenLabel(new Date("2026-12-02T07:00:00Z"), tz, now) === "אתמול ב-09:00", "yesterday label");
check(whenLabel(new Date("2026-12-24T07:00:00Z"), tz, now) === "ב-24.12 ב-09:00", "far date label");
const id = "0f8fad5b-d9cb-469f-a165-70867728950e";
check(JSON.stringify(parseButton(`d:${id.replaceAll("-", "")}`)) === JSON.stringify({ kind: "done", id }), "done button");
check(JSON.stringify(parseButton(`s60:${id.replaceAll("-", "")}`)) === JSON.stringify({ kind: "snooze", id, min: 60 }), "snooze button");
check(parseButton(`sm:${id.replaceAll("-", "")}`)?.kind === "snooze", "tomorrow-morning button");
check(parseButton("d:xyz") === null && parseButton(`s0:${id.replaceAll("-", "")}`) === null, "bad buttons are refused");
const msg = escalationMessage(
  { id, title: "לשלם <ארנונה>", emoji: "🏠", priority: "high", due_at: new Date("2026-12-03T15:30:00Z"), ignored: 3 },
  "עדיין מחכה פה", tz, "https://x.github.io/nudnik/", now,
);
check(msg.text === "‼︎ <b>🏠 לשלם &lt;ארנונה&gt;</b>\nעדיין מחכה פה\n<i>⏰ היום ב-17:30 · 3 התראות בלי תגובה</i>\n" +
  "<i>↩︎ אפשר לענות להודעה הזאת במה שהתקדם, ואעדכן מתי להזכיר שוב</i>", "message text", msg.text);
check(msg.reply_markup.inline_keyboard.flat().every((b: any) => !b.callback_data || new TextEncoder().encode(b.callback_data).length <= 64), "button data fits 64 bytes");
check((msg.reply_markup.inline_keyboard.at(-1)![0] as any).url === `https://x.github.io/nudnik/?r=${id}`, "open-in-app link");
check(closedMessage("א", null, { until: new Date("2026-12-04T07:00:00Z"), tz }, now).text.endsWith("נדחה למחר ב-09:00"), "snoozed text");
const s = (after: number, only_high = false, enabled = true) =>
  ({ nag_every_min: 10, quiet: { enabled: false, from: "22:30", to: "07:30" }, summary: { enabled: false, at: "08:00" }, escalate: { enabled, after, only_high } }) as unknown as Parameters<typeof shouldEscalate>[1];
check(!shouldEscalate({ link_chat: CHAT, priority: "normal", ignored_nags: 1 }, s(2)), "not yet after 1 ignored");
check(shouldEscalate({ link_chat: CHAT, priority: "normal", ignored_nags: 2 }, s(2)), "escalates after 2 ignored");
check(!shouldEscalate({ link_chat: CHAT, priority: "normal", ignored_nags: 5 }, s(2, true)), "only urgent ones when asked");
check(!shouldEscalate({ link_chat: null, priority: "high", ignored_nags: 5 }, s(0)), "never without a linked chat");
check(!shouldEscalate({ link_chat: CHAT, priority: "high", ignored_nags: 5 }, s(0, false, false)), "never when switched off");

// ---------------------------------------------------------------- fake Telegram
const calls: { method: string; body: any }[] = [];
let nextMessageId = 100;
let blocked = false;
const tg = Deno.serve({ port: 8798, hostname: "127.0.0.1", onListen() {} }, async (req) => {
  const m = /^\/bot([^/]+)\/(\w+)$/.exec(new URL(req.url).pathname);
  if (!m || m[1] !== TOKEN) return Response.json({ ok: false, error_code: 401, description: "Unauthorized" }, { status: 401 });
  const body = await req.json().catch(() => ({}));
  calls.push({ method: m[2], body });
  if (m[2] === "getMe") return Response.json({ ok: true, result: { id: 123456789, is_bot: true, username: "nudnik_test_bot" } });
  if (m[2] === "sendMessage") {
    if (blocked) return Response.json({ ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" }, { status: 403 });
    return Response.json({ ok: true, result: { message_id: ++nextMessageId, chat: { id: body.chat_id } } });
  }
  return Response.json({ ok: true, result: true });
});
const sentTo = (method: string) => calls.filter((c) => c.method === method);

async function api(path: string, method = "GET", body?: unknown, ok = true) {
  const res = await fetch(API + path, {
    method,
    headers: { "x-nudnik-key": KEY, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  if (ok && !res.ok) throw new Error(`${path} ${res.status} ${JSON.stringify(data)}`);
  return { status: res.status, ...data };
}
const [{ value: cronSecret }] = await sql`select value from nudnik.config where key = 'cron_secret'`;
const tick = async () => await (await fetch(API + "/tick", { method: "POST", headers: { "x-cron-secret": cronSecret } })).json();
let secret = "";
async function hook(update: unknown, header = secret) {
  const res = await fetch(API + "/telegram/webhook", {
    method: "POST",
    headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": header },
    body: JSON.stringify(update),
  });
  await res.body?.cancel();
  return res.status;
}

// A clean slate for this account and the bot settings. Signup is opened for the run,
// so accounts other tests left behind don't keep this one out.
const [signupBefore] = await sql`select value from nudnik.config where key = 'signup_mode'`;
await sql`insert into nudnik.config (key, value) values ('signup_mode', 'open') on conflict (key) do update set value = 'open'`;
await sql`delete from nudnik.config where key like 'telegram_%'`;
await sql`delete from nudnik.users where id = encode(sha256(${KEY}::bytea), 'hex')`;
await api("/session", "POST", { tz });
const userId = (await sql`select encode(sha256(${KEY}::bytea), 'hex') as id`)[0].id;
await sql`delete from nudnik.telegram_links where chat_id = ${CHAT}`;
await api("/settings", "PUT", { settings: { quiet: { enabled: false }, summary: { enabled: false }, escalate: { after: 2 } } });

// 1. Connect the bot.
const badToken = await api("/telegram/bot", "POST", { token: "nope" }, false);
check(badToken.status === 400 && badToken.error === "telegram_bad_token", "a malformed token is refused");
const setup = await api("/telegram/bot", "POST", { token: TOKEN, app_url: "https://example.github.io/nudnik/" });
check(setup.telegram.bot === "nudnik_test_bot" && setup.telegram.linked === null, "bot connected, chat not linked yet", setup);
const wh = sentTo("setWebhook")[0]?.body;
check(wh?.url === "http://127.0.0.1:8787/functions/v1/nudnik/telegram/webhook" && wh.secret_token?.length >= 32, "webhook points here with a secret", wh);
secret = wh.secret_token;
const startCode = new URL(setup.link_url).searchParams.get("start")!;
check(setup.link_url.startsWith("https://t.me/nudnik_test_bot?start=") && startCode.length <= 64, "one-time t.me link");

// 2. Link the chat.
check(await hook({ update_id: 1, message: { message_id: 1, chat: { id: CHAT, type: "private" }, text: "/start" } }, "wrong") === 401, "webhook refuses a wrong secret");
await hook({ update_id: 2, message: { message_id: 2, chat: { id: CHAT, type: "private", first_name: "תומר" }, text: `/start ${startCode}` } });
const linked = (await api("/state")).telegram;
check(linked.linked?.name === "תומר", "chat linked after Start", linked);
check(/מחובר/.test(sentTo("sendMessage").at(-1)?.body.text), "bot says it is linked");
await hook({ update_id: 3, message: { message_id: 3, chat: { id: 999, type: "private" }, text: `/start ${startCode}` } });
check(/לא תקף/.test(sentTo("sendMessage").at(-1)?.body.text), "a code works only once");

// 3. A reminder nags twice without a tap, then escalates.
const created = await api("/reminders", "POST", {
  items: [{ title: "לשלם ארנונה", due_at: new Date(Date.now() - 60_000).toISOString(), nag_every_min: 10, nag_lines: ["שורה 1", "שורה 2", "שורה 3"] }],
});
const rid = created.reminders[0].id;
const nagNow = () => sql`update nudnik.reminders set next_nag_at = now() - interval '1 second' where id = ${rid}`;
const before = sentTo("sendMessage").length;
await tick();
await nagNow();
await tick();
check(sentTo("sendMessage").length === before, "first two notifications are push only");
await nagNow();
const t3 = await tick();
const esc1 = sentTo("sendMessage").at(-1)?.body;
check(t3.telegram === 1 && esc1?.chat_id === CHAT && /לשלם ארנונה/.test(esc1.text) && /2 התראות בלי תגובה/.test(esc1.text), "third one also goes to Telegram", esc1);
const [row1] = await sql`
  select m.message_id as tg_message_id, m.chat_id, r.escalated_at
  from nudnik.reminders r join nudnik.telegram_messages m on m.reminder_id = r.id where r.id = ${rid}`;
check(Number(row1?.tg_message_id) === nextMessageId && Number(row1?.chat_id) === CHAT && row1?.escalated_at, "message id kept", row1);

// 4. The next escalation replaces the previous message.
await nagNow();
await tick();
check(sentTo("deleteMessage").at(-1)?.body.message_id === Number(row1.tg_message_id), "the old message is deleted before the new one");

// 5. Snooze from Telegram.
const hexId = rid.replaceAll("-", "");
await hook({ update_id: 4, callback_query: { id: "cq1", data: `s10:${hexId}`, message: { message_id: nextMessageId, chat: { id: CHAT } } } });
const [row2] = await sql`
  select next_nag_at, ignored_nags, (select count(*)::int from nudnik.telegram_messages where reminder_id = r.id) as live
  from nudnik.reminders r where id = ${rid}`;
check(row2.ignored_nags === 0 && row2.live === 0 && row2.next_nag_at > new Date(Date.now() + 9 * 60_000), "snooze button: later, count reset", row2);
check(/נדחה/.test(sentTo("editMessageText").at(-1)?.body.text) && sentTo("answerCallbackQuery").at(-1)?.body.callback_query_id === "cq1", "message closed and tap answered");

// 6. Escalate again, then mark done from Telegram.
await sql`update nudnik.reminders set ignored_nags = 2, next_nag_at = now() - interval '1 second' where id = ${rid}`;
await tick();
await hook({ update_id: 5, callback_query: { id: "cq2", data: `d:${hexId}`, message: { message_id: nextMessageId, chat: { id: CHAT } } } });
const [row3] = await sql`select done_at, next_nag_at from nudnik.reminders where id = ${rid}`;
check(row3.done_at && row3.next_nag_at === null, "done button marks it done");
check(/בוצע/.test(sentTo("editMessageText").at(-1)?.body.text), "message shows it is done");

// 7. Another chat can't touch this reminder.
await api(`/reminders/${rid}`, "PATCH", { done: false });
await hook({ update_id: 6, callback_query: { id: "cq3", data: `d:${hexId}`, message: { message_id: 5, chat: { id: 4242 } } } });
const [row4] = await sql`select done_at from nudnik.reminders where id = ${rid}`;
check(row4.done_at === null, "a stranger's tap does nothing");

// 8. Done in the app closes a live Telegram message.
await sql`update nudnik.reminders set ignored_nags = 2, next_nag_at = now() - interval '1 second' where id = ${rid}`;
await tick();
const edits = sentTo("editMessageText").length;
await api(`/reminders/${rid}`, "PATCH", { done: true });
check(sentTo("editMessageText").length === edits + 1 && /בוצע/.test(sentTo("editMessageText").at(-1)?.body.text), "done in the app closes the Telegram message");

// 8b. Deleting it in the app deletes its live Telegram message.
const r3 = (await api("/reminders", "POST", { items: [{ title: "למחוק", due_at: new Date(Date.now() - 60_000).toISOString() }] })).reminders[0].id;
await sql`update nudnik.reminders set ignored_nags = 2, next_nag_at = now() - interval '1 second' where id = ${r3}`;
await tick();
const liveId = nextMessageId;
await api(`/reminders/${r3}`, "DELETE");
check(sentTo("deleteMessage").at(-1)?.body.message_id === liveId, "deleting in the app deletes the Telegram message", sentTo("deleteMessage").at(-1)?.body);

// 8c. ✓ from Telegram on a repeating reminder makes its next time, like the app does.
const daily = (await api("/reminders", "POST", {
  items: [{ title: "לקחת כדור", due_at: new Date(Date.now() - 60_000).toISOString(), repeat: { freq: "daily" } }],
})).reminders[0].id;
await sql`update nudnik.reminders set ignored_nags = 2, next_nag_at = now() - interval '1 second' where id = ${daily}`;
await tick();
await hook({ update_id: 61, callback_query: { id: "cq-daily", data: `d:${daily.replaceAll("-", "")}`, message: { message_id: nextMessageId, chat: { id: CHAT } } } });
const [series] = await sql`
  select r.done_at, n.due_at as next_due, n.done_at as next_done
  from nudnik.reminders r left join nudnik.reminders n on n.id = r.series_next where r.id = ${daily}`;
check(series?.done_at && series.next_due > new Date() && series.next_done === null, "✓ on a daily reminder makes tomorrow's", series);

// 9. A note sent to the bot is saved.
await hook({ update_id: 7, message: { message_id: 9, chat: { id: CHAT, type: "private" }, text: "מחר בשמונה להתקשר לאמא" } });
const saved = await sql`select title, source from nudnik.reminders where user_id = ${userId} and source = 'telegram'`;
check(saved.length >= 1, "a note sent to the bot becomes a reminder", saved);
check(/נשמר בנודניק/.test(sentTo("sendMessage").at(-1)?.body.text ?? ""), "the bot answers what was saved", sentTo("sendMessage").at(-1)?.body);

// 9b. "תמחק…" sent to the bot deletes the reminder, and its live Telegram message goes too.
const trash = (await api("/reminders", "POST", { items: [{ title: "להוציא את הזבל", due_at: new Date(Date.now() - 60_000).toISOString() }] })).reminders[0].id;
await sql`update nudnik.reminders set ignored_nags = 2, next_nag_at = now() - interval '1 second' where id = ${trash}`;
await tick();
const trashMsg = nextMessageId;
await hook({ update_id: 71, message: { message_id: 12, chat: { id: CHAT, type: "private" }, text: "תמחק את הזבל" } });
check((await sql`select 1 from nudnik.reminders where id = ${trash}`).length === 0, "a delete sent to the bot deletes the reminder");
check(sentTo("deleteMessage").at(-1)?.body.message_id === trashMsg, "…and its escalated Telegram message", sentTo("deleteMessage").at(-1)?.body);

// 10. /list shows what's open.
await api("/reminders", "POST", { items: [{ title: "באיחור", due_at: new Date(Date.now() - 3600_000).toISOString() }] });
const beforeList = sentTo("sendMessage").length;
await hook({ update_id: 8, message: { message_id: 10, chat: { id: CHAT, type: "private" }, text: "/list" } });
check(sentTo("sendMessage").length > beforeList && sentTo("sendMessage").at(-1)?.body.reply_markup, "/list sends open reminders with buttons");

// 11. A user who blocked the bot gets unlinked.
const r2 = (await api("/reminders", "POST", { items: [{ title: "עוד משהו", due_at: new Date(Date.now() - 60_000).toISOString() }] })).reminders[0].id;
await sql`update nudnik.reminders set ignored_nags = 5 where id = ${r2}`;
blocked = true;
await tick();
blocked = false;
check((await api("/state")).telegram.linked === null, "blocked bot: chat unlinked");

// 12. Test message, unlink, remove the bot.
const relink = await api("/telegram/link", "POST", { app_url: "https://example.github.io/nudnik/" });
await hook({ update_id: 9, message: { message_id: 11, chat: { id: CHAT, type: "private", first_name: "תומר" }, text: `/start ${new URL(relink.link_url).searchParams.get("start")}` } });
check((await api("/telegram/test", "POST", {})).sent === true, "test message sent");
await api("/telegram/link", "DELETE");
check((await api("/state")).telegram.linked === null, "unlinked");
await api("/telegram/bot", "DELETE");
check((await api("/state")).telegram.bot === null && sentTo("deleteWebhook").length === 1, "bot removed and webhook deleted");

// Clean up.
await sql`delete from nudnik.users where id = ${userId}`;
if (signupBefore) await sql`update nudnik.config set value = ${signupBefore.value} where key = 'signup_mode'`;
else await sql`delete from nudnik.config where key = 'signup_mode'`;
await sql.end();
await tg.shutdown();
console.log(failures ? `${failures} FAILED` : "all passed");
Deno.exit(failures ? 1 : 0);
