// Phone call: the last step of escalation. If the reminder is still ignored
// after the Telegram messages, CallMeBot (a free service for personal use)
// rings the person on Telegram and reads the reminder aloud. A call rings for
// much longer than a notification and is hard to miss.
//
// No keys or account on the server: the person allows CallMeBot once (send
// /start to @CallMeBot_txtbot) and gives their Telegram @username or phone
// number in Settings. CallMeBot reads the reminder's text, so only the title
// is sent. It is one-way: done/snooze stay on the Telegram buttons and in the app.
// On iPhone the call rings, but CallMeBot says Telegram may not play the voice.
//
// Optional env: NUDNIK_CALL_VOICE (default he-IL-Standard-A), NUDNIK_CALLS_PER_DAY (default 6).
import type { Sql } from "./db.ts";

const apiBase = () => (Deno.env.get("NUDNIK_CALLMEBOT_API") ?? "https://api.callmebot.com").replace(/\/+$/, "");
const VOICE = () => Deno.env.get("NUDNIK_CALL_VOICE") ?? "he-IL-Standard-A";
export const CALLS_PER_DAY = () => Number(Deno.env.get("NUDNIK_CALLS_PER_DAY") ?? 6);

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

/** What the call says (CallMeBot reads up to 256 characters, twice). */
export function callText(title: string): string {
  const t = title.length > 200 ? `${title.slice(0, 199)}…` : title;
  return `נודניק מזכיר: ${t}.`;
}

export class CallError extends Error {
  constructor(public status: number, public detail: string) {
    super(`callmebot ${status}: ${detail}`);
  }
}

/** Starts the call. CallMeBot answers with a small HTML page; a failure says "Error: …". */
export async function placeCall(callee: string, text: string): Promise<void> {
  const q = new URLSearchParams({ user: callee, text: text.slice(0, 256), lang: VOICE(), rpt: "2", cc: "missed" });
  let res: Response;
  try {
    res = await fetch(`${apiBase()}/start.php?${q}`, { signal: AbortSignal.timeout(15_000) });
  } catch (e) {
    throw new CallError(0, String(e).slice(0, 200));
  }
  const page = (await res.text().catch(() => ""))
    .replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
  const error = /\bError:?\s*([^.]{0,160})/i.exec(page);
  if (!res.ok || error) throw new CallError(res.status, (error?.[1] ?? page).slice(0, 200));
}

/** Counts a call against the user's daily cap; false when the cap is reached. */
export async function takeCallSlot(sql: Sql, userId: string): Promise<boolean> {
  const [row] = await sql`
    update nudnik.users set
      call_count = case when call_day = current_date then call_count + 1 else 1 end,
      call_day = current_date
    where id = ${userId}
    returning call_count`;
  return Boolean(row) && row.call_count <= CALLS_PER_DAY();
}
