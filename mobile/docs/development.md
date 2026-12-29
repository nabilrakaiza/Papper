# Development

## Requirements

| Tool | Version used | Notes |
| --- | --- | --- |
| Node | 22.x | |
| npm | 11.x | |
| JDK | 21 | Android builds only |
| Android SDK | platform 36, build-tools 36.0.0, NDK 27.1.12297006, cmake 3.22.1 | local builds only |
| Expo SDK | 54 | pinned with React Native 0.81.5 |

**Expo Go will not work.** The app depends on
`@vardrz/react-native-bluetooth-escpos-printer`, a native module Expo Go does
not bundle. You need a development build or an EAS build.

## Environment

Create `mobile/.env` — it is gitignored and must stay that way:

```sh
EXPO_PUBLIC_SUPABASE_URL=https://<project-ref>.supabase.co
EXPO_PUBLIC_SUPABASE_ANON_KEY=<publishable key>
EXPO_PUBLIC_QR_BASE_URL=https://<web deployment domain>   # where /pesan/ is served
```

`EXPO_PUBLIC_QR_BASE_URL` is what the table QR codes point at. The tablet build
needs it to show and print QR codes; the web build falls back to its own
origin. See [operations.md](operations.md#table-qr-ordering).

`EXPO_PUBLIC_*` variables are inlined into the JS bundle at build time. They end
up inside the shipped app and are not secret — that is by design, and why the
database enforces its own rules. They are still kept out of the repository.

Expo loads `.env` automatically; you will see it echo `env: load .env` on start.

## Running

Metro only, against an already-installed build:

```sh
npx expo start
adb reverse tcp:8081 tcp:8081   # USB devices
```

Full build, install and launch on a connected device:

```sh
export ANDROID_HOME=$HOME/Library/Android/sdk
npx expo run:android
```

Enable USB debugging on the phone first and confirm with `adb devices`.

Debug builds load JS from Metro at runtime, so JS-only changes need no rebuild.
Native dependency changes do.

## Building an installable APK

Local Android builds need several GB of RAM. On a constrained machine, build in
the cloud instead:

```sh
npx eas-cli build --platform android --profile preview
```

`preview` produces an `.apk` (`buildType: apk`, `distribution: internal`) — a
download link and QR code you can install directly. `production` produces an
`.aab`, which is Play Store only and **cannot** be sideloaded.

Two things to know:

**EAS uploads what git would see.** With the eas-cli in use (16.x, no
`requireCommit` in `eas.json`) uncommitted and untracked files are included,
but anything gitignored is left out. Committing first still makes it clear
which code a build came from.

**`google-services.json` is not uploaded** either. It is the EAS file variable
`GOOGLE_SERVICES_JSON`, read by `app.config.js`; a build without it works but
gets no push notifications. If it is set for a build of **Papper Test**, the file
must also list `com.yourname.papper.test`, or Gradle stops with "No matching
client found". See [operations.md](operations.md#push-notifications-once).

**`.env` is not uploaded**, because it is gitignored. The Supabase variables must
exist as EAS environment variables in the `preview` environment, which
`eas.json` points at via `"environment": "preview"`. Check with:

```sh
npx eas-cli env:list preview
```

To set them:

```sh
npx eas-cli env:push preview --path .env
```

If they already exist as *secret*, that push fails — EAS will not downgrade a
secret to plaintext. Secrets still work at build time; either leave them, or
`env:delete` both and push again.

## Test stack and the Papper Test app

For trying changes before they reach the live project, `scripts/test-stack.sh`
runs Supabase in Docker on the Mac with the sample data in `supabase/seed.sql`
and one account per role (`up`, `web`, `reset`, `accounts`, `down`). Its URLs
and test accounts live in `.env.test.local`, which is gitignored.

- **Start it from a checkout under your home folder.** Docker runs inside
  Colima, which shares only `~` with its VM. From `/private/tmp` or another
  disk, the database container's bind-mounted `pgsodium_root.key` arrives as an
  empty directory and Postgres stops with "invalid secret key". `up` and
  `reset` refuse to run elsewhere.
- **`reset`** wipes the test data: `supabase stop --no-backup` (drops the data
  volumes), `supabase start` (replays every migration and `seed.sql`), then the
  test accounts. It doesn't use `supabase db reset`, which CLI 2.111 fails with
  `LegacyDbBootstrapError` ("Could not find the supabase-go binary"). The keys
  stay the same, because the CLI keeps them in `supabase/.temp`, so Papper Test
  doesn't need a rebuild.
- **`accounts`** only (re)creates the test accounts and sets their roles, for
  when the data is fine but an account is missing.

The stack includes Storage, for menu photos (`[storage]` in
`supabase/config.toml`). The first `up` after that change downloads its image.

The cashier and kitchen screens need the Android app, and the normal APK can't
use the test stack: it is built against the live project, and release builds
refuse plain `http`. The `test` profile in `eas.json` builds **Papper Test**
instead:

```sh
npx eas-cli build --platform android --profile test
```

It sets `APP_VARIANT=test`, which `app.config.js` turns into a separate app
(`com.yourname.papper.test`, "Papper Test", a TEST band on the icon) that allows
plain `http`. It installs next to the real Papper. Its Supabase and QR URLs are
in the profile's `env` and point at the Mac's Wi-Fi address, so rebuild it if
that address changes (`test-stack.sh up` warns when it does). The key there is
the local stack's demo key, not a live one.

The Supabase settings go in as `EXPO_PUBLIC_TEST_SUPABASE_URL` and
`EXPO_PUBLIC_TEST_SUPABASE_ANON_KEY`, which `lib/supabase.ts` prefers when set.
They can't reuse the usual names: every EAS environment (development, preview,
production) holds the live project's values as secrets, every build gets one of
those environments, and EAS doesn't document whether the profile's `env` or the
secret wins.

The profile also sets `EXPO_PUBLIC_FAKE_PRINTER=1`, so Papper Test needs no
printer: the printer picker offers one pretend printer ("Printer pura-pura
(uji)") and every print succeeds at once, with the would-be ticket written to
the log (`adb logcat`). This matters because a kitchen ticket only counts as
sent once it prints; without a printer nothing would reach the kitchen screen.
Real builds don't set it.

## Scripts

| Command | Purpose |
| --- | --- |
| `npm start` | Metro |
| `npm run android` | `expo run:android` |
| `npm run web` | web target |
| `npm run lint` | `expo lint` |
| `npx tsc --noEmit` | typecheck |
| `npm run build:web` | `expo export -p web`, then writes `dist/pesan/config.js` for the QR ordering page |
| `npm run build:sounds` | regenerates the alarm WAVs in `assets/sounds/` |

There is no app test suite. The member rules have SQL tests; see below.

## Testing migrations locally

The migrations replay onto plain Postgres (17 is what has been used) once the
Supabase pieces they expect exist. `supabase/tests/stubs.sql` creates them: the
`anon`/`authenticated`/`service_role` roles, an `extensions` schema with
`pgcrypto` and `uuid-ossp`, and a stub `auth` schema whose `auth.uid()` reads
the `request.jwt.claim.sub` setting, `auth.jwt()` reads `request.jwt.claims`
(where the session's `aal` lives), and `auth.mfa_factors` holds enrolled
two-step factors.

```sh
initdb -D /tmp/papper-pg -U postgres -A trust --locale=C -E UTF8
pg_ctl -D /tmp/papper-pg -o "-p 55432 -c listen_addresses=127.0.0.1" start
export PGHOST=127.0.0.1 PGPORT=55432 PGUSER=postgres
psql -v ON_ERROR_STOP=1 -f supabase/tests/stubs.sql
for f in supabase/migrations/*.sql; do
  psql -q -v ON_ERROR_STOP=1 --single-transaction -f "$f" || break
done
psql -v ON_ERROR_STOP=1 -f supabase/tests/fixtures.sql
psql -v ON_ERROR_STOP=1 -f supabase/tests/members_test.sql
psql -v ON_ERROR_STOP=1 -f supabase/tests/security_test.sql
psql -v ON_ERROR_STOP=1 -f supabase/tests/push_test.sql
psql -v ON_ERROR_STOP=1 -f supabase/tests/replies_test.sql
psql -v ON_ERROR_STOP=1 -f supabase/tests/menu_details_test.sql
psql -v ON_ERROR_STOP=1 -f supabase/tests/menu_options_test.sql
psql -v ON_ERROR_STOP=1 -f supabase/tests/table_check_test.sql
psql -v ON_ERROR_STOP=1 -f supabase/tests/notification_switches_test.sql
```

The last eight must end with the notices `all member tests passed`, `all
security tests passed` (pending accounts, two-step, Buka meja), `all push
tests passed`, `all reply tests passed`, `all menu detail tests passed`, `all menu option
tests passed`, `all table check tests passed` and `all notification switch tests
passed`; every
check raises on failure. The stubs also stand in for `pg_net` and `pg_cron`
(pushes are recorded in `net.http_request_queue`, never sent) and for the parts
of the `storage` schema the photo policies need. The warnings in the push test are its "push broken" case. The test leaves its menus and members behind, so run it
on a fresh database each time, and **never against the hosted project**.

On macOS, if `postgres` refuses to start with a message about being
multithreaded, export `LC_ALL=en_US.UTF-8` first.

## Dependency hygiene

**Do not run `npm audit fix --force` on this project.** It performs breaking
major upgrades and has already pushed Expo from SDK 54 to 57 while leaving
`react-native` pinned at 0.81.5 — an incoherent tree that no lockfile can
satisfy, which fails EAS's `npm ci`.

Use Expo's resolver instead, which only moves packages to versions compatible
with the installed SDK:

```sh
npx expo install --check
```

After changing dependencies, verify the lockfile is in sync the same way EAS
does, before committing:

```sh
npm ci --include=dev --dry-run
```

## Code conventions

- TypeScript throughout; domain types in `types/`
- NativeWind (Tailwind classes on React Native components)
- Path alias `@/` → project root
- User-facing strings are Indonesian; code and comments are English
- No em dash (—) in any text the app or the customer page shows: use a period, comma or colon in a sentence, and `-` for an empty value. Ranges keep the en dash (`Senin – Jumat`)
- Money is integer Rupiah everywhere — no floats, no minor units
- Shared numbers live in `lib/constants.ts` (`DEFAULT_TAX_PCT`, `ADDITIONAL_COGS_PERCENT`) along with `orderTotal()`
