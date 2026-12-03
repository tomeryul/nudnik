// HTTP API for נודניק. One edge function, many routes:
//   GET  /config                 public: VAPID key + which features are on
//   POST /session                create/load the account for this device key
//   GET  /state                  categories + reminders + settings
//   POST /parse                  Claude: note -> proposed reminders (not saved)
//   POST /reminders              save reminders (creates categories as needed)
//   PATCH/DELETE /reminders/:id  edit, complete, snooze, delete
//   POST/PATCH/DELETE /categories[/:id]
//   POST /organize, /organize/apply   Claude regroups everything
//   POST /push/subscribe|unsubscribe|test
//   PUT  /settings
//   POST /transcribe             audio -> text (needs OPENAI_API_KEY or GROQ_API_KEY)
//   POST /tick                   cron: send due nags + morning summaries
//   POST /ai-check               diagnostics: run the parser/organizer on sample input (cron secret)
import { db, type Sql } from "./db.ts";
import {
  AiError, aiConfigured, COLORS, isEffort, MODEL, NAG_CHOICES, ORGANIZE_EFFORT, organize, PARSE_EFFORT,
  parseNote, type OrganizePlan,
} from "./ai.ts";
import { isAllowedPushEndpoint, pushToUser, resetPushCache, vapidPublicKey } from "./push.ts";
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

// ---------------------------------------------------------------- settings

interface Settings {
  nag_every_min: number;
  quiet: { enabled: boolean; from: string; to: string };
  summary: { enabled: boolean; at: string };
}

const DEFAULT_SETTINGS: Settings = {
  nag_every_min: 10,
  quiet: { enabled: true, from: "22:30", to: "07:30" },
  summary: { enabled: true, at: "08:00" },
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
  };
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

const REMINDER_COLS = (sql: Sql) =>
  sql`id, category_id, title, notes, due_at, priority, nag_every_min, nag_count,
      last_nagged_at, next_nag_at, done_at, source, created_at, updated_at`;

const CATEGORY_COLS = (sql: Sql) => sql`id, name, emoji, color, sort, created_at`;

interface User {
  id: string;
  tz: string;
  settings: Settings;
  ai_day: string | null;
  ai_calls: number;
}

async function authUser(sql: Sql, req: Request): Promise<User> {
  const key = req.headers.get("x-nudnik-key") ?? "";
  if (key.length < 32 || key.length > 128) throw new HttpError(401, "no_key");
  const id = await sha256hex(key);
  const [u] = await sql`
    update nudnik.users set last_seen_at = now() where id = ${id}
    returning id, tz, settings, ai_day::text, ai_calls`;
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

function nowInfo(tz: string, now = new Date()) {
  const p = partsInTz(now, tz);
  const today = localDateStr(now, tz);
  const upcoming = Array.from({ length: 14 }, (_, i) => {
    const date = addDays(today, i + 1);
    return { date, weekday: (p.weekday + i + 1) % 7 };
  });
  return { local: localDateTimeStr(now, tz), weekday: p.weekday, tz, upcoming };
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
  const [categories, reminders] = await Promise.all([
    userCategories(sql, user.id),
    sql`
      select ${REMINDER_COLS(sql)} from nudnik.reminders
      where user_id = ${user.id}
        and (done_at is null or done_at > now() - interval '14 days')
      order by due_at asc nulls last, created_at asc`,
  ]);
  return json({
    categories,
    reminders,
    settings: user.settings,
    tz: user.tz,
    server_time: new Date().toISOString(),
  });
}

async function routeParse(sql: Sql, req: Request, user: User) {
  const b = await body(req);
  const text = str(b.text, 4000);
  if (!text) throw new HttpError(400, "bad_request", "text is required");
  const tz = isValidTz(b.tz) ? b.tz : user.tz;
  if (!aiConfigured()) throw new HttpError(503, "ai_unavailable");
  await countAiCall(sql, user);
  const categories = await userCategories(sql, user.id);
  const known = new Set(categories.map((c) => c.id));
  const { reminders: parsed } = await parseNote(
    text,
    nowInfo(tz),
    categories.map((c) => ({ id: c.id, name: c.name, emoji: c.emoji })),
  );
  const items = parsed
    .filter((r) => str(r.title, 300))
    .slice(0, 20)
    .map((r) => {
      const dueLocal = isLocalDateTime(r.due_local) ? r.due_local : null;
      const categoryId = r.category_id && known.has(r.category_id) ? r.category_id : null;
      return {
        title: str(r.title, 300)!,
        notes: str(r.notes, 2000),
        due_local: dueLocal,
        due_at: dueLocal ? zonedToUtc(dueLocal, tz).toISOString() : null,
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
        nag_lines: (Array.isArray(r.nag_lines) ? r.nag_lines : [])
          .map((l) => str(l, 140))
          .filter(Boolean)
          .slice(0, 6),
      };
    });
  return json({ items, model: MODEL });
}

async function routeCreateReminders(sql: Sql, req: Request, user: User) {
  const b = await body(req);
  const items = Array.isArray(b.items) ? b.items.slice(0, 50) : [];
  if (!items.length) throw new HttpError(400, "bad_request", "items is required");
  const created = await sql.begin(async (tx: any) => {
    const out = [];
    for (const it of items) {
      const title = str(it.title, 300);
      if (!title) continue;
      let categoryId: string | null = null;
      if (it.category_id && await ownsCategory(tx, user.id, it.category_id)) categoryId = it.category_id;
      else if (it.new_category) categoryId = await ensureCategory(tx, user.id, it.new_category);
      const due = isoOrNull(it.due_at, "due_at");
      const doneAt = isoOrNull(it.done_at, "done_at");
      const nagLines = (Array.isArray(it.nag_lines) ? it.nag_lines : [])
        .map((l: unknown) => str(l, 140)).filter(Boolean).slice(0, 6);
      const row = {
        user_id: user.id,
        category_id: categoryId,
        title,
        notes: str(it.notes, 2000),
        due_at: due,
        priority: ["low", "normal", "high"].includes(it.priority) ? it.priority : "normal",
        nag_every_min: nagChoice(it.nag_every_min, user.settings.nag_every_min),
        nag_lines: nagLines,
        next_nag_at: doneAt ? null : due,
        done_at: doneAt,
        source: it.source === "voice" ? "voice" : "text",
        raw_text: str(it.raw_text, 4000),
      };
      // An undo after delete re-creates the same row with its old id.
      const withId = isUuid(it.id) ? { ...row, id: it.id } : row;
      const [r] = await tx`
        insert into nudnik.reminders ${tx(withId)}
        on conflict (id) do nothing
        returning ${REMINDER_COLS(tx)}`;
      if (r) out.push(r);
    }
    return out;
  });
  return json({ reminders: created, categories: await userCategories(sql, user.id) }, 201);
}

async function routeUpdateReminder(sql: Sql, req: Request, user: User, id: string) {
  const b = await body(req);
  const [cur] = await sql`
    select * from nudnik.reminders where id = ${id} and user_id = ${user.id}`;
  if (!cur) throw new HttpError(404, "not_found");
  const set: Record<string, unknown> = { updated_at: new Date() };
  const title = b.title !== undefined ? str(b.title, 300) : undefined;
  if (title) set.title = title;
  if (b.notes !== undefined) set.notes = str(b.notes, 2000);
  if (b.priority !== undefined && ["low", "normal", "high"].includes(b.priority)) set.priority = b.priority;
  if (b.nag_every_min !== undefined) set.nag_every_min = nagChoice(b.nag_every_min, cur.nag_every_min);
  if (b.category_id !== undefined) {
    if (b.category_id === null) set.category_id = null;
    else if (await ownsCategory(sql, user.id, b.category_id)) set.category_id = b.category_id;
    else throw new HttpError(400, "bad_request", "unknown category");
  }
  if (b.new_category) set.category_id = await ensureCategory(sql, user.id, b.new_category);

  const now = new Date();
  if (b.due_at !== undefined) {
    const due = isoOrNull(b.due_at, "due_at");
    set.due_at = due;
    set.next_nag_at = due;
    set.nag_count = 0;
    set.last_nagged_at = null;
  }
  if (b.done === true && !cur.done_at) {
    set.done_at = now;
    set.next_nag_at = null;
  } else if (b.done === false && cur.done_at) {
    set.done_at = null;
    const due = (set.due_at !== undefined ? set.due_at : cur.due_at) as Date | null;
    set.next_nag_at = due ? (due > now ? due : new Date(now.getTime() + 60_000)) : null;
  }
  if (b.snooze_min !== undefined || b.snooze_until !== undefined) {
    const until = b.snooze_until !== undefined
      ? isoOrNull(b.snooze_until, "snooze_until")
      : new Date(now.getTime() + Math.min(Math.max(Number(b.snooze_min) || 10, 1), 7 * 1440) * 60_000);
    if (until) {
      set.next_nag_at = until;
      if (!cur.due_at && set.due_at === undefined) set.due_at = until;
    }
  }
  const [r] = await sql`
    update nudnik.reminders set ${sql(set as any)}
    where id = ${id} and user_id = ${user.id}
    returning ${REMINDER_COLS(sql)}`;
  return json({ reminder: r, categories: b.new_category ? await userCategories(sql, user.id) : undefined });
}

async function routeDeleteReminder(sql: Sql, user: User, id: string) {
  const [r] = await sql`
    delete from nudnik.reminders where id = ${id} and user_id = ${user.id}
    returning id, category_id, title, notes, due_at, priority, nag_every_min, nag_lines, done_at, source`;
  if (!r) throw new HttpError(404, "not_found");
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
  });
  const tz = isValidTz(b.tz) ? b.tz : user.tz;
  await sql`
    update nudnik.users set settings = ${sql.json(merged as any)}, tz = ${tz}
    where id = ${user.id}`;
  return json({ settings: merged, tz });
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

// ---------------------------------------------------------------- tick

const GENERIC_NAGS = [
  "עדיין מחכה פה 🙂",
  "רק מזכיר שוב… זה לא יסתדר לבד",
  "אני לא מוותר. רק לסמן בוצע ונשתוק",
  "נודניק? אני? רק עד שזה ייעשה 😇",
  "עוד פעם אני! יאללה, סוגרים את זה?",
  "בסדר, אני מחכה… ואחזור עוד מעט",
];
const MAX_NAGS = 200;

function nagBody(r: { nag_count: number; nag_lines: string[]; notes: string | null }): string {
  if (r.nag_count === 0) return r.notes ? `⏰ הגיע הזמן · ${r.notes.slice(0, 80)}` : "⏰ הגיע הזמן!";
  const lines = r.nag_lines?.length ? r.nag_lines : GENERIC_NAGS;
  const idx = r.nag_count - 1;
  return idx < lines.length ? lines[idx] : [...lines, ...GENERIC_NAGS][idx % (lines.length + GENERIC_NAGS.length)];
}

export async function runTick(sql: Sql) {
  const now = new Date();
  const due: any[] = await sql.begin(async (tx: any) => {
    const rows = await tx`
      select r.id, r.user_id, r.title, r.notes, r.nag_lines, r.nag_count, r.nag_every_min,
             c.emoji, u.tz, u.settings
      from nudnik.reminders r
      join nudnik.users u on u.id = r.user_id
      left join nudnik.categories c on c.id = r.category_id
      where r.done_at is null and r.next_nag_at is not null and r.next_nag_at <= now()
      order by r.next_nag_at
      limit 300
      for update of r skip locked`;
    const out = [];
    for (const r of rows) {
      const s = mergeSettings(r.settings);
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
    if (!badges.has(userId)) {
      const [{ n }] = await sql`
        select count(*)::int as n from nudnik.reminders
        where user_id = ${userId} and done_at is null and due_at <= now()`;
      badges.set(userId, n);
    }
    return badges.get(userId)!;
  }

  let sent = 0;
  for (const r of due) {
    const res = await pushToUser(sql, r.user_id, {
      kind: "nag",
      title: `${r.emoji ? r.emoji + " " : ""}${r.title}`,
      body: nagBody(r),
      tag: `r-${r.id}`,
      url: `./?r=${r.id}`,
      id: r.id,
      badge: await badgeFor(r.user_id),
    }, r.id.replaceAll("-", ""));
    sent += res.sent;
  }

  const summaries = await sendSummaries(sql, now);
  return { nags: due.length, pushes: sent, summaries };
}

async function sendSummaries(sql: Sql, now: Date) {
  const users = await sql`
    select u.id, u.tz, u.settings, u.summary_sent_on::text as sent_on
    from nudnik.users u
    where exists (select 1 from nudnik.push_subscriptions p where p.user_id = u.id)`;
  let count = 0;
  for (const u of users) {
    const s = mergeSettings(u.settings);
    if (!s.summary.enabled) continue;
    const today = localDateStr(now, u.tz);
    if (u.sent_on === today) continue;
    const mins = localMinutes(now, u.tz);
    const at = hmToMinutes(s.summary.at);
    if (mins < at || mins > at + 180) continue;
    const claimed = await sql`
      update nudnik.users set summary_sent_on = ${today}
      where id = ${u.id} and summary_sent_on is distinct from ${today}::date
      returning id`;
    if (!claimed.length) continue;
    const endToday = endOfLocalDay(now, u.tz);
    const rows = await sql`
      select title, due_at from nudnik.reminders
      where user_id = ${u.id} and done_at is null and (due_at is null or due_at < ${endToday})
      order by due_at asc nulls last limit 30`;
    const timed = rows.filter((r) => r.due_at);
    if (timed.length === 0) continue;
    const overdue = timed.filter((r) => r.due_at <= now).length;
    const names = timed.slice(0, 3).map((r) => r.title).join(", ");
    const more = timed.length > 3 ? ` ועוד ${timed.length - 3}` : "";
    const head = timed.length === 1 ? "תזכורת אחת להיום" : `${timed.length} תזכורות להיום`;
    await pushToUser(sql, u.id, {
      kind: "summary",
      title: "☀️ בוקר טוב",
      body: `${head}${overdue ? ` (${overdue} באיחור)` : ""}: ${names}${more}`,
      tag: "summary",
      url: "./",
      badge: overdue,
    }, "summary");
    count++;
  }
  return count;
}

async function requireCronSecret(sql: Sql, req: Request) {
  const [row] = await sql`select value from nudnik.config where key = 'cron_secret'`;
  const given = req.headers.get("x-cron-secret") ?? "";
  if (!row || given.length < 32 || given !== row.value) throw new HttpError(401, "bad_secret");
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
  const meta = { model: MODEL, defaults: { parse: PARSE_EFFORT, organize: ORGANIZE_EFFORT } };
  if (b.mode === "organize") {
    const reminders = (Array.isArray(b.reminders) ? b.reminders : []).slice(0, 150).map((r: any, i: number) => ({
      id: str(r?.id, 64) ?? `rem-${i + 1}`,
      title: str(r?.title, 300) ?? "",
      notes: str(r?.notes, 2000),
      category: str(r?.category, 40),
    }));
    const out = await organize(reminders, categories, { effort, system });
    return json({ ...meta, ms: Date.now() - started, ...out });
  }
  const text = str(b.text, 4000);
  if (!text) throw new HttpError(400, "bad_request", "text is required");
  const now = nowInfo(tz, isLocalDateTime(b.now_local) ? zonedToUtc(b.now_local, tz) : new Date());
  const out = await parseNote(text, now, categories, { effort, system });
  return json({ ...meta, now: now.local, ms: Date.now() - started, ...out });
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
    if (path === "/session" && m === "POST") return await routeSession(sql, req);

    const user = await authUser(sql, req);
    if (path === "/state" && m === "GET") return await routeState(sql, user);
    if (path === "/parse" && m === "POST") return await routeParse(sql, req, user);
    if (path === "/reminders" && m === "POST") return await routeCreateReminders(sql, req, user);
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
    if (path === "/organize/apply" && m === "POST") return await routeOrganizeApply(sql, req, user);
    if (path === "/push/subscribe" && m === "POST") return await routeSubscribe(sql, req, user);
    if (path === "/push/unsubscribe" && m === "POST") return await routeUnsubscribe(sql, req, user);
    if (path === "/push/test" && m === "POST") return await routePushTest(sql, user);
    if (path === "/settings" && m === "PUT") return await routeSettings(sql, req, user);
    if (path === "/transcribe" && m === "POST") return await routeTranscribe(req);
    throw new HttpError(404, "not_found");
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.code, message: e.message }, e.status);
    if (e instanceof AiError) {
      const status = e.code === "ai_unavailable" ? 503 : e.code === "ai_rate_limited" ? 429 : 502;
      console.error("ai error", e.code, e.message);
      return json({ error: e.code, message: e.message }, status);
    }
    console.error("unhandled", e);
    return json({ error: "server_error", message: String(e).slice(0, 300) }, 500);
  }
}
