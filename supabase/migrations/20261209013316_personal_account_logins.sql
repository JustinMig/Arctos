-- Personal logins are separate from carrier credentials and all CRM/client exports.
-- Only metadata is listed. Username, password and notes are encrypted together and
-- decrypted only after an authenticated owner requests a single saved account.
create schema if not exists personal_login_vault;
revoke all on schema personal_login_vault from public, anon, authenticated, service_role;
grant usage on schema personal_login_vault to authenticated;

create table personal_login_vault.crypto_key (
  singleton boolean primary key default true check (singleton),
  secret text not null
);
alter table personal_login_vault.crypto_key enable row level security;
revoke all on table personal_login_vault.crypto_key from public, anon, authenticated, service_role;
insert into personal_login_vault.crypto_key (singleton, secret)
values (true, pg_catalog.encode(extensions.gen_random_bytes(32), 'hex'));

create table personal_login_vault.accounts (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete cascade,
  account_name text not null check (char_length(btrim(account_name)) between 1 and 200),
  site_url text check (site_url is null or char_length(site_url) <= 2048),
  credentials_encrypted bytea not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index personal_login_accounts_owner_name
  on personal_login_vault.accounts (owner_id, lower(account_name));
alter table personal_login_vault.accounts enable row level security;
create policy personal_logins_owner_only on personal_login_vault.accounts
  for all to authenticated
  using ((select auth.uid()) = owner_id)
  with check ((select auth.uid()) = owner_id);
revoke all on table personal_login_vault.accounts from public, anon, authenticated, service_role;

-- This guard is called only by the private definer functions below. Active CRM
-- membership is checked in the database; an admin role never bypasses ownership.
create function personal_login_vault.current_owner()
returns uuid
language plpgsql stable security invoker set search_path = ''
as $$
declare
  v_owner uuid := auth.uid();
begin
  if v_owner is null or not exists (
    select 1 from public.profiles p
    join auth.users u on u.id = p.id
    where p.id = v_owner and p.active is true
      and u.deleted_at is null
      and (u.banned_until is null or u.banned_until <= now())
      and coalesce(u.is_anonymous, false) is false
  ) then
    raise exception 'Sign in with an active Arctos account to use personal account logins.'
      using errcode = '42501';
  end if;
  return v_owner;
end;
$$;
revoke all on function personal_login_vault.current_owner() from public, anon, authenticated, service_role;

create function personal_login_vault.list_accounts()
returns table (id uuid, account_name text, site_url text, created_at timestamptz, updated_at timestamptz)
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_owner uuid := personal_login_vault.current_owner();
begin
  return query
    select a.id, a.account_name, a.site_url, a.created_at, a.updated_at
    from personal_login_vault.accounts a
    where a.owner_id = v_owner
    order by lower(a.account_name), a.created_at, a.id;
end;
$$;

create function personal_login_vault.get_account(p_id uuid)
returns table (
  id uuid, account_name text, site_url text, login_username text,
  login_password text, notes text, created_at timestamptz, updated_at timestamptz
)
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_owner uuid := personal_login_vault.current_owner();
  v_account personal_login_vault.accounts%rowtype;
  v_key text;
  v_credentials jsonb;
begin
  select a.* into v_account from personal_login_vault.accounts a
    where a.id = p_id and a.owner_id = v_owner;
  if not found then return; end if;
  select k.secret into strict v_key from personal_login_vault.crypto_key k where k.singleton;
  v_credentials := extensions.pgp_sym_decrypt(v_account.credentials_encrypted, v_key)::jsonb;
  return query select v_account.id, v_account.account_name, v_account.site_url,
    v_credentials ->> 'login_username', v_credentials ->> 'login_password',
    v_credentials ->> 'notes', v_account.created_at, v_account.updated_at;
end;
$$;

create function personal_login_vault.save_account(
  p_id uuid, p_account_name text, p_site_url text,
  p_login_username text, p_login_password text, p_notes text
)
returns uuid
language plpgsql security definer set search_path = ''
as $$
declare
  v_owner uuid := personal_login_vault.current_owner();
  v_name text := btrim(coalesce(p_account_name, ''));
  v_site text := nullif(btrim(coalesce(p_site_url, '')), '');
  v_key text;
  v_encrypted bytea;
  v_id uuid;
begin
  if char_length(v_name) not between 1 and 200 then
    raise exception 'Enter an account name of 1 to 200 characters.' using errcode = '22023';
  end if;
  if v_site is not null and (
    char_length(v_site) > 2048 or v_site !~* '^https?://[^[:space:]]+$'
    or v_site ~* '^https?://[^/?#]*@'
  ) then
    raise exception 'Enter a valid HTTP or HTTPS website address without embedded login details.' using errcode = '22023';
  end if;
  if char_length(coalesce(p_login_username, '')) > 1024
    or char_length(coalesce(p_login_password, '')) > 4096
    or char_length(coalesce(p_notes, '')) > 10000 then
    raise exception 'The username, password or notes exceed the supported length.' using errcode = '22023';
  end if;
  -- Validate ownership before encryption or any mutation. Never upsert a supplied
  -- foreign ID, and never accept an owner ID from the caller.
  if p_id is not null and not exists (
    select 1 from personal_login_vault.accounts a where a.id = p_id and a.owner_id = v_owner
  ) then
    raise exception 'Account login not found.' using errcode = 'P0002';
  end if;
  select k.secret into strict v_key from personal_login_vault.crypto_key k where k.singleton;
  v_encrypted := extensions.pgp_sym_encrypt(
    jsonb_build_object(
      'login_username', btrim(coalesce(p_login_username, '')),
      'login_password', coalesce(p_login_password, ''),
      'notes', coalesce(p_notes, '')
    )::text, v_key, 'cipher-algo=aes256, compress-algo=0'
  );
  if p_id is null then
    insert into personal_login_vault.accounts (owner_id, account_name, site_url, credentials_encrypted)
    values (v_owner, v_name, v_site, v_encrypted)
    returning accounts.id into v_id;
  else
    update personal_login_vault.accounts a
      set account_name = v_name, site_url = v_site,
          credentials_encrypted = v_encrypted, updated_at = now()
      where a.id = p_id and a.owner_id = v_owner
      returning a.id into v_id;
    if not found then
      raise exception 'Account login not found.' using errcode = 'P0002';
    end if;
  end if;
  return v_id;
end;
$$;

create function personal_login_vault.delete_account(p_id uuid)
returns boolean
language plpgsql security definer set search_path = ''
as $$
declare
  v_owner uuid := personal_login_vault.current_owner();
begin
  delete from personal_login_vault.accounts a where a.id = p_id and a.owner_id = v_owner;
  return found;
end;
$$;

revoke all on function personal_login_vault.list_accounts() from public, anon, authenticated, service_role;
revoke all on function personal_login_vault.get_account(uuid) from public, anon, authenticated, service_role;
revoke all on function personal_login_vault.save_account(uuid,text,text,text,text,text) from public, anon, authenticated, service_role;
revoke all on function personal_login_vault.delete_account(uuid) from public, anon, authenticated, service_role;
grant execute on function personal_login_vault.list_accounts() to authenticated;
grant execute on function personal_login_vault.get_account(uuid) to authenticated;
grant execute on function personal_login_vault.save_account(uuid,text,text,text,text,text) to authenticated;
grant execute on function personal_login_vault.delete_account(uuid) to authenticated;

-- Public RPC wrappers retain invoker privileges. The elevated implementations
-- and key table stay in a schema which is not exposed by the Data API.
create function public.list_my_personal_account_logins()
returns table (id uuid, account_name text, site_url text, created_at timestamptz, updated_at timestamptz)
language sql stable security invoker set search_path = ''
as $$ select * from personal_login_vault.list_accounts(); $$;

create function public.get_my_personal_account_login(p_id uuid)
returns table (
  id uuid, account_name text, site_url text, login_username text,
  login_password text, notes text, created_at timestamptz, updated_at timestamptz
)
language sql stable security invoker set search_path = ''
as $$ select * from personal_login_vault.get_account(p_id); $$;

create function public.save_my_personal_account_login(
  p_id uuid, p_account_name text, p_site_url text,
  p_login_username text, p_login_password text, p_notes text
)
returns uuid
language sql security invoker set search_path = ''
as $$ select personal_login_vault.save_account(p_id,p_account_name,p_site_url,p_login_username,p_login_password,p_notes); $$;

create function public.delete_my_personal_account_login(p_id uuid)
returns boolean
language sql security invoker set search_path = ''
as $$ select personal_login_vault.delete_account(p_id); $$;

revoke all on function public.list_my_personal_account_logins() from public, anon, authenticated, service_role;
revoke all on function public.get_my_personal_account_login(uuid) from public, anon, authenticated, service_role;
revoke all on function public.save_my_personal_account_login(uuid,text,text,text,text,text) from public, anon, authenticated, service_role;
revoke all on function public.delete_my_personal_account_login(uuid) from public, anon, authenticated, service_role;
grant execute on function public.list_my_personal_account_logins() to authenticated;
grant execute on function public.get_my_personal_account_login(uuid) to authenticated;
grant execute on function public.save_my_personal_account_login(uuid,text,text,text,text,text) to authenticated;
grant execute on function public.delete_my_personal_account_login(uuid) to authenticated;

comment on table personal_login_vault.accounts is 'Private personal accounts; no CRM-wide admin access or client/carrier exports. Credential payloads use AES-256 PGP encryption.';
comment on table personal_login_vault.crypto_key is 'Database-only key. Never return this table through an RPC or grant direct application access.';

notify pgrst, 'reload schema';
