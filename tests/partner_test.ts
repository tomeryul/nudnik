// נודניק לשניים, end to end against the local dev server: an invitation opens a
// second account even though signup is closed, reminders handed to the partner nag
// the partner, the owner hears when they're done, and unlinking gives everything back.
//
//   NUDNIK_ALLOW_ANY_PUSH_ENDPOINT=1 ./dev/run.sh      (in another terminal)
//   deno run -A tests/partner_test.ts
// It empties nudnik.users in the local database, so it refuses any other database.
import postgres from "npm:postgres@3.4.10";

const API = Deno.env.get("API") ?? "http://127.0.0.1:8787/functions/v1/nudnik";
const DB = Deno.env.get("NUDNIK_DB_URL") ?? "postgres://postgres:postgres@127.0.0.1:5432/nudnik_dev";
if (!/@(127\.0\.0\.1|localhost)[:/]/.test(DB)) throw new Error("local database only");
const sql = postgres(DB);

const b64u = (b: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const enc = new TextEncoder();
const cat = (...a: Uint8Array[]) => {
  const out = new Uint8Array(a.reduce((n, x) => n + x.length, 0));
  let o = 0;
  for (const x of a) { out.set(x, o); o += x.length; }
  return out;
};

let failures = 0;
const check = (ok: boolean, msg: string, got?: unknown) => {
  console.log(ok ? "✔" : "✘", msg, ok || got === undefined ? "" : JSON.stringify(got));
  if (!ok) failures++;
};

// Two phones, each with its own push subscription at a fake push service.
async function phone(name: string) {
  const ua = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const pub = new Uint8Array(await crypto.subtle.exportKey("raw", ua.publicKey));
  const auth = crypto.getRandomValues(new Uint8Array(16));
  const key = "nd-test-" + name + "-" + "x".repeat(40);
  return { name, ua, pub, auth, key, inbox: [] as any[] };
}
const tomer = await phone("tomer");
const dekel = await phone("dekel");
const phones = { tomer, dekel } as Record<string, Awaited<ReturnType<typeof phone>>>;

async function decrypt(p: typeof tomer, body: Uint8Array) {
  const salt = body.slice(0, 16);
  const idlen = body[20];
  const asPub = body.slice(21, 21 + idlen);
  const ciphertext = body.slice(21 + idlen);
  const asKey = await crypto.subtle.importKey("raw", asPub, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: asKey }, p.ua.privateKey, 256));
  const hkdf = async (salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, bytes: number) => {
    const k = await crypto.subtle.importKey("raw", ikm as BufferSource, "HKDF", false, ["deriveBits"]);
    return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: salt as BufferSource, info: info as BufferSource }, k, bytes * 8));
  };
  const ikm = await hkdf(p.auth, ecdh, cat(enc.encode("WebPush: info\0"), p.pub, asPub), 32);
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"]);
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, key, ciphertext));
  let end = plain.length - 1;
  while (end > 0 && plain[end] === 0) end--;
  return JSON.parse(new TextDecoder().decode(plain.slice(0, end)));
}

const server = Deno.serve({ port: 8799, hostname: "127.0.0.1", onListen() {} }, async (req) => {
  const p = phones[new URL(req.url).pathname.split("/").pop()!];
  p.inbox.push(await decrypt(p, new Uint8Array(await req.arrayBuffer())));
  return new Response(null, { status: 201 });
});

async function call(p: typeof tomer | null, path: string, method = "GET", body?: unknown, key = p?.key) {
  const res = await fetch(API + path, {
    method,
    headers: { ...(key ? { "x-nudnik-key": key } : {}), "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json() };
}
async function ok(p: typeof tomer, path: string, method = "GET", body?: unknown) {
  const r = await call(p, path, method, body);
  if (r.status >= 300) throw new Error(`${p.name} ${method} ${path} ${r.status} ${JSON.stringify(r.data)}`);
  return r.data;
}
const [{ value: secret }] = await sql`select value from nudnik.config where key = 'cron_secret'`;
const tick = async () => (await fetch(API + "/tick", { method: "POST", headers: { "x-cron-secret": secret } })).json();
const settle = () => new Promise((r) => setTimeout(r, 300));
const last = (p: typeof tomer) => p.inbox.at(-1);

// ------------------------------------------------------------ accounts
await sql`delete from nudnik.users`;
await sql`insert into nudnik.config (key, value) values ('signup_mode', 'first') on conflict (key) do update set value = 'first'`;
check((await call(tomer, "/session", "POST", { tz: "Asia/Jerusalem" })).data.created === true, "the first phone opens the account");
check((await call(dekel, "/session", "POST", {})).data.error === "signup_closed", "a second phone can't open one alone");

check((await call(tomer, "/partner/invite", "POST", {})).data.error === "name_required", "an invitation needs the inviter's name");
const inv = await ok(tomer, "/partner/invite", "POST", { name: "תומר", partner_name: "דקל" });
check(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(inv.code), "the code is 8 characters, shown as XXXX-XXXX", inv.code);
check(!/[01OIL]/.test(inv.code.replace("-", "")), "without look-alike characters");
check((await ok(tomer, "/state")).invite?.name === "דקל", "the open invitation shows in the state");

check((await call(dekel, "/partner/join", "POST", { code: "AAAA-BBBB" })).status === 404, "a wrong code is refused");
check((await call(tomer, "/partner/join", "POST", { code: inv.code })).data.error === "own_invite", "the inviter can't accept their own");
const typed = `  ${inv.code.toLowerCase().replace("-", " ")} `;
const joined = await call(dekel, "/partner/join", "POST", { code: typed, tz: "Asia/Jerusalem" });
check(joined.status === 201 && joined.data.created && joined.data.me.name === "דקל" && joined.data.partner.name === "תומר",
  "the code, typed loosely, opens a linked account named as invited", joined);
check((await call(await phone("x"), "/partner/join", "POST", { code: inv.code })).status === 404, "a code works once");

const ts = await ok(tomer, "/state");
const ds = await ok(dekel, "/state");
check(ts.partner?.name === "דקל" && ts.invite === null && ts.me.name === "תומר", "tomer sees dekel", ts.partner);
check(ds.partner?.name === "תומר" && ds.me.name === "דקל", "dekel sees tomer", ds.partner);
await settle();

for (const p of [tomer, dekel]) {
  await ok(p, "/push/subscribe", "POST", {
    subscription: { endpoint: `http://127.0.0.1:8799/push/${p.name}`, keys: { p256dh: b64u(p.pub), auth: b64u(p.auth) } },
  });
  await ok(p, "/settings", "PUT", { settings: { quiet: { enabled: false }, summary: { enabled: false }, wrap: { enabled: false }, plan: { enabled: false } } });
}

// ------------------------------------------------------------ handing over
const past = new Date(Date.now() - 60_000).toISOString();
const made = await ok(tomer, "/reminders", "POST", {
  items: [
    { title: "לקנות חלב", due_at: past, who: "partner", new_category: { name: "קניות", emoji: "🛒", color: "green" }, nag_lines: ["חלב!"] },
    { title: "להתקשר לבנק", due_at: past, who: "me" },
    { title: "להחליט על הצלם", due_at: null, who: "both" },
  ],
});
const [milk, bank, photo] = made.reminders;
check(milk.who === "partner" && milk.mine && bank.who === "me" && photo.who === "both", "who is told from tomer's side", made.reminders.map((r: any) => r.who));
await settle();
const handed = last(dekel);
check(handed?.kind === "assigned" && handed.title === "📌 2 משימות מתומר", "dekel hears about the two handed to her at once", handed);

const dState = await ok(dekel, "/state");
const dMilk = dState.reminders.find((r: any) => r.id === milk.id);
check(dState.reminders.length === 2 && !dState.reminders.some((r: any) => r.id === bank.id), "dekel sees only what was handed over", dState.reminders.length);
check(dMilk.who === "me" && dMilk.mine === false && dMilk.category_id === null, "for dekel the milk is hers, without tomer's folder", dMilk);
check(dState.reminders.find((r: any) => r.id === photo.id)?.who === "both", "and the photographer is for both");

dekel.inbox.length = 0;
tomer.inbox.length = 0;
await tick();
check(dekel.inbox.length === 1 && dekel.inbox[0].title === "🛒 לקנות חלב" && dekel.inbox[0].body === "⏰ הגיע הזמן · מתומר",
  "the milk nags dekel, saying who it's from", dekel.inbox);
check(tomer.inbox.length === 1 && tomer.inbox[0].title === "להתקשר לבנק", "the bank nags tomer only", tomer.inbox.map((p) => p.title));
check(dekel.inbox[0].badge === 1 && tomer.inbox[0].badge === 1, "each badge counts only their own overdue tasks");

// Dekel can't delete it, only hand it back or close it.
check((await call(dekel, `/reminders/${milk.id}`, "DELETE")).data.error === "not_owner", "the partner can't delete tomer's reminder");
check((await call(dekel, `/reminders/${milk.id}`, "PATCH", { category_id: crypto.randomUUID() })).status === 200, "a folder change from the partner is ignored");
tomer.inbox.length = 0;
const closed = await ok(dekel, `/reminders/${milk.id}`, "PATCH", { done: true });
check(closed.reminder.done_by === "me", "dekel closed it");
await settle();
check(last(tomer)?.kind === "done" && last(tomer).title === "✓ לקנות חלב" && last(tomer).body === "בוצע על ידי דקל 🎉",
  "tomer hears it's done", last(tomer));
const tMilk = (await ok(tomer, "/state")).reminders.find((r: any) => r.id === milk.id);
check(tMilk.done_by === "partner" && tMilk.category_id !== null, "tomer sees who closed it, in his folder", tMilk);

// Handing back and forth with PATCH who.
const back = await ok(dekel, `/reminders/${photo.id}`, "PATCH", { who: "partner" });
check(back.reminder.who === "partner" && back.reminder.mine === false, "dekel hands the decision back to tomer");
await settle();
check(last(tomer)?.title === "↩︎ להחליט על הצלם" && last(tomer).body === "הוחזר מדקל", "tomer hears it came back", last(tomer));
check(!(await ok(dekel, "/state")).reminders.some((r: any) => r.id === photo.id), "and it left dekel's list");
const again = await ok(tomer, `/reminders/${bank.id}`, "PATCH", { who: "both" });
check(again.reminder.who === "both" && again.reminder.nag_count === 0, "tomer makes the bank a task for both, starting over");
dekel.inbox.length = 0;
tomer.inbox.length = 0;
await sql`update nudnik.reminders set next_nag_at = now() - interval '1 second' where id = ${bank.id}`;
await tick();
check(dekel.inbox[0]?.body === "⏰ הגיע הזמן · ביחד עם תומר" && tomer.inbox[0]?.body === "⏰ הגיע הזמן · ביחד עם דקל",
  "a task for both nags both", [dekel.inbox[0]?.body, tomer.inbox[0]?.body]);

// Each hears the nags in the voice they picked: dekel picked the Polish grandmother, tomer kept the classic one.
const voiced = await ok(dekel, "/settings", "PUT", { settings: { voice: "savta" } });
check(voiced.settings.voice === "savta" && (await ok(dekel, "/settings", "PUT", { settings: { voice: "nonsense" } })).settings.voice === "classic",
  "a voice is saved, and an unknown one falls back to the classic nudnik", voiced.settings);
await ok(dekel, "/settings", "PUT", { settings: { voice: "savta" } });
dekel.inbox.length = 0;
tomer.inbox.length = 0;
await sql`update nudnik.reminders set next_nag_at = now() - interval '1 second' where id = ${bank.id}`;
await tick();
const SAVTA_FIRST = ["לא, לא, אני לא אומרת כלום… רק שזה עוד לא נעשה", "אני לא רוצה להפריע. רק מזכירה. בשקט", "בשבילך אני עושה הכל, ובשביל זה… כלום?"];
const CLASSIC_FIRST = ["רק מזכיר בעדינות 🙂", "עדיין פה, מחכה שזה ייעשה", "תזכורת קטנה, למקרה שזה התפספס"];
check(SAVTA_FIRST.includes(dekel.inbox[0]?.body) && CLASSIC_FIRST.includes(tomer.inbox[0]?.body),
  "the next nag: dekel's is the grandmother's, tomer's the classic", [dekel.inbox[0]?.body, tomer.inbox[0]?.body]);
await sql`update nudnik.reminders set nag_count = 0, next_nag_at = now() - interval '1 second' where id = ${bank.id}`;
dekel.inbox.length = 0;
tomer.inbox.length = 0;
await tick();
check(dekel.inbox[0]?.body === "⏰ הגיע הזמן, מאמל׳ה · ביחד עם תומר" && tomer.inbox[0]?.body === "⏰ הגיע הזמן · ביחד עם דקל",
  "the first notification in each voice too", [dekel.inbox[0]?.body, tomer.inbox[0]?.body]);
await ok(dekel, "/settings", "PUT", { settings: { voice: "classic" } });

// Early heads-ups follow the doer too.
const soon = new Date(Date.now() + 26 * 3600_000).toISOString();
const [gift] = (await ok(tomer, "/reminders", "POST", { items: [{ title: "לקנות מתנה לסבתא", due_at: soon, who: "partner" }] })).reminders;
const headsUp = sql`heads_up_state = 'set', heads_up_lead = '1', heads_up_at = now() - interval '1 second', heads_up_note = 'לבחור משהו'`;
await sql`update nudnik.reminders set ${headsUp} where id = ${gift.id}`;
await sql`update nudnik.reminders set ${headsUp}, due_at = ${soon}, next_nag_at = ${soon} where id = ${bank.id}`;
await settle();
dekel.inbox.length = 0;
tomer.inbox.length = 0;
await tick();
const hu = (p: typeof tomer) => p.inbox.filter((m) => m.kind === "heads_up").map((m) => `${m.title} | ${m.body}`).sort();
check(hu(dekel).length === 2 && hu(dekel).some((b) => b.startsWith("לקנות מתנה לסבתא | 🔔") && b.includes(" · מתומר · לבחור משהו")),
  "dekel gets the heads-up for the gift tomer handed over, and for the bank", hu(dekel));
check(hu(tomer).length === 1 && hu(tomer)[0].startsWith("להתקשר לבנק") && hu(tomer)[0].includes("ביחד עם דקל"),
  "tomer gets only the one for both", hu(tomer));

// A repeating task handed over stays with the partner: the next time is tomer's reminder, dekel's to do.
const [plants] = (await ok(tomer, "/reminders", "POST", {
  items: [{ title: "להשקות עציצים", due_at: past, who: "partner", repeat: { freq: "daily", every: 1 } }],
})).reminders;
const watered = await ok(dekel, `/reminders/${plants.id}`, "PATCH", { done: true });
check(watered.next && watered.next.who === "me" && watered.next.mine === false && watered.next.id !== plants.id,
  "dekel waters the plants, and the next time is again dekel's", watered.next);
const nextPlants = (await ok(tomer, "/state")).reminders.find((r: any) => r.id === watered.next?.id);
check(nextPlants?.who === "partner" && nextPlants.mine === true, "for tomer the next time still waits on dekel", nextPlants);
const unwatered = await ok(dekel, `/reminders/${plants.id}`, "PATCH", { done: false });
check(unwatered.removed === watered.next?.id, "undo by dekel takes the next time back");

// The parser (fake AI locally) hands "תזכיר לדקל…" to the partner.
const parsed = await ok(tomer, "/parse", "POST", { text: "תזכיר לדקל לקנות פרחים מחר בבוקר" });
check(parsed.items[0]?.who === "partner", "a note for dekel goes to dekel", parsed.items);

// ------------------------------------------------------------ unlinking
check((await call(dekel, "/partner/invite", "POST", { name: "דקל" })).data.error === "has_partner", "a linked account can't invite another");
await ok(dekel, "/partner", "DELETE");
const after = await ok(tomer, "/state");
check(after.partner === null && after.reminders.every((r: any) => r.who === "me" && r.mine), "after unlinking, everything is tomer's again",
  after.reminders.map((r: any) => [r.title, r.who]));
check((await ok(dekel, "/state")).reminders.length === 0, "and dekel's list is empty");
check((await call(tomer, `/reminders/${bank.id}`, "PATCH", { who: "partner" })).data.error === "no_partner", "nothing can be handed over now");

await sql`delete from nudnik.users`;
await sql.end();
await server.shutdown();
console.log(failures ? `${failures} FAILED` : "all passed");
Deno.exit(failures ? 1 : 0);
