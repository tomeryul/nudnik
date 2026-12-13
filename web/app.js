// נודניק — main app: state, views, sheets.
import { api, ApiError, deviceTz, getKey, isDemo, keychainUrl, mailInUrl, newKey, placeUrl, setKey, shareUrl } from "./api.js";
import {
  actionSheet, closeSheet, copyText, dayDiff, fillSheet, formatAgo, formatDue, formatTime, formatToday, h, icon, isEditing, isIOS,
  growing, isStandalone, LEAD_LABELS, LEADS, leadTime, makeSheet, NAG_CHOICES, nagLabel, openMenu, openSheet, pickerInput, presetTime, PRIORITY_LABEL,
  PRIORITY_NAG, toast,
  startOfDay, toLocalInput, whenSettled,
} from "./ui.js";
import { VoiceInput, voiceAvailable } from "./voice.js";
import { enablePush, pushStatus, registerServiceWorker, setBadge, syncPush } from "./push.js";
import { applyOp, isOffline, Outbox } from "./outbox.js";

const $ = (sel) => document.querySelector(sel);
const CACHE = "nudnik.cache";
const DEFAULT_SETTINGS = {
  nag_every_min: 10,
  nag_auto: true, // by each reminder's priority (PRIORITY_NAG); off: nag_every_min for all
  quiet: { enabled: true, from: "22:30", to: "07:30" },
  summary: { enabled: true, at: "08:00" },
  wrap: { enabled: true, at: "21:00" },
  weekly: { enabled: true, at: "10:00" }, // Fridays
  shabbat: { enabled: false, city: "jerusalem" },
  heads_up: { enabled: true },
  plan: { enabled: true, undated: true }, // the morning plan: leftovers move to today; undated: a few notes with no date too
  voice: "classic",
};
const NESTED = ["quiet", "summary", "wrap", "weekly", "shabbat", "heads_up", "plan"];
/** How the nudnik nags (the server's VOICES): a name, and one line of each to hear it. */
const VOICES = [
  ["classic", "נודניק קלאסי", "אני לא מוותר. רק לסמן בוצע ונשתוק"],
  ["gentle", "עדין", "רק תזכורת רכה, בלי לחץ 🌿"],
  ["friend", "חבר טוב", "נו, מה קורה עם זה? 😄"],
  ["savta", "סבתא פולנייה", "זה בסדר, אני אשב פה בחושך ואחכה"],
  ["coach", "מאמן כושר", "עוד חזרה אחת! לא עוצרים עכשיו 💪"],
];
/** Settings from the server or the cache, with defaults for anything an older version didn't have. */
const withDefaults = (st) => {
  const out = { ...DEFAULT_SETTINGS, ...(st || {}) };
  for (const k of NESTED) out[k] = { ...DEFAULT_SETTINGS[k], ...((st || {})[k] || {}) };
  delete out.escalate; // Telegram and calls were removed (Dec 2026); older caches still have it
  return out;
};
/** How often a new reminder nags: what was said or picked for it, else by its priority (or the fixed setting). */
const nagFor = (it) => {
  if (it.nag_every_min !== null && it.nag_every_min !== undefined) return it.nag_every_min;
  const st = withDefaults(S.settings);
  return st.nag_auto ? PRIORITY_NAG[it.priority] ?? PRIORITY_NAG.normal : st.nag_every_min;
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
  cal: { month: null, day: null, slide: null }, // the calendar: "YYYY-MM-01" on show, the day picked, how the month came in
  homeDay: null, // home shows another day of the coming week ("YYYY-MM-DD"), or today (null)
  showDone: false,
  loaded: false,
  push: "unknown",
  joined: true,
  installGate: false,
  share: null, // the iPhone Shortcut's connection: { since, last_used_at } or null
  intake: null, // notes that come in by themselves: { calendar, mail } as the server tells (GET /state)
  // נודניק לשניים
  me: { name: null },
  partner: null, // { name, since } once linked
  invite: null, // an invitation still open: { name, created_at, expires_at }
  pendingInvite: null, // a code from an invitation link (?invite=…), waiting to be used
  placeEvent: null, // the last place automation that reached the server: { place, at }
  usage: null, // Claude tokens used (GET /usage), loaded when Settings opens
  daily: [], // the last morning and evening messages: [{ kind: "summary" | "wrap", title, body, url, sent_at }]
  dayPlan: null, // what this morning's plan moved: { day, at, undone, moves: [{ id, title, kind, from, to }] } or null
  weekly: null, // the last Friday summary: { week_of, title, body, url, data: { done, postponed, stale }, sent_at }
};
const scrollPos = {};

// ============================================================ helpers
const catById = (id) => S.categories.find((c) => c.id === id) || null;
const catColor = (c) => (c ? `var(--c-${c.color || "gray"})` : "var(--accent)");
const shortDay = new Intl.DateTimeFormat("he-IL", { weekday: "short" });
const longDay = new Intl.DateTimeFormat("he-IL", { weekday: "long" });
const TILTS = ["-2.2deg", "1.9deg", "-1.3deg", "2.4deg"];
/** Pastel paper for a category (sticky notes, the detail note). */
const TONES = {
  red: "pink", pink: "pink", orange: "yellow", yellow: "yellow", brown: "yellow", gray: "yellow",
  green: "green", mint: "green", teal: "blue", cyan: "blue", blue: "blue", indigo: "lavender", purple: "lavender",
};
const toneOf = (c) => TONES[c?.color] || "yellow";
/** "חמישי, 3.12" */
const handDate = (d) => `${longDay.format(d).replace(/^יום\s+/, "")}, ${d.getDate()}.${d.getMonth() + 1}`;
/** A day as a heading: "מחר, שבת 5.12", "היום, שישי 4.12", or "ראשון, 13.12" further out. */
function dayTitle(d, now) {
  const diff = dayDiff(d, now);
  const near = diff === 0 ? "היום" : diff === 1 ? "מחר" : diff === -1 ? "אתמול" : null;
  return near ? `${near}, ${longDay.format(d).replace(/^יום\s+/, "")} ${d.getDate()}.${d.getMonth() + 1}` : handDate(d);
}
const isOverdue = (r, now = new Date()) => Boolean(r.due_at && !r.done_at && new Date(r.due_at) <= now);
const openReminders = () => S.reminders.filter((r) => !r.done_at);

// ------------------------------------------------------------ נודניק לשניים
// Each reminder says, from this phone's side, who does it (who: me | partner | both)
// and whether this account made it (mine). The partner's own folders aren't ours.
const HEB = /^[\u0590-\u05FF]/;
const partnerName = () => S.partner?.name || "בן או בת הזוג";
const fromP = (n = partnerName()) => (HEB.test(n) ? `מ${n}` : `מ־${n}`);
const toP = (n = partnerName()) => (HEB.test(n) ? `ל${n}` : `ל־${n}`);
const isMine = (r) => r.mine !== false;
/** Mine to do: my own, handed to me, or for both of us. */
const toDo = (r) => r.who !== "partner";
/** I handed it to the partner and wait for it. */
const handedAway = (r) => isMine(r) && r.who === "partner";
/** Anything the two of us share. */
const isShared = (r) => !isMine(r) || (r.who && r.who !== "me");
const myOpen = () => S.reminders.filter((r) => !r.done_at && toDo(r));
const WHO_LABEL = () => ({ me: "אני", partner: partnerName(), both: "שנינו" });
/** After handing it back, a reminder from the partner is no longer on this phone. */
const stillVisible = (r) => isMine(r) || r.who !== "partner";
// Repeating reminders: the choices offered in the app. The server keeps the full rule and its label.
const REPEAT_CHOICES = [
  ["", "לא חוזר"],
  ["daily", "כל יום"],
  ["weekly", "כל שבוע"],
  ["biweekly", "כל שבועיים"],
  ["monthly", "כל חודש"],
  ["yearly", "כל שנה"],
  ["hebrew", "כל שנה, בתאריך העברי"],
];
function repeatKey(rep) {
  if (!rep) return "";
  if (rep.cal === "hebrew") return "hebrew";
  const oneDay = (rep.weekdays?.length ?? 1) <= 1;
  if (rep.freq === "weekly" && rep.every === 2 && oneDay) return "biweekly";
  if ((rep.every ?? 1) === 1 && (rep.freq !== "weekly" || oneDay)) return rep.freq;
  return "custom"; // "בימים א׳, ג׳", "כל 3 חודשים": shown by its label
}
/** A choice of the list as a rule. "לספור מיום הביצוע" stays as it was (`keep`), where the rule allows it. */
function repeatFromKey(key, keep) {
  const rule = ({
    daily: { freq: "daily", every: 1 },
    weekly: { freq: "weekly", every: 1 },
    biweekly: { freq: "weekly", every: 2 },
    monthly: { freq: "monthly", every: 1 },
    yearly: { freq: "yearly", every: 1 },
    hebrew: { freq: "yearly", every: 1, cal: "hebrew" },
  })[key];
  if (!rule) return null;
  const from_done = Boolean(keep?.from_done) && canCountFromDone(rule);
  return { ...rule, from_done, ...(from_done ? { label: `${everyText(rule)} מהביצוע` } : {}) };
}
const repeatText = (rep) => rep?.label || REPEAT_CHOICES.find(([k]) => k === repeatKey(rep))?.[1] || "";

// "כל 29 ימים מהביצוע": the next time is counted from the day it was marked done (repeat.ts
// nextFromDone). Not for several weekdays (a fixed week) or a Hebrew date (on its own day).
const canCountFromDone = (rep) => Boolean(rep) && rep.cal !== "hebrew" && (rep.freq !== "weekly" || (rep.weekdays?.length ?? 0) <= 1);
/** "29 ימים", "יומיים", "שבוע", "3 חודשים": the gap of a rule. */
function repeatSpan(rep) {
  const n = rep?.every || 1;
  const [one, two, many] = ({
    daily: ["יום", "יומיים", "ימים"], weekly: ["שבוע", "שבועיים", "שבועות"],
    monthly: ["חודש", "חודשיים", "חודשים"], yearly: ["שנה", "שנתיים", "שנים"],
  })[rep?.freq] || ["יום", "יומיים", "ימים"];
  return n === 1 ? one : n === 2 ? two : `${n} ${many}`;
}
const everyText = (rep) => `כל ${repeatSpan(rep)}`;
/** The choices for a select; the current one is named by its own label ("כל יום שלישי", "כל חודש ב־5"). */
function repeatOptions(rep) {
  const key = repeatKey(rep);
  if (key === "custom") return [REPEAT_CHOICES[0], ["custom", repeatText(rep)], ...REPEAT_CHOICES.slice(1)];
  return REPEAT_CHOICES.map(([k, l]) => [k, k && k === key && rep?.label ? rep.label : l]);
}

// Reminders that wait for a place: an iPhone Shortcuts automation tells the server when it happens.
const PLACES = [
  ["arrive:home", "כשמגיעים הביתה"],
  ["leave:home", "כשיוצאים מהבית"],
  ["arrive:work", "כשמגיעים לעבודה"],
  ["leave:work", "כשיוצאים מהעבודה"],
  ["car", "כשנכנסים לאוטו"],
];
const placeText = (p) => PLACES.find(([k]) => k === p)?.[1] || "";
const waitsForPlace = (r) => Boolean(r.place && !r.due_at && !r.done_at);

const SHABBAT_CITIES = [
  ["jerusalem", "ירושלים"], ["tel-aviv", "תל אביב"], ["haifa", "חיפה"], ["beer-sheva", "באר שבע"],
  ["ashdod", "אשדוד"], ["petach-tikvah", "פתח תקווה"], ["eilat", "אילת"],
];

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
    bad_invite: "הקוד לא נמצא. אולי כבר השתמשו בו, או שעבר שבוע",
    inviter_has_partner: "מי ששלח את ההזמנה כבר מחובר עם מישהו אחר",
    has_partner: "החשבון הזה כבר בנודניק לשניים",
    own_invite: "זו ההזמנה שנוצרה בחשבון הזה. שולחים אותה לבן או לבת הזוג",
    name_required: "חסר שם",
    not_owner: "רק מי שכתב את הפתק יכול למחוק אותו. אפשר להחזיר אותו",
    no_partner: "נודניק לשניים לא מחובר",
    no_plan: "אין מה לבטל. הסידור של היום כבר לא פעיל",
    calendar_bad_url: "זה לא קישור של יומן. מעתיקים את ״הכתובת הסודית בפורמט iCal״",
    calendar_not_found: "הקישור לא נמצא. אולי הכתובת הסודית הוחלפה: מעתיקים אותה שוב",
    calendar_denied: "אין גישה ליומן בקישור הזה",
    calendar_unreachable: "לא הצלחתי להגיע ליומן. אפשר לנסות שוב עוד מעט",
    calendar_not_calendar: "בקישור הזה אין יומן. צריך את ״הכתובת הסודית בפורמט iCal״",
    calendar_too_big: "היומן גדול מדי",
    not_connected: "זה כבר לא מחובר",
  })[code] || "משהו השתבש. אפשר לנסות שוב";
}

function saveCache() {
  if (isDemo) return;
  try {
    localStorage.setItem(CACHE, JSON.stringify({
      categories: S.categories, reminders: S.reminders, settings: S.settings, share: S.share,
      me: S.me, partner: S.partner, invite: S.invite, placeEvent: S.placeEvent, daily: S.daily, weekly: S.weekly, dayPlan: S.dayPlan, intake: S.intake,
    }));
  } catch { /* storage full or blocked */ }
}
function loadCache() {
  if (isDemo) return;
  try {
    const c = JSON.parse(localStorage.getItem(CACHE));
    if (c) Object.assign(S, c, { settings: withDefaults(c.settings), loaded: true });
  } catch { /* ignore */ }
}
function upsertReminder(r) {
  const i = S.reminders.findIndex((x) => x.id === r.id);
  if (!stillVisible(r)) { if (i >= 0) S.reminders.splice(i, 1); return; }
  if (i >= 0) S.reminders[i] = { ...S.reminders[i], ...r };
  else S.reminders.push(r);
}
function updateBadge() {
  setBadge(S.reminders.filter((r) => isOverdue(r) && toDo(r)).length);
}

// ============================================================ without a connection
// A change that can't reach the server waits in the outbox (outbox.js) and shows at once,
// as if it went through; the outbox sends it, in order, when the connection is back.
// What needs Claude (a new note, "מה התקדם?") waits too, and Claude reads it then.
const outbox = new Outbox(isDemo ? null : localStorage);
const uuid = () => crypto.randomUUID?.() ??
  "10000000-1000-4000-8000-100000000000".replace(/[018]/g, (c) =>
    (c ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (c / 4)))).toString(16));

async function runOp(op) {
  if (op.kind === "update") return api.updateReminder(op.id, op.patch);
  if (op.kind === "delete") return api.deleteReminder(op.id, op.following);
  if (op.kind === "create") return api.createReminders(op.items);
  if (op.kind === "progress") return api.progress(op.id, op.text);
  if (op.kind === "settings") return api.saveSettings(op.settings, op.tz);
  if (op.kind === "note") return sendNote(op);
  throw new Error(`unknown change: ${op.kind}`);
}

/**
 * A change to the server: now, or, with no connection, later. Then the answer is the app's
 * own version of it, marked `queued`. Anything already waiting goes first, so the order holds.
 */
async function send(op) {
  if (isDemo || (!outbox.size && navigator.onLine !== false)) {
    try {
      return await runOp(op);
    } catch (e) {
      if (!isOffline(e)) throw e;
    }
  }
  return queueOp(op);
}
function queueOp(op) {
  // A new reminder gets its id here, so what is done to it before it reaches the server finds it there.
  if (op.kind === "create") op = { ...op, items: op.items.map((it) => ({ ...it, id: it.id || uuid() })) };
  const before = op.id ? S.reminders.find((x) => x.id === op.id) : null;
  outbox.add(op);
  S.reminders = applyOp(S.reminders, op);
  saveCache();
  showOffline();
  if (navigator.onLine !== false) setTimeout(flush, 3000); // waiting behind earlier ones, or the server was down a moment
  const r = op.id ? S.reminders.find((x) => x.id === op.id) : null;
  if (op.kind === "delete") return { queued: true, deleted: before };
  if (op.kind === "create") return { queued: true, reminders: op.items.map((it) => S.reminders.find((x) => x.id === it.id)).filter(Boolean), categories: S.categories };
  return { queued: true, reminder: r ? { ...r } : undefined };
}
const net = {
  updateReminder: (id, patch) => send({ kind: "update", id, patch }),
  deleteReminder: (id, following = false) => send({ kind: "delete", id, ...(following ? { following } : {}) }),
  createReminders: (items) => send({ kind: "create", items }),
};

/**
 * A note written offline, now that Claude can read it: its reminders are made (the first
 * keeps the id it had on the phone, so changes made to it meanwhile follow), and what it
 * says was done or moved is done. Nothing is deleted without the review.
 */
async function sendNote(op) {
  let items = [], actions = [];
  try {
    const res = await api.parse(op.text, S.tz);
    items = res.items || [];
    actions = (res.actions || []).filter((a) => a.action === "done" || a.action === "move");
  } catch (e) {
    if (isOffline(e)) throw e;
    // Claude can't read it now: kept as written, like a note saved without Claude.
  }
  if (!items.length && !actions.length) {
    const lines = op.text.trim().split("\n");
    items = [{ title: lines[0].slice(0, 300), notes: lines.slice(1).join("\n").trim() || null }];
  }
  if (items.length) {
    await api.createReminders(items.map((it, i) => ({
      ...it, id: i === 0 ? op.id : undefined, source: op.source || "text", raw_text: op.text,
      nag_every_min: nagFor(it), who: "me",
    })));
  }
  for (const a of actions) {
    await api.updateReminder(a.reminder_id, a.action === "done" ? { done: true } : { due_at: a.due_at }).catch((e) => {
      if (isOffline(e)) throw e;
    });
  }
}

let flushing = null;
/** Sends what waits, in order; then the server's version of everything. */
function flush() {
  if (flushing || !outbox.size || navigator.onLine === false || isDemo) return flushing;
  flushing = (async () => {
    let sent = 0, dropped = 0;
    while (outbox.size) {
      const op = outbox.peek();
      try {
        await runOp(op);
        sent++;
      } catch (e) {
        if (isOffline(e)) break; // still no connection: the rest waits
        // The server said no (deleted on another phone, already done): nothing to send any more.
        console.warn("outbox: not sent", op.kind, e);
        dropped++;
      }
      outbox.shift();
    }
    flushing = null;
    if (sent || dropped) {
      await refresh();
      toast(outbox.size ? `נשלחו ${sent}, עוד ${outbox.size} מחכים לחיבור`
        : dropped && !sent ? "החיבור חזר. חלק מהשינויים כבר לא היו רלוונטיים"
        : `החיבור חזר. ${sent === 1 ? "השינוי נשלח" : `${sent} השינויים נשלחו`}`);
    }
    render();
  })();
  return flushing;
}
/** The home screen's banner and the rows' marks follow the outbox. */
function showOffline() {
  document.documentElement.toggleAttribute("data-offline", navigator.onLine === false || outbox.size > 0);
}
const waitingMark = (r) => (r.unread ? "Claude יקרא כשיחזור החיבור" : outbox.waiting(r.id) ? "ממתין לחיבור" : null);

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
function backBtn(label, run) {
  return h("button", { class: "icon-btn nav-back", onclick: run }, icon("back"), h("span", {}, label));
}
function listRow(...children) { return h("div", { class: "row" }, ...children); }

// ============================================================ navigation
const VIEWS = {
  home: "#view-home", cal: "#view-cal", cats: "#view-cats", cat: "#view-cat", settings: "#view-settings", join: "#view-join",
};
function currentViewKey() {
  if (!S.joined) return "join";
  if (S.tab === "cats" && S.catId) return "cat";
  return S.tab;
}
function showView() {
  const key = currentViewKey();
  for (const [k, sel] of Object.entries(VIEWS)) $(sel).classList.toggle("active", k === key);
  $("#dock").hidden = key === "join" || key === "settings";
  unguard?.(); // a new view starts at its own place, top included
  paint(key);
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

/** Draws the current view again, in the same place on the page (see keepPlace). */
function render() {
  const key = currentViewKey();
  const view = $(VIEWS[key]);
  const place = placeIn(view);
  paint(key);
  if (currentViewKey() === key) keepPlace(view, place); // a view can send us elsewhere (a deleted drawer)
  if (SR) renderSearchResults(); // a note ticked or moved from the search shows it there too
}
function paint(key) {
  if (key === "home") renderHome();
  else if (key === "cal") renderCalendar();
  else if (key === "cats") renderCats();
  else if (key === "cat") renderCategory();
  else if (key === "settings") renderSettings();
  else if (key === "join") renderJoin();
}

// ============================================================ keeping the place in the list
// A render swaps every node of the view, so the browser loses track of what was on
// screen. On iPhone that threw the list back to the top, e.g. right after ticking a
// reminder. So the page keeps its own place: the browser's scroll anchoring is off
// (overflow-anchor in styles.css), and the first row in sight stays where it was,
// even when the ticked reminder moves up to "today" above it.

/** The first reminder row in sight under the nav bar, and how far down the screen it is. */
function placeIn(view) {
  const place = { y: scrollY, id: null, top: 0 };
  if (!view || scrollY <= 0) return place;
  const floor = view.querySelector(".navbar")?.getBoundingClientRect().bottom ?? 0;
  for (const row of view.querySelectorAll(".rrow[data-id]:not(.leaving)")) {
    const box = row.getBoundingClientRect();
    if (box.top >= innerHeight) break;
    if (box.bottom > floor) return { ...place, id: row.dataset.id, top: box.top };
  }
  return place;
}

function keepPlace(view, place) {
  let to = place.y;
  if (place.id) {
    const row = [...view.querySelectorAll(".rrow[data-id]")].find((x) => x.dataset.id === place.id);
    if (row) to = scrollY + row.getBoundingClientRect().top - place.top;
  }
  to = Math.round(Math.max(0, Math.min(to, document.documentElement.scrollHeight - innerHeight)));
  if (Math.abs(scrollY - to) >= 1) scrollTo(0, to);
  if (to > 0) guardTop(to);
}

/**
 * iPhone can apply a jump a moment after the render, out of reach of the line above.
 * For a short while, a leap straight to the very top that no finger made is put back.
 * A real scroll up passes through the values in between; this only catches a leap.
 */
let fingerDown = false;
for (const [type, down] of [["touchstart", true], ["touchend", false], ["touchcancel", false]]) {
  addEventListener(type, (e) => { fingerDown = down && e.touches.length > 0; }, { capture: true, passive: true });
}
let unguard = null;
function guardTop(to) {
  unguard?.();
  let last = scrollY;
  const onScroll = () => {
    if (!fingerDown && scrollY < 1 && last - scrollY > 120) scrollTo(0, to);
    else last = scrollY;
  };
  addEventListener("scroll", onScroll, { passive: true });
  const timer = setTimeout(() => unguard?.(), 600);
  unguard = () => { removeEventListener("scroll", onScroll); clearTimeout(timer); unguard = null; };
}

// ============================================================ reminder rows (notebook lines)
/** Handwritten time in the notebook margin: "18:30", or "יום א׳ / 08:30" further out. */
function whenTag(r, now, mode) {
  if (!mode || !r.due_at || r.done_at) return null;
  const d = new Date(r.due_at);
  const t = formatTime(d);
  const late = isOverdue(r, now) ? " late" : "";
  if (mode === "time") return h("span", { class: `rrow-when hand${late}` }, t);
  const diff = dayDiff(d, now);
  const day = diff === 0 ? "היום" : diff === 1 ? "מחר" : diff === -1 ? "אתמול"
    : diff > 1 && diff < 7 ? shortDay.format(d) : `${d.getDate()}.${d.getMonth() + 1}`;
  return h("span", { class: `rrow-when hand${late}` }, h("small", {}, day), t);
}

/** Whose it is, on a row: "מדקל", "ביחד", "אצל דקל". */
function whoTag(r) {
  if (r.who === "both") return h("span", { class: "who-tag" }, icon("people"), "ביחד");
  if (!isMine(r)) return h("span", { class: "who-tag" }, icon("heart"), fromP());
  if (r.who === "partner") return h("span", { class: "who-tag" }, icon("heart"), `אצל ${partnerName()}`);
  return null;
}

/** A reminder's list on a row: "3/12" ticked, or null when it has none. */
function listCount(r) {
  const all = Array.isArray(r.subtasks) ? r.subtasks.length : 0;
  if (!all) return null;
  const done = r.subtasks.filter((x) => x.done).length;
  return { short: `${done}/${all}`, label: `${done} מתוך ${all} ברשימה` };
}

function reminderRow(r, now, { showCategory = true, when = null, showWho = true } = {}) {
  const cat = catById(r.category_id);
  const overdue = isOverdue(r, now);
  const meta = [];
  if (r.done_at && r.done_by === "partner") meta.push(h("span", { class: "meta who-done" }, icon("check"), `על ידי ${partnerName()}`));
  if (r.done_at && dayDiff(new Date(r.done_at), now) !== 0) meta.push(h("span", { class: "meta" }, `הושלם ${formatDue(r.done_at, now)}`));
  else if (overdue) meta.push(h("span", { class: "meta overdue" }, `באיחור של ${formatAgo(r.due_at, now)}`));
  else if (r.due_at && !r.done_at && !when) meta.push(h("span", { class: "meta" }, icon("clock"), formatDue(r.due_at, now)));
  const waiting = waitingMark(r);
  if (waiting) meta.push(h("span", { class: "meta waiting" }, icon("cloudOff"), waiting));
  if (isStuck(r)) meta.push(h("span", { class: "meta stuck" }, putOffText(r.postponed)));
  if (r.progress && !r.done_at) meta.push(h("span", { class: "meta progress" }, icon("pencil"), h("span", {}, r.progress)));
  if (waitsForPlace(r)) meta.push(h("span", { class: "meta place" }, icon("pin"), placeText(r.place)));
  if (r.repeat && !r.done_at) meta.push(h("span", { class: "meta" }, icon("repeat"), repeatText(r.repeat)));
  const list = listCount(r);
  if (list && !r.done_at) meta.push(h("span", { class: "meta list-count", "aria-label": list.label }, icon("list"), list.short));
  if (!r.done_at && r.nag_count > 0) {
    meta.push(h("span", { class: "pill nag", "aria-label": `נדנדתי ${r.nag_count} פעמים` }, icon("bell"), String(r.nag_count)));
  }
  if (showWho && !r.done_at) meta.push(whoTag(r));
  if (!r.done_at && headsUpOn() && r.heads_up_state === "set" && r.heads_up_at && new Date(r.heads_up_at) > now) {
    meta.push(h("span", { class: "meta heads-up" }, icon("sparkles"), `תזכורת מוקדמת ${formatDue(r.heads_up_at, now)}`));
  }
  const from = sourceTag(r);
  if (from && !r.done_at) meta.push(from);
  if (showCategory && cat) meta.push(catTag(cat));
  const check = h("button", {
    class: `check ${r.done_at ? "on" : ""}`,
    "aria-label": r.done_at ? `לסמן כלא בוצע: ${r.title}` : `לסמן כבוצע: ${r.title}`,
  }, icon("scribble"));
  const content = h("div", { class: "rrow-content" },
    check,
    h("div", { class: "rrow-main" },
      h("div", { class: "rrow-title" }, h("span", { class: "rrow-text" }, r.title),
        r.priority === "high" && !r.done_at ? h("span", { class: "prio", "aria-label": "עדיפות גבוהה" }, " !!") : null),
      meta.length ? h("div", { class: "rrow-meta" }, meta) : null),
    whenTag(r, now, when));
  // A reminder from the partner can't be deleted here; swiping hands it back.
  const theirs = !isMine(r);
  const row = h("div", { class: `rrow ${r.done_at ? "done" : ""}`, dataset: { id: r.id } },
    h("div", { class: "rrow-swipe lead", "aria-hidden": "true" }, icon("check"), r.done_at ? "לא בוצע" : "בוצע"),
    theirs
      ? h("div", { class: "rrow-swipe trail back", "aria-hidden": "true" }, "להחזיר", icon("handBack"))
      : h("div", { class: "rrow-swipe trail", "aria-hidden": "true" }, "מחיקה", icon("trash")),
    content);
  check.addEventListener("click", (e) => { e.stopPropagation(); setDone(r.id, !r.done_at, row); });
  content.addEventListener("click", () => { if (!row.dataset.swiped) openDetail(r.id); });
  attachSwipe(row, content, {
    onLead: () => setDone(r.id, !r.done_at, row),
    onTrail: () => (theirs ? handOver(r.id, "partner", row) : removeReminder(r.id, row)),
  });
  attachLongPress(row, content, () => rowMenu(r, row, content));
  return row;
}

/** What a long press on a row offers: the note's everyday actions, without opening it. */
function rowMenu(r, row, anchor) {
  const theirs = !isMine(r);
  const items = r.done_at
    ? [{ label: "להחזיר לרשימה", icon: "handBack", run: () => setDone(r.id, false) }]
    : [
      { label: "בוצע", icon: "check", run: () => setDone(r.id, true, row) },
      { label: "אחר כך…", icon: "clock", run: () => snoozeMenu(anchor, r.id) },
      { label: "מה התקדם?", icon: "send", run: () => openProgress(r.id) },
    ];
  items.push(theirs
    ? { label: `להחזיר ${toP()}`, icon: "handBack", destructive: true, run: () => handOver(r.id, "partner", row) }
    : { label: "מחיקה", icon: "trash", destructive: true, run: () => removeReminder(r.id, row) });
  openMenu(anchor, items);
}

/**
 * Holding a finger on a row opens its menu (like a context menu on iPhone). Moving first,
 * a scroll or a swipe, cancels it; lifting the finger after it opened isn't a tap on the note.
 */
function attachLongPress(row, content, open) {
  let timer = 0, x0 = 0, y0 = 0;
  const cancel = () => { clearTimeout(timer); timer = 0; };
  content.addEventListener("pointerdown", (e) => {
    if (e.target.closest(".check") || (e.pointerType === "mouse" && e.button !== 0)) return;
    x0 = e.clientX; y0 = e.clientY;
    cancel();
    timer = setTimeout(() => {
      timer = 0;
      row.dataset.held = "1";
      row.dataset.swiped = "1"; // no tap on the note when the finger lifts
      open();
    }, 460);
  });
  content.addEventListener("pointermove", (e) => {
    if (timer && Math.hypot(e.clientX - x0, e.clientY - y0) > 8) cancel();
  });
  const lift = () => {
    cancel();
    if (!row.dataset.held) return;
    setTimeout(() => { delete row.dataset.held; delete row.dataset.swiped; }, 50);
  };
  content.addEventListener("pointerup", lift);
  content.addEventListener("pointercancel", lift);
  // iPhone sends a click where the finger lifts, which is now the menu's backdrop: it would close the menu.
  content.addEventListener("touchend", (e) => { if (row.dataset.held) e.preventDefault(); }, { passive: false });
  content.addEventListener("contextmenu", (e) => e.preventDefault());
}

function catTag(cat) {
  return h("span", { class: "cat-tag", style: { "--c": catColor(cat) } }, cat.emoji ? `${cat.emoji} ${cat.name}` : cat.name);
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
    if (row.dataset.held) { active = false; return; } // the long-press menu is open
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
  const undo = { label: "ביטול", run: () => setDone(id, false) };
  if (done && !r.repeat) toast(`בוצע: ${r.title}`, undo);
  updateBadge();
  saveCache();
  try {
    const res = await net.updateReminder(id, { done });
    upsertReminder(res.reminder);
    if (res.next) upsertReminder(res.next); // a repeating reminder: its next time
    if (res.removed) S.reminders = S.reminders.filter((x) => x.id !== res.removed); // undone: taken back
    saveCache();
    if (done && r.repeat) {
      toast(res.next ? `בוצע. הפעם הבאה: ${formatDue(res.next.due_at)}` : `בוצע: ${r.title}`, undo);
      setTimeout(render, 760);
    }
    if (!done) render();
  } catch (e) {
    Object.assign(r, prev);
    render();
    toast(errorText(e));
  }
}

async function snooze(id, patch, label) {
  try {
    const res = await net.updateReminder(id, patch);
    upsertReminder(res.reminder);
    saveCache();
    render();
    toast(`נודניק ${label}`);
    // The third time (and the sixth…) it was put off: "לוותר, לפרק או לקבוע שעה אמיתית?"
    const n = res.reminder.postponed || 0;
    if (isStuck(res.reminder) && n % STUCK_AFTER === 0) openStuck(id, { fresh: true });
  } catch (e) {
    toast(errorText(e));
  }
}

// ------------------------------------------------------------ "תקוע?"
/**
 * From the third time a reminder is put off (״אחר כך״, or its time moved later), the app
 * asks "לוותר, לפרק או לקבוע שעה אמיתית?": give it up (delete it, or hand it back), break
 * it into small steps (Claude, one tap), or pick a time to keep (`real_time`: the count
 * starts over). It asks by itself the third time (and the sixth…), when its notification
 * is tapped, and on the note. Rules only: asking costs nothing.
 */
const STUCK_AFTER = 3;
const STUCK_QUESTION = "לוותר, לפרק או לקבוע שעה אמיתית?";
const isStuck = (r) => !r.done_at && (r.postponed || 0) >= STUCK_AFTER && toDo(r);
const putOffText = (n) => `נדחה כבר ${n} פעמים`;

/** One small call to Claude: the steps go into the reminder's list, and the first one comes up soon. True when it worked. */
async function breakIntoSteps(id, btn) {
  if (S.config?.ai === false) { toast("Claude עוד לא מחובר"); return false; }
  if (btn) { btn.disabled = true; btn.replaceChildren(h("span", { class: "spinner" }), "מפרק…"); }
  try {
    const res = await api.steps(id);
    upsertReminder(res.reminder);
    saveCache();
    if (D?.id === id) {
      D.subtasks = (res.reminder.subtasks || []).map((x) => ({ ...x }));
      D.due_at = res.reminder.due_at;
      renderDetail();
    }
    render();
    updateBadge();
    const when = res.next_at && new Date(res.next_at) > new Date() ? `, ואזכיר על הראשון ${formatDue(res.next_at)}` : "";
    toast(`${res.steps.length} צעדים קטנים${when}`);
    return true;
  } catch (e) {
    toast(errorText(e));
    if (btn && D?.id === id) renderDetail();
    return false;
  }
}

/** "לוותר": deleted (a repeating one asks: only this time, or all of them), or handed back to the partner who sent it. */
function giveUp(r) {
  if (isMine(r)) removeReminder(r.id);
  else handOver(r.id, "partner");
}

/** "לקבוע שעה אמיתית": this time's time, picked to be kept. Not putting it off: the count starts over. */
async function keepRealTime(id, iso) {
  const r = S.reminders.find((x) => x.id === id);
  if (!r || !iso) return;
  const prev = { ...r };
  Object.assign(r, { due_at: iso, next_nag_at: iso, nag_count: 0, place: null, postponed: 0 });
  render();
  try {
    const res = await net.updateReminder(id, { real_time: iso });
    upsertReminder(res.reminder);
    saveCache();
    render();
    updateBadge();
    toast(`נקבע ל${formatDue(iso)}. הפעם בלי ״אחר כך״ 💪`);
  } catch (e) {
    Object.assign(r, prev);
    render();
    toast(errorText(e));
  }
}

/** The time a real time starts from on the wheels: the note's own time when it's ahead, else the next round hour. */
function realTimeStart(r, now = new Date()) {
  if (r.due_at && new Date(r.due_at) > now) return new Date(r.due_at);
  const d = new Date(now);
  d.setMinutes(0, 0, 0);
  d.setHours(d.getHours() + 1);
  return d;
}
/** A native date and time field over `target` (a row or a button): a tap opens the wheels; `onKeep` runs when they close. */
function realTimeInput(r, onPick, onKeep) {
  let picked = null;
  return pickerInput({
    type: "datetime-local", "aria-label": "לקבוע שעה אמיתית",
    value: toLocalInput(realTimeStart(r)), min: toLocalInput(new Date()),
  }, {
    onPick: (v) => {
      if (!v) return false;
      picked = new Date(v).toISOString();
      onPick?.(picked);
    },
    onDone: () => { if (picked) onKeep(picked); },
  });
}

// The question in a sheet of its own: by itself the third time, and from a tapped notification.
let SK = null; // { id, busy: "steps" | null, fresh }
function openStuck(id, { fresh = false } = {}) {
  const r = S.reminders.find((x) => x.id === id);
  if (!r) { toast("התזכורת לא נמצאה"); return; }
  if (!isStuck(r)) { openDetail(id); return; } // already answered (or done): the note itself
  SK = { id, busy: null, fresh };
  renderStuck();
  openSheet($("#sheet-stuck"));
}
function closeStuck() {
  closeSheet($("#sheet-stuck"));
  SK = null;
}

function renderStuck() {
  const d = $("#sheet-stuck");
  if (!SK) return;
  const r = S.reminders.find((x) => x.id === SK.id);
  if (!r || r.done_at) { closeStuck(); return; }
  const now = new Date();
  const busy = Boolean(SK.busy);
  const head = h("div", { class: "sheet-head" },
    h("div", { class: "sheet-grabber" }),
    h("div", { class: "sheet-bar" },
      h("button", { class: "circle-btn", "aria-label": "סגירה", onclick: closeStuck }, icon("xmark")),
      h("h2", { id: "stuck-title" }, "תקוע?"),
      h("span", {})));

  const rc = catById(r.category_id);
  const overdue = isOverdue(r, now);
  const when = overdue ? `באיחור של ${formatAgo(r.due_at, now)}` : r.due_at ? formatDue(r.due_at, now) : "בלי מועד";
  const note = h("div", { class: `hero stuck-note tone-${overdue ? "yellow" : toneOf(rc)}` },
    rc ? h("div", { class: "hero-cat" }, catTag(rc)) : null,
    h("div", { class: "progress-title hand" }, r.title),
    h("div", { class: "stuck-times hand" }, putOffText(r.postponed)),
    h("div", { class: `hero-status hand ${overdue ? "" : "ok"}` }, SK.fresh && !overdue ? `עכשיו: ${when}` : when));

  const timeText = h("span", {}, formatDue(realTimeStart(r, now).toISOString(), now));
  const choice = (iconName, color, title, sub, extra = null) => [
    settingIcon(iconName, color),
    h("span", { class: "row-title stuck-choice" }, h("strong", {}, title), h("span", { class: "stuck-sub" }, sub)),
    extra,
  ];
  const theirs = !isMine(r);
  const giveUpRow = h("button", {
    class: "row stuck-row", disabled: busy,
    onclick: () => { closeStuck(); giveUp(r); },
  }, choice("trash", "var(--c-red)", "לוותר",
    theirs ? `להחזיר ${toP()}`
      : r.repeat ? "על הפעם הזו, או על כל הפעמים"
      : "זה כבר לא חשוב: למחוק את הפתק"));
  const stepsRow = h("button", {
    class: "row stuck-row", disabled: busy,
    onclick: async () => {
      const id = r.id;
      SK.busy = "steps";
      renderStuck();
      const done = await breakIntoSteps(id);
      if (SK?.id !== id) return;
      closeStuck();
      if (done) openDetail(id); // the steps, in its list
    },
  }, choice("sparkles", "var(--c-blue)", SK.busy === "steps" ? "מפרק…" : "לפרק לצעדים",
    "Claude יפרק לצעדים קטנים, ואזכיר על הראשון",
    SK.busy === "steps" ? h("span", { class: "spinner" }) : null));
  const timeRow = h("label", { class: `row stuck-row${busy ? " is-busy" : ""}` },
    ...choice("clock", "var(--c-orange)", "לקבוע שעה אמיתית", "שעה שבאמת מתאימה, בלי עוד ״אחר כך״",
      h("span", { class: "time-pill" }, timeText)),
    busy ? null : realTimeInput(r, (iso) => { timeText.textContent = formatDue(iso); },
      (iso) => { const id = r.id; closeStuck(); keepRealTime(id, iso); }));

  const body = h("div", { class: "sheet-body" },
    note,
    h("p", { class: "stuck-question hand", id: "stuck-question" }, STUCK_QUESTION),
    h("section", { class: "section" },
      h("div", { class: "list", role: "group", "aria-labelledby": "stuck-question" }, giveUpRow, stepsRow, timeRow)),
    h("button", { class: "btn btn-plain btn-block stuck-keep", disabled: busy, onclick: closeStuck },
      SK.fresh && r.due_at ? `להשאיר ל${formatDue(r.due_at, now)}` : "לא עכשיו"));
  fillSheet(d, `${SK.id}:${SK.busy || ""}`, head, body);
}

/** On the note: a slip with the question and its three answers. */
function stuckCard(r) {
  const steps = h("button", { class: "stuck-act steps" }, icon("sparkles"), h("span", {}, "לפרק"));
  steps.addEventListener("click", () => breakIntoSteps(r.id, steps));
  const giveUpBtn = h("button", {
    class: "stuck-act give-up",
    onclick: async () => {
      if (isMine(r)) { deleteFromDetail(r); return; }
      const id = r.id;
      await saveDetail({ quiet: true });
      handOver(id, "partner");
    },
  }, icon(isMine(r) ? "trash" : "handBack"), h("span", {}, "לוותר"));
  const time = h("label", { class: "stuck-act real-time" }, icon("clock"), h("span", {}, "שעה אמיתית"),
    realTimeInput(r, null, async (iso) => {
      const id = r.id;
      await saveDetail({ quiet: true }); // the note's own edits first
      keepRealTime(id, iso);
    }));
  return h("div", { class: "stuck-card" },
    h("div", { class: "stuck-head" },
      h("strong", { class: "hand" }, "תקוע?"),
      h("span", { class: "stuck-count" }, putOffText(r.postponed))),
    h("p", { class: "stuck-text" }, STUCK_QUESTION),
    h("div", { class: "stuck-acts" }, giveUpBtn, steps, time));
}

// ------------------------------------------------------------ "לפרק לצעדים"
/**
 * A big or vague goal, worth breaking into steps: "לסדר את הדירה", "לארגן יום הולדת",
 * "לתכנן טיול לצפון". Rough words only: they decide when the app offers it after saving
 * a note, never call Claude by themselves.
 */
const BIG_GOAL = new RegExp([
  "(?:^|\\s)ו?ל(?:ארגן|תכנן|שפץ|התארגן ל|סדר את ה|פנות את ה|מיין את ה)",
  "(?:^|\\s)ו?לנקות את ה(?:בית|דירה|מחסן|חצר|מרפסת|ארונות)",
  "מעבר דירה|לעבור דירה|יום הולדת|יומולדת|חתונה|ב[רת] ?מצו?וה|מסיבה|אירוע|טיול|חופשה|שיפוץ|פרויקט|ניקיון ל?פסח|עבודת (?:גמר|סמינר)|מצגת",
].join("|"));
const looksBig = (r) => !r.done_at && !r.repeat && !(r.subtasks || []).length && BIG_GOAL.test(r.title || "");

/**
 * One small call to Claude: the note's goal becomes steps in its list, each with the time
 * to do it, and the note comes up at the first one. What was typed in the open note is
 * saved first, so Claude reads it. "ביטול" puts back the list, the time and where it stood.
 */
async function planSteps(id, btn) {
  if (S.config?.ai === false) { toast("Claude עוד לא מחובר"); return; }
  if (navigator.onLine === false) { toast("אין חיבור. Claude צריך אינטרנט כדי לפרק לצעדים"); return; }
  if (btn) { btn.disabled = true; btn.querySelector(".steps-title")?.replaceChildren(h("span", { class: "spinner" }), "מפרק לצעדים…"); }
  try {
    if (D?.id === id) {
      const patch = detailDirty();
      if (Object.keys(patch).length) {
        const saved = await net.updateReminder(id, patch);
        upsertReminder(saved.reminder);
      }
    }
    const r0 = S.reminders.find((x) => x.id === id);
    const prev = r0 && { subtasks: (r0.subtasks || []).map((x) => ({ ...x })), due_at: r0.due_at || null, progress: r0.progress ?? null };
    const res = await api.steps(id, { plan: true });
    upsertReminder(res.reminder);
    saveCache();
    if (D?.id === id) syncDetail(res.reminder);
    render();
    updateBadge();
    const first = (res.plan || []).find((x) => x.at);
    const n = res.steps.length;
    toast(first ? `${n} צעדים · הראשון ${formatDue(first.at)}` : `${n} צעדים ברשימה`,
      prev ? { label: "ביטול", run: () => undoSteps(id, prev) } : undefined);
  } catch (e) {
    toast(errorText(e));
    if (btn && D?.id === id) renderDetail();
  }
}

/** The open note takes the server's list and time (after a plan, a tick or an undo), keeping the rest of its edits. */
function syncDetail(r) {
  if (!D || D.id !== r.id) return;
  D.subtasks = (r.subtasks || []).map((x) => ({ ...x }));
  D.due_at = r.due_at;
  renderDetail();
}

async function undoSteps(id, prev) {
  try {
    const res = await net.updateReminder(id, { subtasks: prev.subtasks, due_at: prev.due_at, progress: prev.progress, restore: true });
    upsertReminder(res.reminder);
    saveCache();
    if (D?.id === id) syncDetail(res.reminder);
    render();
    updateBadge();
    toast("הפתק חזר כמו שהיה");
  } catch (e) { toast(errorText(e)); }
}

/** The row that offers it in a note without an open list: Claude suggests steps (with times, when the note can have them). */
function planRow(r) {
  const timed = !r.repeat && !waitsForPlace(r);
  const btn = h("button", { class: "row steps-row", type: "button" },
    h("span", { class: "steps-icon", "aria-hidden": "true" }, icon("sparkles")),
    h("span", { class: "steps-text" },
      h("span", { class: "steps-title" }, "לפרק לצעדים"),
      h("small", {}, timed ? "Claude יציע צעדים וזמן לכל אחד" : "Claude יציע צעדים קטנים")));
  btn.addEventListener("click", () => planSteps(r.id, btn));
  return btn;
}

/** Hands a reminder over: to the partner, back to me, or to both of us. */
async function handOver(id, who, rowEl) {
  const r = S.reminders.find((x) => x.id === id);
  if (!r || r.who === who) return;
  const prev = { ...r };
  if (rowEl && who === "partner") rowEl.classList.add("leaving");
  try {
    const res = await net.updateReminder(id, { who });
    upsertReminder(res.reminder);
    saveCache();
    setTimeout(render, rowEl ? 400 : 0);
    updateBadge();
    const msg = who === "both" ? `עכשיו ביחד עם ${partnerName()}`
      : who === "partner" ? (isMine(prev) ? `עבר ${toP()}` : `הוחזר ${toP()}`)
      : "עכשיו אצלך";
    toast(msg, isMine(prev) ? { label: "ביטול", run: () => handOver(id, prev.who || "me") } : undefined);
  } catch (e) {
    rowEl?.classList.remove("leaving");
    render();
    toast(errorText(e));
  }
}

// ------------------------------------------------------------ deleting
/**
 * Delete, from a swipe, the row's menu, the note or "סידור". A repeating note asks first,
 * as on iPhone: only this time, or this time and every one after it (`how` when it
 * already asked: "one" or "all"). Not deleted after all: a swiped row comes back.
 */
async function removeReminder(id, rowEl, how) {
  const r = S.reminders.find((x) => x.id === id);
  if (!r) return;
  if (r.repeat && isMine(r) && how === undefined) {
    how = await askRepeatDelete(r);
    if (!how) { render(); return; }
  }
  if (r.repeat && how === "one" && !r.done_at && r.due_at) return deleteThisTime(r, rowEl);
  return deleteReminder(id, rowEl, { following: Boolean(r.repeat) && how === "all" });
}

/** "only this time" ("one"), "this time and all after it" ("all"), or null: not deleted. */
function askRepeatDelete(r) {
  return actionSheet({
    title: [h("span", { class: "hand" }, r.title), `חוזר ${repeatText(r.repeat)}`],
    message: r.done_at
      ? "הפעם הזו כבר בוצעה. למחוק רק אותה, או גם את כל הפעמים הבאות?"
      : "למחוק רק את הפעם הזו, או גם את כל הפעמים הבאות?",
    actions: [
      { label: "למחוק רק את הפעם הזו", value: "one", destructive: true },
      { label: "למחוק את זו ואת כל הבאות", value: "all", destructive: true },
    ],
  });
}

/** Asks about each repeating note that `actions` (Claude's, after a review) delete. False: one was cancelled. */
async function askDeletes(actions) {
  for (const a of actions) {
    const r = a.action === "delete" ? S.reminders.find((x) => x.id === a.reminder_id) : null;
    if (!r?.repeat || !isMine(r)) continue;
    a.how = await askRepeatDelete(r);
    if (!a.how) return false;
  }
  return true;
}
/** One of Claude's delete actions, as asked: only this time of a repeating note is a skip. */
async function applyDelete(a) {
  const r = S.reminders.find((x) => x.id === a.reminder_id);
  if (r?.repeat && a.how === "one" && !r.done_at && r.due_at) {
    const res = await net.updateReminder(a.reminder_id, { skip: true });
    upsertReminder(res.reminder);
    return;
  }
  const res = await net.deleteReminder(a.reminder_id, a.how === "all");
  const gone = new Set([a.reminder_id, ...(res.following || []).map((x) => x.id)]);
  S.reminders = S.reminders.filter((x) => !gone.has(x.id));
}

/**
 * Only this time of a repeating note: the next time of the series comes instead (the
 * server skips to it; the series itself stays as it was). The undo brings this time back.
 */
async function deleteThisTime(r, rowEl) {
  const before = { due_at: r.due_at, subtasks: r.subtasks };
  rowEl?.classList.add("leaving");
  try {
    const res = await net.updateReminder(r.id, { skip: true });
    upsertReminder(res.reminder);
    saveCache();
    if (rowEl) setTimeout(render, 400); else render();
    updateBadge();
    const next = res.reminder?.due_at;
    toast(next && !res.queued ? `נמחק לפעם הזו. הפעם הבאה: ${formatDue(next)}` : "נמחק לפעם הזו", {
      label: "ביטול",
      run: async () => {
        try {
          const ticked = (before.subtasks || []).some((x) => x.done);
          const back = await net.updateReminder(r.id, { unskip: before.due_at, ...(ticked ? { subtasks: before.subtasks } : {}) });
          upsertReminder(back.reminder);
          saveCache();
          render();
          updateBadge();
        } catch (e) { toast(errorText(e)); }
      },
    });
  } catch (e) {
    rowEl?.classList.remove("leaving");
    render();
    toast(errorText(e));
  }
}

/** Deletes a note (`following`: a repeating one from this time on). The undo makes it again, with its own id. */
async function deleteReminder(id, rowEl, { following = false } = {}) {
  const idx = S.reminders.findIndex((x) => x.id === id);
  if (idx < 0) return;
  const [r] = S.reminders.splice(idx, 1);
  if (rowEl) { rowEl.classList.add("leaving"); setTimeout(render, 400); } else render();
  updateBadge();
  saveCache();
  try {
    const res = await net.deleteReminder(id, following);
    const del = res.deleted || r;
    // A time already done, from here on: the times after it went too (the open one among them).
    const more = res.following || [];
    if (more.length) {
      const gone = new Set(more.map((x) => x.id));
      S.reminders = S.reminders.filter((x) => !gone.has(x.id));
      saveCache();
      updateBadge();
      if (rowEl) setTimeout(render, 420); else render();
    }
    toast(following ? `נמחק, עם כל הפעמים הבאות: ${r.title}` : `נמחק: ${r.title}`, {
      label: "ביטול",
      run: async () => {
        try {
          const out = await net.createReminders([del, ...more].map((x) => ({ ...x, id: x.id })));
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

/**
 * The snooze choices for a reminder: "later" puts the note off to that time (the server
 * moves its time, so it leaves the fridge). `first` runs before the snooze (a sheet closes
 * and saves its edits).
 */
function snoozeMenu(anchor, id, first) {
  const at = (d) => ({ snooze_until: d.toISOString() });
  const go = (patch, label) => async () => { await first?.(); snooze(id, patch, label); };
  const r = S.reminders.find((x) => x.id === id);
  const skip = r?.repeat
    ? [{ label: "לדלג לפעם הבאה", icon: "repeat", run: go({ skip: true }, "יחזור בפעם הבאה") }]
    : [];
  // The times as they are when the menu opens: "this evening" only before 19:00, and
  // after midnight the next 09:00 is this morning, not tomorrow's.
  const now = new Date();
  const evening = now.getHours() < 19 ? presetTime("evening", now) : null;
  const morning = presetTime("tomorrow", now);
  if (now.getHours() < 5) morning.setDate(morning.getDate() - 1);
  const morningLabel = now.getHours() < 5 ? "הבוקר ב־09:00" : "מחר ב־09:00";
  const inMin = (m) => new Date(now.getTime() + m * 60_000);
  // "Later" never brings a note forward: a choice before its own time (the one in the
  // open sheet, which is saved first) is left out. Further ahead than all of them, it
  // can go a day after its time.
  const dueIso = D?.id === id ? D.due_at : r?.due_at;
  const due = dueIso && new Date(dueIso) > now ? new Date(dueIso) : null;
  const times = [
    { label: "עוד 10 דקות", icon: "clock", at: inMin(10), run: go({ snooze_min: 10 }, "בעוד 10 דקות") },
    { label: "עוד 30 דקות", icon: "clock", at: inMin(30), run: go({ snooze_min: 30 }, "בעוד חצי שעה") },
    { label: "עוד שעה", icon: "clock", at: inMin(60), run: go({ snooze_min: 60 }, "בעוד שעה") },
    evening ? { label: "הערב ב־19:00", icon: "moon", at: evening, run: go(at(evening), "הערב ב־19:00") } : null,
    { label: morningLabel, icon: "sun", at: morning, run: go(at(morning), morningLabel) },
  ].filter((x) => x && (!due || x.at > due));
  if (due && !times.length) {
    const next = new Date(due);
    next.setDate(next.getDate() + 1);
    const when = formatDue(next.toISOString(), now);
    times.push({ label: `יום אחרי, ${when}`, icon: "calendar", run: go(at(next), when) });
  }
  openMenu(anchor, [...skip, ...times]);
}

// ============================================================ home: the fridge and the notebook
function groupReminders(now) {
  const isToday = (iso) => Boolean(iso) && dayDiff(new Date(iso), now) === 0;
  const g = { fridge: [], today: [], tomorrow: [], later: [], places: [], undated: [], doneToday: [], away: [] };
  for (const r of myOpen()) {
    // Overdue and urgent-today notes go on the fridge, where they can't be missed.
    if (isOverdue(r, now) || (r.priority === "high" && isToday(r.due_at))) g.fridge.push(r);
    else if (!r.due_at) (r.place ? g.places : g.undated).push(r);
    else {
      const d = dayDiff(new Date(r.due_at), now);
      (d === 0 ? g.today : d === 1 ? g.tomorrow : g.later).push(r);
    }
  }
  for (const k of ["today", "tomorrow", "later", "places", "undated"]) g[k].sort(byDue);
  g.fridge.sort((a, b) => Number(isOverdue(b, now)) - Number(isOverdue(a, now)) || byDue(a, b));
  g.doneToday = S.reminders.filter((r) => r.done_at && isToday(r.done_at) && toDo(r))
    .sort((a, b) => new Date(a.done_at) - new Date(b.done_at));
  // What I handed to the partner: still open, then what got done today.
  g.away = [
    ...S.reminders.filter((r) => !r.done_at && handedAway(r)).sort(byDue),
    ...S.reminders.filter((r) => r.done_at && handedAway(r) && isToday(r.done_at)),
  ];
  return g;
}

/**
 * A note on the fridge: what it is and how late, then the two things done with a late
 * note, right on it: "בוצע", or put it off (the same choices as "אחר כך" in the note).
 */
function stickyNote(r, now, i) {
  const overdue = isOverdue(r, now);
  const cat = catById(r.category_id);
  const due = r.due_at ? new Date(r.due_at) : null;
  const when = overdue ? `לפני ${formatAgo(r.due_at, now)}`
    : due ? (dayDiff(due, now) === 0 ? formatTime(due) : formatDue(r.due_at, now)) : "";
  const label = cat ? (cat.emoji ? `${cat.emoji} ${cat.name}` : cat.name)
    : r.who === "both" ? "👥 ביחד" : !isMine(r) ? `💌 ${fromP()}` : null;
  const nag = r.nag_count ? h("span", { class: "sticky-nag", "aria-label": r.nag_count === 1 ? "הזכרתי פעם אחת" : `הזכרתי ${r.nag_count} פעמים` },
    icon("bell"), String(r.nag_count)) : null;
  const open = h("button", { class: "sticky-open", onclick: () => openDetail(r.id) },
    h("span", { class: "sticky-top" },
      h("span", { class: "stamp" }, isStuck(r) ? "תקוע?" : overdue ? "באיחור" : "חשוב"),
      label ? h("span", { class: "sticky-cat" }, label) : null),
    h("span", { class: "sticky-title hand" }, r.title),
    h("span", { class: "sticky-when hand" },
      when ? h("span", {}, when) : null,
      listCount(r) ? h("span", { class: "sticky-list" }, `☐ ${listCount(r).short}`) : null,
      nag));
  const note = h("article", {
    class: `sticky tone-${overdue ? "yellow" : "pink"}`, style: { "--tilt": TILTS[i % TILTS.length] }, dataset: { id: r.id },
  }, open);
  const done = h("button", { class: "sticky-done", "aria-label": `לסמן כבוצע: ${r.title}` }, icon("scribble"), "בוצע");
  done.addEventListener("click", () => {
    note.classList.add("peel");
    setTimeout(() => setDone(r.id, true), 380);
  });
  const later = h("button", { class: "sticky-later", "aria-label": `אחר כך: ${r.title}` }, icon("clock"));
  later.addEventListener("click", () => snoozeMenu(later, r.id));
  note.append(h("div", { class: "sticky-foot" }, done, later));
  return note;
}

/** One ruled page; each section gets a handwritten heading. `extra` goes at the bottom of the page. */
function notebook(sections, now, extra = []) {
  const parts = [];
  for (const s of sections) {
    if (!s.items.length) continue;
    const open = s.items.filter((r) => !r.done_at).length;
    parts.push(h("h2", { class: "nb-head" }, h("span", { class: "hand" }, s.title),
      open ? h("span", { class: "nb-count" }, String(open)) : null));
    for (const r of s.items) {
      parts.push(reminderRow(r, now, { when: s.when, showCategory: s.showCategory !== false, showWho: s.showWho !== false }));
    }
  }
  parts.push(...extra.filter(Boolean));
  return parts.length ? h("section", { class: "notebook" }, parts) : null;
}

function doneToggle(done, now, { showCategory = true } = {}) {
  if (!done.length) return [];
  const sorted = [...done].sort((a, b) => new Date(b.done_at) - new Date(a.done_at));
  const link = h("button", { class: "nb-link", onclick: () => { S.showDone = !S.showDone; render(); } },
    S.showDone ? "הסתרת מה שהושלם" : done.length === 1 ? "הצגת פתק אחד שהושלם" : `הצגת ${done.length} שהושלמו`);
  if (!S.showDone) return [link];
  return [h("h2", { class: "nb-head" }, h("span", { class: "hand" }, "הושלמו")),
    ...sorted.map((r) => reminderRow(r, now, { showCategory })), link];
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
  if (S.loaded && S.joined && !keySaved() && S.reminders.length >= 3) {
    out.push(banner("key", "var(--c-yellow)", "לגבות את הקוד האישי",
      "שומרים אותו במחזיק המפתחות, ואז שום תזכורת לא הולכת לאיבוד כשמחליפים אייפון.",
      { label: "גיבוי", run: openKeySheet }));
  }
  if (S.config && S.config.ai === false) {
    out.push(banner("sparkles", "var(--c-indigo)", "Claude עוד לא מחובר",
      "הפתקים יישמרו כמו שהם עד שיוגדר מפתח ה־API בשרת."));
  }
  if (outbox.size || navigator.onLine === false) {
    const n = outbox.size;
    out.unshift(banner("cloudOff", "var(--c-gray)", navigator.onLine === false ? "אין חיבור" : "ממתין לחיבור",
      n ? `${n === 1 ? "שינוי אחד שמור" : `${n} שינויים שמורים`} בטלפון, ויישלחו לבד כשהחיבור יחזור.`
        : "אפשר להמשיך כרגיל: מה שמשנים נשמר בטלפון ונשלח כשהחיבור חוזר.",
      n && navigator.onLine !== false ? { label: "לשלוח", run: () => flush() } : null));
  }
  return out;
}

function emptyNote(doneToday) {
  return h("div", { class: "empty-note" },
    h("div", { class: "sticky tone-yellow", style: { "--tilt": "-2deg" } },
      h("p", { class: "sticky-title hand" }, doneToday ? "הכל סגור להיום!" : "המקרר ריק"),
      h("p", { class: "empty-text" }, "מה צריך לזכור? אפשר לכתוב או להקליט, ו־Claude יפצל, יבין מתי וימיין למגירות.")),
    h("button", { class: "btn btn-prominent", onclick: () => openCompose({ focus: true }) }, icon("pencil"), "לכתוב פתק"));
}

/** Today has nothing left on it, but other days do. */
function freeToday() {
  return h("section", { class: "notebook" },
    h("h2", { class: "nb-head" }, h("span", { class: "hand" }, "היום")),
    h("p", { class: "nb-empty hand" }, "אין משימות להיום"));
}

function renderHome() {
  const v = $(VIEWS.home);
  const now = new Date();
  // Today, another day of the coming week picked on the strip, or the notes with no day.
  const sel = homeDay(now);
  const loose = sel === UNDATED;
  const selD = sel && !loose ? keyDate(sel) : null;
  const tomorrow = selD && dayDiff(selD, now) === 1;
  const heading = loose ? "בלי תאריך" : !selD ? "היום" : tomorrow ? "מחר" : longDay.format(selD);
  const sub = loose ? null : !selD ? handDate(now) : tomorrow ? handDate(selD) : `${selD.getDate()}.${selD.getMonth() + 1}`;
  const navbar = navBar({
    title: heading,
    // Settings and search, one group like the one on the other side.
    lead: [h("div", { class: "nav-group nav-icons" },
      h("button", { "aria-label": "הגדרות", title: "הגדרות", onclick: () => switchTab("settings") }, icon("gear")),
      h("button", { "aria-label": "חיפוש, או לשאול את נודניק", title: "חיפוש", onclick: () => openSearch() }, icon("search")))],
    // The two other ways to see the notes, as one group: by day, and by drawer.
    trail: [h("div", { class: "nav-group" },
      h("button", { "aria-label": "לוח חודשי", title: "לוח חודשי", onclick: () => openCalendar() }, icon("calendar")),
      h("button", { onclick: () => switchTab("cats") }, icon("folder"), "מגירות"))],
  });
  const title = h("div", { class: "title-block" },
    h("h1", { class: "large-title", id: "home-title" }, heading),
    sub ? h("button", { class: "title-hand hand title-link", "aria-label": `${sub}, לוח חודשי`, onclick: () => openCalendar(sel) },
      sub) : null);
  const strip = S.loaded ? weekBar(now, sel) : null;
  const body = sel ? [] : [...banners()];
  if (!S.loaded) {
    body.push(h("section", { class: "notebook" },
      h("h2", { class: "nb-head" }, h("span", { class: "skeleton", style: { inlineSize: "90px" } })),
      [0, 1, 2].map(() => h("div", { class: "rrow" }, h("div", { class: "rrow-content" }, h("span", { class: "check" }),
        h("div", { class: "rrow-main" }, h("div", { class: "skeleton", style: { inlineSize: "62%" } })))))));
  } else if (loose) {
    body.push(undatedPage(groupReminders(now), now));
  } else if (sel) {
    body.push(otherDay(sel, now));
  } else {
    const g = groupReminders(now);
    body.push(weeklyNote(now), dailyNote(now));
    if (g.fridge.length) {
      body.push(h("h2", { class: "fridge-label" }, icon("bellRing"), "על המקרר"),
        h("div", { class: "fridge" }, g.fridge.map((r, i) => stickyNote(r, now, i))));
    }
    // Only today here: the other days are a tap away on the strip, the rest in the calendar.
    const today = [...g.today, ...g.doneToday];
    if (!myOpen().length) body.push(emptyNote(g.doneToday.length));
    else if (today.length) body.push(notebook([{ title: g.fridge.length ? "עוד היום" : "היום", items: today, when: "time" }], now));
    else if (!g.fridge.length) body.push(freeToday());
    const aside = asideRows(g);
    if (aside.length) body.push(h("div", { class: "list home-aside" }, aside));
  }
  v.replaceChildren(...[navbar, title, strip, ...body].filter(Boolean));
  observeTitle(v);
}

// ============================================================ search, and asking נודניק
// Every note, done ones too: what is on the phone right away, and older done ones from the
// server (no Claude). A question ("מה יש לי מחר?") goes to Claude once, on a tap or Enter,
// and a change it suggests ("תזיז את כל מה שבשישי לראשון") waits for the user's OK.
let SR = null; // { q, server: { q, items }, ask: { q, busy?, answer?, reminders?, actions?, applied?, error? } }
let searchTimer = 0;
const ASK_CHIPS = ["מה יש לי מחר?", "מתי שילמתי ארנונה?", "תזיז את כל מה שבשישי לראשון"];
const QUESTION = /[?？]\s*$|^(?:מה|מתי|איפה|כמה|מי|האם|למה|איזה|אילו|יש לי|תזיז|תעביר|תדחה|תסמן|תמחק|תבטל)(?:\s|$)/;
const searchWords = (q) => [...new Set(q.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [])].filter((w) => w.length >= 2);
const PREFIXES = "והבלמשכ";

/** The notes on the phone with every word of the search, in the title, notes or list ("בארנונה" finds "ארנונה"). */
function searchLocal(q) {
  const words = searchWords(q);
  if (!words.length) return [];
  return S.reminders.filter((r) => {
    const t = `${r.title} ${r.notes || ""} ${(r.subtasks || []).map((x) => x.text).join(" ")}`.toLowerCase();
    return words.every((w) => t.includes(w) || (w.length > 3 && PREFIXES.includes(w[0]) && t.includes(w.slice(1))));
  });
}

function openSearch(q = "") {
  SR = { q, server: null, ask: null };
  const d = $("#sheet-search");
  const input = h("input", {
    type: "search", class: "search-input", value: q, autofocus: true, autocomplete: "off", enterkeyhint: "search",
    placeholder: "לחפש, או לשאול את נודניק", "aria-label": "חיפוש, או שאלה לנודניק",
  });
  input.addEventListener("input", () => { SR.q = input.value; renderSearchResults(); fetchOlder(); });
  input.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.isComposing) return;
    e.preventDefault();
    if (QUESTION.test(SR.q.trim())) askNudnik(SR.q);
    else input.blur();
  });
  d.replaceChildren(
    h("div", { class: "sheet-head" },
      h("div", { class: "sheet-grabber" }),
      h("div", { class: "sheet-bar" },
        h("button", { class: "circle-btn", "aria-label": "סגירה", onclick: closeSearch }, icon("xmark")),
        h("h2", { id: "search-title" }, "חיפוש"),
        h("span", {})),
      h("label", { class: "search-field" }, icon("search"), input)),
    h("div", { class: "sheet-body search-body" }));
  renderSearchResults();
  openSheet(d);
}
function closeSearch() {
  SR = null;
  clearTimeout(searchTimer);
  closeSheet($("#sheet-search"));
  render();
}
function setSearchText(text) {
  const input = $("#sheet-search .search-input");
  if (input) input.value = text;
  SR.q = text;
}

/** Older done notes, from the server, a moment after the typing stops. */
function fetchOlder() {
  clearTimeout(searchTimer);
  const q = SR?.q.trim();
  if (!q || !searchWords(q).length || QUESTION.test(q)) return;
  searchTimer = setTimeout(async () => {
    try {
      const res = await api.search(q);
      if (SR && SR.q.trim() === q) { SR.server = { q, items: res.reminders || [] }; renderSearchResults(); }
    } catch { /* offline: what is on the phone is enough */ }
  }, 350);
}

async function askNudnik(text) {
  const q = text.trim();
  if (!q || !SR) return;
  if (S.config?.ai === false) { toast("Claude עוד לא מחובר"); return; }
  SR.ask = { q, busy: true };
  document.activeElement?.blur?.();
  renderSearchResults();
  try {
    const res = await api.ask(q);
    if (SR?.ask?.q !== q) return;
    SR.ask = { q, answer: res.answer || "לא מצאתי תשובה", reminders: res.reminders || [], actions: res.actions || [] };
  } catch (e) {
    if (SR?.ask?.q !== q) return;
    SR.ask = { q, error: errorText(e) };
  }
  renderSearchResults();
}

/** The changes Claude suggested, after the user's OK: one by one, like doing them by hand. */
async function applyAsk(ask) {
  if (!(await askDeletes(ask.actions))) return;
  const acts = ask.actions;
  ask.actions = [];
  ask.applying = true;
  renderSearchResults();
  let ok = 0;
  for (const a of acts) {
    try {
      if (a.action === "delete") {
        await applyDelete(a);
      } else {
        const res = await net.updateReminder(a.reminder_id, a.action === "done" ? { done: true } : { due_at: a.due_at });
        upsertReminder(res.reminder);
        if (res.next) upsertReminder(res.next);
      }
      ok++;
    } catch (e) {
      toast(errorText(e));
    }
  }
  ask.applying = false;
  ask.applied = ok === acts.length ? (ok === 1 ? "בוצע" : `בוצעו ${ok} השינויים`) : `בוצעו ${ok} מתוך ${acts.length}`;
  saveCache();
  render();
  updateBadge();
}

/** A done note from before the last two weeks: not on the phone, so a tap offers to bring it back. */
function olderRow(r, now) {
  const content = h("div", { class: "rrow-content" },
    h("span", { class: "check on", "aria-hidden": "true" }, icon("scribble")),
    h("div", { class: "rrow-main" },
      h("div", { class: "rrow-title" }, h("span", { class: "rrow-text" }, r.title)),
      h("div", { class: "rrow-meta" },
        h("span", { class: "meta" }, `הושלם ${formatDue(r.done_at, now)}`),
        r.notes ? h("span", { class: "meta" }, r.notes.length > 50 ? `${r.notes.slice(0, 49)}…` : r.notes) : null)));
  content.addEventListener("click", () => openMenu(content, [{
    label: "להחזיר לרשימה", icon: "handBack",
    run: async () => {
      try {
        const res = await net.updateReminder(r.id, { done: false });
        upsertReminder(res.reminder);
        saveCache();
        render();
        toast("חזר לרשימה");
      } catch (e) { toast(errorText(e)); }
    },
  }]));
  return h("div", { class: "rrow done", dataset: { id: r.id } }, content);
}
const liveRow = (r, now) => {
  const live = S.reminders.find((x) => x.id === r.id);
  return live ? reminderRow(live, now) : olderRow(r, now);
};

function askRow(q, prominent) {
  return h("button", { class: `ask-row${prominent ? " prominent" : ""}`, onclick: () => askNudnik(q) },
    h("span", { class: "row-icon", style: { background: "linear-gradient(135deg,#8B7CFF,#5A45E6)" } }, icon("sparkles")),
    h("span", { class: "ask-label" }, h("strong", {}, "לשאול את נודניק"), h("span", {}, `״${q}״`)),
    h("span", { class: "row-chevron" }, icon("chevron")));
}

function askCard(ask, now) {
  if (ask.busy) {
    return h("section", { class: "ask-card" }, h("div", { class: "thinking" }, h("span", { class: "spinner" }), h("span", { class: "hand" }, "נודניק חושב…")));
  }
  if (ask.error) {
    return h("section", { class: "ask-card" },
      h("p", { class: "ask-answer" }, ask.error),
      h("button", { class: "btn btn-tinted btn-small", onclick: () => askNudnik(ask.q) }, "לנסות שוב"));
  }
  const verb = { move: "clock", done: "check", delete: "trash" };
  // The answer on a note of its own; the reminders it is about under it, as in any list.
  const refs = ask.reminders.length ? h("section", { class: "notebook ask-refs" }, ask.reminders.map((r) => liveRow(r, now))) : null;
  return [h("section", { class: "ask-card" },
    // a long answer in smaller handwriting, so it still reads at a glance
    h("p", { class: `ask-answer hand${ask.answer.length > 70 ? " long" : ""}` }, ask.answer),
    ask.actions.length ? h("div", { class: "ask-actions" },
      h("div", { class: "list" }, ask.actions.map((a) => h("div", { class: "row" },
        h("span", { class: `ask-verb ${a.action}` }, icon(verb[a.action])),
        h("span", { class: "row-title" }, a.title),
        h("span", { class: "row-value" }, a.action === "move" ? formatDue(a.due_at, now) : a.action === "done" ? "בוצע" : "מחיקה")))),
      h("div", { class: "ask-buttons" },
        h("button", { class: "btn btn-prominent", onclick: () => applyAsk(ask) }, ask.actions.length > 1 ? `לבצע (${ask.actions.length})` : "לבצע"),
        h("button", { class: "btn btn-gray", onclick: () => { ask.actions = []; renderSearchResults(); } }, "לא עכשיו"))) : null,
    ask.applying ? h("div", { class: "thinking" }, h("span", { class: "spinner" })) : null,
    ask.applied ? h("p", { class: "ask-done" }, icon("check"), ask.applied) : null), refs];
}

function renderSearchResults() {
  const body = SR && $("#sheet-search .search-body");
  if (!body) return;
  const now = new Date();
  const q = SR.q.trim();
  if (!q) {
    body.replaceChildren(
      h("p", { class: "search-hint" }, icon("search"), "מילה מתוך פתק, גם ממה שכבר בוצע"),
      h("section", { class: "section" },
        h("h3", { class: "list-header" }, "או לשאול את נודניק"),
        h("div", { class: "list" }, ASK_CHIPS.map((c) => h("button", { class: "row ask-example", onclick: () => { setSearchText(c); askNudnik(c); } },
          h("span", { class: "ask-spark", "aria-hidden": "true" }, icon("sparkles")),
          h("span", { class: "row-title" }, c),
          h("span", { class: "row-chevron" }, icon("chevron"))))),
        h("p", { class: "list-footer" }, "שאלה עוברת ל־Claude. שינוי שהוא מציע מחכה לאישור שלך.")));
    return;
  }
  const found = searchLocal(q);
  const older = (SR.server?.q === q ? SR.server.items : []).filter((r) => r.done_at && !S.reminders.some((x) => x.id === r.id));
  const open = found.filter((r) => !r.done_at)
    .sort((a, b) => (a.due_at ? new Date(a.due_at) : Infinity) - (b.due_at ? new Date(b.due_at) : Infinity));
  const done = [...found.filter((r) => r.done_at), ...older].sort((a, b) => new Date(b.done_at) - new Date(a.done_at));
  const ask = SR.ask?.q === q ? askCard(SR.ask, now) : null;
  const isQ = QUESTION.test(q);
  const results = [];
  if (open.length) {
    results.push(h("h2", { class: "nb-head" }, h("span", { class: "hand" }, "פתוחים"), h("span", { class: "nb-count" }, String(open.length))),
      ...open.map((r) => reminderRow(r, now)));
  }
  if (done.length) {
    results.push(h("h2", { class: "nb-head" }, h("span", { class: "hand" }, "הושלמו")), ...done.slice(0, 40).map((r) => liveRow(r, now)));
  }
  const list = results.length ? h("section", { class: "notebook" }, results) : null;
  const none = !results.length && !ask && !isQ
    ? h("p", { class: "empty-text search-empty" }, `לא נמצא פתק עם ״${q}״`) : null;
  body.replaceChildren(...[
    ask ?? (isQ || !results.length ? askRow(q, true) : null),
    none,
    list,
    !ask && !isQ && results.length ? askRow(q, false) : null,
  ].flat().filter(Boolean));
}

// ============================================================ today's morning and evening messages
const DAILY = {
  summary: { icon: "sun", mode: "plan", action: "לתכנן עכשיו" },
  wrap: { icon: "moon", mode: "wrap", action: "לסגור את היום" },
};

const dailyOpen = new Set(); // earlier messages of today unfolded on the note (by sent_at)

/**
 * What נודניק sent today, word for word: the morning message and, later, the evening one,
 * on a little note at the top of home. The latest is open, an earlier one folds to a line
 * (a tap opens it). The button does what tapping the latest notification did, while there
 * is still something to plan or close. Under the morning one, what the morning plan moved,
 * with "ביטול"; with the morning message off, the plan gets the note on its own.
 */
function dailyNote(now) {
  const plan = todaysPlan(now);
  const today = (S.daily || []).filter((d) => DAILY[d.kind] && dayDiff(new Date(d.sent_at), now) === 0);
  if (plan && !today.some((d) => d.kind === "summary")) {
    today.push({ kind: "summary", title: "☀️ סידרתי לך את היום", body: "", url: null, sent_at: plan.at });
  }
  if (!today.length) return null;
  today.sort((a, b) => new Date(a.sent_at) - new Date(b.sent_at));
  const latest = today[today.length - 1];
  const k = DAILY[latest.kind];
  const open = latest.url?.includes(`${k.mode}=1`) ? triageItems(k.mode, now).length : 0;
  return h("section", { class: `daily tone-${latest.kind === "wrap" ? "night" : "day"}`, "aria-label": "מה נודניק שלח היום" },
    today.map((d) => dailyMessage(d, d === latest, d.kind === "summary" ? plan ?? planUndone(now) : null, now)),
    h("div", { class: "daily-foot" },
      open ? h("button", { class: "daily-go", onclick: () => openTriage(k.mode) },
        k.action, h("span", { class: "daily-count" }, String(open)), icon("chevron")) : h("span"),
      h("span", { class: "daily-sign hand", "aria-hidden": "true" }, "נודניק", icon("bell"))));
}

function dailyMessage(d, latest, plan, now) {
  const head = [
    h("span", { class: "daily-icon", "aria-hidden": "true" }, icon(DAILY[d.kind].icon)),
    h(latest ? "h2" : "span", { class: "daily-title hand" }, d.title.replace(/^\p{Extended_Pictographic}\uFE0F?\s*/u, "")),
    h("time", { class: "daily-time", datetime: d.sent_at }, formatTime(new Date(d.sent_at))),
  ];
  // The message's line about the plan ("↪️ …") gives way to the moves themselves, first,
  // where the message told them; then the rest of the day ("ועוד…"). Once undone, a word that it was.
  const text = plan ? d.body.split("\n").filter((l) => !l.startsWith(PLAN_MARK)).join("\n") : d.body;
  const body = [
    plan?.undone ? h("p", { class: "plan-undone" }, icon("handBack"), "ביטלת את הסידור של הבוקר. הכל נשאר איפה שהיה.") : null,
    plan && !plan.undone ? planList(plan, now) : null,
    text ? h("p", { class: "daily-body" }, text) : null,
  ];
  if (latest) return h("article", { class: `daily-msg ${d.kind}` }, h("div", { class: "daily-head" }, head), body);
  // Folded and unfolded in place: a re-render would move the page under the finger.
  const msg = h("article", { class: `daily-msg ${d.kind}` });
  const toggle = h("button", { class: "daily-head", onclick: () => setFolded(!msg.classList.contains("folded")) },
    head, h("span", { class: "daily-fold", "aria-hidden": "true" }, icon("chevron")));
  const setFolded = (folded) => {
    msg.classList.toggle("folded", folded);
    toggle.setAttribute("aria-expanded", String(!folded));
    if (folded) dailyOpen.delete(d.sent_at); else dailyOpen.add(d.sent_at);
  };
  msg.append(toggle, ...body.filter(Boolean));
  setFolded(!dailyOpen.has(d.sent_at));
  return msg;
}

// ============================================================ the morning plan ("סידור בוקר")
// Each morning the server moves what was left undone to a time today, and gives a note or
// two with no date a time when the day has room (dayplan.ts). The note on home lists what
// moved, from where to when; a tap opens the note, "ביטול" puts everything back.
const PLAN_MARK = "↪️";

/** This morning's plan while it has something to show: today's, not undone. */
function todaysPlan(now) {
  const p = S.dayPlan;
  if (!p || p.undone || !p.moves?.length || dayDiff(new Date(p.at), now) !== 0) return null;
  return p;
}

/** This morning's plan, taken back with "ביטול": the note says so instead of the moves. */
function planUndone(now) {
  const p = S.dayPlan;
  return p?.undone && p.moves?.length && dayDiff(new Date(p.at), now) === 0 ? p : null;
}

/** Where a moved note came from: yesterday, earlier, or no date at all. */
function planFrom(m, now) {
  if (!m.from) return "בלי תאריך";
  const d = -dayDiff(new Date(m.from), now);
  return d <= 1 ? "מאתמול" : d === 2 ? "משלשום" : `מלפני ${d} ימים`;
}

function planList(plan, now) {
  const rows = [...plan.moves].sort((a, b) => a.to.localeCompare(b.to)).map((m) => {
    const r = S.reminders.find((x) => x.id === m.id);
    if (!r) return null; // deleted since
    // Its time now: moved again by hand since, it shows where it is.
    const at = r.due_at ? new Date(r.due_at) : null;
    const when = !at ? "בלי מועד" : dayDiff(at, now) === 0 ? formatTime(at) : formatDue(r.due_at, now);
    return h("button", { class: `plan-row${r.done_at ? " done" : ""}`, onclick: () => openDetail(m.id) },
      h("span", { class: "plan-title" }, r.title),
      h("span", { class: "plan-from" }, planFrom(m, now)),
      h("span", { class: "plan-to" }, when));
  }).filter(Boolean);
  if (!rows.length) return null;
  const label = plan.moves.some((m) => m.from) ? "הזזתי להיום" : "מצאתי להם זמן היום";
  return h("div", { class: "plan", role: "group", "aria-label": "מה הבוקר סידר" },
    h("div", { class: "plan-bar" },
      h("span", { class: "plan-label" }, label),
      h("button", { class: "plan-undo", onclick: undoPlan, "aria-label": "ביטול: להחזיר הכל כמו שהיה" }, icon("handBack"), "ביטול")),
    rows);
}

/** "ביטול": everything the morning plan moved goes back (what was changed since stays). */
async function undoPlan() {
  try {
    const res = await api.undoPlan();
    for (const r of res.reminders || []) upsertReminder(r);
    S.dayPlan = res.day_plan ?? (S.dayPlan && { ...S.dayPlan, undone: true });
    saveCache();
    render();
    updateBadge();
    toast(res.kept ? `חזר כמו שהיה. ${res.kept === 1 ? "פתק אחד שכבר שינית נשאר" : `${res.kept} פתקים שכבר שינית נשארו`}` : "הכל חזר כמו שהיה");
  } catch (e) {
    if (e?.code === "no_plan" && S.dayPlan) { S.dayPlan = { ...S.dayPlan, undone: true }; saveCache(); render(); }
    toast(errorText(e));
  }
}

// ============================================================ the weekly summary (Fridays)
// Fridays at 10:00 נודניק sends what was done this week, what keeps being put off, and what
// is maybe not needed anymore (rules on the server, no Claude). It stays on home over the
// weekend as a little note; its button opens the list, to delete, close or move each one.
const WEEK_SEEN = "nudnik.weekSeen"; // the sent_at of the weekly note that was put away
const weekSeen = () => { try { return localStorage.getItem(WEEK_SEEN); } catch { return null; } };
let W = null; // the open weekly sheet: { data, handled: ids acted on here (kept, moved, broken down) }

/** "3 ימים", "שבועיים", "חודש", as the server says it (weekly.ts spanText). */
function spanText(d) {
  if (d < 7) return d === 1 ? "יום" : d === 2 ? "יומיים" : `${d} ימים`;
  if (d < 28) { const w = Math.round(d / 7); return w === 1 ? "שבוע" : w === 2 ? "שבועיים" : `${w} שבועות`; }
  const m = Math.round(d / 30);
  return m <= 1 ? "חודש" : m === 2 ? "חודשיים" : `${m} חודשים`;
}
const weekWhy = (it) => it.why === "postponed" ? `נדחה ${it.n === 2 ? "פעמיים" : `${it.n} פעמים`}`
  : it.why === "overdue" ? `באיחור של ${spanText(it.n)}` : `בלי תאריך כבר ${spanText(it.n)}`;

/** The summary's notes that are still open on the phone, each with why it is there. */
function weekItems(list, handled = new Set()) {
  return (list || []).map((it) => ({ it, r: S.reminders.find((x) => x.id === it.id) }))
    .filter(({ it, r }) => r && !r.done_at && !handled.has(it.id));
}

/**
 * The weekly note on home, under the date: on the day it came and the day after, until
 * it is put away (✕, this phone only). Three numbers, what was done, and the way in.
 */
function weeklyNote(now) {
  const w = S.weekly;
  if (!w?.data || weekSeen() === w.sent_at) return null;
  const age = dayDiff(new Date(w.sent_at), now);
  if (age > 0 || age < -1) return null;
  const d = w.data;
  const put = weekItems(d.postponed).length;
  const stale = weekItems(d.stale).length;
  const stat = (n, label, cls) => h("div", { class: `week-stat ${cls}` },
    h("b", { class: "hand" }, String(n)), h("span", {}, label));
  const note = h("section", { class: "daily weekly", "aria-label": "סיכום השבוע" },
    h("div", { class: "daily-head" },
      h("span", { class: "daily-icon", "aria-hidden": "true" }, icon("calendar")),
      h("h2", { class: "daily-title hand" }, "סיכום השבוע"),
      h("button", {
        class: "week-close", "aria-label": "להסתיר את סיכום השבוע",
        onclick: () => {
          try { localStorage.setItem(WEEK_SEEN, w.sent_at); } catch { /* ignore */ }
          note.classList.add("leaving");
          setTimeout(render, 260);
        },
      }, icon("xmark"))),
    h("div", { class: "week-stats" },
      stat(d.done.count, d.done.count === 1 ? "נסגר" : "נסגרו", "done"),
      stat(put, "נדחו שוב ושוב", "put"),
      stat(stale, "אולי למחוק", "stale")),
    d.done.titles?.length
      ? h("p", { class: "daily-body week-done" }, "השבוע: ", d.done.titles.slice(0, 3).join(", "),
        d.done.count > 3 ? ` ועוד ${d.done.count - 3}` : "")
      : null,
    h("div", { class: "daily-foot" },
      h("button", { class: "daily-go", onclick: () => openWeek(d) },
        put + stale ? "לעבור על זה" : "לראות הכל",
        put + stale ? h("span", { class: "daily-count" }, String(put + stale)) : null, icon("chevron")),
      h("span", { class: "daily-sign hand", "aria-hidden": "true" }, "נודניק", icon("bell"))));
  return note;
}

function openWeek(data) {
  W = { data, handled: new Set() };
  renderWeek();
  openSheet($("#sheet-week"));
}
function closeWeek() { closeSheet($("#sheet-week")); W = null; }

/** The summary as it stands right now (Settings, or a link with no kept summary). */
async function showWeekNow(btn) {
  if (btn) { btn.disabled = true; btn.replaceChildren(h("span", { class: "spinner" }), "מסכם…"); }
  try {
    const res = await api.weekly();
    openWeek(res.data);
  } catch (e) { toast(errorText(e)); }
  if (btn) { btn.disabled = false; btn.replaceChildren("לראות את סיכום השבוע עכשיו"); }
}

/** Each choice takes the note off this list: kept, done, deleted, moved, or broken into steps. */
async function weekAct(r, act, rowEl, btn) {
  if (!W) return;
  const leave = () => {
    W?.handled.add(r.id);
    rowEl?.classList.add("leaving");
    setTimeout(() => W && renderWeek(), 300);
  };
  if (act === "keep") { leave(); toast(`נשאר: ${r.title}`); return; }
  if (act === "steps") {
    await breakIntoSteps(r.id, btn);
    // Broken down, its count starts over; on a failure it stays on the list.
    if (S.reminders.find((x) => x.id === r.id)?.postponed === 0) leave(); else if (W) renderWeek();
    return;
  }
  leave();
  if (act === "done") return setDone(r.id, true);
  if (act === "delete") return removeReminder(r.id, null);
  try {
    const res = await net.updateReminder(r.id, { due_at: laterDay(r, 1).toISOString() });
    upsertReminder(res.reminder);
    saveCache();
    render();
    updateBadge();
    toast(`${r.title}: מחר`);
  } catch (e) { toast(errorText(e)); }
  if (W) renderWeek();
}

function renderWeek() {
  const dlg = $("#sheet-week");
  if (!W) return;
  const d = W.data;
  const choice = (label, iconName, run, cls = "") =>
    h("button", { class: `tri-btn ${cls}`, onclick: run }, icon(iconName), h("span", {}, label));
  const row = ({ it, r }, kind) => {
    const el = h("div", { class: "triage-row" });
    const act = (a) => (e) => weekAct(r, a, el, e?.currentTarget);
    el.append(
      h("div", { class: "triage-top" },
        h("button", { class: "triage-title", onclick: () => { closeWeek(); openDetail(r.id); } },
          h("span", { class: "hand" }, r.title),
          h("span", { class: `triage-when ${kind === "stale" ? "" : "late"}` }, weekWhy(it))),
        kind === "put" && isMine(r)
          ? h("button", { class: "triage-del", onclick: act("delete"), "aria-label": `למחוק: ${r.title}` }, icon("trash")) : null),
      h("div", { class: "triage-actions" }, kind === "stale"
        ? [choice("למחוק", "trash", act("delete"), "danger"), choice("בוצע", "check", act("done"), "done"),
          choice("להשאיר", "pin", act("keep"))]
        // Put off again and again: done, smaller steps, or one more day (not another week of it).
        : [choice("בוצע", "check", act("done"), "done"),
          S.config?.ai !== false && toDo(r) ? choice("לפרק לצעדים", "sparkles", act("steps")) : null,
          r.repeat ? null : choice("מחר", "sun", act("tomorrow"))]));
    return el;
  };
  const stale = weekItems(d.stale, W.handled);
  const put = weekItems(d.postponed, W.handled);
  const n = d.done.count;
  const body = h("div", { class: "sheet-body" },
    h("div", { class: "week-hero" },
      h("div", { class: "sticky tone-green week-big", style: { "--tilt": "-2deg" } },
        h("b", { class: "hand" }, String(n)),
        h("span", {}, n === 1 ? "פתק נסגר השבוע" : "פתקים נסגרו השבוע"),
        d.done.last_week ? h("small", {}, `בשבוע שעבר: ${d.done.last_week}`) : null),
      d.done.titles?.length
        ? h("ul", { class: "week-done-list" }, d.done.titles.map((t) => h("li", {}, icon("check"), h("span", {}, t))))
        : h("p", { class: "hint" }, "השבוע עוד לא נסגר פתק. יש עוד סופ״ש 🙂")));
  if (stale.length) {
    body.append(h("h3", { class: "week-head" }, icon("trash"), "אולי כבר לא צריך"),
      h("p", { class: "hint week-hint" }, "לא נגעו בהם הרבה זמן, או שנדחו שוב ושוב. מה שלא צריך, מוחקים (אפשר לבטל)."),
      h("div", { class: "triage-list" }, stale.map((x) => row(x, "stale"))));
  }
  if (put.length) {
    body.append(h("h3", { class: "week-head" }, icon("repeat"), "נדחה שוב ושוב"),
      h("p", { class: "hint week-hint" }, "אולי צריך זמן אחר, או לפרק לצעדים קטנים."),
      h("div", { class: "triage-list" }, put.map((x) => row(x, "put"))));
  }
  if (!stale.length && !put.length) {
    body.append(h("div", { class: "empty week-clean" },
      h("p", { class: "hand week-clean-title" }, "אין מה לנקות"),
      h("p", {}, "שום דבר לא נגרר מהשבוע. סופ״ש נעים 🌿")));
  }
  fillSheet(dlg, "week", h("div", { class: "sheet-head" },
    h("div", { class: "sheet-grabber" }),
    h("div", { class: "sheet-bar" },
      h("button", { class: "circle-btn", "aria-label": "סגירה", onclick: closeWeek }, icon("xmark")),
      h("h2", { id: "week-title" }, "סיכום השבוע"),
      h("button", { class: "circle-btn primary", "aria-label": "סיום", onclick: closeWeek }, icon("check")))), body);
}

// ============================================================ the coming week: seven days pinned at the top of home
// A tap on a day shows it right there on home, in place of today, so nothing that is
// coming needs a search or the calendar. The last place on the strip is "בלי תאריך":
// every open note with no day, the same way.
const UNDATED = "undated";

/** What home shows: a day key within the coming week, UNDATED, or null for today. */
function homeDay(now) {
  const k = S.homeDay;
  if (!k || k === UNDATED) return k || null;
  const diff = dayDiff(keyDate(k), now);
  return diff > 0 && diff < 7 ? k : null;
}

/** Shows a day of the strip on home, from the top, with today's place kept for coming back. */
function pickHomeDay(k) {
  const now = new Date();
  const was = homeDay(now);
  const next = k === dayKey(now) ? null : k;
  if (next === was) return;
  const v = $(VIEWS.home);
  if (!was) scrollPos.homeToday = scrollY;
  S.homeDay = next;
  unguard?.();
  paint("home");
  scrollTo(0, next ? 0 : scrollPos.homeToday || 0);
  v.dataset.swap = !was || (next && next > was) ? "next" : "prev";
  clearTimeout(pickHomeDay.t);
  pickHomeDay.t = setTimeout(() => delete v.dataset.swap, 320);
}

/** Seven days from today, pinned under the bar: a dot for each note (up to three), today first. */
function weekBar(now, sel) {
  const byDay = remindersByDay();
  const today = startOfDay(now);
  const late = myOpen().filter((r) => isOverdue(r, now) && dayDiff(new Date(r.due_at), now) < 0);
  const days = Array.from({ length: 7 }, (_, i) => {
    const d = new Date(today);
    d.setDate(d.getDate() + i);
    const items = byDay.get(dayKey(d)) || [];
    // What is late from earlier days is today's business too.
    return { d, k: dayKey(d), items: i === 0 ? [...late, ...items] : items };
  });
  const loose = myOpen().filter((r) => !r.due_at);
  const looseOn = sel === UNDATED;
  const undated = h("button", {
    class: ["wb-day", "wb-undated", looseOn && "sel", !loose.length && "free"].filter(Boolean).join(" "),
    "aria-label": `בלי תאריך, ${countText(loose.length)}`, "aria-pressed": String(looseOn), onclick: () => pickHomeDay(UNDATED),
  },
    h("span", { class: "wb-name" }, "בלי תאריך"),
    h("span", { class: "wb-num" }, String(loose.length)),
    dayDots(loose, now));
  return h("nav", { class: "week-bar", "aria-label": "השבוע הקרוב, ומה שבלי תאריך" },
    h("div", { class: "week-bar-in" }, days.map(({ d, k, items }, i) => {
      const open = items.filter((r) => !r.done_at).length;
      const on = k === (sel || dayKey(now));
      const say = [i === 0 ? "היום" : i === 1 ? "מחר" : null, `${longDay.format(d)} ${d.getDate()}.${d.getMonth() + 1}`,
        open ? countText(open) : items.length ? "הכל בוצע" : "אין משימות"].filter(Boolean).join(", ");
      return h("button", {
        class: ["wb-day", i === 0 && "today", on && "sel", !open && "free", d.getDay() === 6 && "shabbat"].filter(Boolean).join(" "),
        "aria-label": say, "aria-pressed": String(on), onclick: () => pickHomeDay(k),
      },
        h("span", { class: "wb-name" }, i === 0 ? "היום" : WEEKDAYS[d.getDay()]),
        h("span", { class: "wb-num" }, String(d.getDate())),
        dayDots(items, now));
    }), undated));
}

/** The open notes with no day, on home: by place, then whenever, and a note for them. */
function undatedPage(g, now) {
  const add = h("button", { class: "nb-link nb-add", onclick: () => openCompose({ focus: true }) }, icon("plus"), "פתק חדש");
  if (g.places.length || g.undated.length) {
    return notebook([{ title: "לפי מקום", items: g.places }, { title: "מתי שיתאפשר", items: g.undated }], now, [add]);
  }
  return h("section", { class: "notebook" },
    h("h2", { class: "nb-head" }, h("span", { class: "hand" }, "בלי תאריך")),
    h("p", { class: "nb-empty hand" }, "כל המשימות עם תאריך"),
    add);
}

/** Another day of the coming week on home: its notes, and a note for it. */
function otherDay(k, now) {
  const d = keyDate(k);
  const diff = dayDiff(d, now);
  const items = remindersByDay().get(k) || [];
  const head = diff === 1 ? "מחר" : longDay.format(d).replace(/^יום\s+/, "");
  const addHere = h("button", { class: "nb-link nb-add", onclick: () => composeOnDay(d, now) },
    icon("plus"), diff === 1 ? "פתק למחר" : "פתק ליום הזה");
  return items.length
    ? notebook([{ title: head, items, when: "time" }], now, [addHere])
    : h("section", { class: "notebook" },
      h("h2", { class: "nb-head" }, h("span", { class: "hand" }, head)),
      h("p", { class: "nb-empty hand" }, "אין משימות ביום הזה"),
      addHere);
}

/** "אצל דקל": what I handed to the partner, as a plain row under today ("בלי תאריך" is on the strip). */
function asideRows(g) {
  const away = g.away.filter((r) => !r.done_at).length;
  return [
    away ? h("button", { class: "row", onclick: () => navigate(() => { S.tab = "cats"; S.catId = "partner"; }) },
      settingIcon("heart", "var(--c-pink)"), h("span", { class: "row-title" }, `אצל ${partnerName()}`),
      h("span", { class: "row-value" }, String(away)), icon("chevron")) : null,
  ].filter(Boolean);
}

const countText = (n) => (n === 0 ? "אין משימות" : n === 1 ? "משימה אחת" : `${n} משימות`);

// ============================================================ the calendar: a month on one page
const WEEKDAYS = ["א׳", "ב׳", "ג׳", "ד׳", "ה׳", "ו׳", "ש׳"];
const monthName = new Intl.DateTimeFormat("he-IL", { month: "long" });
const hebMonth = (() => {
  try { return new Intl.DateTimeFormat("he-IL-u-ca-hebrew", { month: "long" }); } catch { return null; }
})();
const pad2 = (n) => String(n).padStart(2, "0");
/** A day as "YYYY-MM-DD" in the phone's own time, and back. */
const dayKey = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const keyDate = (k) => { const [y, m, d] = k.split("-").map(Number); return new Date(y, m - 1, d); };
const monthOf = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-01`;

/**
 * My notes by the day they belong to: the day they're due, open or done (a ticked note
 * stays on its day, like on a paper planner). A note with no time that got done sits on
 * the day it was done. The server sends what was done in the last 14 days.
 */
function remindersByDay() {
  const map = new Map();
  for (const r of S.reminders) {
    if (!toDo(r)) continue;
    const at = r.due_at || r.done_at;
    if (!at) continue;
    const k = dayKey(new Date(at));
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(r);
  }
  for (const list of map.values()) list.sort((a, b) => Number(Boolean(a.done_at)) - Number(Boolean(b.done_at)) || byDue(a, b));
  return map;
}

/** Up to three ink dots under a day: open notes in their drawer's colour, late ones red, done ones faint. */
function dayDots(items, now) {
  const open = items.filter((r) => !r.done_at);
  const shown = (open.length ? open : items).slice(0, 3);
  return h("span", { class: "dots", "aria-hidden": "true" }, shown.map((r) => h("i", {
    class: r.done_at ? "done" : isOverdue(r, now) ? "late" : "",
    style: { "--c": catColor(catById(r.category_id)) },
  })));
}

/** Opens the calendar on a day (today by default), or on the notes with no day. */
function openCalendar(day = null, { undated = false } = {}) {
  const d = day ? keyDate(day) : startOfDay(new Date());
  scrollPos.cal = 0; // from the home screen it always opens at the top
  navigate(() => { S.tab = "cal"; S.cal = { month: monthOf(d), day: dayKey(d), slide: null }; });
  if (undated) $("#cal-undated")?.scrollIntoView({ block: "start" });
}

/**
 * Draws the calendar again for a new day or month. The month stays where it is on the
 * screen: render() would hold on to a note row instead, and a longer or shorter day
 * would then move the month under the finger.
 */
function repaintCalendar() {
  const y = scrollY;
  paint("cal");
  const to = Math.round(Math.max(0, Math.min(y, document.documentElement.scrollHeight - innerHeight)));
  if (Math.abs(scrollY - to) >= 1) scrollTo(0, to);
  if (to > 0) guardTop(to);
}

let swipedAt = 0; // a month flicked away: the tap that ends the flick isn't a tap on a day
function selectDay(k) {
  if (Date.now() - swipedAt < 400 || S.cal.day === k) return;
  S.cal.day = k;
  repaintCalendar();
}

/** Next (+1) or previous (-1) month. Picks today there, or else its first day with something open. */
function shiftMonth(step) {
  const m = keyDate(S.cal.month);
  m.setMonth(m.getMonth() + step);
  const now = new Date();
  const byDay = remindersByDay();
  const days = new Date(m.getFullYear(), m.getMonth() + 1, 0).getDate();
  let pick = null;
  if (m.getFullYear() === now.getFullYear() && m.getMonth() === now.getMonth()) pick = dayKey(now);
  for (let n = 1; !pick && n <= days; n++) {
    const k = dayKey(new Date(m.getFullYear(), m.getMonth(), n));
    if ((byDay.get(k) || []).some((r) => !r.done_at)) pick = k;
  }
  S.cal = { month: monthOf(m), day: pick || dayKey(m), slide: step > 0 ? "next" : "prev" };
  repaintCalendar();
}

/** A flick across the month turns the page: towards the start of the line (right, in Hebrew) is next. */
function attachMonthSwipe(el) {
  const rtl = document.dir === "rtl";
  let x0 = 0, y0 = 0, pid = null, sideways = null;
  el.addEventListener("pointerdown", (e) => { x0 = e.clientX; y0 = e.clientY; pid = e.pointerId; sideways = null; });
  el.addEventListener("pointermove", (e) => {
    if (e.pointerId !== pid || sideways !== null) return;
    const mx = e.clientX - x0, my = e.clientY - y0;
    if (Math.abs(mx) < 12 && Math.abs(my) < 12) return;
    sideways = Math.abs(mx) > Math.abs(my) * 1.2;
  });
  const end = (e) => {
    if (e.pointerId !== pid) return;
    pid = null;
    const mx = e.clientX - x0;
    if (!sideways || Math.abs(mx) < 44) return;
    swipedAt = Date.now();
    shiftMonth((rtl ? mx > 0 : mx < 0) ? 1 : -1);
  };
  el.addEventListener("pointerup", end);
  el.addEventListener("pointercancel", () => { pid = null; });
}

/** The month page: the days of the week, then the month, a week on each line. */
function monthPage(first, selected, byDay, now) {
  const year = first.getFullYear(), month = first.getMonth();
  const days = new Date(year, month + 1, 0).getDate();
  const cells = [];
  for (let i = 0; i < first.getDay(); i++) cells.push(h("span", { class: "cal-day blank", "aria-hidden": "true" }));
  for (let n = 1; n <= days; n++) {
    const d = new Date(year, month, n);
    const k = dayKey(d);
    const items = byDay.get(k) || [];
    const open = items.filter((r) => !r.done_at).length;
    const diff = dayDiff(d, now);
    const say = [diff === 0 ? "היום" : diff === 1 ? "מחר" : null, `${longDay.format(d)} ${n} ב${monthName.format(d)}`,
      open ? countText(open) : items.length ? "הכל בוצע" : null].filter(Boolean).join(", ");
    cells.push(h("button", {
      class: ["cal-day", diff === 0 && "today", diff < 0 && "past", k === selected && "sel", d.getDay() === 6 && "shabbat"]
        .filter(Boolean).join(" "),
      "aria-label": say, "aria-pressed": String(k === selected),
      onclick: () => selectDay(k),
    }, h("span", { class: "cal-num" }, String(n)), dayDots(items, now)));
  }
  while (cells.length % 7) cells.push(h("span", { class: "cal-day blank", "aria-hidden": "true" }));
  const page = h("section", { class: "cal" },
    h("div", { class: "cal-week", "aria-hidden": "true" },
      WEEKDAYS.map((w, i) => h("span", { class: i === 6 ? "shabbat" : "" }, w))),
    h("div", {
      class: `cal-grid ${S.cal.slide ? `slide-${S.cal.slide}` : ""}`, role: "group",
      "aria-label": `${monthName.format(first)} ${year}`,
    }, cells));
  attachMonthSwipe(page);
  return page;
}

function renderCalendar() {
  const v = $(VIEWS.cal);
  const now = new Date();
  if (!S.cal.month) S.cal = { month: monthOf(now), day: dayKey(now), slide: null };
  const first = keyDate(S.cal.month);
  const last = new Date(first.getFullYear(), first.getMonth() + 1, 0);
  const sel = keyDate(S.cal.day);
  const byDay = remindersByDay();
  const thisMonth = monthOf(now) === S.cal.month;
  // The Hebrew months the page spans: "כסלו–טבת".
  const heb = hebMonth ? [...new Set([hebMonth.format(first), hebMonth.format(last)])].join("–") : "";

  const title = h("div", { class: "title-block cal-title" },
    h("h1", { class: "large-title", id: "cal-title" }, monthName.format(first)),
    h("span", { class: "title-hand hand" }, String(first.getFullYear())),
    h("div", { class: "cal-nav" },
      h("button", { class: "icon-btn cal-prev", "aria-label": "החודש הקודם", onclick: () => shiftMonth(-1) }, icon("chevron")),
      h("button", { class: "icon-btn", "aria-label": "החודש הבא", onclick: () => shiftMonth(1) }, icon("chevron"))),
    h("div", { class: "cal-sub" },
      heb ? h("span", { class: "cal-heb" }, heb) : null,
      thisMonth ? null : h("button", { class: "cal-today", onclick: () => backToToday(now) }, `חזרה ל${monthName.format(now)}`)));

  // The day picked: its notes, on a notebook page under the month.
  const diff = dayDiff(sel, now);
  const items = byDay.get(S.cal.day) || [];
  const head = dayTitle(sel, now);
  // From today on, a note can be written straight onto the day picked.
  const addHere = diff >= 0 ? h("button", { class: "nb-link nb-add", onclick: () => composeOnDay(sel, now) },
    icon("plus"), diff === 0 ? "פתק להיום" : diff === 1 ? "פתק למחר" : "פתק ליום הזה") : null;
  const dayPage = items.length
    ? notebook([{ title: head, items, when: "time" }], now, [addHere])
    : h("section", { class: "notebook" },
      h("h2", { class: "nb-head" }, h("span", { class: "hand" }, head)),
      h("p", { class: "nb-empty hand" }, diff < 0 ? "לא היה כלום ביום הזה" : "אין משימות ביום הזה"),
      addHere);

  // Notes with no day: by place, and whenever.
  const g = groupReminders(now);
  const undated = notebook([
    { title: "לפי מקום", items: g.places },
    { title: "מתי שיתאפשר", items: g.undated },
  ], now);

  v.replaceChildren(...[
    navBar({ title: `${monthName.format(first)} ${first.getFullYear()}`, lead: backBtn("היום", () => switchTab("home")) }),
    title,
    monthPage(first, S.cal.day, byDay, now),
    dayPage,
    undated ? h("h2", { class: "fridge-label cal-undated", id: "cal-undated" }, icon("tray"), "בלי תאריך") : null,
    undated,
  ].filter(Boolean));
  S.cal.slide = null;
  observeTitle(v);
}

/** The pad, with the day already written at the start ("מחר ", "יום ראשון 13.12 "): Claude reads it as the date. */
function composeOnDay(d, now) {
  const diff = dayDiff(d, now);
  const day = diff === 0 ? "היום" : diff === 1 ? "מחר" : `${longDay.format(d)} ${d.getDate()}.${d.getMonth() + 1}`;
  openCompose({ focus: true, text: `${day} ` });
}

/** Back to this month and today, without leaving the calendar. */
function backToToday(now) {
  S.cal = { month: monthOf(now), day: dayKey(now), slide: keyDate(S.cal.month) > now ? "prev" : "next" };
  repaintCalendar();
}

// ============================================================ drawers (categories)
/** A drawer as a folder. `preview`: a picture of it (the drawer editor), not a button. */
function folder({ id, c, n, overdue, next }, { preview = false } = {}) {
  const name = c ? c.name : "בלי מגירה";
  // n counts what is open in the drawer; next is the note peeking out of it.
  const tone = c?.color || "gray";
  const count = n === 0 ? "ריקה" : n === 1 ? "פתק אחד" : `${n} פתקים`;
  return h(preview ? "div" : "button", {
    class: `folder ${n ? "" : "empty"} ${preview ? "folder-preview" : ""}`, style: { "--f": `var(--f-${tone})`, "--fb": `var(--fb-${tone})` },
    "aria-label": preview ? null : `${name}: ${count}${overdue ? `, ${overdue} באיחור` : ""}`,
    onclick: preview ? null : () => navigate(() => { S.catId = id; }),
  },
    h("span", { class: "folder-tab" }),
    h("span", { class: "folder-back" }),
    n ? h("span", { class: "folder-paper p1" }) : null,
    n ? h("span", { class: "folder-paper p2 hand" }, next?.title || "") : null,
    h("span", { class: "folder-front" },
      h("span", { class: "folder-name" }, c ? (c.emoji ? `${c.emoji} ${name}` : name) : `📥 ${name}`),
      h("span", { class: "folder-count" }, h("span", { class: "hand" }, count),
        overdue ? h("span", { class: "late" }, "באיחור") : null)));
}

function renderCats() {
  const v = $(VIEWS.cats);
  const now = new Date();
  const stats = (pred) => {
    const open = openReminders().filter(pred).sort(byDue);
    return { n: open.length, overdue: open.filter((r) => isOverdue(r, now)).length, next: open[0] };
  };
  const tiles = [];
  // נודניק לשניים: one drawer for everything shared with the partner, first.
  const shared = stats(isShared);
  if (S.partner || shared.n) tiles.push(folder({ id: "partner", c: PARTNER_DRAWER(), ...shared }));
  tiles.push(...S.categories.map((c) => folder({ id: c.id, c, ...stats((r) => isMine(r) && r.category_id === c.id) })));
  const none = stats((r) => isMine(r) && !r.category_id);
  if (none.n) tiles.push(folder({ id: "none", c: null, ...none }));
  tiles.push(h("button", { class: "folder add", onclick: () => openCategoryEditor(null) },
    icon("plus"), h("span", { class: "hand" }, "מגירה חדשה")));
  v.replaceChildren(...[
    navBar({ title: "מגירות", lead: backBtn("היום", () => switchTab("home")),
      trail: [iconBtn("plus", "מגירה חדשה", () => openCategoryEditor(null))] }),
    h("div", { class: "title-block" },
      h("h1", { class: "large-title", id: "cats-title" }, "מגירות"),
      h("span", { class: "title-hand hand" }, "Claude מסדר לבד")),
    S.categories.length || none.n ? null
      : h("p", { class: "lead-note" }, "כשמוסיפים פתקים, Claude פותח מגירות לבד לפי מה שקשור."),
    h("div", { class: "drawers" }, tiles),
    h("div", { class: "ai-card" },
      h("span", { class: "ai-glyph" }, icon("sparkles")),
      h("div", { class: "banner-text" },
        h("strong", {}, "סידור חכם"),
        h("span", {}, "Claude ממיין כל פתק חדש. אפשר גם לבקש ממנו לסדר את כל המגירות מחדש.")),
      h("button", { class: "btn btn-tinted btn-small", onclick: startOrganize }, "לסדר")),
    S.partner ? null : h("div", { class: "ai-card pair-card" },
      h("span", { class: "ai-glyph pair-glyph" }, icon("heart")),
      h("div", { class: "banner-text" },
        h("strong", {}, "נודניק לשניים"),
        h("span", {}, "מעבירים משימה לבן או לבת הזוג, והנודניק מציק שם עד שזה נעשה.")),
      h("button", { class: "btn btn-tinted btn-small", onclick: openPartnerSheet }, "להזמין")),
  ].filter(Boolean));
  observeTitle(v);
}

/** The shared drawer looks like a folder of its own. */
const PARTNER_DRAWER = () => ({ name: `עם ${partnerName()}`, emoji: "💞", color: "pink" });

function renderCategory() {
  if (S.catId === "partner") { renderShared(); return; }
  const v = $(VIEWS.cat);
  const id = S.catId;
  const c = id === "none" ? null : catById(id);
  if (id !== "none" && !c) { S.catId = null; showView(); return; }
  const now = new Date();
  const name = c ? c.name : "בלי מגירה";
  const inCat = (r) => isMine(r) && (id === "none" ? !r.category_id : r.category_id === id);
  const open = openReminders().filter(inCat).sort(byDue);
  const done = S.reminders.filter((r) => r.done_at && inCat(r));
  const back = backBtn("מגירות", () => navigate(() => { S.catId = null; }));
  const trail = c ? [iconBtn("ellipsis", "אפשרויות", (e) => openMenu(e.currentTarget, [
    { label: "עריכת המגירה", icon: "pencil", run: () => openCategoryEditor(c) },
    { label: "מחיקת המגירה", icon: "trash", destructive: true, run: () => deleteCategory(c) },
  ]))] : [];
  const body = [];
  if (!open.length) {
    body.push(h("div", { class: "empty" },
      h("h2", { class: "hand" }, "המגירה ריקה"),
      h("p", {}, "אין כאן פתקים פתוחים.")));
  }
  body.push(notebook(
    [{ title: "פתוחים", items: open, when: "day", showCategory: false }],
    now, doneToggle(done, now, { showCategory: false })));
  v.replaceChildren(
    navBar({ title: `${c?.emoji ? c.emoji + " " : ""}${name}`, lead: back, trail }),
    h("div", { class: "title-block" },
      h("h1", { class: "large-title" }, c?.emoji ? h("span", { class: "title-emoji" }, c.emoji) : null, name),
      h("span", { class: "title-hand hand" }, open.length === 0 ? "" : open.length === 1 ? "פתק אחד פתוח" : `${open.length} פתקים פתוחים`)),
    ...body.filter(Boolean));
  observeTitle(v);
}

/** The shared drawer: what waits on the partner, what came from them, and what is for both. */
function renderShared() {
  const v = $(VIEWS.cat);
  const now = new Date();
  const open = openReminders().filter(isShared);
  const done = S.reminders.filter((r) => r.done_at && isShared(r));
  const name = partnerName();
  const back = backBtn("מגירות", () => navigate(() => { S.catId = null; }));
  const sections = [
    { title: `אצל ${name}`, items: open.filter(handedAway).sort(byDue), when: "day", showWho: false },
    { title: fromP(), items: open.filter((r) => !isMine(r) && r.who === "me").sort(byDue), when: "day", showWho: false },
    { title: "ביחד", items: open.filter((r) => r.who === "both").sort(byDue), when: "day", showWho: false },
  ];
  const body = [];
  if (!S.partner) {
    body.push(h("div", { class: "empty" },
      h("h2", { class: "hand" }, "נודניק לשניים"),
      h("p", {}, "מחברים את בן או בת הזוג, ואז אפשר להעביר משימות ולראות מתי הן בוצעו."),
      h("button", { class: "btn btn-prominent", onclick: openPartnerSheet }, icon("heart"), "להזמין")));
  } else if (!open.length) {
    body.push(h("div", { class: "empty" },
      h("h2", { class: "hand" }, "אין כרגע משימות משותפות"),
      h("p", {}, `בפתק בוחרים ״של מי״ ← ${name}, או כותבים ״תזכיר ${toP()}…״.`)));
  }
  body.push(notebook(sections, now, doneToggle(done, now)));
  v.replaceChildren(
    navBar({ title: `💞 עם ${name}`, lead: back }),
    h("div", { class: "title-block" },
      h("h1", { class: "large-title" }, h("span", { class: "title-emoji" }, "💞"), `עם ${name}`),
      h("span", { class: "title-hand hand" }, "נודניק לשניים")),
    ...body.filter(Boolean));
  observeTitle(v);
}

async function deleteCategory(c) {
  try {
    const res = await api.deleteCategory(c.id);
    S.categories = res.categories;
    for (const r of S.reminders) if (r.category_id === c.id) r.category_id = null;
    saveCache();
    navigate(() => { S.catId = null; });
    toast(`המגירה ״${c.name}״ נמחקה. הפתקים שלה נשארו.`);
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
/** An hour setting. `toPatch` turns "HH:MM" into the settings change; the page re-renders once the picker closes. */
function timePill(label, value, toPatch) {
  const shown = h("span", {}, value);
  const input = pickerInput({ type: "time", value, "aria-label": label }, {
    onPick: (v) => {
      if (!v) return false;
      shown.textContent = v;
      changeSettings(toPatch(v), { rerender: false });
    },
    onDone: render,
  });
  return h("label", { class: "time-pill" }, shown, input);
}
function timeRow(label, value, toPatch) {
  return h("div", { class: "row" }, h("span", { class: "row-title" }, label), timePill(label, value, toPatch));
}
/** A switch with its hour on the same line ("תוכנית בוקר · 08:00"); the hour shows while it's on. */
function switchTimeRow(label, on, at, iconEl, onToggle, toPatch) {
  const input = h("input", { type: "checkbox", role: "switch", class: "switch", checked: on, "aria-label": label });
  input.addEventListener("change", () => onToggle(input.checked));
  return h("div", { class: "row" }, iconEl, h("span", { class: "row-title" }, label),
    on ? timePill(`${label}, שעה`, at, toPatch) : null, input);
}
const settingIcon = (name, color) => h("span", { class: "row-icon", style: { background: color } }, icon(name));

let settingsTimer = 0;
// Bumped on every change made here. A save's answer is kept only when no newer change
// came after it; otherwise it would put back a switch that was just flipped.
let settingsSeq = 0;
let settingsSaved = 0; // the last change the server has
const settingsPending = () => settingsSaved !== settingsSeq;
function changeSettings(patch, { rerender = true } = {}) {
  const next = { ...S.settings, ...patch };
  for (const k of NESTED) next[k] = { ...S.settings[k], ...(patch[k] || {}) };
  S.settings = next;
  saveCache();
  if (rerender) render();
  const seq = ++settingsSeq;
  clearTimeout(settingsTimer);
  settingsTimer = setTimeout(async () => {
    try {
      const res = await send({ kind: "settings", settings: S.settings, tz: S.tz });
      if (res.queued) { settingsSaved = seq; return; } // sent when the connection is back
      if (seq !== settingsSeq) return; // a newer change is on its way: its answer is the one to keep
      settingsSaved = seq;
      S.settings = withDefaults(res.settings);
      saveCache();
    } catch (e) {
      if (seq === settingsSeq) settingsSaved = seq; // the next refresh brings back what the server has
      toast(errorText(e));
    }
  }, 400);
}

// ------------------------------------------------------------ appearance (theme.js, saved on this device)
const theme = () => window.nudnikTheme || null;
const THEME_BY = [["system", "כמו האייפון"], ["sun", "בשקיעה ובזריחה"], ["hours", "בשעות קבועות"]];
const setTheme = (patch) => theme()?.set(patch, render);
function themeOption(kind, label, checked) {
  return h("button", {
    class: "theme-option", role: "radio", "aria-checked": String(checked), dataset: { kind },
    onclick: () => setTheme({ auto: false, pick: kind }),
  },
    h("span", { class: `theme-shot ${kind}`, "aria-hidden": "true" },
      h("span", { class: "ts-title" }),
      h("span", { class: "ts-notes" }, h("span", { class: "ts-sticky" }), h("span", { class: "ts-sticky" })),
      h("span", { class: "ts-page" }, h("i"), h("i"), h("i")),
      h("span", { class: "ts-dock" }, h("span", { class: "ts-write" }), h("span", { class: "ts-mic" }))),
    h("span", { class: "theme-name" }, label),
    h("span", { class: "theme-check", "aria-hidden": "true" }, icon("check")));
}
function appearanceFooter(t) {
  if (!t.auto) return t.pick === "dark" ? "נודניק נשאר כהה, גם כשהאייפון בהיר." : "נודניק נשאר בהיר, גם כשהאייפון כהה.";
  if (t.by === "system") return "נודניק מתחלף יחד עם האייפון (הגדרות ← תצוגה ובהירות).";
  if (t.by === "hours") {
    return t.from === t.to ? "כשהשעות זהות, נודניק נשאר בהיר." : `כהה מ־${t.from} עד ${t.to}, ובשאר היום בהיר.`;
  }
  const w = theme().sunWindow();
  if (!w) return "כהה מהשקיעה ועד הזריחה.";
  return w.set
    ? `כהה מהשקיעה ועד הזריחה. היום: מ־${formatTime(w.set)} עד ${formatTime(w.rise)} בבוקר.`
    : `כהה עד הזריחה ב־${formatTime(w.rise)}, ושוב מהשקיעה.`;
}
/**
 * An hour for the dark window. iPhone fires change while the time wheel is still
 * open, and rebuilding the screen then would close it, so a pick only updates the
 * label, the colours and the footer in place.
 */
function themeTimeRow(label, key, value) {
  const shown = h("span", {}, value);
  const input = h("input", { type: "time", value, class: "overlay-input", "aria-label": label });
  const pick = () => {
    if (!input.value || input.value === theme()?.get()[key]) return;
    shown.textContent = input.value;
    theme()?.set({ [key]: input.value });
    syncAppearance();
  };
  input.addEventListener("input", pick);
  input.addEventListener("change", pick);
  return h("label", { class: "row" }, h("span", { class: "row-title" }, label), h("span", { class: "time-pill" }, shown, input));
}
/** Which preview is checked, and the footer, without rebuilding the screen. */
function syncAppearance() {
  const T = theme();
  const box = document.querySelector(".theme-picker");
  if (!T || !box) return;
  const showing = T.now().theme;
  for (const b of box.querySelectorAll(".theme-option")) b.setAttribute("aria-checked", String(b.dataset.kind === showing));
  const footer = document.getElementById("theme-footer");
  if (footer) footer.textContent = appearanceFooter(T.get());
}
function appearanceSection(s) {
  const T = theme();
  if (!T) return document.createDocumentFragment();
  // sunset and sunrise by the city Shabbat mode uses (Jerusalem unless changed)
  if (T.get().city !== s.shabbat.city) T.set({ city: s.shabbat.city });
  const t = T.get();
  const showing = T.now().theme;
  const hours = t.auto && t.by === "hours";
  return h("section", { class: "section" },
    h("h3", { class: "list-header" }, "מראה"),
    h("div", { class: "list" },
      h("div", { class: "theme-picker", role: "radiogroup", "aria-label": "מראה" },
        themeOption("light", "בהיר", showing === "light"),
        themeOption("dark", "כהה", showing === "dark")),
      switchRow("אוטומטי", t.auto, (on) => setTheme(on ? { auto: true } : { auto: false, pick: showing }),
        settingIcon("contrast", "var(--c-blue)")),
      t.auto ? selectRow("מתי מתחלף", t.by, THEME_BY, (val) => setTheme({ by: val })) : null,
      hours ? themeTimeRow("כהה מ־", "from", t.from) : null,
      hours ? themeTimeRow("בהיר מ־", "to", t.to) : null),
    h("p", { class: "list-footer", id: "theme-footer" }, appearanceFooter(t)));
}

/** Where the voices were scrolled to, so a new render of Settings keeps the same ones in view. */
let voiceScroll = null;
/** Settings → איך הוא מציק: each voice as the notification it sends, side by side. */
function voicePicker(current) {
  const box = h("div", { class: "voice-picker", role: "radiogroup", "aria-label": "איך הוא מציק" });
  const pick = (k, btn) => {
    for (const b of box.children) b.setAttribute("aria-checked", String(b === btn));
    // Only the choice changes on screen: a new render would bring the row back to its start.
    if (k !== withDefaults(S.settings).voice) changeSettings({ voice: k }, { rerender: false });
  };
  for (const [k, name, line] of VOICES) {
    const btn = h("button", {
      class: "voice-option", role: "radio", "aria-checked": String(k === current), "aria-label": `${name}: ${line}`,
      onclick: () => pick(k, btn),
    },
      h("span", { class: "voice-notif", "aria-hidden": "true" },
        h("span", { class: "vn-head" },
          h("img", { class: "vn-icon", src: "icons/favicon-32.png", alt: "" }),
          h("span", { class: "vn-app" }, "נודניק"),
          h("span", { class: "vn-time" }, "עכשיו")),
        h("b", { class: "vn-title" }, "להתקשר לאמא"),
        h("span", { class: "vn-body" }, line)),
      h("span", { class: "voice-name", "aria-hidden": "true" }, h("span", { class: "theme-check" }, icon("check")), name));
    box.append(btn);
  }
  box.addEventListener("scroll", () => { voiceScroll = box.scrollLeft; }, { passive: true });
  requestAnimationFrame(() => {
    if (!box.isConnected) return;
    if (voiceScroll !== null) { box.scrollLeft = voiceScroll; return; }
    // The first time: the chosen voice in the middle (the row itself doesn't move the page).
    const on = box.querySelector('[aria-checked="true"]');
    if (!on || on === box.firstElementChild) return;
    const b = box.getBoundingClientRect(), o = on.getBoundingClientRect();
    box.scrollLeft += (o.left + o.width / 2) - (b.left + b.width / 2);
  });
  return [
    h("div", { class: "row voice-row" }, settingIcon("waveform", "var(--c-pink)"), h("span", { class: "row-title" }, "איך הוא מציק")),
    box,
  ];
}

function renderSettings() {
  const v = $(VIEWS.settings);
  const s = withDefaults(S.settings);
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
        S.push === "on" ? h("button", { class: "row action", onclick: onTestPush }, "שליחת התראת ניסיון") : null),
      h("p", { class: "list-footer" }, pushFooter)),

    // How נודניק nags: how often, and when it keeps quiet.
    h("section", { class: "section" },
      h("h3", { class: "list-header" }, "הנודניק"),
      h("div", { class: "list" },
        selectRow("להציק שוב", s.nag_auto ? "auto" : s.nag_every_min,
          [["auto", "לפי העדיפות"], ...NAG_CHOICES.map((n) => [n, n === 0 ? "לא, פעם אחת מספיק" : nagLabel(n)])],
          (val) => changeSettings(val === "auto" ? { nag_auto: true } : { nag_auto: false, nag_every_min: Number(val) }),
          settingIcon("repeat", "var(--c-orange)")),
        voicePicker(s.voice),
        switchRow("שעות שקט", s.quiet.enabled, (on) => changeSettings({ quiet: { enabled: on } }), settingIcon("moon", "var(--c-indigo)")),
        s.quiet.enabled ? h("div", { class: "row range-row" }, h("span", { class: "row-title" }, "בין"),
          timePill("שעות שקט מ־", s.quiet.from, (val) => ({ quiet: { from: val } })),
          h("span", { class: "range-to" }, "ל־"),
          timePill("שעות שקט עד", s.quiet.to, (val) => ({ quiet: { to: val } }))) : null,
        switchRow("מצב שבת", s.shabbat.enabled, (on) => changeSettings({ shabbat: { enabled: on } }), settingIcon("flame", "var(--c-orange)")),
        s.shabbat.enabled
          ? selectRow("זמני הדלקת נרות לפי", s.shabbat.city, SHABBAT_CITIES, (val) => changeSettings({ shabbat: { city: val } }))
          : null,
        switchRow("תזכורת מוקדמת", s.heads_up?.enabled !== false, (on) => changeSettings({ heads_up: { enabled: on } }),
          settingIcon("sparkles", "linear-gradient(135deg,#8B7CFF,#5A45E6)"))),
      h("p", { class: "list-footer" },
        s.nag_auto ? "לפי העדיפות: Claude מעריך כמה כל משימה חשובה. עדיפות גבוהה מציקה כל 10 דק׳, רגילה כל שעה ונמוכה כל שעתיים. " : "",
        "בשעות השקט, ובשבת ובחגים במצב שבת, ההצקות מחכות (תזכורת לשעה מסוימת עדיין מגיעה בזמן). ",
        "תזכורת מוקדמת: מה שצריך להתכונן אליו (טיסה, תור, תשלום) מקבל עוד התראה יום או כמה ימים לפני.")),

    h("section", { class: "section" },
      h("h3", { class: "list-header" }, "בוקר, ערב ושישי"),
      h("div", { class: "list" },
        switchTimeRow("תוכנית בוקר", s.summary.enabled, s.summary.at, settingIcon("sun", "var(--c-yellow)"),
          (on) => changeSettings({ summary: { enabled: on } }), (val) => ({ summary: { at: val } })),
        switchRow("לסדר לי את היום", s.plan.enabled, (on) => changeSettings({ plan: { enabled: on } }),
          settingIcon("clock", "var(--c-teal)")),
        s.plan.enabled
          ? switchRow("גם פתקים בלי תאריך", s.plan.undated, (on) => changeSettings({ plan: { undated: on } }))
          : null,
        switchTimeRow("סיכום ערב", s.wrap.enabled, s.wrap.at, settingIcon("moon", "var(--c-purple)"),
          (on) => changeSettings({ wrap: { enabled: on } }), (val) => ({ wrap: { at: val } })),
        switchTimeRow("סיכום שבועי בשישי", s.weekly?.enabled !== false, s.weekly?.at || "10:00", settingIcon("calendar", "var(--c-green)"),
          (on) => changeSettings({ weekly: { enabled: on } }), (val) => ({ weekly: { at: val } })),
        h("button", { class: "row action week-now", onclick: (e) => showWeekNow(e.currentTarget) }, "לראות את סיכום השבוע עכשיו")),
      h("p", { class: "list-footer" },
        "בבוקר: מה שמחכה היום, וזמן למה שעוד בלי מועד. בערב: לסמן מה נעשה ולהעביר את השאר הלאה. ",
        s.plan.enabled
          ? `לסדר לי את היום: בשעת הבוקר, מה שנשאר פתוח מאתמול עובר לבד לשעה פנויה היום${s.plan.undated ? ", ועד שני פתקים בלי תאריך מקבלים זמן כשיש מקום ביום" : ""}. אפשר לבטל בפתק שבראש המסך. `
          : "",
        "בשישי: מה נעשה השבוע, מה נדחה שוב ושוב, ומה אולי כבר אפשר למחוק.")),

    h("section", { class: "section" },
      h("h3", { class: "list-header" }, "נודניק לשניים"),
      h("div", { class: "list" },
        h("button", { class: "row", onclick: openPartnerSheet }, settingIcon("heart", "var(--c-pink)"),
          h("span", { class: "row-title" }, S.partner ? `עם ${partnerName()}` : "בן או בת זוג"),
          h("span", { class: "row-value" }, S.partner ? "מחובר" : S.invite ? "הזמנה נשלחה" : "לא מחובר"),
          h("span", { class: "row-chevron" }, icon("chevron")))),
      h("p", { class: "list-footer" }, S.partner
        ? `בפתק בוחרים ״של מי״, והנודניק מציק ${toP()} עד שזה נעשה.`
        : "מעבירים משימה לבן או לבת הזוג, והנודניק מציק שם עד שזה נעשה.")),

    appearanceSection(s),

    h("section", { class: "section" },
      h("h3", { class: "list-header" }, "Claude"),
      h("div", { class: "list" },
        h("div", { class: "row" }, settingIcon("sparkles", "linear-gradient(135deg,#8B7CFF,#5A45E6)"),
          h("span", { class: "row-title" }, "מודל"), h("span", { class: "row-value" }, prettyModel(S.config?.model))),
        isDemo ? null : usageRow(),
        h("button", { class: "row action", onclick: startOrganize }, "לסדר את כל המגירות מחדש")),
      h("p", { class: "list-footer" }, S.config?.ai === false
        ? "Claude עוד לא מחובר: צריך להוסיף את מפתח ה־API בהגדרות השרת."
        : "Claude מפצל כל פתק לתזכורות, מבין מתי, וממיין למגירות.")),
  ];
  sections.push(intakeSection());
  if (!isDemo) {
    sections.push(h("section", { class: "section" },
      h("h3", { class: "list-header" }, "קיצור דרך באייפון"),
      h("div", { class: "list" },
        h("button", { class: "row", onclick: openShareSheet }, settingIcon("share", "var(--c-teal)"),
          h("span", { class: "row-title" }, "שמירה מ״שתף״ ומסירי"),
          h("span", { class: "row-value" }, S.share ? "מחובר" : "לא מחובר"),
          h("span", { class: "row-chevron" }, icon("chevron"))),
        h("button", { class: "row", onclick: () => openShareSheet("places") }, settingIcon("pin", "var(--c-green)"),
          h("span", { class: "row-title" }, "תזכורות לפי מקום"),
          h("span", { class: "row-value" }, S.placeEvent ? "פעיל" : "להגדרה"),
          h("span", { class: "row-chevron" }, icon("chevron")))),
      h("p", { class: "list-footer" },
        "שומרים הודעה, מייל או צילום מסך מכל אפליקציה, או אומרים לסירי, בלי לפתוח את נודניק. ועם אוטומציה בקיצורים, נודניק מזכיר כשמגיעים הביתה, כשיוצאים מהעבודה או כשנכנסים לאוטו.")));
    sections.push(h("section", { class: "section" },
      h("h3", { class: "list-header" }, "המכשירים שלי"),
      h("div", { class: "list" },
        h("div", { class: "row" }, settingIcon("link", "var(--c-gray)"), h("span", { class: "row-title nowrap" }, "הקוד האישי"),
          h("span", { class: "row-value", dir: "ltr" }, key ? `${key.slice(0, 5)}…${key.slice(-4)}` : "—"),
          h("button", { class: "btn btn-tinted btn-small", onclick: () => copyText(key).then(() => toast("הקוד הועתק")) }, "העתקה")),
        h("button", { class: "row", onclick: openKeySheet }, settingIcon("key", "var(--c-yellow)"),
          h("span", { class: "row-title" }, "גיבוי הקוד"),
          h("span", { class: "row-value" }, keySaved() ? "נשמר" : "לא נשמר"),
          h("span", { class: "row-chevron" }, icon("chevron"))),
        h("button", { class: "row action", onclick: () => openJoinSheet() }, "חיבור לחשבון ממכשיר אחר")),
      h("p", { class: "list-footer" }, "הקוד הוא המפתח לתזכורות. איתו מחברים מכשיר נוסף או משחזרים הכל אחרי החלפת אייפון.")));
  }
  sections.push(h("p", { class: "list-footer", style: { textAlign: "center", marginBlockEnd: "24px" } },
    `נודניק 1.0${isDemo ? " · מצב הדגמה" : ""}`));

  v.replaceChildren(
    navBar({ title: "הגדרות", lead: backBtn("היום", () => switchTab("home")) }),
    h("div", { class: "title-block" }, h("h1", { class: "large-title", id: "settings-title" }, "הגדרות")),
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
// The note being written is kept on the phone too: iPhone often closes a Home Screen
// app in the background, and "הטיוטה נשמרה" should still be true when it opens again.
const DRAFT = "nudnik.draft";
// Only while the pad is open: closing it means "not now" (with an undo), so nothing lingers
// as a draft. An old plain-text draft (from before Dec 5 2026) is dropped.
function keepDraft() {
  try {
    if (C?.text?.trim() && C.phase !== "saving" && $("#sheet-compose")?.open) {
      localStorage.setItem(DRAFT, JSON.stringify({ text: C.text, at: Date.now() }));
    } else localStorage.removeItem(DRAFT);
  } catch { /* storage blocked */ }
}
function savedDraft() {
  try {
    const d = JSON.parse(localStorage.getItem(DRAFT) || "null");
    if (d && typeof d.text === "string" && Date.now() - d.at < 24 * 3600e3) return d.text;
  } catch { /* an old plain-text draft */ }
  try { localStorage.removeItem(DRAFT); } catch { /* ignore */ }
  return "";
}
function freshCompose() {
  return {
    phase: "input", text: "", items: [], actions: [], source: "text", aiNote: null, voice: null, base: "", chat: false, fallback: false,
  };
}

// A pasted conversation (WhatsApp and the like) rather than a note. The server
// decides for real (looksLikeChat in ai.ts); this only picks the waiting text.
const CHAT_MARK = /(?:^|\n)\s*(?:\[?\d{1,2}[./]\d{1,2}[./]\d{2,4},? \d{1,2}:\d{2}|[📷🎤📹📍💟]|Sent an? (?:photo|sticker|video)|Reacted |Voice message|<Media omitted>|(?:image|sticker|video|audio|GIF) omitted|המדיה לא נכללה|הודעה זו נמחקה)/gu;
const SPEAKER = /^\s*([^\s:\d][^:\n]{0,24}):\s+\S/;
function looksLikeChat(text) {
  const lines = text.split("\n").filter((l) => l.trim());
  if (lines.length < 6) return false;
  if ((text.match(CHAT_MARK) || []).length >= 3) return true;
  const names = lines.map((l) => SPEAKER.exec(l)?.[1].trim()).filter(Boolean);
  if (names.length * 2 >= lines.length && new Set(names).size >= 2) return true;
  return lines.length >= 15 && text.length >= 500;
}
function openCompose({ focus = false, text = "" } = {}) {
  // A note is still on the pad only when the app was closed while writing it (iPhone does that in the background).
  if (!C) C = { ...freshCompose(), text: savedDraft() };
  else if (C.phase === "saving") C = freshCompose();
  if (C.phase === "listening" || C.phase === "starting") C.phase = "input";
  if (text && C.phase === "input" && !C.text.trim()) C.text = text; // a start, e.g. the day picked in the calendar
  renderCompose();
  openSheet($("#sheet-compose"));
  if (focus && C.phase === "input") {
    const ta = $("#compose-text");
    ta?.focus({ preventScroll: true });
    ta?.setSelectionRange(ta.value.length, ta.value.length); // write on after the day
  }
}
/**
 * The dock's mic: the pad opens already listening, in the same tap (iOS needs the gesture),
 * so there is nothing more to press. Where this device can't record, the keyboard comes up
 * instead, with its own dictation key.
 */
function openComposeVoice() {
  if (!C || C.phase === "saving") C = { ...freshCompose(), text: savedDraft() };
  if (!voiceAvailable({ serverStt: S.config?.stt })) {
    C.voiceNote = KEYBOARD_MIC;
    openCompose({ focus: true });
    return;
  }
  const busy = C.phase !== "input"; // still busy with the last one (Claude reading, a review open)
  openCompose();
  if (!busy) startListening();
}
const KEYBOARD_MIC = "אפשר להכתיב עם המיקרופון שבמקלדת";
/**
 * Closing the pad (✕, a swipe down, a tap outside) leaves nothing behind: what was written
 * is dropped, with an undo for a few seconds. tomer (Dec 5 2026): a half-written note stayed
 * as a draft with no way to clear it short of deleting the text by hand.
 */
function closeCompose() {
  const c = C;
  if (c?.voice && (c.phase === "listening" || c.phase === "starting")) c.voice.cancel();
  if (c && (c.phase === "listening" || c.phase === "starting")) c.phase = "input";
  closeSheet($("#sheet-compose"));
  C = null;
  keepDraft();
  if (c && c.phase !== "saving" && (c.text.trim() || c.items.length || c.actions.length)) {
    toast(c.phase === "review" ? "הפתקים לא נשמרו" : "הפתק לא נשמר", {
      label: "להחזיר",
      run: () => { C = c; openCompose(); keepDraft(); },
    });
  }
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
  const n = C.items.length;
  const done = h("button", {
    class: "circle-btn primary", id: "compose-done", "aria-label": reviewing ? "שמירה" : "סידור עם Claude",
    onclick: submitCompose,
  }, busy ? h("span", { class: "spinner" }) : icon("check"));
  const head = h("div", { class: "sheet-head" },
    h("div", { class: "sheet-grabber" }),
    h("div", { class: "sheet-bar" },
      h("button", { class: "circle-btn", "aria-label": "סגירה", onclick: closeCompose }, icon("xmark")),
      h("h2", { id: "compose-title" }, reviewing && !n && C.actions.length ? "עדכון פתקים" : reviewing && n > 1 ? `${n} פתקים` : "פתק חדש"),
      done));
  const body = h("div", { class: "sheet-body" });
  if (!reviewing) {
    const ta = h("textarea", {
      class: "compose-text hand", id: "compose-text", placeholder: "מה צריך לזכור?", rows: 4,
      "aria-label": "מה צריך לזכור", value: C.text, readOnly: ["thinking", "transcribing", "starting", "listening"].includes(C.phase),
    });
    ta.addEventListener("input", () => { C.text = ta.value; syncComposeDone(); keepDraft(); });
    ta.addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) submitCompose(); });
    const canVoice = voiceAvailable({ serverStt: S.config?.stt });
    const listening = C.phase === "listening" || C.phase === "starting";
    const mic = h("button", {
      class: `mic ${listening ? "recording" : ""}`, id: "compose-mic",
      "aria-label": C.phase === "starting" ? "ביטול" : listening ? "סיום הקלטה ושליחה" : "הקלטה",
      disabled: busy, onclick: toggleMic,
    }, icon(listening ? "stop" : "mic"));
    const recording = C.voice?.mode === "record";
    const status = {
      input: ["להקליט", C.voiceNote || (canVoice ? "הקשה אחת כדי לדבר, עוד אחת לסיום" : `${KEYBOARD_MIC} 🎤`)],
      starting: ["מקשיב…", "אפשר לדבר"],
      listening: [recording ? "מקליט…" : "מקשיב…", "לסיום: הקשה על הריבוע, ו־Claude יסדר"],
      transcribing: ["מתמלל…", "רגע אחד"],
      thinking: C.chat
        ? ["Claude קורא את השיחה…", "מוציא ממנה את כל המשימות. בשיחה ארוכה זה לוקח עד דקה"]
        : ["Claude קורא…", "מפצל לפתקים, מבין מתי ובוחר מגירה"],
    }[C.phase];
    // Once something is written, the next step sits right under it, above the keyboard:
    // "לסדר" (and a small mic to add more by voice). Until then, the big mic and examples.
    const small = h("button", {
      class: "mic mic-small", "aria-label": "להוסיף בהקלטה", disabled: busy, onclick: toggleMic,
    }, icon("mic"));
    const go = h("button", {
      class: "btn btn-prominent btn-large compose-go-btn", disabled: busy,
      onmousedown: (e) => e.preventDefault(), // the keyboard stays up until the tap lands
      onclick: submitCompose,
    }, icon("sparkles"), S.config?.ai === false ? "המשך" : "לסדר עם Claude");
    body.append(
      h("div", { class: "pad" }, h("div", { class: "pad-bind", "aria-hidden": "true" }), ta),
      h("div", { class: "compose-go" }, go, small),
      h("div", { class: "rec" }, mic,
        h("div", { class: "mic-status", id: "mic-status" }, h("strong", { class: "hand" }, status[0]), h("span", {}, status[1]))));
    if (C.phase === "input" && !C.voiceNote) {
      body.append(
        h("p", { class: "hint compose-idle" }, "אפשר כמה דברים ביחד, עם זמן או בלי, וגם להדביק שיחה שלמה מוואטסאפ. Claude יפצל לפתקים, יבין מתי וימיין למגירות.",
          S.partner ? ` ״תזכיר ${toP()}…״ עובר ישר ${toP()}, ובשיחה Claude מחלק לפי מי שהתחייב.` : ""),
        h("div", { class: "examples compose-idle" }, EXAMPLES.map((ex) =>
          h("button", { class: "chip", onclick: () => { C.text = ex; renderCompose(); $("#compose-text")?.focus(); } }, ex))));
    }
  } else {
    body.append(...[
      h("div", { class: "scrap" },
        h("p", { class: `hand ${C.chat ? "clamp" : ""}` }, C.text.trim()),
        h("button", { class: "btn btn-plain btn-small", onclick: () => { C.phase = "input"; C.items = []; C.actions = []; renderCompose(); } }, "עריכה")),
      C.actions.length ? h("p", { class: "label" }, icon("sparkles"),
        C.actions.length === 1 ? "Claude הבין שצריך לעדכן פתק קיים" : `Claude הבין שצריך לעדכן ${C.actions.length} פתקים קיימים`) : null,
      C.actions.length ? h("div", { class: "actions-list" }, C.actions.map((a, i) => actionCard(a, i))) : null,
      n ? h("p", { class: "label" }, icon("sparkles"), C.fallback ? "בלי Claude הפעם" : C.chat
        ? (n === 1 ? "Claude מצא בשיחה משימה אחת" : `Claude מצא בשיחה ${n} משימות`)
        : C.actions.length ? (n > 1 ? `ועוד ${n} פתקים חדשים` : "ועוד פתק חדש")
        : (n > 1 ? `Claude פיצל ל־${n} פתקים` : "Claude סידר את הפתק")) : null,
      n ? h("div", { class: "proposals" }, C.items.map((it, i) => proposalRow(it, i))) : null,
      h("p", { class: "ai-note" }, C.aiNote || "אפשר לשנות הכל לפני השמירה"),
      // The same as ✓ up top, where the thumb is after going over the notes.
      h("button", { class: "btn btn-prominent btn-large compose-save", id: "compose-save", onclick: submitCompose },
        C.phase === "saving" ? h("span", { class: "spinner" }) : icon("check"),
        !n ? (C.actions.length === 1 ? "לעדכן" : "לעדכן הכל") : n === 1 ? "לשמור את הפתק" : `לשמור ${n} פתקים`),
    ].filter(Boolean));
  }
  fillSheet(d, reviewing ? "review" : C.phase, head, body);
  syncComposeDone();
}

function syncComposeDone() {
  const btn = $("#compose-done");
  if (!btn || !C) return;
  const busy = ["thinking", "transcribing", "saving", "listening", "starting"].includes(C.phase);
  const ok = C.phase === "review"
    ? C.items.some((it) => it.title.trim()) || C.actions.length > 0
    : C.text.trim().length > 0;
  btn.disabled = busy || !ok;
  const save = $("#compose-save");
  if (save) save.disabled = busy || !ok;
  // With text on the pad, "לסדר" takes the big mic's place (see renderCompose).
  $("#sheet-compose .sheet-body")?.classList.toggle("has-text", C.phase === "input" && C.text.trim().length > 0);
}

function proposalRow(it, i) {
  const now = new Date();
  const title = growing(h("textarea", { class: "proposal-title hand", value: it.title, "aria-label": "כותרת", maxLength: 300 }), { oneLine: true });
  title.addEventListener("input", () => { it.title = title.value; syncComposeDone(); });

  const timeText = h("span", {}, it.due_at ? formatDue(it.due_at, now) : "הוספת זמן");
  const timeInput = pickerInput({ type: "datetime-local", "aria-label": "מועד",
    value: it.due_at ? toLocalInput(new Date(it.due_at)) : "" }, {
    onPick: (v) => {
      it.due_at = v ? new Date(v).toISOString() : null;
      if (it.due_at) it.place = null; // a time replaces a place
      // The rule's day ("כל יום חמישי", "ב־5 לחודש") follows the new date; a several-day rule stays.
      const key = repeatKey(it.repeat);
      if (key && key !== "custom") it.repeat = repeatFromKey(key, it.repeat);
      timeText.textContent = it.due_at ? formatDue(it.due_at) : "הוספת זמן";
      timeChip.classList.toggle("accent", !it.due_at);
      timeChip.classList.toggle("warn", Boolean(it.due_at) && new Date(it.due_at) <= new Date());
    },
    onDone: () => C && renderCompose(),
  });
  const overdue = it.due_at && new Date(it.due_at) <= now;
  const timeChip = h("label", { class: `chip ${it.due_at ? "" : "accent"} ${overdue ? "warn" : ""}` },
    icon("clock"), timeText, timeInput);

  // Repeating: a chip with its rule, or a small ghost chip to add one.
  const repSel = h("select", { class: "overlay-input", "aria-label": "חזרה" },
    repeatOptions(it.repeat).map(([v, l]) => h("option", { value: v, selected: v === repeatKey(it.repeat) }, l)));
  repSel.addEventListener("change", () => {
    if (repSel.value !== "custom") it.repeat = repeatFromKey(repSel.value, it.repeat);
    if (it.repeat) it.place = null;
    renderCompose();
  });
  const repChip = it.repeat
    ? h("label", { class: "chip" }, icon("repeat"), h("span", {}, repeatText(it.repeat)), repSel)
    : h("label", { class: "chip ghost" }, icon("repeat"), h("span", {}, "חזרה"), repSel);

  // A place instead of a time: fires when the iPhone automation reports it.
  const placeSel = h("select", { class: "overlay-input", "aria-label": "לפי מקום" },
    [["", it.place ? "בלי מקום" : "לפי מקום…"], ...PLACES].map(([v, l]) => h("option", { value: v, selected: v === (it.place || "") }, l)));
  placeSel.addEventListener("change", () => {
    it.place = placeSel.value || null;
    if (it.place) { it.due_at = null; it.repeat = null; }
    renderCompose();
  });
  const placeChip = it.place
    ? h("label", { class: "chip accent" }, icon("pin"), h("span", {}, placeText(it.place)), placeSel)
    : h("label", { class: "chip ghost" }, icon("pin"), h("span", {}, "מקום"), placeSel);

  const catOptions = [
    ...(it.new_category ? [["new", `✨ ${it.new_category.emoji || ""} ${it.new_category.name} (מגירה חדשה)`]] : []),
    ...S.categories.map((c) => [c.id, `${c.emoji || ""} ${c.name}`]),
    ["", "בלי מגירה"],
  ];
  const catSel = h("select", { class: "overlay-input", "aria-label": "מגירה" },
    catOptions.map(([v, l]) => h("option", { value: v, selected: v === it.catChoice }, l)));
  catSel.addEventListener("change", () => { it.catChoice = catSel.value; renderCompose(); });
  const chosen = it.catChoice === "new" ? { ...it.new_category } : catById(it.catChoice);
  const catChip = h("label", { class: "chip cat-chip", style: { "--c": chosen ? `var(--c-${chosen.color || "gray"})` : "var(--c-gray)" } },
    h("span", {}, chosen ? `${chosen.emoji ? chosen.emoji + " " : ""}${chosen.name}` : "בלי מגירה"), catSel);

  const nag = nagFor(it);
  const nagSel = h("select", { class: "overlay-input", "aria-label": "תדירות הצקה" },
    NAG_CHOICES.map((n) => h("option", { value: String(n), selected: n === nag }, n === 0 ? "פעם אחת" : nagLabel(n))));
  nagSel.addEventListener("change", () => { it.nag_every_min = Number(nagSel.value); renderCompose(); });
  const nagChip = h("label", { class: "chip" }, icon("bell"), h("span", {}, nag === 0 ? "פעם אחת" : nagLabel(nag)), nagSel);
  // How much it matters, as Claude judged it. Changing it changes how often it nags (unless a frequency was picked).
  const prio = PRIORITY_LABEL[it.priority] ? it.priority : "normal";
  const prioSel = h("select", { class: "overlay-input", "aria-label": "עדיפות" },
    Object.entries(PRIORITY_LABEL).map(([v, l]) => h("option", { value: v, selected: v === prio }, l)));
  prioSel.addEventListener("change", () => { it.priority = prioSel.value; renderCompose(); });
  const prioChip = h("label", { class: `chip prio-chip ${prio}` }, prio === "high" ? "‼︎" : null, h("span", {}, PRIORITY_LABEL[prio]), prioSel);

  // נודניק לשניים: who does it. Claude suggests; it can be changed before saving.
  let whoChip = null;
  if (S.partner) {
    const who = it.who || "me";
    const labels = WHO_LABEL();
    const whoSel = h("select", { class: "overlay-input", "aria-label": "של מי" },
      Object.entries(labels).map(([v, l]) => h("option", { value: v, selected: v === who }, l)));
    whoSel.addEventListener("change", () => { it.who = whoSel.value; renderCompose(); });
    whoChip = h("label", { class: `chip who-chip ${who === "me" ? "" : "on"}` },
      icon(who === "both" ? "people" : who === "partner" ? "heart" : "people"),
      h("span", {}, who === "me" ? "אני" : who === "partner" ? labels.partner : "שנינו"), whoSel);
  }

  // The list Claude made (a packing list…): every item, a tap on ✕ drops one before saving.
  const subs = (it.subtasks || []).length ? h("ul", { class: "proposal-subs", "aria-label": `רשימה, ${it.subtasks.length} פריטים` },
    it.subtasks.map((t, k) => h("li", {}, h("span", { class: "sub-dot", "aria-hidden": "true" }), h("span", { class: "sub-t" }, t),
      h("button", { class: "sub-x", "aria-label": `להסיר מהרשימה: ${t}`, onclick: () => { it.subtasks.splice(k, 1); renderCompose(); } }, icon("xmark"))))) : null;

  return h("div", { class: "proposal", style: { "--c": chosen ? `var(--c-${chosen.color || "gray"})` : "var(--c-gray)", "--tilt": i % 2 ? ".7deg" : "-.6deg" } },
    h("div", { class: "proposal-main" }, title, subs,
      h("div", { class: "proposal-chips" }, whoChip,
        it.place ? placeChip : timeChip,
        it.place ? null : repChip,
        catChip, prioChip, it.due_at ? nagChip : null,
        !it.place && !it.due_at && !it.repeat ? placeChip : null)),
    C.items.length > 1
      ? h("button", { class: "proposal-x", "aria-label": `להסיר: ${it.title}`, onclick: () => { C.items.splice(i, 1); renderCompose(); } }, icon("xmark"))
      : null);
}

// "סיימתי עם…", "תזיז את…", "תמחק את…": actions on reminders that already exist, applied on save.
const ACTION_LOOK = {
  done: { icon: "check", color: "var(--c-green)", verb: "לסמן בוצע" },
  move: { icon: "clock", color: "var(--c-blue)", verb: "להזיז" },
  delete: { icon: "trash", color: "var(--c-red)", verb: "למחוק" },
};
function actionCard(a, i) {
  const look = ACTION_LOOK[a.action];
  const r = S.reminders.find((x) => x.id === a.reminder_id);
  let when = null;
  if (a.action === "move") {
    const shown = h("span", {}, formatDue(a.due_at));
    const input = pickerInput({ type: "datetime-local", "aria-label": "המועד החדש",
      value: a.due_at ? toLocalInput(new Date(a.due_at)) : "" }, {
      onPick: (v) => {
        if (!v) return false;
        a.due_at = new Date(v).toISOString();
        shown.textContent = formatDue(a.due_at);
      },
    });
    when = h("label", { class: "chip" }, icon("clock"), shown, input);
  } else if (a.action === "done" && r?.repeat) {
    when = h("span", { class: "chip ghost-text" }, icon("repeat"), "יחזור בפעם הבאה");
  } else if (a.action === "delete" && r?.repeat) {
    when = h("span", { class: "chip ghost-text" }, icon("repeat"), `חוזר ${repeatText(r.repeat)}`);
  }
  return h("div", { class: `action-card ${a.action}` },
    h("span", { class: "row-icon", style: { background: look.color } }, icon(look.icon)),
    h("div", { class: "action-main" },
      h("span", { class: "action-verb" }, look.verb),
      h("span", { class: "action-title hand" }, a.title),
      when ? h("div", { class: "proposal-chips" }, when) : null),
    h("button", {
      class: "proposal-x", "aria-label": `לא ${look.verb}: ${a.title}`,
      onclick: () => { C.actions.splice(i, 1); renderCompose(); },
    }, icon("xmark")));
}

/** Applies the reviewed actions; returns how many of each went through. */
async function applyComposeActions(actions) {
  const count = { done: 0, move: 0, delete: 0 };
  for (const a of actions) {
    try {
      if (a.action === "delete") {
        await applyDelete(a);
      } else {
        const res = await net.updateReminder(a.reminder_id, a.action === "done" ? { done: true } : { due_at: a.due_at });
        upsertReminder(res.reminder);
        if (res.next) upsertReminder(res.next);
      }
      count[a.action]++;
    } catch (e) {
      if (e?.status !== 404) throw e; // already gone: nothing to do
    }
  }
  return count;
}

function fallbackItems(text, chat = C?.chat) {
  // A whole chat makes a poor title: keep it in the notes of one "go over it" reminder.
  return [{
    title: chat ? "לעבור על השיחה שהודבקה" : text.trim().slice(0, 300), notes: chat ? text.trim().slice(0, 2000) : null,
    due_at: null, category_id: null, new_category: null,
    catChoice: "", priority: "normal", nag_every_min: null, nag_lines: [], subtasks: [],
  }];
}

async function submitCompose() {
  if (!C) return;
  if (C.phase === "input") {
    const c = C; // the pad can be closed while Claude reads; the answer still lands here (and an undo brings it back)
    const text = c.text.trim();
    if (!text) return;
    if (S.config && S.config.ai === false) {
      c.items = fallbackItems(text);
      c.fallback = true;
      c.aiNote = "Claude לא מחובר, אז נשמר כמו שכתבת. אפשר להוסיף זמן וקטגוריה.";
      c.phase = "review";
      renderCompose();
      return;
    }
    if (navigator.onLine === false) { saveNoteOffline(c, text); return; }
    c.chat = looksLikeChat(text);
    c.phase = "thinking";
    c.voiceNote = null;
    renderCompose();
    try {
      const res = await api.parse(text, S.tz);
      c.chat = res.chat ?? c.chat;
      c.items = (res.items || []).map((it) => ({
        ...it, catChoice: it.category_id || (it.new_category ? "new" : ""),
      }));
      c.actions = (res.actions || []).filter((a) => ACTION_LOOK[a.action]);
      c.fallback = !c.items.length && !c.actions.length;
      if (c.fallback) c.items = fallbackItems(text, c.chat);
      c.aiNote = !res.cut ? null : c.chat
        ? "השיחה ארוכה, אז נקרא רק החלק האחרון שלה. אפשר לשנות הכל לפני השמירה"
        : "הטקסט ארוך, אז נקרא רק החלק הראשון שלו. אפשר לשנות הכל לפני השמירה";
    } catch (e) {
      if (isOffline(e)) { saveNoteOffline(c, text); return; }
      c.items = fallbackItems(text, c.chat);
      c.fallback = true;
      c.aiNote = `${errorText(e)}. נשמר כמו שכתבת.`;
    }
    if (c.phase === "thinking") {
      c.phase = "review";
      if (C === c) renderCompose();
    }
    return;
  }
  if (C.phase === "review") {
    const items = C.items.filter((it) => it.title.trim()).map((it) => ({
      title: it.title.trim(),
      notes: it.notes,
      due_at: it.due_at,
      category_id: it.catChoice && it.catChoice !== "new" ? it.catChoice : null,
      new_category: it.catChoice === "new" ? it.new_category : null,
      // "לספור מיום הביצוע" said plainly, so the server's default for "every N days" doesn't decide again
      repeat: it.place || !it.repeat ? null : { ...it.repeat, from_done: Boolean(it.repeat.from_done) },
      place: it.place || null,
      priority: it.priority,
      nag_every_min: nagFor(it),
      nag_lines: it.nag_lines || [],
      subtasks: it.subtasks || [],
      source: C.source,
      raw_text: C.text,
      who: S.partner ? it.who || "me" : "me",
    }));
    const actions = C.actions;
    if (!items.length && !actions.length) return;
    // A repeating note that a note deletes: only this time, or from here on? Cancelled: back to the review.
    if (!(await askDeletes(actions)) || C?.phase !== "review") return;
    C.phase = "saving";
    renderCompose();
    let createdId = null;
    try {
      const parts = [];
      if (actions.length) {
        const n = await applyComposeActions(actions);
        C.actions = []; // done: a retry after an error below won't apply them twice
        if (n.done) parts.push(n.done === 1 ? "סומן בוצע" : `${n.done} סומנו בוצע`);
        if (n.move) parts.push(n.move === 1 ? "פתק הוזז" : `${n.move} הוזזו`);
        if (n.delete) parts.push(n.delete === 1 ? "פתק נמחק" : `${n.delete} נמחקו`);
      }
      if (items.length) {
        const res = await net.createReminders(items);
        res.reminders.forEach(upsertReminder);
        createdId = res.reminders.length === 1 ? res.reminders[0].id : null;
        S.categories = res.categories;
        const first = res.reminders[0];
        const handed = res.reminders.filter((r) => r.who !== "me").length;
        parts.unshift(res.reminders.length > 1
          ? `נוספו ${res.reminders.length} תזכורות${handed ? `, ${handed} מהן ${toP()}` : ""}`
          : `נוסף${first.who === "partner" ? ` ${toP()}` : ""}: ${first.title}${first.due_at ? " · " + formatDue(first.due_at) : first.place ? " · " + placeText(first.place) : ""}`);
      }
      saveCache();
      const msg = parts.join(" · ") || "נשמר";
      // One big goal ("לארגן יום הולדת"): offer to break it into steps. Claude only on the tap.
      const made = parts.length === 1 && items.length === 1 ? S.reminders.find((r) => r.id === createdId) : null;
      const offer = made && (made.who || "me") === "me" && !waitsForPlace(made) && S.config?.ai !== false && looksBig(made);
      C = null;
      keepDraft(); // saved: no draft left
      closeSheet($("#sheet-compose"));
      render();
      updateBadge();
      toast(msg, offer ? { label: "לפרק לצעדים", run: () => planSteps(made.id) } : undefined);
    } catch (e) {
      C.phase = "review";
      renderCompose();
      toast(errorText(e));
    }
  }
}

/** No connection: the note waits on the phone as written, and Claude reads it when the connection is back. */
function saveNoteOffline(c, text) {
  queueOp({ kind: "note", id: uuid(), text, source: c.source });
  if (C === c) {
    C = null;
    keepDraft(); // saved: no draft left
    closeSheet($("#sheet-compose"));
  }
  render();
  toast("אין חיבור. הפתק נשמר, ו־Claude יקרא אותו כשהחיבור יחזור");
}

/** The pad's mic button: start, or stop and send what was said. */
function toggleMic() {
  if (!C) return;
  if (C.phase === "listening") return stopListening();
  if (C.phase === "starting") return cancelListening();
  if (C.phase === "input") startListening();
}

/**
 * Starts listening at once. The pad shows "מקשיב…" from the tap on, not after the
 * browser is ready, so there is never a moment that looks like it waits for another
 * tap; a tap while it starts cancels.
 */
function startListening() {
  const c = C;
  if (!c || c.phase !== "input") return;
  c.base = c.text.trim();
  c.voiceNote = null;
  c.voice ??= new VoiceInput({
    serverStt: S.config?.stt,
    transcribe: (blob) => api.transcribe(blob, "he"),
    lang: "he-IL",
    onPartial: (t) => {
      if (C !== c) return;
      c.text = `${c.base} ${t}`.trim();
      const ta = $("#compose-text");
      if (ta) ta.value = c.text;
      syncComposeDone();
    },
    onLevel: (l) => $("#compose-mic")?.style.setProperty("--level", String(1 + l * 0.35)),
  });
  c.voice.onAutoStop = () => C === c && c.phase === "listening" && stopListening();
  $("#compose-text")?.blur();
  c.phase = "starting";
  const started = c.voice.start(); // in the tap itself: iPhone allows the mic only from a gesture
  renderCompose();
  started.then(() => {
    if (C !== c || c.phase !== "starting") { c.voice.cancel(); return; } // closed or cancelled meanwhile
    c.phase = "listening";
    renderCompose();
  }).catch((e) => {
    if (C !== c) return;
    c.phase = "input";
    c.voiceNote = e?.message === "mic_denied" ? "אין גישה למיקרופון. אפשר לאשר בהגדרות, או להכתיב עם המיקרופון שבמקלדת"
      : e?.message === "voice_unavailable" ? `ההקלטה לא עובדת כאן. ${KEYBOARD_MIC}`
      : errorText(e);
    renderCompose();
  });
}

function cancelListening() {
  if (!C) return;
  C.voice?.cancel();
  C.phase = "input";
  renderCompose();
}

/** Stops, writes down what was said, and sends it to Claude right away. */
async function stopListening() {
  const c = C;
  if (!c || c.phase !== "listening") return;
  const voice = c.voice;
  c.phase = voice.mode === "record" ? "transcribing" : "input";
  renderCompose();
  try {
    const text = await voice.stop();
    if (voice.mode !== "live" && text) c.text = `${c.base} ${text}`.trim();
    if (text) c.source = "voice";
    c.phase = "input";
    if (C !== c) return;
    keepDraft();
    if (c.text.trim()) submitCompose();
    else { c.voiceNote = "לא נקלט כלום. אפשר לנסות שוב"; renderCompose(); }
  } catch (e) {
    c.phase = "input";
    if (C === c) { c.voiceNote = errorText(e); renderCompose(); }
  }
}

// ============================================================ detail sheet
let D = null;
function openDetail(id) {
  const r = S.reminders.find((x) => x.id === id);
  if (!r) { toast("התזכורת לא נמצאה"); return; }
  if (D && D.id !== id) saveDetail({ quiet: true }); // another note was open (a notification's link): keep its edits
  D = {
    id, title: r.title, notes: r.notes || "", due_at: r.due_at, category_id: r.category_id || "",
    nag_every_min: r.nag_every_min, priority: r.priority, who: r.who || "me",
    repeat: r.repeat || null, place: waitsForPlace(r) ? r.place : null, heads_up: headsUpValue(r),
    subtasks: (r.subtasks || []).map((x) => ({ ...x })),
  };
  renderDetail();
  openSheet($("#sheet-detail"));
}
/** The heads-up as the sheet shows it: a lead, "auto" (the rules decide) or "off". */
function headsUpValue(r) {
  if (["set", "sent"].includes(r.heads_up_state) && LEADS.includes(r.heads_up_lead)) return r.heads_up_lead;
  return r.heads_up_state == null ? "auto" : "off";
}
const headsUpOn = () => S.settings?.heads_up?.enabled !== false;

function headsUpSection(r, now) {
  const leads = LEADS.filter((l) => l === D.heads_up || leadTime(D.due_at, l) > now);
  const options = [["auto", "אוטומטית"], ["off", "בלי"], ...leads.map((l) => [l, LEAD_LABELS[l]])];
  const same = D.heads_up === headsUpValue(r) && D.due_at === r.due_at;
  let foot = "";
  if (LEADS.includes(D.heads_up)) {
    const at = same && r.heads_up_at ? new Date(r.heads_up_at) : leadTime(D.due_at, D.heads_up);
    const note = same && r.heads_up_note ? ` · ${r.heads_up_note}` : "";
    foot = same && r.heads_up_state === "sent" ? `נשלחה ${formatDue(at.toISOString(), now)}${note}` : `תגיע ${formatDue(at.toISOString(), now)}${note}`;
  } else if (D.heads_up === "auto") {
    foot = "נודניק בודק לפי סוג הפתק (טיסה, תור, אירוע, תשלום…) אם צריך להתכונן לזה מראש, ואם כן מוסיף התראה מוקדמת.";
  } else if (same && r.heads_up_state === "none") {
    foot = "לא נראה שצריך להתכונן לזה מראש. אפשר לבחור מתי בכל זאת.";
  }
  return h("section", { class: "section" },
    h("div", { class: "list" },
      selectRow("תזכורת מוקדמת", D.heads_up, options, (v) => { D.heads_up = v; renderDetail(); },
        settingIcon("sparkles", "linear-gradient(135deg,#8B7CFF,#5A45E6)"))),
    foot ? h("p", { class: "list-footer" }, foot) : null);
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
  if (repeatKey(D.repeat) !== repeatKey(r.repeat) || Boolean(D.repeat?.from_done) !== Boolean(r.repeat?.from_done)) {
    patch.repeat = D.repeat && { ...D.repeat, from_done: Boolean(D.repeat.from_done) };
  }
  if ((D.place || null) !== (waitsForPlace(r) ? r.place : null)) patch.place = D.place || null;
  if (D.who !== (r.who || "me")) patch.who = D.who;
  if (!isMine(r)) delete patch.category_id;
  if (D.due_at && D.heads_up !== headsUpValue(r)) patch.heads_up = D.heads_up;
  if (listEdited(r)) patch.subtasks = D.subtasks.filter((x) => x.text.trim()).map((x) => ({ ...x, text: x.text.trim() }));
  return patch;
}
/**
 * Closes the note and saves what was changed in it, however it's closed: ✓, ✕, a
 * swipe down, a tap outside, or one of its buttons (בוצע, אחר כך…), which then act
 * on the saved note. On a phone a swipe that throws an edit away is easy to do and
 * hard to notice. `quiet`: no "נשמר" toast, since the button's own toast follows.
 */
async function saveDetail({ quiet = false } = {}) {
  if (!D) return;
  const patch = detailDirty();
  const id = D.id;
  D = null;
  closeSheet($("#sheet-detail"));
  // The list shows the edit at once (and a note opened again right away has it).
  const r0 = S.reminders.find((x) => x.id === id);
  const prev = r0 ? { ...r0 } : null;
  if (r0) for (const k of ["title", "notes", "due_at", "category_id", "nag_every_min", "priority", "repeat", "place", "who", "subtasks"]) {
    if (k in patch) r0[k] = patch[k];
  }
  render();
  if (!Object.keys(patch).length) return;
  try {
    const res = await net.updateReminder(id, patch);
    upsertReminder(res.reminder);
    saveCache();
    render();
    updateBadge();
    if (quiet) return;
    const r = res.reminder;
    toast(!patch.who ? "נשמר"
      : r.who === "both" ? `נשמר. עכשיו ביחד עם ${partnerName()}`
      : r.who === "partner" ? (isMine(r) ? `נשמר ועבר ${toP()}` : `הוחזר ${toP()}`)
      : "נשמר. עכשיו אצלך");
  } catch (e) {
    if (r0 && prev) { Object.assign(r0, prev); render(); }
    toast(errorText(e));
  }
}

function renderDetail() {
  const d = $("#sheet-detail");
  const r = S.reminders.find((x) => x.id === D.id);
  if (!r) { D = null; closeSheet(d); return; }
  const now = new Date();
  const overdue = isOverdue(r, now);
  const head = h("div", { class: "sheet-head" },
    h("div", { class: "sheet-grabber" }),
    h("div", { class: "sheet-bar" },
      h("button", { class: "circle-btn", "aria-label": "סגירה", onclick: () => saveDetail() }, icon("xmark")),
      h("h2", {}, "פתק"),
      h("button", { class: "circle-btn primary", "aria-label": "שמירה", onclick: () => saveDetail() }, icon("check"))));

  const theirs = !isMine(r);
  const whose = r.who === "both" ? h("span", { class: "who-tag" }, icon("people"), `ביחד עם ${partnerName()}`)
    : theirs ? h("span", { class: "who-tag" }, icon("heart"), fromP())
    : r.who === "partner" ? h("span", { class: "who-tag" }, icon("heart"), `אצל ${partnerName()}`)
    : null;
  let hero;
  if (r.done_at) {
    hero = h("div", { class: "hero tone-green" },
      whose ? h("div", { class: "hero-cat" }, whose) : null,
      h("div", { class: "hero-status hand ok" }, `הושלם ${formatDue(r.done_at, now)}${r.done_by === "partner" ? ` · על ידי ${partnerName()}` : ""}`),
      h("div", { class: "hero-actions", style: { gridTemplateColumns: "1fr" } },
        h("button", { class: "btn btn-gray", onclick: async () => { const id = r.id; await saveDetail({ quiet: true }); setDone(id, false); } }, "להחזיר לרשימה")));
  } else {
    const next = r.next_nag_at ? new Date(r.next_nag_at) : null;
    const nagged = r.who === "partner" && isMine(r) ? `הזכרתי ${toP()}` : "נדנדתי";
    const nagInfo = [
      r.nag_count ? `${nagged} ${r.nag_count === 1 ? "פעם אחת" : `${r.nag_count} פעמים`}` : null,
      // the next nag, unless it's just the note's own time (shown right above)
      next && next > now && !(r.due_at && Math.abs(next - new Date(r.due_at)) < 60_000)
        ? `ההצקה הבאה ${formatDue(r.next_nag_at, now)}` : null,
    ].filter(Boolean);
    const snoozeBtn = h("button", { class: "btn btn-tinted" }, icon("clock"), "אחר כך");
    snoozeBtn.addEventListener("click", () => snoozeMenu(snoozeBtn, r.id, () => saveDetail({ quiet: true })));
    const rc = catById(r.category_id);
    hero = h("div", { class: `hero tone-${overdue ? "yellow" : theirs ? "pink" : toneOf(rc)}` },
      rc || whose ? h("div", { class: "hero-cat" }, rc ? catTag(rc) : null, rc && whose ? " · " : null, whose) : null,
      heroWhen(r, now),
      r.repeat ? h("div", { class: "hero-nag hand" }, icon("repeat"), " ", repeatText(r.repeat)) : null,
      // each part whole on its line: "ההצקה הבאה היום 10:35" never leaves its time alone below
      nagInfo.length ? h("div", { class: "hero-nag hand" }, nagInfo.map((t, i) => [i ? " · " : null, h("span", {}, t)])) : null,
      r.progress ? h("div", { class: "progress-last" }, icon("pencil"), h("span", {}, r.progress),
        r.progress_at ? h("span", { class: "progress-ago" }, ` · ${agoText(r.progress_at, now)}`) : null) : null,
      isStuck(r) ? stuckCard(r) : null,
      h("div", { class: "hero-actions" },
        h("button", { class: "btn btn-success", onclick: async () => { const id = r.id; await saveDetail({ quiet: true }); setDone(id, true); } }, icon("check"), "בוצע"),
        snoozeBtn,
        h("button", { class: "btn btn-tinted hero-progress", onclick: async () => { const id = r.id; await saveDetail({ quiet: true }); openProgress(id); } },
          icon("send"), "מה התקדם?")));
  }

  const title = growing(h("textarea", { class: "title-input hand", value: D.title, "aria-label": "כותרת", maxLength: 300 }), { oneLine: true });
  title.addEventListener("input", () => { D.title = title.value; });
  const notes = growing(h("textarea", { class: "notes-input", value: D.notes, placeholder: "הערות", "aria-label": "הערות", rows: 1 }));
  notes.addEventListener("input", () => { D.notes = notes.value; });
  const notesRow = h("div", { class: "row notes-row" }, notes);
  hero.insertBefore(h("div", { class: "hero-title" }, title), hero.querySelector(".hero-status"));

  const hasDue = Boolean(D.due_at);
  const dueText = h("span", {}, formatDue(D.due_at, now));
  const dueInput = pickerInput({ type: "datetime-local", "aria-label": "תאריך ושעה",
    value: D.due_at ? toLocalInput(new Date(D.due_at)) : "" }, {
    onPick: (v) => {
      if (!v) return false;
      D.due_at = new Date(v).toISOString();
      // A one-day rule follows the new date (the server re-anchors it); show it plainly until saved.
      const key = repeatKey(D.repeat);
      if (key && key !== "custom") D.repeat = repeatFromKey(key, D.repeat);
      dueText.textContent = formatDue(D.due_at);
    },
    onDone: () => D && renderDetail(),
  });

  const cats = [["", "בלי מגירה"], ...S.categories.map((c) => [c.id, `${c.emoji || ""} ${c.name}`.trim()])];
  const created = r.created_at ? `נוצר ${formatDue(r.created_at, now)}` : "";
  const body = h("div", { class: "sheet-body" },
    hero,
    // A list is what the note is about, so it comes first; otherwise the notes, with a row to start a list.
    D.subtasks.length ? subtasksSection(r) : subtasksSection(r, [notesRow]),
    D.subtasks.length ? h("section", { class: "section" }, h("div", { class: "list" }, notesRow)) : null,
    h("section", { class: "section" },
      h("div", { class: "list" },
        switchRow("תזכורת בזמן", hasDue, (on) => {
          D.due_at = on ? (r.due_at || presetTime("hour").toISOString()) : null;
          if (on) D.place = null; else D.repeat = null;
          renderDetail();
        }, settingIcon("clock", "var(--c-red)")),
        hasDue ? h("label", { class: "row nested" }, h("span", { class: "row-title" }, "מתי"),
          h("span", { class: "time-pill" }, dueText, dueInput)) : null,
        hasDue ? selectRow("חוזר", repeatKey(D.repeat), repeatOptions(D.repeat), (v) => {
          if (v !== "custom") D.repeat = repeatFromKey(v, D.repeat);
          renderDetail();
        }, settingIcon("calendar", "var(--c-blue)")) : null,
        hasDue && canCountFromDone(D.repeat) ? fromDoneRow(r) : null,
        hasDue ? null : selectRow("לפי מקום", D.place || "", [["", "לא"], ...PLACES], (v) => {
          D.place = v || null;
          renderDetail();
        }, settingIcon("pin", "var(--c-green)")),
        selectRow("להציק", D.nag_every_min, NAG_CHOICES.map((n) => [n, n === 0 ? "פעם אחת" : nagLabel(n)]),
          (v) => { D.nag_every_min = Number(v); renderDetail(); }, settingIcon("repeat", "var(--c-orange)"))),
      hasDue && canCountFromDone(D.repeat) ? h("p", { class: "list-footer from-done-foot" }, D.repeat.from_done
        ? `הפעם הבאה תיקבע ${repeatSpan(D.repeat)} אחרי היום שמסמנים בוצע, גם אם זה באיחור. עד אז הפתק נשאר ומזכיר.`
        : "הפעם הבאה לפי הלוח הקבוע, גם כשמסמנים בוצע באיחור.") : null),
    S.partner ? h("section", { class: "section" },
      h("div", { class: "list" },
        selectRow("של מי", D.who, Object.entries(WHO_LABEL()), (v) => { D.who = v; renderDetail(); },
          settingIcon(D.who === "me" ? "people" : "heart", "var(--c-pink)"))),
      h("p", { class: "list-footer" }, D.who === "me" ? `אפשר להעביר ${toP()}, והנודניק יציק שם עד שזה נעשה.`
        : D.who === "partner" ? `הנודניק מציק ${toP()}. כשזה בוצע, מגיעה אליך התראה.`
        : "הנודניק מציק לשניכם, ומי שמסמן בוצע סוגר לשניים.")) : null,
    hasDue && !r.done_at && headsUpOn() ? headsUpSection(r, now) : null,
    h("section", { class: "section" },
      h("div", { class: "list" },
        theirs ? null : selectRow("מגירה", D.category_id, cats, (v) => { D.category_id = v; renderDetail(); },
          settingIcon("grid", catColor(catById(D.category_id)))),
        selectRow("עדיפות", D.priority, [["low", "נמוכה"], ["normal", "רגילה"], ["high", "גבוהה ‼︎"]], (v) => {
          // a frequency that came from the old priority follows the new one; one picked by hand stays
          if (withDefaults(S.settings).nag_auto && D.nag_every_min === PRIORITY_NAG[D.priority]) D.nag_every_min = PRIORITY_NAG[v];
          D.priority = v;
          renderDetail();
        }, settingIcon("bell", "var(--c-pink)")))),
    r.source_link && /^https:\/\//.test(r.source_link) ? h("section", { class: "section" },
      h("div", { class: "list" },
        h("a", { class: "row", href: r.source_link, target: "_blank", rel: "noopener noreferrer" },
          settingIcon("envelope", "var(--c-red)"), h("span", { class: "row-title" }, "פתיחת המייל ב־Gmail"),
          h("span", { class: "row-chevron" }, icon("chevron"))))) : null,
    h("section", { class: "section" },
      h("div", { class: "list" },
        theirs
          ? h("button", { class: "row action destructive", onclick: async () => { const id = D.id; await saveDetail({ quiet: true }); handOver(id, "partner"); } },
            `להחזיר ${toP()}`)
          : h("button", { class: "row action destructive", onclick: () => deleteFromDetail(r) }, "מחיקת הפתק"))),
    h("p", { class: "meta-foot" }, [created, theirs ? `נכתב ${fromP()}` : null,
      { voice: "מהקלטה", share: "מקיצור הדרך באייפון", calendar: "מהיומן", mail: "מהמייל" }[r.source]].filter(Boolean).join(" · ")));
  fillSheet(d, D.id, head, body);
}

/**
 * "לספור מיום הביצוע" under "חוזר": the next time comes the rule's gap after the day it's
 * marked done, instead of on the series' own days (tomer, Dec 7 2026). Its label says so
 * until the server's own comes back.
 */
function fromDoneRow(r) {
  const input = h("input", { type: "checkbox", role: "switch", class: "switch", checked: Boolean(D.repeat.from_done), "aria-label": "לספור מיום הביצוע" });
  input.addEventListener("change", () => {
    if (!D?.repeat) return;
    const on = input.checked;
    const saved = r.repeat && !r.repeat.from_done === !on && repeatKey(r.repeat) === repeatKey(D.repeat) ? r.repeat.label : null;
    D.repeat = { ...D.repeat, from_done: on, label: saved || (on ? `${everyText(D.repeat)} מהביצוע` : everyText(D.repeat)) };
    renderDetail();
  });
  return h("label", { class: "row nested" }, h("span", { class: "row-title" }, "לספור מיום הביצוע"), input);
}

/**
 * "מחיקת הפתק": a repeating note asks first, over the open note. Only this time of it keeps
 * the note going, so what was changed here is saved; otherwise the edits go with it.
 */
async function deleteFromDetail(r) {
  const id = r.id;
  let how;
  if (r.repeat) {
    how = await askRepeatDelete(r);
    if (!how || D?.id !== id) return;
  }
  if (how === "one" && !r.done_at) await saveDetail({ quiet: true });
  else { D = null; closeSheet($("#sheet-detail")); }
  removeReminder(id, null, how);
}

/**
 * When the note is due, on the note itself: a tap opens the date and time wheels right
 * there, so the most common change doesn't need a scroll down to "מתי".
 */
function heroWhen(r, now) {
  const changed = (D.due_at || null) !== (r.due_at || null);
  const due = changed ? D.due_at : r.due_at;
  const late = !changed && isOverdue(r, now);
  const place = D.place || (!changed && waitsForPlace(r) ? r.place : null);
  const text = h("span", {}, late ? `באיחור של ${formatAgo(r.due_at, now)}` : due ? formatDue(due, now)
    : place ? placeText(place) : "בלי מועד");
  const label = h("label", { class: `hero-status hand hero-when ${late ? "" : "ok"}` }, text,
    h("span", { class: "hero-when-edit", "aria-hidden": "true" }, icon(due ? "pencil" : "plus")));
  label.append(pickerInput({ type: "datetime-local", "aria-label": due ? "לשנות את המועד" : "להוסיף מועד",
    value: due ? toLocalInput(new Date(due)) : "" }, {
    onPick: (v) => {
      if (!v || !D) return false;
      D.due_at = new Date(v).toISOString();
      D.place = null; // a time replaces a place
      const key = repeatKey(D.repeat);
      if (key && key !== "custom") D.repeat = repeatFromKey(key, D.repeat);
      text.textContent = formatDue(D.due_at);
      label.classList.add("ok");
    },
    onDone: () => D && renderDetail(),
  }));
  return label;
}

// ============================================================ a note's list (subtasks)
// "רשימת אריזה", "קניות לשבת": items ticked off one by one. A tick is saved at once
// (and the last one closes the note, like "בוצע"); text, new and removed items are
// saved with the rest of the note.
const newSubId = () => Math.random().toString(36).slice(2, 10).padEnd(8, "0");

/** Whether the note's list changed other than ticks: an item added, removed, reworded or moved. */
function listEdited(r) {
  const a = (r.subtasks || []).map((x) => `${x.id}\u0001${x.text}\u0001${x.at || ""}`);
  const b = D.subtasks.filter((x) => x.text.trim()).map((x) => `${x.id}\u0001${x.text.trim()}\u0001${x.at || ""}`);
  return a.join("\u0002") !== b.join("\u0002");
}

function listHeadText() {
  const all = D.subtasks.length;
  const done = D.subtasks.filter((x) => x.done).length;
  return !all ? "" : done ? `רשימה · ${done} מתוך ${all}` : `רשימה · ${all === 1 ? "פריט אחד" : `${all} פריטים`}`;
}
const syncListHead = () => { const el = $("#sub-head"); if (el && D) el.textContent = listHeadText(); };

function subtaskRow(r, item) {
  const check = h("button", { class: `check ${item.done ? "on" : ""}`, "aria-label": `${item.done ? "לבטל סימון" : "לסמן"}: ${item.text}` },
    icon("scribble"));
  const text = growing(h("textarea", { class: `sub-text ${item.done ? "done" : ""}`, value: item.text, "aria-label": "פריט", maxLength: 200 }),
    { oneLine: true });
  text.addEventListener("input", () => { item.text = text.value; });
  const x = h("button", { class: "sub-x", "aria-label": `להסיר מהרשימה: ${item.text}` }, icon("xmark"));
  const row = h("div", { class: "row sub-row" }, check, item.at ? h("div", { class: "sub-body" }, text, stepWhen(item)) : text, x);
  check.addEventListener("click", () => tickSubtask(r.id, item, row));
  x.addEventListener("click", () => {
    if (!D) return;
    D.subtasks = D.subtasks.filter((s) => s !== item);
    row.remove();
    syncListHead();
  });
  return row;
}

/** A step's time ("לפרק לצעדים"), under its text: a tap changes it. The note comes up then, once the steps before it are ticked. */
function stepWhen(item) {
  const label = h("span", {}, formatDue(item.at));
  const input = pickerInput({ type: "datetime-local", "aria-label": `מתי: ${item.text}`, value: toLocalInput(new Date(item.at)) }, {
    onPick: (v) => {
      if (!v) return false;
      item.at = new Date(v).toISOString();
      label.textContent = formatDue(item.at);
    },
  });
  const next = D?.subtasks.find((x) => !x.done) === item;
  return h("span", { class: `sub-when${next ? " next" : ""}` }, icon("clock"), label, input);
}

function subtasksSection(r, lead = []) {
  const list = h("div", { class: "list sub-list" }, lead);
  for (const item of D.subtasks) list.append(subtaskRow(r, item));
  const add = h("input", {
    class: "sub-add", type: "text", maxLength: 200, enterkeyhint: "enter", "aria-label": "פריט חדש ברשימה",
    placeholder: D.subtasks.length ? "פריט נוסף" : "רשימה: להוסיף פריט",
  });
  const addRow = h("label", { class: "row sub-add-row" }, h("span", { class: "sub-plus" }, icon("plus")), add);
  // Enter adds the item and keeps the keyboard up for the next one; leaving the field keeps what was typed.
  const addIt = () => {
    const t = add.value.trim();
    if (!t || !D) return;
    const item = { id: newSubId(), text: t, done: false };
    D.subtasks.push(item);
    addRow.before(subtaskRow(r, item));
    add.value = "";
    add.placeholder = "פריט נוסף";
    syncListHead();
  };
  add.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); addIt(); } });
  add.addEventListener("blur", addIt);
  list.append(addRow);
  // A note with nothing left on its list can be broken into steps (a stuck one has its own card).
  if (!r.done_at && !D.subtasks.some((x) => !x.done) && !isStuck(r) && S.config?.ai !== false) list.append(planRow(r));
  return h("section", { class: "section sub-section" }, h("h3", { class: "list-header", id: "sub-head" }, listHeadText()), list);
}

/** Ticks one item at once. The last open one closes the note (the server does the same), with an undo. */
async function tickSubtask(id, item, row) {
  const r = S.reminders.find((x) => x.id === id);
  if (!r || !D || D.id !== id) return;
  item.done = !item.done;
  row.querySelector(".check")?.classList.toggle("on", item.done);
  row.querySelector(".sub-text")?.classList.toggle("done", item.done);
  syncListHead();
  const patch = { check: { id: item.id, done: item.done } };
  if (listEdited(r)) patch.subtasks = D.subtasks.filter((x) => x.text.trim()).map((x) => ({ ...x, text: x.text.trim() }));
  const wasDone = Boolean(r.done_at);
  const prev = r.subtasks;
  const dueBefore = r.due_at;
  r.subtasks = D.subtasks.map((x) => ({ ...x }));
  try {
    const res = await net.updateReminder(id, patch);
    upsertReminder(res.reminder);
    if (res.next) upsertReminder(res.next);
    saveCache();
    // A planned list: the note moved on to the next step's time.
    const moved = !res.reminder.done_at && res.reminder.due_at && res.reminder.due_at !== dueBefore &&
      new Date(res.reminder.due_at).getTime() !== new Date(dueBefore || 0).getTime();
    if (moved && D?.id === id) {
      D.due_at = res.reminder.due_at;
      renderDetail();
      render();
      const step = (res.reminder.subtasks || []).find((x) => !x.done);
      if (item.done && step) toast(`הצעד הבא: ${step.text} · ${formatDue(res.reminder.due_at)}`);
    }
    if (res.reminder.done_at && !wasDone) {
      if (D?.id === id) await saveDetail({ quiet: true }); // the rest of the note's edits, and it closes
      render();
      updateBadge();
      toast(res.next ? `הרשימה הושלמה. הפעם הבאה: ${formatDue(res.next.due_at)}` : `הרשימה הושלמה · בוצע: ${res.reminder.title}`,
        { label: "ביטול", run: () => undoListDone(id, item.id) });
    }
  } catch (e) {
    item.done = !item.done;
    r.subtasks = prev;
    if (D?.id === id) renderDetail();
    toast(errorText(e));
  }
}

async function undoListDone(id, subId) {
  try {
    const res = await net.updateReminder(id, { done: false, check: { id: subId, done: false } });
    upsertReminder(res.reminder);
    if (res.removed) S.reminders = S.reminders.filter((x) => x.id !== res.removed);
    saveCache();
    render();
    updateBadge();
  } catch (e) { toast(errorText(e)); }
}

// ============================================================ "מה התקדם?" (progress)
// A reminder's notification opens this. iPhone shows no buttons or reply field on a
// Home Screen web app's notification, so the answer is typed here (or dictated with
// the keyboard's mic). Claude marks it done, or notes where it stands and when to
// remind next; that time can be changed right here.
let PG = null; // { id, text, phase: "write" | "busy" | "done", out }
const PROGRESS_CHIPS = ["התחלתי", "עשיתי חצי", "מחכה לתשובה", "לא הספקתי היום"];
const agoText = (iso, now) => { const a = formatAgo(iso, now); return a === "עכשיו" ? a : `לפני ${a}`; };

function openProgress(id) {
  const r = S.reminders.find((x) => x.id === id);
  if (!r) { toast("התזכורת לא נמצאה"); return; }
  if (r.done_at) { openDetail(id); return; }
  PG = { id, text: "", phase: "write", out: null };
  renderProgress();
  openSheet($("#sheet-progress"));
}
function closeProgress() {
  closeSheet($("#sheet-progress"));
  PG = null;
}

async function sendProgress() {
  if (!PG || PG.phase !== "write" || !PG.text.trim()) return;
  const id = PG.id;
  PG.phase = "busy";
  document.activeElement?.blur?.();
  renderProgress();
  try {
    const res = await send({ kind: "progress", id, text: PG.text.trim() });
    if (res.queued) {
      render();
      if (PG?.id === id) closeProgress();
      toast("נשמר בטלפון. Claude יקרא את זה כשהחיבור יחזור");
      return;
    }
    upsertReminder(res.reminder);
    if (res.next) upsertReminder(res.next); // done, and it repeats: its next time
    saveCache();
    render();
    updateBadge();
    if (PG?.id !== id) { toast(res.done ? "סומן בוצע" : "עודכן"); return; }
    PG.phase = "done";
    PG.out = res;
    renderProgress();
  } catch (e) {
    if (PG?.id === id) { PG.phase = "write"; renderProgress(); }
    toast(errorText(e));
  }
}

/** The next reminder after an update, picked again by hand. A repeating one is snoozed, so its series keeps its days. */
async function moveProgressTime(r, iso) {
  try {
    const res = await net.updateReminder(r.id, r.repeat ? { snooze_until: iso } : { due_at: iso });
    upsertReminder(res.reminder);
    saveCache();
    render();
    if (PG?.out) { PG.out.next_at = iso; PG.out.kept = false; }
    toast(`נודניק ${formatDue(iso)}`);
  } catch (e) { toast(errorText(e)); }
}

function renderProgress() {
  const d = $("#sheet-progress");
  if (!PG) return;
  const r = S.reminders.find((x) => x.id === PG.id);
  if (!r) { closeProgress(); return; }
  const now = new Date();
  const busy = PG.phase === "busy";
  const finished = PG.phase === "done";
  const send = h("button", {
    class: "circle-btn primary", id: "progress-send", "aria-label": finished ? "סיום" : "עדכון",
    disabled: !finished && (busy || !PG.text.trim()),
    onclick: finished ? closeProgress : sendProgress,
  }, busy ? h("span", { class: "spinner" }) : icon(finished ? "check" : "send"));
  const head = h("div", { class: "sheet-head" },
    h("div", { class: "sheet-grabber" }),
    h("div", { class: "sheet-bar" },
      h("button", { class: "circle-btn", "aria-label": "סגירה", onclick: closeProgress }, icon("xmark")),
      h("h2", { id: "progress-title" }, finished ? (PG.out.done ? "כל הכבוד!" : "עודכן") : "מה התקדם?"),
      send));

  const rc = catById(r.category_id);
  const overdue = isOverdue(r, now);
  const when = r.done_at ? `הושלם ${formatDue(r.done_at, now)}`
    : overdue ? `באיחור של ${formatAgo(r.due_at, now)}`
    : r.due_at ? formatDue(r.due_at, now) : waitsForPlace(r) ? placeText(r.place) : "בלי מועד";
  const note = h("div", { class: `hero progress-note tone-${r.done_at ? "green" : overdue ? "yellow" : toneOf(rc)}` },
    rc ? h("div", { class: "hero-cat" }, catTag(rc)) : null,
    h("div", { class: "progress-title hand" }, r.title),
    h("div", { class: `hero-status hand ${overdue && !r.done_at ? "" : "ok"}` }, when),
    r.progress && !finished
      ? h("div", { class: "progress-last" }, icon("pencil"), h("span", {}, r.progress),
        r.progress_at ? h("span", { class: "progress-ago" }, ` · ${agoText(r.progress_at, now)}`) : null)
      : null);

  const body = h("div", { class: "sheet-body" }, note);
  d.classList.remove("pg-typing");
  if (!finished) {
    // The big button under the pad sends the update. Done and later are the small ones:
    // a tap on what sits under the words should never close the reminder by mistake.
    const ta = h("textarea", {
      class: "compose-text hand", id: "progress-text", rows: 3, maxLength: 600,
      placeholder: "למשל: עשיתי חצי, נשאר רק הסיכום. אמשיך בערב",
      "aria-label": "מה התקדם", value: PG.text, readOnly: busy,
    });
    const go = h("button", {
      class: "btn btn-prominent btn-large btn-block progress-go", id: "progress-go", disabled: busy,
      // Keeps the keyboard up until the tap lands, so nothing moves under the finger.
      onmousedown: (e) => e.preventDefault(),
      onclick: () => (PG?.text.trim() ? sendProgress() : ta.focus()),
    }, busy ? [h("span", { class: "spinner" }), "Claude מעדכן…"] : [icon("send"), "לעדכן"]);
    const sync = () => {
      const empty = !PG.text.trim();
      send.disabled = busy || empty;
      go.setAttribute("aria-disabled", String(empty));
    };
    ta.addEventListener("input", () => { PG.text = ta.value; sync(); });
    ta.addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) sendProgress(); });
    // While the keyboard is up, the note shrinks to its title so the pad and the button stay above it.
    ta.addEventListener("focus", () => d.classList.add("pg-typing"));
    ta.addEventListener("blur", () => d.classList.remove("pg-typing"));
    const add = (chip) => {
      PG.text = PG.text.trim() ? `${PG.text.trim()}, ${chip}` : chip;
      ta.value = PG.text;
      sync(); // no focus: a chip and then the button, without the keyboard in the way
    };
    const snoozeBtn = h("button", { class: "btn btn-tinted", disabled: busy }, icon("clock"), "אחר כך");
    snoozeBtn.addEventListener("click", () => snoozeMenu(snoozeBtn, r.id, closeProgress));
    body.append(
      h("div", { class: "pad progress-pad" }, h("div", { class: "pad-bind", "aria-hidden": "true" }), ta),
      busy ? null : h("div", { class: "examples progress-chips" }, PROGRESS_CHIPS.map((c) => h("button", { class: "chip", onclick: () => add(c) }, c))),
      go,
      h("p", { class: "hint progress-hint" }, "Claude יעדכן את הפתק ויקבע מתי להזכיר שוב. אפשר לכתוב גם מתי, או להכתיב עם המיקרופון שבמקלדת."),
      h("div", { class: "progress-actions" },
        h("button", { class: "btn btn-tinted", disabled: busy, onclick: () => { const id = r.id; closeProgress(); setDone(id, true); } },
          icon("check"), "בוצע"),
        snoozeBtn),
      h("button", { class: "btn btn-plain btn-block progress-open", disabled: busy,
        onclick: () => { const id = r.id; closeProgress(); openDetail(id); } }, "לפתק המלא"));
    sync();
  } else if (PG.out.done) {
    const next = PG.out.next?.due_at;
    body.append(
      h("p", { class: "hint progress-said" }, `״${PG.text.trim()}״`),
      h("div", { class: "progress-result" },
        h("p", { class: "hand progress-big ok" }, icon("scribble"), " סומן בוצע"),
        next ? h("p", { class: "progress-line" }, icon("repeat"), `הפעם הבאה ${formatDue(next, now)}`) : null),
      h("button", { class: "btn btn-gray btn-block", onclick: () => { const id = r.id; closeProgress(); setDone(id, false); } },
        "זה עוד לא נגמר, להחזיר לרשימה"));
  } else {
    const at = PG.out.next_at ? new Date(PG.out.next_at) : null;
    const timeText = h("span", {}, at ? formatDue(at.toISOString(), now) : "בלי מועד");
    let picked = null;
    const picker = pickerInput({ type: "datetime-local", "aria-label": "מתי להזכיר שוב", value: at ? toLocalInput(at) : "" }, {
      onPick: (v) => {
        if (!v) return false;
        picked = new Date(v).toISOString();
        timeText.textContent = formatDue(picked);
      },
      onDone: () => { if (picked && PG) moveProgressTime(r, picked).then(() => PG && renderProgress()); },
    });
    body.append(
      h("p", { class: "hint progress-said" }, `״${PG.text.trim()}״`),
      h("div", { class: "progress-result" },
        h("p", { class: "label" }, icon("sparkles"), PG.out.ai === false ? "בלי Claude הפעם: נשמר כמו שכתבת" : "Claude עדכן"),
        h("p", { class: "hand progress-big" }, PG.out.status || r.progress || "עודכן")),
      h("section", { class: "section" },
        h("div", { class: "list" },
          h("label", { class: "row" },
            settingIcon("bell", "var(--c-red)"),
            h("span", { class: "row-title" }, PG.out.kept ? "התזכורת נשארת ל" : "אזכיר שוב"),
            h("span", { class: "time-pill" }, timeText, picker))),
        h("p", { class: "list-footer" }, PG.out.kept
          ? "המועד של הפתק עוד לא הגיע, אז הוא נשאר. אפשר לשנות בהקשה."
          : PG.out.ai === false ? "בלי Claude זה פשוט בעוד שעתיים. אפשר לשנות בהקשה."
          : "Claude בחר לפי מה שכתבת. אפשר לשנות בהקשה.")));
  }
  fillSheet(d, `${PG.id}:${PG.phase}`, head, body);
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
    toast("המגירות סודרו מחדש ✨");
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
      "ככה Claude מציע לסדר את המגירות. ✓ כדי להחיל, ✕ כדי להשאיר כמו שהיה."));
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
const CAT_EMOJIS = ["🛒", "🏠", "💼", "💛", "👶", "🚗", "💳", "🩺", "🎁", "✈️", "📚", "🧹", "🐶", "🔧", "🎉", "📌"];
function openCategoryEditor(c) {
  E = { id: c?.id || null, name: c?.name || "", emoji: c?.emoji || "📌", color: c?.color || "blue" };
  renderCategoryEditor();
  openSheet($("#sheet-category"));
}
function renderCategoryEditor() {
  const d = $("#sheet-category");
  const save = h("button", { class: "circle-btn primary", "aria-label": "שמירה", disabled: !E.name.trim(), onclick: saveCategory }, icon("check"));
  // The drawer as it will stand in "מגירות", drawn again as its name, symbol and colour are picked.
  const preview = h("div", { class: "cat-preview", "aria-hidden": "true" });
  const open = E.id ? openReminders().filter((r) => isMine(r) && r.category_id === E.id).sort(byDue) : [];
  const now = new Date();
  const drawPreview = () => preview.replaceChildren(folder({
    c: { name: E.name.trim() || "מגירה חדשה", emoji: E.emoji || "📌", color: E.color },
    n: open.length, overdue: open.filter((r) => isOverdue(r, now)).length, next: open[0],
  }, { preview: true }));
  drawPreview();
  const name = h("input", { class: "title-input", value: E.name, placeholder: "שם המגירה", "aria-label": "שם", maxLength: 40 });
  name.addEventListener("input", () => { E.name = name.value; save.disabled = !E.name.trim(); drawPreview(); });
  const emoji = h("input", { class: "emoji-input", value: E.emoji, "aria-label": "סמל אחר", maxLength: 16 }); // a family or flag emoji is up to 11 code units
  const syncEmoji = () => {
    drawPreview();
    for (const b of d.querySelectorAll(".emoji-pick")) b.setAttribute("aria-checked", String(b.textContent === E.emoji));
  };
  emoji.addEventListener("input", () => { E.emoji = emoji.value.trim(); syncEmoji(); });
  // The usual ones a tap away: on iPhone an emoji means switching keyboards.
  const picks = h("div", { class: "emoji-picks", role: "radiogroup", "aria-label": "סמל" },
    CAT_EMOJIS.map((em) => h("button", {
      class: "emoji-pick", role: "radio", "aria-checked": String(em === E.emoji),
      onclick: () => { E.emoji = em; emoji.value = em; syncEmoji(); },
    }, em)));
  d.replaceChildren(
    h("div", { class: "sheet-head" },
      h("div", { class: "sheet-grabber" }),
      h("div", { class: "sheet-bar" },
        h("button", { class: "circle-btn", "aria-label": "ביטול", onclick: () => closeSheet(d) }, icon("xmark")),
        h("h2", { id: "category-title" }, E.id ? "עריכת מגירה" : "מגירה חדשה"),
        save)),
    h("div", { class: "sheet-body" },
      preview,
      h("section", { class: "section" }, h("div", { class: "list" }, listRow(name))),
      h("section", { class: "section" },
        h("h3", { class: "list-header" }, "סמל"),
        h("div", { class: "list" }, picks,
          h("label", { class: "row" }, h("span", { class: "row-title" }, "או אימוג׳י אחר"), emoji))),
      h("section", { class: "section" },
        h("h3", { class: "list-header" }, "צבע"),
        h("div", { class: "list" }, h("div", { class: "swatches", role: "radiogroup", "aria-label": "צבע" },
          COLORS.map((col) => h("button", {
            class: "swatch", role: "radio", "aria-checked": String(col === E.color), "aria-label": col,
            style: { "--c": `var(--c-${col})` },
            // in place: the sheet stays where it was scrolled to
            onclick: (e) => {
              E.color = col;
              for (const b of d.querySelectorAll(".swatch")) b.setAttribute("aria-checked", String(b === e.currentTarget));
              drawPreview();
            },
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
  // Looks like a login to iOS, so a code saved in iCloud Keychain is offered above the keyboard.
  const input = h("input", {
    class: "field mono", type: "password", name: "password", placeholder: "nd-…", "aria-label": "הקוד האישי",
    autocomplete: "current-password", autocapitalize: "off", spellcheck: false, dir: "ltr",
  });
  const show = h("button", { class: "field-eye", type: "button", "aria-label": "הצגת הקוד", "aria-pressed": "false" }, icon("eye"));
  show.addEventListener("click", () => {
    const on = input.type === "password";
    input.type = on ? "text" : "password";
    show.setAttribute("aria-pressed", String(on));
  });
  const btn = h("button", { class: "btn btn-prominent btn-large btn-block", type: "submit", style: { marginBlockStart: "14px" } }, "חיבור");
  const form = h("form", { class: "join-form", autocomplete: "on" },
    h("input", { class: "sr-only", type: "text", name: "username", autocomplete: "username", value: "נודניק", tabindex: "-1", "aria-hidden": "true" }),
    h("div", { class: "field-wrap" }, input, show),
    btn);
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const code = input.value.trim();
    if (code.length < 32) { toast("הקוד קצר מדי"); return; }
    btn.disabled = true;
    try {
      await api.session(S.tz, { join: true, key: code });
      setKey(code);
      localStorage.removeItem(CACHE);
      try { localStorage.setItem(KEY_SAVED, "1"); } catch { /* it came from somewhere safe */ }
      onDone();
      location.replace(location.pathname);
    } catch (e) {
      btn.disabled = false;
      toast(e.code === "unknown_code" ? "הקוד לא נמצא" : errorText(e));
    }
  });
  return [form];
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
  if (S.pendingInvite) {
    // An invitation opened in Safari: the code has to travel to the Home Screen app by hand.
    const code = showInvite(S.pendingInvite);
    $(VIEWS.join).replaceChildren(h("div", { class: "center-card" },
      pairHero(null, null),
      h("h1", { class: "t-title2", style: { margin: "0 0 8px" } }, "הזמנה לנודניק לשניים"),
      h("p", { style: { color: "var(--label-2)", margin: "0 0 18px" } },
        "באייפון נודניק עובד מהמסך הבית, ושם גם מגיעות ההתראות. ככה מצטרפים:"),
      h("div", { class: "invite-card" },
        h("div", { class: "invite-code mono", dir: "ltr" }, code),
        h("button", { class: "btn btn-prominent btn-block", onclick: () => copyText(code).then(() => toast("הקוד הועתק")) }, "העתקת הקוד")),
      h("ol", { class: "install-steps" },
        step(1, "מעתיקים את הקוד (הכפתור למעלה)"),
        step(2, "כפתור השיתוף ", h("span", { class: "install-glyph" }, icon("share"))),
        step(3, "גוללים ובוחרים ״הוספה למסך הבית״"),
        step(4, "פותחים את נודניק ממסך הבית ומדביקים את הקוד")),
      h("button", {
        class: "btn btn-plain", style: { marginBlockStart: "18px" },
        onclick: () => { try { localStorage.setItem(BROWSER_OK, "1"); } catch { /* ignore */ } S.installGate = false; showView(); },
      }, "להמשיך בדפדפן בכל זאת")));
    return;
  }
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
  // Most phones that land here were invited (נודניק לשניים); the owner's other devices use the personal code.
  const code = h("input", {
    class: "field mono invite-input", value: showInvite(S.pendingInvite || ""), placeholder: "XXXX-XXXX",
    "aria-label": "קוד ההזמנה", autocomplete: "off", autocapitalize: "characters", spellcheck: false, dir: "ltr", maxLength: 80,
  });
  const name = h("input", { class: "field", placeholder: "השם שלך", "aria-label": "השם שלך", maxLength: 30, autocomplete: "given-name" });
  const go = h("button", { class: "btn btn-prominent btn-large btn-block", style: { marginBlockStart: "12px" } }, icon("heart"), "הצטרפות");
  go.addEventListener("click", async () => {
    go.disabled = true;
    if (!(await joinWithInvite(code.value, name.value, { fresh: true }))) go.disabled = false;
  });
  const paste = navigator.clipboard?.readText ? h("button", {
    class: "btn btn-plain btn-small invite-paste",
    onclick: async () => {
      try { code.value = showInvite(normInvite(await navigator.clipboard.readText())); } catch { toast("אפשר להדביק עם לחיצה ארוכה בשדה"); }
    },
  }, "הדבקה") : null;
  $(VIEWS.join).replaceChildren(h("div", { class: "center-card" },
    pairHero(null, null),
    h("h1", { class: "t-title2", style: { margin: "0 0 8px" } }, "הצטרפות לנודניק לשניים"),
    h("p", { style: { color: "var(--label-2)", margin: "0 0 20px" } },
      "מקלידים את קוד ההזמנה שהגיע מבן או מבת הזוג. נפתח כאן חשבון משלך, ומשימות שיעבירו אליך יגיעו לכאן."),
    h("div", { class: "invite-field" }, code, paste),
    name,
    go,
    h("div", { class: "or-line" }, h("span", {}, "או")),
    h("p", { style: { color: "var(--label-2)", margin: "0 0 12px", fontSize: ".9rem" } },
      "זה החשבון שלי ממכשיר אחר? מדביקים את הקוד האישי (הגדרות ← המכשירים שלי ← העתקה)."),
    h("button", { class: "btn btn-tinted btn-block", onclick: () => openJoinSheet() }, "חיבור עם הקוד האישי")));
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

// ============================================================ iPhone Shortcuts (share sheet + Siri)
// The share sheet can't offer a Home Screen web app, so an iOS Shortcut posts
// what was shared to the server, signed with a connection code made here. The
// code is shown once, right after it is made (the server keeps only its hash).
let SH = null; // { code, busy }
const dayMonth = new Intl.DateTimeFormat("he-IL", { day: "numeric", month: "numeric" });

function openShareSheet(focus = null) {
  SH = { code: null, busy: false };
  renderShareSheet();
  const d = $("#sheet-share");
  openSheet(d);
  if (focus) requestAnimationFrame(() => d.querySelector(`#share-${focus}`)?.scrollIntoView({ block: "start" }));
}

// Replacing or removing the code stops the Shortcut already set up, so both ask first.
function askNewShareCode(e) {
  openMenu(e.currentTarget, [{ label: "קוד חדש (את הישן מחליפים בקיצור)", destructive: true, run: makeShareCode }]);
}
function askRevokeShareCode(e) {
  openMenu(e.currentTarget, [{ label: "לנתק את קיצור הדרך", destructive: true, run: revokeShareCode }]);
}

async function makeShareCode() {
  SH.busy = true;
  renderShareSheet();
  try {
    const res = await api.shareCode();
    SH.code = res.code;
    S.share = res.share;
    saveCache();
  } catch (e) { toast(errorText(e)); }
  SH.busy = false;
  renderShareSheet();
  render();
}

async function revokeShareCode() {
  SH.busy = true;
  renderShareSheet();
  try {
    await api.revokeShareCode();
    S.share = null;
    SH.code = null;
    saveCache();
    toast("קיצור הדרך נותק. הוא כבר לא יכול לשמור פתקים.");
  } catch (e) { toast(errorText(e)); }
  SH.busy = false;
  renderShareSheet();
  render();
}

function renderShareSheet() {
  const d = $("#sheet-share");
  if (!SH) return;
  const url = shareUrl();
  const b = (t) => h("b", {}, t);
  const mono = (t) => h("code", { class: "mono", dir: "ltr" }, t);
  // The English name of an iOS action, kept in one piece inside the Hebrew line.
  const en = (t) => h("bdi", { class: "en" }, `(${t})`);
  const copyBtn = (value, done) => h("button", {
    class: "btn btn-tinted btn-small", onclick: () => copyText(value).then(() => toast(done)),
  }, "העתקה");
  const step = (n, ...content) => h("li", { class: "install-step share-step" },
    h("span", { class: "install-num" }, String(n)), h("div", { class: "share-step-text" }, ...content));

  let codeSection;
  if (SH.code) {
    codeSection = h("section", { class: "section" },
      h("h3", { class: "list-header" }, "קוד החיבור"),
      h("div", { class: "list" },
        h("div", { class: "row" }, h("span", { class: "row-title mono code-value", dir: "ltr" }, SH.code),
          copyBtn(SH.code, "הקוד הועתק"))),
      h("p", { class: "list-footer" },
        "הקוד מוצג רק עכשיו. מעתיקים אותו לקיצור הדרך (שלב 4). מי שמחזיק בקוד יכול להוסיף פתקים, אז לא משתפים אותו."));
  } else if (S.share) {
    const used = S.share.last_used_at ? ` · שימוש אחרון לפני ${formatAgo(S.share.last_used_at)}` : "";
    codeSection = h("section", { class: "section" },
      h("div", { class: "list" },
        h("div", { class: "row" }, settingIcon("check", "var(--c-green)"),
          h("span", { class: "row-title" }, "מחובר"),
          h("span", { class: "row-value" }, `מ־${dayMonth.format(new Date(S.share.since))}${used}`)),
        h("button", { class: "row action", disabled: SH.busy, onclick: askNewShareCode }, "קוד חדש"),
        h("button", { class: "row action destructive", disabled: SH.busy, onclick: askRevokeShareCode }, "ניתוק")),
      h("p", { class: "list-footer" }, "את הקוד רואים רק כשיוצרים אותו. כדי להגדיר אייפון נוסף יוצרים קוד חדש ומדביקים אותו בכל קיצורי הדרך."));
  } else {
    codeSection = h("section", { class: "section" },
      h("button", { class: "btn btn-prominent btn-large btn-block", disabled: SH.busy, onclick: makeShareCode }, "יצירת קוד חיבור"),
      h("p", { class: "list-footer" }, "הקוד מחבר את קיצור הדרך לפתקים שלך. אחר כך בונים את קיצור הדרך לפי השלבים כאן."));
  }

  const tokenLine = h("li", {}, "שדה ", b("טקסט"), " בשם ", mono("token"), ", ובו קוד החיבור",
    SH.code ? h("span", { class: "share-inline-copy" }, copyBtn(SH.code, "הקוד הועתק")) : "");
  const shareSteps = h("section", { class: "section" },
    h("h3", { class: "list-header" }, "בתפריט ״שתף״"),
    h("ol", { class: "install-steps" },
      step(1, "פותחים את האפליקציה ", b("קיצורים"), " ", en("Shortcuts"), ", מקישים ", b("+"), " וקוראים לקיצור ", b("שמירה בנודניק"), "."),
      step(2, "מקישים על ⓘ, מפעילים ", b("הצגה בגיליון השיתוף"), ", ובשורה ״מקבל״ משאירים רק ", b("תמונות"), ", ", b("טקסט"), " ו", b("קבצים"), "."),
      step(3, "מוסיפים פעולה ", b("קבלת תוכן של כתובת URL"), " ", en("Get Contents of URL"), " ומדביקים בה את הכתובת:",
        h("div", { class: "share-copy" }, h("span", { class: "mono", dir: "ltr" }, url), copyBtn(url, "הכתובת הועתקה"))),
      step(4, "בפעולה מקישים ", b("הצג עוד"), ": שיטה ", b("POST"), ", גוף הבקשה ", b("טופס"), " ", en("Form"), ", ושני שדות:",
        h("ul", { class: "share-fields" }, tokenLine,
          h("li", {}, "שדה ", b("קובץ"), " בשם ", mono("file"), ", ובערך בוחרים ", b("קלט קיצור דרך"), " ", en("Shortcut Input"), ""))),
      step(5, "מוסיפים פעולה ", b("הצג התראה"), " ", en("Show Notification"), " עם ", b("תוכן של כתובת URL"), ". ככה רואים מה נשמר."),
      step(6, "זהו. בהודעה, במייל או בצילום מסך: ", b("שתף"), " ← ", b("שמירה בנודניק"), ".")),
    h("p", { class: "list-footer" }, "אפשר לשתף טקסט, צילומי מסך וגם שיחה שלמה מוואטסאפ: מסמנים הודעות ומשתפים, או בפרטי הצ׳אט ",
      b("ייצוא צ׳אט"), " ← ", b("ללא מדיה"), ". Claude מוציא ממנה את כל המשימות. תמונה מהמצלמה (HEIC) עוד לא נתמכת."));

  const siriSteps = h("section", { class: "section" },
    h("h3", { class: "list-header" }, "עם סירי"),
    h("ol", { class: "install-steps" },
      step(1, "בקיצורים מקישים ", b("+"), " לקיצור חדש וקוראים לו ", b("נודניק"), ". זה מה שאומרים לסירי."),
      step(2, "מוסיפים פעולה ", b("הכתבת טקסט"), " ", en("Dictate Text"), " ובוחרים שפה ", b("עברית"), "."),
      step(3, "מוסיפים פעולה ", b("הפעלת קיצור דרך"), " ", en("Run Shortcut"), ", בוחרים ", b("שמירה בנודניק"),
        ", ובקלט שלה בוחרים ", b("טקסט מוכתב"), " ", en("Dictated Text"), "."),
      step(4, "״היי סירי, נודניק״, ואחרי הצליל אומרים מה להזכיר, למשל ״מחר בשמונה להתקשר לאמא״.")),
    h("p", { class: "list-footer" }, "אפשר גם לעדכן מה שכבר קיים: ״סיימתי להתקשר לאמא״, ״תזיז את החלב למחר״ או ״תמחק את הארנונה״. ",
      "הקיצור הזה שולח דרך ״שמירה בנודניק״, אז בונים קודם את הקיצור שלמעלה."));

  // Places: an iPhone Shortcuts automation (arrive at / leave a place, CarPlay) tells the server.
  const PLACE_EVENTS = [
    ["arrive:home", "הגעה הביתה", "arrive", "home"],
    ["leave:home", "יציאה מהבית", "leave", "home"],
    ["arrive:work", "הגעה לעבודה", "arrive", "work"],
    ["leave:work", "יציאה מהעבודה", "leave", "work"],
    ["car", "כניסה לאוטו", "arrive", "car"],
  ];
  const last = S.placeEvent
    ? h("div", { class: "row" }, settingIcon("check", "var(--c-green)"),
      h("span", { class: "row-title" }, "האירוע האחרון שהגיע"),
      h("span", { class: "row-value" }, `${placeText(S.placeEvent.place)} · לפני ${formatAgo(S.placeEvent.at)}`))
    : null;
  const placeSteps = h("section", { class: "section", id: "share-places" },
    h("h3", { class: "list-header" }, "לפי מקום"),
    h("p", { class: "share-intro" },
      "״להוציא כביסה כשמגיעים הביתה״, ״לקנות חלב כשיוצאים מהעבודה״: הפתק מחכה בלי שעה, ומצלצל ברגע שהאייפון מגיע למקום. בונים אוטומציה אחת לכל מקום שרוצים:"),
    h("ol", { class: "install-steps" },
      step(1, "בקיצורים עוברים ל", b("אוטומציה"), " ", en("Automation"), ", מקישים ", b("+"), " ובוחרים ", b("הגעה"), " ", en("Arrive"),
        " או ", b("עזיבה"), " ", en("Leave"), " ובוחרים את המיקום. לאוטו בוחרים ", b("CarPlay"), " או ", b("Bluetooth"), " של הרכב."),
      step(2, "מסמנים ", b("הפעלה מיידית"), " ", en("Run Immediately"), ", כדי שזה ירוץ בלי לשאול."),
      step(3, "מוסיפים פעולה ", b("קבלת תוכן של כתובת URL"), " עם הכתובת של המקום מהרשימה כאן, ובה ", b("POST"), ", גוף ", b("טופס"),
        " ושדה טקסט בשם ", mono("token"), " עם קוד החיבור (אותו קוד כמו למעלה)."),
      step(4, "מוסיפים ", b("הצג התראה"), " עם ", b("תוכן של כתובת URL"), ". אם יש פתקים שמחכים למקום, תופיע התראה מנודניק.")),
    h("div", { class: "list place-urls" },
      PLACE_EVENTS.map(([key, label, event, place]) => {
        const u = placeUrl(event, place);
        return h("div", { class: "row place-url" },
          h("span", { class: "row-title" }, label,
            h("span", { class: "mono place-url-text", dir: "ltr" }, u.replace(/^https?:\/\/[^/]+/, "…"))),
          copyBtn(u, `הכתובת של ״${label}״ הועתקה`));
      }),
      last),
    h("p", { class: "list-footer" }, S.placeEvent
      ? "כדי לבדוק אוטומציה: מריצים אותה ידנית מהרשימה באפליקציה קיצורים, ובודקים שהשורה למעלה התעדכנה."
      : "אחרי שבונים אוטומציה, מריצים אותה פעם אחת ידנית ובודקים שהיא מופיעה כאן."));

  d.replaceChildren(
    h("div", { class: "sheet-head" },
      h("div", { class: "sheet-grabber" }),
      h("div", { class: "sheet-bar" },
        h("button", { class: "circle-btn", "aria-label": "סגירה", onclick: () => { closeSheet(d); SH = null; } }, icon("xmark")),
        h("h2", { id: "share-title" }, "קיצור דרך באייפון"),
        h("span", {}))),
    h("div", { class: "sheet-body" },
      h("p", { class: "share-intro" },
        "משתפים הודעה, מייל או צילום מסך ישר לנודניק, או אומרים לסירי מה להזכיר. Claude מבין מה צריך לעשות ומתי, והפתק נשמר מיד, בלי לפתוח את האפליקציה."),
      codeSection, shareSteps, siriSteps, placeSteps));
}

// ============================================================ mail and calendar (notes that come in by themselves)
// A calendar: its secret iCal link, which the server reads every 10 minutes. Gmail: a small
// Apps Script in the user's own Google account, made here with its code (shown once).
let IN = null; // { code, busy, editUrl, url, focus }

const CAL_LEADS = [[0, "כשהאירוע מתחיל"], [10, "10 דק׳ לפני"], [30, "חצי שעה לפני"], [60, "שעה לפני"], [120, "שעתיים לפני"]];
const MAIL_WHICH = [["starred", "בכוכב או בתווית נודניק"], ["label", "רק בתווית נודניק"]];
const CAL_PROBLEM = {
  not_found: "הקישור כבר לא עובד. אולי הכתובת הסודית הוחלפה ביומן: מעתיקים אותה שוב ומדביקים כאן.",
  denied: "אין גישה ליומן בקישור הזה. מעתיקים את הכתובת הסודית שוב.",
  unreachable: "לא הצלחתי להגיע ליומן. אנסה שוב בעוד חצי שעה.",
  not_calendar: "בקישור הזה אין יומן. צריך את ״הכתובת הסודית בפורמט iCal״.",
  too_big: "היומן גדול מדי לקריאה.",
  unreadable: "לא הצלחתי לקרוא את היומן. אנסה שוב בעוד חצי שעה.",
};

/** A small mark on a row: where the note came from by itself. */
function sourceTag(r) {
  if (r.source === "calendar") return h("span", { class: "meta source" }, icon("calendar"), "מהיומן");
  if (r.source === "mail") return h("span", { class: "meta source" }, icon("envelope"), "מהמייל");
  return null;
}

function intakeSection() {
  const cal = S.intake?.calendar, mail = S.intake?.mail;
  const calValue = !cal ? "לא מחובר" : cal.status && cal.status !== "ok" ? "לא עובד" : "מחובר";
  const mailValue = !mail ? "לא מחובר" : mail.last_seen_at ? "מחובר" : "מחכה לסקריפט";
  return h("section", { class: "section" },
    h("h3", { class: "list-header" }, "מייל ויומן"),
    h("div", { class: "list" },
      h("button", { class: "row", onclick: () => openIntakeSheet("calendar") }, settingIcon("calendar", "var(--c-blue)"),
        h("span", { class: "row-title" }, "יומן Google"),
        h("span", { class: `row-value${cal?.status && cal.status !== "ok" ? " warn" : ""}` }, calValue),
        h("span", { class: "row-chevron" }, icon("chevron"))),
      h("button", { class: "row", onclick: () => openIntakeSheet("mail") }, settingIcon("envelope", "var(--c-red)"),
        h("span", { class: "row-title" }, "מיילים מ־Gmail"),
        h("span", { class: "row-value" }, mailValue),
        h("span", { class: "row-chevron" }, icon("chevron")))),
    h("p", { class: "list-footer" },
      "אירועים מהיומן ומיילים שמסמנים בכוכב נכנסים לנודניק לבד, בלי להעתיק. על הפתק כתוב מאיפה הוא הגיע. בחינם, בלי חשבון חדש."));
}

function openIntakeSheet(focus = null) {
  IN = { code: null, busy: false, editUrl: false, url: "", focus };
  renderIntakeSheet();
  const d = $("#sheet-intake");
  openSheet(d);
  if (focus) requestAnimationFrame(() => d.querySelector(`#intake-${focus}`)?.scrollIntoView({ block: "start" }));
}

async function intakeCall(work, done) {
  IN.busy = true;
  renderIntakeSheet();
  try {
    const res = await work();
    if (res?.intake !== undefined) S.intake = res.intake;
    saveCache();
    if (done) done(res);
  } catch (e) { toast(errorText(e)); }
  if (!IN) return;
  IN.busy = false;
  renderIntakeSheet();
  render();
}

function connectCalendar(url) {
  if (!url.trim()) { toast("מדביקים קודם את הקישור"); return; }
  intakeCall(() => api.connectCalendar(url.trim()), (res) => {
    IN.editUrl = false;
    IN.url = "";
    toast(res.created ? `היומן מחובר: ${res.created === 1 ? "פתק אחד" : `${res.created} פתקים`} מהשבועיים הקרובים` : "היומן מחובר");
    refresh();
  });
}

/** The script the user pastes into script.google.com: their code inside, everything else fixed. */
function gmailScript(code) {
  return `// נודניק ← Gmail
// מייל שמסמנים בכוכב (או בתווית "נודניק") נכנס לנודניק כפתק, לבד, תוך כמה דקות.
// התקנה: מדביקים כאן הכל, בוחרים למעלה setup, לוחצים "הפעלה" (Run) ומאשרים גישה.
// הסקריפט רץ רק בחשבון Google שלך, ושולח לנודניק רק את המיילים המסומנים.
// הקוד למטה מחבר אותו לפתקים שלך: לא משתפים אותו עם אף אחד.

const NUDNIK_URL = "${mailInUrl()}";
const NUDNIK_CODE = "${code}";
const FLAG = "נודניק"; // התווית שאפשר לסמן בה מייל לנודניק
const DONE = "נודניק/נקלט"; // מיילים שכבר נכנסו לנודניק

function setup() {
  for (const t of ScriptApp.getProjectTriggers()) ScriptApp.deleteTrigger(t);
  ScriptApp.newTrigger("checkMail").timeBased().everyMinutes(5).create();
  if (!GmailApp.getUserLabelByName(FLAG)) GmailApp.createLabel(FLAG);
  if (!GmailApp.getUserLabelByName(DONE)) GmailApp.createLabel(DONE);
  PropertiesService.getScriptProperties().deleteAllProperties();
  checkMail();
}

function checkMail() {
  const props = PropertiesService.getScriptProperties();
  const done = GmailApp.getUserLabelByName(DONE) || GmailApp.createLabel(DONE);
  const query = "(" + (props.getProperty("query") || "is:starred OR label:" + FLAG) + ") -label:" + DONE.replace(/[\\/\\s]/g, "-");
  const fresh = (list) => list.filter((t) => !t.getLabels().some((l) => l.getName() === DONE));
  if (!props.getProperty("ready")) {
    // The first time: mail that was flagged before stays as it is. Only what is flagged from now on.
    for (let round = 0; round < 10; round++) {
      const old = fresh(GmailApp.search(query, 0, 100));
      if (!old.length) break;
      done.addToThreads(old);
    }
    props.setProperty("ready", "1");
    const hello = send([]);
    if (hello && hello.query) props.setProperty("query", hello.query);
    return;
  }
  const threads = fresh(GmailApp.search(query, 0, 30)).slice(0, 3);
  const items = threads.map((t) => {
    const all = t.getMessages();
    const starred = all.filter((m) => m.isStarred());
    const m = starred.length ? starred[starred.length - 1] : all[all.length - 1];
    return {
      id: m.getId(), thread: t.getId(), from: m.getFrom(), subject: m.getSubject(),
      date: m.getDate().toISOString(), body: m.getPlainBody().slice(0, 20000),
    };
  });
  const res = send(items);
  if (!res) return;
  if (res.query) props.setProperty("query", res.query);
  const taken = res.accepted || [];
  threads.forEach((t, i) => { if (taken.indexOf(items[i].id) >= 0) t.addLabel(done); });
}

function send(items) {
  const r = UrlFetchApp.fetch(NUDNIK_URL, {
    method: "post", contentType: "application/json", muteHttpExceptions: true,
    payload: JSON.stringify({ code: NUDNIK_CODE, items: items }),
  });
  let data = {};
  try { data = JSON.parse(r.getContentText()); } catch (e) { /* not JSON: a passing problem */ }
  if (r.getResponseCode() !== 200) {
    console.error("נודניק: " + (data.message || r.getResponseCode()));
    return null;
  }
  return data;
}
`;
}

function askNewMailCode(e) {
  openMenu(e.currentTarget, [{ label: "סקריפט חדש (את הישן מחליפים)", destructive: true, run: makeMailCode }]);
}
function makeMailCode() {
  intakeCall(() => api.mailCode(), (res) => { IN.code = res.code; });
}
function askDisconnect(e, kind) {
  const label = kind === "calendar" ? "לנתק את היומן" : "לנתק את Gmail";
  openMenu(e.currentTarget, [{
    label, destructive: true,
    run: () => intakeCall(() => (kind === "calendar" ? api.disconnectCalendar() : api.disconnectMail()), () => {
      if (kind === "mail") IN.code = null;
      toast(kind === "calendar" ? "היומן נותק. הפתקים שכבר נכנסו נשארו." : "Gmail נותק. הסקריפט כבר לא יכול להוסיף פתקים.");
    }),
  }]);
}

function renderIntakeSheet() {
  const d = $("#sheet-intake");
  if (!IN) return;
  const b = (t) => h("b", {}, t);
  const en = (t) => h("bdi", { class: "en" }, `(${t})`);
  const step = (n, ...content) => h("li", { class: "install-step share-step" },
    h("span", { class: "install-num" }, String(n)), h("div", { class: "share-step-text" }, ...content));
  const cal = S.intake?.calendar, mail = S.intake?.mail;

  // ---- the calendar
  const calStatus = cal?.status && cal.status !== "ok" ? cal.status : null;
  const urlInput = h("input", {
    class: "field intake-url", type: "url", inputmode: "url", autocomplete: "off", autocapitalize: "off", spellcheck: false,
    placeholder: "https://calendar.google.com/calendar/ical/…", "aria-label": "הקישור של היומן", value: IN.url, dir: "ltr",
  });
  urlInput.addEventListener("input", () => { IN.url = urlInput.value; });
  urlInput.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); connectCalendar(urlInput.value); } });
  const pasteBox = h("div", { class: "intake-paste" }, urlInput,
    h("button", { class: "btn btn-prominent btn-large btn-block", disabled: IN.busy, onclick: () => connectCalendar(urlInput.value) },
      IN.busy ? "בודק את היומן…" : "חיבור היומן"));
  const calSteps = h("ol", { class: "install-steps" },
    step(1, "במחשב פותחים את ", b("Google Calendar"), " ← ⚙️ ", b("הגדרות"), "."),
    step(2, "בצד, תחת ״הגדרות של היומנים שלי״, בוחרים את היומן ← ", b("שילוב יומן"), " ", en("Integrate calendar"), "."),
    step(3, "מעתיקים את ", b("הכתובת הסודית בפורמט iCal"), " ", en("Secret address in iCal format"), ", ומדביקים כאן למטה."));
  let calBody;
  if (cal && !IN.editUrl) {
    const synced = cal.last_ok_at ? `נבדק לפני ${formatAgo(cal.last_ok_at)}` : "עוד לא נבדק";
    calBody = [
      h("div", { class: "list" },
        calStatus
          ? h("div", { class: "row" }, settingIcon("alert", "var(--c-orange)"),
            h("span", { class: "row-title" }, "היומן לא עובד"), h("span", { class: "row-value" }, cal.where))
          : h("div", { class: "row" }, settingIcon("check", "var(--c-green)"),
            h("span", { class: "row-title" }, `מחובר · ${cal.where}`), h("span", { class: "row-value" }, synced)),
        h("div", { class: "row" }, settingIcon("calendar", "var(--c-blue)"), h("span", { class: "row-title" }, "בשבועיים הקרובים"),
          h("span", { class: "row-value" }, cal.upcoming === 1 ? "פתק אחד" : `${cal.upcoming || 0} פתקים`)),
        selectRow("להזכיר", cal.lead, CAL_LEADS,
          (v) => intakeCall(() => api.calendarLead(Number(v)), () => refresh()), settingIcon("bell", "var(--c-orange)")),
        h("button", { class: "row action", disabled: IN.busy, onclick: () => intakeCall(() => api.syncCalendar(), (res) => {
          toast(res.ok === false ? "לא הצלחתי לקרוא את היומן" : res.created ? `נכנסו ${res.created === 1 ? "פתק חדש" : `${res.created} פתקים חדשים`}` : "היומן מעודכן");
          refresh();
        }) }, IN.busy ? "בודק…" : "לבדוק עכשיו"),
        h("button", { class: "row action", disabled: IN.busy, onclick: () => { IN.editUrl = true; renderIntakeSheet(); } }, "קישור אחר"),
        h("button", { class: "row action destructive", disabled: IN.busy, onclick: (e) => askDisconnect(e, "calendar") }, "ניתוק")),
      h("p", { class: "list-footer" }, calStatus
        ? CAL_PROBLEM[calStatus] || CAL_PROBLEM.unreadable
        : "כל 10 דקות נודניק בודק את היומן: אירוע חדש מהשבועיים הקרובים נכנס כפתק, אירוע שזז או בוטל מעדכן את הפתק שלו, ופתק של אירוע עם שעה נסגר לבד כשהאירוע נגמר. מה ששינית בפתק בעצמך נשאר כמו ששינית. אירוע של כל היום מזכיר ב־09:00."),
    ];
  } else {
    calBody = [
      calSteps,
      pasteBox,
      h("p", { class: "list-footer" },
        "גם יומן של אייפון (iCloud) עובד: ביומן מקישים ", b("יומנים"), " ← ⓘ ליד היומן ← ", b("יומן ציבורי"), " ← ", b("שיתוף קישור"),
        ". הקישור הוא כמו מפתח ליומן: רק נודניק קורא אותו, ולא מראים אותו לאף אחד."),
      cal ? h("button", { class: "btn btn-gray btn-block intake-cancel", onclick: () => { IN.editUrl = false; renderIntakeSheet(); } }, "ביטול") : null,
    ];
  }
  const calSection = h("section", { class: "section", id: "intake-calendar" },
    h("h3", { class: "list-header" }, "יומן"),
    h("p", { class: "share-intro" }, "כל אירוע בשבועיים הקרובים נכנס לנודניק כפתק, ומזכיר לפני שהוא מתחיל (״תור לרופא שיניים״ שעה לפני). בלי Claude, בלי טוקנים."),
    ...calBody);

  // ---- Gmail
  let mailBody;
  if (IN.code) {
    const script = gmailScript(IN.code);
    const share = navigator.share ? h("button", {
      class: "btn btn-tinted btn-small", onclick: () => navigator.share({ title: "הסקריפט של נודניק ל־Gmail", text: script }).catch(() => {}),
    }, icon("share"), "שליחה") : null;
    mailBody = [
      h("ol", { class: "install-steps" },
        step(1, "מעתיקים את הסקריפט (או שולחים אותו למחשב):",
          h("div", { class: "intake-script-actions" },
            h("button", { class: "btn btn-prominent btn-small", onclick: () => copyText(script).then(() => toast("הסקריפט הועתק")) }, icon("copy"), "העתקה"),
            share),
          h("pre", { class: "intake-script mono", dir: "ltr", tabindex: "0", "aria-label": "הסקריפט" }, script)),
        step(2, "במחשב פותחים את ", b("script.google.com"), " ← ", b("פרויקט חדש"), " ", en("New project"), ", מוחקים את מה שכתוב ומדביקים."),
        step(3, "שומרים (💾), בוחרים למעלה את ", b("setup"), " ולוחצים ", b("הפעלה"), " ", en("Run"), "."),
        step(4, "מאשרים גישה לחשבון. Google מזהירה כי זה סקריפט פרטי שלך: ", b("מתקדם"), " ", en("Advanced"), " ← ",
          b("מעבר אל הפרויקט (לא בטוח)"), " ← ", b("אישור"), " ", en("Allow"), "."),
        step(5, "זהו. באפליקציה של Gmail מסמנים מייל בכוכב ⭐, ותוך 5 דקות הוא פתק בנודניק.")),
      h("p", { class: "list-footer" },
        "הסקריפט מוצג רק עכשיו, כי יש בו את הקוד שמחבר אותו לפתקים שלך. מייל שסומן לפני החיבור נשאר כמו שהוא: נכנס רק מה שמסמנים מעכשיו."),
    ];
  } else if (mail) {
    const seen = mail.last_seen_at;
    mailBody = [
      h("div", { class: "list" },
        seen
          ? h("div", { class: "row" }, settingIcon("check", "var(--c-green)"), h("span", { class: "row-title" }, "מחובר"),
            h("span", { class: "row-value" }, `נבדק לפני ${formatAgo(seen)}`))
          : h("div", { class: "row" }, settingIcon("clock", "var(--c-gray)"), h("span", { class: "row-title" }, "מחכה לסקריפט"),
            h("span", { class: "row-value" }, "עוד לא רץ")),
        selectRow("אילו מיילים", mail.which, MAIL_WHICH,
          (v) => intakeCall(() => api.mailWhich(v)), settingIcon("star", "var(--c-yellow)")),
        h("div", { class: "row" }, settingIcon("envelope", "var(--c-red)"), h("span", { class: "row-title" }, "נכנסו עד עכשיו"),
          h("span", { class: "row-value" }, mail.count === 1 ? "מייל אחד" : `${mail.count || 0} מיילים`)),
        h("button", { class: "row action", disabled: IN.busy, onclick: askNewMailCode }, "סקריפט חדש"),
        h("button", { class: "row action destructive", disabled: IN.busy, onclick: (e) => askDisconnect(e, "mail") }, "ניתוק")),
      h("p", { class: "list-footer" }, seen
        ? "כל 5 דקות הסקריפט בודק אם סימנת מייל. Claude קורא כל מייל ושומר מה צריך לעשות ומתי, ובפתק יש קישור חזרה למייל. ב־Gmail המייל מקבל את התווית ״נודניק/נקלט״."
        : "אחרי שמריצים את setup ב־script.google.com, זה מתעדכן לבד. לא מוצאים את הסקריפט? ״סקריפט חדש״ יוצר אותו שוב."),
    ];
  } else {
    mailBody = [
      h("button", { class: "btn btn-prominent btn-large btn-block", disabled: IN.busy, onclick: makeMailCode },
        IN.busy ? "רגע…" : "יצירת סקריפט ל־Gmail"),
      h("p", { class: "list-footer" },
        "סקריפט קטן שרץ בחינם בחשבון Google שלך (Apps Script) ושולח לנודניק רק את המיילים שסימנת. בלי אפליקציה ובלי חשבון חדש, והגדרה של פעם אחת במחשב."),
    ];
  }
  const mailSection = h("section", { class: "section", id: "intake-mail" },
    h("h3", { class: "list-header" }, "Gmail"),
    h("p", { class: "share-intro" }, "מסמנים מייל בכוכב ⭐ (או בתווית ״נודניק״), ו־Claude הופך אותו לפתק עם מה שצריך לעשות ומתי: ״לשלם לחברת החשמל עד יום חמישי״, ״לענות לדני על ההצעה״."),
    ...mailBody);

  fillSheet(d, "intake",
    h("div", { class: "sheet-head" },
      h("div", { class: "sheet-grabber" }),
      h("div", { class: "sheet-bar" },
        h("button", { class: "circle-btn", "aria-label": "סגירה", onclick: () => { closeSheet(d); IN = null; } }, icon("xmark")),
        h("h2", { id: "intake-title" }, "מייל ויומן"),
        h("span", {}))),
    h("div", { class: "sheet-body" }, calSection, mailSection));
}

// ============================================================ morning plan / evening wrap-up
// The morning push opens ?plan=1: notes without a time, to give each one a slot.
// The evening push opens ?wrap=1: what is still open from today, to close or move on.
let T = null; // { mode: "plan" | "wrap", ids: [] }

function triageItems(mode, now = new Date()) {
  const end = new Date(now); end.setHours(23, 59, 59, 999);
  const open = myOpen(); // what is mine to do, not what waits on the partner
  if (mode === "plan") return open.filter((r) => !r.due_at && !r.place).sort(byDue);
  return open.filter((r) => r.due_at && new Date(r.due_at) <= end).sort(byDue);
}
function openTriage(mode) {
  T = { mode, ids: triageItems(mode).map((r) => r.id) };
  renderTriage();
  openSheet($("#sheet-triage"));
}
function closeTriage() { closeSheet($("#sheet-triage")); T = null; }

/** The same time of day (or 09:00 for a note without one), `days` days from today. */
function laterDay(r, days) {
  const d = r.due_at ? new Date(r.due_at) : null;
  const out = new Date();
  out.setDate(out.getDate() + days);
  out.setHours(d ? d.getHours() : 9, d ? d.getMinutes() : 0, 0, 0);
  return out;
}
/** The next round hour at least 45 minutes away, today (from 09:00); null late at night. */
function todaySlot(now = new Date()) {
  const d = new Date(now.getTime() + 45 * 60_000);
  if (d.getMinutes() > 0) d.setHours(d.getHours() + 1);
  d.setMinutes(0, 0, 0);
  if (d.getHours() < 9) d.setHours(9);
  return d.getDate() === now.getDate() && d.getHours() <= 22 ? d : null;
}

async function triageAct(r, act, rowEl) {
  // A repeating note asks what to delete before it leaves the list.
  let how;
  if (act === "delete" && r.repeat) {
    how = await askRepeatDelete(r);
    if (!how || !T) return;
  }
  // "Today" is the slot the chip showed; by the tap it may be too late for one.
  const at = act === "today" ? todaySlot() : ["tomorrow", "week"].includes(act) ? laterDay(r, act === "week" ? 7 : 1) : null;
  if (act === "today" && !at) { toast("מאוחר מדי להיום. אפשר מחר"); renderTriage(); return; }
  rowEl?.classList.add("leaving");
  T.ids = T.ids.filter((x) => x !== r.id);
  setTimeout(() => T && renderTriage(), 300);
  if (act === "done") return setDone(r.id, true);
  if (act === "delete") return removeReminder(r.id, null, how);
  if (act === "skip") return snooze(r.id, { skip: true }, "יחזור בפעם הבאה");
  const label = act === "today" ? `היום ב־${formatTime(at)}` : act === "week" ? "בעוד שבוע" : "מחר";
  try {
    const res = await net.updateReminder(r.id, { due_at: at.toISOString() });
    upsertReminder(res.reminder);
    saveCache();
    render();
    updateBadge();
    toast(`${r.title}: ${label}`);
  } catch (e) { toast(errorText(e)); }
}

async function triageAllTomorrow() {
  const list = T.ids.map((id) => S.reminders.find((x) => x.id === id)).filter((r) => r && !r.done_at);
  T.ids = [];
  renderTriage();
  let n = 0;
  for (const r of list) {
    try {
      const res = await net.updateReminder(r.id, r.repeat ? { skip: true } : { due_at: laterDay(r, 1).toISOString() });
      upsertReminder(res.reminder);
      n++;
    } catch { /* the rest still move */ }
  }
  saveCache();
  render();
  updateBadge();
  toast(n === 1 ? "פתק אחד עבר הלאה" : `${n} פתקים עברו הלאה`);
}

function renderTriage() {
  const d = $("#sheet-triage");
  if (!T) return;
  const now = new Date();
  const plan = T.mode === "plan";
  const items = T.ids.map((id) => S.reminders.find((x) => x.id === id)).filter((r) => r && !r.done_at);
  const slot = todaySlot(now);
  // One row of equal buttons under each note (icon over a word), like a little toolbar.
  const choice = (label, iconName, run, cls = "", aria = null) =>
    h("button", { class: `tri-btn ${cls}`, onclick: run, "aria-label": aria }, icon(iconName), h("span", {}, label));
  const rows = items.map((r) => {
    const row = h("div", { class: "triage-row" });
    const act = (a) => () => triageAct(r, a, row);
    const late = isOverdue(r, now);
    const when = r.due_at ? (late ? `באיחור של ${formatAgo(r.due_at, now)}` : formatDue(r.due_at, now)) : "בלי מועד";
    row.append(
      h("div", { class: "triage-top" },
        h("button", { class: "triage-title", onclick: () => { closeTriage(); openDetail(r.id); } },
          h("span", { class: "hand" }, r.title),
          h("span", { class: `triage-when ${late ? "late" : ""}` }, when, r.repeat ? ` · ${repeatText(r.repeat)}` : "")),
        isMine(r) ? h("button", { class: "triage-del", onclick: act("delete"), "aria-label": `למחוק: ${r.title}` }, icon("trash")) : null),
      h("div", { class: "triage-actions" },
        choice("בוצע", "check", act("done"), "done"),
        plan && slot ? choice(`היום ${formatTime(slot)}`, "clock", act("today")) : null,
        r.repeat ? choice("לדלג לפעם הבאה", "repeat", act("skip")) : choice("מחר", "sun", act("tomorrow")),
        r.repeat ? null : choice("עוד שבוע", "calendar", act("week"))));
    return row;
  });
  const body = h("div", { class: "sheet-body" });
  if (!items.length) {
    body.append(h("div", { class: "empty" },
      h("div", { class: "sticky tone-green triage-done", style: { "--tilt": "-2deg" } },
        h("p", { class: "sticky-title hand" }, plan ? "הכל מתוזמן" : "היום סגור!")),
      h("p", {}, plan ? "לכל הפתקים יש זמן. נודניק כבר יזכיר." : "אין פתקים פתוחים מהיום. לילה טוב 🌙")));
  } else {
    body.append(
      h("p", { class: "hint", style: { marginBlockStart: "4px" } }, plan
        ? "אלה פתקים בלי מועד. נותנים לכל אחד זמן, ונודניק כבר יזכיר."
        : "מה שנשאר פתוח מהיום. מסמנים מה נעשה ומעבירים את השאר הלאה."),
      h("div", { class: "triage-list" }, rows),
      !plan && items.length > 1
        ? h("button", { class: "btn btn-tinted btn-block triage-all", onclick: triageAllTomorrow },
          icon("sun"), "להעביר הכל למחר")
        : "");
  }
  d.replaceChildren(
    h("div", { class: "sheet-head" },
      h("div", { class: "sheet-grabber" }),
      h("div", { class: "sheet-bar" },
        h("button", { class: "circle-btn", "aria-label": "סגירה", onclick: closeTriage }, icon("xmark")),
        h("h2", { id: "triage-title" }, plan ? "התוכנית להיום" : "סוגרים את היום"),
        h("button", { class: "circle-btn primary", "aria-label": "סיום", onclick: closeTriage }, icon("check")))),
    body);
}

// ============================================================ backing up the personal code
// The personal code is the account. iOS offers to keep a "password" in iCloud
// Keychain when a login-like form is sent, and then fills it in on any device.
const KEY_SAVED = "nudnik.key-saved";
const keySaved = () => { try { return localStorage.getItem(KEY_SAVED) === "1"; } catch { return false; } };
function markKeySaved() {
  try { localStorage.setItem(KEY_SAVED, "1"); } catch { /* ignore */ }
  if (!document.querySelector("dialog.sheet[open]")) render();
}

function openKeySheet() {
  const d = $("#sheet-key");
  const key = getKey() || "";
  const frame = h("iframe", { name: "keychain-sink", title: "", hidden: true, tabindex: "-1" });
  // A real form with a username and a password field, sent for real (into the hidden frame).
  const form = h("form", { class: "key-form", method: "post", action: keychainUrl(), target: "keychain-sink", autocomplete: "on" },
    h("input", { class: "sr-only", type: "text", name: "username", autocomplete: "username", value: "נודניק", tabindex: "-1", "aria-hidden": "true" }),
    h("label", { class: "key-field" },
      h("span", { class: "key-label" }, "הקוד האישי"),
      h("input", { class: "field mono", type: "password", name: "password", autocomplete: "new-password", value: key, readOnly: true, dir: "ltr", "aria-label": "הקוד האישי" })),
    h("button", { class: "btn btn-prominent btn-large btn-block", type: "submit" }, icon("key"), "שמירה במחזיק המפתחות"));
  form.addEventListener("submit", () => {
    setTimeout(() => { markKeySaved(); toast("כשהאייפון שואל, בוחרים ״שמירת סיסמה״"); }, 600);
  });
  const sendSelf = navigator.share
    ? h("button", { class: "row action", onclick: async () => {
      try {
        await navigator.share({ title: "הקוד האישי של נודניק", text: `הקוד האישי של נודניק (לשמור, לא לשתף):\n${key}` });
        markKeySaved();
      } catch { /* cancelled */ }
    } }, "שליחה לעצמי (פתקים, מייל…)")
    : null;
  d.replaceChildren(
    h("div", { class: "sheet-head" },
      h("div", { class: "sheet-grabber" }),
      h("div", { class: "sheet-bar" },
        h("button", { class: "circle-btn", "aria-label": "סגירה", onclick: () => { closeSheet(d); render(); } }, icon("xmark")),
        h("h2", { id: "key-title" }, "גיבוי הקוד האישי"),
        h("span", {}))),
    h("div", { class: "sheet-body" },
      h("div", { class: "center-card", style: { paddingBlockStart: "8px" } },
        h("span", { class: "row-icon key-glyph", style: { background: "var(--c-yellow)" } }, icon("key")),
        h("p", { style: { color: "var(--label-2)", margin: "12px 0 18px" } },
          "אין לנודניק סיסמה או מייל: הקוד האישי הוא החשבון. אם מוחקים את האפליקציה או מחליפים אייפון, איתו מחזירים את כל התזכורות.")),
      h("section", { class: "section" }, form, frame,
        h("p", { class: "list-footer" },
          "האייפון ישאל אם לשמור את הסיסמה. במכשיר חדש, מקישים על שדה הקוד במסך החיבור ובוחרים את הסיסמה של נודניק.")),
      h("section", { class: "section" },
        h("div", { class: "list" },
          sendSelf,
          h("button", { class: "row action", onclick: () => copyText(key).then(() => { markKeySaved(); toast("הקוד הועתק"); }) }, "העתקת הקוד"))),
      keySaved() ? h("p", { class: "list-footer", style: { textAlign: "center" } }, "✓ הקוד גובה מהמכשיר הזה") : null));
  openSheet(d);
}

// ============================================================ Claude tokens used
// Every call to Claude is counted on the server with its list price (GET /usage).
// Settings shows this month's tokens; the sheet has today, the month, everything,
// what they went on, and the whole app (a partner's account and prompt tests too).
const numFmt = new Intl.NumberFormat("he-IL");
const monthFmt = new Intl.DateTimeFormat("he-IL", { month: "long" });
const sinceFmt = new Intl.DateTimeFormat("he-IL", { day: "numeric", month: "long" });
/** 48,210 · 1.2 מיליון */
const tokensText = (n) => (n >= 1e6 ? `${(n / 1e6).toLocaleString("he-IL", { maximumFractionDigits: 1 })} מיליון` : numFmt.format(Math.round(n)));
/** Small amounts read better in cents: "0.4 סנט", "45 סנט", "$1.25". */
function moneyText(usd) {
  if (!usd) return "0 סנט";
  const cents = usd * 100;
  if (cents < 0.1) return "פחות מעשירית סנט";
  if (cents < 10) return `${cents.toLocaleString("he-IL", { maximumFractionDigits: 1 })} סנט`;
  if (cents < 100) return `${Math.round(cents)} סנט`;
  return `‎$${usd.toFixed(2)}`;
}
const tallyTokens = (t) => (t ? t.input + t.output : 0);
/** A list price: "$0.10", "$2". */
const perMillion = (usd) => `\u200e$${usd < 1 ? usd.toFixed(2) : usd.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
const USAGE_KINDS = {
  note: { label: "קריאת פתקים", icon: "pencil", color: "var(--c-blue)", count: (n) => (n === 1 ? "פתק אחד" : `${numFmt.format(n)} פתקים`) },
  chat: { label: "משימות מתוך שיחות", icon: "people", color: "var(--c-green)", count: (n) => (n === 1 ? "שיחה אחת" : `${numFmt.format(n)} שיחות`) },
  command: { label: "״סיימתי עם…״ ו״להזיז את…״", icon: "check", color: "var(--c-teal)", count: (n) => (n === 1 ? "פעם אחת" : `${numFmt.format(n)} פעמים`) },
  organize: { label: "סידור המגירות", icon: "folder", color: "var(--c-orange)", count: (n) => (n === 1 ? "פעם אחת" : `${numFmt.format(n)} פעמים`) },
  heads_up: {
    label: "תזכורת מוקדמת", icon: "sparkles", color: "linear-gradient(135deg,#8B7CFF,#5A45E6)",
    count: (n) => (n === 1 ? "בדיקה יומית אחת" : `${numFmt.format(n)} בדיקות יומיות`),
  },
  progress: { label: "״מה התקדם?״", icon: "send", color: "var(--c-purple)", count: (n) => (n === 1 ? "עדכון אחד" : `${numFmt.format(n)} עדכונים`) },
  steps: { label: "פירוק לצעדים", icon: "list", color: "var(--c-red)", count: (n) => (n === 1 ? "פתק אחד" : `${numFmt.format(n)} פתקים`) },
  ask: { label: "שאלות לנודניק", icon: "search", color: "var(--c-indigo)", count: (n) => (n === 1 ? "שאלה אחת" : `${numFmt.format(n)} שאלות`) },
  check: { label: "בדיקות של ההוראות", icon: "gear", color: "var(--c-gray)", count: (n) => (n === 1 ? "בדיקה אחת" : `${numFmt.format(n)} בדיקות`) },
};

let usageAt = 0;
let usageBusy = false;
async function loadUsage(force = false) {
  if (isDemo || usageBusy || (!force && Date.now() - usageAt < 30_000)) return;
  usageBusy = true;
  try {
    S.usage = await api.usage();
  } catch { /* keep the last numbers */ } finally {
    usageBusy = false;
    usageAt = Date.now(); // also after a failure, so Settings doesn't ask again on every render
  }
  if ($("#sheet-usage").open) renderUsageSheet();
  else if (currentViewKey() === "settings" && !document.querySelector("dialog.sheet[open]") && !isEditing()) render();
}

function usageRow() {
  loadUsage();
  const u = S.usage;
  return h("button", { class: "row", onclick: openUsageSheet }, settingIcon("chart", "var(--c-teal)"),
    h("span", { class: "row-title" }, "טוקנים החודש"),
    h("span", { class: "row-value" }, u ? tokensText(tallyTokens(u.month)) : "…"),
    h("span", { class: "row-chevron" }, icon("chevron")));
}

function openUsageSheet() {
  renderUsageSheet();
  openSheet($("#sheet-usage"));
  loadUsage(true);
}
function closeUsageSheet() {
  closeSheet($("#sheet-usage"));
  render();
}

/** A row with a title (and an optional second line) and tokens over cost on the other side. */
function usageLine(title, t, { sub = null, iconEl = null } = {}) {
  return h("div", { class: "row" }, iconEl,
    h("span", { class: "row-title usage-title" }, h("span", {}, title), sub ? h("small", {}, sub) : null),
    h("span", { class: "usage-val" }, h("b", {}, tokensText(tallyTokens(t))), h("small", {}, moneyText(t?.cost))));
}

function renderUsageSheet() {
  const d = $("#sheet-usage");
  const u = S.usage;
  const month = monthFmt.format(new Date());
  const head = h("div", { class: "sheet-head" },
    h("div", { class: "sheet-grabber" }),
    h("div", { class: "sheet-bar" },
      h("button", { class: "circle-btn", "aria-label": "סגירה", onclick: closeUsageSheet }, icon("xmark")),
      h("h2", { id: "usage-title" }, "טוקנים של Claude"),
      h("span", {})));
  if (!u) {
    fillSheet(d, "loading", head, h("div", { class: "sheet-body" }, h("p", { class: "ai-note" }, "סופר…")));
    return;
  }
  const body = [
    h("div", { class: "usage-note" },
      h("div", { class: "usage-num hand", dir: "ltr" }, tokensText(tallyTokens(u.month))),
      h("div", { class: "usage-cap hand" }, `טוקנים ב${month}`),
      h("div", { class: "usage-cost" }, u.month.calls ? `בערך ${moneyText(u.month.cost)}` : "עוד לא נספר כלום")),
    h("section", { class: "section" },
      h("h3", { class: "list-header" }, "החשבון שלי"),
      h("div", { class: "list" },
        usageLine("היום", u.today),
        usageLine(`ב${month}`, u.month),
        usageLine(u.since ? `מאז ${sinceFmt.format(new Date(u.since))}` : "מההתחלה", u.total))),
  ];
  if (u.kinds?.length) {
    body.push(h("section", { class: "section" },
      h("h3", { class: "list-header" }, `על מה זה הלך ב${month}`),
      h("div", { class: "list" },
        u.kinds.map((k) => {
          const info = USAGE_KINDS[k.kind] || { label: k.kind, icon: "sparkles", color: "var(--c-gray)", count: (n) => `${n}` };
          return usageLine(info.label, k, { sub: info.count(k.calls), iconEl: settingIcon(info.icon, info.color) });
        }))));
    body.push(h("section", { class: "section" },
      h("div", { class: "list" },
        h("div", { class: "row" }, h("span", { class: "row-title" }, "Claude קרא"), h("span", { class: "row-value" }, tokensText(u.month.input))),
        h("div", { class: "row" }, h("span", { class: "row-title" }, "Claude כתב, כולל חשיבה"), h("span", { class: "row-value" }, tokensText(u.month.output)))),
      h("p", { class: "list-footer" }, `ב${month}. כל טוקן ש־Claude כותב עולה פי 5 מטוקן שהוא קורא.`)));
  }
  const app = u.app;
  if (app && app.total.calls > u.total.calls) {
    const who = [S.partner ? `החשבון של ${partnerName()}` : "חשבונות נוספים", app.tests.calls ? "בדיקות של ההוראות ל־Claude" : null]
      .filter(Boolean).join(" ו");
    body.push(h("section", { class: "section" },
      h("h3", { class: "list-header" }, "כל נודניק"),
      h("div", { class: "list" },
        usageLine(`ב${month}`, app.month),
        usageLine(app.since ? `מאז ${sinceFmt.format(new Date(app.since))}` : "מההתחלה", app.total)),
      h("p", { class: "list-footer" }, `כולל ${who}. הכל יוצא מאותו מפתח API.`)));
  }
  const price = u.price
    ? `המחיר משוער, לפי המחירון של ${prettyModel(u.model)}: ${perMillion(u.price.input)} למיליון טוקנים ש־Claude קורא ו־${perMillion(u.price.output)} למיליון שהוא כותב. `
    : "";
  body.push(h("p", { class: "list-footer usage-foot" },
    price,
    app?.since || u.since
      ? `הספירה התחילה ב־${sinceFmt.format(new Date(app?.since || u.since))}, ומה שהיה לפני כן לא נספר. `
      : "כל פתק ש־Claude קורא מעכשיו ייספר כאן. ",
    "את החיוב המדויק רואים ב־Claude Console, יחד עם אפליקציות אחרות שמשתמשות באותו מפתח."));
  fillSheet(d, "usage", head, h("div", { class: "sheet-body" }, ...body));
}

// ============================================================ נודניק לשניים (the partner sheet)
// One account invites the other with an 8-character code, shown once. The other
// phone types it in: with no account yet, that makes one (even while new accounts
// are closed). After that, reminders can be handed over from "של מי".
let P = null; // { code, busy, myName, partnerName, joinCode }
const INVITE_STORE = "nudnik.invite";
const dayMonthLong = new Intl.DateTimeFormat("he-IL", { day: "numeric", month: "numeric" });

/** What was typed or pasted (a code in any case, with spaces or a dash, or the whole link) -> "K7MPQ3XD". */
function normInvite(v) {
  const m = /[?&]invite=([^&#\s]+)/.exec(v || "");
  return String(m ? m[1] : v || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}
const showInvite = (c) => (c.length === 8 ? `${c.slice(0, 4)}-${c.slice(4)}` : c);
function inviteLink(code) {
  const u = new URL(location.href);
  u.search = `?invite=${normInvite(code)}`;
  u.hash = "";
  return u.href;
}
function inviteText(code) {
  return [
    "הזמנה לנודניק לשניים 💞",
    "ככה נוכל להעביר משימות בינינו, והנודניק יציק עד שזה נעשה.",
    "",
    `באייפון: פותחים את הקישור בספארי, כפתור השיתוף ← ״הוספה למסך הבית״, פותחים את נודניק ממסך הבית ומקלידים את הקוד ${code}`,
    "",
    inviteLink(code),
  ].join("\n");
}
function forgetPendingInvite() {
  S.pendingInvite = null;
  try { localStorage.removeItem(INVITE_STORE); } catch { /* ignore */ }
}

function openPartnerSheet({ joinCode = null } = {}) {
  P = {
    code: null, busy: false, myName: S.me?.name || "", partnerName: S.invite?.name || "",
    joinCode: showInvite(joinCode || S.pendingInvite || ""),
  };
  renderPartnerSheet();
  openSheet($("#sheet-partner"));
}
function closePartnerSheet() {
  closeSheet($("#sheet-partner"));
  P = null;
  forgetPendingInvite(); // an invitation link opens this sheet once, not on every launch
}

async function makeInvite() {
  const name = P.myName.trim();
  if (!name) { toast("קודם השם שלך, כמו שבן או בת הזוג יראו אותו"); $("#pair-my-name")?.focus(); return; }
  P.busy = true;
  renderPartnerSheet();
  try {
    const res = await api.invitePartner(name, P.partnerName.trim() || null);
    P.code = res.code;
    S.invite = res.invite;
    S.me = res.me || { name };
    saveCache();
  } catch (e) { toast(errorText(e)); }
  P.busy = false;
  renderPartnerSheet();
  render();
}

async function cancelInvite() {
  P.busy = true;
  renderPartnerSheet();
  try {
    await api.cancelInvite();
    S.invite = null;
    P.code = null;
    saveCache();
    toast("ההזמנה בוטלה. הקוד כבר לא עובד.");
  } catch (e) { toast(errorText(e)); }
  P.busy = false;
  renderPartnerSheet();
  render();
}

async function sendInvite(code) {
  const text = inviteText(code);
  try {
    if (navigator.share) { await navigator.share({ text }); return; }
  } catch (e) {
    if (e?.name === "AbortError") return;
  }
  await copyText(text);
  toast("ההזמנה הועתקה. אפשר להדביק בוואטסאפ");
}

/** Accept an invitation on this phone. Without an account, this is what makes one. */
async function joinWithInvite(rawCode, name, { fresh = false } = {}) {
  const code = normInvite(rawCode);
  if (code.length !== 8) { toast("הקוד הוא 8 אותיות ומספרים, כמו K7MP-Q3XD"); return false; }
  const key = fresh ? getKey() || newKey() : undefined;
  try {
    const res = await api.joinPartner(code, (name || "").trim() || null, S.tz, key);
    forgetPendingInvite();
    if (fresh) {
      setKey(key);
      localStorage.removeItem(CACHE);
      location.replace(location.pathname);
      return true;
    }
    S.partner = { name: res.partner?.name || null, since: new Date().toISOString() };
    S.me = res.me || S.me;
    S.invite = null;
    saveCache();
    await refresh();
    toast(`💞 נודניק לשניים עם ${partnerName()}`);
    return true;
  } catch (e) {
    toast(errorText(e));
    return false;
  }
}

async function unlinkPartner() {
  P.busy = true;
  renderPartnerSheet();
  try {
    const name = partnerName();
    await api.unlinkPartner();
    S.partner = null;
    saveCache();
    await refresh();
    toast(`החיבור עם ${name} נותק. כל משימה חזרה למי שכתב אותה.`);
  } catch (e) { toast(errorText(e)); }
  if (P) { P.busy = false; renderPartnerSheet(); }
  render();
}

let nameTimer = 0;
function saveMyName(value) {
  clearTimeout(nameTimer);
  nameTimer = setTimeout(async () => {
    const name = value.trim();
    if (!name || name === S.me?.name) return;
    try {
      const res = await api.saveName(name);
      S.me = { name: res.name ?? name };
      saveCache();
    } catch (e) { toast(errorText(e)); }
  }, 600);
}

/** Two little notes with the two names, and a heart between them. */
function pairHero(mine, theirs) {
  return h("div", { class: "pair-hero", "aria-hidden": "true" },
    h("span", { class: "pair-note tone-yellow hand" }, mine || "אני"),
    h("span", { class: "pair-heart" }, icon("heart")),
    h("span", { class: `pair-note tone-pink hand ${theirs ? "" : "empty"}` }, theirs || "?"));
}

function codeInput(value, onInput) {
  const el = h("input", {
    class: "row-input mono invite-input", value, placeholder: "XXXX-XXXX", "aria-label": "קוד ההזמנה",
    autocomplete: "off", autocapitalize: "characters", spellcheck: false, dir: "ltr", maxLength: 80,
  });
  el.addEventListener("input", () => onInput(el.value));
  return el;
}
function nameInput(id, value, placeholder, onInput) {
  const el = h("input", { class: "row-input", id, value, placeholder, maxLength: 30, autocomplete: "off", "aria-label": placeholder });
  el.addEventListener("input", () => onInput(el.value));
  return el;
}

function renderPartnerSheet() {
  const d = $("#sheet-partner");
  if (!P) return;
  const b = (t) => h("b", {}, t);
  const step = (n, ...content) => h("li", { class: "install-step share-step" },
    h("span", { class: "install-num" }, String(n)), h("div", { class: "share-step-text" }, ...content));
  const body = [];

  if (S.partner) {
    const name = partnerName();
    const since = S.partner.since ? ` מ־${dayMonthLong.format(new Date(S.partner.since))}` : "";
    body.push(pairHero(S.me?.name, name),
      h("p", { class: "share-intro center" }, `נודניק לשניים עם ${name}${since}.`),
      h("section", { class: "section" },
        h("h3", { class: "list-header" }, "איך זה עובד"),
        h("ol", { class: "install-steps" },
          step(1, "בפתק, ב", b("של מי"), ", בוחרים ", b(name), " או ", b("שנינו"), `. אפשר גם לכתוב או להגיד לסירי ״תזכיר ${toP(name)} לקנות חלב״.`),
          step(2, `הנודניק מציק בטלפון של ${name} עד שמסמנים בוצע. כשזה בוצע, מגיעה אליך התראה.`),
          step(3, `משימה שמגיעה ${fromP(name)} אפשר לסמן בוצע, לדחות או להחזיר.`),
          step(4, `בשיחה מוואטסאפ עם ${name}, Claude מחלק את המשימות לפי מי שהתחייב.`),
          step(5, "הכל נמצא במגירה ", b(`💞 עם ${name}`), "."))),
      h("section", { class: "section" },
        h("div", { class: "list" },
          h("label", { class: "row" }, h("span", { class: "row-title nowrap" }, "השם שלי"),
            nameInput("pair-my-name", S.me?.name || "", "השם שלך", (v) => saveMyName(v)))),
        h("p", { class: "list-footer" }, `ככה ${name} רואה את השם שלך בהתראות.`)),
      h("section", { class: "section" },
        h("div", { class: "list" },
          h("button", {
            class: "row action destructive", disabled: P.busy,
            onclick: (e) => openMenu(e.currentTarget, [{ label: `לנתק את החיבור עם ${name}`, destructive: true, run: unlinkPartner }]),
          }, "ניתוק")),
        h("p", { class: "list-footer" }, "בניתוק כל משימה חוזרת למי שכתב אותה, וכל אחד ממשיך עם החשבון שלו.")));
  } else {
    body.push(pairHero(P.myName.trim() || S.me?.name, P.partnerName.trim() || S.invite?.name));
    if (P.code) {
      body.push(
        h("section", { class: "section" },
          h("h3", { class: "list-header" }, "ההזמנה מוכנה"),
          h("div", { class: "invite-card" },
            h("div", { class: "invite-code mono", dir: "ltr" }, P.code),
            h("div", { class: "invite-actions" },
              h("button", { class: "btn btn-prominent", onclick: () => sendInvite(P.code) }, icon("share"), "שליחה"),
              h("button", { class: "btn btn-tinted", onclick: () => copyText(P.code).then(() => toast("הקוד הועתק")) }, "העתקת הקוד"))),
          h("p", { class: "list-footer" }, `הקוד מוצג רק עכשיו, ועובד פעם אחת עד ${dayMonthLong.format(new Date(S.invite?.expires_at || Date.now() + 7 * 864e5))}. מי שמחזיק בו יכול להתחבר, אז שולחים רק לבן או לבת הזוג.`)),
        h("section", { class: "section" },
          h("h3", { class: "list-header" }, "בטלפון השני"),
          h("ol", { class: "install-steps" },
            step(1, "פותחים את הקישור מההזמנה באייפון, ב", b("ספארי"), "."),
            step(2, "כפתור השיתוף ", h("span", { class: "install-glyph" }, icon("share")), " ← ", b("הוספה למסך הבית"), "."),
            step(3, "פותחים את נודניק ממסך הבית, מקלידים את הקוד ומפעילים התראות."))));
    } else if (S.invite) {
      body.push(
        h("p", { class: "share-intro center" }, "ההזמנה נשלחה ומחכה. ברגע שהקוד יוקלד בטלפון השני, תגיע אליך התראה."),
        h("section", { class: "section" },
          h("div", { class: "list" },
            h("div", { class: "row" }, settingIcon("clock", "var(--c-orange)"),
              h("span", { class: "row-title" }, S.invite.name ? `הזמנה ${toP(S.invite.name)}` : "הזמנה פתוחה"),
              h("span", { class: "row-value" }, `עד ${dayMonthLong.format(new Date(S.invite.expires_at))}`)),
            h("button", { class: "row action", disabled: P.busy, onclick: makeInvite }, "הזמנה חדשה (עם קוד חדש)"),
            h("button", { class: "row action destructive", disabled: P.busy, onclick: cancelInvite }, "ביטול ההזמנה")),
          h("p", { class: "list-footer" }, "את הקוד רואים רק כשיוצרים אותו. אם הוא אבד, יוצרים הזמנה חדשה והקודמת מפסיקה לעבוד.")));
    } else {
      body.push(
        h("p", { class: "share-intro center" },
          "מעבירים משימה לבן או לבת הזוג, והנודניק מציק בטלפון שלהם עד שזה נעשה. כשזה בוצע, מגיעה אליך התראה. כל חשבון נשאר נפרד: משותף רק מה שמעבירים או מסמנים ״ביחד״."),
        h("section", { class: "section" },
          h("h3", { class: "list-header" }, "להזמין"),
          h("div", { class: "list" },
            h("label", { class: "row" }, h("span", { class: "row-title nowrap" }, "השם שלי"),
              nameInput("pair-my-name", P.myName, "כמו שיופיע בהתראות", (v) => { P.myName = v; syncHero(); })),
            h("label", { class: "row" }, h("span", { class: "row-title nowrap" }, "בן או בת הזוג"),
              nameInput("pair-partner-name", P.partnerName, "השם (לא חובה)", (v) => { P.partnerName = v; syncHero(); }))),
          h("button", { class: "btn btn-prominent btn-large btn-block pair-cta", disabled: P.busy, onclick: makeInvite },
            P.busy ? h("span", { class: "spinner" }) : icon("heart"), "יצירת הזמנה"),
          h("p", { class: "list-footer" }, "ההזמנה היא קוד של 8 תווים, טובה לשבוע ולפעם אחת. שולחים אותה בוואטסאפ, ובצד השני מקלידים אותה בנודניק.")));
    }
    if (!P.code) {
      const join = h("button", { class: "btn btn-tinted btn-small", disabled: P.busy }, "חיבור");
      join.addEventListener("click", async () => {
        P.busy = true;
        join.disabled = true;
        const ok = await joinWithInvite(P.joinCode, S.me?.name || P.myName);
        if (P) { P.busy = false; ok ? renderPartnerSheet() : (join.disabled = false); }
        render();
      });
      body.push(h("section", { class: "section" },
        h("h3", { class: "list-header" }, "קיבלתי הזמנה"),
        h("div", { class: "list" },
          h("div", { class: "row" }, codeInput(P.joinCode, (v) => { P.joinCode = v; }), join)),
        h("p", { class: "list-footer" }, "מקלידים כאן את הקוד שהגיע. החשבון הזה מתחבר, והתזכורות שבו נשארות.")));
    }
  }

  d.replaceChildren(
    h("div", { class: "sheet-head" },
      h("div", { class: "sheet-grabber" }),
      h("div", { class: "sheet-bar" },
        h("button", { class: "circle-btn", "aria-label": "סגירה", onclick: closePartnerSheet }, icon("xmark")),
        h("h2", { id: "partner-title" }, "נודניק לשניים"),
        h("span", {}))),
    h("div", { class: "sheet-body" }, ...body));
}
/** The names on the two notes follow what is typed, without re-rendering the inputs. */
function syncHero() {
  const notes = $("#sheet-partner .pair-hero")?.querySelectorAll(".pair-note");
  if (!notes) return;
  notes[0].textContent = P.myName.trim() || "אני";
  notes[1].textContent = P.partnerName.trim() || "?";
  notes[1].classList.toggle("empty", !P.partnerName.trim());
}

// ============================================================ deep links from notifications
function handleDeepLink(href = location.href) {
  const u = new URL(href, location.href);
  // A notification tapped while a note is open in the app: that note keeps its edits.
  if (D && ["r", "plan", "wrap", "week", "shared"].some((k) => u.searchParams.has(k))) saveDetail({ quiet: true });
  if (u.searchParams.get("shared")) {
    history.replaceState(null, "", location.pathname);
    navigate(() => { S.tab = "cats"; S.catId = "partner"; });
    return;
  }
  if (u.searchParams.has("week")) {
    history.replaceState(null, "", location.pathname);
    if (S.weekly?.data) openWeek(S.weekly.data);
    else showWeekNow();
    return;
  }
  const mode = u.searchParams.has("plan") ? "plan" : u.searchParams.has("wrap") ? "wrap" : null;
  if (mode) {
    history.replaceState(null, "", location.pathname);
    openTriage(mode);
    return;
  }
  const id = u.searchParams.get("r");
  if (!id) return;
  const action = u.searchParams.get("action");
  history.replaceState(null, "", location.pathname);
  if (action === "done") setDone(id, true);
  else if (action === "snooze") snooze(id, { snooze_min: 10 }, "בעוד 10 דקות");
  else if (u.searchParams.has("stuck")) openStuck(id); // put off again and again: "לוותר, לפרק או לקבוע שעה אמיתית?"
  else if (u.searchParams.has("update")) openProgress(id); // a reminder's notification: "מה התקדם?"
  else openDetail(id);
}

// ============================================================ boot
async function refresh() {
  try {
    const st = await api.state();
    S.categories = st.categories;
    // What still waits to be sent stays as the app showed it.
    S.reminders = outbox.ops.reduce((list, op) => applyOp(list, op), st.reminders);
    // not while a change is being saved, or waits for the connection
    if (!settingsPending() && !outbox.ops.some((op) => op.kind === "settings")) S.settings = withDefaults(st.settings);
    S.share = st.share ?? null;
    S.me = st.me || S.me;
    S.partner = st.partner ?? null;
    S.invite = st.invite ?? null;
    S.placeEvent = st.place_event ?? null;
    S.daily = Array.isArray(st.daily) ? st.daily : [];
    S.dayPlan = st.day_plan ?? null;
    S.weekly = st.weekly?.data ? st.weekly : null;
    S.intake = st.intake ?? null;
    S.loaded = true;
    saveCache();
    if (!document.querySelector("dialog.sheet[open]") && !isEditing()) render();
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
    if (!key && S.pendingInvite) {
      // An invited phone: its account comes from the invitation, on the join screen.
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
    if (isOffline(e)) toast("אין חיבור. אפשר להמשיך כרגיל, והכל יישלח כשהחיבור יחזור");
    return Boolean(getKey());
  }
}

/** An invitation link (?invite=K7MPQ3XD): keep the code for the join screen and clean the address. */
function readInviteParam() {
  const u = new URL(location.href);
  const code = normInvite(u.searchParams.get("invite") || "");
  if (code.length === 8) {
    S.pendingInvite = code;
    try { localStorage.setItem(INVITE_STORE, code); } catch { /* ignore */ }
  } else {
    try { S.pendingInvite = localStorage.getItem(INVITE_STORE) || null; } catch { /* ignore */ }
  }
  if (u.searchParams.has("invite")) {
    u.searchParams.delete("invite");
    history.replaceState(null, "", u.pathname + u.search + u.hash);
  }
}

function hydrateIcons(root = document) {
  for (const el of root.querySelectorAll("[data-icon]")) el.replaceWith(icon(el.dataset.icon));
}

// ============================================================ app updates
// iPhone keeps a Home Screen app in memory for days, so a new version on the site
// (and its new service worker, which takes over at once) does not reach a running
// app by itself. When the service worker changes under a running page, the page
// reloads at a calm moment: nothing open, nothing being typed. A tapped notification
// checks first and opens its screen in the new version.
const SW = navigator.serviceWorker;
const hadWorker = Boolean(SW?.controller); // a first install is not an update
let stale = false, opening = false, leaving = false;

function leaveFor(url = location.href) {
  if (leaving) return;
  leaving = true;
  location.replace(url);
}
function reloadWhenCalm() {
  if (!stale || opening || leaving) return;
  if (document.querySelector("dialog.sheet[open]") || document.querySelector(".rrow-content.dragging") || isEditing()) return;
  whenSettled(() => { if (!document.querySelector("dialog.sheet[open]")) leaveFor(); });
}
const checkForUpdate = () => SW?.getRegistration().then((reg) => reg?.update()).catch(() => {});

/** Whether a newer app is taking over: checks now, and waits up to `ms` for it to take control. */
async function newerApp(ms = 3000) {
  if (stale) return true;
  if (!hadWorker) return false;
  try {
    const reg = await SW.getRegistration();
    if (!reg) return false;
    await reg.update();
    if (!reg.installing && !reg.waiting) return stale;
  } catch { return false; }
  return await new Promise((done) => {
    const t = setTimeout(() => done(stale), ms);
    SW.addEventListener("controllerchange", () => { clearTimeout(t); done(true); }, { once: true });
  });
}

/** A tapped notification: its screen, in the newest version of the app. */
async function openFromNotification(url) {
  opening = true;
  try {
    const [newer] = await Promise.all([newerApp(), refresh().catch(() => {})]);
    if (newer) {
      if (D) await saveDetail({ quiet: true }); // a note open with edits keeps them
      leaveFor(url); // the fresh page opens the link itself
      return;
    }
    handleDeepLink(url);
  } finally {
    opening = false;
  }
}

async function boot() {
  hydrateIcons();
  $("#write-btn").addEventListener("click", () => openCompose({ focus: true }));
  $("#mic-btn").addEventListener("click", openComposeVoice);
  makeSheet($("#sheet-compose"), { onRequestClose: closeCompose });
  makeSheet($("#sheet-detail"), { onRequestClose: () => saveDetail() });
  makeSheet($("#sheet-progress"), { onRequestClose: closeProgress });
  makeSheet($("#sheet-stuck"), { onRequestClose: closeStuck });
  makeSheet($("#sheet-organize"), { onRequestClose: () => { O = null; closeSheet($("#sheet-organize")); } });
  makeSheet($("#sheet-category"));
  makeSheet($("#sheet-join"));
  makeSheet($("#sheet-share"), { onRequestClose: () => { closeSheet($("#sheet-share")); SH = null; } });
  makeSheet($("#sheet-intake"), { onRequestClose: () => { closeSheet($("#sheet-intake")); IN = null; } });
  makeSheet($("#sheet-partner"), { onRequestClose: closePartnerSheet });
  makeSheet($("#sheet-triage"), { onRequestClose: closeTriage });
  makeSheet($("#sheet-key"), { onRequestClose: () => { closeSheet($("#sheet-key")); render(); } });
  makeSheet($("#sheet-usage"), { onRequestClose: closeUsageSheet });
  makeSheet($("#sheet-search"), { onRequestClose: closeSearch });

  loadCache();
  readInviteParam();
  showView();
  theme()?.onChange(syncAppearance); // the clock switched it while Settings is open
  registerServiceWorker();
  SW?.addEventListener("message", (e) => { if (e.data?.type === "open") openFromNotification(e.data.url); });
  SW?.addEventListener("controllerchange", () => { if (hadWorker) { stale = true; reloadWhenCalm(); } });

  try { S.config = await api.config(); } catch { S.config = { ai: null, stt: false }; }
  if (!(await ensureSession())) return;
  showOffline();
  await flush(); // what waited since the last time the app was open goes first
  await refresh();
  S.push = isDemo ? "unsupported" : await pushStatus();
  render();
  if (S.config?.vapidPublicKey) {
    syncPush(api, S.config.vapidPublicKey).then(async () => { S.push = await pushStatus(); render(); });
  }
  handleDeepLink();
  if (S.pendingInvite && !isDemo) {
    if (S.partner) forgetPendingInvite();
    else openPartnerSheet({ joinCode: S.pendingInvite });
  }

  let ticks = 0;
  setInterval(() => {
    ticks++;
    if (document.visibilityState !== "visible") return;
    if (ticks % 4 === 0) { if (outbox.size) flush(); else refresh(); }
    else if (!document.querySelector("dialog.sheet[open]") && !document.querySelector(".rrow-content.dragging") && !isEditing()) render();
  }, 30_000);
  addEventListener("sheets-closed", () => {
    if (stale) { reloadWhenCalm(); return; }
    if (!document.querySelector("dialog.sheet[open]") && !isEditing()) render();
  });
  // The connection comes and goes: the banner says so, and what waits goes out when it's back.
  addEventListener("online", () => { showOffline(); render(); flush(); });
  addEventListener("offline", () => { showOffline(); render(); });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      if (outbox.size) flush(); else refresh();
      checkForUpdate(); // a new version takes over, and the page reloads when calm
    }
    reloadWhenCalm();
  });
}

boot();

// The demo (?demo) lets a test reach every screen and sheet (Playwright screenshots, see README).
if (isDemo) {
  window.nudnikDemo = {
    S, render, showView, navigate, openDetail, openProgress, openTriage, startOrganize, openCategoryEditor,
    openPartnerSheet, openShareSheet, openKeySheet, openJoinSheet, openUsageSheet, openCompose, openSearch, askNudnik,
    breakIntoSteps, planSteps, openStuck, openWeek, showWeekNow, openIntakeSheet, gmailScript, api,
  };
}
