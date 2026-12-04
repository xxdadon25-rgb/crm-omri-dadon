#!/usr/bin/env bash
# Offline validation of a QuickStock pg_dump archive. Never restores or prints customer data.
set -euo pipefail
umask 077
DUMP="${1:?Usage: verify_database_dump.sh /path/to/backup.dump}"
PG_BIN="${PG_BIN:-/Applications/Postgres.app/Contents/Versions/17/bin}"
RESTORE="$PG_BIN/pg_restore"
[[ -f "$DUMP" ]] || { echo 'ERROR: backup file not found' >&2; exit 1; }
[[ -x "$RESTORE" ]] || { echo 'ERROR: pg_restore 17 not found' >&2; exit 1; }
list="$(mktemp)"; trap 'rm -f "$list"' EXIT
"$RESTORE" --list "$DUMP" > "$list"
awk '
$0 ~ / TABLE DATA public / {public++}
$0 ~ / TABLE DATA auth / {auth++}
$0 ~ / TABLE DATA storage / {storage++}
END {
 printf "Tables with data entries: public=%d auth=%d storage=%d\n",public,auth,storage
 if (public < 58 || auth < 27 || storage < 10) exit 2
}' "$list" || { echo 'ERROR: missing tables vs 2026-12-04 baseline' >&2; exit 1; }
# Stream SQL directly to awk: no customer rows written to disk or printed.
"$RESTORE" --data-only --file=- "$DUMP" | awk '
/^COPY (public|auth|storage)\./ {
 table=$2; gsub(/"/,"",table)
 in_copy=1; count[table]+=0; next
}
in_copy && $0=="\\." {in_copy=0; next}
in_copy {count[table]++}
END {
 printf "Row presence: customers=%d orders=%d invoices=%d auth.users=%d\n",count["public.customers"],count["public.orders"],count["public.invoices"],count["auth.users"]
 if (count["public.customers"] == 0 || count["public.orders"] == 0 || count["public.invoices"] == 0) exit 2
}' || { echo 'ERROR: expected CRM data missing or payload extraction failed' >&2; exit 1; }
echo 'PASS: archive catalog and essential row presence checked (not a full restore test)'
