-- "תקוע?": how many times a reminder was put off (״אחר כך״, or its time moved later by
-- hand). From the third time the app offers to break it into small steps, and Claude
-- writes them into the reminder's list. Breaking it down starts the count over.
alter table nudnik.reminders
  add column if not exists postponed int not null default 0;

-- Their tokens get their own lines in Settings → Claude: breaking a task into steps,
-- and a question asked in the search ("מה יש לי מחר?", "מתי שילמתי ארנונה?").
alter table nudnik.ai_usage drop constraint if exists ai_usage_kind_check;
alter table nudnik.ai_usage add constraint ai_usage_kind_check
  check (kind in ('note', 'chat', 'command', 'organize', 'heads_up', 'progress', 'check', 'steps', 'ask'));

-- The search looks through everything ever written, done ones too.
create index if not exists reminders_user_done_idx on nudnik.reminders (user_id, done_at desc);
