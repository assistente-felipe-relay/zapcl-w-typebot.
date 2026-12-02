begin;

alter table relay_private.records
  drop constraint if exists records_kind_check;
alter table relay_private.records
  add constraint records_kind_check
  check (kind in ('event','pending','history','session','pause','contact'));

-- These tables have no direct-access policies. Only the existing, narrowly
-- granted SECURITY DEFINER RPCs and the database-owner cleanup job use them.
alter table relay_private.writer enable row level security;
alter table relay_private.records enable row level security;
revoke all on schema relay_private from public, anon, authenticated, service_role;
revoke all on all tables in schema relay_private from public, anon, authenticated, service_role;

commit;
