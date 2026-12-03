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
