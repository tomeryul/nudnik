// Demo backend: same interface as the real API, stored in localStorage.
// Used when no server is configured (e.g. a design preview).
import { heuristicAsk, heuristicCommands, heuristicOrganize, heuristicParse, heuristicPlan, heuristicProgress, heuristicSteps } from "./parse-heuristic.js";
import { leadTime, nowLocal, PRIORITY_NAG, toLocalInput } from "./ui.js";

const STORE = "nudnik.demo";
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// The app changes what it gets (optimistic updates), so it gets copies, as from a server.
const copy = (x) => (x === undefined ? x : JSON.parse(JSON.stringify(x)));
const uuid = () => crypto.randomUUID?.() ??
  "10000000-1000-4000-8000-100000000000".replace(/[018]/g, (c) =>
    (c ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (c / 4)))).toString(16));

const DEFAULT_SETTINGS = {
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
const NESTED = ["quiet", "summary", "wrap", "weekly", "shabbat", "heads_up", "plan"];
const NEXT_STEP = "הצעד הבא: ";

// Repeating reminders, roughly: the server keeps the real rule (repeat.ts).
const DAY_NAMES = ["ראשון", "שני", "שלישי", "רביעי", "חמישי", "שישי", "שבת"];
const SPAN = { daily: ["יום", "יומיים", "ימים"], weekly: ["שבוע", "שבועיים", "שבועות"], monthly: ["חודש", "חודשיים", "חודשים"], yearly: ["שנה", "שנתיים", "שנים"] };
const everyText = (freq, n) => { const [one, two, many] = SPAN[freq]; return `כל ${n === 1 ? one : n === 2 ? two : `${n} ${many}`}`; };
function demoRule(input, dueIso) {
  if (!input?.freq) return null;
  const d = dueIso ? new Date(dueIso) : new Date();
  const every = Math.max(1, Number(input.every) || 1);
  const cal = input.cal === "hebrew" || input.hebrew ? "hebrew" : undefined;
  // Like the server: "every N days" counts from when it's done unless told otherwise.
  const asked = typeof input.from_done === "boolean" ? input.from_done : input.freq === "daily" && every >= 2;
  const from_done = asked && !cal && !(input.freq === "weekly" && (input.weekdays?.length ?? 0) > 1);
  const label = from_done ? `${everyText(input.freq, every)} מהביצוע`
    : cal ? "כל שנה, בתאריך העברי"
    : input.freq === "daily" ? everyText("daily", every)
    : input.freq === "weekly" ? (every === 2 ? `כל שבועיים, ביום ${DAY_NAMES[d.getDay()]}` : `כל יום ${DAY_NAMES[d.getDay()]}`)
    : input.freq === "monthly" ? `כל חודש ב־${d.getDate()}`
    : `כל שנה ב־${d.getDate()}.${d.getMonth() + 1}`;
  return { freq: input.freq, every, cal, weekdays: input.freq === "weekly" ? [d.getDay()] : undefined, from_done, label };
}
/** Counted from when it's done: the gap after `fromIso`'s day, at the series' hour (from `dueIso`). */
function demoFromDone(rule, dueIso, fromIso) {
  const due = new Date(dueIso);
  const d = new Date(fromIso);
  d.setHours(due.getHours(), due.getMinutes(), 0, 0);
  if (rule.freq === "daily") d.setDate(d.getDate() + rule.every);
  else if (rule.freq === "weekly") d.setDate(d.getDate() + 7 * rule.every);
  else if (rule.freq === "monthly") d.setMonth(d.getMonth() + rule.every);
  else d.setFullYear(d.getFullYear() + rule.every);
  return d.toISOString();
}
function demoNext(rule, dueIso) {
  const d = new Date(dueIso);
  const now = new Date();
  do {
    if (rule.freq === "daily") d.setDate(d.getDate() + rule.every);
    else if (rule.freq === "weekly") d.setDate(d.getDate() + 7 * rule.every);
    else if (rule.freq === "monthly") d.setMonth(d.getMonth() + rule.every);
    else d.setFullYear(d.getFullYear() + rule.every);
  } while (d <= now);
  return d.toISOString();
}
/** A list as the server keeps it: [{id, text, done}] (plain strings come from the parser). */
const subId = () => Math.random().toString(36).slice(2, 10).padEnd(8, "0");
const demoList = (v) => (Array.isArray(v) ? v : [])
  .map((x) => (typeof x === "string" ? { id: subId(), text: x, done: false }
    : { id: x.id || subId(), text: String(x.text || ""), done: x.done === true, ...(x.at ? { at: x.at } : {}) }))
  .filter((x) => x.text.trim()).slice(0, 60);

/** The first time of a new series with no time given: tomorrow at 09:00. */
const tomorrowNine = () => { const d = new Date(); d.setDate(d.getDate() + 1); d.setHours(9, 0, 0, 0); return d.toISOString(); };

function seed() {
  const now = Date.now();
  const at = (mins) => new Date(now + mins * 60000).toISOString();
  const tomorrowAt = (h, m = 0) => { const d = new Date(); d.setDate(d.getDate() + 1); d.setHours(h, m, 0, 0); return d.toISOString(); };
  const todayAt = (h, m = 0) => { const d = new Date(); d.setHours(h, m, 0, 0); if (d < new Date()) d.setTime(now + 3 * 36e5); return d.toISOString(); };
  const cats = [
    { id: uuid(), name: "קניות", emoji: "🛒", color: "green", sort: 1 },
    { id: uuid(), name: "משפחה", emoji: "💛", color: "pink", sort: 2 },
    { id: uuid(), name: "עבודה", emoji: "💼", color: "blue", sort: 3 },
    { id: uuid(), name: "רכב", emoji: "🚗", color: "gray", sort: 4 },
  ];
  const r = (title, catIdx, due, extra = {}) => ({
    id: uuid(), title, notes: null, category_id: catIdx === null ? null : cats[catIdx].id, due_at: due,
    priority: "normal", nag_every_min: 10, nag_count: 0, last_nagged_at: null,
    next_nag_at: due, done_at: null, source: "text", created_at: at(-600), nag_lines: [], subtasks: [], postponed: 0, ...extra,
  });
  return {
    settings: DEFAULT_SETTINGS,
    categories: cats,
    reminders: [
      r("להתקשר לאמא", 1, at(-25), { nag_count: 3, last_nagged_at: at(-4), next_nag_at: at(6) }),
      r("לקנות חלב וביצים", 0, todayAt(18, 30), { notes: "חלב 3%, תריסר ביצים L" }),
      r("לשלוח הצעת מחיר ללקוח", 2, todayAt(16), { priority: "high" }),
      r("לקבוע טסט לרכב", 3, tomorrowAt(9)),
      r("להוציא את הזבל", null, tomorrowAt(20), { repeat: demoRule({ freq: "weekly" }, tomorrowAt(20)) }),
      r("להוציא כביסה מהמכונה", null, null, { place: "arrive:home" }),
      r("לקנות מתנה ליום הולדת של נועה", 1, tomorrowAt(19)),
      r("לארוז לסופ״ש אצל ההורים", null, tomorrowAt(17), {
        subtasks: demoList(["חליפה ונעליים", "3 חולצות", "4 זוגות גרביים", "עדשות מגע + נוזל + קופסה", "מטען לטלפון", "משקפי שמש"])
          .map((x, i) => ({ ...x, done: i < 2 })),
      }),
      r("להחליף פילטר במזגן", null, null),
      // Put off three times: the note offers "תקוע?".
      r("לסדר את המחסן", null, at(-15), { nag_count: 1, last_nagged_at: at(-5), next_nag_at: at(5), postponed: 3 }),
      r("לאסוף כביסה מהמכבסה", null, at(-300), { done_at: at(-200), next_nag_at: null }),
      r("לשלם ארנונה", null, at(-60 * 24 * 33), { done_at: at(-60 * 24 * 32), next_nag_at: null, notes: "דרך האתר של העירייה" }),
    ],
  };
}

export class MockApi {
  constructor() {
    this.demo = true;
    try { this.db = JSON.parse(localStorage.getItem(STORE)); } catch { this.db = null; }
    if (!this.db) { this.db = seed(); this.save(); }
  }
  save() { try { localStorage.setItem(STORE, JSON.stringify(this.db)); } catch { /* ignore */ } }
  cats() { return [...this.db.categories].sort((a, b) => a.sort - b.sort); }
  ensureCat(c) {
    const ex = this.db.categories.find((x) => x.name === c.name);
    if (ex) return ex.id;
    const id = uuid();
    this.db.categories.push({ id, name: c.name, emoji: c.emoji, color: c.color || "blue", sort: this.db.categories.length + 1 });
    return id;
  }
  async config() { return { vapidPublicKey: null, ai: true, stt: false, model: "demo", demo: true }; }
  async session() { return { created: false, tz: "Asia/Jerusalem", settings: this.db.settings }; }
  async state() {
    await wait(120);
    return copy({
      categories: this.cats(), reminders: this.db.reminders, settings: this.db.settings, tz: "Asia/Jerusalem",
      me: { name: this.db.name || null }, partner: null, invite: this.db.invite || null,
      daily: this.db.daily || [], // the server's last morning/evening messages (seeded for previews)
      weekly: this.db.weekly || null, // the last Friday summary (seeded for previews)
      day_plan: this.dayPlan(),
      intake: this.intakeInfo(),
    });
  }
  /** This morning's plan (seeded for previews), as /state hands it: without what the undo keeps. */
  dayPlan() {
    const p = this.db.dayPlan;
    return p ? { ...p, moves: p.moves.map(({ was, ...m }) => m) } : null;
  }
  async undoPlan() {
    await wait(150);
    const p = this.db.dayPlan;
    if (!p || p.undone) throw Object.assign(new Error("no_plan"), { status: 404, code: "no_plan" });
    p.undone = true;
    const back = [];
    for (const m of p.moves) {
      const r = this.db.reminders.find((x) => x.id === m.id);
      if (!r || r.done_at || r.due_at !== m.to) continue;
      Object.assign(r, { due_at: m.from, next_nag_at: m.from, nag_count: m.was?.nag_count ?? 0 });
      back.push(r);
    }
    this.save();
    return copy({ reminders: back, kept: p.moves.length - back.length, day_plan: this.dayPlan() });
  }
  /** Roughly the server's rules (weekly.ts): done this week, put off again and again, maybe not needed. */
  async weekly() {
    await wait(200);
    const now = Date.now(), DAY = 864e5;
    const days = (t) => Math.floor((now - new Date(t).getTime()) / DAY);
    const done = this.db.reminders.filter((r) => r.done_at && days(r.done_at) < 7).sort((a, b) => new Date(b.done_at) - new Date(a.done_at));
    const lastWeek = this.db.reminders.filter((r) => r.done_at && days(r.done_at) >= 7 && days(r.done_at) < 14).length;
    const stale = [], postponed = [];
    const order = { postponed: 0, overdue: 1, forgotten: 2 };
    const byWeight = (a, b) => order[a.why] - order[b.why] || b.n - a.n;
    for (const r of this.db.reminders.filter((x) => !x.done_at)) {
      const late = r.due_at && new Date(r.due_at) < now ? days(r.due_at) : 0;
      const touched = days(r.updated_at || r.created_at) < 7;
      const candidate = r.priority !== "high" && !r.repeat;
      if (candidate && (r.postponed || 0) >= 5) stale.push({ id: r.id, title: r.title, why: "postponed", n: r.postponed });
      else if (candidate && !touched && late >= 14) stale.push({ id: r.id, title: r.title, why: "overdue", n: late });
      else if (candidate && !touched && !r.due_at && !r.place && days(r.created_at) >= 21) stale.push({ id: r.id, title: r.title, why: "forgotten", n: days(r.created_at) });
      else if ((r.postponed || 0) >= 2) postponed.push({ id: r.id, title: r.title, why: "postponed", n: r.postponed });
      else if (late >= 3) postponed.push({ id: r.id, title: r.title, why: "overdue", n: late });
    }
    const data = {
      from: new Date(now - 7 * DAY).toISOString(), to: new Date(now).toISOString(),
      done: { count: done.length, titles: [...new Set(done.map((r) => r.title))].slice(0, 8), last_week: lastWeek },
      postponed: postponed.sort(byWeight).slice(0, 6), stale: stale.sort(byWeight).slice(0, 6),
    };
    return copy({ data, title: "🗓️ סיכום השבוע", body: "", url: "./?week=1" });
  }
  async parse(text) {
    await wait(900);
    const open = this.db.reminders.filter((r) => !r.done_at).map((r) => ({
      id: r.id, title: r.title, due_local: r.due_at ? toLocalInput(new Date(r.due_at)) : null,
    }));
    const COMMAND = /(?:סיימתי|עשיתי|קניתי|שילמתי|התקשרתי|בוצע|תזיז|להזיז|תדחה|לדחות|תמחק|למחוק|תבטל|לבטל)/;
    const cmd = COMMAND.test(text) ? heuristicCommands(text, open, nowLocal()) : { actions: [], new_note: text };
    const actions = cmd.actions.map((a) => ({
      ...a, title: open.find((r) => r.id === a.reminder_id)?.title || "",
      due_at: a.due_local ? new Date(a.due_local).toISOString() : null,
    }));
    const items = (cmd.new_note ? heuristicParse(cmd.new_note, nowLocal(), this.db.categories) : []).map((p) => {
      let due_at = p.place ? null : p.due_local ? new Date(p.due_local).toISOString() : null;
      const repeat = p.place ? null : demoRule(p.repeat, due_at ?? tomorrowNine());
      if (repeat && !due_at) due_at = tomorrowNine();
      return { ...p, due_at, repeat };
    });
    return { items, actions, model: "demo" };
  }
  async createReminders(items) {
    const out = [];
    for (const it of items) {
      const category_id = it.category_id || (it.new_category ? this.ensureCat(it.new_category) : null);
      const place = it.place && !it.due_at ? it.place : null;
      let due = it.due_at ?? null;
      const repeat = place ? null : demoRule(it.repeat, due ?? tomorrowNine());
      if (repeat && !due) due = tomorrowNine();
      const r = {
        id: it.id || uuid(), title: it.title, notes: it.notes ?? null, category_id,
        due_at: due, repeat, place, priority: it.priority || "normal",
        nag_every_min: it.nag_every_min ?? (this.db.settings.nag_auto === false ? this.db.settings.nag_every_min
          : PRIORITY_NAG[it.priority] ?? PRIORITY_NAG.normal), nag_count: 0, last_nagged_at: null,
        next_nag_at: it.done_at ? null : due, done_at: it.done_at ?? null,
        source: it.source || "text", source_link: it.source_link || null, created_at: new Date().toISOString(), nag_lines: it.nag_lines || [],
        subtasks: demoList(it.subtasks), postponed: 0,
      };
      this.db.reminders.push(r);
      out.push(r);
    }
    this.save();
    return copy({ reminders: out, categories: this.cats() });
  }
  async updateReminder(id, patch, { putOff = true } = {}) {
    const r = this.db.reminders.find((x) => x.id === id);
    if (!r) throw new Error("not found");
    const now = new Date();
    const wasDue = r.due_at, wasDone = r.done_at;
    for (const k of ["title", "notes", "priority", "nag_every_min", "category_id"]) if (patch[k] !== undefined) r[k] = patch[k];
    if (patch.new_category) r.category_id = this.ensureCat(patch.new_category);
    let next, removed;
    // Like the server: the list as a whole, or one item ticked; the last one closes the reminder.
    if (patch.subtasks !== undefined) r.subtasks = demoList(patch.subtasks);
    if (patch.check) {
      const item = (r.subtasks || []).find((x) => x.id === patch.check.id);
      if (item) {
        item.done = patch.check.done !== false;
        if (item.done && r.subtasks.every((x) => x.done) && !r.done_at && patch.done === undefined) patch = { ...patch, done: true };
      }
    }
    // After "תקוע?", the next step follows the ticks.
    if ((patch.subtasks !== undefined || patch.check) && r.progress?.startsWith(NEXT_STEP)) {
      const next = (r.subtasks || []).find((x) => !x.done);
      r.progress = next ? NEXT_STEP + next.text : null;
    }
    // Like the server: an undo puts back where it stood and isn't a put-off.
    if (patch.restore) { putOff = false; if (patch.progress !== undefined) r.progress = patch.progress; }
    // Like the server: a planned list moves the note to its next step's time, when still ahead.
    if ((patch.subtasks !== undefined || patch.check) && !wasDone && !r.repeat && !r.place &&
      ["due_at", "snooze_min", "snooze_until", "repeat", "place", "done", "skip", "unskip"].every((k) => patch[k] === undefined)) {
      const at = (r.subtasks || []).find((x) => !x.done)?.at;
      if (at && new Date(at) > now && at !== r.due_at) Object.assign(r, { due_at: at, next_nag_at: at, nag_count: 0 });
    }
    if (patch.due_at !== undefined) {
      r.due_at = patch.due_at; r.next_nag_at = patch.due_at; r.nag_count = 0;
      if (patch.due_at) r.place = null;
      if (r.repeat && patch.repeat === undefined) r.repeat = patch.due_at ? demoRule(r.repeat, patch.due_at) : null;
    }
    if (patch.repeat !== undefined) {
      if (!r.due_at && patch.repeat) { r.due_at = tomorrowNine(); r.next_nag_at = r.due_at; }
      r.repeat = demoRule(patch.repeat, r.due_at);
      if (r.repeat) r.place = null;
    }
    if (patch.place !== undefined) {
      r.place = patch.place || null;
      if (r.place) Object.assign(r, { due_at: null, next_nag_at: null, repeat: null, nag_count: 0 });
    }
    if (patch.heads_up === "off" || patch.heads_up === "auto") {
      Object.assign(r, { heads_up_state: patch.heads_up === "off" ? "off" : null, heads_up_at: null });
    } else if (patch.heads_up) {
      Object.assign(r, { heads_up_state: "set", heads_up_lead: patch.heads_up, heads_up_at: leadTime(r.due_at, patch.heads_up).toISOString() });
    }
    if (patch.done === true && !r.done_at) {
      r.done_at = now.toISOString(); r.next_nag_at = null;
      if (r.repeat && r.due_at) {
        const due = r.repeat.from_done ? demoFromDone(r.repeat, r.due_at, now.toISOString()) : demoNext(r.repeat, r.due_at);
        next = {
          ...r, id: uuid(), due_at: due, next_nag_at: due, done_at: null, nag_count: 0, created_at: now.toISOString(),
          subtasks: (r.subtasks || []).map((x) => ({ ...x, done: false })),
        };
        this.db.reminders.push(next);
        r.series_next = next.id;
      }
    }
    if (patch.done === false && r.done_at) {
      r.done_at = null; r.next_nag_at = r.due_at;
      if (r.series_next) {
        const n = this.db.reminders.find((x) => x.id === r.series_next);
        if (n && !n.done_at && !n.nag_count) { this.db.reminders = this.db.reminders.filter((x) => x !== n); removed = n.id; }
        r.series_next = null;
      }
    }
    if (patch.skip && r.repeat && r.due_at && !r.done_at) {
      r.due_at = r.repeat.from_done ? demoFromDone(r.repeat, r.due_at, new Date(Math.max(now, new Date(r.due_at))).toISOString())
        : demoNext(r.repeat, r.due_at);
      r.next_nag_at = r.due_at; r.nag_count = 0;
      if (patch.subtasks === undefined) r.subtasks = (r.subtasks || []).map((x) => ({ ...x, done: false }));
    }
    if (patch.unskip && r.repeat && !r.done_at && patch.due_at === undefined && patch.skip === undefined) {
      r.due_at = patch.unskip; r.next_nag_at = patch.unskip; r.nag_count = 0;
    }
    // Like the server: "תקוע?" → a time to keep. This time's time, and the count starts over.
    if (patch.real_time && !r.done_at && patch.due_at === undefined && !patch.skip) {
      Object.assign(r, { due_at: patch.real_time, next_nag_at: patch.real_time, nag_count: 0, place: null, postponed: 0 });
    }
    if (patch.snooze_min || patch.snooze_until) {
      // Like the server: "later" puts it off to that time (never earlier than its own time).
      const until = patch.snooze_until || new Date(now.getTime() + patch.snooze_min * 60000).toISOString();
      r.next_nag_at = until;
      if (!r.due_at || new Date(until) > new Date(r.due_at)) Object.assign(r, { due_at: until, nag_count: 0 });
    }
    // Like the server: put off once more when its time moved later.
    if (putOff && !patch.real_time && !wasDone && !r.done_at && r.due_at && (!wasDue || new Date(r.due_at) > new Date(wasDue))
      && (patch.due_at !== undefined || patch.snooze_min || patch.snooze_until)) r.postponed = (r.postponed || 0) + 1;
    this.save();
    return copy({ reminder: r, next, removed, categories: this.cats() });
  }
  /** "תקוע?": steps by rough rules instead of Claude, into the list; the first one in half an hour. */
  async steps(id, body = {}) {
    if (body.plan) return this.plan(id);
    await wait(1100);
    const r = this.db.reminders.find((x) => x.id === id);
    if (!r) throw new Error("not found");
    const items = r.subtasks || [];
    const steps = heuristicSteps({ title: r.title, open_items: items.filter((x) => !x.done).map((x) => x.text) });
    const at = items.findIndex((x) => !x.done);
    const list = at < 0 ? [...items, ...steps] : [...items.slice(0, at), ...steps, ...items.slice(at + 1)];
    const first = new Date(Date.now() + 30 * 60000).toISOString();
    r.progress = NEXT_STEP;
    r.progress_at = new Date().toISOString();
    r.postponed = 0;
    const patch = { subtasks: list };
    if (!r.place && (!r.due_at || new Date(r.due_at) > new Date(first))) Object.assign(patch, r.repeat ? { snooze_until: first } : { due_at: first });
    const res = await this.updateReminder(id, patch, { putOff: false });
    return { ...res, steps, next_at: res.reminder.next_nag_at || res.reminder.due_at };
  }
  /** "לפרק לצעדים": steps with times by rough rules instead of Claude; the note comes up at the first. */
  async plan(id) {
    await wait(1100);
    const r = this.db.reminders.find((x) => x.id === id);
    if (!r) throw new Error("not found");
    const items = r.subtasks || [];
    const local = (iso) => toLocalInput(new Date(iso));
    const timed = !r.repeat && !r.place;
    const due = timed && r.due_at && new Date(r.due_at) > new Date() ? local(r.due_at) : null;
    const made = heuristicPlan({ title: r.title, open_items: items.filter((x) => !x.done).map((x) => x.text), due_local: due, timed }, local(new Date()))
      .map((s, i) => ({ id: subId(), text: s.text, done: false,
        ...(timed && (s.when || i === 0) ? { at: new Date(s.when || Date.now() + 30 * 60000).toISOString() } : {}) }));
    const at = items.findIndex((x) => !x.done);
    const list = at < 0 ? [...items, ...made] : [...items.slice(0, at), ...made, ...items.slice(at + 1)];
    r.progress = NEXT_STEP;
    r.progress_at = new Date().toISOString();
    r.postponed = 0;
    const res = await this.updateReminder(id, { subtasks: list }, { putOff: false });
    return { ...res, steps: made.map((x) => x.text), plan: made.map((x) => ({ text: x.text, at: x.at || null })), next_at: res.reminder.next_nag_at || res.reminder.due_at };
  }
  /** Like the server's search: every word in the title, notes or list. */
  async search(q) {
    await wait(150);
    const words = (q.toLowerCase().match(/[\p{L}\p{N}]+/gu) || []).filter((w) => w.length >= 2);
    if (!words.length) return { reminders: [] };
    const text = (r) => `${r.title} ${r.notes || ""} ${(r.subtasks || []).map((x) => x.text).join(" ")}`.toLowerCase();
    return copy({ reminders: this.db.reminders.filter((r) => words.every((w) => text(r).includes(w))) });
  }
  /** A question, read by rough rules (the server asks Claude). */
  async ask(text) {
    await wait(1000);
    const local = (iso) => (iso ? toLocalInput(new Date(iso)) : null);
    const open = this.db.reminders.filter((r) => !r.done_at);
    const done = this.db.reminders.filter((r) => r.done_at).sort((a, b) => b.done_at.localeCompare(a.done_at));
    const handles = [
      ...open.map((r, i) => ({ handle: `r${i + 1}`, id: r.id, title: r.title, due_local: local(r.due_at), done_local: null })),
      ...done.map((r, i) => ({ handle: `d${i + 1}`, id: r.id, title: r.title, due_local: local(r.due_at), done_local: local(r.done_at) })),
    ];
    const out = heuristicAsk(text, handles, nowLocal());
    const byHandle = new Map(handles.map((x) => [x.handle, x.id]));
    const find = (id) => this.db.reminders.find((r) => r.id === id);
    return copy({
      answer: out.answer,
      reminders: out.refs.map((h) => find(byHandle.get(h))).filter(Boolean),
      actions: out.actions.map((a) => ({
        reminder_id: byHandle.get(a.reminder), action: a.action, title: find(byHandle.get(a.reminder))?.title || "",
        due_at: a.due_local ? new Date(a.due_local).toISOString() : null,
      })).filter((a) => a.reminder_id),
    });
  }
  /** "מה התקדם?": like the server, but read by rough rules instead of Claude. */
  async progress(id, text) {
    await wait(900);
    const r = this.db.reminders.find((x) => x.id === id);
    if (!r) throw new Error("not found");
    const now = new Date();
    const out = heuristicProgress(text, r, nowLocal());
    const ahead = r.due_at && new Date(r.due_at) > now;
    let next = out.done ? null : out.next_local ? new Date(out.next_local)
      : ahead ? null : new Date(now.getTime() + 2 * 36e5);
    r.progress = out.status ?? r.progress ?? null;
    r.progress_at = now.toISOString();
    const patch = out.done ? { done: true } : !next ? {}
      : r.repeat ? { snooze_until: next.toISOString() } : { due_at: next.toISOString() };
    const res = await this.updateReminder(id, patch, { putOff: false });
    const at = out.done ? null : res.reminder.next_nag_at || res.reminder.due_at;
    return { ...res, done: out.done, status: out.status, next_at: at, kept: !out.done && !next };
  }
  async deleteReminder(id, following = false) {
    const r = this.db.reminders.find((x) => x.id === id);
    // Like the server: from a time of a series on, the times after it go too.
    const gone = [];
    for (let x = r; following && x?.series_next;) {
      x = this.db.reminders.find((y) => y.id === x.series_next);
      if (x) gone.push(x);
    }
    this.db.reminders = this.db.reminders.filter((x) => x.id !== id && !gone.includes(x));
    this.save();
    return { deleted: r, following: following ? gone : undefined };
  }
  async createCategory(c) { const id = this.ensureCat(c); this.save(); return { id, categories: this.cats() }; }
  async updateCategory(id, c) {
    const x = this.db.categories.find((k) => k.id === id);
    Object.assign(x, Object.fromEntries(Object.entries(c).filter(([, v]) => v !== undefined)));
    this.save();
    return { categories: this.cats() };
  }
  async deleteCategory(id) {
    this.db.categories = this.db.categories.filter((k) => k.id !== id);
    for (const r of this.db.reminders) if (r.category_id === id) r.category_id = null;
    this.save();
    return { categories: this.cats() };
  }
  async organize() {
    await wait(1400);
    const open = this.db.reminders.filter((r) => !r.done_at);
    return { plan: heuristicOrganize(open, this.db.categories) };
  }
  async usage() {
    // The demo never calls Claude.
    const zero = { calls: 0, input: 0, output: 0, cost: 0 };
    return { model: "demo", price: null, since: null, today: zero, month: zero, total: zero, kinds: [],
      app: { since: null, today: zero, month: zero, total: zero, tests: zero } };
  }
  async applyOrganize(plan) {
    const keyToId = new Map();
    for (const c of plan.categories) {
      if (c.existing_id) { keyToId.set(c.key, c.existing_id); continue; }
      keyToId.set(c.key, this.ensureCat(c));
    }
    for (const a of plan.assignments) {
      const r = this.db.reminders.find((x) => x.id === a.reminder_id);
      if (r) r.category_id = keyToId.get(a.category_key);
    }
    this.db.categories = this.db.categories.filter((c) => this.db.reminders.some((r) => r.category_id === c.id && !r.done_at));
    this.save();
    return this.state();
  }
  // Calendar and Gmail (the demo pretends: a few events of the coming days, and a code that is never used)
  intakeInfo() {
    const i = this.db.intake || {};
    const upcoming = this.db.reminders.filter((r) => r.source === "calendar" && !r.done_at && new Date(r.due_at) > new Date()).length;
    return {
      calendar: i.calendar ? { ...i.calendar, upcoming } : null,
      mail: i.mail ? { ...i.mail, count: this.db.reminders.filter((r) => r.source === "mail").length } : null,
    };
  }
  async connectCalendar(url) {
    await wait(700);
    if (!/^(https|webcals?):\/\/\S+\.\S+/.test(String(url).trim())) throw Object.assign(new Error("calendar_bad_url"), { code: "calendar_bad_url" });
    const now = new Date().toISOString();
    this.db.intake = { ...this.db.intake, calendar: { where: /icloud/.test(url) ? "iCloud" : "Google Calendar", name: null, lead: 60, status: "ok", last_sync_at: now, last_ok_at: now, since: now } };
    const day = (n, hh, mm = 0) => { const d = new Date(); d.setDate(d.getDate() + n); d.setHours(hh, mm, 0, 0); return d; };
    const days = ["ראשון", "שני", "שלישי", "רביעי", "חמישי", "שישי", "שבת"];
    const ev = (title, start, mins, where) => {
      const end = new Date(start.getTime() + mins * 60000);
      const hm = (d) => `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
      return {
        title, due_at: new Date(start.getTime() - 60 * 60000).toISOString(), source: "calendar",
        notes: `יום ${days[start.getDay()]} ${start.getDate()}.${start.getMonth() + 1}, ${hm(start)}–${hm(end)}${where ? ` · ${where}` : ""}`,
      };
    };
    const have = new Set(this.db.reminders.filter((r) => r.source === "calendar").map((r) => r.title));
    const items = [
      ev("תור לרופא שיניים", day(1, 10), 30, "מכבי, הרצל 5"),
      ev("פגישה עם רואה החשבון", day(2, 14, 30), 60, "זום"),
      ev("חוג ציור", day(3, 18), 90, null),
    ].filter((x) => !have.has(x.title));
    if (items.length) await this.createReminders(items);
    this.save();
    return { ok: true, created: items.length, intake: this.intakeInfo() };
  }
  async calendarLead(lead) {
    this.db.intake.calendar.lead = Number(lead);
    this.save();
    return { ok: true, intake: this.intakeInfo() };
  }
  async syncCalendar() {
    await wait(500);
    this.db.intake.calendar.last_sync_at = this.db.intake.calendar.last_ok_at = new Date().toISOString();
    this.save();
    return { ok: true, created: 0, updated: 0, removed: 0, closed: 0, intake: this.intakeInfo() };
  }
  async disconnectCalendar() { delete this.db.intake.calendar; this.save(); return { intake: this.intakeInfo() }; }
  async mailCode() {
    await wait(300);
    const now = new Date().toISOString();
    this.db.intake = { ...this.db.intake, mail: { which: this.db.intake?.mail?.which || "starred", status: null, last_seen_at: null, last_ok_at: null, since: now } };
    this.save();
    return { code: "ndm-demo-" + uuid().replace(/-/g, "").slice(0, 24), intake: this.intakeInfo() };
  }
  async mailWhich(which) { this.db.intake.mail.which = which; this.save(); return { intake: this.intakeInfo() }; }
  async disconnectMail() { delete this.db.intake.mail; this.save(); return { intake: this.intakeInfo() }; }
  async subscribe() { return { ok: true }; }
  async unsubscribe() { return { ok: true }; }
  async testPush() { return { sent: 0, failed: 0, removed: 0, errors: ["demo"] }; }
  async saveSettings(settings) {
    const next = { ...DEFAULT_SETTINGS, ...this.db.settings, ...settings };
    for (const k of NESTED) next[k] = { ...DEFAULT_SETTINGS[k], ...(this.db.settings[k] || {}), ...(settings[k] || {}) };
    this.db.settings = next;
    this.save();
    return { settings: this.db.settings };
  }
  async transcribe() { throw new Error("stt_unavailable"); }
  // נודניק לשניים needs a second phone, so the demo only shows the screens.
  async saveName(name) { this.db.name = name; this.save(); return { name }; }
  async invitePartner(name, partnerName) {
    this.db.name = name;
    this.db.invite = { name: partnerName || null, created_at: new Date().toISOString(), expires_at: new Date(Date.now() + 7 * 864e5).toISOString() };
    this.save();
    return { code: "K7MP-Q3XD", invite: this.db.invite, me: { name } };
  }
  async cancelInvite() { delete this.db.invite; this.save(); return { invite: null }; }
  async joinPartner() { throw new Error("demo"); }
  async unlinkPartner() { return { partner: null }; }
}

export { toLocalInput };
