// Without a connection, against the local dev server (not the demo): a note marked done, a
// note snoozed and a new note written while offline show at once, wait on the phone (even
// through a reload), and reach the server when the connection is back. Claude (the offline
// stand-in) reads the new note then.
//   ./dev/run.sh            (in another terminal; it empties nothing, but makes an account)
//   node dev/offline-check.mjs
// Needs Playwright with Chromium (preinstalled in the cloud container).
import { createRequire } from "node:module";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";

const require = createRequire(import.meta.url);
let pw;
try { pw = require("playwright"); } catch { pw = require("/opt/node-tools/node_modules/playwright"); }
const { chromium, devices } = pw;

const BASE = process.env.BASE || "http://127.0.0.1:8787";
const API = `${BASE}/functions/v1/nudnik`;
const out = path.join(process.env.TMPDIR || os.tmpdir(), "nudnik-offline-check");
fs.mkdirSync(out, { recursive: true });

let fails = 0;
const ok = (cond, msg, got) => { console.log(`${cond ? "✔" : "✘"} ${msg}${cond || got === undefined ? "" : ` ${JSON.stringify(got)}`}`); if (!cond) fails++; };

const browser = await chromium.launch();
// With its service worker, as on the phone: it is what opens the app without a connection.
const ctx = await browser.newContext({ ...devices["iPhone 13"], deviceScaleFactor: 1, timezoneId: "Asia/Jerusalem", locale: "he-IL" });
const page = await ctx.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));

// A fresh account with two reminders. (On an iPhone outside the Home Screen the app asks to be
// installed before it makes an account, so the account is made here and handed to it.)
const key = "nd-offline-check-" + Math.random().toString(36).slice(2).padEnd(24, "x");
await fetch(`${API}/session`, { method: "POST", headers: { "x-nudnik-key": key, "content-type": "application/json" }, body: JSON.stringify({ tz: "Asia/Jerusalem" }) });
await page.addInitScript((k) => {
  if (!localStorage.getItem("nudnik.key")) { localStorage.setItem("nudnik.key", k); localStorage.setItem("nudnik.key-saved", "1"); }
}, key);
await page.goto(`${BASE}/`);
const call = (p, method = "GET", body) => fetch(API + p, {
  method, headers: { "x-nudnik-key": key, ...(body ? { "content-type": "application/json" } : {}) },
  body: body ? JSON.stringify(body) : undefined,
}).then((r) => r.json());
const soon = new Date(Date.now() + 2 * 3600_000).toISOString();
await call("/reminders", "POST", { items: [{ title: "להחזיר ספר לספרייה", due_at: soon }, { title: "לתקן את הברז", due_at: soon }] });
await page.evaluate(() => navigator.serviceWorker.ready);
await page.reload();
await page.locator(".rrow", { hasText: "להחזיר ספר" }).first().waitFor();

// ---- offline
await ctx.setOffline(true);
await page.evaluate(() => dispatchEvent(new Event("offline")));
await page.waitForTimeout(300);
ok(await page.locator(".banner", { hasText: "אין חיבור" }).count() === 1, "the home screen says there's no connection");

await page.locator(".rrow", { hasText: "להחזיר ספר" }).first().locator(".check").tap();
await page.waitForTimeout(1200);
ok(!(await page.locator("#toast", { hasText: "אין חיבור לאינטרנט" }).count()), "done offline: no error");
ok(await page.locator("#view-home .rrow:not(.done)", { hasText: "להחזיר ספר" }).count() === 0, "…and it shows as done");

// "Later" from the row's menu.
const tap = page.locator("#view-home .rrow-content", { hasText: "לתקן את הברז" }).first();
const box = await tap.boundingBox();
const cdp = await ctx.newCDPSession(page);
await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box.x + 120, y: box.y + 20 }] });
await page.waitForTimeout(700);
await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
await page.waitForTimeout(300);
await page.locator(".menu button", { hasText: "אחר כך" }).tap();
await page.waitForTimeout(300);
await page.locator(".menu button", { hasText: "מחר" }).first().tap();
await page.waitForTimeout(600);
ok(await page.locator("#toast", { hasText: "נודניק" }).count() === 1, "snoozed offline", await page.locator("#toast").innerText());

// A new note: no Claude now, so it waits as written.
await page.locator("#write-btn").tap();
await page.locator("#compose-text").fill("לקנות חלב מחר ב-8");
await page.locator(".compose-go-btn").tap();
await page.waitForTimeout(600);
ok(await page.locator("#toast", { hasText: "הפתק נשמר" }).count() === 1, "a note written offline is kept", await page.locator("#toast").innerText());
ok(await page.locator(".banner", { hasText: "3 שינויים שמורים" }).count() === 1, "three changes wait on the phone",
  await page.locator(".banner").allInnerTexts());
await page.screenshot({ path: `${out}/offline-home.png` });

// Still offline, the app is opened again: everything is as it was left.
await page.reload().catch(() => {});
await page.waitForTimeout(1500);
const waiting = await page.evaluate(() => JSON.parse(localStorage.getItem("nudnik.outbox") || "[]").map((o) => o.kind));
ok(waiting.join(",") === "update,update,note", "the outbox survives a reload", waiting);

// ---- back online
const before = await call("/state");
ok(!before.reminders.find((r) => r.title === "להחזיר ספר לספרייה").done_at, "the server hasn't heard anything yet");
await ctx.setOffline(false);
await page.evaluate(() => dispatchEvent(new Event("online")));
await page.waitForFunction(() => !localStorage.getItem("nudnik.outbox"), null, { timeout: 15000 }).catch(() => {});
await page.waitForTimeout(800);
const after = await call("/state");
const book = after.reminders.find((r) => r.title === "להחזיר ספר לספרייה");
const tap2 = after.reminders.find((r) => r.title === "לתקן את הברז");
const milk = after.reminders.find((r) => r.title.includes("חלב"));
ok(Boolean(book?.done_at), "the done reached the server", book);
ok(tap2 && new Date(tap2.due_at) > new Date(soon), "the snooze reached the server", tap2?.due_at);
ok(milk && milk.title === "לקנות חלב" && milk.due_at, "Claude read the note once the connection was back", milk);
ok(await page.locator("#toast", { hasText: "החיבור חזר" }).count() === 1, "the app says it was all sent", await page.locator("#toast").innerText());
ok(await page.locator(".banner", { hasText: "חיבור" }).count() === 0, "and the banner is gone");
ok(await page.locator("#view-home .meta.waiting").count() === 0, "no row waits any more");
await page.screenshot({ path: `${out}/back-online.png` });

ok(!errors.length, errors.length ? `page errors: ${errors.join(" | ")}` : "no page errors");
await browser.close();
console.log(fails ? `${fails} FAILED` : "all passed");
process.exit(fails ? 1 : 0);
