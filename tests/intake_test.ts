// Notes that come in by themselves: a calendar's iCal link and the Gmail script.
// Reading a calendar (repeating events, moved and cancelled times, all-day, time zones,
// a feed of many years), and the whole flow against the local database: connect, no
// duplicates, a moved / renamed / cancelled event, the user's own edits left alone, a
// timed event's note closing itself, and email from the script with its link back to Gmail.
//
//   deno run -A tests/intake_test.ts
// It empties nudnik.users in the local database, so it refuses any other database.
import postgres from "npm:postgres@3.4.10";
import {
  calendarUrl, eventDue, eventNotes, gmailId, mailBody, mailText, readCalendar, senderName, trimCalendar,
} from "../supabase/functions/nudnik/intake.ts";
import { addDays, localDateStr, zonedToUtc } from "../supabase/functions/nudnik/time.ts";

const DB = Deno.env.get("NUDNIK_DB_URL") ?? "postgres://postgres:postgres@127.0.0.1:5432/nudnik_dev";
if (!/@(127\.0\.0\.1|localhost)[:/]/.test(DB)) throw new Error("local database only");
const sql = postgres(DB, { onnotice: () => {} });

let failures = 0;
const check = (ok: boolean, msg: string, got?: unknown) => {
  console.log(ok ? "✔" : "✘", msg, ok || got === undefined ? "" : JSON.stringify(got));
  if (!ok) failures++;
};
const tz = "Asia/Jerusalem";

// ---------------------------------------------------------------- the link
check(calendarUrl("webcal://p52-caldav.icloud.com/published/2/abc") === "https://p52-caldav.icloud.com/published/2/abc", "webcal:// is https");
check(calendarUrl("https://calendar.google.com/calendar/ical/a%40gmail.com/private-x/basic.ics") !== null, "a Google secret link");
check(calendarUrl("http://calendar.google.com/x.ics") === null, "not plain http");
check(calendarUrl("https://127.0.0.1/x.ics") === null, "not an address");
check(calendarUrl("https://localhost/x.ics") === null, "not a local name");
check(calendarUrl("https://user:pw@example.com/x.ics") === null, "no password in the link");
check(calendarUrl("שלום") === null, "not a link at all");

// ---------------------------------------------------------------- reading a calendar
const VTZ = `BEGIN:VTIMEZONE
TZID:Asia/Jerusalem
BEGIN:DAYLIGHT
TZOFFSETFROM:+0200
TZOFFSETTO:+0300
TZNAME:IDT
DTSTART:19700327T020000
RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1FR
END:DAYLIGHT
BEGIN:STANDARD
TZOFFSETFROM:+0300
TZOFFSETTO:+0200
TZNAME:IST
DTSTART:19701025T020000
RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU
END:STANDARD
END:VTIMEZONE`;
const cal = (events: string, name = "tomer@example.com") =>
  `BEGIN:VCALENDAR\r\nPRODID:-//Google Inc//Google Calendar 70.9054//EN\r\nVERSION:2.0\r\nX-WR-CALNAME:${name}\r\nX-WR-TIMEZONE:Asia/Jerusalem\r\n${VTZ}\r\n${events}END:VCALENDAR\r\n`.replace(/\r?\n/g, "\r\n");
const ymd = (d: string) => d.replaceAll("-", "");
const ev = (uid: string, lines: string) => `BEGIN:VEVENT\nUID:${uid}\n${lines.trim()}\nEND:VEVENT\n`;

const now = zonedToUtc("2026-12-13T16:00", tz); // a Sunday
const until = new Date(now.getTime() + 60 * 86_400_000);
const sample = cal(
  ev("dentist", "DTSTART;TZID=Asia/Jerusalem:20261215T100000\nDTEND;TZID=Asia/Jerusalem:20261215T103000\nSUMMARY:רופא שיניים\nLOCATION:הרצל 5\\, תל אביב") +
    ev("team", "DTSTART;TZID=Asia/Jerusalem:20261201T090000\nDTEND;TZID=Asia/Jerusalem:20261201T100000\nRRULE:FREQ=WEEKLY;BYDAY=TU\nEXDATE;TZID=Asia/Jerusalem:20261222T090000\nSUMMARY:ישיבת צוות") +
    ev("team", "RECURRENCE-ID;TZID=Asia/Jerusalem:20261229T090000\nDTSTART;TZID=Asia/Jerusalem:20261229T120000\nDTEND;TZID=Asia/Jerusalem:20261229T130000\nSUMMARY:ישיבת צוות (הוזזה)") +
    ev("bday", "DTSTART;VALUE=DATE:20261217\nDTEND;VALUE=DATE:20261218\nSUMMARY:יום הולדת לנועה") +
    ev("trip", "DTSTART;VALUE=DATE:20261220\nDTEND;VALUE=DATE:20261223\nSUMMARY:חופשה באילת") +
    ev("old", "DTSTART;TZID=Asia/Jerusalem:20190101T100000\nDTEND;TZID=Asia/Jerusalem:20190101T110000\nSUMMARY:מזמן") +
    ev("gone", "DTSTART;TZID=Asia/Jerusalem:20261216T100000\nSTATUS:CANCELLED\nSUMMARY:בוטל") +
    ev("nope", "DTSTART;TZID=Asia/Jerusalem:20261216T110000\nSUMMARY:לא הולך\nATTENDEE;CN=tomer;PARTSTAT=DECLINED:mailto:tomer@example.com\nATTENDEE;PARTSTAT=ACCEPTED:mailto:dana@example.com") +
    ev("utc", "DTSTART:20261218T070000Z\nDTEND:20261218T080000Z\nSUMMARY:שיחה עם לונדון") +
    ev("float", "DTSTART:20261219T200000\nSUMMARY:ארוחה אצל ההורים") +
    ev("started", "DTSTART;TZID=Asia/Jerusalem:20261213T150000\nDTEND;TZID=Asia/Jerusalem:20261213T170000\nSUMMARY:כבר התחיל"),
);
const { name, events } = readCalendar(sample, now, until, tz);
const byTitle = (t: string) => events.filter((e) => e.title === t);
check(name === "tomer@example.com", "the calendar's name", name);
const dentist = byTitle("רופא שיניים")[0];
check(dentist?.start.toISOString() === "2026-12-15T08:00:00.000Z" && dentist.location === "הרצל 5, תל אביב", "a timed event, in Israel time", dentist);
const team = events.filter((e) => e.key.startsWith("team|"));
check(team.length === 8, "a weekly series: its times in the window, without the skipped one", team.map((e) => e.start.toISOString()));
check(!team.some((e) => e.start.toISOString().startsWith("2026-12-22")), "EXDATE skips that week");
const movedTeam = team.find((e) => e.key === "team|2026-12-29T09:00:00");
check(movedTeam?.title === "ישיבת צוות (הוזזה)" && movedTeam.start.toISOString() === "2026-12-29T10:00:00.000Z", "a moved time keeps its key and has its own time and name", movedTeam);
const bday = byTitle("יום הולדת לנועה")[0];
check(bday?.allDay && bday.date === "2026-12-17" && bday.lastDate === null, "an all-day event", bday);
const trip = byTitle("חופשה באילת")[0];
check(trip?.date === "2026-12-20" && trip.lastDate === "2026-12-22", "a few days: its first and last day", trip);
check(!byTitle("מזמן").length && !byTitle("בוטל").length && !byTitle("לא הולך").length, "no past, cancelled or declined events");
check(byTitle("שיחה עם לונדון")[0]?.start.toISOString() === "2026-12-18T07:00:00.000Z", "a UTC time");
check(byTitle("ארוחה אצל ההורים")[0]?.start.toISOString() === "2026-12-19T18:00:00.000Z", "a floating time is the user's");
check(!byTitle("כבר התחיל").length, "an event that already started doesn't come");

// The note of an event
check(eventNotes(dentist, tz) === "יום שלישי 15.12, 10:00–10:30 · הרצל 5, תל אביב", "its notes: day, hours, where", eventNotes(dentist, tz));
check(eventNotes(bday, tz) === "יום חמישי 17.12, כל היום", "all day", eventNotes(bday, tz));
check(eventNotes(trip, tz) === "יום ראשון 20.12 עד יום שלישי 22.12", "a few days", eventNotes(trip, tz));
check(eventDue(dentist, 60, now, tz)?.toISOString() === "2026-12-15T07:00:00.000Z", "an hour before");
check(eventDue(dentist, 0, now, tz)?.toISOString() === "2026-12-15T08:00:00.000Z", "or when it starts");
check(eventDue(bday, 60, now, tz)?.toISOString() === "2026-12-17T07:00:00.000Z", "all day: 09:00 that day");
const soon = { ...dentist, start: new Date(now.getTime() + 20 * 60_000) };
check(eventDue(soon, 60, now, tz)?.getTime() === now.getTime() + 60_000, "in 20 minutes with an hour's lead: now");
check(eventDue({ ...dentist, start: new Date(now.getTime() - 60_000) }, 60, now, tz) === null, "started: no note");

// A feed of many years: only what may still come is read in full, and fast.
let big = "";
for (let i = 0; i < 12000; i++) {
  const d = addDays("2010-01-01", i % 6000);
  big += ev(`past-${i}`, `DTSTART;TZID=Asia/Jerusalem:${ymd(d)}T100000\nDTEND;TZID=Asia/Jerusalem:${ymd(d)}T110000\nSUMMARY:ישן ${i}\nDESCRIPTION:${"x".repeat(200)}`);
}
for (let i = 0; i < 40; i++) big += ev(`daily-${i}`, `DTSTART;TZID=Asia/Jerusalem:20100101T0${i % 10}0000\nRRULE:FREQ=DAILY\nSUMMARY:כל יום ${i}`);
big += ev("ended", "DTSTART;TZID=Asia/Jerusalem:20100101T100000\nRRULE:FREQ=WEEKLY;UNTIL=20151231T000000Z\nSUMMARY:נגמר");
big += ev("next", "DTSTART;TZID=Asia/Jerusalem:20261214T100000\nSUMMARY:מחר");
const bigCal = cal(big);
const trimmed = trimCalendar(bigCal, "2026-12-12");
check(trimmed.length < 20_000, `a ${Math.round(bigCal.length / 1e6)} MB feed is cut to what may still come`, trimmed.length);
const t0 = performance.now();
const bigRead = readCalendar(bigCal, now, new Date(now.getTime() + 14 * 86_400_000), tz);
const ms = performance.now() - t0;
check(bigRead.events.length === 40 * 14 + 1, "every daily series since 2010 still comes, and tomorrow's event", bigRead.events.length);
check(ms < 1500, `read in ${Math.round(ms)} ms`);

// A series that started years ago is moved up to just before today: the same times, the same keys.
const old = cal(
  ev("mowe", "DTSTART;TZID=Asia/Jerusalem:20150105T100000\nDTEND;TZID=Asia/Jerusalem:20150105T110000\nRRULE:FREQ=WEEKLY;BYDAY=MO,WE\nEXDATE;TZID=Asia/Jerusalem:20261214T100000\nSUMMARY:פילאטיס") +
    ev("mowe", "RECURRENCE-ID;TZID=Asia/Jerusalem:20261216T100000\nDTSTART;TZID=Asia/Jerusalem:20261217T100000\nSUMMARY:פילאטיס (חמישי)") +
    ev("biweekly", "DTSTART;TZID=Asia/Jerusalem:20160104T083000\nRRULE:FREQ=WEEKLY;INTERVAL=2\nSUMMARY:כל שבועיים"),
);
const two = readCalendar(old, now, new Date(now.getTime() + 14 * 86_400_000), tz).events;
check(two.filter((e) => e.key.startsWith("mowe|")).map((e) => `${e.key.slice(5)}>${e.start.toISOString().slice(0, 16)}`).join(" ") ===
  "2026-12-16T10:00:00>2026-12-17T08:00 2026-12-21T10:00:00>2026-12-21T08:00 2026-12-23T10:00:00>2026-12-23T08:00",
  "an old series: the skipped Monday, the Wednesday moved to Thursday, then on as usual", two.map((e) => e.key));
const firstOn = (() => { // every other Monday from 4.1.2016: which of the next two Mondays
  const weeks = Math.round((Date.UTC(2026, 11, 14) - Date.UTC(2016, 0, 4)) / (7 * 86_400_000));
  return weeks % 2 === 0 ? "2026-12-14" : "2026-12-21";
})();
const bi = two.filter((e) => e.key.startsWith("biweekly|"));
check(bi.length === 1 && bi[0].key === `biweekly|${firstOn}T08:30:00`, "every other week keeps its weeks", bi.map((e) => e.key));

// ---------------------------------------------------------------- an email as Claude reads it
const reply = "אפשר לקבוע ליום חמישי?\nתודה, דני\n\nOn Tue, Dec 8, 2026 at 10:00 Tomer <t@x.com> wrote:\n> שלום\n> מתי נוח לך?";
check(mailBody(reply) === "אפשר לקבוע ליום חמישי?\nתודה, דני", "the quoted history is left out", mailBody(reply));
check(mailBody("לחצו כאן https://t.example.com/" + "a".repeat(150) + " לביטול").includes("[קישור]"), "a long tracking link is shortened");
check(mailBody("x".repeat(9000)).length === 4000, "a long email is cut");
const mt = mailText({ from: "Dani <d@x.com>", subject: "פגישה", date: new Date("2026-12-10T08:30:00Z"), body: "נתראה מחר" }, tz);
check(mt === "מאת: Dani <d@x.com>\nנושא: פגישה\nנשלח: יום חמישי 10.12 2026, 10:30\n\nנתראה מחר", "who, what, when", mt);
check(gmailId("18C4F2a9b0d1e2f3") === "18c4f2a9b0d1e2f3" && gmailId("javascript:alert(1)") === null, "a Gmail id, or nothing");
check(senderName('"דני כהן" <d@x.com>') === "דני כהן" && senderName("d@x.com") === "d@x.com", "the sender's name");

// ---------------------------------------------------------------- the whole flow, against the local database
Deno.env.set("NUDNIK_DB_URL", DB);
Deno.env.set("NUDNIK_FAKE_AI", "1");
Deno.env.set("NUDNIK_FAKE_AI_MODULE", new URL("../web/parse-heuristic.js", import.meta.url).href);
Deno.env.set("NUDNIK_ALLOW_ANY_CALENDAR", "1");
Deno.env.delete("ANTHROPIC_API_KEY");
const { handle } = await import("../supabase/functions/nudnik/app.ts");

const KEY = "nd-test-intake-" + "x".repeat(40);
async function api(path: string, method = "GET", body?: unknown, headers: Record<string, string> = { "x-nudnik-key": KEY }) {
  const res = await handle(new Request(`http://local/functions/v1/nudnik${path}`, {
    method,
    headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }));
  const text = await res.text();
  return { status: res.status, data: text.trim() ? JSON.parse(text) : null };
}

// A calendar served from here; its events change as the test goes.
const ahead = (days: number, hm: string) => {
  const d = addDays(localDateStr(new Date(), tz), days);
  return `${ymd(d)}T${hm.replace(":", "")}00`;
};
let feed = "";
const events1 = () =>
  ev("e1", `DTSTART;TZID=Asia/Jerusalem:${ahead(2, "10:00")}\nDTEND;TZID=Asia/Jerusalem:${ahead(2, "11:00")}\nSUMMARY:תור לרופא\nLOCATION:מכבי`) +
  ev("e2", `DTSTART;TZID=Asia/Jerusalem:${ahead(3, "18:00")}\nDTEND;TZID=Asia/Jerusalem:${ahead(3, "19:00")}\nSUMMARY:חוג`) +
  ev("e3", `DTSTART;TZID=Asia/Jerusalem:${ahead(4, "12:00")}\nSUMMARY:ארוחת צהריים`) +
  ev("e4", `DTSTART;TZID=Asia/Jerusalem:${ahead(5, "09:00")}\nSUMMARY:שיחה עם הבנק`) +
  ev("far", `DTSTART;TZID=Asia/Jerusalem:${ahead(30, "09:00")}\nSUMMARY:רחוק`) +
  ev("ad", `DTSTART;VALUE=DATE:${ahead(1, "00:00").slice(0, 8)}\nSUMMARY:יום הולדת`);
feed = cal(events1());
let served = 0;
const server = Deno.serve({ port: 0, hostname: "127.0.0.1", onListen() {} }, (req) => {
  served++;
  const p = new URL(req.url).pathname;
  if (p === "/missing.ics") return new Response("nope", { status: 404 });
  if (p === "/page.html") return new Response("<html>hi</html>", { headers: { "content-type": "text/html" } });
  return new Response(feed, { headers: { "content-type": "text/calendar" } });
});
const base = `http://127.0.0.1:${server.addr.port}`;

const [signupBefore] = await sql`select value from nudnik.config where key = 'signup_mode'`;
await sql`insert into nudnik.config (key, value) values ('signup_mode', 'open') on conflict (key) do update set value = 'open'`;
await sql`delete from nudnik.users`;
check((await api("/session", "POST", { tz })).status === 200, "the account is made");

let res = await api("/intake/calendar", "PUT", { url: "https://" });
check(res.status === 400 && res.data.error === "calendar_bad_url", "not a link", res.data);
res = await api("/intake/calendar", "PUT", { url: `${base}/missing.ics` });
check(res.status === 400 && res.data.error === "calendar_not_found", "a link that isn't there", res.data);
res = await api("/intake/calendar", "PUT", { url: `${base}/page.html` });
check(res.status === 400 && res.data.error === "calendar_not_calendar", "a page that isn't a calendar", res.data);

res = await api("/intake/calendar", "PUT", { url: `${base}/basic.ics` });
check(res.status === 200 && res.data.created === 5, "connected: a note for each event of the next two weeks", res.data);
check(res.data.intake?.calendar?.status === "ok" && res.data.intake.calendar.lead === 60 && res.data.intake.calendar.upcoming === 5,
  "Settings sees it connected", res.data.intake);
const state = async () => (await api("/state")).data;
let st = await state();
const fromCal = () => st.reminders.filter((r: any) => r.source === "calendar");
check(fromCal().length === 5, "five notes from the calendar", fromCal().map((r: any) => r.title));
const doctor = fromCal().find((r: any) => r.title === "תור לרופא");
check(doctor && new Date(doctor.due_at).getTime() === zonedToUtc(`${addDays(localDateStr(new Date(), tz), 2)}T09:00`, tz).getTime(),
  "an hour before the appointment", doctor?.due_at);
check(doctor?.notes?.endsWith("10:00–11:00 · מכבי"), "its notes say when and where", doctor?.notes);
check(!fromCal().some((r: any) => r.title === "רחוק"), "a month away: not yet");
const birthday = fromCal().find((r: any) => r.title === "יום הולדת");
check(birthday && localDateStr(new Date(birthday.due_at), tz) === addDays(localDateStr(new Date(), tz), 1), "an all-day event on its day", birthday?.due_at);

res = await api("/intake/calendar/sync", "POST", {});
check(res.data.ok && res.data.created === 0 && res.data.updated === 0, "read again: nothing twice", res.data);

// The user renames one note and deletes another; the calendar changes.
const lunch = fromCal().find((r: any) => r.title === "ארוחת צהריים");
await api(`/reminders/${lunch.id}`, "PATCH", { title: "ארוחה עם יעל" });
const bank = fromCal().find((r: any) => r.title === "שיחה עם הבנק");
await api(`/reminders/${bank.id}`, "DELETE");
feed = cal(
  ev("e1", `DTSTART;TZID=Asia/Jerusalem:${ahead(2, "12:00")}\nDTEND;TZID=Asia/Jerusalem:${ahead(2, "13:00")}\nSUMMARY:תור לרופא\nLOCATION:מכבי`) +
    ev("e2", `DTSTART;TZID=Asia/Jerusalem:${ahead(3, "18:00")}\nDTEND;TZID=Asia/Jerusalem:${ahead(3, "19:00")}\nSUMMARY:חוג ציור`) +
    ev("e3", `DTSTART;TZID=Asia/Jerusalem:${ahead(4, "12:00")}\nSUMMARY:ארוחת צהריים בעיר`) +
    ev("e4", `DTSTART;TZID=Asia/Jerusalem:${ahead(5, "09:00")}\nSUMMARY:שיחה עם הבנק`) +
    ev("far", `DTSTART;TZID=Asia/Jerusalem:${ahead(30, "09:00")}\nSUMMARY:רחוק`),
);
res = await api("/intake/calendar/sync", "POST", {});
check(res.data.ok && res.data.created === 0 && res.data.removed === 1, "the birthday was taken off the calendar: its note goes", res.data);
st = await state();
const doctor2 = st.reminders.find((r: any) => r.id === doctor.id);
check(new Date(doctor2.due_at).getTime() === zonedToUtc(`${addDays(localDateStr(new Date(), tz), 2)}T11:00`, tz).getTime() &&
  doctor2.notes.includes("12:00–13:00"), "the appointment moved: so did its note", doctor2);
check(st.reminders.find((r: any) => r.id === lunch.id)?.title === "ארוחה עם יעל", "a title the user changed stays theirs");
check(st.reminders.some((r: any) => r.title === "חוג ציור"), "a renamed event renames its note");
check(!st.reminders.some((r: any) => r.title === "שיחה עם הבנק"), "a note the user deleted doesn't come back");
check(!st.reminders.some((r: any) => r.id === birthday.id), "the cancelled one is gone");

// The user moves a note by hand: the calendar no longer moves it, and it doesn't close itself.
const hobby = st.reminders.find((r: any) => r.title === "חוג ציור");
const mine = new Date(Date.now() + 3 * 86_400_000).toISOString();
await api(`/reminders/${hobby.id}`, "PATCH", { due_at: mine });

// How early: half an hour.
res = await api("/intake/calendar", "PUT", { lead: 30 });
check(res.status === 200 && res.data.intake.calendar.lead === 30, "half an hour before", res.data);
st = await state();
check(new Date(st.reminders.find((r: any) => r.id === doctor.id).due_at).getTime() ===
  zonedToUtc(`${addDays(localDateStr(new Date(), tz), 2)}T11:30`, tz).getTime(), "the notes follow the new lead");
check(st.reminders.find((r: any) => r.id === hobby.id).due_at === mine, "but not one the user moved");

// Over: a timed event's note closes itself, unless the user moved it.
await sql`update nudnik.intake_items set ends_at = now() - interval '1 minute', starts_at = now() - interval '1 hour' where ext_id in ('e1', 'e2')`;
feed = cal(ev("e3", `DTSTART;TZID=Asia/Jerusalem:${ahead(4, "12:00")}\nSUMMARY:ארוחת צהריים בעיר`) + ev("e4", `DTSTART;TZID=Asia/Jerusalem:${ahead(5, "09:00")}\nSUMMARY:שיחה עם הבנק`));
res = await api("/intake/calendar/sync", "POST", {});
check(res.data.closed === 1, "the appointment is over: its note closed itself", res.data);
st = await state();
check(st.reminders.find((r: any) => r.id === doctor.id)?.done_at, "done");
check(!st.reminders.find((r: any) => r.id === hobby.id)?.done_at, "the one the user moved is still open");

// A calendar that suddenly reads empty is probably a bad read: nothing is removed.
await api("/intake/calendar", "PUT", { url: `${base}/basic.ics` }); // back to a full one
feed = cal(events1());
await api("/intake/calendar/sync", "POST", {});
const openBefore = (await state()).reminders.filter((r: any) => r.source === "calendar" && !r.done_at).length;
feed = cal("");
res = await api("/intake/calendar/sync", "POST", {});
const openAfter = (await state()).reminders.filter((r: any) => r.source === "calendar" && !r.done_at).length;
check(res.data.ok && res.data.removed === 0 && openAfter === openBefore, "an empty read removes nothing", { res: res.data, openBefore, openAfter });

// The cron reads the calendars whose time came.
const [{ value: secret }] = await sql`select value from nudnik.config where key = 'cron_secret'`;
await sql`update nudnik.intake_sources set next_sync_at = now() - interval '1 minute'`;
const before = served;
res = await api("/intake/sync", "POST", {}, { "x-cron-secret": secret });
check(res.status === 200 && res.data.synced === 1 && served === before + 1, "the cron reads it", res.data);
res = await api("/intake/sync", "POST", {}, { "x-cron-secret": secret });
check(res.data.synced === 0, "and not again before its time", res.data);
check((await api("/intake/sync", "POST", {}, {})).status === 401, "only with the cron secret");

// A link that stops working is said in Settings.
await sql`update nudnik.intake_sources set url = ${`${base}/missing.ics`}`;
res = await api("/intake/calendar/sync", "POST", {});
check(!res.data.ok && res.data.intake.calendar.status === "not_found", "the link stopped working", res.data);
res = await api("/intake/calendar", "DELETE");
check(res.status === 200 && res.data.intake.calendar === null, "disconnected");

// ---------------------------------------------------------------- Gmail
res = await api("/intake/mail", "POST", { code: "ndm-" + "z".repeat(30), items: [] }, {});
check(res.status === 401 && res.data.error === "bad_code", "a code that isn't one", res.data);
res = await api("/intake/mail/code", "POST", {});
const code = res.data.code;
check(res.status === 201 && /^ndm-/.test(code) && res.data.intake.mail?.which === "starred", "a code for the script", res.data);
res = await api("/intake/mail", "POST", { code, items: [], first: true }, {});
check(res.status === 200 && res.data.query === "is:starred OR label:נודניק", "the script's first call: what to look for", res.data);
check((await state()).intake.mail.last_seen_at, "Settings sees the script");

const mail = {
  id: "18c4f2a9b0d1e2f3", thread: "18c4f2a9b0d1e2f0", from: "Dani Cohen <dani@example.com>", subject: "החשבונית לתשלום",
  date: new Date().toISOString(), body: "היי, מצורפת החשבונית. צריך לשלם עד יום חמישי.\nתודה\n\nOn Mon wrote:\n> קודם",
};
res = await api("/intake/mail", "POST", { code, items: [mail] }, {});
check(res.status === 200 && res.data.accepted[0] === mail.id && res.data.saved.length >= 1, "an email becomes a note", res.data);
st = await state();
const fromMail = st.reminders.filter((r: any) => r.source === "mail");
check(fromMail.length >= 1 && fromMail.every((r: any) => r.source_link === "https://mail.google.com/mail/u/0/#all/18c4f2a9b0d1e2f0"),
  "with a link back to the email", fromMail);
res = await api("/intake/mail", "POST", { code, items: [mail] }, {});
check(res.data.accepted[0] === mail.id && res.data.saved.length === 0, "the same email again: taken, nothing twice", res.data);
check((await state()).reminders.filter((r: any) => r.source === "mail").length === fromMail.length, "still the same notes");
check((await state()).intake.mail.count === 1, "Settings counts it");
res = await api("/intake/mail", "POST", { code, items: [{ id: "javascript:x" }, { ...mail, id: "18c4f2a9b0d1e2f4", subject: "", body: "" }] }, {});
check(res.data.accepted.length === 1, "an id that isn't Gmail's is skipped", res.data);

res = await api("/intake/mail", "PUT", { which: "label" });
check(res.data.intake.mail.which === "label", "only the label");
res = await api("/intake/mail", "POST", { code, items: [] }, {});
check(res.data.query === "label:נודניק", "the script hears it", res.data);
const second = (await api("/intake/mail/code", "POST", {})).data.code;
check((await api("/intake/mail", "POST", { code, items: [] }, {})).status === 401, "a new code: the old script stops");
check((await api("/intake/mail", "POST", { code: second, items: [] }, {})).status === 200, "the new one works");
check((await api("/intake/mail", "POST", { code: second, items: [] }, {})).data.query === "label:נודניק", "and keeps which mail");
await api("/intake/mail", "DELETE");
check((await api("/intake/mail", "POST", { code: second, items: [] }, {})).status === 401, "disconnected: the script stops");

await server.shutdown();
await sql`delete from nudnik.users`;
await sql`insert into nudnik.config (key, value) values ('signup_mode', ${signupBefore?.value ?? "first"}) on conflict (key) do update set value = excluded.value`;
await sql.end();
if (failures) {
  console.error(`${failures} failed`);
  Deno.exit(1);
}
