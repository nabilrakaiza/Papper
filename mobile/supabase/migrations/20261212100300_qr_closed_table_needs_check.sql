-- A customer who scans the QR at a table staff have not opened (Buka meja) can
-- now still send their order. It is no longer refused with `table_closed`:
-- it goes into the cashier's queue like any other, marked table_was_open =
-- false, and the queue shows "Meja belum dibuka · cek dulu" so the cashier
-- confirms the customer is really at that table before accepting.
--
-- What still bounds a photographed sticker: every request waits for a
-- cashier, and the limits are unchanged (two pending per table, six per 15
-- minutes, 30 across the cafe). Buka meja now decides how much the cashier
-- can trust a request, not whether it arrives.
--
-- Latest body of submit_table_order (20261212100200) with the gate swapped
-- for the flag. CREATE OR REPLACE keeps the anon grant.

alter table public.table_requests
  add column if not exists table_was_open boolean not null default true;

CREATE OR REPLACE FUNCTION public.submit_table_order(p_token text, p_items jsonb, p_customer_name text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_table record;
  v_settings record;
  v_elem jsonb;
  v_menu record;
  v_menu_id bigint;
  v_qty integer;
  v_total integer := 0;
  v_request record;
  v_lines jsonb := '[]'::jsonb;
  v_was_open boolean;
begin
  if p_token is null or length(p_token) > 64 then
    return jsonb_build_object('ok', false, 'reason', 'invalid_table');
  end if;

  -- Locking the table row serialises submissions from the same table, so two
  -- phones submitting at once cannot both pass the pending-count check.
  select id, label into v_table
  from public.tables
  where token = p_token and is_active
  for update;

  if not found then
    return jsonb_build_object('ok', false, 'reason', 'invalid_table');
  end if;

  perform public.expire_stale_table_requests();

  select * into v_settings from public.qr_settings where id;
  if not v_settings.enabled then
    return jsonb_build_object('ok', false, 'reason', 'paused');
  end if;
  if not public.qr_is_open() then
    return jsonb_build_object('ok', false, 'reason', 'closed',
      'opens_at', to_char(v_settings.opens_at, 'HH24:MI'),
      'closes_at', to_char(v_settings.closes_at, 'HH24:MI'));
  end if;

  -- A table nobody has opened still takes the order, flagged, so the cashier
  -- checks the customer is really there before accepting it (the queue
  -- shows "Meja belum dibuka"). It used to be refused outright.
  v_was_open := public.table_open_reason(v_table.id) is not null;

  -- Limits. Each bounds what one photographed sticker can do to the till: the
  -- queue for a table holds at most two at once, a table can send at most six
  -- in 15 minutes, and the whole cafe at most 30 waiting, whatever happens.
  if (select count(*) from public.table_requests
      where table_id = v_table.id and status = 'pending') >= 2 then
    return jsonb_build_object('ok', false, 'reason', 'too_many_pending');
  end if;

  if (select count(*) from public.table_requests
      where table_id = v_table.id and created_at > now() - interval '15 minutes') >= 6 then
    return jsonb_build_object('ok', false, 'reason', 'rate_limited');
  end if;

  if (select count(*) from public.table_requests where status = 'pending') >= 30 then
    return jsonb_build_object('ok', false, 'reason', 'busy');
  end if;

  -- The cart: 1–20 lines, 1–20 of each, at most 50 items in all.
  if p_items is null or jsonb_typeof(p_items) <> 'array'
     or jsonb_array_length(p_items) not between 1 and 20 then
    return jsonb_build_object('ok', false, 'reason', 'invalid_items');
  end if;

  for v_elem in select value from jsonb_array_elements(p_items)
  loop
    if jsonb_typeof(v_elem) <> 'object'
       or jsonb_typeof(v_elem -> 'menu_id') <> 'number'
       or jsonb_typeof(v_elem -> 'quantity') <> 'number'
       or (v_elem ? 'note' and jsonb_typeof(v_elem -> 'note') not in ('string', 'null'))
    then
      return jsonb_build_object('ok', false, 'reason', 'invalid_items');
    end if;

    -- Whole numbers only; a quantity of 1.5 is not "1".
    if (v_elem ->> 'menu_id') !~ '^[0-9]{1,18}$' or (v_elem ->> 'quantity') !~ '^[0-9]{1,2}$' then
      return jsonb_build_object('ok', false, 'reason', 'invalid_items');
    end if;

    v_menu_id := (v_elem ->> 'menu_id')::bigint;
    v_qty := (v_elem ->> 'quantity')::integer;

    if v_qty not between 1 and 20 then
      return jsonb_build_object('ok', false, 'reason', 'invalid_items');
    end if;

    v_total := v_total + v_qty;
    if v_total > 50 then
      return jsonb_build_object('ok', false, 'reason', 'too_many_items');
    end if;

    -- Name and price from the menu, as it stands now. Anything else the client
    -- put in the element is never read.
    select id, name, price into v_menu
    from public.menus
    where id = v_menu_id and is_active and available;

    -- The membership is sold at the till, where the cashier links the member
    -- it is for; it is never ordered from a table.
    if not found or public.is_membership_menu(v_menu.id) then
      return jsonb_build_object('ok', false, 'reason', 'unavailable', 'menu_id', v_menu_id);
    end if;

    v_lines := v_lines || jsonb_build_object(
      'menu_id', v_menu.id,
      'name', v_menu.name,
      'price', v_menu.price,
      'quantity', v_qty,
      'note', public.clean_customer_text(v_elem ->> 'note', 120)
    );
  end loop;

  insert into public.table_requests (table_id, customer_name, table_was_open)
  values (v_table.id, public.clean_customer_text(p_customer_name, 40), v_was_open)
  returning id, public_id into v_request;

  insert into public.table_request_items (request_id, menu_id, name, price, quantity, note)
  select v_request.id,
         (l ->> 'menu_id')::bigint,
         l ->> 'name',
         (l ->> 'price')::integer,
         (l ->> 'quantity')::integer,
         l ->> 'note'
  from jsonb_array_elements(v_lines) l;

  return jsonb_build_object('ok', true, 'request_id', v_request.public_id, 'status', 'pending',
    'table_was_open', v_was_open);
end;
$function$
;
