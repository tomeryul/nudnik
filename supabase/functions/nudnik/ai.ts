// Claude does the thinking: turning a typed/dictated note into reminders,
// grouping them into categories, and writing the escalating nag lines.
import Anthropic from "npm:@anthropic-ai/sdk@1.14.0";

export const MODEL = Deno.env.get("CLAUDE_MODEL") ?? "claude-opus-5-5";
type Effort = "low" | "medium" | "high" | "xhigh" | "max";
const PARSE_EFFORT = (Deno.env.get("CLAUDE_PARSE_EFFORT") ?? "low") as Effort;
const ORGANIZE_EFFORT = (Deno.env.get("CLAUDE_ORGANIZE_EFFORT") ?? "high") as Effort;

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

const nullable = (schema: Record<string, unknown>) => ({ anyOf: [schema, { type: "null" }] });

const CATEGORY_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["name", "emoji", "color"],
  properties: {
    name: { type: "string" },
    emoji: { type: "string" },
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
      items: {
        type: "object",
        additionalProperties: false,
        required: [
          "title", "notes", "due_local", "category_id", "new_category",
          "priority", "nag_every_min", "nag_lines",
        ],
        properties: {
          title: { type: "string" },
          notes: nullable({ type: "string" }),
          due_local: nullable({ type: "string" }),
          category_id: nullable({ type: "string" }),
          new_category: nullable(CATEGORY_SCHEMA),
          priority: { type: "string", enum: ["low", "normal", "high"] },
          nag_every_min: nullable({ type: "integer", enum: [...NAG_CHOICES] }),
          nag_lines: { type: "array", items: { type: "string" } },
        },
      },
    },
  },
};

const PARSE_SYSTEM = `You turn quick notes into reminders for "נודניק" (Nudnik), a reminders app that keeps sending push notifications until the user marks a task done.

The user typed or dictated the note. Dictation can contain recognition mistakes: fix obvious ones and drop filler words, but never change the meaning. Write every user-facing string in the language of the note (usually Hebrew).

Return one reminder per distinct task. Split a note that holds several tasks ("לקנות חלב ולהתקשר לאמא" is two reminders). A single task with details stays one reminder.

For each reminder:
- title: short and actionable, usually starting with a verb in the infinitive ("להתקשר לאמא"). No date or time words in the title. At most about 60 characters.
- notes: details worth keeping (items to buy, an address, a phone number, a link), otherwise null.
- due_local: when to remind, as local wall-clock time "YYYY-MM-DDTHH:mm", resolved against NOW in the user's message. A time with no date means its next occurrence (today if still ahead, otherwise tomorrow). A bare hour 1-11 with no morning/evening cue means its next occurrence on a 12-hour clock (at 15:00, "בשבע" is 19:00 today). Parts of day: בבוקר 09:00, בצהריים 13:00, אחר הצהריים 16:00, בערב 19:00, בלילה 21:00. A date with no time gets 09:00, or the part of day mentioned. "בעוד X" is NOW plus X. A weekday name is its next occurrence. If the note has no time cue at all, use null; never invent one.
- category: group related reminders. If an existing category fits, set category_id to its id and new_category to null. Otherwise set category_id to null and propose new_category: a short name (one or two words, like "קניות", "רכב", "יום הולדת לנועה"), one emoji, and a color. Prefer groupings that will collect several related tasks over vague buckets like "כללי" or "שונות". Don't make a category so narrow it will only ever hold this one reminder, unless it is a clear project or event. Reminders in the same note that belong together share one category.
- priority: "high" only when the note signals urgency or a hard deadline ("דחוף", "חייב", "לא לשכוח!"), "low" for nice-to-haves, otherwise "normal".
- nag_every_min: only when the user said how often to nag ("תציק לי כל 5 דקות" is 5, "רק פעם אחת" is 0); otherwise null.
- nag_lines: exactly 4 notification lines for when the user keeps ignoring it, escalating from a friendly nudge to a cheeky, persistent, funny nudnik. Never rude, insulting or guilt-tripping. Each line at most 70 characters, specific to this task, at most one emoji, and not just the title repeated. Address the user without gendered verb forms: use infinitives or impersonal phrasing ("רק לסמן בוצע ונשתוק", not "תסמן").`;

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

const HE_WEEKDAYS = ["ראשון", "שני", "שלישי", "רביעי", "חמישי", "שישי", "שבת"];

export interface NowInfo {
  local: string; // YYYY-MM-DDTHH:mm
  weekday: number; // 0 = Sunday
  tz: string;
  upcoming: { date: string; weekday: number }[]; // the next 7 days
}

function describeNow(now: NowInfo): string {
  const [date, time] = now.local.split("T");
  const days = now.upcoming.map((d) => `${d.date} (יום ${HE_WEEKDAYS[d.weekday]})`).join(", ");
  return `NOW: ${date} ${time}, יום ${HE_WEEKDAYS[now.weekday]}, time zone ${now.tz}\nNext days: ${days}`;
}

async function callJson<T>(opts: {
  system: string;
  user: string;
  schema: Record<string, unknown>;
  effort: Effort;
  maxTokens: number;
}): Promise<T> {
  let res;
  try {
    res = await anthropic().beta.messages.create({
      model: MODEL,
      max_tokens: opts.maxTokens,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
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
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new AiError("ai_bad_output", text.slice(0, 200));
  }
}

async function fakeModule() {
  const path = Deno.env.get("NUDNIK_FAKE_AI_MODULE");
  if (!path) throw new AiError("ai_unavailable");
  return await import(path);
}

export async function parseNote(
  text: string,
  now: NowInfo,
  categories: ExistingCategory[],
): Promise<ParsedReminder[]> {
  if (Deno.env.get("NUDNIK_FAKE_AI") === "1") {
    const m = await fakeModule();
    return m.heuristicParse(text, now.local, categories);
  }
  const catList = categories.length
    ? categories.map((c) => `- ${c.id} — ${c.emoji ?? ""} ${c.name}`.replace("  ", " ")).join("\n")
    : "(none yet)";
  const user = `${describeNow(now)}\n\nExisting categories (id — name):\n${catList}\n\nNote:\n"""\n${text}\n"""`;
  const out = await callJson<{ reminders: ParsedReminder[] }>({
    system: PARSE_SYSTEM,
    user,
    schema: PARSE_SCHEMA,
    effort: PARSE_EFFORT,
    maxTokens: 8000,
  });
  return out.reminders ?? [];
}

const ORGANIZE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["categories", "assignments"],
  properties: {
    categories: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["key", "existing_id", "name", "emoji", "color"],
        properties: {
          key: { type: "string" },
          existing_id: nullable({ type: "string" }),
          name: { type: "string" },
          emoji: { type: "string" },
          color: { type: "string", enum: [...COLORS] },
        },
      },
    },
    assignments: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["reminder_id", "category_key"],
        properties: {
          reminder_id: { type: "string" },
          category_key: { type: "string" },
        },
      },
    },
  },
};

const ORGANIZE_SYSTEM = `You organize the open reminders of "נודניק", a Hebrew reminders app, into categories of related tasks.

Look at what the tasks are about and group the ones that are related: same errand or place (קניות, סופר, בית מרקחת), same project or event (שיפוץ המטבח, יום הולדת לנועה), same area of life (עבודה, בריאות, רכב, כספים, משפחה, ילדים, לימודים). Prefer meaningful, specific groupings that a person would recognise at a glance; avoid vague buckets like "כללי" or "שונות" unless a task truly fits nowhere else. Usually 3 to 10 categories; a category with a single reminder is fine only when nothing else is related.

Rules:
- Every reminder id from the input appears in assignments exactly once.
- Reuse an existing category when it fits: set existing_id to its id. You may refine its name or emoji, but keep names the user would recognise. Merge existing categories that mean the same thing. Use existing_id null for new categories.
- key: a short unique handle like "c1", used only to link assignments to categories.
- name: one to three words, in the language of the reminders. One emoji per category. Pick a fitting color, and use different colors for different categories where possible.
- Include only categories that receive at least one reminder.`;

export interface OrganizePlan {
  categories: { key: string; existing_id: string | null; name: string; emoji: string; color: string }[];
  assignments: { reminder_id: string; category_key: string }[];
}

export async function organize(
  reminders: { id: string; title: string; notes: string | null; category: string | null }[],
  categories: ExistingCategory[],
): Promise<OrganizePlan> {
  if (Deno.env.get("NUDNIK_FAKE_AI") === "1") {
    const m = await fakeModule();
    return m.heuristicOrganize(reminders, categories);
  }
  const catList = categories.length
    ? categories.map((c) => `- ${c.id} — ${c.emoji ?? ""} ${c.name}`).join("\n")
    : "(none yet)";
  const remList = reminders.map((r) =>
    `- ${r.id} — ${r.title}${r.notes ? ` (${r.notes.slice(0, 120)})` : ""}${r.category ? ` [now in: ${r.category}]` : ""}`
  ).join("\n");
  return await callJson<OrganizePlan>({
    system: ORGANIZE_SYSTEM,
    user: `Existing categories (id — name):\n${catList}\n\nOpen reminders (id — title):\n${remList}`,
    schema: ORGANIZE_SCHEMA,
    effort: ORGANIZE_EFFORT,
    maxTokens: 16000,
  });
}
