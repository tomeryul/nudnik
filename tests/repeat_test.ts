// Repeating reminders and the Jewish calendar: next dates, labels, Shabbat windows.
import { latestDue, makeRepeat, nextAfter, nextDate, nextLocal } from "../supabase/functions/nudnik/repeat.ts";
import {
  hebrewDateText, holidayLines, isRestDay, nextHebrewDate, restWindowEnd,
} from "../supabase/functions/nudnik/calendar.ts";
import { zonedToUtc } from "../supabase/functions/nudnik/time.ts";

const eq = (a: unknown, b: unknown, msg: string) => {
  if (JSON.stringify(a) !== JSON.stringify(b)) { console.error("✘", msg, a, "!==", b); Deno.exit(1); }
  console.log("✔", msg);
};

// Thursday 3.12.2026
const daily = makeRepeat({ freq: "daily" }, "2026-12-03T08:00")!;
eq(daily.label, "כל יום", "daily label");
eq(nextLocal(daily, "2026-12-03"), "2026-12-04T08:00", "daily: tomorrow at the same time");

const every2 = makeRepeat({ freq: "daily", every: 2 }, "2026-12-03T08:00")!;
eq(every2.label, "כל יומיים", "every other day label");
eq(nextDate(every2, "2026-12-04"), "2026-12-05", "every other day keeps its rhythm from the anchor");

const sundays = makeRepeat({ freq: "weekly", weekdays: [0] }, "2026-12-06T09:00")!;
eq(sundays.label, "כל יום ראשון", "weekly label");
eq(nextDate(sundays, "2026-12-06"), "2026-12-13", "weekly: the next Sunday");

const sunTue = makeRepeat({ freq: "weekly", weekdays: [2, 0] }, "2026-12-06T09:00")!;
eq(sunTue.weekdays, [0, 2], "weekdays are sorted");
eq(sunTue.label, "בימים א׳, ג׳", "two weekdays label");
eq(nextDate(sunTue, "2026-12-06"), "2026-12-08", "Sunday → Tuesday");
eq(nextDate(sunTue, "2026-12-08"), "2026-12-13", "Tuesday → next Sunday");

const biweekly = makeRepeat({ freq: "weekly", every: 2 }, "2026-12-03T19:00")!;
eq(biweekly.label, "כל שבועיים, ביום חמישי", "every two weeks label");
eq(nextDate(biweekly, "2026-12-03"), "2026-12-17", "every two weeks skips a week");

const weekdaysOnly = makeRepeat({ freq: "weekly", weekdays: [0, 1, 2, 3, 4] }, "2026-12-03T07:30")!;
eq(weekdaysOnly.label, "כל יום חול (א׳–ה׳)", "workdays label");
eq(nextDate(weekdaysOnly, "2026-12-03"), "2026-12-06", "Thursday → Sunday on workdays");

const monthly31 = makeRepeat({ freq: "monthly" }, "2027-01-31T10:00")!;
eq(monthly31.label, "כל חודש ב־31", "monthly label");
eq(nextDate(monthly31, "2027-01-31"), "2027-02-28", "the 31st becomes the last day of February");
eq(nextDate(monthly31, "2027-02-28"), "2027-03-31", "and comes back to the 31st");

const monthly1 = makeRepeat({ freq: "monthly", every: 3 }, "2026-12-01T09:00")!;
eq(nextDate(monthly1, "2026-12-01"), "2027-03-01", "every 3 months");

const yearly = makeRepeat({ freq: "yearly" }, "2027-03-12T09:00")!;
eq(yearly.label, "כל שנה ב־12.3", "yearly label");
eq(nextDate(yearly, "2027-03-12"), "2028-03-12", "yearly: next year");
const feb29 = makeRepeat({ freq: "yearly" }, "2028-02-29T09:00")!;
eq(nextDate(feb29, "2028-02-29"), "2029-02-28", "Feb 29 → Feb 28 in a regular year");

// 15 Shevat 5787 is Saturday 23.1.2027
const tuBishvat = makeRepeat({ freq: "yearly", cal: "hebrew" }, "2027-01-23T09:00")!;
eq(tuBishvat.label, "כל שנה בט״ו בשבט", "Hebrew yearly label");
eq(nextDate(tuBishvat, "2027-01-23"), "2028-02-12", "Tu BiShvat next year (5788)");

eq(hebrewDateText("2026-12-03"), "כ״ג כסלו תשפ״ז", "today's Hebrew date");
eq(nextHebrewDate(15, "שבט", "2026-12-03")?.date, "2027-01-23", "ט״ו בשבט from a Hebrew date");
eq(nextHebrewDate(14, "אדר", "2026-12-03")?.date, "2027-03-23", "Purim in a regular year");
eq(nextHebrewDate(14, "אדר", "2027-04-01")?.date, "2028-03-12", "Purim in a leap year falls in Adar II");
eq(nextHebrewDate(31, "שבט", "2026-12-03"), null, "no 31st in a Hebrew month");

const lines = holidayLines("2026-12-03", 200);
eq(lines.some((l) => l.startsWith("- 2027-04-21") && l.includes("ערב פסח")), true, "Erev Pesach is listed");
eq(lines.some((l) => l.startsWith("- 2026-12-04") && l.includes("חנוכה")), true, "Chanukah is listed");
eq(lines.some((l) => l.includes("Behemot") || l.includes("למעשר")), false, "minor days are left out");

// A daily 08:00 that was never done: on Saturday it is Saturday's.
eq(latestDue(daily, "2026-12-03T08:00", "2026-12-05T10:00"), "2026-12-05T08:00", "missed days roll to the latest");
eq(latestDue(daily, "2026-12-03T08:00", "2026-12-04T07:59"), "2026-12-03T08:00", "before the next one, it stays");
// A time put off with "later" (off the series' hour): the series' own time comes next, the same day if it's still ahead.
const evening = makeRepeat({ freq: "daily" }, "2026-12-03T20:45")!;
eq(nextAfter(evening, "2026-12-03T20:45"), "2026-12-04T20:45", "next after a time of the series: the next day");
eq(nextAfter(evening, "2026-12-03T22:00"), "2026-12-04T20:45", "put off to later that evening: still the next day");
eq(nextAfter(evening, "2026-12-04T09:00"), "2026-12-04T20:45", "put off past midnight: that day's own time");
eq(nextAfter(sundays, "2026-12-07T09:00"), "2026-12-13T09:00", "weekly put off to Monday: the next Sunday");
eq(nextAfter(sundays, "2026-12-06T08:00"), "2026-12-06T09:00", "before the hour on a day of the series: that day");
eq(latestDue(evening, "2026-12-04T09:00", "2026-12-04T20:00"), "2026-12-04T09:00", "a snoozed time stays until the series' next time");
eq(latestDue(evening, "2026-12-04T09:00", "2026-12-04T21:00"), "2026-12-04T20:45", "…then rolls on to it");

// Shabbat in Jerusalem: Friday 4.12.2026 candle lighting ≈ 15:57, havdalah Saturday ≈ 17:15 (local).
const tz = "Asia/Jerusalem";
eq(restWindowEnd(zonedToUtc("2026-12-04T12:00", tz), "jerusalem"), null, "Friday noon is not Shabbat yet");
const fri = restWindowEnd(zonedToUtc("2026-12-04T20:00", tz), "jerusalem");
eq(Boolean(fri && fri > zonedToUtc("2026-12-05T16:50", tz) && fri < zonedToUtc("2026-12-05T17:40", tz)), true, "Friday night: until havdalah");
eq(restWindowEnd(zonedToUtc("2026-12-05T18:30", tz), "jerusalem"), null, "Saturday night after havdalah");
// Rosh Hashana 5788 (Sat-Sun 2-3.10.2027): Friday evening to Sunday night.
const rh = restWindowEnd(zonedToUtc("2027-10-02T12:00", tz), "tel-aviv");
eq(Boolean(rh && rh > zonedToUtc("2027-10-03T18:00", tz) && rh < zonedToUtc("2027-10-03T19:30", tz)), true, "Rosh Hashana + Shabbat: until Sunday night");
eq(isRestDay("2027-04-22"), true, "Pesach I is a rest day");
eq(isRestDay("2027-04-23"), false, "Chol HaMoed is not");
