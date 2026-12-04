// Demo backend: same interface as the real API, stored in localStorage.
// Used when no server is configured (e.g. a design preview).
import { heuristicParse, heuristicOrganize } from "./parse-heuristic.js";
import { leadTime, nowLocal, toLocalInput } from "./ui.js";

const STORE = "nudnik.demo";
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const uuid = () => crypto.randomUUID?.() ??
  "10000000-1000-4000-8000-100000000000".replace(/[018]/g, (c) =>
    (c ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (c / 4)))).toString(16));

const DEFAULT_SETTINGS = {
  nag_every_min: 10,
  quiet: { enabled: true, from: "22:30", to: "07:30" },
  summary: { enabled: true, at: "08:00" },
  heads_up: { enabled: true },
};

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
    next_nag_at: due, done_at: null, source: "text", created_at: at(-600), nag_lines: [], ...extra,
  });
  return {
    settings: DEFAULT_SETTINGS,
    categories: cats,
    reminders: [
      r("להתקשר לאמא", 1, at(-25), { nag_count: 3, last_nagged_at: at(-4), next_nag_at: at(6) }),
      r("לקנות חלב וביצים", 0, todayAt(18, 30), { notes: "חלב 3%, תריסר ביצים L" }),
      r("לשלוח הצעת מחיר ללקוח", 2, todayAt(16), { priority: "high" }),
      r("לקבוע טסט לרכב", 3, tomorrowAt(9)),
      r("לקנות מתנה ליום הולדת של נועה", 1, tomorrowAt(19)),
      r("להחליף פילטר במזגן", null, null),
      r("לאסוף כביסה מהמכבסה", null, at(-300), { done_at: at(-200), next_nag_at: null }),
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
    return {
      categories: this.cats(), reminders: this.db.reminders, settings: this.db.settings, tz: "Asia/Jerusalem",
      me: { name: this.db.name || null }, partner: null, invite: this.db.invite || null,
    };
  }
  async parse(text) {
    await wait(900);
    const items = heuristicParse(text, nowLocal(), this.db.categories).map((p) => ({
      ...p,
      due_at: p.due_local ? new Date(p.due_local).toISOString() : null,
    }));
    return { items, model: "demo" };
  }
  async createReminders(items) {
    const out = [];
    for (const it of items) {
      const category_id = it.category_id || (it.new_category ? this.ensureCat(it.new_category) : null);
      const r = {
        id: it.id || uuid(), title: it.title, notes: it.notes ?? null, category_id,
        due_at: it.due_at ?? null, priority: it.priority || "normal",
        nag_every_min: it.nag_every_min ?? this.db.settings.nag_every_min, nag_count: 0, last_nagged_at: null,
        next_nag_at: it.done_at ? null : it.due_at ?? null, done_at: it.done_at ?? null,
        source: it.source || "text", created_at: new Date().toISOString(), nag_lines: it.nag_lines || [],
      };
      this.db.reminders.push(r);
      out.push(r);
    }
    this.save();
    return { reminders: out, categories: this.cats() };
  }
  async updateReminder(id, patch) {
    const r = this.db.reminders.find((x) => x.id === id);
    if (!r) throw new Error("not found");
    const now = new Date();
    for (const k of ["title", "notes", "priority", "nag_every_min", "category_id"]) if (patch[k] !== undefined) r[k] = patch[k];
    if (patch.new_category) r.category_id = this.ensureCat(patch.new_category);
    if (patch.due_at !== undefined) { r.due_at = patch.due_at; r.next_nag_at = patch.due_at; r.nag_count = 0; }
    if (patch.heads_up === "off" || patch.heads_up === "auto") {
      Object.assign(r, { heads_up_state: patch.heads_up === "off" ? "off" : null, heads_up_at: null });
    } else if (patch.heads_up) {
      Object.assign(r, { heads_up_state: "set", heads_up_lead: patch.heads_up, heads_up_at: leadTime(r.due_at, patch.heads_up).toISOString() });
    }
    if (patch.done === true) { r.done_at = now.toISOString(); r.next_nag_at = null; }
    if (patch.done === false) { r.done_at = null; r.next_nag_at = r.due_at; }
    if (patch.snooze_min) r.next_nag_at = new Date(now.getTime() + patch.snooze_min * 60000).toISOString();
    if (patch.snooze_until) r.next_nag_at = patch.snooze_until;
    if ((patch.snooze_min || patch.snooze_until) && !r.due_at) r.due_at = r.next_nag_at;
    this.save();
    return { reminder: r, categories: this.cats() };
  }
  async deleteReminder(id) {
    const r = this.db.reminders.find((x) => x.id === id);
    this.db.reminders = this.db.reminders.filter((x) => x.id !== id);
    this.save();
    return { deleted: r };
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
  async subscribe() { return { ok: true }; }
  async unsubscribe() { return { ok: true }; }
  async testPush() { return { sent: 0, failed: 0, removed: 0, errors: ["demo"] }; }
  async saveSettings(settings) {
    this.db.settings = {
      ...this.db.settings, ...settings,
      quiet: { ...this.db.settings.quiet, ...(settings.quiet || {}) },
      summary: { ...this.db.settings.summary, ...(settings.summary || {}) },
      heads_up: { ...this.db.settings.heads_up, ...(settings.heads_up || {}) },
    };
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
