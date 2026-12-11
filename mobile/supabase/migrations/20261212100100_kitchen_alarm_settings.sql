-- The slow-line alarm's waiting time, set by the superadmin instead of fixed
-- at 20 minutes in the app.
--
--   alarm_enabled    false turns the timer off entirely: no yellow, no red,
--                    no sound, on the kitchen/bar monitor and the cashier.
--   weekday_minutes  Monday to Friday (Asia/Jakarta).
--   weekend_minutes  Saturday and Sunday, when the kitchen is busier and a
--                    longer wait is normal.
--
-- A line turns yellow at half the time and red, with the sound, at the full
-- time. Both start at 20, the value the app had built in, so nothing changes
-- until a superadmin edits them. The app reads this row on start and every
-- minute; see hooks/useKitchenSettings.ts.
--
-- Same shape as qr_settings: one row, staff read it, only the superadmin
-- writes it, through a function.

create table if not exists public.kitchen_settings (
  id boolean primary key default true check (id),
  alarm_enabled boolean not null default true,
  weekday_minutes integer not null default 20 check (weekday_minutes between 5 and 120),
  weekend_minutes integer not null default 20 check (weekend_minutes between 5 and 120),
  updated_at timestamptz not null default now(),
  updated_by uuid references public.profiles(id) on delete set null
);

insert into public.kitchen_settings (id) values (true) on conflict (id) do nothing;

alter table public.kitchen_settings enable row level security;

revoke all on public.kitchen_settings from public, anon, authenticated;
grant select on public.kitchen_settings to authenticated;
grant all on public.kitchen_settings to service_role;

drop policy if exists "Staff read kitchen settings" on public.kitchen_settings;
create policy "Staff read kitchen settings" on public.kitchen_settings
  for select to authenticated using ((select public.app_role()) is not null);

drop trigger if exists reject_owner_writes on public.kitchen_settings;
create trigger reject_owner_writes
  before insert or update or delete on public.kitchen_settings
  for each statement execute function public.reject_owner_writes();

create or replace function public.update_kitchen_settings(
  p_alarm_enabled boolean default null,
  p_weekday_minutes integer default null,
  p_weekend_minutes integer default null
)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(public.caller_role(), '') <> 'superadmin' then
    raise exception 'Only a superadmin can change the kitchen alarm' using errcode = '42501';
  end if;

  update public.kitchen_settings
  set alarm_enabled = coalesce(p_alarm_enabled, alarm_enabled),
      weekday_minutes = coalesce(p_weekday_minutes, weekday_minutes),
      weekend_minutes = coalesce(p_weekend_minutes, weekend_minutes),
      updated_at = now(),
      updated_by = auth.uid()
  where id;
end;
$$;

revoke all on function public.update_kitchen_settings(boolean, integer, integer) from public, anon, authenticated;
grant execute on function public.update_kitchen_settings(boolean, integer, integer) to authenticated;
