// Local development server: serves web/ and runs the edge function in-process.
//   NUDNIK_DB_URL=postgres://... deno run -A dev/server.ts
import { handle } from "../supabase/functions/nudnik/app.ts";

const root = new URL("../web/", import.meta.url);
const port = Number(Deno.env.get("PORT") ?? 8787);

const TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  json: "application/json",
  webmanifest: "application/manifest+json",
  png: "image/png",
  svg: "image/svg+xml",
  ico: "image/x-icon",
};

Deno.serve({ port, hostname: "127.0.0.1" }, async (req) => {
  const url = new URL(req.url);
  if (url.pathname.startsWith("/functions/v1/nudnik")) return await handle(req);
  let path = decodeURIComponent(url.pathname);
  if (path.endsWith("/")) path += "index.html";
  if (path.includes("..")) return new Response("bad path", { status: 400 });
  try {
    const file = await Deno.readFile(new URL("." + path, root));
    const ext = path.split(".").pop() ?? "";
    return new Response(file, {
      headers: { "content-type": TYPES[ext] ?? "application/octet-stream", "cache-control": "no-store" },
    });
  } catch {
    return new Response("not found", { status: 404 });
  }
});
