-- Menu photos and descriptions that admins manage themselves.
--
--   admin ── Storage API ──▶ bucket menu-photos: <menu id>/<random>.webp and -s.webp
--         └─ set_menu_photo / set_menu_description ──▶ menu_details
--                                                          │
--   customer page ◀── qr_menu (description, photo) ────────┘
--         └── the picture itself from the public bucket address
--
-- Until now both were files inside the customer page (public/pesan/details.js
-- and foto/), which only a website publish could change. Those files stay and
-- are still used wherever this table says nothing:
--
--   null   not set here: the page uses its own file, if it has one
--   ''     deliberately none: the page shows nothing, even if it has a file
--   text   this one
--
-- A separate table rather than columns on `menus`: admins may not write
-- `menus` (docs/security.md#role-model), and a new photo must not make every
-- tablet refetch the menu.
--
-- WHO CAN DO WHAT
--
-- Only admin and superadmin write, checked in three places: the two functions
-- below, the policies on storage.objects, and no write grant on the table.
-- Customers have no privilege on the table and cannot list the bucket; they
-- get the values through qr_menu and the pictures by their address.
--
-- SAFE WITH OLDER CLIENTS: qr_menu only gains two keys, which the older page
-- never reads.

create table if not exists public.menu_details (
  menu_id bigint primary key references public.menus(id) on delete cascade,
  description text check (length(description) <= 400),
  -- The large picture. The small one has the same name with "-s" before the
  -- extension. A changed photo always gets a new name, so both can be cached
  -- for a year.
  photo text check (
    photo = '' or (photo ~ '^[0-9]+/[0-9a-f]{32}\.(webp|jpg)$' and split_part(photo, '/', 1) = menu_id::text)
  ),
  updated_at timestamptz not null default now(),
  updated_by uuid references public.profiles(id) on delete set null
);

comment on table public.menu_details is
  'Photo and description of a menu on the customer page, set by an admin. null = the page''s own file, empty = none. See docs/database.md#menu-details.';

alter table public.menu_details enable row level security;
revoke all on public.menu_details from public, anon, authenticated;
grant select on public.menu_details to authenticated;
grant all on public.menu_details to service_role;

drop policy if exists "Staff read menu details" on public.menu_details;
create policy "Staff read menu details" on public.menu_details
  for select to authenticated using ((select public.app_role()) is not null);

drop trigger if exists reject_owner_writes on public.menu_details;
create trigger reject_owner_writes
  before insert or update or delete on public.menu_details
  for each statement execute function public.reject_owner_writes();

-- ---------------------------------------------------------------------------
-- The pictures
-- ---------------------------------------------------------------------------

-- Public: the page shows these to anyone who scans a table. 500 KB is well
-- above what the app makes (about 100 KB large, 10 KB small). Only the two
-- formats it makes; never SVG or HTML, which can carry scripts.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('menu-photos', 'menu-photos', true, 512000, array['image/webp', 'image/jpeg'])
on conflict (id) do update
  set public = excluded.public,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

-- No update policy: a picture is never replaced, only added and removed. Reading
-- here means listing, which removing needs; showing a picture does not.
drop policy if exists "Admins list menu photos" on storage.objects;
create policy "Admins list menu photos" on storage.objects
  for select to authenticated
  using (bucket_id = 'menu-photos' and (select public.app_role()) in ('admin', 'superadmin'));

drop policy if exists "Admins add menu photos" on storage.objects;
create policy "Admins add menu photos" on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'menu-photos'
    and (select public.app_role()) in ('admin', 'superadmin')
    and name ~ '^[0-9]+/[0-9a-f]{32}(-s)?\.(webp|jpg)$'
  );

drop policy if exists "Admins remove menu photos" on storage.objects;
create policy "Admins remove menu photos" on storage.objects
  for delete to authenticated
  using (bucket_id = 'menu-photos' and (select public.app_role()) in ('admin', 'superadmin'));

-- ---------------------------------------------------------------------------
-- Writing
-- ---------------------------------------------------------------------------

create or replace function public.set_menu_description(p_menu_id bigint, p_description text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  -- Cleaned at a length that still shows it was too long.
  v_text text := public.clean_customer_text(p_description, 401);
begin
  if coalesce(public.caller_role(), '') not in ('admin', 'superadmin') then
    raise exception 'Only an admin can change a menu description' using errcode = '42501';
  end if;
  if not exists (select 1 from public.menus where id = p_menu_id) then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;
  if length(v_text) > 400 then
    return jsonb_build_object('ok', false, 'reason', 'too_long');
  end if;
  if p_description is not null then
    v_text := coalesce(v_text, '');
  end if;

  insert into public.menu_details as d (menu_id, description, updated_at, updated_by)
  values (p_menu_id, v_text, now(), auth.uid())
  on conflict (menu_id) do update
    set description = excluded.description, updated_at = now(), updated_by = auth.uid();

  return jsonb_build_object('ok', true);
end;
$$;

revoke all on function public.set_menu_description(bigint, text) from public, anon, authenticated;
grant execute on function public.set_menu_description(bigint, text) to authenticated;

-- p_photo: the large picture's name, '' for no photo, null for the page's own.
-- Both sizes must be in the bucket first, so the page is never pointed at a
-- picture that is not there. The small one is checked for size too: the menu
-- list loads up to 150 of them.
create or replace function public.set_menu_photo(p_menu_id bigint, p_photo text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_small text := regexp_replace(p_photo, '\.(webp|jpg)$', '-s.\1');
  v_small_size bigint;
begin
  if coalesce(public.caller_role(), '') not in ('admin', 'superadmin') then
    raise exception 'Only an admin can change a menu photo' using errcode = '42501';
  end if;
  if not exists (select 1 from public.menus where id = p_menu_id) then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;

  if p_photo <> '' then
    if p_photo !~ '^[0-9]+/[0-9a-f]{32}\.(webp|jpg)$'
       or split_part(p_photo, '/', 1) <> p_menu_id::text then
      return jsonb_build_object('ok', false, 'reason', 'invalid_photo');
    end if;
    select (metadata ->> 'size')::bigint into v_small_size
    from storage.objects where bucket_id = 'menu-photos' and name = v_small;
    if not found or not exists (
      select 1 from storage.objects where bucket_id = 'menu-photos' and name = p_photo
    ) then
      return jsonb_build_object('ok', false, 'reason', 'not_uploaded');
    end if;
    if coalesce(v_small_size, 0) > 40960 then
      return jsonb_build_object('ok', false, 'reason', 'too_big');
    end if;
  end if;

  insert into public.menu_details as d (menu_id, photo, updated_at, updated_by)
  values (p_menu_id, p_photo, now(), auth.uid())
  on conflict (menu_id) do update
    set photo = excluded.photo, updated_at = now(), updated_by = auth.uid();

  return jsonb_build_object('ok', true);
end;
$$;

revoke all on function public.set_menu_photo(bigint, text) from public, anon, authenticated;
grant execute on function public.set_menu_photo(bigint, text) to authenticated;

-- ---------------------------------------------------------------------------
-- The customer's page
-- ---------------------------------------------------------------------------

-- Latest body (20261212120000), with `description` and `photo` on each menu
-- that has them set. Left out where null, so an untouched menu costs nothing.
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

revoke all on function public.qr_menu(text) from public, anon, authenticated;
grant execute on function public.qr_menu(text) to anon, authenticated;
