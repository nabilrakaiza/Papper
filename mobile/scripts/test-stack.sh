#!/bin/bash
# The local test stack: Supabase in Docker on this Mac, with sample data, and
# the web build (owner/superadmin screens + the /pesan customer page) pointed
# at it. Phones and tablets on the same Wi-Fi can reach both.
#
#   scripts/test-stack.sh up      start Docker and Supabase (data is kept between runs)
#   scripts/test-stack.sh web     build the web app against the stack and serve it on :8090
#   scripts/test-stack.sh reset   wipe the test database: migrations + seed + test accounts again
#   scripts/test-stack.sh accounts  (re)create the test accounts and their roles only
#   scripts/test-stack.sh down    stop Supabase and Docker
#
# Settings and the test accounts are in .env.test.local (not committed).
# Never point this at the live project: it only ever talks to 127.0.0.1/LAN.
#
# Run it from a checkout under your home folder. Colima only shares ~ with its
# VM, so from anywhere else (/private/tmp, another disk) the database
# container's bind-mounted pgsodium_root.key turns up as an empty directory
# and Postgres dies with "invalid secret key".
set -euo pipefail
cd "$(dirname "$0")/.."

SUPABASE=${SUPABASE:-$HOME/.local/bin/supabase}
ENV_FILE=.env.test.local
WEB_PORT=8090

[ -f "$ENV_FILE" ] || { echo "Missing $ENV_FILE"; exit 1; }
set -a; . "./$ENV_FILE"; set +a
PASSWORD=$(sed -n 's/^#   password: //p' "$ENV_FILE")

check_ip() {
  local ip; ip=$(ipconfig getifaddr en0 || true)
  case "$EXPO_PUBLIC_SUPABASE_URL" in
    *"//$ip:"*) echo "Stack address: http://$ip:54321 (web: http://$ip:$WEB_PORT)";;
    *) echo "WARNING: this Mac is now at $ip, but $ENV_FILE says $EXPO_PUBLIC_SUPABASE_URL."
       echo "         Update both URLs in $ENV_FILE, then run 'web' again.";;
  esac
}

create_accounts() {
  local key; key=$("$SUPABASE" status -o json 2>/dev/null | python3 -c 'import sys,json;print(json.load(sys.stdin)["SERVICE_ROLE_KEY"])')
  for u in superadmin owner admin kasir dapur baru; do
    curl -s -o /dev/null -X POST http://127.0.0.1:54321/auth/v1/admin/users \
      -H "apikey: $key" -H "Authorization: Bearer $key" -H 'Content-Type: application/json' \
      --data "{\"email\":\"$u@papper.test\",\"password\":\"$PASSWORD\",\"email_confirm\":true}"
  done
  # Roles live in seed.sql; re-running it only updates them for existing rows
  # if the data is already there, so apply just the role block.
  psql_local -q -c "$(sed -n '/^update public.profiles p/,/^where p.id = u.id;/p' supabase/seed.sql)"
}

# See the header: Colima can't see files outside ~.
require_home() {
  case "$PWD/" in
    "$HOME"/*) ;;
    *) echo "This checkout is at $PWD, outside $HOME."
       echo "Colima only shares your home folder with Docker, so the database would not start."
       echo "Use a checkout under $HOME."
       exit 1;;
  esac
}

psql_local() {
  local bin; bin=$(command -v psql || echo /opt/homebrew/opt/postgresql@14/bin/psql)
  "$bin" "postgresql://postgres:postgres@127.0.0.1:54322/postgres" "$@"
}

case "${1:-}" in
  up)
    require_home
    colima status >/dev/null 2>&1 || colima start --memory 4 --cpu 4
    "$SUPABASE" start
    check_ip
    echo "Studio (browse the data): http://127.0.0.1:54323"
    ;;
  web)
    check_ip
    npx expo export -p web --output-dir dist-test
    node scripts/writePesanConfig.js dist-test
    echo "Serving on http://0.0.0.0:$WEB_PORT  (Ctrl+C to stop)"
    # A static server with a fallback to index.html, which the single-page
    # web build needs for /login, /ringkasan and so on.
    python3 - "$WEB_PORT" <<'PY'
import http.server, os, sys
root = os.path.abspath("dist-test")
class H(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **k): super().__init__(*a, directory=root, **k)
    def send_head(self):
        path = self.translate_path(self.path)
        if not os.path.exists(path):
            self.path = "/index.html"
        return super().send_head()
http.server.ThreadingHTTPServer(("0.0.0.0", int(sys.argv[1])), H).serve_forever()
PY
    ;;
  reset)
    # Not `supabase db reset`: CLI 2.111 fails it with LegacyDbBootstrapError
    # ("Could not find the supabase-go binary"). Dropping the data volumes and
    # starting again replays every migration and seed.sql the same way. The
    # keys survive (the CLI keeps them in supabase/.temp), so the Papper Test
    # APK's built-in key still works.
    require_home
    colima status >/dev/null 2>&1 || colima start --memory 4 --cpu 4
    "$SUPABASE" stop --no-backup
    "$SUPABASE" start
    create_accounts
    check_ip
    echo "Test database reset: migrations, seed data and test accounts."
    ;;
  accounts)
    create_accounts
    echo "Test accounts created (existing ones kept) and their roles set."
    ;;
  down)
    "$SUPABASE" stop
    colima stop
    ;;
  *)
    sed -n '2,18p' "$0"; exit 1;;
esac
