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

// ---- which reminders get one, by fixed rules (no Claude since Dec 5 2026)
const { planHeadsUps } = await import("../supabase/functions/nudnik/headsup.ts");
const NOW = "2026-12-03T10:00";
const due = "2026-12-13T10:00"; // ten days ahead: every lead up to a week fits
const plan = (title: string, extra: Record<string, unknown> = {}, others: { title: string }[] = []) => {
  const [d] = planHeadsUps([{ id: "x", title, notes: null, due_local: due, ...extra }], NOW, others);
  return d.lead ? `${d.lead} ${d.note}` : "-";
};
const lead = (title: string, extra: Record<string, unknown> = {}, others: { title: string }[] = []) => plan(title, extra, others).split(" ")[0];
eq(lead("טיסה לאתונה"), "1e", "a flight: the evening before");
eq(plan("טיסה לאתונה").includes("דרכון"), true, "…with the passport");
eq(lead("תור לרופא עור"), "1e", "a doctor: the evening before");
eq(plan("בדיקת דם בקופת חולים").includes("הפניה"), true, "…with the referral");
eq(lead("לשלם לאולם"), "2", "a payment: two days before");
eq(lead("להעביר 300 ₪ לאחי על המתנה"), "2", "a transfer of money");
eq(lead("להעביר את הספה לסלון"), "-", "moving a sofa is not a payment");
eq(lead("יום הולדת לנועה"), "3", "a birthday: a gift three days before");
eq(lead("החתונה של דני ומיכל"), "3", "a wedding");
eq(lead("מבחן בסטטיסטיקה"), "3", "an exam");
eq(lead("להגיש דוח שנתי"), "2", "a form to hand in");
eq(lead("לחדש דרכון"), "7", "a passport renewal: two weeks wanted, a week is what fits");
eq(lead("הטכנאי של הוט מגיע"), "1e", "a technician: someone at home");
eq(lead("אורחים לארוחת שישי"), "1", "guests: a day to plan and shop");
eq(lead("להתקשר לאמא"), "-", "a call: nothing");
eq(lead("להוציא את הזבל"), "-", "a chore: nothing");
eq(lead("לקנות חלב"), "-", "shopping: nothing");
eq(lead("לקנות מתנה ליום הולדת של נועה"), "-", "the reminder is itself the getting ready");
eq(lead("לקבוע תור לרופא שיניים"), "-", "booking the appointment is not the appointment");
eq(lead("להזמין טיסה לרומא"), "-", "booking a flight neither");
eq(lead("יום הולדת לנועה", {}, [{ title: "לקנות מתנה לנועה" }]), "-", "another reminder already buys the gift");
eq(lead("יום הולדת לנועה", {}, [{ title: "לקנות מתנה לדני" }]), "3", "…but not someone else's gift");
eq(lead("טיסה לאתונה", {}, [{ title: "לארוז לטיסה" }]), "-", "packing is already a reminder");
eq(lead("לשלם ארנונה", { repeat: { freq: "monthly" } }), "-", "a monthly bill is routine");
eq(lead("יום הולדת לסבתא", { repeat: { freq: "yearly" } }), "3", "a yearly birthday still gets its gift reminder");
const [late] = planHeadsUps([{ id: "y", title: "טיסה לאתונה", notes: null, due_local: "2026-12-04T06:00" }], "2026-12-03T21:00");
eq(late.lead, null, "too late for the evening before: none");
