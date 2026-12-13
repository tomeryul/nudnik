// Small UI toolkit: element builder, SF-Symbol-like icons, Hebrew date
// formatting, toast, pull-down menus and sheets with swipe-to-dismiss.

export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k === "style" && typeof v === "object") {
      for (const [prop, val] of Object.entries(v)) {
        if (val === null || val === undefined) continue;
        if (prop.startsWith("--")) el.style.setProperty(prop, val);
        else el.style[prop] = val;
      }
    }
    else if (k === "dataset") Object.assign(el.dataset, v);
    else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === "html") el.innerHTML = v;
    // A textarea ignores a value attribute: its text is set through the property.
    else if (k === "value" && el instanceof HTMLTextAreaElement) el.value = v;
    else if (k in el && typeof v !== "string") el[k] = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  append(el, children);
  return el;
}
function append(el, children) {
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

const S = (inner, opts = "") =>
  `<svg class="icon ${opts}" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">${inner}</svg>`;
const ICONS = {
  plus: S(`<path d="M12 5v14M5 12h14" stroke-width="2.6"/>`),
  xmark: S(`<path d="M6.5 6.5l11 11M17.5 6.5l-11 11" stroke-width="2.4"/>`),
  check: S(`<path d="M5 12.8l4.4 4.4L19 7.6" stroke-width="2.8"/>`),
  ellipsis: S(`<circle cx="5.5" cy="12" r="1.9" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.9" fill="currentColor" stroke="none"/><circle cx="18.5" cy="12" r="1.9" fill="currentColor" stroke="none"/>`),
  back: S(`<path d="M15 4.5L7.5 12l7.5 7.5" stroke-width="2.6"/>`),
  mic: S(`<rect x="8.6" y="2.6" width="6.8" height="12.2" rx="3.4" fill="currentColor" stroke="none"/><path d="M5.6 11.2a6.4 6.4 0 0 0 12.8 0M12 17.8v3.4" stroke-width="2"/>`),
  stop: S(`<rect x="6.5" y="6.5" width="11" height="11" rx="2.6" fill="currentColor" stroke="none"/>`),
  bell: S(`<path d="M12 2.6c-3.4 0-6.1 2.7-6.1 6.1v3.5l-1.6 3.2c-.4.8.2 1.7 1.1 1.7h13.2c.9 0 1.5-.9 1.1-1.7l-1.6-3.2V8.7c0-3.4-2.7-6.1-6.1-6.1z" fill="currentColor" stroke="none"/><path d="M9.6 19.2a2.4 2.4 0 0 0 4.8 0z" fill="currentColor" stroke="none"/>`),
  bellRing: S(`<path d="M12 3.6c-3 0-5.4 2.4-5.4 5.4v3.2l-1.4 2.9c-.4.7.2 1.5 1 1.5h11.6c.8 0 1.4-.8 1-1.5l-1.4-2.9V9c0-3-2.4-5.4-5.4-5.4z" fill="currentColor" stroke="none"/><path d="M10 18.6a2 2 0 0 0 4 0z" fill="currentColor" stroke="none"/><path d="M3.2 7.4c.5-1.7 1.5-3.1 2.8-4.1M20.8 7.4c-.5-1.7-1.5-3.1-2.8-4.1" stroke-width="1.8"/>`),
  sparkles: S(`<path d="M10.5 3.2l1.7 4.9 4.9 1.7-4.9 1.7-1.7 4.9-1.7-4.9-4.9-1.7 4.9-1.7z" fill="currentColor" stroke="none"/><path d="M18 13.5l.9 2.4 2.4.9-2.4.9-.9 2.4-.9-2.4-2.4-.9 2.4-.9z" fill="currentColor" stroke="none"/>`),
  clock: S(`<circle cx="12" cy="12" r="8.6" stroke-width="2"/><path d="M12 7.4V12l3 2" stroke-width="2"/>`),
  trash: S(`<path d="M4.5 6.5h15M9.5 6.5V4.6c0-.6.4-1 1-1h3c.6 0 1 .4 1 1v1.9M6.4 6.5l.9 12.4c.1 1 .9 1.6 1.8 1.6h5.8c1 0 1.7-.7 1.8-1.6l.9-12.4" stroke-width="2"/>`),
  list: S(`<circle cx="5" cy="6.5" r="1.9" fill="currentColor" stroke="none"/><circle cx="5" cy="12" r="1.9" fill="currentColor" stroke="none"/><circle cx="5" cy="17.5" r="1.9" fill="currentColor" stroke="none"/><rect x="9" y="5.3" width="11.5" height="2.4" rx="1.2" fill="currentColor" stroke="none"/><rect x="9" y="10.8" width="11.5" height="2.4" rx="1.2" fill="currentColor" stroke="none"/><rect x="9" y="16.3" width="11.5" height="2.4" rx="1.2" fill="currentColor" stroke="none"/>`, "flip-rtl"),
  grid: S(`<rect x="3.2" y="3.2" width="7.8" height="7.8" rx="2.2" fill="currentColor" stroke="none"/><rect x="13" y="3.2" width="7.8" height="7.8" rx="2.2" fill="currentColor" stroke="none"/><rect x="3.2" y="13" width="7.8" height="7.8" rx="2.2" fill="currentColor" stroke="none"/><rect x="13" y="13" width="7.8" height="7.8" rx="2.2" fill="currentColor" stroke="none"/>`),
  gear: S(`<path fill="currentColor" stroke="none" fill-rule="evenodd" d="M20.02 9.52L22.39 9.89L22.39 14.11L20.02 14.48L19.43 15.92L20.84 17.86L17.86 20.84L15.92 19.43L14.48 20.02L14.11 22.39L9.89 22.39L9.52 20.02L8.08 19.43L6.14 20.84L3.16 17.86L4.57 15.92L3.98 14.48L1.61 14.11L1.61 9.89L3.98 9.52L4.57 8.08L3.16 6.14L6.14 3.16L8.08 4.57L9.52 3.98L9.89 1.61L14.11 1.61L14.48 3.98L15.92 4.57L17.86 3.16L20.84 6.14L19.43 8.08ZM15.4 12a3.4 3.4 0 1 0-6.8 0a3.4 3.4 0 1 0 6.8 0z"/>`),
  pencil: S(`<path d="M15.5 4.5l4 4L9 19H5v-4z" stroke-width="2"/><path d="M13.5 6.5l4 4" stroke-width="2"/>`),
  eye: S(`<path d="M2.5 12s3.5-6.5 9.5-6.5S21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z" stroke-width="2"/><circle cx="12" cy="12" r="2.8" fill="currentColor" stroke="none"/>`),
  chevron: S(`<path d="M14.5 5.5L8 12l6.5 6.5" stroke-width="2.4"/>`),
  cloudOff: S(`<path d="M7.4 18.6h9.4a3.8 3.8 0 0 0 .9-7.5 5.5 5.5 0 0 0-10.5-1.3 4.4 4.4 0 0 0 .2 8.8z" stroke-width="2"/><path d="M4.5 4.5l15 15" stroke-width="2.2"/>`),
  search: S(`<circle cx="10.5" cy="10.5" r="6.3" stroke-width="2.3"/><path d="M15.3 15.3l4.7 4.7" stroke-width="2.5"/>`),
  copy: S(`<rect x="8.5" y="8.5" width="11" height="11" rx="2.5" stroke-width="2"/><path d="M15.5 8.5V6.6c0-1.2-.9-2.1-2.1-2.1H6.6c-1.2 0-2.1.9-2.1 2.1v6.8c0 1.2.9 2.1 2.1 2.1h1.9" stroke-width="2"/>`),
  link: S(`<path d="M10.2 13.8a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1.2 1.2M13.8 10.2a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1.2-1.2" stroke-width="2"/>`),
  moon: S(`<path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z" fill="currentColor" stroke="none"/>`),
  sun: S(`<circle cx="12" cy="12" r="4.2" fill="currentColor" stroke="none"/><path d="M12 2.5v2.2M12 19.3v2.2M2.5 12h2.2M19.3 12h2.2M5.3 5.3l1.6 1.6M17.1 17.1l1.6 1.6M5.3 18.7l1.6-1.6M17.1 6.9l1.6-1.6" stroke-width="2"/>`),
  contrast: S(`<circle cx="12" cy="12" r="8.4" stroke-width="2"/><path d="M12 3.6a8.4 8.4 0 0 1 0 16.8z" fill="currentColor" stroke="none"/>`),
  share: S(`<path d="M12 3.5v11M8 7.2l4-3.7 4 3.7" stroke-width="2"/><path d="M8.5 10.5H7a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-6a2 2 0 0 0-2-2h-1.5" stroke-width="2"/>`),
  send: S(`<path d="M21 3.6L2.9 10.7c-.7.3-.7 1.3 0 1.5l4.6 1.6 1.8 5.6c.2.7 1.1.9 1.6.3l2.6-2.7 4.6 3.4c.6.4 1.4.1 1.6-.6L22.4 4.9c.2-.9-.6-1.6-1.4-1.3z" fill="currentColor" stroke="none"/>`),
  repeat: S(`<path d="M17 3.5l3 3-3 3M4 11V9.5a3 3 0 0 1 3-3h13M7 20.5l-3-3 3-3M20 13v1.5a3 3 0 0 1-3 3H4" stroke-width="2"/>`),
  envelope: S(`<rect x="3" y="5.2" width="18" height="13.6" rx="3" stroke-width="2"/><path d="M4 7.2l8 6 8-6" stroke-width="2"/>`),
  star: S(`<path d="M12 3.2l2.6 5.6 6.1.7-4.5 4.2 1.2 6-5.4-3-5.4 3 1.2-6-4.5-4.2 6.1-.7z" fill="currentColor" stroke="none"/>`),
  calendar: S(`<rect x="3.6" y="5" width="16.8" height="15.4" rx="3.4" stroke-width="2"/><path d="M3.6 10h16.8M8 3v3.6M16 3v3.6" stroke-width="2"/>`),
  tray: S(`<path d="M3.5 13.5l2.6-7.4c.3-.9 1.1-1.5 2-1.5h7.8c.9 0 1.7.6 2 1.5l2.6 7.4v4.2c0 1.2-.9 2.1-2.1 2.1H5.6c-1.2 0-2.1-.9-2.1-2.1z" stroke-width="2"/><path d="M3.5 13.5h4.6l1.4 2.4h5l1.4-2.4h4.6" stroke-width="2"/>`),
  alert: S(`<path d="M12 4.5v9.5" stroke-width="3.2"/><circle cx="12" cy="19.2" r="1.9" fill="currentColor" stroke="none"/>`),
  waveform: S(`<path d="M4 10v4M8 6.5v11M12 4v16M16 7.5v9M20 10.5v3" stroke-width="2.2"/>`),
  folder: S(`<path d="M3.5 7.2c0-1.2.9-2.1 2.1-2.1h3.6c.6 0 1.1.3 1.5.7l1.3 1.5h6.4c1.2 0 2.1.9 2.1 2.1v8.4c0 1.2-.9 2.1-2.1 2.1H5.6c-1.2 0-2.1-.9-2.1-2.1z" stroke-width="2"/><path d="M3.5 10.2h17" stroke-width="2"/>`),
  heart: S(`<path d="M12 20.2s-7.6-4.6-7.6-10.2A4.3 4.3 0 0 1 12 7.4a4.3 4.3 0 0 1 7.6 2.6c0 5.6-7.6 10.2-7.6 10.2z" fill="currentColor" stroke="none"/>`),
  people: S(`<circle cx="9" cy="8" r="3.4" fill="currentColor" stroke="none"/><path d="M2.8 19.6c.5-3.6 3.1-5.8 6.2-5.8s5.7 2.2 6.2 5.8z" fill="currentColor" stroke="none"/><circle cx="16.6" cy="8.6" r="2.7" fill="currentColor" stroke="none" opacity=".55"/><path d="M16.4 13.2c2.7 0 4.6 2 5 5.2h-4.6c-.3-2-1.1-3.7-2.4-4.9.6-.2 1.3-.3 2-.3z" fill="currentColor" stroke="none" opacity=".55"/>`),
  handBack: S(`<path d="M9.5 5L4.5 10l5 5" stroke-width="2.2"/><path d="M4.8 10H14a5.5 5.5 0 0 1 0 11h-3" stroke-width="2.2"/>`, "flip-rtl"),
  pin: S(`<path d="M12 21s-6.4-5.9-6.4-11.1a6.4 6.4 0 0 1 12.8 0C18.4 15.1 12 21 12 21z" stroke-width="2"/><circle cx="12" cy="9.9" r="2.3" fill="currentColor" stroke="none"/>`),
  flame: S(`<path d="M12 21.2c-3.5 0-6-2.5-6-5.8 0-3.3 2.3-5 3.5-7.7.5 1.7 1.3 2.7 2.5 3.3.1-3.2 1.2-6 3.1-8 .4 3.3 3 5.5 3 9.8 0 4.7-2.7 8.4-6.1 8.4z" fill="currentColor" stroke="none"/>`),
  chart: S(`<path d="M5.5 19.5v-5M10 19.5V9.5M14.5 19.5v-7M19 19.5V5" stroke-width="2.8"/>`),
  key: S(`<circle cx="8" cy="15" r="4.2" stroke-width="2"/><path d="M11 12l8.5-8.5M16.5 6.5l2.5 2.5M14.5 8.5l2 2" stroke-width="2"/>`),
  // a hand-drawn tick, used for "done" on paper
  scribble: S(`<path d="M3.8 13.2c1.6.9 3 2.6 4.3 5.3C10.6 11.6 14.8 6.4 20.6 3.6" stroke-width="2.4" pathLength="1"/>`),
};
export function icon(name) {
  const t = document.createElement("template");
  t.innerHTML = ICONS[name] ?? "";
  return t.content.firstElementChild;
}

// ------------------------------------------------------------ dates (he-IL)
const timeFmt = new Intl.DateTimeFormat("he-IL", { hour: "2-digit", minute: "2-digit", hour12: false });
const weekdayFmt = new Intl.DateTimeFormat("he-IL", { weekday: "long" });
const dayMonthFmt = new Intl.DateTimeFormat("he-IL", { day: "numeric", month: "long" });
const fullDateFmt = new Intl.DateTimeFormat("he-IL", { weekday: "long", day: "numeric", month: "long" });

export const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
export function dayDiff(date, now = new Date()) {
  return Math.round((startOfDay(date) - startOfDay(now)) / 864e5);
}
export function formatTime(d) { return timeFmt.format(d); }
export function formatToday() { return fullDateFmt.format(new Date()); }

export function formatDue(iso, now = new Date()) {
  if (!iso) return "";
  const d = new Date(iso);
  const diff = dayDiff(d, now);
  const t = timeFmt.format(d);
  if (diff === 0) return `היום ${t}`;
  if (diff === 1) return `מחר ${t}`;
  if (diff === -1) return `אתמול ${t}`;
  if (diff > 1 && diff < 7) return `${weekdayFmt.format(d)} ${t}`;
  return `${dayMonthFmt.format(d)} ${t}`;
}

export function formatAgo(iso, now = new Date()) {
  const mins = Math.round((now - new Date(iso)) / 60000);
  if (mins < 1) return "עכשיו";
  if (mins < 60) return mins === 1 ? "דקה" : `${mins} דק׳`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return hours === 1 ? "שעה" : hours === 2 ? "שעתיים" : `${hours} שעות`;
  const days = Math.round(hours / 24);
  return days === 1 ? "יום" : days === 2 ? "יומיים" : `${days} ימים`;
}

export function nagLabel(min) {
  if (min === 0) return "פעם אחת";
  if (min < 60) return `כל ${min} דק׳`;
  if (min === 60) return "כל שעה";
  if (min === 120) return "כל שעתיים";
  return `כל ${min / 60} שעות`;
}
export const NAG_CHOICES = [5, 10, 15, 30, 60, 120, 0];
/**
 * How often a reminder nags again by its priority (the server's PRIORITY_NAG), when
 * Settings → להציק שוב is "לפי העדיפות": important every 10 minutes, everyday every
 * hour, a nice-to-have every two hours.
 */
export const PRIORITY_NAG = { high: 10, normal: 60, low: 120 };
export const PRIORITY_LABEL = { high: "עדיפות גבוהה", normal: "עדיפות רגילה", low: "עדיפות נמוכה" };

const pad = (n) => String(n).padStart(2, "0");
/** Date -> "YYYY-MM-DDTHH:mm" in the device's local time (for datetime-local inputs). */
export function toLocalInput(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
export function nowLocal() { return toLocalInput(new Date()); }

/** Sensible "quick time" presets for snoozing / adding a time. */
export function presetTime(kind, now = new Date()) {
  const d = new Date(now);
  if (kind === "evening") {
    d.setHours(19, 0, 0, 0);
    if (d <= now) d.setDate(d.getDate() + 1);
  } else if (kind === "tomorrow") {
    d.setDate(d.getDate() + 1);
    d.setHours(9, 0, 0, 0);
  } else if (kind === "hour") {
    d.setTime(now.getTime() + 60 * 60000);
    d.setSeconds(0, 0);
  }
  return d;
}

// ------------------------------------------------------------ toast
let toastTimer = 0;
let toastEl = null;
const toastNode = () => (toastEl ||= document.getElementById("toast"));
// A sheet redraws by replacing its children, which takes the toast along: it goes back in.
const toastKeeper = new MutationObserver(() => {
  const host = toastEl?.dataset.host && document.getElementById(toastEl.dataset.host);
  if (toastEl && !toastEl.isConnected && host?.open) host.append(toastEl);
});
export function toast(text, action) {
  const el = toastNode();
  // An open sheet is a modal dialog: everything outside it is hidden under it and can't be
  // tapped, so a toast shown over a sheet (with its "ביטול") lives inside that sheet.
  const host = [...document.querySelectorAll("dialog.sheet[open][id]")].pop() || document.body;
  if (el.parentElement !== host) host.append(el);
  toastKeeper.disconnect();
  if (host !== document.body) {
    el.dataset.host = host.id;
    toastKeeper.observe(host, { childList: true });
  } else delete el.dataset.host;
  el.classList.toggle("in-sheet", host !== document.body);
  el.replaceChildren(h("span", { class: "toast-text", role: "status" }, text));
  if (action) {
    el.append(h("button", {
      class: "btn btn-small",
      onclick: () => { hideToast(); action.run(); },
    }, action.label));
  }
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, action ? 6000 : 3200);
}
export function hideToast() {
  toastNode()?.classList.remove("show");
}

// ------------------------------------------------------------ pull-down menu
export function openMenu(anchor, items) {
  closeMenu();
  const scrim = h("div", { class: "menu-scrim", onclick: closeMenu });
  const menu = h("div", { class: "menu", role: "menu" },
    items.filter(Boolean).map((it) =>
      h("button", {
        role: "menuitem",
        class: it.destructive ? "destructive" : "",
        onclick: () => { closeMenu(); it.run(); },
      }, h("span", {}, it.label), it.icon ? icon(it.icon) : null)
    ));
  // An open sheet is a modal dialog in the top layer: a menu outside it would sit
  // underneath, unseen. So a menu opened from a sheet lives inside that sheet, and
  // since the sheet is transformed, its fixed position is measured from the sheet.
  const host = anchor.closest("dialog[open]") || document.body;
  const box = host === document.body
    ? { top: 0, left: 0, bottom: innerHeight }
    : host.getBoundingClientRect();
  host.append(scrim, menu);
  const r = anchor.getBoundingClientRect();
  const rtl = document.dir === "rtl";
  const w = menu.offsetWidth;
  const mh = menu.offsetHeight;
  let top = r.bottom + 6;
  const above = top + mh > box.bottom - 12 && r.top - 6 - mh > box.top + 12;
  if (above) top = r.top - 6 - mh;
  let x = rtl ? r.right - w : r.left;
  x = Math.max(12, Math.min(x, innerWidth - w - 12));
  menu.style.top = `${top - box.top}px`;
  menu.style.left = `${x - box.left}px`;
  menu.style.transformOrigin = `${r.left + r.width / 2 - x}px ${above ? "bottom" : "top"}`;
  // From the keyboard the first choice takes the focus; from a finger only the menu does,
  // so no focus ring is drawn around a choice nobody picked.
  if (performance.now() - lastKeyAt < 1000) menu.querySelector("button")?.focus({ preventScroll: true });
  else { menu.tabIndex = -1; menu.focus({ preventScroll: true }); }
}
let lastKeyAt = -Infinity;
addEventListener("keydown", () => { lastKeyAt = performance.now(); }, true);
export function closeMenu() {
  document.querySelectorAll(".menu, .menu-scrim").forEach((e) => e.remove());
}
addEventListener("keydown", (e) => { if (e.key === "Escape") closeMenu(); });

// ------------------------------------------------------------ action sheet
/**
 * The choices an action brings up, as on iPhone ("only this time, or all of them?"): from
 * the bottom, the action's own choices together (destructive ones in red), and "ביטול"
 * apart under them. Resolves with the `value` of the choice, or null: "ביטול", a tap
 * outside, Escape. A modal <dialog> of its own, so it comes up over an open sheet too.
 */
export function actionSheet({ title, message, actions, cancel = "ביטול" }) {
  return new Promise((resolve) => {
    document.querySelectorAll("dialog.action-sheet").forEach((d) => d.remove());
    closeMenu();
    const locked = document.documentElement.style.overflow === "hidden";
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      dialog.classList.add("closing");
      setTimeout(() => {
        dialog.close();
        dialog.remove();
        if (!locked && !document.querySelector("dialog[open]")) document.documentElement.style.overflow = "";
      }, matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 200);
      resolve(value);
    };
    const head = title || message
      ? h("div", { class: "as-head" },
        title ? h("p", { class: "as-title", id: "as-title" }, title) : null,
        message ? h("p", { class: "as-message", id: "as-message" }, message) : null)
      : null;
    const dialog = h("dialog", {
      class: "action-sheet", "aria-labelledby": title ? "as-title" : null, "aria-describedby": message ? "as-message" : null,
    },
    h("div", { class: "as-group" }, head,
      actions.map((a) => h("button", { class: `as-btn${a.destructive ? " destructive" : ""}`, onclick: () => finish(a.value) }, a.label))),
    h("div", { class: "as-group" }, h("button", { class: "as-btn as-cancel", onclick: () => finish(null) }, cancel)));
    dialog.addEventListener("cancel", (e) => { e.preventDefault(); finish(null); });
    dialog.addEventListener("click", (e) => { if (e.target === dialog) finish(null); });
    document.body.append(dialog);
    dialog.showModal();
    document.documentElement.style.overflow = "hidden";
    // Like a menu: from the keyboard the first choice has the focus; from a finger nothing is ringed.
    if (performance.now() - lastKeyAt < 1000) dialog.querySelector(".as-btn")?.focus({ preventScroll: true });
    else { dialog.tabIndex = -1; dialog.focus({ preventScroll: true }); }
  });
}

// ------------------------------------------------------------ sheets
/**
 * Make a <dialog class="sheet"> draggable by its head: it follows the finger,
 * and dismisses past ~25% travel or on a downward flick.
 */
export function makeSheet(dialog, { onRequestClose } = {}) {
  // The sheet's content is re-rendered often, so listen on the dialog and
  // start a drag only from whatever .sheet-head is inside it right now.
  let startY = 0, lastY = 0, lastT = 0, vel = 0, dragging = false;
  const requestClose = () => (onRequestClose ? onRequestClose() : closeSheet(dialog));

  dialog.addEventListener("pointerdown", (e) => {
    if (!e.target.closest(".sheet-head") || e.target.closest("button, input, select, textarea, a")) return;
    dragging = true; startY = lastY = e.clientY; lastT = performance.now(); vel = 0;
    dialog.classList.add("dragging");
    try { dialog.setPointerCapture(e.pointerId); } catch { /* ignore */ }
  });
  dialog.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    const now = performance.now();
    vel = (e.clientY - lastY) / Math.max(1, now - lastT);
    lastY = e.clientY; lastT = now;
    let dy = e.clientY - startY;
    if (dy < 0) dy = dy / 4; // rubber band upward
    dialog.style.transform = `translateY(${dy}px)`;
  });
  const end = () => {
    if (!dragging) return;
    dragging = false;
    dialog.classList.remove("dragging");
    const dy = lastY - startY;
    dialog.style.transform = "";
    if (dy > dialog.offsetHeight * 0.25 || (vel > 0.6 && dy > 24)) requestClose();
  };
  dialog.addEventListener("pointerup", end);
  dialog.addEventListener("pointercancel", end);
  // Once the content scrolls under the head, a hairline separates them (like the nav bar).
  // New content (a sheet draws itself again often) starts the check over.
  dialog.addEventListener("scroll", (e) => { if (e.target.classList?.contains("sheet-body")) markScrolled(dialog); }, true);
  new MutationObserver(() => markScrolled(dialog)).observe(dialog, { childList: true });
  dialog.addEventListener("cancel", (e) => { e.preventDefault(); requestClose(); });
  dialog.addEventListener("click", (e) => { if (e.target === dialog) requestClose(); });
}
// The page can't scroll under a sheet, so it should be where it was when the sheet
// closes. iPhone sometimes moves it anyway (back to the top), so it's put back.
let pageAt = null;
export function openSheet(dialog) {
  if (!document.querySelector("dialog.sheet[open]")) pageAt = { y: scrollY, view: document.querySelector(".view.active") };
  document.querySelectorAll("dialog.sheet[open]").forEach((d) => d !== dialog && d.close());
  if (!dialog.open) {
    dialog.showModal();
    // showModal() focuses the first button, the ✕, and a sheet opened from a
    // notification then shows it ringed. The sheet itself takes the focus instead.
    if (document.activeElement?.closest?.(".sheet-head")) {
      dialog.tabIndex = -1;
      dialog.focus({ preventScroll: true });
    }
  }
  document.documentElement.style.overflow = "hidden";
  markScrolled(dialog);
}
export function closeSheet(dialog) {
  if (dialog.open) dialog.close();
  if (document.querySelector("dialog.sheet[open]")) return;
  document.documentElement.style.overflow = "";
  if (pageAt && pageAt.view === document.querySelector(".view.active") && Math.abs(scrollY - pageAt.y) >= 1) {
    scrollTo(0, pageAt.y);
  }
  pageAt = null;
  // The page under the sheet wasn't redrawn while it was open (times, what's overdue).
  setTimeout(() => dispatchEvent(new Event("sheets-closed")), 0);
}

/**
 * Replaces a sheet's content. Re-rendering the same screen (same `key`, sheet still
 * open) keeps the list where it was scrolled to instead of jumping back to the top.
 */
export function fillSheet(dialog, key, ...children) {
  const same = dialog.open && dialog.dataset.screen === String(key);
  const top = same ? dialog.querySelector(".sheet-body")?.scrollTop || 0 : 0;
  dialog.dataset.screen = String(key);
  dialog.replaceChildren(...children);
  const body = top && dialog.querySelector(".sheet-body");
  if (body) body.scrollTop = top;
}
function markScrolled(dialog) {
  dialog.toggleAttribute("data-scrolled", (dialog.querySelector(".sheet-body")?.scrollTop || 0) > 2);
}

// ------------------------------------------------------------ native pickers
/** True while a text field has the keyboard or a native picker/menu is open: re-rendering then closes it. */
export function isEditing() {
  return Boolean(document.activeElement?.matches?.(
    "input:not([type=checkbox], [type=radio], [type=button], [type=submit]), textarea, select"));
}

let pressing = false;
for (const [type, down] of [["pointerdown", true], ["pointerup", false], ["pointercancel", false]]) {
  addEventListener(type, () => { pressing = down; }, true);
}
/**
 * Runs `fn` once the tap in progress is over and nothing is being edited. A tap
 * blurs the focused field before its click lands: re-rendering in between would
 * swap the tapped button for a new one, and the tap would do nothing.
 */
export function whenSettled(fn) {
  let timer = 0, waits = 0;
  const onClick = () => { clearTimeout(timer); timer = setTimeout(go, 0); };
  const go = () => {
    if (pressing && waits++ < 30) { timer = setTimeout(go, 100); return; }
    removeEventListener("click", onClick, true);
    const field = document.activeElement;
    if (isEditing()) field.addEventListener("blur", () => whenSettled(fn), { once: true });
    else fn();
  };
  addEventListener("click", onClick, true);
  timer = setTimeout(go, 300);
}

/**
 * A native date/time input whose value other parts of the screen depend on.
 *
 * iPhone Safari fires input/change while its picker is still open: every time the
 * wheel stops, and on an empty field as soon as it opens (it fills in "now").
 * Rebuilding the screen at that moment pulls the input out of the page and iOS
 * closes the picker in the middle of scrolling. So a pick only goes to `onPick`,
 * which keeps the value and updates its label in place (returning false ignores
 * it), and `onDone`, the full re-render, waits until the picker has closed.
 */
export function pickerInput(props, { onPick, onDone }) {
  const input = h("input", { class: "overlay-input", ...props });
  let picked = false;
  const settle = () => {
    if (!picked) return;
    picked = false;
    if (onDone) whenSettled(onDone);
  };
  const pick = () => {
    if (onPick(input.value) === false) return;
    picked = true;
    if (document.activeElement !== input) settle();
  };
  input.addEventListener("input", pick);
  input.addEventListener("change", pick);
  input.addEventListener("blur", settle);
  return input;
}

/**
 * A textarea that grows with its text instead of hiding the end of it. `oneLine`
 * (a title): Return closes the keyboard, and a pasted line break becomes a space.
 */
export function growing(ta, { oneLine = false } = {}) {
  const fit = () => {
    if (!ta.isConnected || !ta.offsetParent) return; // not on screen yet: nothing to measure
    ta.style.blockSize = "auto";
    ta.style.blockSize = `${ta.scrollHeight}px`;
  };
  ta.addEventListener("input", () => {
    if (oneLine && /\n/.test(ta.value)) ta.value = ta.value.replace(/\s*\n+\s*/g, " ");
    fit();
  });
  if (oneLine) {
    ta.rows = 1;
    ta.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); ta.blur(); } });
  }
  requestAnimationFrame(fit);
  document.fonts?.ready.then(fit); // the handwriting font may come in later, wider
  return ta;
}

/** Wrap a native <select> or <input> in an iOS-style value label it fully covers. */
export function overlayControl(labelEl, control) {
  control.classList.add("overlay-input");
  labelEl.style.position = "relative";
  labelEl.append(control);
  return labelEl;
}

export function copyText(text) {
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text);
  const t = h("textarea", { value: text, style: { position: "fixed", opacity: "0" } });
  document.body.append(t); t.select(); document.execCommand("copy"); t.remove();
  return Promise.resolve();
}

export const isIOS = () =>
  /iPhone|iPad|iPod/.test(navigator.userAgent) ||
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
export const isStandalone = () =>
  matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;

/** Early heads-ups, latest first: the evening before at 20:00, or N days before at 09:00 (as on the server). */
export const LEADS = ["1e", "1", "2", "3", "7", "14"];
export const LEAD_LABELS = {
  "1e": "ערב לפני, ב־20:00", "1": "יום לפני, ב־09:00", "2": "יומיים לפני", "3": "3 ימים לפני",
  "7": "שבוע לפני", "14": "שבועיים לפני",
};
export function leadTime(dueIso, lead) {
  const d = new Date(dueIso);
  d.setDate(d.getDate() - (lead === "1e" ? 1 : Number(lead)));
  d.setHours(lead === "1e" ? 20 : 9, 0, 0, 0);
  return d;
}
