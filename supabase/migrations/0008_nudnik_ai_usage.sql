-- How many Claude tokens נודניק uses. One row for each call to Claude, with what
-- it cost at list price at the time, so a later price change or the dearer card
-- for a very long prompt stays right. Settings → Claude shows today, this month
-- and everything, for the account and for the whole app.
-- Calls from before this migration were not counted.

create table if not exists nudnik.ai_usage (
  id bigint generated always as identity primary key,
  -- Null: a prompt test (/ai-check, no account), or an account deleted since.
  -- Its tokens were paid for, so they stay in the app's totals.
  user_id text references nudnik.users(id) on delete set null,
  at timestamptz not null default now(),
  kind text not null check (kind in ('note', 'chat', 'command', 'organize', 'heads_up', 'check')),
  model text not null,
  input_tokens int not null default 0,       -- the prompt, without cache reads and writes
  cache_read_tokens int not null default 0,
  cache_write_tokens int not null default 0,
  output_tokens int not null default 0,      -- the answer, thinking included
  cost_usd numeric(12, 8)                    -- null for a model without a known price
);
create index if not exists ai_usage_user_at_idx on nudnik.ai_usage (user_id, at);

-- Like every nudnik table: only the edge function reads or writes it.
alter table nudnik.ai_usage enable row level security;
