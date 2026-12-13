// The morning plan ("סידור בוקר"): what was left undone on an earlier day moves by
// itself to a sensible time today, instead of waiting, overdue, to be stumbled on. And
// when the day has room, a note or two with no date gets a time today too. Fixed rules,
// no Claude, so it costs nothing and runs for everyone every morning.
//
// Sensible, by these rules:
// - A task keeps its own hour when that hour is still ahead today and isn't in the quiet
//   hours ("לשלם חשבון" at 18:00 yesterday is at 18:00 today).
// - A repeating one whose next time is today becomes that time (yesterday's 20:00 pill is
//   today's 20:00 pill), as it would at that hour anyway.
// - Anything else gets a free round hour between 09:00 and 20:00, at least 45 minutes
//   from now, the important ones first. Once every hour has something, they share.
// - A note with no date joins only a day that isn't full, only in a free hour, two at
//   most a morning: the important ones and the oldest first.
import { nextAfter, type Repeat } from "./repeat.ts";

export interface PlanItem {
  id: string;
  title: string;
  due_local: string | null; // "YYYY-MM-DDTHH:mm" in the user's zone, null: no date
  repeat: Repeat | null;
  place: string | null; // reminded on arriving or leaving, not by the clock
  priority: string; // high | normal | low
  created_at: string; // ISO
}

export interface PlanMove {
  id: string;
  /** left: undone on an earlier day · series: a repeating one's own time today · undated: had no date */
  kind: "left" | "series" | "undated";
  to_local: string; // "YYYY-MM-DDTHH:mm"
}

export interface PlanOptions {
  undated: boolean; // give a few notes with no date a time too
  quiet: { enabled: boolean; from: string; to: string };
}

export const PLAN = {
  firstHour: 9, // the first slot of the day
  lastHour: 20, // the last one (the evening wrap-up comes at 21:00)
  lead: 45, // minutes: a slot is at least this far from now
  keepLead: 15, // minutes: a task's own hour is kept if it's at least this far from now
  undatedMax: 2, // notes with no date given a time in one morning
  dayFull: 5, // no note with no date joins a day with this many timed things already
};

/** Starts the plan's line in the morning message; the app shows the moves themselves in its place. */
export const PLAN_MARK = "↪️";

const RANK: Record<string, number> = { high: 0, normal: 1, low: 2 };
const rank = (p: string) => RANK[p] ?? 1;
const pad = (n: number) => String(n).padStart(2, "0");
const minutesOf = (local: string) => +local.slice(11, 13) * 60 + +local.slice(14, 16);
const hm = (s: string) => +s.slice(0, 2) * 60 + +s.slice(3, 5);

/** Whether a minute of the day falls in the quiet hours (which may wrap past midnight). */
export function inQuiet(min: number, quiet: PlanOptions["quiet"]): boolean {
  if (!quiet.enabled) return false;
  const f = hm(quiet.from), t = hm(quiet.to);
  if (f === t) return false;
  return f < t ? min >= f && min < t : min >= f || min < t;
}

/**
 * Today's plan: which of `items` (the user's open ones) move, and to when. `nowLocal` is
 * the user's "YYYY-MM-DDTHH:mm". Returns nothing for a task it can't place today (late at
 * night, every hour quiet): it stays where it was.
 */
export function planDay(items: PlanItem[], nowLocal: string, opts: PlanOptions): PlanMove[] {
  const today = nowLocal.slice(0, 10);
  const nowMin = minutesOf(nowLocal);
  // What already has a time today, by hour: a free hour is one with nothing in it.
  const busy = new Map<number, number>();
  const take = (local: string) => {
    const h = +local.slice(11, 13);
    busy.set(h, (busy.get(h) ?? 0) + 1);
  };
  for (const it of items) if (it.due_local?.slice(0, 10) === today) take(it.due_local);

  const slots: number[] = [];
  for (let h = Math.max(PLAN.firstHour, Math.ceil((nowMin + PLAN.lead) / 60)); h <= PLAN.lastHour; h++) {
    if (!inQuiet(h * 60, opts.quiet)) slots.push(h);
  }
  /** The first free hour, or (when `share`) the least taken one; null when none is left today. */
  const slot = (share: boolean): string | null => {
    const free = slots.find((h) => !busy.get(h));
    let h = free;
    if (h === undefined && share && slots.length) {
      h = slots.reduce((a, b) => ((busy.get(b) ?? 0) < (busy.get(a) ?? 0) ? b : a));
    }
    return h === undefined ? null : `${today}T${pad(h)}:00`;
  };

  const moves: PlanMove[] = [];
  const left = items
    .filter((it) => it.due_local && it.due_local.slice(0, 10) < today && !it.place)
    .sort((a, b) => rank(a.priority) - rank(b.priority) || a.due_local!.localeCompare(b.due_local!));

  // First the ones whose hour is already known: a series' own time today, or the task's own hour.
  const rest: PlanItem[] = [];
  for (const it of left) {
    const due = it.due_local!;
    if (it.repeat && !it.repeat.from_done) {
      let next = nextAfter(it.repeat, due);
      for (let i = 0; i < 400 && next.slice(0, 10) < today; i++) next = nextAfter(it.repeat, next);
      if (next.slice(0, 10) === today) {
        // Before now it rolls on by itself at the next tick (rollMissedRepeats).
        if (next > nowLocal) {
          moves.push({ id: it.id, kind: "series", to_local: next });
          take(next);
        }
        continue;
      }
    }
    const own = `${today}T${due.slice(11, 16)}`;
    const ownMin = minutesOf(own);
    if (ownMin >= nowMin + PLAN.keepLead && !inQuiet(ownMin, opts.quiet)) {
      moves.push({ id: it.id, kind: "left", to_local: own });
      take(own);
    } else rest.push(it);
  }
  // Then the rest, the important ones first, each to a free hour (or the least taken one).
  for (const it of rest) {
    const at = slot(true);
    if (!at) break;
    moves.push({ id: it.id, kind: "left", to_local: at });
    take(at);
  }

  if (opts.undated) {
    let timed = [...busy.values()].reduce((a, b) => a + b, 0);
    const undated = items
      .filter((it) => !it.due_local && !it.place)
      .sort((a, b) => rank(a.priority) - rank(b.priority) || a.created_at.localeCompare(b.created_at));
    let n = 0;
    for (const it of undated) {
      if (n >= PLAN.undatedMax || timed >= PLAN.dayFull) break;
      const at = slot(false);
      if (!at) break;
      moves.push({ id: it.id, kind: "undated", to_local: at });
      take(at);
      timed++;
      n++;
    }
  }
  return moves;
}

/** One line for the morning message: what moved, with each one's new hour. */
export function planLine(moves: { title: string; kind: string; to_local: string }[], max = 3): string {
  if (!moves.length) return "";
  const list = (xs: typeof moves) =>
    xs.slice(0, max).map((m) => `${m.title} (${m.to_local.slice(11, 16)})`).join(", ") +
    (xs.length > max ? ` ועוד ${xs.length - max}` : "");
  const byTime = [...moves].sort((a, b) => a.to_local.localeCompare(b.to_local));
  const left = byTime.filter((m) => m.kind !== "undated");
  const undated = byTime.filter((m) => m.kind === "undated");
  const parts: string[] = [];
  if (left.length) {
    parts.push(`${left.length === 1 ? "משימה אחת שנשארה פתוחה עברה להיום" : `${left.length} משימות שנשארו פתוחות עברו להיום`}: ${list(left)}`);
  }
  if (undated.length) {
    const and = left.length ? "ו" : "";
    parts.push(`${and}${undated.length === 1 ? "מצאתי זמן היום לפתק בלי תאריך" : `מצאתי זמן היום ל־${undated.length} פתקים בלי תאריך`}: ${list(undated)}`);
  }
  return `${PLAN_MARK} ${parts.join(". ")}.`;
}
