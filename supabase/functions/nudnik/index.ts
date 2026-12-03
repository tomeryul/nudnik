// Supabase Edge Function entry point. Deploy with verify_jwt = false:
// the function authenticates devices itself (x-nudnik-key header).
import { handle } from "./app.ts";

Deno.serve(handle);
