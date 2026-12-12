-- The customer's view of the whole table: "Pesanan meja ini".
--
-- Until now the QR page showed only what that phone had sent. The owner wants
-- the table to be the unit: everyone at it sees every item ordered for this
-- visit (from the QR or at the till), whether it is still waiting, cooking or
-- out, and the running bill.
--
-- table_bill(token) answers only while the table is open (table_open_reason),
-- so a photo of the sticker used later, or from another table, shows nothing.
-- "This visit" is:
--   * unpaid orders on the table created after its last Tutup meja (the same
--     orders that keep it open), and
--   * orders on it paid since then, and since its latest Buka meja: one of
--     two orders at the table, paid while the other is still open. Paying the last one closes the table
--     (20261212100600), so the next group never sees the previous bill.
--
-- What it returns is what the bill on the table would show: item names,
-- quantities, notes, line amounts, the discount and tax rates and the total
-- through order_total(). No payment methods, no member, no staff names. The
-- customer name on each order is included, since that is how the table tells
-- its orders apart.

create or replace function public.table_bill(p_token text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_table record;
begin
  if p_token is null or length(p_token) > 64 then
    return jsonb_build_object('ok', false, 'reason', 'invalid_table');
  end if;

  select id, label, opened_at, closed_at into v_table
  from public.tables
  where token = p_token and is_active;

  if not found then
    return jsonb_build_object('ok', false, 'reason', 'invalid_table');
  end if;

  if public.table_open_reason(v_table.id) is null then
    return jsonb_build_object('ok', true, 'open', false, 'table_label', v_table.label);
  end if;

  return jsonb_build_object(
    'ok', true,
    'open', true,
    'table_label', v_table.label,
    'orders', coalesce((
      select jsonb_agg(o.bill order by o.created_at)
      from (
        select ord.created_at,
          jsonb_build_object(
            'number', ord.daily_number,
            'customer_name', ord.customer_name,
            'status', ord.status,
            'discount', ord.discount,
            'tax', ord.tax,
            'lines', coalesce(lines.list, '[]'::jsonb),
            'subtotal', coalesce(lines.subtotal, 0),
            'total', public.order_total(coalesce(lines.subtotal, 0), ord.discount, ord.tax),
            'paid_amount', coalesce((
              select sum(p.amount) from public.order_payments p
              where p.order_id = ord.id and p.reopen_seq = ord.reopen_seq
            ), 0)
          ) as bill
        from public.orders ord
        left join lateral (
          select
            jsonb_agg(jsonb_build_object(
              'name', i.name,
              'quantity', i.quantity,
              'served_qty', case when i.served_at is not null then i.quantity else least(i.served_qty, i.quantity) end,
              'note', i.notes,
              'round', i.print_batch,
              'amount', i.price * i.quantity - coalesce(i.discount_amount, 0),
              'state', case
                when not i.is_sent then 'waiting'
                when i.served_at is not null then 'served'
                else 'cooking'
              end
            ) order by i.print_batch, i.id) as list,
            sum(i.price * i.quantity - coalesce(i.discount_amount, 0)) as subtotal
          from public.order_items i
          where i.order_id = ord.id
            and not i.is_cancelled
            and i.quantity > 0
        ) lines on true
        where ord.table_id = v_table.id
          and (
            (ord.status = 'unpaid'
              and ord.created_at > coalesce(v_table.closed_at, '-infinity'::timestamptz))
            -- Paid after the table's last close and its last Buka meja (which
            -- clears closed_at), and in any case within a few hours.
            or (ord.status = 'paid'
              and ord.paid_at > greatest(
                coalesce(v_table.closed_at, '-infinity'::timestamptz),
                coalesce(v_table.opened_at, '-infinity'::timestamptz),
                now() - interval '6 hours'))
          )
      ) o
    ), '[]'::jsonb)
  );
end;
$$;

revoke all on function public.table_bill(text) from public, anon, authenticated;
grant execute on function public.table_bill(text) to anon, authenticated;
