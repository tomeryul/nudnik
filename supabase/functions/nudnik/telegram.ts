// Telegram: where an ignored reminder escalates to. Web push on iPhone shows no
// action buttons and can't ring through Silent or Focus, so after a few
// notifications without a tap the reminder also comes from the owner's own
// Telegram bot, with "✓ בוצע" and snooze buttons that act on the server.
//
// Setup, all from the app (Settings → טלגרם):
//   1. Make a bot with @BotFather and paste its token: POST /telegram/bot.
//      The server checks it (getMe), points the bot's webhook here with a
//      random secret, and keeps the token in nudnik.config.
//   2. "חיבור" opens t.me/<bot>?start=<one-time code>; pressing Start links
//      that chat to the account (POST /telegram/link makes the code).
// After that, POST /telegram/webhook gets the button taps and any text sent to
// the bot, which is saved as a note like the iPhone Shortcut does.
import { sameSecret, type Sql } from "./db.ts";
import { addDays, localDateStr, localMinutes, partsInTz, zonedToUtc } from "./time.ts";
import { MAX_PIXELS, shrinkImage } from "./image.ts";

export class TgError extends Error {
  constructor(public status: number, public description: string) {
    super(`telegram ${status}: ${description}`);
  }
}

const apiBase = () => (Deno.env.get("NUDNIK_TELEGRAM_API") ?? "https://api.telegram.org").replace(/\/+$/, "");

/** One Bot API call. Throws TgError with Telegram's own code and description. */
export async function tgCall(token: string, method: string, params: Record<string, unknown> = {}, timeoutMs = 8000) {
  let res: Response;
  try {
    res = await fetch(`${apiBase()}/bot${token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new TgError(0, String(e).slice(0, 200));
  }
  let data: any = null;
  try {
    data = await res.json();
  } catch { /* not JSON */ }
  if (!data?.ok) throw new TgError(data?.error_code ?? res.status, String(data?.description ?? res.statusText).slice(0, 200));
  return data.result;
}

/** Same, for calls whose failure changes nothing (closing an old message, a reply). */
async function tgTry(token: string, method: string, params: Record<string, unknown>, timeoutMs = 5000) {
  try {
    return await tgCall(token, method, params, timeoutMs);
  } catch (e) {
    console.error("telegram", method, e instanceof TgError ? `${e.status} ${e.description}` : e);
    return null;
  }
}

// ---------------------------------------------------------------- the bot

export interface Bot {
  token: string;
  username: string;
  secret: string;
  owner: string | null;
}

export async function loadBot(sql: Sql): Promise<Bot | null> {
  const rows = await sql`
    select key, value from nudnik.config
    where key in ('telegram_token', 'telegram_bot', 'telegram_secret', 'telegram_owner')`;
  const c = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  if (!c.telegram_token || !c.telegram_bot || !c.telegram_secret) return null;
  return { token: c.telegram_token, username: c.telegram_bot, secret: c.telegram_secret, owner: c.telegram_owner ?? null };
}

export const TOKEN_RE = /^\d{5,16}:[A-Za-z0-9_-]{30,60}$/;

function randomCode(bytes: number): string {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha256hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

export type SetupProblem = "bad_token" | "not_bot" | "webhook_failed" | "bot_owned";

/**
 * Checks a token from @BotFather, points its webhook at this function and keeps
 * it. Only the user who connected the bot can replace it. A different bot can't
 * write to chats linked to the old one, so those links are dropped.
 */
export async function setupBot(
  sql: Sql,
  userId: string,
  token: string,
  webhookUrl: string,
): Promise<{ ok: true; bot: Bot } | { ok: false; problem: SetupProblem; detail?: string }> {
  const current = await loadBot(sql);
  if (current?.owner && current.owner !== userId) return { ok: false, problem: "bot_owned" };
  if (!TOKEN_RE.test(token)) return { ok: false, problem: "bad_token" };
  let me: any;
  try {
    me = await tgCall(token, "getMe");
  } catch (e) {
    return { ok: false, problem: "bad_token", detail: e instanceof TgError ? e.description : String(e) };
  }
  if (!me?.is_bot || !me.username) return { ok: false, problem: "not_bot" };
  const secret = randomCode(32).replace(/[^A-Za-z0-9_-]/g, "");
  try {
    await tgCall(token, "setWebhook", {
      url: webhookUrl,
      secret_token: secret,
      allowed_updates: ["message", "callback_query"],
      drop_pending_updates: true,
      max_connections: 10,
    });
  } catch (e) {
    return { ok: false, problem: "webhook_failed", detail: e instanceof TgError ? e.description : String(e) };
  }
  // The menu next to the text box, and the line shown before Start is pressed.
  await tgTry(token, "setMyCommands", {
    commands: [
      { command: "list", description: "מה פתוח עכשיו" },
      { command: "start", description: "חיבור לנודניק" },
    ],
  });
  await tgTry(token, "setMyDescription", {
    description: "נודניק שולח לכאן תזכורות שלא סומנו, עם כפתור ✓ בוצע ודחייה. מחברים מהאפליקציה: הגדרות ← טלגרם.",
  });
  await sql.begin(async (tx: any) => {
    if (current && current.username.toLowerCase() !== String(me.username).toLowerCase()) {
      await tx`delete from nudnik.telegram_links`;
      await tx`delete from nudnik.telegram_link_codes`;
      await tx`delete from nudnik.telegram_messages`;
    }
    for (const [key, value] of [
      ["telegram_token", token],
      ["telegram_bot", String(me.username)],
      ["telegram_secret", secret],
      ["telegram_owner", userId],
    ]) {
      await tx`
        insert into nudnik.config (key, value) values (${key}, ${value})
        on conflict (key) do update set value = excluded.value, updated_at = now()`;
    }
  });
  return { ok: true, bot: (await loadBot(sql))! };
}

/** Switches the bot off: no webhook, no token, no links. */
export async function removeBot(sql: Sql, userId: string): Promise<boolean> {
  const bot = await loadBot(sql);
  if (!bot) return true;
  if (bot.owner && bot.owner !== userId) return false;
  await tgTry(bot.token, "deleteWebhook", { drop_pending_updates: true });
  await sql.begin(async (tx: any) => {
    await tx`delete from nudnik.config where key in ('telegram_token', 'telegram_bot', 'telegram_secret', 'telegram_owner')`;
    await tx`delete from nudnik.telegram_links`;
    await tx`delete from nudnik.telegram_link_codes`;
    await tx`delete from nudnik.telegram_messages`;
  });
  return true;
}

/** What the app shows in Settings. */
export async function telegramInfo(sql: Sql, userId: string) {
  const bot = await loadBot(sql);
  const [link] = await sql`
    select name, username, linked_at from nudnik.telegram_links where user_id = ${userId}`;
  return {
    bot: bot ? bot.username : null,
    can_setup: !bot?.owner || bot.owner === userId,
    linked: bot && link ? { name: link.name, username: link.username, since: link.linked_at } : null,
  };
}

/** A one-time t.me link (valid 30 minutes) that links the chat where Start is pressed. */
export async function makeLinkCode(sql: Sql, userId: string, appUrl: string | null) {
  const bot = await loadBot(sql);
  if (!bot) return null;
  const code = randomCode(24); // 32 characters; Telegram allows up to 64 of A-Z a-z 0-9 _ -
  await sql.begin(async (tx: any) => {
    await tx`delete from nudnik.telegram_link_codes where user_id = ${userId} or expires_at < now()`;
    await tx`
      insert into nudnik.telegram_link_codes (code_hash, user_id, app_url, expires_at)
      values (${await sha256hex(code)}, ${userId}, ${appUrl}, now() + interval '30 minutes')`;
  });
  return { url: `https://t.me/${bot.username}?start=${code}`, bot: bot.username };
}

export async function unlink(sql: Sql, userId: string) {
  const bot = await loadBot(sql);
  const [link] = await sql`delete from nudnik.telegram_links where user_id = ${userId} returning chat_id`;
  await sql`delete from nudnik.telegram_messages where user_id = ${userId}`;
  if (bot && link) {
    await tgTry(bot.token, "sendMessage", {
      chat_id: num(link.chat_id),
      text: "נותקתי מנודניק. תזכורות כבר לא יגיעו לכאן. אפשר לחבר שוב מהאפליקציה: הגדרות ← טלגרם.",
    });
  }
}

export async function sendTest(sql: Sql, userId: string): Promise<boolean> {
  const bot = await loadBot(sql);
  const [link] = await sql`select chat_id from nudnik.telegram_links where user_id = ${userId}`;
  if (!bot || !link) return false;
  const r = await tgTry(bot.token, "sendMessage", {
    chat_id: num(link.chat_id),
    parse_mode: "HTML",
    text: "🔔 <b>ככה ייראה נודניק בטלגרם</b>\nכשמתעלמים מתזכורת היא מגיעה גם לכאן. הכפתורים עובדים ישר מפה.",
    reply_markup: { inline_keyboard: [[{ text: "✓ בוצע", callback_data: "t" }, { text: "עוד 10 דק׳", callback_data: "t" }]] },
  });
  return Boolean(r);
}

// ---------------------------------------------------------------- messages

export const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const pad = (n: number) => String(n).padStart(2, "0");
/** Postgres hands bigint columns back as strings; Telegram ids fit in a JS number. */
const num = (v: unknown) => Number(v);
const hex = (id: string) => id.replaceAll("-", "");
const uuidFromHex = (h: string) => `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;

/** "היום ב-18:00", "אתמול ב-09:30", "מחר ב-08:00", "ב-24.12 ב-09:00". */
export function whenLabel(at: Date, tz: string, now = new Date()): string {
  const p = partsInTz(at, tz);
  const time = `${pad(p.hour)}:${pad(p.minute)}`;
  const day = localDateStr(at, tz);
  const today = localDateStr(now, tz);
  if (day === today) return `היום ב-${time}`;
  if (day === addDays(today, -1)) return `אתמול ב-${time}`;
  if (day === addDays(today, 1)) return `מחר ב-${time}`;
  return `ב-${p.day}.${p.month} ב-${time}`;
}

/** "נדחה למחר ב-09:00", "נדחה ל-24.12 ב-09:00". */
export function snoozedLabel(until: Date, tz: string, now = new Date()): string {
  return `נדחה ל${whenLabel(until, tz, now).replace(/^ב-/, "-")}`;
}

export interface EscalatedReminder {
  id: string;
  title: string;
  emoji: string | null;
  priority: string;
  due_at: Date | null;
  ignored: number; // notifications already sent without a tap
}

/** Before 05:00 the night isn't over yet: the next morning is this one ("הבוקר"), as in the app. */
const stillNight = (tz: string, now: Date) => localMinutes(now, tz) < 5 * 60;

/** The next morning at 09:00 in the user's zone (the morning button): tomorrow's, or this one's after midnight. */
export function nextMorning(tz: string, now = new Date()): Date {
  return zonedToUtc(`${addDays(localDateStr(now, tz), stillNight(tz, now) ? 0 : 1)}T09:00`, tz);
}

/** The escalation message: what, the nag line, since when, and the buttons. */
export function escalationMessage(r: EscalatedReminder, nag: string, tz: string, appUrl: string | null, now = new Date()) {
  const lines = [
    `${r.priority === "high" ? "‼︎ " : ""}<b>${esc(`${r.emoji ? r.emoji + " " : ""}${r.title}`)}</b>`,
    esc(nag),
  ];
  const meta = [
    r.due_at ? `⏰ ${whenLabel(r.due_at, tz, now)}` : null,
    r.ignored > 0 ? (r.ignored === 1 ? "התראה אחת בלי תגובה" : `${r.ignored} התראות בלי תגובה`) : null,
  ].filter(Boolean);
  if (meta.length) lines.push(`<i>${meta.join(" · ")}</i>`);
  lines.push("<i>↩︎ אפשר לענות להודעה הזאת במה שהתקדם, ואעדכן מתי להזכיר שוב</i>");
  const id = hex(r.id);
  const keyboard: Record<string, unknown>[][] = [
    [{ text: "✓ בוצע", callback_data: `d:${id}` }],
    [
      { text: "עוד 10 דק׳", callback_data: `s10:${id}` },
      { text: "עוד שעה", callback_data: `s60:${id}` },
      { text: stillNight(tz, now) ? "הבוקר ב-09:00" : "מחר ב-09:00", callback_data: `sm:${id}` },
    ],
  ];
  if (appUrl) keyboard.push([{ text: "פתיחה בנודניק", url: `${appUrl}?r=${r.id}` }]);
  return {
    text: lines.join("\n"),
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
    reply_markup: { inline_keyboard: keyboard },
  };
}

/**
 * The message after it was handled: what happened, and no buttons. After a progress
 * update it stays the reminder's message: where it stands, when it comes again, and ✓.
 */
export function closedMessage(
  title: string,
  emoji: string | null,
  state: { done: true } | { until: Date; tz: string; progress?: string | null },
  now = new Date(),
  id: string | null = null,
) {
  const name = esc(`${emoji ? emoji + " " : ""}${title}`);
  if ("progress" in state && id) {
    const lines = [`📝 <b>${name}</b>`, state.progress ? esc(state.progress) : null, `<i>⏰ אזכיר ${whenLabel(state.until, state.tz, now)}</i>`];
    return {
      text: lines.filter(Boolean).join("\n"),
      parse_mode: "HTML",
      reply_markup: { inline_keyboard: [[{ text: "✓ בוצע", callback_data: `d:${hex(id)}` }]] },
    };
  }
  const text = "done" in state
    ? `✅ <s>${name}</s>\nבוצע. כל הכבוד!`
    : `💤 <b>${name}</b>\n${snoozedLabel(state.until, state.tz, now)}`;
  return { text, parse_mode: "HTML", reply_markup: { inline_keyboard: [] } };
}

/** What a tap did: done (until null), snoozed until a time, or it was already done. */
export interface ButtonOutcome {
  title: string;
  emoji: string | null;
  tz: string;
  already: boolean;
  until: Date | null;
}

export type ButtonAction = { kind: "done"; id: string } | { kind: "snooze"; id: string; min: number | "morning" } | { kind: "test" };

/** "d:<id>", "s10:<id>", "s60:<id>", "sm:<id>", "t". */
export function parseButton(data: unknown): ButtonAction | null {
  if (data === "t") return { kind: "test" };
  const m = typeof data === "string" ? /^(d|s(\d{1,4})|sm):([0-9a-f]{32})$/.exec(data) : null;
  if (!m) return null;
  const id = uuidFromHex(m[3]);
  if (m[1] === "d") return { kind: "done", id };
  if (m[1] === "sm") return { kind: "snooze", id, min: "morning" };
  const min = Number(m[2]);
  return min >= 1 && min <= 7 * 1440 ? { kind: "snooze", id, min } : null;
}

// ---------------------------------------------------------------- escalation (from the tick)

export interface EscalationRow extends EscalatedReminder {
  user_id: string; // who it goes to: whoever does the reminder
  tz: string; // theirs
  chat_id: string | number; // their linked chat
  app_url: string | null;
  tg_chat_id: string | number | null; // the previous message they got for it, if still open
  tg_message_id: string | number | null;
}

/**
 * Sends each reminder to the chat of the person it is for. Their previous
 * message for the same reminder is deleted first, so a chat holds one live
 * message per reminder and every escalation still rings. Someone who blocked
 * the bot is unlinked.
 */
export async function escalate(sql: Sql, rows: EscalationRow[], nagFor: (r: EscalationRow) => string, now = new Date()) {
  if (!rows.length) return { sent: 0, failed: 0 };
  const bot = await loadBot(sql);
  if (!bot) return { sent: 0, failed: 0 };
  let sent = 0, failed = 0;
  const blocked = new Set<string>();
  for (const r of rows) {
    if (blocked.has(r.user_id)) continue;
    if (r.tg_message_id && r.tg_chat_id) {
      const old = { chat_id: num(r.tg_chat_id), message_id: num(r.tg_message_id) };
      const gone = await tgTry(bot.token, "deleteMessage", old);
      // Telegram deletes only messages under 48 hours old; an older one just loses its buttons.
      if (!gone) await tgTry(bot.token, "editMessageReplyMarkup", { ...old, reply_markup: { inline_keyboard: [] } });
    }
    try {
      const msg = await tgCall(bot.token, "sendMessage", {
        chat_id: num(r.chat_id),
        ...escalationMessage(r, nagFor(r), r.tz, r.app_url, now),
      });
      await sql`
        insert into nudnik.telegram_messages (reminder_id, user_id, chat_id, message_id)
        values (${r.id}, ${r.user_id}, ${r.chat_id}, ${msg.message_id})
        on conflict (reminder_id, user_id) do update
        set chat_id = excluded.chat_id, message_id = excluded.message_id, sent_at = now()`;
      await sql`update nudnik.reminders set escalated_at = coalesce(escalated_at, now()) where id = ${r.id}`;
      sent++;
    } catch (e) {
      failed++;
      const err = e as TgError;
      console.error("telegram escalate", err.status, err.description ?? String(e));
      await sql`delete from nudnik.telegram_messages where reminder_id = ${r.id} and user_id = ${r.user_id}`;
      if (err.status === 403 || (err.status === 400 && /chat not found/i.test(err.description))) {
        blocked.add(r.user_id);
        await sql`delete from nudnik.telegram_links where user_id = ${r.user_id} and chat_id = ${r.chat_id}`;
      }
    }
  }
  return { sent, failed };
}

export type LiveMessage = { chat_id: string | number; message_id: string | number };
export type CloseState =
  | { done: true }
  | { until: Date; tz: string }
  | { until: Date; tz: string; progress: string | null } // a progress update: the message stays, with ✓
  | { deleted: true };

/** The open Telegram messages of a reminder (one per person it went to). */
export async function liveMessages(sql: Sql, reminderId: string): Promise<LiveMessage[]> {
  return await sql<LiveMessage[]>`select chat_id, message_id from nudnik.telegram_messages where reminder_id = ${reminderId}`;
}

/**
 * The reminder was done, snoozed, moved or deleted: its open Telegram messages
 * lose their buttons and say what happened (or go away, when it was deleted).
 * After a progress update they stay its messages (a reply or ✓ still reaches it).
 * Pass `live` when the reminder is already gone.
 */
export async function closeLive(
  sql: Sql,
  r: { id: string; title: string; emoji?: string | null },
  state: CloseState,
  live?: LiveMessage[],
): Promise<LiveMessage[]> {
  const msgs: LiveMessage[] = live ?? ("progress" in state
    ? await sql<LiveMessage[]>`select chat_id, message_id from nudnik.telegram_messages where reminder_id = ${r.id}`
    : await sql<LiveMessage[]>`
      delete from nudnik.telegram_messages where reminder_id = ${r.id} returning chat_id, message_id`);
  if (!msgs.length) return [];
  const bot = await loadBot(sql);
  if (bot) {
    let emoji = r.emoji;
    if (emoji === undefined && !("deleted" in state)) {
      const [c] = await sql`
        select c.emoji from nudnik.reminders r join nudnik.categories c on c.id = r.category_id where r.id = ${r.id}`;
      emoji = c?.emoji ?? null;
    }
    for (const m of msgs) {
      const where = { chat_id: num(m.chat_id), message_id: num(m.message_id) };
      if ("deleted" in state) await tgTry(bot.token, "deleteMessage", where, 4000);
      else await tgTry(bot.token, "editMessageText", { ...where, ...closedMessage(r.title, emoji ?? null, state, new Date(), r.id) }, 4000);
    }
  }
  return msgs;
}

// ---------------------------------------------------------------- webhook

export interface WebhookDeps {
  /** Reads a note (and maybe a picture) with Claude and saves it; returns the reply text. */
  saveNote: (userId: string, text: string, image: { media_type: string; data: string } | null) => Promise<string>;
  /**
   * Marks a reminder done or snoozes it as `userId`, the same way the app does
   * (which also closes its Telegram messages). null when it isn't theirs to change.
   */
  update: (userId: string, id: string, action: Exclude<ButtonAction, { kind: "test" }>) => Promise<ButtonOutcome | null>;
  /**
   * A reply to a reminder's message, as `userId`: Claude reads how it's going and
   * updates it, the same way the app's "מה התקדם?" does. Returns the answer to
   * send, or null when the reminder isn't theirs (any more).
   */
  progress?: (userId: string, id: string, text: string) => Promise<string | null>;
}

/** Runs work after the response when the platform allows it (Supabase), else before. */
function later(work: Promise<unknown>): Promise<unknown> {
  const rt = (globalThis as any).EdgeRuntime;
  if (rt?.waitUntil) {
    rt.waitUntil(work);
    return Promise.resolve();
  }
  return work;
}

const NOT_LINKED = "הבוט הזה שולח תזכורות מנודניק. מחברים אותו מהאפליקציה: הגדרות ← טלגרם ← חיבור.";
const HOW_TO = "כשמתעלמים מתזכורת היא מגיעה גם לכאן, עם ✓ בוצע ודחייה. אפשר גם לענות לה במה שהתקדם (״עשיתי חצי, אמשיך בערב״), ואעדכן מתי להזכיר שוב.\nאפשר גם לכתוב לי פתק, למשל ״מחר בשמונה להתקשר לאמא״, או להעביר לכאן הודעה, והוא יישמר בנודניק.\n/list מראה מה פתוח עכשיו.";

/** POST /telegram/webhook: button taps, /start <code>, and notes sent to the bot. */
export async function handleWebhook(sql: Sql, req: Request, deps: WebhookDeps): Promise<Response> {
  const bot = await loadBot(sql);
  const given = req.headers.get("x-telegram-bot-api-secret-token") ?? "";
  if (!bot || !given || !sameSecret(given, bot.secret)) return new Response("forbidden", { status: 401 });
  let update: any;
  try {
    update = await req.json();
  } catch {
    return new Response("ok");
  }
  try {
    if (update.callback_query) await onButton(sql, bot, update.callback_query, deps);
    else if (update.message) {
      await later(onMessage(sql, bot, update.message, deps).catch((e) => console.error("telegram message", e)));
    }
  } catch (e) {
    // Answer 200 anyway: Telegram would otherwise send the same update again and again.
    console.error("telegram webhook", e);
  }
  return new Response("ok");
}

async function onButton(sql: Sql, bot: Bot, cq: any, deps: WebhookDeps) {
  const answer = (text: string) => tgTry(bot.token, "answerCallbackQuery", { callback_query_id: cq.id, text });
  const chatId = cq.message?.chat?.id;
  const messageId = cq.message?.message_id;
  const action = parseButton(cq.data);
  if (!action) return await answer("הכפתור הזה כבר לא עובד");
  if (action.kind === "test") return await answer("זה רק ניסיון 🙂 בתזכורת אמיתית זה יסמן אותה");
  const here = chatId && messageId ? { chat_id: chatId, message_id: messageId } : null;
  const edit = (body: Record<string, unknown>) => here ? tgTry(bot.token, "editMessageText", { ...here, ...body }) : null;
  const [link] = chatId ? await sql`select user_id from nudnik.telegram_links where chat_id = ${chatId}` : [];
  // Is this the reminder's live message? Then the app's update closes it with the others.
  const [live] = link && here ? await sql`
    select 1 from nudnik.telegram_messages where chat_id = ${chatId} and message_id = ${messageId}` : [];
  const out = link ? await deps.update(link.user_id, action.id, action) : null;
  if (!out) {
    await answer("הפתק הזה כבר לא קיים");
    if (here) await tgTry(bot.token, "editMessageReplyMarkup", { ...here, reply_markup: { inline_keyboard: [] } });
    return;
  }
  if (out.already) {
    await answer("כבר סומן בוצע ✓");
    await edit(closedMessage(out.title, out.emoji, { done: true }));
    await sql`delete from nudnik.telegram_messages where reminder_id = ${action.id} and chat_id = ${chatId}`;
    return;
  }
  const state = out.until ? { until: out.until, tz: out.tz } : { done: true as const };
  await answer(out.until ? `💤 ${snoozedLabel(out.until, out.tz)}` : "✓ בוצע");
  if (!live) await edit(closedMessage(out.title, out.emoji, state));
}

async function onMessage(sql: Sql, bot: Bot, msg: any, deps: WebhookDeps) {
  const chat = msg.chat;
  if (!chat || chat.type !== "private") return;
  const reply = (text: string, extra: Record<string, unknown> = {}) =>
    tgTry(bot.token, "sendMessage", { chat_id: chat.id, text, ...extra });
  const text = String(msg.text ?? msg.caption ?? "").trim();

  const start = /^\/start(?:@\w+)?(?:\s+(\S+))?$/.exec(text);
  if (start) {
    const code = start[1];
    if (!code) {
      const [link] = await sql`select 1 from nudnik.telegram_links where chat_id = ${chat.id}`;
      return void await reply(link ? `כבר מחובר ✓\n${HOW_TO}` : NOT_LINKED);
    }
    const [pending] = await sql`
      delete from nudnik.telegram_link_codes
      where code_hash = ${await sha256hex(code)}
      returning user_id, app_url, expires_at > now() as fresh`;
    if (!pending?.fresh) {
      return void await reply("הקישור הזה כבר לא תקף. פותחים קישור חדש מנודניק: הגדרות ← טלגרם ← חיבור.");
    }
    const name = [chat.first_name, chat.last_name].filter(Boolean).join(" ") || (chat.username ? `@${chat.username}` : null);
    await sql.begin(async (tx: any) => {
      await tx`delete from nudnik.telegram_links where chat_id = ${chat.id} and user_id <> ${pending.user_id}`;
      await tx`
        insert into nudnik.telegram_links (user_id, chat_id, name, username, app_url)
        values (${pending.user_id}, ${chat.id}, ${name ? String(name).slice(0, 80) : null}, ${chat.username ?? null}, ${pending.app_url})
        on conflict (user_id) do update
          set chat_id = excluded.chat_id, name = excluded.name, username = excluded.username,
              app_url = coalesce(excluded.app_url, nudnik.telegram_links.app_url),
              linked_at = now()`;
    });
    return void await reply(`✓ מחובר לנודניק!\n${HOW_TO}`);
  }

  const [link] = await sql`select user_id from nudnik.telegram_links where chat_id = ${chat.id}`;
  if (!link) return void await reply(NOT_LINKED);

  if (/^\/list(?:@\w+)?$/.test(text)) return void await sendList(sql, bot, link.user_id, chat.id);
  if (/^\/help(?:@\w+)?$/.test(text)) return void await reply(HOW_TO);

  // A reply to a reminder's message: how it's going ("עשיתי חצי, אמשיך בערב").
  // Telegram on iPhone sends a reply typed into a notification this way too.
  const about = text && deps.progress ? await repliedReminder(sql, chat.id, msg.reply_to_message) : null;
  if (about) {
    await tgTry(bot.token, "sendChatAction", { chat_id: chat.id, action: "typing" });
    const out = await deps.progress!(link.user_id, about, text);
    if (out) return void await reply(out, { reply_parameters: { message_id: msg.message_id, allow_sending_without_reply: true } });
  }

  // A note (typed or forwarded), maybe with a picture: save it, like the Shortcut does.
  let image: { media_type: string; data: string } | null = null;
  if (Array.isArray(msg.photo) && msg.photo.length) image = await downloadPhoto(bot, msg.photo);
  if (!text && !image) {
    return void await reply("אפשר לשלוח לי טקסט או צילום מסך, ואשמור אותו כפתק בנודניק.");
  }
  await tgTry(bot.token, "sendChatAction", { chat_id: chat.id, action: "typing" });
  const forwarded = msg.forward_origin || msg.forward_from || msg.forward_sender_name;
  const from = forwarded ? forwardName(msg) : null;
  const note = from ? `הודעה מ${from}:\n${text}` : text;
  let out: string;
  try {
    out = await deps.saveNote(link.user_id, note, image);
  } catch (e) {
    console.error("telegram note", e);
    out = "משהו השתבש בשמירה. כדאי לנסות שוב עוד מעט.";
  }
  await reply(out.replace(/^[‏\s]+/, ""), { reply_parameters: { message_id: msg.message_id, allow_sending_without_reply: true } });
}

/** The reminder a replied-to bot message is about: a reminder's message (by its row, or by its ✓ button). */
async function repliedReminder(sql: Sql, chatId: number, m: any): Promise<string | null> {
  if (!m?.message_id || !m.from?.is_bot) return null;
  const [row] = await sql`
    select reminder_id from nudnik.telegram_messages where chat_id = ${chatId} and message_id = ${m.message_id}`;
  if (row) return row.reminder_id;
  for (const line of m.reply_markup?.inline_keyboard ?? []) {
    for (const b of line ?? []) {
      const a = parseButton(b?.callback_data);
      if (a && a.kind !== "test") return a.id;
    }
  }
  return null;
}

function forwardName(msg: any): string | null {
  const o = msg.forward_origin;
  const u = o?.sender_user ?? msg.forward_from;
  const n = u ? [u.first_name, u.last_name].filter(Boolean).join(" ") : o?.sender_user_name ?? o?.chat?.title ?? msg.forward_sender_name;
  return n ? String(n).slice(0, 60) : null;
}

const MAX_PHOTO = 3_700_000;

/**
 * Telegram keeps each photo in a few sizes. Claude bills a picture by its pixels, so
 * this takes the biggest one near MAX_PIXELS (shrunk the rest of the way), not the original.
 */
export function photoSize<T extends { width: number; height: number; file_size?: number }>(sizes: T[]): T | null {
  const fit = sizes.filter((s) => !s.file_size || s.file_size <= MAX_PHOTO).sort((a, b) => b.width * b.height - a.width * a.height);
  return fit.find((s) => s.width * s.height <= MAX_PIXELS * 1.5) ?? fit.at(-1) ?? null;
}

async function downloadPhoto(bot: Bot, sizes: any[]): Promise<{ media_type: string; data: string } | null> {
  const fit = photoSize(sizes);
  if (!fit) return null;
  const file = await tgTry(bot.token, "getFile", { file_id: fit.file_id });
  if (!file?.file_path) return null;
  try {
    const res = await fetch(`${apiBase()}/file/bot${bot.token}/${file.file_path}`, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) return null;
    let bytes: Uint8Array = new Uint8Array(await res.arrayBuffer());
    if (bytes.length > MAX_PHOTO) return null;
    let media_type = "image/jpeg"; // Telegram re-encodes photos as JPEG
    const small = await shrinkImage(bytes, media_type);
    if (small) ({ bytes, media_type } = small);
    let bin = "";
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return { media_type, data: btoa(bin) };
  } catch {
    return null;
  }
}

/** /list: what is overdue or due today, each as a message with its buttons. */
async function sendList(sql: Sql, bot: Bot, userId: string, chatId: number) {
  const [link] = await sql`select app_url from nudnik.telegram_links where user_id = ${userId}`;
  const [{ tz }] = await sql`select tz from nudnik.users where id = ${userId}`;
  const now = new Date();
  const endOfToday = zonedToUtc(`${addDays(localDateStr(now, tz), 1)}T00:00`, tz);
  const rows = await sql`
    select r.id, r.title, r.priority, r.due_at, r.ignored_nags, c.emoji
    from nudnik.reminders r left join nudnik.categories c on c.id = r.category_id
    where ((r.user_id = ${userId} and (r.assignee_id is null or r.together)) or r.assignee_id = ${userId}) -- theirs to do
      and r.done_at is null and r.due_at is not null and r.due_at < ${endOfToday}
    order by r.due_at limit 8`;
  if (!rows.length) {
    await tgTry(bot.token, "sendMessage", { chat_id: chatId, text: "אין כרגע כלום באיחור או להיום 🎉" });
    return;
  }
  for (const r of rows) {
    const overdue = r.due_at <= now;
    const msg = escalationMessage(
      { id: r.id, title: r.title, emoji: r.emoji, priority: r.priority, due_at: r.due_at, ignored: 0 },
      overdue ? "באיחור" : "להיום",
      tz,
      link?.app_url ?? null,
      now,
    );
    await tgTry(bot.token, "sendMessage", { chat_id: chatId, ...msg });
  }
}
