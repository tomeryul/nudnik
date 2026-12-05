// HTTP API for נודניק. One edge function, many routes:
//   GET  /config                 public: VAPID key + which features are on
//   POST /session                create/load the account for this device key
//   GET  /state                  categories + reminders + settings + the last morning/evening messages
//   POST /parse                  Claude: note or pasted chat -> proposed reminders (not saved)
//   POST /reminders              save reminders (creates categories as needed)
//   PATCH/DELETE /reminders/:id  edit, complete, snooze, delete; tick one item of its list (`check`)
//   POST /reminders/:id/progress Claude: "how is it going" in the user's words -> done, or where it stands + next reminder
//   POST/PATCH/DELETE /categories[/:id]
//   POST /organize, /organize/apply   Claude regroups everything
//   GET  /usage                  Claude tokens used: today, this month, all; this account and the whole app
//   POST /push/subscribe|unsubscribe|test
//   PUT  /settings
//   POST /transcribe             audio -> text (needs OPENAI_API_KEY or GROQ_API_KEY)
//   POST /tick                   cron: send due nags, early heads-ups and morning summaries,
//                                and once a day let Claude pick which tasks get a heads-up
//   POST /ai-check               diagnostics: run the parser/organizer on sample input (cron secret)
//   POST /share                  iPhone Shortcut (share sheet / Siri): read, sort and save at once
//   POST/DELETE /share-code      make or switch off the Shortcut's connection code
//   POST/DELETE /telegram/bot    connect (token from @BotFather) or remove the escalation bot
//   POST/DELETE /telegram/link   one-time t.me link to link a chat, or unlink it
//   GET  /telegram/status        bot and link state (the app polls it while linking)
//   POST /telegram/test          a sample message with buttons
//   POST /telegram/webhook       Telegram: button taps, /start <code>, notes sent to the bot
//   POST /call/test              a test Telegram call (CallMeBot) to the user in settings
//   POST/DELETE /partner/invite  נודניק לשניים: make or cancel an invitation code for a partner
//   POST /partner/join           accept an invitation (makes the account when this device has none)
//   DELETE /partner              unlink: every shared reminder goes back to whoever made it
//   POST /place                  iPhone Shortcuts automation: arrived at / left a place (fires waiting reminders)
//   POST /keychain               no-op target of the "save the personal code" form (iCloud Keychain)
import { unzipSync } from "npm:fflate@0.8.2";
import { db, sameSecret, type Sql } from "./db.ts";
import {
  AiError, aiConfigured, ALL_NEEDS, type Assignee, CHAT_EFFORT, CHAT_THINKING, COLORS, type CommandAction, costUsd, type ExistingReminder,
  type ImageType, isAssignee, isEffort, isLead, type Lead, leadLocal, leadsThatFit,
  looksLikeCommand, type Meter, MODEL, NAG_CHOICES, noteForModel, type NowInfo, ORGANIZE_EFFORT, organize, PARSE_EFFORT,
  type ParsedReminder, parseNote, PARSE_THINKING, type PartnerNames, type OrganizePlan, type Place, PLACES, priceCard,
  PROGRESS_EFFORT, readCommands, readProgress, remindersMentioned, type SharedImage,
} from "./ai.ts";
import { type HeadsUpItem, planHeadsUps } from "./headsup.ts";
import { hebrewDateText, holidayLines, restWindowEnd, SHABBAT_CITIES } from "./calendar.ts";
import { asRepeat, latestDue, makeRepeat, nextAfter, nextLocal, type Repeat } from "./repeat.ts";
import { isAllowedPushEndpoint, type PushPayload, pushToUser, resetPushCache, vapidPublicKey } from "./push.ts";
import {
  type ButtonAction, type ButtonOutcome, closeLive, type CloseState, escalate, type EscalationRow, handleWebhook, liveMessages,
  makeLinkCode, removeBot, sendTest, setupBot, type SetupProblem, telegramInfo, nextMorning, unlink,
} from "./telegram.ts";
import {
  AUTH_URL, CallError, callText, callUsage, normalizeCallee, placeCall, refundCallSlot, takeCallSlot, TEST_CALLS_PER_DAY,
} from "./call.ts";
import { shrinkImage } from "./image.ts";
import {
  addDays, endOfLocalDay, hmToMinutes, isHm, isLocalDateTime, isValidTz, localDateStr,
  localDateTimeStr, localMinutes, partsInTz, quietWindowEnd, zonedToUtc,
} from "./time.ts";

class HttpError extends Error {
  constructor(public status: number, public code: string, message?: string) {
    super(message ?? code);
  }
}

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "access-control-allow-headers":
    "content-type, x-nudnik-key, authorization, apikey, x-client-info",
  "access-control-max-age": "86400",
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS, "content-type": "application/json; charset=utf-8" },
  });
}

/** The status and body for an error, as every route answers it. */
function errorInfo(e: unknown): { status: number; body: { error: string; message: string } } {
  if (e instanceof HttpError) return { status: e.status, body: { error: e.code, message: e.message } };
  if (e instanceof AiError) {
    const status = e.code === "ai_unavailable" ? 503 : e.code === "ai_rate_limited" ? 429 : 502;
    console.error("ai error", e.code, e.message);
    return { status, body: { error: e.code, message: e.message } };
  }
  console.error("unhandled", e);
  return { status: 500, body: { error: "server_error", message: String(e).slice(0, 300) } };
}

/**
 * For an answer that takes a while (Claude reads a whole chat in 20 s to over a
 * minute): the headers go out at once, then a filler character every 10 s keeps
 * the connection from looking idle to the phone, then the answer. The status is
 * always 200, so a failure is told in the body. JSON readers skip the leading
 * spaces; in the Shortcut's notification the right-to-left marks don't show.
 */
function slowResponse(kind: "json" | "text", work: () => Promise<string>): Response {
  const enc = new TextEncoder();
  const filler = enc.encode(kind === "json" ? " " : "\u200f");
  let timer: ReturnType<typeof setInterval> | undefined;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (bytes: Uint8Array) => {
        try {
          controller.enqueue(bytes);
        } catch {
          clearInterval(timer); // the phone went away; the work still finishes and saves
        }
      };
      send(filler);
      timer = setInterval(() => send(filler), 10_000);
      work().then((text) => send(enc.encode(text))).finally(() => {
        clearInterval(timer);
        try {
          controller.close();
        } catch { /* already closed */ }
      });
    },
    cancel() {
      clearInterval(timer);
    },
  });
  const type = kind === "json" ? "application/json" : "text/plain";
  return new Response(stream, { status: 200, headers: { ...CORS, "content-type": `${type}; charset=utf-8` } });
}

// ---------------------------------------------------------------- settings

interface Settings {
  nag_every_min: number;
  quiet: { enabled: boolean; from: string; to: string };
  summary: { enabled: boolean; at: string };
  wrap: { enabled: boolean; at: string }; // evening wrap-up: what's left of today
  shabbat: { enabled: boolean; city: string }; // hold notifications from candle lighting to havdalah
  heads_up: { enabled: boolean }; // early heads-ups (rules in headsup.ts)
  // Ignored reminders also go to Telegram: after `after` notifications without a tap,
  // every further one (all reminders, or only the urgent ‼︎ ones). After `call.after`
  // a Telegram call too (CallMeBot), and again every `call.every` minutes while it is
  // still ignored (0: once per round of ignoring).
  escalate: {
    enabled: boolean;
    after: number;
    only_high: boolean;
    call: { enabled: boolean; user: string | null; after: number; every: number }; // user: "@name" or "+972…"
  };
}

export const ESCALATE_AFTER = [0, 1, 2, 3, 5] as const;
export const CALL_AFTER = [2, 3, 4, 6, 10] as const;
export const CALL_EVERY = [0, 15, 30, 60] as const;

const DEFAULT_SETTINGS: Settings = {
  nag_every_min: 10,
  quiet: { enabled: true, from: "22:30", to: "07:30" },
  summary: { enabled: true, at: "08:00" },
  wrap: { enabled: true, at: "21:00" },
  shabbat: { enabled: false, city: "jerusalem" },
  heads_up: { enabled: true },
  escalate: { enabled: true, after: 2, only_high: false, call: { enabled: false, user: null, after: 4, every: 30 } },
};

function mergeSettings(raw: unknown): Settings {
  const s = (raw && typeof raw === "object" ? raw : {}) as Record<string, any>;
  return {
    nag_every_min: NAG_CHOICES.includes(s.nag_every_min) ? s.nag_every_min : DEFAULT_SETTINGS.nag_every_min,
    quiet: {
      enabled: typeof s.quiet?.enabled === "boolean" ? s.quiet.enabled : DEFAULT_SETTINGS.quiet.enabled,
      from: isHm(s.quiet?.from) ? s.quiet.from : DEFAULT_SETTINGS.quiet.from,
      to: isHm(s.quiet?.to) ? s.quiet.to : DEFAULT_SETTINGS.quiet.to,
    },
    summary: {
      enabled: typeof s.summary?.enabled === "boolean" ? s.summary.enabled : DEFAULT_SETTINGS.summary.enabled,
      at: isHm(s.summary?.at) ? s.summary.at : DEFAULT_SETTINGS.summary.at,
    },
    wrap: {
      enabled: typeof s.wrap?.enabled === "boolean" ? s.wrap.enabled : DEFAULT_SETTINGS.wrap.enabled,
      at: isHm(s.wrap?.at) ? s.wrap.at : DEFAULT_SETTINGS.wrap.at,
    },
    shabbat: {
      enabled: typeof s.shabbat?.enabled === "boolean" ? s.shabbat.enabled : DEFAULT_SETTINGS.shabbat.enabled,
      city: s.shabbat?.city in SHABBAT_CITIES ? s.shabbat.city : DEFAULT_SETTINGS.shabbat.city,
    },
    heads_up: {
      enabled: typeof s.heads_up?.enabled === "boolean" ? s.heads_up.enabled : DEFAULT_SETTINGS.heads_up.enabled,
    },
    escalate: {
      enabled: typeof s.escalate?.enabled === "boolean" ? s.escalate.enabled : DEFAULT_SETTINGS.escalate.enabled,
      after: ESCALATE_AFTER.includes(s.escalate?.after) ? s.escalate.after : DEFAULT_SETTINGS.escalate.after,
      only_high: typeof s.escalate?.only_high === "boolean" ? s.escalate.only_high : DEFAULT_SETTINGS.escalate.only_high,
      call: {
        enabled: s.escalate?.call?.enabled === true,
        user: normalizeCallee(s.escalate?.call?.user),
        after: CALL_AFTER.includes(s.escalate?.call?.after) ? s.escalate.call.after : DEFAULT_SETTINGS.escalate.call.after,
        every: CALL_EVERY.includes(s.escalate?.call?.every) ? s.escalate.call.every : DEFAULT_SETTINGS.escalate.call.every,
      },
    },
  };
}

/** When Shabbat mode is on and it is Shabbat or a holiday now: when it ends. Cached per tick. */
function restEnd(s: Settings, now: Date, cache = new Map<string, Date | null>()): Date | null {
  if (!s.shabbat.enabled) return null;
  if (!cache.has(s.shabbat.city)) cache.set(s.shabbat.city, restWindowEnd(now, s.shabbat.city));
  return cache.get(s.shabbat.city)!;
}

// ---------------------------------------------------------------- helpers

async function sha256hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (s: unknown): s is string => typeof s === "string" && UUID_RE.test(s);

function str(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t ? t.slice(0, max) : null;
}

function isoOrNull(v: unknown, field: string): Date | null {
  if (v === null || v === undefined || v === "") return null;
  const d = new Date(String(v));
  if (Number.isNaN(d.getTime())) throw new HttpError(400, "bad_request", `${field} is not a date`);
  return d;
}

function nagChoice(v: unknown, fallback: number): number {
  if (v === null || v === undefined || v === "") return fallback;
  const n = Number(v);
  return NAG_CHOICES.includes(n as typeof NAG_CHOICES[number]) ? n : fallback;
}

function color(v: unknown): string {
  return COLORS.includes(v as typeof COLORS[number]) ? String(v) : "blue";
}

async function body(req: Request): Promise<Record<string, any>> {
  try {
    const b = await req.json();
    return b && typeof b === "object" ? b : {};
  } catch {
    return {};
  }
}

/**
 * A reminder as `viewer` sees it. With a partner, a reminder shows on both phones,
 * so who does it and who closed it are told from the viewer's side ("me",
 * "partner", "both"), and a category only to its owner (the partner's folders
 * aren't the viewer's).
 */
const REMINDER_COLS = (sql: Sql, viewer: string) =>
  sql`id, case when user_id = ${viewer} then category_id end as category_id, title, notes, due_at, priority,
      nag_every_min, nag_count, last_nagged_at, next_nag_at, done_at, source, created_at, updated_at, escalated_at,
      user_id = ${viewer} as mine,
      case when together then 'both' when coalesce(assignee_id, user_id) = ${viewer} then 'me' else 'partner' end as who,
      case when done_by is null then null when done_by = ${viewer} then 'me' else 'partner' end as done_by,
      repeat, place, place_fired_at, heads_up_at, heads_up_lead, heads_up_note, heads_up_state, progress, progress_at, subtasks`;

/** Reminders `viewer` sees: the ones they made, and the ones their partner handed them or made for both. */
const VISIBLE_TO = (sql: Sql, viewer: string) => sql`(user_id = ${viewer} or assignee_id = ${viewer})`;

/** Open reminders that are `userId`'s to do (and to be nagged about). */
const TO_DO_BY = (sql: Sql, userId: string) =>
  sql`((user_id = ${userId} and (assignee_id is null or together)) or assignee_id = ${userId})`;

const CATEGORY_COLS = (sql: Sql) => sql`id, name, emoji, color, sort, created_at`;

interface User {
  id: string;
  tz: string;
  settings: Settings;
  ai_day: string | null;
  ai_calls: number;
  name: string | null; // what the partner sees
  partner_id: string | null; // נודניק לשניים
}

const USER_COLS = (sql: Sql) => sql`id, tz, settings, ai_day::text, ai_calls, name, partner_id`;

async function authUser(sql: Sql, req: Request): Promise<User> {
  const key = req.headers.get("x-nudnik-key") ?? "";
  if (key.length < 32 || key.length > 128) throw new HttpError(401, "no_key");
  const id = await sha256hex(key);
  const [u] = await sql`
    update nudnik.users set last_seen_at = now() where id = ${id}
    returning ${USER_COLS(sql)}`;
  if (!u) throw new HttpError(401, "unknown_user");
  return { ...(u as any), settings: mergeSettings(u.settings) };
}

async function countAiCall(sql: Sql, user: User) {
  const limit = Number(Deno.env.get("NUDNIK_AI_DAILY_LIMIT") ?? 300);
  const [row] = await sql`
    update nudnik.users set
      ai_calls = case when ai_day = current_date then ai_calls + 1 else 1 end,
      ai_day = current_date
    where id = ${user.id}
    returning ai_calls`;
  if (row.ai_calls > limit) throw new HttpError(429, "ai_daily_limit");
}

// ---------------------------------------------------------------- tokens used

/** What Claude was asked to do, as Settings groups the tokens. */
const AI_KINDS = ["note", "chat", "command", "organize", "heads_up", "progress", "check"] as const;
type AiKind = typeof AI_KINDS[number];

/** Writes the tokens of each call to Claude to nudnik.ai_usage. userId null: a prompt test (/ai-check). */
function meter(sql: Sql, userId: string | null, kind: AiKind): Meter {
  return async (model, u) => {
    await sql`
      insert into nudnik.ai_usage ${sql({
        user_id: userId,
        kind,
        model,
        input_tokens: u.input_tokens,
        cache_read_tokens: u.cache_read_input_tokens ?? 0,
        cache_write_tokens: u.cache_creation_input_tokens ?? 0,
        output_tokens: u.output_tokens,
        cost_usd: costUsd(model, u),
      } as any)}`;
  };
}

interface Tally {
  calls: number;
  input: number; // tokens Claude read (cache reads and writes included)
  output: number; // tokens Claude wrote, thinking included
  cost: number; // dollars, at list price
}
const noTally = (): Tally => ({ calls: 0, input: 0, output: 0, cost: 0 });

/**
 * Claude tokens used: today, this month (on the user's own calendar) and since
 * counting started, for this account, by kind this month, and for the whole app
 * (a partner's account and prompt tests too: it is one API key and one bill).
 */
async function routeUsage(sql: Sql, user: User) {
  const today = localDateStr(new Date(), user.tz);
  const dayStart = zonedToUtc(`${today}T00:00`, user.tz);
  const monthStart = zonedToUtc(`${today.slice(0, 8)}01T00:00`, user.tz);
  const rows = await sql`
    select kind,
      coalesce(user_id = ${user.id}, false) as mine,
      at >= ${dayStart} as today,
      at >= ${monthStart} as month,
      count(*)::int as calls,
      sum(input_tokens + cache_read_tokens + cache_write_tokens)::float8 as input,
      sum(output_tokens)::float8 as output,
      coalesce(sum(cost_usd), 0)::float8 as cost,
      min(at) as first
    from nudnik.ai_usage
    group by 1, 2, 3, 4`;
  const sum = (keep: (r: Record<string, any>) => boolean): Tally => {
    const t = noTally();
    for (const r of rows) {
      if (!keep(r)) continue;
      t.calls += r.calls;
      t.input += r.input;
      t.output += r.output;
      t.cost += r.cost;
    }
    return t;
  };
  const first = (keep: (r: Record<string, any>) => boolean) => {
    const at = rows.filter(keep).map((r) => new Date(r.first).getTime());
    return at.length ? new Date(Math.min(...at)).toISOString() : null;
  };
  const mine = (r: Record<string, any>) => r.mine;
  return json({
    model: MODEL,
    price: priceCard(MODEL), // $ per million tokens, for the footnote
    since: first(mine),
    today: sum((r) => mine(r) && r.today),
    month: sum((r) => mine(r) && r.month),
    total: sum(mine),
    kinds: AI_KINDS.map((kind) => ({ kind, ...sum((r) => mine(r) && r.month && r.kind === kind) }))
      .filter((k) => k.calls > 0),
    app: {
      since: first(() => true),
      today: sum((r) => r.today),
      month: sum((r) => r.month),
      total: sum(() => true),
      tests: sum((r) => r.kind === "check" && r.month), // prompt tests this month
    },
  });
}

const holidayCache = new Map<string, string[]>();
function nowInfo(tz: string, now = new Date()): NowInfo {
  const p = partsInTz(now, tz);
  const today = localDateStr(now, tz);
  const upcoming = Array.from({ length: 14 }, (_, i) => {
    const date = addDays(today, i + 1);
    return { date, weekday: (p.weekday + i + 1) % 7 };
  });
  if (!holidayCache.has(today)) {
    holidayCache.clear();
    holidayCache.set(today, holidayLines(today, 400));
  }
  return {
    local: localDateTimeStr(now, tz), weekday: p.weekday, tz, upcoming,
    hebrew: hebrewDateText(today), holidays: holidayCache.get(today),
  };
}

const isPlace = (v: unknown): v is Place => PLACES.includes(v as Place);

/** The local "YYYY-MM-DDTHH:mm" of an instant in the user's zone. */
const localOf = (d: Date | string, tz: string) => localDateTimeStr(new Date(d), tz);

/**
 * A repeat rule for a reminder due at `dueLocal` (or, with none, the first
 * fitting day from now at 09:00). The time moves to the first day the rule
 * allows ("every Tuesday" saved on a Thursday starts next Tuesday).
 */
function repeatFor(input: unknown, dueLocal: string | null, tz: string): { rule: Repeat; dueLocal: string } | null {
  const nowLocal = localDateTimeStr(new Date(), tz);
  let first = dueLocal ?? `${nowLocal.slice(0, 10)}T09:00`;
  if (!dueLocal && first <= nowLocal) first = `${addDays(nowLocal.slice(0, 10), 1)}T09:00`;
  const rule = makeRepeat(input, first);
  if (!rule) return null;
  if (rule.freq === "weekly" && rule.weekdays?.length) {
    const fits = nextLocal(rule, addDays(first.slice(0, 10), -1));
    if (fits !== first) {
      const moved = makeRepeat(input, fits)!;
      return { rule: moved, dueLocal: fits };
    }
  }
  return { rule, dueLocal: first };
}

/** The next time of a series after this one (`dueLocal`, maybe put off with "later") that is later than now. */
function nextAfterNow(rule: Repeat, dueLocal: string, tz: string): string {
  const nowLocal = localDateTimeStr(new Date(), tz);
  let n = nextAfter(rule, dueLocal);
  for (let i = 0; i < 1000 && n <= nowLocal; i++) n = nextAfter(rule, n);
  return n;
}

async function userCategories(sql: Sql, userId: string) {
  return await sql`
    select ${CATEGORY_COLS(sql)} from nudnik.categories
    where user_id = ${userId} order by sort, created_at`;
}

/** Find a category by name (case-insensitive) or create it. */
async function ensureCategory(
  sql: Sql,
  userId: string,
  c: { name?: unknown; emoji?: unknown; color?: unknown },
): Promise<string | null> {
  const name = str(c.name, 40);
  if (!name) return null;
  const [existing] = await sql`
    select id from nudnik.categories
    where user_id = ${userId} and lower(name) = lower(${name}) limit 1`;
  if (existing) return existing.id;
  const [{ max }] = await sql`select coalesce(max(sort), 0) as max from nudnik.categories where user_id = ${userId}`;
  const [row] = await sql`
    insert into nudnik.categories (user_id, name, emoji, color, sort)
    values (${userId}, ${name}, ${str(c.emoji, 16)}, ${color(c.color)}, ${Number(max) + 1})
    returning id`;
  return row.id;
}

async function ownsCategory(sql: Sql, userId: string, id: unknown): Promise<boolean> {
  if (!isUuid(id)) return false;
  const [row] = await sql`select 1 from nudnik.categories where id = ${id} and user_id = ${userId}`;
  return Boolean(row);
}

// ---------------------------------------------------------------- routes

async function routeSession(sql: Sql, req: Request) {
  const key = req.headers.get("x-nudnik-key") ?? "";
  if (key.length < 32 || key.length > 128) throw new HttpError(401, "no_key");
  const b = await body(req);
  const id = await sha256hex(key);
  const tz = isValidTz(b.tz) ? b.tz : null;
  let created = false;
  let [u] = await sql`select id, tz, settings from nudnik.users where id = ${id}`;
  if (!u) {
    if (b.join === true) throw new HttpError(404, "unknown_code");
    const [mode] = await sql`select value from nudnik.config where key = 'signup_mode'`;
    const signup = mode?.value ?? "first";
    if (signup === "closed") throw new HttpError(403, "signup_closed");
    if (signup === "first") {
      const [{ n }] = await sql`select count(*)::int as n from nudnik.users`;
      if (n > 0) throw new HttpError(403, "signup_closed");
    }
    [u] = await sql`
      insert into nudnik.users (id, tz) values (${id}, ${tz ?? "Asia/Jerusalem"})
      on conflict (id) do update set last_seen_at = now()
      returning id, tz, settings`;
    created = true;
  } else if (tz && tz !== u.tz) {
    [u] = await sql`update nudnik.users set tz = ${tz} where id = ${id} returning id, tz, settings`;
  }
  return json({ created, tz: u.tz, settings: mergeSettings(u.settings) });
}

async function routeState(sql: Sql, user: User) {
  const [categories, reminders, share, telegram, pair, [place], calls, daily] = await Promise.all([
    userCategories(sql, user.id),
    sql`
      select ${REMINDER_COLS(sql, user.id)} from nudnik.reminders
      where ${VISIBLE_TO(sql, user.id)}
        and (done_at is null or done_at > now() - interval '14 days')
      order by due_at asc nulls last, created_at asc`,
    shareInfo(sql, user.id),
    telegramInfo(sql, user.id),
    pairInfo(sql, user),
    sql`select last_place_event from nudnik.users where id = ${user.id}`,
    user.settings.escalate.call.enabled ? callUsage(sql, user.id) : null, // today's calls, for Settings
    dailyMessages(sql, user.id),
  ]);
  return json({
    categories,
    reminders,
    settings: user.settings,
    tz: user.tz,
    share,
    telegram,
    ...pair,
    place_event: place?.last_place_event ?? null,
    calls,
    daily,
    server_time: new Date().toISOString(),
  });
}

/**
 * The last morning and evening messages, for the note on the home screen. Only recent ones:
 * the app shows those of its own today, so yesterday's evening one is enough to send.
 */
async function dailyMessages(sql: Sql, userId: string) {
  const rows = await sql`
    select kind, title, body, url, sent_at from nudnik.daily_messages
    where user_id = ${userId} and sent_at > now() - interval '36 hours'
    order by sent_at asc`;
  return rows.map((r) => ({ kind: r.kind, title: r.title, body: r.body, url: r.url, sent_at: new Date(r.sent_at).toISOString() }));
}

async function routeParse(sql: Sql, req: Request, user: User) {
  const b = await body(req);
  const input = str(b.text, MAX_INPUT);
  if (!input) throw new HttpError(400, "bad_request", "text is required");
  const note = noteForModel(input); // a pasted chat is read from its latest part
  const tz = isValidTz(b.tz) ? b.tz : user.tz;
  if (!aiConfigured()) throw new HttpError(503, "ai_unavailable");
  await countAiCall(sql, user);
  const categories = await userCategories(sql, user.id);
  const known = new Set(categories.map((c) => c.id));
  const partner = await partnerNames(sql, user);
  const run = async () => {
    const now = nowInfo(tz);
    // "סיימתי עם…", "להזיז את…": actions on existing reminders, shown for review like new ones.
    const { actions, rest } = note.chat ? { actions: [], rest: note.text } : await commandsIn(sql, user, note.text, now);
    const { reminders: parsed } = rest
      ? await parseNote(
        rest,
        now,
        categories.map((c) => ({ id: c.id, name: c.name, emoji: c.emoji })),
        { chat: note.chat, partner, meter: meter(sql, user.id, note.chat ? "chat" : "note") },
      )
      : { reminders: [] };
    return {
      items: cleanParsed(parsed, known, tz, user, note.chat ? 40 : 20),
      actions,
      chat: note.chat,
      cut: note.cut,
      model: MODEL,
    };
  };
  if (!note.chat) return json(await run());
  return slowResponse("json", async () => {
    try {
      return JSON.stringify(await run());
    } catch (e) {
      return JSON.stringify(errorInfo(e).body);
    }
  });
}

/** The user's open reminders, as the command reader sees them. */
async function openForCommands(sql: Sql, user: User): Promise<(ExistingReminder & { due_at: string | null })[]> {
  const rows = await sql`
    select id, title, due_at, repeat, place from nudnik.reminders
    where ${TO_DO_BY(sql, user.id)} and done_at is null
    order by due_at asc nulls last, created_at desc limit 80`;
  const now = new Date();
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    due_at: r.due_at ? new Date(r.due_at).toISOString() : null,
    due_local: r.due_at ? localOf(r.due_at, user.tz) : null,
    overdue: Boolean(r.due_at && new Date(r.due_at) <= now),
    repeat: asRepeat(r.repeat)?.label ?? null,
    place: r.place ?? null,
  }));
}

export interface ActionItem {
  reminder_id: string;
  action: CommandAction["action"];
  title: string;
  due_at: string | null; // move: the new time
  due_local: string | null;
}

/**
 * Reads a note for actions on existing reminders when it sounds like one.
 * Returns the actions (not applied) and the rest of the text, for the parser.
 */
async function commandsIn(
  sql: Sql,
  user: User,
  text: string,
  now: NowInfo,
): Promise<{ actions: ActionItem[]; rest: string | null }> {
  if (!looksLikeCommand(text)) return { actions: [], rest: text };
  // Only reminders that share a word with the message; none → a plain note, no extra call.
  const open = remindersMentioned(text, await openForCommands(sql, user)).slice(0, 30);
  if (!open.length) return { actions: [], rest: text };
  const { actions, new_note } = await readCommands(text, now, open, { meter: meter(sql, user.id, "command") });
  const byId = new Map(open.map((r) => [r.id, r]));
  return {
    actions: actions.map((a) => ({
      reminder_id: a.reminder_id,
      action: a.action,
      title: byId.get(a.reminder_id)!.title,
      due_local: a.due_local,
      due_at: a.due_local ? zonedToUtc(a.due_local, user.tz).toISOString() : null,
    })),
    rest: new_note,
  };
}

/** Applies actions at once (Siri and the share sheet); returns one notification line for each. */
async function applyActions(sql: Sql, user: User, actions: ActionItem[], now: NowInfo): Promise<string[]> {
  const lines: string[] = [];
  for (const a of actions) {
    try {
      if (a.action === "delete") {
        const live = await liveMessages(sql, a.reminder_id); // the delete takes them with the reminder
        const [gone]: any[] = await sql`
          delete from nudnik.reminders where id = ${a.reminder_id} and user_id = ${user.id} returning id, title`;
        if (gone) {
          lines.push(`🗑 נמחק: ${a.title}`);
          // Its Telegram messages lose their buttons, as when it's deleted in the app.
          await closeLive(sql, gone, { deleted: true }, live).catch((e) => console.error("telegram close", e));
        }
      } else if (a.action === "done") {
        const { next } = await updateReminder(sql, user, a.reminder_id, { done: true });
        const again = next?.due_at ? ` (הפעם הבאה ${whenText(localOf(next.due_at, user.tz), now)})` : "";
        lines.push(`✓ סומן בוצע: ${a.title}${again}`);
      } else if (a.action === "move" && a.due_at && a.due_local) {
        await updateReminder(sql, user, a.reminder_id, { due_at: a.due_at });
        lines.push(`→ הוזז: ${a.title} · ${whenText(a.due_local, now)}`);
      }
    } catch (e) {
      console.error("share: action failed", a.action, e);
    }
  }
  return lines;
}

/** Longest text taken in: a long chat export is cut to its latest part before the model reads it. */
const MAX_INPUT = 2_000_000;

/** The model's reminders, checked and shaped like the items the app saves. */
function cleanParsed(parsed: ParsedReminder[], known: Set<string>, tz: string, user: User, max = 20) {
  return parsed
    .filter((r) => str(r.title, 300))
    .slice(0, max)
    .map((r) => {
      const place = isPlace(r.place) ? r.place : null;
      let dueLocal = !place && isLocalDateTime(r.due_local) ? r.due_local : null;
      let repeat: Repeat | null = null;
      if (!place && r.repeat) {
        const cal = r.repeat.hebrew && r.repeat.freq === "yearly" ? "hebrew" : undefined;
        const out = repeatFor({ ...r.repeat, cal }, dueLocal, tz);
        if (out) ({ rule: repeat, dueLocal } = out);
      }
      const categoryId = r.category_id && known.has(r.category_id) ? r.category_id : null;
      return {
        title: str(r.title, 300)!,
        notes: str(r.notes, 2000),
        due_local: dueLocal,
        due_at: dueLocal ? zonedToUtc(dueLocal, tz).toISOString() : null,
        repeat,
        place,
        category_id: categoryId,
        new_category: !categoryId && r.new_category && str(r.new_category.name, 40)
          ? {
            name: str(r.new_category.name, 40),
            emoji: str(r.new_category.emoji, 16),
            color: color(r.new_category.color),
          }
          : null,
        priority: ["low", "normal", "high"].includes(r.priority) ? r.priority : "normal",
        nag_every_min: r.nag_every_min === null || r.nag_every_min === undefined
          ? null
          : nagChoice(r.nag_every_min, user.settings.nag_every_min),
        subtasks: (Array.isArray(r.subtasks) ? r.subtasks : [])
          .map((l) => str(l, SUBTASK_LEN))
          .filter(Boolean)
          .slice(0, MAX_SUBTASKS) as string[],
        who: (isAssignee(r.assignee) ? r.assignee : "me") as Assignee,
      };
    });
}

async function routeCreateReminders(sql: Sql, req: Request, user: User) {
  const b = await body(req);
  const items = Array.isArray(b.items) ? b.items.slice(0, 50) : [];
  if (!items.length) throw new HttpError(400, "bad_request", "items is required");
  const created = await insertReminders(sql, user, items);
  return json({ reminders: created, categories: await userCategories(sql, user.id) }, 201);
}

/**
 * Saves reminders in one transaction, creating the categories they name. An item's
 * `who` ("me", "partner" or "both") hands it to the partner, who hears about it.
 */
async function insertReminders(sql: Sql, user: User, items: Record<string, any>[]): Promise<any[]> {
  const handed: { id: string; title: string; due_at: Date | null }[] = [];
  const saved = await sql.begin(async (tx: any) => {
    const out = [];
    for (const it of items) {
      const title = str(it.title, 300);
      if (!title) continue;
      let categoryId: string | null = null;
      if (it.category_id && await ownsCategory(tx, user.id, it.category_id)) categoryId = it.category_id;
      else if (it.new_category) categoryId = await ensureCategory(tx, user.id, it.new_category);
      let due = isoOrNull(it.due_at, "due_at");
      const doneAt = isoOrNull(it.done_at, "done_at");
      const nagLines = (Array.isArray(it.nag_lines) ? it.nag_lines : [])
        .map((l: unknown) => str(l, 140)).filter(Boolean).slice(0, 6);
      const place = isPlace(it.place) && !due ? it.place : null;
      let repeat: Repeat | null = null;
      if (it.repeat && !place) {
        const out = repeatFor(it.repeat, due ? localOf(due, user.tz) : null, user.tz);
        if (out) {
          repeat = out.rule;
          due = zonedToUtc(out.dueLocal, user.tz);
        }
      }
      const row = {
        user_id: user.id,
        category_id: categoryId,
        title,
        notes: str(it.notes, 2000),
        due_at: due,
        priority: ["low", "normal", "high"].includes(it.priority) ? it.priority : "normal",
        nag_every_min: nagChoice(it.nag_every_min, user.settings.nag_every_min),
        nag_lines: nagLines,
        subtasks: tx.json((cleanSubtasks(it.subtasks) ?? []) as any),
        next_nag_at: doneAt ? null : due,
        done_at: doneAt,
        source: ["voice", "share", "telegram"].includes(it.source) ? it.source : "text",
        raw_text: str(it.raw_text, 4000),
        ...assignment(user, isAssignee(it.who) ? it.who : "me"),
        repeat: repeat ? tx.json(repeat as any) : null,
        place,
      };
      // An undo after delete re-creates the same row with its old id.
      const withId = isUuid(it.id) ? { ...row, id: it.id } : row;
      const [r] = await tx`
        insert into nudnik.reminders ${tx(withId)}
        on conflict (id) do nothing
        returning ${REMINDER_COLS(tx, user.id)}`;
      if (!r) continue;
      out.push(r);
      // An undo puts back what the partner already heard about: no new notification.
      if (row.assignee_id && !doneAt && !isUuid(it.id)) handed.push({ id: r.id, title: r.title, due_at: r.due_at });
    }
    return out;
  });
  if (handed.length && user.partner_id) await later(notifyHanded(sql, user, user.partner_id, handed));
  return saved;
}

/** Where a new reminder of `user` goes: to them, to their partner, or to both. Without a partner, always to them. */
function assignment(user: User, who: Assignee): { assignee_id: string | null; together: boolean } {
  if (who === "me" || !user.partner_id) return { assignee_id: null, together: false };
  return { assignee_id: user.partner_id, together: who === "both" };
}

async function routeUpdateReminder(sql: Sql, req: Request, user: User, id: string) {
  return json(await updateReminder(sql, user, id, await body(req)));
}

/**
 * Edit, complete, undo, snooze, skip, hand over or move one reminder (from the app, or a Telegram button).
 * `progress`: the change came from a progress update, and its Telegram messages show where it stands.
 */
async function updateReminder(sql: Sql, user: User, id: string, b: Record<string, any>, opts: { progress?: boolean } = {}) {
  b = { ...b };
  let nextOne: any = null; // a repeating reminder marked done: its next time
  let removedId: string | null = null; // undone: the next time that was taken back
  // The partner it was handed to may edit, close, snooze or hand it back; only its owner deletes it or files it.
  const [cur]: any[] = await sql`
    select * from nudnik.reminders where id = ${id} and ${VISIBLE_TO(sql, user.id)}`;
  if (!cur) throw new HttpError(404, "not_found");
  const mine = cur.user_id === user.id;
  const set: Record<string, unknown> = { updated_at: new Date() };
  const title = b.title !== undefined ? str(b.title, 300) : undefined;
  if (title) set.title = title;
  if (b.notes !== undefined) set.notes = str(b.notes, 2000);
  if (b.priority !== undefined && ["low", "normal", "high"].includes(b.priority)) set.priority = b.priority;
  if (b.nag_every_min !== undefined) set.nag_every_min = nagChoice(b.nag_every_min, cur.nag_every_min);
  if (mine && b.category_id !== undefined) {
    if (b.category_id === null) set.category_id = null;
    else if (await ownsCategory(sql, user.id, b.category_id)) set.category_id = b.category_id;
    else throw new HttpError(400, "bad_request", "unknown category");
  }
  if (mine && b.new_category) set.category_id = await ensureCategory(sql, user.id, b.new_category);
  // The list: edited as a whole (`subtasks`), or one item ticked (`check`). Ticking the
  // last open item closes the reminder, like "בוצע".
  let list: Subtask[] | null = null;
  if (b.subtasks !== undefined) list = cleanSubtasks(b.subtasks) ?? [];
  if (b.check && typeof b.check === "object" && typeof b.check.id === "string") {
    const items = (list ?? cleanSubtasks(cur.subtasks) ?? []).map((x) => ({ ...x }));
    const item = items.find((x) => x.id === b.check.id);
    if (item) {
      item.done = b.check.done !== false;
      list = items;
      if (item.done && items.every((x) => x.done) && !cur.done_at && b.done === undefined) b.done = true;
    }
  }
  if (list) set.subtasks = sql.json(list as any);

  const now = new Date();
  const curRepeat = asRepeat(cur.repeat);
  if (b.due_at !== undefined) {
    const due = isoOrNull(b.due_at, "due_at");
    set.due_at = due;
    set.next_nag_at = due;
    set.nag_count = 0;
    set.last_nagged_at = null;
    set.ignored_nags = 0;
    set.called_at = null;
    if (due) {
      set.place = null; // a time replaces a place
      set.place_fired_at = null;
    }
    // A repeating reminder moved by hand: the series follows (a one-day rule follows to the new weekday).
    if (curRepeat && b.repeat === undefined) {
      if (!due) set.repeat = null;
      else {
        const weekdays = curRepeat.weekdays && curRepeat.weekdays.length > 1 ? curRepeat.weekdays : undefined;
        set.repeat = sql.json(makeRepeat({ ...curRepeat, weekdays }, localOf(due, user.tz)) as any);
      }
    }
  }
  if (b.repeat !== undefined) {
    if (!b.repeat) set.repeat = null;
    else {
      const baseDue = (set.due_at !== undefined ? set.due_at : cur.due_at) as Date | null;
      const out = repeatFor(b.repeat, baseDue ? localOf(baseDue, user.tz) : null, user.tz);
      if (out) {
        set.repeat = sql.json(out.rule as any);
        const due = zonedToUtc(out.dueLocal, user.tz);
        if (!baseDue || due.getTime() !== new Date(baseDue).getTime()) {
          Object.assign(set, { due_at: due, next_nag_at: due, nag_count: 0, last_nagged_at: null, place: null, ignored_nags: 0, called_at: null });
        }
      }
    }
  }
  if (b.place !== undefined) {
    if (isPlace(b.place)) {
      Object.assign(set, {
        place: b.place, place_fired_at: null, due_at: null, next_nag_at: null, nag_count: 0, repeat: null,
      });
    } else if (b.place === null) set.place = null;
  }
  // Skip this time: a repeating reminder jumps to its next time without being marked done.
  if (b.skip === true && curRepeat && cur.due_at && !cur.done_at) {
    const due = zonedToUtc(nextAfterNow(curRepeat, localOf(cur.due_at, user.tz), user.tz), user.tz);
    Object.assign(set, { due_at: due, next_nag_at: due, nag_count: 0, last_nagged_at: null, ignored_nags: 0, called_at: null });
  }
  const due = (set.due_at !== undefined ? set.due_at : cur.due_at) as Date | null;
  if (b.heads_up !== undefined) {
    // The user picks how early, removes it (then the rules leave this reminder
    // alone), or hands it back to the rules ("auto").
    if (b.heads_up === null || b.heads_up === "off") {
      Object.assign(set, { heads_up_state: "off", heads_up_at: null });
    } else if (b.heads_up === "auto") {
      Object.assign(set, { heads_up_state: null, heads_up_at: null, heads_up_note: null });
    } else if (isLead(b.heads_up)) {
      const at = headsUpAt(due, b.heads_up, user.tz, now);
      if (!at) throw new HttpError(400, "bad_request", "too late for this heads-up");
      Object.assign(set, { heads_up_state: "set", heads_up_lead: b.heads_up, heads_up_at: at });
    } else throw new HttpError(400, "bad_request", "unknown heads_up");
  } else if (set.due_at !== undefined && cur.heads_up_state !== "off") {
    // The time moved, and the heads-up moves with it. One that no longer fits, or a
    // reminder that had none, is looked at again by the next tick.
    const keep = ["set", "sent"].includes(cur.heads_up_state) && isLead(cur.heads_up_lead)
      ? headsUpAt(due, cur.heads_up_lead, user.tz, now)
      : null;
    Object.assign(set, keep ? { heads_up_state: "set", heads_up_at: keep } : { heads_up_state: null, heads_up_at: null });
  }
  if (b.done === true && !cur.done_at) {
    set.done_at = now;
    set.next_nag_at = null;
    set.ignored_nags = 0;
    set.called_at = null;
    set.done_by = user.id;
    // A repeating reminder: the next one is made now, and kept on this row so an undo can take it back.
    if (curRepeat && cur.due_at) {
      const dueLocal = nextAfterNow(curRepeat, localOf(cur.due_at, user.tz), user.tz);
      const due = zonedToUtc(dueLocal, user.tz);
      const [next] = await sql`
        insert into nudnik.reminders ${sql({
          user_id: cur.user_id, assignee_id: cur.assignee_id, together: cur.together, category_id: cur.category_id, title: cur.title, notes: cur.notes, due_at: due,
          priority: cur.priority, nag_every_min: cur.nag_every_min, nag_lines: cur.nag_lines, next_nag_at: due,
          subtasks: sql.json(freshSubtasks(cur.subtasks) as any), // the list starts over, all unticked
          source: cur.source, raw_text: cur.raw_text, repeat: sql.json(curRepeat as any),
          ...nextHeadsUp(cur, due, user.tz, now),
        } as any)}
        returning ${REMINDER_COLS(sql, user.id)}`;
      set.series_next = next.id;
      nextOne = next;
    }
  } else if (b.done === false && cur.done_at) {
    set.done_at = null;
    set.done_by = null;
    const due = (set.due_at !== undefined ? set.due_at : cur.due_at) as Date | null;
    set.next_nag_at = due ? (due > now ? due : new Date(now.getTime() + 60_000)) : null;
    // Undo: the next one of the series goes away again, unless it was already touched.
    if (cur.series_next) {
      const gone = await sql`
        delete from nudnik.reminders
        where id = ${cur.series_next} and user_id = ${cur.user_id} and done_at is null and nag_count = 0
        returning id`;
      if (gone.length) removedId = gone[0].id;
      set.series_next = null;
    }
  }
  if (b.snooze_min !== undefined || b.snooze_until !== undefined) {
    const until = b.snooze_until !== undefined
      ? isoOrNull(b.snooze_until, "snooze_until")
      : new Date(now.getTime() + Math.min(Math.max(Number(b.snooze_min) || 10, 1), 7 * 1440) * 60_000);
    if (until) {
      set.next_nag_at = until;
      set.ignored_nags = 0; // a snooze is an answer: escalation counts again from zero
      set.called_at = null;
      // "Later" puts the reminder off to that time: it leaves the fridge, shows on its new
      // day, and its notifications start over from there. Not its heads-up, which already
      // came or still comes before. A repeating one moves just this time: the series keeps
      // its days and hour. A nag asked for before its time only comes early.
      const due = (set.due_at !== undefined ? set.due_at : cur.due_at) as Date | null;
      if (!due || until > new Date(due)) {
        Object.assign(set, { due_at: until, nag_count: 0, last_nagged_at: null });
      }
    }
  }
  // Handing it over (or back): the new doer starts from the first notification.
  let handedTo: string | null = null;
  if (isAssignee(b.who)) {
    const next = reassign(cur, user, b.who);
    if (next.assignee_id !== cur.assignee_id || next.together !== cur.together) {
      Object.assign(set, next);
      // Escalation starts over for whoever does it now (Telegram, then a call).
      set.ignored_nags = 0;
      set.called_at = null;
      const doers = (x: { assignee_id: string | null; together: boolean }) =>
        new Set(x.together ? [cur.user_id, x.assignee_id] : [x.assignee_id ?? cur.user_id]);
      const before = doers(cur), after = doers(next);
      // The other one of the pair hears about it when it became theirs, or when this user stepped out of it.
      const other = mine ? next.assignee_id ?? cur.assignee_id : cur.user_id;
      if (other && after.has(other) && (!before.has(other) || (before.has(user.id) && !after.has(user.id)))) {
        handedTo = other;
      }
      const done = set.done_at !== undefined ? set.done_at : cur.done_at;
      const due = (set.due_at !== undefined ? set.due_at : cur.due_at) as Date | null;
      if (!done && handedTo) {
        set.nag_count = 0;
        set.last_nagged_at = null;
        if (due) set.next_nag_at = due > now ? due : new Date(now.getTime() + 60_000);
      }
    }
  }
  const [r] = await sql`
    update nudnik.reminders set ${sql(set as any)}
    where id = ${id} and ${VISIBLE_TO(sql, user.id)}
    returning ${REMINDER_COLS(sql, user.id)}`;
  // Its Telegram messages (if it escalated) lose the buttons and say what happened.
  // Handed over, they go away: the next one comes to whoever does it now.
  if (set.done_at || set.ignored_nags === 0) {
    const state: CloseState = set.done_at ? { done: true }
      : r.next_nag_at && set.assignee_id === undefined
      ? (opts.progress
        ? { until: r.next_nag_at as Date, tz: user.tz, progress: (r.progress ?? null) as string | null }
        : { until: r.next_nag_at as Date, tz: user.tz })
      : { deleted: true };
    await closeLive(sql, { id, title: r.title }, state).catch((e) => console.error("telegram close", e));
  }
  if (set.done_by && (cur.assignee_id || cur.together)) {
    await later(notifyDone(sql, user, { id, title: r.title, user_id: cur.user_id, assignee_id: cur.assignee_id }));
  }
  if (handedTo && !r.done_at) {
    await later(notifyHanded(sql, user, handedTo, [{ id, title: r.title, due_at: r.due_at }], handedTo === cur.user_id));
  }
  return {
    reminder: r,
    next: nextOne ?? undefined,
    removed: removedId ?? undefined,
    categories: b.new_category ? await userCategories(sql, user.id) : undefined,
  };
}

/**
 * The heads-up of the next time of a repeating reminder: one the user switched off stays off,
 * one with a lead moves to the new date, and anything else waits for the next tick.
 */
function nextHeadsUp(cur: any, due: Date, tz: string, now: Date) {
  if (cur.heads_up_state === "off") return { heads_up_state: "off" };
  if (["set", "sent"].includes(cur.heads_up_state) && isLead(cur.heads_up_lead)) {
    const at = headsUpAt(due, cur.heads_up_lead, tz, now);
    if (at) {
      return { heads_up_state: "set", heads_up_lead: cur.heads_up_lead, heads_up_at: at, heads_up_note: cur.heads_up_note };
    }
  }
  return { heads_up_state: null };
}

/** A ✓ or snooze button in Telegram, tapped by `userId`: the same change as in the app. */
async function telegramButton(
  sql: Sql,
  userId: string,
  id: string,
  action: Exclude<ButtonAction, { kind: "test" }>,
): Promise<ButtonOutcome | null> {
  const [u] = await sql`select ${USER_COLS(sql)} from nudnik.users where id = ${userId}`;
  if (!u) return null;
  const user: User = { ...(u as any), settings: mergeSettings(u.settings) };
  const [cur] = await sql`
    select r.title, r.done_at, c.emoji from nudnik.reminders r left join nudnik.categories c on c.id = r.category_id
    where r.id = ${id} and (r.user_id = ${user.id} or r.assignee_id = ${user.id})`;
  if (!cur) return null;
  const out = { title: cur.title as string, emoji: (cur.emoji ?? null) as string | null, tz: user.tz, already: false, until: null };
  if (cur.done_at) return { ...out, already: true };
  if (action.kind === "done") {
    await updateReminder(sql, user, id, { done: true });
    return out;
  }
  const until = action.min === "morning" ? nextMorning(user.tz) : new Date(Date.now() + action.min * 60_000);
  const { reminder } = await updateReminder(sql, user, id, { snooze_until: until.toISOString() });
  return { ...out, until: reminder.next_nag_at ?? until };
}

// ---------------------------------------------------------------- progress updates
//
// Tapping a reminder's notification opens "מה התקדם?" in the app (iPhone shows no
// buttons or reply field on a web app's notification), and a reply to its Telegram
// message works the same way. Claude reads the update: done, or where it stands
// (shown on the next notifications) and when to remind next.

interface ProgressEntry {
  at: string; // ISO
  said: string; // the user's words
  status: string | null; // Claude's line
  next_at: string | null; // the next reminder it set (ISO), or null
  done: boolean;
}
const PROGRESS_LOG = 8; // updates kept on a reminder; Claude reads the last 3

/** In two hours, or when the quiet hours end if that falls inside them: for an update that says nothing of when. */
export function defaultNext(now: Date, tz: string, quiet: { enabled: boolean; from: string; to: string }): Date {
  const at = new Date(now.getTime() + 2 * 60 * 60_000);
  return (quiet.enabled && quietWindowEnd(at, tz, quiet.from, quiet.to)) || at;
}

async function routeProgress(sql: Sql, req: Request, user: User, id: string) {
  const b = await body(req);
  const text = str(b.text, 600);
  if (!text) throw new HttpError(400, "bad_request", "text is required");
  return json(await progressUpdate(sql, user, id, text));
}

/**
 * One progress update on one reminder, in the user's words. Done marks it done.
 * Otherwise its time moves to when Claude says to remind next (a repeating one is
 * snoozed instead, so the series keeps its days); a reminder whose time is still
 * ahead keeps it unless the update says otherwise.
 */
async function progressUpdate(sql: Sql, user: User, id: string, text: string) {
  const [cur]: any[] = await sql`
    select id, title, notes, due_at, repeat, done_at, progress_log from nudnik.reminders
    where id = ${id} and ${VISIBLE_TO(sql, user.id)}`;
  if (!cur) throw new HttpError(404, "not_found");
  if (cur.done_at) throw new HttpError(409, "already_done", "הפתק הזה כבר סומן בוצע.");
  const now = new Date();
  const info = nowInfo(user.tz, now);
  const log: ProgressEntry[] = Array.isArray(cur.progress_log) ? cur.progress_log : [];
  const q = user.settings.quiet;
  const repeat = asRepeat(cur.repeat);
  let out: { done: boolean; status: string | null; next_local: string | null };
  let ai = true;
  try {
    if (!aiConfigured()) throw new AiError("ai_unavailable");
    await countAiCall(sql, user);
    out = await readProgress(text, info, {
      title: cur.title,
      notes: cur.notes,
      due_local: cur.due_at ? localOf(cur.due_at, user.tz) : null,
      repeat: repeat?.label ?? null,
      log: log.map((u) => ({ at_local: localOf(u.at, user.tz), said: u.said, status: u.status })),
    }, { quiet: q.enabled ? { from: q.from, to: q.to } : null, meter: meter(sql, user.id, "progress") });
  } catch (e) {
    // No Claude now (down, or the day's calls used up): the words are kept as they are,
    // and it comes again in two hours (or keeps its time when that is still ahead).
    if (!(e instanceof AiError) && !(e instanceof HttpError && e.code === "ai_daily_limit")) throw e;
    console.error("progress: without Claude", e instanceof Error ? e.message : e);
    ai = false;
    const words = text.replace(/\s+/g, " ").trim();
    out = { done: false, status: words.length > 80 ? `${words.slice(0, 79)}…` : words, next_local: null };
  }

  const ahead = Boolean(cur.due_at && new Date(cur.due_at) > now);
  const next = out.done ? null
    : out.next_local ? zonedToUtc(out.next_local, user.tz)
    : ahead ? null
    : defaultNext(now, user.tz, q);
  const entry: ProgressEntry = {
    at: now.toISOString(), said: text.slice(0, 300), status: out.status, next_at: next?.toISOString() ?? null, done: out.done,
  };
  await sql`
    update nudnik.reminders set
      progress = coalesce(${out.status}, progress),
      progress_at = ${now},
      progress_log = ${sql.json([...log, entry].slice(-PROGRESS_LOG) as any)}
    where id = ${id}`;
  const patch = out.done ? { done: true }
    : !next ? {}
    : repeat ? { snooze_until: next.toISOString() }
    : { due_at: next.toISOString() };
  const res = await updateReminder(sql, user, id, patch, { progress: true });
  const r = res.reminder;
  const at = out.done ? null : (r.next_nag_at ?? r.due_at) as Date | null;
  const again = res.next?.due_at ? ` הפעם הבאה ${whenText(localOf(res.next.due_at, user.tz), info)}.` : "";
  const reply = out.done
    ? `✓ סומן בוצע. כל הכבוד!${again}`
    : [r.progress ? `📝 ${r.progress}` : "📝 עודכן", at ? `⏰ אזכיר ${whenText(localOf(at, user.tz), info)}` : null]
      .filter(Boolean).join("\n");
  return { ...res, done: out.done, status: out.status, next_at: at, kept: Boolean(!out.done && !next), ai, reply };
}

/** A reply to a reminder's Telegram message, from `userId`: a progress update. null when it isn't theirs. */
async function telegramProgress(sql: Sql, userId: string, id: string, text: string): Promise<string | null> {
  const [u] = await sql`
    update nudnik.users set last_seen_at = now() where id = ${userId}
    returning ${USER_COLS(sql)}`;
  if (!u) return null;
  const user: User = { ...(u as any), settings: mergeSettings(u.settings) };
  try {
    return (await progressUpdate(sql, user, id, text)).reply;
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return null;
    if (e instanceof HttpError && e.code === "already_done") return "הפתק הזה כבר סומן בוצע ✓";
    console.error("telegram progress", e);
    return "משהו השתבש בעדכון. כדאי לנסות שוב עוד מעט.";
  }
}

/**
 * The stored assignment after `user` says who does it, from their own side: "me",
 * "partner" (the other one of the pair) or "both". Works for the owner and for the
 * partner it was handed to.
 */
function reassign(
  cur: { user_id: string; assignee_id: string | null },
  user: User,
  who: Assignee,
): { assignee_id: string | null; together: boolean } {
  const owner = cur.user_id;
  // The pair this reminder belongs to: its owner and the owner's partner.
  const other = owner === user.id ? user.partner_id : user.partner_id === owner ? user.id : null;
  if (!other) {
    if (who === "me" && owner === user.id) return { assignee_id: null, together: false };
    throw new HttpError(409, "no_partner");
  }
  if (who === "both") return { assignee_id: other, together: true };
  const doer = who === "me" ? user.id : user.id === owner ? other : owner;
  return doer === owner ? { assignee_id: null, together: false } : { assignee_id: doer, together: false };
}

/** When a heads-up with this lead goes out for a reminder due at `due`, or null when that time has passed. */
function headsUpAt(due: Date | null, lead: Lead, tz: string, now: Date): Date | null {
  if (!due) return null;
  const at = zonedToUtc(leadLocal(localDateTimeStr(due, tz), lead), tz);
  return at > now ? at : null;
}

async function routeDeleteReminder(sql: Sql, user: User, id: string) {
  const live = await liveMessages(sql, id); // the delete takes them with the reminder
  const [r]: any[] = await sql`
    delete from nudnik.reminders where id = ${id} and user_id = ${user.id}
    returning id, category_id, title, notes, due_at, priority, nag_every_min, nag_lines, done_at, source, repeat, place, subtasks,
      case when together then 'both' when assignee_id is null then 'me' else 'partner' end as who`;
  if (!r) {
    // A reminder from the partner can be handed back, not deleted.
    const [theirs] = await sql`select 1 from nudnik.reminders where id = ${id} and assignee_id = ${user.id}`;
    throw new HttpError(theirs ? 403 : 404, theirs ? "not_owner" : "not_found");
  }
  await closeLive(sql, r, { deleted: true }, live).catch((e) => console.error("telegram close", e));
  return json({ deleted: r });
}

async function routeCategory(sql: Sql, req: Request, user: User, id: string | null) {
  if (req.method === "POST") {
    const b = await body(req);
    const newId = await ensureCategory(sql, user.id, b);
    if (!newId) throw new HttpError(400, "bad_request", "name is required");
    return json({ id: newId, categories: await userCategories(sql, user.id) }, 201);
  }
  if (!id || !(await ownsCategory(sql, user.id, id))) throw new HttpError(404, "not_found");
  if (req.method === "DELETE") {
    await sql`delete from nudnik.categories where id = ${id} and user_id = ${user.id}`;
    return json({ categories: await userCategories(sql, user.id) });
  }
  const b = await body(req);
  const set: Record<string, unknown> = {};
  if (str(b.name, 40)) set.name = str(b.name, 40);
  if (b.emoji !== undefined) set.emoji = str(b.emoji, 16);
  if (b.color !== undefined) set.color = color(b.color);
  if (Number.isInteger(b.sort)) set.sort = b.sort;
  if (Object.keys(set).length) {
    await sql`update nudnik.categories set ${sql(set as any)} where id = ${id} and user_id = ${user.id}`;
  }
  return json({ categories: await userCategories(sql, user.id) });
}

async function routeOrganize(sql: Sql, user: User) {
  if (!aiConfigured()) throw new HttpError(503, "ai_unavailable");
  await countAiCall(sql, user);
  const categories = await userCategories(sql, user.id);
  const byId = new Map(categories.map((c) => [c.id, c]));
  const reminders = await sql`
    select id, title, notes, category_id from nudnik.reminders
    where user_id = ${user.id} and done_at is null
    order by created_at desc limit 150`;
  if (reminders.length === 0) return json({ plan: { categories: [], assignments: [] } });
  const { plan } = await organize(
    reminders.map((r) => ({
      id: r.id,
      title: r.title,
      notes: r.notes,
      category: r.category_id ? byId.get(r.category_id)?.name ?? null : null,
    })),
    categories.map((c) => ({ id: c.id, name: c.name, emoji: c.emoji })),
    { meter: meter(sql, user.id, "organize") },
  );
  return json({ plan: cleanPlan(plan, new Set(reminders.map((r) => r.id)), new Set(byId.keys())) });
}

function cleanPlan(plan: OrganizePlan, reminderIds: Set<string>, categoryIds: Set<string>): OrganizePlan {
  const cats = new Map<string, OrganizePlan["categories"][number]>();
  for (const c of plan.categories ?? []) {
    const key = str(c.key, 40);
    const name = str(c.name, 40);
    if (!key || !name || cats.has(key)) continue;
    cats.set(key, {
      key,
      existing_id: c.existing_id && categoryIds.has(c.existing_id) ? c.existing_id : null,
      name,
      emoji: str(c.emoji, 16) ?? "📌",
      color: color(c.color),
    });
  }
  const seen = new Set<string>();
  const assignments = (plan.assignments ?? []).filter((a) => {
    if (!reminderIds.has(a.reminder_id) || !cats.has(a.category_key) || seen.has(a.reminder_id)) return false;
    seen.add(a.reminder_id);
    return true;
  });
  const used = new Set(assignments.map((a) => a.category_key));
  return { categories: [...cats.values()].filter((c) => used.has(c.key)), assignments };
}

async function routeOrganizeApply(sql: Sql, req: Request, user: User) {
  const b = await body(req);
  const reminders = await sql`
    select id from nudnik.reminders where user_id = ${user.id} and done_at is null`;
  const existing = await userCategories(sql, user.id);
  const plan = cleanPlan(
    b.plan ?? {},
    new Set(reminders.map((r) => r.id)),
    new Set(existing.map((c) => c.id)),
  );
  if (!plan.assignments.length) throw new HttpError(400, "bad_request", "empty plan");
  await sql.begin(async (tx: any) => {
    const keyToId = new Map<string, string>();
    const usedExisting = new Set<string>();
    let sort = 0;
    for (const c of plan.categories) {
      sort++;
      if (c.existing_id && !usedExisting.has(c.existing_id)) {
        usedExisting.add(c.existing_id);
        await tx`
          update nudnik.categories set name = ${c.name}, emoji = ${c.emoji}, color = ${c.color}, sort = ${sort}
          where id = ${c.existing_id} and user_id = ${user.id}`;
        keyToId.set(c.key, c.existing_id);
      } else {
        const [row] = await tx`
          insert into nudnik.categories (user_id, name, emoji, color, sort)
          values (${user.id}, ${c.name}, ${c.emoji}, ${c.color}, ${sort}) returning id`;
        keyToId.set(c.key, row.id);
      }
    }
    for (const a of plan.assignments) {
      await tx`
        update nudnik.reminders set category_id = ${keyToId.get(a.category_key)!}, updated_at = now()
        where id = ${a.reminder_id} and user_id = ${user.id}`;
    }
    // Drop categories that no longer hold any open reminder.
    await tx`
      delete from nudnik.categories c
      where c.user_id = ${user.id}
        and not exists (
          select 1 from nudnik.reminders r where r.category_id = c.id and r.done_at is null
        )`;
  });
  return await routeState(sql, { ...user });
}

async function routeSubscribe(sql: Sql, req: Request, user: User) {
  const b = await body(req);
  const sub = b.subscription ?? {};
  const endpoint = sub.endpoint;
  const p256dh = str(sub.keys?.p256dh, 200);
  const auth = str(sub.keys?.auth, 100);
  if (!isAllowedPushEndpoint(endpoint) || !p256dh || !auth) {
    throw new HttpError(400, "bad_subscription");
  }
  await sql`
    insert into nudnik.push_subscriptions (endpoint, user_id, p256dh, auth, ua)
    values (${endpoint}, ${user.id}, ${p256dh}, ${auth}, ${str(req.headers.get("user-agent"), 300)})
    on conflict (endpoint) do update
      set user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth,
          ua = excluded.ua, fail_count = 0`;
  // Use the app's own https origin as the VAPID contact (Apple requires a valid one).
  const origin = req.headers.get("origin");
  if (origin && origin.startsWith("https://")) {
    const res = await sql`
      insert into nudnik.config (key, value) values ('vapid_subject', ${origin})
      on conflict (key) do nothing returning key`;
    if (res.length) resetPushCache();
  }
  return json({ ok: true });
}

async function routeUnsubscribe(sql: Sql, req: Request, user: User) {
  const b = await body(req);
  if (typeof b.endpoint === "string") {
    await sql`delete from nudnik.push_subscriptions where endpoint = ${b.endpoint} and user_id = ${user.id}`;
  }
  return json({ ok: true });
}

async function routePushTest(sql: Sql, user: User) {
  const result = await pushToUser(sql, user.id, {
    kind: "test",
    title: "🔔 זה נודניק!",
    body: "ככה תיראה תזכורת. אני אציק עד שיסומן בוצע 😇",
    tag: "test",
    url: "./",
  });
  return json(result);
}

async function routeSettings(sql: Sql, req: Request, user: User) {
  const b = await body(req);
  const incoming = b.settings ?? {};
  const merged = mergeSettings({
    ...user.settings,
    ...incoming,
    quiet: { ...user.settings.quiet, ...(incoming.quiet ?? {}) },
    summary: { ...user.settings.summary, ...(incoming.summary ?? {}) },
    wrap: { ...user.settings.wrap, ...(incoming.wrap ?? {}) },
    shabbat: { ...user.settings.shabbat, ...(incoming.shabbat ?? {}) },
    heads_up: { ...user.settings.heads_up, ...(incoming.heads_up ?? {}) },
    escalate: {
      ...user.settings.escalate,
      ...(incoming.escalate ?? {}),
      call: { ...user.settings.escalate.call, ...(incoming.escalate?.call ?? {}) },
    },
  });
  const tz = isValidTz(b.tz) ? b.tz : user.tz;
  const name = b.name !== undefined ? personName(b.name) ?? user.name : user.name;
  await sql`
    update nudnik.users set settings = ${sql.json(merged as any)}, tz = ${tz}, name = ${name}
    where id = ${user.id}`;
  return json({ settings: merged, tz, name });
}

async function routeTranscribe(req: Request) {
  const openai = Deno.env.get("OPENAI_API_KEY");
  const groq = Deno.env.get("GROQ_API_KEY");
  if (!openai && !groq) throw new HttpError(503, "stt_unavailable");
  const type = (req.headers.get("content-type") ?? "audio/mp4").split(";")[0].trim();
  const audio = await req.arrayBuffer();
  if (audio.byteLength < 500) throw new HttpError(400, "audio_too_short");
  if (audio.byteLength > 20 * 1024 * 1024) throw new HttpError(413, "audio_too_large");
  const ext = type.includes("webm") ? "webm" : type.includes("ogg") ? "ogg" : type.includes("wav")
    ? "wav"
    : type.includes("mpeg") ? "mp3" : "mp4";
  const form = new FormData();
  form.append("file", new Blob([audio], { type }), `note.${ext}`);
  form.append("model", openai ? (Deno.env.get("OPENAI_STT_MODEL") ?? "gpt-4o-transcribe") : (Deno.env.get("GROQ_STT_MODEL") ?? "whisper-large-v3"));
  const lang = new URL(req.url).searchParams.get("lang");
  if (lang && /^[a-z]{2}$/.test(lang)) form.append("language", lang);
  form.append("response_format", "json");
  const url = openai
    ? "https://api.openai.com/v1/audio/transcriptions"
    : "https://api.groq.com/openai/v1/audio/transcriptions";
  const res = await fetch(url, {
    method: "POST",
    headers: { authorization: `Bearer ${openai ?? groq}` },
    body: form,
  });
  if (!res.ok) {
    const detail = await res.text();
    throw new HttpError(502, "stt_failed", `${res.status} ${detail.slice(0, 200)}`);
  }
  const out = await res.json();
  return json({ text: String(out.text ?? "").trim() });
}

// ---------------------------------------------------------------- share (iPhone Shortcuts)
//
// The iPhone share sheet can't offer a Home Screen web app, so an iOS Shortcut
// posts what was shared (or dictated to Siri) here. A Shortcut can't keep the
// device key safe, so it signs with a separate connection code from Settings.
// Claude reads it and the reminders are saved at once; the reply is plain Hebrew
// text that the Shortcut shows as its notification.
//
//   POST multipart/form-data { token, file }   (what the Shortcut sends)
//   POST application/json    { token, text?, image?, media_type? }
//
// A whole chat works too: messages shared as text, or WhatsApp's "Export Chat"
// (a .txt, or on iPhone a .zip holding _chat.txt). Claude finds every task in it.

const SHARE_IMAGE_TYPES: ImageType[] = ["image/png", "image/jpeg", "image/gif", "image/webp"];
const MAX_SHARE_IMAGE = 3_700_000; // bytes; as base64 it grows by a third, and the API takes up to 5 MB
const MAX_SHARE_UPLOAD = 25_000_000;
const SETTINGS_PATH = "הגדרות ← קיצור דרך באייפון";

/** One or more bare photo/file names: a picture sent through a Text field instead of a File field. */
const FILE_NAME_RE =
  /^(?:\s*(?:IMG_[A-Z]?\d+(?:\.\w{3,4})?|PHOTO-[\d-]+(?:\.\w{3,4})?|Screenshot[\w\- .,:]*?\.(?:png|jpe?g|heic)|[\w-]+\.(?:heic|heif|jpe?g|png|gif|webp)))+\s*$/i;

/** The picture type from its first bytes, for files sent without one. */
export function sniffImage(b: Uint8Array): string | null {
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return "image/gif";
  const ascii = (from: number, to: number) => String.fromCharCode(...b.subarray(from, to));
  if (ascii(4, 8) === "ftyp" && /heic|heix|hevc|mif1|msf1|heif/.test(ascii(8, 12))) return "image/heic";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  return null;
}

/**
 * RTF -> plain text. Sharing from Messages or Notes sends rich text (RTF, or
 * RTFD: a small wrapper around RTF). Reads the outer RTF group and drops the
 * font and colour tables and hidden field instructions.
 */
export function rtfToText(rtf: string): string {
  const SKIP = new Set([
    "fonttbl", "colortbl", "expandedcolortbl", "stylesheet", "info", "pict", "header", "footer",
    "listtable", "listoverridetable", "themedata", "colorschememapping", "datastore", "latentstyles",
  ]);
  let out = "";
  const stack: { skip: boolean; uc: number }[] = [];
  let skip = false, uc = 1, pendingSkip = 0, i = 0;
  while (i < rtf.length) {
    const c = rtf[i];
    if (c === "{") { stack.push({ skip, uc }); i++; continue; }
    if (c === "}") {
      const st = stack.pop();
      if (st) { skip = st.skip; uc = st.uc; }
      i++;
      if (!stack.length) break;
      continue;
    }
    if (c === "\\") {
      const next = rtf[i + 1];
      if (next === "\\" || next === "{" || next === "}") {
        if (pendingSkip) pendingSkip--;
        else if (!skip) out += next;
        i += 2;
        continue;
      }
      if (next === "\n" || next === "\r") { if (!skip) out += "\n"; i += 2; continue; }
      if (next === "*") { skip = true; i += 2; continue; }
      if (next === "'") {
        const ch = String.fromCharCode(parseInt(rtf.substr(i + 2, 2), 16));
        if (pendingSkip) pendingSkip--;
        else if (!skip) out += ch;
        i += 4;
        continue;
      }
      const m = /^([a-zA-Z]+)(-?\d+)? ?/.exec(rtf.slice(i + 1, i + 40));
      if (!m) { i += 2; continue; }
      i += 1 + m[0].length;
      const word = m[1], arg = m[2] === undefined ? null : Number(m[2]);
      if (SKIP.has(word)) skip = true;
      else if (word === "uc") uc = arg ?? 1;
      else if (word === "u" && arg !== null) {
        if (!skip) out += String.fromCharCode(arg < 0 ? arg + 65536 : arg);
        pendingSkip = uc;
      } else if (!skip && (word === "par" || word === "line")) out += "\n";
      else if (!skip && word === "tab") out += "\t";
      continue;
    }
    if (c === "\n" || c === "\r") { i++; continue; }
    if (pendingSkip) { pendingSkip--; i++; continue; }
    if (!skip) out += c;
    i++;
  }
  return out.replace(/[\u0000-\u0008\u000B-\u001F]/g, "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** A shared picture as Claude will get it: shrunk to MAX_PIXELS when it is bigger (see image.ts). */
export async function smallerPicture(bytes: Uint8Array, kind: string): Promise<{ bytes: Uint8Array; media_type: string }> {
  const started = performance.now();
  const small = await shrinkImage(bytes, kind);
  if (!small) return { bytes, media_type: kind };
  console.log("picture shrunk", `${small.from.width}x${small.from.height} -> ${small.width}x${small.height}`,
    `${bytes.length} -> ${small.bytes.length}b`, `${Math.round(performance.now() - started)}ms`);
  return small;
}

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

type ShareProblem = "big" | "heic" | "text-field" | "type";
export interface SharedInput {
  token: string;
  text: string;
  image: SharedImage | null;
  problem: ShareProblem | null;
}

/** What was shared, however the Shortcut sent it: text and at most one picture. */
export async function readShare(req: Request): Promise<SharedInput> {
  const type = req.headers.get("content-type") ?? "";
  const out: SharedInput = { token: "", text: "", image: null, problem: null };
  const addText = (t: string) => { if (t.trim()) out.text = [out.text, t.trim()].filter(Boolean).join("\n"); };
  const addImage = async (bytes: Uint8Array, kind: string) => {
    if (out.image) return;
    if (kind === "image/heic" || kind === "image/heif") { out.problem = "heic"; return; }
    const picture = await smallerPicture(bytes, kind);
    if (picture.bytes.length > MAX_SHARE_IMAGE) out.problem = "big";
    else out.image = { media_type: picture.media_type as ImageType, data: toBase64(picture.bytes) };
  };

  if (type.includes("application/json")) {
    const b = await body(req);
    out.token = typeof b.token === "string" ? b.token : "";
    if (typeof b.text === "string") addText(b.text);
    if (typeof b.image === "string" && b.image) {
      const bytes = Uint8Array.from(atob(b.image.replace(/\s+/g, "")), (ch) => ch.charCodeAt(0));
      await addImage(bytes, sniffImage(bytes) ?? String(b.media_type ?? "image/jpeg"));
    }
    return out;
  }

  const form = await req.formData();
  // Field shapes differ between iOS versions and setups; log them without content.
  console.log("share fields", [...form.entries()].map(([k, v]) =>
    typeof v === "string" ? `${k}: text(${v.length})` : `${k}: file(${v.type || "?"}, ${v.size}b)`).join("; "));
  for (const [key, value] of form.entries()) {
    if (key === "token") {
      if (typeof value === "string") out.token = value;
      continue;
    }
    if (typeof value === "string") {
      if (FILE_NAME_RE.test(value.trim())) out.problem = "text-field";
      else addText(value);
      continue;
    }
    const file = value as File;
    if (!file.size) continue;
    if (file.size > MAX_SHARE_UPLOAD) { out.problem = "big"; continue; }
    const bytes = new Uint8Array(await file.arrayBuffer());
    const kind = sniffImage(bytes) ?? (file.type.startsWith("image/") ? file.type : null);
    if (kind) { await addImage(bytes, kind); continue; }
    // WhatsApp's "Export Chat" on iPhone: a zip with the chat in _chat.txt (and media, if chosen).
    if (bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) {
      const t = chatFromZip(bytes);
      if (t) addText(t);
      else out.problem = "type";
      continue;
    }
    // Rich text from Messages or Notes: read its RTF part.
    const latin = new TextDecoder("latin1").decode(bytes.subarray(0, 2_000_000));
    const rtfAt = latin.indexOf("{\\rtf");
    if (rtfAt >= 0) {
      const t = rtfToText(latin.slice(rtfAt));
      if (t) addText(t);
      else out.problem = "type";
      continue;
    }
    const t = new TextDecoder().decode(bytes);
    // Plain text only: a binary file read as text is full of replacement characters.
    if (!/\uFFFD|\u0000/.test(t.slice(0, 2000))) addText(t);
    else out.problem = "type";
  }
  return out;
}

/** The chat text inside a WhatsApp export zip, or null. Media files in it are skipped unread. */
export function chatFromZip(bytes: Uint8Array): string | null {
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(bytes, { filter: (f) => /\.txt$/i.test(f.name) && !f.name.startsWith("__MACOSX/") });
  } catch {
    return null;
  }
  const names = Object.keys(files).sort((a, b) =>
    Number(/(^|\/)_chat\.txt$/i.test(b)) - Number(/(^|\/)_chat\.txt$/i.test(a)));
  if (!names.length) return null;
  const t = new TextDecoder().decode(files[names[0]]);
  return /\u0000/.test(t.slice(0, 2000)) ? null : t;
}

const plain = (status: number, text: string) =>
  new Response(text, { status, headers: { ...CORS, "content-type": "text/plain; charset=utf-8" } });

const HE_DAYS = ["ראשון", "שני", "שלישי", "רביעי", "חמישי", "שישי", "שבת"];

/** "היום ב-17:00", "מחר ב-08:00", "ביום שלישי ב-09:00", "ב-24.12 ב-09:00". */
export function whenText(dueLocal: string, now: NowInfo): string {
  const [date, time] = dueLocal.split("T");
  if (date === now.local.slice(0, 10)) return `היום ב-${time}`;
  const i = now.upcoming.findIndex((d) => d.date === date);
  if (i === 0) return `מחר ב-${time}`;
  if (i > 0 && i < 6) return `ביום ${HE_DAYS[now.upcoming[i].weekday]} ב-${time}`;
  const [, m, d] = date.split("-");
  return `ב-${Number(d)}.${Number(m)} ב-${time}`;
}

type ShareItem = {
  title: string;
  due_local: string | null;
  who?: Assignee;
  place?: string | null;
  repeat?: Repeat | null;
  subtasks?: string[];
};

const PLACE_TEXT: Record<Place, string> = {
  "arrive:home": "כשמגיעים הביתה",
  "leave:home": "כשיוצאים מהבית",
  "arrive:work": "כשמגיעים לעבודה",
  "leave:work": "כשיוצאים מהעבודה",
  car: "כשנכנסים לאוטו",
};

/** The Shortcut's notification: what was saved, for whom, and when it will nag. */
export function shareReply(
  items: ShareItem[],
  now: NowInfo,
  opts: { chat?: boolean; cut?: boolean; partner?: string } = {},
): string {
  const whose = (it: ShareItem) =>
    !opts.partner ? "" : it.who === "partner" ? ` · ${toName(opts.partner)}` : it.who === "both" ? " · ביחד" : "";
  const line = (it: ShareItem) =>
    `${it.title}${whose(it)} · ${
      it.place && isPlace(it.place) ? PLACE_TEXT[it.place] : it.due_local ? whenText(it.due_local, now) : "בלי שעה"
    }${it.repeat ? ` · ${it.repeat.label}` : ""}${it.subtasks?.length ? ` · ${it.subtasks.length} פריטים` : ""}`;
  const cut = !opts.cut ? "" : opts.chat
    ? "\nהשיחה ארוכה, אז נקרא רק החלק האחרון שלה."
    : "\nהטקסט ארוך, אז נקרא רק החלק הראשון שלו.";
  if (items.length === 1) {
    return `✓ ${opts.chat ? "מהשיחה נשמר בנודניק" : "נשמר בנודניק"}: ${line(items[0])}${cut}`;
  }
  const lines = items.slice(0, 4).map((it) => `• ${line(it)}`);
  if (items.length > 4) lines.push(`ועוד ${items.length - 4}`);
  const head = opts.chat ? `✓ ${items.length} משימות מהשיחה נשמרו בנודניק:` : `✓ ${items.length} פתקים נשמרו בנודניק:`;
  return `${head}\n${lines.join("\n")}${cut}`;
}

/** The shared text as one undated reminder, for when Claude can't read it now. */
export function rawShareItem(text: string) {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const first = lines[0] ?? text.trim();
  const long = first.length > 120;
  return {
    title: long ? `${first.slice(0, 117).trimEnd()}…` : first,
    notes: str([long ? first : "", ...lines.slice(1)].filter(Boolean).join("\n"), 2000),
    due_at: null,
    due_local: null,
    category_id: null,
    new_category: null,
    priority: "normal",
    nag_every_min: null,
    nag_lines: [],
    subtasks: [],
  };
}

async function routeShare(sql: Sql, req: Request) {
  let share: SharedInput;
  try {
    share = await readShare(req);
  } catch (e) {
    console.error("share: unreadable request", e);
    return plain(400, "לא הצלחתי לקרוא את מה ששותף.");
  }
  const token = share.token.trim();
  if (token.startsWith("nd-")) {
    return plain(401, `זה הקוד האישי של המכשיר. לקיצור הדרך צריך קוד חיבור, מנודניק: ${SETTINGS_PATH}.`);
  }
  if (token.length < 20 || token.length > 200) {
    return plain(401, `חסר קוד חיבור. יוצרים אותו בנודניק: ${SETTINGS_PATH}, ומדביקים בשדה token בקיצור הדרך.`);
  }
  const user = await userByShareToken(sql, token);
  if (!user) return plain(401, `קוד החיבור לא תקף. יוצרים קוד חדש בנודניק: ${SETTINGS_PATH}.`);

  const note = noteForModel(share.text); // a chat is read from its latest part
  const text = note.text;
  if (!text && !share.image) {
    if (share.problem === "heic") return plain(415, "תמונה מהמצלמה (HEIC) עוד לא נתמכת. צילום מסך או טקסט יעבדו.");
    if (share.problem === "big") return plain(413, "התמונה גדולה מדי. צילום מסך יעבוד.");
    if (share.problem === "text-field") {
      return plain(400, "הגיע רק שם הקובץ, בלי התמונה. בקיצור הדרך, השדה file צריך להיות מסוג קובץ (File) עם קלט קיצור הדרך.");
    }
    if (share.problem) return plain(415, "אפשר לשתף טקסט או צילום מסך. את הסוג הזה עוד אי אפשר.");
    return plain(400, "לא הגיע כלום. בקיצור הדרך, השדה file צריך להיות מסוג קובץ (File) עם קלט קיצור הדרך.");
  }

  const finish = () => readAndSave(sql, user, share, note);
  if (!note.chat) {
    const r = await finish();
    return plain(r.status, r.text);
  }
  return slowResponse("text", async () => {
    try {
      return (await finish()).text;
    } catch (e) {
      console.error("share: failed", e);
      return "משהו השתבש בשמירה. כדאי לנסות שוב עוד מעט.";
    }
  });
}

/** Claude reads what was shared and the reminders are saved; the answer is the notification text. */
async function readAndSave(
  sql: Sql,
  user: User,
  share: SharedInput,
  note: { text: string; chat: boolean; cut: boolean },
  source: "share" | "telegram" = "share",
): Promise<{ status: number; text: string }> {
  let text = note.text;
  const now = nowInfo(user.tz);
  let items: Record<string, any>[];
  let raw = false;
  let partner: PartnerNames | undefined;
  let done: string[] = []; // lines for actions on existing reminders ("סיימתי עם…")
  try {
    if (!aiConfigured()) throw new AiError("ai_unavailable");
    await countAiCall(sql, user);
    if (!note.chat && !share.image && text) {
      const { actions, rest } = await commandsIn(sql, user, text, now);
      done = await applyActions(sql, user, actions, now);
      if (actions.length && !rest) return { status: 200, text: done.join("\n") || "לא מצאתי את התזכורת הזאת." };
      text = rest ?? text;
    }
    const categories = await userCategories(sql, user.id);
    partner = await partnerNames(sql, user);
    const { reminders } = await parseNote(
      text,
      now,
      categories.map((c) => ({ id: c.id, name: c.name, emoji: c.emoji })),
      { shared: true, image: share.image ?? undefined, chat: note.chat, partner, meter: meter(sql, user.id, note.chat ? "chat" : "note") },
    );
    items = cleanParsed(reminders, new Set(categories.map((c) => c.id)), user.tz, user, note.chat ? 40 : 20);
  } catch (e) {
    if (!(e instanceof AiError) && !(e instanceof HttpError)) throw e;
    console.error("share: claude failed", e.code, e.message);
    // Don't lose it: keep the text as is, and the time can be set in the app.
    if (!text) return { status: 503, text: "לא הצלחתי לקרוא את התמונה כרגע. כדאי לנסות שוב עוד מעט." };
    items = [note.chat ? { ...rawShareItem(text), title: "לעבור על השיחה ששותפה" } : rawShareItem(text)];
    raw = true;
  }
  if (!items.length) {
    if (done.length) return { status: 200, text: done.join("\n") };
    return { status: 200, text: "לא מצאתי מה לשמור. אפשר לנסות שוב, עם כמה מילים על מה להזכיר." };
  }
  const rawText = share.image ? ["[צילום מסך]", text].filter(Boolean).join("\n") : text;
  await insertReminders(sql, user, items.map((it) => ({ ...it, source, raw_text: rawText })));
  if (raw) {
    return {
      status: 200,
      text: `✓ נשמר בנודניק כמו שהוא: ${items[0].title}\nClaude לא היה זמין, אז אין שעה. אפשר לקבוע אותה באפליקציה.`,
    };
  }
  const saved = shareReply(items as ShareItem[], now, { ...note, partner: partner?.partner });
  return { status: 200, text: [...done, saved].join("\n") };
}

/** The account a Shortcut's connection code belongs to, or null. */
async function userByShareToken(sql: Sql, token: string): Promise<User | null> {
  const [link] = await sql`
    update nudnik.share_tokens set last_used_at = now()
    where token_hash = ${await sha256hex(token)}
    returning user_id`;
  if (!link) return null;
  const [u] = await sql`
    update nudnik.users set last_seen_at = now() where id = ${link.user_id}
    returning ${USER_COLS(sql)}`;
  return u ? { ...(u as any), settings: mergeSettings(u.settings) } : null;
}

// ---------------------------------------------------------------- places (iPhone Shortcuts automations)
//
// A web app can't watch where the phone is, but the Shortcuts app can: a personal
// automation ("when I arrive home", "when I leave work", "when CarPlay connects")
// runs on its own and posts here with the connection code. The reminders waiting
// for that place fire at once.
//
//   POST /place?event=arrive&place=home   form or JSON body: { token }
//   (event and place may also come in the body; place=car needs no event)

async function routePlace(sql: Sql, req: Request) {
  const url = new URL(req.url);
  const got: Record<string, string> = {
    token: "",
    event: url.searchParams.get("event") ?? "",
    place: url.searchParams.get("place") ?? "",
  };
  const type = req.headers.get("content-type") ?? "";
  try {
    if (type.includes("application/json")) {
      const b = await body(req);
      for (const k of Object.keys(got)) if (typeof b[k] === "string" && b[k]) got[k] = b[k];
    } else if (type.includes("form")) {
      const f = await req.formData();
      for (const k of Object.keys(got)) {
        const v = f.get(k);
        if (typeof v === "string" && v) got[k] = v;
      }
    }
  } catch { /* an empty body: the code is missing, said below */ }
  const token = got.token.trim();
  if (token.length < 20 || token.length > 200 || token.startsWith("nd-")) {
    return plain(401, `חסר קוד חיבור. יוצרים אותו בנודניק: ${SETTINGS_PATH}, ומדביקים בשדה token.`);
  }
  const place = got.place.trim().toLowerCase();
  const key = place === "car" ? "car" : `${got.event.trim().toLowerCase()}:${place}`;
  if (!isPlace(key)) return plain(400, "הכתובת צריכה לכלול event=arrive או leave ו־place=home, work או car.");
  const user = await userByShareToken(sql, token);
  if (!user) return plain(401, `קוד החיבור לא תקף. יוצרים קוד חדש בנודניק: ${SETTINGS_PATH}.`);
  await sql`
    update nudnik.users set last_place_event = ${sql.json({ place: key, at: new Date().toISOString() })}
    where id = ${user.id}`;
  const fired = await sql`
    update nudnik.reminders
    set due_at = now(), next_nag_at = now(), nag_count = 0, last_nagged_at = null, ignored_nags = 0, called_at = null,
        place_fired_at = now(), updated_at = now()
    where ${TO_DO_BY(sql, user.id)} and done_at is null and place = ${key}
      and due_at is null and place_fired_at is null
    returning title`;
  if (fired.length) await runTick(sql); // send them now, not at the next minute
  if (!fired.length) return plain(200, `נודניק קיבל: ${PLACE_TEXT[key]}. אין תזכורות שמחכות לזה.`);
  return plain(200, fired.length === 1 ? `🔔 ${fired[0].title}` : `🔔 ${fired.length} תזכורות: ${names(fired)}`);
}

async function shareInfo(sql: Sql, userId: string) {
  const [row] = await sql`
    select created_at as since, last_used_at from nudnik.share_tokens
    where user_id = ${userId} order by created_at desc limit 1`;
  return row ?? null;
}

/** POST: a new connection code (shown once; earlier codes stop working). DELETE: switch sharing off. */
async function routeShareCode(sql: Sql, req: Request, user: User) {
  if (req.method === "DELETE") {
    await sql`delete from nudnik.share_tokens where user_id = ${user.id}`;
    return json({ share: null });
  }
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  const code = "nds-" + btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const hash = await sha256hex(code);
  await sql.begin(async (tx: any) => {
    await tx`delete from nudnik.share_tokens where user_id = ${user.id}`;
    await tx`insert into nudnik.share_tokens (token_hash, user_id) values (${hash}, ${user.id})`;
  });
  return json({ code, share: await shareInfo(sql, user.id) }, 201);
}

// ---------------------------------------------------------------- telegram (escalation)
//
// The logic is in telegram.ts; these routes add the account and the HTTP shape.

const TG_PROBLEMS: Record<SetupProblem, [number, string]> = {
  bad_token: [400, "הטוקן לא נכון. מעתיקים אותו שוב מההודעה של BotFather (מספר, נקודתיים ואותיות)."],
  not_bot: [400, "הטוקן הזה לא של בוט."],
  webhook_failed: [502, "טלגרם לא הסכים לחבר את הבוט לשרת. כדאי לנסות שוב עוד מעט."],
  bot_owned: [403, "הבוט כבר מחובר ממכשיר של חשבון אחר."],
};

/** This function's public address, for Telegram's webhook. */
async function functionUrl(sql: Sql): Promise<string> {
  const explicit = Deno.env.get("NUDNIK_PUBLIC_URL");
  if (explicit) return explicit.replace(/\/+$/, "");
  const supabase = Deno.env.get("SUPABASE_URL");
  if (supabase?.startsWith("https://")) return `${supabase.replace(/\/+$/, "")}/functions/v1/nudnik`;
  const [row] = await sql`select value from nudnik.config where key = 'tick_url'`;
  if (row?.value) return String(row.value).replace(/\/tick$/, "");
  throw new HttpError(500, "no_public_url", "set NUDNIK_PUBLIC_URL");
}

/** The app's own address (where "פתיחה בנודניק" leads), as the app reports it. */
function appUrl(v: unknown): string | null {
  const s = str(v, 300);
  if (!s) return null;
  try {
    const u = new URL(s);
    return u.protocol === "https:" || u.hostname === "127.0.0.1" || u.hostname === "localhost" ? `${u.origin}${u.pathname}` : null;
  } catch {
    return null;
  }
}

async function routeTelegram(sql: Sql, req: Request, user: User, what: string) {
  const m = req.method;
  if (what === "bot" && m === "POST") {
    const b = await body(req);
    const token = String(b.token ?? "").trim();
    const res = await setupBot(sql, user.id, token, `${await functionUrl(sql)}/telegram/webhook`);
    if (!res.ok) {
      const [status, message] = TG_PROBLEMS[res.problem];
      if (res.detail) console.error("telegram setup", res.problem, res.detail);
      throw new HttpError(status, `telegram_${res.problem}`, message);
    }
    const link = await makeLinkCode(sql, user.id, appUrl(b.app_url));
    return json({ telegram: await telegramInfo(sql, user.id), link_url: link?.url ?? null }, 201);
  }
  if (what === "bot" && m === "DELETE") {
    if (!(await removeBot(sql, user.id))) throw new HttpError(403, "telegram_bot_owned", TG_PROBLEMS.bot_owned[1]);
    return json({ telegram: await telegramInfo(sql, user.id) });
  }
  if (what === "link" && m === "POST") {
    const b = await body(req);
    const link = await makeLinkCode(sql, user.id, appUrl(b.app_url));
    if (!link) throw new HttpError(409, "telegram_no_bot", "קודם מחברים בוט.");
    return json({ link_url: link.url, telegram: await telegramInfo(sql, user.id) });
  }
  if (what === "link" && m === "DELETE") {
    await unlink(sql, user.id);
    return json({ telegram: await telegramInfo(sql, user.id) });
  }
  if (what === "status" && m === "GET") return json({ telegram: await telegramInfo(sql, user.id) });
  if (what === "test" && m === "POST") {
    return json({ sent: await sendTest(sql, user.id) });
  }
  throw new HttpError(404, "not_found");
}

/** A note sent to the bot: read and saved like a shared one; the answer is the bot's reply. */
async function telegramNote(sql: Sql, userId: string, text: string, image: { media_type: string; data: string } | null) {
  // All of the account, the pair included: "תזכיר לדקל…" sent to the bot goes to the partner too.
  const [u] = await sql`
    update nudnik.users set last_seen_at = now() where id = ${userId}
    returning ${USER_COLS(sql)}`;
  if (!u) return "החשבון לא נמצא.";
  const user: User = { ...(u as any), settings: mergeSettings(u.settings) };
  const share: SharedInput = { token: "", text, image: image as SharedImage | null, problem: null };
  return (await readAndSave(sql, user, share, noteForModel(text), "telegram")).text;
}

// ---------------------------------------------------------------- Telegram call (CallMeBot)

/**
 * CallMeBot can't place the call right now: "Too many requests… you have called the API too often", or
 * (HTTP 200, seen Dec 4-5 2026) "Error: FLOOD - Too many users making calls at this time", which is
 * Telegram limiting the free shared calling account.
 */
const callBusy = (e: unknown) =>
  e instanceof CallError && (e.status === 429 || /flood|too many|too often|line is busy/i.test(e.detail));

/**
 * A test call. It has its own small budget (it never uses up the day's real calls),
 * and waits a minute and a half after the last call, real or test.
 */
async function routeCallTest(sql: Sql, user: User) {
  const callee = user.settings.escalate.call.user;
  if (!callee) throw new HttpError(400, "call_no_user", "קודם כותבים את שם המשתמש בטלגרם או את מספר הטלפון.");
  const slot = await takeCallSlot(sql, user.id, "test");
  if (slot === "wait") throw new HttpError(429, "call_wait", "שיחה יצאה ממש עכשיו. אפשר לנסות שוב בעוד דקה וחצי.");
  if (slot !== "ok") {
    throw new HttpError(429, "call_test_limit", `אפשר ${TEST_CALLS_PER_DAY()} שיחות ניסיון ביום. השיחות האמיתיות לא נפגעות מזה.`);
  }
  let answer: string;
  try {
    answer = await placeCall(callee, "זו שיחת ניסיון מנודניק. ככה תישמע תזכורת שמתעלמים ממנה.");
  } catch (e) {
    console.error("call test", e instanceof CallError ? `${e.status} ${e.detail}` : e);
    await refundCallSlot(sql, user.id, "test");
    if (e instanceof CallError && e.unauthorized) {
      throw new HttpError(409, "call_not_authorized",
        `CallMeBot עוד לא אישר את ${callee}. מאשרים פעם אחת ב\u2066${AUTH_URL}\u2069 (התחברות עם טלגרם) ומנסים שוב. אם כבר אישרת, השם ב״למי להתקשר״ צריך להיות בדיוק שם המשתמש בטלגרם, או מספר טלפון במקומו. זה לא נספר.`);
    }
    if (callBusy(e)) {
      throw new HttpError(503, "call_busy",
        "CallMeBot עמוס כרגע (טלגרם מגביל את מספר השיחות של השירות החינמי שלו) ולא הוציא את השיחה. זה לא נספר, ואפשר לנסות שוב בעוד כמה דקות.");
    }
    throw new HttpError(502, "call_failed", e instanceof CallError
      ? `השיחה לא יצאה: ${e.detail}. אם עוד לא אישרת את CallMeBot, מאשרים ב\u2066${AUTH_URL}\u2069.`
      : "השיחה לא יצאה.");
  }
  // CallMeBot's own words ("queued", or why it won't ring): the app shows them under the toast.
  return json({ ok: true, answer, calls: await callUsage(sql, user.id) });
}

// ---------------------------------------------------------------- tick

// The nags after the first notification are fixed lines, not Claude's: no tokens for
// notifications (Dec 5 2026). They grow from a friendly nudge to a cheeky nudnik who
// won't give up; each reminder takes its own variant of a step, so two reminders
// nagging at once don't say the same thing. Never a gendered "you": the nudnik
// speaks about itself or about the task.
export const NAG_STEPS: string[][] = [
  ["רק מזכיר בעדינות 🙂", "עדיין פה, מחכה שזה ייעשה", "תזכורת קטנה, למקרה שזה התפספס"],
  ["זה עדיין פתוח… אולי עכשיו?", "רק מזכיר שוב, זה לא יסתדר לבד", "עוד לא סומן בוצע. עוד צעד קטן"],
  ["אני לא מוותר. רק לסמן בוצע ונשתוק", "נודניק? אני? רק עד שזה ייעשה 😇", "עוד פעם אני! סוגרים את זה?"],
];
export const NAG_LOOP = [
  "בסדר, אני מחכה… ואחזור עוד מעט",
  "יש לי סבלנות של נודניק מקצועי 😅",
  "אפשר גם ׳אחר כך׳, רק לא להתעלם 🙏",
  "אני כאן עד שזה נגמר. ככה זה אצלי",
  "עוד הצקה קטנה, בשביל הסדר",
  "מבטיח לשתוק ברגע שמסמנים בוצע 🤐",
];
const MAX_NAGS = 200;

/** A small number from the reminder's id, so each reminder keeps its own variant of the lines. */
function seedOf(id: string | undefined): number {
  let n = 0;
  for (const ch of id ?? "") n = (n * 31 + ch.charCodeAt(0)) >>> 0;
  return n;
}

/** The fixed line for the n-th nag after the first notification (n from 1). */
export function nagLine(n: number, id?: string): string {
  const seed = seedOf(id);
  if (n <= NAG_STEPS.length) {
    const step = NAG_STEPS[Math.max(n, 1) - 1];
    return step[seed % step.length];
  }
  return NAG_LOOP[(n - NAG_STEPS.length - 1 + seed) % NAG_LOOP.length];
}

/** "📋 נשארו 3: מטען, משקפי שמש, ספר" for a reminder with a list. */
export function listLine(subtasks: unknown): string {
  const all = Array.isArray(subtasks) ? subtasks.filter((x) => x && typeof x.text === "string") : [];
  if (!all.length) return "";
  const left = all.filter((x) => !x.done);
  if (!left.length) return "";
  let names = "";
  for (const x of left) {
    const next = names ? `${names}, ${x.text}` : x.text;
    if (next.length > 60) {
      names = names ? `${names}…` : `${x.text.slice(0, 57)}…`;
      break;
    }
    names = next;
  }
  const head = left.length === all.length ? `${all.length} פריטים` : `נשארו ${left.length} מתוך ${all.length}`;
  return `\n📋 ${head}: ${names}`;
}

/**
 * The notification text. `from` says whose task it is when it came from the partner ("מתומר", "ביחד עם דקל").
 * After a progress update, every notification also says where it stands ("📝 נשאר הסיכום"), and a
 * reminder with a list says what's left on it. Lines Claude wrote for older reminders are still used.
 */
export function nagBody(
  r: { id?: string; nag_count: number; nag_lines?: string[] | null; notes: string | null; progress?: string | null; subtasks?: unknown },
  from: string | null = null,
): string {
  const where = r.progress ? `\n📝 ${r.progress}` : "";
  const list = listLine(r.subtasks);
  if (r.nag_count === 0) {
    const parts = [from, where || list ? null : r.notes?.slice(0, 80)].filter(Boolean);
    return (parts.length ? `⏰ הגיע הזמן · ${parts.join(" · ")}` : "⏰ הגיע הזמן!") + where + list;
  }
  const old = r.nag_lines?.length ? r.nag_lines : null;
  const line = old && r.nag_count <= old.length ? old[r.nag_count - 1] : nagLine(r.nag_count, r.id);
  return line + where + list;
}

// ---------------------------------------------------------------- subtasks

/** One item of a reminder's list ("רשימת אריזה"): ticked off one by one. */
export interface Subtask {
  id: string;
  text: string;
  done: boolean;
}
export const MAX_SUBTASKS = 60;
export const SUBTASK_LEN = 200;
const SUBTASK_ID = /^[a-z0-9]{4,16}$/i;
const newSubtaskId = () => crypto.randomUUID().replaceAll("-", "").slice(0, 8);

/** A list from the app or from Claude (plain strings or {id, text, done}), checked; null when it isn't a list. */
export function cleanSubtasks(v: unknown): Subtask[] | null {
  if (!Array.isArray(v)) return null;
  const out: Subtask[] = [];
  const seen = new Set<string>();
  for (const x of v) {
    if (out.length >= MAX_SUBTASKS) break;
    const text = str(typeof x === "string" ? x : x?.text, SUBTASK_LEN);
    if (!text) continue;
    const id = typeof x?.id === "string" && SUBTASK_ID.test(x.id) && !seen.has(x.id) ? x.id : newSubtaskId();
    seen.add(id);
    out.push({ id, text, done: x?.done === true });
  }
  return out;
}

/** The list for the next time of a repeating reminder: the same items, none ticked. */
export function freshSubtasks(v: unknown): Subtask[] {
  return (cleanSubtasks(v) ?? []).map((x) => ({ ...x, done: false }));
}

/** Whether this nag also goes to Telegram: the chat is linked and enough went by without a tap. */
export function shouldEscalate(r: { link_chat: unknown; priority: string; ignored_nags: number }, s: Settings): boolean {
  return Boolean(r.link_chat) && s.escalate.enabled && (!s.escalate.only_high || r.priority === "high") &&
    r.ignored_nags >= s.escalate.after;
}

/**
 * Whether this nag also rings: still ignored after `call.after`, and either not
 * called yet this round or the last call was `call.every` minutes ago (0: once a round).
 */
export function shouldCall(
  r: { priority: string; ignored_nags: number; called_at: unknown },
  s: Settings,
  now = new Date(),
): boolean {
  const c = s.escalate.call;
  if (!c.enabled || !c.user || (s.escalate.only_high && r.priority !== "high") || r.ignored_nags < c.after) return false;
  if (!r.called_at) return true;
  const last = new Date(r.called_at as string | Date).getTime();
  // A little slack: the nag that should ring may come a few seconds before the full interval.
  return c.every > 0 && now.getTime() - last >= c.every * 60_000 - 30_000;
}

/** The title as the phone reads it: no emoji, no symbols that TTS spells out. */
export function spokenTitle(title: string): string {
  return title.replace(/\p{Extended_Pictographic}|\uFE0F|\u200D/gu, "").replace(/[‼!]{2,}|[#*_~|<>]/g, " ").replace(/\s+/g, " ").trim();
}

/** Who gets a reminder's nags, and so its Telegram messages and calls: whoever does it (both, for "both"). */
const doersOf = (r: { user_id: string; assignee_id: string | null; together: boolean }): string[] =>
  r.together && r.assignee_id ? [r.user_id, r.assignee_id] : [r.assignee_id ?? r.user_id];

/** Who it's from, on a nag to `uid`: the other one's name when it was handed over or is for both. */
function nagFrom(
  r: { user_id: string; assignee_id: string | null; together: boolean; owner_name: string | null; assignee_name: string | null },
  uid: string,
): string | null {
  if (!r.assignee_id) return null;
  if (r.together) return withName(uid === r.user_id ? r.assignee_name : r.owner_name);
  return uid !== r.user_id ? fromName(r.owner_name) : null;
}

/**
 * The reminders this tick nagged that were ignored long enough: for each person
 * who does one, by that person's own settings, the nag also comes from the
 * Telegram bot (with buttons), and later a Telegram call.
 */
async function escalateIgnored(sql: Sql, due: any[], now: Date, rest: Map<string, Date | null>) {
  const pairs = due.flatMap((r) => doersOf(r).map((uid) => ({ r, uid })));
  if (!pairs.length) return { telegram: 0, calls: 0 };
  const people = await sql`
    select x.i, u.tz, u.settings, t.chat_id as link_chat, t.app_url, m.chat_id as tg_chat_id, m.message_id as tg_message_id
    from unnest(${pairs.map((p) => p.r.id)}::uuid[], ${pairs.map((p) => p.uid)}::text[]) with ordinality as x(rid, uid, i)
    join nudnik.users u on u.id = x.uid
    left join nudnik.telegram_links t on t.user_id = x.uid
    left join nudnik.telegram_messages m on m.reminder_id = x.rid and m.user_id = x.uid`;
  const toTelegram: (EscalationRow & { nag: string })[] = [];
  const toCall: CallRow[] = [];
  for (const p of people) {
    const { r, uid } = pairs[Number(p.i) - 1];
    const s = mergeSettings(p.settings);
    if (restEnd(s, now, rest)) continue; // their Shabbat mode: nothing until havdalah
    if (shouldEscalate({ ...r, link_chat: p.link_chat }, s)) {
      toTelegram.push({
        id: r.id, user_id: uid, title: r.title, emoji: r.emoji, priority: r.priority, due_at: r.due_at,
        ignored: r.ignored_nags, tz: p.tz, chat_id: p.link_chat, app_url: p.app_url,
        tg_chat_id: p.tg_chat_id, tg_message_id: p.tg_message_id, nag: nagBody(r, nagFrom(r, uid)),
      });
    }
    if (shouldCall(r, s, now)) {
      toCall.push({ id: r.id, user_id: uid, title: r.title, callee: s.escalate.call.user!, called_at: r.called_at ?? null });
    }
  }
  const telegram = await escalate(sql, toTelegram, (r) => (r as EscalationRow & { nag: string }).nag, now)
    .catch((e) => {
      console.error("telegram escalate", e);
      return { sent: 0, failed: toTelegram.length };
    });
  const calls = await escalateByPhone(sql, toCall, now).catch((e) => {
    console.error("call escalate", e);
    return 0;
  });
  return { telegram: telegram.sent, calls };
}

type CallRow = { id: string; user_id: string; title: string; callee: string; called_at: Date | null };

/**
 * The calls this tick: one call per person, which reads every reminder of theirs
 * that is due one ("נודניק מזכיר: X. וגם: Y."), within their daily budget.
 * A reminder that didn't ring for anyone (no budget left, too soon after the last
 * call, CallMeBot refused) keeps its old call time, so the next nag tries again.
 */
async function escalateByPhone(sql: Sql, rows: CallRow[], now = new Date()) {
  // Claim each reminder first, so overlapping ticks can't call twice for the same one.
  const stamp = new Date(Math.floor(now.getTime() / 1000) * 1000);
  const claimed = new Map<string, Date | null>(); // reminder id → its call time before this tick
  for (const r of rows) {
    if (claimed.has(r.id)) continue;
    const [row] = await sql`
      update nudnik.reminders set called_at = ${stamp}
      where id = ${r.id} and (called_at is null or called_at < ${stamp}::timestamptz - interval '1 minute')
      returning id`;
    if (row) claimed.set(r.id, r.called_at);
  }
  const byPerson = new Map<string, CallRow[]>();
  for (const r of rows) {
    if (claimed.has(r.id)) byPerson.set(r.user_id, [...(byPerson.get(r.user_id) ?? []), r]);
  }
  let placed = 0;
  const rang = new Set<string>();
  for (const [uid, list] of byPerson) {
    const slot = await takeCallSlot(sql, uid, "real");
    if (slot !== "ok") {
      console.log(`call: ${slot === "cap" ? "daily cap reached" : slot === "wait" ? "too soon after the last call" : slot}`);
      continue;
    }
    try {
      await placeCall(list[0].callee, callText(list.map((r) => spokenTitle(r.title))));
      placed++;
      for (const r of list) rang.add(r.id);
    } catch (e) {
      await refundCallSlot(sql, uid, "real");
      console.error("call failed", e instanceof CallError ? `${e.status} ${e.detail}` : e);
    }
  }
  for (const [id, before] of claimed) {
    if (!rang.has(id)) {
      await sql`update nudnik.reminders set called_at = ${before} where id = ${id} and called_at = ${stamp}`;
    }
  }
  return placed;
}

/**
 * A repeating reminder that was never done when its next time comes: it becomes
 * the new one (yesterday's "לקחת כדור" turns into today's), and nags afresh.
 */
async function rollMissedRepeats(sql: Sql, now: Date) {
  const rows = await sql`
    select r.id, r.due_at, r.repeat, u.tz
    from nudnik.reminders r join nudnik.users u on u.id = r.user_id
    where r.done_at is null and r.repeat is not null and r.due_at < ${now}
    limit 500`;
  let rolled = 0;
  for (const r of rows) {
    const rule = asRepeat(r.repeat);
    if (!rule) continue;
    const dueLocal = localOf(r.due_at, r.tz);
    const latest = latestDue(rule, dueLocal, localOf(now, r.tz));
    if (latest === dueLocal) continue;
    const due = zonedToUtc(latest, r.tz);
    await sql`
      update nudnik.reminders
      set due_at = ${due}, next_nag_at = ${due}, nag_count = 0, last_nagged_at = null, ignored_nags = 0, called_at = null,
          updated_at = now()
      where id = ${r.id} and done_at is null`;
    rolled++;
  }
  return rolled;
}

export async function runTick(sql: Sql) {
  const now = new Date();
  const rolled = await rollMissedRepeats(sql, now);
  const rest = new Map<string, Date | null>();
  const due: any[] = await sql.begin(async (tx: any) => {
    // The quiet hours and time zone are those of whoever does it (for "both", the partner it was handed to).
    const rows = await tx`
      select r.id, r.user_id, r.assignee_id, r.together, r.title, r.notes, r.nag_lines, r.nag_count, r.nag_every_min,
             r.priority, r.due_at, r.ignored_nags, r.called_at, r.progress, r.subtasks,
             c.emoji, u.tz, u.settings, o.name as owner_name, a.name as assignee_name
      from nudnik.reminders r
      join nudnik.users u on u.id = coalesce(r.assignee_id, r.user_id)
      join nudnik.users o on o.id = r.user_id
      left join nudnik.users a on a.id = r.assignee_id
      left join nudnik.categories c on c.id = r.category_id
      where r.done_at is null and r.next_nag_at is not null and r.next_nag_at <= now()
      order by r.next_nag_at
      limit 300
      for update of r skip locked`;
    const out = [];
    for (const r of rows) {
      const s = mergeSettings(r.settings);
      // Shabbat mode: nothing goes out until havdalah, not even the first notification.
      const restUntil = restEnd(s, now, rest);
      if (restUntil) {
        await tx`update nudnik.reminders set next_nag_at = ${restUntil} where id = ${r.id}`;
        continue;
      }
      if (r.nag_count > 0 && s.quiet.enabled) {
        const end = quietWindowEnd(now, r.tz, s.quiet.from, s.quiet.to);
        if (end) {
          await tx`update nudnik.reminders set next_nag_at = ${end} where id = ${r.id}`;
          continue;
        }
      }
      const next = r.nag_every_min > 0 && r.nag_count + 1 < MAX_NAGS
        ? new Date(now.getTime() + r.nag_every_min * 60_000)
        : null;
      await tx`
        update nudnik.reminders
        set nag_count = nag_count + 1, ignored_nags = ignored_nags + 1, last_nagged_at = now(), next_nag_at = ${next}
        where id = ${r.id}`;
      out.push(r);
    }
    return out;
  });

  const badges = new Map<string, number>();
  async function badgeFor(userId: string) {
    if (!badges.has(userId)) badges.set(userId, await badgeCount(sql, userId));
    return badges.get(userId)!;
  }

  let sent = 0;
  for (const r of due) {
    // Nags go to whoever does it: the owner, the partner it was handed to, or both of them.
    for (const uid of doersOf(r)) {
      const from = nagFrom(r, uid);
      const res = await pushToUser(sql, uid, {
        kind: "nag",
        title: `${r.emoji ? r.emoji + " " : ""}${r.title}`,
        body: nagBody(r, from),
        tag: `r-${r.id}`,
        url: `./?r=${r.id}&update=1`, // a tap opens "מה התקדם?" (iPhone shows no buttons or reply field)
        id: r.id,
        badge: await badgeFor(uid),
      }, r.id.replaceAll("-", ""));
      sent += res.sent;
    }
  }

  // Ignored for a while: Telegram with buttons, then a Telegram call (not on Shabbat, for whoever keeps it).
  const { telegram, calls } = await escalateIgnored(sql, due, now, rest).catch((e) => {
    console.error("escalate", e);
    return { telegram: 0, calls: 0 };
  });

  // New and moved reminders get their early heads-up (rules in code, no Claude), then the ones due go out.
  const check = await headsUpCheck(sql, now).catch((e) => {
    console.error("heads-up check failed:", e);
    return { error: e instanceof Error ? e.message : String(e) };
  });
  const headsUps = await sendHeadsUps(sql, now, rest);
  const summaries = await sendSummaries(sql, now, rest);
  const wraps = await sendWraps(sql, now, rest);
  return { nags: due.length, pushes: sent, telegram, calls, heads_ups: headsUps, summaries, wraps, rolled, heads_up_check: check };
}

// ---------------------------------------------------------------- early heads-ups

/** Sends the heads-ups whose time came: one quiet notification each, never a nag. */
async function sendHeadsUps(sql: Sql, now: Date, rest: Map<string, Date | null>) {
  const ready: any[] = await sql.begin(async (tx: any) => {
    const rows = await tx`
      select r.id, r.user_id, r.assignee_id, r.together, r.title, r.heads_up_note, r.due_at, c.emoji, u.tz, u.settings,
             o.settings as owner_settings, o.name as owner_name, a.name as assignee_name
      from nudnik.reminders r
      join nudnik.users u on u.id = coalesce(r.assignee_id, r.user_id) -- whoever does it (see runTick)
      join nudnik.users o on o.id = r.user_id
      left join nudnik.users a on a.id = r.assignee_id
      left join nudnik.categories c on c.id = r.category_id
      where r.done_at is null and r.heads_up_state = 'set' and r.heads_up_at <= now()
        and coalesce((u.settings -> 'heads_up' ->> 'enabled')::boolean, true)
      order by r.heads_up_at
      limit 100
      for update of r skip locked`;
    const out = [];
    for (const r of rows) {
      const due: Date | null = r.due_at;
      const s = mergeSettings(r.settings);
      const end = restEnd(s, now, rest) ?? (s.quiet.enabled ? quietWindowEnd(now, r.tz, s.quiet.from, s.quiet.to) : null);
      // In the quiet hours it waits for the morning, if the morning still comes well before the reminder.
      if (end && due && due.getTime() - end.getTime() >= HEADS_UP_MIN_GAP) {
        await tx`update nudnik.reminders set heads_up_at = ${end} where id = ${r.id}`;
        continue;
      }
      // Right before the reminder itself, a heads-up is only noise.
      if (end || !due || due.getTime() - now.getTime() < HEADS_UP_MIN_GAP) {
        await tx`update nudnik.reminders set heads_up_state = 'none', heads_up_at = null where id = ${r.id}`;
        continue;
      }
      await tx`update nudnik.reminders set heads_up_state = 'sent' where id = ${r.id}`;
      out.push(r);
    }
    return out;
  });
  for (const r of ready) {
    const when = whenText(localDateTimeStr(r.due_at, r.tz), nowInfo(r.tz, now));
    // Like the nags it heads, it goes to whoever does it: for "both", to the owner too,
    // unless the owner switched heads-ups off.
    const to: string[] = r.together
      ? [r.assignee_id, ...(mergeSettings(r.owner_settings).heads_up.enabled ? [r.user_id] : [])]
      : [r.assignee_id ?? r.user_id];
    for (const uid of to) {
      const from = !r.assignee_id ? null
        : r.together ? withName(uid === r.user_id ? r.assignee_name : r.owner_name)
        : fromName(r.owner_name);
      await pushToUser(sql, uid, {
        kind: "heads_up",
        title: `${r.emoji ? r.emoji + " " : ""}${r.title}`,
        body: [`🔔 ${when}`, from, r.heads_up_note].filter(Boolean).join(" · "),
        tag: `h-${r.id}`,
        url: `./?r=${r.id}&update=1`, // getting ready is progress too ("הכנתי את הרישיון")
        id: r.id,
      }, `h${r.id.replaceAll("-", "")}`.slice(0, 32));
    }
  }
  return ready.length;
}

const HEADS_UP_MIN_GAP = 2 * 60 * 60_000; // a heads-up comes at least 2 hours before the reminder
const HEADS_UP_DAYS = 16; // how far ahead it looks: the longest lead is 14 days

/**
 * Early heads-ups for reminders that need getting ready, by fixed rules in code (headsup.ts):
 * no Claude, so it runs every tick and a new reminder gets its heads-up right away. Each
 * reminder is looked at once (heads_up_state null → set or none), by whoever does it.
 */
async function headsUpCheck(sql: Sql, now: Date) {
  const rows = await sql`
    select r.id, r.title, r.notes, r.due_at, r.repeat, coalesce(r.assignee_id, r.user_id) as doer, u.tz
    from nudnik.reminders r
    join nudnik.users u on u.id = coalesce(r.assignee_id, r.user_id)
    where r.done_at is null and r.heads_up_state is null
      and r.due_at > now() and r.due_at < now() + make_interval(days => ${HEADS_UP_DAYS})
      and coalesce((u.settings -> 'heads_up' ->> 'enabled')::boolean, true)
    order by r.due_at
    limit 200`;
  if (!rows.length) return { checked: 0, set: 0 };
  const doers = [...new Set(rows.map((r) => r.doer as string))];
  // Their other open reminders: "לקנות מתנה לנועה" is already the getting ready for her birthday.
  const open = await sql`
    select id, title, coalesce(assignee_id, user_id) as doer from nudnik.reminders
    where done_at is null and coalesce(assignee_id, user_id) in ${sql(doers)}
    limit 2000`;
  let set = 0;
  for (const doer of doers) {
    const mine = rows.filter((r) => r.doer === doer);
    const tz = mine[0].tz as string;
    const items: HeadsUpItem[] = mine.map((r) => ({
      id: r.id, title: r.title, notes: r.notes, due_local: localDateTimeStr(r.due_at, tz), repeat: r.repeat,
    }));
    const others = open.filter((o) => o.doer === doer).map((o) => ({ id: o.id as string, title: o.title as string }));
    for (const d of planHeadsUps(items, nowInfo(tz, now).local, others)) {
      const it = items.find((x) => x.id === d.id)!;
      if (d.lead) {
        const at = zonedToUtc(leadLocal(it.due_local, d.lead), tz);
        await sql`
          update nudnik.reminders
          set heads_up_state = 'set', heads_up_lead = ${d.lead}, heads_up_at = ${at}, heads_up_note = ${d.note}
          where id = ${d.id} and heads_up_state is null and done_at is null`;
        set++;
      } else {
        await sql`update nudnik.reminders set heads_up_state = 'none' where id = ${d.id} and heads_up_state is null`;
      }
    }
  }
  return { checked: rows.length, set };
}

/** Users with push, whose daily message (summary or wrap-up) is due now and not yet sent today. */
async function dueDaily(
  sql: Sql,
  now: Date,
  rest: Map<string, Date | null>,
  kind: "summary" | "wrap",
): Promise<{ id: string; tz: string; s: Settings }[]> {
  const users = await sql`
    select u.id, u.tz, u.settings, u.summary_sent_on::text as summary_on, u.wrap_sent_on::text as wrap_on
    from nudnik.users u
    where exists (select 1 from nudnik.push_subscriptions p where p.user_id = u.id)`;
  const out = [];
  for (const u of users) {
    const s = mergeSettings(u.settings);
    const cfg = kind === "summary" ? s.summary : s.wrap;
    if (!cfg.enabled) continue;
    const today = localDateStr(now, u.tz);
    if ((kind === "summary" ? u.summary_on : u.wrap_on) === today) continue;
    const mins = localMinutes(now, u.tz);
    const at = hmToMinutes(cfg.at);
    if (mins < at || mins > at + 180) continue;
    if (restEnd(s, now, rest)) continue; // Shabbat mode: skip this one
    const claimed = kind === "summary"
      ? await sql`
        update nudnik.users set summary_sent_on = ${today}
        where id = ${u.id} and summary_sent_on is distinct from ${today}::date returning id`
      : await sql`
        update nudnik.users set wrap_sent_on = ${today}
        where id = ${u.id} and wrap_sent_on is distinct from ${today}::date returning id`;
    if (claimed.length) out.push({ id: u.id, tz: u.tz, s });
  }
  return out;
}

const names = (rows: readonly any[], n = 3) =>
  rows.slice(0, n).map((r) => r.title).join(", ") + (rows.length > n ? ` ועוד ${rows.length - n}` : "");

/**
 * Sends the morning or evening message, and keeps it word for word for the home screen
 * (nudnik.daily_messages, one per kind), so the app shows what was sent today even when
 * the notification was missed. Kept first: a push that fails still leaves the note.
 */
async function sendDaily(sql: Sql, userId: string, kind: "summary" | "wrap", payload: PushPayload) {
  await sql`
    insert into nudnik.daily_messages (user_id, kind, title, body, url, sent_at)
    values (${userId}, ${kind}, ${payload.title}, ${payload.body.slice(0, 2000)}, ${payload.url ?? null}, now())
    on conflict (user_id, kind) do update
    set title = excluded.title, body = excluded.body, url = excluded.url, sent_at = excluded.sent_at`;
  return await pushToUser(sql, userId, payload, kind);
}

/** The morning: what's on today, and the notes with no time, to plan. Tapping opens the planning sheet. */
async function sendSummaries(sql: Sql, now: Date, rest: Map<string, Date | null>) {
  let count = 0;
  for (const u of await dueDaily(sql, now, rest, "summary")) {
    const endToday = endOfLocalDay(now, u.tz);
    const rows = await sql`
      select title, due_at, place from nudnik.reminders
      where ${TO_DO_BY(sql, u.id)} and done_at is null and (due_at is null or due_at < ${endToday})
      order by due_at asc nulls last, priority = 'high' desc, created_at asc limit 60`;
    const timed = rows.filter((r) => r.due_at);
    const undated = rows.filter((r) => !r.due_at && !r.place);
    if (!timed.length && !undated.length) continue;
    const overdue = timed.filter((r) => r.due_at <= now).length;
    const head = !timed.length
      ? "אין שום דבר מתוזמן להיום"
      : `${timed.length === 1 ? "תזכורת אחת להיום" : `${timed.length} תזכורות להיום`}${overdue ? ` (${overdue} באיחור)` : ""}: ${names(timed)}`;
    const plan = undated.length
      ? `\n${undated.length === 1 ? "פתק אחד בלי מועד" : `${undated.length} פתקים בלי מועד`} (${names(undated, 2)}). לתכנן אותם להיום?`
      : "";
    await sendDaily(sql, u.id, "summary", {
      kind: "summary",
      title: "☀️ בוקר טוב",
      body: head + plan,
      tag: "summary",
      url: undated.length ? "./?plan=1" : "./",
      badge: overdue,
    });
    count++;
  }
  return count;
}

/** The evening: what's still open from today, to close or move in one go. */
async function sendWraps(sql: Sql, now: Date, rest: Map<string, Date | null>) {
  let count = 0;
  for (const u of await dueDaily(sql, now, rest, "wrap")) {
    const rows = await sql`
      select title from nudnik.reminders
      where ${TO_DO_BY(sql, u.id)} and done_at is null and due_at is not null and due_at <= ${now}
      order by priority = 'high' desc, due_at asc limit 30`;
    if (!rows.length) continue;
    const head = rows.length === 1 ? "נשאר פתק אחד פתוח מהיום" : `נשארו ${rows.length} פתקים פתוחים`;
    await sendDaily(sql, u.id, "wrap", {
      kind: "summary",
      title: "🌙 סוגרים את היום",
      body: `${head}: ${names(rows)}. מסמנים מה נעשה ומעבירים את השאר למחר?`,
      tag: "wrap",
      url: "./?wrap=1",
      badge: rows.length,
    });
    count++;
  }
  return count;
}

async function requireCronSecret(sql: Sql, req: Request) {
  const [row] = await sql`select value from nudnik.config where key = 'cron_secret'`;
  const given = req.headers.get("x-cron-secret") ?? "";
  if (!row || given.length < 32 || !sameSecret(given, row.value)) throw new HttpError(401, "bad_secret");
}

// Runs the parser or the organizer on sample input, without an account, so the
// prompts can be checked against the live model. Guarded by the cron secret.
async function routeAiCheck(sql: Sql, req: Request) {
  await requireCronSecret(sql, req);
  if (!aiConfigured()) throw new HttpError(503, "ai_unavailable");
  const b = await body(req);
  const tz = isValidTz(b.tz) ? b.tz : "Asia/Jerusalem";
  const effort = isEffort(b.effort) ? b.effort : undefined;
  const system = str(b.system, 40000) ?? undefined; // try a prompt change before deploying it
  const categories = (Array.isArray(b.categories) ? b.categories : []).slice(0, 50).map((c: any, i: number) => ({
    id: str(c?.id, 64) ?? `cat-${i + 1}`,
    name: str(c?.name, 40) ?? "",
    emoji: str(c?.emoji, 16),
  }));
  const started = Date.now();
  const meta = {
    model: MODEL,
    defaults: {
      parse: PARSE_EFFORT, parse_thinking: PARSE_THINKING !== false, chat: CHAT_EFFORT, chat_thinking: CHAT_THINKING,
      organize: ORGANIZE_EFFORT, progress: PROGRESS_EFFORT,
    },
  };
  if (b.mode === "command") {
    // { text, reminders: [{ title, due_local?, overdue?, repeat? }], now_local? }
    const now = nowInfo(tz, isLocalDateTime(b.now_local) ? zonedToUtc(b.now_local, tz) : new Date());
    const reminders = (Array.isArray(b.reminders) ? b.reminders : []).slice(0, 80).map((r: any, i: number) => ({
      id: `rem-${i + 1}`,
      title: str(r?.title, 300) ?? "",
      due_local: isLocalDateTime(r?.due_local) ? r.due_local : null,
      overdue: r?.overdue === true,
      repeat: str(r?.repeat, 60),
      place: str(r?.place, 20),
    }));
    const text = str(b.text, 600) ?? "";
    const out = await readCommands(text, now, reminders, { effort, system, meter: meter(sql, null, "check") });
    // hinted + mentioned: whether the app would call the reader for this message at all (see commandsIn).
    const mentioned = remindersMentioned(text, reminders).length;
    return json({ ...meta, now: now.local, hinted: looksLikeCommand(text), mentioned, ms: Date.now() - started, ...out });
  }
  if (b.mode === "progress") {
    // { text, reminder: { title, notes?, due_local?, repeat?, log?: [{ at_local, said, status }] }, now_local?, quiet? }
    // quiet: {from, to} (default 22:30–07:30), or null for none.
    const now = nowInfo(tz, isLocalDateTime(b.now_local) ? zonedToUtc(b.now_local, tz) : new Date());
    const r = b.reminder ?? {};
    const quiet = b.quiet === null ? null
      : { from: isHm(b.quiet?.from) ? b.quiet.from : "22:30", to: isHm(b.quiet?.to) ? b.quiet.to : "07:30" };
    const out = await readProgress(str(b.text, 600) ?? "", now, {
      title: str(r.title, 300) ?? "",
      notes: str(r.notes, 2000),
      due_local: isLocalDateTime(r.due_local) ? r.due_local : null,
      repeat: str(r.repeat, 60),
      log: (Array.isArray(r.log) ? r.log : []).slice(-3).map((u: any) => ({
        at_local: isLocalDateTime(u?.at_local) ? u.at_local : now.local,
        said: str(u?.said, 300) ?? "",
        status: str(u?.status, 200),
      })),
    }, { quiet, effort, system, meter: meter(sql, null, "check") });
    return json({ ...meta, now: now.local, ms: Date.now() - started, ...out });
  }
  if (b.mode === "heads_up") {
    // The early heads-ups are rules in code now (headsup.ts): this shows what they decide, without Claude.
    const now = nowInfo(tz, isLocalDateTime(b.now_local) ? zonedToUtc(b.now_local, tz) : new Date());
    const items = (Array.isArray(b.reminders) ? b.reminders : []).slice(0, 60)
      .filter((r: any) => isLocalDateTime(r?.due_local))
      .map((r: any, i: number) => ({
        id: str(r?.id, 64) ?? `rem-${i + 1}`,
        title: str(r?.title, 300) ?? "",
        notes: str(r?.notes, 2000),
        due_local: r.due_local,
        repeat: r?.repeat && typeof r.repeat === "object" ? r.repeat : null,
      }));
    const context = (Array.isArray(b.context) ? b.context : []).slice(0, 200).map((r: any) => ({ title: str(r?.title, 300) ?? "" }));
    return json({ now: now.local, decisions: planHeadsUps(items, now.local, context) });
  }
  if (b.mode === "organize") {
    const reminders = (Array.isArray(b.reminders) ? b.reminders : []).slice(0, 150).map((r: any, i: number) => ({
      id: str(r?.id, 64) ?? `rem-${i + 1}`,
      title: str(r?.title, 300) ?? "",
      notes: str(r?.notes, 2000),
      category: str(r?.category, 40),
    }));
    const out = await organize(reminders, categories, { effort, system, meter: meter(sql, null, "check") });
    return json({ ...meta, ms: Date.now() - started, ...out });
  }
  const note = noteForModel(str(b.text, MAX_INPUT) ?? "");
  const chat = typeof b.chat === "boolean" ? b.chat : note.chat;
  const text = note.text;
  // A picture is shrunk as a shared one would be; "shrink": false sends it as it is (to compare).
  let image: SharedImage | undefined;
  let shrunk: { from: string; to: string } | undefined;
  if (b.image && SHARE_IMAGE_TYPES.includes(b.image.media_type) && typeof b.image.data === "string") {
    image = { media_type: b.image.media_type as ImageType, data: b.image.data };
    if (b.shrink !== false) {
      const small = await shrinkImage(Uint8Array.from(atob(b.image.data), (ch) => ch.charCodeAt(0)), image.media_type);
      if (small) {
        image = { media_type: small.media_type, data: toBase64(small.bytes) };
        shrunk = { from: `${small.from.width}x${small.from.height}`, to: `${small.width}x${small.height}` };
      }
    }
  }
  if (!text && !image) throw new HttpError(400, "bad_request", "text is required");
  const now = nowInfo(tz, isLocalDateTime(b.now_local) ? zonedToUtc(b.now_local, tz) : new Date());
  const chatSystem = str(b.chat_system, 40000) ?? undefined;
  const thinking = typeof b.thinking === "boolean" ? b.thinking : undefined;
  // נודניק לשניים: {"partner": {"me": "תומר", "partner": "דקל"}}, and optionally a new "partner_system" to try.
  const partner = str(b.partner?.partner, 30) ? { me: str(b.partner?.me, 30), partner: str(b.partner.partner, 30)! } : undefined;
  const partnerSystem = str(b.partner_system, 40000) ?? undefined;
  // "needs": "all" sends every optional rule, whatever the note says (to compare with the per-note choice).
  const needs = b.needs === "all" ? ALL_NEEDS : undefined;
  const run = async () => {
    const out = await parseNote(text, now, categories, {
      effort, system, shared: b.shared === true, image, chat, chatSystem, thinking, partner, partnerSystem, needs,
      meter: meter(sql, null, "check"),
    });
    return { ...meta, now: now.local, chat, cut: note.cut, shrunk, ms: Date.now() - started, ...out };
  };
  if (!chat) return json(await run());
  // The same slow answer the app gets for a chat, so a check also shows that it streams.
  return slowResponse("json", async () => {
    try {
      return JSON.stringify(await run());
    } catch (e) {
      return JSON.stringify(errorInfo(e).body);
    }
  });
}

// ---------------------------------------------------------------- נודניק לשניים (partners)
//
// Two accounts can be linked. The first makes an invitation code in Settings and
// sends it; the other types it in (a phone with no account gets one right then,
// even when new accounts are closed). After that either one can hand a reminder to
// the other or mark it for both: the nags go to whoever does it, and whoever
// didn't close it gets a notification when it's done. Nothing else is shared.

/** Invitation codes: 8 letters and digits, without the ones that look alike (0/O, 1/I/L). */
const INVITE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const INVITE_DAYS = 7;

export function newInviteCode(): string {
  let out = "";
  while (out.length < 8) {
    for (const b of crypto.getRandomValues(new Uint8Array(16))) {
      // 248 = 8 * 31: dropping the bytes above it keeps every character equally likely.
      if (b < 248 && out.length < 8) out += INVITE_ALPHABET[b % INVITE_ALPHABET.length];
    }
  }
  return out;
}

/** What was typed or pasted ("k7mp-q3xd", "K7MP Q3XD", a whole link), as the stored form "K7MPQ3XD". */
export function normalizeInvite(v: unknown): string {
  if (typeof v !== "string") return "";
  const fromLink = /[?&]invite=([^&#\s]+)/.exec(v)?.[1];
  return (fromLink ?? v).toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export const formatInvite = (code: string) => `${code.slice(0, 4)}-${code.slice(4)}`;

/** A person's name as the partner will see it: one line, at most 30 characters. */
export function personName(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.replace(/[\u0000-\u001F\u007F]/g, " ").replace(/\s+/g, " ").trim();
  return t ? t.slice(0, 30) : null;
}

const HEBREW_START = /^[\u0590-\u05FF]/;
/** "מתומר", "מ־Tom": from someone. */
export const fromName = (name: string | null) => !name ? "מבן או בת הזוג" : HEBREW_START.test(name) ? `מ${name}` : `מ־${name}`;
/** "לדקל", "ל־Dana": to someone. */
export const toName = (name: string | null) => !name ? "לבן או לבת הזוג" : HEBREW_START.test(name) ? `ל${name}` : `ל־${name}`;
const withName = (name: string | null) => name ? `ביחד עם ${name}` : "ביחד";

/** The app's badge: what is overdue and `userId`'s to do. */
async function badgeCount(sql: Sql, userId: string): Promise<number> {
  const [{ n }] = await sql`
    select count(*)::int as n from nudnik.reminders
    where ${TO_DO_BY(sql, userId)} and done_at is null and due_at <= now()`;
  return n;
}

/** Lets a notification go out after the answer is sent, where the runtime allows it. */
async function later(work: Promise<unknown>) {
  const guarded = work.catch((e) => console.error("background push failed", e));
  const runtime = (globalThis as any).EdgeRuntime;
  if (runtime?.waitUntil) runtime.waitUntil(guarded);
  else await guarded;
}

/** Names for Claude, when the user has a partner. */
async function partnerNames(sql: Sql, user: User): Promise<PartnerNames | undefined> {
  if (!user.partner_id) return undefined;
  const [p] = await sql`select name from nudnik.users where id = ${user.partner_id}`;
  return p?.name ? { me: user.name, partner: p.name } : undefined;
}

/** What the app shows about the pair: the user's name, the partner, and an invitation still open. */
async function pairInfo(sql: Sql, user: User) {
  const [row] = await sql`
    select p.name as partner_name, u.partner_since
    from nudnik.users u left join nudnik.users p on p.id = u.partner_id
    where u.id = ${user.id}`;
  const [invite] = user.partner_id ? [] : await sql`
    select name, created_at, expires_at from nudnik.invites
    where user_id = ${user.id} and expires_at > now()
    order by created_at desc limit 1`;
  return {
    me: { name: user.name },
    partner: user.partner_id ? { name: row?.partner_name ?? null, since: row?.partner_since ?? null } : null,
    invite: invite ?? null,
  };
}

/** Tells `toId` that reminders were handed to them (or handed back, when `back`). */
async function notifyHanded(
  sql: Sql,
  from: User,
  toId: string,
  items: { id: string; title: string; due_at: Date | null }[],
  back = false,
) {
  if (!items.length) return;
  const [to] = await sql`select tz from nudnik.users where id = ${toId}`;
  if (!to) return;
  const now = nowInfo(to.tz);
  const when = (d: Date | null) => d && d > new Date() ? whenText(localDateTimeStr(d, to.tz), now) : null;
  const who = fromName(from.name);
  const payload: PushPayload = items.length === 1
    ? {
      kind: "assigned",
      title: `${back ? "↩︎" : "📌"} ${items[0].title}`,
      body: [back ? `הוחזר ${who}` : `משימה ${who}`, when(items[0].due_at)].filter(Boolean).join(" · "),
      tag: `a-${items[0].id}`,
      url: `./?r=${items[0].id}`,
      id: items[0].id,
    }
    : {
      kind: "assigned",
      title: `📌 ${items.length} משימות ${who}`,
      body: items.slice(0, 4).map((it) => it.title).join(" · ") + (items.length > 4 ? ` ועוד ${items.length - 4}` : ""),
      tag: `a-${items[0].id}`,
      url: "./?shared=1",
    };
  await pushToUser(sql, toId, payload);
}

/** Tells the other one of the pair that a shared reminder was closed. It replaces a nag still on their screen. */
async function notifyDone(
  sql: Sql,
  by: User,
  r: { id: string; title: string; user_id: string; assignee_id: string | null },
) {
  for (const uid of new Set([r.user_id, r.assignee_id])) {
    if (!uid || uid === by.id) continue;
    await pushToUser(sql, uid, {
      kind: "done",
      title: `✓ ${r.title}`,
      body: by.name ? `בוצע על ידי ${by.name} 🎉` : "בוצע 🎉",
      tag: `r-${r.id}`,
      url: `./?r=${r.id}`,
      id: r.id,
      badge: await badgeCount(sql, uid),
    }, r.id.replaceAll("-", ""));
  }
}

/** POST: a new invitation code (shown once; an earlier one stops working). DELETE: cancel it. */
async function routeInvite(sql: Sql, req: Request, user: User) {
  if (req.method === "DELETE") {
    await sql`delete from nudnik.invites where user_id = ${user.id}`;
    return json({ invite: null });
  }
  if (user.partner_id) throw new HttpError(409, "has_partner");
  const b = await body(req);
  const name = personName(b.name) ?? user.name;
  if (!name) throw new HttpError(400, "name_required", "your name is required");
  const code = newInviteCode();
  const hash = await sha256hex(code);
  const [invite] = await sql.begin(async (tx: any) => {
    await tx`delete from nudnik.invites where user_id = ${user.id} or expires_at < now()`;
    if (name !== user.name) await tx`update nudnik.users set name = ${name} where id = ${user.id}`;
    return await tx`
      insert into nudnik.invites (code_hash, user_id, name, expires_at)
      values (${hash}, ${user.id}, ${personName(b.partner_name)}, now() + make_interval(days => ${INVITE_DAYS}))
      returning name, created_at, expires_at`;
  });
  return json({ code: formatInvite(code), invite, me: { name } }, 201);
}

/**
 * Accepts an invitation. The device key may be new (the account is made here, even
 * when signup is closed: the invitation is the permission) or an account's key.
 */
async function routeJoin(sql: Sql, req: Request) {
  const key = req.headers.get("x-nudnik-key") ?? "";
  if (key.length < 32 || key.length > 128) throw new HttpError(401, "no_key");
  const b = await body(req);
  const code = normalizeInvite(b.code);
  if (code.length !== 8) throw new HttpError(404, "bad_invite");
  const [id, hash] = await Promise.all([sha256hex(key), sha256hex(code)]);
  const tz = isValidTz(b.tz) ? b.tz : null;
  const typed = personName(b.name);
  const out = await sql.begin(async (tx: any) => {
    const [inv] = await tx`
      delete from nudnik.invites where code_hash = ${hash} and expires_at > now()
      returning user_id, name`;
    if (!inv) throw new HttpError(404, "bad_invite");
    const [inviter] = await tx`select id, name, partner_id from nudnik.users where id = ${inv.user_id} for update`;
    if (!inviter) throw new HttpError(404, "bad_invite");
    if (inviter.partner_id) throw new HttpError(409, "inviter_has_partner");
    const [me] = await tx`select id, name, partner_id from nudnik.users where id = ${id} for update`;
    if (me?.id === inviter.id) throw new HttpError(400, "own_invite");
    if (me?.partner_id) throw new HttpError(409, "has_partner");
    const name = typed ?? me?.name ?? inv.name;
    if (!name) throw new HttpError(400, "name_required", "your name is required");
    if (!me) {
      await tx`insert into nudnik.users (id, tz, name) values (${id}, ${tz ?? "Asia/Jerusalem"}, ${name})`;
    }
    await tx`
      update nudnik.users set partner_id = ${inviter.id}, partner_since = now(), name = ${name}, tz = coalesce(${tz}, tz)
      where id = ${id}`;
    await tx`update nudnik.users set partner_id = ${id}, partner_since = now() where id = ${inviter.id}`;
    await tx`delete from nudnik.invites where user_id = ${inviter.id} or user_id = ${id}`;
    return { created: !me, inviter, name };
  });
  await later(pushToUser(sql, out.inviter.id, {
    kind: "partner",
    title: `💞 ${out.name} בנודניק לשניים`,
    body: `מעכשיו אפשר להעביר ${toName(out.name)} משימות, והנודניק יציק שם עד שזה נעשה.`,
    tag: "partner",
    url: "./",
  }));
  return json({ created: out.created, me: { name: out.name }, partner: { name: out.inviter.name } }, out.created ? 201 : 200);
}

/** Unlinks the pair. Every reminder one of them handed to the other goes back to whoever made it. */
async function routeUnlink(sql: Sql, user: User) {
  const p = user.partner_id;
  if (!p) return json({ partner: null });
  await sql.begin(async (tx: any) => {
    await tx`
      update nudnik.reminders set assignee_id = null, together = false, updated_at = now()
      where (user_id = ${user.id} and assignee_id = ${p}) or (user_id = ${p} and assignee_id = ${user.id})`;
    await tx`update nudnik.users set partner_id = null, partner_since = null where id = ${user.id} or id = ${p}`;
  });
  return json({ partner: null });
}

// ---------------------------------------------------------------- router

export async function handle(req: Request): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  const url = new URL(req.url);
  const path = url.pathname.replace(/^.*?\/nudnik(?=\/|$)/, "").replace(/\/+$/, "") || "/";
  const parts = path.split("/").filter(Boolean);
  try {
    const sql = db();
    const m = req.method;

    if (path === "/config" && m === "GET") {
      return json({
        vapidPublicKey: await vapidPublicKey(sql),
        ai: aiConfigured(),
        stt: Boolean(Deno.env.get("OPENAI_API_KEY") || Deno.env.get("GROQ_API_KEY")),
        model: MODEL,
      });
    }
    if (path === "/health") return json({ ok: true });
    if (path === "/tick" && m === "POST") {
      await requireCronSecret(sql, req);
      return json(await runTick(sql));
    }
    if (path === "/ai-check" && m === "POST") return await routeAiCheck(sql, req);
    if (path === "/share" && m === "POST") return await routeShare(sql, req);
    if (path === "/telegram/webhook" && m === "POST") {
      return await handleWebhook(sql, req, {
        saveNote: (userId, text, image) => telegramNote(sql, userId, text, image),
        update: (userId, id, action) => telegramButton(sql, userId, id, action),
        progress: (userId, id, text) => telegramProgress(sql, userId, id, text),
      });
    }
    if (path === "/place" && m === "POST") return await routePlace(sql, req);
    if (path === "/keychain" && m === "POST") {
      // The "save the personal code" form posts here so iOS offers to keep it in iCloud Keychain. Nothing is read.
      return new Response("<!doctype html><title>נודניק</title>", {
        headers: { ...CORS, "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      });
    }
    if (path === "/session" && m === "POST") return await routeSession(sql, req);
    if (path === "/partner/join" && m === "POST") return await routeJoin(sql, req);

    const user = await authUser(sql, req);
    if (path === "/state" && m === "GET") return await routeState(sql, user);
    if (path === "/parse" && m === "POST") return await routeParse(sql, req, user);
    if (path === "/reminders" && m === "POST") return await routeCreateReminders(sql, req, user);
    if (parts[0] === "reminders" && parts.length === 3 && isUuid(parts[1]) && parts[2] === "progress" && m === "POST") {
      return await routeProgress(sql, req, user, parts[1]);
    }
    if (parts[0] === "reminders" && parts.length === 2 && isUuid(parts[1])) {
      if (m === "PATCH") return await routeUpdateReminder(sql, req, user, parts[1]);
      if (m === "DELETE") return await routeDeleteReminder(sql, user, parts[1]);
    }
    if (parts[0] === "categories") {
      if (parts.length === 1 && m === "POST") return await routeCategory(sql, req, user, null);
      if (parts.length === 2 && isUuid(parts[1]) && ["PATCH", "DELETE"].includes(m)) {
        return await routeCategory(sql, req, user, parts[1]);
      }
    }
    if (path === "/organize" && m === "POST") return await routeOrganize(sql, user);
    if (path === "/usage" && m === "GET") return await routeUsage(sql, user);
    if (path === "/organize/apply" && m === "POST") return await routeOrganizeApply(sql, req, user);
    if (path === "/push/subscribe" && m === "POST") return await routeSubscribe(sql, req, user);
    if (path === "/push/unsubscribe" && m === "POST") return await routeUnsubscribe(sql, req, user);
    if (path === "/push/test" && m === "POST") return await routePushTest(sql, user);
    if (path === "/settings" && m === "PUT") return await routeSettings(sql, req, user);
    if (path === "/share-code" && (m === "POST" || m === "DELETE")) return await routeShareCode(sql, req, user);
    if (parts[0] === "telegram" && parts.length === 2) return await routeTelegram(sql, req, user, parts[1]);
    if (path === "/call/test" && m === "POST") return await routeCallTest(sql, user);
    if (path === "/call/status" && m === "GET") return json({ calls: await callUsage(sql, user.id) });
    if (path === "/partner/invite" && (m === "POST" || m === "DELETE")) return await routeInvite(sql, req, user);
    if (path === "/partner" && m === "DELETE") return await routeUnlink(sql, user);
    if (path === "/transcribe" && m === "POST") return await routeTranscribe(req);
    throw new HttpError(404, "not_found");
  } catch (e) {
    const { status, body } = errorInfo(e);
    return json(body, status);
  }
}
