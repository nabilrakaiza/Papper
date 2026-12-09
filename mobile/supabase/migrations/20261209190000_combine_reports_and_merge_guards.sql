-- Reconcile three features that were built in parallel and each re-created
-- functions without seeing the others:
--
--   20261209141737_non_stock_items  (bahan non-stok)
--   20261209160100_kitchen_status   (QR ordering, kitchen/bar monitor)
--   20261209180000_line_discounts   (members)
--
-- 1. sales_report_data. 20261209141737 added the bahan non-stok cost to each
--    menu's unit HPP; 20261209180000 re-created the function afterwards from
--    the older body, adding line discounts but silently dropping that cost.
--    The body below is 20261209180000's with 20261209141737's cost subquery,
--    so the owner reports carry both. Nothing else differs.
--
-- 2. merge_orders ("Gabung meja", 20261209160100) predates members. Moving a
--    line that carries a member benefit and deleting its order would cascade
--    the member_redemptions row away while the line kept its discount, so a
--    reward or birthday treat could be claimed twice. It now refuses with
--    `member_benefit` when the source has a benefit, refuses `members_differ`
--    when the two orders belong to different members, and otherwise carries
--    the source's member onto the target.

-- ---------------------------------------------------------------------------
-- 1. sales_report_data
-- ---------------------------------------------------------------------------

create or replace function public.sales_report_data(
  p_from date,
  p_to   date
)
returns jsonb
language plpgsql
stable
set search_path = public
as $$
declare
  v_from   timestamptz;
  v_to     timestamptz;
  v_result jsonb;
begin
  if p_from is null or p_to is null or p_to < p_from then
    raise exception 'Invalid date range' using errcode = '22023';
  end if;

  v_from := p_from::timestamp at time zone 'Asia/Jakarta';
  v_to   := (p_to + 1)::timestamp at time zone 'Asia/Jakarta';

  with
  paid as (
    select o.id,
           o.paid_at    at time zone 'Asia/Jakarta'              as local_at,
           o.created_at at time zone 'Asia/Jakarta'              as ordered_at,
           least(greatest(coalesce(o.discount, 0), 0), 100)      as discount,
           least(greatest(coalesce(o.tax, 10), 0), 100)           as tax
    from orders o
    where o.status = 'paid'
      and o.paid_at >= v_from
      and o.paid_at <  v_to
  ),
  menu_cost as (
    select m.id as menu_id,
           m.name,
           m.category,
           (case
              when coalesce(m.cogs_mode, 'ingredients') = 'manual' then m.manual_cogs
              else (
                -- sum() over no rows is NULL: a menu with neither kind of
                -- row is uncosted, not free.
                select sum(c.cost)
                from (
                  select mi.quantity * s.price_per_unit as cost
                  from menu_ingredients mi
                  join stock s on s.id = mi.stock_id
                  where mi.menu_id = m.id
                  union all
                  -- Bahan non-stok: portions × price ÷ portions per unit, in
                  -- that order, as lib/nonStock.ts computes it.
                  select mn.portions * n.price_per_unit / n.portions_per_unit
                  from menu_non_stock_items mn
                  join non_stock_items n on n.id = mn.non_stock_item_id
                  where mn.menu_id = m.id
                ) c
              )
            end) * 1.10 as unit_cogs  -- ADDITIONAL_COGS_PERCENT
    from menus m
  ),
  lines as (
    select p.id                                   as order_id,
           p.discount,
           oi.menu_id,
           oi.name                                as line_name,
           oi.quantity::numeric                   as qty,
           (oi.price * oi.quantity)::numeric      as gross,
           coalesce(oi.discount_amount, 0)::numeric as line_discount,
           oi.discount_kind,
           ((oi.price * oi.quantity)::numeric - coalesce(oi.discount_amount, 0))
             * (1 - p.discount / 100.0)           as net,
           mc.unit_cogs * oi.quantity             as cogs,
           mc.name                                as menu_name,
           mc.category
    from paid p
    join order_items oi on oi.order_id = p.id
    left join menu_cost mc on mc.menu_id = oi.menu_id
  ),
  per_order as (
    select p.id, p.local_at, p.ordered_at, p.discount, p.tax,
           coalesce(sum(l.gross), 0)         as gross,
           coalesce(sum(l.line_discount), 0) as line_discount
    from paid p
    left join lines l on l.order_id = p.id
    group by p.id, p.local_at, p.ordered_at, p.discount, p.tax
  ),
  order_money as (
    select id, local_at, ordered_at, gross, line_discount,
           floor((gross - line_discount)::float8 * (1::float8 - discount::float8 / 100::float8)
                 + 0.5)::bigint as net,
           floor((gross - line_discount)::float8 * (1::float8 - discount::float8 / 100::float8)
                 * (1::float8 + tax::float8 / 100::float8) + 0.5)::bigint as collected
    from per_order
  ),
  items as (
    select l.menu_id,
           case when l.menu_id is null then trim(min(l.line_name)) else max(l.menu_name) end as name,
           case when l.menu_id is null then 'Custom'
                else coalesce(max(l.category), 'Lain Lain') end                     as category,
           sum(l.qty)                         as qty,
           sum(l.gross)                       as gross,
           sum(l.line_discount)               as line_discount,
           count(*) filter (where l.discount_kind in ('reward', 'birthday', 'welcome')) as free_qty,
           round(sum(l.net))                  as net,
           round(sum(l.cogs))                 as cogs
    from lines l
    -- Custom lines have no menu row; the typed name is all that ties them
    -- together, so "Sambal" and "sambal" are one item.
    group by l.menu_id, case when l.menu_id is null then lower(trim(l.line_name)) end
  ),
  payments as (
    select op.order_id,
           op.method_of_payment as method,
           op.amount,
           op.reopen_seq = 0 as is_original,
           row_number() over (partition by op.order_id order by op.amount desc, op.id) as rn,
           sum(op.amount) over (partition by op.order_id) as charged
    from order_payments op
    join order_money om on om.id = op.order_id
  ),
  -- Mirrors the Penjualan breakdown: each split share was rounded on its own,
  -- so the residual against the order's total goes on the largest share and
  -- the methods add up to `collected` exactly. A paid order with no payment
  -- row lands under a NULL method instead of being credited to a real one.
  --
  -- order_payments is a ledger (20260912091000): a correction appends a row,
  -- negative when money went back. Amounts are summed as they stand, so a
  -- refund nets out of the method it was paid from. Only original settlements
  -- are counted as payments — a correction row is an adjustment to one, and
  -- counting it would make a corrected bill look like two customers.
  payment_shares as (
    select p.method,
           p.is_original,
           p.amount + case when p.rn = 1 then om.collected - p.charged else 0 end as amount
    from payments p
    join order_money om on om.id = p.order_id
    union all
    select null, true, om.collected
    from order_money om
    where not exists (select 1 from order_payments op where op.order_id = om.id)
  )
  select jsonb_build_object(
    'summary', (
      select jsonb_build_object(
        'transactions',  count(*),
        'gross',         coalesce(sum(gross), 0),
        'line_discount', coalesce(sum(line_discount), 0),
        'net',           coalesce(sum(net), 0),
        'discount',      coalesce(sum(gross) - sum(line_discount) - sum(net), 0),
        'tax',           coalesce(sum(collected - net), 0),
        'collected',     coalesce(sum(collected), 0)
      )
      from order_money
    ),
    'costing', (
      select jsonb_build_object(
        'cogs',          coalesce(round(sum(cogs)), 0),
        'costed_net',    coalesce(round(sum(net) filter (where cogs is not null)), 0),
        'uncosted_net',  coalesce(round(sum(net) filter (where cogs is null)), 0)
      )
      from lines
    ),
    'daily', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'date',   d.day,
               'gross',  coalesce(x.gross, 0),
               'net',    coalesce(x.net, 0),
               'collected', coalesce(x.collected, 0),
               'orders', coalesce(x.orders, 0)
             ) order by d.day), '[]'::jsonb)
      from (select generate_series(p_from::timestamp, p_to::timestamp, interval '1 day')::date as day) d
      left join (
        select local_at::date as day, sum(gross) as gross, sum(net) as net,
               sum(collected) as collected, count(*) as orders
        from order_money group by 1
      ) x on x.day = d.day
    ),
    'weekday', (
      -- 0 = Sunday, as Postgres's dow and JavaScript's getDay() both count.
      select jsonb_agg(jsonb_build_object(
               'dow',    d.dow,
               'gross',  coalesce(x.gross, 0),
               'orders', coalesce(x.orders, 0)
             ) order by d.dow)
      from generate_series(0, 6) as d(dow)
      left join (
        select extract(dow from local_at)::int as dow, sum(gross) as gross, count(*) as orders
        from order_money group by 1
      ) x on x.dow = d.dow
    ),
    'hourly', (
      select jsonb_agg(jsonb_build_object(
               'hour',   h.hour,
               'gross',  coalesce(x.gross, 0),
               'orders', coalesce(x.orders, 0)
             ) order by h.hour)
      from generate_series(0, 23) as h(hour)
      left join (
        -- The hour the order was taken, not the hour it was paid: this chart
        -- answers "when is the kitchen busy", which the till does not know.
        select extract(hour from ordered_at)::int as hour, sum(gross) as gross, count(*) as orders
        from order_money group by 1
      ) x on x.hour = h.hour
    ),
    'items', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'menu_id',       menu_id,
               'name',          name,
               'category',      category,
               'qty',           qty,
               'gross',         gross,
               'line_discount', line_discount,
               'free_qty',      free_qty,
               'net',           net,
               'cogs',          cogs
             ) order by qty desc, gross desc), '[]'::jsonb)
      from items
    ),
    'payments', (
      select coalesce(jsonb_agg(jsonb_build_object(
               'method', method,
               'count',  n,
               'amount', amount
             ) order by amount desc), '[]'::jsonb)
      from (
        select method, count(*) filter (where is_original) as n, sum(amount) as amount
        from payment_shares group by method
      ) m
    )
  )
  into v_result;

  return v_result;
end;
$$;
revoke all on function public.sales_report_data(date, date) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 6. owner_orders: totals net of line discounts
-- ---------------------------------------------------------------------------
--
-- The body of 20260929100000 with the subtotal taken net of line discounts and
-- a new `line_discount` per row. `total` is unchanged for every order without
-- one.

create or replace function public.owner_orders(
  p_from   date,
  p_to     date,
  p_status text default null,
  p_search text default null,
  p_limit  integer default 50,
  p_offset integer default 0
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_from   timestamptz;
  v_to     timestamptz;
  v_result jsonb;
begin
  if not exists (
    select 1 from profiles where id = auth.uid() and role in ('owner', 'superadmin')
  ) then
    raise exception 'Not authorised' using errcode = '42501';
  end if;

  if p_from is null or p_to is null or p_to < p_from then
    raise exception 'Invalid date range' using errcode = '22023';
  end if;

  v_from := p_from::timestamp at time zone 'Asia/Jakarta';
  v_to   := (p_to + 1)::timestamp at time zone 'Asia/Jakarta';

  with
  matched as (
    select o.*
    from orders o
    where o.created_at >= v_from
      and o.created_at <  v_to
      and (p_status is null or o.status = p_status)
      and (
        nullif(trim(p_search), '') is null
        or o.customer_name ilike '%' || trim(p_search) || '%'
        or o.daily_number::text = trim(p_search)
      )
  ),
  page as (
    select m.*
    from matched m
    order by m.created_at desc, m.id desc
    limit greatest(least(coalesce(p_limit, 50), 200), 1)
    offset greatest(coalesce(p_offset, 0), 0)
  )
  select jsonb_build_object(
    'total_count', (select count(*) from matched),
    'rows', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id',            p.id,
               'daily_number',  p.daily_number,
               'created_at',    p.created_at,
               'customer_name', p.customer_name,
               'seat',          p.seat,
               'is_dine_in',    p.is_dine_in,
               'status',        p.status,
               'discount',      p.discount,
               'tax',           p.tax,
               'reopen_seq',    p.reopen_seq,
               'item_count',    li.item_count,
               'line_discount', li.line_discount,
               'total',         floor((li.gross - li.line_discount)::float8
                                  * (1::float8 - least(greatest(coalesce(p.discount, 0), 0), 100)::float8 / 100::float8)
                                  * (1::float8 + least(greatest(coalesce(p.tax, 10), 0), 100)::float8 / 100::float8)
                                  + 0.5)::bigint,
               'methods',       pm.methods
             ) order by p.created_at desc, p.id desc)
      from page p
      cross join lateral (
        select coalesce(sum(oi.quantity), 0) as item_count,
               coalesce(sum(oi.price * oi.quantity), 0) as gross,
               coalesce(sum(oi.discount_amount), 0) as line_discount
        from order_items oi where oi.order_id = p.id
      ) li
      cross join lateral (
        select coalesce(jsonb_agg(distinct op.method_of_payment), '[]'::jsonb) as methods
        from order_payments op where op.order_id = p.id
      ) pm
    ), '[]'::jsonb)
  )
  into v_result;

  return v_result;
end;
$$;

revoke all on function public.sales_report_data(date, date) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 2. merge_orders
-- ---------------------------------------------------------------------------

create or replace function public.merge_orders(p_source bigint, p_target bigint)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_src record;
  v_dst record;
  v_offset integer;
  v_moved integer;
  v_seat text;
begin
  if coalesce(public.caller_role(), '') not in ('cashier', 'admin', 'superadmin') then
    raise exception 'Only staff can combine orders' using errcode = '42501';
  end if;

  if p_source is null or p_target is null or p_source = p_target then
    return jsonb_build_object('ok', false, 'reason', 'same_order');
  end if;

  -- Lock in id order so two tablets merging the same pair opposite ways wait
  -- for each other instead of deadlocking.
  perform 1 from public.orders
  where id in (p_source, p_target)
  order by id
  for update;

  select * into v_src from public.orders where id = p_source;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;
  select * into v_dst from public.orders where id = p_target;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;

  if v_src.status <> 'unpaid' or v_dst.status <> 'unpaid' then
    return jsonb_build_object('ok', false, 'reason', 'not_open');
  end if;
  if coalesce(v_src.reopen_seq, 0) > 0 or coalesce(v_dst.reopen_seq, 0) > 0 then
    return jsonb_build_object('ok', false, 'reason', 'in_correction');
  end if;
  if exists (
    select 1 from public.order_payments where order_id in (p_source, p_target)
  ) then
    return jsonb_build_object('ok', false, 'reason', 'payment_started');
  end if;
  if coalesce(v_src.discount, 0) is distinct from coalesce(v_dst.discount, 0)
     or coalesce(v_src.tax, 10) is distinct from coalesce(v_dst.tax, 10)
  then
    return jsonb_build_object('ok', false, 'reason', 'terms_differ');
  end if;
  if exists (select 1 from public.order_override_log where order_id = p_source) then
    return jsonb_build_object('ok', false, 'reason', 'has_log');
  end if;

  -- Members (20261209180100). A benefit's record is keyed to its order, so
  -- deleting the source would cascade it away while the moved line kept its
  -- discount: a reward or birthday treat that could be claimed again.
  if exists (select 1 from public.member_redemptions where order_id = p_source) then
    return jsonb_build_object('ok', false, 'reason', 'member_benefit');
  end if;
  if v_src.member_id is not null and v_dst.member_id is not null
     and v_src.member_id <> v_dst.member_id
  then
    return jsonb_build_object('ok', false, 'reason', 'members_differ');
  end if;
  -- The target takes the source's member if it has none. guard_order_member
  -- refuses that change while the target carries a benefit (a welcome drink
  -- can sit on an order with no member yet), so say so instead of erroring.
  if v_src.member_id is not null and v_dst.member_id is null
     and exists (select 1 from public.member_redemptions where order_id = p_target)
  then
    return jsonb_build_object('ok', false, 'reason', 'member_benefit');
  end if;

  select coalesce(max(print_batch), 0) into v_offset
  from public.order_items where order_id = p_target;

  update public.order_items
  set order_id = p_target,
      print_batch = coalesce(print_batch, 1) + v_offset
  where order_id = p_source;

  get diagnostics v_moved = row_count;

  -- The customer's QR page finds its lines by order and round.
  update public.table_requests
  set order_id = p_target,
      print_batch = case when print_batch is null then null else print_batch + v_offset end
  where order_id = p_source;

  v_seat := case
    when nullif(btrim(coalesce(v_src.seat, '')), '') is null then v_dst.seat
    when nullif(btrim(coalesce(v_dst.seat, '')), '') is null then v_src.seat
    when v_dst.seat = v_src.seat then v_dst.seat
    else v_dst.seat || ' + ' || v_src.seat
  end;

  update public.orders
  set seat = v_seat,
      table_id = coalesce(v_dst.table_id, v_src.table_id),
      member_id = coalesce(v_dst.member_id, v_src.member_id)
  where id = p_target;

  delete from public.orders where id = p_source;

  return jsonb_build_object('ok', true, 'order_id', p_target, 'moved', v_moved, 'offset', v_offset);
end;
$$;

revoke all on function public.merge_orders(bigint, bigint) from public, anon, authenticated;
grant execute on function public.merge_orders(bigint, bigint) to authenticated;
