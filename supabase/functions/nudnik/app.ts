// HTTP API for נודניק. One edge function, many routes:
//   GET  /config                 public: VAPID key + which features are on
//   POST /session                create/load the account for this device key
//   GET  /state                  categories + reminders + settings + the last morning/evening messages + the weekly summary
//   GET  /weekly                 the weekly summary as it stands now (no Claude, nothing sent or kept)
//   POST /parse                  Claude: note or pasted chat -> proposed reminders (not saved)
//   POST /reminders              save reminders (creates categories as needed)
//   PATCH/DELETE /reminders/:id  edit, complete, snooze, skip, delete; tick one item of its list (`check`);
//                                `real_time`: "תקוע?" → a time to keep (starts the count of put-offs over);
//                                DELETE ?following=1: a repeating one from this time on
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
//   POST/DELETE /partner/invite  נודניק לשניים: make or cancel an invitation code for a partner
//   POST /partner/join           accept an invitation (makes the account when this device has none)
//   DELETE /partner              unlink: every shared reminder goes back to whoever made it
//   POST /place                  iPhone Shortcuts automation: arrived at / left a place (fires waiting reminders)
//   POST /keychain               no-op target of the "save the personal code" form (iCloud Keychain)
//   POST /reminders/:id/steps    "תקוע?": Claude breaks a reminder put off again and again into small steps;
//                                {plan: true} ("לפרק לצעדים"): a big goal into steps, each with its time
//   GET  /search?q=              every reminder whose title, notes or list has the words, done ones too (no Claude)
//   POST /ask                    a question about the reminders ("מה יש לי מחר?"): an answer, and changes to confirm
//   POST /plan/undo              "סידור בוקר": everything this morning's plan moved goes back to where it was
//   PUT/DELETE /intake/calendar  connect a calendar's iCal link (and how early its notes come), or disconnect it
//   POST /intake/calendar/sync   read the calendar now
//   POST /intake/mail/code       a new code for the Gmail script; PUT/DELETE /intake/mail: which mail, or disconnect
//   POST /intake/mail            the Gmail script: emails the user starred or labelled נודניק become notes (Claude)
//   POST /intake/sync            cron: read the calendars that are due (each event of the next two weeks is a note)
import { unzipSync } from "npm:fflate@0.8.2";
import { db, sameSecret, type Sql } from "./db.ts";
import {
  AiError, aiConfigured, ALL_NEEDS, type Assignee, CHAT_EFFORT, CHAT_THINKING, COLORS, type CommandAction, costUsd, type ExistingReminder,
  type ImageType, isAssignee, isEffort, isLead, type Lead, leadLocal, leadsThatFit,
  looksLikeCommand, type Meter, MODEL, NAG_CHOICES, noteForModel, type NowInfo, ORGANIZE_EFFORT, organize, PARSE_EFFORT,
  type ParsedReminder, parseNote, PARSE_THINKING, type PartnerNames, type OrganizePlan, type Place, PLACES, priceCard,
  PROGRESS_EFFORT, readCommands, readProgress, remindersMentioned, type SharedImage, breakSteps, askNudnik, type AskReminder,
  STEPS_EFFORT, ASK_EFFORT, planSteps, PLAN_EFFORT,
} from "./ai.ts";
import { type HeadsUpItem, planHeadsUps } from "./headsup.ts";
import { type PlanItem, planDay, planLine } from "./dayplan.ts";
import { type WeekDone, type WeekOpen, weeklyMessage, weeklySummary } from "./weekly.ts";
import { hebrewDateText, holidayLines, restWindowEnd, SHABBAT_CITIES } from "./calendar.ts";
import { asRepeat, latestDue, makeRepeat, nextAfter, nextFromDone, nextLocal, type Repeat } from "./repeat.ts";
import { isAllowedPushEndpoint, type PushPayload, pushToUser, resetPushCache, vapidPublicKey } from "./push.ts";
import { shrinkImage } from "./image.ts";
import {
  CalendarError, calendarUrl, CREATE_DAYS, DEFAULT_LEAD, eventDue, eventNotes, fetchCalendar, gmailId, gmailLink, isCalLead,
  isMailWhich, MAIL_WHICH, mailText, maskedUrl, readCalendar, SEEN_DAYS, senderName, type CalEvent, type MailWhich,
} from "./intake.ts";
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
  nag_every_min: number; // how often to nag again when nag_auto is off
  nag_auto: boolean; // on: by each reminder's priority (PRIORITY_NAG)
  quiet: { enabled: boolean; from: string; to: string };
  summary: { enabled: boolean; at: string };
  wrap: { enabled: boolean; at: string }; // evening wrap-up: what's left of today
  weekly: { enabled: boolean; at: string }; // Friday: what was done, what keeps being put off, what to clear
  shabbat: { enabled: boolean; city: string }; // hold notifications from candle lighting to havdalah
  heads_up: { enabled: boolean }; // early heads-ups (rules in headsup.ts)
  plan: { enabled: boolean; undated: boolean }; // the morning plan (dayplan.ts): leftovers move to today; undated: a few notes with no date too
  voice: string; // how the nags sound (VOICES): classic, gentle, friend, savta, coach
}

const DEFAULT_SETTINGS: Settings = {
  nag_every_min: 10,
  nag_auto: true,
  quiet: { enabled: true, from: "22:30", to: "07:30" },
  summary: { enabled: true, at: "08:00" },
  wrap: { enabled: true, at: "21:00" },
  weekly: { enabled: true, at: "10:00" },
  shabbat: { enabled: false, city: "jerusalem" },
  heads_up: { enabled: true },
  plan: { enabled: true, undated: true },
  voice: "classic",
};

function mergeSettings(raw: unknown): Settings {
  const s = (raw && typeof raw === "object" ? raw : {}) as Record<string, any>;
  return {
    nag_every_min: NAG_CHOICES.includes(s.nag_every_min) ? s.nag_every_min : DEFAULT_SETTINGS.nag_every_min,
    nag_auto: typeof s.nag_auto === "boolean" ? s.nag_auto : DEFAULT_SETTINGS.nag_auto,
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
    weekly: {
      enabled: typeof s.weekly?.enabled === "boolean" ? s.weekly.enabled : DEFAULT_SETTINGS.weekly.enabled,
      at: isHm(s.weekly?.at) ? s.weekly.at : DEFAULT_SETTINGS.weekly.at,
    },
    shabbat: {
      enabled: typeof s.shabbat?.enabled === "boolean" ? s.shabbat.enabled : DEFAULT_SETTINGS.shabbat.enabled,
      city: s.shabbat?.city in SHABBAT_CITIES ? s.shabbat.city : DEFAULT_SETTINGS.shabbat.city,
    },
    heads_up: {
      enabled: typeof s.heads_up?.enabled === "boolean" ? s.heads_up.enabled : DEFAULT_SETTINGS.heads_up.enabled,
    },
    plan: {
      enabled: typeof s.plan?.enabled === "boolean" ? s.plan.enabled : DEFAULT_SETTINGS.plan.enabled,
      undated: typeof s.plan?.undated === "boolean" ? s.plan.undated : DEFAULT_SETTINGS.plan.undated,
    },
    voice: typeof s.voice === "string" && Object.hasOwn(VOICES, s.voice) ? s.voice : DEFAULT_SETTINGS.voice,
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

/**
 * How often an unanswered reminder nags again, by how much it matters (Claude judges it
 * when it reads the note): an important one every 10 minutes, an everyday one every hour,
 * a nice-to-have every two hours. A frequency the user said ("תציק לי כל 5 דקות") wins.
 */
export const PRIORITY_NAG: Record<string, number> = { high: 10, normal: 60, low: 120 };
export function defaultNag(settings: { nag_auto?: boolean; nag_every_min: number }, priority: unknown): number {
  if (settings.nag_auto === false) return settings.nag_every_min;
  return PRIORITY_NAG[String(priority)] ?? PRIORITY_NAG.normal;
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
      nag_every_min, nag_count, last_nagged_at, next_nag_at, done_at, source, created_at, updated_at,
      user_id = ${viewer} as mine,
      case when together then 'both' when coalesce(assignee_id, user_id) = ${viewer} then 'me' else 'partner' end as who,
      case when done_by is null then null when done_by = ${viewer} then 'me' else 'partner' end as done_by,
      repeat, place, place_fired_at, heads_up_at, heads_up_lead, heads_up_note, heads_up_state, progress, progress_at, subtasks,
      postponed, source_link`;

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
const AI_KINDS = ["note", "chat", "command", "organize", "heads_up", "progress", "steps", "ask", "check"] as const;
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
 * "Every N days" (N ≥ 2) counts from when it's done unless told otherwise: "כל 29
 * ימים" done 3 days late comes back 29 days after that (tomer, Dec 7 2026). A rule
 * by the calendar's days ("every Sunday", "the 1st of the month") keeps them.
 */
function repeatFor(input: unknown, dueLocal: string | null, tz: string): { rule: Repeat; dueLocal: string } | null {
  const nowLocal = localDateTimeStr(new Date(), tz);
  let first = dueLocal ?? `${nowLocal.slice(0, 10)}T09:00`;
  if (!dueLocal && first <= nowLocal) first = `${addDays(nowLocal.slice(0, 10), 1)}T09:00`;
  if (input && typeof input === "object" && typeof (input as any).from_done !== "boolean") {
    const raw = input as Record<string, unknown>;
    input = { ...raw, from_done: raw.freq === "daily" && Number(raw.every ?? 1) >= 2 };
  }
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
  const [categories, reminders, share, pair, [place], daily, weekly, dayPlan, intake] = await Promise.all([
    userCategories(sql, user.id),
    sql`
      select ${REMINDER_COLS(sql, user.id)} from nudnik.reminders
      where ${VISIBLE_TO(sql, user.id)}
        and (done_at is null or done_at > now() - interval '14 days')
      order by due_at asc nulls last, created_at asc`,
    shareInfo(sql, user.id),
    pairInfo(sql, user),
    sql`select last_place_event from nudnik.users where id = ${user.id}`,
    dailyMessages(sql, user.id),
    lastWeekly(sql, user.id),
    todaysPlan(sql, user),
    intakeInfo(sql, user.id),
  ]);
  return json({
    categories,
    reminders,
    settings: user.settings,
    tz: user.tz,
    share,
    ...pair,
    place_event: place?.last_place_event ?? null,
    daily,
    weekly,
    day_plan: dayPlan,
    intake,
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

/**
 * What this morning's plan moved (dayplan.ts), for the note on home: each one's title, why
 * it moved (left from an earlier day, a series' own time, or no date) and from when to when.
 * Null when nothing moved today. `undone`: the user took it all back.
 */
async function todaysPlan(sql: Sql, user: User) {
  const today = localDateStr(new Date(), user.tz);
  const [p] = await sql`
    select day::text, moves, created_at, undone_at from nudnik.day_plans
    where user_id = ${user.id} and day = ${today}::date`;
  const moves = Array.isArray(p?.moves) ? p.moves : [];
  if (!moves.length) return null;
  return {
    day: p.day,
    at: new Date(p.created_at).toISOString(),
    undone: !!p.undone_at,
    moves: moves.map((m: any) => ({ id: m.id, title: m.title, kind: m.kind, from: m.from ?? null, to: m.to })),
  };
}

/**
 * "ביטול" on the morning plan: everything it moved today goes back to where it was, with
 * its notifications as they were. One that was changed since (done, or its time moved by
 * hand) stays as it is now. Once a day: the plan doesn't run again after an undo.
 */
async function routePlanUndo(sql: Sql, user: User) {
  const today = localDateStr(new Date(), user.tz);
  const now = new Date();
  const [p] = await sql`
    update nudnik.day_plans set undone_at = ${now}
    where user_id = ${user.id} and day = ${today}::date and undone_at is null
    returning moves`;
  if (!p) throw new HttpError(404, "no_plan");
  const back: any[] = [];
  for (const m of (Array.isArray(p.moves) ? p.moves : []) as any[]) {
    const was = m.was ?? {};
    // A nag that was already due before the plan comes at the next regular time, not this minute.
    const [r] = await sql`
      update nudnik.reminders set
        due_at = ${m.from ? new Date(m.from) : null},
        next_nag_at = case
          when ${was.next_nag_at ?? null}::timestamptz is null then null
          when ${was.next_nag_at ?? null}::timestamptz > ${now} then ${was.next_nag_at ?? null}::timestamptz
          else ${now}::timestamptz + make_interval(mins => greatest(nag_every_min, 10)) end,
        nag_count = ${Number.isInteger(was.nag_count) ? was.nag_count : 0},
        last_nagged_at = ${was.last_nagged_at ? new Date(was.last_nagged_at) : null},
        heads_up_state = ${was.heads_up_state ?? null},
        heads_up_at = ${was.heads_up_at ? new Date(was.heads_up_at) : null},
        postponed = ${Number.isInteger(was.postponed) ? was.postponed : sql`postponed`},
        updated_at = now()
      where id = ${m.id} and ${TO_DO_BY(sql, user.id)} and done_at is null and due_at = ${new Date(m.to)}
      returning ${REMINDER_COLS(sql, user.id)}`;
    if (r) back.push(r);
  }
  return json({ reminders: back, kept: (p.moves?.length ?? 0) - back.length, day_plan: await todaysPlan(sql, user) });
}

/**
 * The last weekly summary, for the note on home over the weekend: from Friday until the
 * week starts again (the app shows it on the day it came and the day after).
 */
async function lastWeekly(sql: Sql, userId: string) {
  const [r] = await sql`
    select week_of::text, title, body, url, data, sent_at from nudnik.weekly_summaries
    where user_id = ${userId} and sent_at > now() - interval '4 days'
    order by week_of desc limit 1`;
  return r
    ? { week_of: r.week_of, title: r.title, body: r.body, url: r.url, data: r.data, sent_at: new Date(r.sent_at).toISOString() }
    : null;
}

/** The weekly summary as it stands right now, for "לראות עכשיו" in Settings. Nothing is sent or kept. */
async function routeWeekly(sql: Sql, user: User) {
  const summary = await weeklyFor(sql, user.id, new Date());
  const msg = weeklyMessage(summary);
  return json({ data: summary, title: msg?.title ?? "🗓️ סיכום השבוע", body: msg?.body ?? "", url: msg?.url ?? "./" });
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
        const [gone]: any[] = await sql`
          delete from nudnik.reminders where id = ${a.reminder_id} and user_id = ${user.id} returning id, title`;
        if (gone) lines.push(`🗑 נמחק: ${a.title}`);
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
      const priority = ["low", "normal", "high"].includes(r.priority) ? r.priority : "normal";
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
        priority,
        // null: none was said, and the frequency comes from the priority (or the user's fixed one) when saved
        nag_every_min: r.nag_every_min === null || r.nag_every_min === undefined
          ? null
          : nagChoice(r.nag_every_min, defaultNag(user.settings, priority)),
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
      const priority = ["low", "normal", "high"].includes(it.priority) ? it.priority : "normal";
      const row = {
        user_id: user.id,
        category_id: categoryId,
        title,
        notes: str(it.notes, 2000),
        due_at: due,
        priority,
        nag_every_min: nagChoice(it.nag_every_min, defaultNag(user.settings, priority)),
        nag_lines: nagLines,
        subtasks: tx.json((cleanSubtasks(it.subtasks) ?? []) as any),
        next_nag_at: doneAt ? null : due,
        done_at: doneAt,
        source: ["voice", "share", "calendar", "mail"].includes(it.source) ? it.source : "text",
        source_link: typeof it.source_link === "string" && /^https:\/\/\S+$/.test(it.source_link) ? str(it.source_link, 500) : null,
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

/** Edit, complete, undo, snooze, skip, hand over or move one reminder. */
/**
 * `putOff`: a later time counts as putting it off ("תקוע?" from the third time). Not
 * when the time came from a progress update or from breaking it into steps.
 */
async function updateReminder(sql: Sql, user: User, id: string, b: Record<string, any>, { putOff = true } = {}) {
  b = { ...b };
  let movedLater = false; // moved later: put off once more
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
  // A new priority brings its own frequency, unless the user picked one for this reminder
  // (it no longer matches what the old priority would have given).
  else if (set.priority && set.priority !== cur.priority && user.settings.nag_auto !== false &&
    cur.nag_every_min === PRIORITY_NAG[cur.priority]) {
    set.nag_every_min = PRIORITY_NAG[set.priority as string];
  }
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
  if (list) {
    set.subtasks = sql.json(list as any);
    // After "תקוע?", the notifications say which step is next: that moves on with the ticks.
    if (typeof cur.progress === "string" && cur.progress.startsWith(NEXT_STEP)) {
      const next = list.find((x) => !x.done);
      set.progress = next ? `${NEXT_STEP}${next.text}`.slice(0, 200) : null;
    }
  }

  // An undo ("ביטול" after breaking it into steps) puts back what was there: its list, its
  // time and where it stood. Moving its time back is not putting it off.
  if (b.restore === true) {
    putOff = false;
    if (b.progress === null || typeof b.progress === "string") set.progress = str(b.progress, 200);
  }

  const now = new Date();
  const curRepeat = asRepeat(cur.repeat);
  // A planned list ("לפרק לצעדים"): the note comes up at its next step's time, when that is
  // still ahead. Not when this edit sets the time itself or closes it, nor on a note that
  // repeats or waits for a place (their steps have no times).
  if (list && !cur.done_at && !curRepeat && !cur.place && [b.due_at, b.snooze_min, b.snooze_until, b.repeat, b.place, b.done, b.skip, b.unskip]
    .every((x) => x === undefined)) {
    const at = list.find((x) => !x.done)?.at;
    const when = at ? new Date(at) : null;
    if (when && when > now && (!cur.due_at || when.getTime() !== new Date(cur.due_at).getTime())) {
      Object.assign(set, { due_at: when, next_nag_at: when, nag_count: 0, last_nagged_at: null });
    }
  }
  if (b.due_at !== undefined) {
    const due = isoOrNull(b.due_at, "due_at");
    if (due && cur.due_at && due > new Date(cur.due_at)) movedLater = true;
    set.due_at = due;
    set.next_nag_at = due;
    set.nag_count = 0;
    set.last_nagged_at = null;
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
          Object.assign(set, { due_at: due, next_nag_at: due, nag_count: 0, last_nagged_at: null, place: null });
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
  // Skip this time ("לדלג", or deleting only this time of a series): a repeating reminder
  // jumps to its next time without being marked done. Its list starts over, all unticked,
  // as for the next time of one marked done: this time's ticks are not the next one's.
  // One counted from when it's done counts from today (or from its own day, if that's still ahead).
  if (b.skip === true && curRepeat && cur.due_at && !cur.done_at) {
    let dueLocal: string;
    if (curRepeat.from_done) {
      const today = localOf(now, user.tz).slice(0, 10), own = localOf(cur.due_at, user.tz).slice(0, 10);
      dueLocal = nextFromDone(curRepeat, own > today ? own : today);
    } else dueLocal = nextAfterNow(curRepeat, localOf(cur.due_at, user.tz), user.tz);
    const due = zonedToUtc(dueLocal, user.tz);
    Object.assign(set, { due_at: due, next_nag_at: due, nag_count: 0, last_nagged_at: null });
    if (!list && cleanSubtasks(cur.subtasks)?.some((x) => x.done)) set.subtasks = sql.json(freshSubtasks(cur.subtasks) as any);
  }
  // Undo of a skip: back to that time, with the series' rule as it is (a time moved by
  // hand would carry the series along). The list comes back with `subtasks`.
  if (b.unskip !== undefined && curRepeat && !cur.done_at && b.due_at === undefined && b.skip === undefined) {
    const due = isoOrNull(b.unskip, "unskip");
    if (due) {
      Object.assign(set, {
        due_at: due, next_nag_at: due > now ? due : new Date(now.getTime() + 60_000), nag_count: 0, last_nagged_at: null,
      });
    }
  }
  // "תקוע?" → "לקבוע שעה אמיתית": a time picked by hand after putting it off again and again,
  // one to keep. It is this time's time, earlier or later than the last one (a repeating
  // reminder keeps its series' days and hour), its notifications start over from it, and
  // the count of times it was put off starts over too: picking it is not putting it off.
  let realTime = false;
  if (b.real_time !== undefined && !cur.done_at && b.due_at === undefined && b.skip !== true) {
    const at = isoOrNull(b.real_time, "real_time");
    if (at) {
      Object.assign(set, {
        due_at: at, next_nag_at: at, nag_count: 0, last_nagged_at: null, place: null, place_fired_at: null, postponed: 0,
      });
      realTime = true;
    }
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
    set.done_by = user.id;
    // A repeating reminder: the next one is made now, and kept on this row so an undo can take it back.
    // Counted from when it's done: from today, however late (or early) it was done.
    if (curRepeat && cur.due_at) {
      const dueLocal = curRepeat.from_done
        ? nextFromDone(curRepeat, localOf(now, user.tz).slice(0, 10))
        : nextAfterNow(curRepeat, localOf(cur.due_at, user.tz), user.tz);
      // its day moves with it ("כל שבוע מהביצוע" done on a Thursday is on Thursdays now)
      const nextRule = curRepeat.from_done ? makeRepeat(curRepeat, dueLocal) ?? curRepeat : curRepeat;
      const due = zonedToUtc(dueLocal, user.tz);
      const [next] = await sql`
        insert into nudnik.reminders ${sql({
          user_id: cur.user_id, assignee_id: cur.assignee_id, together: cur.together, category_id: cur.category_id, title: cur.title, notes: cur.notes, due_at: due,
          priority: cur.priority, nag_every_min: cur.nag_every_min, nag_lines: cur.nag_lines, next_nag_at: due,
          subtasks: sql.json(freshSubtasks(cur.subtasks) as any), // the list starts over, all unticked
          source: cur.source, raw_text: cur.raw_text, repeat: sql.json(nextRule as any),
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
      // "Later" puts the reminder off to that time: it leaves the fridge, shows on its new
      // day, and its notifications start over from there. Not its heads-up, which already
      // came or still comes before. A repeating one moves just this time: the series keeps
      // its days and hour. A nag asked for before its time only comes early.
      const due = (set.due_at !== undefined ? set.due_at : cur.due_at) as Date | null;
      if (!due || until > new Date(due)) {
        Object.assign(set, { due_at: until, nag_count: 0, last_nagged_at: null });
        movedLater = true;
      }
    }
  }
  if (movedLater && putOff && !realTime && !cur.done_at && set.done_at === undefined) set.postponed = (cur.postponed ?? 0) + 1;
  // Handing it over (or back): the new doer starts from the first notification.
  let handedTo: string | null = null;
  if (isAssignee(b.who)) {
    const next = reassign(cur, user, b.who);
    if (next.assignee_id !== cur.assignee_id || next.together !== cur.together) {
      Object.assign(set, next);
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

// ---------------------------------------------------------------- progress updates
//
// Tapping a reminder's notification opens "מה התקדם?" in the app (iPhone shows no
// buttons or reply field on a web app's notification). Claude reads the update: done,
// or where it stands (shown on the next notifications) and when to remind next.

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
  const res = await updateReminder(sql, user, id, patch, { putOff: false });
  const r = res.reminder;
  const at = out.done ? null : (r.next_nag_at ?? r.due_at) as Date | null;
  return { ...res, done: out.done, status: out.status, next_at: at, kept: Boolean(!out.done && !next), ai };
}

// ---------------------------------------------------------------- "תקוע?"
//
// A reminder put off STUCK_AFTER times or more (״אחר כך״, or its time moved later)
// asks what to do with it: "לוותר, לפרק או לקבוע שעה אמיתית?" (its notifications ask
// too, and a tap opens the question in the app). Giving up deletes it; a real time
// (`real_time` in updateReminder) starts the count over. Breaking it down: one tap, and
// only then, Claude breaks it into small steps for its list; the notifications say which
// step is next, and the first one comes up in half an hour. That starts the count over too.

export const STUCK_AFTER = 3;
export const STUCK_QUESTION = "לוותר, לפרק או לקבוע שעה אמיתית?";
/** Put off STUCK_AFTER times or more, and not done yet. */
export const isStuck = (r: { postponed?: number | null; done_at?: unknown }) =>
  !r.done_at && (r.postponed ?? 0) >= STUCK_AFTER;
const NEXT_STEP = "הצעד הבא: ";

async function routeSteps(sql: Sql, req: Request, user: User, id: string) {
  const b = await body(req);
  const [cur]: any[] = await sql`
    select id, title, notes, progress, subtasks, repeat, due_at, done_at, place, postponed from nudnik.reminders
    where id = ${id} and ${VISIBLE_TO(sql, user.id)}`;
  if (!cur) throw new HttpError(404, "not_found");
  if (cur.done_at) throw new HttpError(409, "already_done", "הפתק הזה כבר סומן בוצע.");
  if (!aiConfigured()) throw new AiError("ai_unavailable");
  const items = cleanSubtasks(cur.subtasks) ?? [];
  await countAiCall(sql, user);
  if (b.plan === true) return json(await planReminder(sql, user, cur, items));
  const { steps } = await breakSteps({
    title: cur.title,
    notes: cur.notes,
    progress: cur.progress && !cur.progress.startsWith(NEXT_STEP) ? cur.progress : null,
    open_items: items.filter((x) => !x.done).map((x) => x.text),
    postponed: cur.postponed ?? 0,
  }, { meter: meter(sql, user.id, "steps") });
  // The steps take the place of the first open item (the one it is stuck on), or make the list.
  const at = items.findIndex((x) => !x.done);
  const list = at < 0 ? [...items, ...steps] : [...items.slice(0, at), ...steps, ...items.slice(at + 1)];
  // The first step comes up soon: in half an hour, or when the quiet hours end.
  const now = new Date();
  const q = user.settings.quiet;
  const soon = new Date(now.getTime() + 30 * 60_000);
  const first = (q.enabled && quietWindowEnd(soon, user.tz, q.from, q.to)) || soon;
  const due = cur.due_at ? new Date(cur.due_at) : null;
  const patch: Record<string, unknown> = { subtasks: list };
  if (!cur.place && (!due || due > first)) {
    if (asRepeat(cur.repeat)) patch.snooze_until = first.toISOString(); // the series keeps its days
    else patch.due_at = first.toISOString();
  }
  // Marked first, so the list's "הצעד הבא" line follows the ticks from here on (updateReminder).
  await sql`
    update nudnik.reminders set progress = ${NEXT_STEP}, progress_at = ${now}, postponed = 0
    where id = ${id}`;
  const res = await updateReminder(sql, user, id, patch, { putOff: false });
  return json({ ...res, steps, next_at: res.reminder.next_nag_at ?? res.reminder.due_at });
}

// ---------------------------------------------------------------- "לפרק לצעדים"
//
// A big goal ("לסדר את הדירה", "לארגן יום הולדת") becomes steps in its list, each with
// the time to do it (the item's `at`). The note comes up at its next step's time: now
// at the first one, and with every tick at the one after it (updateReminder). Every step
// is before the note's own time, so planning only moves it earlier. A repeating note,
// or one that waits for a place, gets steps without times and keeps its own.

async function planReminder(sql: Sql, user: User, cur: any, items: Subtask[]) {
  const now = new Date();
  const q = user.settings.quiet;
  const timed = !asRepeat(cur.repeat) && !cur.place;
  const { steps } = await planSteps({
    title: cur.title,
    notes: cur.notes,
    progress: cur.progress && !cur.progress.startsWith(NEXT_STEP) ? cur.progress : null,
    open_items: items.filter((x) => !x.done).map((x) => x.text),
    due_local: cur.due_at && new Date(cur.due_at) > now ? localOf(cur.due_at, user.tz) : null,
    timed,
  }, nowInfo(user.tz, now), { quiet: q.enabled ? { from: q.from, to: q.to } : null, meter: meter(sql, user.id, "steps") });
  const made: Subtask[] = steps.map((s) => ({
    id: newSubtaskId(), text: s.text, done: false,
    ...(timed && s.at_local ? { at: zonedToUtc(s.at_local, user.tz).toISOString() } : {}),
  }));
  // Like "תקוע?": the steps take the place of the first open item, or make the list.
  const at = items.findIndex((x) => !x.done);
  const list = at < 0 ? [...items, ...made] : [...items.slice(0, at), ...made, ...items.slice(at + 1)];
  // Marked first, so the notifications say which step is next, and that follows the ticks.
  await sql`
    update nudnik.reminders set progress = ${NEXT_STEP}, progress_at = ${now}, postponed = 0
    where id = ${cur.id}`;
  // The list carries the times: updateReminder moves the note to the first step's.
  const res = await updateReminder(sql, user, cur.id, { subtasks: list }, { putOff: false });
  return {
    ...res,
    steps: made.map((x) => x.text),
    plan: made.map((x) => ({ text: x.text, at: x.at ?? null })),
    next_at: res.reminder.next_nag_at ?? res.reminder.due_at,
  };
}

// ---------------------------------------------------------------- search and questions

/**
 * Words of a search, as the search matches them: each must appear (in the title, notes or list).
 * As on the phone (searchLocal in app.js), a longer word that starts with a one-letter prefix
 * is looked for without it, so "בארנונה" finds "ארנונה".
 */
const SEARCH_PREFIXES = "והבלמשכ";
function searchWords(q: string): string[] {
  return [...new Set(q.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])].filter((w) => w.length >= 2).slice(0, 6)
    .map((w) => (w.length > 3 && SEARCH_PREFIXES.includes(w[0]) ? w.slice(1) : w));
}

/** Every reminder with all the words, done ones too (the app has only the last two weeks of those). */
async function routeSearch(sql: Sql, req: Request, user: User) {
  const words = searchWords(new URL(req.url).searchParams.get("q") ?? "");
  if (!words.length) return json({ reminders: [] });
  const like = (w: string) => `%${w.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  // The list's words only: not its ids, keys or ticks ("text", "done", "false").
  const items = sql`jsonb_path_query_array(subtasks, '$[*].text')::text`;
  const all = words.map((w) => sql`(title ilike ${like(w)} or coalesce(notes, '') ilike ${like(w)} or ${items} ilike ${like(w)})`);
  const where = all.reduce((a, b) => sql`${a} and ${b}`);
  const reminders = await sql`
    select ${REMINDER_COLS(sql, user.id)} from nudnik.reminders
    where ${VISIBLE_TO(sql, user.id)} and ${where}
    order by done_at is not null, coalesce(done_at, due_at, created_at) desc
    limit 60`;
  return json({ reminders });
}

const ASK_OPEN = 100;
const ASK_DONE = 120;

/**
 * "מה יש לי מחר?", "מתי שילמתי ארנונה?", "תזיז את כל מה שבשישי לראשון": one call to Claude with
 * the reminders, open and done. Changes come back as suggestions; the app asks before it makes them.
 */
async function routeAsk(sql: Sql, req: Request, user: User) {
  const b = await body(req);
  const question = str(b.text, 500);
  if (!question) throw new HttpError(400, "bad_request", "text is required");
  if (!aiConfigured()) throw new AiError("ai_unavailable");
  const cols = sql`id, title, due_at, done_at, repeat, progress, place`;
  const [open, done] = await Promise.all([
    sql`select ${cols} from nudnik.reminders where ${VISIBLE_TO(sql, user.id)} and done_at is null
        order by due_at asc nulls last, created_at desc limit ${ASK_OPEN}`,
    sql`select ${cols} from nudnik.reminders where ${VISIBLE_TO(sql, user.id)} and done_at is not null
        order by done_at desc limit ${ASK_DONE}`,
  ]);
  const shape = (r: any): AskReminder => ({
    id: r.id,
    title: r.title,
    due_local: r.due_at ? localOf(r.due_at, user.tz) : null,
    done_local: r.done_at ? localOf(r.done_at, user.tz) : null,
    repeat: asRepeat(r.repeat)?.label ?? null,
    progress: r.progress ?? null,
    place: r.place ?? null,
  });
  await countAiCall(sql, user);
  const out = await askNudnik(question, nowInfo(user.tz), open.map(shape), done.map(shape), { meter: meter(sql, user.id, "ask") });
  const ids = [...new Set([...out.refs, ...out.actions.map((a) => a.reminder_id)])];
  const reminders = ids.length
    ? await sql`select ${REMINDER_COLS(sql, user.id)} from nudnik.reminders where id in ${sql(ids)} and ${VISIBLE_TO(sql, user.id)}`
    : [];
  const byId = new Map(reminders.map((r: any) => [r.id, r]));
  return json({
    answer: out.answer,
    reminders: out.refs.map((id) => byId.get(id)).filter(Boolean),
    actions: out.actions.filter((a) => byId.has(a.reminder_id)).map((a) => ({
      reminder_id: a.reminder_id,
      action: a.action,
      title: byId.get(a.reminder_id).title,
      due_at: a.due_local ? zonedToUtc(a.due_local, user.tz).toISOString() : null,
    })),
  });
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

/**
 * Deletes a reminder. `?following=1` on one time of a repeating reminder deletes the
 * series from there on: this time and every time after it (the times marked done after
 * it, and the one still open), but not the times before it. An open time is already the
 * last of its series, so for it the two are the same. Only this time of an open one is
 * a skip (PATCH `skip`), not a delete. The deleted rows come back for an undo: `deleted`
 * (the one asked for) and `following` (the rest, in order).
 */
async function routeDeleteReminder(sql: Sql, req: Request, user: User, id: string) {
  const following = ["1", "true"].includes(new URL(req.url).searchParams.get("following") ?? "");
  const rows: any[] = await sql`
    with recursive series as (
      select id, series_next, 0 as n from nudnik.reminders where id = ${id} and user_id = ${user.id}
      union all
      select r.id, r.series_next, s.n + 1 from series s join nudnik.reminders r on r.id = s.series_next
      where r.user_id = ${user.id} and s.n < ${following ? 1000 : 0}
    )
    delete from nudnik.reminders r using series s where r.id = s.id
    returning s.n, r.series_next, r.id, r.category_id, r.title, r.notes, r.due_at, r.priority, r.nag_every_min, r.nag_lines,
      r.done_at, r.source, r.repeat, r.place, r.subtasks,
      case when r.together then 'both' when r.assignee_id is null then 'me' else 'partner' end as who`;
  if (!rows.length) {
    // A reminder from the partner can be handed back, not deleted.
    const [theirs] = await sql`select 1 from nudnik.reminders where id = ${id} and assignee_id = ${user.id}`;
    throw new HttpError(theirs ? 403 : 404, theirs ? "not_owner" : "not_found");
  }
  rows.sort((a, b) => a.n - b.n);
  // Only this time, done, out of the middle of a series: the time before it now leads to
  // the one after it, so the series still holds together.
  if (!following && rows[0].series_next) {
    await sql`
      update nudnik.reminders set series_next = ${rows[0].series_next}
      where series_next = ${id} and user_id = ${user.id}`;
  }
  const [r, ...rest] = rows.map(({ n: _, series_next: __, ...x }) => x);
  return json({ deleted: r, following: following ? rest : undefined });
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
    weekly: { ...user.settings.weekly, ...(incoming.weekly ?? {}) },
    shabbat: { ...user.settings.shabbat, ...(incoming.shabbat ?? {}) },
    heads_up: { ...user.settings.heads_up, ...(incoming.heads_up ?? {}) },
    plan: { ...user.settings.plan, ...(incoming.plan ?? {}) },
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
  await insertReminders(sql, user, items.map((it) => ({ ...it, source: "share", raw_text: rawText })));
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
    set due_at = now(), next_nag_at = now(), nag_count = 0, last_nagged_at = null,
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

// ---------------------------------------------------------------- notes that come in by themselves (intake.ts)
//
// A calendar's iCal link, read here every 10 minutes: each event of the next two weeks
// is a note ("מהיומן"), and the note follows its event. Gmail: the user's own Apps Script
// posts the mail they star or label נודניק, and Claude reads each email like a shared note.

const CAL_EVERY_MIN = 10; // how often a calendar is read
const CAL_RETRY_MIN = 30; // after it couldn't be read
const MAIL_PATH = "הגדרות ← מייל ויומן";
const DAY_MS = 86_400_000;

/** The link as the server reads it. Local tests may use a local server (NUDNIK_ALLOW_ANY_CALENDAR=1). */
function calendarLink(input: unknown): string | null {
  if (
    Deno.env.get("NUDNIK_ALLOW_ANY_CALENDAR") === "1" && typeof input === "string" &&
    /^http:\/\/(127\.0\.0\.1|localhost):\d+\//.test(input.trim())
  ) return input.trim();
  return calendarUrl(input);
}

const calLead = (settings: any) => isCalLead(settings?.lead) ? Number(settings.lead) : DEFAULT_LEAD;
const mailWhich = (settings: any): MailWhich => isMailWhich(settings?.which) ? settings.which : "starred";

/** What Settings shows: where each source is connected, how it went last, and how many notes it made. */
async function intakeInfo(sql: Sql, userId: string) {
  const [sources, [counts]] = await Promise.all([
    sql`
      select kind, url, settings, name, status, last_sync_at, last_ok_at, created_at
      from nudnik.intake_sources where user_id = ${userId}`,
    sql`
      select
        count(*) filter (where kind = 'calendar' and starts_at > now())::int as upcoming,
        count(*) filter (where kind = 'mail')::int as mails
      from nudnik.intake_items where user_id = ${userId} and reminder_id is not null`,
  ]);
  const cal = sources.find((x: any) => x.kind === "calendar");
  const mail = sources.find((x: any) => x.kind === "mail");
  return {
    calendar: cal
      ? {
        where: maskedUrl(cal.url ?? ""),
        name: cal.name,
        lead: calLead(cal.settings),
        status: cal.status,
        last_sync_at: cal.last_sync_at,
        last_ok_at: cal.last_ok_at,
        since: cal.created_at,
        upcoming: counts?.upcoming ?? 0,
      }
      : null,
    mail: mail
      ? {
        which: mailWhich(mail.settings),
        status: mail.status,
        last_seen_at: mail.last_sync_at, // the script's last call
        last_ok_at: mail.last_ok_at, // the last email it brought
        since: mail.created_at,
        count: counts?.mails ?? 0,
      }
      : null,
  };
}

/** PUT { url?, lead? }: connect (or replace) the calendar, or change how early its notes come. DELETE: disconnect. */
async function routeCalendar(sql: Sql, req: Request, user: User) {
  if (req.method === "DELETE") {
    // The notes it already made stay; nothing new comes in.
    await sql`delete from nudnik.intake_sources where user_id = ${user.id} and kind = 'calendar'`;
    return json({ intake: await intakeInfo(sql, user.id) });
  }
  const b = await body(req);
  const [cur] = await sql`select url, settings from nudnik.intake_sources where user_id = ${user.id} and kind = 'calendar'`;
  const settings = { ...(cur?.settings ?? {}) };
  if (b.lead !== undefined) {
    if (!isCalLead(b.lead)) throw new HttpError(400, "bad_request", "lead is one of 0, 10, 30, 60, 120");
    settings.lead = Number(b.lead);
  }
  let url: string | null = cur?.url ?? null;
  let text: string | undefined;
  if (b.url !== undefined) {
    url = calendarLink(b.url);
    if (!url) throw new HttpError(400, "calendar_bad_url", "This isn't a calendar link");
    try {
      text = await fetchCalendar(url); // a link that doesn't work is said now, not later
      readCalendar(text, new Date(), new Date(Date.now() + DAY_MS), user.tz);
    } catch (e) {
      if (e instanceof CalendarError) throw new HttpError(400, `calendar_${e.code}`, e.message);
      throw new HttpError(400, "calendar_not_calendar", e instanceof Error ? e.message : String(e));
    }
  }
  if (!url) throw new HttpError(400, "bad_request", "url is required");
  const row = { user_id: user.id, kind: "calendar", url, settings: sql.json(settings), next_sync_at: new Date() };
  await sql`
    insert into nudnik.intake_sources ${sql(row as any)}
    on conflict (user_id, kind) do update set url = excluded.url, settings = excluded.settings, next_sync_at = excluded.next_sync_at,
      status = case when nudnik.intake_sources.url is distinct from excluded.url then null else nudnik.intake_sources.status end`;
  const result = await syncCalendar(sql, user, { url, settings }, text);
  return json({ ...result, intake: await intakeInfo(sql, user.id) });
}

/** "לבדוק עכשיו": read the calendar now. */
async function routeCalendarSync(sql: Sql, user: User) {
  const [src] = await sql`select url, settings from nudnik.intake_sources where user_id = ${user.id} and kind = 'calendar'`;
  if (!src?.url) throw new HttpError(404, "not_connected");
  const result = await syncCalendar(sql, user, src as any);
  return json({ ...result, intake: await intakeInfo(sql, user.id) });
}

/** Cron: every calendar whose time came (a few at a time; the rest at the next run). */
async function syncDueCalendars(sql: Sql) {
  const due = await sql`
    update nudnik.intake_sources s set next_sync_at = now() + make_interval(mins => ${CAL_EVERY_MIN})
    where (s.user_id, s.kind) in (
      select user_id, kind from nudnik.intake_sources
      where kind = 'calendar' and url is not null and (next_sync_at is null or next_sync_at <= now())
      order by next_sync_at nulls first limit 5
      for update skip locked)
    returning s.user_id, s.url, s.settings`;
  const out = [];
  for (const src of due) {
    const [u] = await sql`select ${USER_COLS(sql)} from nudnik.users where id = ${src.user_id}`;
    if (!u) continue;
    const user = { ...(u as any), settings: mergeSettings(u.settings) } as User;
    out.push(await syncCalendar(sql, user, src as any));
  }
  return { synced: out.length, results: out };
}

interface CalendarSync {
  ok: boolean;
  error?: string;
  events?: number;
  created?: number;
  updated?: number;
  removed?: number;
  closed?: number;
}

/** Reads the calendar (or the text already fetched) and brings its notes up to date. Never throws. */
async function syncCalendar(sql: Sql, user: User, src: { url: string; settings: any }, text?: string): Promise<CalendarSync> {
  const now = new Date();
  try {
    text ??= await fetchCalendar(src.url);
    const { name, events } = readCalendar(text, now, new Date(now.getTime() + SEEN_DAYS * DAY_MS), user.tz);
    const counts = await applyCalendar(sql, user, events, calLead(src.settings), now);
    await sql`
      update nudnik.intake_sources
      set status = 'ok', name = ${name}, last_sync_at = now(), last_ok_at = now(),
          next_sync_at = now() + make_interval(mins => ${CAL_EVERY_MIN})
      where user_id = ${user.id} and kind = 'calendar'`;
    return { ok: true, events: events.length, ...counts };
  } catch (e) {
    const code = e instanceof CalendarError ? e.code : "unreadable";
    console.error("calendar: sync failed", user.id.slice(0, 8), code, e instanceof Error ? e.message : e);
    await sql`
      update nudnik.intake_sources
      set status = ${code}, last_sync_at = now(), next_sync_at = now() + make_interval(mins => ${CAL_RETRY_MIN})
      where user_id = ${user.id} and kind = 'calendar'`;
    return { ok: false, error: code };
  }
}

const sameMoment = (a: unknown, b: unknown) =>
  (a === null || a === undefined) ? (b === null || b === undefined) : b !== null && b !== undefined &&
    new Date(a as string).getTime() === new Date(b as string).getTime();

/**
 * The notes of the calendar's events: new events of the next two weeks get one, a moved,
 * renamed or cancelled event changes or removes its note (only what the user didn't change
 * by hand), and a timed event's note closes itself when the event is over.
 */
async function applyCalendar(sql: Sql, user: User, events: CalEvent[], lead: number, now: Date) {
  const tz = user.tz;
  const createUntil = new Date(now.getTime() + CREATE_DAYS * DAY_MS);
  const lastDay = addDays(localDateStr(now, tz), CREATE_DAYS);
  const items = await sql`
    select i.*, r.title as r_title, r.notes as r_notes, r.due_at as r_due, r.done_at as r_done
    from nudnik.intake_items i left join nudnik.reminders r on r.id = i.reminder_id
    where i.user_id = ${user.id} and i.kind = 'calendar'
      and (i.starts_at > ${new Date(now.getTime() - 2 * DAY_MS)} or i.ends_at > ${new Date(now.getTime() - 2 * DAY_MS)})`;
  const byKey = new Map<string, any>(items.map((i: any) => [i.ext_id, i]));
  const seen = new Set<string>();
  let created = 0, updated = 0, removed = 0, closed = 0;

  for (const ev of events) {
    const item = byKey.get(ev.key);
    const notes = eventNotes(ev, tz);
    if (!item) {
      if (ev.allDay ? ev.date! > lastDay : ev.start > createUntil) continue; // its note comes when it's two weeks away
      const due = eventDue(ev, lead, now, tz);
      if (!due) continue;
      // Claimed first, so two syncs at once don't make it twice.
      const [claim] = await sql`
        insert into nudnik.intake_items ${sql({
          user_id: user.id, kind: "calendar", ext_id: ev.key, starts_at: ev.start, ends_at: ev.end, all_day: ev.allDay,
          lead_min: lead, title: ev.title, notes, due_at: due,
        } as any)}
        on conflict do nothing returning ext_id`;
      if (!claim) continue;
      const [r] = await insertReminders(sql, user, [{
        title: ev.title, notes, due_at: due.toISOString(), priority: "normal", source: "calendar",
      }]);
      await sql`
        update nudnik.intake_items set reminder_id = ${r?.id ?? null}
        where user_id = ${user.id} and kind = 'calendar' and ext_id = ${ev.key}`;
      created++;
      continue;
    }
    seen.add(ev.key);
    const moved = !sameMoment(item.starts_at, ev.start) || item.all_day !== ev.allDay || item.lead_min !== lead;
    let due: Date | null = moved ? eventDue(ev, lead, now, tz) : null;
    if (item.reminder_id && !item.r_done) {
      const patch: Record<string, unknown> = {};
      // Only what the user didn't change: their own time, title or notes stay.
      if (due && sameMoment(item.r_due, item.due_at) && !sameMoment(due, item.due_at)) patch.due_at = due.toISOString();
      if (ev.title !== item.title && item.r_title === item.title) patch.title = ev.title;
      if (notes !== item.notes && (item.r_notes ?? null) === (item.notes ?? null)) patch.notes = notes;
      if (Object.keys(patch).length) {
        await updateReminder(sql, user, item.reminder_id, patch, { putOff: false });
        updated++;
      }
    }
    if (moved || ev.title !== item.title || notes !== item.notes || !sameMoment(item.ends_at, ev.end)) {
      if (!due) due = item.due_at;
      await sql`
        update nudnik.intake_items
        set starts_at = ${ev.start}, ends_at = ${ev.end}, all_day = ${ev.allDay}, lead_min = ${lead},
            title = ${ev.title}, notes = ${notes}, due_at = ${due}, updated_at = now()
        where user_id = ${user.id} and kind = 'calendar' and ext_id = ${ev.key}`;
    }
  }

  // Gone from the calendar (cancelled, deleted, or moved far away): its note goes too, if the
  // user didn't change it. Many at once from an empty calendar looks like a bad read: wait.
  const gone = items.filter((i: any) => !seen.has(i.ext_id) && new Date(i.starts_at) > now);
  if (gone.length && !(events.length === 0 && gone.length >= 3)) {
    for (const i of gone) {
      if (i.reminder_id && !i.r_done && i.r_title === i.title && sameMoment(i.r_due, i.due_at)) {
        const del = await sql`
          delete from nudnik.reminders where id = ${i.reminder_id} and user_id = ${user.id} and done_at is null returning id`;
        removed += del.length;
      }
      await sql`delete from nudnik.intake_items where user_id = ${user.id} and kind = 'calendar' and ext_id = ${i.ext_id}`;
    }
  }

  // Over: a timed event's note that is still open closes itself (unless the user moved it).
  for (const i of items) {
    if (i.all_day || !i.reminder_id || i.r_done || !i.ends_at || new Date(i.ends_at) > now) continue;
    if (!sameMoment(i.r_due, i.due_at)) continue;
    const done = await sql`
      update nudnik.reminders set done_at = ${new Date(i.ends_at)}, next_nag_at = null, updated_at = now()
      where id = ${i.reminder_id} and done_at is null returning id`;
    closed += done.length;
  }
  await sql`
    delete from nudnik.intake_items
    where user_id = ${user.id} and kind = 'calendar' and starts_at < ${new Date(now.getTime() - 30 * DAY_MS)}`;
  return { created, updated, removed, closed };
}

/** A new code for the Gmail script (shown once; the script made with an earlier one stops). */
async function routeMailCode(sql: Sql, user: User) {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  const code = "ndm-" + btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const row = { user_id: user.id, kind: "mail", token_hash: await sha256hex(code), settings: sql.json({ which: "starred" }) };
  await sql`
    insert into nudnik.intake_sources ${sql(row as any)}
    on conflict (user_id, kind) do update set token_hash = excluded.token_hash, status = null, last_sync_at = null`;
  return json({ code, intake: await intakeInfo(sql, user.id) }, 201);
}

/** PUT { which }: which mail the script takes. DELETE: the script stops working. */
async function routeMail(sql: Sql, req: Request, user: User) {
  if (req.method === "DELETE") {
    await sql`delete from nudnik.intake_sources where user_id = ${user.id} and kind = 'mail'`;
    return json({ intake: await intakeInfo(sql, user.id) });
  }
  const b = await body(req);
  if (!isMailWhich(b.which)) throw new HttpError(400, "bad_request", "which is starred or label");
  const done = await sql`
    update nudnik.intake_sources set settings = settings || ${sql.json({ which: b.which })}
    where user_id = ${user.id} and kind = 'mail' returning user_id`;
  if (!done.length) throw new HttpError(404, "not_connected");
  return json({ intake: await intakeInfo(sql, user.id) });
}

const MAX_MAILS = 3; // emails in one call from the script (each is a call to Claude)

/**
 * The Gmail script, every 5 minutes: { code, items: [{ id, thread, from, subject, date, body }] }.
 * Each new email is read by Claude and saved at once. The answer says which ones were taken
 * (the script labels those "נודניק/נקלט") and which mail to look for next time.
 */
async function routeMailIn(sql: Sql, req: Request) {
  const b = await body(req);
  const code = typeof b.code === "string" ? b.code.trim() : "";
  if (code.length < 20 || code.length > 200) {
    return json({ error: "no_code", message: `חסר קוד חיבור. יוצרים סקריפט חדש בנודניק: ${MAIL_PATH}.` }, 401);
  }
  const [src] = await sql`
    update nudnik.intake_sources set last_sync_at = now(), status = 'ok'
    where kind = 'mail' and token_hash = ${await sha256hex(code)}
    returning user_id, settings`;
  if (!src) return json({ error: "bad_code", message: `קוד החיבור לא תקף. יוצרים סקריפט חדש בנודניק: ${MAIL_PATH}.` }, 401);
  const [u] = await sql`update nudnik.users set last_seen_at = now() where id = ${src.user_id} returning ${USER_COLS(sql)}`;
  if (!u) return json({ error: "bad_code", message: "החשבון לא קיים יותר." }, 401);
  const user = { ...(u as any), settings: mergeSettings(u.settings) } as User;

  const accepted: string[] = [];
  const saved: string[] = [];
  for (const m of (Array.isArray(b.items) ? b.items : []).slice(0, MAX_MAILS)) {
    const id = gmailId(m?.id);
    if (!id) continue;
    // Claimed first: the same email never becomes notes twice, even from two runs at once.
    const [claim] = await sql`
      insert into nudnik.intake_items (user_id, kind, ext_id, title)
      values (${user.id}, 'mail', ${id}, ${str(m.subject, 300)})
      on conflict do nothing returning ext_id`;
    if (!claim) {
      accepted.push(m.id);
      continue;
    }
    try {
      const rows = await saveMail(sql, user, m);
      await sql`
        update nudnik.intake_items set reminder_id = ${rows[0]?.id ?? null}, updated_at = now()
        where user_id = ${user.id} and kind = 'mail' and ext_id = ${id}`;
      accepted.push(m.id);
      saved.push(...rows.map((r: any) => r.title));
    } catch (e) {
      // Not taken: the script sends it again next time.
      console.error("mail: couldn't save", e);
      await sql`delete from nudnik.intake_items where user_id = ${user.id} and kind = 'mail' and ext_id = ${id}`;
    }
  }
  if (saved.length) await sql`update nudnik.intake_sources set last_ok_at = now() where user_id = ${user.id} and kind = 'mail'`;
  return json({ ok: true, query: MAIL_WHICH[mailWhich(src.settings)], accepted, saved });
}

/** One email: Claude finds what to do and when (like a shared note), saved with a link back to Gmail. */
async function saveMail(sql: Sql, user: User, m: Record<string, any>): Promise<any[]> {
  const from = str(m.from, 300) ?? "";
  const subject = str(m.subject, 300) ?? "";
  const sent = typeof m.date === "string" && !Number.isNaN(Date.parse(m.date)) ? new Date(m.date) : null;
  const text = mailText({ from, subject, date: sent, body: typeof m.body === "string" ? m.body.slice(0, 200_000) : "" }, user.tz);
  const thread = gmailId(m.thread);
  let items: Record<string, any>[] = [];
  try {
    if (!aiConfigured()) throw new AiError("ai_unavailable");
    await countAiCall(sql, user);
    const categories = await userCategories(sql, user.id);
    const { reminders } = await parseNote(
      text,
      nowInfo(user.tz),
      categories.map((c) => ({ id: c.id, name: c.name, emoji: c.emoji })),
      { mail: true, meter: meter(sql, user.id, "note") },
    );
    items = cleanParsed(reminders, new Set(categories.map((c) => c.id)), user.tz, user, 10);
  } catch (e) {
    if (!(e instanceof AiError) && !(e instanceof HttpError)) throw e;
    console.error("mail: claude failed", e.code, e.message);
  }
  // Claude away (or nothing came back): the email itself is the note, without a time.
  if (!items.length) {
    const who = from ? senderName(from) : "";
    items = [{
      ...rawShareItem(subject ? `לטפל במייל: ${subject}` : "לטפל במייל"),
      notes: who ? `מ${/^[֐-׿]/.test(who) ? "" : "־"}${who}` : null,
    }];
  }
  return await insertReminders(sql, user, items.map((it) => ({
    ...it, source: "mail", source_link: thread ? gmailLink(thread) : null, raw_text: text,
  })));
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

/**
 * How the nudnik nags: the user picks a voice in the settings. Fixed lines in code, like the
 * classic ones, so no voice costs a token. "classic" is the lines above and stays the default.
 * `now` opens the first notification ("⏰ הגיע הזמן · …"), `alone` when nothing follows it.
 * The same rule holds in every voice: never a gendered "you" in a line.
 */
export interface Voice { now: string; alone: string; steps: string[][]; loop: string[] }
export const VOICES: Record<string, Voice> = {
  classic: { now: "הגיע הזמן", alone: "הגיע הזמן!", steps: NAG_STEPS, loop: NAG_LOOP },
  gentle: {
    now: "הגיע הזמן 🌿",
    alone: "הגיע הזמן, בנחת 🌿",
    steps: [
      ["רק תזכורת רכה, בלי לחץ 🌿", "כשיהיה רגע פנוי, זה מחכה כאן", "מזכיר בשקט, למקרה שזה התפספס"],
      ["זה עדיין מחכה, ואין בעיה", "צעד קטן אחד וזה מאחורינו", "אפשר גם ׳אחר כך׳, זה בסדר גמור"],
      ["עוד תזכורת עדינה, בקצב שמתאים", "אני פה, בלי למהר", "רק לא לשכוח, זה הכל 🙂"],
    ],
    loop: [
      "מחכה בסבלנות 🌿",
      "עוד תזכורת קטנה ושקטה",
      "כשמתפנים, זה כאן",
      "אין לחץ, רק לא לשכוח",
      "נשימה, ואז לסמן בוצע 🙂",
      "ממשיך להזכיר, בעדינות",
    ],
  },
  friend: {
    now: "יאללה, הגיע הזמן",
    alone: "יאללה, הגיע הזמן 😎",
    steps: [
      ["היי, רק מזכיר שזה על הפרק 😎", "תזכורת חברית, בלי לחץ", "רגע, זה עוד לא נעשה, נכון?"],
      ["נו, מה קורה עם זה? 😄", "מחזיק אצבעות שזה נסגר עכשיו 🤞", "זה לוקח פחות זמן ממה שזה נראה, מבטיח"],
      ["אני לא שופט, רק שואל: עוד לא? 😅", "סוגרים את זה והולכים לים 🏖️", "חבר אמיתי לא מוותר. בוצע?"],
    ],
    loop: [
      "עדיין פה, כי אכפת לי 💛",
      "עוד פעם אני, אל תכעסו 😇",
      "זה עוד מחכה, ואני איתו",
      "סגירה אחת, ואני נעלם",
      "אני יודע שיש הרבה. רק את זה, בבקשה 🙏",
      "לחיצה על בוצע ואני משחרר 🤝",
    ],
  },
  savta: {
    now: "הגיע הזמן, מאמל׳ה",
    alone: "הגיע הזמן, מאמל׳ה. כבר מזמן",
    steps: [
      ["לא, לא, אני לא אומרת כלום… רק שזה עוד לא נעשה", "אני לא רוצה להפריע. רק מזכירה. בשקט", "בשבילך אני עושה הכל, ובשביל זה… כלום?"],
      ["זה בסדר, אני אשב פה בחושך ואחכה", "כל השכנים כבר סיימו את שלהם, אבל מי אני שאגיד", "לא צריך לטרוח בשבילי. רק בשביל הבריאות 🙄"],
      ["אני כבר לא צעירה, כמה עוד אפשר לחכות?", "גידלתי דור שלם, ובשביל מה? בשביל משימה פתוחה", "הלב שלי, הלב… זה עוד לא סומן בוצע"],
    ],
    loop: [
      "אכלת משהו? וגם, זה עוד פתוח",
      "אני לא כועסת. אני מאוכזבת. זה שונה",
      "בסדר, אל תסמנו. אני רק אדאג פה לבד",
      "פעם היו מסיימים דברים בזמן. פעם…",
      "שמתי פתק על המקרר. ועוד אחד. ועוד אחד 🙄",
      "קר בחוץ, תלבשו סוודר. וגם לסמן בוצע",
    ],
  },
  coach: {
    now: "הגיע הזמן! מתחילים 💪",
    alone: "הגיע הזמן! יאללה, מתחילים 💪",
    steps: [
      ["חימום נגמר. עכשיו עושים 💪", "סט ראשון: לסמן בוצע. קדימה!", "אין תירוצים, יש משימה"],
      ["עוד חזרה אחת! לא עוצרים עכשיו", "כאב זמני, בוצע לתמיד 🏆", "הגוף רוצה לנוח, המשימה רוצה להיגמר"],
      ["אני שומע ׳אחר כך׳? אני לא שומע ׳אחר כך׳! 📣", "אלופים לא דוחים. אלופים מסמנים בוצע", "עשר שניות מנוחה נגמרו. בחזרה לעבודה!"],
    ],
    loop: [
      "עוד סט! 💪",
      "לא מוותרים באמצע האימון",
      "כל חזרה סופרת. גם זאת",
      "השעון רץ, ואנחנו רצים איתו ⏱️",
      "בסוף האימון מרגישים טוב. גם בסוף המשימה",
      "הכי קשה זה להתחיל. אז מתחילים!",
    ],
  },
};
const voiceOf = (key: string | undefined): Voice => VOICES[key ?? ""] ?? VOICES.classic;

const MAX_NAGS = 200;

/** A small number from the reminder's id, so each reminder keeps its own variant of the lines. */
function seedOf(id: string | undefined): number {
  let n = 0;
  for (const ch of id ?? "") n = (n * 31 + ch.charCodeAt(0)) >>> 0;
  return n;
}

/** The fixed line for the n-th nag after the first notification (n from 1). */
export function nagLine(n: number, id?: string, voice?: string): string {
  const { steps, loop } = voiceOf(voice);
  const seed = seedOf(id);
  if (n <= steps.length) {
    const step = steps[Math.max(n, 1) - 1];
    return step[seed % step.length];
  }
  return loop[(n - steps.length - 1 + seed) % loop.length];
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
 * `voice` is the recipient's choice in the settings (VOICES); none is the classic nudnik.
 */
export function nagBody(
  r: {
    id?: string; nag_count: number; nag_lines?: string[] | null; notes: string | null; progress?: string | null;
    subtasks?: unknown; postponed?: number | null;
  },
  from: string | null = null,
  voice?: string,
): string {
  const where = r.progress ? `\n📝 ${r.progress}` : "";
  const list = listLine(r.subtasks);
  const stuck = stuckLine(r);
  if (r.nag_count === 0) {
    const v = voiceOf(voice);
    const parts = [from, where || list || stuck ? null : r.notes?.slice(0, 80)].filter(Boolean);
    return (parts.length ? `⏰ ${v.now} · ${parts.join(" · ")}` : `⏰ ${v.alone}`) + stuck + where + list;
  }
  const old = r.nag_lines?.length ? r.nag_lines : null;
  const line = old && r.nag_count <= old.length ? old[r.nag_count - 1] : nagLine(r.nag_count, r.id, voice);
  return line + stuck + where + list;
}

/** "🤔 נדחה כבר 3 פעמים. לוותר, לפרק או לקבוע שעה אמיתית?" for a reminder put off again and again. */
export function stuckLine(r: { postponed?: number | null; done_at?: unknown }): string {
  return isStuck(r) ? `\n🤔 נדחה כבר ${r.postponed} פעמים. ${STUCK_QUESTION}` : "";
}

/**
 * Where a tap on a reminder's notification goes: "מה התקדם?" (iPhone shows no buttons or
 * reply field), or the question of one put off again and again ("תקוע?").
 */
export const nagUrl = (r: { id: string; postponed?: number | null; done_at?: unknown }) =>
  isStuck(r) ? `./?r=${r.id}&stuck=1` : `./?r=${r.id}&update=1`;

// ---------------------------------------------------------------- subtasks

/** One item of a reminder's list ("רשימת אריזה"): ticked off one by one. */
export interface Subtask {
  id: string;
  text: string;
  done: boolean;
  at?: string; // a step's time ("לפרק לצעדים"), ISO: the note comes up then, once the steps before it are ticked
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
    const at = typeof x?.at === "string" && x.at.length <= 40 ? new Date(x.at) : null;
    out.push(at && !isNaN(at.getTime()) ? { id, text, done: x?.done === true, at: at.toISOString() } : { id, text, done: x?.done === true });
  }
  return out;
}

/** The list for the next time of a repeating reminder: the same items, none ticked (and no step times). */
export function freshSubtasks(v: unknown): Subtask[] {
  return (cleanSubtasks(v) ?? []).map(({ at: _at, ...x }) => ({ ...x, done: false }));
}

/** Who gets a reminder's nags: whoever does it (both, for "both"). */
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
 * A repeating reminder that was never done when its next time comes: it becomes
 * the new one (yesterday's "לקחת כדור" turns into today's), and nags afresh. Its list
 * starts over too, all unticked, like the next time of one marked done: yesterday's
 * ticks are not today's. It is reset in SQL, so an item added at that moment stays.
 * Not one counted from when it's done ("כל 29 ימים מהביצוע"): it waits, overdue, until
 * it's done, and its next time is counted from that day.
 */
async function rollMissedRepeats(sql: Sql, now: Date) {
  const rows = await sql`
    select r.id, r.due_at, r.repeat, u.tz
    from nudnik.reminders r join nudnik.users u on u.id = r.user_id
    where r.done_at is null and r.repeat is not null and r.due_at < ${now}
      and (r.repeat -> 'from_done') is distinct from 'true'::jsonb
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
      set due_at = ${due}, next_nag_at = ${due}, nag_count = 0, last_nagged_at = null, updated_at = now(),
          subtasks = (
            select coalesce(jsonb_agg(case when jsonb_typeof(x) = 'object' then (x - 'at') || '{"done": false}' else x end order by i), '[]')
            from jsonb_array_elements(subtasks) with ordinality as t(x, i))
      where id = ${r.id} and done_at is null`;
    rolled++;
  }
  return rolled;
}

/** `now`: tests pass a morning; the notifications that are due are always those due by the clock. */
export async function runTick(sql: Sql, now = new Date()) {
  const rolled = await rollMissedRepeats(sql, now);
  const rest = new Map<string, Date | null>();
  // The morning plan, before the nags: a task it moves to later today doesn't nag now.
  const planned = await runDayPlans(sql, now, rest).catch((e) => {
    console.error("day plan failed:", e);
    return -1;
  });
  const due: any[] = await sql.begin(async (tx: any) => {
    // The quiet hours and time zone are those of whoever does it (for "both", the partner it was handed to).
    const rows = await tx`
      select r.id, r.user_id, r.assignee_id, r.together, r.title, r.notes, r.nag_lines, r.nag_count, r.nag_every_min,
             r.priority, r.due_at, r.progress, r.subtasks, r.postponed,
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
        set nag_count = nag_count + 1, last_nagged_at = now(), next_nag_at = ${next}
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

  // Each one hears the nags in the voice they picked, also on a task the partner handed over.
  const voices = new Map<string, string>();
  async function voiceFor(userId: string, r: any) {
    if (userId === (r.assignee_id ?? r.user_id)) return mergeSettings(r.settings).voice;
    if (!voices.has(userId)) {
      const [u] = await sql`select settings from nudnik.users where id = ${userId}`;
      voices.set(userId, mergeSettings(u?.settings).voice);
    }
    return voices.get(userId)!;
  }

  let sent = 0;
  for (const r of due) {
    // Nags go to whoever does it: the owner, the partner it was handed to, or both of them.
    for (const uid of doersOf(r)) {
      const from = nagFrom(r, uid);
      const res = await pushToUser(sql, uid, {
        kind: "nag",
        title: `${r.emoji ? r.emoji + " " : ""}${r.title}`,
        body: nagBody(r, from, await voiceFor(uid, r)),
        tag: `r-${r.id}`,
        url: nagUrl(r),
        id: r.id,
        badge: await badgeFor(uid),
      }, r.id.replaceAll("-", ""));
      sent += res.sent;
    }
  }

  // New and moved reminders get their early heads-up (rules in code, no Claude), then the ones due go out.
  const check = await headsUpCheck(sql, now).catch((e) => {
    console.error("heads-up check failed:", e);
    return { error: e instanceof Error ? e.message : String(e) };
  });
  const headsUps = await sendHeadsUps(sql, now, rest);
  const summaries = await sendSummaries(sql, now, rest);
  const wraps = await sendWraps(sql, now, rest);
  const weeklies = await sendWeeklies(sql, now, rest);
  return { nags: due.length, pushes: sent, heads_ups: headsUps, summaries, wraps, weeklies, rolled, planned, heads_up_check: check };
}

// ---------------------------------------------------------------- the morning plan

/**
 * "סידור בוקר": at the morning message's hour, whatever was left undone on an earlier day
 * moves by itself to a sensible time today, and when the day has room a note or two with
 * no date gets a time too (rules in dayplan.ts, no Claude). Once a day per person, also
 * with the morning message or notifications off. Each move keeps what it changed, for the
 * note on home and its "ביטול". Returns how many reminders moved.
 */
export async function runDayPlans(sql: Sql, now: Date, rest = new Map<string, Date | null>()) {
  const users = await sql`
    select u.id, u.tz, u.settings,
      (select max(day)::text from nudnik.day_plans p where p.user_id = u.id) as last_day
    from nudnik.users u`;
  let moved = 0;
  for (const u of users) {
    const s = mergeSettings(u.settings);
    if (!s.plan.enabled) continue;
    const today = localDateStr(now, u.tz);
    if (u.last_day === today) continue;
    const mins = localMinutes(now, u.tz);
    const at = hmToMinutes(s.summary.at);
    if (mins < at || mins > at + 180) continue;
    if (restEnd(s, now, rest)) continue; // Shabbat mode: it waits for a weekday morning
    const claimed = await sql`
      insert into nudnik.day_plans (user_id, day) values (${u.id}, ${today}::date)
      on conflict (user_id, day) do nothing returning user_id`;
    if (!claimed.length) continue;
    await sql`delete from nudnik.day_plans where user_id = ${u.id} and day < ${addDays(today, -14)}::date`;
    moved += await planFor(sql, u.id, u.tz, s, now, today);
  }
  return moved;
}

async function planFor(sql: Sql, userId: string, tz: string, s: Settings, now: Date, today: string) {
  const rows = await sql`
    select id, title, due_at, repeat, place, priority, created_at, next_nag_at, nag_count, last_nagged_at,
           heads_up_state, heads_up_at, postponed
    from nudnik.reminders
    where ${TO_DO_BY(sql, userId)} and done_at is null and (due_at is null or due_at < ${endOfLocalDay(now, tz)})
    order by due_at asc nulls last, created_at asc
    limit 400`;
  const items: PlanItem[] = rows.map((r) => ({
    id: r.id,
    title: r.title,
    due_local: r.due_at ? localOf(r.due_at, tz) : null,
    repeat: asRepeat(r.repeat),
    place: r.place,
    priority: r.priority,
    created_at: new Date(r.created_at).toISOString(),
  }));
  const plan = planDay(items, localDateTimeStr(now, tz), { undated: s.plan.undated, quiet: s.quiet });
  const moves = [];
  for (const m of plan) {
    const r = rows.find((x) => x.id === m.id)!;
    const to = zonedToUtc(m.to_local, tz);
    // A series' own time today is what it rolls to anyway: its list starts over, as then.
    // A task left undone counts as put off ("תקוע?" after a few mornings); one with no date doesn't.
    const [ok] = await sql`
      update nudnik.reminders set
        due_at = ${to}, next_nag_at = ${to}, nag_count = 0, last_nagged_at = null, updated_at = now(),
        heads_up_state = case when heads_up_state = 'off' then 'off' end, heads_up_at = null,
        postponed = postponed + ${m.kind === "left" ? 1 : 0},
        subtasks = case when ${m.kind === "series"} then (
          select coalesce(jsonb_agg(case when jsonb_typeof(x) = 'object' then x || '{"done": false}' else x end order by i), '[]')
          from jsonb_array_elements(subtasks) with ordinality as t(x, i)) else subtasks end
      where id = ${m.id} and done_at is null and due_at is not distinct from ${r.due_at}
      returning id`;
    if (!ok) continue; // changed meanwhile: left as it is
    moves.push({
      id: m.id, title: r.title, kind: m.kind,
      from: r.due_at ? new Date(r.due_at).toISOString() : null, to: to.toISOString(),
      was: {
        next_nag_at: r.next_nag_at ? new Date(r.next_nag_at).toISOString() : null,
        nag_count: r.nag_count, last_nagged_at: r.last_nagged_at ? new Date(r.last_nagged_at).toISOString() : null,
        heads_up_state: r.heads_up_state, heads_up_at: r.heads_up_at ? new Date(r.heads_up_at).toISOString() : null,
        postponed: r.postponed,
      },
    });
  }
  if (moves.length) {
    await sql`update nudnik.day_plans set moves = ${sql.json(moves as any)} where user_id = ${userId} and day = ${today}::date`;
  }
  return moves.length;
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

/**
 * The morning: what this morning's plan moved (dayplan.ts), what else is on today, and the
 * notes with no time, to plan. Tapping opens the planning sheet.
 */
async function sendSummaries(sql: Sql, now: Date, rest: Map<string, Date | null>) {
  let count = 0;
  for (const u of await dueDaily(sql, now, rest, "summary")) {
    const endToday = endOfLocalDay(now, u.tz);
    const rows = await sql`
      select id, title, due_at, place from nudnik.reminders
      where ${TO_DO_BY(sql, u.id)} and done_at is null and (due_at is null or due_at < ${endToday})
      order by due_at asc nulls last, priority = 'high' desc, created_at asc limit 60`;
    const [p] = await sql`
      select moves from nudnik.day_plans
      where user_id = ${u.id} and day = ${localDateStr(now, u.tz)}::date and undone_at is null`;
    const moves: any[] = Array.isArray(p?.moves) ? p.moves : [];
    const movedIds = new Set(moves.map((m) => m.id));
    const timed = rows.filter((r) => r.due_at);
    const undated = rows.filter((r) => !r.due_at && !r.place);
    if (!timed.length && !undated.length) continue;
    const overdue = timed.filter((r) => r.due_at <= now).length;
    // The plan's line comes first (the app shows the moves themselves in its place); the
    // rest of today is then told as "ועוד", without naming the moved ones again.
    const moved = moves.length
      ? planLine(moves.map((m) => ({ title: m.title, kind: m.kind, to_local: localOf(m.to, u.tz) })))
      : "";
    const other = moves.length ? timed.filter((r) => !movedIds.has(r.id)) : timed;
    const late = overdue ? ` (${overdue} באיחור)` : "";
    const head = moves.length
      ? other.length
        ? `${other.length === 1 ? "ועוד תזכורת אחת להיום" : `ועוד ${other.length} תזכורות להיום`}${late}: ${names(other)}`
        : ""
      : !timed.length
      ? "אין שום דבר מתוזמן להיום"
      : `${timed.length === 1 ? "תזכורת אחת להיום" : `${timed.length} תזכורות להיום`}${late}: ${names(timed)}`;
    const plan = undated.length
      ? `${undated.length === 1 ? "פתק אחד בלי מועד" : `${undated.length} פתקים בלי מועד`} (${names(undated, 2)}). לתכנן אותם להיום?`
      : "";
    await sendDaily(sql, u.id, "summary", {
      kind: "summary",
      title: "☀️ בוקר טוב",
      body: [moved, head, plan].filter(Boolean).join("\n"),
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

// ---------------------------------------------------------------- the weekly summary (Fridays)

/**
 * This week for one person, by the rules in weekly.ts: what they closed (on their own
 * notes or the partner's), what of theirs to do keeps being put off, and what of their
 * own is maybe not needed anymore.
 */
async function weeklyFor(sql: Sql, userId: string, now: Date) {
  const from = new Date(now.getTime() - 7 * 86_400_000);
  const before = new Date(now.getTime() - 14 * 86_400_000);
  const closedBy = sql`(done_by = ${userId} or (done_by is null and user_id = ${userId}))`;
  const [done, [last], open] = await Promise.all([
    sql`
      select id, title, done_at, priority, repeat is not null as repeat from nudnik.reminders
      where ${closedBy} and done_at > ${from} and done_at <= ${now}
      order by done_at desc limit 300`,
    sql`
      select count(*)::int as n from nudnik.reminders
      where ${closedBy} and done_at > ${before} and done_at <= ${from}`,
    sql`
      select id, title, due_at, created_at, updated_at, postponed, priority, repeat is not null as repeat, place,
             user_id = ${userId} as mine, progress_at
      from nudnik.reminders
      where ${TO_DO_BY(sql, userId)} and done_at is null
      order by created_at asc limit 500`,
  ]);
  return weeklySummary(done as unknown as WeekDone[], last.n, open as unknown as WeekOpen[], now);
}

/**
 * Fridays at the hour in Settings (10:00 unless changed): the weekly summary, kept for the
 * home screen and sent as one notification. Not during the quiet hours (it waits for them
 * to end, within three hours of its time) or Shabbat mode's holidays. Also kept for someone
 * without notifications, who sees it on home. Nothing to say, nothing sent.
 */
export async function sendWeeklies(sql: Sql, now: Date, rest = new Map<string, Date | null>()) {
  const users = await sql`
    select id, tz, settings, weekly_sent_on::text as weekly_on from nudnik.users
    where last_seen_at > now() - interval '30 days'`;
  let count = 0;
  for (const u of users) {
    const s = mergeSettings(u.settings);
    if (!s.weekly.enabled || partsInTz(now, u.tz).weekday !== 5) continue;
    const today = localDateStr(now, u.tz);
    if (u.weekly_on === today) continue;
    const mins = localMinutes(now, u.tz);
    const at = hmToMinutes(s.weekly.at);
    if (mins < at || mins > at + 180) continue;
    if (restEnd(s, now, rest)) continue; // Shabbat mode: a holiday on Friday
    if (s.quiet.enabled && quietWindowEnd(now, u.tz, s.quiet.from, s.quiet.to)) continue; // waits for the quiet hours to end
    const claimed = await sql`
      update nudnik.users set weekly_sent_on = ${today}
      where id = ${u.id} and weekly_sent_on is distinct from ${today}::date returning id`;
    if (!claimed.length) continue;
    const summary = await weeklyFor(sql, u.id, now);
    const msg = weeklyMessage(summary);
    if (!msg) continue;
    // Kept first: a push that fails still leaves the note on home.
    await sql`
      insert into nudnik.weekly_summaries (user_id, week_of, title, body, url, data, sent_at)
      values (${u.id}, ${today}, ${msg.title}, ${msg.body.slice(0, 2000)}, ${msg.url}, ${sql.json(summary as any)}, ${now})
      on conflict (user_id, week_of) do update
      set title = excluded.title, body = excluded.body, url = excluded.url, data = excluded.data, sent_at = excluded.sent_at`;
    await pushToUser(sql, u.id, {
      kind: "summary",
      title: msg.title,
      body: msg.body,
      tag: "weekly",
      url: msg.url,
      badge: await badgeCount(sql, u.id),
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
      organize: ORGANIZE_EFFORT, progress: PROGRESS_EFFORT, steps: STEPS_EFFORT, plan: PLAN_EFFORT, ask: ASK_EFFORT,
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
  if (b.mode === "steps") {
    // { task: { title, notes?, progress?, open_items?: [..], postponed? } } — "תקוע?": the small steps.
    const t = b.task ?? {};
    const out = await breakSteps({
      title: str(t.title, 300) ?? "",
      notes: str(t.notes, 2000),
      progress: str(t.progress, 200),
      open_items: (Array.isArray(t.open_items) ? t.open_items : []).map((x: unknown) => str(x, 200)).filter(Boolean) as string[],
      postponed: Number.isInteger(t.postponed) ? Math.max(0, t.postponed) : STUCK_AFTER,
    }, { effort, system, meter: meter(sql, null, "check") });
    return json({ ...meta, ms: Date.now() - started, ...out });
  }
  if (b.mode === "plan") {
    // { task: { title, notes?, progress?, open_items?: [..], due_local?, timed? }, now_local?, quiet? } — "לפרק לצעדים".
    // quiet: {from, to} (default 22:30–07:30), or null for none.
    const now = nowInfo(tz, isLocalDateTime(b.now_local) ? zonedToUtc(b.now_local, tz) : new Date());
    const t = b.task ?? {};
    const quiet = b.quiet === null ? null
      : { from: isHm(b.quiet?.from) ? b.quiet.from : "22:30", to: isHm(b.quiet?.to) ? b.quiet.to : "07:30" };
    const out = await planSteps({
      title: str(t.title, 300) ?? "",
      notes: str(t.notes, 2000),
      progress: str(t.progress, 200),
      open_items: (Array.isArray(t.open_items) ? t.open_items : []).map((x: unknown) => str(x, 200)).filter(Boolean) as string[],
      due_local: isLocalDateTime(t.due_local) && t.due_local > now.local ? t.due_local : null,
      timed: t.timed !== false,
    }, now, { quiet, effort, system, meter: meter(sql, null, "check") });
    return json({ ...meta, now: now.local, ms: Date.now() - started, ...out });
  }
  if (b.mode === "ask") {
    // { text, open: [{ title, due_local?, repeat?, progress?, place? }], done: [{ title, due_local?, done_local }], now_local? }
    const now = nowInfo(tz, isLocalDateTime(b.now_local) ? zonedToUtc(b.now_local, tz) : new Date());
    const asked = (list: unknown, max: number, prefix: string): AskReminder[] =>
      (Array.isArray(list) ? list : []).slice(0, max).map((r: any, i: number) => ({
        id: `${prefix}-${i + 1}`,
        title: str(r?.title, 300) ?? "",
        due_local: isLocalDateTime(r?.due_local) ? r.due_local : null,
        done_local: isLocalDateTime(r?.done_local) ? r.done_local : prefix === "done" ? now.local : null,
        repeat: str(r?.repeat, 60),
        progress: str(r?.progress, 200),
        place: str(r?.place, 20),
      }));
    const text = str(b.text, 600) ?? "";
    if (!text) throw new HttpError(400, "bad_request", "text is required");
    const out = await askNudnik(text, now, asked(b.open, ASK_OPEN, "open"), asked(b.done, ASK_DONE, "done"), {
      effort, system, meter: meter(sql, null, "check"),
    });
    return json({ ...meta, now: now.local, ms: Date.now() - started, ...out });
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
    if (path === "/place" && m === "POST") return await routePlace(sql, req);
    if (path === "/intake/mail" && m === "POST") return await routeMailIn(sql, req);
    if (path === "/intake/sync" && m === "POST") {
      await requireCronSecret(sql, req);
      return json(await syncDueCalendars(sql));
    }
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
    if (parts[0] === "reminders" && parts.length === 3 && isUuid(parts[1]) && parts[2] === "steps" && m === "POST") {
      return await routeSteps(sql, req, user, parts[1]);
    }
    if (path === "/search" && m === "GET") return await routeSearch(sql, req, user);
    if (path === "/ask" && m === "POST") return await routeAsk(sql, req, user);
    if (path === "/plan/undo" && m === "POST") return await routePlanUndo(sql, user);
    if (parts[0] === "reminders" && parts.length === 2 && isUuid(parts[1])) {
      if (m === "PATCH") return await routeUpdateReminder(sql, req, user, parts[1]);
      if (m === "DELETE") return await routeDeleteReminder(sql, req, user, parts[1]);
    }
    if (parts[0] === "categories") {
      if (parts.length === 1 && m === "POST") return await routeCategory(sql, req, user, null);
      if (parts.length === 2 && isUuid(parts[1]) && ["PATCH", "DELETE"].includes(m)) {
        return await routeCategory(sql, req, user, parts[1]);
      }
    }
    if (path === "/organize" && m === "POST") return await routeOrganize(sql, user);
    if (path === "/usage" && m === "GET") return await routeUsage(sql, user);
    if (path === "/weekly" && m === "GET") return await routeWeekly(sql, user);
    if (path === "/organize/apply" && m === "POST") return await routeOrganizeApply(sql, req, user);
    if (path === "/push/subscribe" && m === "POST") return await routeSubscribe(sql, req, user);
    if (path === "/push/unsubscribe" && m === "POST") return await routeUnsubscribe(sql, req, user);
    if (path === "/push/test" && m === "POST") return await routePushTest(sql, user);
    if (path === "/settings" && m === "PUT") return await routeSettings(sql, req, user);
    if (path === "/share-code" && (m === "POST" || m === "DELETE")) return await routeShareCode(sql, req, user);
    if (path === "/intake/calendar" && (m === "PUT" || m === "DELETE")) return await routeCalendar(sql, req, user);
    if (path === "/intake/calendar/sync" && m === "POST") return await routeCalendarSync(sql, user);
    if (path === "/intake/mail/code" && m === "POST") return await routeMailCode(sql, user);
    if (path === "/intake/mail" && (m === "PUT" || m === "DELETE")) return await routeMail(sql, req, user);
    if (path === "/partner/invite" && (m === "POST" || m === "DELETE")) return await routeInvite(sql, req, user);
    if (path === "/partner" && m === "DELETE") return await routeUnlink(sql, user);
    if (path === "/transcribe" && m === "POST") return await routeTranscribe(req);
    throw new HttpError(404, "not_found");
  } catch (e) {
    const { status, body } = errorInfo(e);
    return json(body, status);
  }
}
