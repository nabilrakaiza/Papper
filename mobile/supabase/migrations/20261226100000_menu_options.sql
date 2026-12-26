-- A sauce, a syrup or a topping that has run out, without switching off the
-- whole menu.
--
--   cashier ── Ketersediaan ──▶ set_menu_option_available ──▶ menu_options
--                                                                │
--   customer page ◀── qr_menu (options_out) ─────────────────────┤ grey, "Habis"
--                 ──▶ submit_table_order (options per line) ─────┘ refused if out
--
-- The choices themselves stay in the page (CHOICES in public/pesan/app.js),
-- which names each one by the id used here. An option is shared: Mushroom is
-- one switch for every steak that offers it. A new choice that can run out
-- needs a row here and the same id in the page.
--
-- SAFE WITH OLDER CLIENTS, in either order: the older page never reads
-- `options_out` and sends no `options`; the older submit_table_order never
-- reads `options`. Such an order just goes through unchecked, as before.

create table if not exists public.menu_options (
  id text primary key check (id ~ '^[a-z0-9-]{1,40}$'),
  group_name text not null,
  name text not null,
  sort integer not null,
  available boolean not null default true,
  updated_at timestamptz not null default now(),
  updated_by uuid references public.profiles(id) on delete set null
);

comment on table public.menu_options is
  'Sauces, syrups and toppings a customer picks on the QR page, each with its own Habis switch. See docs/database.md#menu-options.';

insert into public.menu_options (id, group_name, name, sort) values
  ('saus-mushroom',      'Saus steak', 'Mushroom', 10),
  ('saus-black-pepper',  'Saus steak', 'Black Pepper', 11),
  ('saus-barbeque',      'Saus steak', 'Barbeque', 12),
  ('sirup-vanilla',      'Sirup Flavoured Latte', 'Vanilla', 20),
  ('sirup-caramel',      'Sirup Flavoured Latte', 'Caramel', 21),
  ('sirup-hazelnut',     'Sirup Flavoured Latte', 'Hazelnut', 22),
  ('sirup-banana',       'Sirup Flavoured Latte', 'Banana', 23),
  ('sirup-cotton-candy', 'Sirup Flavoured Latte', 'Cotton Candy', 24),
  ('sirup-butterscotch', 'Sirup Flavoured Latte', 'Butterscotch', 25),
  ('sirup-rum',          'Sirup Flavoured Latte', 'Rum', 26),
  ('topping-coklat',     'Topping pastry', 'Coklat', 30),
  ('topping-keju',       'Topping pastry', 'Keju', 31)
on conflict (id) do nothing;

alter table public.menu_options enable row level security;
revoke all on public.menu_options from public, anon, authenticated;
grant select on public.menu_options to authenticated;
grant all on public.menu_options to service_role;

drop policy if exists "Staff read menu options" on public.menu_options;
create policy "Staff read menu options" on public.menu_options
  for select to authenticated using ((select public.app_role()) is not null);

drop trigger if exists reject_owner_writes on public.menu_options;
create trigger reject_owner_writes
  before insert or update or delete on public.menu_options
  for each statement execute function public.reject_owner_writes();

-- So a switch moved on one tablet moves on the others.
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (
       select 1 from pg_publication_tables
       where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'menu_options'
     )
  then
    alter publication supabase_realtime add table public.menu_options;
  end if;
end $$;

-- Sets rather than flips: a second tap, or two tablets at once, cannot turn it
-- back by accident.
create or replace function public.set_menu_option_available(p_id text, p_available boolean)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(public.caller_role(), '') not in ('cashier', 'admin', 'superadmin') then
    raise exception 'Only a cashier or an admin can change this' using errcode = '42501';
  end if;
  if p_available is null then
    return jsonb_build_object('ok', false, 'reason', 'invalid');
  end if;

  update public.menu_options
  set available = p_available, updated_at = now(), updated_by = auth.uid()
  where id = p_id;

  if not found then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;
  return jsonb_build_object('ok', true);
end;
$$;

revoke all on function public.set_menu_option_available(text, boolean) from public, anon, authenticated;
grant execute on function public.set_menu_option_available(text, boolean) to authenticated;

-- ---------------------------------------------------------------------------
-- The customer's page
-- ---------------------------------------------------------------------------

-- Latest body (20261224150000), with `options_out`. CREATE OR REPLACE keeps
-- the grants.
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

  select t.id, t.label, a.name as area into v_table
  from public.tables t
  left join public.table_areas a on a.id = t.area_id
  where t.token = p_token and t.is_active;

  if not found then
    return jsonb_build_object('ok', false, 'reason', 'invalid_table');
  end if;

  select * into v_settings from public.qr_settings where id;

  return jsonb_build_object(
    'ok', true,
    'table_label', v_table.label,
    'table_area', v_table.area,
    'enabled', v_settings.enabled,
    'open', public.qr_is_open(),
    'opens_at', to_char(v_settings.opens_at, 'HH24:MI'),
    'closes_at', to_char(v_settings.closes_at, 'HH24:MI'),
    -- Whether staff have opened this table. The page shows it before the
    -- customer fills a cart; submit_table_order enforces it.
    'table_open', public.table_open_reason(v_table.id) is not null,
    -- Sauces, syrups and toppings marked Habis. The page greys them out.
    'options_out', coalesce((
      select jsonb_agg(o.id order by o.sort) from public.menu_options o where not o.available
    ), '[]'::jsonb),
    'menu', coalesce((
      select jsonb_agg(
        jsonb_build_object('id', m.id, 'name', m.name, 'price', m.price, 'category', m.category)
          || jsonb_strip_nulls(jsonb_build_object('description', d.description, 'photo', d.photo))
        order by m.category, m.name
      )
      from public.menus m
      left join public.menu_details d on d.menu_id = m.id
      where m.is_active and m.available
        and not public.is_membership_menu(m.id)
    ), '[]'::jsonb)
  );
end;
$$;

-- Latest body (20261212100300), refusing a line whose choice has run out.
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
  v_out record;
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
       or (v_elem ? 'options' and jsonb_typeof(v_elem -> 'options') <> 'array')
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

    -- What was picked for it. The page names each choice by its id, next to the
    -- note the kitchen reads. An older page sends none and is not checked; an
    -- id this table does not have is ignored, so the page may ask first.
    select o.id, o.name into v_out
    from public.menu_options o
    where not o.available
      and o.id in (select x from jsonb_array_elements_text(coalesce(v_elem -> 'options', '[]'::jsonb)) x)
    order by o.sort
    limit 1;

    if found then
      return jsonb_build_object('ok', false, 'reason', 'option_unavailable',
        'menu_id', v_menu_id, 'option', v_out.id, 'option_name', v_out.name);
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
