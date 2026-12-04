// Claude does the thinking: turning a typed/dictated note into reminders,
// grouping them into categories, and writing the escalating nag lines.
//
// Runs on Claude Haiku 5.5, a small fast model. So the prompts explain why each
// field matters, walk through the steps, and show worked examples, and the code
// does the fiddly parts: it hands the model short handles (c1, r1, …) instead of
// UUIDs and maps them back, and it rolls a time that already passed today to
// tomorrow.
import Anthropic from "npm:@anthropic-ai/sdk@1.14.0";
import { HEBREW_MONTH_NAMES, nextHebrewDate } from "./calendar.ts";
import { addDays } from "./time.ts";

export const MODEL = Deno.env.get("CLAUDE_MODEL") ?? "claude-haiku-5-5";
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
const EFFORTS: Effort[] = ["low", "medium", "high", "xhigh", "max"];
export const isEffort = (x: unknown): x is Effort => EFFORTS.includes(x as Effort);
const effortFromEnv = (name: string, fallback: Effort): Effort => {
  const v = Deno.env.get(name);
  return isEffort(v) ? v : fallback;
};
export const PARSE_EFFORT = effortFromEnv("CLAUDE_PARSE_EFFORT", "medium");
export const ORGANIZE_EFFORT = effortFromEnv("CLAUDE_ORGANIZE_EFFORT", "medium");
// A whole pasted conversation. Tried on real chats: "low" finds the same tasks as
// "medium", with less noise, in about half the time (20-40 s instead of a minute).
export const CHAT_EFFORT = effortFromEnv("CLAUDE_CHAT_EFFORT", "low");
// Thinking stays on for chats: without it the model is 3x faster but erratic (3
// tasks in one run, 23 noisy ones in the next). CLAUDE_CHAT_THINKING=off switches it off.
export const CHAT_THINKING = Deno.env.get("CLAUDE_CHAT_THINKING") !== "off";
export const HEADS_UP_EFFORT = effortFromEnv("CLAUDE_HEADS_UP_EFFORT", "medium");

export const COLORS = [
  "red", "orange", "yellow", "green", "mint", "teal", "cyan",
  "blue", "indigo", "purple", "pink", "brown", "gray",
] as const;
export const NAG_CHOICES = [0, 5, 10, 15, 30, 60, 120] as const;
/** Places an iPhone Shortcuts automation can report (see the place route in app.ts). */
export const PLACES = ["arrive:home", "leave:home", "arrive:work", "leave:work", "car"] as const;
export type Place = typeof PLACES[number];

export class AiError extends Error {
  constructor(public code: string, message?: string) {
    super(message ?? code);
  }
}

export function aiConfigured(): boolean {
  return Boolean(Deno.env.get("ANTHROPIC_API_KEY")) || Deno.env.get("NUDNIK_FAKE_AI") === "1";
}

let client: Anthropic | null = null;
function anthropic(): Anthropic {
  const apiKey = Deno.env.get("ANTHROPIC_API_KEY");
  if (!apiKey) throw new AiError("ai_unavailable", "ANTHROPIC_API_KEY is not set");
  client ??= new Anthropic({ apiKey, timeout: 120_000, maxRetries: 1 });
  return client;
}

export interface AiUsage {
  input_tokens: number; // the prompt, without what was read from or written to the cache
  output_tokens: number; // the answer, thinking included
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

/**
 * Gets the tokens of every call to Claude, also one whose answer is then thrown
 * away (cut off, refused, not JSON): those tokens are paid for too. app.ts writes
 * them to nudnik.ai_usage, and Settings shows the totals.
 */
export type Meter = (model: string, usage: AiUsage) => Promise<void> | void;

interface PriceCard {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number; // 5-minute cache
}
/**
 * List prices in $ per million tokens (platform.claude.com/docs/en/about-claude/pricing,
 * December 2026). Claude Haiku 5.5 has a second card for a prompt over 100,000 tokens,
 * cache reads and writes included; each call is priced on its own.
 */
const PRICES: Record<string, { card: PriceCard; long?: { over: number; card: PriceCard } }> = {
  "claude-haiku-5-5": {
    card: { input: 0.10, output: 0.50, cache_read: 0.01, cache_write: 0.125 },
    long: { over: 100_000, card: { input: 0.50, output: 2.50, cache_read: 0.05, cache_write: 0.625 } },
  },
  "claude-sonnet-5-5": { card: { input: 2, output: 10, cache_read: 0.10, cache_write: 2.50 } },
  "claude-opus-5-5": { card: { input: 4, output: 20, cache_read: 0.20, cache_write: 5 } },
};
const pricesOf = (model: string) =>
  PRICES[model] ?? Object.entries(PRICES).find(([id]) => model.startsWith(`${id}-`))?.[1] ?? null;

/** The everyday price card of a model ($ per million tokens), or null when it isn't listed here. */
export function priceCard(model: string): PriceCard | null {
  return pricesOf(model)?.card ?? null;
}

/** What one call cost at list price, in dollars. Null for a model without a known price. */
export function costUsd(model: string, u: AiUsage): number | null {
  const p = pricesOf(model);
  if (!p) return null;
  const read = u.cache_read_input_tokens ?? 0;
  const write = u.cache_creation_input_tokens ?? 0;
  const c = p.long && u.input_tokens + read + write > p.long.over ? p.long.card : p.card;
  return (u.input_tokens * c.input + read * c.cache_read + write * c.cache_write + u.output_tokens * c.output) / 1e6;
}

const nullable = (schema: Record<string, unknown>) => ({ anyOf: [schema, { type: "null" }] });

const NEW_CATEGORY_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["name", "emoji", "color"],
  properties: {
    name: { type: "string", description: "One or two words, in the language of the note" },
    emoji: { type: "string", description: "Exactly one emoji" },
    color: { type: "string", enum: [...COLORS] },
  },
};

const REPEAT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["freq", "every", "weekdays", "hebrew"],
  properties: {
    freq: { type: "string", enum: ["daily", "weekly", "monthly", "yearly"] },
    every: { type: "integer", description: "1, or 2 for every other one, or the number said" },
    weekdays: { type: "array", items: { type: "integer" }, description: "weekly only: 0 = Sunday … 6 = Saturday; otherwise []" },
    hebrew: { type: "boolean", description: "yearly by the Hebrew calendar" },
  },
};

const HEBREW_DATE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["day", "month"],
  properties: {
    day: { type: "integer", description: "1 to 30" },
    month: { type: "string", enum: [...HEBREW_MONTH_NAMES] },
  },
};

const PARSE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["reminders"],
  properties: {
    reminders: {
      type: "array",
      description: "One entry per distinct task in the note",
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "title", "notes", "due_local", "repeat", "hebrew_date", "place", "category", "new_category",
          "priority", "nag_every_min", "nag_lines",
        ],
        properties: {
          title: { type: "string", description: "Short, actionable, no date, time, repeat or place words" },
          notes: nullable({ type: "string" }),
          due_local: nullable({ type: "string", description: "Local wall-clock time YYYY-MM-DDTHH:mm, or null" }),
          repeat: nullable(REPEAT_SCHEMA),
          hebrew_date: nullable(HEBREW_DATE_SCHEMA),
          place: nullable({ type: "string", enum: [...PLACES] }),
          category: nullable({ type: "string", description: "Handle of an existing category, like c1, or null" }),
          new_category: nullable(NEW_CATEGORY_SCHEMA),
          priority: { type: "string", enum: ["low", "normal", "high"] },
          nag_every_min: nullable({ type: "integer", enum: [...NAG_CHOICES] }),
          nag_lines: { type: "array", items: { type: "string" }, description: "Exactly 4 escalating lines" },
        },
      },
    },
  },
};

// A whole conversation: the model first lists every message that may hold a task,
// in its visible answer, then writes the reminders. A small model misses far fewer
// tasks this way than when it reads a long chat and answers at once.
const CHAT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["candidates", "reminders"],
  properties: {
    candidates: {
      type: "array",
      description: "Every message that may hold a task, in chat order, before leaving anything out",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["quote", "task", "keep"],
        properties: {
          quote: { type: "string", description: "A few words of the message, as written" },
          task: { type: "string", description: "What needs doing, from the user's side" },
          keep: { type: "boolean", description: "false only when the rules leave it out" },
        },
      },
    },
    reminders: PARSE_SCHEMA.properties.reminders,
  },
};

const PARSE_SYSTEM = `You are the brain of "נודניק" (Nudnik), a Hebrew reminders app. The user types or dictates a quick note, and you turn it into reminder cards. The app shows your cards to the user to confirm. Then, at each reminder's time, the app sends a push notification, and it keeps nagging every few minutes until the user taps "בוצע" (done). Everything you write ends up on the user's screen or lock screen, so it must be short, natural and correct.

# How to work

1. Read the whole note. Dictated notes can contain speech-recognition mistakes: fix obvious ones and drop filler ("אממ", "כאילו", "תזכיר לי ש…", "תרשום ש…"), but never change the meaning or invent details.
2. Split the note into tasks: one reminder per distinct thing to do. "לקנות חלב ולהתקשר לאמא" is two reminders. Details of one task stay in that one reminder. A shopping list for one trip is one reminder ("לקנות חלב, ביצים ולחם"); when the list is long, the title is "קניות בסופר" and the items go in notes.
3. Fill in every field below for each reminder, then check each one against its rules.

# Fields

## title
- Short and actionable, in the language of the note (usually Hebrew), at most about 60 characters.
- Usually starts with a verb in the infinitive: "להתקשר לאמא", "לשלם חשבון חשמל", "לקבוע תור לרופא שיניים".
- Keep the names, places and objects from the note. Leave out every date and time word ("מחר", "בשמונה", "בעוד שעה"): the time goes in due_local. Leave out repeat words ("כל יום", "כל שבוע") and the place trigger ("כשאגיע הביתה") too: they go in repeat and place.

## notes
- Details worth keeping that don't fit in the title: items to buy, an address, a phone number, a link, an amount, a deadline. Otherwise null.
- Never repeat the title here, and never explain your own choices, guesses or doubts here: notes are only for the user's details.

## due_local
When to send the first notification, as local wall-clock time "YYYY-MM-DDTHH:mm". The user message gives NOW and a calendar of the coming days with their weekday names. Read dates and weekdays from that calendar; don't work them out yourself.
- No time cue at all in the note → null. Never invent a time.
- "בעוד X" (in X) → NOW plus X: "בעוד רבע שעה" +15 minutes, "בעוד חצי שעה" +30, "בעוד שעה" +60, "בעוד שעתיים" +120, "בעוד יומיים" two days from now at the same time.
- A time without a date → its next occurrence: today if it is still after NOW, otherwise tomorrow.
- A bare hour with no morning or evening cue ("בשלוש", "ב-8", "בשבע"): people don't mean the middle of the night, so never pick a time between 00:00 and 06:59 unless the note says so ("לפנות בוקר", "שלוש בלילה").
  - 1 to 6 mean the afternoon, 13:00 to 18:00: today if still after NOW, otherwise tomorrow. At NOW 15:31, "ב-3" is 15:00 tomorrow and "בחמש" is 17:00 today.
  - 7 to 11 mean the next time the clock shows that hour, morning or evening. At NOW 15:00, "בשבע" is 19:00 today. At NOW 20:30, "בשמונה" is 08:00 tomorrow.
  - 12 means 12:00. Hours 13 to 23 and times like "14:30" or "8:15 בבוקר" mean exactly what they say.
- Parts of the day: "בבוקר" 09:00, "בצהריים" 13:00, "אחר הצהריים" or "אחה״צ" 16:00, "בערב" 19:00, "בלילה" 21:00. "הבוקר" / "הערב" / "הלילה" mean today's.
- A day with no time → 09:00 that day, or the part of the day mentioned ("מחר בערב" → tomorrow at 19:00).
- Day words: "היום" today, "מחר" tomorrow, "מחרתיים" the day after tomorrow. A weekday name ("ביום שלישי", "בשלישי") → the next such day after today. "בשבוע הבא" with no day → the day marked "השבוע הבא" in the calendar (the coming Sunday). "בסוף השבוע" or "בסופ״ש" → the day marked "סוף השבוע" in the calendar (the coming Friday, which can be tomorrow).
- A calendar date ("ב-15", "ב-15.12", "ב-15 לדצמבר") → that date, this month or year if it is still ahead, otherwise the next one.
- A holiday ("לפני פסח", "בערב ראש השנה", "בחנוכה", "אחרי החגים"): read its date from the holiday list in the user message. "לפני <holiday>" is a deadline on the day before its eve (ערב). "אחרי החגים" in the autumn is the day after שמיני עצרת.
- A deadline ("עד מחר בצהריים", "לפני יום חמישי") is not the reminder time: remind early enough to act. Use 09:00 on the deadline day, or 3 hours before the deadline time if that is earlier. Put the deadline itself in notes ("עד מחר ב-13:00").
- The result must be later than NOW.

## repeat
For a task that comes back on a schedule. Otherwise null, which is most notes.
- Only when the note says it repeats: "כל יום", "כל בוקר", "כל ערב", "כל שבוע", "כל יום ראשון", "בימים א׳ וג׳", "כל שבועיים", "כל חודש", "כל 1 לחודש", "פעם בחודש", "כל שנה", "כל שנה ב-12.3", "יום הולדת" with "כל שנה", "אזכרה" or "יארצייט".
- freq: "daily", "weekly", "monthly" or "yearly". "כל בוקר" / "כל ערב" are daily. "כל יום חול" / "בימי חול" are weekly on [0,1,2,3,4].
- every: 1, or 2 for "כל יומיים", "כל שבועיים", "כל חודשיים", or the number said ("כל 3 חודשים" → monthly, every 3).
- weekdays: weekly only, the days said, 0 = Sunday to 6 = Saturday ("כל יום שני וחמישי" → [1,4]). For "כל שבוע" with no day, [] (the day of due_local). Not weekly → [].
- hebrew: true only for a yearly date of the Hebrew calendar: a Hebrew date (with hebrew_date), a holiday, a "יום הולדת עברי", an "אזכרה" or "יארצייט". Otherwise false.
- due_local is the first time it happens: "כל יום ראשון ב-9" → the coming Sunday at 09:00; "כל 1 לחודש" → the next 1st at 09:00; "כל בוקר ב-8" → the next 08:00. No hour said → 09:00, or the part of the day ("כל ערב" → 19:00).

## hebrew_date
- When the note gives a date of the Hebrew calendar ("בט״ו בשבט", "בי״ז בתמוז", "בכ׳ באלול"): day is 1 to 30 and month is one of the listed month names; plain "אדר" is "אדר". The app turns it into the right day, so due_local only has to carry the hour (on today's date). Otherwise null.
- A holiday is not a hebrew_date: holidays are in the list in the user message. Only a yearly reminder on a holiday ("כל שנה בחנוכה להדליק נרות") needs its Hebrew date: ראש השנה 1 תשרי, יום כיפור 10 תשרי, סוכות 15 תשרי, חנוכה 25 כסלו, ט״ו בשבט 15 שבט, פורים 14 אדר, פסח 15 ניסן, ל״ג בעומר 18 אייר, שבועות 6 סיוון.

## place
For a task tied to arriving at or leaving a place, instead of a time. The user's phone tells the app when it happens. Otherwise null.
- "כשאגיע הביתה", "כשאני בבית", "כשנחזור הביתה" → "arrive:home".
- "כשאצא מהבית", "לפני שיוצאים מהבית", "ביציאה מהבית" → "leave:home".
- "כשאגיע לעבודה", "כשאגיע למשרד", "בעבודה" → "arrive:work".
- "כשאצא מהעבודה", "בדרך הביתה" → "leave:work".
- "כשאכנס לאוטו", "באוטו", "כשאני נוסע", "בנסיעה" → "car".
- With a place, due_local is null: the reminder waits for the place. A day word that came with it ("מחר כשאגיע הביתה") goes in notes.

## category and new_category
Categories are the folders the user browses.
- If one of the user's existing categories fits, set category to its handle (like "c2") and new_category to null. Prefer an existing category whenever it reasonably fits.
- Otherwise set category to null and propose new_category with a name, one emoji and a color. The name is one or two words that will collect more tasks like this one. Good defaults: קניות 🛒 green, בית 🏠 orange, עבודה 💼 blue, בריאות 🩺 red, משפחה ❤️ pink, רכב 🚗 indigo, כספים 💳 teal, סידורים 📋 purple, לימודים 📚 cyan, חברים 🍻 yellow, ילדים 🧸 mint. A clear project or event can get its own category ("יום הולדת לנועה" 🎂, "מעבר דירה" 📦).
- Never use vague names like "כללי", "שונות", "משימות" or "תזכורות".
- Reminders from the same note that belong together share one category: the same handle, or exactly the same new_category.

## priority
- "high" only when the note signals urgency or a hard deadline: "דחוף", "חייב", "לא לשכוח!", "בהקדם", "עד מחר".
- "low" for nice-to-haves: "אם יהיה זמן", "מתישהו", "לא דחוף".
- Otherwise "normal".

## nag_every_min
- Only when the user says how often to nag: "תציק לי כל 5 דקות" → 5, "כל רבע שעה" → 15, "כל חצי שעה" → 30, "כל שעה" → 60, "רק פעם אחת" or "בלי להציק" → 0. Use the nearest allowed value.
- Otherwise null, and the user's default applies.

## nag_lines
Exactly 4 notification lines, sent one after another while the user keeps ignoring the reminder. They escalate: (1) a friendly nudge, (2) a gentle reminder, (3) cheeky and persistent, (4) a funny, over-the-top nudnik who refuses to give up.
- In the language of the note, at most 70 characters each, about this specific task, at most one emoji each, and not just the title repeated.
- Warm and playful. Never rude, insulting, guilt-tripping or passive-aggressive.
- The app doesn't know the user's gender, and Hebrew verbs that address someone are gendered. So never use a verb or pronoun aimed at the user: no "אתה" / "את", no future or imperative forms like "תתקשר", "תסיים", "שתאשר", "תעשה", "בוא נ…". Use instead:
  - the infinitive: "רק להתקשר ולסמן בוצע";
  - the impersonal plural: "מתקשרים?", "סוגרים את זה?", "יוצאים לסופר?";
  - the task or its objects as the subject: "אמא מחכה לטלפון", "החשבון לא ישלם את עצמו";
  - the nudnik talking about itself: "אמשיך להזכיר", "לא אפסיק", "אני פה".
- Each reminder gets its own fresh lines, built from its own details (who, what, where, why it matters). Vary the wording and the jokes between reminders: don't reuse stock phrases or the example lines below.

One example of the tone and the escalation, for "להתקשר לאמא" (don't copy it):
"אמא תשמח לשמוע קול. מתקשרים? 📞" / "עדיין לא דיברנו עם אמא, וזה שתי דקות" / "אמשיך להזכיר עד שאמא תקבל טלפון 😅" / "אמא, טלפון, בוצע. שלוש מילים ואני נעלם"

# Worked examples

Example 1
NOW: 2026-05-12 20:30, Tuesday. Existing categories: c1 🛒 קניות, c2 💼 עבודה.
Note: "אממ תזכיר לי מחר בבוקר לקנות חלב וביצים, ולהתקשר לאמא בשמונה. ודחוף לשלוח לדני את המצגת עד מחר בצהריים"
Three reminders:
- "לקנות חלב וביצים": due 2026-05-13T09:00 (מחר בבוקר); category "c1"; priority normal.
- "להתקשר לאמא": due 2026-05-13T08:00 (a bare 8 at 20:30 → the next 8 o'clock is tomorrow morning); category null, new_category משפחה ❤️ pink; priority normal.
- "לשלוח לדני את המצגת": notes "עד מחר ב-13:00"; due 2026-05-13T09:00 (deadline day at 09:00 is earlier than 3 hours before 13:00); category "c2"; priority high (דחוף).

Example 2
NOW: 2026-05-14 10:05, Thursday. Existing categories: none.
Note: "בעוד רבע שעה להוציא את הכביסה, ותציק לי כל חצי שעה. בשבוע הבא לקבוע תור לרופא שיניים ולחדש מרשם לכדורים"
Three reminders:
- "להוציא את הכביסה": due 2026-05-14T10:20; new_category בית 🏠 orange; nag_every_min 30.
- "לקבוע תור לרופא שיניים": due 2026-05-17T09:00 (בשבוע הבא → the coming Sunday, from the calendar); new_category בריאות 🩺 red.
- "לחדש מרשם לכדורים": due 2026-05-17T09:00; the same new_category בריאות 🩺 red.

Example 3
NOW: 2026-05-19 13:40, Tuesday. Existing categories: c1 🏠 בית.
Note: "לקנות מתנה לנועה ליום הולדת ולהזמין עוגה. ומתישהו לסדר את המחסן"
Three reminders, none with a time cue, so all three have due null:
- "לקנות מתנה לנועה": new_category יום הולדת לנועה 🎂 pink.
- "להזמין עוגה ליום ההולדת של נועה": the same new_category יום הולדת לנועה 🎂 pink.
- "לסדר את המחסן": category "c1"; priority low (מתישהו).

Example 4
NOW: 2026-05-12 20:30, Tuesday. Existing categories: c1 🛒 קניות, c2 🩺 בריאות.
Note: "כל בוקר בשמונה לקחת כדור, כשאגיע הביתה להוציא את הכביסה, וכל שנה בי״ח בתשרי יום הולדת לסבתא"
Three reminders:
- "לקחת כדור": due 2026-05-13T08:00; repeat daily, every 1, weekdays [], hebrew false; category "c2".
- "להוציא את הכביסה": due null; place "arrive:home"; new_category בית 🏠 orange.
- "יום הולדת לסבתא": hebrew_date day 18, month "תשרי"; due 2026-05-12T09:00 (the app sets the day); repeat yearly, every 1, weekdays [], hebrew true; new_category משפחה ❤️ pink.
In Examples 1 to 3 repeat, hebrew_date and place are null.

These examples show the reasoning only. Always fill all the fields, including 4 nag_lines for every reminder.`;

// Added to the parse instructions when the note comes from an iPhone Shortcut.
const SHARED_SYSTEM = `

# Notes from the iPhone Shortcut
This note did not come from the app's compose box but from an iPhone Shortcut. Either the user dictated it to Siri, and then it reads like any other note, or the user shared something from another app with the share sheet: a chat message, an email, a web page, a list, or a screenshot (attached as a picture).
- The user shared it to remember to act on it. Find what the user needs to do, and when, and make reminders by all the rules above.
- A shared message is often written by someone else, to the user: "תביא מחר את המסמכים", "הפגישה נדחתה ליום שלישי ב-10". Turn it into the user's own task ("להביא את המסמכים") and keep who asked in the title or notes ("דני ביקש").
- An appointment or event at a set time (a doctor, a meeting, a class, a flight, a delivery): the title names the event ("תור לרופא שיניים"), due_local is 1 hour before it starts (3 hours before a flight; 5 minutes from NOW if that time already passed), and notes hold the exact time and place ("ביום שלישי ב-10:00, הרצל 5, תל אביב").
- A bill, a payment or a form with a due date is a deadline (see due_local). Keep the amount and the due date in notes.
- Copy useful details exactly into notes: addresses, phone numbers, codes, amounts, links. Never copy a whole message. Write a date in notes as its weekday from the calendar and the date ("יום שבת 5.12 ב-08:15").
- Give a task its context in the title when it would be unclear alone: "להגיד לדנה על הארוחה אצל סבתא", not "להגיד לדנה".
- Ignore what is not for the user to do: ads, signatures, greetings, small talk, and a screenshot's status bar, clock and app buttons.
- When nothing in it is a clear task, still make one reminder to deal with it, with a short title that says what it is about ("לחזור להודעה של דני", "לקרוא את הכתבה על חיסכון לפנסיה") and due_local null.`;

// Added to the parse instructions when the text is a whole conversation.
export const CHAT_SYSTEM = `

# A whole conversation
This time the text is not a note but a chat conversation the user copied or shared: messages between the user and someone else (a partner, family, friends, a work group), sometimes with a name and a date on every line, often without. The user wants every open task in it as a reminder, so nothing that was asked or agreed in the chat gets forgotten. Your reminders replace reading the chat again, so missing a task is the worst mistake.

## How to work
Your answer has two lists, filled in this order.
1. "candidates": go through the chat from top to bottom, message by message, and add every message that may hold a task: a request, an offer, a plan, a chore, a payment, a purchase, a question that waits for an answer or a decision, a follow-up ("מה עם…?"), and anything that "צריך" to happen. For each one: quote a few words of the message as written, say the task from the user's side together with any time it has (worked out to a date when the line carries one), and set keep to false only when the rules below leave it out. When in doubt, keep it.
2. "reminders": one reminder per kept task, merging candidates about the same thing. Every kept candidate must end up in a reminder.

## Who is who
- The user is one of the people in the chat. A header like "הודעות מנועה" or a name at the top is the other person. When lines carry no names, read them as a back-and-forth; you don't need to know who wrote each line. In a group chat with names, the user is usually the one the others ask by name ("יואב, אתה יכול…?").
- Make a reminder for each thing the user was asked to do, said they would do, or that the user and the other person need to do or settle together: buy, order, pay, transfer, call, check, fix, book, prepare, bring, follow up, answer, decide.
- When someone asks the user to remind them of something, the task is to remind them: "תזכיר לי לחתום על הטופס" from דני → "להזכיר לדני לחתום על הטופס".
- When the other person will do something themselves but waits for an answer from the user first (when, how much, which number), the user's task is to give that answer: "מתי צריך להעביר לצלם? אני אעביר מהחשבון שלי" → "להגיד לנועה מתי להעביר את התשלום לצלם".
- A question that waits for the user's answer or decision is a task: "איזה צבע אתה רוצה לווילונות?" → "להחליט עם נועה על צבע הווילונות". So is a follow-up question: "מה עם הזיכוי מהחנות?" → "לבדוק מה עם הזיכוי מהחנות".
- A task the other person will clearly do alone is not the user's ("אני אסדר את התמונות באלבום"), but the user's part in it is ("…ואתה תשלח לי את הקבצים?" → "לשלוח לנועה את הקבצים לאלבום"). When it isn't clear who will do it ("צריך להחליף נורה במרפסת, אני אעשה את זה אחר כך"), include it: an extra reminder is deleted in a second, a missed one is lost.
- Write everything from the user's side, in titles and in notes. In the other person's messages "אני", "שלי" and "אצלי" are them: "אמא שלי תבוא" from נועה is "אמא של נועה תבוא", "מהחשבון שלי" is "מהחשבון של נועה". "אתה", "שלך" and "אצלך" in their messages are the user. Titles and notes are the user's own notes to self, so they never say "שלי", "שלך", "אתה" or "לך": name the person ("של נועה") or leave the possessive out ("החברים שלך שלא אישרו" → "לברר מי מהחברים לא אישר הגעה").

## What to leave out
- Small talk, feelings, jokes, compliments, greetings, emojis, photos, stickers, videos, voice messages, locations, reactions and app invitations.
- Questions about that very moment ("מה אתה עושה?", "מתי אתה חוזר?", "סגרת את החלון?"), requests for right then ("יכול לפתוח לי את הדלת?") and the other person's doubts about that day ("אני מתלבטת אם לקחת מעיל"): they were handled in the chat itself.
- Pleas to answer ("תענה לי", "לא ענית לי"): not a task of their own, they make the request they refer to "high".
- Information with nothing to do ("השארתי לך אוכל במקרר"), and anything the chat shows was already done, answered or cancelled.
- Tasks nobody asked for or offered: don't invent follow-ups (driving someone to an appointment another person already booked).

## How to write them
- One reminder per task. When the same task comes up several times, one reminder collects all its details.
- Things to buy: whenever anyone in the chat asks to buy something or add it to the shopping list, there is one shopping reminder ("קניות לבית") and its notes list every item asked for anywhere in the chat: when one message asks for milk and a later one for bread and basil, the notes are "חלב, לחם, בזיליקום". Checking a past purchase (a refund, a receipt against the bill) is a separate task, not part of the shopping list.
- The title must make sense on its own a week later: the action and its object, with the context from the chat ("לשלם לצלם באשראי של נועה", "להעביר לאחי 300 ₪ על המתנה לאבא"), never a vague "לענות לנועה", "לענות על ההודעות" or "לבדוק את זה". When someone asks for answers, the reminder is the specific question they asked.
- A place mentioned in the chat is usually where a task happens, not a task of its own: "נלך אחר כך לסניף ברמת אביב" goes in the notes of the bank errand it belongs to.
- notes: the details needed to do it, in a few words: amounts, which account or card, who to call, places, dates, and "מהשיחה עם <name>" when the name is known. Never copy whole messages.
- Tasks that belong to one project or event (a wedding, a move, a renovation, a trip) all share one category named after it: its payments and vendors, its bank errands, its documents, its guests and RSVPs.
- priority "high" when the chat presses: "היום!!", "חייב", "דחוף", "לא ענית לי", or the same request repeated.

## Times in a chat
Work out each task's time from the message it came from.
- Lines that carry their own date (exports like "[1.12.2026, 09:03] נועה: …") make every day word in them exact: count from that line's date, not from NOW. "עד יום ראשון" in a line from Tuesday 1.12 is Sunday 6.12, "ביום שלישי ב-10:00" is Tuesday 8.12 at 10:00, "מחר בבוקר" in a line from 3.12 is 4.12 at 09:00. A full date in a message ("לפני ה-15.12") is exact too. Set due_local for every such time that is still ahead of NOW: a deadline ("עד…", "לפני…") at 09:00 on the last day to do it, an appointment a little before it starts.
- Lines without dates: "היום", "מחר", "בחמישי" or "הערב" mean that day of the chat, which may already be over. Count them from NOW only in the last few messages of the chat ("היום" with no hour: one hour from NOW, or 09:00 if that is later). Otherwise due_local is null, and the time words go in the notes of the task they belong to ("בשישי הבא", "עד יוני"), even when they came in a nearby message.

If the text turns out to be one person's own note or list and not a conversation, handle it like any other note. If the chat has no task at all, return one reminder to go over it ("לעבור על השיחה עם נועה") with due_local null.`;

// ------------------------------------------------------------ נודניק לשניים

/** The two names, for a user who shares נודניק with a partner. */
export interface PartnerNames {
  me: string | null; // the user's own name, when set
  partner: string;
}

export const ASSIGNEES = ["me", "partner", "both"] as const;
export type Assignee = typeof ASSIGNEES[number];
export const isAssignee = (x: unknown): x is Assignee => ASSIGNEES.includes(x as Assignee);

/** The reminder schema with an "assignee" field, used only when the user has a partner. */
function withAssignee(schema: Record<string, any>): Record<string, unknown> {
  const s = structuredClone(schema);
  const items = s.properties.reminders.items;
  items.properties.assignee = {
    type: "string",
    enum: [...ASSIGNEES],
    description: "Who does it and gets the nags: me (the user), partner, or both",
  };
  items.required = [...items.required, "assignee"];
  return s;
}

/** Added to the instructions when the user shares נודניק with a partner. */
export function partnerSystem(names: PartnerNames, chat: boolean): string {
  const p = names.partner;
  const me = names.me;
  const meName = me ?? "the user's name";
  const base = `

# Two people: the user${me ? ` (${me})` : ""} and ${p}
The user shares נודניק with ${p}, their partner. Each of them has their own phone and their own list. A reminder can be handed to ${p}: then it shows up on ${p}'s phone, and ${p} gets its notifications and nags until it's done. So every reminder has an "assignee":
- "me": the user does it. This is the default: use it whenever the text doesn't clearly hand the task to ${p}.
- "partner": ${p} does it. Only when the text says so: the user asks to remind ${p} ("תזכיר ל${p} לקנות חלב", "להזכיר ל${p} להתקשר לגן") or names ${p} as the one to do it ("משימה ל${p}: לאסוף את החבילה", "${p} אחראי על הכביסה", "${p} אחראית על הכביסה").
- "both": the two of them together: something to decide, choose or plan together, or that they do as a pair ("להחליט ביחד על הצלם", "לבחור יחד מתנה לאמא", "שנינו צריכים לחתום אצל עורך הדין"). Both are nagged, and either one can close it.
- A task about ${p} is not a task for ${p}: "לקנות מתנה ל${p}", "לאסוף את ${p} מהרכבת" and "להזמין ל${p} תור" are the user's ("me").

A "partner" reminder is read by ${p}, in ${p}'s own app. Write its title and notes for ${p}: the action in the infinitive, without ${p}'s name ("תזכיר ל${p} לקנות חלב" → title "לקנות חלב", assignee "partner"). Where the user is part of the task, name the user (${me ? `"${me}"` : meName}) instead of words like "me" or "you": "לאסוף את ${me ?? "X"} מהרכבת". Its nag_lines speak to ${p} in the same gender-neutral way.`;
  if (!chat) return base;
  return base + `

## Who committed, in a conversation
When the conversation is between the user and ${p} (a header or the names show ${p}, maybe with an emoji, a nickname or a surname, like "${p} ❤️"; or the chat has exactly two people), split its tasks between them by who took them on:
- what the user said they would do, offered to do, or was asked to do → "me";
- what ${p} said they would do ("אני אזמין", "עליי", "אני אדבר איתם"), offered to do, or was asked to do by the user → "partner";
- what the two of them still need to decide or settle together → "both".
This replaces the rule above that leaves out a task the other person will do alone: in a chat with ${p}, keep that task, with assignee "partner", and write it for ${p}: "אני אזמין את הצלם" from ${p} is "להזמין את הצלם". In ${p}'s messages "אני", "שלי" and "אצלי" are ${p}, so "אמא שלי" in a task for ${p} is just "אמא". The notes of a "partner" reminder say "מהשיחה עם ${me ?? "<the user's name>"}" instead of "מהשיחה עם ${p}".
Lines that start with ${p}'s name are ${p}'s${me ? `; lines that start with "${me}" or another name for the user are the user's` : ""}. When the lines carry no names and you can't tell who said a line, or nobody took a chore on, use "me": the user hands it over before saving.
In a conversation with anyone else (family, friends, work), every reminder is "me", unless the chat itself hands something to ${p} by name.`;
}

const CHAT_MARKERS =
  /(?:^|\n)\s*(?:\[?\d{1,2}[./]\d{1,2}[./]\d{2,4},? \d{1,2}:\d{2}|[📷🎤📹📍💟]|Sent an? (?:photo|sticker|video)|Reacted |Voice message|<Media omitted>|(?:image|sticker|video|audio|GIF) omitted|המדיה לא נכללה|הודעה זו נמחקה)/gu;

// "אמא: מי מביא את הכיסאות?" — a line that starts with who wrote it.
const SPEAKER = /^\s*([^\s:\d][^:\n]{0,24}):\s+\S/;

/** A pasted or shared conversation, as opposed to a note the user wrote. */
export function looksLikeChat(text: string): boolean {
  const lines = text.split("\n").filter((l) => l.trim());
  if (lines.length < 6) return false;
  if ((text.match(CHAT_MARKERS) ?? []).length >= 3) return true;
  // Half the lines or more start with a name, and at least two people talk. A note
  // with a label on each line ("קניות: חלב") passes too; the chat instructions then
  // read it as a note.
  const names = lines.map((l) => SPEAKER.exec(l)?.[1].trim()).filter(Boolean);
  if (names.length * 2 >= lines.length && new Set(names).size >= 2) return true;
  return lines.length >= 15 && text.length >= 500;
}

// Lines that say only "a photo was here" (with or without an export's date and name): nothing to read.
const MEDIA_LINE = new RegExp(
  String.raw`^\s*(?:(?:\[[^\]]{6,30}\]|\d{1,2}[./]\d{1,2}[./]\d{2,4},? \d{1,2}:\d{2}(?::\d{2})?(?: ?[AP]M)? -)\s*[^:\n]{1,40}:\s*)?` +
    String.raw`[\u200e\u200f]?(?:[📷🎤📹💟📍]\s*)?` +
    String.raw`(?:Sent an? (?:photo|sticker|video|GIF|attachment)|Voice message(?: \(\d+:\d+\))?|Reacted .{1,8} to .{1,40}|Sharing live location|` +
    String.raw`<Media omitted>|(?:image|sticker|video|audio|GIF|document) omitted|<attached: [^>]+>|<המדיה לא נכללה>|הודעה זו נמחקה|This message was deleted)\s*$`,
  "iu",
);

export const MAX_NOTE = 4000;
export const MAX_CHAT = 30000;

/** What the model reads: a note from its start, a conversation from its latest part. */
export function noteForModel(input: string): { text: string; chat: boolean; cut: boolean } {
  const text = input.replace(/\r\n?/g, "\n").trim();
  if (!looksLikeChat(text)) return { text: text.slice(0, MAX_NOTE), chat: false, cut: text.length > MAX_NOTE };
  const kept = text.split("\n").filter((l) => !MEDIA_LINE.test(l)).join("\n").replace(/\n{3,}/g, "\n\n");
  if (kept.length <= MAX_CHAT) return { text: kept, chat: true, cut: false };
  const tail = kept.slice(-MAX_CHAT);
  return { text: tail.slice(tail.indexOf("\n") + 1), chat: true, cut: true };
}

export interface ExistingCategory {
  id: string;
  name: string;
  emoji: string | null;
}

export interface ParsedRepeat {
  freq: "daily" | "weekly" | "monthly" | "yearly";
  every: number;
  weekdays: number[];
  hebrew: boolean;
}

export interface ParsedReminder {
  title: string;
  notes: string | null;
  due_local: string | null;
  repeat: ParsedRepeat | null;
  hebrew_date: { day: number; month: string } | null;
  place: Place | null;
  category_id: string | null;
  new_category: { name: string; emoji: string; color: string } | null;
  priority: "low" | "normal" | "high";
  nag_every_min: number | null;
  nag_lines: string[];
  assignee?: Assignee; // only for a user with a partner
}

type RawReminder = Omit<ParsedReminder, "category_id"> & { category: string | null };
export interface ChatCandidate {
  quote: string;
  task: string;
  keep: boolean;
}

const HE_WEEKDAYS = ["ראשון", "שני", "שלישי", "רביעי", "חמישי", "שישי", "שבת"];
const EN_WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export interface NowInfo {
  local: string; // YYYY-MM-DDTHH:mm
  weekday: number; // 0 = Sunday
  tz: string;
  upcoming: { date: string; weekday: number }[]; // the next days, starting tomorrow
  hebrew?: string; // today's Hebrew date, "כ״ג כסלו תשפ״ז"
  holidays?: string[]; // "- 2027-04-21 (Wed) ערב פסח", the coming year (calendar.ts)
}

export function describeNow(now: NowInfo): string {
  const [date, time] = now.local.split("T");
  const days = [{ date, weekday: now.weekday }, ...now.upcoming];
  // The coming Friday (today if it is Friday) and the coming Sunday, computed here, not by the model.
  const weekend = days.findIndex((d) => d.weekday === 5);
  const nextWeek = days.findIndex((d, i) => i > 0 && d.weekday === 0);
  const lines = days.map((d, i) => {
    const marks = [
      i === 0 ? "היום (today)" : i === 1 ? "מחר (tomorrow)" : i === 2 ? "מחרתיים (day after tomorrow)" : "",
      i === weekend ? "סוף השבוע (the weekend)" : "",
      i === nextWeek ? "השבוע הבא (next week)" : "",
    ].filter(Boolean);
    return `- ${d.date}, יום ${HE_WEEKDAYS[d.weekday]} (${EN_WEEKDAYS[d.weekday]})${marks.length ? ` = ${marks.join(", ")}` : ""}`;
  });
  return [
    `NOW: ${date} ${time}, יום ${HE_WEEKDAYS[now.weekday]} (${EN_WEEKDAYS[now.weekday]}). Time zone: ${now.tz}.` +
    (now.hebrew ? ` Hebrew date: ${now.hebrew}.` : ""),
    "",
    "Calendar:",
    ...lines,
    ...(now.holidays?.length ? ["", "Holidays in Israel, the coming year:", ...now.holidays] : []),
  ].join("\n");
}

/** Short handles (c1, c2, …) for existing categories, so the model never copies a UUID. */
function categoryHandles(categories: ExistingCategory[]) {
  const toId = new Map<string, string>();
  const lines = categories.map((c, i) => {
    const handle = `c${i + 1}`;
    toId.set(handle, c.id);
    return `- ${handle}: ${c.emoji ? `${c.emoji} ` : ""}${c.name}`;
  });
  return { toId, text: lines.length ? lines.join("\n") : "(none yet)" };
}

export type ImageType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";
export interface SharedImage {
  media_type: ImageType;
  data: string; // base64
}

async function callJson<T>(opts: {
  system: string;
  user: string | Anthropic.Beta.BetaContentBlockParam[];
  schema: Record<string, unknown>;
  effort: Effort;
  maxTokens: number;
  thinking?: boolean; // false: no hidden thinking (default: the model's own adaptive thinking)
  meter?: Meter;
}): Promise<{ data: T; usage: AiUsage }> {
  let res;
  try {
    // No `fallbacks`: Claude Haiku 5.5 has no server-side fallback.
    res = await anthropic().beta.messages.create({
      model: MODEL,
      max_tokens: opts.maxTokens,
      system: opts.system,
      messages: [{ role: "user", content: opts.user }],
      ...(opts.thinking === false ? { thinking: { type: "disabled" as const } } : {}),
      output_config: {
        effort: opts.effort,
        format: { type: "json_schema", schema: opts.schema },
      },
    });
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) throw new AiError("ai_auth", "Anthropic API key was rejected");
    if (e instanceof Anthropic.PermissionDeniedError) throw new AiError("ai_auth", e.message);
    if (e instanceof Anthropic.RateLimitError) throw new AiError("ai_rate_limited", e.message);
    if (e instanceof Anthropic.APIError) throw new AiError("ai_error", `${e.status ?? ""} ${e.message}`);
    throw new AiError("ai_error", String(e));
  }
  const usage: AiUsage = {
    input_tokens: res.usage?.input_tokens ?? 0,
    output_tokens: res.usage?.output_tokens ?? 0,
    cache_read_input_tokens: res.usage?.cache_read_input_tokens ?? 0,
    cache_creation_input_tokens: res.usage?.cache_creation_input_tokens ?? 0,
  };
  if (opts.meter) {
    // Counted before the answer is checked: a cut-off or refused answer was paid for too.
    try {
      await opts.meter(res.model || MODEL, usage);
    } catch (e) {
      console.error("usage: not recorded", e);
    }
  }
  if (res.stop_reason === "refusal") throw new AiError("ai_refused");
  if (res.stop_reason === "max_tokens") throw new AiError("ai_truncated");
  const text = res.content
    .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
    .map((b) => b.text)
    .join("");
  try {
    return { data: JSON.parse(text) as T, usage };
  } catch {
    throw new AiError("ai_bad_output", text.slice(0, 200));
  }
}

async function fakeModule() {
  const path = Deno.env.get("NUDNIK_FAKE_AI_MODULE");
  if (!path) throw new AiError("ai_unavailable");
  return await import(path);
}

const LOCAL_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;

/** A time that already passed today almost always means tomorrow ("להתקשר בשמונה" said at 20:30). */
export function rollPastToday(due: string | null, now: NowInfo): string | null {
  if (!due || !LOCAL_RE.test(due) || due >= now.local) return due;
  const [date, time] = due.split("T");
  if (date !== now.local.slice(0, 10) || !now.upcoming[0]) return due;
  const minutes = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  // A few minutes late is just "now" (fires right away); further back means tomorrow.
  if (minutes(now.local.slice(11)) - minutes(time) <= 10) return due;
  return `${now.upcoming[0].date}T${time}`;
}

/** A Hebrew date from the model becomes the next matching day; the hour stays (09:00 when there is none). */
export function withHebrewDate(
  due: string | null,
  hd: { day: number; month: string } | null | undefined,
  now: NowInfo,
): string | null {
  if (!hd) return due;
  const next = nextHebrewDate(Number(hd.day), String(hd.month ?? ""), now.local.slice(0, 10));
  if (!next) return due;
  const time = due && LOCAL_RE.test(due) ? due.slice(11) : "09:00";
  return `${next.date}T${time}`;
}

export async function parseNote(
  text: string,
  now: NowInfo,
  categories: ExistingCategory[],
  opts: {
    effort?: Effort;
    system?: string;
    shared?: boolean;
    image?: SharedImage;
    chat?: boolean; // a whole conversation (see noteForModel): find every task in it
    chatSystem?: string; // try a change to the conversation instructions before deploying it
    thinking?: boolean; // chats only: override CLAUDE_CHAT_THINKING
    partner?: PartnerNames; // the user shares נודניק with a partner: each reminder gets an assignee
    partnerSystem?: string; // try a change to the partner instructions before deploying it
    meter?: Meter;
  } = {},
): Promise<{ reminders: ParsedReminder[]; usage: AiUsage | null; candidates?: ChatCandidate[] }> {
  if (Deno.env.get("NUDNIK_FAKE_AI") === "1") {
    const m = await fakeModule();
    const reminders: ParsedReminder[] = await m.heuristicParse(text, now.local, categories);
    if (opts.partner?.partner) {
      // Local development only: "תזכיר לדקל …" goes to the partner.
      const toPartner = text.includes(`ל${opts.partner.partner}`);
      for (const r of reminders) r.assignee = toPartner ? "partner" : "me";
    }
    return { reminders, usage: null };
  }
  const cats = categoryHandles(categories);
  const head = `${describeNow(now)}\n\nThe user's existing categories:\n${cats.text}\n\n`;
  const shared = opts.shared || Boolean(opts.image);
  const label = opts.chat
    ? `A conversation ${shared ? "shared through the iPhone Shortcut" : "pasted into the app"}`
    : shared
    ? `Shared through the iPhone Shortcut${opts.image ? " (the picture is attached above)" : ""}`
    : "Note";
  const note = `${label}:\n"""\n${text || "(no text, only the picture)"}\n"""`;
  const user: string | Anthropic.Beta.BetaContentBlockParam[] = opts.image
    ? [
      { type: "image", source: { type: "base64", media_type: opts.image.media_type, data: opts.image.data } },
      { type: "text", text: head + note },
    ]
    : head + note;
  const partner = opts.partner?.partner ? opts.partner : null;
  const schema = opts.chat ? CHAT_SCHEMA : PARSE_SCHEMA;
  const { data, usage } = await callJson<{ reminders: RawReminder[]; candidates?: ChatCandidate[] }>({
    system: (opts.system ?? PARSE_SYSTEM) + (shared ? SHARED_SYSTEM : "") +
      (opts.chat ? opts.chatSystem ?? CHAT_SYSTEM : "") +
      (partner ? opts.partnerSystem ?? partnerSystem(partner, Boolean(opts.chat)) : ""),
    user,
    schema: partner ? withAssignee(schema) : schema,
    effort: opts.effort ?? (opts.chat ? CHAT_EFFORT : PARSE_EFFORT),
    maxTokens: opts.chat ? 32000 : 12000,
    thinking: opts.chat ? opts.thinking ?? CHAT_THINKING : undefined,
    meter: opts.meter,
  });
  const reminders = (data.reminders ?? []).map(({ category, assignee, ...r }) => ({
    ...r,
    category_id: category ? cats.toId.get(category.trim()) ?? null : null,
    due_local: rollPastToday(withHebrewDate(r.due_local, r.hebrew_date, now), now),
    ...(partner ? { assignee: isAssignee(assignee) ? assignee : "me" as Assignee } : {}),
  }));
  return { reminders, usage, candidates: data.candidates };
}

// ---------------------------------------------------------------- commands
//
// "סיימתי עם החשמל", "להזיז את הרופא לחמישי", "תמחק את התור": a message about
// reminders the user already has. Read only when the text sounds like one (a
// cheap check in code), so plain notes cost nothing extra.

// First-person past ("שילמתי", "התקשרתי", "סיימנו") or a verb that changes a reminder.
const COMMAND_HINT = new RegExp(
  String.raw`(?:^|[\s,.!?:;"'])(?:[\u05d0-\u05ea]{2,}(?:תי|נו)|בוצע|בוצעה|נעשה|נעשתה|` +
    String.raw`ת?(?:ל)?הזיז|תזיז|להזיז|תדחה|לדחות|דחה|תעביר את|להעביר את ה|תקדים|להקדים|` +
    String.raw`תמחק|למחוק|מחק|תבטל|לבטל|בטל|אל תזכיר|לא צריך|לא רלוונטי|תסמן|לסמן|סמן)(?=$|[\s,.!?:;"'])`,
  "u",
);

/** True when a note may be about existing reminders (and is worth the command reader). */
export function looksLikeCommand(text: string): boolean {
  const t = text.trim();
  return t.length > 0 && t.length <= 600 && COMMAND_HINT.test(t);
}

const COMMAND_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["actions", "new_note"],
  properties: {
    actions: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["reminder", "action", "due_local"],
        properties: {
          reminder: { type: "string", description: "Handle of an existing reminder, like r2" },
          action: { type: "string", enum: ["done", "move", "delete"] },
          due_local: nullable({ type: "string", description: "move only: the new local time YYYY-MM-DDTHH:mm" }),
        },
      },
    },
    new_note: nullable({ type: "string", description: "The parts that are new things to remember, as written, or null" }),
  },
};

const COMMAND_SYSTEM = `You read short messages for "נודניק" (Nudnik), a Hebrew reminders app that nags until a reminder is marked done. The user typed or dictated a message (often to Siri). It may be about reminders the user already has, which are listed with handles (r1, r2, …), and it may also hold new things to remember.

# What to do
Go through the message part by part:
1. The user did it: "סיימתי עם…", "שילמתי…", "קניתי…", "התקשרתי ל…", "עשיתי…", "<something> בוצע", "לסמן … כבוצע" → action "done" on that reminder.
2. The user wants it at another time: "להזיז / לדחות / להעביר את … ל…", "… ביום חמישי במקום", "להקדים את …", "תזכיר לי על … רק מחר" → action "move", with the new time in due_local.
3. The user doesn't need it any more: "למחוק / לבטל את …", "… כבר לא רלוונטי", "לא צריך יותר …" → action "delete".
4. Anything else is a new thing to remember. Copy it, exactly as written, into new_note. Leave out of new_note the parts you turned into actions. When nothing is new, new_note is null; when the whole message is new, actions is [] and new_note is the whole message.

# Rules
- Act only on a reminder that the message clearly means, even in other words: "שילמתי את החשמל" is "לשלם חשבון חשמל", "דיברתי עם אמא" is "להתקשר לאמא". When two reminders fit, choose the overdue one, or else the one due soonest.
- A message about something done that matches no reminder: nothing to do, leave it out of both.
- A task to remember is new even when its verb can also mean a change: "להעביר לדני 200 ש״ח" and "לבטל את המנוי לנטפליקס" are new tasks unless a listed reminder is exactly that and the user asks to change it.
- A reminder already "done" can't be done again.
- due_local for "move" is local wall-clock time "YYYY-MM-DDTHH:mm", read from NOW and the calendar: "מחר" → tomorrow at the reminder's current hour (09:00 when it has none); "בעוד שעה" → NOW plus 60 minutes; "בערב" → 19:00; "בבוקר" → 09:00; a weekday → the next such day at the reminder's current hour; "לשבוע הבא" → the day marked השבוע הבא at the reminder's current hour. It must be later than NOW.

# Example
NOW: 2026-12-03 18:00, Thursday. Reminders:
- r1: לשלם חשבון חשמל · 2026-12-03 09:00 (overdue)
- r2: להתקשר לאמא · 2026-12-03 19:00
- r3: לקבוע תור לרופא שיניים · no time
Message: "שילמתי את החשמל ותזיז את אמא למחר. וגם לקנות במבה לילדים"
Answer: actions r1 done; r2 move 2026-12-04T19:00. new_note "לקנות במבה לילדים".
Message: "קבעתי תור לרופא" → r3 done, new_note null.
Message: "להעביר לדני 200 שקל מחר" → actions [], new_note "להעביר לדני 200 שקל מחר".`;

export interface ExistingReminder {
  id: string;
  title: string;
  due_local: string | null; // YYYY-MM-DDTHH:mm in the user's time zone
  overdue: boolean;
  repeat: string | null; // its label, "כל יום ראשון"
  place: string | null;
}

export interface CommandAction {
  reminder_id: string;
  action: "done" | "move" | "delete";
  due_local: string | null;
}

export async function readCommands(
  text: string,
  now: NowInfo,
  reminders: ExistingReminder[],
  opts: { effort?: Effort; system?: string; meter?: Meter } = {},
): Promise<{ actions: CommandAction[]; new_note: string | null; usage: AiUsage | null }> {
  if (Deno.env.get("NUDNIK_FAKE_AI") === "1") {
    const m = await fakeModule();
    if (m.heuristicCommands) return { ...m.heuristicCommands(text, reminders, now.local), usage: null };
    return { actions: [], new_note: text, usage: null };
  }
  const byHandle = new Map<string, ExistingReminder>();
  const list = reminders.map((r, i) => {
    const handle = `r${i + 1}`;
    byHandle.set(handle, r);
    const when = r.due_local ? r.due_local.replace("T", " ") : r.place ? `waits for a place (${r.place})` : "no time";
    return `- ${handle}: ${r.title} · ${when}${r.overdue ? " (overdue)" : ""}${r.repeat ? ` · repeats ${r.repeat}` : ""}`;
  }).join("\n");
  const { data, usage } = await callJson<{
    actions: { reminder: string; action: CommandAction["action"]; due_local: string | null }[];
    new_note: string | null;
  }>({
    system: opts.system ?? COMMAND_SYSTEM,
    user: `${describeNow(now)}\n\nThe user's open reminders:\n${list || "(none)"}\n\nMessage:\n"""\n${text}\n"""`,
    schema: COMMAND_SCHEMA,
    effort: opts.effort ?? PARSE_EFFORT,
    maxTokens: 4000,
    meter: opts.meter,
  });
  const seen = new Set<string>();
  const actions: CommandAction[] = [];
  for (const a of data.actions ?? []) {
    const r = byHandle.get(String(a.reminder ?? "").trim());
    if (!r || seen.has(r.id) || !["done", "move", "delete"].includes(a.action)) continue;
    const due = a.action === "move" && a.due_local && LOCAL_RE.test(a.due_local) && a.due_local > now.local ? a.due_local : null;
    if (a.action === "move" && !due) continue;
    seen.add(r.id);
    actions.push({ reminder_id: r.id, action: a.action, due_local: due });
  }
  const rest = typeof data.new_note === "string" && data.new_note.trim() ? data.new_note.trim() : null;
  return { actions, new_note: rest, usage };
}

const ORGANIZE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["categories"],
  properties: {
    categories: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["existing", "name", "emoji", "color", "reminders"],
        properties: {
          existing: nullable({ type: "string", description: "Handle of the existing category this reuses, like c1, or null" }),
          name: { type: "string" },
          emoji: { type: "string", description: "Exactly one emoji" },
          color: { type: "string", enum: [...COLORS] },
          reminders: {
            type: "array",
            items: { type: "string" },
            description: "Handles of the reminders in this category, like r1",
          },
        },
      },
    },
  },
};

const ORGANIZE_SYSTEM = `You are the organizer of "נודניק" (Nudnik), a Hebrew reminders app. The user tapped "סידור מחדש" (organize). You get all their open reminders and their current categories (the folders they browse), and you propose a clean set of categories with every reminder placed in exactly one of them. The user reviews your proposal before it is applied.

# How to work

1. Read every reminder and decide what it is about.
2. Build the category list. Group reminders that share:
   - an errand or a place: קניות, סופר, בית מרקחת;
   - a project or an event: שיפוץ המטבח, יום הולדת לנועה, מעבר דירה;
   - an area of life: עבודה, בריאות, רכב, כספים, משפחה, ילדים, בית, לימודים.
   Aim for categories a person recognizes at a glance. Usually 3 to 10, fewer when there are only a few reminders. A category with a single reminder is fine only when nothing else is related.
3. Keep what already works. When an existing category fits, reuse it: put its handle (like "c2") in "existing". You may improve its name or emoji a little, but keep it recognizable. If two existing categories mean the same thing, merge them: reuse one of them and move all their reminders into it. A new category has existing null.
4. Put every reminder handle (r1, r2, …) in the "reminders" list of exactly one category. Don't skip any and don't repeat any. Before you finish, check that every handle from the input appears exactly once.

# Rules
- name: one to three words, in the language of the reminders. Never vague names like "כללי", "שונות" or "משימות", unless a reminder truly fits nowhere else.
- emoji: exactly one per category.
- color: from the allowed list, a different color for each category where possible. Good defaults: קניות green, בית orange, עבודה blue, בריאות red, משפחה pink, רכב indigo, כספים teal, סידורים purple, לימודים cyan, חברים yellow, ילדים mint.
- Only output categories that receive at least one reminder.

# Example
Existing categories: c1 🛒 קניות, c2 📌 דברים, c3 🛍️ סופר
Open reminders: r1 לקנות חלב [now in: סופר], r2 להתקשר לרופא [now in: דברים], r3 לקבוע בדיקת דם, r4 לקנות נעליים [now in: קניות], r5 להחליף שמן ברכב
A good answer:
- existing "c1", 🛒 קניות, green, reminders r1 and r4 (סופר merged into קניות)
- existing null, 🩺 בריאות, red, reminders r2 and r3 (the vague "דברים" is not reused)
- existing null, 🚗 רכב, indigo, reminder r5`;

export interface OrganizePlan {
  categories: { key: string; existing_id: string | null; name: string; emoji: string; color: string }[];
  assignments: { reminder_id: string; category_key: string }[];
}

interface RawOrganize {
  categories: { existing: string | null; name: string; emoji: string; color: string; reminders: string[] }[];
}

export async function organize(
  reminders: { id: string; title: string; notes: string | null; category: string | null }[],
  categories: ExistingCategory[],
  opts: { effort?: Effort; system?: string; meter?: Meter } = {},
): Promise<{ plan: OrganizePlan; usage: AiUsage | null }> {
  if (Deno.env.get("NUDNIK_FAKE_AI") === "1") {
    const m = await fakeModule();
    return { plan: await m.heuristicOrganize(reminders, categories), usage: null };
  }
  const cats = categoryHandles(categories);
  const remById = new Map<string, string>();
  const remList = reminders.map((r, i) => {
    const handle = `r${i + 1}`;
    remById.set(handle, r.id);
    const notes = r.notes ? ` (${r.notes.slice(0, 120).replace(/\s+/g, " ")})` : "";
    return `- ${handle}: ${r.title}${notes}${r.category ? ` [now in: ${r.category}]` : ""}`;
  }).join("\n");
  const { data, usage } = await callJson<RawOrganize>({
    system: opts.system ?? ORGANIZE_SYSTEM,
    user: `Existing categories:\n${cats.text}\n\nOpen reminders (${reminders.length}):\n${remList}`,
    schema: ORGANIZE_SCHEMA,
    effort: opts.effort ?? ORGANIZE_EFFORT,
    maxTokens: 16000,
    meter: opts.meter,
  });
  const plan: OrganizePlan = { categories: [], assignments: [] };
  const placed = new Set<string>();
  (data.categories ?? []).forEach((c, i) => {
    const key = `k${i + 1}`;
    plan.categories.push({
      key,
      existing_id: c.existing ? cats.toId.get(c.existing.trim()) ?? null : null,
      name: c.name,
      emoji: c.emoji,
      color: c.color,
    });
    for (const handle of c.reminders ?? []) {
      const id = remById.get(String(handle).trim());
      if (!id || placed.has(id)) continue;
      placed.add(id);
      plan.assignments.push({ reminder_id: id, category_key: key });
    }
  });
  return { plan, usage };
}

// ---------------------------------------------------------------- early heads-ups

/**
 * How early a heads-up goes out, latest first: "1e" the evening before at 20:00,
 * then 1, 2, 3, 7 or 14 days before at 09:00.
 */
export const LEADS = ["1e", "1", "2", "3", "7", "14"] as const;
export type Lead = (typeof LEADS)[number];
export const isLead = (x: unknown): x is Lead => LEADS.includes(x as Lead);

/** The local wall-clock time a heads-up with this lead goes out, for a reminder due at `dueLocal`. */
export function leadLocal(dueLocal: string, lead: Lead): string {
  const date = dueLocal.slice(0, 10);
  return lead === "1e" ? `${addDays(date, -1)}T20:00` : `${addDays(date, -Number(lead))}T09:00`;
}

/** The leads still ahead of `nowLocal`. They are always a prefix of LEADS. */
export function leadsThatFit(dueLocal: string, nowLocal: string): Lead[] {
  return LEADS.filter((l) => leadLocal(dueLocal, l) > nowLocal);
}

/** The lead asked for, or the earliest one that still fits when it is too late for it. */
export function fitLead(want: Lead, fits: Lead[]): Lead | null {
  for (let i = LEADS.indexOf(want); i >= 0; i--) if (fits.includes(LEADS[i])) return LEADS[i];
  return null;
}

const HEADS_UP_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["reminders"],
  properties: {
    reminders: {
      type: "array",
      description: "One entry per reminder handle, in order",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["handle", "reason", "heads_up", "lead", "note"],
        properties: {
          handle: { type: "string", description: "Like r1" },
          reason: { type: "string", description: "A few words: what the task needs first, or why nothing" },
          heads_up: { type: "boolean" },
          lead: nullable({ type: "string", enum: [...LEADS] }),
          note: nullable({ type: "string", description: "Hebrew, up to about 60 characters, starts with an infinitive" }),
        },
      },
    },
  },
};

export const HEADS_UP_SYSTEM = `You are the planner of "נודניק" (Nudnik), a Hebrew reminders app. Every reminder already sends a push notification at its own time and keeps nagging until it is done. Once a day you look at the reminders coming up in the next two weeks and decide which of them also deserve ONE early heads-up ("תזכורת מוקדמת"): a single notification a day or more before, so the user has time to get ready. The heads-up does not replace the reminder.

# When a heads-up helps
Give one when, by the reminder's own time, it would be too late to do something the task needs first:
- Money: a payment, transfer, bill, check or deposit. The money, the card or the papers have to be ready, and a bank transfer can take a day or two.
- Deliveries, pickups, technicians, installations: someone has to be home, clear the space, confirm the time.
- Events: a birthday, wedding, party, holiday dinner, guests coming. A gift, food to cook, clothes, a ride, a booking.
- Appointments: a doctor, tests, a government office, the bank, a meeting. Documents, a referral, fasting, a ride, questions to bring.
- Deadlines: a form, a document, taxes, homework, a work task to hand in. What it needs has to be gathered, and the work started in time.
- Trips and flights: packing, tickets, passport, the car, someone for the kids, the pets or the house.
- Renewals and bookings that take weeks: a passport, a license, insurance, a venue, a vacation.
- Buying or ordering something for a set day.

# When not to
Most reminders don't need one. The app already nags, and a heads-up nobody needs is noise that teaches people to ignore notifications. Say no when:
- The task is quick and done on the spot at its time: a phone call, a message, a pill, taking out the trash, buying milk, watering plants.
- Nothing has to happen before it: "לצפות במשחק", "להתקשר לסבתא".
- The reminder is itself the getting-ready step: "לקנות מתנה לנועה" is already the preparation for her birthday.
- Another reminder on the list already covers the preparation: with "לקנות מתנה לנועה" on Tuesday, "יום הולדת לנועה" on Thursday needs no heads-up about the gift.
- It is routine that needs nothing new each time.

# How early (lead)
Choose only from the leads listed as still fitting for that reminder:
- "1e": the evening before, at 20:00. Things to set up the night before: pack a bag, put out documents, an early-morning appointment or flight, cooking the night before.
- "1": the day before, at 09:00. Needs a day: buy something, confirm a time, arrange a ride, print, withdraw cash.
- "2" or "3": two or three days before, at 09:00. Bank transfers and payments, ordering something, buying a gift, planning food for guests.
- "7": a week before. Bookings, invitations, online orders, big events, collecting documents.
- "14": two weeks before. Renewals, travel abroad, big projects.
Take the lead that leaves just enough time, not more. When the right lead no longer fits, take the earliest one that still does.

# The note
One short line in Hebrew, up to about 60 characters: what to do ahead, from the user's side. Start with an infinitive, which is also gender-neutral: "להכין את ההפניה ותעודת הזהות", "לוודא שיש מספיק כסף בחשבון", "לקנות מתנה ולתאם הסעה". Don't say when (the app adds "מחר ב-10:00"), and don't just repeat the title.

# Output
One entry per handle (r1, r2, …), in the order given, each exactly once:
- reason: a few words, before deciding: what the task needs first, or why nothing.
- heads_up: true or false.
- lead and note: filled when heads_up is true, otherwise null.

# Examples (NOW is Thursday 3.12, 10:00)
- r1 לשלם לאולם · Sunday 13.12 10:00 · fits 1e, 1, 2, 3, 7 → reason "תשלום, להכין כסף", heads_up true, lead "3", note "לוודא שיש מסגרת באשראי או כסף בחשבון"
- r2 תור לרופא עור · Monday 7.12 08:15 · fits 1e, 1, 2, 3 → reason "תור מוקדם, צריך מסמכים", heads_up true, lead "1e", note "להכין את ההפניה ואת תעודת הזהות"
- r3 להתקשר לאמא · Friday 4.12 18:00 · fits 1e → reason "שיחה קצרה", heads_up false, lead null, note null
- r4 יום הולדת לנועה · Wednesday 9.12 09:00 · fits 1e, 1, 2, 3 → reason "צריך מתנה", heads_up true, lead "3", note "לקנות מתנה לנועה"
- r5 להוציא את הזבל · Sunday 6.12 20:00 · fits 1e, 1, 2 → reason "משימה של רגע", heads_up false, lead null, note null
- r6 לחדש דרכון לפני הטיסה · Thursday 17.12 09:00 · fits 1e, 1, 2, 3, 7 → reason "חידוש לוקח זמן", heads_up true, lead "7" (14 no longer fits), note "לקבוע תור ולהצטלם לדרכון"`;

export interface HeadsUpItem {
  id: string;
  title: string;
  notes: string | null;
  category: string | null; // "💍 חתונה"
  due_local: string; // YYYY-MM-DDTHH:mm
}

export interface HeadsUpDecision {
  id: string;
  lead: Lead | null; // null: no heads-up
  note: string | null;
  reason: string;
}

const dayLabel = (dateStr: string) => {
  const [y, m, d] = dateStr.split("-").map(Number);
  const wd = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return `${EN_WEEKDAYS[wd]} ${d}.${m}`;
};
const daysBetween = (a: string, b: string) =>
  Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);

/** Which upcoming reminders get an early heads-up, how early, and what to get ready. */
export async function planHeadsUps(
  items: HeadsUpItem[],
  now: NowInfo,
  context: { title: string; due_local: string | null }[] = [],
  opts: { effort?: Effort; system?: string; meter?: Meter } = {},
): Promise<{ decisions: HeadsUpDecision[]; usage: AiUsage | null }> {
  const fits = new Map(items.map((it) => [it.id, leadsThatFit(it.due_local, now.local)]));
  const open = items.filter((it) => fits.get(it.id)!.length > 0);
  if (!open.length) return { decisions: [], usage: null };
  if (Deno.env.get("NUDNIK_FAKE_AI") === "1") {
    const m = await fakeModule();
    const raw = await m.heuristicHeadsUp(open, now.local);
    return { decisions: cleanHeadsUps(raw, open, fits), usage: null };
  }
  const today = now.local.slice(0, 10);
  const byHandle = new Map<string, string>();
  const list = open.map((it, i) => {
    const handle = `r${i + 1}`;
    byHandle.set(handle, it.id);
    const [date, time] = it.due_local.split("T");
    const n = daysBetween(today, date);
    const notes = it.notes ? ` · notes: ${it.notes.slice(0, 200).replace(/\s+/g, " ")}` : "";
    return `- ${handle}: ${it.title}${it.category ? ` [${it.category}]` : ""} · ${dayLabel(date)} ${time} (in ${n} day${n === 1 ? "" : "s"})${notes} · fits ${fits.get(it.id)!.join(", ")}`;
  }).join("\n");
  const others = context.length
    ? `\n\nTheir other upcoming reminders, already planned (context only, no answer needed):\n${
      context.slice(0, 40).map((c) => `- ${c.title}${c.due_local ? ` · ${dayLabel(c.due_local.slice(0, 10))} ${c.due_local.slice(11)}` : ""}`).join("\n")
    }`
    : "";
  const { data, usage } = await callJson<{ reminders: { handle: string; reason: string; heads_up: boolean; lead: string | null; note: string | null }[] }>({
    system: opts.system ?? HEADS_UP_SYSTEM,
    user: `${describeNow(now)}\n\nReminders to decide on (${open.length}):\n${list}${others}`,
    schema: HEADS_UP_SCHEMA,
    effort: opts.effort ?? HEADS_UP_EFFORT,
    maxTokens: 16000,
    meter: opts.meter,
  });
  const raw = (data.reminders ?? []).map((r) => ({ ...r, id: byHandle.get(String(r.handle).trim()) }));
  return { decisions: cleanHeadsUps(raw, open, fits), usage };
}

function cleanHeadsUps(
  raw: { id?: string; reason?: string; heads_up?: boolean; lead?: string | null; note?: string | null }[],
  open: HeadsUpItem[],
  fits: Map<string, Lead[]>,
): HeadsUpDecision[] {
  const known = new Set(open.map((it) => it.id));
  const seen = new Set<string>();
  const out: HeadsUpDecision[] = [];
  for (const r of raw) {
    if (!r.id || !known.has(r.id) || seen.has(r.id)) continue;
    seen.add(r.id);
    const lead = r.heads_up && isLead(r.lead) ? fitLead(r.lead, fits.get(r.id)!) : null;
    const note = lead && typeof r.note === "string" && r.note.trim() ? r.note.trim().slice(0, 120) : null;
    out.push({ id: r.id, lead, note, reason: String(r.reason ?? "").slice(0, 200) });
  }
  return out;
}
