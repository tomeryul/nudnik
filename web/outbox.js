// Changes made without a connection. Each waits here, on the phone, in the order it was
// made, and goes to the server when the connection returns. Meanwhile the app shows it as
// done: applyOp does to the local list roughly what the server will do (the server's
// answer, read once everything was sent, is the one that stays).

const KEY = "nudnik.outbox";

/** A failure that means "no connection" (or a server that can't answer now), not "no". */
export function isOffline(e) {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return true;
  // A gateway that is down answers 502-504 without the function's JSON: that is "not now" too.
  return e?.code === "offline" || e?.status === 0 || (e?.status >= 500 && e?.code === "http_error");
}

export class Outbox {
  constructor(storage = globalThis.localStorage) {
    this.storage = storage;
    try { this.ops = JSON.parse(storage?.getItem(KEY)) || []; } catch { this.ops = []; }
    if (!Array.isArray(this.ops)) this.ops = [];
  }
  get size() { return this.ops.length; }
  save() {
    try {
      if (this.ops.length) this.storage?.setItem(KEY, JSON.stringify(this.ops));
      else this.storage?.removeItem(KEY);
    } catch { /* storage full or blocked: it still waits in memory */ }
  }
  add(op) {
    // The settings are sent whole: a newer change replaces one still waiting.
    if (op.kind === "settings") this.ops = this.ops.filter((x) => x.kind !== "settings");
    this.ops.push({ ...op, at: new Date().toISOString() });
    this.save();
  }
  peek() { return this.ops[0]; }
  shift() { this.ops.shift(); this.save(); }
  /** What is waiting for a reminder: the app marks it ("יישלח כשיחזור החיבור"). */
  waiting(id) { return this.ops.some((op) => op.id === id || op.items?.some((it) => it.id === id)); }
}

const copy = (x) => JSON.parse(JSON.stringify(x));

/** One item of a list: ids like the server's (8 letters and digits). */
const subId = () => Math.random().toString(36).slice(2, 10).padEnd(8, "0");
const asList = (v) => (Array.isArray(v) ? v : [])
  .map((x) => (typeof x === "string" ? { id: subId(), text: x, done: false } : { id: x.id || subId(), text: String(x.text || ""), done: x.done === true }))
  .filter((x) => x.text.trim());

/**
 * The list of reminders after `op`, as the server would leave it, near enough: done and
 * undone, "later", a new time, edits, a tick on the list, a delete, a new note. A repeating
 * reminder's next time, and anything Claude decides, come with the server's answer later.
 */
export function applyOp(reminders, op, now = new Date()) {
  const list = reminders.map((r) => r);
  const at = list.findIndex((r) => r.id === op.id);
  const nowIso = now.toISOString();
  if (op.kind === "delete") return at < 0 ? list : list.filter((r) => r.id !== op.id);
  if (op.kind === "create") {
    for (const it of op.items || []) {
      if (list.some((r) => r.id === it.id)) continue;
      const place = it.place && !it.due_at ? it.place : null;
      list.push({
        id: it.id, title: it.title, notes: it.notes ?? null, category_id: it.category_id ?? null,
        due_at: it.due_at ?? null, next_nag_at: it.done_at ? null : it.due_at ?? null, done_at: it.done_at ?? null,
        priority: it.priority || "normal", nag_every_min: it.nag_every_min ?? 10, nag_count: 0, last_nagged_at: null,
        repeat: null, place, subtasks: asList(it.subtasks), who: it.who || "me", mine: true, postponed: 0,
        source: it.source || "text", created_at: nowIso, nag_lines: [],
      });
    }
    return list;
  }
  if (op.kind === "note") {
    // A note written offline: Claude reads it once the connection is back. Till then, as written.
    if (at >= 0) return list;
    const lines = op.text.trim().split("\n");
    list.push({
      id: op.id, title: lines[0].slice(0, 300), notes: lines.slice(1).join("\n").trim() || null, category_id: null,
      due_at: null, next_nag_at: null, done_at: null, priority: "normal", nag_every_min: 10, nag_count: 0,
      repeat: null, place: null, subtasks: [], who: "me", mine: true, postponed: 0, source: "text",
      created_at: nowIso, nag_lines: [], unread: true,
    });
    return list;
  }
  if (at < 0) return list;
  const r = copy(list[at]);
  list[at] = r;
  if (op.kind === "progress") {
    // "מה התקדם?" without a connection: the words as they are, till Claude reads them.
    const words = op.text.replace(/\s+/g, " ").trim();
    r.progress = words.length > 80 ? `${words.slice(0, 79)}…` : words;
    r.progress_at = nowIso;
    return list;
  }
  if (op.kind !== "update") return list;
  const p = op.patch || {};
  for (const k of ["title", "notes", "priority", "nag_every_min", "category_id", "who"]) if (p[k] !== undefined) r[k] = p[k];
  if (p.subtasks !== undefined) r.subtasks = asList(p.subtasks);
  if (p.check) {
    const item = (r.subtasks || []).find((x) => x.id === p.check.id);
    if (item) {
      item.done = p.check.done !== false;
      if (item.done && r.subtasks.every((x) => x.done) && !r.done_at && p.done === undefined) {
        r.done_at = nowIso;
        r.next_nag_at = null;
      }
    }
  }
  const was = r.due_at;
  if (p.due_at !== undefined) {
    r.due_at = p.due_at;
    r.next_nag_at = p.due_at;
    r.nag_count = 0;
    if (p.due_at) r.place = null;
  }
  if (p.place !== undefined && p.place) Object.assign(r, { place: p.place, due_at: null, next_nag_at: null, repeat: null });
  if (p.done === true && !r.done_at) {
    r.done_at = nowIso;
    r.next_nag_at = null;
    r.done_by = "me";
  } else if (p.done === false && r.done_at) {
    r.done_at = null;
    r.done_by = null;
    r.next_nag_at = r.due_at && new Date(r.due_at) > now ? r.due_at : new Date(now.getTime() + 60_000).toISOString();
  }
  if (p.snooze_min !== undefined || p.snooze_until !== undefined) {
    const until = p.snooze_until ?? new Date(now.getTime() + Math.max(1, Number(p.snooze_min) || 10) * 60_000).toISOString();
    r.next_nag_at = until;
    if (!r.due_at || new Date(until) > new Date(r.due_at)) Object.assign(r, { due_at: until, nag_count: 0 });
  }
  // Put off once more ("תקוע?"), like the server counts it.
  if (!r.done_at && r.due_at && was && new Date(r.due_at) > new Date(was) && (p.due_at !== undefined || p.snooze_min !== undefined || p.snooze_until !== undefined)) {
    r.postponed = (r.postponed || 0) + 1;
  }
  return list;
}
