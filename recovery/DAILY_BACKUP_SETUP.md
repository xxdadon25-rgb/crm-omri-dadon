# QuickStock daily independent PostgreSQL backup — activation checklist

**Status:** Prepared on an isolated PR. NOT deployed, NOT running. Source database is never modified.

## Safeguards
- Repository is **public**. Never commit raw .dump files, customer data, credentials or tokens.
- A GitHub-hosted runner (not the user's Mac) performs PostgreSQL 17.7 custom dump under `supabase_read_only_user`.
- `pg_restore` must verify required public/auth/storage table entries and that core business tables have rows.
- The database archive goes **directly into the existing private Vercel Blob store** via a protected GitHub Actions secret. It is not uploaded as a GitHub Actions artifact.
- Upload is verified by private download and SHA256 checksum. Halt if the store would exceed 750 MiB or a single archive exceeds 32 MiB. No automatic pruning or customer data mutation.
- Workflow configured for daily 04:45 UTC; schedule only executes after being merged into the repo's default branch.
- `recovery/upload_database_blob.mjs` uses the pinned `@vercel/blob` dependency in package-lock.json.
- Private Blob objects have **not** undergone a full database restore test; arrange one in a genuinely isolated target.
- Vercel Storage copy automation is separate (`/api/backup-storage`) and remains gated behind `ENABLE_STORAGE_BACKUP=false`.

## Required Supabase dashboard action
1. Under Database Settings > Database Token Access > Members, renew the member grant allowing the account to assume **only** `supabase_read_only_user`; not `postgres`. Use the longest acceptable expiry (Supabase rules currently allow up to 90 days). Arrange renewal before expiration. The 1-hour test rule is insufficient.
2. Generate a separate project-scoped PAT with only **Database JIT: Read only**, expiry no later than the member rule; it must be rotated before expiry.
3. Do not post the PAT in a public chat, GitHub issue, repository file, screenshot or command output.

## Required GitHub Actions settings
Repository > Settings > Secrets and variables > Actions.

**Secrets** (values kept hidden):
- `SUPABASE_BACKUP_PAT`: valid project-scoped read-only JIT personal access token
- `BLOB_READ_WRITE_TOKEN`: read/write token for the EXISTING PRIVATE Vercel Blob store `quickstock-disaster-recovery` (store ID `store_DzuoPXroXBCz3QBL`); do not create a new store

**Variables**:
- `SUPABASE_BACKUP_PGHOST`: the exact IPv4-capable shared Supavisor pooler hostname shown under the project's Connect > Session Pooler (no scheme/port). GitHub-hosted runners may not reach the direct IPv6 database hostname.
- `SUPABASE_BACKUP_PGUSER`: `supabase_read_only_user.nzmpxacaovhtmyvhtjtb`
- `SUPABASE_BACKUP_PGOPTIONS`: `-c jit=on`

The workflow enforces PostgreSQL 5432, db `postgres`, role `supabase_read_only_user` and `sslmode=verify-full`. Verify the provider's SSL certificate trust on the runner. If session pooler cannot access role or dump schemas, stop; do not switch to `postgres` admin user.

## Activation / verification
1. Check isolated PR CI (policy tests, syntax checks) and review the app diff; do not accidentally change production app behavior.
2. Ensure rule and GitHub secrets/variables are present; then merge the PR.
3. Manually invoke "QuickStock independent daily database backup" from GitHub Actions **once**, inspect the logs for PASS and the exact private Blob object with sha256 readback. If it fails, fix before trusting the schedule.
4. Separately validate Storage cron with source 954-file manifest and a new daily manifest. Retain a dated set of both Storage and database backups.
5. Perform an isolated restore (database + Storage binaries + application config/Edge Functions). Do not restore over production.
6. Rotate PAT and renew the 90-day membership access before expiry; until then, daily schedule is only as reliable as its expiring grant.

The existing Supabase Pro physical daily backups are an independent safety net from this new pipeline, but they alone do not include Storage file contents.
