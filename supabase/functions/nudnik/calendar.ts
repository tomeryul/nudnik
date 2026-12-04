// The Jewish and Israeli calendar, from @hebcal/core (free, no API key, runs in
// the function itself): Hebrew dates, the holidays Claude reads when a note says
// "לפני פסח", and the Shabbat / holiday window for the optional Shabbat mode.
import { HDate, HebrewCalendar, Location, flags } from "npm:@hebcal/core@6.16.1";
import { addDays } from "./time.ts";

const NO_NIKUD = "he-x-NoNikud";

/** A local date "YYYY-MM-DD" as a Hebrew date (built from its parts, so the server's time zone doesn't matter). */
export function hdateOf(localDate: string): HDate {
  const [y, m, d] = localDate.split("-").map(Number);
  return new HDate(new Date(y, m - 1, d));
}

/** A Hebrew date as a local date "YYYY-MM-DD". */
export function localDateOf(hd: HDate): string {
  const g = hd.greg();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${g.getFullYear()}-${pad(g.getMonth() + 1)}-${pad(g.getDate())}`;
}

/** "כ״ג כסלו תשפ״ז" */
export function hebrewDateText(localDate: string): string {
  return hdateOf(localDate).renderGematriya(true);
}

/** "ט״ו בשבט": a Hebrew day and month, without the year. */
export function hebrewDayMonthText(hday: number, hmonth: number, hyear: number): string {
  const full = new HDate(hday, hmonth, hyear).renderGematriya(true); // "ט״ו שבט תשפ״ז"
  const parts = full.split(" ");
  parts.pop(); // the year
  const [day, ...month] = parts;
  return `${day} ב${month.join(" ")}`;
}

// Month names as the model writes them, to hebcal's month numbers. Plain "אדר" is
// Adar in a regular year and Adar II in a leap year (where Purim falls).
export const HEBREW_MONTH_NAMES = [
  "תשרי", "חשוון", "כסלו", "טבת", "שבט", "אדר", "אדר א", "אדר ב", "ניסן", "אייר", "סיוון", "תמוז", "אב", "אלול",
] as const;
const MONTH_NUMBER: Record<string, number> = {
  "ניסן": 1, "אייר": 2, "סיוון": 3, "תמוז": 4, "אב": 5, "אלול": 6, "תשרי": 7, "חשוון": 8,
  "כסלו": 9, "טבת": 10, "שבט": 11, "אדר": 12, "אדר א": 12, "אדר ב": 13,
};

/**
 * The next local date on or after `fromDate` that falls on Hebrew `day` of `month`
 * (a name from HEBREW_MONTH_NAMES), with the Hebrew date it lands on. Null for a
 * date that doesn't exist (31, an unknown month).
 */
export function nextHebrewDate(
  day: number,
  month: string,
  fromDate: string,
): { date: string; hday: number; hmonth: number; hyear: number } | null {
  let m = MONTH_NUMBER[month.replace(/[׳']/g, "").trim()];
  if (!m || !Number.isInteger(day) || day < 1 || day > 30) return null;
  const startYear = hdateOf(fromDate).getFullYear();
  for (let hy = startYear; hy <= startYear + 1; hy++) {
    const leap = HDate.isLeapYear(hy);
    let mm = m;
    if (month === "אדר" && leap) mm = 13;
    if (mm === 13 && !leap) mm = 12;
    if (day > HDate.daysInMonth(mm, hy)) continue;
    const hd = new HDate(day, mm, hy);
    const date = localDateOf(hd);
    if (date >= fromDate) return { date, hday: day, hmonth: mm, hyear: hy };
  }
  return null;
}

/** The date of a Hebrew anniversary (birthday rules: Adar, 30 Cheshvan/Kislev) in Hebrew year `hyear`. */
export function anniversaryDate(hday: number, hmonth: number, hyear0: number, hyear: number): string | null {
  const hd = HebrewCalendar.getBirthdayOrAnniversary(hyear, new HDate(hday, hmonth, hyear0));
  return hd ? localDateOf(hd) : null;
}

export function hebrewYearOf(localDate: string): number {
  return hdateOf(localDate).getFullYear();
}

// Holidays worth naming to the model, by hebcal's English description.
const HOLIDAY_RE = new RegExp(
  "^(?:Erev Rosh Hashana|Rosh Hashana \\d+|Rosh Hashana II|Erev Yom Kippur|Yom Kippur|Erev Sukkot|Sukkot I|" +
    "Shmini Atzeret|Chanukah: 1 Candle|Chanukah: 8th Day|Tu BiShvat|Erev Purim|Purim|Shushan Purim|Erev Pesach|" +
    "Pesach I|Pesach VII|Yom HaShoah|Yom HaZikaron|Yom HaAtzma'ut|Lag BaOmer|Yom Yerushalayim|Erev Shavuot|" +
    "Shavuot|Erev Tish'a B'Av|Tish'a B'Av|Tu B'Av)$",
);
const WD = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** "- 2027-04-21 (Wed) ערב פסח" for the holidays in the coming `days` days, as the model reads them. */
export function holidayLines(fromDate: string, days = 400): string[] {
  const [y, m, d] = fromDate.split("-").map(Number);
  const end = addDays(fromDate, days).split("-").map(Number);
  const events = HebrewCalendar.calendar({
    start: new Date(y, m - 1, d),
    end: new Date(end[0], end[1] - 1, end[2]),
    il: true,
    noMinorFast: true,
    noSpecialShabbat: true,
    noRoshChodesh: true,
  });
  const out: string[] = [];
  for (const e of events) {
    const desc = e.getDesc();
    if (!HOLIDAY_RE.test(desc)) continue;
    const date = localDateOf(e.getDate());
    let name = e.render(NO_NIKUD).replace(/\s+\d{4}$/, "");
    if (desc === "Chanukah: 1 Candle") name = "חנוכה (נר ראשון)";
    if (desc === "Chanukah: 8th Day") name = "חנוכה (יום אחרון)";
    out.push(`- ${date} (${WD[new Date(`${date}T12:00:00Z`).getUTCDay()]}) ${name}`);
  }
  return out;
}

// ---------------------------------------------------------------- Shabbat mode

/** Cities hebcal knows, for candle-lighting and havdalah times. */
export const SHABBAT_CITIES: Record<string, string> = {
  jerusalem: "Jerusalem",
  "tel-aviv": "Tel Aviv",
  haifa: "Haifa",
  "beer-sheva": "Beer Sheva",
  ashdod: "Ashdod",
  "petach-tikvah": "Petach Tikvah",
  eilat: "Eilat",
};

/**
 * If `now` falls between candle lighting and havdalah of a Shabbat or a holiday
 * (Israel), the instant it ends; otherwise null.
 */
export function restWindowEnd(now: Date, city: string): Date | null {
  const loc = Location.lookup(SHABBAT_CITIES[city] ?? "Jerusalem");
  if (!loc) return null;
  // Three days each way covers a two-day holiday that runs into Shabbat.
  const start = new Date(now.getTime() - 3 * 86_400_000);
  const end = new Date(now.getTime() + 4 * 86_400_000);
  const events = HebrewCalendar.calendar({
    start: new Date(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate()),
    end: new Date(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate()),
    il: true,
    candlelighting: true,
    location: loc,
  });
  const times = events
    .map((e) => ({ desc: e.getDesc(), at: (e as unknown as { eventTime?: Date }).eventTime }))
    .filter((e): e is { desc: string; at: Date } =>
      Boolean(e.at) && (e.desc === "Candle lighting" || e.desc === "Havdalah"))
    .sort((a, b) => a.at.getTime() - b.at.getTime());
  let inside = false;
  for (const t of times) {
    if (t.at.getTime() > now.getTime()) {
      if (!inside) return null;
      // The second night of a holiday lights candles too; the window runs to the next havdalah.
      return times.find((x) => x.desc === "Havdalah" && x.at >= t.at)?.at ?? null;
    }
    inside = t.desc === "Candle lighting";
  }
  return null;
}

/** True on a day that is Shabbat or a holiday (no work) in Israel. */
export function isRestDay(localDate: string): boolean {
  const hd = hdateOf(localDate);
  if (hd.getDay() === 6) return true;
  return (HebrewCalendar.getHolidaysOnDate(hd, true) ?? []).some((e) => (e.getFlags() & flags.CHAG) !== 0);
}
