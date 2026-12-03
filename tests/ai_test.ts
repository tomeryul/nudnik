// The date helpers that Claude relies on: calendar labels and the "time already passed today" fix.
import { describeNow, rollPastToday } from "../supabase/functions/nudnik/ai.ts";
import { addDays } from "../supabase/functions/nudnik/time.ts";
const eq = (a: unknown, b: unknown, msg: string) => { if (String(a) !== String(b)) { console.error("✘", msg, a, "!==", b); Deno.exit(1); } console.log("✔", msg); };
const now = (date: string, time: string, weekday: number) => ({
  local: `${date}T${time}`, weekday, tz: "Asia/Jerusalem",
  upcoming: Array.from({ length: 14 }, (_, i) => ({ date: addDays(date, i + 1), weekday: (weekday + i + 1) % 7 })),
});
const line = (text: string, mark: string) => text.split("\n").find((l) => l.includes(mark))?.slice(2, 12);

const thu = now("2026-12-03", "15:31", 4);
const cal = describeNow(thu);
eq(line(cal, "היום (today)"), "2026-12-03", "today is marked");
eq(line(cal, "מחר (tomorrow)"), "2026-12-04", "tomorrow is marked");
eq(line(cal, "סוף השבוע"), "2026-12-04", "on Thursday the weekend is tomorrow (Friday)");
eq(line(cal, "השבוע הבא"), "2026-12-06", "next week starts on the coming Sunday");
eq(line(describeNow(now("2026-12-06", "10:00", 0)), "השבוע הבא"), "2026-12-13", "on Sunday, next week is 7 days away");
eq(line(describeNow(now("2026-12-04", "10:00", 5)), "סוף השבוע"), "2026-12-04", "on Friday the weekend is today");

eq(rollPastToday("2026-12-03T08:00", thu), "2026-12-04T08:00", "a time that passed today moves to tomorrow");
eq(rollPastToday("2026-12-03T15:25", thu), "2026-12-03T15:25", "a few minutes late stays (fires now)");
eq(rollPastToday("2026-12-03T19:00", thu), "2026-12-03T19:00", "a future time stays");
eq(rollPastToday(null, thu), null, "no time stays null");
