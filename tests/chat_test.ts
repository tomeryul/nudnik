// Telling a pasted chat from a note, trimming it for the model, and reading WhatsApp's export zip.
import { zipSync } from "npm:fflate@0.8.2";
import { looksLikeChat, MAX_CHAT, noteForModel } from "../supabase/functions/nudnik/ai.ts";
import { chatFromZip, readShare, shareReply } from "../supabase/functions/nudnik/app.ts";
import { addDays } from "../supabase/functions/nudnik/time.ts";
const eq = (a: unknown, b: unknown, msg: string) => { if (String(a) !== String(b)) { console.error("✘", msg, a, "!==", b); Deno.exit(1); } console.log("✔", msg); };
const thu = {
  local: "2026-12-03T15:31", weekday: 4, tz: "Asia/Jerusalem",
  upcoming: Array.from({ length: 14 }, (_, i) => ({ date: addDays("2026-12-03", i + 1), weekday: (4 + i + 1) % 7 })),
};

// Notes stay notes
eq(looksLikeChat("לקנות חלב ולהתקשר לאמא מחר בשמונה"), false, "a one-line note");
eq(looksLikeChat("חלב\nביצים\nלחם\nגבינה\nעגבניות\nמלפפונים\nשמן"), false, "a short shopping list");
eq(looksLikeChat("משימות להיום:\nלהתקשר לבנק\nלשלם ארנונה\nלקנות מתנה\nלאסוף את הילדים\nלהזמין תור"), false, "a list under a heading");
eq(noteForModel("א".repeat(5000)).text.length, 4000, "a long note is read from its start");
eq(noteForModel("א".repeat(5000)).cut, true, "and says it was cut");

// Chats
const copied = [
  "הודעות מנועה", "היי", "📷 Sent a photo", "צריך להזמין את הכיסאות", "תגיד לי איזה צבע",
  "🎤 Voice message (0:12)", "Reacted ❤ to 🎤", "📷 זה היה מהמם", "💟 Sent a sticker", "מתי משלמים לספק?",
].join("\n");
eq(looksLikeChat(copied), true, "a copied chat with photo and voice lines");
const read = noteForModel(copied);
eq(read.chat, true, "is read as a chat");
eq(read.text.includes("Sent a photo") || read.text.includes("Voice message") || read.text.includes("Reacted"), false, "media lines are dropped");
eq(read.text.includes("📷 זה היה מהמם"), true, "a photo with a caption is kept");

const exported = Array.from({ length: 8 }, (_, i) => `[3.12.2026, 14:0${i}:12] נועה: הודעה ${i}`).join("\n") +
  "\n[3.12.2026, 14:09:00] נועה: ‎image omitted\n12/3/26, 14:10 - Noa: <Media omitted>";
eq(looksLikeChat(exported), true, "a WhatsApp export with dates");
const named = "אמא: מי מביא את הכיסאות לשישי?\nאני מביא\nאמא: ותקנה בדרך פרחים\nנעמה: אני אכין עוגה\nאבא: מישהו יבדוק את המזגן?\nנעמה: 😂";
eq(looksLikeChat(named), true, "a family chat with names and no dates");
eq(noteForModel(exported).text.split("\n").length, 8, "export media lines are dropped");

const long = Array.from({ length: 4000 }, (_, i) => `[3.12.2026, 14:00] נועה: הודעה מספר ${i}`).join("\n");
const tail = noteForModel(long);
eq(tail.cut, true, "a very long chat is cut");
eq(tail.text.length <= MAX_CHAT, true, "to the size the model reads");
eq(tail.text.endsWith("הודעה מספר 3999"), true, "keeping the latest messages");
eq(tail.text.startsWith("[3.12.2026"), true, "starting at a whole line");

// WhatsApp's "Export Chat" zip on iPhone
const enc = (t: string) => new TextEncoder().encode(t);
const zip = zipSync({ "_chat.txt": enc(exported), "00000012-PHOTO-2026-12-03.jpg": new Uint8Array([0xff, 0xd8, 0xff, 0xe0]) });
eq(chatFromZip(zip), exported, "the chat text comes out of the zip");
eq(chatFromZip(zipSync({ "a.jpg": new Uint8Array([1, 2, 3]) })), null, "a zip without a chat");
eq(chatFromZip(enc("PK\x03\x04 not really a zip")), null, "a broken zip");
const form = new FormData();
form.set("token", "nds-test");
form.set("file", new File([zip as BlobPart], "WhatsApp Chat - Noa.zip", { type: "application/zip" }));
const shared = await readShare(new Request("http://x/share", { method: "POST", body: form }));
eq(shared.text, exported, "a shared export zip is read as text");
eq(shared.problem, null, "with no problem");

// What the Shortcut shows after a chat
eq(shareReply([{ title: "א", due_local: null }, { title: "ב", due_local: null }], thu, { chat: true }).split("\n")[0],
  "✓ 2 משימות מהשיחה נשמרו בנודניק:", "several tasks from a chat");
eq(shareReply([{ title: "א", due_local: null }], thu, { chat: true, cut: true }).split("\n").at(-1),
  "השיחה ארוכה, אז נקרא רק החלק האחרון שלה.", "says when only the end of a chat was read");
eq(shareReply([{ title: "א", due_local: null }], thu, { chat: false, cut: true }).split("\n").at(-1),
  "הטקסט ארוך, אז נקרא רק החלק הראשון שלו.", "and when only the start of a long text was read");
