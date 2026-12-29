# Operations runbook

Everything here runs in the Supabase SQL Editor. None of it can be done from the
app, by design.

## Accounts

### List staff and PIN status

```sql
select p.id, p.name, u.email, p.role,
       (p.pin_hash is not null) as has_pin
from public.profiles p
join auth.users u on u.id = p.id
order by p.role, p.name;
```

`auth.users` is not exposed to the API, so this join only works here.

### Create an account

Open sign-up is off (Dashboard → Authentication → Sign In / Providers →
"Allow new users to sign up"), so staff accounts are made by hand:

1. Dashboard → Authentication → Users → **Add user** → **Create new user**,
   with their email and a password, and "Auto Confirm User" ticked.
2. A `profiles` row appears automatically as **pending**: the account can
   sign in but sees only "Akun belum aktif" and the database gives it nothing.
   Signup metadata cannot set a role.
3. Give it a role and a name in the SQL Editor (next section). On the device,
   **Periksa lagi** then lets them in.

### Promote: give an account its role

```sql
update public.profiles set role = 'cashier', name = 'Nama' where id = '<user-uuid>';
-- or 'admin', 'superadmin', 'owner', 'kitchen'
```

To take access away without deleting the account, set it back to `pending`.

Only do this for people who genuinely administer the system. The PIN gate
constrains cashiers, not admins/superadmins — every extra admin is one more
person who can cancel sales without approval. `superadmin` additionally
writes to `menus` directly (cost mode, creating/removing menu items) and
creates new stock item types — see
[security.md](security.md#role-model).

### Two-step verification (superadmin and owner)

**Optional.** Superadmin and owner sign in with the password alone unless they
choose to turn two-step on (a 6-digit code from an authenticator app on their
phone: Google Authenticator, Microsoft Authenticator, 1Password). Nobody is
asked to on sign-in. To turn it on: superadmin, Profil → **Aktifkan verifikasi
dua langkah**; owner, on the web, the same link under their name in the
sidebar. Scan the QR with the phone, type the code, done (**Nanti saja** backs
out). From then on every new sign-in of that account asks for the code, on the
tablet and on the web, and Profil shows "Verifikasi dua langkah aktif".

**Every 30 days the code is asked again**, even on a device that stays signed
in. The app shows the same code screen with "Demi keamanan, masukkan kode
verifikasi lagi (setiap 30 hari)": open the authenticator app, type the 6
digits, and carry on where you were. No password, no sign-out. Until the code
is entered that account sees no data, so if a screen suddenly shows nothing,
look for the code screen. The 30 days count from the last time the code was
typed on that device, so a device used rarely may ask the first time it is
opened.

**Trying it on the local stack.** Sign in with a superadmin or owner test
account and enter the code. Then, in the local database (`docker exec -it
supabase_db_papper-test psql -U postgres`), age that session's check:

```sql
update auth.mfa_amr_claims set updated_at = now() - interval '31 days'
where authentication_method = 'totp'
  and session_id in (select s.id from auth.sessions s join auth.users u on u.id = s.user_id
                     where u.email = 'superadmin@papper.test');
```

The token the device holds right now still carries the recent time; the next
one, at the hourly token refresh, carries the aged one. So within the hour
(keep the app or tab open, or open it again after an hour) the code screen
appears and the database refuses that account's requests. Entering the code
clears it. The `security_test.sql` checks cover the same rule at 29 and 31
days without waiting.

The database enforces it, not just the app: once an account has a verified
factor, a password-only session of it is refused everything (see
[security.md](security.md#two-step-verification)). The app only offers it to
these two roles; it requires it of nobody.

**Lost phone / deleted authenticator app.** Dashboard → Authentication → Users
→ the account → remove its MFA factor (or in the SQL Editor:
`delete from auth.mfa_factors where user_id = '<user-uuid>';`). The next
sign-in is password-only again; they can turn two-step back on from Profil (or the owner's sidebar). Do it only once you are sure who is asking.

**Before the superadmin enrols**, every device the superadmin uses must run the
new build: an old APK cannot ask for the code, so once the factor exists it is
locked out for that account (cashier and kitchen tablets are unaffected).

### Remove someone

Delete the user in Dashboard → Authentication → Users. `profiles` cascades. Their
`order_override_log` rows keep the now-dangling `cashier_id`, preserving history.

## Manager PINs

**Only a `superadmin` PIN approves an override.** All three PIN RPCs match
`role = 'superadmin'`. A PIN set on an `admin` account is inert — it is not
rejected at the point of setting, it simply never matches, so the cashier sees
"PIN salah", burns attempts, and gets locked out for 15 minutes. If overrides
suddenly stop working, check this first.

There must be at least one superadmin PIN at all times, or **no order can be
cancelled by anyone**.

### Set or change

The same statement does both — it overwrites:

```sql
update public.profiles
set pin_hash = extensions.crypt('<6-digit-pin>', extensions.gen_salt('bf'))
where id = '<superadmin-uuid>';
```

Find the uuid with the account listing at the top of this file, and check the
`role` column says `superadmin` before running it.

### Verify

```sql
select pin_hash = extensions.crypt('<the-pin>', pin_hash) as matches
from public.profiles where id = '<superadmin-uuid>';
```

### Revoke

```sql
update public.profiles set pin_hash = null where id = '<superadmin-uuid>';
```

Check afterwards that a superadmin PIN still exists somewhere:

```sql
select count(*) from public.profiles
where role = 'superadmin' and pin_hash is not null;
```

Rules, repeated because getting them wrong is quiet and costly:

1. **Set it on a superadmin** — a PIN on an admin account does nothing at all.
2. **Exactly 6 digits** — the keypad cannot submit anything shorter, so a
   4-digit PIN locks that superadmin out of approving anything.
3. **A different PIN per superadmin** — shared PINs make the audit log name the
   wrong approver, since the RPC takes the first hash that matches.
4. Note the `extensions.` prefix on both functions.

## Auditing overrides

Recent cancellation attempts, successful and not:

```sql
select l.created_at, l.action, l.success,
       c.name as cashier, a.name as approved_by, l.order_id
from public.order_override_log l
left join public.profiles c on c.id = l.cashier_id
left join public.profiles a on a.id = l.admin_id
order by l.created_at desc
limit 50;
```

`action = 'cancel_blocked'` means the cashier was locked out after 5 failures in
15 minutes. A run of those is worth asking about.

Who is currently locked out:

```sql
select c.name, count(*) as failures, max(l.created_at) as last_attempt
from public.order_override_log l
join public.profiles c on c.id = l.cashier_id
where l.action in ('cancel','delete') and not l.success
  and l.created_at > now() - interval '15 minutes'
group by c.name having count(*) >= 5;
```

A lockout expires on its own; there is no manual reset short of deleting log
rows, which would destroy audit history. Wait it out.

## Auditing stock corrections

Recent stock corrections and deleted expense entries — both are
`superadmin`-only, see [security.md](security.md#stock-corrections):

```sql
select l.created_at, l.action, l.target_name, l.new_name, l.old_unit, l.new_unit, s.name as by,
       l.old_quantity, l.new_quantity, l.old_price_per_unit, l.new_price_per_unit, l.note
from public.admin_correction_log l
left join public.profiles s on s.id = l.superadmin_id
order by l.created_at desc
limit 50;
```

There's no in-app history view for this, same as `order_override_log` —
check it here if a stock quantity or an expense total looks off and someone
mentions "I fixed a typo."

A row with `new_name` set is a rename; one with `old_unit` / `new_unit` set
relabelled the unit **without converting anything**. If an item's recipes or
stock figure went wrong by a factor of 1000, look for one of those first.

For one item's history, filter on `stock_id` rather than the name — `target_name`
is a snapshot of what the item was called at the time, so it misses everything
logged before a rename:

```sql
select l.created_at, l.action, l.target_name, s.name as current_name,
       l.old_quantity, l.new_quantity, l.note
from public.admin_correction_log l
join public.stock s on s.id = l.stock_id
where l.stock_id = <stock-id>
order by l.created_at desc;
```

## Menu and stock

Menu items, prices, availability and recipes are all managed in the admin tabs.
Two things are worth knowing:

- **Restocking is how expenses get recorded.** Raising `stock.quantity` fires a
  trigger that writes an `expenses` row using `price_per_unit` and
  `last_purchase_date`. There is no separate expense entry screen, and manual
  inserts into `expenses` are blocked by RLS.
- **Cost of goods is per item.** `cogs_mode = 'ingredients'` computes from the
  recipe; `'manual'` uses a flat `manual_cogs`. Items with no recipe and no
  manual figure have no cost basis and will distort margin reporting.

Both `menus` and `stock` have an `is_active` flag. "Removing" either is a
soft delete (superadmin-only, from the Stok and HPP tabs) — the row stays so
past orders and recipes still resolve, it just stops appearing in ordering,
availability, restock and recipe pickers. Restoring is the same toggle in
reverse, from the same screens.

### Photos and descriptions on the customer page

Admin or superadmin, on the website or in the app: **HPP** → **Foto &
deskripsi** → tap the menu → **Pilih foto** or change the text → **Simpan**. The
photo is cut to a square from the middle and made smaller by itself. Customers
see it the next time they open the page.

- **Hapus foto** shows the menu without a photo. **Pakai foto awal** goes back to
  the photo that came with the website.
- **Keep the original photos** (on a phone or in Drive). Uploaded photos are in
  Supabase Storage, which the database backup does not include. If they were
  lost, the menu would still work, with the website's own photos or none.
- The free plan holds 1 GB of files. A menu's photo is about 0.15 MB and
  replacing it removes the old one, so 155 menus stay far below that.

## Members

Joining is free. Members earn stamps, swap them for a voucher, and get a
birthday voucher. There is nothing to sell or set up first.

The settings are in **Penjualan → Member → Pengaturan member** (superadmin):
the rupiah per stamp (Rp 100.000), stamps per voucher (10), what a voucher is
worth (Rp 40.000), the birthday window (±7 days) and the smallest order a
birthday voucher needs (Rp 200.000). A change applies from then on; nothing
already granted moves. Which menu categories a voucher can go on (all except
Pastry, Paketan and Additions) is `member_settings.reward_categories`, which
has no screen.

### Registering and using a membership

- **Registering:** name, WhatsApp number and, if they want the birthday
  voucher, their birthday (tap the field and pick the date; **X** clears it).
  Check the birthday against an ID: once saved only a superadmin can change it.
  Read the first checkbox to the customer: they must agree that their name,
  number and birthday are stored for the membership, and **Daftarkan** stays
  grey until it is ticked. The promo-message box below it is their free
  choice; leave it unticked unless they say yes. Someone who doesn't agree to
  the storage can't be a member.
- **Link the member before taking payment**, from Order Baru or the payment
  screen. Stamps go to the member on the order when it is paid; a member can't
  be added to a paid order.
- **Stamps:** one for every full Rp 100.000 of the final total, after discounts
  and including tax. They don't expire.
- **A voucher** takes Rp 40.000 off one piece of one menu item, on the bill
  being paid. It can't be split: on a Rp 15.000 snack the rest is lost, even
  with two on the order. On an item over Rp 40.000 the customer pays the
  difference. Pastries, packages and add-ons are excluded.
- **Benefits** are buttons on each eligible line in the member panel. Applying
  one takes effect at once; **Hapus** on the line gives it back.
  Cancelling an order returns any stamps its voucher used.
- **The birthday voucher** is one per birthday, and works on the same order the
  customer registers on. The order needs Rp 200.000 at menu prices, the
  voucher's item included, before discounts and tax; under that the panel says
  how much is missing. The till asks the cashier to confirm they
  have checked an ID before applying it.
- **Promos** show in the member panel under "Promo member bulan ini", and as a
  **Promo …** button on every line the database would accept right now, with
  the amount. When one fits the order, the panel tells the cashier to ask the
  customer first, and payment waits until a promo is applied or **Tidak pakai
  promo** is pressed. A month without a promo asks nothing. One tap applies
  it; **Hapus** takes it off and gives the use back. A promo line's quantity can't be changed until its promo is removed,
  and an order can't be edited below a promo's minimum spend while the promo
  is on it.

### Member promos

Penjualan → Member → **Promo member**. Only a superadmin creates, changes and
ends promos; admins see the same lists read-only. Only members get them.

- **Plan ahead.** **Promo baru** asks for the month, a name, the discount
  (diskon %, potongan Rp, harga spesial, or beli 1 gratis 1, where the second
  unit of the same item is free or discounted), the categories and/or menus it
  covers, and optional limits: uses per member in the month, uses per order, a
  minimum spend (line prices before member discounts), days of the week and a
  time window (WIB). Several promos can run in one month.
- **Until its month starts** a promo can be changed or deleted freely.
- **From the 1st of its month it is locked**: nothing about it can change, and
  it can't be deleted. A promo created for the current month is locked as soon
  as it is saved; the app asks for confirmation first.
- **Ending early:** **Akhiri lebih awal** on a running promo, with a reason. It
  stops at the till at once; discounts already on open orders stay. Who ended
  it, when and why stay in the log. This can't be undone.
- **The log** (Riwayat) keeps every past and ended promo with how many times it
  was used and the rupiah given on paid orders. A use is one discounted item,
  or one pair for beli 1 gratis 1.
- **Older free-text promos** (from before promos had rules) are in the log
  marked "Teks lama". This month's one, if any, still shows to the cashier as
  text until the month ends; a superadmin can end it early.
- **Cost:** the owner's Member page shows promo rupiah next to the other
  benefits, and per promo.
- These rules are enforced by the database, so an older app version cannot get
  around them; it can no longer save promos at all.

### Promotional messages

**Phase 1, built:** Penjualan → Member → **Pesan promo** exports the members who
ticked the consent box, as CSV through the share sheet; each member's page also
has a WhatsApp link. Two ways to use the export:

- **WhatsApp Business app broadcast lists.** Free. A list holds up to 256
  contacts, and a broadcast only reaches people who have saved the café's
  number in their own contacts; the rest silently get nothing. Fine for a small
  list, unreliable beyond it.
- **Manual messages** from the WhatsApp links, for a handful of people.

**Phase 2, not built:** the WhatsApp Business Platform (Cloud API) sends from
the café's number without those limits. What it takes:

- Meta Business verification and a dedicated phone number that is not also used
  in the WhatsApp app.
- Each promotional message is a **template** approved by Meta in advance;
  free-form text is only allowed within 24 hours of the customer writing first.
- Recipients must have opted in, which the consent box already records.
- Meta bills **per delivered marketing message** at its Indonesia rate. That has
  been in the region of a few hundred rupiah per message, so a 500-member blast
  is on the order of a few hundred thousand rupiah. Check Meta's current rate
  card before deciding; prices change.
- It would run as a Supabase Edge Function holding the access token, reading
  `member_promo_export` and calling the API, with a log table so a member is not
  messaged twice.

Withdrawing consent is a toggle on the member's page. A request to delete a
member's data is **Hapus data pribadi member** on their page (superadmin),
which anonymises them.

## Printers

Configured in-app per device via `PrinterContext`, which stores one Bluetooth
device for the `cashier` role (receipts) and one for `kitchen` (tickets). The
pairing lives on the device, not in the database — a replacement phone needs
re-pairing.

Android needs `BLUETOOTH_CONNECT` and `BLUETOOTH_SCAN`, declared in `app.json`
and requested at runtime.

## Table QR ordering

### Going live (once)

Order matters: the new app build calls `mark_items_served` and `merge_orders`
and expects the line timing columns, so the database goes first.

1. Apply `20261209160000_table_qr_ordering.sql` and
   `20261209160100_kitchen_status.sql`.
2. **Vercel:** set the build command to `npm run build:web` (it runs the usual
   `expo export -p web` and then writes `dist/pesan/config.js`), and make sure
   `EXPO_PUBLIC_SUPABASE_URL` / `EXPO_PUBLIC_SUPABASE_ANON_KEY` are set there.
   Open `https://<domain>/pesan/` — "QR tidak lengkap" means the page is up.
3. **EAS:** add `EXPO_PUBLIC_QR_BASE_URL=https://<domain>` to the `preview`
   environment, then build a new APK. `expo-audio` and `expo-keep-awake` are
   native, so an update of the JS alone is not enough.
4. **Tablets** (cashier and kitchen/bar): media volume up (the alarms play on
   the media stream), and battery optimisation off for Papper. For ringing while
   locked, see [Push notifications, once](#push-notifications-once).
5. As superadmin: Profil → **Meja & QR pesanan** → add the areas and tables
   (see [Setting up tables](#setting-up-tables)), check the hours, print the
   stickers.
6. **The kitchen/bar monitor account:** create a user in Supabase → Auth, then
   in the SQL Editor:

   ```sql
   update public.profiles set role = 'kitchen', name = 'Dapur & Bar'
   where id = '<user-uuid>';
   ```

   Sign in with it on the kitchen tablet (app only; the web turns it away). It
   can mark menu lines served and nothing else.

### Setting up tables

Tables are grouped by area, in the café's order, and every table list (Order
Baru, Meja, the pin icon, Gabung meja) follows it. Superadmin, Profil → **Meja
& QR pesanan**:

1. **Area card:** add each area in turn (Area Bar, Deck Atas, Gazebo Atas,
   Gazebo Bawah, Area Jurang, Area Lesehan 1, Area Lesehan 2, Cottage). New
   areas go last; the arrows move one up or down. The pencil renames, the bin
   deletes an area (its tables move to **Lainnya**, they and their QR stay).
2. **Tambah meja card:** pick the area, keep **Banyak sekaligus**, and type the
   prefix and the numbers: `B-`, 01 to 05 makes B-01 … B-05. A leading zero
   pads every number (`L1-`, 01 to 10 is L1-01 … L1-10); without it, `C`, 1 to
   3 is C1, C2, C3. The preview shows the codes and which already exist; those
   are skipped, so adding the same run twice is harmless. One area can take
   several runs (Area Jurang: `J1-` 01–01, `J2-` 01–01, `J3-` 01–05, `J4-`
   01–05, `DS-` 01–03). **Satu meja** adds a single code. New tables go last
   in their area, in the order they were made, so add the runs in the café's
   walking order (in Area Jurang: J1, J2, J3, J4, then DS).
3. **Order within an area:** open the area's section (tap its name); the
   arrows left of each table move it one place up or down. This is the order
   the cashier's pickers show and the order **Cetak QR area** prints. The
   arrows are hidden while the search box has text.
4. **Fix-ups:** on a table in its section, **Area:** moves it to another area
   (it goes last there), the pencil renames it, the switch retires it.
   Tables from before areas existed are under **Lainnya** until moved.
   Changes that affect a printed sticker ask first:
   - **Ganti QR:** the printed sticker stops working at once and must be
     reprinted.
   - **Nonaktif:** customers can't order from the table and it leaves the
     cashier's pickers (turning it back on doesn't ask).
   - **Renaming:** the sticker still works but shows the old name.
   - **Deleting an area:** its tables move to Lainnya.
   Adding areas and tables doesn't ask; the bulk add shows its preview.
5. **Stickers:** **Cetak QR area** on an area's header, or **Cetak QR semua
   area** for every active table, in area order and each area's table order. On the tablet they go to the thermal printer;
   on the web, they become two-sided 8 x 12 cm cards for the table stands, four
   to an A4 sheet: the QR on the front, "Cara Pesan" on the back. Print them on
   A4 at **100% scale**, **two-sided, flip on long edge**. Print one sheet
   first: the line at the bottom must measure 5 cm, and the cut marks on both
   sides must meet when the sheet is held up to a light. All 48 seats take 12
   sheets. Both show the area's name with the table's code, and the customer's
   page shows both ("Area Jurang · J3-02").

The café's seating at launch (48 seats), each area in this order: Area Bar
B-01…B-05; Deck Atas D-01…D-05; Gazebo Atas GA-01…GA-02; Gazebo Bawah
GB-01…GB-03; Area Jurang J1-01, J2-01, J3-01…J3-05, J4-01…J4-05, DS-01…DS-03
(DS last, not alphabetical); Area Lesehan 1 L1-01…L1-10; Area Lesehan 2
L2-01…L2-05; Cottage C1…C3. The test stack's `seed.sql` has exactly these, in
this order.

### Day to day

Finding a table, everywhere the cashier picks one: type its code in the search
box ("J3" leaves J3-01 … J3-05), or tap an area's chip. Tables in use are
coloured (amber: has an unpaid order, green: opened, no order yet) and repeated
at the top under **Sedang dipakai**; the **Dipakai** chip shows only those.

- **Buka meja.** When a group sits down, tap **Meja** at the top of the
  cashier's Pesanan screen → tap their table → **Buka meja**. It stays open as long as
  it has an unpaid order, and closes by itself as soon as all its bills are
  paid, or 30 minutes after Buka with no order. Creating an order for that
  table in Order Baru also opens it. **Tutup** closes it at once
  (say, the group left without ordering). A customer at a table that is not
  open can still order, but the request arrives marked **Meja belum dibuka ·
  cek dulu**: check that someone is really sitting there before **Terima**,
  and **Tolak** it otherwise.
- **Wrong table, or an order typed at the till:** the pin icon on the order
  card → tap the right table → **Pindah ke sini**. The order moves (its seat is renamed) and that
  table opens for QR. If the table was closed, this starts a new visit there,
  so its bill doesn't show the previous group's. The table it left closes at
  once when no other unpaid order is still on it (same as **Tutup**). A
  customer whose phone is still on the old table's page sees "Pesanan Anda
  sudah dipindah ke Area Bar · B-03. Silakan scan QR di Area Bar · B-03." with
  **Tutup**; they
  scan the new table's QR to follow the order and add more. Use it too to
  link a till order to its table, so the group can add more by QR.
- **Pause** ordering from the cashier's queue (Pesanan Meja → switch) when the
  kitchen is overwhelmed. The customer page then says to order at the till.
- **A sticker has been copied or photographed by someone outside:** Meja & QR
  → **Ganti QR** on that table, then print and stick the new one. The old one
  stops working at once and its pending requests are rejected.
- **Retire a table:** switch it to Nonaktif and confirm. Its QR stops working
  and it leaves the cashier's pickers; history keeps its label.
- **Serving:** the kitchen/bar monitor taps each menu as it goes out. If it
  was missed, the cashier taps **Diantar…** on the order card. A mistaken tap
  is undone by tapping the line again.
- **One group, two tables:** on one table's card tap the merge icon → pick the
  other table's order → **Gabungkan**. Everything moves to that order and the
  first one disappears; the bill is then paid once. It is refused once a split
  bill has started being paid, or when the two orders have different discount
  or tax. The first order's table closes when nothing unpaid is left on it,
  and a phone that ordered from it by QR is told which table the order is at
  now.
- **An alarm keeps ringing:** a line has waited past the alarm time. Serve it
  (monitor or Diantar…), or tap the bell on that device to mute it there.
- **Choosing what rings on a tablet:** cashier: **Profil** → **Bunyi alarm di
  tablet ini**; kitchen: the bell at the top of the monitor. Each tablet has its
  own switches, and the speaker button plays the sound. Off only silences: what
  is late or waiting still shows. On a cashier tablet, new orders and customer
  requests come back on by themselves the next day, and Pesanan shows a
  crossed-out bell while anything is off. Keep at least one tablet with both on.
- **Changing the alarm time** (superadmin): Profil → **Alarm dapur**. Minutes
  for Monday–Friday and for Saturday–Sunday, or switch it off (no minutes,
  colours or sound anywhere). Yellow comes at half the time. Other tablets
  follow within a minute.
- **"Cek meja" rings** (two low knocks and a teal bar): that table has an unpaid
  bill and has ordered nothing for 90 minutes. Go and look, then tap **Lihat** →
  **Masih ada** (90 more minutes) or **Sudah pergi** (stops the alarm and closes
  the table; the bill stays in the list, marked "Tamu sudah pergi", to be settled
  or cancelled).
- **Turning "Cek meja" off for some tables:** **Meja** → **Alarm cek meja** →
  pick tables, or **Pilih semua** for an area → **Matikan**. They stay off until
  someone picks them again and taps **Nyalakan**. The superadmin changes the 90
  minutes, or turns it off everywhere, in Profil → **Alarm dapur**.
- **Turning the kitchen system off** (superadmin, "in case of anything": the
  kitchen tablet broke, the monitor confuses a new crew): Profil → **Alarm
  dapur** → **Sistem dapur** → off, and confirm. Within a minute the kitchen
  tablet shows "Sistem dapur dimatikan", no alarm rings anywhere, the cashier
  works as before kitchen status (print the kitchen ticket as usual; the card
  only says whether a round is printed, no **Diantar…**), and the customer's
  page shows "Diterima" for each menu. Switch it back on the same way; the
  monitor picks up where the lines are. Ringkasan shows the state too.
- **Paying before everything is out:** the payment screen asks before taking
  money for an order with lines not yet sent to the kitchen, or (dine-in) not
  yet served. Print the missing round first if it should still be made.

- **Customer requests** (minta bill, alat makan, tisu, bersihkan meja, panggil
  pelayan, lainnya): a violet bar on the cashier names the table and what it
  wants. **Lihat** → **Terima** when someone goes, **Selesai** when it is done.
  Switched on or off with **Permintaan pelanggan** in the queue, reached from
  **Meja** → **Atur pesan QR & permintaan pelanggan**.

- **Answering a customer:** **Balas pelanggan** on a waiting order or a request,
  or the message icon on the order card once it is accepted (only for orders that
  came by QR). Tap a quick reply or type, then **Kirim ke pelanggan**. The
  customer sees it on their phone while the page is open or when they open it
  again. Their answer comes back as a customer request starting with "Jawaban:".
  Replying does not accept the order: it still expires after 10 minutes. When
  rejecting, a reason of your own can be typed too.

- **"N pesanan meja terlewat"** (red bar): orders nobody accepted within 10
  minutes. Open the queue, scroll to **Terlewat**, go to the table, enter the
  order at the till if they still want it, then tap **Sudah dicek**.

### Push notifications, once

So the cashier tablets ring while locked. Free: Firebase's no-cost plan and
Expo's push service. Only the owner of the Google and Expo accounts can do 1–3.

1. **Firebase project.** On <https://console.firebase.google.com> → **Create a
   project**, name `Papper`, Google Analytics off. No card is needed. Then
   **Add app** → Android:
   - Android package name: `com.yourname.papper` (exactly; it is the app's real
     id, not a placeholder to fill in);
   - download `google-services.json`, and skip the remaining steps on that page.
2. **Private key.** Gear icon → **Project settings** → **Service accounts** →
   **Generate new private key**. A second `.json` downloads. It can send
   notifications to every tablet: never put it in the project folder, chat or
   GitHub.
3. **Upload both to Expo** (<https://expo.dev> → the `papper` project):
   - **Project settings → Credentials → Android** → `com.yourname.papper` →
     **FCM V1 service account key** → **Add a service account key** → the file
     from step 2;
   - **Environment variables** → add `GOOGLE_SERVICES_JSON`, type **File**, the
     `google-services.json` from step 1, environment **preview**.

   Then delete the private key from the computer's Downloads.
4. **Database.** Back it up, then apply `20261224100000_missed_table_orders.sql`
   and `20261224110000_push_notifications.sql`. Either order with step 5 works.
   Check:

   ```sql
   select jobname, schedule, active from cron.job where jobname like 'papper-%';  -- 2 rows
   select extname from pg_extension where extname in ('pg_net', 'pg_cron');       -- 2 rows
   ```
5. **Build** a new APK (`eas build -p android --profile preview`) and install it
   on every cashier tablet, over the old one.
6. **On each tablet**, signed in as the cashier:
   - answer **Allow** when Android asks about notifications;
   - Android Settings → Apps → Papper → Battery → **Unrestricted**. Some brands
     (Xiaomi, Oppo, Vivo, Realme) also have **Autostart**: turn it on;
   - set the **alarm volume** up (the in-app alarms use the media volume);
   - Profil → **Coba notifikasi**, lock the screen, and wait up to 2 minutes.
     Do it once more with Papper swiped away from the recent apps.

A tablet without Google Play cannot receive pushes; Profil then says **Belum
aktif di tablet ini**, and Papper has to stay open on screen as before.

**Did it ring?**

```sql
select kind, ref_ids, cardinality(device_ids) as devices, sent_at, result
from push_sends order by id desc limit 20;
```

See [troubleshooting.md](troubleshooting.md#a-locked-tablet-does-not-ring).

**To switch pushes off** without a new build:
`select cron.unschedule('papper-push-tick');` and
`truncate push_devices;`. Tablets register again when opened, so also
`revoke execute on function register_push_device(text, text) from authenticated;`

### Rolling out the notification switches (20261229100000)

1. Back up, then apply `20261229100000_notification_switches.sql`. Safe for the
   old app: every tablet starts with everything on, and older builds never call
   the new functions. Check:

   ```sql
   select count(*) from push_devices where check_off or order_off_on is not null or call_off_on is not null;  -- 0
   ```
2. Build a new APK and install it on every cashier and kitchen tablet. The
   website has nothing new for its own roles; publish it with the next change.
3. Kitchen tablet: media volume up, print a ticket, hear the bell once. Tap the
   bell at the top to switch on more.
4. Cashier tablet: Profil → switch **Pesanan meja baru** off, lock the screen,
   send a test order from a table QR: this tablet stays silent, another one
   rings. Unlock and switch it on again: it rings within a few seconds if the
   order is still waiting.

If step 2 comes first, the app works, but a locked tablet rings for everything
and the kitchen's three extra alarms say "Belum tersedia".

### Rolling out the table check alarm (20261226110000)

1. Back up, then apply `20261226110000_table_check_alarm.sql`. Safe for the old
   app: it adds columns and functions nothing calls yet, and an old build never
   gets the new push.
2. Publish the web build, for the superadmin's setting in Alarm dapur.
3. Install the new APK on every cashier tablet. It needs a new build, not an OTA
   update: the locked-tablet sound is copied into the app at build time.
4. **Meja** → **Alarm cek meja**: turn it off for the tables where people always
   stay long.
5. Check: superadmin sets 15 minutes, wait for a test order to ring on an open
   and on a locked tablet, answer it, then set 90 again.

### Rolling out the sauce, syrup and topping switches (20261226100000)

Older apps and pages keep working with the new database, so in this order:

1. Back up, then apply `20261226100000_menu_options.sql`. Everything starts
   available.
2. Publish the website: the customer page learns to show **Habis**.
3. Install a new APK on the cashier tablets: **Ketersediaan** → **Saus, sirup,
   topping**. Before step 1 that section only says "Gagal memuat".

### Rolling out cashier replies and menu photos (20261224140000, 20261224150000)

The older app and customer page keep working with the new database, so in this
order:

1. Back up, then apply both migrations. The second also creates the `menu-photos`
   bucket and its policies.
2. Publish the website: the customer page learns to show replies and uploaded
   photos, and **Foto & deskripsi** appears in the admin website. Until then a
   reply would reach nobody.
3. Install a new APK on the cashier tablets (**Balas pelanggan**) and on admins'
   phones (**Foto & deskripsi**). It adds native modules for picking and
   shrinking pictures, so an update without a new APK is not possible.

A customer page opened before step 2 shows neither until it is reloaded.

### Rolling out customer requests (20261223100000)

Any order is safe, because requests start switched off:

1. Apply `20261223100000_table_calls.sql`. The app on the tablets ignores the
   new table and column.
2. Publish the customer page. No button shows yet.
3. Install the new APK on **every** cashier tablet: an older one shows no
   requests and does not ring for them.
4. On one of them, **Meja** → **Atur pesan QR & permintaan pelanggan** → turn
   **Permintaan pelanggan** on. The button appears on customers' phones when
   they open or return to the page.

### Rolling out the kitchen switch, optional two-step and Ringkasan (20261219100000)

`20261219100000_kitchen_switch.sql` adds `kitchen_settings.kitchen_enabled`
(on) and re-creates `table_bill` and `table_request_status`. Safe for the old
app: it reads named columns of `kitchen_settings`, and nothing changes while
the switch stays on. Apply it with the other pending migrations, then deploy
the web build (the customer page learns "Diterima") and install the new APK.
On the new build:

- two-step is optional: superadmin and owner sign in with the password, and
  can turn it on later (Profil / the owner's sidebar);
- a superadmin lands on **Ringkasan**, the summary of everything;
- Profil → Alarm dapur gains the **Sistem dapur** switch.

The old 1 Oct APK has no switch: on it, a superadmin who turns the kitchen
system off from the new build still sees the monitor and alarms on any tablet
not yet updated.

### Rolling out table areas (20261212120000)

`20261212120000_table_areas.sql`, after the other 20261212 ones. Apply it
before the new build reaches the tablets: the new app reads `table_areas` and
the area from `staff_tables`. It is safe for the old app, which ignores the
new fields, and whose one-label "Tambah" still works (`create_table` keeps its
`p_label`). Existing tables land in **Lainnya**; then set up the areas and
tables as in [Setting up tables](#setting-up-tables), and deploy the web build
so the customer page shows the area. Reprinting the stickers is only needed to
get the area name on them: the QR codes themselves don't change.

### Rolling out table order (20261219110000)

`20261219110000_table_sort_order.sql`, after `20261219100000`. Apply it before
the new build reaches the tablets and the web: it adds `tables.sort_order` and
`move_table_in_area`, and `staff_tables` / `list_tables_with_tokens` return
the order. Existing tables are numbered per area in natural label order (J3-2
before J3-10), which is what the app showed before, so nothing moves until the
superadmin reorders. The old app ignores the new field and keeps sorting by
label. A build without it falls back to the label too, so the order of
applying and deploying doesn't break anything.

On deploy day: apply it before creating the café's tables, then add each
area's runs in walking order (Area Jurang: J1, J2, J3, J4, DS) and the order is
right from the start. Check Area Jurang in Meja & QR, and fix any table with
the arrows, before printing the stickers.

### Rolling out the tablet-test fixes (20261212…)

`20261212100000_orders_realtime.sql` (live updates between tablets),
`20261212100100_kitchen_alarm_settings.sql`,
`20261212100200_qr_menu_hides_membership.sql`,
`20261212100300_qr_closed_table_needs_check.sql`,
`20261212100400_partial_serving.sql`, `20261212100500_table_bill.sql`,
`20261212100600_close_table_when_paid.sql`,
`20261212100700_member_data_consent.sql`,
`20261212100800_two_step_recheck.sql` and
`20261212100900_order_moves_table.sql`, after the 20261211 ones, in that
order. From `100600` on, paying a table's last bill closes the table, and
from `100900` on, moving an order away closes the table it left (the customer
page's "dipindah" notice needs the web build deployed too).
`100700` makes the data-consent box required, so **the old app can no longer
register members** once it is applied (it shows "Permintaan ditolak."); apply
it when the new build goes onto the tablets. `100800` asks superadmin and
owner for the code every 30 days; an older build has no re-check screen, so
once an account's code is over 30 days old that build just shows empty
screens, and signing out and in again (which asks for the code) fixes it. The
others are safe for the old app: it ignores the new columns, table and functions,
the realtime change only makes its existing subscriptions start working, and
the alarm defaults to the 20 minutes it already uses. The new build then adds
the settings screen, the prompts, the "cek dulu" marking, the **+1** serve
button and table-first Order Baru; deploying the web build adds "Pesanan meja
ini" to the customer page.

### Rolling out the security changes (20261211…)

`20261211100000_staff_access_gate.sql` (pending accounts, two-step) and
`20261211100100_table_open_gate.sql` (Buka meja). Both are safe for the old app
until two-step is turned on, so:

1. Apply both migrations, after the 20261209 ones. From that moment every QR
   table is closed until staff open it, which the old app cannot do: apply
   them together with the new build, or not before the day the tablets update.
2. Deploy the web build, then install the new APK on every tablet.
3. Optional: superadmin and owner may turn two-step on (see
   [Two-step verification](#two-step-verification-superadmin-and-owner)).
   Superadmin: only once all of *your* devices run the new build.
4. Check: a cashier tablet works as before; superadmin and owner get in with
   the password (and the code, if they turned it on).

### Looking at the queue

```sql
-- Today's requests, newest first, with who handled them.
select r.id, t.label, r.status, r.customer_name, r.created_at, r.handled_at,
       p.name as handled_by, r.order_id, r.reject_reason
from public.table_requests r
join public.tables t on t.id = r.table_id
left join public.profiles p on p.id = r.handled_by
where r.created_at >= date_trunc('day', now() at time zone 'Asia/Jakarta') at time zone 'Asia/Jakarta'
order by r.created_at desc;

-- How long each dish took today.
select o.daily_number, o.seat, i.print_batch, i.name, i.quantity, i.sent_at, i.served_at,
       round(extract(epoch from (i.served_at - i.sent_at)) / 60) as minutes
from public.order_items i
join public.orders o on o.id = i.order_id
where i.sent_at >= now() - interval '1 day'
  and not i.is_cancelled
order by i.sent_at;

-- Average minutes per dish over the last 30 days (raw material for the
-- future wait-time prediction).
select i.name, count(*) as lines,
       round(avg(extract(epoch from (i.served_at - i.sent_at)) / 60)::numeric, 1) as avg_minutes
from public.order_items i
where i.served_at is not null and i.sent_at >= now() - interval '30 days'
group by i.name
order by avg_minutes desc;
```

## Recovering the database

The schema is in [`../supabase/migrations/`](../supabase/migrations). To rebuild
from scratch: create a project, run the migrations in filename order, then
`data.sql` for the menu and stock seed rows.

`data.sql` is **gitignored** — it holds menu pricing and is not in the
repository. Keep a copy somewhere you control, or the seed is unrecoverable.

Caveats: the baseline has never been replay-verified, and it covers `public`
only. Auth configuration and anything outside that schema must be recreated by
hand. The `menu-photos` bucket comes back with its migration, but the pictures in
it do not: upload them again (HPP → **Foto & deskripsi**). Row data other than the seed is not backed up anywhere in
this repository — use Supabase's own backups for that.
