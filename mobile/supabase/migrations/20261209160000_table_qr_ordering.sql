-- Table QR ordering.
--
-- A customer scans the QR on their table, picks from the menu and sends an
-- order. Nothing they send goes near `orders`: it lands in `table_requests`, a
-- staging queue, and only becomes part of an order when a cashier accepts it
-- (an owner decision — every QR order is looked at before the kitchen sees it).
-- Accepting merges it into the table's open order, or opens one, through the
-- same order_items rows and the same deduct_stock_for_order the till uses, so
-- stock, kitchen printing, split bill and payment work unchanged.
--
-- WHO CAN DO WHAT
--
-- The customer is `anon`: no session, holding only the publishable key that
-- already ships in the APK. `anon` gets no table privilege here at all — it can
-- execute exactly three functions, each of which takes the table's token:
--
--   qr_menu               the active, available menu (id, name, price, category)
--   submit_table_order    put a request in the queue
--   table_request_status  read back one request it made
--
-- The token is the whole credential. It is 128 random bits, so it cannot be
-- guessed, but it is printed on a sticker anyone can photograph — which is why
-- a superadmin can regenerate it, and why submissions are capped per table and
-- overall (see submit_table_order). Prices and names always come from `menus`;
-- whatever the client sends besides menu ids, quantities and notes is ignored.
--
-- Staff (cashier, admin, superadmin) read the queue directly, through RLS, and
-- change it only through the definer functions below. The owner reads, and is
-- refused every write by reject_owner_writes as on every other table.
--
-- See docs/security.md#table-qr-ordering for the threat model.

-- ---------------------------------------------------------------------------
-- 1. Who is calling
-- ---------------------------------------------------------------------------
--
-- The caller's role, or NULL for anon / a JWT with no profile. Called only from
-- the definer functions below, which run as the owner and so need no grant.

create or replace function public.caller_role()
returns text
language sql
stable
security definer
set search_path = public
as $$
  select role from public.profiles where id = auth.uid();
$$;

revoke all on function public.caller_role() from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 2. Tables (the furniture)
-- ---------------------------------------------------------------------------

create or replace function public.new_table_token()
returns text
language sql
volatile
set search_path = public, extensions
as $$
  -- 16 random bytes as URL-safe base64 without padding: 22 characters, safe
  -- in a query string without escaping.
  select rtrim(translate(encode(extensions.gen_random_bytes(16), 'base64'), '+/', '-_'), '=');
$$;

revoke all on function public.new_table_token() from public, anon, authenticated;

create table if not exists public.tables (
  id bigint generated always as identity primary key,
  label text not null check (length(btrim(label)) between 1 and 40),
  token text not null default public.new_table_token(),
  is_active boolean not null default true,
  created_at timestamptz not null default now()
);

-- "Meja 5" and "meja 5 " are the same table to a person.
create unique index if not exists tables_label_ci_key on public.tables (lower(btrim(label)));
create unique index if not exists tables_token_key on public.tables (token);

comment on table public.tables is
  'Dining tables with the token their QR code carries. The token is readable only through list_tables_with_tokens (superadmin). See docs/security.md#table-qr-ordering.';

-- ---------------------------------------------------------------------------
-- 3. Settings: on/off and opening hours
-- ---------------------------------------------------------------------------

create table if not exists public.qr_settings (
  id boolean primary key default true check (id),
  enabled boolean not null default true,
  -- Asia/Jakarta wall-clock times. closes_at earlier than opens_at means the
  -- window runs past midnight; equal means open around the clock.
  opens_at time not null default '10:00',
  closes_at time not null default '22:00',
  updated_at timestamptz not null default now(),
  updated_by uuid references public.profiles(id) on delete set null
);

insert into public.qr_settings (id) values (true) on conflict (id) do nothing;

create or replace function public.qr_is_open()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select case
    when s.opens_at = s.closes_at then true
    when s.opens_at < s.closes_at then t >= s.opens_at and t < s.closes_at
    else t >= s.opens_at or t < s.closes_at
  end
  from public.qr_settings s,
       lateral (select (now() at time zone 'Asia/Jakarta')::time as t) now_t
  where s.id;
$$;

revoke all on function public.qr_is_open() from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 4. The queue
-- ---------------------------------------------------------------------------

create table if not exists public.table_requests (
  id bigint generated always as identity primary key,
  -- What the customer's page polls with. Separate from `id` so request ids,
  -- which are sequential, say nothing to someone holding one of them.
  public_id uuid not null default gen_random_uuid() unique,
  table_id bigint not null references public.tables(id),
  customer_name text check (customer_name is null or length(customer_name) <= 40),
  status text not null default 'pending'
    check (status in ('pending', 'accepted', 'rejected', 'expired')),
  created_at timestamptz not null default now(),
  handled_at timestamptz,
  handled_by uuid references public.profiles(id) on delete set null,
  -- The order an accepted request was merged into.
  order_id bigint references public.orders(id) on delete set null,
  -- The round (print_batch) its lines went into, so the customer's page can
  -- find them again. merge_orders renumbers it along with the lines.
  print_batch integer,
  reject_reason text check (reject_reason is null or length(reject_reason) <= 120)
);

create index if not exists table_requests_status_created_idx
  on public.table_requests (status, created_at);
create index if not exists table_requests_table_created_idx
  on public.table_requests (table_id, created_at);

create table if not exists public.table_request_items (
  id bigint generated always as identity primary key,
  request_id bigint not null references public.table_requests(id) on delete cascade,
  menu_id bigint not null references public.menus(id),
  -- Copied from `menus` when the request is made, never from the client.
  name text not null,
  price integer not null check (price > 0),
  quantity integer not null check (quantity between 1 and 20),
  note text check (note is null or length(note) <= 120)
);

create index if not exists table_request_items_request_idx
  on public.table_request_items (request_id);

-- Which table an order belongs to, when it came from (or was joined by) a QR
-- request. Lets the cashier's accept dialog find the table's open order without
-- matching on the free-text seat.
alter table public.orders
  add column if not exists table_id bigint references public.tables(id) on delete set null;

-- ---------------------------------------------------------------------------
-- 5. Privileges and RLS
-- ---------------------------------------------------------------------------
--
-- Default privileges hand `authenticated` everything on a new table, so start
-- from nothing and grant reads only. No write grant anywhere: every write goes
-- through a definer function that checks the caller's role.

alter table public.tables enable row level security;
alter table public.qr_settings enable row level security;
alter table public.table_requests enable row level security;
alter table public.table_request_items enable row level security;

revoke all on public.tables, public.qr_settings, public.table_requests, public.table_request_items
  from public, anon, authenticated;

-- Column grant: the token is left out, so `select *` on tables fails for a
-- client and `select id, label` works. Same reasoning as profiles.pin_hash.
grant select (id, label, is_active, created_at) on public.tables to authenticated;
grant select on public.qr_settings, public.table_requests, public.table_request_items to authenticated;

grant all on public.tables, public.qr_settings, public.table_requests, public.table_request_items
  to service_role;

drop policy if exists "Staff read tables" on public.tables;
create policy "Staff read tables" on public.tables
  for select to authenticated using (true);

drop policy if exists "Staff read qr settings" on public.qr_settings;
create policy "Staff read qr settings" on public.qr_settings
  for select to authenticated using (true);

drop policy if exists "Staff read table requests" on public.table_requests;
create policy "Staff read table requests" on public.table_requests
  for select to authenticated using (true);

drop policy if exists "Staff read table request items" on public.table_request_items;
create policy "Staff read table request items" on public.table_request_items
  for select to authenticated using (true);

do $$
declare
  t text;
begin
  foreach t in array array['tables', 'qr_settings', 'table_requests', 'table_request_items']
  loop
    execute format('drop trigger if exists reject_owner_writes on public.%I', t);
    execute format(
      'create trigger reject_owner_writes
         before insert or update or delete on public.%I
         for each statement execute function public.reject_owner_writes()',
      t
    );
  end loop;
end;
$$;

-- The cashier's queue listens for new requests. Guarded the same way as in
-- 20260906091500: the publication is dashboard-managed and absent on a bare
-- Postgres, and ADD TABLE errors on a table already in it.
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (
       select 1 from pg_publication_tables
       where pubname = 'supabase_realtime'
         and schemaname = 'public'
         and tablename = 'table_requests'
     )
  then
    alter publication supabase_realtime add table public.table_requests;
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 6. Expiry
-- ---------------------------------------------------------------------------
--
-- A request nobody has handled in 10 minutes is expired: by then the customer
-- has been told to call a waiter. Done lazily, by every function that reads or
-- writes the queue, rather than by pg_cron, which this project does not use.
-- The cashier screen hides anything older too, so nothing waits on this having
-- run.

create or replace function public.expire_stale_table_requests()
returns void
language sql
security definer
set search_path = public
as $$
  update public.table_requests
  set status = 'expired', handled_at = now()
  where status = 'pending'
    and created_at < now() - interval '10 minutes';
$$;

revoke all on function public.expire_stale_table_requests() from public, anon, authenticated;

-- Printable text only. Names and notes end up on an ESC/POS kitchen ticket, where
-- a control character is a printer command, not a letter.
create or replace function public.clean_customer_text(p_text text, p_max integer)
returns text
language sql
immutable
set search_path = public
as $$
  select nullif(left(btrim(regexp_replace(coalesce(p_text, ''), '[[:cntrl:]]+', ' ', 'g')), p_max), '');
$$;

revoke all on function public.clean_customer_text(text, integer) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 7. Anonymous functions (the customer's page)
-- ---------------------------------------------------------------------------
--
-- Each returns { ok: false, reason } rather than raising for anything the page
-- should explain, so the page can tell "QR no longer valid" from "closed".

create or replace function public.qr_menu(p_token text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_table record;
  v_settings record;
begin
  if p_token is null or length(p_token) > 64 then
    return jsonb_build_object('ok', false, 'reason', 'invalid_table');
  end if;

  select id, label into v_table
  from public.tables
  where token = p_token and is_active;

  if not found then
    return jsonb_build_object('ok', false, 'reason', 'invalid_table');
  end if;

  select * into v_settings from public.qr_settings where id;

  return jsonb_build_object(
    'ok', true,
    'table_label', v_table.label,
    'enabled', v_settings.enabled,
    'open', public.qr_is_open(),
    'opens_at', to_char(v_settings.opens_at, 'HH24:MI'),
    'closes_at', to_char(v_settings.closes_at, 'HH24:MI'),
    'menu', coalesce((
      select jsonb_agg(
        jsonb_build_object('id', m.id, 'name', m.name, 'price', m.price, 'category', m.category)
        order by m.category, m.name
      )
      from public.menus m
      where m.is_active and m.available
    ), '[]'::jsonb)
  );
end;
$$;

create or replace function public.submit_table_order(
  p_token text,
  p_items jsonb,
  p_customer_name text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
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

    if not found then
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

  insert into public.table_requests (table_id, customer_name)
  values (v_table.id, public.clean_customer_text(p_customer_name, 40))
  returning id, public_id into v_request;

  insert into public.table_request_items (request_id, menu_id, name, price, quantity, note)
  select v_request.id,
         (l ->> 'menu_id')::bigint,
         l ->> 'name',
         (l ->> 'price')::integer,
         (l ->> 'quantity')::integer,
         l ->> 'note'
  from jsonb_array_elements(v_lines) l;

  return jsonb_build_object('ok', true, 'request_id', v_request.public_id, 'status', 'pending');
end;
$$;

create or replace function public.table_request_status(p_token text, p_request_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_req record;
begin
  if p_token is null or length(p_token) > 64 or p_request_id is null then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;

  perform public.expire_stale_table_requests();

  -- Both the token and the request id: a request id alone, seen over someone's
  -- shoulder, is not enough to read what another table ordered.
  select r.id, r.status, r.created_at, r.handled_at, r.reject_reason, t.label
    into v_req
  from public.table_requests r
  join public.tables t on t.id = r.table_id
  where r.public_id = p_request_id
    and t.token = p_token;

  if not found then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;

  return jsonb_build_object(
    'ok', true,
    'status', v_req.status,
    'table_label', v_req.label,
    'created_at', v_req.created_at,
    'handled_at', v_req.handled_at,
    'reject_reason', v_req.reject_reason,
    'items', coalesce((
      select jsonb_agg(jsonb_build_object(
        'name', i.name, 'price', i.price, 'quantity', i.quantity, 'note', i.note
      ) order by i.id)
      from public.table_request_items i
      where i.request_id = v_req.id
    ), '[]'::jsonb)
  );
end;
$$;

revoke all on function public.qr_menu(text) from public, anon, authenticated;
revoke all on function public.submit_table_order(text, jsonb, text) from public, anon, authenticated;
revoke all on function public.table_request_status(text, uuid) from public, anon, authenticated;
grant execute on function public.qr_menu(text) to anon, authenticated;
grant execute on function public.submit_table_order(text, jsonb, text) to anon, authenticated;
grant execute on function public.table_request_status(text, uuid) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- 8. Staff functions (the cashier's queue)
-- ---------------------------------------------------------------------------

-- Accept a request: merge its lines into an open order (p_order_id) or open a
-- new one for the table (p_order_id null), deduct stock, mark it accepted.
--
-- One transaction, which is the point. addOrder is three round trips with no
-- transaction around them; here a shortage, a lock refusal or a second tablet
-- accepting the same request leaves nothing behind. The request row is locked
-- first, so a second accept waits and then finds it no longer pending.
--
-- Definer because the cashier has no write grant on table_requests. The order
-- writes still pass every order_items trigger (the paid-order lock, the
-- per-payer lock, the owner block) — definer bypasses RLS, not triggers.
create or replace function public.accept_table_request(
  p_request_id bigint,
  p_order_id bigint default null,
  p_force boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_req record;
  v_label text;
  v_order record;
  v_order_id bigint;
  v_check jsonb;
  v_max integer;
  v_batch integer;
  v_created boolean := false;
begin
  if coalesce(public.caller_role(), '') not in ('cashier', 'admin', 'superadmin') then
    raise exception 'Only staff can accept table requests' using errcode = '42501';
  end if;

  perform public.expire_stale_table_requests();

  select * into v_req from public.table_requests where id = p_request_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;
  if v_req.status <> 'pending' then
    return jsonb_build_object('ok', false, 'reason', 'not_pending', 'status', v_req.status);
  end if;

  select label into v_label from public.tables where id = v_req.table_id;

  -- The same question addOrder asks before writing: is there enough for this?
  -- Asked here so a "no" writes nothing and the cashier can choose to force.
  if not p_force then
    v_check := public.check_stock_for_order(coalesce((
      select jsonb_agg(jsonb_build_object('menu_id', menu_id, 'quantity', quantity))
      from public.table_request_items where request_id = v_req.id
    ), '[]'::jsonb));

    if jsonb_array_length(coalesce(v_check -> 'shortages', '[]'::jsonb)) > 0 then
      return jsonb_build_object('ok', false, 'reason', 'shortage', 'shortages', v_check -> 'shortages');
    end if;
  end if;

  if p_order_id is not null then
    select * into v_order from public.orders where id = p_order_id for update;

    if not found or v_order.status <> 'unpaid' then
      return jsonb_build_object('ok', false, 'reason', 'order_not_open');
    end if;
    -- A correction is settling money already taken; new food does not belong
    -- in it.
    if coalesce(v_order.reopen_seq, 0) > 0 then
      return jsonb_build_object('ok', false, 'reason', 'order_in_correction');
    end if;
    -- New lines land on payer 1. If payer 1 has already paid on a split bill,
    -- the per-payer lock would refuse them; say so instead of raising.
    if exists (
      select 1 from public.order_payments p
      where p.order_id = v_order.id
        and p.customer_num = 1
        and p.reopen_seq = coalesce(v_order.reopen_seq, 0)
    ) then
      return jsonb_build_object('ok', false, 'reason', 'payer_paid');
    end if;

    v_order_id := v_order.id;

    if v_order.table_id is null then
      update public.orders set table_id = v_req.table_id where id = v_order_id;
    end if;
  else
    insert into public.orders (customer_name, seat, discount, status, is_dine_in, table_id)
    values (coalesce(v_req.customer_name, v_label), v_label, 0, 'unpaid', true, v_req.table_id)
    returning id into v_order_id;

    v_created := true;
  end if;

  -- Join the newest batch if nothing in it has gone to the kitchen yet — a
  -- separate batch would leave those lines stranded on a ticket that never
  -- prints. Otherwise open the next one, so the kitchen ticket carries only
  -- what this request added.
  select coalesce(max(print_batch), 0) into v_max
  from public.order_items where order_id = v_order_id;

  if v_max = 0 then
    v_batch := 1;
  elsif exists (
    select 1 from public.order_items
    where order_id = v_order_id and print_batch = v_max and is_sent
  ) then
    v_batch := v_max + 1;
  else
    v_batch := v_max;
  end if;

  insert into public.order_items (
    order_id, menu_id, name, price, quantity,
    is_sent, is_cancelled, print_batch, notes, stock_deducted_qty, customer_num
  )
  select v_order_id, i.menu_id, i.name, i.price, i.quantity,
         false, false, v_batch, i.note, 0, 1
  from public.table_request_items i
  where i.request_id = v_req.id
  order by i.id;

  -- Raises 'Insufficient stock' if stock ran out since the check above and the
  -- cashier did not force; that rolls back everything, request included.
  perform public.deduct_stock_for_order(v_order_id::integer, p_force);

  update public.table_requests
  set status = 'accepted', handled_at = now(), handled_by = auth.uid(),
      order_id = v_order_id, print_batch = v_batch
  where id = v_req.id;

  return jsonb_build_object(
    'ok', true,
    'order_id', v_order_id,
    'print_batch', v_batch,
    'created', v_created
  );
end;
$$;

create or replace function public.reject_table_request(p_request_id bigint, p_reason text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_req record;
begin
  if coalesce(public.caller_role(), '') not in ('cashier', 'admin', 'superadmin') then
    raise exception 'Only staff can reject table requests' using errcode = '42501';
  end if;

  perform public.expire_stale_table_requests();

  select * into v_req from public.table_requests where id = p_request_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;
  if v_req.status <> 'pending' then
    return jsonb_build_object('ok', false, 'reason', 'not_pending', 'status', v_req.status);
  end if;

  update public.table_requests
  set status = 'rejected', handled_at = now(), handled_by = auth.uid(),
      reject_reason = public.clean_customer_text(p_reason, 120)
  where id = v_req.id;

  return jsonb_build_object('ok', true);
end;
$$;

-- Pause or resume QR ordering. Any staff account, because it is the cashier
-- who knows the kitchen is drowning.
create or replace function public.set_qr_ordering_enabled(p_enabled boolean)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(public.caller_role(), '') not in ('cashier', 'admin', 'superadmin') then
    raise exception 'Only staff can pause QR ordering' using errcode = '42501';
  end if;

  update public.qr_settings
  set enabled = coalesce(p_enabled, enabled), updated_at = now(), updated_by = auth.uid()
  where id;
end;
$$;

revoke all on function public.accept_table_request(bigint, bigint, boolean) from public, anon, authenticated;
revoke all on function public.reject_table_request(bigint, text) from public, anon, authenticated;
revoke all on function public.set_qr_ordering_enabled(boolean) from public, anon, authenticated;
grant execute on function public.accept_table_request(bigint, bigint, boolean) to authenticated;
grant execute on function public.reject_table_request(bigint, text) to authenticated;
grant execute on function public.set_qr_ordering_enabled(boolean) to authenticated;

-- ---------------------------------------------------------------------------
-- 9. Superadmin functions (managing tables)
-- ---------------------------------------------------------------------------

create or replace function public.list_tables_with_tokens()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if coalesce(public.caller_role(), '') <> 'superadmin' then
    raise exception 'Only a superadmin can read table QR tokens' using errcode = '42501';
  end if;

  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', id, 'label', label, 'token', token, 'is_active', is_active, 'created_at', created_at
    ) order by is_active desc, label)
    from public.tables
  ), '[]'::jsonb);
end;
$$;

create or replace function public.create_table(p_label text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row record;
  v_label text := public.clean_customer_text(p_label, 40);
begin
  if coalesce(public.caller_role(), '') <> 'superadmin' then
    raise exception 'Only a superadmin can add tables' using errcode = '42501';
  end if;
  if v_label is null then
    raise exception 'Table label is required' using errcode = '22023';
  end if;

  -- A duplicate label raises 23505 from tables_label_ci_key.
  insert into public.tables (label) values (v_label)
  returning id, label, token, is_active, created_at into v_row;

  return to_jsonb(v_row);
end;
$$;

-- NULL leaves a field as it is.
create or replace function public.update_table(p_id bigint, p_label text default null, p_is_active boolean default null)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_label text := public.clean_customer_text(p_label, 40);
begin
  if coalesce(public.caller_role(), '') <> 'superadmin' then
    raise exception 'Only a superadmin can change tables' using errcode = '42501';
  end if;

  update public.tables
  set label = coalesce(v_label, label),
      is_active = coalesce(p_is_active, is_active)
  where id = p_id;

  if not found then
    raise exception 'Table % not found', p_id using errcode = 'P0002';
  end if;
end;
$$;

-- A new token makes the old sticker dead at once. Anything still waiting from
-- the old one is rejected with it: if the token leaked, those are the requests
-- most likely to be someone else's.
create or replace function public.regenerate_table_token(p_id bigint)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_token text;
begin
  if coalesce(public.caller_role(), '') <> 'superadmin' then
    raise exception 'Only a superadmin can regenerate a table QR' using errcode = '42501';
  end if;

  update public.tables set token = public.new_table_token()
  where id = p_id
  returning token into v_token;

  if v_token is null then
    raise exception 'Table % not found', p_id using errcode = 'P0002';
  end if;

  update public.table_requests
  set status = 'rejected', handled_at = now(), handled_by = auth.uid(),
      reject_reason = 'QR meja diganti'
  where table_id = p_id and status = 'pending';

  return v_token;
end;
$$;

create or replace function public.update_qr_settings(
  p_enabled boolean default null,
  p_opens_at time default null,
  p_closes_at time default null
)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(public.caller_role(), '') <> 'superadmin' then
    raise exception 'Only a superadmin can change QR ordering hours' using errcode = '42501';
  end if;

  update public.qr_settings
  set enabled = coalesce(p_enabled, enabled),
      opens_at = coalesce(p_opens_at, opens_at),
      closes_at = coalesce(p_closes_at, closes_at),
      updated_at = now(),
      updated_by = auth.uid()
  where id;
end;
$$;

revoke all on function public.list_tables_with_tokens() from public, anon, authenticated;
revoke all on function public.create_table(text) from public, anon, authenticated;
revoke all on function public.update_table(bigint, text, boolean) from public, anon, authenticated;
revoke all on function public.regenerate_table_token(bigint) from public, anon, authenticated;
revoke all on function public.update_qr_settings(boolean, time, time) from public, anon, authenticated;
grant execute on function public.list_tables_with_tokens() to authenticated;
grant execute on function public.create_table(text) to authenticated;
grant execute on function public.update_table(bigint, text, boolean) to authenticated;
grant execute on function public.regenerate_table_token(bigint) to authenticated;
grant execute on function public.update_qr_settings(boolean, time, time) to authenticated;
