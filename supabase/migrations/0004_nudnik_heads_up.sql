-- Early heads-ups ("תזכורת מוקדמת"): once a day Claude looks at the next two
-- weeks and gives tasks that need getting ready (a payment, a delivery, an
-- event, an appointment) one extra notification a day or more before.
--
-- heads_up_state:
--   null   not looked at yet (new, or its time changed)
--   'none' looked at, nothing to get ready
--   'set'  will go out at heads_up_at
--   'sent' went out
--   'off'  the user removed it; the daily check leaves this reminder alone
-- heads_up_lead: how early, so it moves with the reminder's time:
--   '1e' the evening before at 20:00, or '1','2','3','7','14' days before at 09:00.

alter table nudnik.reminders
  add column if not exists heads_up_at timestamptz,
  add column if not exists heads_up_lead text check (heads_up_lead in ('1e', '1', '2', '3', '7', '14')),
  add column if not exists heads_up_note text check (char_length(heads_up_note) <= 200),
  add column if not exists heads_up_state text check (heads_up_state in ('none', 'set', 'sent', 'off'));

create index if not exists reminders_heads_up_idx on nudnik.reminders (heads_up_at)
  where done_at is null and heads_up_state = 'set';

-- The local date the daily check last ran for this user.
alter table nudnik.users add column if not exists heads_up_on date;

-- Accounts that exist now get their first check tomorrow morning, not the moment this ships.
update nudnik.users set heads_up_on = (now() at time zone tz)::date where heads_up_on is null;
