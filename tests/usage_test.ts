// Claude tokens used (Settings → Claude): every call to Claude is written to
// nudnik.ai_usage with its list price, and GET /usage adds them up for today, this
// month and everything, for the account and for the whole app. Runs the function
// in-process against the local database and a fake Claude API:
//
//   deno run -A tests/usage_test.ts
// It empties nudnik.users and nudnik.ai_usage in the local database, so it refuses any other database.
import postgres from "npm:postgres@3.4.10";

const DB = Deno.env.get("NUDNIK_DB_URL") ?? "postgres://postgres:postgres@127.0.0.1:5432/nudnik_dev";
if (!/@(127\.0\.0\.1|localhost)[:/]/.test(DB)) throw new Error("local database only");
const sql = postgres(DB, { onnotice: () => {} });

let failures = 0;
const check = (ok: boolean, msg: string, got?: unknown) => {
  console.log(ok ? "✔" : "✘", msg, ok || got === undefined ? "" : JSON.stringify(got));
  if (!ok) failures++;
};
const near = (a: number, b: number) => Math.abs(a - b) < 1e-9;

// ---- a fake Claude: answers every call with an empty, valid object for its schema,
// and the usage (and stop reason) the test sets for the next call.
let next = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
let stopReason = "end_turn";
let calls = 0;
const empty = (schema: any): unknown => {
  if (schema?.anyOf) return null;
  if (schema?.type === "array") return [];
  if (schema?.type === "object") {
    return Object.fromEntries((schema.required ?? []).map((k: string) => [k, empty(schema.properties[k])]));
  }
  return schema?.type === "boolean" ? false : "";
};
const claude = Deno.serve({ port: 8796, hostname: "127.0.0.1", onListen() {} }, async (req) => {
  const b = await req.json();
  calls++;
  return Response.json({
    id: `msg_${calls}`,
    type: "message",
    role: "assistant",
    model: b.model,
    content: [{ type: "text", text: JSON.stringify(empty(b.output_config?.format?.schema)) }],
    stop_reason: stopReason,
    stop_sequence: null,
    usage: next,
  });
});

Deno.env.set("NUDNIK_DB_URL", DB);
Deno.env.set("ANTHROPIC_API_KEY", "sk-test");
Deno.env.set("ANTHROPIC_BASE_URL", "http://127.0.0.1:8796");
Deno.env.delete("NUDNIK_FAKE_AI");
Deno.env.delete("CLAUDE_MODEL");
const { handle } = await import("../supabase/functions/nudnik/app.ts");

const KEY = "nd-test-usage-" + "x".repeat(40);
const OTHER = "nd-test-usage-other-" + "y".repeat(40);
async function api(path: string, method = "GET", body?: unknown, key = KEY) {
  const res = await handle(new Request(`http://local/functions/v1/nudnik${path}`, {
    method,
    headers: { "x-nudnik-key": key, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }));
  const text = await res.text();
  return { status: res.status, data: text.trim() ? JSON.parse(text) : null };
}
const sha = async (s: string) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))]
    .map((b) => b.toString(16).padStart(2, "0")).join("");

await sql`delete from nudnik.ai_usage`;
await sql`delete from nudnik.users`;
const s = await api("/session", "POST", { tz: "Asia/Jerusalem" });
check(s.status === 200 && s.data.created, "the account is made", s.data);

// Nothing yet.
let u = await api("/usage");
check(u.status === 200, "GET /usage answers", u);
check(u.data.total.calls === 0 && u.data.since === null && u.data.kinds.length === 0, "a new account has used nothing", u.data);
check(u.data.model === "claude-haiku-5-5" && u.data.price?.input === 0.10 && u.data.price?.output === 0.50,
  "it names the model and its list price", { model: u.data.model, price: u.data.price });

// A note: 2,000 tokens in, 300 out at $0.10 / $0.50 per million.
next = { input_tokens: 2000, output_tokens: 300, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
let r = await api("/parse", "POST", { text: "לקנות חלב מחר בבוקר" });
check(r.status === 200, "a note is read", r);
u = await api("/usage");
check(u.data.today.calls === 1 && u.data.today.input === 2000 && u.data.today.output === 300, "today counts the note", u.data.today);
check(near(u.data.today.cost, 0.00035), "and its price: 2,000 × $0.10 + 300 × $0.50 per million", u.data.today.cost);
check(u.data.kinds.length === 1 && u.data.kinds[0].kind === "note", "it is counted as a note", u.data.kinds);
check(typeof u.data.since === "string", "counting has a start date", u.data.since);

// A command first ("סיימתי עם…"), then the rest of the note: two calls, two kinds.
next = { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
await sql`
  insert into nudnik.reminders (user_id, title) values (${await sha(KEY)}, 'לקנות חלב')`;
r = await api("/parse", "POST", { text: "סיימתי עם החלב" });
check(r.status === 200, "a command is read", r);
u = await api("/usage");
const kinds = Object.fromEntries(u.data.kinds.map((k: any) => [k.kind, k]));
check(kinds.command?.calls === 1 && kinds.command?.input === 1000, "the command reader's tokens are counted", u.data.kinds);

// A prompt over 100,000 tokens (cache reads count) is priced on Haiku's second card: $0.50 / $2.50.
next = { input_tokens: 60_000, output_tokens: 4000, cache_read_input_tokens: 50_000, cache_creation_input_tokens: 0 };
const before = u.data.today.cost;
r = await api("/organize", "POST", {});
check(r.status === 200, "organizing runs", r);
u = await api("/usage");
const longCost = (60_000 * 0.50 + 50_000 * 0.05 + 4000 * 2.50) / 1e6;
check(near(u.data.today.cost - before, longCost), "a prompt over 100K tokens costs the long-prompt price", u.data.today.cost - before);
check(u.data.kinds.some((k: any) => k.kind === "organize" && k.input === 110_000 && k.output === 4000),
  "organizing is counted, cache reads as tokens read", u.data.kinds);

// A cut-off answer is an error for the app, but its tokens were paid for and are counted.
next = { input_tokens: 500, output_tokens: 12000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
stopReason = "max_tokens";
const callsBefore = u.data.total.calls;
r = await api("/parse", "POST", { text: "להתקשר לאמא בערב" });
stopReason = "end_turn";
check(r.status === 502 && r.data.error === "ai_truncated", "a cut-off answer fails", r);
u = await api("/usage");
check(u.data.total.calls === callsBefore + 1, "but its tokens are counted", u.data.total);

// Old usage counts in the total, not in today or this month.
const me = await sha(KEY);
await sql`
  insert into nudnik.ai_usage (user_id, at, kind, model, input_tokens, output_tokens, cost_usd)
  values (${me}, now() - interval '62 days', 'note', 'claude-haiku-5-5', 7000, 700, 0.00105)`;
const u2 = await api("/usage");
check(u2.data.total.input === u.data.total.input + 7000 && u2.data.month.input === u.data.month.input,
  "last time's usage is in the total only", { total: u2.data.total, month: u2.data.month });
check(new Date(u2.data.since) < new Date(u.data.since), "counting starts at the first call", u2.data.since);

// The whole app: another account and the prompt tests are in it, not in this account's numbers.
await sql`insert into nudnik.users (id) values (${await sha(OTHER)})`;
await sql`
  insert into nudnik.ai_usage (user_id, kind, model, input_tokens, output_tokens, cost_usd)
  values (${await sha(OTHER)}, 'chat', 'claude-haiku-5-5', 40000, 9000, 0.0085)`;
const [{ value: secret }] = await sql`select value from nudnik.config where key = 'cron_secret'`;
next = { input_tokens: 3000, output_tokens: 400, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
const check1 = await handle(new Request("http://local/functions/v1/nudnik/ai-check", {
  method: "POST",
  headers: { "x-cron-secret": secret, "content-type": "application/json" },
  body: JSON.stringify({ text: "לשלם ארנונה עד סוף החודש" }),
}));
check(check1.status === 200, "a prompt test runs", check1.status);
const u3 = await api("/usage");
check(u3.data.month.input === u2.data.month.input, "neither is in this account's month", u3.data.month);
check(u3.data.app.month.input === u2.data.month.input + 40000 + 3000, "both are in the whole app's month", u3.data.app.month);
check(u3.data.app.tests.calls === 1 && u3.data.app.tests.input === 3000, "the prompt tests are told apart", u3.data.app.tests);
check(u3.data.app.total.calls === u3.data.total.calls + 2, "the app's total has them too", u3.data.app.total);

// Deleting an account keeps its tokens in the app's total (they were paid for).
await sql`delete from nudnik.users where id = ${await sha(OTHER)}`;
const u4 = await api("/usage");
check(u4.data.app.total.calls === u3.data.app.total.calls, "a deleted account's tokens stay in the app's total", u4.data.app.total);

// Every row has a price.
const [{ n }] = await sql`select count(*)::int as n from nudnik.ai_usage where cost_usd is null`;
check(n === 0, "every call has a price", n);
check(calls === 5, "the fake Claude was called once per Claude call", calls);

await sql`delete from nudnik.ai_usage`;
await sql`delete from nudnik.users`;
await sql.end();
await claude.shutdown();
console.log(failures ? `\n${failures} failed` : "\nall passed");
Deno.exit(failures ? 1 : 0);
