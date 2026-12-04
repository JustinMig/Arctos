alter table public.clients add column turning_65_dismissed_birthday date;

create function public.turning_65_clients()
returns table (id uuid, first_name text, last_name text, birthday date, removable_on date, can_remove boolean)
language sql stable security invoker set search_path = pg_catalog, public as $$
  select c.id, c.first_name, c.last_name, b.birthday, d.removable_on, d.today >= d.removable_on
  from public.clients c
  cross join lateral (select (c.date_of_birth + interval '65 years')::date as birthday) b
  cross join lateral (select (b.birthday + interval '1 month')::date as removable_on,
                             (now() at time zone 'America/Chicago')::date as today) d
  where private.is_active_crm_user() is true
    and (private.is_crm_admin() is true or c.assigned_agent_id = auth.uid())
    and c.status is distinct from 'deceased'
    and c.turning_65_dismissed_birthday is distinct from b.birthday
    and d.today >= (b.birthday - interval '3 months')::date
    -- Seed active follow-ups at launch and skip clients already past the window when added.
    and d.removable_on >= greatest(date '2026-12-03', (c.created_at at time zone 'America/Chicago')::date)
  order by b.birthday, c.last_name, c.first_name, c.id
$$;
create function public.dismiss_turning_65_client(p_id uuid, p_birthday date)
returns void language sql security invoker set search_path = pg_catalog, public as $$
  update public.clients c set turning_65_dismissed_birthday = p_birthday
  where c.id = p_id and (c.date_of_birth + interval '65 years')::date = p_birthday
    and exists (select 1 from public.turning_65_clients() t
                where t.id = c.id and t.birthday = p_birthday and t.can_remove)
$$;
revoke all on function public.turning_65_clients(), public.dismiss_turning_65_client(uuid,date) from public, anon;
grant execute on function public.turning_65_clients(), public.dismiss_turning_65_client(uuid,date) to authenticated;
