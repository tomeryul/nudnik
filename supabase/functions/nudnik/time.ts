// Time-zone helpers built on Intl, so they work in any Deno/edge runtime.

export function isValidTz(tz: unknown): tz is string {
  if (typeof tz !== "string" || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: number; // 0 = Sunday
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string) {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      weekday: "short",
    });
    formatters.set(tz, f);
  }
  return f;
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export function partsInTz(date: Date, tz: string): LocalParts {
  const out: Record<string, string> = {};
  for (const p of formatter(tz).formatToParts(date)) out[p.type] = p.value;
  return {
    year: Number(out.year),
    month: Number(out.month),
    day: Number(out.day),
    hour: Number(out.hour) % 24,
    minute: Number(out.minute),
    second: Number(out.second),
    weekday: WEEKDAYS.indexOf(out.weekday),
  };
}

function offsetMs(date: Date, tz: string): number {
  const p = partsInTz(date, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

const LOCAL_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;

export function isLocalDateTime(s: unknown): s is string {
  return typeof s === "string" && LOCAL_RE.test(s);
}

/** "2026-12-03T19:00" in `tz` → the matching instant. */
export function zonedToUtc(local: string, tz: string): Date {
  const m = LOCAL_RE.exec(local);
  if (!m) throw new Error(`bad local time: ${local}`);
  const guess = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  const off1 = offsetMs(new Date(guess), tz);
  let utc = guess - off1;
  const off2 = offsetMs(new Date(utc), tz);
  if (off2 !== off1) utc = guess - off2;
  return new Date(utc);
}

const pad = (n: number) => String(n).padStart(2, "0");

export function localDateStr(date: Date, tz: string): string {
  const p = partsInTz(date, tz);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

export function localDateTimeStr(date: Date, tz: string): string {
  const p = partsInTz(date, tz);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}`;
}

export function localMinutes(date: Date, tz: string): number {
  const p = partsInTz(date, tz);
  return p.hour * 60 + p.minute;
}

export function addDays(dateStr: string, n: number): string {
  const [y, m, d] = dateStr.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

export function hmToMinutes(hm: string): number {
  const [h, m] = hm.split(":").map(Number);
  return h * 60 + m;
}

export function isHm(s: unknown): s is string {
  return typeof s === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(s);
}

/**
 * If `now` falls inside the quiet window (which may wrap past midnight),
 * return the instant the window ends; otherwise null.
 */
export function quietWindowEnd(now: Date, tz: string, from: string, to: string): Date | null {
  const f = hmToMinutes(from);
  const t = hmToMinutes(to);
  if (f === t) return null;
  const mins = localMinutes(now, tz);
  const inside = f < t ? mins >= f && mins < t : mins >= f || mins < t;
  if (!inside) return null;
  const today = localDateStr(now, tz);
  const endDay = f > t && mins >= f ? addDays(today, 1) : today;
  return zonedToUtc(`${endDay}T${to}`, tz);
}

/** End of the local calendar day containing `now` (i.e. next local midnight). */
export function endOfLocalDay(now: Date, tz: string): Date {
  return zonedToUtc(`${addDays(localDateStr(now, tz), 1)}T00:00`, tz);
}
