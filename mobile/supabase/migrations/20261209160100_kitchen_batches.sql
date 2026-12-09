-- When each kitchen batch went out, and when it reached the table.
--
-- `order_items.is_sent` says a line has been printed for the kitchen, but not
-- when, and nothing said whether the food ever arrived. The cashier screen now
-- needs both: a batch printed and not served within 20 minutes highlights its
-- order and rings (docs/architecture.md#cashier-alarms).
--
-- WHY A TABLE PER BATCH, NOT COLUMNS ON order_items
--
-- A batch is what goes to the kitchen together and comes back together, and
-- it is what the cashier taps "Sudah diantar" on. Timing kept on the line rows
-- would be at the mercy of row carving: dividing a line on a split bill inserts
-- a fresh row, and merging recombines rows, and both happen through
-- save_order_items, which knows nothing of timing columns. Keyed by
-- (order_id, print_batch) the timing survives both, because neither changes a
-- line's batch.
--
-- HOW sent_at IS SET
--
-- By a trigger on order_items, the moment a row's is_sent flips false → true —
-- which is exactly what markItemsSent does after a kitchen ticket prints. So no
-- app change is needed to record it, the clock is the server's, and a reprint
-- (is_sent already true) leaves the first time alone. Rows *inserted* already
-- sent, which is what carving a printed line produces, deliberately do not
-- count: that is not a print, and for a batch printed before this migration it
-- would start a 20-minute clock on food that went out hours ago.
--
-- No backfill: batches printed before this ran have no row, show no timer and
-- never ring.

create table if not exists public.kitchen_batches (
  order_id bigint not null references public.orders(id) on delete cascade,
  print_batch integer not null,
  sent_at timestamptz not null default now(),
  served_at timestamptz,
  served_by uuid references public.profiles(id) on delete set null,
  primary key (order_id, print_batch)
);

alter table public.kitchen_batches enable row level security;

revoke all on public.kitchen_batches from public, anon, authenticated;
grant select on public.kitchen_batches to authenticated;
grant all on public.kitchen_batches to service_role;

drop policy if exists "Staff read kitchen batches" on public.kitchen_batches;
create policy "Staff read kitchen batches" on public.kitchen_batches
  for select to authenticated using (true);

drop trigger if exists reject_owner_writes on public.kitchen_batches;
create trigger reject_owner_writes
  before insert or update or delete on public.kitchen_batches
  for each statement execute function public.reject_owner_writes();

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (
       select 1 from pg_publication_tables
       where pubname = 'supabase_realtime'
         and schemaname = 'public'
         and tablename = 'kitchen_batches'
     )
  then
    alter publication supabase_realtime add table public.kitchen_batches;
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- The trigger
-- ---------------------------------------------------------------------------
--
-- Definer, because the cashier whose update fires it has no write grant on
-- kitchen_batches.

create or replace function public.record_kitchen_batch_sent()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.kitchen_batches (order_id, print_batch, sent_at)
  values (new.order_id, coalesce(new.print_batch, 1), now())
  on conflict (order_id, print_batch) do nothing;

  return null;
end;
$$;

revoke all on function public.record_kitchen_batch_sent() from public, anon, authenticated;

drop trigger if exists record_kitchen_batch_sent on public.order_items;
create trigger record_kitchen_batch_sent
  after update of is_sent on public.order_items
  for each row
  when (new.is_sent is true and old.is_sent is distinct from true)
  execute function public.record_kitchen_batch_sent();

-- ---------------------------------------------------------------------------
-- "Sudah diantar"
-- ---------------------------------------------------------------------------
--
-- Any staff account: the cashier taps it, sometimes a waiter on a cashier
-- login. p_served = false undoes a mis-tap. Touches only kitchen_batches, never
-- order_items, so the paid-order lock has nothing to say about it — a takeaway
-- paid up front is still served afterwards.

create or replace function public.mark_batch_served(
  p_order_id bigint,
  p_print_batch integer,
  p_served boolean default true
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
begin
  if coalesce(public.caller_role(), '') not in ('cashier', 'admin', 'superadmin') then
    raise exception 'Only staff can mark food as served' using errcode = '42501';
  end if;

  update public.kitchen_batches
  set served_at = case when p_served then coalesce(served_at, now()) else null end,
      served_by = case when p_served then coalesce(served_by, auth.uid()) else null end
  where order_id = p_order_id and print_batch = p_print_batch;

  if not found then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;

  return jsonb_build_object('ok', true);
end;
$$;

revoke all on function public.mark_batch_served(bigint, integer, boolean) from public, anon, authenticated;
grant execute on function public.mark_batch_served(bigint, integer, boolean) to authenticated;
