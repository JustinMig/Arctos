alter table public.dashboard_bills
  drop constraint dashboard_bills_frequency_check,
  add constraint dashboard_bills_frequency_check
    check (frequency in ('once','weekly','biweekly','monthly'));
