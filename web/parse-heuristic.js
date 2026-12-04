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

function nagLinesFor(title) {
  return [
    `רק מזכיר: ${title} 🙂`,
    "עדיין פתוח… זה לא יסתדר לבד",
    "אני ממשיך להציק עד שזה ייעשה",
    "נודניק מקצועי פה. רק לסמן בוצע ונשתוק 😇",
  ];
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
      priority: /דחוף|חייב|לא לשכוח/.test(piece) ? "high" : "normal",
      nag_every_min: null,
      nag_lines: nagLinesFor(title),
    };
  });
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

// Offline stand-in for the daily heads-up check: payments, events and appointments
// get one a few days or the evening before; everything else gets none.
const HEADS_UP_RULES = [
  [/לשלם|תשלום|להעביר|העברה|חשבון|ארנונה|צ׳ק|צ'ק|להפקיד/, "3", "לוודא שהכסף מוכן"],
  [/יום הולדת|חתונה|אירוע|מסיבה|ארוחת/, "3", "להכין מה שצריך לאירוע"],
  [/רופא|תור|בדיקת|טיסה|טסים|משלוח|טכנאי/, "1e", "להכין מה שצריך מראש"],
  [/דרכון|רישיון|ביטוח|לחדש/, "7", "להתחיל לטפל בזה"],
];
export function heuristicHeadsUp(items) {
  return items.map((it) => {
    const rule = HEADS_UP_RULES.find(([re]) => re.test(`${it.title} ${it.notes ?? ""}`));
    return rule
      ? { id: it.id, reason: "heuristic", heads_up: true, lead: rule[1], note: rule[2] }
      : { id: it.id, reason: "heuristic", heads_up: false, lead: null, note: null };
  });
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
