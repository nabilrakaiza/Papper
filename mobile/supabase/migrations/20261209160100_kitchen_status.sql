-- Kitchen status per menu line, the kitchen/bar monitor role, and combining
-- tables.
--
-- `order_items.is_sent` says a line has been printed for the kitchen or bar,
-- but not when, and nothing said whether it ever reached the table. Three
-- screens now need both: the kitchen/bar monitor (which marks lines served),
-- the cashier's order cards (status per round, the 20-minute alarm), and the
-- customer's QR page (docs/architecture.md#kitchen-status).
--
-- Status is never stored. Each line is unprinted, cooking (printed, not
-- served) or served, and the round and order statuses are counted from that,
-- so they cannot drift from the lines they describe.
--
-- Sections:
--   1. sent_at / served_at / served_by on order_items, owned by a trigger
--   2. mark_items_served
--   3. the `kitchen` role: reject_owner_writes widened to refuse its writes
--   4. merge_orders ("Gabung meja")
--   5. table_request_status: the customer's page sees its own items' status

-- ---------------------------------------------------------------------------
-- 1. Per-line times
-- ---------------------------------------------------------------------------
--
-- On the line rather than per print batch, because the monitor serves dishes,
-- not tickets: the drink goes out in two minutes and the steak in twenty.
--
-- The catch with columns on order_items is row carving. Dividing a line on a
-- split bill updates the original row's quantity and inserts a fresh row for
-- the rest, through save_order_items, which knows nothing of these columns. So
-- the trigger below owns them outright:
--
--   * sent_at is set by the server the moment is_sent flips false → true, which
--     is what markItemsSent does after a ticket prints. A reprint (already
--     true) keeps the first time. No app change was needed to record it.
--   * A row INSERTED already sent is a carve, not a print: it copies all three
--     times from the row it was cut from — same order, round, dish, name and
--     note. save_order_items updates before it inserts, so that row is there.
--   * served_at / served_by change only inside mark_items_served, which sets a
--     transaction-local flag. Anything a client sends for any of the three is
--     overwritten, so a cashier cannot backdate a print or fake a service.
--
-- A "kitchen line" is therefore every row sharing (order, round, dish, name,
-- note): carved rows stay one line for the kitchen, exactly as the kitchen
-- ticket prints them.
--
-- No backfill. Lines printed before this ran have no sent_at, show no timer
-- and never ring — starting a clock on food that went out hours ago would ring
-- every tablet at once.

alter table public.order_items
  add column if not exists sent_at timestamptz,
  add column if not exists served_at timestamptz,
  add column if not exists served_by uuid references public.profiles(id) on delete set null;

comment on column public.order_items.sent_at is
  'When this line''s kitchen/bar ticket first printed. Server-set; see stamp_kitchen_times().';
comment on column public.order_items.served_at is
  'When the line reached the table. Set only by mark_items_served().';

create index if not exists order_items_waiting_idx
  on public.order_items (sent_at)
  where served_at is null and is_sent and not is_cancelled;

create or replace function public.stamp_kitchen_times()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_src record;
begin
  if tg_op = 'UPDATE' then
    new.sent_at := old.sent_at;

    if coalesce(current_setting('app.kitchen_serving', true), '') <> 'true' then
      new.served_at := old.served_at;
      new.served_by := old.served_by;
    end if;

    -- The transition only. Stamping any sent row whose sent_at is null would
    -- start a clock on every pre-migration line the first time its note or
    -- payer is edited.
    if new.is_sent is true
       and old.is_sent is distinct from true
       and new.sent_at is null
    then
      new.sent_at := now();
    end if;

    return new;
  end if;

  new.sent_at := null;
  new.served_at := null;
  new.served_by := null;

  if new.is_sent is true then
    select o.sent_at, o.served_at, o.served_by
      into v_src
    from public.order_items o
    where o.order_id = new.order_id
      and o.print_batch = new.print_batch
      and o.menu_id is not distinct from new.menu_id
      and o.name = new.name
      and o.notes is not distinct from new.notes
      and o.is_sent
    order by o.sent_at nulls last, o.id
    limit 1;

    if found then
      new.sent_at := v_src.sent_at;
      new.served_at := v_src.served_at;
      new.served_by := v_src.served_by;
    end if;
  end if;

  return new;
end;
$$;

revoke all on function public.stamp_kitchen_times() from public, anon, authenticated;

drop trigger if exists stamp_kitchen_times on public.order_items;
create trigger stamp_kitchen_times
  before insert or update on public.order_items
  for each row execute function public.stamp_kitchen_times();

-- ---------------------------------------------------------------------------
-- 2. Marking a line served
-- ---------------------------------------------------------------------------
--
-- The monitor's one write, and the cashier's backup. Takes the ids of the rows
-- the screen shows as one line and widens them to the whole kitchen line, so a
-- line carved between payers cannot end up half served.
--
-- Printed, uncancelled lines only: an unprinted line has not reached the
-- kitchen, so it cannot have come back. p_served = false undoes a mis-tap.
--
-- The paid-order lock allows these columns (they are not in its frozen list),
-- so a takeaway paid up front is still served afterwards.

create or replace function public.mark_items_served(
  p_order_id bigint,
  p_item_ids bigint[],
  p_served boolean default true
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_status text;
  v_count integer;
begin
  if coalesce(public.caller_role(), '') not in ('cashier', 'admin', 'superadmin', 'kitchen') then
    raise exception 'Only staff can mark food as served' using errcode = '42501';
  end if;

  select status into v_status from public.orders where id = p_order_id;
  if not found or v_status = 'cancelled' then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;

  if not exists (
    select 1 from public.order_items
    where order_id = p_order_id and id = any (coalesce(p_item_ids, '{}'))
  ) then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;

  perform set_config('app.kitchen_serving', 'true', true);

  update public.order_items r
  set served_at = case when p_served then coalesce(r.served_at, now()) else null end,
      served_by = case when p_served then coalesce(r.served_by, auth.uid()) else null end
  where r.order_id = p_order_id
    and r.is_sent
    and not r.is_cancelled
    and exists (
      select 1 from public.order_items s
      where s.order_id = p_order_id
        and s.id = any (p_item_ids)
        and s.print_batch = r.print_batch
        and s.menu_id is not distinct from r.menu_id
        and s.name = r.name
        and s.notes is not distinct from r.notes
    );

  get diagnostics v_count = row_count;

  perform set_config('app.kitchen_serving', '', true);

  if v_count = 0 then
    return jsonb_build_object('ok', false, 'reason', 'not_sent');
  end if;

  return jsonb_build_object('ok', true, 'updated', v_count);
end;
$$;

revoke all on function public.mark_items_served(bigint, bigint[], boolean) from public, anon, authenticated;
grant execute on function public.mark_items_served(bigint, bigint[], boolean) to authenticated;

-- ---------------------------------------------------------------------------
-- 3. The kitchen/bar monitor role
-- ---------------------------------------------------------------------------
--
-- One account on a tablet by the kitchen and bar. Its job is to watch what has
-- been printed and mark dishes served; it takes no money, edits no lines,
-- touches no stock. The write policies on orders, order_items and payments let
-- any signed-in account write, and the definer RPCs check little about the
-- caller, so — exactly as for the owner — the fence is the statement trigger
-- that already sits on every table a till writes to. It now refuses `kitchen`
-- too, except for the flag mark_items_served raises for its own update.
--
-- The QR functions (accept, reject, pause, tables) check caller_role() for
-- cashier/admin/superadmin, and merge_orders below does the same, so the
-- kitchen account is outside those as well.
--
-- Reads are not narrowed: it sees what a cashier sees. See docs/security.md.

create or replace function public.reject_owner_writes()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_role text;
begin
  select role into v_role from public.profiles where id = auth.uid();

  if v_role = 'owner' then
    raise exception 'Akun owner hanya dapat melihat data.'
      using errcode = '42501';
  end if;

  if v_role = 'kitchen'
     and coalesce(current_setting('app.kitchen_serving', true), '') <> 'true'
  then
    raise exception 'Akun dapur hanya dapat menandai menu sudah diantar.'
      using errcode = '42501';
  end if;

  return null;
end;
$$;

revoke all on function public.reject_owner_writes() from public, anon, authenticated;

comment on column public.profiles.role is
  '''cashier'' (default), ''admin'', ''superadmin'', ''owner'' or ''kitchen''. See docs/security.md#role-model.';

-- ---------------------------------------------------------------------------
-- 4. Combining tables
-- ---------------------------------------------------------------------------
--
-- A big group spread over two tables pays one bill. Each table already has its
-- own open order, so the source's lines move onto the target in one
-- transaction and the emptied source is deleted.
--
-- Rounds are renumbered after the target's, so the source's round 1 becomes
-- (say) round 3 — a reprint would otherwise merge two different tickets. Every
-- other column rides along on the UPDATE: printed, served, stock already taken.
-- Nothing is deducted or returned.
--
-- Refused, rather than guessed at, when:
--   * either order is not open, or is a correction (money already taken);
--   * either has any payment row — a split bill has started, and payer
--     numbers from two orders would collide;
--   * the discount or tax differ, since one bill can carry only one of each;
--   * the source has override-log rows — deleting it would break that FK and
--     lose the audit trail.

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
      table_id = coalesce(v_dst.table_id, v_src.table_id)
  where id = p_target;

  delete from public.orders where id = p_source;

  return jsonb_build_object('ok', true, 'order_id', p_target, 'moved', v_moved, 'offset', v_offset);
end;
$$;

revoke all on function public.merge_orders(bigint, bigint) from public, anon, authenticated;
grant execute on function public.merge_orders(bigint, bigint) to authenticated;

-- ---------------------------------------------------------------------------
-- 5. The customer's view of their own items
-- ---------------------------------------------------------------------------
--
-- Re-created from 20261209160000 with a `kitchen` block once the request is
-- accepted. Each requested item is matched to its kitchen line by (order,
-- round, dish, note) — the round is recorded on the request at accept and
-- renumbered by merge_orders — and reported as:
--
--   waiting  accepted, ticket not printed yet
--   cooking  printed, not served
--   served
--   changed  the cashier has since cancelled or removed it
--
-- Only this request's items, by name and quantity, are returned: nothing from
-- the rest of the order, no other table, no prices beyond what the customer
-- sent. `paid` tells the page it can stop polling.

create or replace function public.table_request_status(p_token text, p_request_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_req record;
  v_order_status text;
begin
  if p_token is null or length(p_token) > 64 or p_request_id is null then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;

  perform public.expire_stale_table_requests();

  -- Both the token and the request id: a request id alone, seen over someone's
  -- shoulder, is not enough to read what another table ordered.
  select r.id, r.status, r.created_at, r.handled_at, r.reject_reason,
         r.order_id, r.print_batch, t.label
    into v_req
  from public.table_requests r
  join public.tables t on t.id = r.table_id
  where r.public_id = p_request_id
    and t.token = p_token;

  if not found then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;

  if v_req.status = 'accepted' and v_req.order_id is not null then
    select status into v_order_status from public.orders where id = v_req.order_id;
  end if;

  return jsonb_build_object(
    'ok', true,
    'status', v_req.status,
    'table_label', v_req.label,
    'created_at', v_req.created_at,
    'handled_at', v_req.handled_at,
    'reject_reason', v_req.reject_reason,
    'paid', coalesce(v_order_status = 'paid', false),
    'items', coalesce((
      select jsonb_agg(jsonb_build_object(
        'name', i.name,
        'price', i.price,
        'quantity', i.quantity,
        'note', i.note,
        'kitchen', case
          when v_req.status <> 'accepted' or v_order_status is null then null
          else (
            select case
              when count(*) filter (where not o.is_cancelled) = 0 then 'changed'
              when bool_or(not o.is_sent and not o.is_cancelled) then 'waiting'
              when bool_or(o.served_at is null and not o.is_cancelled) then 'cooking'
              else 'served'
            end
            from public.order_items o
            where o.order_id = v_req.order_id
              and o.print_batch = v_req.print_batch
              and o.menu_id = i.menu_id
              and o.notes is not distinct from i.note
          )
        end
      ) order by i.id)
      from public.table_request_items i
      where i.request_id = v_req.id
    ), '[]'::jsonb)
  );
end;
$$;

revoke all on function public.table_request_status(text, uuid) from public, anon, authenticated;
grant execute on function public.table_request_status(text, uuid) to anon, authenticated;
