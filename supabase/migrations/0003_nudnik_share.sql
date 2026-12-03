-- Saving notes from iPhone Shortcuts (the share sheet and Siri).
-- A Shortcut can't hold the device key safely, so it signs each request with a
-- separate connection code that can be replaced or switched off from Settings.
-- Only the code's SHA-256 is stored; the code itself is shown once, when made.

create table if not exists nudnik.share_tokens (
  token_hash text primary key,
  user_id text not null references nudnik.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  last_used_at timestamptz
);
create index if not exists share_tokens_user_idx on nudnik.share_tokens (user_id);

-- Like every nudnik table: only the edge function reads or writes it.
alter table nudnik.share_tokens enable row level security;
