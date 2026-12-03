-- Escalation: a reminder that keeps being ignored also goes to Telegram, where
-- the message has "✓ בוצע" and snooze buttons (web push on iPhone shows none),
-- and at last a Telegram call (CallMeBot) that reads the reminder aloud.
-- The bot is the owner's own (made with @BotFather); its token and the webhook
-- secret live in nudnik.config, like the VAPID keys.

alter table nudnik.reminders
  add column if not exists ignored_nags int not null default 0, -- notifications since the last tap (done, snooze, new time)
  add column if not exists escalated_at timestamptz,             -- first time it went to Telegram
  add column if not exists tg_chat_id bigint,                    -- its live Telegram message, to replace or close
  add column if not exists tg_message_id bigint,
  add column if not exists called_at timestamptz;               -- the call for this round of ignoring

-- A daily cap on calls, so a bug or a pile of reminders can't ring all day.
alter table nudnik.users
  add column if not exists call_day date,
  add column if not exists call_count int not null default 0;

-- The Telegram chat that gets a user's escalations (one per user, one user per chat).
create table if not exists nudnik.telegram_links (
  user_id text primary key references nudnik.users(id) on delete cascade,
  chat_id bigint not null unique,
  name text,
  username text, -- the Telegram @username, offered as who the call step rings
  app_url text,
  linked_at timestamptz not null default now()
);

-- One-time codes for t.me/<bot>?start=<code>. Only the SHA-256 is kept.
create table if not exists nudnik.telegram_link_codes (
  code_hash text primary key,
  user_id text not null references nudnik.users(id) on delete cascade,
  app_url text,
  expires_at timestamptz not null
);
create index if not exists telegram_link_codes_user_idx on nudnik.telegram_link_codes (user_id);

-- Like every nudnik table: only the edge function reads or writes them.
alter table nudnik.telegram_links enable row level security;
alter table nudnik.telegram_link_codes enable row level security;
