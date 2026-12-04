// נודניק appearance: follow the iPhone, always light, always dark, or switch by
// sunset/sunrise or by set hours. A classic script in <head>, so the first frame
// is already painted in the right colours. Saved on this device only.
(function () {
  var KEY = "nudnik.theme";
  var DEFAULTS = { auto: true, by: "system", pick: "light", from: "20:00", to: "07:00", city: "jerusalem" };
  // the desk colour behind the status bar
  var BAR = { light: "#F4EDE0", dark: "#1B1813" };
  // the cities Shabbat mode knows (same keys), for sunset and sunrise
  var CITIES = {
    jerusalem: [31.778, 35.235], "tel-aviv": [32.085, 34.782], haifa: [32.794, 34.99],
    "beer-sheva": [31.252, 34.791], ashdod: [31.804, 34.655], "petach-tikvah": [32.087, 34.887],
    eilat: [29.558, 34.952],
  };
  var root = document.documentElement;
  var darkQuery = window.matchMedia ? matchMedia("(prefers-color-scheme: dark)") : null;
  var listeners = [];
  var timer = 0;
  var shown = null;

  function load() {
    var p = {};
    try { p = JSON.parse(localStorage.getItem(KEY)) || {}; } catch (e) { /* blocked or broken: defaults */ }
    var out = {};
    for (var k in DEFAULTS) out[k] = p[k] === undefined ? DEFAULTS[k] : p[k];
    return out;
  }
  var pref = load();

  // ---------------------------------------------------------------- the sun
  // The standard sunrise equation (as in NOAA's and SunCalc's), good to about a minute.
  var RAD = Math.PI / 180, DAY = 86400000, J1970 = 2440588, J2000 = 2451545, J0 = 0.0009;
  var TILT = 23.4397 * RAD;
  var fromJulian = function (j) { return new Date((j + 0.5 - J1970) * DAY); };
  /** Sunrise and sunset on the local calendar day of `day`, or null near the poles. */
  function sunOn(day, city) {
    var ll = CITIES[city] || CITIES.jerusalem;
    var noon = new Date(day.getFullYear(), day.getMonth(), day.getDate(), 12);
    var lw = -ll[1] * RAD, phi = ll[0] * RAD;
    var d = noon.valueOf() / DAY - 0.5 + J1970 - J2000;
    var n = Math.round(d - J0 - lw / (2 * Math.PI));
    var ds = J0 + lw / (2 * Math.PI) + n;
    var M = RAD * (357.5291 + 0.98560028 * ds);
    var C = RAD * (1.9148 * Math.sin(M) + 0.02 * Math.sin(2 * M) + 0.0003 * Math.sin(3 * M));
    var L = M + C + RAD * 102.9372 + Math.PI;
    var dec = Math.asin(Math.sin(TILT) * Math.sin(L));
    var transit = function (a) { return J2000 + a + 0.0053 * Math.sin(M) - 0.0069 * Math.sin(2 * L); };
    var cosW = (Math.sin(-0.833 * RAD) - Math.sin(phi) * Math.sin(dec)) / (Math.cos(phi) * Math.cos(dec));
    if (cosW < -1 || cosW > 1) return null;
    var jNoon = transit(ds);
    var jSet = transit(J0 + (Math.acos(cosW) + lw) / (2 * Math.PI) + n);
    return { rise: fromJulian(jNoon - (jSet - jNoon)), set: fromJulian(jSet) };
  }
  var addDays = function (d, n) { return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n, 12); };

  // ---------------------------------------------------------------- set hours
  function at(day, hhmm) {
    var m = /^(\d{1,2}):(\d{2})/.exec(hhmm || "") || [0, 0, 0];
    return new Date(day.getFullYear(), day.getMonth(), day.getDate(), +m[1], +m[2]);
  }
  /** Is `now` inside the dark window [from, to)? It may run past midnight. */
  function darkByHours(now) {
    var from = at(now, pref.from), to = at(now, pref.to);
    if (from.getTime() === to.getTime()) return { dark: false, next: null };
    if (from < to) {
      if (now < from) return { dark: false, next: from };
      if (now < to) return { dark: true, next: to };
      return { dark: false, next: at(addDays(now, 1), pref.from) };
    }
    if (now < to) return { dark: true, next: to };
    if (now < from) return { dark: false, next: from };
    return { dark: true, next: at(addDays(now, 1), pref.to) };
  }
  function darkBySun(now) {
    var t = sunOn(now, pref.city);
    if (!t) return darkByHours(now);
    if (now < t.rise) return { dark: true, next: t.rise };
    if (now < t.set) return { dark: false, next: t.set };
    var tomorrow = sunOn(addDays(now, 1), pref.city);
    return { dark: true, next: tomorrow ? tomorrow.rise : null };
  }

  // ---------------------------------------------------------------- apply
  var systemDark = function () { return Boolean(darkQuery && darkQuery.matches); };
  /** What shows now: { theme: "light"|"dark", forced: bool, next: Date|null }. */
  function resolve(now) {
    now = now || new Date();
    if (!pref.auto) return { theme: pref.pick === "dark" ? "dark" : "light", forced: true, next: null };
    if (pref.by === "system") return { theme: systemDark() ? "dark" : "light", forced: false, next: null };
    var r = pref.by === "sun" ? darkBySun(now) : darkByHours(now);
    return { theme: r.dark ? "dark" : "light", forced: true, next: r.next };
  }

  function apply() {
    var r = resolve();
    // Following the iPhone stays with the CSS media query, which iOS keeps current by itself.
    if (r.forced) root.setAttribute("data-theme", r.theme);
    else root.removeAttribute("data-theme");
    var metas = document.querySelectorAll('meta[name="theme-color"]');
    for (var i = 0; i < metas.length; i++) {
      var m = metas[i];
      if (!m.hasAttribute("data-media")) m.setAttribute("data-media", m.getAttribute("media") || "");
      var own = /dark/.test(m.getAttribute("data-media")) ? "dark" : "light";
      m.setAttribute("content", BAR[r.forced ? r.theme : own]);
    }
    clearTimeout(timer);
    if (r.next) {
      // Timers sleep while the app is in the background; coming back re-checks anyway.
      var wait = Math.min(Math.max(r.next.getTime() - Date.now() + 1000, 1000), 30 * 60 * 1000);
      timer = setTimeout(apply, wait);
    }
    if (shown !== r.theme) {
      var before = shown;
      shown = r.theme;
      if (before) for (var j = 0; j < listeners.length; j++) { try { listeners[j](r.theme); } catch (e) { /* ignore */ } }
    }
    return r;
  }

  function save() {
    try { localStorage.setItem(KEY, JSON.stringify(pref)); } catch (e) { /* private mode: this session only */ }
  }
  /**
   * Change the preference. With `then` (a re-render) both happen in one step, so a
   * tap crossfades from the old look to the new one; without it (a time picker that
   * is still open, the clock) the colours just switch.
   */
  function set(patch, then) {
    for (var k in patch) if (k in DEFAULTS) pref[k] = patch[k];
    save();
    var update = function () { apply(); if (then) then(); };
    var calm = window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (then && document.startViewTransition && !calm && document.visibilityState === "visible" && resolve().theme !== shown) {
      document.startViewTransition(update);
    } else update();
  }

  /** Today's dark window by the sun, for the Settings footer: { set, rise } (tomorrow's rise). */
  function sunWindow(now) {
    now = now || new Date();
    var today = sunOn(now, pref.city), tomorrow = sunOn(addDays(now, 1), pref.city);
    if (!today || !tomorrow) return null;
    return now < today.rise ? { set: null, rise: today.rise } : { set: today.set, rise: tomorrow.rise };
  }

  apply();
  if (darkQuery) {
    if (darkQuery.addEventListener) darkQuery.addEventListener("change", apply);
    else if (darkQuery.addListener) darkQuery.addListener(apply);
  }
  document.addEventListener("visibilitychange", function () { if (document.visibilityState === "visible") apply(); });
  window.addEventListener("pageshow", apply);

  window.nudnikTheme = {
    get: function () { var o = {}; for (var k in pref) o[k] = pref[k]; return o; },
    set: set,
    now: function () { return resolve(); },
    sunWindow: sunWindow,
    onChange: function (fn) { listeners.push(fn); },
  };
})();
