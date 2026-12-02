begin;

-- Keep the lease longer than the longest single fenced provider call.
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
  set owner = p_owner, expires_at = clock_timestamp() + interval '45 seconds'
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
  set expires_at = clock_timestamp() + interval '45 seconds'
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

commit;
