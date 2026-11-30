# Local QuickStock test environment

An isolated copy of QuickStock on your own machine: local PostgreSQL, local
Supabase Auth, fictional data, two test logins. Free, and structurally unable to
reach the production project.

Nothing in this folder is imported by `src/`, included in a build, or deployed.

## Read this first: there is no sales-agent feature

"Agent" in QuickStock today is **a text label on an order or a quote**, nothing
more:

- `const AGENTS = ["עומרי דדון", "בן אסידו"]` — hardcoded in
  `src/components/orders/OrderCreateModal.jsx:199`, `src/pages/QuoteEditor.jsx:23`
  and, as `AGENT_OPTIONS`, `src/pages/Reports.jsx:16`
- `orders.agent` / `quotes.agent` hold the chosen string
- Reports can filter by it

There is **no agent login, no agent role, no per-agent data separation and no
manager approval step**. The only role check in the entire application is
`user?.role === "admin"` in `src/pages/Settings.jsx:274`, reading
`user_metadata.role`.

This matters for what a "manager–agent workflow" can mean here. Every table is
scoped by `user_id` with an RLS policy of `user_id = auth.uid()`, so **a second
login is a separate, empty CRM — not a different view of the manager's data.**
The agent account this environment creates is therefore empty on purpose. That
is the honest state of the feature, and the workflow run verifies it rather
than hiding it.

## Install once

Everything is free. Only Docker needs your hands:

1. Download Docker Desktop for Mac (Apple silicon or Intel to match your
   machine) from `https://www.docker.com/products/docker-desktop/`, install it,
   and launch it so the whale icon shows "running".
2. Nothing else. The Supabase CLI is fetched by `npx` on demand.

The PGlite and Supabase CLI packages are installed with `npm i --no-save`, and
**that flag removes any other unsaved package**, so install them together:

```
npm i --no-save @electric-sql/pglite supabase
```

## Build the environment

```
bash devtools/local-test/setup.sh
```

It starts the local stack, builds the schema, creates the two Auth users, seeds
the fictional data, and writes `devtools/local-test/.env.local` with the local
URL and anon key. Re-running it is safe.

Then:

```
npx vite --config devtools/local-test/vite.localtest.config.js
```

→ <http://127.0.0.1:5180>, with Supabase Studio on <http://127.0.0.1:54323>.

Credentials land in `devtools/local-test/credentials.txt`.

Stop the stack with `npx supabase@3.4.0 stop`.

## Why production cannot be reached

The repo root holds `.env.local` with the **production** URL and key, and Vite
loads `.env.local` in every mode — so running the app with its own config
cannot be pointed anywhere else. `vite.localtest.config.js` therefore sets
`envDir` to this folder: the root `.env.local` is never read, and the only
credentials the test server can see are the ones `setup.sh` wrote here.

Verified, not assumed: with this folder's `.env.local` absent, the app boots on
5180 and the console says `[Supabase] Missing env vars` — the production keys
are not visible to it.

`setup.sh` also refuses to continue if the stack reports a non-local API URL, or
if the production project ref appears in the env file it just wrote. It never
runs `supabase link` or `supabase db push`.

## Two things the repo cannot tell you, and what this does about them

**1. The schema is incomplete in this repo.** `supabase/schema.sql` has 18
tables, but `credit_notes`, `customer_portal_access` and `staff_members` were
created in the Supabase dashboard and exist in no file — as do
`invoices.credited_at`, `invoices.credit_note_id`, `invoices.finbot_serial`,
`orders.agent` and `quotes.agent`. Without them the migrations stop on the
first one that needs them. `supplement.sql` reconstructs them **from what the
migrations and the application actually reference**. It is good enough to run
the workflow and is *not* a description of production: a production column that
nothing in this repo reads is missing here. If a local test fails on a missing
column, add it to `supplement.sql` — never the other way round.

**2. The migrations are not in dependency order by filename.** Five files have
no timestamp prefix, so a plain sort puts them last, yet `20261020190000`
depends on the RPC that `add_save_order_with_inventory_rpc.sql` creates.
`supabase db reset` sorts by filename and would break, which is why `setup.sh`
applies the schema itself: undated files first, then the dated ones.

## Check the database builds, without Docker

```
node devtools/local-test/build-check.mjs
```

Applies the baseline, the supplement, all 19 migrations and the seed to an
in-process PostgreSQL (PGlite), then asserts that every column the application
needs is present. No network, no Docker, no containers.

## Files

| file | what it is |
|---|---|
| `setup.sh` | builds the whole environment, idempotent |
| `supplement.sql` | the out-of-band tables and columns, test-only |
| `seed.sql` | fictional customers, products, orders, invoices, payments |
| `vite.localtest.config.js` | the app on 5180, with envDir moved here |
| `build-check.mjs` | proves the database builds, without Docker |
| `.env.local`, `credentials.txt` | written by `setup.sh` |
