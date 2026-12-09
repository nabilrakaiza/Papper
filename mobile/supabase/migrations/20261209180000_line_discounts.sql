-- Per-line rupiah discounts, for member benefits.
--
-- Until now the only discount was orders.discount, a percentage of the whole
-- order. A member's free reward drink and the Rp 3.000 tumbler discount belong
-- to one line, so order_items gains:
--
--   discount_amount  rupiah off the WHOLE row (not per unit), default 0
--   discount_kind    which benefit put it there: tumbler, reward, birthday or
--                    welcome. NULL exactly when discount_amount is 0
--
-- Where it sits in the arithmetic: it comes off the line before anything else.
--
--   line net = price * quantity - discount_amount
--   subtotal = sum(line net)
--   total    = orderTotal(subtotal, discount %, tax %)
--
-- so a free drink is not discounted a second time by the order percentage, and
-- tax is charged on what the customer actually pays for. orderTotal() and its
-- float operation order are unchanged; only its input is now net of line
-- discounts. Every existing row gets 0, so every existing order's subtotal is
-- the same integer as before and every total, net and tax figure comes out
-- identical to the rupiah (verified by replaying the reports before and after
-- this migration over the same orders).
--
-- The columns can only be written by the member benefit RPCs
-- (20261209180100_members.sql), which set app.member_benefit for the duration
-- of their transaction -- the same mechanism as app.pin_verified. A cashier
-- can still type any order percentage, so this is not about the money as such:
-- a reward line discount stands for a redeemed stamp card and has to be backed
-- by a row in member_redemptions.

-- ---------------------------------------------------------------------------
-- 1. Columns
-- ---------------------------------------------------------------------------

alter table public.order_items
  add column if not exists discount_amount integer not null default 0,
  add column if not exists discount_kind   text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'order_items_discount_amount_check') then
    alter table public.order_items
      add constraint order_items_discount_amount_check
      check (discount_amount >= 0 and discount_amount <= price * quantity);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'order_items_discount_kind_check') then
    alter table public.order_items
      add constraint order_items_discount_kind_check
      check (
        (discount_kind is null and discount_amount = 0)
        or (discount_kind in ('tumbler', 'reward', 'birthday', 'welcome') and discount_amount > 0)
      );
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- 2. orderTotal() in SQL
-- ---------------------------------------------------------------------------
--
-- The same IEEE double arithmetic as lib/constants.ts orderTotal(), with
-- floor(x + 0.5) for Math.round (see 20260926100100_owner_reports.sql for why
-- not round()). The reports still inline the expression -- this is for the
-- member stamp rule and anything new. Change all of them together.

create or replace function public.order_total(
  p_subtotal numeric,
  p_discount integer,
  p_tax      integer
)
returns bigint
language sql
immutable
set search_path = public
as $$
  select floor(
           p_subtotal::float8
           * (1::float8 - least(greatest(coalesce(p_discount, 0), 0), 100)::float8 / 100::float8)
           * (1::float8 + least(greatest(coalesce(p_tax, 0), 0), 100)::float8 / 100::float8)
           + 0.5
         )::bigint;
$$;

revoke all on function public.order_total(numeric, integer, integer) from public, anon;
grant execute on function public.order_total(numeric, integer, integer) to authenticated;

-- ---------------------------------------------------------------------------
-- 3. Only the benefit RPCs write the discount
-- ---------------------------------------------------------------------------
--
-- save_order_items never names these columns, so ordinary edits leave them
-- alone; a new line always starts at 0. Changing what a discounted line is
-- (its menu or price) is refused too, since the discount was worked out
-- against them. Quantity may change: the discount is for the whole row and
-- stays within price * quantity as long as the row exists.

create or replace function public.guard_line_discount()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if coalesce(current_setting('app.member_benefit', true), '') = 'true' then
    return new;
  end if;

  if tg_op = 'INSERT' then
    if new.discount_amount <> 0 or new.discount_kind is not null then
      raise exception 'Diskon member hanya bisa dipasang lewat panel member'
        using errcode = '42501';
    end if;
    return new;
  end if;

  if new.discount_amount is distinct from old.discount_amount
     or new.discount_kind is distinct from old.discount_kind then
    raise exception 'Diskon member hanya bisa diubah lewat panel member'
      using errcode = '42501';
  end if;

  if old.discount_kind is not null
     and (new.menu_id is distinct from old.menu_id
          or new.price is distinct from old.price) then
    raise exception 'Hapus dulu diskon member pada item ini sebelum menggantinya'
      using errcode = '42501';
  end if;

  return new;
end;
$$;

revoke all on function public.guard_line_discount() from public, anon, authenticated;

drop trigger if exists guard_line_discount on public.order_items;
create trigger guard_line_discount
  before insert or update on public.order_items
  for each row execute function public.guard_line_discount();

-- ---------------------------------------------------------------------------
-- 4. The paid-order lock covers the discount
-- ---------------------------------------------------------------------------
--
-- The body of 20260912091000 with discount_amount and discount_kind added to
-- both frozen-column lists: what a paid line was discounted by is part of what
-- was charged.

create or replace function public.prevent_locked_order_item_change()
returns trigger
language plpgsql
set search_path = public
as $$
declare
  v_order_id bigint;
  v_status   text;
  v_round    integer;
  v_locked   boolean;
begin
  if coalesce(current_setting('app.pin_verified', true), '') = 'true' then
    if tg_op = 'DELETE' then return old; else return new; end if;
  end if;

  if tg_op = 'DELETE' then
    v_order_id := old.order_id;
  else
    v_order_id := new.order_id;
  end if;

  select status, reopen_seq into v_status, v_round
  from public.orders where id = v_order_id;

  if v_status is null or v_status not in ('paid', 'cancelled') then
    select exists (
      select 1 from public.order_payments p
      where p.order_id = v_order_id
        and p.reopen_seq = v_round
        and p.customer_num = case when tg_op = 'DELETE'
                                  then old.customer_num
                                  else new.customer_num end
    ) into v_locked;

    if tg_op = 'UPDATE' and not v_locked then
      select exists (
        select 1 from public.order_payments p
        where p.order_id = old.order_id
          and p.reopen_seq = v_round
          and p.customer_num = old.customer_num
      ) into v_locked;
    end if;

    if not v_locked then
      if tg_op = 'DELETE' then return old; else return new; end if;
    end if;

    if tg_op = 'UPDATE'
       and new.order_id           is not distinct from old.order_id
       and new.menu_id            is not distinct from old.menu_id
       and new.name               is not distinct from old.name
       and new.price              is not distinct from old.price
       and new.quantity           is not distinct from old.quantity
       and new.is_cancelled       is not distinct from old.is_cancelled
       and new.is_stock_deducted  is not distinct from old.is_stock_deducted
       and new.stock_deducted_qty is not distinct from old.stock_deducted_qty
       and new.customer_num       is not distinct from old.customer_num
       and new.discount_amount    is not distinct from old.discount_amount
       and new.discount_kind      is not distinct from old.discount_kind
    then
      return new;
    end if;

    raise exception
      'Customer % on order % has already paid; their items cannot be changed',
      case when tg_op = 'DELETE' then old.customer_num else new.customer_num end,
      v_order_id
      using errcode = '42501';
  end if;

  if tg_op = 'UPDATE'
     and new.order_id           is not distinct from old.order_id
     and new.menu_id            is not distinct from old.menu_id
     and new.name               is not distinct from old.name
     and new.price              is not distinct from old.price
     and new.quantity           is not distinct from old.quantity
     and new.is_cancelled       is not distinct from old.is_cancelled
     and new.is_stock_deducted  is not distinct from old.is_stock_deducted
     and new.stock_deducted_qty is not distinct from old.stock_deducted_qty
     and new.customer_num       is not distinct from old.customer_num
     and new.discount_amount    is not distinct from old.discount_amount
     and new.discount_kind      is not distinct from old.discount_kind
  then
    return new;
  end if;

  raise exception
    'Order % is already %; its items cannot be changed without manager approval',
    v_order_id, v_status
    using errcode = '42501';
end;
$$;

-- ---------------------------------------------------------------------------
-- 5. The sales report, net of line discounts
-- ---------------------------------------------------------------------------
--
-- The body of 20261017100100 with these changes, all of which leave an order
-- without line discounts exactly where it was:
--
--   lines.line_discount   order_items.discount_amount
--   lines.net             (gross - line_discount) less the order's %
--   order_money           the % and tax apply to gross - line_discount
--   summary.line_discount new: rupiah given away by member benefits
--   summary.discount      now the order-% portion only, so
--                         gross - line_discount - discount = net
--   items[].line_discount new, per menu item
--   items[].free_qty      new: rows on this item carrying a reward, birthday
--                         or welcome benefit (each covers one portion)
--
-- `gross` stays price * quantity everywhere, charts included: it is what the
-- menu says was sold.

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
                select sum(mi.quantity * s.price_per_unit)
                from menu_ingredients mi
                join stock s on s.id = mi.stock_id
                where mi.menu_id = m.id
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

revoke all on function public.owner_orders(date, date, text, text, integer, integer) from public, anon;
grant execute on function public.owner_orders(date, date, text, text, integer, integer) to authenticated;
