-- Repeating reminders, reminders by place, and the evening wrap-up.

-- The rule of a repeating reminder (see repeat.ts), or null for a one-off.
-- When one is marked done the next one is created; series_next points to it, so
-- an undo can take it back.
alter table nudnik.reminders add column if not exists repeat jsonb;
alter table nudnik.reminders add column if not exists series_next uuid;

-- A reminder that waits for a place instead of a time. An iPhone Shortcuts
-- automation (arrive at / leave a place, connect to CarPlay) calls the function,
-- and the waiting reminders fire then.
alter table nudnik.reminders add column if not exists place text;
alter table nudnik.reminders add column if not exists place_fired_at timestamptz;
do $$ begin
  alter table nudnik.reminders add constraint reminders_place_check
    check (place is null or place in ('arrive:home', 'leave:home', 'arrive:work', 'leave:work', 'car'));
exception when duplicate_object then null;
end $$;
create index if not exists reminders_place_idx on nudnik.reminders (user_id, place)
  where done_at is null and place is not null;

-- The last automation that reached the function, shown in Settings to check the setup.
alter table nudnik.users add column if not exists last_place_event jsonb;
-- The evening wrap-up goes out once a day.
alter table nudnik.users add column if not exists wrap_sent_on date;
