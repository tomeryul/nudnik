// Claude does the thinking: turning a typed/dictated note into reminders,
// grouping them into categories, and writing the escalating nag lines.
//
// Runs on Claude Haiku 5.5, a small fast model. So the prompts explain why each
// field matters, walk through the steps, and show worked examples, and the code
// does the fiddly parts: it hands the model short handles (c1, r1, …) instead of
// UUIDs and maps them back, and it rolls a time that already passed today to
// tomorrow.
import Anthropic from "npm:@anthropic-ai/sdk@1.14.0";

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

export const COLORS = [
  "red", "orange", "yellow", "green", "mint", "teal", "cyan",
  "blue", "indigo", "purple", "pink", "brown", "gray",
] as const;
export const NAG_CHOICES = [0, 5, 10, 15, 30, 60, 120] as const;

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
  input_tokens: number;
  output_tokens: number;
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
          "title", "notes", "due_local", "category", "new_category",
          "priority", "nag_every_min", "nag_lines",
        ],
        properties: {
          title: { type: "string", description: "Short, actionable, no date or time words" },
          notes: nullable({ type: "string" }),
          due_local: nullable({ type: "string", description: "Local wall-clock time YYYY-MM-DDTHH:mm, or null" }),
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

const PARSE_SYSTEM = `You are the brain of "נודניק" (Nudnik), a Hebrew reminders app. The user types or dictates a quick note, and you turn it into reminder cards. The app shows your cards to the user to confirm. Then, at each reminder's time, the app sends a push notification, and it keeps nagging every few minutes until the user taps "בוצע" (done). Everything you write ends up on the user's screen or lock screen, so it must be short, natural and correct.

# How to work

1. Read the whole note. Dictated notes can contain speech-recognition mistakes: fix obvious ones and drop filler ("אממ", "כאילו", "תזכיר לי ש…", "תרשום ש…"), but never change the meaning or invent details.
2. Split the note into tasks: one reminder per distinct thing to do. "לקנות חלב ולהתקשר לאמא" is two reminders. Details of one task stay in that one reminder. A shopping list for one trip is one reminder ("לקנות חלב, ביצים ולחם"); when the list is long, the title is "קניות בסופר" and the items go in notes.
3. Fill in every field below for each reminder, then check each one against its rules.

# Fields

## title
- Short and actionable, in the language of the note (usually Hebrew), at most about 60 characters.
- Usually starts with a verb in the infinitive: "להתקשר לאמא", "לשלם חשבון חשמל", "לקבוע תור לרופא שיניים".
- Keep the names, places and objects from the note. Leave out every date and time word ("מחר", "בשמונה", "בעוד שעה"): the time goes in due_local.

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
- A deadline ("עד מחר בצהריים", "לפני יום חמישי") is not the reminder time: remind early enough to act. Use 09:00 on the deadline day, or 3 hours before the deadline time if that is earlier. Put the deadline itself in notes ("עד מחר ב-13:00").
- The result must be later than NOW.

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

export interface ExistingCategory {
  id: string;
  name: string;
  emoji: string | null;
}

export interface ParsedReminder {
  title: string;
  notes: string | null;
  due_local: string | null;
  category_id: string | null;
  new_category: { name: string; emoji: string; color: string } | null;
  priority: "low" | "normal" | "high";
  nag_every_min: number | null;
  nag_lines: string[];
}

type RawReminder = Omit<ParsedReminder, "category_id"> & { category: string | null };

const HE_WEEKDAYS = ["ראשון", "שני", "שלישי", "רביעי", "חמישי", "שישי", "שבת"];
const EN_WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export interface NowInfo {
  local: string; // YYYY-MM-DDTHH:mm
  weekday: number; // 0 = Sunday
  tz: string;
  upcoming: { date: string; weekday: number }[]; // the next days, starting tomorrow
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
    `NOW: ${date} ${time}, יום ${HE_WEEKDAYS[now.weekday]} (${EN_WEEKDAYS[now.weekday]}). Time zone: ${now.tz}.`,
    "",
    "Calendar:",
    ...lines,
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
}): Promise<{ data: T; usage: AiUsage }> {
  let res;
  try {
    // No `fallbacks`: Claude Haiku 5.5 has no server-side fallback.
    res = await anthropic().beta.messages.create({
      model: MODEL,
      max_tokens: opts.maxTokens,
      system: opts.system,
      messages: [{ role: "user", content: opts.user }],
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
  if (res.stop_reason === "refusal") throw new AiError("ai_refused");
  if (res.stop_reason === "max_tokens") throw new AiError("ai_truncated");
  const text = res.content
    .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
    .map((b) => b.text)
    .join("");
  const usage = { input_tokens: res.usage?.input_tokens ?? 0, output_tokens: res.usage?.output_tokens ?? 0 };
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

export async function parseNote(
  text: string,
  now: NowInfo,
  categories: ExistingCategory[],
  opts: { effort?: Effort; system?: string; shared?: boolean; image?: SharedImage } = {},
): Promise<{ reminders: ParsedReminder[]; usage: AiUsage | null }> {
  if (Deno.env.get("NUDNIK_FAKE_AI") === "1") {
    const m = await fakeModule();
    return { reminders: await m.heuristicParse(text, now.local, categories), usage: null };
  }
  const cats = categoryHandles(categories);
  const head = `${describeNow(now)}\n\nThe user's existing categories:\n${cats.text}\n\n`;
  const shared = opts.shared || Boolean(opts.image);
  const note = shared
    ? `Shared through the iPhone Shortcut${opts.image ? " (the picture is attached above)" : ""}:\n"""\n${text || "(no text, only the picture)"}\n"""`
    : `Note:\n"""\n${text}\n"""`;
  const user: string | Anthropic.Beta.BetaContentBlockParam[] = opts.image
    ? [
      { type: "image", source: { type: "base64", media_type: opts.image.media_type, data: opts.image.data } },
      { type: "text", text: head + note },
    ]
    : head + note;
  const { data, usage } = await callJson<{ reminders: RawReminder[] }>({
    system: (opts.system ?? PARSE_SYSTEM) + (shared ? SHARED_SYSTEM : ""),
    user,
    schema: PARSE_SCHEMA,
    effort: opts.effort ?? PARSE_EFFORT,
    maxTokens: 12000,
  });
  const reminders = (data.reminders ?? []).map(({ category, ...r }) => ({
    ...r,
    category_id: category ? cats.toId.get(category.trim()) ?? null : null,
    due_local: rollPastToday(r.due_local, now),
  }));
  return { reminders, usage };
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
  opts: { effort?: Effort; system?: string } = {},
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
