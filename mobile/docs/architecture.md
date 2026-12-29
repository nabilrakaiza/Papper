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
| session, `profile.role === 'superadmin'` | `/(admin)/(tabs)/ringkasan` |
| session, `profile.role === 'admin'` | `/(admin)/(tabs)` |
| session, `profile.role === 'cashier'` | `/(cashier)/(tabs)` |
| session, `profile.role === 'owner'` (web only) | `/(owner)/ringkasan` |
| session, `profile.role === 'kitchen'` (app only) | `/(kitchen)` |
| session, any other role | `/(auth)/login` |

`admin` and `superadmin` share the same route tree — there is no separate
`(superadmin)` group. Superadmin-only affordances (creating a stock item or
menu, editing a menu's name, price, category and cost mode, soft-delete/restore,
a custom date range on Penjualan) are conditionally rendered
inside the existing admin screens based on `profile.role === 'superadmin'`
from `useAuth()`. See [security.md](security.md#role-model) for what each
tier can actually write. The one superadmin-only tab is **Ringkasan**, the
superadmin's first tab and landing screen (hidden from admins with
`href: null`).

**Ringkasan** (`app/(admin)/(tabs)/ringkasan.tsx`) summarises the café on
one screen, each card a way into its screen: today's takings and paid orders
(`daily_sales_report`, the cashier's figures) and orders still unpaid; tables
in use (`staff_tables`) and QR orders waiting (`table_requests`); empty and low
stock (5 or less, as on Stok); last month's bahan non-stok check
(`non_stock_usage_check`, more than 15% off the estimate); the kitchen system
and alarm (`kitchen_settings`); and this month's member promo
(`member_promo_log`). A **Perlu perhatian** list on top collects what wants
doing now (QR orders waiting, the kitchen off, stock empty, unpaid orders from
earlier days, low stock, the monthly check in the first 7 days of a month, no
promo this month). Read only, no new database rule; it reloads on opening,
every minute and on pull. One column on a phone, two from 700 px.

Which roles may sign in depends on the platform, and `AuthContext` enforces it
by signing the rejected session out: the web admits `admin`, `superadmin` and
`owner`; the app admits everyone except `owner`, whose dashboard has no phone
layout. `kitchen` is app only: the monitor needs the keep-awake and the alarm
sound, which a browser tab cannot promise.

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
                           (the QR table-order queue is a modal on (tabs)/index.tsx,
                           components/TableRequestQueue.tsx)
  (admin)/(tabs)/
    index.tsx              stock: list, restock; superadmin: create/remove item types
    sales.tsx              revenue over time, top-selling menu; superadmin: any date range, via owner_sales_report
    orders.tsx             Rincian Pesanan (from Penjualan): every order in a period with its lines and payments; superadmin: minutes and kitchen status of open orders
    non-stock.tsx          bahan non-stok (seasoning, sauces, oil), reached from Stok; record purchases; superadmin: create/edit/remove
    non-stock-check.tsx    superadmin: monthly spend vs estimated use per bahan non-stok, apply a better estimate
    members.tsx            hidden tab reached from Penjualan: member list and history, the promo planner and log (`components/member/PromoPlanner.tsx`), consenting-member export; superadmin: member settings, promos, erase
    purchase.tsx           expense history
    cogs/index.tsx         menu list with cost of goods; superadmin: create/remove menus
    menu-details.tsx       photo and description of each menu on the customer page (reached from HPP)
    cogs/[id].tsx          per-item recipe editor; id === 'new' is the create-menu form; name, price, category and cost mode are superadmin-only
    ringkasan.tsx          superadmin only, first tab: summary of sales, tables and QR, stock, bahan non-stok, kitchen, member promo, with a "Perlu perhatian" list
    kitchen-alarm.tsx      superadmin: the kitchen system switch, the slow-line alarm and the table check alarm (reached from Profil and Ringkasan)
    profile.tsx            sign out; cashier: locked-screen notifications, alarm switches and sounds;
                           superadmin: optional two-step, Meja & QR, Alarm dapur
    tables.tsx             superadmin: areas, tables (one or a numbered run at once), QR tokens, QR ordering hours, printing QR stickers per area (reached from Profil)
  (kitchen)/index.tsx      kitchen/bar monitor: lines in the kitchen, tap when served (kitchen role, app only)
  (owner)/                 read-only money dashboard, web only; sidebar layout, no tab bar
    _layout.tsx            sidebar + the shared date range (OwnerReportContext)
    ringkasan.tsx          sales summary, daily / weekday / hourly charts
    menu.tsx               per-item sales, HPP and margin; categories; top items per category
    pembayaran.tsx         payment-method mix
    pesanan.tsx            every order in the range, with its lines and payments
    pembelian.tsx          purchase spending per stock item and bahan non-stok, unit price changes
    member.tsx             member counts, new members, stamps, what benefits cost; no names or numbers
```

**Adding up a period.** The API returns at most 1,000 rows per request and does
not say when it leaves some out. The café passes 1,000 order lines a month, so
the admin pages that add up lines on the device (Penjualan's fixed periods,
Produk terlaris, Rincian Pesanan, Perbandingan) read them through
`lib/fetchAll.ts`: page after page until the count the server gives is reached,
or an error, never part of the rows. Use it for any new list that is summed or
counted, or let a report function in the database do the sum.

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
| `markItemsServed(orderId, itemIds, served)` | mark a kitchen line served or undo it (`mark_items_served`) |
| `setServedUnits(orderId, itemIds, units)` | set how many units of a line are out, for the **+1** button (`set_line_served_units`) |
| `mergeOrders(sourceId, targetId)` | "Gabung meja" (`merge_orders`) |
| `toggleMenuAvailability(menuId)` | flip `menus.available`, via the `toggle_menu_availability` RPC |
| `refetch()` | reload from the database |

`force` on the first two bypasses the insufficient-stock guard when the user
explicitly confirms a shortage. `menu` only ever holds `is_active = true`
rows — `fetchMenu()` filters at the query, so a soft-deleted menu
disappears from ordering and availability without any extra client-side
filtering.

`OrderContext` subscribes to realtime changes on `orders`, `order_items` and
`order_payments` and refetches the order list, at most once per 300 ms burst;
each fetch is numbered and only the newest may land, so a slow response never
overwrites a newer list. `orders` and `order_items` only joined the
`supabase_realtime` publication in `20261212100000`: before that those two
subscriptions never fired, so the kitchen monitor showed a new ticket, and
the cashier a line the kitchen had served, only after a manual refresh.
Because Android drops the socket when the screen sleeps or Wi-Fi blips, the
list is also refetched every 30 s and on returning to the foreground.

It also subscribes to `menus` and reloads the
menu on any change, so a superadmin's price, name or category change reaches
every tablet at once. Before that the menu loaded only at launch, and a tablet
went on ringing the item up at its old price until it was restarted. Orders
already taken are unaffected either way: `order_items` keeps its own copy of
the name and price.

**`PrinterContext`** — remembers a Bluetooth device per role
(`"cashier" | "kitchen"`), so receipts and kitchen tickets can go to different
printers.

**`TableRequestContext`** — cashier screens only (`app/(cashier)/_layout.tsx`).
The pending QR table requests, kept live over realtime, with
`accept` / `reject` / `setEnabled` and the replies to customers
(`replyToRequest` / `replyToOrder` / `replyToCall`) over the staff RPCs, and the cashier alarms
(below), which live here so they keep running on every cashier screen. The
kitchen/bar monitor has `OrderContext` only (`app/(kitchen)/_layout.tsx`) and runs
its own alarms (`hooks/useKitchenAlarms.ts`).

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

- `'ingredients'` — summed from `menu_ingredients` × `stock.price_per_unit`,
  plus each linked bahan non-stok's estimated cost per portion
- `'manual'` — a flat figure in `menus.manual_cogs`

**Bahan non-stok** are the ingredients that cannot be counted per portion:
seasoning, marinade, sauces, oil. They are never deducted and never block a
sale. Their purchases are recorded from the Non-stok screen through
`record_non_stock_purchase`, as `expenses` rows, and a monthly check compares
that spend with what HPP assumed. See
[database.md](database.md#bahan-non-stok).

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
       │            (stamps, birthday,   apply_member_promo(item, promo)
       │             promos)             → order_items.discount_amount
       │                                 → member_redemptions
       ▼
  order paid ── trigger ──▶ member_stamps (1 per full Rp 100.000)
```

- Promos: the superadmin plans them in `PromoPlanner` (direct writes to
  `member_promos`, locked by a trigger once the month starts; ending early is
  `end_member_promo`). The panel asks `member_promo_quote(order)` which promo
  buttons to show and for how much, so the app never prices a promo itself.
  While an offered promo is neither applied nor turned down, the panel reports
  it through `onAskPromo` and the payment screen holds its pay button;
  `lib/memberPromos.ts` only puts the rules into words.
- A member is linked by phone number, from new-order or the payment screen.
  `RegisterMemberSheet` signs up a new one, with an explicit, unticked consent
  box for promotional messages. Joining is free and takes effect at once.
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
after the export (`npm run build:web`). It calls the seven anon RPCs with plain
`fetch`, polls `table_request_status` after sending (see
[Kitchen status](#kitchen-status) for what it shows once accepted), and keeps
the request id in `localStorage` so a reload shows the status again. Categories
show main dishes first, then drinks, then snacks, desserts and Additions
(`CATEGORY_ORDER` in `app.js`; a new category goes last until added there).
**Cari menu** filters by name and category as the customer types, on the phone
itself; `ALSO` in `app.js` lets Indonesian words find English names ("es kopi"
finds the iced coffees). Under the
menu and the status it shows **Pesanan meja ini** from `table_bill`: the whole
table's orders this visit, each item's state and the running total, refreshed
every 15 seconds while the table is open and hidden once it is closed. A
floating **Tagihan · Rp …** button jumps to it from anywhere in the menu, and
becomes **Ke atas** once it is on screen.

Some dishes ask before they go in the cart: spice level (Nasi Goreng Oriental),
sauce (Wagyu Meltique, Crispy Chicken Steak), how well done (Wagyu Meltique),
the syrup in a Flavoured Latte, sugar or none (iced latte and cappuccino), chocolate or cheese on the pastries that offer
it, the chicken in a Paket Nasi Liwet,
one chicken and one drink per person (Nasi Liwet 2 PX and Kastrol 4 PX), and
cold or room temperature for the bottled water (Mineral Bottle). The
list is `CHOICES` in `public/pesan/app.js`, by menu id: a rename is safe, but a
dish deleted and made again needs its new id there. The answer is sent at the front of the line's
note, so the queue, the kitchen ticket and the kitchen screen show it unchanged.
The same sheet has an optional note, sent after the answer; the cart has one
for every dish. Only the page asks; the database does not refuse an order
without an answer.
Keep the longest answer within the 120 characters the server keeps of a note.

<a id="choices-that-run-out"></a>
**A sauce, syrup or topping can run out on its own.** The cashier's
**Ketersediaan** tab has a **Saus, sirup, topping** section
(`lib/menuOptions.ts`) with one switch per row of
[`menu_options`](database.md#menu-options); Mushroom is one switch for both
steaks. The page matches it by the `id` in `CHOICES`, shows it grey with
**Habis**, and shows the dish itself as **Habis** when none of its answers is
left. The page sends the ids it picked with each line, so a phone opened before
the switch moved is refused with `option_unavailable`: the line stays in the
cart, marked, with **Pilih lagi**. A new choice that can run out needs a row in
the table and the same `id` in `CHOICES`. Orders typed at the till are not
checked; the cashier writes those in the note.

<a id="menu-photos"></a>
Dishes can have a photo and a description, shown small in the list and in full
when tapped. They come from two places, the first one that says something wins:

1. **What an admin set in the app** (HPP → **Foto & deskripsi**,
   `app/(admin)/(tabs)/menu-details.tsx`), stored in
   [`menu_details`](database.md#menu-details) and the public Storage bucket
   `menu-photos`. `qr_menu` carries it, so the page makes no extra request, and
   a change shows the next time a customer opens the page. Nothing is published.
2. **The page's own files.** `public/pesan/details.js` holds the text by menu
   id, and `photo: true` there means `foto/<id>.webp` (up to 900 px, square) and
   `foto/<id>-s.webp` (176 px) exist. As with `CHOICES`, a dish deleted and made
   again needs its new id. A change here needs the website published.

A photo that does not load gives way to the page's own file, then to nothing;
the dish itself always shows and can be ordered. The app makes both sizes on the
device before uploading (`lib/menuPhoto.ts`, `menuPhoto.web.ts` in a browser): a
centred square, 900 px and 176 px, WebP (JPEG where the browser cannot write
WebP). Drawing the picture again also drops its location and camera data. Every
photo gets a new random name, so both files are cached for a year. Desktop
Chrome cannot read an iPhone's HEIC file and the screen says so; the same photo
can be uploaded from a phone, or saved as JPG first.

<a id="cashier-replies"></a>
**The cashier can answer a customer** with one short message (120 characters,
`components/ReplyBox.tsx`): on a waiting order, on a customer request, or on the
order card after accepting. The quick replies only fill the box, so they can be
changed before sending. A new message replaces the last one. It does not accept
or finish anything, and a waiting order still expires after 10 minutes. The page
asks `table_replies` while it is open (`refreshReplies` in `app.js`), keeps a new
message in sight until **Oke**, and shows it again after a reload. **Jawab** sends
a customer request of kind `other` that starts with "Jawaban:", so it rings and
queues like any other; there is no chat. A message disappears once the order is
paid, 30 minutes after its request is closed, or 3 hours after it was sent.

The buffets (`AT_CASHIER` in `app.js`) need 20 people and a day's notice, and
Suki & Grill is arranged with the cashier, so they say **Pesan lewat kasir**
instead of having a Tambah button. Only the page holds them back; the database
would still accept one.

**Lihat buku menu dengan foto** shows the café's printed menu: ten page images
in `public/pesan/menu/` (about 1.1 MB in all, loaded only when opened), with the
PDF as a download. They are pictures of the printed menu, so its prices do not
follow the app's: when prices change, replace `01.webp` to `10.webp` and
`Menu-Nabawi-Cafe.pdf` (and `BOOK_PAGES` in `app.js` if the number of pages
changes).

The customer's **name is required** before sending (at least one letter,
checked in `askTable`), and remembered on the phone for the next round. Only
the page asks for it: the database still accepts a request without one, which
then carries the table's label.

**Customer requests** (`20261223100000_table_calls.sql`) are the things that are
not an order: the bill, cutlery, tissue, a table to clear, a waiter, or
something typed. **Panggil kasir** floats over the menu and the status; a kind
is chosen, a note can be added (required for Lainnya), and it is sent with
`submit_table_call`. The page lists what this phone asked for and polls
`table_call_status` every 5 seconds while one is going. On the cashier's order
list a violet banner names the table and the request; in the queue it is
**Terima**, then **Selesai** (or **Tolak**), through `set_table_call_status`.
The button only shows while `qr_settings.calls_enabled` is on, which staff
switch in the queue (also reached from the Meja sheet), separately from pausing
orders. The page hides it against a database without the functions, and the app
hides its switch the same way.

**When an order changes table** (the pin icon, `set_order_table`, or Gabung
meja, `merge_orders`), the table it left closes as soon as it has no unpaid
order of this visit, the same way paying the last bill closes it
(`close_table_if_empty`, `20261212100900`). The new table opens; if it was
closed, that starts a new visit there (`opened_at`), so `table_bill` doesn't
show the previous group's paid orders. The phone that ordered from the old
table keeps polling its own request: `table_request_status` then returns
`moved`, `moved_to_label` and `moved_to_area`, and the page replaces the items
with "Pesanan Anda sudah dipindah ke Area Bar · B-03. Silakan scan QR di Area
Bar · B-03." and a **Tutup** that
forgets the request. It gets the new table's name, never its token. Moved back,
the items show again; once the order is paid, or after the 3-hour limit, the
page stops asking as before. Anyone else scanning the old table sees an
ordinary (now closed) table.

**Orders start from the table.** The cashier's Order Baru first asks where the
order goes: Bawa pulang, Tulis sendiri for a seat typed by hand, or a table
from the area-grouped picker (see [Tables and areas](#tables-and-areas)); once
a table is picked the grid folds into one line with **Ganti meja**. The name is optional;
without one the order carries the table's label. Picking a table that already
has an order offers "Tambah ke #n" to open that order instead. The order is
saved with `table_id`, which opens the table for QR orders. Cashier cards are
titled by table, then the name.

**The cashier side.** A banner on the order list counts pending requests and
opens `TableRequestQueue`. Each request offers the orders it could join — the
one already tagged with that table first, then any whose seat matches the label,
then "Pesanan baru" or any other open order — and Terima calls
`accept_table_request`. A request sent from a table nobody had opened
(`table_was_open` false, see [Buka meja](operations.md#day-to-day)) carries
an amber "Meja belum dibuka · cek dulu" box: the cashier checks the customer
is really there before accepting. On success the queue closes and the order list prints
the kitchen ticket for that order through `handlePrint`, so the stranded-batch
warning and the printer picker behave exactly as for a tap on the card. A
shortage asks "Tetap terima?" and retries with `force`. A switch in the queue
pauses QR ordering for everyone.

**The QR codes** encode `EXPO_PUBLIC_QR_BASE_URL + /pesan/?t=<token>` (the web
build uses its own origin). `components/QrCodeView.tsx` draws them with
`react-native-svg` from the `qrcode` package's matrix; the superadmin prints
them on the thermal printer (`printTableQrCodes`, the printer module's own
`printQRCode`) or, on web, as cards for the table stands through the browser.
The cards are 80 x 120 mm, four to an A4 sheet, with the QR on the front and
"Cara Pesan" on the back (`lib/qrCards.ts` lays them out, `printQrCards.web.ts`
opens the print window). Each front page is followed by its back page with the
two columns swapped, so a sheet printed two-sided and turned on its **long**
edge has every back behind its front. Every back is the same. "Cara Pesan"
quotes the customer page's buttons, so change both together. Each sticker or
card carries its area's name with the table's code. Printing is per area
(**Cetak QR area**) or for every active table (**Cetak QR semua area**), in
area order.

### Tables and areas

The café has 48 seats in 8 areas (Area Bar B-01…B-05, Area Jurang J3-01…,
Cottage C1…C3, …), so a table belongs to an area (`table_areas`,
`tables.area_id`, `20261212120000`); a table without one is listed as
**Lainnya**, after every area. Areas have an order (`sort_order`) that the
superadmin sets to follow the café's layout, and every table list follows it.
Within an area, tables have an order too (`tables.sort_order`,
`20261219110000`): the café walks Area Jurang J1-01, J2-01, J3-…, J4-…, then
DS-01…DS-03, which no sort by label gives. New tables go last; the superadmin
moves one up or down in Meja & QR. Lists sort with `compareTables` (the order,
then `compareLabels`: J3-2 before J3-10).
`lib/tableAreas.ts` holds the shared pieces: grouping (`groupByArea`), search
(`matchesTableQuery`: letters and digits only, so "J3", "j3-" and "J 3" all
find J3-02; an area's name works too), the at-a-glance state of a table
(`tableState`: an unpaid order, opened with Buka meja, or empty) and the bulk
add's labels (`planBulkTables`).

**The cashier's picker** is `components/TablePicker.tsx`: tiles grouped by
area, coloured by state (amber with "n pesanan", green "Dibuka", white
"Kosong"), a search box, a chip per area plus **Dipakai** (tables in use), the
tables in use repeated in a **Sedang dipakai** strip at the top, and area
headers that fold away. Tiles are a fixed 84 px and wrap, so a phone shows
three or four a row and a tablet many more. It is used by Order Baru and by
`components/TableStatusSheet.tsx`, which is both the **Meja** sheet (Buka /
Tutup meja) and the pin icon's **Pindah meja**: a tap selects a tile and the bar
under the grid acts on it, so a mis-tap on a small tile changes nothing.
**Gabung meja** (`MergeOrderDialog`) lists orders, not tables, so it groups
them by their table's area, with "Tanpa meja" for orders on no table, and a
search by table, name or number. The cashier's queue of QR requests shows the
area before the table's code. All of it comes from `staff_tables()`, which
returns each table's `area_id`, `area`, `area_sort` and `sort_order`.

**The superadmin's Meja & QR** has an **Area** card (add, rename, reorder with
the arrows, delete: its tables move to Lainnya) and a **Tambah meja** card that
adds to a chosen area either one table or a numbered run: prefix "J3-", 01 to
05 is J3-01…J3-05 (a leading zero pads every number to that width; "C", 1 to 3
is C1…C3). It previews the labels and which already exist, and
`bulk_create_tables` skips those. Below, one folded section per area with
**Cetak QR area**, a search, and per table: arrows to move it up or down in
its area (hidden while searching), rename, **Area** (move to another), Aktif,
the QR (shown on tap) with **Ganti QR**, and **Cetak QR**. Ganti QR, turning a
table off, renaming it and deleting an area each ask first in a
`ConfirmDialog`, saying what happens to the printed sticker.

**The customer page** shows the area with the label ("Area Jurang · J3-02") in
its header, the cart's "Pesanan untuk" and the send confirmation, from
`table_area` in `qr_menu` (also in `table_bill` and `table_request_status`).

## Kitchen status

The waiter still prints the kitchen/bar ticket and hands it over; printing
(`is_sent`) is what moves a line from "not printed" to "cooking". The
kitchen/bar monitor then marks each line served as it goes out. Status is
counted from the lines, never stored (`lib/kitchenStatus.ts`; the rules are in
[database.md](database.md#kitchen-status)):

- **Line:** unprinted, cooking (with minutes since printed; yellow at 10, red
  at 20), served.
- **Round** (a print batch): "Belum dicetak", "Dimasak x/y", "Tersaji".
- **Order:** "Lunas", "Tersaji · menunggu bayar", or "Diproses x/y".

One order per table visit; each "order more" is a new round in it, so an order
can have a round cooking and a newer one not yet printed. The cashier card
shows the order's chip and one row per round that is not yet all served, so
both are visible at once.

**The kitchen/bar monitor** (`app/(kitchen)/index.tsx`, the `kitchen` role) is
a tablet by the kitchen and bar. It lists every unpaid order and every paid
takeaway the kitchen still owes, longest wait first, in two or three columns on
a tablet. Each line is one tap to mark served (`components/KitchenLineRow.tsx`),
with an 8-second undo banner; unprinted lines show grey as "Belum dicetak kasir".
Fully served orders are hidden behind the "Tersaji" toggle. The account can do
nothing else — see [security.md](security.md#role-model).

**The cashier's backup.** Each order card has a **Diantar…** button that opens
`components/ServeSheet.tsx`, the same line list, for when nobody was at the
monitor. Either device can undo the other's tap.

**Gabung meja** (the merge icon on an open card,
`components/MergeOrderDialog.tsx`) moves the order onto another open order for
a group spread over two tables, via `merge_orders`. If either order has lines
not yet printed, the dialog says so and the button becomes **Tetap
Gabungkan**: `merge_orders` renumbers the source's rounds after the target's,
so an unprinted round on the target is no longer the newest and a kitchen
ticket can never include it.

**Paying with food still to come.** Before taking payment (the whole bill, or
one payer's share of a split) the payment screen asks "Tetap bayar?" when lines
were never printed, or, on a dine-in order, were printed but not marked served
(`notYetServed`, `payAnywayMessage` in `lib/kitchenStatus.ts`). Paid lines are
frozen, so an unprinted one is easily forgotten for good. A takeaway's cooking
lines are normal and not asked about; neither is a correction.

**The customer's QR page** shows each of its own items as "Belum diproses",
"Sedang dibuat", "Sudah diantar" or "Diubah kasir", "x dari y sudah diantar",
and "Lunas" once paid. It polls every 5 s, every 30 s once everything is
served, and stops when the order is paid or after 3 hours.

**On the superadmin's Rincian Pesanan** (`components/OpenOrderStatus.tsx`, web
and app) every unpaid order shows how long ago it was ordered, the same status
chip and unserved rounds as the cashier's card, and the same red for late food.
Read-only, nothing rings there. `hooks/useOpenOrders.ts` reads the open orders
apart from the page's list, on every order or line change and every 30 seconds,
only while the page is in front. A regular admin does not see it.

**The kitchen system switch** (`kitchen_settings.kitchen_enabled`,
`20261219100000`; superadmin, Profil → Alarm dapur → **Sistem dapur**) turns
all of the above off "in case of anything", and the café works as it did
before kitchen status existed:

- the monitor shows only "Sistem dapur dimatikan" (it comes back by itself
  within a minute of being turned on);
- no slow-line alarm rings on any tablet (`lineThresholds` returns null);
- the cashier card's chip says only "Belum dicetak", "n belum dicetak" or
  "Sudah dicetak", round rows are shown only while unprinted, and there is no
  **Diantar…**. Printing a kitchen ticket still marks its lines sent;
- the payment screen asks only about unprinted lines, never "belum diantar";
- the customer's page shows "Diterima" for every line (the RPCs answer
  `received`), polled every 30 s.

The setting reaches the screens through `useKitchenSettings` (every minute,
and on returning to the app): `useSlowLineAlarm` returns `kitchenEnabled` for
the monitor and, through `TableRequestContext`, the cashier; `setAlarmRule`
keeps `kitchenSystemOn()` in `lib/kitchenStatus.ts` for code that is not on
screen. The new-QR-order chime is the cashier's, not the kitchen's, and keeps
ringing.

**Future: wait-time prediction.** `sent_at` and `served_at` per line are kept
for this: how long each dish takes by hour, weekday and load. Not built.

## Alarms

`hooks/useSlowLineAlarm.ts` runs on both the kitchen/bar monitor and every
cashier screen (through `hooks/useCashierAlarms.ts`, run by
`TableRequestContext`):

- **Keeps the screen on** (`expo-keep-awake`).
- **Slow line:** any line printed longer ago than today's alarm time and not
  marked served turns red (and its order card's border) and plays
  `slow_order.wav` (three bursts, about 3.5 s) when it crosses the line, then
  every 3 minutes until it is served or muted with the bell on that device. It
  turns yellow at half the time. Only for open orders and paid takeaways — a
  dine-in table pays after eating, so its food has arrived.
- **The alarm time is the superadmin's** (Profil → Alarm dapur,
  `kitchen_settings`): minutes for Monday–Friday and for Saturday–Sunday
  (Asia/Jakarta), 20 and 20 until changed, or off altogether, which removes
  the minutes, the colours and the sound. `hooks/useKitchenSettings.ts`
  fetches it every minute and hands it to `lib/kitchenStatus.ts`
  (`setAlarmRule`, `lineThresholds`), which every screen colours lines
  through.
- **The kitchen system switch** turns every slow-line alarm off with the rest
  of the kitchen system (see [Kitchen status](#kitchen-status)).

The cashier also gets:

- **New table request:** `assets/sounds/table_request.wav` every 10 s until the
  queue is opened on this tablet, then every 2 minutes while anything is still
  pending. With the queue already open, a new one rings once.
- **Customer request** (bill, cutlery, waiter, ...): the same rhythm with
  `assets/sounds/table_call.wav`, until it is accepted.
- **Table to check:** see [Table check](#table-check).

**Each kind has its own sound** (`lib/alarmSounds.ts`): a two-note falling chime
for an order, four quick rising notes played twice for a request, three
bursts of sharp beeps (`slow_order.wav`) for late food, two pairs of low
knocks (`table_check.wav`) for a table to check, and a counter bell struck twice
(`new_ticket.wav`) for a new ticket in the kitchen. Alarms due at the same
moment play one after the other. The speaker buttons next to the
switches (below) play each one, to learn them and check the volume.

"Seen" and "muted" are per device and are forgotten on restart, on purpose: a
restart should not be a way to silence something nobody dealt with. A line
printed before line timing existed has no timer and never rings; an order with
no timing at all keeps the old order-age timer on its card.

Sounds are generated by `scripts/build_alarm_sounds.py`, so there is no
licence to track. `expo-audio` plays them on the media stream: **the tablet's
media volume has to be up.** `expo-audio` and `expo-keep-awake` are native
modules, so this needed a new build, not an OTA update.

### Kitchen alarms

`hooks/useKitchenAlarms.ts`, on the kitchen/bar monitor. They ring only while
the app is open: there is no push for a kitchen account.

- **Late food:** as above.
- **New ticket:** the bell, once, when a printed round reaches the monitor,
  whether a new order or a round added to one. Tickets within 10 seconds of the
  bell are part of the same ring. A print is recognised by its `sent_at`, which
  every line of one print shares and which survives Gabung meja and a split
  bill, so neither rings. What is there when the app starts does not ring. After
  the tablet was locked or offline, tickets that arrived meanwhile ring once.
- **QR order, customer request, table to check:** off until switched on. Each
  rings once, with the cashier's sound, and shows a bar with the table and what
  it is about until the cashier has answered it or someone closes the bar. What
  was already waiting when the switch was turned on, or the app opened, shows
  without ringing. Read from `kitchen_notices()` every 15 seconds while one of
  the three is on, not over realtime, whose rows carry the customer's name and
  note. The kitchen cannot answer any of them.

With the kitchen system off, none of these ring or show.

### Notification switches

Every alarm has a switch on the tablet: the cashier's on Profil, the kitchen's
behind the bell on the monitor (`components/AlarmSettings.tsx`).

| Alarm | Cashier | Kitchen |
| --- | --- | --- |
| New ticket | - | on |
| Late food | on | on |
| QR order | on; off for today only | off |
| Customer request | on; off for today only | off |
| Table to check | on | off |

- **Off only means silent.** Red lines, bars and waiting orders still show (on
  the monitor, the three bars that are off to start with come with their switch).
- **Per tablet, not per account:** `lib/alarmSwitches.ts` keeps them in
  AsyncStorage, separately for the two roles, so signing out or restarting
  changes nothing.
- **"Off for today only":** switching it off asks first, and stores the
  Asia/Jakarta day. Any other day counts as on, so it comes back at midnight by
  itself even on a tablet nobody touches.
- **Pesanan shows a crossed-out bell** while any cashier alarm is off here; a tap
  opens Profil. The monitor's bell is crossed out while new tickets or late food
  are off.
- **Switched back on**, a cashier alarm rings for whatever is still waiting.
- **A locked cashier tablet follows the same switches:** `syncPushSwitches`
  (`lib/push.ts`) sends them with `set_push_switches` after registering and after
  every change, and tries again every minute until it has worked. Until then
  Profil says so. Late food has no push and is not sent.
- **Against a database without `20261229100000`** the switches still work in the
  app; a locked tablet rings for everything (Profil says so), and the kitchen's
  three extra alarms show "Belum tersedia".

A screen must read the switches through `useAlarmSwitches`, not `alarmOn()`: the
React compiler cannot see that a module's variable changed, and would keep an old
render.

### Table check

A dine-in table with an unpaid bill and no new order for 90 minutes shows in a
teal bar on Pesanan and knocks on every cashier tablet: once when it comes up,
then every 10 minutes until someone answers. The point is to find out whether the guests are
still there or have left without paying.

- **The rule lives in the database** (`table_check_groups`, `20261226110000`).
  The app only asks `tables_to_check()`, every minute and whenever the orders
  change, and the locked-tablet push asks the same function, so the two cannot
  disagree. All of a table's orders are one group; an order with no table
  ("Tulis sendiri") is its own. The clock runs from the newest of: the order was
  made, a round of it was printed, someone answered **Masih ada**.
- **Never:** takeaway, an order being corrected, an order over 12 hours old, a
  paid table (paying closes it), or a table closed with Tutup meja.
- **Masih ada** starts the 90 minutes again. **Sudah pergi** (asked twice) stops
  the alarm, closes the table and puts "Tamu sudah pergi" on the order card; the
  bill stays unpaid until the cashier settles it or it is cancelled. An answer
  counts on every tablet (`answer_table_check`).
- **Off for some tables:** **Meja** → **Alarm cek meja**
  (`components/TableCheckAlarmList.tsx`): pick tables or a whole area, turn them
  off or on together. A table stays off, whoever sits there next, until it is
  turned on again; its tile shows a crossed-out bell.
- **Off altogether, or another time:** superadmin, Profil → **Alarm dapur** →
  **Alarm cek meja** (15 to 480 minutes). It is not part of the kitchen system,
  whose switch leaves it alone.

### Missed table orders

An order nobody accepts in 10 minutes expires. It then moves from the waiting
list to **Terlewat**: a red bar on Pesanan and a section at the bottom of the
queue, with the table, items, notes and time. It cannot be accepted any more
(the customer's page has told them to call a waiter); **Sudah dicek** ticks it
off on every tablet (`mark_missed_request_checked`). Unticked, it stays 6 hours.
Against a database without that function the tick is kept on the tablet only.

`TableRequestContext` refetches everything when the app returns to the front,
when a push arrives while it is in front, on every realtime event, and every
minute.

### Push notifications

The alarms above need the app in front. For a locked tablet, another app in
front, or Papper closed, the database sends push notifications to every device
signed in as a cashier (Android only):

```
table_requests / table_calls INSERT ─ trigger ─┐
every minute ─ pg_cron ─ push_tick() ──────────┴▶ push_send() ─ pg_net ─▶ Expo ─▶ Google (FCM) ─▶ tablet
```

| Kind | When | Channel and sound |
| --- | --- | --- |
| order | at once, then every 2 minutes while anything waits (5 rings before it expires) | `order-v1`, `push_order.wav` |
| call | at once, then every 2 minutes until accepted (expires at 30) | `call-v1`, `push_call.wav` |
| missed | once, when an order has expired | `order-v1` |
| check | when a table is due a [check](#table-check), then every 10 minutes for an hour | `check-v1`, `push_check.wav` |
| test | Profil → **Coba notifikasi**, within a minute or two | `order-v1` |

One reminder covers everything waiting, and replaces the previous one in the
tray. The text is the table and the kind of request, never what the customer
typed.

**No Edge Function.** The first plan had one, called by a webhook. `pg_net`
posts to Expo's push API directly, which leaves nothing extra to deploy, no
secret between the two, and logic that runs in the SQL tests. It posts after the
transaction commits, and any failure is only a warning, so a push can never cost
a customer their order.

**One ring, not two.** With Papper in front, the in-app alarms ring and
`lib/push.ts` swallows the push (except a test, or when the cashier screens are
not mounted). Otherwise Android shows the push and the order and request chimes
in `useCashierAlarms` hold back.

**The sound** is the in-app one repeated four times (about 6 s), because Android
plays it once. It uses the **alarm volume**; the in-app alarms use the media
volume. Android fixes a channel's sound when it is first created: to change one,
add a new channel id in `lib/push.ts`, ship that build everywhere, and only then
change the id in the SQL, since a push naming an unknown channel is dropped.

**Switches.** `push_send` leaves out a device that has that kind switched off
(see [Notification switches](#notification-switches)): `order_off_on` covers
orders and missed orders, `call_off_on` requests, `check_off` table checks; a test
always goes. The two days are compared with today in Jakarta on every send, so
nothing has to run at midnight. If every tablet has a kind off, nothing is sent
or logged, and the next minute rings as soon as one is back on.

**Checks only go to builds that can answer them.** After registering, a build with
the table check alarm calls `enable_check_push`; `push_table_checks` skips every
other device, which would ring with no button to stop it. It gives up after an
hour so that a bill forgotten at closing time does not ring all night; the bar in
the app stays.

**Registering:** `hooks/usePush.ts`, from `TableRequestContext`, on every start
of the cashier screens and at most hourly on returning to the app. A build
without Firebase, a tablet without Google Play or a database without
`register_push_device` ends in "Belum aktif di tablet ini" on Profil and changes
nothing else. The web build gets `lib/push.web.ts`, which does nothing.

**What it cannot do:** ring without internet; ring after **Force stop** in
Android's settings, until Papper is opened again; or beat a manufacturer's
battery saver that was left on. Expo's answer is logged in `push_sends.result`,
but "ok" means Expo took it, not that the tablet rang: use **Coba notifikasi**.

**Later: late food.** The slow-line alarm still needs the app in front. Pushing
it means moving its rules into SQL (weekday and weekend minutes, partial
serving, paid takeaways, the kitchen switch) and deciding what a mute on one
tablet means for the others. `push_tick` is where it would go.

