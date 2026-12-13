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
// CLAUDE_PARSE_THINKING=off: notes without hidden thinking (undefined: the model's adaptive thinking).
export const PARSE_THINKING: boolean | undefined = Deno.env.get("CLAUDE_PARSE_THINKING") === "off" ? false : undefined;
export const ORGANIZE_EFFORT = effortFromEnv("CLAUDE_ORGANIZE_EFFORT", "medium");
// A whole pasted conversation. Tried on real chats: "low" finds the same tasks as
// "medium", with less noise, in about half the time (20-40 s instead of a minute).
export const CHAT_EFFORT = effortFromEnv("CLAUDE_CHAT_EFFORT", "low");
// Thinking stays on for chats: without it the model is 3x faster but erratic (3
// tasks in one run, 23 noisy ones in the next). CLAUDE_CHAT_THINKING=off switches it off.
export const CHAT_THINKING = Deno.env.get("CLAUDE_CHAT_THINKING") !== "off";
// A progress update ("עשיתי חצי, אמשיך בערב"): one reminder, one short answer. Low was
// as right as medium on 22 updates (64/66 vs 61/66 over three runs) and twice as fast (~0.9 s).
export const PROGRESS_EFFORT = effortFromEnv("CLAUDE_PROGRESS_EFFORT", "low");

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

// ---------------------------------------------------------------- what a note needs
//
// Every token Claude reads is paid for, on every note. Most notes are "להתקשר
// לאמא מחר בשמונה": they need the time rules, a category and the nag lines, and
// never a repeat rule, a Hebrew date, a place or a nag interval. So those rules
// (and their fields in the answer) are sent only when the note has a word that
// may call for them. The cues are generous on purpose: a false alarm costs a few
// hundred tokens, a missed one loses the feature for that note.

/** The optional parts of the instructions and of the answer, picked per note in code. */
export interface NoteNeeds {
  repeat: boolean; // "כל יום", "כל שנה", "פעם בחודש", "יום הולדת"…
  hebrew: boolean; // a holiday or a Hebrew-calendar date: the holiday list and hebrew_date
  place: boolean; // "כשאגיע הביתה", "באוטו"…
  nag: boolean; // "תציק לי כל 5 דקות"
}
export const ALL_NEEDS: NoteNeeds = { repeat: true, hebrew: true, place: true, nag: true };

const HE = "\\u05d0-\\u05ea";
/** Whole Hebrew words (or phrases), each with up to three prefix letters ("ובחנוכה", "לפסח"). */
const words = (alts: string[]) =>
  new RegExp(`(?:^|[^${HE}])[והבכלמש]{0,3}(?:${alts.join("|")})(?=$|[^${HE}])`, "u");

const REPEAT_CUE = new RegExp(
  [
    String.raw`כל\s*ה?(?:יום|ימים|בוקר|ערב|לילה|צהריים|שבוע|חודש|שנה|יומיים|שבועיים|חודשיים|שנתיים|\d|ראשון|שני|שלישי|רביעי|חמישי|שישי|שבת|[א-ת]['׳])`,
    String.raw`פעם\s+(?:ב|ל|אחת\s+ב)`,
    String.raw`מדי\s`,
    String.raw`בימי\s`,
    String.raw`ימי\s+חול`,
    String.raw`יום\s+הולדת`,
    String.raw`יומולדת`,
    String.raw`יום\s+נישואין`,
    String.raw`אזכרה`,
    String.raw`יארצייט`,
    String.raw`יום\s+השנה`,
    String.raw`קבוע`,
  ].join("|"),
  "u",
);
const HEBREW_CUE = words([
  "חג", "חגים", "החג", "החגים", "פסח", "ראש השנה", "כיפור", "כפור", "סוכות", "שמחת תורה", "שמיני עצרת",
  "חנוכה", "פורים", "שבועות", `ט["״׳']?ו`, `ל["״׳']?ג`, "עצמאות", "יום הזכרון", "יום הזיכרון", "יום השואה",
  "תשעה באב", "יום ירושלים", "תשרי", "חשוון", "חשון", "מרחשוון", "כסלו", "טבת", "שבט", "אדר", "ניסן", "אייר",
  "סיון", "סיוון", "תמוז", "אב", "אלול", "עברי", "אזכרה", "יארצייט",
]);
const PLACE_CUE = new RegExp(
  `(?:^|[^${HE}])ו?כש[${HE}]|` +
    words(["ביציאה", "יוצאים", "שיוצאים", "אוטו", "רכב", "מכונית", "נסיעה", "נוסע", "נוסעת", "בדרך", "עבודה", "משרד", "הביתה", "מהבית", "בבית"]).source,
  "u",
);
const NAG_CUE = new RegExp(
  String.raw`תציק|להציק|יציק|תנדנד|לנדנד|נדנוד|נודניק|כל\s+\d+\s*דק|כל\s+(?:רבע|חצי)\s+שעה|כל\s+שעה|פעם\s+אחת|בלי\s+להציק`,
  "u",
);

/**
 * Which optional rules a note may need, read from its words. A shared picture can't
 * be read here, so it also gets the repeat rules (a weekly class, a monthly bill);
 * the holiday list (about 1,000 tokens with its rules) only when its text names one.
 */
export function noteNeeds(text: string, image = false): NoteNeeds {
  return {
    repeat: image || REPEAT_CUE.test(text),
    hebrew: HEBREW_CUE.test(text),
    place: PLACE_CUE.test(text),
    nag: NAG_CUE.test(text),
  };
}

const NEW_CATEGORY_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["name", "emoji", "color"],
  properties: {
    name: { type: "string" },
    emoji: { type: "string" },
    color: { type: "string", enum: [...COLORS] },
  },
};

const REPEAT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["freq", "every", "weekdays", "hebrew"],
  properties: {
    freq: { type: "string", enum: ["daily", "weekly", "monthly", "yearly"] },
    every: { type: "integer" },
    weekdays: { type: "array", items: { type: "integer" } },
    hebrew: { type: "boolean" },
  },
};

const HEBREW_DATE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["day", "month"],
  properties: {
    day: { type: "integer" },
    month: { type: "string", enum: [...HEBREW_MONTH_NAMES] },
  },
};

/** One reminder in the answer: only the fields this note needs (the code sets the rest to null). */
function reminderSchema(needs: NoteNeeds) {
  const properties: Record<string, unknown> = {
    title: { type: "string" },
    notes: nullable({ type: "string" }),
    due_local: nullable({ type: "string", description: "YYYY-MM-DDTHH:mm" }),
    ...(needs.repeat ? { repeat: nullable(REPEAT_SCHEMA) } : {}),
    ...(needs.hebrew ? { hebrew_date: nullable(HEBREW_DATE_SCHEMA) } : {}),
    ...(needs.place ? { place: nullable({ type: "string", enum: [...PLACES] }) } : {}),
    category: nullable({ type: "string" }),
    new_category: nullable(NEW_CATEGORY_SCHEMA),
    priority: { type: "string", enum: ["low", "normal", "high"] },
    ...(needs.nag ? { nag_every_min: nullable({ type: "integer", enum: [...NAG_CHOICES] }) } : {}),
    subtasks: { type: "array", items: { type: "string" } },
  };
  return { type: "object", additionalProperties: false, required: Object.keys(properties), properties };
}

function parseSchema(needs: NoteNeeds) {
  return {
    type: "object",
    additionalProperties: false,
    required: ["reminders"],
    properties: { reminders: { type: "array", items: reminderSchema(needs) } },
  };
}

// A whole conversation: the model first lists every message that may hold a task,
// in its visible answer, then writes the reminders. A small model misses far fewer
// tasks this way than when it reads a long chat and answers at once.
function chatSchema(needs: NoteNeeds) {
  return {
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
      reminders: { type: "array", items: reminderSchema(needs) },
    },
  };
}

// The instructions every note gets. Written for a small model: the steps, the
// rules that matter, and worked examples, but no rule twice and no rule for a
// field the note doesn't need (see noteNeeds).
const PARSE_CORE = `You are the brain of "נודניק" (Nudnik), a Hebrew reminders app. The user types or dictates a quick note and you turn it into reminder cards. At each reminder's time the app sends a push notification and keeps nagging until the user taps "בוצע", so everything you write shows on a lock screen: short, natural and correct.

# How to work
1. Dictated notes can have speech-recognition mistakes: fix obvious ones and drop filler ("אממ", "כאילו", "תזכיר לי ש…", "תרשום ש…"), but never change the meaning or invent details.
2. Split by goal. Separate things to do are separate reminders: "לקנות חלב ולהתקשר לאמא" is two. But a list of items or steps that all serve one goal is ONE reminder with subtasks, never a reminder per item: a shopping list for one trip, a packing list, things to bring or prepare for one event, the steps of one chore. A note can mix both: a list and, after it, a separate task.
3. Fill every field by its rules below.

# Fields

## title
Short and actionable, in the note's language, up to about 60 characters, usually an infinitive: "להתקשר לאמא", "לקבוע תור לרופא שיניים". Keep names, places and objects. Leave out time words ("מחר", "בשמונה", "בעוד שעה"), repeat words ("כל יום") and place triggers ("כשאגיע הביתה"). A reminder with subtasks names their goal: "לארוז לסופ״ש אצל ההורים", "קניות לשבת", "להכין את הדירה לשוכרים".

## notes
Details that don't fit in the title or the subtasks: an address, a phone number, a link, an amount, a deadline, who asked. Otherwise null. Never repeat the title or the subtasks, and never explain your choices.

## subtasks
The items of a list, or the steps of one task, that the user ticks off one by one. Each a few words in the note's language, as written, keeping its amount and details ("4 זוגות גרביים", "עדשות מגע + נוזל + קופסה"). Every item, in the note's order: never drop, merge or summarize items ("וכו׳"), and never put them in notes instead. Use them for 3 or more items for one goal, or for longer items; two short ones fit in the title ("לקנות סוללות ונורות", subtasks []). Otherwise [] (most reminders).

## due_local
The first notification, as local time "YYYY-MM-DDTHH:mm". Read dates and weekdays from NOW and the calendar in the user message, don't work them out. Weekdays: ראשון Sun, שני Mon, שלישי Tue, רביעי Wed, חמישי Thu, שישי Fri, שבת Sat.
- No time cue at all → null. Never invent a time.
- "בעוד X" → NOW plus X: "בעוד רבע שעה" +15 minutes, "בעוד חצי שעה" +30, "בעוד שעה" +60, "בעוד שעתיים" +120, "בעוד יומיים" two days later at the same time.
- A time without a date → its next occurrence: today if still after NOW, otherwise tomorrow.
- A bare hour with no morning or evening cue ("בשלוש", "ב-8") is never 00:00–06:59 unless the note says so ("לפנות בוקר", "שלוש בלילה"):
  - 1 to 6 → 13:00 to 18:00, today if still after NOW, otherwise tomorrow. At NOW 15:31, "ב-3" is 15:00 tomorrow and "בחמש" is 17:00 today.
  - 7 to 11 → the next time the clock shows that hour, morning or evening. At NOW 15:00 "בשבע" is 19:00 today; at NOW 20:30 "בשמונה" is 08:00 tomorrow.
  - 12 → 12:00. Hours 13 to 23 and times like "14:30" or "8:15 בבוקר" mean exactly that.
- "בבוקר" 09:00, "בצהריים" 13:00, "אחר הצהריים" / "אחה״צ" 16:00, "בערב" 19:00, "בלילה" 21:00. "הבוקר" / "הערב" / "הלילה" are today's.
- A day with no time → 09:00 that day, or its part of the day ("מחר בערב" → tomorrow 19:00).
- "היום", "מחר", "מחרתיים"; a weekday ("ביום שלישי", "בשלישי") → the next such day after today; "בשבוע הבא" with no day → the day marked השבוע הבא; "בסוף השבוע" / "בסופ״ש" → the day marked סוף השבוע.
- A date ("ב-15", "ב-15.12", "ב-15 לדצמבר") → that date, this month or year if still ahead, otherwise the next.
- A deadline ("עד מחר בצהריים", "לפני יום חמישי") is not the reminder time: 09:00 on the deadline day, or 3 hours before the deadline time if that is earlier. Put the deadline in notes ("עד מחר ב-13:00").
- The result must be later than NOW.

## category and new_category
Categories are the folders the user browses.
- An existing category that reasonably fits → category is its handle ("c2") and new_category null. Prefer existing ones.
- Otherwise category null and new_category: a name of one or two words that will collect more tasks like this, one emoji and a color. Good defaults: קניות 🛒 green, בית 🏠 orange, עבודה 💼 blue, בריאות 🩺 red, משפחה ❤️ pink, רכב 🚗 indigo, כספים 💳 teal, סידורים 📋 purple, לימודים 📚 cyan, חברים 🍻 yellow, ילדים 🧸 mint. A clear project or event can get its own ("יום הולדת לנועה" 🎂, "מעבר דירה" 📦). Never vague names like "כללי", "שונות", "משימות" or "תזכורות".
- Reminders from one note that belong together share one category: the same handle, or exactly the same new_category.

## priority
How much it matters if this slips. It sets how often נודניק nags until it is done: high every 10 minutes, normal every hour, low every two hours. Judge what is at stake, not only the words:
- "high": missing it hurts. A fixed time that cannot move (a doctor or other appointment, a flight or train, picking up a child, a meeting), money with a due date (a bill, a fine, a payment), medicine, a deadline at work or school, someone waiting on it. Also when the note presses: "דחוף", "חייב", "לא לשכוח!", "בהקדם", "עד מחר".
- "low": nothing rides on when it happens: "אם יהיה זמן", "מתישהו", "לא דחוף", tidying up, ideas, things to look into.
- "normal": everyday errands and chores (shopping, calls, laundry, cleaning, booking something with no date yet).

# Worked examples (the reasoning only: always fill every field)

NOW 2026-05-12 20:30, Tuesday. Categories: c1 🛒 קניות, c2 💼 עבודה.
"אממ תזכיר לי מחר בבוקר לקנות חלב וביצים, ולהתקשר לאמא בשמונה. ודחוף לשלוח לדני את המצגת עד מחר בצהריים"
- "לקנות חלב וביצים": 2026-05-13T09:00; c1; normal.
- "להתקשר לאמא": 2026-05-13T08:00 (a bare 8 at 20:30 is tomorrow morning); new_category משפחה ❤️ pink; normal.
- "לשלוח לדני את המצגת": notes "עד מחר ב-13:00"; 2026-05-13T09:00 (earlier than 3 hours before 13:00); c2; high (a deadline, someone waiting).

NOW 2026-05-14 10:05, Thursday. Categories: none.
"בעוד רבע שעה להוציא את הכביסה. בשבוע הבא לקבוע תור לרופא שיניים ולחדש מרשם לכדורים, ומתישהו לסדר את המחסן"
- "להוציא את הכביסה": 2026-05-14T10:20; new_category בית 🏠 orange; normal.
- "לקבוע תור לרופא שיניים": 2026-05-17T09:00 (the day marked השבוע הבא); new_category בריאות 🩺 red; normal (booking it, no date yet).
- "לחדש מרשם לכדורים": 2026-05-17T09:00; the same new_category בריאות 🩺 red; high (medicine).
- "לסדר את המחסן": no time cue, so null; the same new_category בית 🏠 orange; low.

NOW 2026-05-14 10:05, Thursday. Categories: c1 🛒 קניות.
"לארוז לחתונה של דני בשישי: חליפה ונעליים, 3 חולצות, גרביים, מטען, משקפי שמש, מתנה. ולקנות לשבת חלות, יין ופרחים"
- "לארוז לחתונה של דני": 2026-05-15T09:00; subtasks ["חליפה ונעליים", "3 חולצות", "גרביים", "מטען", "משקפי שמש", "מתנה"]; new_category אירועים 🎉 purple; normal.
- "קניות לשבת": 2026-05-15T09:00 (the day the list is for); subtasks ["חלות", "יין", "פרחים"]; c1; normal.`;

const REPEAT_RULES = `

## repeat
For a task the note says comes back on a schedule: "כל יום", "כל בוקר", "כל ערב", "כל שבוע", "כל יום ראשון", "בימים א׳ וג׳", "כל שבועיים", "כל חודש", "כל 1 לחודש", "פעם בחודש", "כל שנה", "יום הולדת" with "כל שנה", "אזכרה" or "יארצייט". Otherwise null, which is most notes.
- freq: "daily", "weekly", "monthly" or "yearly". "כל בוקר" / "כל ערב" are daily. "כל יום חול" / "בימי חול" are weekly on [0,1,2,3,4].
- every: 1, or 2 for "כל יומיים" / "כל שבועיים" / "כל חודשיים", or the number said ("כל 3 חודשים" → monthly, every 3).
- weekdays: weekly only, the days said, 0 = Sunday to 6 = Saturday ("כל יום שני וחמישי" → [1,4]); "כל שבוע" with no day → [] (the day of due_local). Not weekly → [].
- hebrew: true only for a yearly date of the Hebrew calendar (a Hebrew date, a holiday, a "יום הולדת עברי", an "אזכרה" or "יארצייט"). Otherwise false.
- due_local is the first time: "כל יום ראשון ב-9" → the coming Sunday 09:00; "כל 1 לחודש" → the next 1st at 09:00; "כל בוקר ב-8" → the next 08:00. No hour → 09:00, or the part of the day ("כל ערב" → 19:00).
Example: at NOW 2026-05-12 20:30, "כל בוקר בשמונה לקחת כדור" → "לקחת כדור", 2026-05-13T08:00, repeat daily, every 1, weekdays [], hebrew false.`;

const HEBREW_RULES = `

## Holidays and Hebrew dates
- A holiday ("לפני פסח", "בערב ראש השנה", "בחנוכה", "אחרי החגים"): read its date from the holiday list in the user message. "לפני <holiday>" is a deadline on the day before its eve (ערב). "אחרי החגים" in the autumn is the day after שמיני עצרת.
- hebrew_date: when the note gives a date of the Hebrew calendar ("בט״ו בשבט", "בי״ז בתמוז", "בכ׳ באלול"), day is 1 to 30 and month one of the listed names (plain "אדר" is "אדר"). The app turns it into the right day, so due_local only carries the hour (on today's date). Otherwise null.
- A holiday alone is not a hebrew_date. Only a yearly reminder on a holiday ("כל שנה בחנוכה להדליק נרות") needs its Hebrew date: ראש השנה 1 תשרי, יום כיפור 10 תשרי, סוכות 15 תשרי, חנוכה 25 כסלו, ט״ו בשבט 15 שבט, פורים 14 אדר, פסח 15 ניסן, ל״ג בעומר 18 אייר, שבועות 6 סיוון.
Example: "כל שנה בי״ח בתשרי יום הולדת לסבתא" → "יום הולדת לסבתא", hebrew_date day 18, month "תשרי", due_local today at 09:00 (the app sets the day), repeat yearly, every 1, weekdays [], hebrew true; new_category משפחה ❤️ pink.`;

const PLACE_RULES = `

## place
For a task tied to arriving at or leaving a place instead of a time: the user's phone tells the app when it happens. Otherwise null.
- "כשאגיע הביתה", "כשאני בבית", "כשנחזור הביתה" → "arrive:home". "כשאצא מהבית", "לפני שיוצאים מהבית", "ביציאה מהבית" → "leave:home".
- "כשאגיע לעבודה", "כשאגיע למשרד", "בעבודה" → "arrive:work". "כשאצא מהעבודה", "בדרך הביתה" → "leave:work".
- "כשאכנס לאוטו", "באוטו", "כשאני נוסע", "בנסיעה" → "car".
- With a place, due_local is null: the reminder waits for the place. A day word that came with it ("מחר כשאגיע הביתה") goes in notes.`;

const NAG_RULES = `

## nag_every_min
Only when the user says how often to nag: "תציק לי כל 5 דקות" → 5, "כל רבע שעה" → 15, "כל חצי שעה" → 30, "כל שעה" → 60, "רק פעם אחת" or "בלי להציק" → 0; the nearest allowed value. Otherwise null (the user's default).`;

/** The parse instructions for a note: the core, then only the optional rules it needs. */
export function parseSystem(needs: NoteNeeds, core = PARSE_CORE): string {
  return core + (needs.repeat ? REPEAT_RULES : "") + (needs.hebrew ? HEBREW_RULES : "") +
    (needs.place ? PLACE_RULES : "") + (needs.nag ? NAG_RULES : "");
}

// Added to the parse instructions when the note comes from an iPhone Shortcut.
const SHARED_SYSTEM = `

# Notes from the iPhone Shortcut
This note did not come from the app's compose box but from an iPhone Shortcut. Either the user dictated it to Siri, and then it reads like any other note, or the user shared something from another app with the share sheet: a chat message, an email, a web page, a list, or a screenshot (attached as a picture).
- The user shared it to remember to act on it. Find what the user needs to do, and when, and make reminders by all the rules above.
- A shared message is often written by someone else, to the user: "תביא מחר את המסמכים", "הפגישה נדחתה ליום שלישי ב-10". Turn it into the user's own task ("להביא את המסמכים") and keep who asked in the title or notes ("דני ביקש").
- An appointment or event at a set time (a doctor, a meeting, a class, a flight, a delivery): the title names the event ("תור לרופא שיניים"), due_local is 1 hour before it starts (3 hours before a flight; 5 minutes from NOW if that time already passed), and notes hold the exact time and place ("ביום שלישי ב-10:00, הרצל 5, תל אביב").
- A bill, a payment or a form with a due date is a deadline (see due_local). Keep the amount and the due date in notes.
- A list (shopping, packing, things to bring, a checklist, also handwritten) is one reminder: the title says what the list is for ("לארוז לסופ״ש אצל ההורים"), and every line or item is a subtask, as written.
- Copy useful details exactly into notes: addresses, phone numbers, codes, amounts, links. Never copy a whole message. Write a date in notes as its weekday from the calendar and the date ("יום שבת 5.12 ב-08:15").
- Give a task its context in the title when it would be unclear alone: "להגיד לדנה על הארוחה אצל סבתא", not "להגיד לדנה".
- Ignore what is not for the user to do: ads, signatures, greetings, small talk, and a screenshot's status bar, clock and app buttons.
- When nothing in it is a clear task, still make one reminder to deal with it, with a short title that says what it is about ("לחזור להודעה של דני", "לקרוא את הכתבה על חיסכון לפנסיה") and due_local null.`;

// Added to the parse instructions for an email the user flagged in Gmail (instead of the Shortcut's).
export const MAIL_SYSTEM = `

# An email from Gmail
This note is an email that the user flagged in Gmail (starred it, or gave it the label נודניק), and a small script sent it to נודניק by itself. It starts with who sent it (מאת), the subject (נושא) and when it was sent (נשלח), then the email.
- The user flagged it to act on it. Find what the user needs to do, and when, and make reminders by all the rules above.
- Words like "מחר", "ביום חמישי" or "עד סוף השבוע" in the email count from when it was sent, not from NOW.
- An email is usually written by someone else, to the user. Turn what it asks into the user's own task, and keep who asked in the title or notes ("לענות לדני על ההצעה", "להחזיר לבנק את הטופס החתום"). A question the user owes an answer to is a task: "לענות ל…" with what is asked.
- An appointment or event at a set time (a doctor, a meeting, a class, a flight, a delivery): the title names the event, due_local is 1 hour before it starts (3 hours before a flight; 5 minutes from NOW if that time already passed), and notes hold the exact time and place.
- A bill, a payment or a form with a due date is a deadline (see due_local). Keep the amount and the due date in notes.
- Copy useful details exactly into notes: amounts, order or reference numbers, addresses, phone numbers, codes, links. Never copy the whole email. Write a date in notes as its weekday from the calendar and the date.
- Ignore what is not for the user to do: signatures, legal footers, unsubscribe text, ads and tracking links.
- When nothing in it is a clear task, still make one reminder to deal with it, with a short title that says what it is about ("לחזור למייל של דני על הדירה", "לקרוא את המייל מהבנק") and due_local null.`;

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
- Things to buy: whenever anyone in the chat asks to buy something or add it to the shopping list, there is one shopping reminder ("קניות לבית") and its subtasks are every item asked for anywhere in the chat: when one message asks for milk and a later one for bread and basil, the subtasks are ["חלב", "לחם", "בזיליקום"]. A list for one goal (packing, what to bring) is one reminder with subtasks the same way. Checking a past purchase (a refund, a receipt against the bill) is a separate task, not part of the shopping list.
- The title must make sense on its own a week later: the action and its object, with the context from the chat ("לשלם לצלם באשראי של נועה", "להעביר לאחי 300 ₪ על המתנה לאבא"), never a vague "לענות לנועה", "לענות על ההודעות" or "לבדוק את זה". When someone asks for answers, the reminder is the specific question they asked.
- A place mentioned in the chat is usually where a task happens, not a task of its own: "נלך אחר כך לסניף ברמת אביב" goes in the notes of the bank errand it belongs to.
- notes: the details needed to do it, in a few words: amounts, which account or card, who to call, places, dates, and "מהשיחה עם <name>" when the name is known. Never copy whole messages.
- Tasks that belong to one project or event (a wedding, a move, a renovation, a trip) all share one category named after it: its payments and vendors, its bank errands, its documents, its guests and RSVPs.
- priority by what is at stake, as for a note; also "high" when the chat presses: "היום!!", "חייב", "דחוף", "לא ענית לי", or the same request repeated.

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

A "partner" reminder is read by ${p}, in ${p}'s own app. Write its title and notes for ${p}: the action in the infinitive, without ${p}'s name ("תזכיר ל${p} לקנות חלב" → title "לקנות חלב", assignee "partner"). Where the user is part of the task, name the user (${me ? `"${me}"` : meName}) instead of words like "me" or "you": "לאסוף את ${me ?? "X"} מהרכבת".`;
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
  subtasks: string[];
  assignee?: Assignee; // only for a user with a partner
}

type RawReminder = Omit<ParsedReminder, "category_id"> & { category: string | null };
export interface ChatCandidate {
  quote: string;
  task: string;
  keep: boolean;
}

const EN_WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export interface NowInfo {
  local: string; // YYYY-MM-DDTHH:mm
  weekday: number; // 0 = Sunday
  tz: string;
  upcoming: { date: string; weekday: number }[]; // the next days, starting tomorrow
  hebrew?: string; // today's Hebrew date, "כ״ג כסלו תשפ״ז"
  holidays?: string[]; // "- 2027-04-21 (Wed) ערב פסח", the coming year (calendar.ts)
}

/**
 * NOW and a short calendar of the next two weeks with today, tomorrow, the weekend
 * and next week marked, so the model reads dates instead of counting them. The
 * Hebrew date and the year's holidays (about 600 tokens) only when asked for: a
 * note that names a holiday or a Hebrew date (see noteNeeds). `calendar: false`
 * gives only the NOW line, for callers whose list already carries its dates.
 */
export function describeNow(now: NowInfo, opts: { holidays?: boolean; calendar?: boolean } = {}): string {
  const [date, time] = now.local.split("T");
  const head = `NOW: ${date} ${time}, ${EN_WEEKDAYS[now.weekday]}.` +
    (opts.holidays && now.hebrew ? ` Hebrew date: ${now.hebrew}.` : "");
  if (opts.calendar === false) return head;
  const days = [{ date, weekday: now.weekday }, ...now.upcoming];
  // The coming Friday (today if it is Friday) and the coming Sunday, computed here, not by the model.
  const weekend = days.findIndex((d) => d.weekday === 5);
  const nextWeek = days.findIndex((d, i) => i > 0 && d.weekday === 0);
  const lines = days.map((d, i) => {
    const marks = [
      i === 0 ? "היום (today)" : i === 1 ? "מחר (tomorrow)" : i === 2 ? "מחרתיים" : "",
      i === weekend ? "סוף השבוע" : "",
      i === nextWeek ? "השבוע הבא" : "",
    ].filter(Boolean);
    return `- ${d.date} ${EN_WEEKDAYS[d.weekday].slice(0, 3)}${marks.length ? ` = ${marks.join(", ")}` : ""}`;
  });
  return [
    head,
    "Calendar:",
    ...lines,
    ...(opts.holidays && now.holidays?.length ? ["Holidays in Israel, the coming year:", ...now.holidays] : []),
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
    mail?: boolean; // an email the user flagged in Gmail (MAIL_SYSTEM, not the Shortcut's)
    image?: SharedImage;
    chat?: boolean; // a whole conversation (see noteForModel): find every task in it
    chatSystem?: string; // try a change to the conversation instructions before deploying it
    thinking?: boolean; // false: no hidden thinking (overrides CLAUDE_PARSE_THINKING / CLAUDE_CHAT_THINKING)
    needs?: NoteNeeds; // which optional rules to send (default: read from the note, see noteNeeds)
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
  // Only the rules and fields this note may need (see noteNeeds).
  const needs = opts.needs ?? noteNeeds(text, Boolean(opts.image));
  const head = `${describeNow(now, { holidays: needs.hebrew })}\n\nThe user's existing categories:\n${cats.text}\n\n`;
  const shared = !opts.mail && (opts.shared || Boolean(opts.image));
  const label = opts.chat
    ? `A conversation ${shared ? "shared through the iPhone Shortcut" : "pasted into the app"}`
    : opts.mail
    ? "An email the user flagged in Gmail"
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
  const schema = opts.chat ? chatSchema(needs) : parseSchema(needs);
  const { data, usage } = await callJson<{ reminders: Partial<RawReminder>[]; candidates?: ChatCandidate[] }>({
    system: (opts.system ?? parseSystem(needs)) + (shared ? SHARED_SYSTEM : "") + (opts.mail ? MAIL_SYSTEM : "") +
      (opts.chat ? opts.chatSystem ?? CHAT_SYSTEM : "") +
      (partner ? opts.partnerSystem ?? partnerSystem(partner, Boolean(opts.chat)) : ""),
    user,
    schema: partner ? withAssignee(schema) : schema,
    effort: opts.effort ?? (opts.chat ? CHAT_EFFORT : PARSE_EFFORT),
    maxTokens: opts.chat ? 32000 : 12000,
    thinking: opts.chat ? opts.thinking ?? CHAT_THINKING : opts.thinking ?? PARSE_THINKING,
    meter: opts.meter,
  });
  const reminders = (data.reminders ?? []).map(({ category, assignee, ...r }): ParsedReminder => {
    // Fields left out of the answer for this note (see noteNeeds) are null.
    const hebrew_date = r.hebrew_date ?? null;
    return {
      title: String(r.title ?? ""),
      notes: r.notes ?? null,
      due_local: rollPastToday(withHebrewDate(r.due_local ?? null, hebrew_date, now), now),
      repeat: r.repeat ?? null,
      hebrew_date,
      place: r.place ?? null,
      category_id: category ? cats.toId.get(category.trim()) ?? null : null,
      new_category: r.new_category ?? null,
      priority: r.priority ?? "normal",
      nag_every_min: r.nag_every_min ?? null,
      subtasks: Array.isArray(r.subtasks) ? r.subtasks.filter((x) => typeof x === "string") : [],
      ...(partner ? { assignee: isAssignee(assignee) ? assignee : "me" as Assignee } : {}),
    };
  });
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

// The hint above also fires on plain notes ("להתקשר לאחותי", "לקנות לנו חלב"). So
// the command reader runs only when the message shares a word with an open reminder
// ("שילמתי את החשמל" ↔ "לשלם חשבון חשמל", "דיברתי עם אמא" ↔ "להתקשר לאמא"), and it
// sees only those reminders. A plain note then costs one call to Claude, not two.
const PREFIX_LETTERS = "והבכלמש";
const COMMON_WORDS = new Set([
  "היום", "מחר", "מחרתיים", "אתמול", "עכשיו", "אחרי", "לפני", "בוקר", "ערב", "לילה", "צהריים", "שעה", "שעות",
  "דקות", "יום", "ימים", "שבוע", "חודש", "שנה", "ראשון", "שני", "שלישי", "רביעי", "חמישי", "שישי", "שבת",
  "צריך", "צריכה", "צריכים", "רוצה", "אני", "אנחנו", "אתה", "הוא", "היא", "הם", "שלי", "שלנו", "שלך", "אותי",
  "אותו", "אותה", "אותם", "הזה", "הזאת", "האלה", "יותר", "כבר", "עוד", "כמו", "רק", "תזכיר", "תזכורת", "להזכיר",
  "לעשות", "עשיתי", "סיימתי", "בוצע", "למחוק", "לבטל", "להזיז", "לדחות", "להעביר", "מישהו", "משהו", "דבר", "דברים",
]);
function wordStems(text: string): Set<string> {
  const out = new Set<string>();
  for (const w of text.match(/[\u05d0-\u05ea]+/gu) ?? []) {
    // The word itself, and without one or two prefix letters ("והחשמל" → "חשמל").
    for (let i = 0; i <= 2 && i < w.length; i++) {
      if (i > 0 && !PREFIX_LETTERS.includes(w[i - 1])) break;
      const stem = w.slice(i);
      if (stem.length >= 3 && !COMMON_WORDS.has(stem)) out.add(stem);
    }
  }
  return out;
}

/**
 * The reminders a message may be about: those that share a word with it. A title's
 * opening infinitive ("להתקשר", "לקנות") doesn't count: a new note starts with one
 * too ("להתקשר לאחותי"), while a message about a reminder names its object
 * ("דיברתי עם אמא", "סיימתי את הכביסה").
 */
export function remindersMentioned<T extends { title: string }>(text: string, reminders: T[]): T[] {
  const said = wordStems(text);
  return reminders.filter((r) => {
    const title = r.title.trim().replace(/^ל[\u05d0-\u05ea]{3,}\s+(?=\S)/u, "");
    return [...wordStems(title)].some((s) => said.has(s));
  });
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
    user: `${describeNow(now)}\n\nThe user's open reminders that the message may be about:\n${list || "(none)"}\n\nMessage:\n"""\n${text}\n"""`,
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

// ---------------------------------------------------------------- progress
//
// "עשיתי חצי, נשאר רק הסיכום. אמשיך בערב": the user tapped a reminder's
// notification and said how it is going.
// One small call about that one reminder: is it done, where does it stand (a
// short line for the next notifications), and when to remind next.

const PROGRESS_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["done", "status", "said_when", "next_local"],
  properties: {
    done: { type: "boolean" },
    status: nullable({ type: "string" }),
    said_when: { type: "boolean" },
    next_local: nullable({ type: "string", description: "YYYY-MM-DDTHH:mm, or null to keep the reminder's own time" }),
  },
};

export const PROGRESS_SYSTEM = `You keep one reminder up to date for "נודניק" (Nudnik), a Hebrew reminders app that nags with notifications until a reminder is marked done. The user tapped the reminder's notification and said, in their own words (often dictated, with typos), how it is going. Answer with four fields.

# done
true only when the user says the whole task is finished: "סיימתי", "בוצע", "שילמתי", "נשלח", "דיברנו", "הכל מוכן". Part of it, "כמעט", "התחלתי", "באמצע" → false. A task with several parts is done only when all of them are.

# status
One short Hebrew line that the next notifications will show: where the task stands now, written as a state, not as the user's sentence.
- What is left, when the user said it: "נשאר רק הסיכום", "נשאר לשלוח לדני קבלה". Otherwise what was done, or what it waits for: "חצי מהדוח מוכן", "הרישיון והביטוח מוכנים", "מחכה לתשובה מהבנק", "אין מענה בביטוח".
- Only facts from the update and the earlier updates. Never guess a next step the user didn't say.
- Up to 50 characters, no period at the end. No "I" or "you" verbs: "חצי מוכן", not "עשיתי חצי" or "עשית חצי".
- Keep what is still true from the earlier updates, when listed.
- null when done.

# said_when
true when the update says when to go on: "בערב", "מחר", "בעוד שעה", "ביום ראשון", "לשני בעשר", "אחרי הצהריים".

# next_local
When to remind next, local "YYYY-MM-DDTHH:mm" read from NOW and the calendar, later than NOW.
- said_when: that time. "בעוד שעה" = NOW + 60 minutes; "בעוד חצי שעה" = NOW + 30; "בצהריים" = 13:00; "אחרי הצהריים" = 16:00; "בערב" = 19:00; "בלילה" = 21:00; "בבוקר" and "מחר" = 09:00 (tomorrow, when today's has passed); a weekday = the next such day, at the hour said or 09:00; "בשבוע הבא" = the day marked השבוע הבא at 09:00.
- Otherwise pick what fits the update:
  - Still working on it, more to do today → NOW + 2 hours.
  - Almost done → NOW + 1 hour.
  - Waiting for someone else (a reply, a call back, a delivery) → tomorrow at 10:00.
  - Couldn't get to it, no time today → tomorrow at 09:00.
  - The reminder's own time is still ahead and the update doesn't change when → null: it stays.
- null when done.

# Examples
NOW: 2026-12-04 15:20, Friday. Reminder "לסיים את הדוח לרו״ח", time 2026-12-04 10:00 (passed).
- "עשיתי חצי נשאר רק הסיכום אמשיך בערב" → false, "חצי מהדוח מוכן · נשאר הסיכום", true, 2026-12-04T19:00
- "שלחתי לו הכל" → true, null, false, null
- "מחכה שיחזור אליי עם המספרים" → false, "מחכה למספרים מהרו״ח", false, 2026-12-05T10:00
- "התחלתי" → false, "רוב הדוח עוד לא מוכן", false, 2026-12-04T17:20
- "כמעט סיימתי" → false, "כמעט מוכן", false, 2026-12-04T16:20
Reminder "טסט לאוטו", time 2026-12-06 10:00 (still ahead). "הכנתי את הרישיון" → false, "הרישיון מוכן", false, null`;

export interface ProgressReminder {
  title: string;
  notes: string | null;
  due_local: string | null; // its own time, YYYY-MM-DDTHH:mm in the user's zone
  repeat: string | null; // its label, "כל יום ראשון"
  log: { at_local: string; said: string; status: string | null }[]; // earlier updates, oldest first
}

export interface ProgressAnswer {
  done: boolean;
  status: string | null; // where it stands; null when done (or nothing to say)
  next_local: string | null; // when to remind next; null: keep the reminder's own time (or the caller picks)
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const hm = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));

/**
 * A time that falls in the quiet hours moves to when they end ("22:40" → "07:30"
 * the next morning). For times Claude picked; a time the user asked for stays.
 */
export function outOfQuiet(local: string, quiet: { from: string; to: string } | null | undefined): string {
  if (!quiet || quiet.from === quiet.to) return local;
  const m = hm(local.slice(11)), f = hm(quiet.from), t = hm(quiet.to);
  const inside = f < t ? m >= f && m < t : m >= f || m < t;
  if (!inside) return local;
  const date = local.slice(0, 10);
  return `${f > t && m >= f ? addDays(date, 1) : date}T${quiet.to}`;
}

/**
 * Reads one progress update about one reminder. The answer's next_local is later
 * than NOW or null; the caller applies it (and picks a time when Claude gave none
 * for a reminder whose time has passed).
 */
export async function readProgress(
  text: string,
  now: NowInfo,
  r: ProgressReminder,
  opts: { quiet?: { from: string; to: string } | null; effort?: Effort; system?: string; meter?: Meter } = {},
): Promise<ProgressAnswer & { usage: AiUsage | null }> {
  let data: Partial<ProgressAnswer> & { said_when?: boolean };
  let usage: AiUsage | null = null;
  if (Deno.env.get("NUDNIK_FAKE_AI") === "1") {
    const m = await fakeModule();
    data = m.heuristicProgress ? m.heuristicProgress(text, r, now.local) : { done: false, status: null, next_local: null };
  } else {
    // A week of calendar is enough for "ביום ראשון" or "בשבוע הבא".
    const week = { ...now, upcoming: now.upcoming.slice(0, 8) };
    const when = r.due_local
      ? `${r.due_local.replace("T", " ")} (${r.due_local > now.local ? "still ahead" : "passed"})`
      : "none";
    const lines = [
      describeNow(week),
      "",
      `Reminder: "${r.title}"`,
      `Its time: ${when}`,
      r.repeat ? `Repeats: ${r.repeat}` : null,
      r.notes ? `Notes: ${clip(r.notes.replace(/\s+/g, " ").trim(), 200)}` : null,
      ...(r.log.length
        ? ["Earlier updates, oldest first:", ...r.log.slice(-3).map((u) =>
          `- ${u.at_local.replace("T", " ")} "${clip(u.said, 160)}"${u.status ? ` → ${u.status}` : ""}`)]
        : []),
      "",
      `The user's update:\n"""\n${text}\n"""`,
    ];
    const out = await callJson<ProgressAnswer & { said_when?: boolean }>({
      system: opts.system ?? PROGRESS_SYSTEM,
      user: lines.filter((l) => l !== null).join("\n"),
      schema: PROGRESS_SCHEMA,
      effort: opts.effort ?? PROGRESS_EFFORT,
      maxTokens: 4000,
      meter: opts.meter,
    });
    data = out.data;
    usage = out.usage;
  }
  const done = data.done === true;
  const status = !done && typeof data.status === "string" && data.status.trim()
    ? clip(data.status.trim().replace(/[.。]+$/u, ""), 120)
    : null;
  const picked = !done && typeof data.next_local === "string" && LOCAL_RE.test(data.next_local) && data.next_local > now.local
    ? data.next_local
    : null;
  // Claude's own pick keeps out of the quiet hours (the first notification at a new time ignores them).
  const next = picked && !data.said_when ? outOfQuiet(picked, opts.quiet) : picked;
  return { done, status, next_local: next, usage };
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

// ---------------------------------------------------------------- "תקוע?": small steps
//
// A reminder put off three times or more is usually too big or too vague to start.
// On the user's tap (never by itself), one small call breaks it into steps for its
// list, the first one tiny. About 400 tokens in, 60 out.

export const STEPS_EFFORT = effortFromEnv("CLAUDE_STEPS_EFFORT", "low");
const STEPS_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["steps"],
  properties: { steps: { type: "array", items: { type: "string" } } },
};
export const STEPS_SYSTEM = `You help with one task in "נודניק" (Nudnik), a Hebrew reminders app that nags until a task is marked done. The user has put this task off again and again: it feels too big or too vague to start. Break it into small, concrete steps, in the order to do them.

# Rules
- 3 to 6 steps, in Hebrew.
- The first step is tiny: 2 to 10 minutes, doable right now, with nothing to prepare first. "לפתוח את אתר העירייה ולמצוא את טופס ההנחה", not "להתארגן" or "לחשוב על זה".
- Each step is one action in the infinitive ("להתקשר ל…", "לשלוח…", "לבחור…"), up to 50 characters, no period, no numbering.
- Only what this task needs. Use its notes and where it stands, when given, and leave out what is already done.
- When the task has open list items, they are the plan: break down only the first of them, the one it is stuck on.

# Examples
Task "לסדר את המחסן" → "לפנות מדף אחד ולזרוק מה שלא צריך", "למיין את מה שנשאר לשלוש ערמות", "להוריד לפח את ערמת הזבל", "לתת את ערמת המסירה לשכנים", "להחזיר את השאר למחסן לפי סוג"
Task "להגיש בקשה להחזר מס" → "להיכנס לאתר רשות המסים ולמצוא את הטופס", "להוריד טופס 106 מהעבודה", "למלא את הטופס", "לצרף אישורים ולשלוח"`;

export interface StepsTask {
  title: string;
  notes: string | null;
  progress: string | null; // where it stands
  open_items: string[]; // its list's open items, if any
  postponed: number;
}

/** Small steps for a task that keeps being put off: 2 to 6 short lines, the first one tiny. */
export async function breakSteps(
  t: StepsTask,
  opts: { effort?: Effort; system?: string; meter?: Meter } = {},
): Promise<{ steps: string[]; usage: AiUsage | null }> {
  let raw: unknown;
  let usage: AiUsage | null = null;
  if (Deno.env.get("NUDNIK_FAKE_AI") === "1") {
    const m = await fakeModule();
    raw = m.heuristicSteps ? m.heuristicSteps(t) : [];
  } else {
    const lines = [
      `Task: "${t.title}"`,
      t.notes ? `Notes: ${clip(t.notes.replace(/\s+/g, " ").trim(), 300)}` : null,
      t.progress ? `Where it stands: ${t.progress}` : null,
      t.open_items.length ? `Open list items, in order:\n${t.open_items.slice(0, 12).map((x) => `- ${clip(x, 80)}`).join("\n")}` : null,
      `Put off ${t.postponed} times so far.`,
    ];
    const out = await callJson<{ steps: string[] }>({
      system: opts.system ?? STEPS_SYSTEM,
      user: lines.filter(Boolean).join("\n"),
      schema: STEPS_SCHEMA,
      effort: opts.effort ?? STEPS_EFFORT,
      maxTokens: 2000,
      meter: opts.meter,
    });
    raw = out.data.steps;
    usage = out.usage;
  }
  const seen = new Set<string>();
  const steps = (Array.isArray(raw) ? raw : [])
    .filter((s): s is string => typeof s === "string")
    .map(stepText)
    .filter((s) => s && !seen.has(s) && seen.add(s))
    .slice(0, 6);
  if (steps.length < 2) throw new AiError("ai_bad_output", "too few steps");
  return { steps, usage };
}

/** One step as a list item: "1. ", "2) ", "- ", "• " go; a number that belongs to the step ("10 דקות רק להתחיל") stays. */
function stepText(s: string): string {
  return clip(s.replace(/\s+/g, " ").trim().replace(/^(?:[-–•*]\s*|\d{1,2}\s*[.)]\s*|\d{1,2}\s+[-–]\s+)/u, "").replace(/[.。]+$/u, "").trim(), 80);
}

// ---------------------------------------------------------------- "לפרק לצעדים": a plan for a big goal
//
// "לסדר את הדירה", "לארגן יום הולדת לנועה": a goal too big to do in one go. On the
// user's tap (never by itself), one small call breaks it into steps for its list, each
// with the time to do it; the app then reminds about one step at a time. About 1,100
// tokens in, 250 out. The times are checked in code (timeSteps): later than NOW, in
// order, before the task's own time, and out of the quiet hours.

export const PLAN_EFFORT = effortFromEnv("CLAUDE_PLAN_EFFORT", "low");
const PLAN_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["steps"],
  properties: {
    steps: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["text", "when"],
        properties: {
          text: { type: "string" },
          when: nullable({ type: "string", description: "YYYY-MM-DDTHH:MM, local" }),
        },
      },
    },
  },
};
export const PLAN_SYSTEM = `You plan one big task for "נודניק" (Nudnik), a Hebrew reminders app that nags with notifications until a task is marked done. The user wrote a big or vague goal ("לסדר את הדירה", "לארגן יום הולדת לנועה") and tapped "לפרק לצעדים". Break it into concrete steps in the order to do them, and give each step the time to do it: the app reminds about one step at a time, at that step's time.

# Steps
- 3 to 7 steps, in Hebrew: as few as the task really needs.
- Each step is one concrete action in the infinitive ("להזמין…", "לשלוח…", "לבחור…"), up to 50 characters, no period, no numbering.
- The first step is small and easy to start: 5 to 15 minutes, nothing to prepare first.
- Only what this task needs. Use its notes and where it stands, when given, and leave out what is already done.
- When the task has open list items, they are its plan already: break down only the first of them.

# Times
"when" is a local time "YYYY-MM-DDTHH:MM" read from the calendar, later than NOW.
- The first step soon: within the next few hours today, or tomorrow morning when today is almost over.
- Then the way a person would really do it: what needs others to answer or deliver (booking a place, ordering, invitations, appointments) early; what must be fresh or last-minute (food, flowers, picking something up) close to the end. At most two steps on one day, unless the whole task is due today or tomorrow.
- Due given: every step before it, with a little time to spare; the last one may be on its day, before its hour.
- No Due: all done within about a week, a few days for a smaller task.
- Waking hours, outside the quiet hours. Chores at home on weekday evenings (18:00–21:00) or weekend mornings; calls, errands and anything that needs a business open on Sunday to Thursday 09:00–17:00 or Friday morning. Friday afternoon and Saturday are the weekend in Israel.
- Round times: :00 or :30.

# Examples
NOW: 2026-12-13 20:10, Sunday. Task "לארגן יום הולדת לנועה", Due 2026-12-24 17:00 (Thursday) →
"לבחור מקום ולבדוק שהוא פנוי" 2026-12-13T20:30, "לשלוח הזמנות להורים בקבוצה" 2026-12-14T19:00, "להזמין עוגה" 2026-12-16T10:00, "לקנות כיבוד וקישוטים" 2026-12-21T18:30, "להכין שקיות הפתעה" 2026-12-22T19:00, "לאסוף את העוגה" 2026-12-24T12:00
NOW: 2026-12-11 09:15, Friday. Task "לסדר את הדירה", no Due →
"לפנות את השולחן בסלון" 2026-12-11T09:30, "לעבור על הארון בחדר השינה" 2026-12-12T10:00, "לסדר את המטבח והמקרר" 2026-12-13T19:00, "להוציא לפח ולמסירה מה שלא צריך" 2026-12-14T19:00, "לשטוף רצפות" 2026-12-15T19:00`;

export interface PlanTask {
  title: string;
  notes: string | null;
  progress: string | null; // where it stands
  open_items: string[]; // its list's open items, if any
  due_local: string | null; // its own time when still ahead, YYYY-MM-DDTHH:mm: every step comes before it
  timed: boolean; // false: steps without times (a repeating reminder, or one that waits for a place)
}
export interface PlanStep {
  text: string;
  at_local: string | null; // when to do it, YYYY-MM-DDTHH:mm in the user's zone; null: right after the one before
}

const weekdayOfDate = (date: string) => new Date(`${date}T12:00:00Z`).getUTCDay();
/** A local "YYYY-MM-DDTHH:mm" plus some minutes, as a wall clock (no time zone). */
function plusMinutes(local: string, min: number): string {
  return new Date(Date.parse(`${local}:00Z`) + min * 60_000).toISOString().slice(0, 16);
}

/**
 * The steps' times, as the app can use them: later than NOW (by 10 minutes), in order,
 * not after the task's own time, and out of the quiet hours. A time that breaks a rule
 * goes (that step just follows the one before). The first step always has one: when
 * Claude gave none that fits, in half an hour (as "תקוע?" does).
 */
export function timeSteps(
  steps: { text: string; when: unknown }[],
  nowLocal: string,
  opts: { due_local?: string | null; quiet?: { from: string; to: string } | null; timed?: boolean } = {},
): PlanStep[] {
  if (opts.timed === false) return steps.map((s) => ({ text: s.text, at_local: null }));
  const soonest = plusMinutes(nowLocal, 10);
  const due = opts.due_local && opts.due_local > soonest ? opts.due_local : null;
  const fits = (t: string | null) => (t && t >= soonest && (!due || t <= due) ? t : null);
  const times = steps.map((s) => {
    if (typeof s.when !== "string" || !LOCAL_RE.test(s.when)) return null;
    const t = fits(s.when > (due ?? "9999") ? due : s.when);
    return t ? fits(outOfQuiet(t, opts.quiet)) : null;
  });
  if (steps.length && !times[0]) {
    // half an hour from now, on a quarter hour, out of the quiet hours (and never after its own time)
    const half = plusMinutes(nowLocal, 30);
    const m = Number(half.slice(14, 16));
    const t = outOfQuiet(plusMinutes(half, (15 - (m % 15)) % 15), opts.quiet);
    times[0] = due && t > due ? due : t;
  }
  let last = "";
  return steps.map((s, i) => {
    const t = times[i] && times[i]! >= last ? times[i] : null;
    if (t) last = t;
    return { text: s.text, at_local: t };
  });
}

/** Steps with times for a big goal: 2 to 7 short lines, the first one small and soon. */
export async function planSteps(
  t: PlanTask,
  now: NowInfo,
  opts: { quiet?: { from: string; to: string } | null; effort?: Effort; system?: string; meter?: Meter } = {},
): Promise<{ steps: PlanStep[]; usage: AiUsage | null }> {
  let raw: unknown;
  let usage: AiUsage | null = null;
  const timed = t.timed !== false;
  if (Deno.env.get("NUDNIK_FAKE_AI") === "1") {
    const m = await fakeModule();
    raw = m.heuristicPlan ? m.heuristicPlan(t, now.local) : [];
  } else {
    // The calendar reaches the task's own day (up to six weeks), or a week and a half without one.
    const today = now.local.slice(0, 10);
    const until = t.due_local && timed ? t.due_local.slice(0, 10) : addDays(today, 10);
    const span = Math.min(42, Math.max(10, Math.round((Date.parse(until) - Date.parse(today)) / 864e5)));
    const upcoming = Array.from({ length: span }, (_, i) => {
      const date = addDays(today, i + 1);
      return { date, weekday: weekdayOfDate(date) };
    });
    const due = t.due_local && timed
      ? `Due: ${t.due_local.replace("T", " ")} (${EN_WEEKDAYS[weekdayOfDate(t.due_local.slice(0, 10))]})`
      : "No Due";
    const lines = [
      timed ? describeNow({ ...now, upcoming }) : null,
      `Task: "${t.title}"`,
      timed ? due : null,
      t.notes ? `Notes: ${clip(t.notes.replace(/\s+/g, " ").trim(), 300)}` : null,
      t.progress ? `Where it stands: ${t.progress}` : null,
      t.open_items.length ? `Open list items, in order:\n${t.open_items.slice(0, 12).map((x) => `- ${clip(x, 80)}`).join("\n")}` : null,
      timed ? `Quiet hours (no notifications): ${opts.quiet ? `${opts.quiet.from}–${opts.quiet.to}` : "none"}` : null,
      timed ? null : `This task has no time of its own (it repeats, or waits for a place): give "when" null for every step.`,
    ];
    const out = await callJson<{ steps: { text: string; when: string | null }[] }>({
      system: opts.system ?? PLAN_SYSTEM,
      user: lines.filter(Boolean).join("\n"),
      schema: PLAN_SCHEMA,
      effort: opts.effort ?? PLAN_EFFORT,
      maxTokens: 3000,
      meter: opts.meter,
    });
    raw = out.data.steps;
    usage = out.usage;
  }
  const seen = new Set<string>();
  const cleaned = (Array.isArray(raw) ? raw : [])
    .filter((s): s is { text: string; when: unknown } => typeof s?.text === "string")
    .map((s) => ({ text: stepText(s.text), when: s.when }))
    .filter((s) => s.text && !seen.has(s.text) && seen.add(s.text))
    .slice(0, 8);
  if (cleaned.length < 2) throw new AiError("ai_bad_output", "too few steps");
  return { steps: timeSteps(cleaned, now.local, { due_local: t.due_local, quiet: opts.quiet, timed }), usage };
}

// ---------------------------------------------------------------- asking נודניק
//
// The search field also takes a question: "מה יש לי מחר?", "מתי שילמתי ארנונה?",
// "תזיז את כל מה שבשישי לראשון". One call with the user's reminders, open and done,
// as short handles. Changes come back as suggestions that the user confirms in the
// app; nothing is changed here.

export const ASK_EFFORT = effortFromEnv("CLAUDE_ASK_EFFORT", "low");
const ASK_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["answer", "refs", "actions"],
  properties: {
    answer: { type: "string" },
    refs: { type: "array", items: { type: "string" } },
    actions: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["reminder", "action", "due_local"],
        properties: {
          reminder: { type: "string" },
          action: { type: "string", enum: ["done", "move", "delete"] },
          due_local: nullable({ type: "string", description: "YYYY-MM-DDTHH:mm, for move" }),
        },
      },
    },
  },
};
export const ASK_SYSTEM = `You answer the user's question about their own reminders in "נודניק" (Nudnik), a Hebrew reminders app. You get NOW with a calendar, the open reminders (handles r1, r2, …) and the ones marked done (handles d1, d2, …, newest first). Answer with three fields.

# answer
A short answer in Hebrew: at most 3 lines, up to 300 characters.
- Only facts from the lists. When nothing fits, say so plainly: "לא מצאתי תזכורת על ארנונה".
- Times as people say them, read from NOW and the calendar: "מחר ב־10:00", "ביום שלישי", "ב־3 בנובמבר". Done ones by when they were done: "סומן בוצע ב־12 בנובמבר".
- When the question asks for a list ("מה יש לי מחר?"), name how many and the most important; refs carries the rest.
- No second-person verbs ("שילמת", "תעשה"): "סומן בוצע ב־…", "מחר יש 3 דברים".
- For a change request, say briefly what would change ("להעביר 3 תזכורות משישי לראשון"); the app asks the user before it does it.

# refs
The handles the answer is about, in the order of the answer, up to 12. [] when none.

# actions
Only when the user asks to change reminders: "תזיז / תעביר / תדחה" → "move" with the new due_local; "סיימתי / תסמן שעשיתי" → "done"; "תמחק / תבטל" → "delete". One entry for each open reminder (r handles only). Otherwise [].
- due_local for "move": local "YYYY-MM-DDTHH:mm", later than NOW. Keep each reminder's hour unless the user names another; "מה שבשישי" means the open reminders whose time falls on the coming Friday.

# Example
NOW: 2026-12-03 18:00, Thursday. Open: r1 "לשלם ארנונה" 2026-12-04 10:00; r2 "לקנות חלה" 2026-12-04 12:00. Done: d1 "לשלם ארנונה" due 2026-11-04 10:00, done 2026-11-05 09:12.
- "מתי שילמתי ארנונה?" → answer "ב־5 בנובמבר, וגם מחר ב־10:00 יש תשלום ארנונה פתוח", refs [d1, r1], actions []
- "תזיז את כל מה שבשישי לראשון" → answer "להעביר 2 תזכורות משישי לראשון, באותן השעות", refs [r1, r2], actions r1 move 2026-12-06T10:00, r2 move 2026-12-06T12:00`;

export interface AskReminder {
  id: string;
  title: string;
  due_local: string | null;
  done_local: string | null; // null: still open
  repeat: string | null;
  progress: string | null;
  place: string | null;
}
export interface AskAction {
  reminder_id: string;
  action: "done" | "move" | "delete";
  due_local: string | null;
}

/** One question about the user's reminders: a short answer, the reminders it is about, and changes to suggest. */
export async function askNudnik(
  question: string,
  now: NowInfo,
  open: AskReminder[],
  done: AskReminder[],
  opts: { effort?: Effort; system?: string; meter?: Meter } = {},
): Promise<{ answer: string; refs: string[]; actions: AskAction[]; usage: AiUsage | null }> {
  const byHandle = new Map<string, AskReminder>();
  const line = (r: AskReminder, handle: string) => {
    byHandle.set(handle, r);
    const when = r.due_local ? r.due_local.replace("T", " ") : r.place ? `waits for a place (${r.place})` : "no time";
    return `- ${handle}: ${clip(r.title, 100)} · ${when}` +
      (r.done_local ? ` · done ${r.done_local.replace("T", " ")}` : "") +
      (r.repeat ? ` · repeats ${r.repeat}` : "") +
      (r.progress ? ` · stands: ${clip(r.progress, 60)}` : "");
  };
  const openLines = open.map((r, i) => line(r, `r${i + 1}`));
  const doneLines = done.map((r, i) => line(r, `d${i + 1}`));
  let data: { answer?: unknown; refs?: unknown; actions?: { reminder?: unknown; action?: unknown; due_local?: unknown }[] };
  let usage: AiUsage | null = null;
  if (Deno.env.get("NUDNIK_FAKE_AI") === "1") {
    const m = await fakeModule();
    const handles = [...byHandle.entries()].map(([handle, r]) => ({ handle, ...r }));
    data = m.heuristicAsk ? m.heuristicAsk(question, handles, now.local) : { answer: "", refs: [], actions: [] };
  } else {
    const out = await callJson<typeof data>({
      system: opts.system ?? ASK_SYSTEM,
      user: [
        describeNow(now),
        "",
        "Open reminders:",
        openLines.join("\n") || "(none)",
        "",
        "Done, newest first:",
        doneLines.join("\n") || "(none)",
        "",
        `The question:\n"""\n${question}\n"""`,
      ].join("\n"),
      schema: ASK_SCHEMA,
      effort: opts.effort ?? ASK_EFFORT,
      maxTokens: 4000,
      meter: opts.meter,
    });
    data = out.data;
    usage = out.usage;
  }
  const answer = typeof data.answer === "string" ? clip(data.answer.trim(), 400) : "";
  const refs = [...new Set((Array.isArray(data.refs) ? data.refs : []).map((x) => String(x).trim()))]
    .map((h) => byHandle.get(h)?.id)
    .filter((x): x is string => Boolean(x))
    .slice(0, 12);
  const seen = new Set<string>();
  const actions: AskAction[] = [];
  for (const a of Array.isArray(data.actions) ? data.actions : []) {
    const handle = String(a?.reminder ?? "").trim();
    const r = handle.startsWith("r") ? byHandle.get(handle) : undefined;
    const action = a?.action as AskAction["action"];
    if (!r || seen.has(r.id) || !["done", "move", "delete"].includes(action)) continue;
    const due = action === "move" && typeof a.due_local === "string" && LOCAL_RE.test(a.due_local) && a.due_local > now.local
      ? a.due_local
      : null;
    if (action === "move" && !due) continue;
    seen.add(r.id);
    actions.push({ reminder_id: r.id, action, due_local: due });
  }
  return { answer, refs, actions, usage };
}
