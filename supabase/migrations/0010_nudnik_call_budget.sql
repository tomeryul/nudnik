-- Calls that keep coming: a reminder that is still ignored rings again every
-- settings.escalate.call.every minutes (reminders.called_at now holds the last
-- call, not the only one), within the daily cap.
--
-- Only calls that went out count toward the cap, and the cap follows the
-- person's own day. Test calls have their own small budget, so pressing
-- "שיחת ניסיון" can't use up the day's real calls. Two calls to the same person
-- are kept apart: CallMeBot (free, shared) refuses calls that come too close.

alter table nudnik.users
  add column if not exists last_call_at timestamptz,             -- the last call to this person, real or test
  add column if not exists test_call_day date,
  add column if not exists test_call_count int not null default 0;

comment on column nudnik.reminders.called_at is 'the last call for this round of ignoring (null: none yet)';
