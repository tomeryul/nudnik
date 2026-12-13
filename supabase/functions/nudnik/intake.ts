// Notes that come in by themselves (tomer, Dec 13 2026), all free:
// - A calendar: the secret iCal link of a Google calendar (or any iCal link, like an
//   iCloud public calendar). The server reads it every few minutes; each event in the
//   next two weeks becomes a note, follows the event when it moves, goes away when the
//   event is cancelled, and closes itself when a timed event is over. No Claude.
// - Gmail: a small Apps Script in the user's own Google account (made in Settings)
//   posts the mail they star or label "נודניק"; Claude reads each one like a shared note.
// This file holds the parts without a database: reading the calendar, and the email text.
import ICAL from "npm:ical.js@2.2.1";
import { addDays, isValidTz, localDateStr, zonedToUtc } from "./time.ts";

/** Events this far ahead become notes (the week strip, and the week after it). */
export const CREATE_DAYS = 14;
/** An event that moves up to this far stays the same note; past it, the note goes until it comes near again. */
export const SEEN_DAYS = 60;
/** How long before a timed event its note comes, by default (like an appointment shared from another app). */
export const DEFAULT_LEAD = 60;
export const LEADS = [0, 10, 30, 60, 120] as const;
/** An all-day event's note: at this hour of its day. */
export const ALL_DAY_AT = "09:00";
const MAX_ICS = 8_000_000; // bytes
const MAX_ITER = 20_000; // times looked at per repeating event (every day for 50 years)

// ---------------------------------------------------------------- the link

/**
 * A calendar link as the server fetches it, or null. webcal:// (what iPhone and Outlook
 * hand out) is https. Only public https hosts: no addresses, no local names.
 */
export function calendarUrl(input: unknown): string | null {
  if (typeof input !== "string") return null;
  let s = input.trim();
  if (!s || s.length > 1000) return null;
  s = s.replace(/^webcals?:\/\//i, "https://");
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.username || u.password || (u.port && u.port !== "443")) return null;
  const host = u.hostname.toLowerCase();
  if (!host.includes(".") || host.endsWith(".local") || host.endsWith(".internal") || host === "localhost") return null;
  if (/^[\d.]+$/.test(host) || host.startsWith("[")) return null; // an IP address
  return u.href;
}

/** The link as Settings shows it: where it is, without the secret part. */
export function maskedUrl(url: string): string {
  try {
    const u = new URL(url);
    if (u.hostname === "calendar.google.com") return "Google Calendar";
    if (u.hostname.endsWith("icloud.com")) return "iCloud";
    if (u.hostname.includes("outlook")) return "Outlook";
    return u.hostname.replace(/^www\./, "");
  } catch {
    return "יומן";
  }
}

export class CalendarError extends Error {
  constructor(public code: "unreachable" | "not_found" | "denied" | "not_calendar" | "too_big", message?: string) {
    super(message ?? code);
  }
}

/** Fetches the calendar's text. Errors say what to tell the user (CalendarError). */
export async function fetchCalendar(url: string, timeoutMs = 15_000): Promise<string> {
  let res: Response;
  try {
    res = await fetch(url, {
      headers: { accept: "text/calendar, */*;q=0.5", "user-agent": "nudnik-calendar/1.0" },
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new CalendarError("unreachable", e instanceof Error ? e.message : String(e));
  }
  if (res.status === 404 || res.status === 410) {
    await res.body?.cancel();
    throw new CalendarError("not_found", `HTTP ${res.status}`);
  }
  if (res.status === 401 || res.status === 403) {
    await res.body?.cancel();
    throw new CalendarError("denied", `HTTP ${res.status}`);
  }
  if (!res.ok) {
    await res.body?.cancel();
    throw new CalendarError("unreachable", `HTTP ${res.status}`);
  }
  if (Number(res.headers.get("content-length") ?? 0) > MAX_ICS) {
    await res.body?.cancel();
    throw new CalendarError("too_big");
  }
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.length > MAX_ICS) throw new CalendarError("too_big");
  const text = new TextDecoder().decode(buf);
  if (!/BEGIN:VCALENDAR/i.test(text.slice(0, 2000))) throw new CalendarError("not_calendar");
  return text;
}

// ---------------------------------------------------------------- reading it

export interface CalEvent {
  key: string; // the event, and for a repeating one which time of it: stays the same when it moves
  title: string;
  location: string | null;
  allDay: boolean;
  start: Date; // all-day: the start of its day where the user is
  end: Date;
  date: string | null; // all-day: "YYYY-MM-DD"
  lastDate: string | null; // all-day, longer than a day: its last day
}

/**
 * A Google calendar's feed holds every event ever: only the ones that may still come are
 * read in full (one-time events from yesterday on, and repeating ones that haven't ended),
 * which keeps a calendar of many years well inside the function's time.
 */
export function trimCalendar(text: string, fromDate: string): string {
  const unfolded = text.replace(/\r?\n[ \t]/g, "");
  const from = fromDate.replaceAll("-", "");
  const out: string[] = [];
  let at = 0;
  for (;;) {
    const begin = unfolded.indexOf("BEGIN:VEVENT", at);
    if (begin < 0) {
      out.push(unfolded.slice(at));
      break;
    }
    const end = unfolded.indexOf("END:VEVENT", begin);
    if (end < 0) {
      out.push(unfolded.slice(at));
      break;
    }
    let stop = end + "END:VEVENT".length;
    out.push(unfolded.slice(at, begin));
    const block = unfolded.slice(begin, stop);
    if (mayCome(block, from)) out.push(block);
    else if (unfolded.startsWith("\r\n", stop)) stop += 2; // and its line break
    else if (unfolded[stop] === "\n") stop += 1;
    at = stop;
  }
  return out.join("");
}

function mayCome(block: string, from: string): boolean {
  const date = (name: string) => block.match(new RegExp(`^${name}[^:\\r\\n]*:(\\d{8})`, "m"))?.[1] ?? null;
  const rrule = block.match(/^RRULE:(.*)$/m)?.[1];
  if (rrule) {
    const until = rrule.match(/UNTIL=(\d{8})/)?.[1];
    return !until || until >= from;
  }
  const start = date("DTSTART"), moved = date("RECURRENCE-ID"), end = date("DTEND");
  return [start, moved, end].some((d) => d !== null && d >= from);
}

/** An ICAL time as a real moment: its own zone when the calendar defines it, otherwise the named one or the user's. */
function momentOf(t: ICAL.Time, tz: string): Date {
  if (t.zone === ICAL.Timezone.utcTimezone) return t.toJSDate();
  if (t.zone && t.zone !== ICAL.Timezone.localTimezone) return t.toJSDate();
  const tzid = (t as unknown as { timezone?: unknown }).timezone; // the TZID it was written with, when ical.js doesn't know it
  const named = typeof tzid === "string" && isValidTz(tzid) ? tzid : tz;
  return zonedToUtc(t.toString().slice(0, 16), named);
}

const dateOf = (t: ICAL.Time) => t.toString().slice(0, 10);

/**
 * The events from `now` to `until`, repeating ones as each of their times, without the
 * cancelled ones and the ones the calendar's owner declined.
 */
export function readCalendar(text: string, now: Date, until: Date, tz: string): { name: string | null; events: CalEvent[] } {
  const today = localDateStr(now, tz);
  const lastDay = localDateStr(until, tz);
  const comp = new ICAL.Component(ICAL.parse(trimCalendar(text, addDays(today, -1))));
  const name = String(comp.getFirstPropertyValue("x-wr-calname") ?? "").trim() || null;
  // Google names the main calendar by its owner's address: their own "declined" is skipped.
  const owner = name && /^[^@\s]+@[^@\s]+$/.test(name) ? name.toLowerCase() : null;
  for (const z of comp.getAllSubcomponents("vtimezone")) {
    try {
      const tzid = String(z.getFirstPropertyValue("tzid") ?? "");
      if (tzid && !ICAL.TimezoneService.has(tzid)) ICAL.TimezoneService.register(z);
    } catch { /* a zone it can't read: its times are read as the user's */ }
  }
  const masters = new Map<string, ICAL.Event>();
  const moved: ICAL.Event[] = [];
  const skipTo = ICAL.Time.fromJSDate(new Date(now.getTime() - 2 * 86_400_000), true);
  const stopAt = ICAL.Time.fromJSDate(new Date(until.getTime() + 2 * 86_400_000), true);
  for (const v of comp.getAllSubcomponents("vevent")) {
    try {
      fastForward(v, skipTo.toJSDate());
      const e = new ICAL.Event(v);
      if (!e.uid || !e.startDate) continue;
      if (e.isRecurrenceException()) moved.push(e);
      else masters.set(e.uid, e);
    } catch { /* one broken event doesn't stop the rest */ }
  }
  const lone: ICAL.Event[] = [];
  for (const ex of moved) {
    const m = masters.get(ex.uid);
    if (m && m.isRecurring()) m.relateException(ex);
    else lone.push(ex); // its series is gone or ended: it is an event of its own
  }

  const out: CalEvent[] = [];
  const take = (key: string, item: ICAL.Event, start: ICAL.Time, end: ICAL.Time | null) => {
    if (skipped(item, owner)) return;
    const allDay = start.isDate;
    let s: Date, e: Date, date: string | null = null, last: string | null = null;
    if (allDay) {
      date = dateOf(start);
      if (date < today || date > lastDay) return;
      s = zonedToUtc(`${date}T00:00`, tz);
      const endDate = end && end.isDate ? dateOf(end) : addDays(date, 1); // DTEND of an all-day event is the day after
      last = endDate > addDays(date, 1) ? addDays(endDate, -1) : null;
      e = zonedToUtc(`${endDate}T00:00`, tz);
    } else {
      s = momentOf(start, tz);
      if (s < now || s > until) return;
      e = end ? momentOf(end, tz) : s;
      if (e < s) e = s;
    }
    out.push({
      key,
      title: clean(item.summary, 300) || "אירוע ביומן",
      location: clean(item.location, 200),
      allDay,
      start: s,
      end: e,
      date,
      lastDate: last,
    });
  };

  for (const e of masters.values()) {
    try {
      if (!e.isRecurring()) {
        take(e.uid, e, e.startDate, e.endDate);
        continue;
      }
      // A series' times come in order from its first one: the ones before today are passed
      // over cheaply (a margin of two days covers any time zone), the first after the window ends it.
      const it = e.iterator();
      let n = 0;
      for (let next = it.next(); next; next = it.next()) {
        if (++n > MAX_ITER) break;
        if (next.compare(skipTo) < 0) continue;
        if (next.compare(stopAt) > 0) break;
        const d = e.getOccurrenceDetails(next);
        take(`${e.uid}|${d.recurrenceId.toString()}`, d.item, d.startDate, d.endDate);
      }
    } catch (err) {
      console.error("calendar: an event couldn't be read", e.uid, err);
    }
  }
  for (const ex of lone) {
    try {
      take(`${ex.uid}|${ex.recurrenceId.toString()}`, ex, ex.startDate, ex.endDate);
    } catch { /* skip it */ }
  }
  return { name, events: out.sort((a, b) => a.start.getTime() - b.start.getTime()) };
}

/**
 * A daily or weekly series that started years ago would be walked time by time from its
 * first one: its start moves forward by whole periods to just before today instead, which
 * gives the same times from there on (the times before are never read). Not one that
 * ends after a number of times (COUNT), which counts from its real start.
 */
function fastForward(v: ICAL.Component, before: Date) {
  const rule = v.getFirstPropertyValue("rrule") as ICAL.Recur | null;
  if (!rule || rule.count || (rule.freq !== "DAILY" && rule.freq !== "WEEKLY")) return;
  const dtstart = v.getFirstProperty("dtstart");
  const start = dtstart?.getFirstValue() as ICAL.Time | null;
  if (!dtstart || !start) return;
  const days = (rule.freq === "WEEKLY" ? 7 : 1) * (rule.interval || 1);
  const periods = Math.floor((before.getTime() - start.toJSDate().getTime()) / (days * 86_400_000)) - 1;
  if (periods < 1) return;
  for (const name of ["dtstart", "dtend"]) {
    const prop = v.getFirstProperty(name);
    const t = prop?.getFirstValue() as ICAL.Time | null;
    if (!prop || !t) continue;
    const moved = t.clone();
    moved.adjust(periods * days, 0, 0, 0);
    prop.setValue(moved);
  }
}

function skipped(e: ICAL.Event, owner: string | null): boolean {
  const status = String(e.component.getFirstPropertyValue("status") ?? "").toUpperCase();
  if (status === "CANCELLED") return true;
  if (!owner) return false;
  for (const a of e.attendees ?? []) {
    const who = String(a.getFirstValue() ?? "").replace(/^mailto:/i, "").toLowerCase();
    if (who === owner && String(a.getParameter("partstat") ?? "").toUpperCase() === "DECLINED") return true;
  }
  return false;
}

function clean(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null;
  const t = v.replace(/\s+/g, " ").trim();
  if (!t) return null;
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

// ---------------------------------------------------------------- an event as a note

const HE_DAYS = ["ראשון", "שני", "שלישי", "רביעי", "חמישי", "שישי", "שבת"];
const hm = (d: Date, tz: string) =>
  new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(d);
function dayText(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  const wd = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return `יום ${HE_DAYS[wd]} ${d}.${m}`;
}

/** What the note says under its title: the day, the hours (or "כל היום") and where. */
export function eventNotes(ev: CalEvent, tz: string): string {
  const day = ev.allDay ? ev.date! : localDateStr(ev.start, tz);
  let when: string;
  if (ev.allDay) when = ev.lastDate ? `${dayText(day)} עד ${dayText(ev.lastDate)}` : `${dayText(day)}, כל היום`;
  else {
    const endDay = localDateStr(ev.end, tz);
    const to = ev.end.getTime() === ev.start.getTime() ? "" : endDay === day ? `–${hm(ev.end, tz)}` : ` עד ${dayText(endDay)} ${hm(ev.end, tz)}`;
    when = `${dayText(day)}, ${hm(ev.start, tz)}${to}`;
  }
  return ev.location ? `${when} · ${ev.location}` : when;
}

/**
 * When the note of an event comes: `lead` minutes before a timed one (now, when that has
 * passed), and at 09:00 on the day of an all-day one. Null: it already started.
 */
export function eventDue(ev: CalEvent, lead: number, now: Date, tz: string): Date | null {
  if (ev.allDay) {
    const at = zonedToUtc(`${ev.date}T${ALL_DAY_AT}`, tz);
    return at > now ? at : new Date(now.getTime() + 60_000);
  }
  if (ev.start <= now) return null;
  const at = new Date(ev.start.getTime() - lead * 60_000);
  return at > now ? at : new Date(Math.min(now.getTime() + 60_000, ev.start.getTime()));
}

export const isCalLead = (v: unknown): v is number => LEADS.includes(Number(v) as typeof LEADS[number]) && v !== null && v !== "";

// ---------------------------------------------------------------- Gmail

/** Which mail the script takes, as a Gmail search. */
export const MAIL_WHICH = {
  starred: "is:starred OR label:נודניק",
  label: "label:נודניק",
} as const;
export type MailWhich = keyof typeof MAIL_WHICH;
export const isMailWhich = (v: unknown): v is MailWhich => typeof v === "string" && Object.hasOwn(MAIL_WHICH, v);

export const MAX_MAIL = 4000; // characters of an email Claude reads (like a note)

/**
 * An email's text as Claude reads it: without the older messages quoted under a reply,
 * long tracking links or runs of empty lines, and no longer than MAX_MAIL.
 */
export function mailBody(body: string): string {
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  for (const line of lines) {
    const t = line.trim();
    // "On Tue, Dec 8, 2026 at 10:00 Dani <d@x.com> wrote:" / "בתאריך יום ג׳ … כתב/ה:" starts the quoted history.
    if (/^(On .{6,200} wrote:|ב?תאריך .{4,200} (?:כתב|כתבה|כתב\/ה|מאת).{0,40}:|-{2,}\s*Original Message\s*-{2,})$/i.test(t)) break;
    if (t.startsWith(">")) continue;
    out.push(line.replace(/https?:\/\/\S{100,}/g, "[קישור]").trimEnd());
  }
  const text = out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return text.length > MAX_MAIL ? `${text.slice(0, MAX_MAIL - 1)}…` : text;
}

/** The email as one text: who sent it, the subject, when (where the user is), and the body. */
export function mailText(m: { from: string; subject: string; date: Date | null; body: string }, tz: string): string {
  const head = [`מאת: ${m.from || "(לא ידוע)"}`, `נושא: ${m.subject || "(בלי נושא)"}`];
  if (m.date) head.push(`נשלח: ${dayText(localDateStr(m.date, tz))} ${m.date.getUTCFullYear()}, ${hm(m.date, tz)}`);
  return `${head.join("\n")}\n\n${mailBody(m.body) || "(אין טקסט)"}`;
}

/** A Gmail thread's id, as the script sends it, or null. */
export const gmailId = (v: unknown): string | null =>
  typeof v === "string" && /^[0-9a-f]{8,24}$/i.test(v.trim()) ? v.trim().toLowerCase() : null;

/** Opens the email in Gmail (the web, or the app when the phone hands the link to it). */
export const gmailLink = (thread: string) => `https://mail.google.com/mail/u/0/#all/${thread}`;

/** The sender's name, without the address ("Dani Cohen <d@x.com>" → "Dani Cohen"). */
export function senderName(from: string): string {
  const m = from.match(/^\s*"?([^"<]*?)"?\s*<[^>]+>\s*$/);
  const name = (m?.[1] ?? from).trim();
  return (name || from).slice(0, 80);
}
