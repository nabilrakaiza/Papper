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
menu, editing cost mode, soft-delete/restore) are conditionally rendered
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
    payment/[id].tsx       take payment, close the order
                           (the QR table-order queue is a modal on (tabs)/index.tsx,
                           components/TableRequestQueue.tsx)
  (admin)/(tabs)/
    index.tsx              stock: list, restock; superadmin: create/remove item types
    sales.tsx              revenue over time, top-selling menu
    purchase.tsx           expense history
    cogs/index.tsx         menu list with cost of goods; superadmin: create/remove menus
    cogs/[id].tsx          per-item recipe editor; id === 'new' is the create-menu form; cost mode is superadmin-only
    profile.tsx
    tables.tsx             superadmin: tables, QR tokens, QR ordering hours, printing QR stickers (reached from Profil)
  (owner)/                 read-only money dashboard, web only; sidebar layout, no tab bar
    _layout.tsx            sidebar + the shared date range (OwnerReportContext)
    ringkasan.tsx          sales summary, daily / weekday / hourly charts
    menu.tsx               per-item sales, HPP and margin; categories; top items per category
    pembayaran.tsx         payment-method mix
    pesanan.tsx            every order in the range, with its lines and payments
    pembelian.tsx          restock spending per stock item, unit price changes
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

Three React contexts mounted in `app/_layout.tsx`, plus `TableRequestContext`
in the cashier layout:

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

**`PrinterContext`** — remembers a Bluetooth device per role
(`"cashier" | "kitchen"`), so receipts and kitchen tickets can go to different
printers.

**`TableRequestContext`** — cashier screens only (`app/(cashier)/_layout.tsx`).
The pending QR table requests, kept live over realtime, with
`accept` / `reject` / `setEnabled` over the staff RPCs, and the cashier alarms
(below), which live here so they keep running on every cashier screen.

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
subtotal = Σ (price × quantity)
total    = subtotal × (1 − discount/100) × (1 + tax/100)
```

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

## Table QR ordering

```
 phone (anon) ── /pesan/?t=TOKEN ── qr_menu, submit_table_order ──▶ table_requests
                                                                        │ realtime
 cashier tablet ◀── banner + chime ── TableRequestContext ◀─────────────┘
        │ Terima
        ▼
 accept_table_request ──▶ order_items (new batch) + deduct_stock_for_order
        │
        └──▶ kitchen ticket printed through the order list's own print path
```

**The customer page** is `public/pesan/` — `index.html`, `app.js`, `style.css`,
no framework and no build step. `expo export` copies `public/` into `dist/`,
so it is served by the same Vercel deployment as the web app, at
`/pesan/?t=<token>`; Vercel serves files before applying the SPA rewrite. It
needs the Supabase URL and publishable key, which it cannot read from
`EXPO_PUBLIC_*`, so `scripts/writePesanConfig.js` writes `dist/pesan/config.js`
after the export (`npm run build:web`). It calls the three anon RPCs with plain
`fetch`, polls `table_request_status` every 5 s after sending, and keeps the
request id in `localStorage` so a reload shows the status again.

**The cashier side.** A banner on the order list counts pending requests and
opens `TableRequestQueue`. Each request offers the orders it could join — the
one already tagged with that table first, then any whose seat matches the label,
then "Pesanan baru" or any other open order — and Terima calls
`accept_table_request`. On success the queue closes and the order list prints
the kitchen ticket for that order through `handlePrint`, so the stranded-batch
warning and the printer picker behave exactly as for a tap on the card. A
shortage asks "Tetap terima?" and retries with `force`. A switch in the queue
pauses QR ordering for everyone.

**The QR codes** encode `EXPO_PUBLIC_QR_BASE_URL + /pesan/?t=<token>` (the web
build uses its own origin). `components/QrCodeView.tsx` draws them with
`react-native-svg` from the `qrcode` package's matrix; the superadmin prints
them on the thermal printer (`printTableQrCodes`, the printer module's own
`printQRCode`) or, on web, as an A4 sheet through the browser.

## Cashier alarms

`hooks/useCashierAlarms.ts`, run by `TableRequestContext`:

- **Keeps the screen on** (`expo-keep-awake`) while any cashier screen is open.
- **New table request:** `assets/sounds/table_request.wav` every 10 s until the
  queue is opened on this tablet, then every 2 minutes while anything is still
  pending.
- **Slow kitchen batch:** a batch printed 20+ minutes ago (`kitchen_batches`)
  and not marked served turns its order card's border red and plays
  `slow_order.wav`, then again every 3 minutes until someone taps
  "Sudah diantar" or mutes that batch with the bell. Only for open orders and
  paid takeaways — a dine-in table pays after eating, so its food has arrived.
- "Seen" and "muted" are per tablet and are forgotten on restart.

Each order card shows one row per batch on its way ("Pesanan awal · 14 mnt di
dapur", "Tambahan 1 · …") with **Sudah diantar**, and its timer now measures the
oldest such batch (green < 10, yellow < 20, red). An order whose tickets were
all printed before batch timing existed keeps the old order-age timer. A served
tap can be undone for 8 seconds from a banner.

Sounds are generated by `scripts/build_alarm_sounds.py`, so there is no
licence to track. `expo-audio` plays them on the media stream: **the tablet's
media volume has to be up.** `expo-audio` and `expo-keep-awake` are native
modules, so this needed a new build, not an OTA update.

### Phase 2: push notifications

The alarms above only run while the app is in the foreground; a locked or
backgrounded tablet hears nothing. The plan, not yet built:

1. `expo-notifications` in the app; on sign-in a cashier device registers its
   Expo push token in a new `push_devices` table (profile, token, platform,
   last seen), writable only through a definer RPC for the caller's own rows.
2. A Supabase Database Webhook on `table_requests` INSERT calls an Edge
   Function that sends an Expo push ("Meja 5: pesanan baru") to every
   registered cashier device.
3. For slow batches, a scheduled Edge Function (every minute) finds batches
   sent 20+ minutes ago with no `served_at` and pushes once per batch, then on
   the same 3-minute cadence, recording what it sent so it does not repeat.
4. An Android notification channel with the alarm sound and high importance, so
   a locked tablet rings. Battery optimisation has to be off for the app.

That adds an Edge Function deployment and a new native build, which is why it
is separate.

