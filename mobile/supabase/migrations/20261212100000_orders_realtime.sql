-- OrderContext has always subscribed to `orders` and `order_items`, but neither
-- table was ever in the realtime publication, on the hosted project or
-- anywhere else (only menus, order_payments and table_requests are). So the
-- subscriptions were silent: a tablet only saw another device's change when
-- it refetched for its own reasons. In practice the kitchen monitor never
-- showed a new ticket until someone pressed refresh, and the cashier never saw
-- the kitchen mark a line served.
--
-- Realtime applies RLS per subscriber, so this exposes nothing new: each
-- device still receives only the rows its own policies let it select.
--
-- Guarded like 20261017100000_menus_realtime: the publication is
-- dashboard-managed, absent on a bare Postgres, and ADD TABLE errors on a
-- table that is already a member.

do $$
declare
  t text;
begin
  if not exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    return;
  end if;

  foreach t in array array['orders', 'order_items'] loop
    if not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime'
        and schemaname = 'public'
        and tablename = t
    ) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;
