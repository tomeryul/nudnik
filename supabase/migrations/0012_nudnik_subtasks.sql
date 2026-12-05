-- A reminder can hold a list that is ticked off item by item ("רשימת אריזה", "קניות לשבת"):
-- [{ "id": "a1b2c3d4", "text": "4 זוגות גרביים", "done": false }, ...]. Ticking the last
-- open item closes the reminder. The next time of a repeating one starts with all unticked.
alter table nudnik.reminders add column if not exists subtasks jsonb not null default '[]'::jsonb;

do $$ begin
  alter table nudnik.reminders add constraint reminders_subtasks_array check (jsonb_typeof(subtasks) = 'array');
exception when duplicate_object then null;
end $$;
