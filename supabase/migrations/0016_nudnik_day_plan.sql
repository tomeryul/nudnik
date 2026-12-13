-- "סידור בוקר": each morning, at the morning message's hour, whatever was left undone on an
-- earlier day moves by itself to a sensible time today, and a note or two with no date gets
-- a time when the day has room. Fixed rules in code (dayplan.ts), no Claude.
-- One row per person per day: it says the plan ran (so it runs once a day), and keeps what
-- moved, from when to when and the notifications' state before it, for the note on home
-- and its "ביטול".

create table if not exists nudnik.day_plans (
  user_id text not null references nudnik.users(id) on delete cascade,
  day date not null,                          -- the person's own date
  moves jsonb not null default '[]'::jsonb,   -- [{ id, title, kind: left|series|undated, from, to, was: {...} }]
  created_at timestamptz not null default now(),
  undone_at timestamptz,                      -- "ביטול": everything went back
  primary key (user_id, day)
);

-- Like every nudnik table: only the edge function reads or writes it.
alter table nudnik.day_plans enable row level security;
