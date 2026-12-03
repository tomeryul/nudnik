// Phone call: the last step of escalation. A web push or a Telegram message
// can't ring through Silent or Focus; a phone call can, once the caller's
// number is saved as a contact with "Emergency Bypass" on. Twilio places the
// call and reads the reminder; pressing 1 marks it done, 2 snoozes it an hour.
//
// The Twilio account lives in function secrets (never in the app):
//   NUDNIK_TWILIO_SID, NUDNIK_TWILIO_TOKEN, NUDNIK_TWILIO_FROM (+1…, a number on that account)
// Optional: NUDNIK_CALL_VOICE (default Google.he-IL-Standard-A), NUDNIK_CALLS_PER_DAY (default 6).
import type { Sql } from "./db.ts";

export interface Twilio {
  sid: string;
  token: string;
  from: string;
}

export function twilio(): Twilio | null {
  const sid = Deno.env.get("NUDNIK_TWILIO_SID");
  const token = Deno.env.get("NUDNIK_TWILIO_TOKEN");
  const from = Deno.env.get("NUDNIK_TWILIO_FROM");
  return sid && token && from ? { sid, token, from } : null;
}

const apiBase = () => (Deno.env.get("NUDNIK_TWILIO_API") ?? "https://api.twilio.com").replace(/\/+$/, "");
const VOICE = () => Deno.env.get("NUDNIK_CALL_VOICE") ?? "Google.he-IL-Standard-A";
export const CALLS_PER_DAY = () => Number(Deno.env.get("NUDNIK_CALLS_PER_DAY") ?? 6);

/** E.164, or an Israeli local number (050-1234567) turned into one. */
export function normalizePhone(v: unknown): string | null {
  if (typeof v !== "string") return null;
  let s = v.replace(/[\s\-().‎‏]/g, "");
  if (s.startsWith("00")) s = "+" + s.slice(2);
  if (/^0[2-9]\d{7,8}$/.test(s)) s = "+972" + s.slice(1);
  return /^\+[1-9]\d{7,14}$/.test(s) ? s : null;
}

const xml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");

/** A short signature so only Twilio's call back for this reminder can act on it. */
export async function callSig(secret: string, reminderId: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`call:${reminderId}`)));
  return [...mac.slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const say = (text: string) => `<Say language="he-IL" voice="${xml(VOICE())}">${xml(text)}</Say>`;

/** What the phone says: the reminder twice, and the keys. */
export function callTwiml(title: string, answerUrl: string | null): string {
  const keys = answerUrl ? " לסימון בוצע הקישו 1. לדחייה בשעה הקישו 2." : "";
  const first = say(`שלום, כאן נודניק. ${title}.${keys}`);
  if (!answerUrl) return `<Response>${first}<Pause length="1"/>${say(`שוב: ${title}.`)}</Response>`;
  const gather = (inner: string) =>
    `<Gather input="dtmf" numDigits="1" timeout="6" action="${xml(answerUrl)}" method="POST">${inner}</Gather>`;
  return `<Response>${gather(first)}${gather(say(`שוב: ${title}.${keys}`))}${say("אחזור אליך שוב עוד מעט.")}</Response>`;
}

/** The answer to a key press, as TwiML. */
export function answerTwiml(text: string): string {
  return `<Response>${say(text)}</Response>`;
}

export class CallError extends Error {
  constructor(public status: number, public detail: string) {
    super(`twilio ${status}: ${detail}`);
  }
}

/** Places the call. Returns Twilio's call SID. */
export async function placeCall(t: Twilio, to: string, twiml: string): Promise<string> {
  const form = new URLSearchParams({ To: to, From: t.from, Twiml: twiml, Timeout: "30" });
  let res: Response;
  try {
    res = await fetch(`${apiBase()}/2010-04-01/Accounts/${encodeURIComponent(t.sid)}/Calls.json`, {
      method: "POST",
      headers: {
        authorization: `Basic ${btoa(`${t.sid}:${t.token}`)}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: form,
      signal: AbortSignal.timeout(10_000),
    });
  } catch (e) {
    throw new CallError(0, String(e).slice(0, 200));
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new CallError(res.status, String(data?.message ?? res.statusText).slice(0, 200));
  return String(data.sid ?? "");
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
