-- Telegram is gone (Dec 5 2026). CallMeBot's free calls kept failing ("FLOOD":
-- Telegram limits its shared calling account), and tomer asked to remove the whole
-- Telegram option: the escalation bot and its webhook, notes sent to the bot,
-- progress replies there, and the calls. Push notifications and nags stay.
--
-- Apply after the function that no longer uses any of this is deployed: the older
-- one reads these tables and columns on every tick.

-- 1. Telegram stops sending updates here: the bot's webhook is deleted, and its open
--    reminder messages lose their buttons (a tap would reach nothing now). Through
--    pg_net where there is one (Supabase), so the token never leaves the database.
do $$
declare
  tok text := (select value from nudnik.config where key = 'telegram_token');
  m record;
begin
  if tok is null or not exists (select 1 from pg_extension where extname = 'pg_net') then
    return;
  end if;
  for m in select chat_id, message_id from nudnik.telegram_messages loop
    execute 'select net.http_post(url := $1, body := $2)'
      using 'https://api.telegram.org/bot' || tok || '/editMessageReplyMarkup',
            jsonb_build_object('chat_id', m.chat_id, 'message_id', m.message_id);
  end loop;
  execute 'select net.http_post(url := $1, body := $2)'
    using 'https://api.telegram.org/bot' || tok || '/deleteWebhook',
          jsonb_build_object('drop_pending_updates', true);
end $$;

-- 2. What only Telegram and the calls used.
drop table if exists nudnik.telegram_messages;
drop table if exists nudnik.telegram_link_codes;
drop table if exists nudnik.telegram_links;
delete from nudnik.config where key in ('telegram_token', 'telegram_bot', 'telegram_secret', 'telegram_owner');

alter table nudnik.reminders
  drop column if exists ignored_nags, -- counted nags without a tap, for when to escalate
  drop column if exists escalated_at,
  drop column if exists called_at;

alter table nudnik.users
  drop column if exists call_day,
  drop column if exists call_count,
  drop column if exists last_call_at,
  drop column if exists test_call_day,
  drop column if exists test_call_count;

-- The Settings section "כשמתעלמים" (Telegram, which notes, the call).
update nudnik.users set settings = settings - 'escalate' where settings ? 'escalate';
