-- Runs on Supabase only (needs pg_cron + pg_net, both already enabled there).
-- Every minute: call the tick endpoint when a nag is due, and every 5 minutes
-- anyway so morning summaries go out on time. The URL and secret live in
-- nudnik.config. The job does nothing until tick_url holds your project's
-- function URL (replace the project ref below when deploying elsewhere).

insert into nudnik.config (key, value)
values ('tick_url', 'https://wvirgnuncvumryhuzhtd.supabase.co/functions/v1/nudnik/tick')
on conflict (key) do update set value = excluded.value;

select cron.unschedule('nudnik_tick')
where exists (select 1 from cron.job where jobname = 'nudnik_tick');

select cron.schedule(
  'nudnik_tick',
  '* * * * *',
  $job$
  select net.http_post(
    url := (select value from nudnik.config where key = 'tick_url'),
    headers := jsonb_build_object(
      'content-type', 'application/json',
      'x-cron-secret', (select value from nudnik.config where key = 'cron_secret')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 60000
  )
  where exists (select 1 from nudnik.config where key = 'tick_url' and value like 'https://%.supabase.co/%')
    and (
      exists (
        select 1 from nudnik.reminders
        where done_at is null and next_nag_at is not null and next_nag_at <= now()
      )
      or extract(minute from now())::int % 5 = 0
    );
  $job$
);
