#!/usr/bin/env bash
# Builds the isolated local QuickStock test environment. Free, offline after the
# first image pull, and incapable of reaching production.
#
#   bash devtools/local-test/setup.sh
#
# Needs: Docker running, and node. The supabase CLI is fetched through npx.
#
# WHAT IT DOES
#   1. starts the local Supabase stack (PostgreSQL, Auth/GoTrue, PostgREST,
#      Storage) on 127.0.0.1
#   2. creates two confirmed Auth users: a manager and an agent. BEFORE the
#      schema, because the staged agent migrations need the manager identity to
#      already exist — see step 4.
#   3. builds the schema: supabase/schema.sql, then the test-only supplement,
#      then every migration in dependency order
#   4. applies the 27 staged sales-agent migrations in the order the CI
#      workflow uses, seeding the owner-manager identity before stage 26
#   5. seeds fictional data owned by the manager
#   6. registers, activates and assigns customers to the agent THROUGH THE REAL
#      RPCs
#   7. writes devtools/local-test/.env.local with the LOCAL url, anon key and
#      the agent feature flag
#
# Re-running it is safe: the schema steps are IF NOT EXISTS, the seed is
# ON CONFLICT DO NOTHING, and the users are reused if they already exist.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
cd "$REPO"

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }
die() { printf '\n\033[31m%s\033[0m\n' "$*" >&2; exit 1; }

# ---------------------------------------------------------------------------
# 0. PRODUCTION MUST BE UNREACHABLE FROM HERE
# ---------------------------------------------------------------------------
# The repo root .env.local holds the production project. This script never
# reads it and never writes it; the only thing that could point the test server
# at production is a hand-edited devtools/local-test/.env.local, so that file is
# rewritten from scratch below and checked before the server starts.
PROD_REF="nzmpxacaovhtmyvhtjtb"

command -v docker >/dev/null 2>&1 || die "docker is not installed. Install Docker Desktop, start it, and run this again."
docker info >/dev/null 2>&1 || die "Docker is installed but not running. Start Docker Desktop and run this again."
command -v node >/dev/null 2>&1 || die "node is not installed."

say "1/7  local Supabase stack"
# init writes supabase/config.toml if it is not there yet. It is local-only
# configuration; nothing reads it but the CLI.
[ -f supabase/config.toml ] || npx --yes supabase@3.4.0 init --force >/dev/null
# NEVER link, never db push: this script only ever talks to 127.0.0.1.
npx --yes supabase@3.4.0 start

STATUS="$(npx --yes supabase@3.4.0 status -o env)"
eval "$STATUS"
API_URL="${API_URL:-http://127.0.0.1:54321}"
[ -n "${ANON_KEY:-}" ]    || die "could not read the local anon key from supabase status"
[ -n "${SERVICE_ROLE_KEY:-}" ] || die "could not read the local service_role key"
case "$API_URL" in
  http://127.0.0.1:*|http://localhost:*) ;;
  *) die "refusing to continue: the stack reported a non-local API url ($API_URL)" ;;
esac

DB="$(docker ps --filter 'name=supabase_db_' --format '{{.Names}}' | head -1)"
[ -n "$DB" ] || die "the local database container is not running"
psql_f() { docker exec -i "$DB" psql -U postgres -d postgres -v ON_ERROR_STOP=1 "$@"; }

say "2/7  test accounts"
MANAGER_EMAIL="manager@quickstock.local"
AGENT_EMAIL="agent@quickstock.local"
MANAGER_PW="LocalManager!2026"
AGENT_PW="LocalAgent!2026"

mkuser() { # email password role -> prints the uuid
  node - "$API_URL" "$SERVICE_ROLE_KEY" "$1" "$2" "$3" <<'JS'
const [url, key, email, password, role] = process.argv.slice(2);
const h = { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
const find = async () => {
  const r = await fetch(`${url}/auth/v1/admin/users?per_page=200`, { headers: h });
  const j = await r.json();
  return (j.users || []).find(u => u.email === email);
};
let u = await find();
if (!u) {
  const r = await fetch(`${url}/auth/v1/admin/users`, {
    method: "POST", headers: h,
    body: JSON.stringify({ email, password, email_confirm: true,
                           user_metadata: { role, full_name: email.split("@")[0] } }),
  });
  if (!r.ok) { console.error(await r.text()); process.exit(1); }
  u = await r.json();
}
process.stdout.write(u.id);
JS
}
MANAGER_ID="$(mkuser "$MANAGER_EMAIL" "$MANAGER_PW" admin)"
AGENT_ID="$(mkuser "$AGENT_EMAIL" "$AGENT_PW" user)"
printf '  manager %s  %s\n  agent   %s  %s\n' "$MANAGER_EMAIL" "$MANAGER_ID" "$AGENT_EMAIL" "$AGENT_ID"

say "3/7  schema"
# ORDER MATTERS. Five migrations have no timestamp prefix — they are the oldest
# files in the directory — and 20261020190000 depends on the RPC that
# add_save_order_with_inventory_rpc.sql creates. A plain filename sort, which is
# what `supabase db reset` uses, runs them LAST and breaks. They are applied
# first here, which is why this script applies the schema itself rather than
# letting the CLI do it.
psql_f -f - < supabase/schema.sql
psql_f -f - < "$HERE/supplement.sql"
for f in $(ls supabase/migrations | grep -v '^[0-9]\{14\}_' | sort) \
         $(ls supabase/migrations | grep    '^[0-9]\{14\}_' | sort); do
  printf '  %s\n' "$f"
  psql_f -f - < "supabase/migrations/$f"
done

say "4/7  staged sales-agent migrations"
# ORDER FROM THE WORKFLOW, NOT INVENTED HERE.
# .github/workflows/agent-foundation-tests.yml lists these files in dependency
# order, which is NOT their numeric order: 23 and 24 run before 04, 19 before
# 07, 14 before 08. Reading the order out of the workflow means the local
# environment cannot drift from what CI proved.
#
# macOS ships bash 3.2, which has no mapfile and no readarray, so this stays on
# plain word-splitting over newline-free filenames.
AGENT_ORDER="$(grep -oE '"supabase/agent-foundation/[^"]+\.sql"' \
  .github/workflows/agent-foundation-tests.yml | tr -d '"' | sed 's#.*/##' | awk '!seen[$0]++')"
AGENT_REST="$(ls supabase/agent-foundation/*_NOT_APPLIED.sql | sed 's#.*/##' | sort |
  while read -r f; do
    printf '%s\n' "$AGENT_ORDER" | grep -qxF "$f" || printf '%s\n' "$f"
  done)"

APPLIED=0
for f in $AGENT_ORDER $AGENT_REST; do
  [ -f "supabase/agent-foundation/$f" ] || continue
  # THE OWNER-MANAGER GATE. Stage 26 takes the legacy number counters away from
  # anon and gives them to managers only, and refuses to run while any settings
  # owner has no manager row — otherwise it would lock the owner out of creating
  # a quote. The identity is seeded here, after stage 01 created the table.
  case "$f" in
    26_*) printf '  %s\n' "agent-owner-seed.sql"
          psql_f -v manager="$MANAGER_ID" -f - < "$HERE/agent-owner-seed.sql" >/dev/null ;;
  esac
  printf '  %s\n' "$f"
  psql_f -f - < "supabase/agent-foundation/$f" >/dev/null
  APPLIED=$((APPLIED+1))
done
STAGED_TOTAL="$(ls supabase/agent-foundation/*_NOT_APPLIED.sql | wc -l | tr -d ' ')"
[ "$APPLIED" = "$STAGED_TOTAL" ] || die "applied $APPLIED of $STAGED_TOTAL staged agent migrations"
printf '  %s of %s staged migrations applied\n' "$APPLIED" "$STAGED_TOTAL"

say "5/7  fictional data"
psql_f -v manager="$MANAGER_ID" -v agent="$AGENT_ID" -f - < "$HERE/seed.sql"

say "6/7  agent roles and customer assignments"
# Through sales_agent_register_disabled / _activate / _set_customer_assignment,
# so the manager check, the "a manager cannot be an agent" check and the
# disabled-on-registration rule all actually run.
psql_f -v manager="$MANAGER_ID" -v agent="$AGENT_ID" -f - < "$HERE/agent-provision.sql"

say "7/7  local credentials for the test server"
cat > "$HERE/.env.local" <<ENV
# WRITTEN BY setup.sh. LOCAL STACK ONLY — never a deployed project.
# vite.localtest.config.js sets envDir to this folder, so this is the only
# place the test server reads credentials from.
VITE_SUPABASE_URL=$API_URL
VITE_SUPABASE_ANON_KEY=$ANON_KEY
# The sales-agent UI. agentFeatureFlags.js reads this, and it is NOT an access
# boundary: every agent route and mutation is still authorised server-side.
# Set ONLY here — never in the repo root .env.local, never in Vercel.
VITE_ENABLE_SALES_AGENTS=true
ENV
grep -q "$PROD_REF" "$HERE/.env.local" && die "refusing to continue: the production project ref ended up in the test env file"
printf '  %s\n' "$HERE/.env.local"

say "    credentials file"
cat > "$HERE/credentials.txt" <<CRED
Local QuickStock test environment — fictional accounts, localhost only.

  app            http://127.0.0.1:5180
  Supabase API   $API_URL
  Supabase studio http://127.0.0.1:54323

  manager   $MANAGER_EMAIL / $MANAGER_PW
            user_metadata.role = admin, and a sales_agent_managers row
  agent     $AGENT_EMAIL / $AGENT_PW
            an ACTIVE sales_agent_profiles row, 8% commission,
            assigned to מכולת הדקל and קיוסק גלי, NOT to אולמי שדות

The agent owns no CRM rows of its own — every table is scoped by user_id and
the manager owns the data. What the agent may see comes from the staged agent
RLS, not from ownership. See README.md.
CRED
printf '  %s\n' "$HERE/credentials.txt"

say "ready"
cat <<DONE
Start the app:

  npx vite --config devtools/local-test/vite.localtest.config.js

  http://127.0.0.1:5180

Stop the stack when you are done (frees the containers, keeps the data):

  npx supabase@3.4.0 stop
DONE
