begin;

create schema if not exists relay_private;
revoke all on schema relay_private from public, anon, authenticated, service_role;

create table if not exists relay_private.writer (
  singleton boolean primary key default true check (singleton),
  owner uuid,
  expires_at timestamptz not null default '-infinity'
);
insert into relay_private.writer (singleton) values (true) on conflict do nothing;

create table if not exists relay_private.records (
  kind text not null check (kind in ('event','pending','history','session','pause')),
  ref text not null check (char_length(ref) between 1 and 140),
  ciphertext text not null check (char_length(ciphertext) between 1 and 2000000),
  expires_at timestamptz,
  primary key (kind, ref)
);
create index if not exists relay_records_expiry on relay_private.records(expires_at)
  where expires_at is not null;
revoke all on all tables in schema relay_private from public, anon, authenticated, service_role;

create or replace function public.felipe_relay_acquire(p_owner uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  acquired boolean;
begin
  if p_owner is null then raise exception 'missing lease owner'; end if;
  update relay_private.writer
  set owner = p_owner, expires_at = clock_timestamp() + interval '90 seconds'
  where singleton and (owner = p_owner or expires_at <= clock_timestamp())
  returning true into acquired;
  if not coalesce(acquired, false) then
    return jsonb_build_object('acquired', false);
  end if;
  return jsonb_build_object('acquired', true, 'records', coalesce((
    select jsonb_agg(jsonb_build_object('kind', kind, 'ref', ref, 'ciphertext', ciphertext))
    from relay_private.records
    where expires_at is null or expires_at > clock_timestamp()
  ), '[]'::jsonb));
end;
$$;

create or replace function public.felipe_relay_write(p_owner uuid, p_upserts jsonb, p_deletes jsonb)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_owner is null then raise exception 'missing lease owner'; end if;
  -- This row update is the fence. Renewal and the complete delta share one
  -- transaction, with the expiry checked against PostgreSQL's clock.
  update relay_private.writer
  set expires_at = clock_timestamp() + interval '90 seconds'
  where singleton and owner = p_owner and expires_at > clock_timestamp();
  if not found then return false; end if;

  delete from relay_private.records r
  using jsonb_to_recordset(p_deletes) as d(kind text, ref text)
  where r.kind = d.kind and r.ref = d.ref;

  insert into relay_private.records(kind, ref, ciphertext, expires_at)
  select d.kind, d.ref, d.ciphertext, d.expires_at
  from jsonb_to_recordset(p_upserts) as d(kind text, ref text, ciphertext text, expires_at timestamptz)
  where d.expires_at is null or d.expires_at > clock_timestamp()
  on conflict (kind, ref) do update
  set ciphertext = excluded.ciphertext, expires_at = excluded.expires_at;
  return true;
end;
$$;

create or replace function public.felipe_relay_release(p_owner uuid)
returns boolean
language sql
security definer
set search_path = ''
as $$
  with released as (
    update relay_private.writer
    set owner = null, expires_at = '-infinity'
    where singleton and owner = p_owner
    returning 1
  )
  select exists (select 1 from released);
$$;

create or replace function relay_private.prune()
returns void
language sql
set search_path = ''
as $$
  delete from relay_private.records
  where expires_at is not null and expires_at <= clock_timestamp();
$$;

revoke all on function relay_private.prune() from public, anon, authenticated, service_role;
revoke all on function public.felipe_relay_acquire(uuid) from public, anon, authenticated;
revoke all on function public.felipe_relay_write(uuid, jsonb, jsonb) from public, anon, authenticated;
revoke all on function public.felipe_relay_release(uuid) from public, anon, authenticated;
grant execute on function public.felipe_relay_acquire(uuid) to service_role;
grant execute on function public.felipe_relay_write(uuid, jsonb, jsonb) to service_role;
grant execute on function public.felipe_relay_release(uuid) to service_role;

commit;
