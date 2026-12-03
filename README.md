# נודניק

תזכורות שמסתדרות לבד ומציקות עד שמסיימים. כותבים או מקליטים, Claude מפצל למשימות,
מבין מתי, ממיין לקטגוריות, והאפליקציה שולחת התראות שוב ושוב עד שמסמנים "בוצע".

- **אפליקציית ווב (PWA)** בעיצוב iOS, בעברית ומימין לשמאל. מותקנת מספארי: כפתור השיתוף ← "הוספה למסך הבית".
  באייפון התראות עובדות רק כשהאפליקציה מותקנת כך (iOS 16.4 ומעלה).
- **שרת**: Supabase Edge Function אחת (`nudnik`) וסכימה נפרדת (`nudnik`) בתוך פרויקט Nestly,
  בלי לגעת בטבלאות של Nestly.
- **Claude Haiku 5.5** (`claude-haiku-5-5`): הפיכת טקסט לתזכורות, סידור כל הקטגוריות מחדש,
  וכתיבת 4 משפטי "נודניק" לכל תזכורת שמסלימים בהדרגה. מודל קטן וזול (בערך 0.1 סנט לפתק), ולכן ההוראות שלו ב-`ai.ts`
  מפורטות עם דוגמאות, והקוד עושה את החלקים העדינים: לוח שנה מוכן עם "מחר", "סוף השבוע" ו"השבוע הבא",
  כינויים קצרים (c1, r1) במקום מזהים ארוכים, ושעה שכבר עברה היום עוברת למחר.
- **הנודניק**: `pg_cron` קורא ל-`/tick` כל דקה. כשמגיע הזמן נשלחת התראה, ואז שוב כל 10 דקות (ניתן לשינוי לכל תזכורת)
  עד שמסמנים בוצע. בשעות השקט (ברירת מחדל 22:30–07:30) ההצקות החוזרות מחכות לבוקר, ובבוקר מגיע סיכום יומי.

## מבנה

```
web/                      האפליקציה (HTML/CSS/JS בלי build)
  app.js ui.js api.js     מסכים, רכיבים, לקוח API
  voice.js                הקלטה: זיהוי דיבור חי, ואם אין – הקלטה ותמלול בשרת
  sw.js push.js           Service worker, Web Push, תג על האייקון
  mock-api.js             מצב הדגמה מקומי (?demo)
  parse-heuristic.js      פענוח בסיסי בלי Claude (למצב הדגמה ולפיתוח)
supabase/
  migrations/             0001 סכימה, 0002 cron
  functions/nudnik/       Edge Function: app.ts (נתיבים), ai.ts (Claude), push.ts, time.ts, db.ts
dev/                      שרת פיתוח מקומי (Deno + Postgres)
tests/                    בדיקות זמן ובדיקת Web Push מקצה לקצה
tools/make-icons.mjs      יצירת האייקונים
```

## הגדרות בשרת (Supabase → Edge Functions → Secrets)

| משתנה | חובה | מה |
|---|---|---|
| `ANTHROPIC_API_KEY` | כן | מפתח ל-Claude (כבר קיים בפרויקט Nestly) |
| `OPENAI_API_KEY` או `GROQ_API_KEY` | לא | תמלול הקלטות כשזיהוי הדיבור של הדפדפן לא זמין (בעיקר באפליקציה המותקנת באייפון) |
| `CLAUDE_MODEL` | לא | ברירת מחדל `claude-haiku-5-5` |
| `CLAUDE_PARSE_EFFORT` / `CLAUDE_ORGANIZE_EFFORT` | לא | ברירות מחדל `medium` / `medium` |
| `NUDNIK_AI_DAILY_LIMIT` | לא | תקרת קריאות ל-Claude ביום, ברירת מחדל 300 |

## חשבון ומכשירים

אין הרשמה. המכשיר הראשון שפותח את האפליקציה יוצר את החשבון ומקבל "קוד אישי" (הגדרות ← המכשירים שלי).
מכשירים נוספים מתחברים עם הקוד הזה. מכשיר זר לא יכול לפתוח חשבון חדש (`signup_mode = first` בטבלת `nudnik.config`).

## פריסה

- **שרת**: להחיל את `supabase/migrations/*.sql` ולפרוס את `supabase/functions/nudnik` עם `verify_jwt = false`
  (הפונקציה מאמתת לבד לפי הכותרת `x-nudnik-key`).
- **אפליקציה**: כל אחסון סטטי ב-https. ב-GitHub Pages ה-workflow ב-`.github/workflows/pages.yml` מפרסם את `web/`.
  כתובת השרת מוגדרת ב-`web/config.js`.

## פיתוח מקומי

```sh
createdb nudnik_dev && psql nudnik_dev -f supabase/migrations/0001_nudnik_schema.sql
./dev/run.sh            # http://127.0.0.1:8787 ; בלי ANTHROPIC_API_KEY משתמש בפענוח הבסיסי
deno test -A tests/     # בדיקות
```

### בדיקת ההוראות של Claude מול המודל האמיתי

`POST /ai-check` (עם הכותרת `x-cron-secret`, אותו סוד של ה-cron) מריץ את הפענוח על פתק לדוגמה בלי חשבון:
`{"text": "...", "now_local": "2026-12-03T15:31", "effort": "low", "categories": [...]}`, או `{"mode": "organize", ...}`.
אפשר לשלוח גם `system` כדי לנסות נוסח חדש של ההוראות לפני שפורסים אותו.
