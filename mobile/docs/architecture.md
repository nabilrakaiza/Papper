# Architecture

## Shape of the system

Papper is a two-tier system with no backend of its own:

```
Expo / React Native app  ──HTTPS──▶  Supabase (Postgres + Auth + PostgREST)
        │
        └──Bluetooth (ESC/POS)──▶  thermal printers
```

There is no application server. The app talks to Postgres directly through
PostgREST, and every rule that matters is enforced in the database with Row
Level Security and triggers. This is deliberate: a React Native bundle can be
extracted and modified, so client-side checks are treated as UX, not security.
See [security.md](security.md).

## Routing

`expo-router` with file-based routes. `app/_layout.tsx` holds the only
navigation decision in the app:

| Auth state | Destination |
| --- | --- |
| no session | `/(auth)/login` |
| session, `profile.role === 'admin'` or `'superadmin'` | `/(admin)/(tabs)` |
| session, `profile.role === 'cashier'` | `/(cashier)/(tabs)` |
| session, `profile.role === 'owner'` (web only) | `/(owner)/ringkasan` |
| session, any other role | `/(auth)/login` |

`admin` and `superadmin` share the same route tree — there is no separate
`(superadmin)` group. Superadmin-only affordances (creating a stock item or
menu, editing a menu's name, price, category and cost mode, soft-delete/restore,
a custom date range on Penjualan) are conditionally rendered
inside the existing admin screens based on `profile.role === 'superadmin'`
from `useAuth()`. See [security.md](security.md#role-model) for what each
tier can actually write.

Which roles may sign in depends on the platform, and `AuthContext` enforces it
by signing the rejected session out: the web admits `admin`, `superadmin` and
`owner`; the app admits everyone except `owner`, whose dashboard has no phone
layout.

Route groups mirror those roles:

```
app/
  _layout.tsx              root: providers + role-based redirect
  (auth)/login.tsx
  (cashier)/
    (tabs)/index.tsx       every open order + today's paid ones
    (tabs)/availability.tsx  toggle menu items in/out of stock
    (tabs)/sales.tsx       one chosen day's takings and orders, the owner's figures via daily_sales_report, and correction money for other days' orders
    (tabs)/profile.tsx
    new-order.tsx
    history/[id].tsx       one order of any day, read-only; reprint, Koreksi (PIN), or edit/pay if open
    order/[id].tsx         edit an open order; cancellation entry point
    split/[id].tsx         divide an open order's lines between payers
    payment/[id].tsx       take payment, close the order; the member panel (link a member, apply benefits)
  (admin)/(tabs)/
    index.tsx              stock: list, restock; superadmin: create/remove item types
    sales.tsx              revenue over time, top-selling menu; superadmin: any date range, via owner_sales_report
    members.tsx            hidden tab reached from Penjualan: member list and history, promo of the month, consenting-member export; superadmin: member settings, erase
    purchase.tsx           expense history
    cogs/index.tsx         menu list with cost of goods; superadmin: create/remove menus
    cogs/[id].tsx          per-item recipe editor; id === 'new' is the create-menu form; name, price, category and cost mode are superadmin-only
    profile.tsx
  (owner)/                 read-only money dashboard, web only; sidebar layout, no tab bar
    _layout.tsx            sidebar + the shared date range (OwnerReportContext)
    ringkasan.tsx          sales summary, daily / weekday / hourly charts
    menu.tsx               per-item sales, HPP and margin; categories; top items per category
    pembayaran.tsx         payment-method mix
    pesanan.tsx            every order in the range, with its lines and payments
    pembelian.tsx          restock spending per stock item, unit price changes
    member.tsx             member counts, joins and renewals, stamps, what benefits cost; no names or numbers
```

The owner pages read from the `owner_*` report functions (see
[database.md](database.md#owner-reports)) rather than aggregating rows on the
client, and bucket by Asia/Jakarta date whatever clock the browser is on. One
date range in the header scopes every page; `OwnerReportContext` holds it and
caches the sales report per range, since three pages read the same one. The
charts are DOM SVG in `components/owner/charts.web.tsx`, with a no-op
`charts.tsx` for the native bundle.

The role split is presentational only. An admin and a cashier hold the same
Postgres role (`authenticated`); what actually separates them is RLS policies
that test `profiles.role`.

## State

Three React contexts, all mounted in `app/_layout.tsx`:

**`AuthContext`** — wraps the Supabase session and fetches the matching
`profiles` row. Exposes `{ session, profile, loading }`. Note it selects
explicit columns (`id, role, name`), never `select("*")`; `pin_hash` is not
readable by clients and a wildcard select would fail.

**`OrderContext`** — the bulk of the domain logic. Holds `orders` and `menu` in
memory and exposes:

| Method | Purpose |
| --- | --- |
| `addOrder(order, force?)` | create order + items, then deduct stock |
| `updateOrder(id, partial, force?)` | edit an open order |
| `cancelOrderWithPin(orderId, pin)` | manager-approved cancellation |
| `markPaid(id, discount, method, amount)` | close out an order |
| `toggleMenuAvailability(menuId)` | flip `menus.available`, via the `toggle_menu_availability` RPC |
| `refetch()` | reload from the database |

`force` on the first two bypasses the insufficient-stock guard when the user
explicitly confirms a shortage. `menu` only ever holds `is_active = true`
rows — `fetchMenu()` filters at the query, so a soft-deleted menu
disappears from ordering and availability without any extra client-side
filtering.

`OrderContext` also subscribes to realtime changes on `menus` and reloads the
menu on any of them, so a superadmin's price, name or category change reaches
every tablet at once. Before that the menu loaded only at launch, and a tablet
went on ringing the item up at its old price until it was restarted. Orders
already taken are unaffected either way: `order_items` keeps its own copy of
the name and price.

**`PrinterContext`** — remembers a Bluetooth device per role
(`"cashier" | "kitchen"`), so receipts and kitchen tickets can go to different
printers.

`hooks/useUser.ts` merges `session.user.email` into the profile for display.

## Order lifecycle

```
        addOrder                markPaid              cancel_order_with_pin_v2
  ──────────────▶  unpaid  ──────────────▶  paid                │
                     │                                          │
                     └──────────────────────────────────────────┴──▶ cancelled
```

`orders.status` is `'unpaid' | 'paid' | 'cancelled'`, defaulting to `'unpaid'`.

An **unpaid** order is an open tab: cashiers freely add, remove and edit line
items. Once it is **paid** or **cancelled** the line items are frozen by a
database trigger — see [security.md](security.md#the-order_items-lock).

Line items are edited through the `save_order_items` RPC, which updates the rows
named in its payload, inserts those without an id, deletes those left out, and
leaves unmentioned columns alone. It deducts stock in the same transaction, so a
shortage aborts the edit. See
[database.md](database.md#editing-line-items) for why it replaced a wholesale
delete-and-reinsert.

Cancellation never happens by a direct write. A trigger rejects any update that
moves `status` to `'cancelled'` unless a transaction-local flag is set, and only
the PIN RPCs set it.

## Stock and cost

Stock is deducted **when an order is created or edited**, not at payment.
`OrderContext` calls two RPCs:

- `check_stock_for_order(p_items jsonb)` → returns a `shortages` array; the UI
  uses it to warn before committing
- `deduct_stock_for_order(p_order_id, p_force)` → decrements `stock.quantity`
  per `menu_ingredients` recipe and flags `order_items.is_stock_deducted`

`p_force := true` skips the shortage check, for when a manager decides to sell
anyway.

Increasing `stock.quantity` fires the `after_stock_change` trigger, which writes
a row into `expenses` — so purchases are recorded by restocking rather than by
separate data entry.

Menu cost of goods works two ways, chosen per item by `menus.cogs_mode`:

- `'ingredients'` — summed from `menu_ingredients` × `stock.price_per_unit`
- `'manual'` — a flat figure in `menus.manual_cogs`

## Money

`orderTotal()` in `lib/constants.ts` is the single formula shared by order
totals, the sales screens and receipts:

```
line net = price × quantity − discount_amount
subtotal = Σ line net
total    = subtotal × (1 − discount/100) × (1 + tax/100)
```

`discount_amount` is a member benefit in rupiah, off the whole row, and is 0 on
every line that has none. Compute a subtotal only with `itemsSubtotal()` (or
`rowsSubtotal()` for raw database rows), never by summing `price * quantity`:
that ignores line discounts. Receipts, split shares, the payment screen and
every report go through it, and the SQL reports compute the same thing, so the
figures agree to the rupiah. See
[database.md](database.md#line-discounts).

`orders.discount` and `orders.tax` are both whole-number percentages
constrained to 0–100 and set by the cashier on the payment screen. The tax
starts at `DEFAULT_TAX_PCT` (10), which is also the column's database default;
every order taken before the rate became editable holds 10. `orderTotal()`
takes the tax as a required argument, so no screen can quietly fall back to 10%
for an order charged at something else. All money columns are integer Rupiah;
there are no fractional currency units.

How an order was paid lives in `order_payments`, never on `orders` — one row for
an ordinary order, one per payer for a split bill. The two columns that used to
hold it are deprecated and pending removal; see
[database.md](database.md#orders).

### Split bills

A group ordering under one name can pay separately. The order stays **one
order**: `order_items.customer_num` says which payer settles each line, and a
row in `order_payments` records what each of them handed over and how.

```
  unpaid ──── split/[id] ────▶ unpaid, lines tagged 1..N
                                     │
                       recordPayment │  (per payer, freezes their lines)
                                     ▼
                          unpaid, partially settled
                                     │
                    completeSplitPayment (all payers done)
                                     ▼
                                   paid
```

Points that follow from that shape:

- **Splitting is reversible** while nobody has paid — "Gabungkan Kembali" on the
  split screen assigns every line back to payer 1. Sibling orders were rejected
  precisely because cashiers hold no `DELETE` on `orders`, so that shape could
  never be undone at the till. Merging also recombines rows that were carved
  apart, so a line split one-each does not stay two rows of one and reprint as
  two kitchen lines; only rows agreeing on print batch, sent flag, note and
  `is_stock_deducted` are combined, since one row cannot hold two answers to
  whether its ingredients have left the store.
- **Nothing moves between orders**, so stock is untouched and no kitchen ticket
  is disturbed. Dividing a line of 2 into 1 and 1 splits the row, and the new
  row carries `is_stock_deducted` across so the portions are not deducted twice.
- **Each share rounds on its own**, through the same `orderTotal`. Shares can
  therefore sum to a rupiah or two away from the whole order's total; each
  figure is what was actually charged to, and printed for, that person.
- **The discount and tax freeze at the first payment.** Changing either
  afterwards would mean earlier payers settled on a different basis from later
  ones.
- **The order closes on an explicit action**, not on the payments adding up.
  `completeSplitPayment` is enabled only once every payer has settled.

Reports need no new arithmetic for the totals: an order becomes `paid` only when
it is fully settled, so revenue still comes from its line items. What did change
is the payment-method breakdown, which reads `order_payments` when present and
falls back to `orders.method_of_payment` otherwise, and the outstanding figures,
which subtract what a part-settled order has already taken.

## Members

The rules live in the database ([database.md](database.md#members)); the app
displays them and calls the RPCs in `lib/members.ts`.

```
  new-order ── optional member lookup ──▶ orders.member_id
       │                                        │
       ▼                                        ▼
  payment/[id] ── MemberPanel ── apply_member_benefit(item, kind)
       │            (status, stamps,     → order_items.discount_amount
       │             birthday, promo)    → member_redemptions
       ▼
  order paid ── trigger ──▶ member_periods (membership line)
                            member_stamps  (total > Rp 100.000)
```

- A member is linked by phone number, from new-order or the payment screen.
  `RegisterMemberSheet` signs up a new one, with an explicit, unticked consent
  box for promotional messages.
- Selling membership is ringing up the "Member Baru" menu chosen in Member
  settings. The payment screen refuses to take payment for an order holding
  that line until a member is linked, since the database would otherwise have
  nobody to give the year to.
- Benefits are buttons on each eligible line in `MemberPanel`. The panel
  re-reads the member card after every change and asks `OrderContext` to
  refetch, so the totals on screen are the database's.
- Admins manage members from Penjualan → Member; the owner sees only
  aggregates on the web.

## Printing

`lib/printer.ts` drives `@vardrz/react-native-bluetooth-escpos-printer`:
`scanAndConnectPrinter()`, `connectToPrinter(address)`, `printReceipt(...)`.
`lib/printer.web.ts` is the web stub, picked up automatically by Metro's
platform-extension resolution.

The receipt logo is inlined as base64 in `lib/printerLogo.ts` rather than loaded
from `assets/`. On Android release builds a bundled image becomes an APK
drawable resource with no file URI, which the filesystem API cannot read — the
constant sidesteps that entirely. Details in
[troubleshooting.md](troubleshooting.md#receipt-logo-fails-on-release-builds-only).
