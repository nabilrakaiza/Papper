-- A table closes by itself when its last bill is paid.
--
-- Until now a table stayed open for 15 minutes after its last payment
-- (table_open_reason's 'paid'). Customers here pay at the cashier when they
-- have finished, so those 15 minutes mostly belonged to the *next* group: on a
-- full night they could sit down, scan, and see the previous group's bill on
-- "Pesanan meja ini", and order without the cashier's "cek dulu" check.
--
-- Now paying the last unpaid order on a table does what Tutup meja does
-- (opened_at null, closed_at now). From then on:
--   * table_bill shows nothing until the table is opened again;
--   * a QR order is still accepted, marked table_was_open = false for the
--     cashier to check (20261212100300) - a group that wants one more drink
--     after paying is just accepted;
--   * the next group is opened with Buka meja, or by an order the cashier
--     takes for that table.
-- A table shared by two unpaid orders closes only when both are paid.
-- Pending requests are left alone, as with Tutup meja.

create or replace function public.table_open_reason(p_table_id bigint)
returns text
language sql
stable
security definer
set search_path = public
as $$
  select case
    when not t.is_active then null
    when exists (
      select 1 from public.orders o
      where o.table_id = t.id
        and o.status = 'unpaid'
        and (t.closed_at is null or o.created_at > t.closed_at)
    ) then 'order'
    when t.opened_at is not null and t.opened_at > now() - interval '30 minutes' then 'opened'
  end
  from public.tables t
  where t.id = p_table_id;
$$;

revoke all on function public.table_open_reason(bigint) from public, anon, authenticated;

create or replace function public.close_table_when_paid()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.table_id is null
     or new.status is distinct from 'paid'
     or old.status is not distinct from 'paid'
  then
    return null;
  end if;

  -- Another unpaid order still keeps the table open (the same test as
  -- table_open_reason's 'order').
  if exists (
    select 1
    from public.orders o
    join public.tables t on t.id = o.table_id
    where o.table_id = new.table_id
      and o.id <> new.id
      and o.status = 'unpaid'
      and (t.closed_at is null or o.created_at > t.closed_at)
  ) then
    return null;
  end if;

  update public.tables
  set opened_at = null, closed_at = now()
  where id = new.table_id;

  return null;
end;
$$;

revoke all on function public.close_table_when_paid() from public, anon, authenticated;

drop trigger if exists close_table_when_paid on public.orders;
create trigger close_table_when_paid
  after update of status on public.orders
  for each row
  execute function public.close_table_when_paid();

-- staff_tables, without the 'paid' window: open_until is now only for a table
-- opened with Buka meja and no order yet.
create or replace function public.staff_tables()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if public.caller_role() is null then
    raise exception 'Not authorised' using errcode = '42501';
  end if;

  return coalesce((
    select jsonb_agg(row_to_json(r) order by r.label)
    from (
      select
        t.id,
        t.label,
        s.reason as open_reason,
        case s.reason
          when 'opened' then t.opened_at + interval '30 minutes'
        end as open_until,
        coalesce((
          select jsonb_agg(o.id order by o.id)
          from public.orders o
          where o.table_id = t.id and o.status = 'unpaid'
        ), '[]'::jsonb) as unpaid_order_ids
      from public.tables t
      cross join lateral (select public.table_open_reason(t.id) as reason) s
      where t.is_active
    ) r
  ), '[]'::jsonb);
end;
$$;
