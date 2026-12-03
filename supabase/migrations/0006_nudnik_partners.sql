-- נודניק לשניים: two accounts linked as partners. Either one can hand a reminder
-- to the other, who then gets its notifications and nags, or mark it for both of
-- them. Each account stays separate: only reminders handed over or marked for
-- both show up on the other phone. Whoever didn't close it hears when it's done.

-- The name the partner sees ("מתומר", "בוצע על ידי דקל").
alter table nudnik.users add column if not exists name text check (char_length(name) between 1 and 30);
alter table nudnik.users add column if not exists partner_id text references nudnik.users(id) on delete set null;
alter table nudnik.users add column if not exists partner_since timestamptz;
create unique index if not exists users_partner_idx on nudnik.users (partner_id) where partner_id is not null;

-- Who does a reminder: assignee_id null means its owner (user_id), otherwise the
-- owner's partner. together = true: the two of them, both are nagged and either one
-- closes it (assignee_id then holds the partner). done_by: who marked it done.
alter table nudnik.reminders add column if not exists assignee_id text references nudnik.users(id) on delete set null;
alter table nudnik.reminders add column if not exists together boolean not null default false;
alter table nudnik.reminders add column if not exists done_by text references nudnik.users(id) on delete set null;
create index if not exists reminders_assignee_idx on nudnik.reminders (assignee_id) where assignee_id is not null;

-- An invitation to become someone's partner: an 8-character code, shown once, good
-- for a week and for one use. Only its SHA-256 is stored.
create table if not exists nudnik.invites (
  code_hash text primary key,
  user_id text not null references nudnik.users(id) on delete cascade,
  name text check (char_length(name) between 1 and 30), -- what the inviter calls the partner
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '7 days'
);
create index if not exists invites_user_idx on nudnik.invites (user_id);

-- Like every nudnik table: only the edge function reads or writes it.
alter table nudnik.invites enable row level security;
