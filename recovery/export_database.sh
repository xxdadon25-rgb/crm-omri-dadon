#!/usr/bin/env bash
# One-time, read-only PostgreSQL database export for QuickStock.
# PostgreSQL 17 client required. No Docker required. Never writes to Supabase.
# DO NOT commit produced output or database credentials to GitHub.
set -euo pipefail
umask 077
: "${PGHOST:?Set PostgreSQL host}"
: "${PGPORT:?Set PostgreSQL port}"
: "${PGUSER:?Set PostgreSQL user}"
: "${PGDATABASE:?Set PostgreSQL database}"
: "${PGPASSWORD:?Set temporary PostgreSQL token/password in secret environment only}"
: "${BACKUP_DESTINATION:?Set private local destination directory}"
command -v pg_dump >/dev/null || { echo "pg_dump (PostgreSQL 17) is required" >&2; exit 1; }
PGSSLMODE=require
export PGSSLMODE
version="$(pg_dump --version)"
[[ "$version" == *" 17."* ]] || { echo "PostgreSQL 17 pg_dump required; got: $version" >&2; exit 1; }
mkdir -p "$BACKUP_DESTINATION"
chmod 700 "$BACKUP_DESTINATION"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
work="$(mktemp -d "$BACKUP_DESTINATION/.quickstock-$stamp-XXXXXXXX")"
trap 'rm -rf "$work"' EXIT
# Use one consistent MVCC snapshot per pg_dump. Schema and data in one archive.
# PostgreSQL backup contains personal and financial records: file stays private.
pg_dump --format=custom --compress=6 \
  --no-owner --no-privileges --schema=public --schema=auth --schema=storage \
  --file="$work/database.dump"
pg_restore --list "$work/database.dump" > "$work/archive.contents"
test -s "$work/database.dump"
test -s "$work/archive.contents"
sha256sum "$work/database.dump" > "$work/database.dump.sha256"
mv "$work/database.dump" "$BACKUP_DESTINATION/quickstock-$stamp.dump"
mv "$work/database.dump.sha256" "$BACKUP_DESTINATION/quickstock-$stamp.dump.sha256"
printf 'Verified archive created locally at %s\n' "$BACKUP_DESTINATION/quickstock-$stamp.dump"
printf 'This is NOT a full disaster recovery until a restore is successfully tested.\n'
