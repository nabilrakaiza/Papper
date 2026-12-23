-- Table orders nobody accepted in time, kept in front of the cashier.
--
-- A QR order expires 10 minutes after it was sent. Until now it then vanished
-- from the cashier's queue, so an order sent while the tablet was locked was
-- lost without anyone knowing. The app now lists expired orders from the last
-- few hours as "Terlewat" until someone taps "Sudah dicek".
--
-- That tap is stored here rather than on the tablet, so one cashier checking it
-- clears it from every tablet, and a restart does not bring it back.
--
-- An expired order still cannot be accepted: the customer's page has already
-- told them to call a waiter, and may have sent it again. The cashier goes to
-- the table and enters it by hand if it is still wanted.
--
-- Safe to apply before or after the new app: older builds ignore the columns,
-- and the new build hides checked orders on the tablet only until this exists.

alter table public.table_requests
  add column if not exists missed_checked_at timestamptz,
  add column if not exists missed_checked_by uuid references public.profiles(id) on delete set null;

comment on column public.table_requests.missed_checked_at is
  'When staff tapped "Sudah dicek" on this expired order. Null on an expired order: still listed as Terlewat.';

create or replace function public.mark_missed_request_checked(p_request_id bigint)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_req record;
begin
  if coalesce(public.caller_role(), '') not in ('cashier', 'admin', 'superadmin') then
    raise exception 'Only staff can check missed table orders' using errcode = '42501';
  end if;

  perform public.expire_stale_table_requests();

  select status, missed_checked_at into v_req
  from public.table_requests where id = p_request_id for update;

  if not found then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;
  if v_req.status <> 'expired' then
    return jsonb_build_object('ok', false, 'reason', 'not_expired', 'status', v_req.status);
  end if;

  -- A second tablet tapping it too: keep who was first.
  if v_req.missed_checked_at is null then
    update public.table_requests
    set missed_checked_at = now(), missed_checked_by = auth.uid()
    where id = p_request_id;
  end if;

  return jsonb_build_object('ok', true);
end;
$$;

revoke all on function public.mark_missed_request_checked(bigint) from public, anon, authenticated;
grant execute on function public.mark_missed_request_checked(bigint) to authenticated;
