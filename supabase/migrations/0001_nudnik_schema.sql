-- נודניק: AI reminders that nag until done.
-- Everything lives in its own schema so it can share a Supabase project
-- with another app without touching that app's tables.

create schema if not exists nudnik;

-- Only the edge function (which connects as the database owner) may read or
-- write here. Nothing is exposed through the Data API.
revoke all on schema nudnik from public;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on schema nudnik from anon, authenticated';
  end if;
end $$;

create table if not exists nudnik.config (
  key text primary key,
  value text not null,
  updated_at timestamptz not null default now()
);

create table if not exists nudnik.users (
  id text primary key,                         -- sha256 of the device key
  tz text not null default 'Asia/Jerusalem',
  settings jsonb not null default '{}'::jsonb,
  summary_sent_on date,
  ai_day date,
  ai_calls int not null default 0,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);

create table if not exists nudnik.categories (
  id uuid primary key default gen_random_uuid(),
  user_id text not null references nudnik.users(id) on delete cascade,
  name text not null check (char_length(name) between 1 and 40),
  emoji text,
  color text not null default 'blue',
  sort int not null default 0,
  created_at timestamptz not null default now()
);
create index if not exists categories_user_idx on nudnik.categories (user_id);

create table if not exists nudnik.reminders (
  id uuid primary key default gen_random_uuid(),
  user_id text not null references nudnik.users(id) on delete cascade,
  category_id uuid references nudnik.categories(id) on delete set null,
  title text not null check (char_length(title) between 1 and 300),
  notes text,
  due_at timestamptz,
  priority text not null default 'normal' check (priority in ('low', 'normal', 'high')),
  nag_every_min int not null default 10 check (nag_every_min between 0 and 1440),
  nag_lines text[] not null default '{}',
  next_nag_at timestamptz,
  nag_count int not null default 0,
  last_nagged_at timestamptz,
  done_at timestamptz,
  source text not null default 'text',
  raw_text text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists reminders_user_idx on nudnik.reminders (user_id);
create index if not exists reminders_category_idx on nudnik.reminders (category_id);
create index if not exists reminders_due_nag_idx on nudnik.reminders (next_nag_at)
  where done_at is null and next_nag_at is not null;

create table if not exists nudnik.push_subscriptions (
  endpoint text primary key,
  user_id text not null references nudnik.users(id) on delete cascade,
  p256dh text not null,
  auth text not null,
  ua text,
  created_at timestamptz not null default now(),
  last_ok_at timestamptz,
  fail_count int not null default 0
);
create index if not exists push_subscriptions_user_idx on nudnik.push_subscriptions (user_id);

alter table nudnik.config enable row level security;
alter table nudnik.users enable row level security;
alter table nudnik.categories enable row level security;
alter table nudnik.reminders enable row level security;
alter table nudnik.push_subscriptions enable row level security;

-- Shared secret that the minute-by-minute cron job sends to the tick endpoint.
-- gen_random_uuid() draws from the server's strong random source.
insert into nudnik.config (key, value)
values ('cron_secret', replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''))
on conflict (key) do nothing;

-- 'first' = only the first device may create an account; others join with its key.
insert into nudnik.config (key, value) values ('signup_mode', 'first')
on conflict (key) do nothing;
