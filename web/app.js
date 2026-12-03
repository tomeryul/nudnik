// נודניק — main app: state, views, sheets.
import { api, ApiError, deviceTz, getKey, isDemo, newKey, setKey } from "./api.js";
import {
  closeSheet, copyText, dayDiff, formatAgo, formatDue, formatTime, formatToday, h, icon, isIOS,
  isStandalone, makeSheet, NAG_CHOICES, nagLabel, openMenu, openSheet, presetTime, toast, toLocalInput,
} from "./ui.js";
import { VoiceInput, voiceAvailable } from "./voice.js";
import { enablePush, pushStatus, registerServiceWorker, setBadge, syncPush } from "./push.js";

const $ = (sel) => document.querySelector(sel);
const CACHE = "nudnik.cache";
const DEFAULT_SETTINGS = {
  nag_every_min: 10,
  quiet: { enabled: true, from: "22:30", to: "07:30" },
  summary: { enabled: true, at: "08:00" },
};
const COLORS = ["red", "orange", "yellow", "green", "mint", "teal", "cyan", "blue", "indigo", "purple", "pink", "brown", "gray"];

const S = {
  config: null,
  categories: [],
  reminders: [],
  settings: DEFAULT_SETTINGS,
  tz: deviceTz(),
  tab: "home",
  catId: null,
  showDone: false,
  loaded: false,
  push: "unknown",
  joined: true,
  installGate: false,
};
const scrollPos = {};

// ============================================================ helpers
const catById = (id) => S.categories.find((c) => c.id === id) || null;
const catColor = (c) => (c ? `var(--c-${c.color || "gray"})` : "var(--accent)");
const isOverdue = (r, now = new Date()) => Boolean(r.due_at && !r.done_at && new Date(r.due_at) <= now);
const openReminders = () => S.reminders.filter((r) => !r.done_at);
const byDue = (a, b) =>
  (a.due_at ? new Date(a.due_at).getTime() : Infinity) - (b.due_at ? new Date(b.due_at).getTime() : Infinity) ||
  new Date(a.created_at) - new Date(b.created_at);

function prettyModel(id) {
  if (!id || id === "demo") return "הדגמה (ללא Claude)";
  const parts = id.replace(/^claude-/, "").split("-");
  const name = parts.shift();
  return `Claude ${name.charAt(0).toUpperCase()}${name.slice(1)} ${parts.join(".")}`.trim();
}

function errorText(e) {
  const code = e?.code || e?.message;
  return ({
    offline: "אין חיבור לאינטרנט",
    ai_unavailable: "Claude עוד לא מחובר (חסר מפתח API בשרת)",
    ai_auth: "מפתח ה־API של Claude לא תקין",
    ai_rate_limited: "Claude עמוס כרגע. אפשר לנסות שוב בעוד רגע",
    ai_daily_limit: "הגעת למכסה היומית של Claude",
    ai_refused: "Claude לא הצליח לעבד את זה",
    stt_unavailable: "תמלול בשרת לא מוגדר",
    stt_failed: "התמלול נכשל",
    mic_denied: "אין הרשאה למיקרופון",
    voice_unavailable: "הקלטה לא זמינה כאן. אפשר להשתמש במיקרופון של המקלדת",
    denied: "ההתראות חסומות בהגדרות המכשיר",
    dismissed: "ההתראות לא הופעלו",
  })[code] || "משהו השתבש. אפשר לנסות שוב";
}

function saveCache() {
  if (isDemo) return;
  try {
    localStorage.setItem(CACHE, JSON.stringify({ categories: S.categories, reminders: S.reminders, settings: S.settings }));
  } catch { /* storage full or blocked */ }
}
function loadCache() {
  if (isDemo) return;
  try {
    const c = JSON.parse(localStorage.getItem(CACHE));
    if (c) Object.assign(S, c, { loaded: true });
  } catch { /* ignore */ }
}
function upsertReminder(r) {
  const i = S.reminders.findIndex((x) => x.id === r.id);
  if (i >= 0) S.reminders[i] = { ...S.reminders[i], ...r };
  else S.reminders.push(r);
}
function updateBadge() {
  setBadge(S.reminders.filter((r) => isOverdue(r)).length);
}

function iconBtn(name, label, onclick) {
  return h("button", { class: "icon-btn", "aria-label": label, title: label, onclick }, icon(name));
}
function navBar({ title, lead = null, trail = [] }) {
  return h("header", { class: "navbar", "data-scrolled": "false" },
    h("div", { class: "navbar-lead" }, lead),
    h("div", { class: "navbar-title", "aria-hidden": "true" }, title),
    h("div", { class: "navbar-trail" }, trail));
}
function observeTitle(view) {
  view._io?.disconnect();
  const bar = view.querySelector(".navbar");
  const title = view.querySelector(".large-title");
  if (!bar || !title) return;
  view._io = new IntersectionObserver(([e]) => {
    bar.dataset.scrolled = String(!e.isIntersecting && e.boundingClientRect.top < 60);
  }, { rootMargin: "-44px 0px 0px 0px" });
  view._io.observe(title);
}
function listRow(...children) { return h("div", { class: "row" }, ...children); }

// ============================================================ navigation
const VIEWS = { home: "#view-home", cats: "#view-cats", cat: "#view-cat", settings: "#view-settings", join: "#view-join" };
function currentViewKey() {
  if (!S.joined) return "join";
  if (S.tab === "cats" && S.catId) return "cat";
  return S.tab;
}
function showView() {
  const key = currentViewKey();
  for (const [k, sel] of Object.entries(VIEWS)) $(sel).classList.toggle("active", k === key);
  $("#dock").hidden = key === "join";
  for (const t of document.querySelectorAll(".tab")) {
    if (t.dataset.tab === S.tab) t.setAttribute("aria-current", "page");
    else t.removeAttribute("aria-current");
  }
  render();
  scrollTo(0, scrollPos[key] ?? 0);
}
function navigate(change) {
  scrollPos[currentViewKey()] = scrollY;
  change();
  showView();
}
function switchTab(tab) {
  navigate(() => {
    if (S.tab === tab && tab === "cats") S.catId = null; // tapping the active tab pops to root
    S.tab = tab;
  });
}

function render() {
  const key = currentViewKey();
  if (key === "home") renderHome();
  else if (key === "cats") renderCats();
  else if (key === "cat") renderCategory();
  else if (key === "settings") renderSettings();
  else if (key === "join") renderJoin();
}

// ============================================================ reminder rows
function reminderRow(r, now, { showCategory = true } = {}) {
  const cat = catById(r.category_id);
  const overdue = isOverdue(r, now);
  const meta = [];
  if (r.done_at) meta.push(h("span", { class: "meta" }, `הושלם ${formatDue(r.done_at, now)}`));
  else if (r.due_at) {
    meta.push(h("span", { class: `meta ${overdue ? "overdue" : ""}` }, icon("clock"),
      overdue ? `${formatDue(r.due_at, now)} · לפני ${formatAgo(r.due_at, now)}` : formatDue(r.due_at, now)));
  }
  if (!r.done_at && r.nag_count > 0) {
    meta.push(h("span", { class: "pill nag", "aria-label": `${r.nag_count} נדנודים` }, icon("bell"), String(r.nag_count)));
  }
  if (showCategory && cat) meta.push(catPill(cat));
  const check = h("button", {
    class: `check ${r.done_at ? "on" : ""} ${r.priority === "high" && !r.done_at ? "high" : ""}`,
    style: { "--c": catColor(cat) },
    "aria-label": r.done_at ? `לסמן כלא בוצע: ${r.title}` : `לסמן כבוצע: ${r.title}`,
  }, icon("check"));
  const content = h("div", { class: "rrow-content" },
    check,
    h("div", { class: "rrow-main" },
      h("div", { class: "rrow-title" }, r.title),
      meta.length ? h("div", { class: "rrow-meta" }, meta) : null),
    r.priority === "high" && !r.done_at ? h("span", { class: "prio", "aria-label": "עדיפות גבוהה" }, "!!") : null);
  const row = h("div", { class: `rrow ${r.done_at ? "done" : ""}`, dataset: { id: r.id } },
    h("div", { class: "rrow-swipe lead", "aria-hidden": "true" }, icon("check"), r.done_at ? "לא בוצע" : "בוצע"),
    h("div", { class: "rrow-swipe trail", "aria-hidden": "true" }, "מחיקה", icon("trash")),
    content);
  check.addEventListener("click", (e) => { e.stopPropagation(); setDone(r.id, !r.done_at, row); });
  content.addEventListener("click", () => { if (!row.dataset.swiped) openDetail(r.id); });
  attachSwipe(row, content, {
    onLead: () => setDone(r.id, !r.done_at, row),
    onTrail: () => deleteReminder(r.id, row),
  });
  return row;
}

function catPill(cat) {
  return h("span", { class: "pill cat", style: { "--c": catColor(cat) } },
    cat.emoji ? h("span", { class: "pill-emoji", "aria-hidden": "true" }, cat.emoji) : null, cat.name);
}

function attachSwipe(row, content, { onLead, onTrail }) {
  const rtl = document.dir === "rtl";
  const lead = row.querySelector(".rrow-swipe.lead");
  const trail = row.querySelector(".rrow-swipe.trail");
  let x0 = 0, y0 = 0, dx = 0, active = false, decided = false, pid = null;
  content.addEventListener("pointerdown", (e) => {
    if (e.target.closest(".check")) return;
    x0 = e.clientX; y0 = e.clientY; dx = 0; active = true; decided = false; pid = e.pointerId;
  });
  content.addEventListener("pointermove", (e) => {
    if (!active || e.pointerId !== pid) return;
    const mx = e.clientX - x0, my = e.clientY - y0;
    if (!decided) {
      if (Math.abs(mx) < 10 && Math.abs(my) < 10) return;
      decided = true;
      if (Math.abs(my) >= Math.abs(mx)) { active = false; return; }
      try { content.setPointerCapture(pid); } catch { /* ignore */ }
      content.classList.add("dragging");
      row.dataset.swiped = "1";
    }
    dx = mx;
    const leadSide = rtl ? dx < 0 : dx > 0;
    lead.style.opacity = leadSide ? "1" : "0";
    trail.style.opacity = leadSide ? "0" : "1";
    content.style.transform = `translateX(${dx}px)`;
  });
  const end = () => {
    if (!active) return;
    active = false;
    if (!decided) return;
    content.classList.remove("dragging");
    const w = row.offsetWidth;
    const leadSide = rtl ? dx < 0 : dx > 0;
    if (Math.abs(dx) > w * 0.33) {
      content.style.transform = `translateX(${dx > 0 ? w : -w}px)`;
      setTimeout(() => (leadSide ? onLead : onTrail)(), 160);
    } else {
      content.style.transform = "";
    }
    setTimeout(() => { delete row.dataset.swiped; lead.style.opacity = "0"; trail.style.opacity = "0"; }, 320);
  };
  content.addEventListener("pointerup", end);
  content.addEventListener("pointercancel", end);
}

// ============================================================ actions
async function setDone(id, done, rowEl) {
  const r = S.reminders.find((x) => x.id === id);
  if (!r) return;
  const prev = { ...r };
  r.done_at = done ? new Date().toISOString() : null;
  if (done) r.next_nag_at = null;
  if (done && rowEl) {
    rowEl.querySelector(".check")?.classList.add("on");
    setTimeout(() => { rowEl.classList.add("leaving"); setTimeout(render, 400); }, 320);
  } else {
    render();
  }
  if (done) toast(`בוצע: ${r.title}`, { label: "ביטול", run: () => setDone(id, false) });
  updateBadge();
  saveCache();
  try {
    const res = await api.updateReminder(id, { done });
    upsertReminder(res.reminder);
    saveCache();
    if (!done) render();
  } catch (e) {
    Object.assign(r, prev);
    render();
    toast(errorText(e));
  }
}

async function snooze(id, patch, label) {
  try {
    const res = await api.updateReminder(id, patch);
    upsertReminder(res.reminder);
    saveCache();
    render();
    toast(`נודניק ${label}`);
  } catch (e) {
    toast(errorText(e));
  }
}

async function deleteReminder(id, rowEl) {
  const idx = S.reminders.findIndex((x) => x.id === id);
  if (idx < 0) return;
  const [r] = S.reminders.splice(idx, 1);
  if (rowEl) { rowEl.classList.add("leaving"); setTimeout(render, 400); } else render();
  updateBadge();
  saveCache();
  try {
    const res = await api.deleteReminder(id);
    const del = res.deleted || r;
    toast(`נמחק: ${r.title}`, {
      label: "ביטול",
      run: async () => {
        try {
          const out = await api.createReminders([{ ...del, id: del.id }]);
          out.reminders.forEach(upsertReminder);
          S.categories = out.categories;
          saveCache();
          render();
        } catch (e) { toast(errorText(e)); }
      },
    });
  } catch (e) {
    S.reminders.splice(idx, 0, r);
    render();
    toast(errorText(e));
  }
}

function snoozeMenu(anchor, id, after) {
  const at = (d) => ({ snooze_until: d.toISOString() });
  openMenu(anchor, [
    { label: "עוד 10 דקות", icon: "clock", run: () => { snooze(id, { snooze_min: 10 }, "בעוד 10 דקות"); after?.(); } },
    { label: "עוד 30 דקות", icon: "clock", run: () => { snooze(id, { snooze_min: 30 }, "בעוד חצי שעה"); after?.(); } },
    { label: "עוד שעה", icon: "clock", run: () => { snooze(id, { snooze_min: 60 }, "בעוד שעה"); after?.(); } },
    { label: "הערב ב־19:00", icon: "moon", run: () => { snooze(id, at(presetTime("evening")), `ב־${formatDue(presetTime("evening").toISOString())}`); after?.(); } },
    { label: "מחר ב־09:00", icon: "sun", run: () => { snooze(id, at(presetTime("tomorrow")), "מחר ב־09:00"); after?.(); } },
  ]);
}

// ============================================================ home
function groupReminders(now) {
  const groups = { overdue: [], today: [], tomorrow: [], later: [], undated: [] };
  for (const r of openReminders()) {
    if (!r.due_at) groups.undated.push(r);
    else if (new Date(r.due_at) <= now) groups.overdue.push(r);
    else {
      const d = dayDiff(new Date(r.due_at), now);
      (d === 0 ? groups.today : d === 1 ? groups.tomorrow : groups.later).push(r);
    }
  }
  for (const k of Object.keys(groups)) groups[k].sort(byDue);
  return [
    { key: "overdue", title: "באיחור", items: groups.overdue },
    { key: "today", title: "היום", items: groups.today },
    { key: "tomorrow", title: "מחר", items: groups.tomorrow },
    { key: "later", title: "בהמשך", items: groups.later },
    { key: "undated", title: "ללא מועד", items: groups.undated },
  ];
}

const SECTION_STYLE = {
  overdue: ["alert", "var(--c-red)"],
  today: ["sun", "var(--c-blue)"],
  tomorrow: ["calendar", "var(--c-orange)"],
  later: ["calendar", "var(--c-purple)"],
  undated: ["tray", "var(--c-gray)"],
  done: ["check", "var(--c-green)"],
  open: ["list", "var(--accent-fill)"],
};

function reminderSection(title, items, now, { key = "", showCategory = true } = {}) {
  const [sym, color] = SECTION_STYLE[key] || [];
  return h("section", { class: "section" },
    h("h2", { class: `section-header ${key === "overdue" ? "overdue" : ""}` },
      sym ? h("span", { class: "sec-icon", style: { background: color }, "aria-hidden": "true" }, icon(sym)) : null,
      h("span", { class: "sec-title" }, title), h("span", { class: "count" }, String(items.length))),
    h("div", { class: "rlist" }, items.map((r) => reminderRow(r, now, { showCategory }))));
}

function doneToggle(done, now, { showCategory = true } = {}) {
  if (!done.length) return [];
  const sorted = [...done].sort((a, b) => new Date(b.done_at) - new Date(a.done_at));
  return [
    h("div", { class: "show-done" },
      h("button", { class: "btn btn-plain btn-small", onclick: () => { S.showDone = !S.showDone; render(); } },
        S.showDone ? "הסתרת המשימות שהושלמו" : `הצגת ${done.length} שהושלמו`)),
    S.showDone ? reminderSection("הושלמו", sorted, now, { showCategory, key: "done" }) : null,
  ];
}

function banner(iconName, color, title, text, action) {
  const glyph = iconName === "app"
    ? h("img", { class: "banner-app", src: "icons/icon-192.png", alt: "" })
    : h("span", { class: "row-icon", style: { background: color } }, icon(iconName));
  return h("div", { class: "banner" },
    glyph,
    h("div", { class: "banner-text" }, h("strong", {}, title), h("span", {}, text)),
    action ? h("button", { class: "btn btn-prominent btn-small", onclick: action.run }, action.label) : null);
}

function banners() {
  const out = [];
  if (isDemo) {
    out.push(banner("sparkles", "var(--c-indigo)", "מצב הדגמה", "הנתונים נשמרים רק בדפדפן הזה, והמיון כאן בסיסי בלי Claude."));
    return out;
  }
  if (S.push === "needs-install") {
    out.push(banner("app", null, "להתקין על האייפון",
      "בספארי: כפתור השיתוף ⬆︎ ואז ״הוספה למסך הבית״. רק כך יגיעו ההתראות."));
  } else if (S.push === "default" || S.push === "off") {
    out.push(banner("bellRing", "var(--c-red)", "להפעיל התראות", "בלי התראות הנודניק לא יכול להציק 😉",
      { label: "הפעלה", run: onEnablePush }));
  } else if (S.push === "denied") {
    out.push(banner("bell", "var(--c-gray)", "ההתראות חסומות", "אפשר להפעיל אותן בהגדרות המכשיר ← התראות ← נודניק."));
  }
  if (S.config && S.config.ai === false) {
    out.push(banner("sparkles", "var(--c-indigo)", "Claude עוד לא מחובר",
      "התזכורות יישמרו כמו שהן עד שיוגדר מפתח ה־API בשרת."));
  }
  return out;
}

function progressRing(pct, label) {
  const r = 25, c = 2 * Math.PI * r;
  const svg = `<svg viewBox="0 0 64 64" aria-hidden="true"><circle cx="32" cy="32" r="${r}" class="ring-track"/>` +
    `<circle cx="32" cy="32" r="${r}" class="ring-value" stroke-dasharray="${c}" stroke-dashoffset="${c * (1 - pct)}"/></svg>`;
  return h("div", { class: "ring", html: svg }, h("span", { class: "ring-label" }, label));
}

/** The "today" summary at the top of the home screen. Tapping it opens the most pressing reminder. */
function todayHero(now) {
  const open = openReminders();
  const isToday = (iso) => iso && dayDiff(new Date(iso), now) === 0;
  const doneToday = S.reminders.filter((r) => r.done_at && isToday(r.done_at)).length;
  if (!open.length && !doneToday) return null;
  const overdue = open.filter((r) => isOverdue(r, now)).sort(byDue);
  const today = open.filter((r) => !isOverdue(r, now) && isToday(r.due_at)).sort(byDue);
  const left = overdue.length + today.length;
  const total = left + doneToday;
  const next = overdue[0] || today[0] || open.filter((r) => r.due_at).sort(byDue)[0] || null;
  const headline = left === 0
    ? (doneToday ? "הכל סגור להיום" : "אין משימות להיום")
    : left === 1 ? "נשארה משימה אחת להיום" : `נשארו ${left} משימות להיום`;
  const lines = [];
  if (overdue.length) lines.push(h("span", { class: "hero-line strong" }, icon("bellRing"),
    overdue.length === 1 ? "אחת באיחור, הנודניק כבר מציק" : `${overdue.length} באיחור, הנודניק כבר מציק`));
  if (next && !isOverdue(next, now)) lines.push(h("span", { class: "hero-line" }, icon("clock"),
    h("span", { class: "hero-ellipsis" }, `${formatDue(next.due_at, now)} · ${next.title}`)));
  else if (!overdue.length && !next) lines.push(h("span", { class: "hero-line" }, icon("tray"),
    `${open.length} בלי מועד, מחכות כשיתפנה זמן`));
  const label = total ? `${doneToday}/${total}` : "✓";
  const inner = [
    progressRing(total ? doneToday / total : 1, label),
    h("div", { class: "today-text" }, h("strong", {}, headline), ...lines),
  ];
  const target = overdue[0] || today[0] || next;
  return target
    ? h("button", { class: "today-hero", onclick: () => openDetail(target.id), "aria-label": `${headline}. פתיחת ${target.title}` }, ...inner)
    : h("div", { class: "today-hero" }, ...inner);
}

function renderHome() {
  const v = $(VIEWS.home);
  const now = new Date();
  const navbar = navBar({
    title: "תזכורות",
    trail: [iconBtn("ellipsis", "אפשרויות", (e) => openMenu(e.currentTarget, [
      { label: S.showDone ? "הסתרת שהושלמו" : "הצגת שהושלמו", icon: "eye", run: () => { S.showDone = !S.showDone; render(); } },
      { label: "סידור הקטגוריות עם Claude", icon: "sparkles", run: startOrganize },
    ]))],
  });
  const title = h("div", { class: "title-block" },
    h("h1", { class: "large-title t-large-title", id: "home-title" }, "תזכורות"),
    h("p", { class: "subtitle" }, formatToday()));
  const body = [...banners()];
  if (!S.loaded) {
    body.push(h("section", { class: "section" }, h("div", { class: "rlist" },
      [0, 1, 2].map(() => h("div", { class: "row" }, h("div", { class: "skeleton", style: { inlineSize: "26px", blockSize: "26px", borderRadius: "50%" } }),
        h("div", { style: { flex: "1" } }, h("div", { class: "skeleton", style: { inlineSize: "60%" } }), h("div", { class: "skeleton", style: { inlineSize: "35%", marginBlockStart: "8px", blockSize: "11px" } })))))));
  } else {
    const groups = groupReminders(now);
    body.push(todayHero(now));
    if (!groups.some((g) => g.items.length)) {
      body.push(h("div", { class: "empty" },
        h("img", { class: "empty-app", src: "icons/icon-192.png", alt: "" }),
        h("h2", {}, "אין תזכורות פתוחות"),
        h("p", {}, "מה צריך לזכור? אפשר לכתוב או להקליט, ו־Claude יסדר את השאר."),
        h("button", { class: "btn btn-prominent", onclick: () => openCompose() }, icon("plus"), "תזכורת חדשה")));
    }
    for (const g of groups) if (g.items.length) body.push(reminderSection(g.title, g.items, now, { key: g.key }));
    body.push(...doneToggle(S.reminders.filter((r) => r.done_at), now));
  }
  v.replaceChildren(navbar, title, ...body.filter(Boolean));
  observeTitle(v);
}

// ============================================================ categories
function renderCats() {
  const v = $(VIEWS.cats);
  const now = new Date();
  const counts = new Map();
  const late = new Map();
  for (const r of openReminders()) {
    const k = r.category_id || "none";
    counts.set(k, (counts.get(k) || 0) + 1);
    if (isOverdue(r, now)) late.set(k, (late.get(k) || 0) + 1);
  }
  const card = (id, c) => {
    const n = counts.get(id) || 0;
    const overdue = late.get(id) || 0;
    const nextUp = openReminders().filter((r) => (id === "none" ? !r.category_id : r.category_id === id)).sort(byDue)[0];
    return h("button", { class: "cat-card", style: { "--c": c ? catColor(c) : "var(--c-gray)" }, onclick: () => navigate(() => { S.catId = id; }) },
      h("div", { class: "cat-card-top" },
        h("span", { class: "cat-badge", "aria-hidden": "true" }, c ? c.emoji || "📌" : "📥"),
        h("span", { class: "cat-count" }, String(n))),
      h("span", { class: "cat-name" }, c ? c.name : "ללא קטגוריה"),
      overdue
        ? h("span", { class: "cat-sub overdue" }, `${overdue} באיחור`)
        : h("span", { class: "cat-sub" }, nextUp ? nextUp.title : "אין פתוחות"));
  };
  const cards = S.categories.map((c) => card(c.id, c));
  if (counts.get("none")) cards.push(card("none", null));
  const body = [
    h("div", { class: "ai-card" },
      h("span", { class: "ai-glyph" }, icon("sparkles")),
      h("div", { class: "banner-text" },
        h("strong", {}, "סידור חכם"),
        h("span", {}, "Claude ממיין כל תזכורת חדשה. אפשר גם לבקש ממנו לקבץ הכל מחדש.")),
      h("button", { class: "btn btn-tinted btn-small", onclick: startOrganize }, "לסדר")),
  ];
  if (cards.length) body.push(h("div", { class: "cat-grid" }, cards));
  else {
    body.push(h("div", { class: "empty" },
      h("div", { class: "empty-symbol" }, icon("grid")),
      h("h2", {}, "עוד אין קטגוריות"),
      h("p", {}, "כשמוסיפים תזכורות, Claude יוצר קטגוריות לבד לפי מה שקשור.")));
  }
  v.replaceChildren(
    navBar({ title: "קטגוריות", trail: [iconBtn("plus", "קטגוריה חדשה", () => openCategoryEditor(null))] }),
    h("div", { class: "title-block" },
      h("h1", { class: "large-title t-large-title", id: "cats-title" }, "קטגוריות"),
      h("p", { class: "subtitle" }, `${openReminders().length} תזכורות פתוחות`)),
    ...body);
  observeTitle(v);
}

function renderCategory() {
  const v = $(VIEWS.cat);
  const id = S.catId;
  const c = id === "none" ? null : catById(id);
  if (id !== "none" && !c) { S.catId = null; showView(); return; }
  const now = new Date();
  const name = c ? c.name : "ללא קטגוריה";
  const inCat = (r) => (id === "none" ? !r.category_id : r.category_id === id);
  const open = openReminders().filter(inCat).sort(byDue);
  const done = S.reminders.filter((r) => r.done_at && inCat(r));
  const back = h("button", { class: "icon-btn nav-back", onclick: () => navigate(() => { S.catId = null; }) },
    icon("back"), h("span", {}, "קטגוריות"));
  const trail = c ? [iconBtn("ellipsis", "אפשרויות", (e) => openMenu(e.currentTarget, [
    { label: "עריכת הקטגוריה", icon: "pencil", run: () => openCategoryEditor(c) },
    { label: "מחיקת הקטגוריה", icon: "trash", destructive: true, run: () => deleteCategory(c) },
  ]))] : [];
  const body = [];
  if (open.length) body.push(reminderSection("פתוחות", open, now, { showCategory: false, key: "open" }));
  else {
    body.push(h("div", { class: "empty" },
      h("div", { class: "empty-symbol" }, icon("check")),
      h("h2", {}, "הכל סגור כאן"),
      h("p", {}, "אין תזכורות פתוחות בקטגוריה הזאת.")));
  }
  body.push(...doneToggle(done, now, { showCategory: false }));
  v.replaceChildren(
    navBar({ title: `${c?.emoji ? c.emoji + " " : ""}${name}`, lead: back, trail }),
    h("div", { class: "title-block", style: { display: "flex", alignItems: "center", gap: "12px" } },
      h("span", { class: "cat-badge", style: { "--c": c ? catColor(c) : "var(--c-gray)", inlineSize: "48px", blockSize: "48px", fontSize: "25px" } }, c ? c.emoji || "📌" : "📥"),
      h("div", {}, h("h1", { class: "large-title t-large-title" }, name),
        h("p", { class: "subtitle" }, open.length ? `${open.length} פתוחות` : "אין פתוחות"))),
    ...body);
  observeTitle(v);
}

async function deleteCategory(c) {
  try {
    const res = await api.deleteCategory(c.id);
    S.categories = res.categories;
    for (const r of S.reminders) if (r.category_id === c.id) r.category_id = null;
    saveCache();
    navigate(() => { S.catId = null; });
    toast(`הקטגוריה ״${c.name}״ נמחקה. התזכורות שלה נשארו.`);
  } catch (e) { toast(errorText(e)); }
}

// ============================================================ settings
function selectRow(label, value, options, onChange, iconEl) {
  const sel = h("select", { class: "overlay-input", "aria-label": label },
    options.map(([v, l]) => h("option", { value: String(v), selected: String(v) === String(value) }, l)));
  sel.addEventListener("change", () => onChange(sel.value));
  const current = options.find(([v]) => String(v) === String(value));
  return h("label", { class: "row" }, iconEl, h("span", { class: "row-title" }, label),
    h("span", { class: "select-value" }, h("span", {}, current ? current[1] : ""), sel));
}
function switchRow(label, checked, onChange, iconEl) {
  const input = h("input", { type: "checkbox", role: "switch", class: "switch", checked, "aria-label": label });
  input.addEventListener("change", () => onChange(input.checked));
  return h("label", { class: "row" }, iconEl, h("span", { class: "row-title" }, label), input);
}
function timeRow(label, value, onChange) {
  const input = h("input", { type: "time", value, class: "overlay-input", "aria-label": label });
  input.addEventListener("change", () => input.value && onChange(input.value));
  return h("label", { class: "row" }, h("span", { class: "row-title" }, label),
    h("span", { class: "time-pill" }, value, input));
}
const settingIcon = (name, color) => h("span", { class: "row-icon", style: { background: color } }, icon(name));

let settingsTimer = 0;
function changeSettings(patch) {
  S.settings = {
    ...S.settings, ...patch,
    quiet: { ...S.settings.quiet, ...(patch.quiet || {}) },
    summary: { ...S.settings.summary, ...(patch.summary || {}) },
  };
  render();
  clearTimeout(settingsTimer);
  settingsTimer = setTimeout(async () => {
    try {
      const res = await api.saveSettings(S.settings, S.tz);
      S.settings = res.settings;
      saveCache();
    } catch (e) { toast(errorText(e)); }
  }, 400);
}

function renderSettings() {
  const v = $(VIEWS.settings);
  const s = S.settings || DEFAULT_SETTINGS;
  const pushLabel = {
    on: "פעילות", off: "כבויות", default: "כבויות", denied: "חסומות",
    "needs-install": "דורש התקנה", unsupported: "לא נתמך", unknown: "…",
  }[S.push];
  const pushFooter = {
    on: "אציק עד שמסמנים ״בוצע״: ההתראה הראשונה מגיעה בזמן, ואחריה תזכורות חוזרות.",
    "needs-install": "באייפון התראות עובדות רק כשהאפליקציה על מסך הבית: בספארי, כפתור השיתוף ⬆︎ ואז ״הוספה למסך הבית״.",
    denied: "ההתראות נחסמו. אפשר להפעיל אותן בהגדרות המכשיר ← התראות ← נודניק.",
    unsupported: "הדפדפן הזה לא תומך בהתראות פוש.",
  }[S.push] || "בלי התראות הנודניק לא יכול להציק.";
  const canEnable = ["default", "off"].includes(S.push) && !isDemo;
  const key = getKey() || "";

  const sections = [
    h("section", { class: "section" },
      h("h3", { class: "list-header" }, "התראות"),
      h("div", { class: "list" },
        h("div", { class: "row" }, settingIcon("bell", "var(--c-red)"), h("span", { class: "row-title" }, "התראות"),
          canEnable
            ? h("button", { class: "btn btn-prominent btn-small", onclick: onEnablePush }, "הפעלה")
            : h("span", { class: "row-value" }, pushLabel)),
        h("button", { class: "row action", disabled: S.push !== "on", onclick: onTestPush,
          style: S.push !== "on" ? { opacity: ".4" } : {} }, "שליחת התראת ניסיון")),
      h("p", { class: "list-footer" }, pushFooter)),

    h("section", { class: "section" },
      h("h3", { class: "list-header" }, "נודניק"),
      h("div", { class: "list" },
        selectRow("להציק שוב", s.nag_every_min, NAG_CHOICES.map((n) => [n, n === 0 ? "לא, פעם אחת מספיק" : nagLabel(n)]),
          (val) => changeSettings({ nag_every_min: Number(val) }), settingIcon("repeat", "var(--c-orange)")),
        switchRow("שעות שקט", s.quiet.enabled, (on) => changeSettings({ quiet: { enabled: on } }), settingIcon("moon", "var(--c-indigo)")),
        s.quiet.enabled ? timeRow("מ־", s.quiet.from, (val) => changeSettings({ quiet: { from: val } })) : null,
        s.quiet.enabled ? timeRow("עד", s.quiet.to, (val) => changeSettings({ quiet: { to: val } })) : null),
      h("p", { class: "list-footer" }, "בשעות השקט ההצקות החוזרות מחכות לבוקר. תזכורת שנקבעה לשעה מסוימת עדיין תגיע בזמן.")),

    h("section", { class: "section" },
      h("div", { class: "list" },
        switchRow("סיכום בוקר", s.summary.enabled, (on) => changeSettings({ summary: { enabled: on } }), settingIcon("sun", "var(--c-yellow)")),
        s.summary.enabled ? timeRow("בשעה", s.summary.at, (val) => changeSettings({ summary: { at: val } })) : null),
      h("p", { class: "list-footer" }, "הודעה אחת בבוקר עם כל מה שמחכה היום.")),

    h("section", { class: "section" },
      h("h3", { class: "list-header" }, "Claude"),
      h("div", { class: "list" },
        h("div", { class: "row" }, settingIcon("sparkles", "linear-gradient(135deg,#8B7CFF,#5A45E6)"),
          h("span", { class: "row-title" }, "מודל"), h("span", { class: "row-value" }, prettyModel(S.config?.model))),
        h("button", { class: "row action", onclick: startOrganize }, "לסדר את כל הקטגוריות מחדש")),
      h("p", { class: "list-footer" }, S.config?.ai === false
        ? "Claude עוד לא מחובר: צריך להוסיף את מפתח ה־API בהגדרות השרת."
        : "Claude מפצל כל פתק לתזכורות, מבין מתי, וממיין לקטגוריות לפי מה שקשור.")),
  ];
  if (!isDemo) {
    sections.push(h("section", { class: "section" },
      h("h3", { class: "list-header" }, "המכשירים שלי"),
      h("div", { class: "list" },
        h("div", { class: "row" }, settingIcon("link", "var(--c-gray)"), h("span", { class: "row-title nowrap" }, "הקוד האישי"),
          h("span", { class: "row-value", dir: "ltr" }, key ? `${key.slice(0, 5)}…${key.slice(-4)}` : "—"),
          h("button", { class: "btn btn-tinted btn-small", onclick: () => copyText(key).then(() => toast("הקוד הועתק")) }, "העתקה")),
        h("button", { class: "row action", onclick: () => openJoinSheet() }, "חיבור לחשבון ממכשיר אחר")),
      h("p", { class: "list-footer" }, "כדאי לשמור את הקוד במקום בטוח. איתו מחברים מכשיר נוסף או משחזרים את התזכורות.")));
  }
  sections.push(h("p", { class: "list-footer", style: { textAlign: "center", marginBlockEnd: "24px" } },
    `נודניק 1.0${isDemo ? " · מצב הדגמה" : ""}`));

  v.replaceChildren(
    navBar({ title: "הגדרות" }),
    h("div", { class: "title-block" }, h("h1", { class: "large-title t-large-title", id: "settings-title" }, "הגדרות")),
    ...sections);
  observeTitle(v);
}

async function onEnablePush() {
  if (!S.config?.vapidPublicKey) { toast("השרת עוד לא מוכן להתראות"); return; }
  try {
    await enablePush(api, S.config.vapidPublicKey);
    S.push = await pushStatus();
    render();
    toast("ההתראות פעילות 🔔");
  } catch (e) {
    S.push = await pushStatus();
    render();
    toast(errorText(e));
  }
}
async function onTestPush() {
  try {
    const res = await api.testPush();
    toast(res.sent ? "נשלחה התראת ניסיון" : "ההתראה לא נשלחה. אפשר לכבות ולהפעיל מחדש");
  } catch (e) { toast(errorText(e)); }
}

// ============================================================ compose sheet
let C = null;
function freshCompose() {
  return { phase: "input", text: "", items: [], source: "text", aiNote: null, voice: null, base: "" };
}
function openCompose() {
  if (!C || C.phase === "saving") C = freshCompose();
  if (C.phase === "listening") C.phase = "input";
  renderCompose();
  openSheet($("#sheet-compose"));
}
function closeCompose() {
  if (C?.voice && C.phase === "listening") C.voice.cancel();
  if (C && C.phase === "listening") C.phase = "input";
  closeSheet($("#sheet-compose"));
  if (C && (C.text.trim() || C.items.length) && C.phase !== "saving") toast("הטיוטה נשמרה");
  else C = null;
}

const EXAMPLES = [
  "להתקשר לאמא מחר בערב",
  "לקנות חלב וביצים בדרך הביתה",
  "לשלם ארנונה עד יום ראשון",
  "תור לרופא שיניים בעוד שעה",
];

function renderCompose() {
  const d = $("#sheet-compose");
  const reviewing = C.phase === "review" || C.phase === "saving";
  const busy = ["thinking", "transcribing", "saving"].includes(C.phase);
  const done = h("button", {
    class: "circle-btn primary", id: "compose-done", "aria-label": reviewing ? "שמירה" : "סידור עם Claude",
    onclick: submitCompose,
  }, busy ? h("span", { class: "spinner" }) : icon("check"));
  const head = h("div", { class: "sheet-head" },
    h("div", { class: "sheet-grabber" }),
    h("div", { class: "sheet-bar" },
      h("button", { class: "circle-btn", "aria-label": "סגירה", onclick: closeCompose }, icon("xmark")),
      h("h2", { id: "compose-title" }, reviewing ? (C.items.length > 1 ? `${C.items.length} תזכורות` : "תזכורת חדשה") : "תזכורת חדשה"),
      done));
  const body = h("div", { class: "sheet-body" });
  if (!reviewing) {
    const ta = h("textarea", {
      class: "compose-text", id: "compose-text", placeholder: "מה צריך לזכור?", rows: 4,
      "aria-label": "מה צריך לזכור", value: C.text, readOnly: C.phase === "thinking" || C.phase === "transcribing",
    });
    ta.addEventListener("input", () => { C.text = ta.value; syncComposeDone(); });
    ta.addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) submitCompose(); });
    const canVoice = voiceAvailable({ serverStt: S.config?.stt });
    const mic = h("button", {
      class: `mic ${C.phase === "listening" ? "recording" : ""}`, id: "compose-mic",
      "aria-label": C.phase === "listening" ? "סיום הקלטה" : "הקלטה",
      disabled: busy, onclick: toggleMic,
    }, icon(C.phase === "listening" ? "stop" : "mic"));
    const status = {
      input: ["הקלטה", canVoice ? "הקשה אחת כדי לדבר, עוד אחת לסיום" : "אפשר גם להכתיב עם המיקרופון שבמקלדת"],
      listening: ["מקשיב…", "הקשה על הריבוע לסיום"],
      transcribing: ["מתמלל…", "רגע אחד"],
      thinking: ["Claude מסדר…", "מפצל לתזכורות, מבין מתי ובוחר קטגוריה"],
    }[C.phase];
    body.append(h("div", { class: "compose-card" }, ta,
      h("div", { class: "compose-tools" }, mic,
        h("div", { class: "mic-status", id: "mic-status" }, h("strong", {}, status[0]), h("span", {}, status[1])))));
    if (C.phase === "thinking") {
      body.append(h("div", { class: "thinking" }, h("span", { class: "sparkle" }, icon("sparkles")), "Claude קורא ומסדר…"));
    } else if (C.phase === "input" && !C.text.trim()) {
      body.append(
        h("p", { class: "hint" }, "אפשר כמה דברים ביחד, עם זמן או בלי. Claude יפצל, יקבע מתי וימיין לקטגוריות."),
        h("div", { class: "examples" }, EXAMPLES.map((ex) =>
          h("button", { class: "chip", onclick: () => { C.text = ex; renderCompose(); $("#compose-text")?.focus(); } }, ex))));
    }
  } else {
    body.append(
      h("div", { class: "compose-card", style: { display: "flex", gap: "12px", alignItems: "flex-start" } },
        h("p", { style: { margin: 0, flex: 1, color: "var(--label-2)" } }, `״${C.text.trim()}״`),
        h("button", { class: "btn btn-plain btn-small", onclick: () => { C.phase = "input"; C.items = []; renderCompose(); } }, "עריכה")),
      h("div", { class: "proposals" }, C.items.map((it, i) => proposalRow(it, i))),
      h("p", { class: "ai-note" }, icon("sparkles"),
        C.aiNote || "סודר על ידי Claude · אפשר לשנות לפני השמירה"));
  }
  d.replaceChildren(head, body);
  syncComposeDone();
}

function syncComposeDone() {
  const btn = $("#compose-done");
  if (!btn || !C) return;
  const busy = ["thinking", "transcribing", "saving", "listening"].includes(C.phase);
  const ok = C.phase === "review" ? C.items.some((it) => it.title.trim()) : C.text.trim().length > 0;
  btn.disabled = busy || !ok;
}

function proposalRow(it, i) {
  const now = new Date();
  const title = h("input", { class: "proposal-title", value: it.title, "aria-label": "כותרת", maxLength: 300 });
  title.addEventListener("input", () => { it.title = title.value; syncComposeDone(); });

  const timeInput = h("input", { type: "datetime-local", class: "overlay-input", "aria-label": "מועד",
    value: it.due_at ? toLocalInput(new Date(it.due_at)) : "" });
  timeInput.addEventListener("change", () => {
    it.due_at = timeInput.value ? new Date(timeInput.value).toISOString() : null;
    renderCompose();
  });
  const overdue = it.due_at && new Date(it.due_at) <= now;
  const timeChip = h("label", { class: `chip ${it.due_at ? "" : "accent"} ${overdue ? "warn" : ""}` },
    icon("clock"), h("span", {}, it.due_at ? formatDue(it.due_at, now) : "הוספת זמן"), timeInput);

  const catOptions = [
    ...(it.new_category ? [["new", `✨ ${it.new_category.emoji || ""} ${it.new_category.name} (חדשה)`]] : []),
    ...S.categories.map((c) => [c.id, `${c.emoji || ""} ${c.name}`]),
    ["", "ללא קטגוריה"],
  ];
  const catSel = h("select", { class: "overlay-input", "aria-label": "קטגוריה" },
    catOptions.map(([v, l]) => h("option", { value: v, selected: v === it.catChoice }, l)));
  catSel.addEventListener("change", () => { it.catChoice = catSel.value; renderCompose(); });
  const chosen = it.catChoice === "new" ? { ...it.new_category } : catById(it.catChoice);
  const catChip = h("label", { class: "chip cat-chip", style: { "--c": chosen ? `var(--c-${chosen.color || "gray"})` : "var(--c-gray)" } },
    h("span", {}, chosen ? `${chosen.emoji ? chosen.emoji + " " : ""}${chosen.name}` : "ללא קטגוריה"), catSel);

  const nag = it.nag_every_min ?? S.settings.nag_every_min;
  const nagSel = h("select", { class: "overlay-input", "aria-label": "תדירות הצקה" },
    NAG_CHOICES.map((n) => h("option", { value: String(n), selected: n === nag }, n === 0 ? "פעם אחת" : nagLabel(n))));
  nagSel.addEventListener("change", () => { it.nag_every_min = Number(nagSel.value); renderCompose(); });
  const nagChip = h("label", { class: "chip" }, icon("bell"), h("span", {}, nag === 0 ? "פעם אחת" : nagLabel(nag)), nagSel);

  return h("div", { class: "proposal", style: { "--c": chosen ? `var(--c-${chosen.color || "gray"})` : "var(--c-gray)" } },
    h("div", { class: "proposal-main" }, title,
      h("div", { class: "proposal-chips" }, timeChip, catChip, it.due_at ? nagChip : null,
        it.priority === "high" ? h("span", { class: "chip warn" }, "‼︎ דחוף") : null)),
    C.items.length > 1
      ? h("button", { class: "proposal-x", "aria-label": `להסיר: ${it.title}`, onclick: () => { C.items.splice(i, 1); renderCompose(); } }, icon("xmark"))
      : null);
}

function fallbackItems(text) {
  return [{
    title: text.trim().slice(0, 300), notes: null, due_at: null, category_id: null, new_category: null,
    catChoice: "", priority: "normal", nag_every_min: null, nag_lines: [],
  }];
}

async function submitCompose() {
  if (!C) return;
  if (C.phase === "input") {
    const text = C.text.trim();
    if (!text) return;
    if (S.config && S.config.ai === false) {
      C.items = fallbackItems(text);
      C.aiNote = "Claude לא מחובר, אז נשמר כמו שכתבת. אפשר להוסיף זמן וקטגוריה.";
      C.phase = "review";
      renderCompose();
      return;
    }
    C.phase = "thinking";
    renderCompose();
    try {
      const res = await api.parse(text, S.tz);
      C.items = (res.items || []).map((it) => ({
        ...it, catChoice: it.category_id || (it.new_category ? "new" : ""),
      }));
      if (!C.items.length) C.items = fallbackItems(text);
      C.aiNote = null;
    } catch (e) {
      C.items = fallbackItems(text);
      C.aiNote = `${errorText(e)}. נשמר כמו שכתבת.`;
    }
    if (C.phase === "thinking") { C.phase = "review"; renderCompose(); }
    return;
  }
  if (C.phase === "review") {
    const items = C.items.filter((it) => it.title.trim()).map((it) => ({
      title: it.title.trim(),
      notes: it.notes,
      due_at: it.due_at,
      category_id: it.catChoice && it.catChoice !== "new" ? it.catChoice : null,
      new_category: it.catChoice === "new" ? it.new_category : null,
      priority: it.priority,
      nag_every_min: it.nag_every_min ?? S.settings.nag_every_min,
      nag_lines: it.nag_lines || [],
      source: C.source,
      raw_text: C.text,
    }));
    if (!items.length) return;
    C.phase = "saving";
    renderCompose();
    try {
      const res = await api.createReminders(items);
      res.reminders.forEach(upsertReminder);
      S.categories = res.categories;
      saveCache();
      const first = res.reminders[0];
      const msg = res.reminders.length > 1
        ? `נוספו ${res.reminders.length} תזכורות`
        : `נוסף: ${first.title}${first.due_at ? " · " + formatDue(first.due_at) : ""}`;
      C = null;
      closeSheet($("#sheet-compose"));
      render();
      updateBadge();
      toast(msg);
    } catch (e) {
      C.phase = "review";
      renderCompose();
      toast(errorText(e));
    }
  }
}

async function toggleMic() {
  if (!C) return;
  if (C.phase === "listening") {
    const voice = C.voice;
    C.phase = voice.mode === "record" ? "transcribing" : "input";
    renderCompose();
    try {
      const text = await voice.stop();
      if (!C) return;
      if (voice.mode !== "live" && text) C.text = `${C.base} ${text}`.trim();
      if (text) C.source = "voice";
      C.phase = "input";
      renderCompose();
      if (C.text.trim()) submitCompose();
    } catch (e) {
      if (C) { C.phase = "input"; renderCompose(); }
      toast(errorText(e));
    }
    return;
  }
  if (C.phase !== "input") return;
  C.base = C.text.trim();
  C.voice ??= new VoiceInput({
    serverStt: S.config?.stt,
    transcribe: (blob) => api.transcribe(blob, "he"),
    lang: "he-IL",
    onPartial: (t) => {
      if (!C) return;
      C.text = `${C.base} ${t}`.trim();
      const ta = $("#compose-text");
      if (ta) ta.value = C.text;
      syncComposeDone();
    },
    onLevel: (l) => $("#compose-mic")?.style.setProperty("--level", String(1 + l * 0.35)),
  });
  C.voice.onAutoStop = () => C?.phase === "listening" && toggleMic();
  try {
    $("#compose-text")?.blur();
    await C.voice.start();
    C.phase = "listening";
    renderCompose();
  } catch (e) {
    toast(errorText(e));
  }
}

// ============================================================ detail sheet
let D = null;
function openDetail(id) {
  const r = S.reminders.find((x) => x.id === id);
  if (!r) { toast("התזכורת לא נמצאה"); return; }
  D = {
    id, title: r.title, notes: r.notes || "", due_at: r.due_at, category_id: r.category_id || "",
    nag_every_min: r.nag_every_min, priority: r.priority,
  };
  renderDetail();
  openSheet($("#sheet-detail"));
}
function detailDirty() {
  const r = S.reminders.find((x) => x.id === D?.id);
  if (!r) return {};
  const patch = {};
  if (D.title.trim() && D.title.trim() !== r.title) patch.title = D.title.trim();
  if ((D.notes || "") !== (r.notes || "")) patch.notes = D.notes;
  if ((D.due_at || null) !== (r.due_at || null) &&
    new Date(D.due_at || 0).getTime() !== new Date(r.due_at || 0).getTime()) patch.due_at = D.due_at;
  if ((D.category_id || null) !== (r.category_id || null)) patch.category_id = D.category_id || null;
  if (D.nag_every_min !== r.nag_every_min) patch.nag_every_min = D.nag_every_min;
  if (D.priority !== r.priority) patch.priority = D.priority;
  return patch;
}
async function saveDetail() {
  const patch = detailDirty();
  const id = D.id;
  closeSheet($("#sheet-detail"));
  D = null;
  if (!Object.keys(patch).length) return;
  try {
    const res = await api.updateReminder(id, patch);
    upsertReminder(res.reminder);
    saveCache();
    render();
    updateBadge();
    toast("נשמר");
  } catch (e) { toast(errorText(e)); }
}

function renderDetail() {
  const d = $("#sheet-detail");
  const r = S.reminders.find((x) => x.id === D.id);
  if (!r) { closeSheet(d); return; }
  const now = new Date();
  const overdue = isOverdue(r, now);
  const head = h("div", { class: "sheet-head" },
    h("div", { class: "sheet-grabber" }),
    h("div", { class: "sheet-bar" },
      h("button", { class: "circle-btn", "aria-label": "סגירה", onclick: () => { closeSheet(d); D = null; } }, icon("xmark")),
      h("h2", {}, "תזכורת"),
      h("button", { class: "circle-btn primary", "aria-label": "שמירה", onclick: saveDetail }, icon("check"))));

  let hero;
  if (r.done_at) {
    hero = h("div", { class: "hero" },
      h("div", { class: "hero-status ok" }, icon("check"), `הושלם ${formatDue(r.done_at, now)}`),
      h("div", { class: "hero-actions", style: { gridTemplateColumns: "1fr" } },
        h("button", { class: "btn btn-gray", onclick: () => { closeSheet(d); setDone(r.id, false); } }, "להחזיר לרשימה")));
  } else {
    const next = r.next_nag_at ? new Date(r.next_nag_at) : null;
    const nagInfo = [
      r.nag_count ? `נדנדתי ${r.nag_count === 1 ? "פעם אחת" : `${r.nag_count} פעמים`}` : null,
      next && next > now ? `ההצקה הבאה ${formatDue(r.next_nag_at, now)}` : null,
    ].filter(Boolean).join(" · ");
    const snoozeBtn = h("button", { class: "btn btn-tinted" }, icon("clock"), "אחר כך");
    snoozeBtn.addEventListener("click", () => snoozeMenu(snoozeBtn, r.id, () => { closeSheet(d); D = null; }));
    const rc = catById(r.category_id);
    hero = h("div", { class: "hero", style: { "--c": rc ? catColor(rc) : "var(--accent)" } },
      rc ? h("div", { class: "hero-cat" }, catPill(rc)) : null,
      h("div", { class: `hero-status ${overdue ? "" : "ok"}` }, icon("clock"),
        overdue ? `באיחור של ${formatAgo(r.due_at, now)}` : r.due_at ? formatDue(r.due_at, now) : "ללא מועד"),
      nagInfo ? h("div", { class: "hero-nag" }, nagInfo) : null,
      h("div", { class: "hero-actions" },
        h("button", { class: "btn btn-success", onclick: () => { closeSheet(d); D = null; setDone(r.id, true); } }, icon("check"), "בוצע"),
        snoozeBtn));
  }

  const title = h("input", { class: "title-input", value: D.title, "aria-label": "כותרת", maxLength: 300 });
  title.addEventListener("input", () => { D.title = title.value; });
  const notes = h("textarea", { class: "notes-input", value: D.notes, placeholder: "הערות", "aria-label": "הערות", rows: 2 });
  notes.addEventListener("input", () => { D.notes = notes.value; });
  hero.insertBefore(h("div", { class: "hero-title" }, title), hero.querySelector(".hero-status"));

  const hasDue = Boolean(D.due_at);
  const dueInput = h("input", { type: "datetime-local", class: "overlay-input", "aria-label": "תאריך ושעה",
    value: D.due_at ? toLocalInput(new Date(D.due_at)) : "" });
  dueInput.addEventListener("change", () => {
    if (dueInput.value) { D.due_at = new Date(dueInput.value).toISOString(); renderDetail(); }
  });

  const cats = [["", "ללא קטגוריה"], ...S.categories.map((c) => [c.id, `${c.emoji || ""} ${c.name}`.trim()])];
  const created = r.created_at ? `נוצר ${formatDue(r.created_at, now)}` : "";
  const body = h("div", { class: "sheet-body" },
    hero,
    h("section", { class: "section" }, h("div", { class: "list" }, listRow(notes))),
    h("section", { class: "section" },
      h("div", { class: "list" },
        switchRow("תזכורת בזמן", hasDue, (on) => {
          D.due_at = on ? (r.due_at || presetTime("hour").toISOString()) : null;
          renderDetail();
        }, settingIcon("clock", "var(--c-red)")),
        hasDue ? h("label", { class: "row" }, h("span", { class: "row-title" }, "מתי"),
          h("span", { class: "time-pill" }, formatDue(D.due_at, now), dueInput)) : null,
        selectRow("להציק", D.nag_every_min, NAG_CHOICES.map((n) => [n, n === 0 ? "פעם אחת" : nagLabel(n)]),
          (v) => { D.nag_every_min = Number(v); renderDetail(); }, settingIcon("repeat", "var(--c-orange)")))),
    h("section", { class: "section" },
      h("div", { class: "list" },
        selectRow("קטגוריה", D.category_id, cats, (v) => { D.category_id = v; renderDetail(); },
          settingIcon("grid", catColor(catById(D.category_id)))),
        selectRow("עדיפות", D.priority, [["low", "נמוכה"], ["normal", "רגילה"], ["high", "גבוהה ‼︎"]],
          (v) => { D.priority = v; renderDetail(); }, settingIcon("bell", "var(--c-pink)")))),
    h("section", { class: "section" },
      h("div", { class: "list" },
        h("button", { class: "row action destructive", onclick: () => { const id = D.id; closeSheet(d); D = null; deleteReminder(id); } },
          "מחיקת התזכורת"))),
    h("p", { class: "meta-foot" }, [created, r.source === "voice" ? "מהקלטה" : null].filter(Boolean).join(" · ")));
  d.replaceChildren(head, body);
}

// ============================================================ organize sheet
let O = null;
async function startOrganize() {
  if (!openReminders().length) { toast("אין תזכורות פתוחות לסדר"); return; }
  O = { phase: "thinking", plan: null, error: null };
  renderOrganize();
  openSheet($("#sheet-organize"));
  try {
    const res = await api.organize();
    if (!O) return;
    O.plan = res.plan;
    O.phase = res.plan?.assignments?.length ? "review" : "error";
    if (O.phase === "error") O.error = "Claude לא הציע שינויים";
  } catch (e) {
    if (!O) return;
    O.phase = "error";
    O.error = errorText(e);
  }
  renderOrganize();
}
async function applyOrganize() {
  if (O?.phase !== "review") return;
  O.phase = "saving";
  renderOrganize();
  try {
    const st = await api.applyOrganize(O.plan);
    S.categories = st.categories;
    S.reminders = st.reminders;
    saveCache();
    O = null;
    closeSheet($("#sheet-organize"));
    render();
    toast("הקטגוריות סודרו מחדש ✨");
  } catch (e) {
    O.phase = "review";
    renderOrganize();
    toast(errorText(e));
  }
}
function renderOrganize() {
  const d = $("#sheet-organize");
  const busy = O.phase === "thinking" || O.phase === "saving";
  const head = h("div", { class: "sheet-head" },
    h("div", { class: "sheet-grabber" }),
    h("div", { class: "sheet-bar" },
      h("button", { class: "circle-btn", "aria-label": "סגירה", onclick: () => { O = null; closeSheet(d); } }, icon("xmark")),
      h("h2", { id: "organize-title" }, "סידור חכם"),
      h("button", { class: "circle-btn primary", "aria-label": "להחיל", disabled: O.phase !== "review", onclick: applyOrganize },
        busy ? h("span", { class: "spinner" }) : icon("check"))));
  const body = h("div", { class: "sheet-body" });
  if (O.phase === "thinking") {
    body.append(h("div", { class: "empty" },
      h("div", { class: "empty-symbol", style: { color: "var(--accent)" } }, h("span", { class: "thinking" }, h("span", { class: "sparkle", style: { fontSize: "46px" } }, icon("sparkles")))),
      h("h2", {}, "Claude עובר על הכל"),
      h("p", {}, "קורא את כל התזכורות הפתוחות ומקבץ אותן לפי מה שקשור. זה יכול לקחת כמה שניות.")));
  } else if (O.phase === "error") {
    body.append(h("div", { class: "empty" },
      h("div", { class: "empty-symbol" }, icon("sparkles")),
      h("h2", {}, "לא הצלחתי לסדר"),
      h("p", {}, O.error),
      h("button", { class: "btn btn-tinted", onclick: startOrganize }, "לנסות שוב")));
  } else {
    const remById = new Map(S.reminders.map((r) => [r.id, r]));
    body.append(h("p", { class: "hint", style: { marginBlockStart: "4px" } },
      "ככה Claude מציע לקבץ את התזכורות. ✓ כדי להחיל, ✕ כדי להשאיר כמו שהיה."));
    for (const c of O.plan.categories) {
      const items = O.plan.assignments.filter((a) => a.category_key === c.key).map((a) => remById.get(a.reminder_id)).filter(Boolean);
      if (!items.length) continue;
      const existing = c.existing_id ? catById(c.existing_id) : null;
      body.append(h("div", { class: "plan-cat" },
        h("div", { class: "plan-cat-head" },
          h("span", { class: "cat-badge", style: { "--c": `var(--c-${c.color})` } }, c.emoji),
          h("span", {}, c.name),
          !existing ? h("span", { class: "tag" }, "חדשה") : existing.name !== c.name ? h("span", { class: "tag" }, `היה: ${existing.name}`) : null),
        h("div", { class: "list" }, items.map((r) => h("div", { class: "row" }, h("span", { class: "row-title" }, r.title),
          r.category_id !== (c.existing_id || "__") ? h("span", { class: "row-value t-footnote" }, "הועבר") : null)))));
    }
  }
  d.replaceChildren(head, body);
}

// ============================================================ category editor
let E = null;
function openCategoryEditor(c) {
  E = { id: c?.id || null, name: c?.name || "", emoji: c?.emoji || "📌", color: c?.color || "blue" };
  renderCategoryEditor();
  openSheet($("#sheet-category"));
}
function renderCategoryEditor() {
  const d = $("#sheet-category");
  const save = h("button", { class: "circle-btn primary", "aria-label": "שמירה", disabled: !E.name.trim(), onclick: saveCategory }, icon("check"));
  const name = h("input", { class: "title-input", value: E.name, placeholder: "שם הקטגוריה", "aria-label": "שם", maxLength: 40 });
  name.addEventListener("input", () => { E.name = name.value; save.disabled = !E.name.trim(); });
  const emoji = h("input", { class: "emoji-input", value: E.emoji, "aria-label": "סמל", maxLength: 8 });
  emoji.addEventListener("input", () => { E.emoji = emoji.value.trim(); d.querySelector(".cat-preview .cat-badge").textContent = E.emoji || "📌"; });
  d.replaceChildren(
    h("div", { class: "sheet-head" },
      h("div", { class: "sheet-grabber" }),
      h("div", { class: "sheet-bar" },
        h("button", { class: "circle-btn", "aria-label": "ביטול", onclick: () => closeSheet(d) }, icon("xmark")),
        h("h2", { id: "category-title" }, E.id ? "עריכת קטגוריה" : "קטגוריה חדשה"),
        save)),
    h("div", { class: "sheet-body" },
      h("div", { class: "cat-preview" }, h("span", { class: "cat-badge", style: { "--c": `var(--c-${E.color})` } }, E.emoji || "📌")),
      h("section", { class: "section" }, h("div", { class: "list" },
        listRow(name),
        h("label", { class: "row" }, h("span", { class: "row-title" }, "סמל (אימוג׳י)"), emoji))),
      h("section", { class: "section" },
        h("h3", { class: "list-header" }, "צבע"),
        h("div", { class: "list" }, h("div", { class: "swatches", role: "radiogroup", "aria-label": "צבע" },
          COLORS.map((col) => h("button", {
            class: "swatch", role: "radio", "aria-checked": String(col === E.color), "aria-label": col,
            style: { "--c": `var(--c-${col})` },
            onclick: () => { E.color = col; renderCategoryEditor(); },
          })))))));
}
async function saveCategory() {
  const payload = { name: E.name.trim(), emoji: E.emoji || null, color: E.color };
  try {
    const res = E.id ? await api.updateCategory(E.id, payload) : await api.createCategory(payload);
    S.categories = res.categories;
    saveCache();
    closeSheet($("#sheet-category"));
    E = null;
    render();
  } catch (e) { toast(errorText(e)); }
}

// ============================================================ join (another device)
function joinForm(onDone) {
  const input = h("input", { class: "field", placeholder: "nd-…", "aria-label": "הקוד האישי", autocomplete: "off", autocapitalize: "off", spellcheck: false });
  const btn = h("button", { class: "btn btn-prominent btn-large btn-block", style: { marginBlockStart: "14px" } }, "חיבור");
  btn.addEventListener("click", async () => {
    const code = input.value.trim();
    if (code.length < 32) { toast("הקוד קצר מדי"); return; }
    btn.disabled = true;
    try {
      await api.session(S.tz, { join: true, key: code });
      setKey(code);
      localStorage.removeItem(CACHE);
      onDone();
      location.replace(location.pathname);
    } catch (e) {
      btn.disabled = false;
      toast(e.code === "unknown_code" ? "הקוד לא נמצא" : errorText(e));
    }
  });
  return [input, btn];
}
const BROWSER_OK = "nudnik.browser-ok";
const browserOk = () => { try { return localStorage.getItem(BROWSER_OK) === "1"; } catch { return false; } };

/**
 * iPhone Safari keeps its storage apart from the Home Screen app, so an account
 * made here would not be the one the installed app sees. Ask to install first.
 */
function renderInstall() {
  const step = (n, text, extra) => h("li", { class: "install-step" },
    h("span", { class: "install-num" }, String(n)), h("span", {}, text, extra || null));
  $(VIEWS.join).replaceChildren(h("div", { class: "center-card" },
    h("img", { class: "app-glyph", src: "icons/icon-192.png", alt: "" }),
    h("h1", { class: "t-title2", style: { margin: "0 0 8px" } }, "קודם מוסיפים למסך הבית"),
    h("p", { style: { color: "var(--label-2)", margin: "0 0 20px" } },
      "באייפון ההתראות של נודניק מגיעות רק מהאפליקציה המותקנת. זה לוקח 10 שניות:"),
    h("ol", { class: "install-steps" },
      step(1, "בספארי, להקיש על כפתור השיתוף ", h("span", { class: "install-glyph" }, icon("share"))),
      step(2, "לגלול ולבחור ״הוספה למסך הבית״"),
      step(3, "לפתוח את נודניק ממסך הבית ולהפעיל התראות")),
    h("button", {
      class: "btn btn-plain", style: { marginBlockStart: "18px" },
      onclick: () => { try { localStorage.setItem(BROWSER_OK, "1"); } catch { /* ignore */ } location.reload(); },
    }, "להמשיך בדפדפן בכל זאת"),
    h("button", { class: "btn btn-plain", onclick: () => openJoinSheet() }, "כבר יש לי קוד אישי")));
}

function renderJoin() {
  if (S.installGate) { renderInstall(); return; }
  $(VIEWS.join).replaceChildren(h("div", { class: "center-card" },
    h("img", { class: "app-glyph", src: "icons/icon-192.png", alt: "" }),
    h("h1", { class: "t-title2", style: { margin: "0 0 8px" } }, "נודניק כבר מחובר במכשיר אחר"),
    h("p", { style: { color: "var(--label-2)", margin: "0 0 22px" } },
      "כדי לראות כאן את אותן תזכורות, מדביקים את הקוד האישי מהמכשיר הראשון (הגדרות ← המכשירים שלי ← העתקה)."),
    ...joinForm(() => {})));
}
function openJoinSheet() {
  const d = $("#sheet-join");
  d.replaceChildren(
    h("div", { class: "sheet-head" },
      h("div", { class: "sheet-grabber" }),
      h("div", { class: "sheet-bar" },
        h("button", { class: "circle-btn", "aria-label": "ביטול", onclick: () => closeSheet(d) }, icon("xmark")),
        h("h2", { id: "join-title" }, "חיבור לחשבון קיים"),
        h("span", {}))),
    h("div", { class: "sheet-body" }, h("div", { class: "center-card", style: { paddingBlockStart: "12px" } },
      h("p", { style: { color: "var(--label-2)", margin: "0 0 18px" } },
        "מדביקים את הקוד האישי מהמכשיר השני. התזכורות שבמכשיר הזה יוחלפו בתזכורות של החשבון ההוא."),
      ...joinForm(() => closeSheet(d)))));
  openSheet(d);
}

// ============================================================ deep links from notifications
function handleDeepLink(href = location.href) {
  const u = new URL(href, location.href);
  const id = u.searchParams.get("r");
  if (!id) return;
  const action = u.searchParams.get("action");
  history.replaceState(null, "", location.pathname);
  if (action === "done") setDone(id, true);
  else if (action === "snooze") snooze(id, { snooze_min: 10 }, "בעוד 10 דקות");
  else openDetail(id);
}

// ============================================================ boot
async function refresh() {
  try {
    const st = await api.state();
    S.categories = st.categories;
    S.reminders = st.reminders;
    S.settings = st.settings || DEFAULT_SETTINGS;
    S.loaded = true;
    saveCache();
    if (!document.querySelector("dialog.sheet[open]")) render();
    updateBadge();
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) { S.joined = false; showView(); return; }
    if (!S.loaded) { S.loaded = true; render(); }
  }
}

async function ensureSession() {
  if (isDemo) return true;
  try {
    const key = getKey();
    if (!key && isIOS() && !isStandalone() && !browserOk()) {
      S.installGate = true;
      S.joined = false;
      showView();
      return false;
    }
    if (!key) {
      const k = newKey();
      await api.session(S.tz, { key: k });
      setKey(k);
    } else {
      await api.session(S.tz);
    }
    return true;
  } catch (e) {
    if (e.code === "signup_closed" || e.code === "unknown_code") { S.joined = false; showView(); return false; }
    if (e.code === "offline") toast("אין חיבור. מוצג המידע האחרון");
    return Boolean(getKey());
  }
}

function hydrateIcons(root = document) {
  for (const el of root.querySelectorAll("[data-icon]")) el.replaceWith(icon(el.dataset.icon));
}

async function boot() {
  hydrateIcons();
  for (const t of document.querySelectorAll(".tab")) t.addEventListener("click", () => switchTab(t.dataset.tab));
  $("#add-btn").addEventListener("click", () => openCompose());
  makeSheet($("#sheet-compose"), { onRequestClose: closeCompose });
  makeSheet($("#sheet-detail"), { onRequestClose: () => { closeSheet($("#sheet-detail")); D = null; } });
  makeSheet($("#sheet-organize"), { onRequestClose: () => { O = null; closeSheet($("#sheet-organize")); } });
  makeSheet($("#sheet-category"));
  makeSheet($("#sheet-join"));

  loadCache();
  showView();
  registerServiceWorker();
  navigator.serviceWorker?.addEventListener("message", (e) => {
    if (e.data?.type === "open") refresh().then(() => handleDeepLink(e.data.url));
  });

  try { S.config = await api.config(); } catch { S.config = { ai: null, stt: false }; }
  if (!(await ensureSession())) return;
  await refresh();
  S.push = isDemo ? "unsupported" : await pushStatus();
  render();
  if (S.config?.vapidPublicKey) {
    syncPush(api, S.config.vapidPublicKey).then(async () => { S.push = await pushStatus(); render(); });
  }
  handleDeepLink();

  let ticks = 0;
  setInterval(() => {
    ticks++;
    if (document.visibilityState !== "visible") return;
    if (ticks % 4 === 0) refresh();
    else if (!document.querySelector("dialog.sheet[open]") && !document.querySelector(".rrow-content.dragging")) render();
  }, 30_000);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") refresh();
  });
}

boot();
