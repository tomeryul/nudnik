import postgres from "npm:postgres@3.4.10";

export type Sql = postgres.Sql<Record<string, never>>;

let client: Sql | null = null;

/** One small pool per function instance. SUPABASE_DB_URL is injected by Supabase. */
export function db(): Sql {
  if (client) return client;
  const url = Deno.env.get("NUDNIK_DB_URL") ?? Deno.env.get("SUPABASE_DB_URL");
  if (!url) throw new Error("SUPABASE_DB_URL is not set");
  client = postgres(url, {
    prepare: false, // works through the transaction pooler too
    max: 3,
    idle_timeout: 20,
    connect_timeout: 10,
    connection: { application_name: "nudnik" },
  }) as unknown as Sql;
  return client;
}

/** Compares a secret someone sent with the real one in the same time whatever they share, so the time tells nothing. */
export function sameSecret(given: string, secret: string): boolean {
  const a = new TextEncoder().encode(given), b = new TextEncoder().encode(secret);
  let diff = a.length ^ b.length;
  for (let i = 0; i < b.length; i++) diff |= (a[i] ?? 0) ^ b[i];
  return diff === 0;
}
