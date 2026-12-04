// Phone call: the last step of escalation. If the reminder is still ignored
// after the Telegram messages, CallMeBot (a free service for personal use)
// rings the person on Telegram and reads the reminder aloud. A call rings for
// much longer than a notification and is hard to miss.
//
// No keys or account on the server: the person allows CallMeBot once (the login
// page below, or /start to @CallMeBot_API, the bot that places the calls) and
// gives their Telegram @username or phone number in Settings. CallMeBot reads the reminder's text, so only the title
// is sent. It is one-way: done/snooze stay on the Telegram buttons and in the app.
// On iPhone the call rings, but CallMeBot says Telegram may not play the voice.
//
// Budget: only calls that went out count, up to NUDNIK_CALLS_PER_DAY (12) a day by
// the person's own clock. Test calls have their own budget (NUDNIK_TEST_CALLS_PER_DAY,
// 5), so trying it out never uses up the day's real calls. Two calls to the same
// person are at least NUDNIK_CALL_GAP_SEC (90) apart: CallMeBot is a free, shared
// service and answers "Too many requests" to calls that come too close.
//
// Optional env: NUDNIK_CALL_VOICE (default he-IL-Standard-A) and the three above.
import type { Sql } from "./db.ts";

const apiBase = () => (Deno.env.get("NUDNIK_CALLMEBOT_API") ?? "https://api.callmebot.com").replace(/\/+$/, "");
const VOICE = () => Deno.env.get("NUDNIK_CALL_VOICE") ?? "he-IL-Standard-A";
const envNum = (name: string, fallback: number) => {
  const v = Deno.env.get(name);
  const n = Number(v);
  return v && Number.isFinite(n) && n >= 0 ? n : fallback;
};
export const CALLS_PER_DAY = () => envNum("NUDNIK_CALLS_PER_DAY", 12);
export const TEST_CALLS_PER_DAY = () => envNum("NUDNIK_TEST_CALLS_PER_DAY", 5);
export const CALL_GAP_SEC = () => envNum("NUDNIK_CALL_GAP_SEC", 90);

/** E.164, or an Israeli local number (050-1234567) turned into one. */
export function normalizePhone(v: unknown): string | null {
  if (typeof v !== "string") return null;
  let s = v.replace(/[\s\-().‎‏]/g, "");
  if (s.startsWith("00")) s = "+" + s.slice(2);
  if (/^0[2-9]\d{7,8}$/.test(s)) s = "+972" + s.slice(1);
  return /^\+[1-9]\d{7,14}$/.test(s) ? s : null;
}

/** Who CallMeBot calls: a Telegram "@username" or a phone number with its country code. */
export function normalizeCallee(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim().replace(/^https?:\/\/t\.me\//i, "@");
  const name = /^@?([A-Za-z][A-Za-z0-9_]{3,31})$/.exec(t);
  if (name && !/^\d/.test(name[1])) return `@${name[1]}`;
  return normalizePhone(t);
}

/**
 * What the call says (CallMeBot reads up to 256 characters, twice). Several
 * reminders due a call at once go in one call: "נודניק מזכיר: X. וגם: Y."
 */
export function callText(titles: string | string[]): string {
  const list = (Array.isArray(titles) ? titles : [titles]).map((t) => t.trim()).filter(Boolean);
  const cut = (t: string, max: number) => (t.length > max ? `${t.slice(0, max - 1)}…` : t);
  let text = `נודניק מזכיר: ${cut(list[0] ?? "", 200)}.`;
  for (const t of list.slice(1)) {
    const more = ` וגם: ${cut(t, 80)}.`;
    if (text.length + more.length > 256) break;
    text += more;
  }
  return text;
}

/** Where the person allows CallMeBot to contact them (a Telegram login), once. */
export const AUTH_URL = "https://api2.callmebot.com/txt/auth.php";

export class CallError extends Error {
  constructor(public status: number, public detail: string, public unauthorized = false) {
    super(`callmebot ${status}: ${detail}`);
  }
}

/**
 * CallMeBot answers 200 (not an error) when the person never allowed it:
 * "Authorization for user @x is not received. Warning! User not authorized."
 */
const NOT_AUTHORIZED = /not authorized|authorization\b.{0,80}\bnot received/i;

/**
 * Starts the call. CallMeBot answers with a small HTML page; a failure says "Error: …".
 * Returns the page's text (its own words on what it did), which is also logged: a
 * request it accepted can still not ring, and its answer is the only trace of why.
 */
export async function placeCall(callee: string, text: string): Promise<string> {
  const q = new URLSearchParams({ user: callee, text: text.slice(0, 256), lang: VOICE(), rpt: "2", cc: "missed" });
  let res: Response;
  try {
    res = await fetch(`${apiBase()}/start.php?${q}`, { signal: AbortSignal.timeout(15_000) });
  } catch (e) {
    throw new CallError(0, String(e).slice(0, 200));
  }
  const page = (await res.text().catch(() => ""))
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&")
    .replace(/\s+/g, " ").trim();
  console.log(`callmebot ${res.status}: ${page.slice(0, 300)}`);
  if (NOT_AUTHORIZED.test(page)) throw new CallError(res.status, "User not authorized", true);
  const error = /\bError:?\s*([^.]{0,160})/i.exec(page);
  if (!res.ok || error) throw new CallError(res.status, (error?.[1] ?? page).slice(0, 200));
  return page.slice(0, 300);
}

export type CallKind = "real" | "test";
/** ok: counted, go ahead. cap: the day's calls of this kind are used up. wait: the last call was a moment ago. */
export type SlotResult = "ok" | "cap" | "wait" | "gone";

/**
 * Takes one call from the person's budget for today (their own day), if there is
 * one left and their last call was long enough ago. Counted before the call so two
 * ticks can't both use the last one; give it back with refundCallSlot if the call
 * doesn't go out.
 */
export async function takeCallSlot(sql: Sql, userId: string, kind: CallKind = "real"): Promise<SlotResult> {
  const gap = CALL_GAP_SEC();
  const rows = kind === "real"
    ? await sql`
      update nudnik.users set
        call_count = case when call_day = (now() at time zone tz)::date then call_count + 1 else 1 end,
        call_day = (now() at time zone tz)::date,
        last_call_at = now()
      where id = ${userId}
        and (call_day is distinct from (now() at time zone tz)::date or call_count < ${CALLS_PER_DAY()})
        and (last_call_at is null or last_call_at <= now() - make_interval(secs => ${gap}))
      returning id`
    : await sql`
      update nudnik.users set
        test_call_count = case when test_call_day = (now() at time zone tz)::date then test_call_count + 1 else 1 end,
        test_call_day = (now() at time zone tz)::date,
        last_call_at = now()
      where id = ${userId}
        and (test_call_day is distinct from (now() at time zone tz)::date or test_call_count < ${TEST_CALLS_PER_DAY()})
        and (last_call_at is null or last_call_at <= now() - make_interval(secs => ${gap}))
      returning id`;
  if (rows.length) return "ok";
  const [u] = await sql`
    select last_call_at is not null and last_call_at > now() - make_interval(secs => ${gap}) as recent
    from nudnik.users where id = ${userId}`;
  if (!u) return "gone";
  return u.recent ? "wait" : "cap";
}

/**
 * The call didn't go out: it doesn't count. The time of the try stays, so the
 * next one keeps its distance (CallMeBot may have refused it for coming too soon).
 */
export async function refundCallSlot(sql: Sql, userId: string, kind: CallKind = "real"): Promise<void> {
  if (kind === "real") {
    await sql`
      update nudnik.users set call_count = greatest(call_count - 1, 0)
      where id = ${userId} and call_day = (now() at time zone tz)::date`;
  } else {
    await sql`
      update nudnik.users set test_call_count = greatest(test_call_count - 1, 0)
      where id = ${userId} and test_call_day = (now() at time zone tz)::date`;
  }
}

/** What Settings shows: calls placed today, the cap, and test calls left. */
export async function callUsage(sql: Sql, userId: string) {
  const [u] = await sql`
    select
      case when call_day = (now() at time zone tz)::date then call_count else 0 end as today,
      case when test_call_day = (now() at time zone tz)::date then test_call_count else 0 end as tests
    from nudnik.users where id = ${userId}`;
  return {
    today: Number(u?.today ?? 0),
    per_day: CALLS_PER_DAY(),
    tests_left: Math.max(0, TEST_CALLS_PER_DAY() - Number(u?.tests ?? 0)),
  };
}
