-- The weekly summary on Fridays ("סיכום השבוע"): what was done this week, what keeps
-- being put off, and what is maybe not needed anymore. Made by rules in code (no Claude),
-- kept here word for word with the notes it is about, so the app shows it on home over
-- the weekend and opens it as a list to act on, also when the notification was missed.
-- Additive only: a new table and a new column.

create table if not exists nudnik.weekly_summaries (
  user_id text not null references nudnik.users(id) on delete cascade,
  week_of date not null,                                     -- the Friday it is for (the user's own date)
  title text not null check (char_length(title) <= 200),
  body text not null check (char_length(body) <= 2000),
  url text check (char_length(url) <= 200),                  -- what tapping it opens, as in the notification
  data jsonb not null default '{}'::jsonb,                   -- done count + names, the put-off notes, the ones to clear
  sent_at timestamptz not null default now(),
  primary key (user_id, week_of)
);

-- Like every nudnik table: only the edge function reads or writes it.
alter table nudnik.weekly_summaries enable row level security;

-- Once a week: the Friday it last went out, like summary_sent_on / wrap_sent_on.
alter table nudnik.users add column if not exists weekly_sent_on date;
