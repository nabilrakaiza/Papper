-- Rule tests for menu photos and descriptions (20261224150000).
--
-- Run like the other tests: against a throwaway local Postgres holding every
-- migration, stubs.sql (which stands in for Storage) and fixtures.sql. Never
-- run it against a real database. Every check raises on failure, so the final
-- "all menu detail tests passed" notice is the pass condition.

\set ON_ERROR_STOP 1
reset role;

create or replace function m_ok(p_cond boolean, p_msg text) returns void
language plpgsql as $$
begin
  if p_cond is distinct from true then raise exception 'FAILED: %', p_msg; end if;
  raise notice 'ok: %', p_msg;
end $$;

create or replace function m_raises(p_sql text, p_msg text) returns void
language plpgsql as $$
begin
  begin
    execute p_sql;
  exception when others then
    raise notice 'ok: % (%)', p_msg, sqlerrm;
    return;
  end;
  raise exception 'FAILED: expected an error: %', p_msg;
end $$;

create or replace function m_as(p_user uuid) returns void
language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub', coalesce(p_user::text, ''), false);
  perform set_config('request.jwt.claims',
    case when p_user is null then '' else jsonb_build_object('sub', p_user, 'aal', 'aal1')::text end, false);
end $$;
grant execute on function m_ok(boolean, text), m_raises(text, text) to anon, authenticated;

insert into menus (name, price, category, cogs_mode, manual_cogs) values
  ('M Kopi', 20000, 'Coffee', 'manual', 5000), ('M Teh', 10000, 'Drinks', 'manual', 2000);
insert into tables (label) values ('M Meja 1');
create temporary table m as
select (select id from menus where name = 'M Kopi') as kopi, (select id from menus where name = 'M Teh') as teh,
       (select token from tables where label = 'M Meja 1') as tok,
       (select id || '/' || repeat('a1', 16) from menus where name = 'M Kopi') as pic;
grant select on m to anon, authenticated;
-- A menu's entry as the customer page gets it.
create or replace function m_page(p_menu bigint) returns jsonb language sql as
  $$ select x from jsonb_array_elements(public.qr_menu((select tok from m)) -> 'menu') x where (x ->> 'id')::bigint = p_menu $$;

-- The bucket.
select m_ok((select public and file_size_limit = 512000 and allowed_mime_types = array['image/webp', 'image/jpeg']
             from storage.buckets where id = 'menu-photos'), 'the bucket limits size and type');

-- Nothing set: exactly what the older page always got.
select m_as(null);
set role anon;
select m_ok((select array_agg(k order by k) = array['category', 'id', 'name', 'price'] from jsonb_object_keys(m_page((select kopi from m))) k),
  'an untouched menu has no new keys');
select m_raises($$select * from public.menu_details$$, 'anon cannot read the table');
select m_raises($$select public.set_menu_description(1, 'x')$$, 'anon cannot change a description');
select m_raises($$select public.set_menu_photo(1, '')$$, 'anon cannot change a photo');
select m_raises($$insert into storage.objects (bucket_id, name) values ('menu-photos', (select pic from m) || '.webp')$$, 'anon cannot upload');
reset role;

-- Cashier and owner: read only.
select m_as('00000000-0000-0000-0000-00000000000c');
set role authenticated;
select m_ok((select count(*) = 0 from menu_details), 'cashier may read');
select m_raises($$select public.set_menu_description((select kopi from m), 'x')$$, 'cashier cannot change a description');
select m_raises($$select public.set_menu_photo((select kopi from m), '')$$, 'cashier cannot change a photo');
select m_raises($$insert into public.menu_details (menu_id) values ((select kopi from m))$$, 'cashier cannot write the table');
select m_raises($$insert into storage.objects (bucket_id, name) values ('menu-photos', (select pic from m) || '.webp')$$, 'cashier cannot upload');
reset role;
select m_as('00000000-0000-0000-0000-00000000000b');
set role authenticated;
select m_raises($$select public.set_menu_description((select kopi from m), 'x')$$, 'owner cannot change a description');
select m_raises($$insert into storage.objects (bucket_id, name) values ('menu-photos', (select pic from m) || '.webp')$$, 'owner cannot upload');
reset role;

-- Admin.
select m_as('00000000-0000-0000-0000-00000000000d');
set role authenticated;
select m_raises($$insert into public.menu_details (menu_id) values ((select kopi from m))$$, 'admin cannot write the table directly either');
select m_ok(public.set_menu_description(-1, 'x') ->> 'reason' = 'not_found', 'unknown menu: refused');
select m_ok(public.set_menu_description((select kopi from m), repeat('a', 401)) ->> 'reason' = 'too_long', 'a description over 400: refused');
select m_ok((public.set_menu_description((select kopi from m), E'  Kopi susu\ngula aren. ') ->> 'ok')::boolean, 'admin sets a description');
select m_ok(m_page((select kopi from m)) ->> 'description' = 'Kopi susu gula aren.' and not m_page((select kopi from m)) ? 'photo',
  'the page gets it, cleaned, and no photo key');

select m_ok(public.set_menu_photo((select kopi from m), (select pic || '.webp' from m)) ->> 'reason' = 'not_uploaded', 'a photo that is not there: refused');
insert into storage.objects (bucket_id, name, metadata) select 'menu-photos', pic || '.webp', '{"size": 90000}' from m;
select m_ok(public.set_menu_photo((select kopi from m), (select pic || '.webp' from m)) ->> 'reason' = 'not_uploaded', 'without the small one: refused');
insert into storage.objects (bucket_id, name, metadata) select 'menu-photos', pic || '-s.webp', '{"size": 90000}' from m;
select m_ok(public.set_menu_photo((select kopi from m), (select pic || '.webp' from m)) ->> 'reason' = 'too_big', 'a small one that is not small: refused');
delete from storage.objects where name = (select pic || '-s.webp' from m);
insert into storage.objects (bucket_id, name, metadata) select 'menu-photos', pic || '-s.webp', '{"size": 7000}' from m;
select m_ok((public.set_menu_photo((select kopi from m), (select pic || '.webp' from m)) ->> 'ok')::boolean, 'admin sets the photo');
select m_ok(public.set_menu_photo((select teh from m), (select pic || '.webp' from m)) ->> 'reason' = 'invalid_photo', 'another menu''s photo: refused');
select m_ok(public.set_menu_photo((select kopi from m), 'https://jahat.example/x.webp') ->> 'reason' = 'invalid_photo', 'an outside address: refused');
select m_ok(m_page((select kopi from m)) ->> 'photo' = (select pic || '.webp' from m)
            and m_page((select kopi from m)) ->> 'description' = 'Kopi susu gula aren.', 'the page gets both');

select m_raises($$insert into storage.objects (bucket_id, name) values ('menu-photos', 'x.html')$$, 'only photo names can be uploaded');
select m_raises($$insert into storage.objects (bucket_id, name) values ('menu-photos', (select kopi from m) || '/../../x.webp')$$, 'no path tricks');
with u as (update storage.objects set metadata = '{}' where bucket_id = 'menu-photos' returning 1)
select m_ok((select count(*) from u) = 0, 'an uploaded photo cannot be replaced');

-- None, then back to the page's own.
select public.set_menu_photo((select kopi from m), '');
select public.set_menu_description((select kopi from m), '  ');
select m_ok(m_page((select kopi from m)) ->> 'photo' = '' and m_page((select kopi from m)) ->> 'description' = '', 'removed: the page is told there is none');
select public.set_menu_photo((select kopi from m), null);
select public.set_menu_description((select kopi from m), null);
select m_ok(not m_page((select kopi from m)) ? 'photo' and not m_page((select kopi from m)) ? 'description', 'null: back to the page''s own');
select m_ok((select updated_by = '00000000-0000-0000-0000-00000000000d' from menu_details where menu_id = (select kopi from m)), 'who changed it is kept');
with d as (delete from storage.objects where bucket_id = 'menu-photos' returning 1)
select m_ok((select count(*) from d) = 2, 'admin removes the old files');
reset role;

-- Superadmin too; customers and cashiers cannot list or delete.
select m_as('00000000-0000-0000-0000-00000000000a');
set role authenticated;
insert into storage.objects (bucket_id, name) select 'menu-photos', pic || '.jpg' from m;
select m_ok((public.set_menu_description((select teh from m), 'Teh hangat.') ->> 'ok')::boolean, 'superadmin sets a description');
reset role;
select m_as('00000000-0000-0000-0000-00000000000c');
set role authenticated;
with d as (delete from storage.objects returning 1)
select m_ok((select count(*) from d) = 0 and (select count(*) = 0 from storage.objects), 'cashier cannot list or delete photos');
reset role;
select m_as(null);
set role anon;
select m_ok((select count(*) = 0 from storage.objects), 'anon cannot list photos');
reset role;

do $$ begin raise notice 'all menu detail tests passed'; end $$;
