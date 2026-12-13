// Talks to the נודניק edge function. With no apiBase configured, a local
// demo backend (localStorage + offline heuristics) stands in.
import { MockApi } from "./mock-api.js";

const CFG = window.NUDNIK_CONFIG || {};
const KEY_STORE = "nudnik.key";

export class ApiError extends Error {
  constructor(status, code, message) {
    super(message || code);
    this.status = status;
    this.code = code;
  }
}

export function getKey() {
  try { return localStorage.getItem(KEY_STORE); } catch { return null; }
}
export function setKey(k) {
  try { localStorage.setItem(KEY_STORE, k); } catch { /* private mode */ }
}
export function newKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(30));
  return "nd-" + btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export function deviceTz() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Jerusalem"; } catch { return "Asia/Jerusalem"; }
}

class HttpApi {
  constructor(base) {
    this.base = base.replace(/\/+$/, "");
  }
  async req(path, { method = "GET", body, raw, contentType, key = getKey() } = {}) {
    const headers = {};
    if (key) headers["x-nudnik-key"] = key;
    if (raw) headers["content-type"] = contentType || "application/octet-stream";
    else if (body !== undefined) headers["content-type"] = "application/json";
    let res;
    try {
      res = await fetch(this.base + path, {
        method,
        headers,
        body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined),
      });
    } catch {
      throw new ApiError(0, "offline", "אין חיבור לשרת");
    }
    let data = null;
    try { data = await res.json(); } catch { /* empty */ }
    // A slow answer (a whole chat) always comes back 200 and tells a failure in its body.
    if (!res.ok || data?.error) throw new ApiError(res.ok ? 502 : res.status, data?.error || "http_error", data?.message);
    return data;
  }
  config() { return this.req("/config", { key: null }); }
  session(tz, { join = false, key } = {}) { return this.req("/session", { method: "POST", body: { tz, join }, key }); }
  state() { return this.req("/state"); }
  parse(text, tz) { return this.req("/parse", { method: "POST", body: { text, tz } }); }
  createReminders(items) { return this.req("/reminders", { method: "POST", body: { items } }); }
  updateReminder(id, patch) { return this.req(`/reminders/${id}`, { method: "PATCH", body: patch }); }
  /** `following`: a repeating one from this time on (this time, and the ones after it). */
  deleteReminder(id, following = false) { return this.req(`/reminders/${id}${following ? "?following=1" : ""}`, { method: "DELETE" }); }
  /** "מה התקדם?": Claude marks it done, or notes where it stands and when to remind next. */
  progress(id, text) { return this.req(`/reminders/${id}/progress`, { method: "POST", body: { text } }); }
  /**
   * "תקוע?": Claude breaks a reminder put off again and again into small steps for its list.
   * `{ plan: true }` ("לפרק לצעדים"): a big goal into steps, each with its time.
   */
  steps(id, body = {}) { return this.req(`/reminders/${id}/steps`, { method: "POST", body }); }
  /** Every reminder with these words, done ones from long ago too. No Claude. */
  search(q) { return this.req(`/search?q=${encodeURIComponent(q)}`); }
  /** A question about the reminders: an answer, the reminders it's about, and changes to confirm. */
  ask(text) { return this.req("/ask", { method: "POST", body: { text } }); }
  /** "ביטול" on the morning plan: what it moved today goes back to where it was. */
  undoPlan() { return this.req("/plan/undo", { method: "POST", body: {} }); }
  createCategory(c) { return this.req("/categories", { method: "POST", body: c }); }
  updateCategory(id, c) { return this.req(`/categories/${id}`, { method: "PATCH", body: c }); }
  deleteCategory(id) { return this.req(`/categories/${id}`, { method: "DELETE" }); }
  organize() { return this.req("/organize", { method: "POST", body: {} }); }
  applyOrganize(plan) { return this.req("/organize/apply", { method: "POST", body: { plan } }); }
  /** Claude tokens used: today, this month and in all, for this account and the whole app. */
  usage() { return this.req("/usage"); }
  /** The weekly summary as it stands now: done this week, put off again and again, maybe not needed. No Claude. */
  weekly() { return this.req("/weekly"); }
  subscribe(subscription) { return this.req("/push/subscribe", { method: "POST", body: { subscription } }); }
  unsubscribe(endpoint) { return this.req("/push/unsubscribe", { method: "POST", body: { endpoint } }); }
  testPush() { return this.req("/push/test", { method: "POST", body: {} }); }
  saveSettings(settings, tz) { return this.req("/settings", { method: "PUT", body: { settings, tz } }); }
  shareCode() { return this.req("/share-code", { method: "POST", body: {} }); }
  revokeShareCode() { return this.req("/share-code", { method: "DELETE" }); }
  // Notes that come in by themselves: a calendar's iCal link, and the Gmail script
  connectCalendar(url) { return this.req("/intake/calendar", { method: "PUT", body: { url } }); }
  calendarLead(lead) { return this.req("/intake/calendar", { method: "PUT", body: { lead } }); }
  syncCalendar() { return this.req("/intake/calendar/sync", { method: "POST", body: {} }); }
  disconnectCalendar() { return this.req("/intake/calendar", { method: "DELETE" }); }
  mailCode() { return this.req("/intake/mail/code", { method: "POST", body: {} }); }
  mailWhich(which) { return this.req("/intake/mail", { method: "PUT", body: { which } }); }
  disconnectMail() { return this.req("/intake/mail", { method: "DELETE" }); }
  // נודניק לשניים
  saveName(name) { return this.req("/settings", { method: "PUT", body: { name } }); }
  invitePartner(name, partnerName) { return this.req("/partner/invite", { method: "POST", body: { name, partner_name: partnerName } }); }
  cancelInvite() { return this.req("/partner/invite", { method: "DELETE" }); }
  /** Accepts an invitation. With a new key, this is what makes the account. */
  joinPartner(code, name, tz, key) { return this.req("/partner/join", { method: "POST", body: { code, name, tz }, key }); }
  unlinkPartner() { return this.req("/partner", { method: "DELETE" }); }
  transcribe(blob, lang = "he") {
    return this.req(`/transcribe?lang=${lang}`, { method: "POST", raw: blob, contentType: blob.type || "audio/mp4" });
  }
}

export const isDemo = !CFG.apiBase;
/** Where the iPhone Shortcut posts what was shared (see the share route on the server). */
export const shareUrl = () => new URL(`${CFG.apiBase}/share`, location.href).href;
/** Where an iPhone Shortcuts automation reports arriving at or leaving a place. */
export const placeUrl = (event, place) =>
  new URL(`${CFG.apiBase}/place?${place === "car" ? "place=car" : `event=${event}&place=${place}`}`, location.href).href;
/** Where the Gmail script posts the mail the user flagged. */
export const mailInUrl = () => new URL(`${CFG.apiBase || "https://example.supabase.co/functions/v1/nudnik"}/intake/mail`, location.href).href;
/** The no-op target of the "save the personal code in iCloud Keychain" form. */
export const keychainUrl = () => new URL(`${CFG.apiBase}/keychain`, location.href).href;
export const api = isDemo ? new MockApi() : new HttpApi(CFG.apiBase);
