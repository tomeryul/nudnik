-- Progress updates: tapping a reminder's notification opens "מה התקדם?", and the
-- user says in their own words how it's going ("עשיתי חצי, נשאר הסיכום"). Claude
-- writes where it stands in one short line and picks when to remind next.
-- A reply to the reminder's Telegram message does the same.

alter table nudnik.reminders
  add column if not exists progress text check (char_length(progress) <= 200), -- where it stands, shown on the next notifications
  add column if not exists progress_at timestamptz,
  -- The last few updates, oldest first: [{at, said, status, next_at, done}]. Claude reads the latest ones.
  add column if not exists progress_log jsonb not null default '[]'::jsonb;

-- Its tokens get their own line in Settings → Claude.
alter table nudnik.ai_usage drop constraint if exists ai_usage_kind_check;
alter table nudnik.ai_usage add constraint ai_usage_kind_check
  check (kind in ('note', 'chat', 'command', 'organize', 'heads_up', 'progress', 'check'));
