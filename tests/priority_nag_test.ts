// How often a reminder nags, by how much it matters. Claude judges the priority when it
// reads the note, and with Settings → להציק שוב on "לפי העדיפות" (the default) an
// important reminder nags every 10 minutes, an everyday one every hour, a nice-to-have
// every two hours. A frequency the user said or picked wins, and a fixed setting still
// works. Runs the function in-process against the local database, with the offline
// stand-in for Claude:
//
//   deno run -A tests/priority_nag_test.ts
// It empties nudnik.users in the local database, so it refuses any other database.
import postgres from "npm:postgres@3.4.10";

const DB = Deno.env.get("NUDNIK_DB_URL") ?? "postgres://postgres:postgres@127.0.0.1:5432/nudnik_dev";
if (!/@(127\.0\.0\.1|localhost)[:/]/.test(DB)) throw new Error("local database only");
const sql = postgres(DB, { onnotice: () => {} });

let failures = 0;
const check = (ok: boolean, msg: string, got?: unknown) => {
  console.log(ok ? "✔" : "✘", msg, ok || got === undefined ? "" : JSON.stringify(got));
  if (!ok) failures++;
};

Deno.env.set("NUDNIK_DB_URL", DB);
Deno.env.set("NUDNIK_FAKE_AI", "1");
Deno.env.set("NUDNIK_FAKE_AI_MODULE", new URL("../web/parse-heuristic.js", import.meta.url).href);
Deno.env.delete("ANTHROPIC_API_KEY");
const { handle, PRIORITY_NAG } = await import("../supabase/functions/nudnik/app.ts");
const { parseSystem } = await import("../supabase/functions/nudnik/ai.ts");

const tz = "Asia/Jerusalem";
const KEY = "nd-test-priority-" + "x".repeat(40);
async function api(path: string, method = "GET", body?: unknown) {
  const res = await handle(new Request(`http://local/functions/v1/nudnik${path}`, {
    method,
    headers: { "x-nudnik-key": KEY, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }));
  const text = await res.text();
  return { status: res.status, data: text.trim() ? JSON.parse(text) : null, text };
}
const inHours = (n: number) => new Date(Date.now() + n * 3600_000).toISOString();
const create = async (items: unknown[]) => (await api("/reminders", "POST", { items })).data.reminders;

const [signupBefore] = await sql`select value from nudnik.config where key = 'signup_mode'`;
await sql`insert into nudnik.config (key, value) values ('signup_mode', 'open') on conflict (key) do update set value = 'open'`;
await sql`delete from nudnik.users`;
const session = await api("/session", "POST", { tz });
check(session.status === 200, "the account is made");
check(session.data.settings?.nag_auto === true, "by priority is the default", session.data.settings);

// ---------------------------------------------------------------- the frequency comes from the priority
check(PRIORITY_NAG.high === 10 && PRIORITY_NAG.normal === 60 && PRIORITY_NAG.low === 120, "high 10, normal 60, low 120", PRIORITY_NAG);
const [bill, milk, garage, said] = await create([
  { title: "לשלם ארנונה", due_at: inHours(2), priority: "high" },
  { title: "לקנות חלב", due_at: inHours(2), priority: "normal" },
  { title: "לסדר את המחסן", due_at: inHours(2), priority: "low" },
  { title: "לשלוח את הדוח", due_at: inHours(2), priority: "high", nag_every_min: 5 },
]);
check(bill.nag_every_min === 10, "important: every 10 minutes", bill.nag_every_min);
check(milk.nag_every_min === 60, "everyday: every hour", milk.nag_every_min);
check(garage.nag_every_min === 120, "nice-to-have: every two hours", garage.nag_every_min);
check(said.nag_every_min === 5, "a frequency that was said wins", said.nag_every_min);
const [plain] = await create([{ title: "בלי עדיפות", due_at: inHours(2) }]);
check(plain.priority === "normal" && plain.nag_every_min === 60, "no priority given: normal, every hour", plain);

// ---------------------------------------------------------------- changing the priority later
let r = (await api(`/reminders/${milk.id}`, "PATCH", { priority: "high" })).data.reminder;
check(r.priority === "high" && r.nag_every_min === 10, "made important: it nags every 10 minutes", r);
r = (await api(`/reminders/${milk.id}`, "PATCH", { priority: "low" })).data.reminder;
check(r.nag_every_min === 120, "made a nice-to-have: every two hours", r.nag_every_min);
r = (await api(`/reminders/${garage.id}`, "PATCH", { nag_every_min: 30 })).data.reminder;
r = (await api(`/reminders/${garage.id}`, "PATCH", { priority: "high" })).data.reminder;
check(r.priority === "high" && r.nag_every_min === 30, "a frequency picked for it stays when the priority changes", r);
r = (await api(`/reminders/${bill.id}`, "PATCH", { priority: "normal", nag_every_min: 15 })).data.reminder;
check(r.nag_every_min === 15, "a priority and a frequency together: the frequency asked for", r.nag_every_min);

// ---------------------------------------------------------------- Claude's priority when it reads a note
const parsed = (await api("/parse", "POST", { text: "לשלם ארנונה מחר ב-10\nלקנות חלב מחר\nמתישהו לסדר את המחסן", tz })).data;
const prio = Object.fromEntries((parsed.items ?? []).map((x: any) => [x.title, x.priority]));
check(prio["לשלם ארנונה"] === "high", "a bill is important", prio);
check(prio["לקנות חלב"] === "normal", "milk is everyday", prio);
check(Object.entries(prio).some(([t, p]) => t.includes("המחסן") && p === "low"), "someday is a nice-to-have", prio);
check(parsed.items?.length === 3 && parsed.items.every((x: any) => x.nag_every_min === null), "nothing said about how often: left to the priority", parsed.items);
const core = parseSystem({ repeat: false, hebrew: false, place: false, nag: false });
check(core.includes("high every 10 minutes, normal every hour, low every two hours"), "the instructions say what the priority sets");
check(/medicine/.test(core) && /appointment/.test(core), "…and judge what is at stake, not only the words");

// ---------------------------------------------------------------- from the shortcut, saved at once
const code = (await api("/share-code", "POST", {})).data.code;
const shared = await handle(new Request("http://local/functions/v1/nudnik/share", {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: code, text: "לשלם את החשמל מחר ב-9" }),
}));
check(shared.status === 200, "shared", await shared.text());
const fromShare = (await api("/state")).data.reminders.find((x: any) => x.title.includes("החשמל"));
check(fromShare?.priority === "high" && fromShare?.nag_every_min === 10, "a shared bill nags every 10 minutes", fromShare);

// ---------------------------------------------------------------- a fixed frequency for everything
const st = (await api("/settings", "PUT", { settings: { nag_auto: false, nag_every_min: 15 } })).data.settings;
check(st.nag_auto === false && st.nag_every_min === 15, "the fixed frequency is saved", st);
const [fixedHigh, fixedLow] = await create([
  { title: "תור לרופא", due_at: inHours(3), priority: "high" },
  { title: "לחשוב על חופשה", due_at: inHours(3), priority: "low" },
]);
check(fixedHigh.nag_every_min === 15 && fixedLow.nag_every_min === 15, "fixed: the same for all", [fixedHigh.nag_every_min, fixedLow.nag_every_min]);
r = (await api(`/reminders/${fixedLow.id}`, "PATCH", { priority: "high" })).data.reminder;
check(r.nag_every_min === 15, "fixed: a new priority doesn't change it", r.nag_every_min);
check((await api("/settings", "PUT", { settings: { nag_auto: true } })).data.settings.nag_auto === true, "and back to by priority");
const odd = (await api("/settings", "PUT", { settings: { nag_auto: "yes" } })).data.settings;
check(odd.nag_auto === true, "a value that isn't true or false: the default, like any other setting", odd.nag_auto);

await sql`delete from nudnik.users`;
if (signupBefore) await sql`update nudnik.config set value = ${signupBefore.value} where key = 'signup_mode'`;
else await sql`delete from nudnik.config where key = 'signup_mode'`;
await sql.end();
const { db } = await import("../supabase/functions/nudnik/db.ts");
await db().end?.();
if (failures) {
  console.error(`${failures} failed`);
  Deno.exit(1);
}
console.log("all good");
Deno.exit(0);
