// Early heads-ups ("תזכורת מוקדמת") without Claude. A reminder that needs getting
// ready (a flight, a doctor, a birthday, a payment, a form to hand in) gets one
// notification a day or more before, with a short line of what to prepare. Since
// Dec 5 2026 this is decided by the rules below, in code: no tokens, and right
// away, not in a daily check (tomer: notifications shouldn't spend Claude tokens).

import { fitLead, type Lead, leadsThatFit } from "./ai.ts";

export interface HeadsUpItem {
  id: string;
  title: string;
  notes: string | null;
  due_local: string; // YYYY-MM-DDTHH:mm
  repeat?: { freq?: string } | null;
}

export interface HeadsUpDecision {
  id: string;
  lead: Lead | null; // null: no heads-up
  note: string | null;
  reason: string;
}

const HE = "\\u05d0-\\u05ea";
/** Whole Hebrew words or phrases, each with up to three prefix letters ("לטיסה", "ובחתונה"). */
const words = (alts: string[]) =>
  new RegExp(`(?:^|[^${HE}])[והבכלמש]{0,3}(?:${alts.join("|")})(?=$|[^${HE}])`, "u");

// The reminder is itself the getting ready, or only books or changes the thing:
// "לקנות מתנה לנועה", "לקבוע תור לרופא", "להזמין טיסה", "לארוז לטיסה".
const PREP_START = new RegExp(
  `^\\s*(?:ל(?:קנות|הכין|ארוז|הזמין|קבוע|בטל|דחות|הזיז|ברר|בדוק|סדר|ארגן|שלוח|התקשר|תאם|חפש|בחור|אשר|כתוב|ענות|הדפיס|צלם|מצוא|תכנן)|לחדש תור)(?=$|[^${HE}])`,
  "u",
);

interface Rule {
  name: string;
  test: RegExp;
  lead: Lead;
  note: string;
  prep?: boolean; // also for a reminder that starts with a getting-ready verb
}

// First match wins, so the narrow ones come first.
const RULES: Rule[] = [
  {
    name: "passport",
    test: new RegExp(`(?:חידוש|לחדש).{0,12}(?:דרכון|ויזה|ויזת|תעודת זהות)|${words(["דרכון", "ויזה"]).source}`, "u"),
    lead: "14", note: "לקבוע תור ולהכין תמונה ומסמכים", prep: true,
  },
  {
    name: "renewal",
    test: /(?:חידוש|לחדש).{0,12}(?:רישיון|רשיון|ביטוח|מנוי|חוזה)/u,
    lead: "7", note: "להתחיל לטפל בחידוש", prep: true,
  },
  {
    name: "payment",
    test: new RegExp(
      `^\\s*(?:לשלם|להפקיד|תשלום)(?=$|[^${HE}])|^\\s*להעביר.{0,30}(?:כסף|₪|ש״ח|ש"ח|שקל|תשלום|בביט|בפייבוקס)|` +
        words(["ארנונה", "משכנתא", "שכר דירה", "שכירות", "שכר לימוד", "צ׳ק", "צ'ק", "המחאה", "קנס"]).source,
      "u",
    ),
    lead: "2", note: "לוודא שיש מספיק כסף בחשבון", prep: true,
  },
  {
    name: "flight",
    test: words(["טיסה", "טיסת", "טיסות", "לטוס", "טסים", "טס", "טסה", "נתב״ג", 'נתב"ג', "נתבג", "שדה התעופה", "נמל התעופה"]),
    lead: "1e", note: "לארוז ולהכין דרכון וכרטיסים",
  },
  {
    name: "trip",
    test: words(["חופשה", "חופשת", "נופש", "צימר", "מלון", "בית מלון", "טיול שנתי", "קמפינג", "סקי", "חו״ל", 'חו"ל']),
    lead: "2", note: "להתחיל לארוז ולסגור מה שחסר",
  },
  {
    name: "exam",
    test: words(["מבחן", "מבחנים", "בחינה", "בחינת", "בגרות", "בוחן", "פסיכומטרי"]),
    lead: "3", note: "להתחיל להתכונן ולחזור על החומר",
  },
  {
    name: "deadline",
    test: words(["להגיש", "הגשה", "הגשת", "דדליין", "מועד אחרון", "דוח שנתי", "דו״ח שנתי"]),
    lead: "2", note: "לאסוף את מה שצריך ולהתחיל", prep: true,
  },
  {
    name: "wedding",
    test: words(["חתונה", "חתונת", "בר מצווה", "בת מצווה", "בר מצוה", "בת מצוה", "אירוסין", "חינה", "שבע ברכות"]),
    lead: "3", note: "לקנות מתנה ולבדוק מה לובשים",
  },
  {
    name: "birthday",
    test: words(["יום הולדת", "יומולדת", "יום־הולדת", "יום נישואין", "יום נישואים", "מסיבת הפתעה"]),
    lead: "3", note: "לקנות מתנה",
  },
  {
    name: "guests",
    test: words(["אורחים", "ארוחת שישי", "ארוחת חג", "ליל הסדר", "סדר פסח", "מארחים", "לארח", "על האש", "מנגל"]),
    lead: "1", note: "לתכנן מה מגישים ולקנות מה שחסר",
  },
  {
    name: "interview",
    test: words(["ראיון", "ראיון עבודה"]),
    lead: "1e", note: "להתכונן לראיון ולבחור מה ללבוש",
  },
  {
    name: "doctor",
    test: words([
      "רופא", "רופאה", "רופא שיניים", "רופאת", "שיננית", "בדיקת דם", "בדיקות דם", "בדיקת", "בדיקות", "אולטרסאונד",
      "רנטגן", "סי טי", "MRI", "ממוגרפיה", "קופת חולים", "מרפאה", "מרפאת", "פיזיותרפיה", "אורתודנט", "חיסון",
    ]),
    lead: "1e", note: "להכין הפניה, כרטיס קופה ושאלות",
  },
  {
    name: "office",
    test: words(["משרד הפנים", "ביטוח לאומי", "מס הכנסה", "עורך דין", "עורכת דין", "עו״ד", "רואה חשבון", "נוטריון", "רשות המסים", "בית משפט", "דיון"]),
    lead: "1e", note: "להכין את המסמכים ותעודת זהות",
  },
  {
    name: "delivery",
    test: words(["טכנאי", "שליח", "משלוח", "התקנה", "התקנת", "הובלה", "מובילים", "אינסטלטור", "חשמלאי", "שיפוצניק", "מתקין"]),
    lead: "1e", note: "לוודא שמישהו בבית ולפנות מקום",
  },
  {
    name: "visit",
    test: words(["תור", "טיפול"]),
    lead: "1e", note: "לבדוק איך מגיעים ומה להביא",
  },
];

const STOP = new Set([
  "את", "של", "עם", "על", "אל", "אצל", "לפני", "אחרי", "יום", "הולדת", "יומולדת", "תור", "מחר", "היום", "גם", "עוד",
  "כל", "זה", "זאת", "אני", "שלי", "שלו", "שלה", "ללכת", "מה", "צריך", "להביא",
]);
const PREFIX = /^[והבכלמש]{1,2}(?=[א-ת]{3})/u;
/** The words that say what a reminder is about, without prefix letters ("לנועה" → "נועה"). */
function keyWords(text: string): Set<string> {
  const out = new Set<string>();
  for (const w of text.split(/[^א-תA-Za-z0-9״"'׳]+/u)) {
    if (w.length < 3 || STOP.has(w)) continue;
    const stem = w.replace(PREFIX, "");
    if (stem.length >= 3 && !STOP.has(stem)) out.add(stem);
  }
  return out;
}

/**
 * Whether another open reminder already is the getting ready for this one: "לקנות מתנה
 * לנועה" covers "יום הולדת לנועה", "לארוז לטיסה" covers "טיסה לאתונה".
 */
function coveredBy(it: HeadsUpItem, others: { title: string }[]): string | null {
  const mine = keyWords(it.title);
  if (!mine.size) return null;
  for (const o of others) {
    if (!PREP_START.test(o.title)) continue;
    for (const w of keyWords(o.title)) if (mine.has(w)) return o.title;
  }
  return null;
}

/** The rule for one reminder, before timing: what to get ready and how early, or why nothing. */
export function headsUpRule(it: HeadsUpItem): { rule: Rule | null; reason: string } {
  // Routine comes back the same way every time: nothing new to get ready (a yearly birthday is not routine).
  const freq = it.repeat?.freq;
  if (freq && freq !== "yearly") return { rule: null, reason: "חוזרת" };
  const text = `${it.title} ${it.notes ?? ""}`;
  const prepStart = PREP_START.test(it.title);
  for (const rule of RULES) {
    if (!rule.test.test(it.title) && !(rule.name !== "visit" && rule.name !== "payment" && rule.test.test(text))) continue;
    if (prepStart && !rule.prep) return { rule: null, reason: "היא עצמה ההכנה" };
    return { rule, reason: rule.name };
  }
  return { rule: null, reason: "אין מה להכין" };
}

/**
 * Which reminders get an early heads-up, how early and with what line. `others` are
 * the user's other open reminders (to see when the getting ready is already one).
 */
export function planHeadsUps(items: HeadsUpItem[], nowLocal: string, others: { id?: string; title: string }[] = []): HeadsUpDecision[] {
  return items.map((it) => {
    const { rule, reason } = headsUpRule(it);
    if (!rule) return { id: it.id, lead: null, note: null, reason };
    const covered = coveredBy(it, others.filter((o) => o.id !== it.id));
    if (covered) return { id: it.id, lead: null, note: null, reason: `כבר יש: ${covered}` };
    const lead = fitLead(rule.lead, leadsThatFit(it.due_local, nowLocal));
    return lead
      ? { id: it.id, lead, note: rule.note, reason }
      : { id: it.id, lead: null, note: null, reason: "מאוחר מדי" };
  });
}
