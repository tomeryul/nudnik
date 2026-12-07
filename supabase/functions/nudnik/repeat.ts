// Repeating reminders. A rule is kept with the reminder (column `repeat`, jsonb).
// It counts from the series' first date (`anchor`) at a fixed local time, so a
// reminder at 09:00 stays at 09:00 across daylight saving, "every 2 weeks" keeps
// its rhythm, and "the 31st" comes back to the 31st after a short month.
// A rule can instead count from when it was done (`from_done`): "every 29 days" done
// 3 days late comes back 29 days after that day, and until it's done it stays as it is.
import { anniversaryDate, hebrewDayMonthText, hebrewYearOf, hdateOf } from "./calendar.ts";
import { addDays } from "./time.ts";

export type Freq = "daily" | "weekly" | "monthly" | "yearly";
export const FREQS: Freq[] = ["daily", "weekly", "monthly", "yearly"];

export interface Repeat {
  freq: Freq;
  every: number; // 1 = every day/week/month/year, 2 = every other one, …
  weekdays?: number[]; // weekly: 0 = Sunday … 6 = Saturday
  cal?: "hebrew"; // yearly by the Hebrew calendar (birthdays, memorials, holidays)
  anchor: string; // YYYY-MM-DD, the first date
  time: string; // HH:mm
  day?: number; // monthly and yearly: the day of the month to come back to
  month?: number; // yearly: 1-12
  hday?: number; // Hebrew yearly: the original Hebrew date
  hmonth?: number;
  hyear?: number;
  label: string; // Hebrew, for the app and the Shortcut's notification
  from_done?: true; // the next time is counted from the day it was marked done (see nextFromDone)
}

const pad = (n: number) => String(n).padStart(2, "0");
const ms = (date: string) => Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10));
const weekday = (date: string) => new Date(ms(date)).getUTCDay();
const daysBetween = (a: string, b: string) => Math.round((ms(b) - ms(a)) / 86_400_000);
const daysInMonth = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const ymd = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`;

/** Adds `n` months to year/month (1-12). */
function addMonths(y: number, m: number, n: number): [number, number] {
  const t = (y * 12 + (m - 1)) + n;
  return [Math.floor(t / 12), (t % 12) + 1];
}

/** "כל יום", "כל 3 ימים", "כל שבועיים", "כל חודש"…: how often, with no day. */
function everyText(freq: Freq, n: number): string {
  const [one, two, many] = {
    daily: ["כל יום", "כל יומיים", "ימים"],
    weekly: ["כל שבוע", "כל שבועיים", "שבועות"],
    monthly: ["כל חודש", "כל חודשיים", "חודשים"],
    yearly: ["כל שנה", "כל שנתיים", "שנים"],
  }[freq];
  return n === 1 ? one : n === 2 ? two : `כל ${n} ${many}`;
}

/**
 * Whether a rule can count from when it's done: not one of several weekdays
 * ("בימים א׳, ג׳" is a fixed week) and not a Hebrew date (a birthday is on its day).
 */
export function canCountFromDone(r: { freq: Freq; weekdays?: number[]; cal?: string }): boolean {
  if (r.cal === "hebrew") return false;
  return r.freq !== "weekly" || (r.weekdays?.length ?? 0) <= 1;
}

const HE_DAYS = ["ראשון", "שני", "שלישי", "רביעי", "חמישי", "שישי", "שבת"];
const HE_DAY_LETTERS = ["א׳", "ב׳", "ג׳", "ד׳", "ה׳", "ו׳", "ש׳"];

export function repeatLabel(r: Omit<Repeat, "label">): string {
  const n = r.every;
  // Counted from when it was done: its day moves with that, so the label names no day.
  if (r.from_done) return `${everyText(r.freq, n)} מהביצוע`;
  if (r.freq === "daily") return n === 1 ? "כל יום" : n === 2 ? "כל יומיים" : `כל ${n} ימים`;
  if (r.freq === "weekly") {
    const days = r.weekdays?.length ? r.weekdays : [weekday(r.anchor)];
    const head = n === 1 ? "כל שבוע" : n === 2 ? "כל שבועיים" : `כל ${n} שבועות`;
    if (days.length === 7) return n === 1 ? "כל יום" : head;
    if (days.length === 1) return n === 1 ? `כל יום ${HE_DAYS[days[0]]}` : `${head}, ביום ${HE_DAYS[days[0]]}`;
    if (days.join() === "0,1,2,3,4" && n === 1) return "כל יום חול (א׳–ה׳)";
    return `${n === 1 ? "" : head + ", "}בימים ${days.map((d) => HE_DAY_LETTERS[d]).join(", ")}`;
  }
  if (r.freq === "monthly") {
    const head = n === 1 ? "כל חודש" : n === 2 ? "כל חודשיים" : `כל ${n} חודשים`;
    return `${head} ב־${r.day}`;
  }
  if (r.cal === "hebrew" && r.hday && r.hmonth && r.hyear) {
    return `כל שנה ב${hebrewDayMonthText(r.hday, r.hmonth, r.hyear)}`;
  }
  const head = n === 1 ? "כל שנה" : n === 2 ? "כל שנתיים" : `כל ${n} שנים`;
  return `${head} ב־${r.day}.${r.month}`;
}

/**
 * A full rule from what the app or the model sends ({ freq, every, weekdays, cal })
 * and the series' first time ("YYYY-MM-DDTHH:mm", local). Null when it isn't a rule.
 */
export function makeRepeat(input: unknown, dueLocal: string, keep?: Repeat | null): Repeat | null {
  if (!input || typeof input !== "object") return null;
  const raw = input as Record<string, unknown>;
  const freq = raw.freq as Freq;
  if (!FREQS.includes(freq)) return null;
  const every = Math.min(Math.max(Math.round(Number(raw.every ?? raw.interval ?? 1)) || 1, 1), 99);
  const [date, time] = dueLocal.split("T");
  const r: Omit<Repeat, "label"> = { freq, every, anchor: date, time };
  const days = (Array.isArray(raw.weekdays) ? raw.weekdays : [])
    .map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6);
  // Counted from when it's done: the day is wherever that lands, so it follows this time's date.
  const fromDone = raw.from_done === true &&
    canCountFromDone({ freq, weekdays: [...new Set(days)], cal: raw.cal === "hebrew" ? "hebrew" : undefined });
  if (fromDone) {
    r.from_done = true;
    keep = null;
  }
  if (freq === "weekly") {
    r.weekdays = [...new Set(days.length && !fromDone ? days : [weekday(date)])].sort();
  }
  if (freq === "monthly") r.day = keep?.freq === "monthly" && keep.day ? keep.day : +date.slice(8, 10);
  if (freq === "yearly") {
    if (raw.cal === "hebrew") {
      r.cal = "hebrew";
      r.every = 1;
      if (keep?.cal === "hebrew" && keep.hday && keep.hmonth && keep.hyear) {
        Object.assign(r, { hday: keep.hday, hmonth: keep.hmonth, hyear: keep.hyear });
      } else {
        const hd = hdateOf(date);
        Object.assign(r, { hday: hd.getDate(), hmonth: hd.getMonth(), hyear: hd.getFullYear() });
      }
    } else {
      r.day = keep?.freq === "yearly" && !keep.cal && keep.day ? keep.day : +date.slice(8, 10);
      r.month = keep?.freq === "yearly" && !keep.cal && keep.month ? keep.month : +date.slice(5, 7);
    }
  }
  return { ...r, label: repeatLabel(r) };
}

/** The first date of the series after `after` (YYYY-MM-DD). */
export function nextDate(r: Repeat, after: string): string {
  const from = after < r.anchor ? addDays(r.anchor, -1) : after; // never before the series starts
  if (r.freq === "daily") {
    const diff = daysBetween(r.anchor, addDays(from, 1));
    const k = Math.ceil(Math.max(diff, 0) / r.every) * r.every;
    return addDays(r.anchor, k);
  }
  if (r.freq === "weekly") {
    const days = r.weekdays?.length ? r.weekdays : [weekday(r.anchor)];
    const week0 = addDays(r.anchor, -weekday(r.anchor)); // the Sunday the series starts in
    for (let i = 1; i <= 7 * r.every + 7; i++) {
      const d = addDays(from, i);
      if (!days.includes(weekday(d))) continue;
      const weeks = Math.floor(daysBetween(week0, d) / 7);
      if (weeks % r.every === 0) return d;
    }
    return addDays(from, 7 * r.every); // unreachable with a valid rule
  }
  if (r.freq === "monthly") {
    const ay = +r.anchor.slice(0, 4), am = +r.anchor.slice(5, 7);
    const fy = +from.slice(0, 4), fm = +from.slice(5, 7);
    let i = (fy * 12 + fm) - (ay * 12 + am);
    i = Math.max(0, Math.floor(i / r.every) * r.every);
    for (let k = 0; k < 40; k++, i += r.every) {
      const [y, m] = addMonths(ay, am, i);
      const d = ymd(y, m, Math.min(r.day ?? 1, daysInMonth(y, m)));
      if (d > from) return d;
    }
  }
  if (r.cal === "hebrew" && r.hday && r.hmonth && r.hyear) {
    const hy = hebrewYearOf(from);
    for (let y = hy; y <= hy + 2; y++) {
      const d = anniversaryDate(r.hday, r.hmonth, r.hyear, y);
      if (d && d > from) return d;
    }
  }
  const ay = +r.anchor.slice(0, 4);
  for (let y = Math.max(ay, +from.slice(0, 4)); y <= +from.slice(0, 4) + r.every + 1; y++) {
    if ((y - ay) % r.every !== 0) continue;
    const m = r.month ?? 1;
    const d = ymd(y, m, Math.min(r.day ?? 1, daysInMonth(y, m)));
    if (d > from) return d;
  }
  return addDays(from, 365 * r.every);
}

/**
 * The next time of a rule counted from when it's done (`from_done`): `every` days,
 * weeks, months or years after the day it was done (`doneDate`, YYYY-MM-DD), at the
 * series' hour. Done 3 days late, it comes back 3 days later than the plan; done
 * early, earlier. A month after the 31st is the last day of a shorter month.
 */
export function nextFromDone(r: Repeat, doneDate: string): string {
  const n = r.every;
  let date: string;
  if (r.freq === "daily") date = addDays(doneDate, n);
  else if (r.freq === "weekly") date = addDays(doneDate, 7 * n);
  else {
    const [y, m] = addMonths(+doneDate.slice(0, 4), +doneDate.slice(5, 7), r.freq === "monthly" ? n : 12 * n);
    date = ymd(y, m, Math.min(+doneDate.slice(8, 10), daysInMonth(y, m)));
  }
  return `${date}T${r.time}`;
}

/** The next time of the series after the occurrence on `date`, as local "YYYY-MM-DDTHH:mm". */
export function nextLocal(r: Repeat, date: string): string {
  return `${nextDate(r, date)}T${r.time}`;
}

/**
 * The first time of the series later than `local` ("YYYY-MM-DDTHH:mm"). One time a day at
 * most, so this is the next day's time, unless `local` is earlier than the series' hour on
 * a day of the series: a time put off with "later" past midnight still has that day's own time ahead.
 */
export function nextAfter(r: Repeat, local: string): string {
  const date = local.slice(0, 10);
  const onDay = nextLocal(r, addDays(date, -1)); // the first time on `date` or later
  return onDay > local ? onDay : nextLocal(r, date);
}

/**
 * The latest occurrence at or before `nowLocal` ("YYYY-MM-DDTHH:mm"), starting
 * from the occurrence `dueLocal`. Equal to `dueLocal` when no later one has come.
 */
export function latestDue(r: Repeat, dueLocal: string, nowLocal: string): string {
  let cur = dueLocal;
  for (let i = 0; i < 1000; i++) {
    const next = nextAfter(r, cur);
    if (next > nowLocal) return cur;
    cur = next;
  }
  return cur;
}

/** A stored rule, checked (the column holds only what makeRepeat wrote, but be safe). */
export function asRepeat(v: unknown): Repeat | null {
  if (!v || typeof v !== "object") return null;
  const r = v as Repeat;
  if (!FREQS.includes(r.freq) || !/^\d{4}-\d{2}-\d{2}$/.test(r.anchor) || !/^\d{2}:\d{2}$/.test(r.time)) return null;
  return r;
}
