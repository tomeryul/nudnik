import { quietWindowEnd, zonedToUtc, localDateTimeStr, endOfLocalDay } from "../supabase/functions/nudnik/time.ts";
const eq = (a: unknown, b: unknown, msg: string) => { if (String(a) !== String(b)) { console.error("✘", msg, a, "!==", b); Deno.exit(1); } console.log("✔", msg); };
const TZ = "Asia/Jerusalem";
eq(zonedToUtc("2026-12-03T19:00", TZ).toISOString(), "2026-12-03T17:00:00.000Z", "winter IST is UTC+2");
eq(zonedToUtc("2026-07-01T19:00", TZ).toISOString(), "2026-07-01T16:00:00.000Z", "summer IDT is UTC+3");
eq(localDateTimeStr(new Date("2026-12-03T22:30:00Z"), TZ), "2026-12-04T00:30", "local date rolls over");
// quiet 22:30 -> 07:30
eq(quietWindowEnd(new Date("2026-12-03T21:00:00Z"), TZ, "22:30", "07:30")?.toISOString(), "2026-12-04T05:30:00.000Z", "23:00 local is quiet until 07:30 next day");
eq(quietWindowEnd(new Date("2026-12-04T03:00:00Z"), TZ, "22:30", "07:30")?.toISOString(), "2026-12-04T05:30:00.000Z", "05:00 local is quiet until 07:30 same day");
eq(quietWindowEnd(new Date("2026-12-04T08:00:00Z"), TZ, "22:30", "07:30"), null, "10:00 local is not quiet");
eq(quietWindowEnd(new Date("2026-12-04T11:00:00Z"), TZ, "13:00", "15:00")?.toISOString(), "2026-12-04T13:00:00.000Z", "non-wrapping window");
eq(endOfLocalDay(new Date("2026-12-03T10:00:00Z"), TZ).toISOString(), "2026-12-03T22:00:00.000Z", "end of local day");
eq(zonedToUtc("2026-03-27T02:30", TZ).toISOString().slice(0,13), "2026-03-27T00", "DST gap resolves sanely");
