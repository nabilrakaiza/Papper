# Database

Postgres 17 on Supabase. Everything lives in the `public` schema; `pgcrypto`
and `uuid-ossp` are installed in `extensions`.

The full schema is versioned under [`../supabase/migrations/`](../supabase/migrations).
`20260101000000_baseline.sql` is a reconstruction of the schema as it stood
before it was put under version control; every file after it is an incremental
change.

## Tables

### `profiles`
One row per auth user, created automatically by the `on_auth_user_created`
trigger on `auth.users`.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | uuid PK | FK → `auth.users(id)` ON DELETE CASCADE |
| `role` | text | `'pending'` (default: no access until promoted), `'cashier'`, `'admin'`, `'superadmin'`, `'owner'` or `'kitchen'` — see [security.md](security.md#role-model) |
| `name` | text | display name |
| `pin_hash` | text | bcrypt hash of a 6-digit manager PIN; **not client-readable** |

Clients are granted `select (id, role, name)` only. A `select("*")` will fail —
this is intentional, see [security.md](security.md#pin-storage).

### `menus`
| Column | Type | Notes |
| --- | --- | --- |
| `id` | bigint PK | identity |
| `name` | text | |
| `price` | integer | Rupiah, `> 0` |
| `category` | text | see `MenuCategory` in `types/order.ts` |
| `available` | boolean | default `true`; toggled from the cashier availability tab via `toggle_menu_availability` |
| `cogs_mode` | text | `'ingredients'` or `'manual'`; `superadmin`-only to change |
| `manual_cogs` | numeric | null unless `cogs_mode = 'manual'`; `>= 0`; `superadmin`-only to change |
| `is_active` | boolean | default `true`; `false` = soft-deleted, hidden from ordering/availability/COGS lists |

<a id="menu-details"></a>
### `menu_details`

What an admin set for a menu on the customer page (`20261224150000`). One row
per menu, only for menus somebody changed.

| Column | Type | Notes |
| --- | --- | --- |
| `menu_id` | bigint PK | → `menus`, ON DELETE CASCADE |
| `description` | text | ≤ 400 |
| `photo` | text | the large picture's name in the bucket `menu-photos`, `<menu id>/<32 hex>.webp` or `.jpg`; the small one has `-s` before the extension |
| `updated_at`, `updated_by` | | |

In both, `null` means "not set here, use the page's own file" and `''` means
"none on purpose". The bucket is public (pictures are read by address), takes
WebP and JPEG up to 500 KB, and is created by the migration. Written only by
`set_menu_description` and `set_menu_photo`. Uploaded pictures are in Storage,
**not in a `pg_dump`**. Tests: `supabase/tests/menu_details_test.sql`.

<a id="menu-options"></a>
### `menu_options`

The sauces, syrups and toppings a customer picks on the QR page that can run
out by themselves (`20261226100000`). Twelve rows, made by the migration.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | text PK | also the `id` in `CHOICES` (`public/pesan/app.js`), e.g. `saus-mushroom` |
| `group_name`, `name`, `sort` | | how the Ketersediaan tab shows them |
| `available` | boolean | default `true`; written only by `set_menu_option_available` |
| `updated_at`, `updated_by` | | |

Which dish offers which option is in the page, not here. In the realtime
publication, so every tablet follows. See
[Choices that run out](architecture.md#choices-that-run-out). Tests:
`supabase/tests/menu_options_test.sql`.

### `stock`
| Column | Type | Notes |
| --- | --- | --- |
| `id` | bigint PK | identity |
| `name`, `unit` | text | set at creation; changed afterwards only by `correct_stock`. Not unique in the schema, but the app treats the pair as an item's identity — see [Renaming a stock item](#renaming-a-stock-item) |
| `quantity` | numeric | default 0 |
| `price_per_unit` | integer | Rupiah |
| `updated_at`, `last_purchase_date` | timestamptz | |
| `is_active` | boolean | default `true`; `false` = soft-deleted, hidden from restock/recipe pickers |

Raising `quantity` fires `after_stock_change`, which logs an `expenses` row.

#### Renaming a stock item

`correct_stock` can change `name` and `unit` (superadmin, pencil icon on the
Stok tab). Everything that refers to the item does so by `stock_id`, so recipes,
purchases and the correction log follow a rename; `expenses.name` and
`admin_correction_log.target_name` keep what the item was called at the time.

**A unit change is a relabel, not a conversion.** `quantity`, `price_per_unit`,
every `menu_ingredients.quantity` and every `expenses` row for the item are
plain numbers counted in the unit, and none of them is rescaled: "gram" → "kg"
leaves 500 gram reading as 500 kg. The dialog warns and lists the menus whose
recipes use the item; the quantity and price can be fixed in the same save, the
recipes by hand on the HPP tab.

`correct_stock` refuses a name + unit that another row (active or not) already
has, compared case-insensitively, with SQLSTATE `23505`. Restocking finds the
row to add to by id, falling back to that pair, so two rows sharing it would let
a purchase of one land on the other. Only a call that changes the pair is
checked — a quantity correction still works on a row that already has a twin.

### `menu_ingredients`
Recipe join table. `menu_id` → `menus`, `stock_id` → `stock`, both
ON DELETE CASCADE. `quantity` is stock units consumed per one menu item.

### Bahan non-stok

Seasoning, marinade, sauces, frying oil: ingredients that cost money but are
not counted out per portion. They live in their own tables, apart from `stock`,
because nothing about stock fits them. They have no quantity, no deduction and
no shortage warning. `check_stock_for_order`, `deduct_stock_for_order` and
`stock_usage_report` never read these tables. What they do have is an
**estimated cost per portion**, which counts in HPP. Added in
`20261209141737_non_stock_items.sql`.

```
cost per portion = price_per_unit / portions_per_unit
a menu's share   = portions × price_per_unit / portions_per_unit
```

Kecap at Rp 25.000 a botol, about 50 portions a botol, comes to Rp 500 a
portion. `price_per_unit` is the newest purchase's price, so HPP follows the
market the way stock's does. `portions_per_unit` is a judgement, which the
[monthly check](#monthly-check-non_stock_usage_check) helps tune.

#### `non_stock_items`
| Column | Type | Notes |
| --- | --- | --- |
| `id` | bigint PK | identity |
| `name` | text | unique, compared case-insensitively and trimmed (`non_stock_items_name_key`) |
| `unit` | text | the unit it is bought in (botol, kg, jerigen, batch). A change is a relabel, not a conversion, as for stock |
| `price_per_unit` | integer | Rupiah, `>= 0`. Set by the superadmin at creation, then by each newer purchase |
| `portions_per_unit` | numeric | `> 0`; roughly how many portions one unit covers |
| `last_purchase_date` | timestamptz | the newest purchase's `expense_date` |
| `is_active` | boolean | `false` = removed from the list and the recipe picker |
| `created_at`, `updated_at` | timestamptz | |

#### `menu_non_stock_items`
`menu_id` → `menus`, `non_stock_item_id` → `non_stock_items`, both ON DELETE
CASCADE, unique together. `portions` (numeric, `> 0`, default 1) is how many of
the item's portions one menu item takes: 2 for a dish that gets double sauce.

#### How it enters HPP
Only in `'ingredients'` mode, where the raw cost is the stock recipe **plus**
these links. A menu is uncosted (NULL) only when it has neither kind of row, so
a drink costed by syrup alone is costed. A `'manual'` menu ignores its links.
The HPP screens (`lib/nonStock.ts`) and `sales_report_data` compute it the same
way, in the same order.

**Removing an item does not take it out of HPP.** Like a removed stock item, a
removed bahan non-stok still counts on every recipe that links it; removal only
hides it from the list and the picker. The remove dialog names the menus still
linked.

**`ADDITIONAL_COGS_PERCENT` is applied on top**, to the whole raw cost
including these items. If that 10% was ever meant to cover exactly these
ingredients, they are now counted twice for every menu that links them. See
[Owner reports](#owner-reports) for where the figure lives.

#### Purchases
`record_non_stock_purchase` writes an ordinary `expenses` row with
`non_stock_item_id` set, so the spend shows on Pembelian (tagged NON-STOK) and
on the owner's Pembelian page next to restocks. It moves the item's price only
when the purchase is the newest one: a receipt from three weeks ago, typed in
today, must not replace yesterday's price. `delete_expense_entry` removes a
mistaken one like any other expense. Doing so does not restore the previous
price, the same as for stock.

#### Monthly check (`non_stock_usage_check`)
Per item over an inclusive range of Jakarta dates:

| Field | Meaning |
| --- | --- |
| `spend`, `quantity_bought`, `purchases` | its `expenses` rows in the range, by `expense_date` |
| `portions_sold` | Σ `order_items.quantity × portions` over **paid** orders dated by `paid_at`, on `'ingredients'` menus. These are the same portions `sales_report_data` charged to HPP |
| `estimated_cost` | `portions_sold × cost per portion` at today's price, **before** the 10% |
| `suggested_portions_per_unit` | `portions_sold / quantity_bought`: the figure that would have made the estimate match the spend. NULL unless something was bought and sold |

It is a guide, not a reconciliation. A bottle bought on the 30th is used next
month, so a single month reads high and the next low; the screen offers a
3-month view for that reason. A superadmin can apply the suggestion from the
screen, which rewrites `portions_per_unit`. Since recipes and prices are read
as they are now, that also changes HPP in past periods' reports, as every
recipe change does.

### `orders`
| Column | Type | Notes |
| --- | --- | --- |
| `id` | bigint PK | identity |
| `daily_number` | integer | 1, 2, 3… restarting at midnight Asia/Jakarta. Set by the `orders_assign_daily_number` trigger on insert and never changed after. Unique per Jakarta date. See [Daily order number](#daily-order-number) |
| `customer_name`, `seat` | text | |
| `discount` | integer | percentage, 0–100 |
| `tax` | integer | NOT NULL, default 10 — percentage, 0–100. Set on the payment screen and frozen with the discount at the first payment. 10 on every order taken before it became editable |
| `status` | text | `'unpaid'` (default), `'paid'`, `'cancelled'` |
| `is_dine_in` | boolean | false = takeaway |
| `created_at` | timestamptz | when the order was taken |
| `paid_at` | timestamptz | when the order first became `'paid'`; NULL until then. Set by the `orders_stamp_paid_at` trigger with the server's clock, never by the client, and kept through a correction. See [Which day an order counts under](#which-day-an-order-counts-under) |
| `reopen_seq` | integer | NOT NULL, default 0 — how many times this order has been reopened to correct it. See [Corrections](#corrections) |
| `table_id` | bigint | → `tables(id)`, nullable. Set when the order was opened or joined by an accepted [QR table request](#table-qr-ordering); null for an order taken at the till. The free-text `seat` is still what is printed |
| `member_id` | bigint | → `members(id)`, nullable — the member this order belongs to. Settable by a plain update while the order is unpaid; frozen once paid (unless the PIN flag is set) and while the order carries a member benefit. See [Members](#members) |

`status` has no CHECK constraint — the allowed values are enforced by
convention and by the `OrderStatus` type in `types/order.ts`.

#### Which day an order counts under

**The day of `coalesce(paid_at, created_at)`** — a paid order on the day it was
paid, an order still open (or cancelled before it was ever paid) on the day it
was taken. A table that orders on the 1st and settles on the 2nd is in the
2nd's figures, which is the day its money went into the drawer.

Every money figure follows this: `owner_sales_report`, `daily_sales_report`,
the cashier's Penjualan Harian cards and "paid today" list, and the admin's
Penjualan, Perbandingan and order drill-down. Screens that query `orders`
directly use `orderDayFilter()` in `lib/orderDay.ts`, so a list of a day's
orders adds up to the report for that day.

- **A split bill** is one order and becomes `'paid'` when its last payer
  settles. All of it counts on that day, including a share handed over on an
  earlier one — so on the earlier day the drawer is over by that share. Until
  the last payer settles, the part-paid order shows on the day it was taken.
- **A correction does not move an order.** `paid_at` is stamped once; reopening
  and settling again leaves it alone.
- **Busy hours** (`hourly`) are filed under the hour the order was *taken*.
  Which orders are in the report is still decided by `paid_at`.

Still dated by `created_at`, because they describe when an order was taken
rather than when money moved: the daily order number, `stock_usage_report`,
and `owner_orders` (the owner's Pesanan list).

An old app build needs no update for this to be recorded — it marks an order
paid with a plain update of `status`, and the trigger does the rest. What an
old build cannot do is *read* by `paid_at`: its own lists keep dating by
`created_at` until it is replaced.

**There are no payment columns on `orders`.** How an order was paid lives in
[`order_payments`](#order_payments) and nowhere else. `orders` carried
`method_of_payment` and `payment_amount` until `20260906100100`; the latter is
why they went, because it held the cash *tendered* for `Cash` and the *bill* for
every other method, so it could not be summed into a revenue figure and the
receipt printed a recomputed total rather than trusting it. Neither column could
describe a split bill at all.

History was moved across by `20260906100000_backfill_order_payments.sql` before
the columns were dropped. **`20260906100100` is the one migration in this project
that is not backwards compatible**: builds predating the split-bill release write
both columns in `markPaid`, so any tablet still on such a build cannot take
payment against this schema.

#### Daily order number

The short number printed on the kitchen ticket (`ORDER #15`) and shown on the
order cards. `id` never resets, so it is still the identifier everywhere else;
`daily_number` repeats every day and only means something next to the date.

It is assigned in the database, not the app, from `order_daily_counters` (one
row per Jakarta date holding the last number handed out). The trigger's upsert
on that row takes a lock, so orders created at the same moment get consecutive
numbers. The counter only moves forward, so a number is never reused.

**Gaps are expected.** Cancelling with the PIN deletes the order, and a save
that fails after the order row is written deletes it too; either way its number
is already spent. It is stored rather than computed on read for the same
reason: numbering on read would renumber the rest of the day after every
deletion, and tickets already in the kitchen would stop matching the screen.

`order_daily_counters` has RLS on and no policies, and `anon`/`authenticated`
hold no privileges on it. Only the `SECURITY DEFINER` trigger function touches it.

### `order_items`
| Column | Type | Notes |
| --- | --- | --- |
| `id` | bigint PK | identity |
| `order_id` | bigint | → `orders(id)` ON DELETE CASCADE |
| `menu_id` | bigint | → `menus(id)`, **nullable** — NULL marks a custom off-menu item priced by the cashier |
| `name`, `price`, `quantity` | | copied from the menu at order time, so later price changes do not rewrite history |
| `is_sent` | boolean | sent to the kitchen |
| `is_cancelled` | boolean | |
| `print_batch` | integer | groups items across repeated kitchen tickets |
| `notes` | text | |
| `stock_deducted_qty` | integer | NOT NULL, default 0 — how many units of this line stock has already funded |
| `is_stock_deducted` | boolean | NOT NULL, default `false`; **derived** from `stock_deducted_qty > 0`, kept for older builds |
| `customer_num` | integer | NOT NULL, default 1 — which payer settles this line on a split bill |
| `sent_at` | timestamptz | when this line's kitchen/bar ticket first printed, server clock. **Owned by a trigger** — see [Kitchen status](#kitchen-status) |
| `served_at`, `served_by` | timestamptz, uuid | when it reached the table, and who tapped it. Set only by `mark_items_served` and `set_line_served_units` |
| `served_qty` | integer | units of the row already out, `quantity` once `served_at` is set; for "1 of 2 diantar". Same two functions only (`20261212100400`) |
| `discount_amount` | integer | NOT NULL, default 0 — rupiah off the **whole row** (not per unit), `0 ≤ discount_amount ≤ price × quantity`. Only the member-benefit RPCs can set it. See [Line discounts](#line-discounts) |
| `discount_kind` | text | NULL, or `'tumbler'`, `'reward'`, `'birthday'`, `'welcome'`, `'promo'` — why the row is discounted. NULL exactly when `discount_amount` is 0 |

`stock_deducted_qty` has to survive an edit. The screens keep it on lines they
carry over and leave it at 0 on lines they add, so `deduct_stock_for_order` only
ever sees genuinely unfunded quantity. Resetting it made each re-save deduct the
entire order's ingredients again.

**It is a quantity and not a boolean because stock is never returned.** It was
`is_stock_deducted`, a flag meaning "this row's whole quantity has been taken",
and `deduct_stock_for_order` took the row's whole quantity whenever it read
false. That holds until a line is reduced: after cutting a line from 5 to 2 the
flag still says "deducted", but 5 units left the store and only 2 are recorded.
Raise it back to 5 and the editor appended the extra 3 as a new row with the flag
unset — 8 deducted for an order of 5, a shortfall indistinguishable from
ingredients going missing. Fixed in `20260912090000`.

The quantity says what actually happened. Deduction is the difference,
`quantity - stock_deducted_qty`; a reduction leaves the column alone, so the row
carries a funded quantity *larger* than its own quantity, and raising the line
back costs nothing because the difference is no longer positive. That headroom is
the right answer for the kitchen too, which is why the editor refills an existing
row before opening a new print batch: that quantity was already made once.

One residual case is knowingly unfixed: reducing a line far enough to delete a
whole row throws that row's headroom away with it, so raising the quantity
afterwards deducts again. Recorded stock only ever ends up lower than reality,
which is the safe direction and the one this project accepts everywhere else.

`is_stock_deducted` is still there and is now **derived** — `derive_stock_deducted_flag`,
a BEFORE trigger, sets it from the quantity on every write, so the two cannot
disagree. It was kept rather than dropped because `20260906100100` already
stranded older builds once and doing it again to a till that takes money all day
is not worth the tidiness. Clients read and write `stock_deducted_qty`; anything
still writing the boolean has its value discarded and replaced, not rejected.

Line items are edited through `save_order_items`, **not** by replacing the whole
set. See [Editing line items](#editing-line-items).

**Stock is never returned.** Reducing a line's quantity does not credit stock
back, and neither does cancelling an order — `cancel_order_with_pin_v2` flips
the statuses and nothing touches `stock`. This is a deliberate decision, not an
oversight: by the time an order is cancelled or trimmed the food is usually
part-cooked, and there is no way to know whether it gets served to someone else
or thrown away. Assuming it is gone can only make recorded stock *lower* than
reality, which is the safe direction — the opposite error would have the app
promising ingredients that are not on the shelf.

The consequence to remember when reading any stock figure: recorded stock is a
floor, not an exact count, and periodic `correct_stock` reconciliation against
a physical count is the intended correction path.

A NULL `menu_id` is a custom line item: something sold that isn't on the menu,
with a name and price typed by the cashier. It has no row in `menus` and so no
recipe, which means the stock RPCs find no ingredients for it and it never
deducts stock or blocks an order for a shortage. It is otherwise an ordinary
line — it counts toward the subtotal, discount and tax, prints on kitchen
tickets and receipts, and appears in the sales reports, all of which read the
denormalised `name`/`price`/`quantity` rather than joining `menus`.

#### Line discounts

A line discount is a rupiah amount taken off one row **before** the order's
discount % and tax:

```
line net = price × quantity − discount_amount
subtotal = Σ line net
total    = orderTotal(subtotal, discount %, tax %)
```

`orderTotal()` itself did not change; only its input did. A row with no line
discount has `discount_amount = 0`, so for every order taken before line
discounts existed the subtotal is the same integer and the total the same
rupiah. In the app, every subtotal goes through `itemsSubtotal()` (or
`rowsSubtotal()` for raw rows) in `lib/constants.ts`; never sum
`price * quantity` by hand.

Putting the line discount first means a free item is not discounted twice by
the order's %, and tax is charged on what the customer actually pays.

The columns are written only by `apply_member_benefit` and
`remove_member_benefit`, which set the transaction-local flag
`app.member_benefit`. The `guard_line_discount` trigger refuses any insert with
a non-zero discount, and any change to the two columns, without that flag. It
also refuses changing `menu_id` or `price` on a discounted row, so a free coffee
can't be turned into a free steak. `save_order_items` never names the columns,
so editing an order leaves them alone. Both columns are on
`prevent_locked_order_item_change`'s frozen list, so they lock with the rest of
the row at payment.

On a split bill the discount stays on the row id it was applied to. Carving
units off a discounted row into another payer's row leaves the discount behind
on the original, which still has at least one unit, so the check holds.

#### Editing line items

`save_order_items(p_order_id, p_items jsonb, p_force boolean)` is the only path
that edits an order's lines. A payload entry carrying an `id` updates that row,
one without an `id` is inserted, and any row absent from the payload is deleted.
**Columns the payload does not mention are left untouched.**

That last property is the point. It replaced a delete-everything-and-reinsert,
which had to restate every column and therefore destroyed any column it forgot.
That produced both of the bugs described above and below — `is_stock_deducted`
reset on every save, and a revert path that carried a `category` key
`order_items` has no column for. A wholesale rewrite re-arms that trap every
time a column is added, and `customer_num` is a column that was added.

The RPC calls `deduct_stock_for_order` as its final act, inside the same
transaction, so a shortage aborts the whole edit. This retired a hand-rolled
revert that issued its own compensating writes and could itself fail, logging
`CRITICAL: Failed to revert order items` and leaving the order in neither state.

It is `SECURITY INVOKER` — cashiers already hold every grant it needs, so RLS
and both `order_items` triggers apply to its writes exactly as to a direct one.
It is not a way around the paid-order lock or the per-payer lock.

### `order_payments`
**The record of how an order was paid.** One row for an ordinary order, one per
payer for a split bill, none at all while the order is still open.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | bigint PK | identity |
| `order_id` | bigint | → `orders(id)` ON DELETE CASCADE |
| `customer_num` | integer | matches `order_items.customer_num`; unique per order |
| `customer_label` | text | the name the cashier typed for this payer, for the receipt |
| `amount` | integer | this payer's share of the bill — the revenue figure. **Negative on a correction that handed money back.** `>= 0` on an original payment, because a 100% discount is a real bill of nothing; `<> 0` on a correction, because a row recording no movement is not written at all |
| `amount_tendered` | integer | cash handed over, for change. NULL for every other method |
| `method_of_payment` | text | one of the four real methods; never `'Split'` |
| `reopen_seq` | integer | NOT NULL, default 0 — which correction round this row settles |
| `approved_by` | uuid | → `profiles(id)`, nullable — the superadmin whose PIN authorised the correction. Stamped by the database, never by the client |
| `created_at` | timestamptz | |

`amount` and `amount_tendered` are deliberately separate, which is the whole
point of the table. The `orders.payment_amount` it replaced conflated them: for
cash it held the tender, so it overstated takings by whatever change was given
and could not be summed. `order_payments.amount` is always the bill and is
directly summable; `amount_tendered` is only ever cash actually handed over.

Writing order for an ordinary payment is **payment row first, then close the
order**. `prevent_locked_order_payment_change` refuses any write against an
order that is already `paid`, so closing first would lock the order against the
very row that records how it was paid.

**A payment row locks that payer's line items**, even while the order as a whole
is still `unpaid`. Payment used to lock everything at once, but a split order
stays open until the last payer settles — without this, the first payer's items
would still be editable after they had paid and left, free to disagree with the
receipt in their hand. Fulfilment bookkeeping (`is_sent`, `print_batch`,
`notes`) stays open, exactly as on a fully paid order, because kitchen reprints
need it.

Splitting a bill never moves anything between orders: it is an `UPDATE` of
`order_items.customer_num`, so it reverses cleanly, stock is untouched and no
kitchen ticket is disturbed. Sibling orders were considered and rejected —
cashiers have no `DELETE` grant on `orders`, so carving an order into siblings
could never be undone at the till.

#### Corrections

A customer pays and only then realises the bill is wrong. `reopen_order_with_pin`
puts the order back to `'unpaid'` and increments `orders.reopen_seq`; the lines
are corrected through the ordinary editor, and the difference is settled as one
more row here.

**There is no `'reopened'` status.** A fourth value would have to be taught to
every screen, filter and report that switches on status, and an order in
mid-correction would be neither paid nor unpaid in any of them. `'unpaid'`
already means "open, owes money", which is exactly what a correction is.

**Any paid order can be reopened, whatever its age.** `reopen_order_with_pin`
has no date check, and the cashier app offers Koreksi on today's paid orders
from the order list and on any day's from Penjualan → the order's detail
screen. A reopened order is `'unpaid'`, and the order list loads every unpaid
order regardless of date, which is how the editor and payment screen find one
from last week.

**Correction money is booked on the day the order was first paid, not the day
it moved.** Every report — `owner_sales_report`, `daily_sales_report`, the
Penjualan cards — dates an order and all its payments by `orders.paid_at`,
which a correction does not change. A refund handed over today on an order
paid on 20 Sep changes 20 Sep's figures and none of today's, and while that
order is reopened it drops out of 20 Sep's report altogether until it is
settled again. So today's drawer would not reconcile against today's figures;
the Penjualan screen lists those rows separately as "Koreksi pesanan hari lain"
(`reopen_seq > 0`, `order_payments.created_at` on the chosen day, order counted
under another day), with a total per method.

**`order_payments` is append-only.** A correction adds a row; it never rewrites
or deletes the one already there. Money handed back is a negative `amount`.
Rewriting the original instead would break reconciliation: paid Rp 100.000 by
QRIS, corrected to Rp 80.000, Rp 20.000 back in cash — recorded as "QRIS 80.000"
the provider's settlement says 100.000 and the drawer is 20.000 short with
nothing explaining either. Two rows, QRIS +100.000 and Cash −20.000, describe
what happened and net to the right revenue.

The payoff is that **every report stays correct with no query change**. Anything
summing `amount` — `admin/sales.tsx` per method, `cashier/sales.tsx` for what has
been collected, `amountCollected()` — nets a correction out automatically. The
headline figure comes from items × discount, which the edit already corrected, so
headline and breakdown still agree. Note that a negative row still counts as one
transaction in the per-method *count*, which is honest (it was a real drawer
movement) but worth knowing when reading that column.

**There is no `kind` column.** The sign of `amount` already says which way the
money went, and within one round a payer either owes more or is owed — never
both. So the unique key is `(order_id, customer_num, reopen_seq)`: one row per
payer per round, which is also what preserves the double-tap and second-tablet
guard the old `(order_id, customer_num)` key was doing.

**The per-payer item lock is scoped to the round.** A payer's lines are frozen
while they hold a payment row *at the order's current `reopen_seq`*. On an order
that has never been corrected everything is round 0 and the behaviour is exactly
what shipped with the split bill; after a reopen the old rows sit at round 0 while
the order is at round 1, so nothing is locked and the correction can be made.

**The editor is payer-aware.** It keys its quantities by `(menu_id, payer)`
rather than by dish, so on a split bill the cashier picks whose line to change
and each person's rows are diffed against their own numbers. Before that it saw
one pooled figure per dish — "Kopi 4" for two people holding two each — so
reducing to 3 had to guess whose row to trim, and an added item always landed on
payer 1 with no way to charge anyone else. Re-dividing afterwards is also allowed
during a correction (see `canResplit`), which is safe only because
`payerNumbers` keeps anyone with payment history in the payer set.

**Stock is not credited back** when a correction removes a line — the same rule
as everywhere else in this table. The payment screen says so out loud, because
"we never ordered this" is the one case where a cashier might reasonably expect
otherwise.

### Kitchen status

Whether each line has gone to the kitchen/bar and come back, for the
kitchen/bar monitor, the cashier's order cards, the slow-line alarm and the
customer's QR page (`20261209160100_kitchen_status.sql`).

**Nothing is stored but two times and a count per line.** A line is
*unprinted* (`is_sent` false), *cooking* (printed, `served_at` null, maybe
some units out: `served_qty`, see [Serving part of a line](#serving-part-of-a-line))
or *served*. Round and
order statuses are counted from that in `lib/kitchenStatus.ts`, so they cannot
drift from the lines:

| | Shown as |
| --- | --- |
| round (one `print_batch`) | "Belum dicetak" while any line is unprinted, "Dimasak x/y" (portions served of the round), "Tersaji" |
| order | "Lunas" once paid; otherwise "Tersaji · menunggu bayar" when every line is served, "Belum dicetak" when nothing is printed yet, else "Diproses x/y" |

Adding to a served order opens a new round ("Belum dicetak"), which takes the
order out of "Tersaji" by itself.

**A kitchen line** is every row of an order sharing round, dish, name and note.
The split bill carves one line into several rows (one per payer); to the kitchen
they are still the one line the ticket printed, and `mark_items_served` serves
all of them together.

**`stamp_kitchen_times`** (BEFORE INSERT OR UPDATE on `order_items`, definer)
owns all three columns, so whatever a client sends for them is overwritten:

- `sent_at` is set the moment `is_sent` flips false → true — what
  `markItemsSent` does after a ticket prints. A reprint keeps the first time.
  No app change was needed to start the clock.
- A row **inserted** already sent is a carve, not a print: it copies all three
  times from the row it was cut from. `save_order_items` updates before it
  inserts, so that row is still there to copy from.
- `served_at` / `served_by` change only while `mark_items_served` holds the
  transaction-local `app.kitchen_serving` flag.

The paid-order and per-payer locks leave these columns alone (they are not in
the frozen list), so a takeaway paid up front can still be marked served.

**No backfill.** A line printed before `20261209160100` has no `sent_at`: it
shows no timer and never rings. Kept per line rather than per ticket so a future
wait-time prediction has dish-level data to learn from.

**Combining tables** (`merge_orders(source, target)`) moves every line of one
open order onto another in one transaction, renumbering the source's rounds
after the target's (its round 1 becomes, say, round 3), and deletes the emptied
source. Lines keep their printed, served and stock state; nothing is deducted
or returned. The source's QR requests are repointed, the target's seat becomes
"Meja 3 + Meja 5". Refused with a reason, not an error, when either order is
paid or a correction (`not_open`, `in_correction`), when either has any
payment row (`payment_started` — a split bill under way), when the discount
or tax differ (`terms_differ`), or when the source has override-log rows
(`has_log`; deleting it would break that foreign key and lose the trail).
Since `20261209190000` it also refuses when the source carries a member benefit
(`member_benefit` — deleting the source would cascade its `member_redemptions`
row away while the moved line kept its discount, freeing the reward to be
claimed again), and when the two orders belong to different members
(`members_differ`). Otherwise a source's member moves onto a target that has
none.

### Table QR ordering

A customer's order from the table QR is a **request** until a cashier accepts
it; it never writes `orders` itself. Security model:
[security.md](security.md#table-qr-ordering).

```
 customer page ── submit_table_order ──▶ table_requests (pending)
                                              │
               ┌──────────── cashier ─────────┼──────────────┐
               ▼                              ▼              ▼ 10 min, untouched
      accept_table_request           reject_table_request    expired
               │                              │
   lines into the table's open order    rejected (+ reason)
   (or a new one), stock deducted,
   status accepted, order_id set
```

**`tables`** — `id`, `label` (unique, case- and space-insensitively), `token`
(22-character URL-safe random, unique), `is_active`, `created_at`; `opened_at`
/ `opened_by` (last Buka meja) and `closed_at` (last Tutup meja); `area_id`
(below); `sort_order` (`20261219110000`: its place in its area, or in
Lainnya, 1 first). Tables are never deleted; retire one with `is_active =
false`. Clients read `id, label, is_active, created_at, area_id, sort_order`
(a column grant: the token only comes through `list_tables_with_tokens`).

A trigger (`tables_place_last`) puts a new table last in its area, and a table
that changes area last in the new one, unless the statement sets `sort_order`
itself. So a bulk add keeps its own order (J3-01…J3-05) and `seed.sql` sets the
café's order explicitly. Ties (only a race makes them) fall back to the label
in natural order, `table_label_sort_key(label)` compared `COLLATE "C"` (every
run of digits padded, so J3-2 comes before J3-10).

**`table_areas`** (`20261212120000`) — `id`, `name` (1–40, unique case- and
space-insensitively), `sort_order` (the café's layout: lists show areas in
this order), `created_at`. `tables.area_id` references it ON DELETE SET NULL;
a table with no area is shown as "Lainnya", after every area. Staff read it
(RLS on `app_role()`, like `tables`); only a superadmin writes, through
definer RPCs that check `caller_role()`:

| Function | Does |
| --- | --- |
| `create_table_area(name)` | adds an area, last in the order; a duplicate name raises 23505 |
| `rename_table_area(id, name)` | renames |
| `reorder_table_areas(ids[])` | sets the order: the listed areas first, in that order, then the rest as they were |
| `delete_table_area(id)` | deletes; its tables move to Lainnya, last there, in their old order. Returns `{ ok, moved_to_lainnya }` |
| `set_table_area(table, area)` | moves a table to an area, or to Lainnya with null; it goes last there |
| `create_table(label, area default null)` | one table (replaces the one-argument version; a call with only `p_label` still works) |
| `bulk_create_tables(area, prefix, from, to, pad default 0)` | `prefix` + each number from `from` to `to`, zero-padded to `pad` digits: (`'J3-'`, 1, 5, 2) is J3-01…J3-05. At most 100 a call, numbers 0 or more, labels at most 40 characters. A label that already exists (any case, any area, active or not) is skipped: returns `{ ok, created: [labels], skipped: [labels] }` |
| `move_table_in_area(table, direction)` | `20261219110000`. -1 moves the table one place up in its area, 1 one place down, swapping with its neighbour among the area's tables, active or not. Renumbers the area 1, 2, 3… first; at the top or bottom it does nothing. Other directions raise 22023 |

`list_tables_with_tokens()` and `staff_tables()` return each table's
`area_id`, `area` (the name; `staff_tables` also `area_sort`) and
`sort_order`, sorted by area, then `sort_order`. The anon functions return the area's name next to the label:
`qr_menu` and `table_bill` as `table_area`, `table_request_status` as
`table_area` and, for a moved order, `moved_to_area`. Null for a table in
Lainnya.

**Open tables ("Buka meja", `20261211100100`).** `table_open_reason(table)`
says whether staff have opened a table. Since `20261212100300` a closed table
still takes a QR order: `submit_table_order` stores it with
`table_requests.table_was_open = false`, and the cashier's queue marks it to be
checked before accepting (it used to refuse with `table_closed`). A table is
open when:

| Reason | When |
| --- | --- |
| `order` | it has an unpaid order (`orders.table_id`) created after `closed_at` |
| `opened` | `opened_at` is within the last 30 minutes |


Paying the last unpaid order on a table closes it: the `close_table_when_paid`
trigger on `orders` does what `close_table` does (`20261212100600`). Until
then a table stayed open for 15 minutes after its last payment (a `paid`
reason), long enough for the next group to see the previous bill on the QR
page. Otherwise nothing runs to close a table; the rule is evaluated per
request. Staff RPCs
(cashier, admin, superadmin): `open_table(id)` sets `opened_at` and clears
`closed_at`; `close_table(id)` clears `opened_at` and sets `closed_at`;
`staff_tables()` lists active tables with `open_reason`, `open_until`, their
unpaid order ids, their area and `check_alarm` (see [Table check alarm](#table-check)); `set_order_table(order, table)` links an unpaid order to a
table (renaming its `seat` to the label, and clearing that table's
`closed_at`; a closed table also gets `opened_at = now()`, a new visit) or,
with a null table, unlinks it. Since `20261212100900` it and `merge_orders`
close the table the order left when no unpaid order of that visit remains
(`close_table_if_empty`). `qr_menu` also returns
`table_open`, so the customer page can say so before a cart is built.

**`qr_settings`** — a single row (`id = true`): `enabled`, `opens_at`,
`closes_at` (Asia/Jakarta wall clock; `closes_at` earlier than `opens_at` runs
past midnight, equal means always open), `updated_at`, `updated_by`.

**`table_requests`** — `id`; `public_id` uuid, what the customer page polls
with; `table_id`; `customer_name` (≤ 40, optional); `status` (`pending`,
`accepted`, `rejected`, `expired`, CHECKed); `created_at`; `handled_at`,
`handled_by`; `order_id`, the order an accepted request went into, and
`print_batch`, the round its lines went into (both renumbered by
`merge_orders`); `reject_reason` (≤ 120); `missed_checked_at`,
`missed_checked_by`, set when staff tick off an expired one
(`20261224100000`); `reply` (≤ 120), `replied_at`, `replied_by`, the cashier's
last message to the customer (`20261224140000`), read by the page through
`table_replies`. Tests: `supabase/tests/replies_test.sql`.

**`table_request_items`** — `request_id` (ON DELETE CASCADE), `menu_id`,
`name`, `price`, `quantity` (1–20), `note` (≤ 120). Name and price are copied
from `menus` when the request is made, like `order_items`.

<a id="customer-requests"></a>
**`table_calls`** (`20261223100000`) holds customer requests that are not
orders: `public_id`; `table_id`; `kind` (`bill`, `cutlery`, `tissue`, `clean`,
`waiter`, `other`); `note` (≤ 120, required for `other`); `status` (`pending` →
`accepted` → `done`, or `rejected`, `expired`); `table_was_open`; `accepted_at`,
`accepted_by`, `closed_at`, `closed_by`; `reply`, `replied_at`, `replied_by` as
on `table_requests`. `qr_settings.calls_enabled` (off until
staff turn it on) decides whether the page offers them. Unanswered for 30
minutes they expire, and one accepted two hours ago counts as done, both lazily
(`expire_stale_table_calls`). Tests: the last section of
`supabase/tests/security_test.sql`.

<a id="push-tables"></a>
**`push_devices`** and **`push_sends`** (`20261224110000`): the cashier devices
that receive push notifications (`token`, `profile_id`, `session_id`,
`platform`, `last_seen_at`, `test_requested_at`, and `takes_checks`, set by
`enable_check_push(token)` from a build that has the table check alarm; and what
is switched off on that tablet, set by `set_push_switches(token, check_off,
order_off_on, call_off_on)` since `20261229100000`: `check_off` until changed, the
other two for the Asia/Jakarta day they hold), and a 7-day log of what was
sent (`kind`, `ref_ids`, `device_ids`, `sent_at`, `result`). No API role can
read either. Needs the `pg_net` and `pg_cron` extensions, which the migration
turns on. Tests: `supabase/tests/push_test.sql` and
`supabase/tests/notification_switches_test.sql`. See
[architecture.md](architecture.md#push-notifications).

**`kitchen_notices()`** (`20261229100000`, `kitchen` only): what a cashier still
has to answer, for the monitor to ring for. An array of `key`, `kind` (`order`,
`call`, `check`), `label`, `area`, `call_kind` and `since`, with the same time
limits as the cashier's queue, and `table_check_groups` for the checks.

**Expiry is lazy, and also runs every minute.** Every queue function first flips
pendings older than 10 minutes to `expired`, and the cashier app stops offering
them too. Since `20261224110000` `push_tick` does the same each minute, so
nothing depends on someone touching the queue.

**Accepting** (`accept_table_request(request, order, force)`) puts the lines on
payer 1 of the chosen unpaid order, or opens a new dine-in order whose `seat`
is the table's label and whose `customer_name` is the customer's name (or the
label). The lines join the order's newest batch if nothing in it has been
printed yet, otherwise open the next batch — so the kitchen ticket printed right
after carries exactly the request. It refuses an order mid-correction and an
order whose payer 1 has already paid, with a reason rather than an error.
Without `force` a shortage returns `{ ok: false, reason: 'shortage', shortages }`
and writes nothing, the same choice `addOrder` offers.

### Members

The member scheme: joining is free and never runs out. Members earn stamps for
what they spend, swap 15 of them for a free item, and get a birthday treat.
All of it is enforced here; the app only displays it. Added in
`20261209180100` as a paid yearly membership and made free in
`20261224120000`, before any member existed on the live project.

| Table | Holds |
| --- | --- |
| `member_settings` | one row (`id = true`): `stamp_every` (100000), `stamps_per_reward` (10), `reward_cap` (40000), `birthday_window_days` (7), `birthday_min_spend` (200000), `reward_categories`, `updated_at`, `updated_by`. Everyone reads it; only a superadmin updates it |
| `members` | `name`, `phone` (normalised to `62…` digits, unique), `birthday` (nullable), `promo_consent`, `consent_at` (promo consent), `data_consent_at` (agreement to store the data, required at registration since `20261212100700`; null for earlier members), `created_by`, `created_at`, `updated_at`, `erased_at`. Staff read it; writes only through RPCs |
| `member_stamps` | one row per paid order that earned any: `member_id`, `order_id` (unique), `order_total`, `stamps` (how many), `earned_at` |
| `member_redemptions` | one row per benefit applied: `member_id`, `kind`, `order_id`, `order_item_id` (unique, → `order_items` ON DELETE CASCADE), `amount`, `stamps_used`, `birthday_year` (set exactly when `kind = 'birthday'`), `promo_id` (→ `member_promos`, set exactly when `kind = 'promo'`), `uses` (units a promo discounted, 1 for every other kind), `created_by` |
| `member_promos` | the member promos, several per month; see [Member promos](#member-promos). Staff and owner read; only a superadmin writes, within the calendar lock |

**Status.** Registered is active, until erased (`member_is_active`). There is
no fee, no expiry and nothing to renew.

**Stamps are granted by the order, not by the app.** The
`member_order_status_change` trigger fires after an order's status changes:

- **Becoming `paid`** calls `member_settle_order`. If the order has a member,
  it computes `order_total(Σ line net, discount, tax)` and grants one stamp
  for every full `stamp_every` in it: Rp 170.000 earns 3, Rp 48.000 none.
- **Leaving `paid`** (a PIN reopen or a cancel) deletes that order's stamps,
  so a corrected order is counted again on repayment and stamps can't be
  farmed by reopening.
- **Becoming `cancelled`** also deletes the order's redemptions, which hands
  back any stamps a reward used.

**Stamp balance** is the stamps earned minus the `stamps_used` of every
redemption, including those on orders not yet paid. A reward is reserved the
moment it is applied, so the same 15 stamps can't be spent on two open tabs at
once. Removing the benefit, deleting the line (`ON DELETE CASCADE`) or
cancelling the order returns them. Stamps do not expire.

**Benefits.** `apply_member_benefit(item_id, kind)` locks the member row and
checks, in order: the order is unpaid and the line's payer hasn't paid; a
member is linked; the line has no benefit yet and is a menu item in
`reward_categories` (every category except Pastry, Paketan and Additions);
then per kind:

| Kind | Rule | Amount |
| --- | --- | --- |
| `reward` | balance ≥ `stamps_per_reward`; uses that many stamps | `min(price, reward_cap)` |
| `birthday` | today within ±`birthday_window_days` of the birthday (year wrap handled, 29 Feb → 28 Feb), none yet for this birthday, and the order's menu prices (before discounts and tax, the free item included) come to at least `birthday_min_spend`; works on the order the customer registers on | `min(price, reward_cap)` |

The birthday minimum holds until payment: the deferred trigger that guards
promo minimums (`check_member_promo_min_spend`) also refuses an edit that takes
an order with a treat on it below the amount.

`birthday_year` is the year of the birthday nearest to the day of use, so a
30 December birthday celebrated on 2 January still counts for the old year.
Every amount is off one unit: on a row of three coffees, a voucher makes one of
them free. On an item dearer than `reward_cap` the customer pays the
difference; on a cheaper one the rest of the voucher is lost. The partial unique index on `member_redemptions` backs the "once
per birthday" rule. The database can't see an ID card: the till asks the
cashier to confirm the birth date before it applies a treat.

**Left over from the paid scheme.** App builds from before `20261224120000`
still read these, so they stay until no such build is in use:
`stamp_min_total`, `tumbler_discount`, `membership_days`, `drink_categories`
and `membership_menu_id` on `member_settings`; the `member_periods` table;
`period_order_id` on `member_redemptions`; the kinds `welcome` and `tumbler`
(refused as `not_eligible`); and `status`, `expires_at` and `periods` in the
RPC results. The new build needs the migration, the old one works with it:
apply the migration first, then update the devices.

**Erasure.** `erase_member` (superadmin) blanks the name, phone and birthday,
withdraws consent and sets `erased_at`. The stamps and redemptions stay,
attached to an anonymous row, so past reports don't move.

#### Member promos

Structured promos replaced the free-text "promo of the month" in
`20261212110000_member_promo_rules.sql`. A superadmin plans them; the cashier
applies one with a tap; the database prices it.

`member_promos` columns:

| Column | Meaning |
| --- | --- |
| `month` | the 1st of the month the promo runs in (Asia/Jakarta). No longer unique: several promos may share a month |
| `title`, `description` | name and a note for the cashier |
| `discount_type`, `discount_value` | `percent` (1–100 % off each unit), `amount` (rupiah off each unit, capped at the price), `price` (each unit sold at this price; refused when not below the menu price), `bogo` (every second unit of the same line `discount_value` % off, 100 = free) |
| `menu_ids`, `categories` | what it covers: these menus and/or every menu in these categories (at least one) |
| `per_member_limit` | uses per member; a promo belongs to one month, so this is per member per month. NULL = no limit |
| `per_order_limit` | uses per order. NULL = no limit |
| `min_spend` | the order's Σ `price × quantity` before member discounts, membership line left out, must be at least this. NULL = none |
| `days`, `time_from`, `time_to` | ISO weekdays (1 = Monday) and a daily window, Jakarta time; `time_to` is exclusive (`24:00` allowed). NULL = always |
| `legacy` | a free-text row from before this migration: no rules, never priced |
| `created_by`/`created_at`, `updated_by`/`updated_at` | stamped by the trigger |
| `ended_at`, `ended_by`, `end_reason` | an early end; who and when are stamped by the trigger |

**A use** is one discounted unit, or one pair for `bogo`. A line of 3 under a
"1 per order" promo gets one unit off; under a `bogo` promo a line of 3 is one
pair. Amounts are per unit, rounded half up to the rupiah, times the uses.

**The calendar lock** (`guard_member_promo`, before insert/update/delete):

- a promo for a month that has not started can be created, edited and
  deleted, but not ended;
- creating one for a past month is refused; creating one for the current month
  is allowed, and it is locked from then on;
- once its month has started, every column is frozen. The only change left is
  setting `end_reason` (3–300 characters) on a promo that is running and not
  yet ended: the trigger stamps `ended_at = now()` and `ended_by = auth.uid()`.
  It cannot be deleted;
- a promo whose month is over, or that was ended, cannot change at all.

`legacy` rows follow the same rules (the existing ones are all this month or
older). Nobody can insert a new legacy row.

**When a promo applies** (`member_promo_compute`): not legacy, not ended, its
month is this month, the member is active, now is inside its days and hours,
the line is a covered menu item with no benefit on it yet, the minimum spend
is met, and the per-order and per-member uses (counted from
`member_redemptions`, open orders included) leave at least one. Refusal
reasons: `promo_inactive`, `not_active`, `outside_window`, `already_applied`,
`not_eligible`, `min_spend`, `needs_two`, `order_limit`, `member_limit`.

**Applying** is `apply_member_promo(item_id, promo_id)`: it takes the same
locks and checks as `apply_member_benefit` (order unpaid, payer not paid,
member linked and not erased), writes `discount_kind = 'promo'` under
`app.member_benefit`, and records a redemption with the promo and its uses.
`remove_member_benefit` takes it off like any benefit; deleting the line or
cancelling the order deletes the redemption, which gives the uses back.

**Keeping it honest afterwards.** `guard_line_discount` freezes a promo line's
`quantity` (remove the promo first). A deferred constraint trigger,
`member_promo_min_spend`, checks at commit that an unpaid order still meets
the minimum spend of every promo on it after a line is deleted or its
quantity, price or menu changes; it is deferred because `save_order_items`
deletes lines before inserting their replacements.

**The old free-text rows** were kept and marked `legacy`. A legacy note for the
current month still reaches the cashier as text (`member_card().promo`) until
the month ends or a superadmin ends it; the old app reads the same key. The
old app can no longer save promos: writes are superadmin-only and `month` is
not unique any more.

### `expenses`
Written by the `log_stock_expense` trigger for restocks and by
`record_non_stock_purchase` for [bahan non-stok](#bahan-non-stok); deleted only
by `delete_expense_entry` (superadmin-only, for removing an entry a mistaken
restock created).

The trigger fires on `INSERT` as well as on a quantity increase. The insert
branch used to be unconditional, so creating a stock item type at quantity 0
wrote an expense row for 0 units at Rp 0 — a purchase that never happened,
sitting on Pembelian. It is now gated on `new.quantity > 0`: creating an item
*with* an opening quantity is a genuine purchase and still logs, creating an
empty one is not. Bulk imports should still set `app.stock_correction`.

Readable by `admin` **and** `superadmin`. The policy originally named `admin`
alone, which predated the superadmin role — a superadmin saw an empty Pembelian
screen with no error, because RLS filters rows rather than raising, and could
delete an expense they were not allowed to read.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | bigint PK | identity, BY DEFAULT |
| `stock_id` | bigint | → `stock(id)` ON DELETE RESTRICT, nullable — see below |
| `non_stock_item_id` | bigint | → `non_stock_items(id)` ON DELETE RESTRICT, nullable; set by `record_non_stock_purchase`. `expenses_single_source_check` forbids setting it together with `stock_id`. See [Bahan non-stok](#bahan-non-stok) |
| `name` | text | the item's name **at purchase time**; does not follow a rename |
| `quantity`, `price_per_unit` | | as purchased |
| `total_cost` | numeric | generated: `quantity * price_per_unit` |
| `expense_date` | timestamptz | the purchase date, which may be backdated |
| `created_at` | timestamptz | when the row was written |

`stock_id` and `name` coexist on purpose. The id is the stable identity to
group by; the name is what the item was called then, denormalised the same way
`order_items.name` is. Before the id existed, expenses referenced stock by name
alone, so a rename split an item's purchase history in two with nothing
recording that the halves belonged together.

Nullable because the trigger always sets it for a restock, which leaves NULL
free to mean "not a stock purchase at all" if manual expense entry (rent,
wages, utilities) is ever added. `ON DELETE RESTRICT` rather than `SET NULL`:
stock removal is a soft delete and the table has no DELETE policy, so a hard
delete can only come from the SQL editor — refusing it while purchase history
exists is the useful outcome.

### `admin_correction_log`
Audit trail for `correct_stock` and `delete_expense_entry`. Written by those
RPCs, readable only by superadmins.

`stock_id` and `target_name` answer different questions and both are kept: the
id says *which row*, the name says *what it read as then*. Reading history by
name alone breaks at the first rename, which is why the id was added; the name
is still what a person recognises when reviewing the log months later.

It is nullable because entries written before the column existed have none, and
because an `expense_deleted` entry inherits the deleted expense's `stock_id`,
which is itself nullable. For `stock_correction` the RPC always sets it, and the
FK rejects a correction naming a stock row that does not exist.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | bigint PK | identity |
| `action` | text | `stock_correction` or `expense_deleted` |
| `superadmin_id` | uuid | who made the change |
| `stock_id` | bigint | → `stock(id)` ON DELETE RESTRICT, nullable — the row the entry is about |
| `target_name` | text | the stock item's or expense's `name` **at the time**; does not follow a rename. For a correction that renames, this is the name *before* |
| `new_name` | text | what a `stock_correction` renamed the item to; null when the name was left alone |
| `old_unit`, `new_unit` | text | the unit before and after a `stock_correction` relabelled it; both null when the unit was left alone. The quantities and prices on the row are in whichever unit applied at the time — nothing is converted |
| `old_quantity`, `new_quantity` | numeric | `new_quantity` is null for `expense_deleted` |
| `old_price_per_unit`, `new_price_per_unit` | integer | `new_price_per_unit` is null for `expense_deleted` |
| `note` | text | optional, entered by the superadmin |
| `created_at` | timestamptz | |

### `order_override_log`
Audit trail for PIN-gated actions. Written by the RPCs, readable by `admin` and
`superadmin`.

The read policy originally named `admin` alone — the same oversight as the
`expenses` policy above, and worse in effect: approving a cancellation is
superadmin-only, so the one person authorising every override was the one person
who could not read the record of them. It failed silently, as an empty screen.

| Column | Type | Notes |
| --- | --- | --- |
| `id` | bigint PK | identity |
| `order_id` | bigint | nulled out if the order is hard-deleted, so the trail survives |
| `cashier_id` | uuid | who attempted it (`auth.uid()`) |
| `admin_id` | uuid | whose PIN matched; null on failure |
| `action` | text | `cancel`, `delete`, `reopen`, and the `_blocked` variant of each |
| `success` | boolean | |
| `created_at` | timestamptz | |

Failed attempts are recorded deliberately — the lockout counts them.

## Functions

| Function | Returns | Notes |
| --- | --- | --- |
| `handle_new_user()` | trigger | creates a `profiles` row, always as `'pending'` |
| `app_role()` | text | the caller's role, or NULL for no session, a `pending` account, or an account with a verified TOTP factor on an aal1 session or one whose last code is over `two_step_recheck_days()` (30) days old (`20261212100800`). Every policy and role check uses it; see [security.md](security.md#the-access-gate-app_role) |
| `two_step_recheck_days()` | integer | 30; mirrored by `TWO_STEP_RECHECK_DAYS` in `types/profile.ts` |
| `two_step_verified_at()` | bigint | Unix time of this session's latest second-factor check, from the JWT's `amr` claim, or NULL |
| `caller_role()` | text | `app_role()`, under the name the QR, kitchen and member functions use |
| `my_access()` | jsonb | the caller's own `role`, `effective_role`, `aal`, `has_verified_factor`; what the app checks after login |
| `check_stock_for_order(jsonb)` | jsonb | `{shortages: [...]}`, no writes |
| `deduct_stock_for_order(int, bool)` | void | decrements stock; `p_force` skips the shortage check |
| `log_stock_expense()` | trigger | logs an `expenses` row on insert, and on any quantity increase; skipped when `app.stock_correction` is set |
| `prevent_direct_cancel()` | trigger | blocks `status → 'cancelled'`, and `paid`/`cancelled` → `'unpaid'`, without the PIN flag |
| `prevent_locked_order_item_change()` | trigger | freezes `order_items` on paid/cancelled orders, and per payer within the current correction round |
| `derive_stock_deducted_flag()` | trigger | keeps the legacy `is_stock_deducted` boolean in step with `stock_deducted_qty` |
| `stamp_correction_approver()` | trigger | copies the approving superadmin onto a correction's payment row from `order_override_log` |
| `pin_attempts_exhausted(uuid)` | boolean | 5 failures in 15 minutes |
| `cancel_order_with_pin(bigint, text)` | boolean | **legacy**, kept for older installs; superadmin PIN only |
| `cancel_order_with_pin_v2(bigint, text)` | jsonb | current; returns a reason on failure; superadmin PIN only |
| `reopen_order_with_pin(bigint, text)` | jsonb | puts a paid order back to `'unpaid'` and bumps `reopen_seq`, so its lines can be corrected; superadmin PIN only; shares the cancellation lockout |
| `override_log_report(timestamptz, timestamptz)` | jsonb | `order_override_log` over a period with cashier and approver names resolved; `admin` and `superadmin`. Exists because `profiles` is own-row-only, so a client reading the log directly gets UUIDs |
| `delete_order_with_pin(bigint, text)` | boolean | hard delete; not wired to any UI; superadmin PIN only |
| `toggle_menu_availability(bigint)` | void | flips `menus.available`; callable by any authenticated staff account, since `cashier` has no general write access to `menus` |
| `correct_stock(bigint, numeric, integer, text, text, text)` | void | sets a `stock` row's quantity/price directly (not additive), and optionally its name and unit — the last two arguments, null meaning "leave it", which is what a build sending only the first four gets; superadmin-only; sets `app.stock_correction` so the restock trigger doesn't log it as a purchase. See [Renaming a stock item](#renaming-a-stock-item) |
| `delete_expense_entry(bigint, text)` | void | hard-deletes an `expenses` row; superadmin-only |
| `stock_usage_report(timestamptz, timestamptz)` | jsonb | ingredient consumption over a period, reconstructed from `order_items` × `menu_ingredients`; superadmin-only. Returns `{ items, unmapped }` — see below |
| `owner_sales_report(date, date)` | jsonb | the owner dashboard's sales figures; `owner` and `superadmin`. See [Owner reports](#owner-reports) |
| `owner_orders(date, date, text, text, int, int)` | jsonb | one page of order headers in a period, filterable by status and name/number; `owner` and `superadmin` |
| `owner_purchase_report(date, date)` | jsonb | `expenses` per stock item or bahan non-stok over a period with first/last unit price; `owner` and `superadmin`. Each item carries `stock_id` or `non_stock_item_id` |
| `record_non_stock_purchase(bigint, numeric, integer, timestamptz)` | bigint | records a purchase of a bahan non-stok as an `expenses` row and returns its id; moves the item's price only if it is the newest purchase; `admin` and `superadmin`, active items only. See [Bahan non-stok](#bahan-non-stok) |
| `non_stock_usage_check(date, date)` | jsonb | spend against estimated use per bahan non-stok; superadmin-only. See [Monthly check](#monthly-check-non_stock_usage_check) |
| `daily_sales_report(date)` | jsonb | `owner_sales_report` for one Jakarta day without `costing`, `cogs`, `daily` or `weekday`; any staff account. Feeds the cashier's Penjualan Harian screen |
| `sales_report_data(date, date)` | jsonb | the body both sales reports share. No role check, so execute is revoked from every API role; only the two wrappers call it |
| `reject_owner_writes()` | trigger | refuses any write by an `owner` account, and by a `kitchen` account outside `mark_items_served`; see [security.md](security.md#role-model) |
| `qr_menu(text)` | jsonb | **anon.** The table's label, open/paused state and hours, and the active, available menu, with `description` and `photo` where [`menu_details`](#menu-details) has them, and `options_out`: the ids of the [`menu_options`](#menu-options) marked Habis |
| `submit_table_order(text, jsonb, text)` | jsonb | **anon.** Queues a request; prices from `menus`; enforces the limits in [security.md](security.md#table-qr-ordering), and refuses a line whose `options` include one marked Habis (`option_unavailable`). `{ ok, request_id }` or `{ ok: false, reason }` |
| `table_request_status(text, uuid)` | jsonb | **anon.** One request's status, items and rejection reason; once accepted, each item's kitchen state (`waiting`, `cooking`, `served`, `changed`; `received` while the kitchen system is off, `20261219100000`) and whether the order is paid. Needs token and `public_id`; returns only that request's own items. `moved` / `moved_to_label` when the cashier has moved the order to another table (the label only, never its token; `20261212100900`) |
| `accept_table_request(bigint, bigint, boolean)` | jsonb | staff. Merges a request into an order (or a new one) and deducts stock in one transaction; `{ ok, order_id, print_batch, created }` |
| `reject_table_request(bigint, text)` | jsonb | staff |
| `set_qr_ordering_enabled(boolean)` | void | staff — the cashier's pause switch |
| `submit_table_call(text, text, text)` | jsonb | **anon.** Queues a customer request (token, kind, note); the same request already pending is returned, not repeated. `{ ok, call_id, status }` or `{ ok: false, reason }` |
| `table_call_status(text, uuid[])` | jsonb | **anon.** Whether this table can send requests now (`available`), and the status of up to 10 calls by their `public_id` |
| `table_replies(text, uuid[], uuid[])` | jsonb | **anon.** The cashier's messages for the orders and requests whose `public_id` the phone holds, on this table only. `{ ok, more, replies: [{ kind, id, call_kind, text, at }] }`; `more` is false when nothing can be answered any more, so the page stops asking |
| `reply_table_request(bigint, text)`, `reply_table_call(bigint, text)` | jsonb | staff. A message to a waiting order, or to an open customer request. `empty`, `not_found`, `not_pending` or `already_handled` otherwise |
| `reply_table_order(bigint, text)` | jsonb | staff. A message to every phone whose QR order went into this unpaid order in the last 3 hours; returns `phones`. `no_phone` when it was typed at the till |
| `set_menu_description(bigint, text)`, `set_menu_photo(bigint, text)` | jsonb | admin and superadmin. `null` goes back to the page's own, `''` is none. A photo is refused until both sizes are in the bucket |
| `set_menu_option_available(text, boolean)` | jsonb | cashier, admin and superadmin. Marks a [`menu_options`](#menu-options) row available or Habis; sets, never flips |
| `set_table_call_status(bigint, text)` | jsonb | staff. `accepted`, `done` or `rejected`; `already_handled` when another tablet was first |
| `set_table_calls_enabled(boolean)` | void | staff. Whether the customer page offers requests |
| `mark_missed_request_checked(bigint)` | jsonb | staff. Ticks off an expired table order (Terlewat). `not_expired` or `not_found` otherwise |
| `register_push_device(text, text)` | jsonb | cashier. Adds or refreshes the caller's device (token, platform) for the current session; at most 10 per account |
| `unregister_push_device(text)` | void | any signed-in account; its own device only |
| `request_test_push(text)` | jsonb | cashier. Rings the caller's own device on the next `push_tick` |
| `push_tick()` | void | every minute, by pg_cron: reads Expo's answers, expires old requests, sends reminders, missed orders and tests. No API role may execute it, `push_send` or the other `push_*` helpers |
| `push_cleanup()` | void | nightly, by pg_cron: trims `push_sends` (7 days) and pg_cron's own log (3 days) |
| `list_tables_with_tokens()` | jsonb | superadmin. The only way to read a token |
| `create_table(text)`, `update_table(bigint, text, boolean)` | jsonb, void | superadmin. A duplicate label raises `23505` |
| `regenerate_table_token(bigint)` | text | superadmin. New token; that table's pending requests are rejected |
| `update_qr_settings(boolean, time, time)` | void | superadmin. Null leaves a field as it is |
| `mark_items_served(bigint, bigint[], boolean)` | jsonb | staff and `kitchen`. Marks the kitchen lines behind the given rows served, or undoes it with `false`. Printed, uncancelled lines only (`not_sent` otherwise) |
| `set_line_served_units(bigint, bigint[], integer)` | jsonb | staff and `kitchen`. Sets how many units of one kitchen line are out (0 to all), handed to its rows oldest first; a row with all its units out gets `served_at`. `not_sent`, `invalid_units` otherwise |
| `table_bill(text)` | jsonb | **anon.** While the table is open, this visit's orders on it: lines with kitchen state and units out (`received` and 0 while the kitchen system is off), rates and total. See [The table's bill](#the-tables-bill-on-the-qr-page) |
| `merge_orders(bigint, bigint)` | jsonb | staff (not `kitchen`). "Gabung meja" — see [Kitchen status](#kitchen-status) |
| `stamp_kitchen_times()` | trigger | owns `order_items.sent_at`, `served_at`, `served_by` |
| `expire_stale_table_requests()`, `expire_stale_table_calls()`, `table_calls_blocked(bigint)`, `qr_is_open()`, `clean_customer_text(text, int)`, `new_table_token()` | | internal helpers; no API role may execute them |
| `order_total(numeric, int, int)` | bigint | `orderTotal()` in SQL: float8 arithmetic, `floor(x + 0.5)`. Immutable |
| `guard_line_discount()` | trigger | refuses line-discount writes without `app.member_benefit`; see [Line discounts](#line-discounts) |
| `caller_role()` | text | the caller's `profiles.role`; used by member policies and RPCs |
| `normalize_phone(text)` | text | digits only, leading `0` or `8` becomes `62` |
| `member_is_active(bigint, timestamptz)`, `member_stamp_balance(bigint)`, `days_to_birthday(date, date)` | | helpers behind the member RPCs |
| `member_settle_order(bigint)`, `member_order_status_change()` | trigger | grant and revoke periods and stamps as an order enters or leaves `paid`; see [Members](#members) |
| `guard_order_member()` | trigger | freezes `orders.member_id` once paid, while benefits exist, and for erased members |
| `register_member(text, text, date, bool, bool)` | jsonb | staff; the last argument is the customer's agreement to store their data and must be true (`no_data_consent` otherwise, `20261212100700`); `{ok, member_id}` or `{ok:false, reason}`; `phone_taken` also returns the existing `member_id` |
| `update_member(bigint, text, text, date, bool)` | jsonb | staff; a set birthday can only be changed by a superadmin (`birthday_locked`) |
| `erase_member(bigint)` | jsonb | superadmin; anonymises a member for a deletion request |
| `apply_member_benefit(bigint, text)`, `remove_member_benefit(bigint)` | jsonb | staff; the only writers of `discount_amount`. Reasons: `not_found`, `order_closed`, `payer_paid`, `no_member`, `already_applied`, `not_eligible`, `no_membership_line`, `already_used`, `not_active`, `not_enough_stamps`, `not_birthday` |
| `member_card(bigint)` | jsonb | staff; status, expiry, stamps, whether a reward or birthday treat is available; `promos`: this month's running promos with `in_window`, `used` and `left` for this member; `promo`: a legacy free-text note for this month, if any |
| `member_directory(text, text)` | jsonb | staff; search by name or phone, filter `active`/`expiring` (within 30 days)/`expired`/`pending`/`consent` |
| `member_history(bigint)` | jsonb | staff; periods, stamps and redemptions (promo ones carry `promo_title`) |
| `jakarta_month(timestamptz)` | date | the 1st of the month in Asia/Jakarta |
| `member_promo_running(member_promos, timestamptz)`, `member_promo_in_window(member_promos, timestamptz)` | boolean | is the promo live this month; is the moment inside its days and hours |
| `member_promo_order_spend(bigint)`, `member_promo_compute(bigint, bigint)` | | internal: the minimum-spend base, and the eligibility check and price behind applying and quoting; no API role may execute them |
| `apply_member_promo(bigint, bigint)` | jsonb | staff; puts a promo on a line. `{ok, amount, uses}` or `{ok:false, reason}`; see [Member promos](#member-promos) |
| `member_promo_quote(bigint)` | jsonb | staff; for an open order, `options` (every line × running promo the database would accept now, with amount and uses) and `applied` (promo lines and their promo) |
| `end_member_promo(bigint, text)` | jsonb | superadmin; ends a running promo early with a reason (the trigger records who and when) |
| `member_promo_log()` | jsonb | staff and owner; every promo, newest month first, with its rules, state (`planned`, `running`, `finished`, `ended`), and `uses`/`lines`/`amount` on paid orders plus `open_uses` on unpaid ones. No member data |
| `guard_member_promo()`, `check_member_promo_min_spend()` | trigger | the calendar lock, and the deferred minimum-spend check |
| `member_promo_export()` | jsonb | admin and superadmin; name and phone of members who consented to promotions |
| `owner_member_report(date, date)` | jsonb | `owner` and `superadmin`; counts and money only, no names or numbers. `benefits` includes `promo`; `promos` lists each promo's uses and rupiah on orders paid in the range |

All are `SECURITY DEFINER` with a pinned `search_path`. Any function calling
pgcrypto uses `extensions.crypt(...)` explicitly — a bare `crypt()` fails, see
[troubleshooting.md](troubleshooting.md#function-crypttext-text-does-not-exist).

### `cancel_order_with_pin_v2` result shape

```jsonc
{ "ok": true }
{ "ok": false, "reason": "invalid_pin", "attempts_left": 3 }
{ "ok": false, "reason": "locked_out",  "retry_after_seconds": 420 }
```

### `stock_usage_report` result shape

```jsonc
{
  "items": [
    { "stock_id": 3, "stock_name": "Beras", "unit": "gr",
      "quantity_used": 7000, "price_per_unit": 450, "value_used": 3150000 }
  ],
  "unmapped": { "custom_lines": 2, "recipeless_lines": 0 }
}
```

Three properties of this report are deliberate and worth knowing before trusting
the number:

- It counts line items with `is_stock_deducted = true`, **including those on
  cancelled orders** — cancelling never returns stock, so counting them is what
  makes the figure reconcilable against the shelf.
- `unmapped` reports what could not be attributed to any ingredient: custom
  off-menu lines (no menu row) and menus costed manually (no ingredient rows).
  Neither consumes stock, and surfacing the count keeps the total from reading
  as complete when it isn't.
- Recipes are read **as they are now**. `menu_ingredients` keeps no history, so
  a recipe change retroactively alters past periods.

Added alongside the boolean v1 rather than replacing it. There is no OTA update
channel, so older installs are still running code that does `if (!data)` — and a
jsonb object is always truthy, which would make a rejected PIN read as success.
Retire v1 once every device is on a current build.

### Owner reports

All three take an **inclusive range of Asia/Jakarta dates** (`'2026-09-01'`,
`'2026-09-26'`), not timestamps, and bucket by Jakarta time — so a browser in
another timezone sees the same days as the till.

`owner_sales_report` covers paid orders only, dated by `orders.paid_at` (see
[Which day an order counts under](#which-day-an-order-counts-under)), and
defines its figures as:

| Figure | Definition |
| --- | --- |
| `gross` | Σ price × quantity, before any discount and tax |
| `line_discount` | Σ `discount_amount` — member benefits (free items, tumbler) |
| `discount` | the order-% portion only: `gross − line_discount − net` |
| `net` | (gross − line_discount) less the order's discount %, rounded per order |
| `tax` | `collected − net`; shown separately, never counted as revenue |
| `collected` | `orderTotal()` per order — equals the Penjualan screen's total exactly |
| `cogs` | the HPP screen's figure (stock recipe at **current** stock prices plus [bahan non-stok](#bahan-non-stok) at their current cost per portion, or manual) + `ADDITIONAL_COGS_PERCENT` |

`collected` repeats `orderTotal()`'s IEEE double arithmetic in `float8` with
`floor(x + 0.5)` for `Math.round`, so it cannot drift from the app by a rupiah.
Lines on menus with no HPP (and custom items) carry a NULL `cogs` and are
totalled as `costing.uncosted_net`, so the dashboard can say how much of the
margin is unbacked by a cost. The payment breakdown sums `order_payments` as a
ledger — correction rows net out — and puts each order's split-bill rounding
residual on its largest share, as Penjualan does; `count` is original
settlements only.

`daily` has one row per date in the range, sales or not, with `gross`, `net`,
`collected` and `orders`. `collected` is the same per-order figure
`summary.collected` sums, so the days add up to it exactly; the superadmin's
custom range on Penjualan draws its bars from it.

`collected` and `owner_orders.total` use each order's own `tax`, in the same
operation order as `orderTotal()`. At 10 the factor is the same double as the
old hard-coded `1 + 0.1`, so no total recorded before the rate became editable
moved when it did.

Per item, `items[]` also carries `line_discount` and `free_qty` (units on
reward, birthday and welcome rows). `owner_orders` rows carry `line_discount`.
Before `20261209180000`, `summary.discount` was `gross − net`; it now excludes
the line discount, which has its own figure. With no line discounts the two
are the same number.

`ADDITIONAL_COGS_PERCENT` is hard-coded in the SQL, as the `* 1.10 as
unit_cogs` line in `sales_report_data`, whose current body is in
`20261209190000_combine_reports_and_merge_guards.sql` (the line discounts of
`20261209180000` plus the bahan non-stok cost of `20261209141737`). Changing it
means `lib/constants.ts` and a new migration that re-creates
`sales_report_data` from that body, together. Any migration that re-creates
`sales_report_data` must start from the latest body; otherwise it silently
drops whatever the one before it added.

The same holds for the definer functions that check the caller's role
(`owner_orders`, `owner_sales_report`, `owner_purchase_report`, the PIN
functions, `correct_stock`, `stock_usage_report` and the rest listed in that
migration): their latest bodies are in `20261211100000_staff_access_gate.sql`,
which swapped each one's role lookup for `app_role()`. Copy from there.

`owner_sales_report` and `daily_sales_report` are both thin wrappers over
`sales_report_data`, so the cashier's figures for a day always match the
owner's for the same day. The cashier's version drops every cost figure.

`sales_report_data` and `owner_orders` are re-created whole by any migration
that changes them, so a new one must start from the **latest** body, not an
older copy: the line-discount version is `20261209180000`. Two branches that
both re-create the function will each silently drop the other's change when
merged; carry both into whichever migration sorts last.

## Triggers

| Trigger | Table | Function |
| --- | --- | --- |
| `on_auth_user_created` | `auth.users` | `handle_new_user` |
| `after_stock_change` | `stock` | `log_stock_expense` |
| `enforce_cancel_via_rpc` | `orders` | `prevent_direct_cancel` |
| `enforce_items_locked_after_payment` | `order_items` | `prevent_locked_order_item_change` |
| `guard_line_discount` | `order_items` | `guard_line_discount` |
| `member_promo_min_spend` | `order_items` (constraint trigger, after update of quantity/price/menu_id or delete, deferred) | `check_member_promo_min_spend` |
| `guard_member_promo` | `member_promos` (before insert, update, delete) | `guard_member_promo` |
| `member_order_status_change` | `orders` | `member_order_status_change` (AFTER) |
| `guard_order_member` | `orders` | `guard_order_member` |
| `enforce_payments_locked_after_payment` | `order_payments` | `prevent_locked_order_payment_change` |
| `derive_stock_deducted_flag` | `order_items` | `derive_stock_deducted_flag` |
| `stamp_correction_approver` | `order_payments` | `stamp_correction_approver` |
| `orders_assign_daily_number` | `orders` | `assign_order_daily_number` |
| `stamp_kitchen_times` | `order_items` (before insert or update) | `stamp_kitchen_times` |
| `push_new_table_request` | `table_requests` (after insert) | `push_new_table_request`. Never fails the insert |
| `push_new_table_call` | `table_calls` (after insert) | `push_new_table_call`. Never fails the insert |
| `reject_owner_writes` | `orders`, `order_items`, `order_payments`, `menus`, `menu_ingredients`, `stock`, `expenses`, `order_override_log`, `admin_correction_log`, `non_stock_items`, `menu_non_stock_items`, `tables`, `qr_settings`, `table_requests`, `table_request_items`, `member_settings`, `members`, `member_periods`, `member_stamps`, `member_redemptions`, `member_promos`, `menu_details`, `menu_options` | `reject_owner_writes` (statement-level). Refuses `owner` and `kitchen` accounts |

## Migrations

```sh
supabase link --project-ref <your-project-ref>
supabase db push
```

Or paste each file into the Supabase SQL Editor in filename order. The CLI's
database commands may fail on some projects — see
[troubleshooting.md](troubleshooting.md#supabase-cli-database-commands-fail).

Migrations are written to be idempotent (`if not exists`, `create or replace`,
`drop trigger if exists`) so they can be replayed over an existing database.
The one exception is `CREATE POLICY`, which has no `IF NOT EXISTS` in Postgres —
the baseline deliberately omits policies that later migrations create.

The full chain has been replayed onto an empty Postgres 17 once, in
`20260906091500`'s development, and applies cleanly in filename order. That run
had to be given the prerequisites Supabase normally provides: the `anon`,
`authenticated` and `service_role` roles, an `extensions` schema holding
`pgcrypto` and `uuid-ossp`, and an `auth` schema with a `users` table and stub
`auth.uid()` / `auth.role()`. So the migrations are known to be self-consistent,
but standing up a real project still needs a real Supabase.

The baseline covers `public` only: Auth settings and anything outside that
schema must be recreated by hand. The one Storage bucket, `menu-photos`, is
created by `20261224150000`; the pictures in it are not.

### Kitchen alarm setting

**`kitchen_settings`** (`20261212100100`) — one row (`id = true`):
`alarm_enabled`, `weekday_minutes` and `weekend_minutes` (5–120, both 20 by
default), `updated_at`, `updated_by`. Staff read it (`app_role()` not null);
only `update_kitchen_settings(p_alarm_enabled, p_weekday_minutes,
p_weekend_minutes)` writes it, and only for a superadmin (null arguments keep
the current value). Weekend means Saturday and Sunday in Asia/Jakarta, decided
on the device.

<a id="table-check"></a>
**Table check alarm** (`20261226110000`): `table_check_enabled` (default true)
and `table_check_minutes` (15 to 480, default 90) on the same row, written only
by `update_table_check_settings(p_enabled, p_minutes)`, superadmin only; not
affected by `kitchen_enabled`. `tables.check_alarm` (default true) switches it
per table, `orders.guests_checked_at` and `orders.guests_left_at` hold the last
"Masih ada" and "Sudah pergi". `table_check_groups()` is the rule, internal;
staff (cashier, admin, superadmin) call:

| Function | What it does |
| --- | --- |
| `tables_to_check()` | the groups due now: `key`, `table_id`, `label`, `area`, `order_ids`, `last_order_at`, `due_at`, longest without an order first |
| `answer_table_check(order_ids, present)` | true restarts the clock; false stops it and closes the table, unless a newer order that is not in `order_ids` is on it. `order_not_open` when none of them is unpaid any more |
| `set_tables_check_alarm(table_ids, enabled)` | several tables on or off at once |

Tests: `supabase/tests/table_check_test.sql`. See
[architecture.md](architecture.md#table-check).

**`kitchen_enabled`** (`20261219100000`, default true): the superadmin's switch
for the whole kitchen system. Written only by `set_kitchen_enabled(p_enabled)`,
superadmin only through `caller_role()` (so a pending account, the owner, or a
superadmin with two-step but without the code is refused); `kitchen_enabled()`
reads it for definer functions and is not executable by `anon` or
`authenticated`. While false, `table_bill` gives every line `state =
'received'` and `served_qty = 0`, and `table_request_status` gives every line
`kitchen = 'received'` (`changed` still shows a line the cashier removed); no
new field reaches the customer's page. `mark_items_served` and
`set_line_served_units` are unchanged: the app hides their buttons while off.
Tests: section 5 and the `kitchen off` checks in `supabase/tests/security_test.sql`.

### Realtime publication

`supabase_realtime` holds `menus`, `order_payments`, `table_requests`, `orders`
and `order_items` (the last two since `20261212100000`), and `table_calls`
(since `20261223100000`). It is
dashboard-managed on the hosted project, so each migration that adds a table
checks `pg_publication_tables` first. Realtime applies RLS per subscriber, so
a device only receives rows it may select.

### The membership menu on the QR page

`qr_menu` leaves out the menu chosen as `member_settings.membership_menu_id`
and `submit_table_order` refuses it as `unavailable` (`20261212100200`, through
the internal `is_membership_menu(menu_id)`). Membership has been free since
`20261224120000`, which leaves that setting null, so the rule hides nothing now.

### Serving part of a line

`order_items.served_qty` (`20261212100400`) counts the units of a row that
are out, so "2x Es Teh" can go one at a time: the kitchen monitor's and the
cashier's Diantar… **+1** calls `set_line_served_units`, and the line stays
*cooking* with "1 dari 2 sudah diantar" until the last one. Tapping the line
still serves all that is left, and undo puts the count back. `stamp_kitchen_times`
guards the column like `served_at`, clamps it to `quantity`, clears
`served_at` when a quantity is raised on a served row, and gives a row carved
off a fully served line all its units. Existing served rows were backfilled.

### The table's bill on the QR page

`table_bill(token)` (`20261212100500`, anon) is the "Pesanan meja ini"
section of the customer page: every order on the table for this visit — from
any phone or the till — with each line's name, quantity, note, amount, state
(`waiting`, `cooking`, `served`) and units out, the order's discount and tax
and its total through `order_total()`. "This visit" is the unpaid orders
created after the table's last close, plus orders paid since then and since
its latest Buka meja (one of two orders at the table, paid while the other is
still open). Paying the last one closes the table, so nothing is left to show. A closed table returns
`{ ok, open: false }` and no orders. No payment method, member or staff
appears in it.

### Table areas

`20261212120000_table_areas.sql` adds `table_areas` and `tables.area_id`, the
area functions and `bulk_create_tables` (see
[Table QR ordering](#table-qr-ordering)), and re-creates `create_table` (now
with an area), `list_tables_with_tokens`, `staff_tables`, `qr_menu`,
`table_bill` and `table_request_status` with the area added; their bodies are
otherwise the latest ones. Existing tables start with no area (Lainnya).

### Table order

`20261219110000_table_sort_order.sql` adds `tables.sort_order`, the
`tables_place_last` trigger, `table_label_sort_key` and `move_table_in_area`
(see [Table QR ordering](#table-qr-ordering)), and re-creates
`delete_table_area` (moves the tables to Lainnya in order before deleting),
`list_tables_with_tokens` and `staff_tables` (with `sort_order`, sorted by
it), each from its latest body in `20261212120000`. Existing tables are
numbered per area in natural label order, the order the app used before.
