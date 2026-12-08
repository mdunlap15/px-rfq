-- 30-day retention for the two log tables (operator 2026-12-08: "Keep 30 days").
-- Run in the Supabase SQL editor (ProphetX RFQs project), OFF-PEAK, one step at a time.
--
-- Why a copy-and-swap instead of DELETE: `declines` holds ~200M rows / 152 GB back to
-- 2026-04-16, nearly all older than 30 days. A DELETE of that size writes ~150 GB of WAL on
-- a Small-compute instance (the 2026-10-03 outage class) and frees no disk without a
-- VACUUM FULL, which locks the table for hours. Copying the few hundred thousand recent rows
-- into a fresh table and dropping the old one frees the space at once; the trader's inserts
-- are blocked only for the seconds of step 2's lock (they buffer and retry).
--
-- Not touched: parlay_orders (settlement, P&L, calibration, EV history all read it).
-- The declines_rollup / declines_leg_histogram RPCs are LANGUAGE sql and resolve the table
-- by name, so they follow the swap.

set statement_timeout = 0;

-- =====================================================================================
-- STEP 1: build the 30-day copies (no locks on the live tables; takes a minute or two)
-- =====================================================================================
create table public.declines_keep  (like public.declines  including all);
create table public.sgp_audit_keep (like public.sgp_audit including all);

insert into public.declines_keep overriding system value
  select * from public.declines where declined_at >= now() - interval '30 days';
insert into public.sgp_audit_keep
  select * from public.sgp_audit where seen_at >= now() - interval '30 days';

-- Row-level security and grants are NOT copied by LIKE: mirror them so the anon key can
-- read the new tables exactly as much (or as little) as the old ones.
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

select (select count(*) from public.declines_keep)  as declines_kept,
       (select count(*) from public.sgp_audit_keep) as sgp_audit_kept;

-- =====================================================================================
-- STEP 2: swap (seconds; catches rows written during step 1)
-- =====================================================================================
begin;
lock table public.declines, public.sgp_audit in share row exclusive mode;

insert into public.declines_keep overriding system value
  select * from public.declines
  where id > (select coalesce(max(id), 0) from public.declines_keep)
    and declined_at >= now() - interval '30 days';
-- keep new ids above every old id (identity / serial sequence of the copy starts at 1)
select setval(pg_get_serial_sequence('public.declines_keep', 'id'),
              (select max(id) from public.declines));

insert into public.sgp_audit_keep
  select * from public.sgp_audit
  where seen_at >= now() - interval '30 days'
  on conflict (parlay_id) do update set seen_at = excluded.seen_at;

alter table public.declines       rename to declines_old;
alter table public.declines_keep  rename to declines;
alter table public.sgp_audit      rename to sgp_audit_old;
alter table public.sgp_audit_keep rename to sgp_audit;
commit;

-- PostgREST caches the schema: make it see the swapped tables now.
notify pgrst, 'reload schema';

-- =====================================================================================
-- STEP 3: check the trader is writing to the new tables (wait ~1 min), then drop the old
-- =====================================================================================
select max(declined_at) from public.declines;   -- should be within the last minute
select max(seen_at)     from public.sgp_audit;  -- within the last few minutes on a busy slate

drop table public.declines_old;
drop table public.sgp_audit_old;

-- =====================================================================================
-- STEP 4: keep them at 30 days (pg_cron, daily 09:17 / 09:27 UTC = ~4:20am ET)
-- =====================================================================================
create extension if not exists pg_cron;
select cron.schedule('prune-declines-30d', '17 9 * * *',
  $$delete from public.declines where declined_at < now() - interval '30 days'$$);
select cron.schedule('prune-sgp-audit-30d', '27 9 * * *',
  $$delete from public.sgp_audit where seen_at < now() - interval '30 days'$$);
-- verify: select jobname, schedule, command from cron.job;
-- size:   select pg_size_pretty(pg_total_relation_size('public.declines')),
--                pg_size_pretty(pg_total_relation_size('public.sgp_audit'));
