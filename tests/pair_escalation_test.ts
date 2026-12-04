// Escalation with נודניק לשניים, against the local dev server, a fake Bot API and a
// fake CallMeBot: a reminder for both goes to both Telegram chats and rings both,
// one handed to the partner goes only to the partner, either one's ✓ closes every
// open message and says who did it, and handing it over clears the old messages.
//
//   NUDNIK_TELEGRAM_API=http://127.0.0.1:8798 NUDNIK_CALLMEBOT_API=http://127.0.0.1:8797 \
//   NUDNIK_PUBLIC_URL=http://127.0.0.1:8787/functions/v1/nudnik ./dev/run.sh
//   deno run -A tests/pair_escalation_test.ts
import postgres from "npm:postgres@3.4.10";

const API = Deno.env.get("API") ?? "http://127.0.0.1:8787/functions/v1/nudnik";
const DB = Deno.env.get("NUDNIK_DB_URL") ?? "postgres://postgres:postgres@127.0.0.1:5432/nudnik_dev";
if (!/@(127\.0\.0\.1|localhost)[:/]/.test(DB)) throw new Error("local database only");
const sql = postgres(DB);
const TOKEN = "123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const A = { key: "pairesc-a-" + "a".repeat(40), chat: 777000201, name: "תומר", callee: "@pair_a_test" };
const B = { key: "pairesc-b-" + "b".repeat(40), chat: 777000202, name: "דקל", callee: "@pair_b_test" };

let failures = 0;
const check = (ok: boolean, msg: string, extra?: unknown) => {
  console.log(ok ? "✔" : "✘", msg, ok || extra === undefined ? "" : JSON.stringify(extra));
  if (!ok) failures++;
};

// ---------------------------------------------------------------- fakes
const tgCalls: { method: string; body: any }[] = [];
let nextMessageId = 500;
const tg = Deno.serve({ port: 8798, hostname: "127.0.0.1", onListen() {} }, async (req) => {
  const m = /^\/bot([^/]+)\/(\w+)$/.exec(new URL(req.url).pathname);
  if (!m || m[1] !== TOKEN) return Response.json({ ok: false, error_code: 401, description: "Unauthorized" }, { status: 401 });
  const body = await req.json().catch(() => ({}));
  tgCalls.push({ method: m[2], body });
  if (m[2] === "getMe") return Response.json({ ok: true, result: { id: 123456789, is_bot: true, username: "nudnik_test_bot" } });
  if (m[2] === "sendMessage") return Response.json({ ok: true, result: { message_id: ++nextMessageId, chat: { id: body.chat_id } } });
  return Response.json({ ok: true, result: true });
});
const sent = (method: string, chat?: number) => tgCalls.filter((c) => c.method === method && (chat === undefined || c.body.chat_id === chat));
const rings: string[] = [];
const callmebot = Deno.serve({ port: 8797, hostname: "127.0.0.1", onListen() {} }, (req) => {
  rings.push(new URL(req.url).searchParams.get("user") ?? "");
  return new Response("<html><body>Call queued.</body></html>", { headers: { "content-type": "text/html" } });
});

async function api(who: typeof A, path: string, method = "GET", body?: unknown) {
  const res = await fetch(API + path, {
    method,
    headers: { "x-nudnik-key": who.key, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`${path} ${res.status} ${JSON.stringify(data)}`);
  return data;
}
const [{ value: cronSecret }] = await sql`select value from nudnik.config where key = 'cron_secret'`;
const tick = async () => await (await fetch(API + "/tick", { method: "POST", headers: { "x-cron-secret": cronSecret } })).json();
let secret = "";
async function hook(update: unknown) {
  const res = await fetch(API + "/telegram/webhook", {
    method: "POST",
    headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": secret },
    body: JSON.stringify(update),
  });
  await res.body?.cancel();
}
let updateId = 1;
const idOf = async (who: typeof A) => (await sql`select encode(sha256(${who.key}::bytea), 'hex') as id`)[0].id as string;

// ---------------------------------------------------------------- a pair, a bot, two linked chats
await sql`delete from nudnik.config where key like 'telegram_%'`;
for (const who of [A, B]) {
  await sql`delete from nudnik.users where id = encode(sha256(${who.key}::bytea), 'hex')`;
  await sql`delete from nudnik.telegram_links where chat_id = ${who.chat}`;
}
// Made directly, so the test runs whether or not new accounts are open.
const aId = await idOf(A), bId = await idOf(B);
await sql`insert into nudnik.users (id, tz) values (${aId}, 'Asia/Jerusalem'), (${bId}, 'Asia/Jerusalem')`;
await sql`update nudnik.users set name = ${A.name}, partner_id = ${bId}, partner_since = now() where id = ${aId}`;
await sql`update nudnik.users set name = ${B.name}, partner_id = ${aId}, partner_since = now() where id = ${bId}`;
for (const who of [A, B]) {
  await api(who, "/settings", "PUT", {
    settings: {
      quiet: { enabled: false }, summary: { enabled: false }, heads_up: { enabled: false },
      escalate: { enabled: true, after: 0, call: { enabled: true, user: who.callee, after: 2 } },
    },
  });
}
const setup = await api(A, "/telegram/bot", "POST", { token: TOKEN, app_url: "https://example.github.io/nudnik/" });
secret = tgCalls.find((c) => c.method === "setWebhook")!.body.secret_token;
await hook({ update_id: updateId++, message: { message_id: 1, chat: { id: A.chat, type: "private", first_name: A.name }, text: `/start ${new URL(setup.link_url).searchParams.get("start")}` } });
const bLink = await api(B, "/telegram/link", "POST", { app_url: "https://example.github.io/nudnik/" });
await hook({ update_id: updateId++, message: { message_id: 2, chat: { id: B.chat, type: "private", first_name: B.name }, text: `/start ${new URL(bLink.link_url).searchParams.get("start")}` } });
check((await api(A, "/state")).telegram.linked && (await api(B, "/state")).telegram.linked, "both chats linked to the one bot");

// ---------------------------------------------------------------- 1. for both of them
const past = () => new Date(Date.now() - 60_000).toISOString();
const both = (await api(A, "/reminders", "POST", { items: [{ title: "לקנות מתנה לסבתא", due_at: past(), nag_every_min: 10, who: "both" }] })).reminders[0].id;
const nagNow = (id: string) => sql`update nudnik.reminders set next_nag_at = now() - interval '1 second' where id = ${id}`;
await tick();
const toA = sent("sendMessage", A.chat).at(-1)?.body, toB = sent("sendMessage", B.chat).at(-1)?.body;
check(/לקנות מתנה לסבתא/.test(toA?.text) && /לקנות מתנה לסבתא/.test(toB?.text), "a reminder for both goes to both chats");
check(/ביחד עם דקל/.test(toA?.text) && /ביחד עם תומר/.test(toB?.text), "each one's message says who it's with", [toA?.text, toB?.text]);
const live = await sql`select user_id, message_id from nudnik.telegram_messages where reminder_id = ${both} order by user_id`;
check(live.length === 2, "one open message per person", live);
await nagNow(both);
await tick();
check(sent("deleteMessage").length === 2, "the next round replaces each one's own message");
await nagNow(both);
const t3 = await tick();
check(t3.calls === 2 && rings.includes(A.callee) && rings.includes(B.callee), "after 2 ignored, both phones ring", { t3, rings });

// Dekel taps ✓ in their chat: done by Dekel, both messages closed, Tomer hears it.
const bMsg = Number((await sql`select message_id from nudnik.telegram_messages where reminder_id = ${both} and user_id = ${bId}`)[0].message_id);
const edits = sent("editMessageText").length;
await hook({ update_id: updateId++, callback_query: { id: "cq-b", data: `d:${both.replaceAll("-", "")}`, message: { message_id: bMsg, chat: { id: B.chat } } } });
const [doneRow] = await sql`select done_at, done_by from nudnik.reminders where id = ${both}`;
check(doneRow.done_at && doneRow.done_by === bId, "the partner's ✓ marks it done by them", doneRow);
const closed = sent("editMessageText").slice(edits);
check(closed.length === 2 && closed.every((c) => /בוצע/.test(c.body.text)) && new Set(closed.map((c) => c.body.chat_id)).size === 2,
  "both open messages now say it's done", closed.map((c) => c.body.chat_id));
check((await sql`select count(*)::int as n from nudnik.telegram_messages where reminder_id = ${both}`)[0].n === 0, "nothing left open");
check((await api(A, "/state")).reminders.find((r: any) => r.id === both)?.done_by === "partner", "Tomer's app shows the partner did it");

// ---------------------------------------------------------------- 2. handed to the partner
const handed = (await api(A, "/reminders", "POST", { items: [{ title: "להוציא את הכלב", due_at: past(), nag_every_min: 10, who: "partner" }] })).reminders[0].id;
const beforeA = sent("sendMessage", A.chat).length;
await tick();
check(sent("sendMessage", A.chat).length === beforeA && /להוציא את הכלב/.test(sent("sendMessage", B.chat).at(-1)?.body.text), "a handed reminder goes only to the partner's chat");
check(/מתומר/.test(sent("sendMessage", B.chat).at(-1)?.body.text), "and says who it's from", sent("sendMessage", B.chat).at(-1)?.body.text);

// /list in the partner's chat shows it.
const beforeList = sent("sendMessage", B.chat).length;
await hook({ update_id: updateId++, message: { message_id: 3, chat: { id: B.chat, type: "private" }, text: "/list" } });
check(sent("sendMessage", B.chat).slice(beforeList).some((c) => /להוציא את הכלב/.test(c.body.text)), "/list shows what was handed to them");

// Tomer takes it back: Dekel's message goes away, and escalation starts over.
const handedMsg = Number((await sql`select message_id from nudnik.telegram_messages where reminder_id = ${handed} and user_id = ${bId}`)[0].message_id);
await api(A, `/reminders/${handed}`, "PATCH", { who: "me" });
check(sent("deleteMessage", B.chat).at(-1)?.body.message_id === handedMsg, "taking it back deletes the partner's message");
const [back] = await sql`select ignored_nags, called_at from nudnik.reminders where id = ${handed}`;
check(back.ignored_nags === 0 && back.called_at === null, "and the count starts over", back);
await hook({ update_id: updateId++, callback_query: { id: "cq-old", data: `d:${handed.replaceAll("-", "")}`, message: { message_id: handedMsg, chat: { id: B.chat } } } });
check((await sql`select done_at from nudnik.reminders where id = ${handed}`)[0].done_at === null, "an old button in the partner's chat can't close it any more");

// ---------------------------------------------------------------- clean up
await sql`delete from nudnik.users where id in (${aId}, ${bId})`;
await sql`delete from nudnik.config where key like 'telegram_%'`;
await sql.end();
await tg.shutdown();
await callmebot.shutdown();
console.log(failures ? `${failures} FAILED` : "all passed");
Deno.exit(failures ? 1 : 0);
