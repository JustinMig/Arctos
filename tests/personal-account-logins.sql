-- Run as the database migration role after the personal_account_logins migration.
-- Every record below is synthetic and lives inside a subtransaction which is
-- always rolled back. Real profiles, carrier credentials and client data are
-- never changed or returned. Unexpected assertion failures also roll back.
do $regression$
declare
  v_owner_a uuid;
  v_owner_b uuid;
  v_id_a uuid;
  v_id_b uuid;
  v_value record;
  v_metadata jsonb;
  v_cipher bytea;
  v_original_role text := current_user;
  v_password text := $password$  SyntheticOnly-<>&"'\-密碼
  $password$;
  v_username text := 'synthetic.personal.login.user';
  v_notes text := E'Synthetic notes only\n<sample>&"';
  v_checks text[] := '{}';
begin
  -- Pick a second existing CRM owner/admin specifically to prove that elevated
  -- CRM role does not grant access to someone else's personal account records.
  select p.id into v_owner_b from public.profiles p join auth.users u on u.id = p.id
    where p.active is true and p.role in ('owner', 'admin') and u.deleted_at is null
      and (u.banned_until is null or u.banned_until <= now())
      and coalesce(u.is_anonymous, false) is false
    order by p.created_at, p.id limit 1;
  select p.id into v_owner_a from public.profiles p join auth.users u on u.id = p.id
    where p.active is true and p.id <> v_owner_b and u.deleted_at is null
      and (u.banned_until is null or u.banned_until <= now())
      and coalesce(u.is_anonymous, false) is false
    order by p.created_at, p.id limit 1;
  if v_owner_a is null or v_owner_b is null then
    raise exception 'This regression test requires two active users, including one CRM owner/admin.';
  end if;

  begin
    perform set_config('request.jwt.claim.sub', v_owner_a::text, true);
    perform set_config('request.jwt.claims', jsonb_build_object('sub', v_owner_a, 'role', 'authenticated')::text, true);
    execute 'set local role authenticated';

    v_id_a := public.save_my_personal_account_login(null, 'Personal login regression A',
      'https://example.invalid/personal-account', v_username, v_password, v_notes);
    select * into strict v_value from public.get_my_personal_account_login(v_id_a);
    if v_value.login_password is distinct from v_password
      or v_value.login_username is distinct from v_username
      or v_value.notes is distinct from v_notes then
      raise exception 'Owner round trip failed to preserve username, password or notes exactly.';
    end if;
    v_checks := array_append(v_checks, 'owner create/get preserves password whitespace, Unicode and special characters');

    select to_jsonb(a) into strict v_metadata from public.list_my_personal_account_logins() a where a.id = v_id_a;
    if v_metadata ?| array['login_username','login_password','notes','credentials_encrypted','owner_id']
      or not (v_metadata ?& array['id','account_name','site_url','created_at','updated_at']) then
      raise exception 'List exposed credentials or omitted required metadata.';
    end if;
    v_checks := array_append(v_checks, 'list returns metadata only');

    perform public.save_my_personal_account_login(v_id_a, 'Personal login regression edited', null,
      'edited.synthetic.username', '', '');
    select * into strict v_value from public.get_my_personal_account_login(v_id_a);
    if v_value.account_name is distinct from 'Personal login regression edited'
      or v_value.site_url is not null or v_value.login_password is distinct from ''
      or v_value.notes is distinct from '' or v_value.login_username is distinct from 'edited.synthetic.username' then
      raise exception 'Editing or explicitly clearing a password, notes or site failed.';
    end if;
    perform public.save_my_personal_account_login(v_id_a, 'Personal login regression A', '',
      v_username, v_password, v_notes);
    v_checks := array_append(v_checks, 'edit and explicit password/notes/site clearing persist');

    begin
      perform public.save_my_personal_account_login(null, 'Invalid website', 'javascript:alert(1)', '', '', '');
      raise exception 'Unsafe website scheme was accepted.';
    exception when invalid_parameter_value then null;
    end;
    begin
      perform public.save_my_personal_account_login(null, 'Embedded credentials', 'https://user:password@example.invalid', '', '', '');
      raise exception 'Website containing login details was accepted.';
    exception when invalid_parameter_value then null;
    end;
    v_checks := array_append(v_checks, 'unsafe website schemes and embedded credentials are rejected');

    begin
      perform id from personal_login_vault.accounts limit 0;
      raise exception 'Authenticated role can directly read the encrypted accounts table.';
    exception when insufficient_privilege then null;
    end;
    begin
      perform singleton from personal_login_vault.crypto_key limit 0;
      raise exception 'Authenticated role can directly read the encryption key table.';
    exception when insufficient_privilege then null;
    end;
    v_checks := array_append(v_checks, 'authenticated role cannot read either private table directly');

    perform set_config('request.jwt.claim.sub', v_owner_b::text, true);
    perform set_config('request.jwt.claims', jsonb_build_object('sub', v_owner_b, 'role', 'authenticated')::text, true);
    if exists(select 1 from public.get_my_personal_account_login(v_id_a))
      or exists(select 1 from public.list_my_personal_account_logins() a where a.id = v_id_a) then
      raise exception 'A different CRM owner/admin can see another user''s login.';
    end if;
    begin
      perform public.save_my_personal_account_login(v_id_a, 'Unauthorized edit', null, '', 'replacement', '');
      raise exception 'A different CRM owner/admin can edit another user''s login.';
    exception when no_data_found then null;
    end;
    if public.delete_my_personal_account_login(v_id_a) then
      raise exception 'A different CRM owner/admin can delete another user''s login.';
    end if;
    v_id_b := public.save_my_personal_account_login(null, 'Personal login regression B', null, '', '', '');
    if not exists(select 1 from public.get_my_personal_account_login(v_id_b)) then
      raise exception 'Second user cannot save their own separate login.';
    end if;
    v_checks := array_append(v_checks, 'CRM owner/admin cannot list, get, update or delete another user''s login');

    perform set_config('request.jwt.claim.sub', v_owner_a::text, true);
    perform set_config('request.jwt.claims', jsonb_build_object('sub', v_owner_a, 'role', 'authenticated')::text, true);
    if exists(select 1 from public.get_my_personal_account_login(v_id_b)) then
      raise exception 'Reverse ownership isolation failed.';
    end if;
    select * into strict v_value from public.get_my_personal_account_login(v_id_a);
    if v_value.login_password is distinct from v_password then
      raise exception 'Rejected cross-user operations changed the owner''s saved password.';
    end if;
    v_checks := array_append(v_checks, 'ownership isolation is bidirectional and rejected writes change nothing');

    execute format('set local role %I', v_original_role);
    select a.credentials_encrypted into strict v_cipher from personal_login_vault.accounts a where a.id = v_id_a;
    if octet_length(v_cipher) = 0 or position(convert_to(v_password, 'UTF8') in v_cipher) > 0
      or position(convert_to(v_username, 'UTF8') in v_cipher) > 0
      or position(convert_to(v_notes, 'UTF8') in v_cipher) > 0 then
      raise exception 'Synthetic plaintext credential data was found in the encrypted payload.';
    end if;
    if has_table_privilege('authenticated', 'personal_login_vault.accounts', 'INSERT,UPDATE,DELETE')
      or has_table_privilege('anon', 'personal_login_vault.accounts', 'SELECT')
      or has_table_privilege('service_role', 'personal_login_vault.crypto_key', 'SELECT') then
      raise exception 'Unexpected direct table privileges were found.';
    end if;
    v_checks := array_append(v_checks, 'stored payload is encrypted and tables have no application write/key grants');

    execute 'set local role authenticated';
    perform set_config('request.jwt.claim.sub', '', true);
    perform set_config('request.jwt.claims', '{}', true);
    begin
      perform * from public.list_my_personal_account_logins();
      raise exception 'Missing identity can list personal logins.';
    exception when insufficient_privilege then null;
    end;
    begin
      perform * from public.get_my_personal_account_login(v_id_a);
      raise exception 'Missing identity can retrieve personal logins.';
    exception when insufficient_privilege then null;
    end;
    begin
      perform public.save_my_personal_account_login(null, 'No identity', null, '', '', '');
      raise exception 'Missing identity can save personal logins.';
    exception when insufficient_privilege then null;
    end;
    begin
      perform public.delete_my_personal_account_login(v_id_a);
      raise exception 'Missing identity can delete personal logins.';
    exception when insufficient_privilege then null;
    end;
    v_checks := array_append(v_checks, 'all four RPCs deny missing authenticated identity');

    execute 'set local role anon';
    begin
      perform * from public.list_my_personal_account_logins();
      raise exception 'Anonymous role can execute list RPC.';
    exception when insufficient_privilege then null;
    end;
    begin
      perform * from public.get_my_personal_account_login(v_id_a);
      raise exception 'Anonymous role can execute get RPC.';
    exception when insufficient_privilege then null;
    end;
    begin
      perform public.save_my_personal_account_login(null, 'Anonymous', null, '', '', '');
      raise exception 'Anonymous role can execute save RPC.';
    exception when insufficient_privilege then null;
    end;
    begin
      perform public.delete_my_personal_account_login(v_id_a);
      raise exception 'Anonymous role can execute delete RPC.';
    exception when insufficient_privilege then null;
    end;
    v_checks := array_append(v_checks, 'anonymous role cannot execute any personal-login RPC');

    execute 'set local role authenticated';
    perform set_config('request.jwt.claim.sub', v_owner_a::text, true);
    perform set_config('request.jwt.claims', jsonb_build_object('sub', v_owner_a, 'role', 'authenticated')::text, true);
    if not public.delete_my_personal_account_login(v_id_a) then
      raise exception 'Owner deletion did not report success.';
    end if;
    if exists(select 1 from public.get_my_personal_account_login(v_id_a)) then
      raise exception 'Owner deletion did not remove the saved account.';
    end if;
    if public.delete_my_personal_account_login(v_id_a) then
      raise exception 'Deleting an already-deleted account did not return false.';
    end if;
    v_checks := array_append(v_checks, 'owner delete removes the record and repeat delete returns false');

    -- PL/pgSQL variables survive this exception; every database write and role/
    -- claim setting inside this block is rolled back, including user B's row.
    raise exception using errcode = 'PT001', message = 'ROLLBACK_SYNTHETIC_PERSONAL_LOGIN_TESTS';
  exception when sqlstate 'PT001' then null;
  end;

  if exists(select 1 from personal_login_vault.accounts a where a.id in (v_id_a, v_id_b)) then
    raise exception 'Regression cleanup failed.';
  end if;
  v_checks := array_append(v_checks, 'all synthetic rows and transactional changes rolled back');
  perform set_config('arctos.personal_login_regression', jsonb_build_object(
    'passed', true, 'checks', to_jsonb(v_checks), 'test_records_remaining', 0,
    'real_profiles_changed', false
  )::text, true);
end;
$regression$;

select current_setting('arctos.personal_login_regression')::jsonb as personal_login_regression;
