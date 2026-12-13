// End-to-end check of the nag pipeline against the local dev server:
// subscribe a fake browser, make a reminder due, run the cron tick, then
// decrypt what the "push service" received (RFC 8291) and check the payload.
//
//   deno run -A tests/push_roundtrip_test.ts
// (dev server must run with NUDNIK_ALLOW_ANY_PUSH_ENDPOINT=1)
import postgres from "npm:postgres@3.4.10";

const API = Deno.env.get("API") ?? "http://127.0.0.1:8787/functions/v1/nudnik";
const KEY = Deno.env.get("KEY") ?? "testkey_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const sql = postgres(Deno.env.get("NUDNIK_DB_URL") ?? "postgres://postgres:postgres@127.0.0.1:5432/nudnik_dev");

const b64u = (b: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const enc = new TextEncoder();
const cat = (...a: Uint8Array[]) => {
  const out = new Uint8Array(a.reduce((n, x) => n + x.length, 0));
  let o = 0;
  for (const x of a) { out.set(x, o); o += x.length; }
  return out;
};

// 1. A fake user agent: ECDH key pair + auth secret.
const ua = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
const uaPub = new Uint8Array(await crypto.subtle.exportKey("raw", ua.publicKey));
const authSecret = crypto.getRandomValues(new Uint8Array(16));

// 2. A fake push service that records what it gets.
const received: { headers: Headers; body: Uint8Array }[] = [];
const server = Deno.serve({ port: 8799, hostname: "127.0.0.1", onListen() {} }, async (req) => {
  received.push({ headers: req.headers, body: new Uint8Array(await req.arrayBuffer()) });
  return new Response(null, { status: 201 });
});

async function api(path: string, method = "GET", body?: unknown) {
  const res = await fetch(API + path, {
    method,
    headers: { "x-nudnik-key": KEY, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`${path} ${res.status} ${JSON.stringify(data)}`);
  return data;
}

// Signup is opened for the run, so accounts other tests left behind don't keep this one out.
const [signupBefore] = await sql`select value from nudnik.config where key = 'signup_mode'`;
await sql`insert into nudnik.config (key, value) values ('signup_mode', 'open') on conflict (key) do update set value = 'open'`;
await api("/session", "POST", { tz: "Asia/Jerusalem" });
await api("/push/subscribe", "POST", {
  subscription: { endpoint: "http://127.0.0.1:8799/push/fake", keys: { p256dh: b64u(uaPub), auth: b64u(authSecret) } },
});
const created = await api("/reminders", "POST", {
  items: [{
    title: "להוציא את הזבל",
    due_at: new Date(Date.now() - 60_000).toISOString(),
    nag_lines: ["שורה ראשונה", "שורה שנייה"],
    new_category: { name: "בית", emoji: "🏠", color: "orange" },
  }],
});
const rid = created.reminders[0].id;

// Quiet hours, the morning summary and the evening wrap-up would interfere; turn them off for this test.
const before = (await api("/state")).settings;
await api("/settings", "PUT", { settings: { quiet: { enabled: false }, summary: { enabled: false }, wrap: { enabled: false }, plan: { enabled: false } } });

const [{ value: secret }] = await sql`select value from nudnik.config where key = 'cron_secret'`;
const tick = async () => {
  const r = await fetch(API + "/tick", { method: "POST", headers: { "x-cron-secret": secret } });
  return await r.json();
};

const t1 = await tick();
console.log("tick 1:", t1);

async function decrypt(body: Uint8Array) {
  const salt = body.slice(0, 16);
  const idlen = body[20];
  const asPub = body.slice(21, 21 + idlen);
  const ciphertext = body.slice(21 + idlen);
  const asKey = await crypto.subtle.importKey("raw", asPub, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: asKey }, ua.privateKey, 256));
  const hkdf = async (salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, bytes: number) => {
    const k = await crypto.subtle.importKey("raw", ikm as BufferSource, "HKDF", false, ["deriveBits"]);
    return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: salt as BufferSource, info: info as BufferSource }, k, bytes * 8));
  };
  const ikm = await hkdf(authSecret, ecdh, cat(enc.encode("WebPush: info\0"), uaPub, asPub), 32);
  const cek = await hkdf(salt, ikm, enc.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(salt, ikm, enc.encode("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"]);
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, key, ciphertext));
  let end = plain.length - 1;
  while (end > 0 && plain[end] === 0) end--;
  return JSON.parse(new TextDecoder().decode(plain.slice(0, end))); // drop 0x02 delimiter
}

let failures = 0;
const check = (ok: boolean, msg: string) => {
  console.log(ok ? "✔" : "✘", msg);
  if (!ok) failures++;
};

check(received.length === 1, "push service received exactly one message");
const first = received[0];
check(first?.headers.get("content-encoding") === "aes128gcm", "aes128gcm encoding");
check(/^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]+$/.test(first?.headers.get("authorization") ?? ""), "VAPID authorization header");
check(first?.headers.get("urgency") === "high", "urgency high");
const p1 = await decrypt(first.body);
console.log("payload 1:", p1);
check(p1.kind === "nag" && p1.title === "🏠 להוציא את הזבל", "title carries category emoji");
check(p1.body === "⏰ הגיע הזמן!", "first notification says it is time");
check(p1.url === `./?r=${rid}&update=1` && p1.badge === 1, "deep link (opens \"מה התקדם?\") + badge count");

// Second nag: pretend the interval passed.
await sql`update nudnik.reminders set next_nag_at = now() - interval '1 second' where id = ${rid}`;
await tick();
const p2 = await decrypt(received[1].body);
check(p2.body === "שורה ראשונה", "second notification uses Claude's first nag line");

// Snooze, then done: nothing more should be sent.
await api(`/reminders/${rid}`, "PATCH", { snooze_min: 10 });
await tick();
check(received.length === 2, "snoozed reminder is not sent");
await sql`update nudnik.reminders set next_nag_at = now() - interval '1 second' where id = ${rid}`;
await api(`/reminders/${rid}`, "PATCH", { done: true });
await tick();
check(received.length === 2, "done reminder is never sent again");

// Put off three times: the notification asks "לוותר, לפרק או לקבוע שעה אמיתית?", and a tap opens the question.
const stuck = (await api("/reminders", "POST", {
  items: [{ title: "לסדר את המחסן", due_at: new Date(Date.now() + 3600_000).toISOString() }],
})).reminders[0].id;
for (const h of [2, 3, 4]) await api(`/reminders/${stuck}`, "PATCH", { due_at: new Date(Date.now() + h * 3600_000).toISOString() });
await sql`update nudnik.reminders set next_nag_at = now() - interval '1 second' where id = ${stuck}`;
await tick();
const p3 = received[2] ? await decrypt(received[2].body) : {};
check(p3.body === "⏰ הגיע הזמן!\n🤔 נדחה כבר 3 פעמים. לוותר, לפרק או לקבוע שעה אמיתית?", "a note put off three times asks what to do");
check(p3.url === `./?r=${stuck}&stuck=1`, "and its tap opens the question");
// A real time picked: the count starts over, and the notification is the usual one again.
await api(`/reminders/${stuck}`, "PATCH", { real_time: new Date(Date.now() + 3600_000).toISOString() });
await sql`update nudnik.reminders set next_nag_at = now() - interval '1 second' where id = ${stuck}`;
await tick();
const p4 = received[3] ? await decrypt(received[3].body) : {};
check(p4.body === "⏰ הגיע הזמן!" && p4.url === `./?r=${stuck}&update=1`, "after a real time: the usual notification");
await api(`/reminders/${stuck}`, "DELETE");

// Bad secret is rejected.
const bad = await fetch(API + "/tick", { method: "POST", headers: { "x-cron-secret": "x".repeat(64) } });
await bad.body?.cancel();
check(bad.status === 401, "tick rejects a wrong secret");

// Clean up test data.
await api(`/reminders/${rid}`, "DELETE");
await api("/push/unsubscribe", "POST", { endpoint: "http://127.0.0.1:8799/push/fake" });
await api("/settings", "PUT", { settings: before });
if (signupBefore) await sql`update nudnik.config set value = ${signupBefore.value} where key = 'signup_mode'`;
else await sql`delete from nudnik.config where key = 'signup_mode'`;
await sql.end();
await server.shutdown();
console.log(failures ? `${failures} FAILED` : "all passed");
Deno.exit(failures ? 1 : 0);
