// Web Push (RFC 8291 + VAPID RFC 8292) using a Deno-native WebCrypto library.
import * as webpush from "jsr:@negrel/webpush@0.5.0";
import type { Sql } from "./db.ts";

let appServer: webpush.ApplicationServer | null = null;
let publicKey: string | null = null;

const PUSH_HOST_SUFFIXES = [
  ".push.apple.com",
  ".googleapis.com",
  ".mozilla.com",
  ".mozaws.net",
  ".notify.windows.com",
];

export function isAllowedPushEndpoint(endpoint: unknown): endpoint is string {
  if (typeof endpoint !== "string" || endpoint.length > 1000) return false;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (Deno.env.get("NUDNIK_ALLOW_ANY_PUSH_ENDPOINT") === "1") return true;
  if (url.protocol !== "https:") return false;
  const host = "." + url.hostname;
  return PUSH_HOST_SUFFIXES.some((s) => host.endsWith(s));
}

async function loadAppServer(sql: Sql): Promise<webpush.ApplicationServer> {
  if (appServer) return appServer;
  let [row] = await sql`select value from nudnik.config where key = 'vapid_keys'`;
  if (!row) {
    const keys = await webpush.generateVapidKeys({ extractable: true });
    const exported = await webpush.exportVapidKeys(keys);
    await sql`
      insert into nudnik.config (key, value) values ('vapid_keys', ${JSON.stringify(exported)})
      on conflict (key) do nothing`;
    [row] = await sql`select value from nudnik.config where key = 'vapid_keys'`;
  }
  const vapidKeys = await webpush.importVapidKeys(JSON.parse(row.value), { extractable: false });
  const [subject] = await sql`select value from nudnik.config where key = 'vapid_subject'`;
  appServer = await webpush.ApplicationServer.new({
    contactInformation: subject?.value ?? "mailto:nudnik@example.com",
    vapidKeys,
  });
  publicKey = await webpush.exportApplicationServerKey(vapidKeys);
  return appServer;
}

export async function vapidPublicKey(sql: Sql): Promise<string> {
  await loadAppServer(sql);
  return publicKey!;
}

/** Forget the cached server so a changed vapid_subject takes effect. */
export function resetPushCache() {
  appServer = null;
  publicKey = null;
}

export interface PushPayload {
  title: string;
  body: string;
  tag?: string;
  url?: string;
  id?: string;
  badge?: number;
  kind: "nag" | "heads_up" | "summary" | "test" | "assigned" | "done" | "partner";
}

export interface PushResult {
  sent: number;
  failed: number;
  removed: number;
  errors: string[];
}

export async function pushToUser(
  sql: Sql,
  userId: string,
  payload: PushPayload,
  topic?: string,
): Promise<PushResult> {
  const result: PushResult = { sent: 0, failed: 0, removed: 0, errors: [] };
  const subs = await sql`
    select endpoint, p256dh, auth, fail_count from nudnik.push_subscriptions where user_id = ${userId}`;
  if (subs.length === 0) return result;
  const server = await loadAppServer(sql);
  const message = JSON.stringify(payload);

  await Promise.all(subs.map(async (s) => {
    try {
      await server.subscribe({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } })
        .pushTextMessage(message, { urgency: webpush.Urgency.High, ttl: 6 * 3600, topic });
      result.sent++;
      await sql`
        update nudnik.push_subscriptions set last_ok_at = now(), fail_count = 0
        where endpoint = ${s.endpoint}`;
    } catch (e) {
      let status = 0;
      let detail = String(e);
      if (e instanceof webpush.PushMessageError) {
        status = e.response.status;
        detail = `${status} ${await e.response.text().catch(() => "")}`.trim();
      }
      if (status === 404 || status === 410 || s.fail_count >= 20) {
        result.removed++;
        await sql`delete from nudnik.push_subscriptions where endpoint = ${s.endpoint}`;
      } else {
        result.failed++;
        await sql`
          update nudnik.push_subscriptions set fail_count = fail_count + 1
          where endpoint = ${s.endpoint}`;
      }
      result.errors.push(detail.slice(0, 300));
    }
  }));
  return result;
}
