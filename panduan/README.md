# Panduan pengguna

User guides for each role, in Bahasa Indonesia, built to PDF.

| Guide | Source | Output |
| --- | --- | --- |
| Kasir | `sumber/kasir.html` | `pdf/Panduan-Kasir.pdf` |
| Admin | `sumber/admin.html` | `pdf/Panduan-Admin.pdf` |
| Superadmin | `sumber/admin.html` + `sumber/superadmin.html` | `pdf/Panduan-Superadmin.pdf` |
| Owner | `sumber/owner.html` | `pdf/Panduan-Owner.pdf` |
| Dapur | `sumber/dapur.html` | `pdf/Panduan-Dapur.pdf` |
| Pelanggan | `sumber/pelanggan.html` | `pdf/Panduan-Pelanggan.pdf` |

```sh
python3 build.py          # every guide
python3 build.py kasir    # one guide
```

Needs Python 3.10+ and Google Chrome, which prints the PDFs headless.

## Writing

- A chapter is an `<h2>`. Chapters are numbered and the contents page is built
  automatically, so cross-references ("lihat bab 10") must follow the final
  numbering of each guide.
- `<pengantar>…</pengantar>` holds the notes shown on the contents page.
- `<span class="t">Simpan</span>` marks an on-screen button or label.
  `ol.langkah` is a numbered step list; `div.catatan` and `div.awas` are a note
  and a warning.
- The superadmin guide is the admin source with `sumber/superadmin.html` spliced
  in at `<sisipan/>`. Wrap text that applies to only one of the two in
  `<hanya peran="admin">` or `<hanya peran="superadmin">`.

## Photos

`<foto id="K-03">Caption</foto>` is filled from `foto/K-03.png` (or `.jpg`). Add
`lebar="lebar"` for a wide desktop screenshot. A missing photo renders as a
labelled empty box, so the guides can be built before every screenshot exists.
Each build rewrites `foto/DAFTAR-FOTO.txt`, the checklist of every photo and
whether its file is in.

### Retaking the screenshots

The photos are real screens from the app's web build, filled with made-up data:

```sh
PYTHONPATH=<dir with websocket-client> tangkapan/ambil.sh          # every photo
PYTHONPATH=<dir with websocket-client> tangkapan/ambil.sh K-02 A-03  # some
```

`ambil.sh` never touches the real database. For the length of the run it swaps
`mobile/lib/supabase.ts` for `tangkapan/supabase.mock.ts`, an in-memory database
of invented orders, stock and purchases with the clock pinned to Saturday
3 Oct 2026, 14:32 WIB. It also lets every role into the web build so the cashier
screens can be captured. Both files are restored from git when the script exits,
and it refuses to start if either has uncommitted changes.

`tangkapan/ambil.py` holds one scene per photo (which account, what to tap);
`tangkapan/cdp.py` drives headless Chrome. K-06, the kitchen ticket, comes from
`npm run preview:receipt` rather than the screen. Needs Chrome, Python 3.10+ with
`websocket-client` and Pillow, and the app's npm dependencies.

### Photos taken on the local test stack

The mock database predates tables, members, promos, bahan non-stok, the
kitchen monitor and two-step verification, so `ambil.py` has no scenes for
them. These were taken instead from the web build against the local Supabase
stack (`mobile/scripts/test-stack.sh`, see `mobile/docs/development.md`), with
invented orders, members and promos:

- K-02, K-04, K-07, K-09 (retaken) and K-17 to K-29: cashier screens at tablet
  width (600 px). The cashier and kitchen screens were rendered through a
  temporary route under `app/(admin)`, since the web build lets only admin and
  owner accounts in; the route was deleted afterwards.
- A-02, A-07 (retaken) and A-10 to A-14, S-08 to S-17: phone width (412 px).
- S-18, S-19 (Meja & QR: table order, the Ganti QR question): phone width
  (412 px), from the web build against a scratch copy of `supabase.mock.ts`
  with the café's 48 tables added (the local stack was out of action), so the
  QR links in them point at localhost.
- O-08, O-09: desktop width. D-01, D-02: tablet landscape. P-01 to P-06: the
  customer page `/pesan/` at phone width.

### Photos taken with an extended mock (December 2026)

The local stack was down (disk full) when the kitchen switch, the optional
two-step setup and the superadmin's Ringkasan were built, so these came from
the web build with a scratch copy of `supabase.mock.ts` extended with
`kitchen_settings`, `staff_tables`, `table_requests`, `non_stock_usage_check`,
`member_promo_log` and an `auth.mfa` stub (the copy is not kept here). The
clock is the mock's, Saturday 3 Oct 2026:

- S-16 (retaken: the setup screen now says "Tidak wajib" and has Nanti saja),
  S-21, S-22: phone width (412 px). S-20: Ringkasan at tablet landscape.
- D-03: the kitchen monitor with the kitchen system off, tablet landscape.
  K-30: the cashier's Pesanan with it off, at 600 px. Both through a temporary
  route under `app/(admin)`, deleted afterwards.
- P-07: the customer page with every line "Diterima", served by a small local
  stand-in for the three RPCs, giving the answers the migration's SQL tests
  check.

Running `ambil.sh` for K-02, K-04, K-07, K-09, A-02 or A-07 would replace them
with the older mock screens, without the newer buttons. Retake those on the
local stack instead.

### Photos retaken 23 December 2026

P-01, P-02, P-05, P-06 (the current customer page) and the new P-08, P-09 and
K-31 (customer requests), and P-10 (choosing what is in a package), come from the web build against the local test stack,
with invented orders: the customer page at 412 px, the cashier's queue through a
temporary route under `app/(admin)`, deleted afterwards.

### Photos retaken 24 December 2026

K-27, K-29, A-11, A-12, S-12, S-15, O-08 and the new K-32 (the promo question)
show the free membership and its voucher. They come from the web build against
the local test stack with invented members and orders: K at 600 px through a
temporary route under `app/(admin)`, deleted afterwards, A and S at 412 px, O-08
at desktop width.

K-19, K-20 and K-31 (retaken) and the new K-33, P-11, A-15 and A-16 show the
cashier's replies and the photo and description screen, taken the same way: K at
600 px, P and A at 412 px. For the A photos the sample menus were renamed for a
moment, so that names, photos and texts belong together.

S-14 is the older photo, cropped to leave out the old member settings.

### Photos retaken 26 December 2026

P-01 to P-03, P-05, P-06, P-08 to P-10, K-03, K-05, K-08, K-12 to K-16, A-04,
A-05, S-01 to S-03, S-06 and S-11 were behind the app. They were retaken, and
K-34 (sauces, syrups and toppings) and P-12 (choosing a steak's doneness and
sauce) added, from the web build against the local test stack, at 412 px. The
stack held the menu from `mobile/data.sql`, with the ids the customer page's
photos and choices expect, and invented orders. The cashier screens came from a
scratch copy of the app with the cashier folder also placed under `app/(admin)`.
The `ambil.py` scenes for these photos still use the older mock screens.

Later the same day, for the table check alarm and the superadmin's order minutes:
K-22, S-11 and S-22 (retaken) and the new K-35 to K-37 and S-23, from the web
build in development mode against the local test stack, at 412 px, with invented
orders. The K photos went through a temporary route under `app/(admin)`, deleted
afterwards.

O-01 to O-07 (retaken for the Member menu) come from their `ambil.py` scenes, with an
`auth.mfa` stub added to a scratch copy of the mock.

### Photos taken 29 December 2026

For the alarm switches: D-01 to D-03 (retaken, the monitor now has a bell button) and
the new D-04, D-05 and K-38 to K-40, from the web build in development mode against
the local test stack, with invented orders. D at tablet landscape, K at 412 px, both
through a temporary route in a scratch copy of the app. In that copy Profil was shown
as a cashier's with notifications on, which the web build cannot do itself.
