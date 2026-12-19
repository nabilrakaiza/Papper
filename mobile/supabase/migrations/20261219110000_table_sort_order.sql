-- Table order within an area.
--
-- Until now the tables in an area were sorted by label, so in Area Jurang
-- DS-01 .. DS-03 came before J1-01. The café walks it J1-01, J2-01, J3-01 ..
-- J3-05, J4-01 .. J4-05, then DS-01 .. DS-03, so a table now has a place in
-- its area:
--
--   tables.sort_order   1, 2, 3 ... within the table's area (or within
--                       Lainnya); ties, which only a race can make, fall back
--                       to the label in natural order.
--
-- Where a table goes:
--   - a new table (create_table, bulk_create_tables, any insert) goes last in
--     its area, so a bulk add keeps its own order: J3-01 .. J3-05;
--   - a table moved to another area (set_table_area) goes last there, and the
--     tables of a deleted area go last in Lainnya, in their old order;
--   - the superadmin moves a table up or down in Meja & QR
--     (move_table_in_area), a definer function gated on caller_role() like
--     every other table write (20261212120000).
--
-- Existing tables are numbered per area in natural label order (J3-2 before
-- J3-10), the order the app showed until now.
--
-- staff_tables and list_tables_with_tokens return each table's sort_order and
-- list the tables in it; every table list in the app sorts by it.

-- ---------------------------------------------------------------------------
-- 1. The column, numbered
-- ---------------------------------------------------------------------------

-- "J3-2" sorts before "J3-10": every run of digits padded to 40 places (a
-- label is at most 40 characters), letters lower-cased. Compare it with
-- COLLATE "C" (byte-wise), as every caller below does: the database's own
-- collation may skip the "-". The same order as compareLabels in
-- lib/tableAreas.ts.
create or replace function public.table_label_sort_key(p_label text)
returns text
language sql
immutable
parallel safe
set search_path = public
as $$
  select coalesce(string_agg(
           case when m[1] ~ '^[0-9]' then lpad(ltrim(m[1], '0'), 40, '0') else m[1] end,
           '' order by n), '')
  from regexp_matches(lower(coalesce(p_label, '')), '[0-9]+|[^0-9]+', 'g') with ordinality as r(m, n);
$$;

revoke all on function public.table_label_sort_key(text) from public, anon, authenticated;

alter table public.tables add column if not exists sort_order integer;

with ranked as (
  select id,
         row_number() over (partition by area_id
                            order by public.table_label_sort_key(label) collate "C", id)::integer as pos
  from public.tables
)
update public.tables t
set sort_order = r.pos
from ranked r
where r.id = t.id;

alter table public.tables alter column sort_order set not null;

create index if not exists tables_area_sort_idx on public.tables (area_id, sort_order);

comment on column public.tables.sort_order is
  'The table''s place in its area (or in Lainnya), 1 first. New tables go last; move_table_in_area moves one up or down.';

-- Staff read it with the rest of the table (the token stays out of the grant).
grant select (sort_order) on public.tables to authenticated;

-- ---------------------------------------------------------------------------
-- 2. New tables, and tables changing area, go last
-- ---------------------------------------------------------------------------
--
-- A trigger rather than code in each function, so create_table,
-- bulk_create_tables (one insert per label, so J3-01 .. J3-05 stay in order),
-- set_table_area and a plain insert (seed.sql) all agree. An insert that
-- gives its own sort_order, or an update that changes area and sort_order
-- together (delete_table_area below), keeps it.

create or replace function public.tables_place_last()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if tg_op = 'INSERT' then
    if new.sort_order is not null then
      return new;
    end if;
  elsif new.area_id is not distinct from old.area_id
        or new.sort_order is distinct from old.sort_order then
    return new;
  end if;

  new.sort_order := coalesce((
    select max(t.sort_order) from public.tables t
    where t.area_id is not distinct from new.area_id and t.id is distinct from new.id
  ), 0) + 1;
  return new;
end;
$$;

revoke all on function public.tables_place_last() from public, anon, authenticated;

drop trigger if exists tables_place_last on public.tables;
create trigger tables_place_last
  before insert or update of area_id on public.tables
  for each row execute function public.tables_place_last();

-- ---------------------------------------------------------------------------
-- 3. Superadmin: move a table up or down in its area
-- ---------------------------------------------------------------------------
--
-- p_direction -1 moves it one place up (shown earlier), 1 one place down. It
-- swaps places with its neighbour among all the area's tables, active or not
-- (Meja & QR lists both). At the top or the bottom nothing changes. The area
-- is renumbered 1, 2, 3 ... first, so a tie can't make a move do nothing.

create or replace function public.move_table_in_area(p_table_id bigint, p_direction integer)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  v_area bigint;
  v_pos integer;
begin
  if coalesce(public.caller_role(), '') <> 'superadmin' then
    raise exception 'Only a superadmin can change tables' using errcode = '42501';
  end if;
  if p_direction is null or p_direction not in (-1, 1) then
    raise exception 'Direction must be -1 (up) or 1 (down)' using errcode = '22023';
  end if;

  select area_id into v_area from public.tables where id = p_table_id;
  if not found then
    raise exception 'Table % not found', p_table_id using errcode = 'P0002';
  end if;

  -- One mover at a time per area: lock its rows before numbering them.
  perform 1 from public.tables where area_id is not distinct from v_area for update;

  with ranked as (
    select id,
           row_number() over (order by sort_order, public.table_label_sort_key(label) collate "C", id)::integer as pos
    from public.tables
    where area_id is not distinct from v_area
  )
  update public.tables t
  set sort_order = r.pos
  from ranked r
  where r.id = t.id and t.sort_order is distinct from r.pos;

  select sort_order into v_pos from public.tables where id = p_table_id;

  if not exists (
    select 1 from public.tables
    where area_id is not distinct from v_area and sort_order = v_pos + p_direction
  ) then
    return;
  end if;

  update public.tables
  set sort_order = case when id = p_table_id then v_pos + p_direction else v_pos end
  where area_id is not distinct from v_area
    and (id = p_table_id or sort_order = v_pos + p_direction);
end;
$$;

revoke all on function public.move_table_in_area(bigint, integer) from public, anon, authenticated;
grant execute on function public.move_table_in_area(bigint, integer) to authenticated;

-- ---------------------------------------------------------------------------
-- 4. Deleting an area: its tables go last in Lainnya, in their old order
-- ---------------------------------------------------------------------------
--
-- Latest body (20261212120000). ON DELETE SET NULL would also move them, but
-- one by one in no set order; this moves them first, numbered after the
-- tables already in Lainnya.

create or replace function public.delete_table_area(p_id bigint)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_moved integer;
  v_base integer;
begin
  if coalesce(public.caller_role(), '') <> 'superadmin' then
    raise exception 'Only a superadmin can delete table areas' using errcode = '42501';
  end if;
  if not exists (select 1 from public.table_areas where id = p_id) then
    raise exception 'Area % not found', p_id using errcode = 'P0002';
  end if;

  select count(*) into v_moved from public.tables where area_id = p_id;
  select coalesce(max(sort_order), 0) into v_base from public.tables where area_id is null;

  with ranked as (
    select id,
           row_number() over (order by sort_order, public.table_label_sort_key(label) collate "C", id)::integer as pos
    from public.tables
    where area_id = p_id
  )
  update public.tables t
  set area_id = null, sort_order = v_base + r.pos
  from ranked r
  where r.id = t.id;

  delete from public.table_areas where id = p_id;

  return jsonb_build_object('ok', true, 'moved_to_lainnya', v_moved);
end;
$$;

-- ---------------------------------------------------------------------------
-- 5. The lists, in the tables' order
-- ---------------------------------------------------------------------------

-- Latest body (20261212120000) with sort_order, listed by area, then place.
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
      'id', t.id, 'label', t.label, 'token', t.token, 'is_active', t.is_active,
      'created_at', t.created_at, 'area_id', t.area_id, 'area', a.name,
      'sort_order', t.sort_order
    ) order by a.sort_order nulls last, a.name, t.sort_order, public.table_label_sort_key(t.label) collate "C")
    from public.tables t
    left join public.table_areas a on a.id = t.area_id
  ), '[]'::jsonb);
end;
$$;

-- Latest body (20261212120000) with sort_order, listed by area, then place.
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
    select jsonb_agg(row_to_json(r) order by r.area_sort nulls last, r.area, r.sort_order,
                                             public.table_label_sort_key(r.label) collate "C")
    from (
      select
        t.id,
        t.label,
        t.area_id,
        a.name as area,
        a.sort_order as area_sort,
        t.sort_order,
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
      left join public.table_areas a on a.id = t.area_id
      cross join lateral (select public.table_open_reason(t.id) as reason) s
      where t.is_active
    ) r
  ), '[]'::jsonb);
end;
$$;
