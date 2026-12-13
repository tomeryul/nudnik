// The weekly summary on Fridays ("סיכום השבוע"), by rules in code: no Claude, no tokens.
// tomer, Dec 13 2026: once a week, what was done, what keeps being put off, and what
// is maybe not needed anymore and could be deleted.
//
// The week is the seven days up to the moment it is made, so one Friday's summary
// picks up where the last one ended. Everything here is pure: app.ts reads the rows
// and keeps and sends what comes out.

export interface WeekDone {
  id: string;
  title: string;
  done_at: Date;
  priority: string;
  repeat: boolean;
}

export interface WeekOpen {
  id: string;
  title: string;
  due_at: Date | null;
  created_at: Date;
  updated_at: Date;
  postponed: number; // "אחר כך", or its time moved later by hand
  priority: string;
  repeat: boolean;
  place: string | null;
  mine: boolean; // made by this user: only they can delete it
  progress_at: Date | null;
}

/** Why a note is on the list: put off N times, late by N days, or sitting with no day for N days. */
export type Why = "postponed" | "overdue" | "forgotten";

export interface WeekItem {
  id: string;
  title: string;
  why: Why;
  n: number; // times put off, or days
}

export interface WeeklySummary {
  from: string; // ISO: where the week starts (seven days before it was made)
  to: string;
  done: { count: number; titles: string[]; last_week: number };
  postponed: WeekItem[]; // keeps being put off, or late for days
  stale: WeekItem[]; // maybe not needed anymore: worth deleting
}

const DAY = 86_400_000;
export const WEEK_RULES = {
  keepsPostponed: 2, // put off twice or more: "נדחה שוב ושוב"
  lingersDays: 3, // late three days or more, also "נדחה" (by being ignored)
  stalePostponed: 5, // put off five times: maybe it's not going to happen
  staleOverdueDays: 14, // two weeks late and nobody touched it
  staleUndatedDays: 21, // three weeks with no day, and not touched for two
  staleUntouchedDays: 14,
  recentDays: 7, // touched or updated this week: still alive, not a candidate
  maxItems: 6,
  maxTitles: 8,
};

const days = (a: Date, b: Date) => Math.floor((a.getTime() - b.getTime()) / DAY);

/** What the weekly summary says, for the week ending at `now`. */
export function weeklySummary(done: WeekDone[], lastWeek: number, open: WeekOpen[], now: Date): WeeklySummary {
  const R = WEEK_RULES;
  const from = new Date(now.getTime() - 7 * DAY);

  // Done: the same repeating note done four times is one name ("להשקות ×4").
  const groups = new Map<string, { title: string; n: number; high: boolean; repeat: boolean; last: number }>();
  for (const d of done) {
    const key = d.title.trim();
    const g = groups.get(key) ?? { title: key, n: 0, high: false, repeat: false, last: 0 };
    g.n++;
    g.high ||= d.priority === "high";
    g.repeat ||= d.repeat;
    g.last = Math.max(g.last, new Date(d.done_at).getTime());
    groups.set(key, g);
  }
  const titles = [...groups.values()]
    .sort((a, b) => Number(b.high) - Number(a.high) || Number(a.repeat) - Number(b.repeat) || b.last - a.last)
    .slice(0, R.maxTitles)
    .map((g) => (g.n > 1 ? `${g.title} ×${g.n}` : g.title));

  const recent = (d: Date | null) => d !== null && days(now, new Date(d)) < R.recentDays;
  const stale: WeekItem[] = [];
  const postponed: WeekItem[] = [];
  for (const r of open) {
    const late = r.due_at && new Date(r.due_at) < now ? days(now, new Date(r.due_at)) : 0;
    const age = days(now, new Date(r.created_at));
    const alive = recent(r.progress_at) || recent(r.updated_at);
    // Worth deleting: only notes of one's own (only the one who wrote it can delete it),
    // never an important one or a repeating one, and never one worked on this week.
    const candidate = r.mine && r.priority !== "high" && !r.repeat && !recent(r.progress_at);
    if (candidate && r.postponed >= R.stalePostponed) {
      stale.push({ id: r.id, title: r.title, why: "postponed", n: r.postponed });
    } else if (candidate && !alive && late >= R.staleOverdueDays) {
      stale.push({ id: r.id, title: r.title, why: "overdue", n: late });
    } else if (
      candidate && !alive && !r.due_at && !r.place && age >= R.staleUndatedDays &&
      days(now, new Date(r.updated_at)) >= R.staleUntouchedDays
    ) {
      stale.push({ id: r.id, title: r.title, why: "forgotten", n: age });
    } else if (r.postponed >= R.keepsPostponed) {
      postponed.push({ id: r.id, title: r.title, why: "postponed", n: r.postponed });
    } else if (late >= R.lingersDays) {
      postponed.push({ id: r.id, title: r.title, why: "overdue", n: late });
    }
  }
  const order: Record<Why, number> = { postponed: 0, overdue: 1, forgotten: 2 };
  const byWeight = (a: WeekItem, b: WeekItem) => order[a.why] - order[b.why] || b.n - a.n;
  return {
    from: from.toISOString(),
    to: now.toISOString(),
    done: { count: done.length, titles, last_week: lastWeek },
    postponed: postponed.sort(byWeight).slice(0, R.maxItems),
    stale: stale.sort(byWeight).slice(0, R.maxItems),
  };
}

const times = (n: number) => (n === 1 ? "פעם אחת" : n === 2 ? "פעמיים" : `${n} פעמים`);
/** "3 ימים", "שבועיים", "חודש": about how long, said the way people say it. */
export function spanText(d: number): string {
  if (d < 7) return d === 1 ? "יום" : d === 2 ? "יומיים" : `${d} ימים`;
  if (d < 28) {
    const w = Math.round(d / 7);
    return w === 1 ? "שבוע" : w === 2 ? "שבועיים" : `${w} שבועות`;
  }
  const m = Math.round(d / 30);
  return m <= 1 ? "חודש" : m === 2 ? "חודשיים" : `${m} חודשים`;
}

/** The reason in a few words, as the summary shows it next to the note. */
export function whyText(it: Pick<WeekItem, "why" | "n">): string {
  if (it.why === "postponed") return `נדחה ${times(it.n)}`;
  if (it.why === "overdue") return `באיחור של ${spanText(it.n)}`;
  return `בלי תאריך כבר ${spanText(it.n)}`;
}

const listOf = (names: string[], n: number) =>
  names.slice(0, n).join(", ") + (names.length > n ? ` ועוד ${names.length - n}` : "");

/**
 * The notification and the note on home, word for word. Null when there is nothing to
 * say: nothing done, nothing put off, nothing to clear.
 */
export function weeklyMessage(s: WeeklySummary): { title: string; body: string; url: string } | null {
  const { done, postponed, stale } = s;
  if (!done.count && !postponed.length && !stale.length) return null;
  const lines: string[] = [];
  if (done.count) {
    const head = done.count === 1 ? "פתק אחד נסגר השבוע" : `${done.count} פתקים נסגרו השבוע`;
    const more = done.last_week > 0 && done.count > done.last_week ? ", יותר משבוע שעבר 💪" : "";
    const others = done.count - Math.min(2, done.titles.length);
    const names = done.titles.slice(0, 2).join(", ") + (others > 0 ? ` ועוד ${others}` : "");
    lines.push(`✅ ${head}${more}: ${names}.`);
  }
  if (postponed.length) {
    const names = postponed.map((p) => `${p.title} (${whyText(p).replace(/^נדחה /, "")})`);
    lines.push(`🔁 נדחה שוב ושוב: ${listOf(names, 2)}.`);
  }
  if (stale.length) {
    lines.push(`🗑️ אולי כבר לא צריך: ${listOf(stale.map((p) => p.title), 2)}. למחוק?`);
  }
  return {
    title: "🗓️ סיכום השבוע",
    body: lines.join("\n"),
    url: postponed.length || stale.length ? "./?week=1" : "./",
  };
}
