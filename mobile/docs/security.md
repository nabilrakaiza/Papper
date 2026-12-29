# Security model

## Premise

The app ships with a publishable Supabase key compiled into the bundle. Anyone
holding an APK can extract it and call the API directly. So the working
assumption is:

> Every client-side check is a convenience. If a rule matters, it lives in the
> database.

## Authentication and roles

Supabase Auth issues the session. A `profiles` row is created for every new
account by the `on_auth_user_created` trigger, always with `role = 'pending'`,
which no policy or function admits (until `20261211100000` it was `'cashier'`,
so any account that could be created could read every order). Open sign-up is
also off in Auth settings; staff accounts are added by hand
([operations.md](operations.md#create-an-account)).

**Roles are not client-assignable.** `handle_new_user()` previously copied the
role out of `raw_user_meta_data`, which is whatever the client passes to
`signUp()` — meaning anyone with the publishable key could register themselves
as an admin and bypass the entire PIN system. It is now hardcoded. Promotion is
a deliberate act:

```sql
update public.profiles set role = 'admin' where id = '<user-uuid>';
-- or 'cashier', 'superadmin', 'owner', or 'kitchen'
```

`profiles` has no UPDATE policy, so clients cannot change their own role either.

All roles authenticate as the same Postgres role (`authenticated`). What
separates them is one function, `app_role()`, which every RLS policy and every
role-checking function asks (see [the access gate](#the-access-gate-app_role)),
plus, for `owner` and `kitchen`, a write-blocking trigger.

### The access gate: `app_role()`

`20261211100000_staff_access_gate.sql`. The caller's role, or NULL — no access —
when there is no session or profile, when the role is not one of the five staff
roles (`pending`), or when the account has two-step verification and this
session has not passed it. Everything goes through it:

- every RLS policy that names a role or admits staff (the old `true` /
  `auth.role() = 'authenticated'` policies on `orders`, `order_items`,
  `order_payments`, `menus`, `menu_ingredients`, the QR tables and
  `member_settings` now say `app_role() is not null`);
- `caller_role()`, which the QR, kitchen and member functions call, is now
  `app_role()`;
- every older definer function that read `profiles.role` itself was re-created
  with that lookup replaced, and `check_stock_for_order` /
  `deduct_stock_for_order`, which checked nobody, now refuse a NULL role;
- `reject_owner_writes`, on every table staff write to, refuses any write by a
  session `app_role()` says no to. A function added later that forgets to check
  the role still cannot write for a pending or unverified account.

`profiles` keeps "read your own row", so a pending or unverified account can
still read its own role: that is how the app knows which screen to show.
`my_access()` returns the same picture (role, effective role, aal, whether a
factor exists) for the caller only.

A new role-checking function must use `app_role()` (or `caller_role()`), never
`select role from profiles`, or it bypasses both pending accounts and two-step.

### Two-step verification

Supabase Auth TOTP. After a password the session's JWT says `aal: aal1`; after
the 6-digit code, `aal2`. `app_role()` returns NULL for an account with a
**verified** factor on an aal1 session, so the password alone opens nothing:
not the API, not realtime, not a definer function. The app's screens
(`components/AccessGateScreen.tsx`) are the way through, not the lock.

**Per account, once enrolled.** Enforcement starts the moment an account has a
verified factor, not by role. That gives:

- a bootstrap — a superadmin or owner with no factor yet can still sign in
  and enrol from that password session;
- no lock-out of the old APK for accounts that have not enrolled (every
  cashier and kitchen tablet);
- one undo — removing the factor in the dashboard returns the account to
  password-only.

**Optional, by the owner's decision** (December 2026). The app used to make
`superadmin` and `owner` enrol before showing anything else. The owner and the
manager found that a hassle, and the user accepted the risk, so enrolment is
now optional for everyone: a password alone signs in, and strong passwords
stay the main protection. `TWO_STEP_ROLES` (`types/profile.ts`) is now the
list of roles *offered* it: superadmin sees **Aktifkan verifikasi dua langkah**
on Profil, the owner in the web sidebar under their name. It opens the same
setup screen (`mfa_enroll` in `context/AuthContext.tsx`), which has a
**Nanti saja** button back. Nothing else changed: an account that does enrol
needs its code at every sign-in and every 30 days, enforced by `app_role()`.

The risk accepted: a stolen superadmin or owner password opens that account
everywhere, as it would on any password-only system. Turning two-step on for
those two accounts closes it.

**Asked again every 30 days** (`20261212100800`). A session that passed the
code used to keep aal2 for as long as it lived, so a tablet or laptop was
remembered for good. Now `app_role()` also needs this session's latest
second-factor check to be at most `two_step_recheck_days()` (30) days old. The
time comes from the JWT's `amr` claim (`{"method":"totp","timestamp":…}`),
which GoTrue fills from `auth.mfa_amr_claims` for the session: a token refresh
keeps the original time, and entering the code again on the same session moves
it forward. Both were checked on the local stack. Reading the claim adds no
table lookup to `app_role()`. Past 30 days the account gets nothing, exactly
like aal1, until the code is entered; nobody is signed out.

The app mirrors it with `TWO_STEP_RECHECK_DAYS` (`types/profile.ts`; keep the
two equal) and `twoStepIsStale` (`lib/twoStep.ts`), and shows the code screen
with "Demi keamanan, masukkan kode verifikasi lagi (setiap 30 hari)". It checks
on every token refresh, on returning to the app or browser tab, and every 5
minutes, so an app left open past the limit asks too. Like the rest of this
gate it applies to any account with a verified factor, not only
`TWO_STEP_ROLES`.

Recovery is a dashboard action (remove the factor), so whoever holds the
Supabase account (itself behind two-step) is the only way back in.

### Role model

| Role | Can do |
| --- | --- |
| `cashier` | Add/edit/pay orders; cancel or correct with manager PIN (same as everyone); toggle menu availability (via `toggle_menu_availability`, not a direct table write) |
| `admin` | Everything `cashier` can do, plus: restock existing items (`stock` update), record a purchase of a bahan non-stok (`record_non_stock_purchase`), edit menu recipes (`menu_ingredients`, `menu_non_stock_items`), set a menu's photo and description on the customer page (`set_menu_photo`, `set_menu_description`), read sales/expense reports |
| `superadmin` | Everything `admin` can do, plus: create new stock item types, create/soft-delete/restore menu items, edit a menu's name, price, category (one of the fixed list in `data/menu.ts`) and cost mode (`cogs_mode` / `manual_cogs`), correct a stock item's quantity/price directly and rename it or relabel its unit (`correct_stock`), create/edit/remove a bahan non-stok (`non_stock_items`) and read its monthly check (`non_stock_usage_check`), delete a bad `expenses` row (`delete_expense_entry`) |

| `owner` | Reads the money: the `owner_*` report functions, plus the order tables every signed-in account can read. **Writes nothing.** Web only. Holds no PIN and approves no override |
| `kitchen` | The kitchen/bar monitor. Reads what a cashier reads; its **only** write is marking a menu line served or undoing it (`mark_items_served`). Cannot take payment, edit or cancel orders, touch stock, accept QR requests or combine tables. App only |

`owner` is not above `superadmin` — the superadmin runs the place, the owner
looks at the numbers. Its read-only status is enforced by
`reject_owner_writes`, a statement-level trigger on `orders`, `order_items`,
`order_payments`, `menus`, `menu_ingredients`, `stock`, `expenses`,
`order_override_log` and `admin_correction_log`
(`20260926100000_owner_role.sql`), on `non_stock_items` and
`menu_non_stock_items` (`20261209141737_non_stock_items.sql`), and on the six
member tables (`20261209180100_members.sql`). A trigger rather than RLS because several
`SECURITY DEFINER` RPCs (`deduct_stock_for_order`, `toggle_menu_availability`)
bypass RLS and check nothing about the caller's role; the trigger fires on every
write path, and `auth.uid()` still names the API caller inside a definer
function. The till's own write policies were left untouched.

`kitchen` is fenced the same way (`20261209160100_kitchen_status.sql`): the
same trigger, on the same tables plus the QR tables, refuses every write from a
`kitchen` account unless the transaction-local flag `app.kitchen_serving` is
set — and only `mark_items_served` sets it, around its own update of
`served_at` / `served_by`, then clears it. A client cannot set the flag: one API
request is one function call, and `set_config` is not exposed through
PostgREST. That covers direct writes, `save_order_items`, the PIN RPCs and
`deduct_stock_for_order` alike. The QR and merge RPCs also check `caller_role()`
and leave `kitchen` out.

**Not narrowed: what `kitchen` reads.** It reads everything a cashier reads
(orders with prices, payments). Narrowing that means rewriting the `using
(true)` read policies the tills depend on, for an account on a staff tablet;
listed under "Outstanding".

`admin` deliberately has **no** write access to `menus` itself — only to
`menu_ingredients` (recipe rows) and `stock`. Cost mode and menu
creation/removal are `superadmin`-only. This is enforced by RLS, not just
hidden in the UI — an `admin` account cannot pass a crafted request to change
`menus` either. `stock` and `menu_ingredients` writes, by contrast, follow the
app's existing coarser convention (see "Known-permissive by design" below):
RLS gates by role, and the UI is trusted not to expose fields a role
shouldn't touch.

"Removing" a `stock` or `menus` row is a soft delete (`is_active = false`,
added in `20260810140939_add_superadmin_role.sql`) rather than a real
`DELETE` — neither table has a DELETE policy, matching `orders`. This keeps
`order_items` and `menu_ingredients` resolvable for historical orders and
recipes after an item is removed from active use.

### Stock corrections

Ordinary restocking is additive and always logs an `expenses` row via the
`log_stock_expense` trigger — it's designed to represent a real purchase.
`correct_stock` exists for fixing a data-entry mistake (wrong quantity or
price, a misspelt name or unit), not recording a purchase, so it needs to bypass
that side effect rather than trigger it.

It does this the same way `enforce_cancel_via_rpc` does — a transaction-local
flag checked inside the trigger (`app.stock_correction`, set via
`set_config(..., is_local => true)` for the duration of the RPC's
transaction, same mechanism as `app.pin_verified`). Both `correct_stock` and
`delete_expense_entry` are `superadmin`-only and write to
`admin_correction_log` instead of `expenses`, so there's still a trail of
what changed, without it reading as a real purchase in sales/expense
reporting.

## PIN-gated cancellation and correction

Cancelling an order voids a sale and correcting one rewrites it, so both need
manager approval. Enforcement is in two parts:

1. `enforce_cancel_via_rpc`, a BEFORE UPDATE trigger on `orders`, rejects any
   transition into `status = 'cancelled'`, **and any transition out of `'paid'`
   or `'cancelled'` back into `'unpaid'`**, unless the transaction-local setting
   `app.pin_verified` is `'true'`.
2. Only `cancel_order_with_pin_v2` (and the legacy v1, `delete_order_with_pin`,
   and `reopen_order_with_pin`) set that flag, and only after matching the
   submitted PIN against a superadmin's bcrypt hash.

A cashier calling `UPDATE orders SET status='cancelled'` directly gets `42501`.

**The reopen half closed a real hole.** Until `20260912091000` the trigger only
guarded transitions *into* `'cancelled'`, so `UPDATE orders SET status='unpaid'`
on a paid order was accepted from any authenticated client — which unlocks every
line item on it, with no PIN and no audit row. Reviving a cancelled order was
equally open. That predated the correction feature; the feature is what made
anyone look.

The flag is set with `set_config(..., is_local => true)`, so it is scoped to the
transaction, and it is cleared immediately after the update so no later
statement in the same transaction inherits it.

### The `order_items` lock

Guarding `orders.status` alone left a hole: cashiers hold UPDATE and DELETE
policies on `order_items`, so they could void a paid sale by flipping every line
to `is_cancelled` or deleting the lines outright — no PIN, no audit record.

`enforce_items_locked_after_payment` closes it. On a **paid or cancelled** order:

- `INSERT` and `DELETE` are refused outright — adding or removing lines is the
  attack itself
- `UPDATE` is refused if it changes `order_id`, `menu_id`, `name`, `price`,
  `quantity`, `customer_num`, `is_cancelled`, `stock_deducted_qty` or
  `is_stock_deducted` — what was sold, what it cost, who paid for it, and what
  stock it consumed
- `UPDATE` is allowed if it only touches fulfilment bookkeeping: `is_sent`,
  `print_batch`, `notes`

`stock_deducted_qty` is locked because lowering it on a closed order and
re-running `deduct_stock_for_order` would decrement stock twice. The resulting
shortfall is indistinguishable from ordinary consumption, so it could hide
ingredients going missing. Nothing legitimately writes that column after payment
— both `deduct_stock_for_order` call sites run while the order is open.
`is_stock_deducted` is derived from it and listed alongside rather than left out
of a rule that is easier to keep whole.

**The same lock applies per payer, scoped to the correction round.** A payer
holding a row in `order_payments` at the order's current `reopen_seq` has their
lines frozen even while the order as a whole is `unpaid` — that is what stops the
first payer on a split bill having their items edited after they have paid and
left. Scoping it to the round is what lets a correction release them again: after
a reopen the old payment rows sit at round 0 while the order is at round 1, so
nothing is locked, and the original record of what was paid survives untouched.
On an order that has never been corrected everything is round 0 and the rule is
exactly what shipped with the split bill.

The PIN RPCs are exempt via the same `app.pin_verified` flag.

That last allowance exists because reprinting a kitchen ticket marks its lines
as sent, and the reprint button is available on closed orders. A blanket lock
broke it. Marking an item as sent says nothing about what was charged, so it is
outside the threat this guards against.

Verified against the existing flows before it shipped:

- `deduct_stock_for_order` writes `order_items.stock_deducted_qty`, but both call
  sites run while the order is unpaid — stock is deducted at creation/edit, not
  at payment
- `markPaid` touches only the `orders` row

One flow was missed and had to be fixed afterwards: kitchen reprints on closed
orders. Worth remembering that `updateOrder` replaces the entire item set with a
delete + reinsert, so any path routed through it counts as an INSERT/DELETE, not
an UPDATE. `markItemsSent` exists to avoid exactly that.

### PIN storage

PINs are bcrypt hashes (`extensions.crypt(pin, extensions.gen_salt('bf'))`) in
`profiles.pin_hash`. `gen_salt` produces a fresh random salt per call, so two
admins with the same PIN still get different hashes.

The hash is **not readable by clients**. A 6-digit PIN behind bcrypt falls to
offline brute force quickly, so the column is excluded from the client grant:

```sql
revoke select on public.profiles from authenticated, anon;
grant select (id, role, name) on public.profiles to authenticated, anon;
```

A column-level `REVOKE SELECT (pin_hash)` alone would have been a silent no-op —
column revokes cannot subtract from a table-level grant. Any column added to
`profiles` later must be added to that grant to be readable.

### Lockout

`pin_attempts_exhausted()` counts failed `cancel`/`delete`/`reopen` attempts by
the current user in the last 15 minutes; at 5 the RPCs refuse and log a
`cancel_blocked` / `delete_blocked` / `reopen_blocked` row. All three share one
counter because all three check the same six digits — a separate counter per
action would hand an attacker five fresh guesses per button. Those blocked rows are excluded from the
count, so a locked-out user cannot extend their own lockout indefinitely.

Failures **return** rather than `RAISE`. Raising would roll back the audit insert
and destroy the very counter the lockout reads.

With 10⁶ combinations and 5 attempts per 15 minutes, exhausting the space takes
years.

### PIN rules

0. **Only a superadmin PIN approves.** All four PIN RPCs match
   `role = 'superadmin'`. A PIN on an `admin` account is inert — it hashes and
   stores without complaint but never matches, so the failure looks like a
   mistyped PIN rather than a misconfiguration. At least one superadmin PIN must
   exist or nothing can be cancelled at all.
1. **Exactly 6 digits.** `PinOverrideModal` only enables its confirm button at
   `pin.length === 6`. A 4-digit PIN hashes fine but can never be submitted, so
   that superadmin could never approve anything. Nothing server-side enforces
   length.
2. **A different PIN per superadmin.** The RPC identifies the approver by testing
   the submitted PIN against every superadmin hash and taking `limit 1`. Shared
   PINs make `order_override_log.admin_id` name the wrong person.

## Row Level Security

RLS is enabled on every table in `public`. "Staff" below means
`app_role() is not null`: any of the five roles, not pending, two-step passed
where the account has it.

| Table | Effective policy |
| --- | --- |
| `profiles` | read own row only; no INSERT/UPDATE/DELETE policy, so clients cannot write |
| `menus` | staff read; only `superadmin` writes (insert or update); **no DELETE policy** — removal is `is_active = false` |
| `menu_details` | staff read; no write grant. Writes only through `set_menu_photo` / `set_menu_description`, which check for `admin` or `superadmin` |
| `menu_options` | staff read; no write grant. Writes only through `set_menu_option_available`, which checks for `cashier`, `admin` or `superadmin` |
| `storage.objects`, bucket `menu-photos` | `admin` and `superadmin` list, add and remove; **no UPDATE policy**, a picture is never overwritten. Anyone can open a picture by its address, nobody else can list them |
| `menu_ingredients` | staff read; `admin` and `superadmin` manage |
| `menu_non_stock_items` | `admin` and `superadmin` read and manage; cashiers see nothing |
| `non_stock_items` | `admin` and `superadmin` read; only `superadmin` inserts and updates; **no DELETE policy** — removal is `is_active = false`. Purchases go through `record_non_stock_purchase`, never a direct write |
| `stock` | `admin` and `superadmin` read and update (restock); only `superadmin` inserts; **no DELETE policy** — removal is `is_active = false` |
| `orders` | staff read/insert/update; **no DELETE policy** |
| `order_payments` | staff full access, narrowed by the paid-order lock |
| `order_items` | staff full access, narrowed by the trigger above. `sent_at`, `served_at`, `served_by` are owned by the `stamp_kitchen_times` trigger: a client's value is overwritten, and the served pair changes only inside `mark_items_served` |
| `expenses` | admins read only; writes come from the trigger and `record_non_stock_purchase`; deletes come only from `delete_expense_entry` |
| `order_override_log` | admins read only; writes come from the definer functions. Read through `override_log_report` for names, since `profiles` is own-row-only |
| `admin_correction_log` | `superadmin` read only; writes come from `correct_stock` / `delete_expense_entry` |
| `tables` | staff read of `id, label, is_active, created_at` only (column grant — the `token` is not readable by a select); writes only through the superadmin RPCs |
| `qr_settings`, `table_requests`, `table_request_items`, `table_calls` | staff read; no write grant — every write is a definer RPC that checks the caller's role |
| `push_devices`, `push_sends` | no client access at all; see [Push notifications](#push-notifications) |
| `member_settings` | staff read; only `superadmin` updates, and only the setting columns |
| `members` | `cashier`, `admin`, `superadmin` read (not `owner`); writes only through `register_member` / `update_member` / `erase_member` |
| `member_periods` (unused), `member_stamps`, `member_redemptions` | no client access; written by triggers and `apply_member_benefit`, read through the member RPCs |
| `member_promos` | staff and `owner` read; only `superadmin` inserts, updates and deletes, and the `guard_member_promo` trigger narrows that to the calendar rules (see [Members](#members)) |

`toggle_menu_availability(p_menu_id)` is a `SECURITY DEFINER` RPC any
authenticated staff account can call — it exists because `cashier` needs to
flip `menus.available` but has no general write access to `menus`. It only
ever touches that one boolean.

`order_override_log` and `expenses` have no INSERT policy at all. Their writers
are `SECURITY DEFINER` functions owned by `postgres`, which also owns the tables,
and `FORCE ROW LEVEL SECURITY` is off — so the owner bypasses RLS. **If anyone
enables `FORCE` on those tables, both silently break.**

## Table QR ordering

Customers order from their phone by scanning the QR on the table
(`public/pesan/`, see [architecture.md](architecture.md#table-qr-ordering)).
That page has no account: it is `anon`, holding the same publishable key the
APK already ships. So this is the one feature where an unauthenticated caller
writes to the database, and it is built so that the write can only ever be a
**request** a cashier has to accept.

**What `anon` can do — exactly seven functions, nothing else.** `anon` holds no
privilege on any table in `public` (see "Hardening applied"), and the
migration grants it EXECUTE on:

| Function | Does |
| --- | --- |
| `qr_menu(token)` | the table's label, whether ordering is open, and the active, available menu: id, name, price, category, the photo and description an admin set, and which sauces, syrups and toppings are out. No recipe, no cost, no stock |
| `submit_table_order(token, items, name)` | adds a `pending` row to `table_requests` with its lines |
| `table_request_status(token, request_id)` | reads back one request — needs both the token and the request's random `public_id`. Once accepted, it adds each of **that request's own items'** kitchen state and whether the order is paid; never the rest of the order, another table's lines, or anything after a merge beyond those same items |
| `table_bill(token)` | the bill for the table the token belongs to, **only while that table is open** (Buka meja or an unpaid order; paying the last bill closes it): this visit's orders, their item names, quantities, notes, amounts, kitchen state, discount, tax and total, and the name on each order. No payment method, member, staff or anything from an earlier group. A photo of the sticker shows nothing once the table is closed |
| `submit_table_call(token, kind, note)` | adds a `pending` row to `table_calls`: the bill, cutlery, a waiter, ... It never touches orders, stock or the printer |
| `table_call_status(token, call_ids)` | whether requests are offered now, and the status of the calls whose random `public_id` the phone holds |
| `table_replies(token, request_ids, call_ids)` | the cashier's messages about the orders and requests whose random `public_id` the phone holds, and only when they belong to the token's own table. At most 10 ids of each. Nothing about who wrote it |

Every other new function has EXECUTE revoked from `anon` by name, because this
project's default privileges give `anon` EXECUTE on new functions (the same
trap as `toggle_menu_availability`). The staff ones also check
`profiles.role` inside, so `owner` is refused even though it is `authenticated`.

**The token is the credential.** Each table carries 128 random bits
(`gen_random_bytes(16)`, URL-safe base64), so tokens cannot be guessed or
enumerated, and a request id (sequential) never stands in for one. The token
is printed on a sticker anyone can photograph, so the design assumes it leaks:

- **A leaked token can only fill the queue, never the kitchen.** A request
  reaches `orders` only through `accept_table_request`, which needs a staff
  login. Nothing a customer sends is printed or deducts stock until a cashier
  taps Terima.
- **The queue is bounded.** Per table: at most 2 pending at once and 6
  submissions in 15 minutes. Overall: at most 30 pending. Per request: 1–20
  lines, 1–20 of each, 50 items. Ordering is refused outside the opening hours
  in `qr_settings` and whenever a staff member pauses it. Pending requests
  expire after 10 minutes. Submissions from one table are serialised by a row
  lock on its `tables` row, so two phones cannot both slip under the limit.
- **Customer requests are bounded too.** Per table: 3 waiting and 10 in 15
  minutes; 40 waiting overall. Outside the QR hours only an open table can send
  one, so a photographed sticker cannot ring the tablets at night. Staff can
  switch them off without pausing orders.
- **An empty table's orders are marked for checking ("Buka meja").** A table
  is open (`table_open_reason`, `20261211100100_table_open_gate.sql`) when
  staff tapped Buka meja in the last 30 minutes or it has an unpaid order;
  Tutup meja overrides both. Paying the last unpaid order closes it at once
  (`20261212100600`): until then it stayed open 15 minutes after payment, so
  the next group to sit down could see the previous bill.
  Until `20261212100300` a closed table refused orders outright. The owner
  chose to let them through instead, so a customer who sits down and scans
  before anyone opens the table is not turned away: the request is stored with
  `table_was_open = false` and the cashier's queue shows "Meja belum dibuka ·
  cek dulu". A photo of the sticker used from home therefore reaches the
  queue, bounded by the limits above, and is stopped by the cashier rejecting
  it; if a sticker is being abused, Ganti QR. A customer at an open table
  confirms "Kirim pesanan untuk meja ini? Meja 5" before sending, and the
  cashier can move an order to the right table (`set_order_table`).
- **A superadmin can kill a sticker.** `regenerate_table_token` makes the old
  token dead at once and rejects that table's pending requests. Deactivating
  the table does the same without a new token.

**Nothing priced comes from the client.** `submit_table_order` reads each line's
`menu_id`, `quantity` and `note`; the name and price are copied from `menus`
(active and available only) at that moment. A crafted request naming its own
price is ignored, not rejected — the field is never read.

**Free text is cleaned.** The customer's name (≤ 40) and notes (≤ 120) have
control characters replaced: they are printed on an ESC/POS kitchen ticket,
where `ESC`/`GS` bytes are printer commands. The cashier app renders them as
`Text` and the customer page with `textContent`, so markup in a menu name or a
rejection reason is shown, not interpreted.

**A cashier's reply reaches only the phone it is for.** The proof is the same as
for a status: the table's token and the random id given to that phone when it
sent something. Someone else at the table, or a photographed sticker, sees
nothing. Replies are cleaned like other free text, at most 120 characters, and
stop being served once the order is paid (or 3 hours after sending).

**Menu photos are the only files anyone can upload.** The bucket takes WebP and
JPEG up to 500 KB, so nothing that can carry a script (SVG, HTML), and only under
the names the app makes. The customer page builds a picture's address itself from
a name it has checked against that pattern; it never uses an address from the
database. Pictures are drawn again on the device first, which removes the
location and camera data a phone puts in them.

**Combining tables is a staff action.** `merge_orders` checks
`caller_role()` (cashier, admin, superadmin), locks both orders, and refuses
rather than guesses — a paid or corrected order, a split bill with any payment
row, different discount or tax, or an order with override-log rows. It deletes
the emptied source order as the function owner; clients still hold no DELETE
on `orders`.

**Accepting is atomic.** `accept_table_request` locks the request row, checks
stock, writes the order (or new order) and its lines, calls
`deduct_stock_for_order` and marks the request accepted in one transaction —
unlike `addOrder`'s three round trips. A second tablet accepting the same
request waits on the lock and is then told it is no longer pending; a shortage
writes nothing. It is `SECURITY DEFINER` because the cashier has no write grant
on the queue, but definer bypasses RLS, not triggers: the paid-order lock, the
per-payer lock and `reject_owner_writes` all apply to the order lines it writes.

**What is visible to whom.** Any staff account can read the queue (table,
optional customer name, items) — the same trust as `orders`. The token is
readable only through `list_tables_with_tokens`, superadmin only; the
cashier's table list comes through a column grant that leaves it out, so
`select *` on `tables` fails for a client. `menus` was already world-readable
(see "Outstanding"), so `qr_menu` exposes nothing new — less, in fact: no
recipes or costs.

**Not done: a captcha.** An invisible challenge (Cloudflare Turnstile) would
make scripted submissions with a leaked token harder. Its token has to be
verified server-side, and Postgres here cannot call out to Cloudflare, so it
needs a Supabase Edge Function in front of `submit_table_order` (and EXECUTE on
it moved from `anon` to that function). Deferred: the limits above already
bound the damage to a noisy queue, and regenerating the sticker ends it.

### Push notifications

- **A push token is a credential.** Whoever holds one can send that tablet
  notifications (not read anything), so no API role can read `push_devices`. A
  cashier writes only their own row, through `register_push_device`,
  `unregister_push_device`, `request_test_push`, `enable_check_push` and
  `set_push_switches`.
- **A tablet can silence only itself**, and QR orders and customer requests only
  for one Jakarta day: `set_push_switches` stores a day, never later than today,
  and `push_send` ignores any other day.
- **The kitchen gets a table and a subject.** `kitchen_notices()` answers only a
  `kitchen` account and leaves out names, notes, items and prices. The functions
  that answer a customer still refuse that role.
- **A device rings only while it is signed in.** The row carries the auth
  session's id, and `push_send` skips it once that session is gone, the account
  is no longer a cashier, or Expo reports the app uninstalled. Sign-out also
  removes the row.
- **Signing out is per device** (`scope: "local"`). It used to end every session
  of the account, which on a shared cashier account silently stopped the other
  tablets. To sign a lost tablet out, change the password and remove the user's
  sessions in Supabase.
- **What leaves the database:** the table's name and the kind of request (or, for
  a table check, the minutes since its last order), to
  Expo and Google. No customer name, item or note; it also shows on a locked
  screen.
- **Keys.** The Firebase service account key can send to every tablet: it is
  uploaded to Expo and kept nowhere else. `google-services.json` only identifies
  the project, and stays out of the repository as an EAS file variable. Both
  name patterns are in `.gitignore`.
- `push_tick`, `push_send` and the other internals are executable by no API role.

### Known-permissive by design

`orders` has an UPDATE policy open to every staff account. Any staff member
can edit any order. That matches how a shared-terminal POS is used, and the
cancellation path is separately gated. It is a deliberate accepted risk. (The
duplicated `orders` policy pairs from earlier iterations were collapsed into
one each by `20261211100000`.)

## Members

The member scheme gives things away, so it is held to the same standard as the
money: the till proposes, the database decides.

- **Line discounts need a flag only the benefit RPCs set.**
  `order_items.discount_amount` is a plain column on a table every cashier can
  write, so the `guard_line_discount` trigger refuses any non-zero insert, and
  any change to the discount columns, unless the transaction-local setting
  `app.member_benefit` is on. Only `apply_member_benefit` and
  `remove_member_benefit` set it, after checking the rules, exactly as
  `app.pin_verified` works for cancellation. The trigger also refuses changing
  `menu_id` or `price` on a discounted row, so a free coffee can't be edited
  into something else. The columns lock with the rest of the row at payment.
- **Stamps are never written by the client.** The table has no client grants; a
  trigger on `orders` grants them at payment and takes them back when the order
  leaves `paid`, so an order reopened and shrunk earns only what it is now
  worth.
- **A reward is reserved when applied**, so two open tabs can't spend the same
  stamps. `apply_member_benefit` locks the member row while it checks.
- **The birthday can't be moved to farm treats.** Once set, only a
  superadmin can change it (`update_member` returns `birthday_locked`), and
  there is one treat per birthday. Joining is free and the treat works the same
  day, so the first date is only as good as the ID the cashier checks: the till
  asks them to confirm, and `created_by` and the redemption record who did.
- **`orders.member_id` is frozen** once the order is paid, and while it carries
  a benefit, by the `guard_order_member` trigger.
- **Promos are priced by the database.** `apply_member_promo` checks the
  member, the window and the limits and computes the amount itself; the app
  only shows what `member_promo_quote` offers. Uses are reserved on apply and
  counted under the member lock, like rewards. A promo line's quantity is
  frozen, and a deferred trigger refuses an edit that takes an order below a
  promo's minimum spend.
- **A running promo can't be rewritten.** Only a superadmin writes
  `member_promos`, and the `guard_member_promo` trigger freezes a promo once its
  month starts (for every session, the SQL editor included): the only change
  left is ending it early with a reason, and the trigger, not the client,
  records who and when. Started promos can't be deleted, so the log of what
  was given away stays complete.

### Personal data (UU PDP)

`members` holds names, phone numbers and birthdays.

- Only staff read it. The `owner` account sees counts and money from
  `owner_member_report`, never a name or number.
- Registration has two separate checkboxes, both unticked by default, each
  stating its purpose:
  - **Storing the data (required).** The customer agrees that their name,
    WhatsApp number and birthday are kept for the membership. **Daftarkan**
    stays disabled until it is ticked, and `register_member` refuses without
    it (`no_data_consent`), so an older app or a direct call cannot skip it.
    The time is stored in `data_consent_at` (`20261212100700`). Members
    registered before that migration have no recorded time; none was invented
    for them.
  - **Promotional messages (optional).** Stored with `consent_at`. It is not a
    condition of joining, because UU PDP requires marketing consent to be
    freely given. Withdrawing it is a toggle on the member's page.
- `member_promo_export` (admin and superadmin) returns only members who
  consented. The CSV leaves the app through the share sheet, so whoever
  exports it is responsible for where it goes.
- A deletion request is `erase_member` (superadmin): it blanks the name, phone
  and birthday, clears both consents and marks the row erased. The stamps and
  benefits stay, anonymous, so past sales figures don't change.

## Hardening applied

Recorded here because the reasoning is easy to lose:

| Issue | Fix |
| --- | --- |
| Signup could self-assign `role: 'admin'` | `handle_new_user` hardcodes the role (now `'pending'`) |
| Every new account was a cashier, and most policies admitted any signed-in user, so anyone who could create an account read every order and payment | new accounts are `pending`; every check goes through `app_role()`; open sign-up turned off (`20261211100000`) |
| A stolen superadmin or owner password opened everything | TOTP two-step, optional, enforced in `app_role()` for every account that enrols (`20261211100000`) |
| A photographed QR sticker could fill the queue from anywhere | only open tables take orders (`20261211100100`) |
| `deduct_stock_for_order` / `check_stock_for_order` callable by `anon` | EXECUTE revoked; `p_force := true` would otherwise have let anyone drain inventory unauthenticated |
| Those plus `log_stock_expense` ran with a mutable `search_path` | pinned to `public` — **not** `''`, since their bodies reference tables unqualified |
| Trigger functions exposed as RPC endpoints | EXECUTE revoked from `anon` and `authenticated` |
| `expenses` world-readable and world-writable (`WITH CHECK (true)` to `public`) | replaced with an admin-scoped read; `anon` grants revoked |
| `pin_hash` readable by clients | table grant replaced with a column grant |
| `delete_order_with_pin` had `search_path = public` | its bare `crypt()` failed on every call; now `public, extensions` |
| `toggle_menu_availability` callable by `anon` (unauthenticated) | this project grants new `public` functions EXECUTE for `anon` by default, so `revoke ... from public` alone doesn't touch it — needs `revoke ... from anon` by name, same as the row above |
| `anon` and `authenticated` held `TRUNCATE` on every table but `expenses` | revoked. **RLS does not apply to `TRUNCATE`** — it is gated by table privilege alone, so no policy here was ever consulted. The anon key ships in the published app, which made wiping sales history or either audit log a single call. `anon` now has nothing in `public`; `alter default privileges` keeps new tables from reopening it |
| `order_override_log` readable by `admin` only | widened to `admin, superadmin`, matching the `expenses` fix — see [database.md](database.md#order_override_log) |
| `paid → unpaid` was ungated: any authenticated client could reopen a paid order and unlock every line item on it, with no PIN and no audit row | `prevent_direct_cancel` now also refuses `'paid'`/`'cancelled'` → `'unpaid'` without `app.pin_verified`, which only the PIN RPCs set |
| Reducing a line then raising it deducted the difference from stock twice, a shortfall indistinguishable from ingredients going missing | `is_stock_deducted` replaced by `stock_deducted_qty`; deduction is now the difference, and the editor refills a reduced row before opening a new batch — see [database.md](database.md#order_items) |

Re-check any time with:

```sh
# via the Supabase MCP server, or the Advisors tab in the dashboard
get_advisors(type: "security")
```

## Outstanding

- Retire `cancel_order_with_pin` (v1) once every device runs a current build
- Most accounts are admins; the PIN gate only constrains non-admins, so shrinking
  that set matters more than setting more PINs
- Delete the `TEST Admin` / `TEST Kasir` production accounts
- Enable leaked-password protection in Auth settings
- Two-step is optional (the owner's decision, December 2026): until superadmin
  and owner turn it on, a password alone opens those accounts, in the app and
  through the API. If they both enrol, `app_role()` could later refuse aal1 for
  those two roles outright (enrolment itself is an Auth call, not a database
  one, so it would still work)
- `deduct_stock_for_order` with `p_force` subtracts with no floor, and `stock`
  has no `quantity >= 0` check, so forcing past a shortage drives stock negative
- Order creation is three separate round trips (order, items, deduct) with no
  transaction around them. The cashier cannot delete an order, so a failure
  part-way through cannot be rolled back and leaves a real order behind. A
  single `create_order_with_items` RPC would make it atomic
- Drop the derived `is_stock_deducted` column once every device runs a build that
  reads `stock_deducted_qty`. It is kept only so an older APK still works
- QR ordering has no captcha; see [Table QR ordering](#table-qr-ordering) for
  what a Turnstile check would take
- The `kitchen` account reads everything a cashier reads (prices, payments).
  It needs only open orders' lines; scoping its reads would mean role-aware
  read policies on `orders`, `order_items` and `order_payments`
- A locked or backgrounded tablet rings for table orders and requests, but not
  for slow lines ([architecture.md](architecture.md#push-notifications))
- A correction reducing a line far enough to delete its row loses that row's
  funded quantity, so raising the quantity afterwards deducts again. Recorded
  stock ends lower than reality, which is the safe direction, but it is a gap
