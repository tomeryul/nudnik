-- The morning and evening messages, kept for the home screen. Each person's last
-- "☀️ בוקר טוב" and "🌙 סוגרים את היום", word for word as the notification said
-- them, so the app can show what was sent today in a little note, also when the
-- notification was missed or swiped away. One row per kind: the next one
-- replaces it.

create table if not exists nudnik.daily_messages (
  user_id text not null references nudnik.users(id) on delete cascade,
  kind text not null check (kind in ('summary', 'wrap')), -- summary: the morning, wrap: the evening
  title text not null check (char_length(title) <= 200),
  body text not null check (char_length(body) <= 2000),
  url text check (char_length(url) <= 200),                -- what tapping it opens, as in the notification
  sent_at timestamptz not null default now(),
  primary key (user_id, kind)
);

-- Like every nudnik table: only the edge function reads or writes it.
alter table nudnik.daily_messages enable row level security;
