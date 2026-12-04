# QuickStock disaster-recovery preparation (NOT activated)

## Verified 2026-12-03
- Production Supabase project: `nzmpxacaovhtmyvhtjtb` (Pro).
- Supabase daily database backups exist in the dashboard; retain last 7 days. They **do not** contain Storage object bytes; deleting the Supabase project also removes its own database backups.
- Six Storage buckets, 954 objects, 336,621,673 bytes (~321 MiB) at inspection.
- Production UI: Vercel project `crm-omri-dadon`, domains `adstock.co.il` and `www.adstock.co.il`.
- Source code: GitHub repository `xxdadon25-rgb/crm-omri-dadon` (PUBLIC). Do NOT commit client data, backups, tokens, environment files or keys to it.
- Supabase currently has 17 active Edge Functions; these plus auth settings, environment variables, and deployment configuration require a documented recovery path.

## Prepared
- `recovery/export_storage.py`: read-only export of six current Storage buckets to a local ZIP with SHA-256 hashes in a manifest. No production modification. This script is **not** a scheduled backup, has **not** been run against production, and its restore has **not** been verified.
- It needs `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` supplied securely at execution. Never put these in source code or logs.
- Example local invocation (with credentials already set via an approved secret manager):
  `python3 recovery/export_storage.py private-backup.zip`
- Treat the ZIP as sensitive. Encrypt it before any remote upload. Never upload unencrypted ZIPs to GitHub or expose them publicly.

## Remaining blockers for full automated disaster recovery
1. Choose a **private, independent** backup destination with at least 7 days' capacity, confirm actual billing limits; do not use the public source repository as a data destination.
2. Provision least-privilege access to the destination and a secure source credential. Existing read-only connectors do not provide a supported GitHub Actions secret-write operation.
3. Perform separate database export (e.g., `pg_dump` with a secure database connection) **in addition** to Supabase's built-in physical backups. A full project loss deletes Supabase's internal backups.
4. Capture current Edge Function source (all 17), auth/project settings, migrations, domain/DNS, and Vercel configuration without exporting secrets to a public repo.
5. Schedule, encrypt, validate archive checksums and counts, alert on failure; apply bounded retention that stays within approved cost.
6. Test **isolated** restore of the database, all six buckets, auth users, Edge Functions, application configuration, and cross-links. Do not restore over production as a test.
7. Document step-by-step access and recovery instructions that the owner can use if the entire production project is unavailable.

## Cost safety
GitHub Actions artifacts on a typical GitHub Free account include 500 MB storage. Seven daily copies of today's 321 MiB Storage data alone could consume >2.1 GiB before database exports. Do not activate a daily artifact workflow without verified storage budget, billing policy, encryption and access control.

## Restore verification status
NOT VERIFIED. No backup automation has been activated. Do not mark the system as disaster-recovery ready.

## 2026-12-03 stage 2 - Vercel private Blob mirror
- Private Vercel Blob store `quickstock-disaster-recovery` exists and is connected only to production on `crm-omri-dadon`; it was EMPTY when checked.
- Team is Vercel HOBBY, whose dashboard reports 1 GB included Storage; seven full Storage copies (~2.25 GB) do not fit without paid usage.
- Added `api/backup-storage.js` prototype on this *non-production branch* only. It has explicit opt-in `ENABLE_STORAGE_BACKUP=true`, requires `CRON_SECRET`, and checks a conservative 750 MiB cap. It copies only changed objects into private immutable paths and writes a manifest only after a full pass.
- NOT RUN, TESTED, DEPLOYED, SCHEDULED OR ENABLED. No cron has been registered.
- Prototype currently requires installing pinned `@vercel/blob` (compatible with OIDC) with a synchronized package lock; do not merge into main before build and isolated restore tests.
- Before activation, implement 7-day manifest retention + garbage collection with reachability checks, robust pagination/in-progress retry for the 954-object initial copy, exact object hash and snapshot validation, and failed-run alerting.
- Validate the Hobby execution-time allowance and monthly advanced-operation limits; do not presume zero charges.
- Use Vercel-provided OIDC for Blob; never add a static read-write token to public repo. Supabase read credentials must stay on server.
- An independent full database export remains necessary to survive total loss of the Supabase project.

## 2026-12-03 stage 3 - validation
- Added pure `recovery/backup-policy.mjs` and `recovery/backup-policy.test.mjs`, wired the policy into the disabled API handler.
- Ran `node --test recovery/backup-policy.test.mjs` on an isolated local copy: **6 tests passed**. These verify only quota planning and manifest validation; they do **not** prove uploads, scheduled execution, or recovery.
- Verified Vercel production has the connected `BLOB_STORE_ID` and Supabase connection settings. `CRON_SECRET` and `ENABLE_STORAGE_BACKUP` are **not configured**, so the handler must remain disabled.
- Dependency `@vercel/blob` is NOT installed in the project package manifest/lockfile. Do not deploy until dependency, lockfile, build, protected cron authorization, retry, retention, and isolated restore are completed.
- Continue to treat 1GB Hobby quota, 2k advanced operation allowance, request runtime, and database-export independence as blockers for a FULL recoverable solution without unexpected charges.

## 2026-12-03 stage 4 - verified configuration (safe, no production deploy)
- Vercel project `crm-omri-dadon` now has a sensitive `CRON_SECRET` set for production and `ENABLE_STORAGE_BACKUP=false` explicitly set for production. Both were verified by listing environment-variable metadata **without decrypting secrets**.
- Vercel private Blob store is connected to exactly one project and remained EMPTY (0 files, 0 bytes).
- Six pure-policy tests were executed locally with Node 22; **6/6 passed**. They are **not** end-to-end backups, and not proof of recovery.
- The export handler exists only on the non-production branch; application dependency and lockfile are not updated, so it cannot safely be deployed yet.
- Do not flip feature flag until the project builds with the Blob SDK, source access is validated, 954-object initial copy successfully completes, cost limits are confirmed, and an isolated restore is successful.
- Still no independent full database dump; therefore disaster recovery for total Supabase-project loss remains incomplete.

## 2026-12-04 stage 5: isolated one-file test is DEPLOYED, NOT EXECUTED
- Confirmed Blob store connected to production **and preview**; existing data size 0 bytes.
- Read-only SQL inventory: 954 source files; 264 product images in the 1..64KiB band.
- Added `api/backup-smoke.js` to the isolated branch, guarded by `VERCEL_ENV === 'preview'`, `BACKUP_SMOKE_ENABLED=true` and a sensitive bearer token (`BACKUP_SMOKE_SECRET`, preview-only). Does not alter Supabase, copies **only one** small product image to private Blob, reads it back and checks SHA-256; no file path or content returned.
- Created Preview-only test env vars and confirmed preview deployment `dpl_2ddD4N1PHegigDFp7QV1FgniKWco` reached READY.
- **Important:** No authenticated POST has been sent to the smoke endpoint. It is not an executed end-to-end test and it did not create an object.
- The tools for this session do not expose an authenticated HTTP POST against this SSO-protected Preview deployment, so DO NOT claim a successful copy.
- Production `ENABLE_STORAGE_BACKUP` remains false. The production customer-facing deployment has not been changed.
- Clean up preview test environment and test object once tested; do not expose private credentials in URLs, logs, issues or public GitHub.

## 2026-12-04 stage 6 — REAL one-file private backup verification PASSED
- Deployed read-only Preview preflight. Vercel privileged fetch returned HTTP 200 with `source_read:true` and `private_blob_list:true`. This proves both remote read connections actually work, not just a successful build.
- A temporary Preview-only, time-limited 1-file smoke route copied **one 3,612-byte product image** from Supabase Storage to the private Vercel Blob store and immediately read it back. Vercel privileged fetch returned `{"ok":true,"verified":true,"files":1,"bytes":3612,"source_modified":false}`. Source content was unchanged.
- A second invocation returned `{"ok":true,"already_done":true,"objects":1,"bytes":3612}` confirming the Blob object exists and subsequent calls do not reupload it.
- Store metrics from Vercel management API lagged behind real Blob list result (API still reported 0). Treat actual SDK listing/readback as proof; do not claim all 954 objects copied.
- After success, set Preview-only `BACKUP_SMOKE_ENABLED=false` and removed temporary GET route from the active development branch; prior immutable Preview deployment has a hard cutoff at 2026-12-03 23:05 UTC and a one-object guard.
- Production `ENABLE_STORAGE_BACKUP=false` remained unchanged. **No daily backup running yet.**
- Full 954-file snapshot, independently restorable database export, and time-tested operational restoration are still required before disaster recovery can be declared complete.

## 2026-12-04 stage 7 — bounded resumable backup prototype
- Added a 100-NEW-UPLOADS-per-invocation limit; an incomplete invocation returns HTTP 202 with `complete:false`, `remaining` and `uploaded`, and deliberately does NOT publish a complete snapshot. Later invocations inspect immutable Blob object paths and resume.
- Capacity pre-check now considers **all** objects inside this private Blob store, not just the `quickstock-backup/` prefix. The smoke test occupies 3,612 bytes.
- Vercel storage-management API later verified 1 object and 3,612 bytes, confirming the real one-file test from stage 6.
- Production `ENABLE_STORAGE_BACKUP=false`; new 100-file batching has NOT been exercised against the full 954-file dataset. Cron exists ONLY in the unmerged recovery branch. No operational daily backup is active.
- Note: at 100 new uploads per day, the initial 954-file copy would take at least 10 daily runs if activated without manual extra runs; do not represent this as a completed day-one backup.
- Need an explicit inventory/recovery audit of every Blob object and an isolated database restore test before enabling unattended operation. Storage quota and operations costs must be bounded externally as well as in code.

## 2026-12-04 stage 8 — LIVE 20-image batch verification PASSED
- A temporary PREVIEW-only endpoint `api/backup-batch-smoke.js` read 20 source product images (max 16KiB each), uploaded exactly 20 files to private Vercel Blob and retrieved each uploaded object to compare its SHA-256 checksum.
- HTTP response: `{"ok":true,"complete":true,"verified":20,"uploaded":20,"bytes":259751,"source_modified":false}` at approximately 2026-12-03 22:31 UTC.
- Alongside the earlier 3,612-byte single-image smoke test, **21 different test transfers/readbacks succeeded**. This is NOT a complete snapshot of the source project, nor a complete 21-file restore by original name/path.
- Turned `BACKUP_BATCH_PREVIEW=false` after completion and deleted the temporary test endpoint from the branch. Immutable historical deployments may continue serving the removed code until cutoff 2026-12-04 01:30 UTC; route also has source-only and per-batch size/number restrictions.
- Blob management metadata is eventually consistent: immediately after test it listed 20 objects/252023 bytes, whereas the route had verified 20 new images/259751 bytes plus earlier smoke image; do not conflate delayed management statistics with source-of-truth SDK readback.
- Production `ENABLE_STORAGE_BACKUP=false` remains disabled, and 954-file complete backup was not executed.
- Next: implement full durable snapshot manifest (including original bucket/path), isolated restore verification, exact cost checks and independent full database export.

## 2026-12-04 stage 9 — 100 real objects and private PARTIAL restore inventory
- Read-only source count revalidated: **954** objects totaling **336621673 bytes**.
- Preview-only migration route uploaded and read-back-verified additional batches: 23, 20, 17, 20, taking `quickstock-backup/objects/` from 20 to **100** objects. Each result included `sourceCount:954`, `verified` = `uploaded`, and `completeSnapshot:false`.
- A separate legacy `quickstock-smoke-test/` image was also copied previously (not part of the 100-path inventory).
- Verified Vercel Blob Hobby includes 1 GB/month storage and 2000 advanced operations/month. Hobby blocks excess usage rather than automatically billing overage, but the storage service can become unavailable at the limit.
- Created private **PARTIAL** manifest at `quickstock-backup/partial-manifests/2026-12-04-first-100.json`; source inventory scan mapped **all 100** backup objects to original bucket/path, object size and SHA-256. Manifest is 38,772 bytes, `version:1`, `complete:false`, `kind:partial-inventory`, and `sourceCount:954`.
- HTTP response: `{"ok":true,"complete":false,"sourceCount":954,"mapped":100,"originalPathsSaved":true,"manifestBytes":38772}`. The manifest is not in the location the production code scans for completed daily snapshots.
- Disabled `RECOVERY_MIGRATION_PREVIEW` and `RECOVERY_MANIFEST_PREVIEW` and deleted both temporary handlers from recovery branch. Historical preview deploy URLs can still contain removed functions, but are hard-expired and bounded.
- Production `ENABLE_STORAGE_BACKUP=false`; automatic daily backup NOT active. **854 source files are not yet in the private full backup; database independent export also NOT done**.
- No production CRM changes and no new billing plan or purchases were made.

## 2026-12-04 stage 10 — FULL Storage-only private disaster recovery snapshot completed
- Read-only Supabase inventory confirmed **954** Storage objects across six buckets, totaling **336,621,673 bytes**.
- Initial live migration through isolated authenticated Preview deployments transferred and SHA256-verified **all 954** source objects to private Vercel Blob, using bounded per-request upload caps. It resumed from the previous 100 objects and re-read each newly copied Blob immediately to confirm SHA-256 equality.
- The final Preview response was `{"ok":true,"complete":true,"sourceCount":954,"stored":954,"uploaded":8,"verified":8,"bytes":336621673,"manifestVerified":true}`.
- The complete, private Storage recovery manifest lives at **`quickstock-backup/manifests/initial-2026-12-04.json`**, marked `complete:true`, containing all original bucket/path/size/modified/sha256/Blob locations; read-back and manifest shape validation passed.
- Live **independent-of-Supabase** restore rehearsal: read the manifest and Blob-only object listing, verified all **954** manifest references refer to existing equal-sized Blob objects, then read and SHA256-verified a sample from each **six** original Storage buckets, without contacting Supabase. Output `{"ok":true,"restoreRehearsal":true,"sourceNotUsed":true,"complete":true,"manifestEntries":954,"listedObjects":957,"coveredBuckets":6,"sampleFilesReadAndVerified":6,"manifestBytes":336621673}`.
- 957 Blob objects comprise 954 backed-up source objects, one legacy 3612-byte smoke object, one earlier 100-file PARTIAL manifest, and one completed 954-file manifest.
- End-to-end restoration of *every* file into a replacement project has **not** been tested. The six-bucket sample plus all-954 metadata audit is the proven restoration check.
- Disabled the temporary Preview flags `RECOVERY_FULL_COPY_PREVIEW` and `RECOVERY_AUDIT_PREVIEW`, deleted both temporary handlers from the development branch. Historical immutable Preview deployments contain expired handlers; no new production deploy.
- Production `ENABLE_STORAGE_BACKUP=false`, so this is a one-time full Storage snapshot, NOT a scheduled backup. Source records may change after its snapshot time.
- Additional disaster recovery requirements: independent PostgreSQL DB backup with public data **and auth schema**, schema/functions/RLS/triggers and 17 Edge Functions; restore test on a separate isolated database; scheduled incremental Storage update with quota monitoring and alerting; prevent backups in progress from being marked complete.
- Counted by read-only SQL: **58 public** database tables and **27 auth** tables, plus **17 Edge Functions**. The Supabase Pro automatic database backup remains distinct from this standalone Storage archive.

## 2026-12-04 stage 11 — next-day backup safety fixes + CI
- Fixed `api/backup-storage.js` to pick the most recently **uploaded** committed manifest instead of lexicographic filename order (which incorrectly favored `initial-2026-12-04.json` over timestamped subsequent snapshots).
- Scheduled future Storage snapshots now set `complete:true`, SHA-256 verify newly copied private blobs immediately, and read-back/validate the committed JSON manifest.
- Updated policy and added tests for snapshot ordering and invalid timestamps. GitHub Actions `Recovery safeguards (no production access)` passed on `ec423425cf76486059f4e5dbfe917cebb0c2e828` (run 47223546873).
- Final Vercel management count: **957 objects / 337,033,368 bytes**, of which 954 are backed-up source objects, one prior smoke image, a partial 100-file manifest, and a full 954-file manifest. Hobby free storage capacity 1 GB; advanced operations 2000/month (actual monthly usage UI not yet accessed).
- Final flag verification: `RECOVERY_FULL_COPY_PREVIEW=false`, `RECOVERY_AUDIT_PREVIEW=false` and `ENABLE_STORAGE_BACKUP=false` in production. No production deployment or automatic cron activation.
- Supabase SQL read-only inventory: 58 public tables and 27 auth tables; 17 Edge Functions. Supabase Pro automatic physical database backups are **not independently downloadable**: an offsite true PostgreSQL export requires CLI/pg_dump with a DB connection or management API credentials (not available in current tool scope). No independent database dump yet, and no whole-project restore verified. Do not claim complete CRM disaster recovery.

## 2026-12-04 stage 12 — database-export route validated, no production access change
- Source: Supabase current official Docs: `pg_dump` / `supabase db dump` is the supported independent logical backup method; physical Pro snapshots cannot be downloaded as logical archives; management API cannot retrieve the existing database password.
- Database Token Access (preview) is supported by current PostgreSQL 17.6.1.127, and the UI displays the feature. **It requires database SSL enforcement**, which may restart Postgres and disconnect clients. It is not safe to silently turn on during business operation. No SSL/password/access setting changed.
- Added `recovery/export_database.sh`, a non-Docker, read-only `pg_dump` format=custom command with PostgreSQL 17 and `pg_restore --list` archive structure validation and SHA256 checksum. Requires a privately provided PostgreSQL connection password or database-token access, set in environment (`PGPASSWORD`), never in repo or CLI args. Its output is sensitive and stays locally private, *not* automatically uploaded nor scheduled.
- Extended GitHub Action to syntax-check the export shell script without credentials. This is PREPARATION ONLY: no actual database export performed. Snapshot consistency, auth schema permissions, restore permissions and automated off-site upload remain unverified.
- Live Production is untouched. First priority for operational use: obtain a safely authenticated PostgreSQL connection (either via approved SSL maintenance + token access, or after explicitly evaluating credential rotation impact), perform export, independently restore-test, and then design off-site unattended credential rotation.
