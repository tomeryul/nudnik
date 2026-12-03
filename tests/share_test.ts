// Reading what an iPhone Shortcut sends, and the notification text it shows back.
import { rawShareItem, readShare, rtfToText, shareReply, sniffImage, whenText } from "../supabase/functions/nudnik/app.ts";
import { addDays } from "../supabase/functions/nudnik/time.ts";
const eq = (a: unknown, b: unknown, msg: string) => { if (String(a) !== String(b)) { console.error("✘", msg, a, "!==", b); Deno.exit(1); } console.log("✔", msg); };
const now = (date: string, time: string, weekday: number) => ({
  local: `${date}T${time}`, weekday, tz: "Asia/Jerusalem",
  upcoming: Array.from({ length: 14 }, (_, i) => ({ date: addDays(date, i + 1), weekday: (weekday + i + 1) % 7 })),
});
const thu = now("2026-12-03", "15:31", 4);

// What the notification says
eq(whenText("2026-12-03T17:00", thu), "היום ב-17:00", "today");
eq(whenText("2026-12-04T08:00", thu), "מחר ב-08:00", "tomorrow");
eq(whenText("2026-12-08T09:00", thu), "ביום שלישי ב-09:00", "a weekday this coming week");
eq(whenText("2026-12-24T09:00", thu), "ב-24.12 ב-09:00", "a date further away");
eq(shareReply([{ title: "להתקשר לאמא", due_local: "2026-12-04T08:00" }], thu), "✓ נשמר בנודניק: להתקשר לאמא · מחר ב-08:00", "one reminder");
eq(shareReply([{ title: "א", due_local: null }, { title: "ב", due_local: null }], thu).split("\n")[0], "✓ 2 פתקים נשמרו בנודניק:", "several reminders");
eq(shareReply(Array.from({ length: 6 }, (_, i) => ({ title: `t${i}`, due_local: null })), thu).split("\n").at(-1), "ועוד 2", "a long list is cut");

// Saving as is when Claude is away
eq(rawShareItem("לקנות חלב\nוגם ביצים").title, "לקנות חלב", "first line is the title");
eq(rawShareItem("לקנות חלב\nוגם ביצים").notes, "וגם ביצים", "the rest goes to notes");
eq(rawShareItem("א".repeat(200)).title.length, 118, "a long first line is shortened");

// Picture types from the bytes
eq(sniffImage(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0])), "image/png", "png");
eq(sniffImage(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])), "image/jpeg", "jpeg");
eq(sniffImage(new TextEncoder().encode("\0\0\0\x18ftypheic\0\0\0\0")), "image/heic", "heic");
eq(sniffImage(new TextEncoder().encode("hello world!")), null, "text is not a picture");

// Rich text from Messages / Notes
eq(rtfToText("{\\rtf1\\ansi{\\fonttbl\\f0 Helvetica;}\\f0 \\uc0\\u1500 \\u1495 \\u1501 \\par second}"), "לחם\nsecond", "rtf with Hebrew");

// Requests
const form = (fields: [string, string | Blob][]) => {
  const f = new FormData();
  for (const [k, v] of fields) f.append(k, v);
  return new Request("http://x/share", { method: "POST", body: f });
};
let s = await readShare(form([["token", "nds-abc"], ["file", new Blob(["מחר בשמונה"], { type: "text/plain" })]]));
eq(s.token + "|" + s.text, "nds-abc|מחר בשמונה", "text file field");
s = await readShare(form([["token", "nds-abc"], ["file", "IMG_5890"]]));
eq(s.problem + "|" + s.text, "text-field|", "a picture sent through a Text field");
s = await readShare(form([["token", "t"], ["file", new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])], { type: "" })]]));
eq(s.image?.media_type, "image/png", "a picture without a type");
s = await readShare(new Request("http://x/share", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: "t", text: "שלום" }) }));
eq(s.text, "שלום", "json body");
