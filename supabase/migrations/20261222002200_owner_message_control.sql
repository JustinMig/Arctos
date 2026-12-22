-- Install only after verifying the single confirmed Arctos owner.
-- Capture a fixed identity once. Role changes cannot transfer authority.
create schema message_control;
revoke all on schema message_control from public, anon, authenticated, service_role;
create table message_control.authority (
  singleton boolean primary key default true check (singleton),
  owner_id uuid not null,
  login_hash bytea not null
);
create table message_control.history (
  revision bigint generated always as identity primary key,
  paused boolean not null,
  changed_at timestamptz not null default clock_timestamp(),
  changed_by uuid
);
alter table message_control.authority enable row level security;
alter table message_control.history enable row level security;
revoke all on all tables in schema message_control from public,anon,authenticated,service_role;
revoke all on all sequences in schema message_control from public,anon,authenticated,service_role;
do $capture$
begin
  if (select count(*) from public.profiles where role='owner' and active)<>1 then
    raise exception 'Verify the owner';
  end if;
  insert into message_control.authority(owner_id,login_hash)
  select p.id, sha256(convert_to(lower(trim(u.email)), 'UTF8'))
  from public.profiles p join auth.users u on u.id=p.id
  where p.active and p.role='owner' and u.email_confirmed_at is not null
    and not u.is_anonymous and u.deleted_at is null and coalesce(u.banned_until, '-infinity')<now();
  if not found then raise exception 'Owner unavailable'; end if;
  insert into message_control.history(paused) values (false);
end $capture$;

create function message_control.current_gate() returns jsonb
language sql stable security definer set search_path='' as $$
  select jsonb_build_object('paused',paused,'revision',revision::text)
  from message_control.history order by revision desc limit 1
$$;
create function message_control.owner_action(action_name text, expected text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare state jsonb;
begin
  if action_name is null or action_name not in ('read','pause','resume') or
    not exists (
      select 1 from message_control.authority a
      join public.profiles p on p.id=a.owner_id and p.role='owner' and p.active
      join auth.users u on u.id=p.id and u.email_confirmed_at is not null
        and not u.is_anonymous and u.deleted_at is null and coalesce(u.banned_until, '-infinity')<now()
        and a.login_hash=sha256(convert_to(lower(trim(u.email)), 'UTF8'))
      join auth.sessions s on s.user_id=u.id and s.id::text=auth.jwt()->>'session_id'
        and coalesce(s.not_after,'infinity')>clock_timestamp()
      where a.owner_id=auth.uid() and auth.jwt()->>'role'='authenticated'
        and a.login_hash=sha256(convert_to(lower(trim(auth.jwt()->>'email')), 'UTF8'))
    ) then raise exception 'Owner session required' using errcode='42501';
  end if;
  if action_name='read' then return message_control.current_gate(); end if;
  perform 1 from message_control.authority where singleton for update;
  state:=message_control.current_gate();
  if expected is null or expected is distinct from state->>'revision'
     or (state->>'paused')::boolean=(action_name='pause') then
    raise exception 'Refresh the control' using errcode='40001';
  end if;
  insert into message_control.history(paused,changed_by) values(action_name='pause',auth.uid());
  return message_control.current_gate();
end $$;

create function public.crm_message_gate() returns jsonb
language sql stable security invoker set search_path='' as $$
  select message_control.current_gate()
$$;
create function public.crm_emergency_control(p_action text, p_revision text) returns jsonb
language sql volatile security invoker set search_path='' as $$
  select message_control.owner_action(p_action,p_revision)
$$;
revoke all on function message_control.current_gate(),message_control.owner_action(text,text),
  public.crm_message_gate(),public.crm_emergency_control(text,text)
  from public,anon,authenticated,service_role;
grant usage on schema message_control to authenticated,service_role;
grant execute on function public.crm_message_gate(),message_control.current_gate() to service_role;
grant execute on function public.crm_emergency_control(text,text),message_control.owner_action(text,text)
  to authenticated;
