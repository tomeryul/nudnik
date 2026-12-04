// When an early heads-up goes out, and which leads still fit.
import { fitLead, leadLocal, leadsThatFit } from "../supabase/functions/nudnik/ai.ts";
const eq = (a: unknown, b: unknown, msg: string) => { if (String(a) !== String(b)) { console.error("✘", msg, a, "!==", b); Deno.exit(1); } console.log("✔", msg); };

eq(leadLocal("2026-12-13T10:00", "1e"), "2026-12-12T20:00", "the evening before at 20:00");
eq(leadLocal("2026-12-13T10:00", "1"), "2026-12-12T09:00", "a day before at 09:00");
eq(leadLocal("2026-12-13T10:00", "3"), "2026-12-10T09:00", "three days before");
eq(leadLocal("2027-01-02T08:00", "14"), "2026-12-19T09:00", "two weeks before, across the new year");
eq(leadsThatFit("2026-12-13T10:00", "2026-12-03T10:00"), "1e,1,2,3,7", "ten days ahead: up to a week");
eq(leadsThatFit("2026-12-04T18:00", "2026-12-03T10:00"), "1e", "tomorrow evening, asked at 10:00: only the evening before");
eq(leadsThatFit("2026-12-04T18:00", "2026-12-03T21:00"), "", "after 20:00 nothing fits for tomorrow");
eq(fitLead("7", ["1e", "1", "2", "3"]), "3", "too late for a week: the earliest that still fits");
eq(fitLead("1", ["1e", "1", "2"]), "1", "a lead that fits is kept");
eq(fitLead("2", []), null, "none fits");
