-- 30-day retention for the two log tables (operator 2026-12-08: "Keep 30 days").
-- Supabase SQL editor, ProphetX RFQs project. Run each PART on its own (select the part's
-- text, then Run). Every part finishes in seconds: the big copy runs INSIDE the database
-- via pg_cron, because the editor gives up on any request longer than a couple of minutes
-- (30 days of declines is ~36M rows / ~30 GB at ~50K rows/hour).
--
-- Why copy-and-swap instead of DELETE: declines holds ~200M rows / 152 GB back to
-- 2026-04-16. A DELETE that size writes ~150 GB of WAL and frees no disk without a
-- VACUUM FULL (hours of table lock). Dropping the old table after the swap frees it at once.
--
-- Not touched: parlay_orders (settlement, P&L, calibration, EV history).
-- declines_rollup / declines_leg_histogram are LANGUAGE sql and resolve the table by name,
-- so they follow the swap.

-- =====================================================================================
-- PART 1 (seconds): empty copies + a resumable copier scheduled every minute
-- =====================================================================================
-- Safety: both must return NULL (no half-finished swap from an earlier attempt).
select to_regclass('public.declines_old') as declines_old, to_regclass('public.sgp_audit_old') as sgp_audit_old;

drop table if exists public.declines_keep;            -- leftovers of an earlier attempt (copies only)
drop table if exists public.sgp_audit_keep;
drop table if exists public.retention_copy_progress;

create table public.declines_keep  (like public.declines  including all);
create table public.sgp_audit_keep (like public.sgp_audit including all);

-- LIKE does not copy row-level security or grants: mirror them.
do $$
declare t text;
begin
  foreach t in array array['declines','sgp_audit'] loop
    if (select relrowsecurity from pg_class where oid = ('public.'||t)::regclass) then
      execute format('alter table public.%I enable row level security', t||'_keep');
    end if;
  end loop;
end $$;
grant all on public.declines_keep, public.sgp_audit_keep to service_role;

create table public.retention_copy_progress (
  tbl text primary key,
  next_from timestamptz not null,
  stop_at timestamptz not null,
  rows_copied bigint not null default 0,
  done boolean not null default false,
  updated_at timestamptz
);
insert into public.retention_copy_progress (tbl, next_from, stop_at) values
  ('declines',  now() - interval '30 days', now()),
  ('sgp_audit', now() - interval '30 days', now());

-- Copies the next 12 hours of each table per call (~600K declines rows, well under a minute).
create or replace function public.retention_copy_chunk() returns void
language plpgsql as $$
declare p record; nxt timestamptz; n bigint;
begin
  perform set_config('statement_timeout', '0', true);
  for p in select * from public.retention_copy_progress where not done order by tbl loop
    nxt := least(p.next_from + interval '12 hours', p.stop_at);
    if p.tbl = 'declines' then
      insert into public.declines_keep overriding system value
        select * from public.declines where declined_at >= p.next_from and declined_at < nxt;
    else
      insert into public.sgp_audit_keep
        select * from public.sgp_audit where seen_at >= p.next_from and seen_at < nxt
        on conflict (parlay_id) do nothing;
    end if;
    get diagnostics n = row_count;
    update public.retention_copy_progress
       set next_from = nxt, rows_copied = rows_copied + n, done = (nxt >= stop_at), updated_at = now()
     where tbl = p.tbl;
  end loop;
end $$;

create extension if not exists pg_cron;
select cron.schedule('retention-copy', '* * * * *', 'select public.retention_copy_chunk()');

-- =====================================================================================
-- CHECK (any time): progress. ~60 one-minute runs; both rows show done = true when finished.
-- =====================================================================================
select tbl, next_from, stop_at, rows_copied, done, updated_at from public.retention_copy_progress;
-- errors, if any:
-- select status, return_message, start_time from cron.job_run_details
--  where jobid = (select jobid from cron.job where jobname = 'retention-copy')
--  order by start_time desc limit 5;

-- =====================================================================================
-- PART 2 (seconds, only when both rows are done): stop the copier, catch up, swap
-- =====================================================================================
select cron.unschedule('retention-copy');

begin;
set local statement_timeout = 0;
lock table public.declines, public.sgp_audit in share row exclusive mode;

-- rows written since PART 1 started
insert into public.declines_keep overriding system value
  select * from public.declines
  where declined_at >= (select stop_at from public.retention_copy_progress where tbl = 'declines');
insert into public.sgp_audit_keep
  select * from public.sgp_audit
  where seen_at >= (select stop_at from public.retention_copy_progress where tbl = 'sgp_audit')
  on conflict (parlay_id) do update set seen_at = excluded.seen_at;

-- new ids continue above every old id (the copy's identity/serial sequence starts at 1)
select setval(pg_get_serial_sequence('public.declines_keep', 'id'),
              (select max(id) from public.declines));

alter table public.declines       rename to declines_old;
alter table public.declines_keep  rename to declines;
alter table public.sgp_audit      rename to sgp_audit_old;
alter table public.sgp_audit_keep rename to sgp_audit;
commit;

notify pgrst, 'reload schema';

-- =====================================================================================
-- PART 3 (wait ~1 minute): the trader is writing to the new tables -> drop the old ones
-- =====================================================================================
select max(declined_at) from public.declines;   -- within the last minute
select max(seen_at)     from public.sgp_audit;  -- within the last few minutes

-- LIKE copies id's DEFAULT nextval(<old sequence>), and that sequence is OWNED BY the old
-- table (setval in PART 2 returned NULL on 2026-12-08 for this reason): move ownership first,
-- or DROP fails on the dependency.
do $$
declare s text := pg_get_serial_sequence('public.declines_old', 'id');
begin
  if s is not null then
    execute format('alter sequence %s owned by public.declines.id', s);
  end if;
end $$;
select pg_get_serial_sequence('public.declines', 'id') as declines_id_seq;  -- must not be NULL

drop table public.declines_old;
drop table public.sgp_audit_old;
drop function public.retention_copy_chunk();
drop table public.retention_copy_progress;

-- =====================================================================================
-- PART 4 (seconds): keep them at 30 days, daily ~4:20am ET
-- =====================================================================================
select cron.schedule('prune-declines-30d', '17 9 * * *',
  $$delete from public.declines where declined_at < now() - interval '30 days'$$);
select cron.schedule('prune-sgp-audit-30d', '27 9 * * *',
  $$delete from public.sgp_audit where seen_at < now() - interval '30 days'$$);
-- verify: select jobname, schedule from cron.job;
-- size:   select pg_size_pretty(pg_total_relation_size('public.declines')) as declines,
--                pg_size_pretty(pg_total_relation_size('public.sgp_audit')) as sgp_audit;
