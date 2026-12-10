-- Existing Arctos bills were already shared. Older clients that explicitly
-- identify the entire bill list as shared keep the old insert behavior.
-- The new clients always specify the visibility of every new bill.
alter table public.dashboard_bills
  add column bill_scope text not null default 'business',
  add column platinum_owner_id uuid,
  alter column owner_id drop not null,
  add constraint dashboard_bills_visibility check (
    (bill_scope in ('business','arctos') and owner_id is not null and platinum_owner_id is null)
    or (bill_scope = 'platinum' and owner_id is null and platinum_owner_id is not null)
  );

-- Platinum identities are issued by a separate auth project. Only its
-- authenticated server integration may set platinum_owner_id. No Platinum
-- personal bill has an Arctos owner, even during a change of visibility.
create index dashboard_bills_platinum_owner_idx
  on public.dashboard_bills (platinum_owner_id) where platinum_owner_id is not null;

alter policy own_bills on public.dashboard_bills
  using (
    owner_id = (select auth.uid())
    and bill_scope in ('business', 'arctos')
    and (select private.is_active_crm_user())
  )
  with check (
    owner_id = (select auth.uid())
    and bill_scope in ('business', 'arctos')
    and (select private.is_active_crm_user())
  );

grant insert (bill_scope), update (bill_scope) on public.dashboard_bills to authenticated;
notify pgrst, 'reload schema';
