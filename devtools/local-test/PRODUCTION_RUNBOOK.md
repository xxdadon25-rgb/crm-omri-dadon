# Agent activation — the exact production sequence

Not executed. Every stage below needs your explicit approval, and each one is
listed with what it changes and how it is undone.

Tools in place: `~/pg17-client/bin/{pg_dump,pg_dumpall,psql,pg_restore}`, all
17.6, matching the project's PostgreSQL 17. Add them to PATH for any command
here:

```bash
export PATH="$HOME/pg17-client/bin:$PATH"
```

Nothing in this sequence needs Docker.

---

## A. Backup — BLOCKED on one secret

The only missing prerequisite. You provide the Session pooler URI (port 5432,
**not** 6543) at a hidden prompt; it is never echoed, never stored outside a
mode-600 file, never passed on a command line.

```bash
bash ~/pg17-client/set-connection.sh
```

```bash
bash ~/pg17-client/check-connection.sh
```

Then the three exports the official procedure requires:

```bash
export PATH="$HOME/pg17-client/bin:$PATH"; . ~/pg17-client/conn.env; mkdir -p ~/qs-backup && chmod 700 ~/qs-backup
```

```bash
pg_dumpall --roles-only --no-password -f ~/qs-backup/roles.sql
```

```bash
pg_dump --no-password --format=plain --no-owner --no-privileges -f ~/qs-backup/schema.sql --schema-only
```

```bash
pg_dump --no-password --format=custom --no-owner --no-privileges -f ~/qs-backup/data.dump
```

Integrity, then the restore rehearsal — into PGlite, never a Supabase project:
`pg_restore --list` must parse the archive, the critical table counts must
match, and `shasum -a 256` of all three files goes into a manifest. **Until that
rehearsal passes, no stage below may run.**

## B. The three public PDF Edge functions — FIRST, before any frontend

Why first: production's `public-order-pdf` returns no `business` object, and
`public-credit-note-pdf` and `public-quote-pdf` **do not exist there at all**
(HTTP 404, verified). The branch's pages read `.business` and call all three.
Frontend first = broken customer PDF links.

Needs a Supabase **access token** (Dashboard → Account → Access Tokens), not
the database password:

```bash
npx supabase@3.4.0 login
```

```bash
npx supabase@3.4.0 functions deploy public-order-pdf public-credit-note-pdf public-quote-pdf --use-api --no-verify-jwt --remote=nzmpxacaovhtmyvhtjtb
```

- `--use-api` bundles server-side, so no Docker.
- `--no-verify-jwt` is **required**: these are anonymous customer links. Deploying
  them with JWT verification on turns every customer PDF into a 401.
- Never pass `--prune`: it deletes functions that are not in this checkout.
- Changes: three functions. Undo: redeploy from `origin/main` (order-pdf), and
  delete the two new ones.
- Verify immediately: a real order/quote/credit PDF link opens, and the business
  name, phone and logo appear on it.

## C. The five staged agent migrations

In this order, which is the order the CI workflow uses and the order verified
in PGlite:

```bash
export PATH="$HOME/pg17-client/bin:$PATH"; . ~/pg17-client/conn.env; cd "$(git rev-parse --show-toplevel)"
```

```bash
for f in 01_schema 03_agent_read_rls 13_commission_preview 16_manager_agent_registry 20_agent_activation; do psql --no-password -v ON_ERROR_STOP=1 -f "supabase/agent-foundation/${f}_NOT_APPLIED.sql" || break; done
```

Then the owner-manager link, without which registration refuses:

```bash
psql --no-password -v ON_ERROR_STOP=1 -f supabase/agent-foundation/OWNER_MANAGER_SEED_REVIEW_ONLY.sql
```

- Changes: 8 new `sales_agent_*` tables, their policies, 3 RPCs, and one row
  linking the owner to themselves. **No existing table, row, policy or function
  is altered.**
- Undo: `drop table ... cascade` on the eight new tables and `drop function` on
  the three RPCs. Nothing of the owner's is involved.
- The other 17 staged files stay out. The agent will see empty screens and
  cannot create an order — deliberate.

## D. Activate the agent

As the owner, signed in to the CRM, from `/agent-management` — the registry RPC
refuses anyone who is not a seeded manager, and registers DISABLED:

1. `sales_agent_register_disabled(<agent auth id>, 'שם הסוכן', 8)`
2. `sales_agent_activate(<agent auth id>)`
3. `sales_agent_set_customer_assignment(<agent auth id>, <customer id>, true)` per customer

The agent's auth id comes from Dashboard → Authentication → Users. Changes: one
profile row plus one row per assigned customer. Undo: `sales_agent_disable`,
which revokes access immediately — no deploy involved.

## E. Frontend and the flag — LAST

```bash
VITE_ENABLE_SALES_AGENTS=true
```

in the Vercel project's environment, then deploy the branch.

- Changes for the owner: 16 non-agent files, all small. The visible one is
  `<AgentDeliveryQueue />` on the dashboard, gated on
  `AGENT_FEATURES_ENABLED && crmRole === "manager"`; with stage C applied it
  reads an empty table and renders nothing.
- Undo: remove the environment variable and redeploy, or revert to the previous
  Vercel deployment. The agent then resolves no role and reaches nothing.

---

## What is already verified, and needs no repeating

- The five migrations, the corrected owner seed, registration, activation and
  assignment: applied and exercised in PGlite — `devtools/local-test/agent-login-test.mjs`, 18/18.
- Routing: the agent reaches `/agent-dashboard` and is refused the owner's
  pages; the owner still reaches the CRM as manager; an account with no record
  reaches nothing; deactivating the profile revokes access at once.
- The agent is neither staff nor manager, and no address decides a role.
- The PDF contract: `tests/publicPdfContract.test.js`, 5/5.
- The whole JS suite: 106/106, plus the SQL suites.

## Open blockers

1. **The database connection string** — stage A cannot start without it.
2. **A Supabase access token** — stage B cannot run without it.
3. **No restore rehearsal yet**, so by `RELEASE_READINESS.md` the release stays
   blocked until stage A finishes and the rehearsal passes.
