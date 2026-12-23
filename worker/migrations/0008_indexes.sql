-- What the cron looks for every 5 minutes, so it reads the few rows that are waiting and not the whole
-- table: D1's free plan counts every row read.
create index messages_undispatched on messages (created_at) where dispatched_at is null;
create index messages_untriaged on messages (created_at) where triaged_at is null;
create index tickets_running on tickets (running_at) where state = 'running';
-- The replies under a report.
create index messages_thread on messages (channel, thread_ts);
