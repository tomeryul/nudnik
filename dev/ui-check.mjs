// Taps through the app the way a thumb would, on an emulated iPhone 13 (touch), in the demo.
//   node dev/ui-check.mjs
// Serves web/ itself; needs Playwright with Chromium (preinstalled in the cloud container).
// Fails (exit 1) when a check fails. Screenshots of the menus go to $TMPDIR/nudnik-ui-check.
import { createRequire } from "node:module";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
let pw;
try { pw = require("playwright"); } catch { pw = require("/opt/node-tools/node_modules/playwright"); }
const { chromium, devices } = pw;

const WEB = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "web");
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json",
  ".webmanifest": "application/manifest+json", ".png": "image/png", ".svg": "image/svg+xml", ".woff2": "font/woff2" };
const server = http.createServer((req, res) => {
  const file = path.join(WEB, decodeURIComponent(new URL(req.url, "http://x").pathname));
  if (!file.startsWith(WEB) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { "content-type": TYPES[path.extname(file)] || "application/octet-stream" });
  fs.createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;
const out = path.join(process.env.TMPDIR || os.tmpdir(), "nudnik-ui-check");
fs.mkdirSync(out, { recursive: true });
const NOW = new Date("2026-12-06T10:30:00+02:00");
const browser = await chromium.launch();
const ctx = await browser.newContext({ ...devices["iPhone 13"], deviceScaleFactor: 1, serviceWorkers: "block", timezoneId: "Asia/Jerusalem", locale: "he-IL" });
const page = await ctx.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
await page.clock.setFixedTime(NOW);
let fails = 0;
const ok = (cond, msg) => { console.log(`${cond ? "✔" : "✘"} ${msg}`); if (!cond) fails++; };
const fresh = async () => {
  await page.goto(`${base}/index.html?demo`); await page.evaluate(() => { localStorage.clear(); localStorage.setItem("nudnik.key-saved", "1"); });
  await page.reload(); await page.waitForTimeout(700);
};
const cdp = await ctx.newCDPSession(page);
async function longPress(x, y, ms = 700) {
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
  await page.waitForTimeout(ms);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await page.waitForTimeout(300);
}
const menuLabels = () => page.$$eval(".menu button", (bs) => bs.map((b) => b.textContent.trim()));
const title = (t) => page.evaluate((t) => window.nudnikDemo.S.reminders.find((r) => r.title === t), t);

// 1. long press on a row in today's page
await fresh();
let row = page.locator("#view-home .rrow-content", { hasText: "לקנות חלב" }).first();
await row.scrollIntoViewIfNeeded();
let box = await row.boundingBox();
await longPress(box.x + box.width * 0.6, box.y + box.height / 2);
let labels = await menuLabels();
ok(labels.join("|") === "בוצע|אחר כך…|מה התקדם?|מחיקה", `long press opens the row menu: ${labels.join("|")}`);
ok(!(await page.locator("#sheet-detail[open]").count()), "long press doesn't open the note");
await page.screenshot({ path: `${out}/longpress-menu.png` });
await page.locator(".menu button", { hasText: "אחר כך" }).tap();
await page.waitForTimeout(300);
labels = await menuLabels();
ok(labels.includes("מחר ב־09:00"), `"אחר כך…" opens the snooze choices (after its 18:30): ${labels.join("|")}`);
await page.screenshot({ path: `${out}/longpress-snooze.png` });
await page.locator(".menu button", { hasText: "מחר ב־09:00" }).tap();
await page.waitForTimeout(500);
ok((await page.locator("#toast").textContent()).includes("מחר ב־09:00"), "snoozed from the row menu");
// a short tap still opens the note
row = page.locator("#view-home .rrow-content", { hasText: "לאסוף כביסה" }).first();
await row.tap();
await page.waitForTimeout(500);
ok(await page.locator("#sheet-detail[open]").count() === 1, "a tap still opens the note");
await page.evaluate(() => document.querySelector("#sheet-detail .circle-btn.primary").click());
await page.waitForTimeout(400);
// a scroll that starts on a row doesn't open the menu
box = await page.locator("#view-home .rrow-content").first().boundingBox();
await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box.x + 100, y: box.y + 20 }] });
for (let i = 1; i <= 6; i++) { await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: box.x + 100, y: box.y + 20 - i * 12 }] }); await page.waitForTimeout(40); }
await page.waitForTimeout(500);
await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
await page.waitForTimeout(200);
ok(!(await page.locator(".menu").count()), "a scroll from a row doesn't open the menu");

// 2. sticky "later" and "done"
await fresh();
await page.locator(".sticky-later").first().tap();
await page.waitForTimeout(300);
labels = await menuLabels();
ok(labels.includes("עוד 10 דקות"), `sticky clock opens the snooze choices: ${labels.join("|")}`);
await page.screenshot({ path: `${out}/sticky-snooze.png` });
await page.locator(".menu button", { hasText: "עוד 30 דקות" }).tap();
await page.waitForTimeout(700);
const mom = await title("להתקשר לאמא");
ok(new Date(mom.due_at) > NOW, "the snoozed sticky moved off the fridge's time");
ok(!(await page.locator(".sticky", { hasText: "להתקשר לאמא" }).count()), "and left the fridge");

// 3. hero time in the detail sheet
await fresh();
await page.locator("#view-home .rrow-content", { hasText: "לקנות חלב" }).first().tap();
await page.waitForTimeout(500);
const heroInput = page.locator("#sheet-detail .hero-when input");
ok(await heroInput.count() === 1, "the note's time is a picker");
await heroInput.fill("2026-12-07T08:15");
await heroInput.dispatchEvent("change");
await heroInput.evaluate((el) => el.blur());
await page.waitForTimeout(500);
ok((await page.locator("#sheet-detail .hero-when").textContent()).includes("מחר 08:15"), "the note shows the new time");
ok((await page.locator("#sheet-detail .time-pill").first().textContent()).includes("08:15"), "and so does מתי");
await page.evaluate(() => document.querySelector("#sheet-detail .circle-btn.primary").click());
await page.waitForTimeout(600);
ok(await page.evaluate(() => { const d = new Date(window.nudnikDemo.S.reminders.find((r) => r.title === "לקנות חלב וביצים").due_at); return d.getHours() === 8 && d.getMinutes() === 15; }), "saved on close");

// 4. compose: type, sort, save from the bottom button
await fresh();
await page.locator("#write-btn").tap();
await page.waitForTimeout(300);
ok(!(await page.locator(".compose-go").isVisible()), "no 'לסדר' while the pad is empty");
await page.keyboard.type("לקנות סוללות מחר ב-10");
ok(await page.locator(".compose-go").isVisible(), "'לסדר' shows once there's text");
ok(!(await page.locator("#sheet-compose .rec").isVisible()), "and the big mic steps aside");
await page.locator(".compose-go-btn").tap();
await page.waitForTimeout(1600);
ok(await page.locator("#compose-save").isVisible(), "review has a save button at the bottom");
await page.locator("#compose-save").tap();
await page.waitForTimeout(700);
ok(!(await page.locator("#sheet-compose[open]").count()), "saved and closed");
ok(Boolean(await title("לקנות סוללות")), "the note exists");

// 5. calendar: a note for the day picked
await fresh();
await page.locator('[aria-label="לוח חודשי"]').first().tap();
await page.waitForTimeout(400);
await page.locator(".cal-day", { hasText: "13" }).first().tap();
await page.waitForTimeout(300);
await page.locator(".nb-add").first().tap();
await page.waitForTimeout(400);
const pad = await page.locator("#compose-text").inputValue();
ok(pad.startsWith("יום ראשון 13.12 "), `the pad starts with the day: "${pad}"`);
ok(await page.evaluate(() => document.activeElement?.id === "compose-text" && document.activeElement.selectionStart === document.activeElement.value.length), "caret after the day");
await page.screenshot({ path: `${out}/calendar-compose.png` });

// 6. settings
await fresh();
await page.locator('[aria-label="הגדרות"]').first().tap();
await page.waitForTimeout(400);
const morning = page.locator("#view-settings .row", { hasText: "תוכנית בוקר" });
const pill = morning.locator(".time-pill input");
await pill.fill("07:15"); await pill.dispatchEvent("change"); await pill.evaluate((el) => el.blur());
await page.waitForTimeout(900);
ok(await page.evaluate(() => window.nudnikDemo.S.settings.summary.at) === "07:15", "morning hour changes from its row");
await morning.locator(".switch").tap();
await page.waitForTimeout(900);
ok(await page.evaluate(() => window.nudnikDemo.S.settings.summary.enabled) === false, "morning switch turns it off");
ok(!(await page.locator("#view-settings .row", { hasText: "תוכנית בוקר" }).locator(".time-pill").count()), "its hour hides when off");
const to = page.locator("#view-settings .range-row .time-pill input").nth(1);
await to.fill("06:45"); await to.dispatchEvent("change"); await to.evaluate((el) => el.blur());
await page.waitForTimeout(900);
ok(await page.evaluate(() => window.nudnikDemo.S.settings.quiet.to) === "06:45", "quiet hours 'to' from the range row");

// 7. drawer editor emoji
await fresh();
await page.evaluate(() => window.nudnikDemo.openCategoryEditor(null));
await page.waitForTimeout(400);
await page.locator("#sheet-category .title-input").fill("טיולים");
await page.locator(".emoji-pick", { hasText: "✈️" }).tap();
ok((await page.locator(".cat-preview .folder-name").textContent()).startsWith("✈️"), "emoji pick shows in the preview");
ok((await page.locator(".cat-preview .folder-name").textContent()).includes("טיולים"), "and so does the name, as it's typed");
await page.locator("#sheet-category .circle-btn.primary").tap();
await page.waitForTimeout(500);
ok(await page.evaluate(() => window.nudnikDemo.S.categories.some((c) => c.name === "טיולים" && c.emoji === "✈️")), "drawer saved with the emoji");

// 8. triage
await fresh();
await page.evaluate(() => window.nudnikDemo.openTriage("wrap"));
await page.waitForTimeout(400);
const n0 = await page.locator(".triage-row").count();
await page.locator(".triage-row").first().locator(".tri-btn", { hasText: "מחר" }).tap();
await page.waitForTimeout(800);
ok(await page.locator(".triage-row").count() === n0 - 1, "triage 'מחר' moves a note out of the list");

// 9. the note is on its drawer's colour of paper
await fresh();
await page.locator("#view-home .rrow-content", { hasText: "לקנות חלב" }).first().tap();
await page.waitForTimeout(500);
const paper = await page.evaluate(() => getComputedStyle(document.querySelector("#sheet-detail .hero")).backgroundColor);
ok(paper === "rgb(214, 239, 194)", `a note from the green drawer is green paper: ${paper}`);

// 10. a menu opened by a finger rings none of its choices; from the keyboard the first one has the focus
await fresh();
await page.locator(".sticky-later").first().tap();
await page.waitForTimeout(300);
ok(await page.evaluate(() => document.activeElement?.classList.contains("menu")), "a tapped menu keeps the focus on itself");
await page.keyboard.press("Escape");
await page.locator(".sticky-later").first().focus();
await page.keyboard.press("Enter");
await page.waitForTimeout(300);
ok(await page.evaluate(() => Boolean(document.activeElement?.matches(".menu button"))), "from the keyboard, its first choice");

// 11. the coming week: seven days pinned on home, a tap shows the day right there
await fresh();
ok(await page.locator("#view-home .week-bar .wb-day:not(.wb-undated)").count() === 7, "seven days in the strip");
ok(await page.locator(".wb-day").first().getAttribute("aria-pressed") === "true", "today is the day on show");
await page.locator(".wb-day").nth(1).tap();
await page.waitForTimeout(450);
ok((await page.locator("#home-title").textContent()) === "מחר", "a tap on tomorrow shows it on home");
ok(await page.locator("#view-home .rrow", { hasText: "לקבוע טסט לרכב" }).count() === 1, "with tomorrow's notes");
ok(!(await page.locator("#view-home .fridge").count()), "and without today's fridge");
await page.locator("#view-home .nb-add").tap();
await page.waitForTimeout(400);
ok((await page.locator("#compose-text").inputValue()) === "מחר ", "its pad starts with the day");
await page.evaluate(() => document.querySelector("#sheet-compose .circle-btn")?.click());
await page.waitForTimeout(400);
await page.locator(".wb-day").first().tap();
await page.waitForTimeout(450);
ok((await page.locator("#home-title").textContent()) === "היום", "a tap on today brings today back");
await page.evaluate(() => scrollTo(0, 700));
await page.waitForTimeout(300);
box = await page.locator(".week-bar-in").boundingBox();
ok(box.y > 40 && box.y < 80, `the strip stays under the bar on a scroll (y ${Math.round(box.y)})`);

// 12. the last place on the strip: every note with no day, right on home
await fresh();
const loose = page.locator(".wb-undated");
ok((await loose.locator(".wb-num").textContent()) === "2", `the strip counts the notes with no day: ${await loose.locator(".wb-num").textContent()}`);
await loose.tap();
await page.waitForTimeout(450);
ok((await page.locator("#home-title").textContent()) === "בלי תאריך", "a tap shows them on home");
ok(await page.locator("#view-home .rrow", { hasText: "להחליף פילטר במזגן" }).count() === 1
  && await page.locator("#view-home .rrow", { hasText: "להוציא כביסה מהמכונה" }).count() === 1, "both of them, by place and whenever");
await page.locator("#view-home .rrow .check").first().tap();
await page.waitForTimeout(900);
ok((await loose.locator(".wb-num").textContent()) === "1", "ticking one leaves one");
await page.locator(".wb-day").first().tap();
await page.waitForTimeout(450);
ok((await page.locator("#home-title").textContent()) === "היום", "and today is a tap away");

// 13. deleting a repeating note asks: only this time, or this time and all after it
await fresh();
const trash0 = await title("להוציא את הזבל");
await page.locator(".wb-day").nth(1).tap();
await page.waitForTimeout(450);
row = page.locator("#view-home .rrow-content", { hasText: "להוציא את הזבל" }).first();
box = await row.boundingBox();
await longPress(box.x + box.width * 0.6, box.y + box.height / 2);
await page.locator(".menu button", { hasText: "מחיקה" }).tap();
await page.waitForTimeout(450);
const sheetBtns = () => page.$$eval("dialog.action-sheet[open] .as-btn", (bs) => bs.map((b) => b.textContent.trim()));
ok((await sheetBtns()).join("|") === "למחוק רק את הפעם הזו|למחוק את זו ואת כל הבאות|ביטול", `a repeating note asks first: ${(await sheetBtns()).join("|")}`);
ok((await page.locator(".action-sheet .as-title").textContent()).includes("חוזר"), "the question says it repeats");
await page.screenshot({ path: `${out}/repeat-delete-sheet.png` });
await page.locator(".as-cancel").tap();
await page.waitForTimeout(400);
ok(!(await page.locator("dialog.action-sheet").count()), "ביטול closes it");
ok((await title("להוציא את הזבל"))?.due_at === trash0.due_at, "and nothing is deleted");
// a swipe to delete asks too; "only this time" skips to the next time of the series
row = page.locator("#view-home .rrow-content", { hasText: "להוציא את הזבל" }).first();
box = await row.boundingBox();
await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box.x + 60, y: box.y + box.height / 2 }] });
for (let i = 1; i <= 8; i++) { await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: box.x + 60 + i * 30, y: box.y + box.height / 2 }] }); await page.waitForTimeout(16); }
await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
await page.waitForTimeout(500);
ok(await page.locator("dialog.action-sheet[open]").count() === 1, "a swipe to delete asks too");
await page.locator(".as-btn", { hasText: "רק את הפעם הזו" }).tap();
await page.waitForTimeout(700);
let trash = await title("להוציא את הזבל");
ok(Boolean(trash) && new Date(trash.due_at) - new Date(trash0.due_at) === 7 * 864e5, `only this time: next week's comes instead (${trash?.due_at})`);
ok(!(await page.locator("#view-home .rrow", { hasText: "להוציא את הזבל" }).count()), "and it leaves tomorrow");
ok((await page.locator("#toast").textContent()).includes("נמחק לפעם הזו"), "the toast says so");
await page.locator("#toast button", { hasText: "ביטול" }).tap();
await page.waitForTimeout(600);
ok((await title("להוציא את הזבל"))?.due_at === trash0.due_at, "its undo brings this time back");
// from the note: "this and all after it" deletes it
await page.locator("#view-home .rrow-content", { hasText: "להוציא את הזבל" }).first().tap();
await page.waitForTimeout(500);
await page.locator("#sheet-detail .row.action.destructive").tap();
await page.waitForTimeout(450);
ok(await page.locator("dialog.action-sheet[open]").count() === 1 && await page.locator("#sheet-detail[open]").count() === 1, "from the note, it asks over the note");
await page.screenshot({ path: `${out}/repeat-delete-detail.png` });
await page.locator(".as-btn", { hasText: "ואת כל הבאות" }).tap();
await page.waitForTimeout(700);
ok(!(await title("להוציא את הזבל")) && !(await page.locator("#sheet-detail[open]").count()), "all of them: the note is gone, and the sheet closed");
ok((await page.locator("#toast").textContent()).includes("כל הפעמים הבאות"), "the toast says all of them");
// a note that doesn't repeat is deleted at once, as before
await page.locator(".wb-day").first().tap();
await page.waitForTimeout(450);
row = page.locator("#view-home .rrow-content", { hasText: "לקנות חלב" }).first();
await row.scrollIntoViewIfNeeded();
await page.waitForTimeout(300);
box = await row.boundingBox();
await longPress(box.x + box.width * 0.6, box.y + box.height / 2);
await page.locator(".menu button", { hasText: "מחיקה" }).tap();
await page.waitForTimeout(450);
ok(!(await page.locator("dialog.action-sheet").count()) && !(await title("לקנות חלב וביצים")), "a note that doesn't repeat: deleted without a question");

// 14. "every 14 days", counted from the day it's done (tomer, Dec 7): the switch under "חוזר"
await fresh();
await page.evaluate(() => {
  const db = JSON.parse(localStorage.getItem("nudnik.demo"));
  const due = "2026-12-03T07:00:00.000Z"; // Thursday 09:00, three days late
  db.reminders.push({
    id: "f0d0e000-0000-4000-8000-000000000014", title: "לשטוף את האוטו", notes: null, category_id: null, due_at: due,
    priority: "normal", nag_every_min: 60, nag_count: 4, last_nagged_at: due, next_nag_at: "2026-12-06T09:00:00.000Z",
    done_at: null, source: "text", created_at: "2026-11-19T07:00:00.000Z", nag_lines: [], subtasks: [], postponed: 0,
    repeat: { freq: "daily", every: 14, from_done: true, label: "כל 14 ימים מהביצוע" },
  });
  localStorage.setItem("nudnik.demo", JSON.stringify(db));
});
await page.reload(); await page.waitForTimeout(700);
const CAR = "f0d0e000-0000-4000-8000-000000000014";
await page.evaluate((id) => window.nudnikDemo.openDetail(id), CAR);
await page.waitForTimeout(500);
const fromDone = page.locator('#sheet-detail input[aria-label="לספור מיום הביצוע"]');
ok(await fromDone.count() === 1 && await fromDone.isChecked(), "a note counted from when it's done has its switch on");
ok((await page.locator("#sheet-detail .from-done-foot").textContent()).includes("14 ימים אחרי"), "and says when the next one comes");
ok((await page.locator("#sheet-detail .hero").textContent()).includes("כל 14 ימים מהביצוע"), "the note shows its rule");
await page.screenshot({ path: `${out}/from-done-on.png` });
await fromDone.evaluate((el) => el.click());
await page.waitForTimeout(300);
ok((await page.locator("#sheet-detail .from-done-foot").textContent()).includes("לפי הלוח"), "switched off: by the calendar");
await page.evaluate(() => document.querySelector("#sheet-detail .circle-btn.primary").click());
await page.waitForTimeout(600);
let car = await page.evaluate((id) => window.nudnikDemo.S.reminders.find((r) => r.id === id), CAR);
ok(car.repeat.from_done === false && car.repeat.label === "כל 14 ימים", `saved off: ${car.repeat.label}`);
await page.evaluate((id) => window.nudnikDemo.openDetail(id), CAR);
await page.waitForTimeout(500);
await page.locator('#sheet-detail input[aria-label="לספור מיום הביצוע"]').evaluate((el) => el.click());
await page.waitForTimeout(300);
await page.evaluate(() => document.querySelector("#sheet-detail .circle-btn.primary").click());
await page.waitForTimeout(600);
car = await page.evaluate((id) => window.nudnikDemo.S.reminders.find((r) => r.id === id), CAR);
ok(car.repeat.from_done === true && car.repeat.label === "כל 14 ימים מהביצוע", `and on again: ${car.repeat.label}`);
// done three days late: the next one is 14 days from today (Sunday 6.12 → Sunday 20.12), at its hour
await page.evaluate((id) => window.nudnikDemo.openDetail(id), CAR);
await page.waitForTimeout(500);
await page.locator("#sheet-detail .hero .btn-success").evaluate((el) => el.click());
await page.waitForTimeout(900);
const nextCar = await page.evaluate(() => window.nudnikDemo.S.reminders.find((r) => r.title === "לשטוף את האוטו" && !r.done_at));
ok(nextCar && nextCar.due_at === "2026-12-20T07:00:00.000Z", `done today: next time 14 days from today, ${nextCar?.due_at}`);
ok((await page.locator("#toast").textContent()).includes("הפעם הבאה"), "the toast says when");
await page.screenshot({ path: `${out}/from-done-toast.png` });
// a rule on fixed weekdays or a Hebrew date has no such switch
await page.evaluate(() => window.nudnikDemo.openDetail(window.nudnikDemo.S.reminders.find((r) => r.title === "להוציא את הזבל").id));
await page.waitForTimeout(500);
ok(await page.locator('#sheet-detail input[aria-label="לספור מיום הביצוע"]').count() === 1
  && !(await page.locator('#sheet-detail input[aria-label="לספור מיום הביצוע"]').isChecked()), "a weekly note: the switch, off");
await page.locator('#sheet-detail select[aria-label="חוזר"]').selectOption("hebrew");
await page.waitForTimeout(300);
ok(await page.locator('#sheet-detail input[aria-label="לספור מיום הביצוע"]').count() === 0, "a Hebrew date: no switch");
await page.locator('#sheet-detail select[aria-label="חוזר"]').selectOption("weekly");
await page.waitForTimeout(300);
await page.evaluate(() => document.querySelector("#sheet-detail .circle-btn.primary").click());
await page.waitForTimeout(400);

// 15. the weekly summary (tomer, Dec 13): a note on home over the weekend, a list to act on, a row in Settings
await fresh();
const WEEK = await page.evaluate((nowIso) => {
  const now = new Date(nowIso).getTime(), D = 864e5;
  const db = JSON.parse(localStorage.getItem("nudnik.demo"));
  const mk = (title, extra) => ({ id: crypto.randomUUID(), title, notes: null, category_id: null, due_at: null, priority: "normal",
    nag_every_min: 10, nag_count: 0, last_nagged_at: null, next_nag_at: null, done_at: null, source: "text",
    created_at: new Date(now - 2 * D).toISOString(), nag_lines: [], subtasks: [], postponed: 0, ...extra });
  const shelf = mk("לתקן את המדף בסלון", { due_at: new Date(now - 20 * D).toISOString(), created_at: new Date(now - 25 * D).toISOString() });
  const pottery = mk("לברר על חוג קרמיקה", { created_at: new Date(now - 30 * D).toISOString() });
  const bank = mk("להתקשר לבנק", { done_at: new Date(now - D).toISOString() });
  db.reminders.push(shelf, pottery, bank);
  const shed = db.reminders.find((r) => r.title === "לסדר את המחסן");
  db.weekly = {
    week_of: "2026-12-04", title: "🗓️ סיכום השבוע", body: "", url: "./?week=1", sent_at: new Date(now - 30 * 60e3).toISOString(),
    data: {
      done: { count: 2, titles: ["להתקשר לבנק", "לאסוף כביסה מהמכבסה"], last_week: 1 },
      postponed: [{ id: shed.id, title: shed.title, why: "postponed", n: 3 }],
      stale: [{ id: shelf.id, title: shelf.title, why: "overdue", n: 20 }, { id: pottery.id, title: pottery.title, why: "forgotten", n: 30 }],
    },
  };
  localStorage.setItem("nudnik.demo", JSON.stringify(db));
  return { shelf: shelf.id, pottery: pottery.id, shed: shed.id };
}, NOW.toISOString());
await page.reload(); await page.waitForTimeout(700);
const weekNote = page.locator("#view-home .daily.weekly");
ok(await weekNote.count() === 1, "the weekly note is on home");
ok((await weekNote.locator(".week-stat b").allTextContents()).join(",") === "2,1,2", "three numbers: done, put off, maybe to delete");
ok((await weekNote.locator(".week-done").textContent()).includes("להתקשר לבנק"), "and what was done");
await page.screenshot({ path: `${out}/weekly-home.png` });
await weekNote.locator(".daily-go").evaluate((el) => el.click());
await page.waitForTimeout(500);
ok(await page.locator("#sheet-week[open]").count() === 1, "its button opens the weekly list");
ok(await page.locator("#sheet-week .week-big b").textContent() === "2", "the number on the green note");
ok((await page.locator("#sheet-week .triage-row .hand").allTextContents()).join("|") === "לתקן את המדף בסלון|לברר על חוג קרמיקה|לסדר את המחסן",
  "maybe to delete first, then put off again and again");
ok((await page.locator("#sheet-week .triage-when").allTextContents()).join("|") === "באיחור של 3 שבועות|בלי תאריך כבר חודש|נדחה 3 פעמים",
  "each says why");
await page.screenshot({ path: `${out}/weekly-sheet.png` });
// delete: gone, with an undo
await page.locator("#sheet-week .triage-row", { hasText: "לתקן את המדף" }).locator(".tri-btn.danger").evaluate((el) => el.click());
await page.waitForTimeout(700);
ok(!(await page.evaluate((id) => window.nudnikDemo.S.reminders.some((r) => r.id === id), WEEK.shelf)), "למחוק: the note is deleted");
ok((await page.locator("#toast").textContent()).includes("ביטול"), "…with an undo");
// keep: off the list, the note stays
await page.locator("#sheet-week .triage-row", { hasText: "לברר על חוג" }).locator(".tri-btn", { hasText: "להשאיר" }).evaluate((el) => el.click());
await page.waitForTimeout(600);
ok(await page.evaluate((id) => window.nudnikDemo.S.reminders.some((r) => r.id === id && !r.done_at), WEEK.pottery)
  && await page.locator("#sheet-week .triage-row", { hasText: "לברר על חוג" }).count() === 0, "להשאיר: off the list, the note stays");
// tomorrow: the one put off moves a day
await page.locator("#sheet-week .triage-row", { hasText: "לסדר את המחסן" }).locator(".tri-btn", { hasText: "מחר" }).evaluate((el) => el.click());
await page.waitForTimeout(700);
const shedDue = await page.evaluate((id) => window.nudnikDemo.S.reminders.find((r) => r.id === id).due_at, WEEK.shed);
ok(new Date(shedDue).getDate() === 7, `מחר: moved to tomorrow (${shedDue})`);
ok(await page.locator("#sheet-week .week-clean").count() === 1, "all handled: nothing to clear");
await page.evaluate(() => document.querySelector("#sheet-week .circle-btn.primary").click());
await page.waitForTimeout(500);
// put away with ✕: stays away after a reload (this phone)
await page.locator("#view-home .daily.weekly .week-close").evaluate((el) => el.click());
await page.waitForTimeout(500);
ok(await page.locator("#view-home .daily.weekly").count() === 0, "✕ puts the note away");
await page.reload(); await page.waitForTimeout(700);
ok(await page.locator("#view-home .daily.weekly").count() === 0, "…and it stays away");
// the day after it came it's still there, two days after it isn't
await page.evaluate(() => { localStorage.removeItem("nudnik.weekSeen"); const db = JSON.parse(localStorage.getItem("nudnik.demo"));
  db.weekly.sent_at = new Date(Date.now() - 864e5).toISOString(); localStorage.setItem("nudnik.demo", JSON.stringify(db)); });
await page.reload(); await page.waitForTimeout(700);
ok(await page.locator("#view-home .daily.weekly").count() === 1, "the day after Friday it's still on home");
await page.evaluate(() => { const db = JSON.parse(localStorage.getItem("nudnik.demo"));
  db.weekly.sent_at = new Date(Date.now() - 2 * 864e5).toISOString(); localStorage.setItem("nudnik.demo", JSON.stringify(db)); });
await page.reload(); await page.waitForTimeout(700);
ok(await page.locator("#view-home .daily.weekly").count() === 0, "two days after, it's gone");
// Settings: the switch with its hour, and "see it now"
await page.locator('[aria-label="הגדרות"]').first().tap();
await page.waitForTimeout(500);
const weekSwitch = page.locator('#view-settings input[aria-label="סיכום שבועי בשישי"]');
ok(await weekSwitch.count() === 1 && await weekSwitch.isChecked(), "Settings: the weekly switch, on");
ok(await page.locator("#view-settings .row", { hasText: "סיכום שבועי בשישי" }).locator(".time-pill input").inputValue() === "10:00", "…at 10:00");
await weekSwitch.evaluate((el) => el.click());
await page.waitForTimeout(400);
ok(await page.evaluate(() => window.nudnikDemo.S.settings.weekly.enabled) === false, "the switch turns it off");
await weekSwitch.evaluate((el) => el.click());
await page.waitForTimeout(400);
await page.locator("#view-settings .week-now").evaluate((el) => el.click());
await page.waitForTimeout(900);
ok(await page.locator("#sheet-week[open]").count() === 1, "\"לראות עכשיו\" opens this week's summary");
await page.evaluate(() => document.querySelector("#sheet-week .circle-btn.primary").click());
await page.waitForTimeout(400);
// the notification's link
await page.goto(`${base}/index.html?demo&week=1`); await page.waitForTimeout(1200);
ok(await page.locator("#sheet-week[open]").count() === 1, "the notification's link (?week=1) opens it");
// "תקוע?": a note put off three times asks "לוותר, לפרק או לקבוע שעה אמיתית?"
await fresh();
const SHED = await page.evaluate(() => window.nudnikDemo.S.reminders.find((r) => r.title === "לסדר את המחסן").id);
ok((await page.locator(`#view-home .sticky[data-id="${SHED}"] .stamp`).textContent()) === "תקוע?", "put off three times: the fridge says so");
await page.evaluate((id) => window.nudnikDemo.openDetail(id), SHED);
await page.waitForTimeout(500);
const stuckActs = await page.$$eval("#sheet-detail .stuck-act", (bs) => bs.map((b) => b.textContent.trim()));
ok(stuckActs.join("|") === "לוותר|לפרק|שעה אמיתית", `the note asks, with three answers: ${stuckActs.join("|")}`);
ok((await page.locator("#sheet-detail .stuck-text").textContent()) === "לוותר, לפרק או לקבוע שעה אמיתית?", "…the question");
await page.screenshot({ path: `${out}/stuck-note.png` });
await page.evaluate(() => document.querySelector("#sheet-detail .circle-btn.primary").click());
await page.waitForTimeout(400);
// the third "later" asks by itself, in a sheet of its own
await page.evaluate(() => {
  const db = JSON.parse(localStorage.getItem("nudnik.demo"));
  db.reminders.find((x) => x.title === "לקנות חלב וביצים").postponed = 2;
  localStorage.setItem("nudnik.demo", JSON.stringify(db));
});
await page.reload(); await page.waitForTimeout(700);
row = page.locator("#view-home .rrow-content", { hasText: "לקנות חלב" }).first();
await row.scrollIntoViewIfNeeded();
box = await row.boundingBox();
await longPress(box.x + box.width * 0.6, box.y + box.height / 2);
await page.locator(".menu button", { hasText: "אחר כך" }).tap();
await page.waitForTimeout(300);
await page.locator(".menu button", { hasText: "מחר ב־09:00" }).tap();
await page.waitForTimeout(700);
ok(await page.locator("#sheet-stuck[open]").count() === 1, "the third \"later\" asks by itself");
ok((await page.locator("#sheet-stuck .stuck-question").textContent()) === "לוותר, לפרק או לקבוע שעה אמיתית?"
  && await page.locator("#sheet-stuck .stuck-row").count() === 3, "…the question and its three answers");
ok((await page.locator("#sheet-stuck .stuck-keep").textContent()) === "להשאיר למחר 09:00", "…and the way out keeps the new time");
await page.screenshot({ path: `${out}/stuck-sheet.png` });
// a real time: kept, and the count starts over
const realIn = page.locator('#sheet-stuck input[type="datetime-local"]');
await realIn.fill("2026-12-07T18:30");
await realIn.evaluate((el) => el.blur());
await page.waitForTimeout(900);
const milk = await page.evaluate(() => window.nudnikDemo.S.reminders.find((r) => r.title === "לקנות חלב וביצים"));
ok(!(await page.locator("#sheet-stuck[open]").count()) && milk.due_at === new Date("2026-12-07T18:30:00+02:00").toISOString()
  && milk.postponed === 0, `a real time is its time, and the count starts over: ${milk.due_at}, ${milk.postponed}`);
ok((await page.locator("#toast").textContent()).includes("נקבע למחר 18:30"), "the toast says when");
// a tapped notification of a note put off again and again opens the question
await page.goto(`${base}/index.html?demo&r=${SHED}&stuck=1`);
await page.waitForTimeout(900);
ok(await page.locator("#sheet-stuck[open]").count() === 1
  && (await page.locator("#sheet-stuck .progress-title").textContent()) === "לסדר את המחסן", "its notification opens the question");
// "לפרק": the steps, shown in its list
await page.locator("#sheet-stuck .stuck-row", { hasText: "לפרק לצעדים" }).tap();
await page.waitForTimeout(1800);
const shed = await page.evaluate((id) => window.nudnikDemo.S.reminders.find((r) => r.id === id), SHED);
ok(await page.locator("#sheet-detail[open]").count() === 1 && shed.subtasks.length >= 3 && shed.postponed === 0,
  `broken into steps, shown in the note: ${shed.subtasks.length} steps`);
await page.evaluate(() => document.querySelector("#sheet-detail .circle-btn.primary").click());
await page.waitForTimeout(400);
// "לוותר": deleted, with an undo
await fresh();
const SHED2 = await page.evaluate(() => window.nudnikDemo.S.reminders.find((r) => r.title === "לסדר את המחסן").id);
await page.evaluate((id) => window.nudnikDemo.openStuck(id), SHED2);
await page.waitForTimeout(500);
await page.locator("#sheet-stuck .stuck-row", { hasText: "לוותר" }).tap();
await page.waitForTimeout(700);
ok(!(await page.evaluate((id) => window.nudnikDemo.S.reminders.some((r) => r.id === id), SHED2))
  && (await page.locator("#toast").textContent()).includes("נמחק"), "giving up deletes it");
await page.locator("#toast button").tap();
await page.waitForTimeout(700);
ok(await page.evaluate(() => window.nudnikDemo.S.reminders.some((r) => r.title === "לסדר את המחסן")), "…and the undo brings it back");
// 16. the morning plan (tomer, Dec 13): what was left from yesterday moved to today, on the note, with "ביטול"
const BANK = "a0000000-0000-4000-8000-000000000101", BILL = "a0000000-0000-4000-8000-000000000102";
const PASSPORT = "a0000000-0000-4000-8000-000000000103";
const seedPlan = (withMessage) => page.evaluate(([withMessage, ids]) => {
  const db = JSON.parse(localStorage.getItem("nudnik.demo"));
  const mk = (id, title, due, more = {}) => ({
    id, title, notes: null, category_id: null, due_at: due, priority: "normal", nag_every_min: 60, nag_count: 0,
    last_nagged_at: null, next_nag_at: due, done_at: null, source: "text", created_at: "2026-11-30T07:00:00.000Z",
    nag_lines: [], subtasks: [], postponed: 0, ...more,
  });
  db.reminders.push(
    mk(ids[0], "להתקשר לבנק לגבי ההלוואה", "2026-12-06T10:00:00.000Z", { postponed: 1, priority: "high" }),
    mk(ids[1], "לשלם חשבון חשמל", "2026-12-06T16:00:00.000Z", { postponed: 1 }),
    mk(ids[2], "לחדש דרכון", "2026-12-06T11:00:00.000Z"),
  );
  db.daily = withMessage ? [{
    kind: "summary", title: "☀️ בוקר טוב", url: "./", sent_at: "2026-12-06T06:00:00.000Z",
    body: "↪️ 2 משימות שנשארו פתוחות עברו להיום: להתקשר לבנק לגבי ההלוואה (12:00), לשלם חשבון חשמל (18:00). ומצאתי זמן היום לפתק בלי תאריך: לחדש דרכון (13:00).\nועוד 3 תזכורות להיום: להתקשר לאמא, לקנות חלב וביצים, לשלוח הצעת מחיר ללקוח",
  }] : [];
  db.dayPlan = {
    day: "2026-12-06", at: "2026-12-06T06:00:00.000Z", undone: false,
    moves: [
      { id: ids[0], title: "להתקשר לבנק לגבי ההלוואה", kind: "left", from: "2026-12-05T07:00:00.000Z", to: "2026-12-06T10:00:00.000Z", was: { nag_count: 6 } },
      { id: ids[1], title: "לשלם חשבון חשמל", kind: "left", from: "2026-12-04T16:00:00.000Z", to: "2026-12-06T16:00:00.000Z", was: { nag_count: 9 } },
      { id: ids[2], title: "לחדש דרכון", kind: "undated", from: null, to: "2026-12-06T11:00:00.000Z", was: { nag_count: 0 } },
    ],
  };
  localStorage.setItem("nudnik.demo", JSON.stringify(db));
}, [withMessage, [BANK, BILL, PASSPORT]]);
await fresh();
await seedPlan(true);
await page.reload(); await page.waitForTimeout(800);
const planRows = () => page.$$eval(".daily .plan-row", (rs) => rs.map((r) => r.textContent.trim()));
let rowsText = await planRows();
ok(rowsText.length === 3 && rowsText[0].includes("להתקשר לבנק") && rowsText[0].includes("מאתמול") && rowsText[0].includes("12:00")
  && rowsText[1].includes("בלי תאריך") && rowsText[1].includes("13:00") && rowsText[2].includes("משלשום") && rowsText[2].includes("18:00"),
  `the note lists what moved, by hour, from where: ${rowsText.join(" | ")}`);
const bodyText = await page.locator(".daily .daily-body").textContent();
ok(!bodyText.includes("↪️") && bodyText.startsWith("ועוד 3 תזכורות"), "the message's line about it gives way to the list; the rest of the day stays");
await page.locator(".daily").screenshot({ path: `${out}/day-plan-note.png` });
const passRow = page.locator(".daily .plan-row", { hasText: "לחדש דרכון" });
await passRow.evaluate((el) => el.scrollIntoView({ block: "center" }));
await page.waitForTimeout(300);
const prBox = await passRow.boundingBox();
await page.touchscreen.tap(prBox.x + prBox.width / 2, prBox.y + prBox.height / 2);
await page.waitForTimeout(500);
ok(await page.locator("#sheet-detail[open]").count() === 1
  && await page.locator('#sheet-detail textarea[aria-label="כותרת"]').inputValue() === "לחדש דרכון", "a tap on a row opens that note");
await page.evaluate(() => document.querySelector("#sheet-detail .circle-btn.primary").click());
await page.waitForTimeout(500);
await page.locator(".daily .plan-undo").tap();
await page.waitForTimeout(700);
const bank = await page.evaluate((id) => window.nudnikDemo.S.reminders.find((r) => r.id === id), BANK);
const passport = await page.evaluate((id) => window.nudnikDemo.S.reminders.find((r) => r.id === id), PASSPORT);
ok(bank.due_at === "2026-12-05T07:00:00.000Z" && passport.due_at === null, `ביטול: back to yesterday, and no date again (${bank.due_at}, ${passport.due_at})`);
ok((await page.locator("#toast").textContent()).includes("הכל חזר כמו שהיה"), "the toast says so");
ok(!(await page.locator(".daily .plan-row").count()) && (await page.locator(".daily .plan-undone").count()) === 1
  && !(await page.locator(".daily .daily-body").textContent()).includes("↪️"), "the note says it was undone, not what had moved");
await page.screenshot({ path: `${out}/day-plan-undone.png` });
// the morning message switched off: the plan gets the note on its own
await fresh();
await seedPlan(false);
await page.reload(); await page.waitForTimeout(800);
ok((await page.locator(".daily .daily-title").textContent()).includes("סידרתי לך את היום") && (await planRows()).length === 3,
  "with no morning message, the plan has the note on its own");
// Settings: its switch, and the one for notes with no date under it
await page.locator('[aria-label="הגדרות"]').first().tap();
await page.waitForTimeout(400);
const planSwitch = page.locator('#view-settings input[aria-label="לסדר לי את היום"]');
const undatedSwitch = () => page.locator('#view-settings input[aria-label="גם פתקים בלי תאריך"]');
ok(await planSwitch.isChecked() && await undatedSwitch().count() === 1 && await undatedSwitch().isChecked(), "Settings: the morning plan is on, notes with no date too");
await undatedSwitch().evaluate((el) => el.click());
await page.waitForTimeout(900);
ok(await page.evaluate(() => window.nudnikDemo.S.settings.plan.undated) === false, "notes with no date: off on their own");
await planSwitch.evaluate((el) => el.click());
await page.waitForTimeout(900);
ok(await page.evaluate(() => window.nudnikDemo.S.settings.plan.enabled) === false && await undatedSwitch().count() === 0,
  "the morning plan off: its second switch hides");
// 17. "לפרק לצעדים": a big goal is offered steps when saved; each step has its time, and the note follows them
await fresh();
await page.locator("#write-btn").tap();
await page.waitForTimeout(300);
await page.keyboard.type("לארגן יום הולדת לנועה ביום חמישי");
await page.locator(".compose-go-btn").tap();
await page.waitForTimeout(1600);
await page.locator("#compose-save").tap();
await page.waitForTimeout(700);
const offer = page.locator("#toast button", { hasText: "לפרק לצעדים" });
ok(await offer.count() === 1, "saving a big goal offers to break it into steps");
await page.screenshot({ path: `${out}/plan-offer.png` });
await offer.tap();
await page.waitForTimeout(1700);
const bdayOf = () => page.evaluate(() => window.nudnikDemo.S.reminders.find((r) => r.title.startsWith("לארגן יום הולדת")));
let bday = await bdayOf();
ok(bday.subtasks.length >= 3 && bday.subtasks.every((x) => x.at), `the steps have times: ${bday.subtasks.map((x) => x.at).join(", ")}`);
ok(bday.due_at === bday.subtasks[0].at, "the note comes up at the first step");
ok((await page.locator("#toast").textContent()).includes("צעדים · הראשון"), "the toast says when the first step is");
await page.evaluate((id) => window.nudnikDemo.openDetail(id), bday.id);
await page.waitForTimeout(600);
ok(await page.locator("#sheet-detail .sub-when").count() === bday.subtasks.length, "each step shows its time");
ok(await page.locator("#sheet-detail .sub-when.next").count() === 1, "the next one stands out");
ok(await page.locator("#sheet-detail .steps-row").count() === 0, "no offer to break it down again while steps are left");
await page.screenshot({ path: `${out}/plan-steps.png` });
await page.locator("#sheet-detail .sub-row .check").first().evaluate((el) => el.click());
await page.waitForTimeout(700);
bday = await bdayOf();
ok(bday.due_at === bday.subtasks[1].at && !bday.done_at, "a tick moves the note to the next step's time");
ok((await page.locator("#toast").textContent()).includes("הצעד הבא"), "and the toast names it");
ok(await page.locator("#sheet-detail .sub-row").nth(1).locator(".sub-when.next").count() === 1, "the second step is next now");
await page.screenshot({ path: `${out}/plan-tick.png` });
await page.evaluate(() => document.querySelector("#sheet-detail .circle-btn.primary").click());
await page.waitForTimeout(500);
bday = await bdayOf();
ok(bday.due_at === bday.subtasks[1].at, "closing the note keeps the step's time (no stale time sent back)");
// a plain note offers it in the note itself, and "ביטול" puts it back
const milkNote = await title("לקנות חלב וביצים");
await page.evaluate((id) => window.nudnikDemo.openDetail(id), milkNote.id);
await page.waitForTimeout(500);
ok(await page.locator("#sheet-detail .steps-row").count() === 1, "a note without a list has a 'לפרק לצעדים' row");
await page.screenshot({ path: `${out}/plan-row.png` });
await page.locator("#sheet-detail .steps-row").evaluate((el) => el.click());
await page.waitForTimeout(1700);
let m2 = await title("לקנות חלב וביצים");
ok(m2.subtasks.length >= 3 && m2.due_at === m2.subtasks[0].at, "planned from the note: steps, and the first one's time");
ok(await page.locator("#sheet-detail .sub-row").count() === m2.subtasks.length
  && await page.locator("#sheet-detail .sub-when").count() === m2.subtasks.filter((x) => x.at).length, "the open note shows the steps right away");
ok(m2.subtasks.every((x) => !x.at || x.at <= milkNote.due_at), "no step after the note's own time");
const undo = page.locator("#sheet-detail #toast button", { hasText: "ביטול" });
ok(await undo.isVisible(), "the undo shows over the open note");
await page.screenshot({ path: `${out}/plan-undo.png` });
await undo.tap(); // a real tap: it must be on top, not under the sheet
await page.waitForTimeout(700);
m2 = await title("לקנות חלב וביצים");
ok(m2.subtasks.length === 0 && m2.due_at === milkNote.due_at && (m2.progress ?? null) === (milkNote.progress ?? null), "ביטול: the note is back as it was");
await page.evaluate(() => document.querySelector("#sheet-detail .circle-btn.primary").click());
await page.waitForTimeout(400);
// a small note is not offered it when saved
await page.locator("#write-btn").tap();
await page.waitForTimeout(300);
await page.keyboard.type("לקנות סוללות מחר ב-10");
await page.locator(".compose-go-btn").tap();
await page.waitForTimeout(1600);
await page.locator("#compose-save").tap();
await page.waitForTimeout(700);
ok(await page.locator("#toast button").count() === 0, "a small note: just saved, no offer");

// 17. mail and calendar: connect the calendar (its events become notes marked "מהיומן"), make the Gmail script
await fresh();
await page.locator('[aria-label="הגדרות"]').first().tap();
await page.waitForTimeout(400);
const calRow = page.locator("#view-settings .row", { hasText: "יומן Google" });
ok(await calRow.count() === 1 && (await calRow.textContent()).includes("לא מחובר"), "Settings: the calendar, not connected");
await calRow.scrollIntoViewIfNeeded();
await page.screenshot({ path: `${out}/intake-settings.png` });
await calRow.tap();
await page.waitForTimeout(600);
ok(await page.locator("#sheet-intake[open]").count() === 1, "it opens the mail and calendar sheet");
await page.screenshot({ path: `${out}/intake-calendar-empty.png` });
await page.locator("#sheet-intake .intake-url").fill("not a link");
await page.locator("#sheet-intake .intake-paste .btn").tap();
await page.waitForTimeout(1100);
ok((await page.locator("#toast").textContent()).includes("לא קישור של יומן"), "a wrong link says so");
await page.locator("#sheet-intake .intake-url").fill("https://calendar.google.com/calendar/ical/tomer%40gmail.com/private-abc/basic.ics");
await page.locator("#sheet-intake .intake-paste .btn").tap();
await page.waitForTimeout(1500);
ok((await page.locator("#toast").textContent()).includes("היומן מחובר"), "connected");
ok((await page.locator("#sheet-intake").textContent()).includes("מחובר · Google Calendar"), "the sheet shows it connected");
const leadSel = page.locator('#sheet-intake select[aria-label="להזכיר"]');
ok(await leadSel.count() === 1 && await leadSel.inputValue() === "60", "an hour before, by default");
await page.screenshot({ path: `${out}/intake-calendar-connected.png` });
const dentist = await title("תור לרופא שיניים");
ok(dentist?.source === "calendar", "the events are notes from the calendar");
await page.locator("#sheet-intake #intake-mail").scrollIntoViewIfNeeded();
await page.locator("#sheet-intake .btn", { hasText: "יצירת סקריפט ל־Gmail" }).tap();
await page.waitForTimeout(800);
const script = await page.locator("#sheet-intake .intake-script").textContent();
ok(/const NUDNIK_CODE = "ndm-demo-/.test(script) && script.includes("/intake/mail") && script.includes("function setup()"), "the Gmail script, with its code");
await page.screenshot({ path: `${out}/intake-mail-script.png` });
await page.evaluate(() => document.querySelector("#sheet-intake .sheet-bar .circle-btn").click());
await page.waitForTimeout(400);
ok((await page.locator("#view-settings .row", { hasText: "מיילים מ־Gmail" }).textContent()).includes("מחכה לסקריפט"), "Gmail waits for the script");
// the note: marked on its row, and in it
await page.evaluate(() => window.nudnikDemo.navigate(() => { window.nudnikDemo.S.tab = "home"; window.nudnikDemo.S.homeDay = null; }));
await page.waitForTimeout(300);
await page.evaluate(() => window.nudnikDemo.openDetail(window.nudnikDemo.S.reminders.find((r) => r.title === "תור לרופא שיניים").id));
await page.waitForTimeout(500);
ok((await page.locator("#sheet-detail .meta-foot").textContent()).includes("מהיומן"), "the note says it came from the calendar");
await page.evaluate(() => document.querySelector("#sheet-detail .circle-btn.primary").click());
await page.waitForTimeout(400);
// an email's note links back to it
await page.evaluate(async () => {
  const { reminders } = await window.nudnikDemo.api.createReminders([{
    title: "לשלם לחברת החשמל", notes: "412 ₪, עד יום חמישי 10.12", due_at: "2026-12-06T16:00:00.000Z",
    source: "mail", source_link: "https://mail.google.com/mail/u/0/#all/18c4f2a9b0d1e2f0",
  }]);
  window.nudnikDemo.S.reminders.push(...reminders);
  window.nudnikDemo.render();
});
await page.waitForTimeout(300);
const mailRow = page.locator("#view-home .rrow", { hasText: "לשלם לחברת החשמל" }).first();
ok(await mailRow.count() === 1 && (await mailRow.textContent()).includes("מהמייל"), "an email's note is marked on its row");
await page.screenshot({ path: `${out}/intake-home.png` });
await page.evaluate(() => window.nudnikDemo.openDetail(window.nudnikDemo.S.reminders.find((r) => r.title === "לשלם לחברת החשמל").id));
await page.waitForTimeout(500);
ok(await page.locator('#sheet-detail a[href="https://mail.google.com/mail/u/0/#all/18c4f2a9b0d1e2f0"]').count() === 1, "and opens the email in Gmail");
await page.screenshot({ path: `${out}/intake-mail-note.png` });
await page.evaluate(() => document.querySelector("#sheet-detail .circle-btn.primary").click());
await page.waitForTimeout(400);

console.log(errors.length ? `page errors: ${errors.join(" | ")}` : "no page errors");
console.log(fails ? `${fails} FAILED` : "all passed");
await browser.close();
server.close();
process.exit(fails ? 1 : 0);
