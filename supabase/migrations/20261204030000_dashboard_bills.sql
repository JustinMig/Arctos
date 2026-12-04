create table public.dashboard_bills (
  id uuid primary key,
  owner_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  name text not null check (length(trim(name)) between 1 and 160),
  amount_cents integer not null check (amount_cents > 0),
  first_due date not null,
  frequency text not null check (frequency in ('weekly','biweekly','monthly')),
  revision uuid not null default gen_random_uuid()
);
create index dashboard_bills_owner_idx on public.dashboard_bills(owner_id);
alter table public.dashboard_bills enable row level security;
create policy own_bills on public.dashboard_bills for all to authenticated
using (owner_id = (select auth.uid()) and (select private.is_active_crm_user()))
with check (owner_id = (select auth.uid()) and (select private.is_active_crm_user()));
revoke all on public.dashboard_bills from anon, public, authenticated;
grant select, delete on public.dashboard_bills to authenticated;
grant insert(id,name,amount_cents,first_due,frequency), update(name,amount_cents,first_due,frequency,revision) on public.dashboard_bills to authenticated;
