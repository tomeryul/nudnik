-- Notes that come in by themselves: from a calendar and from Gmail (Dec 13 2026, free).
--   calendar: the secret iCal link of a Google calendar (or any iCal link). The function
--             reads it every 10 minutes; each event of the next two weeks is a note.
--   mail:     an Apps Script in the user's own Google account posts the mail they star
--             or label "נודניק", signed with a code made in Settings (only its hash kept).

create table if not exists nudnik.intake_sources (
  user_id text not null references nudnik.users(id) on delete cascade,
  kind text not null check (kind in ('calendar', 'mail')),
  url text,                                  -- calendar: the link (a secret: it reads the whole calendar)
  token_hash text unique,                    -- mail: sha256 of the script's code
  settings jsonb not null default '{}'::jsonb, -- calendar: { lead } minutes before; mail: { which }
  name text,                                 -- calendar: its name in the feed
  status text,                               -- null (never yet), 'ok', or what went wrong
  last_sync_at timestamptz,                  -- calendar: last read; mail: the script's last call
  last_ok_at timestamptz,
  next_sync_at timestamptz,
  created_at timestamptz not null default now(),
  primary key (user_id, kind)
);

-- Every event time and email that became a note, so none comes in twice, and a moved
-- or cancelled event updates its note. What was written to the note is kept, to tell
-- the user's own changes apart (those are left alone).
create table if not exists nudnik.intake_items (
  user_id text not null references nudnik.users(id) on delete cascade,
  kind text not null check (kind in ('calendar', 'mail')),
  ext_id text not null,                      -- calendar: uid|time of a repeating one; mail: Gmail's message id
  reminder_id uuid references nudnik.reminders(id) on delete set null, -- null: the user deleted the note
  starts_at timestamptz,
  ends_at timestamptz,
  all_day boolean not null default false,
  lead_min int,
  title text,
  notes text,
  due_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (user_id, kind, ext_id)
);
create index if not exists intake_items_reminder_idx on nudnik.intake_items (reminder_id);

-- Where the note came from, to open it there (the email in Gmail).
alter table nudnik.reminders add column if not exists source_link text check (char_length(source_link) <= 500);

-- Like every nudnik table: only the edge function reads or writes them.
alter table nudnik.intake_sources enable row level security;
alter table nudnik.intake_items enable row level security;

-- Every 5 minutes, read the calendars that are due (Supabase only: pg_cron + pg_net).
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') and exists (select 1 from pg_extension where extname = 'pg_net') then
    perform cron.unschedule('nudnik_intake') where exists (select 1 from cron.job where jobname = 'nudnik_intake');
    perform cron.schedule(
      'nudnik_intake',
      '*/5 * * * *',
      $job$
      select net.http_post(
        url := replace((select value from nudnik.config where key = 'tick_url'), '/tick', '/intake/sync'),
        headers := jsonb_build_object(
          'content-type', 'application/json',
          'x-cron-secret', (select value from nudnik.config where key = 'cron_secret')
        ),
        body := '{}'::jsonb,
        timeout_milliseconds := 60000
      )
      where exists (select 1 from nudnik.config where key = 'tick_url' and value like 'https://%.supabase.co/%/tick')
        and exists (
          select 1 from nudnik.intake_sources
          where kind = 'calendar' and url is not null and (next_sync_at is null or next_sync_at <= now())
        );
      $job$
    );
  end if;
end $$;
