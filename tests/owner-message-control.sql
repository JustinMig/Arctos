-- Only for an empty disposable test database.
\set ON_ERROR_STOP on
begin;
create role authenticated;
create role anon;
create role service_role bypassrls;
create schema auth;
create function auth.jwt() returns jsonb language sql stable as $$
  select current_setting('request.jwt.claims',true)::jsonb
$$;
create function auth.uid() returns uuid language sql stable as $$
  select (auth.jwt()->>'sub')::uuid
$$;
create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,
  is_anonymous boolean default false,deleted_at timestamptz,banned_until timestamptz);
create table auth.sessions(id uuid primary key,user_id uuid,not_after timestamptz);
create table public.profiles(id uuid primary key,role text,active boolean);
insert into auth.users(id,email,email_confirmed_at) values
  (gen_random_uuid(),'owner@example.test',now()), (gen_random_uuid(),'admin@example.test',now());
insert into auth.sessions select gen_random_uuid(),id,now()+interval '5 minutes' from auth.users;
insert into profiles select id,split_part(email,'@',1),true from auth.users;
create function pg_temp.claim(login text) returns void language sql as $$
  select set_config('request.jwt.claims',jsonb_build_object('sub',u.id,'email',u.email,
    'session_id',s.id,'role','authenticated')::text,true)
  from auth.users u join auth.sessions s on s.user_id=u.id where u.email=login||'@example.test'
$$;
\i supabase/migrations/20261222002200_owner_message_control.sql
select pg_temp.claim('owner');
set local role authenticated;
do $$begin
  if (public.crm_emergency_control('read',null)->>'revision')<>'1' then raise exception 'read'; end if;
  if (public.crm_emergency_control('pause','1')->>'paused')<>'true' then raise exception 'pause'; end if;
  begin perform public.crm_emergency_control('resume','1'); raise exception 'replay allowed';
  exception when serialization_failure then null; end;
end$$;
reset role;
set local role service_role;
do $$begin
  if not (public.crm_message_gate()->>'paused')::boolean then raise exception 'sender missed stop'; end if;
  begin perform public.crm_emergency_control('resume','2'); raise exception 'worker control';
  exception when insufficient_privilege then null; end;
end$$;
reset role;
do $$declare edit text;begin
 foreach edit in array array[
   'select pg_temp.claim(''admin'')',
   'update profiles set role=''owner'';select pg_temp.claim(''admin'')',
   'update profiles set active=false',
   'update profiles set role=''admin''',
   'update auth.users set email=''new@example.test''',
   'update auth.users set banned_until=clock_timestamp()+interval ''10 minutes''',
   'delete from auth.sessions',
   'update auth.sessions set not_after=clock_timestamp()'
 ]loop
   begin
     execute edit;
     set local role authenticated;
     begin
       perform public.crm_emergency_control('resume','2');
       raise exception 'Unauthorized control after %',edit;
     exception when insufficient_privilege then null; end;
     raise sqlstate 'P9990';
   exception when sqlstate 'P9990' then null; end;
 end loop;
 if has_function_privilege('anon','public.crm_emergency_control(text,text)','EXECUTE')
   or has_function_privilege('authenticated','public.crm_message_gate()','EXECUTE')
   or has_table_privilege('authenticated','message_control.history','INSERT,UPDATE,DELETE,SELECT')
   or has_table_privilege('service_role','message_control.authority','UPDATE,DELETE,SELECT')
 then raise exception 'Excess grant';end if;
end$$;
set local role authenticated;
select public.crm_emergency_control('resume','2');
reset role;
do $$begin
 if public.crm_message_gate()<>'{"revision":"3","paused":false}'::jsonb or
 (select count(*) from message_control.history where changed_by is not null)<>2 then raise exception 'resume history'; end if;
end$$;
rollback;
