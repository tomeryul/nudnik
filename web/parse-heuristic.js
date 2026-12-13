// A rough, offline stand-in for Claude. Used only in demo mode (no server)
// and in local tests. The real app sends notes to Claude.

const CATS = [
  { name: "קניות", emoji: "🛒", color: "green", words: ["לקנות", "קניות", "סופר", "חלב", "לחם", "ביצים", "ירקות", "פירות", "מכולת", "שופרסל", "רמי לוי"] },
  { name: "בית", emoji: "🏠", color: "orange", words: ["לנקות", "כביסה", "כלים", "לתקן", "מטבח", "זבל", "אשפה", "לשטוף", "לסדר", "נורה", "אינסטלטור"] },
  { name: "עבודה", emoji: "💼", color: "blue", words: ["עבודה", "מייל", "פגישה", "דוח", "לקוח", "מצגת", "ישיבה", "זום", "הצעת מחיר", "בוס"] },
  { name: "בריאות", emoji: "🩺", color: "red", words: ["רופא", "תרופה", "כדור", "תור", "בדיקה", "מרפאה", "קופת חולים", "שיניים", "אימון", "חדר כושר"] },
  { name: "משפחה", emoji: "💛", color: "pink", words: ["אמא", "אבא", "סבתא", "סבא", "אחי", "אחותי", "ילדים", "הגן", "יום הולדת", "מתנה"] },
  { name: "כספים", emoji: "💳", color: "indigo", words: ["לשלם", "חשבון", "חשבונית", "בנק", "העברה", "ארנונה", "חשמל", "ביטוח", "מס "] },
  { name: "רכב", emoji: "🚗", color: "gray", words: ["רכב", "אוטו", "מוסך", "טסט", "דלק", "צמיגים", "חניה"] },
];

const NUM_WORDS = {
  "אחת": 1, "שתיים": 2, "שתים": 2, "שלוש": 3, "ארבע": 4, "חמש": 5, "שש": 6, "שבע": 7,
  "שמונה": 8, "תשע": 9, "עשר": 10, "אחת עשרה": 11, "שתים עשרה": 12,
};
const WEEKDAYS = ["ראשון", "שני", "שלישי", "רביעי", "חמישי", "שישי", "שבת"];

const pad = (n) => String(n).padStart(2, "0");

function fromLocal(local) {
  const [d, t] = local.split("T");
  const [y, m, day] = d.split("-").map(Number);
  const [hh, mm] = t.split(":").map(Number);
  return new Date(Date.UTC(y, m - 1, day, hh, mm));
}
function toLocal(date) {
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}T${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`;
}

function pickCategory(text, categories) {
  for (const c of CATS) {
    if (c.words.some((w) => text.includes(w))) {
      const existing = categories.find((e) => e.name === c.name);
      return existing
        ? { category_id: existing.id, new_category: null }
        : { category_id: null, new_category: { name: c.name, emoji: c.emoji, color: c.color } };
    }
  }
  const existing = categories.find((e) => e.name === "כללי");
  return existing
    ? { category_id: existing.id, new_category: null }
    : { category_id: null, new_category: { name: "כללי", emoji: "📌", color: "teal" } };
}

function parseWhen(text, nowLocal) {
  const now = fromLocal(nowLocal);
  let day = null; // Date at 00:00 (UTC-as-local)
  let hour = null;
  let minute = 0;
  let rest = text;
  const cut = (re) => { rest = rest.replace(re, " "); };

  let m = text.match(/בעוד\s+(חצי שעה|שעה|שעתיים|(\d+)\s*(דקות|דק׳|דק'|שעות))/);
  if (m) {
    let mins = 0;
    if (m[1] === "חצי שעה") mins = 30;
    else if (m[1] === "שעה") mins = 60;
    else if (m[1] === "שעתיים") mins = 120;
    else mins = Number(m[2]) * (m[3] === "שעות" ? 60 : 1);
    cut(m[0]);
    return { due: toLocal(new Date(now.getTime() + mins * 60000)), rest };
  }
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  if (/מחרתיים/.test(text)) { day = new Date(today.getTime() + 2 * 864e5); cut(/מחרתיים/); }
  else if (/מחר/.test(text)) { day = new Date(today.getTime() + 864e5); cut(/מחר/); }
  else if (/היום/.test(text)) { day = today; cut(/היום/); }
  else {
    const wd = WEEKDAYS.findIndex((w) => new RegExp(`(ב?יום )${w}(?![א-ת])`).test(text));
    if (wd >= 0) {
      let diff = (wd - now.getUTCDay() + 7) % 7;
      if (diff === 0) diff = 7;
      day = new Date(today.getTime() + diff * 864e5);
      cut(new RegExp(`(ב?יום )${WEEKDAYS[wd]}`));
    }
  }
  m = text.match(/(?:בשעה|ב-?|ב־)\s?(\d{1,2})(?::(\d{2}))?(?![\d])/);
  if (m) { hour = Number(m[1]); minute = Number(m[2] ?? 0); cut(m[0]); }
  else {
    for (const [w, n] of Object.entries(NUM_WORDS).reverse()) {
      if (new RegExp(`(ב|בשעה )${w}(?![א-ת])`).test(text)) { hour = n; cut(new RegExp(`(ב|בשעה )${w}`)); break; }
    }
  }
  const parts = [["בבוקר", 9], ["בצהריים", 13], ["אחר הצהריים", 16], ["אחה\"צ", 16], ["בערב", 19], ["בלילה", 21]];
  let partHour = null;
  for (const [w, h] of parts) if (text.includes(w)) { partHour = h; cut(w); }
  if (hour !== null && partHour !== null && partHour >= 13 && hour < 12) hour += 12;
  if (hour === null) hour = partHour;
  if (day === null && hour === null) return { due: null, rest };
  if (hour === null) hour = 9;
  if (day === null) {
    day = today;
    let cand = new Date(day.getTime() + hour * 36e5 + minute * 6e4);
    if (cand <= now && hour < 12 && partHour === null) cand = new Date(cand.getTime() + 12 * 36e5);
    if (cand <= now) cand = new Date(cand.getTime() + 864e5);
    return { due: toLocal(cand), rest };
  }
  return { due: toLocal(new Date(day.getTime() + hour * 36e5 + minute * 6e4)), rest };
}

/**
 * A list for one goal ("לארוז לחתונה: חליפה, גרביים, מטען", or a heading line and one item
 * per line): one reminder with subtasks. Null when the text isn't such a list.
 */
function listOf(text) {
  const lines = text.split("\n").map((l) => l.replace(/^\s*(?:[-*•·▪◦]|\d+[.)])\s*/, "").trim()).filter(Boolean);
  let head = null, items = [];
  if (lines.length >= 4) {
    head = lines[0].replace(/[:：]\s*$/, "");
    items = lines.slice(1);
  } else {
    const m = /^([^:\n]{2,60}):\s*([\s\S]+)$/.exec(text.trim());
    if (m) {
      head = m[1].trim();
      items = m[2].split(/[,\n]|\s+ו(?=[א-ת]{2,})/).map((x) => x.trim()).filter(Boolean);
    }
  }
  return head && items.length >= 3 ? { head, items: items.map((x) => x.replace(/[.]$/, "")) } : null;
}

const PLACE_WORDS = [
  [/כש(?:א|נ|מ)?גיע(?:ים|ה)? הביתה|כשאני בבית|כש(?:נחזור|חוזרים) הביתה/, "arrive:home"],
  [/כש(?:א|נ|י)?ו?צא(?:ים|ת)? מהבית|לפני שיוצאים מהבית|ביציאה מהבית/, "leave:home"],
  [/כש(?:א|נ|מ)?גיע(?:ים|ה)? ל(?:עבודה|משרד)/, "arrive:work"],
  [/כש(?:א|נ|י)?ו?צא(?:ים|ת)? מהעבודה|בדרך הביתה/, "leave:work"],
  [/כש(?:א|נ)?(?:נ|י)?כנס(?:ים|ת)? לאוטו|באוטו|בנסיעה/, "car"],
];

/** "כל יום", "כל יום ראשון", "כל שבוע", "כל חודש", "כל שנה": a rough repeat rule. */
function parseRepeat(text) {
  const wd = WEEKDAYS.findIndex((w) => new RegExp(`כל יום ${w}(?![א-ת])`).test(text));
  if (wd >= 0) return { rule: { freq: "weekly", every: 1, weekdays: [wd], hebrew: false }, cut: new RegExp(`כל יום ${WEEKDAYS[wd]}`) };
  const simple = [[/כל יום|כל בוקר|כל ערב/, "daily"], [/כל שבוע/, "weekly"], [/כל חודש/, "monthly"], [/כל שנה/, "yearly"]];
  for (const [re, freq] of simple) if (re.test(text)) return { rule: { freq, every: 1, weekdays: [], hebrew: false }, cut: re };
  return null;
}

export function heuristicParse(text, nowLocal, categories = []) {
  const list = listOf(text);
  if (list) {
    const when = parseWhen(list.head, nowLocal);
    const title = (when.due ? when.rest : list.head).replace(/\s+/g, " ").trim() || list.head;
    return [{
      title, notes: null, due_local: when.due, repeat: null, hebrew_date: null, place: null,
      ...pickCategory(list.head, categories), priority: "normal", nag_every_min: null, subtasks: list.items,
    }];
  }
  const pieces = text
    .split(/[,\n]| וגם | ואז |\s+ו(?=ל[א-ת]{2,})/)
    .map((s) => s.trim())
    .filter((s) => s.length > 1);
  return pieces.map((piece0) => {
    let piece = piece0;
    const placeHit = PLACE_WORDS.find(([re]) => re.test(piece));
    if (placeHit) piece = piece.replace(placeHit[0], " ").trim();
    const rep = parseRepeat(piece);
    if (rep) piece = piece.replace(rep.cut, " ").trim();
    const when = placeHit ? { due: null, rest: piece } : parseWhen(piece, nowLocal);
    const title = (when.due ? when.rest : piece)
      .replace(/\s+/g, " ")
      .trim()
      .replace(/^(תזכיר לי|להזכיר לי|תזכורת|צריך|אני צריך|אני צריכה)\s+/, "")
      .replace(/\s*(בבוקר|בערב|בצהריים|בלילה)\s*$/, "")
      .replace(/\s+(עד|ב|ל|את|של|לפני|אחרי|ביום|בשעה)$/, "")
      .trim() || piece;
    return {
      title: title.charAt(0) === "ו" && title.charAt(1) === "ל" ? title.slice(1) : title,
      notes: null,
      due_local: when.due,
      repeat: rep && !placeHit ? rep.rule : null,
      hebrew_date: null,
      place: placeHit ? placeHit[1] : null,
      ...pickCategory(piece, categories),
      priority: priorityOf(piece),
      nag_every_min: null,
      subtasks: [],
    };
  });
}

// What is at stake, roughly as the instructions tell Claude: it sets how often it nags.
const HIGH = /דחוף|חייב|לא לשכוח|בהקדם|לשלם|תשלום|חשבון|קנס|ארנונה|תרופ|כדור|מרשם|רופא|תור ל|טיסה|רכבת|לאסוף את|מהגן|מבית הספר|דדליין|להגיש|הגשה|פגישה|מבחן/;
const LOW = /מתישהו|אם יהיה זמן|לא דחוף|כשיהיה זמן|לסדר את|לחשוב על|רעיון|לבדוק אולי/;
function priorityOf(text) {
  if (LOW.test(text)) return "low";
  return HIGH.test(text) && !/לקבוע תור|לקבוע פגישה/.test(text) ? "high" : "normal";
}

export function heuristicOrganize(reminders, categories = []) {
  const plan = { categories: [], assignments: [] };
  const keys = new Map();
  for (const r of reminders) {
    const pick = pickCategory(`${r.title} ${r.notes ?? ""}`, []);
    const name = pick.new_category.name;
    if (!keys.has(name)) {
      const key = `c${keys.size + 1}`;
      keys.set(name, key);
      const existing = categories.find((c) => c.name === name);
      plan.categories.push({ key, existing_id: existing?.id ?? null, ...pick.new_category });
    }
    plan.assignments.push({ reminder_id: r.id, category_key: keys.get(name) });
  }
  return plan;
}

// A rough stand-in for the command reader: "סיימתי …", "להזיז … למחר", "למחוק …".
const STEM = (w) => w.replace(/^(ו|ה|ל|ב|את)/, "").replace(/(ים|ות|תי)$/, "");
export function heuristicCommands(text, reminders, nowLocal) {
  const words = (t) => t.split(/[\s,.]+/).filter((w) => w.length >= 3).map(STEM).filter((w) => w.length >= 2);
  const actionOf = (t) => /^(?:\S+תי|\S+נו)(?=\s|$)/.test(t.trim()) || /בוצע/.test(t) ? "done"
    : /(?:תזיז|להזיז|תדחה|לדחות|דחה)/.test(t) ? "move"
    : /(?:תמחק|למחוק|מחק|תבטל|לבטל|בטל)/.test(t) ? "delete" : null;
  // "סיימתי עם X, ותזכיר לי Y": the first part acts on X, the rest is a new note.
  const parts = text.split(/[,\n]/).map((p) => p.trim()).filter(Boolean);
  const acting = parts.filter((p) => actionOf(p));
  const rest = parts.filter((p) => !actionOf(p)).map((p) => p.replace(/^ו(?=[א-ת])/, "")).join(", ") || null;
  const action = acting.length ? actionOf(acting[0]) : null;
  if (!action) return { actions: [], new_note: text };
  const tw = words(acting.join(" "));
  let best = null, score = 0;
  for (const r of reminders) {
    const n = words(r.title).filter((w) => tw.some((x) => x.includes(w) || w.includes(x))).length;
    if (n > score) { best = r; score = n; }
  }
  if (!best) return { actions: [], new_note: rest };
  let due = null;
  if (action === "move") {
    const time = best.due_local ? best.due_local.slice(11) : "09:00";
    const d = new Date(`${nowLocal.slice(0, 10)}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + 1);
    due = `${d.toISOString().slice(0, 10)}T${time}`;
  }
  return { actions: [{ reminder_id: best.id, action, due_local: due }], new_note: rest };
}

// Offline stand-in for a progress update ("עשיתי חצי, אמשיך בערב"): done when it
// says so without "half"/"almost"; a time it names; what is left after "נשאר".
export function heuristicProgress(text, reminder, nowLocal) {
  const t = text.trim();
  const partial = /(?:חצי|חלק|כמעט|התחלתי|באמצע|עוד לא|נשאר|מחכה)/.test(t);
  const done = !partial && /(?:סיימתי|סיימנו|גמרתי|בוצע|עשיתי את זה|הכל מוכן|שילמתי|שלחתי|קניתי)/.test(t);
  if (done) return { done: true, status: null, next_local: null };
  const now = fromLocal(nowLocal);
  const at = (days, hh, mm = 0) => {
    const d = new Date(now);
    d.setUTCDate(d.getUTCDate() + days);
    d.setUTCHours(hh, mm, 0, 0);
    return d;
  };
  let next = null;
  const inMin = /בעוד\s+(?:(חצי שעה)|(שעתיים)|(שעה)|(\d+)\s*דק)/.exec(t);
  if (inMin) next = new Date(now.getTime() + (inMin[1] ? 30 : inMin[2] ? 120 : inMin[3] ? 60 : Number(inMin[4])) * 60000);
  else if (/מחר/.test(t)) next = at(1, /בערב/.test(t) ? 19 : 9);
  else if (/בערב/.test(t)) next = at(0, 19);
  else if (/אחרי הצהריים/.test(t)) next = at(0, 16);
  else if (/מחכה/.test(t)) next = at(1, 10);
  if (next && next <= now) next = new Date(next.getTime() + 864e5);
  const left = /נשאר(?:ה|ו)?\s+(?:לי\s+)?(?:רק\s+)?([^,.]+)/.exec(t);
  const status = left ? `נשאר ${left[1].trim()}`.slice(0, 60) : t.split(/[,.]/)[0].slice(0, 60);
  return { done: false, status, said_when: Boolean(next) && !/מחכה/.test(t), next_local: next ? toLocal(next) : null };
}

// Offline stand-in for "תקוע?": a few plain steps, the first one tiny.
export function heuristicSteps(task) {
  const first = (task.open_items || [])[0] || task.title || "";
  return [`10 דקות רק להתחיל: ${first}`.slice(0, 60), "לרשום מה עוד חסר כדי לסיים", "לסגור את מה שנשאר", "לוודא שזה גמור ולסמן בוצע"];
}

// Offline stand-in for "לפרק לצעדים": plain steps, the first in an hour, then one a day at
// 19:00, the last one before the task's own time (the server checks the times again).
export function heuristicPlan(task, nowLocal) {
  const first = (task.open_items || [])[0] || task.title || "";
  const texts = [`רבע שעה להתחיל: ${first}`.slice(0, 60), "לרשום מה צריך ומה חסר", "לעשות את החלק הגדול", "לסגור את מה שנשאר"];
  const now = fromLocal(nowLocal);
  const day = (n) => toLocal(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + n, 19, 0)));
  const due = task.due_local || null;
  return texts.map((text, i) => {
    if (task.timed === false) return { text, when: null };
    let when = i === 0 ? toLocal(new Date(now.getTime() + 3600e3)) : day(i);
    if (due && when > due) when = i === texts.length - 1 ? due : null;
    return { text, when };
  });
}

// Offline stand-in for a question in the search: "מה יש לי מחר?", "מתי שילמתי ארנונה?",
// "תזיז את כל מה שבשישי לראשון". Matches days and words; no understanding beyond that.
export function heuristicAsk(question, reminders, nowLocal) {
  const t = question.trim();
  const today = nowLocal.slice(0, 10);
  const dayAt = (n) => toLocal(new Date(fromLocal(`${today}T00:00`).getTime() + n * 864e5)).slice(0, 10);
  const dmy = (local) => `${Number(local.slice(8, 10))}.${Number(local.slice(5, 7))}`;
  const open = reminders.filter((r) => !r.done_local);
  const weekdayOf = (date) => fromLocal(`${date}T00:00`).getUTCDay();
  const nextWeekday = (wd) => {
    for (let n = 0; n < 8; n++) if (weekdayOf(dayAt(n)) === wd) return dayAt(n);
    return dayAt(0);
  };
  // A move: "תזיז/תעביר/תדחה … (מ)שישי ל(יום) ראשון".
  if (/(?:תזיז|להזיז|תעביר|להעביר|תדחה|לדחות)/.test(t)) {
    const DAYS = [...WEEKDAYS, "היום", "מחר"];
    const dateOf = (d) => (d === "היום" ? dayAt(0) : d === "מחר" ? dayAt(1) : nextWeekday(WEEKDAYS.indexOf(d)));
    const from = new RegExp(`(?:ב|מ|של\\s)(?:יום\\s)?(${DAYS.join("|")})`).exec(t);
    const to = new RegExp(`ל(?:יום\\s)?(${WEEKDAYS.join("|")}|מחר)(?!\\S)`).exec(t);
    if (from && to) {
      const src = dateOf(from[1]);
      let dst = dateOf(to[1]);
      if (dst <= src) dst = toLocal(new Date(fromLocal(`${dst}T00:00`).getTime() + 7 * 864e5)).slice(0, 10);
      const moving = open.filter((r) => r.due_local?.startsWith(src));
      return {
        answer: moving.length ? `להעביר ${moving.length === 1 ? "תזכורת אחת" : `${moving.length} תזכורות`} מ${from[1]} ל${to[1]}, באותן השעות`
          : `אין תזכורות ביום ${from[1]}`,
        refs: moving.map((r) => r.handle),
        actions: moving.map((r) => ({ reminder: r.handle, action: "move", due_local: `${dst}T${r.due_local.slice(11)}` })),
      };
    }
  }
  // A day: "מה יש לי היום / מחר / ביום שלישי?"
  const wd = new RegExp(`(?:ב|ל)?יום\\s(${WEEKDAYS.join("|")})`).exec(t);
  const day = /מחרתיים/.test(t) ? [dayAt(2), "מחרתיים"] : /מחר/.test(t) ? [dayAt(1), "מחר"] : /היום/.test(t) ? [today, "היום"]
    : wd ? [nextWeekday(WEEKDAYS.indexOf(wd[1])), `ביום ${wd[1]}`] : null;
  if (day) {
    const on = open.filter((r) => r.due_local?.startsWith(day[0])).sort((a, b) => a.due_local.localeCompare(b.due_local));
    return {
      answer: on.length
        ? `${day[1]} יש ${on.length === 1 ? "דבר אחד" : `${on.length} דברים`}: ${on.slice(0, 3).map((r) => `${r.title} ב־${r.due_local.slice(11)}`).join(", ")}${on.length > 3 ? " ועוד" : ""}`
        : `${day[1]} פנוי, אין תזכורות`,
      refs: on.map((r) => r.handle),
      actions: [],
    };
  }
  // Anything else: the reminders that share a word with the question.
  const words = t.split(/[\s,.?!]+/).filter((w) => w.length >= 3).map(STEM).filter((w) => w.length >= 2 && !/^(מתי|איפה|כמה|יש|לי|מה)$/.test(w));
  const hits = reminders.filter((r) => words.some((w) => r.title.includes(w)));
  if (!hits.length) return { answer: "לא מצאתי תזכורת שמתאימה לזה", refs: [], actions: [] };
  const done = hits.filter((r) => r.done_local).sort((a, b) => b.done_local.localeCompare(a.done_local));
  const still = hits.filter((r) => !r.done_local);
  const parts = [];
  if (done.length) parts.push(`״${done[0].title}״ סומן בוצע ב־${dmy(done[0].done_local)}`);
  if (still.length) parts.push(`״${still[0].title}״ עוד פתוח${still[0].due_local ? `, ל־${dmy(still[0].due_local)} ב־${still[0].due_local.slice(11)}` : ""}`);
  return { answer: parts.join(". "), refs: [...done, ...still].map((r) => r.handle), actions: [] };
}
