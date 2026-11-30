// Can the 27 staged sales-agent migrations run on the schema this repo can
// actually rebuild? Disposable in-process PostgreSQL. No Docker, no network,
// no production, nothing installed, nothing written.
//
// The difference from CI, and the reason this check exists: the GitHub workflow
// applies the staged files on top of its own synthetic fixture
// (tests/agent-db/00_fixture.sql). The local browser environment has to apply
// them on top of the REAL schema — supabase/schema.sql plus the out-of-band
// objects reconstructed in supplement.sql plus all 19 migrations — which is a
// different and stricter basis. A pass in CI says nothing about this.
//
// The order of the staged files is taken FROM the workflow, not invented here.
import { PGlite } from "@electric-sql/pglite";
import { readFileSync, readdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const R = (p) => readFileSync(resolve(REPO, p), "utf8");

const db = await PGlite.create();
let bad = 0;
const fails = [];

const step = async (label, sql, { quiet = false } = {}) => {
  try {
    await db.exec(sql);
    if (!quiet) console.log(`  ok    ${label}`);
    return true;
  } catch (e) {
    const msg = String(e.message).split("\n")[0];
    console.log(`  FAIL  ${label}\n        ${msg}`);
    fails.push({ label, msg });
    try { await db.exec("rollback"); } catch {}
    bad++;
    return false;
  }
};

// ---------------------------------------------------------------------------
// What a real Supabase instance provides and PGlite does not.
// ---------------------------------------------------------------------------
await db.exec(`
  create or replace function public.gen_random_uuid() returns uuid
    language sql volatile as $$ select md5(random()::text || clock_timestamp()::text)::uuid $$;
  do $$ begin create role anon noinherit;          exception when duplicate_object then null; end $$;
  do $$ begin create role authenticated noinherit; exception when duplicate_object then null; end $$;
  do $$ begin create role service_role noinherit;  exception when duplicate_object then null; end $$;
  create schema if not exists auth;
  create schema if not exists storage;
  create table if not exists storage.buckets (id text primary key, name text,
    public boolean default false, file_size_limit bigint, allowed_mime_types text[]);
  create table if not exists storage.objects (id uuid primary key default public.gen_random_uuid(),
    bucket_id text, name text, owner uuid);
  create table if not exists auth.users (
    id uuid primary key, email text unique, raw_user_meta_data jsonb);
  create or replace function auth.uid() returns uuid language sql stable
    as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  create or replace function auth.role() returns text language sql stable
    as $$ select coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), 'authenticated') $$;
  create or replace function auth.jwt() returns jsonb language sql stable
    as $$ select coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb, '{}'::jsonb) $$;
`);

console.log("BASE — the schema this repo can rebuild");
await step("supabase/schema.sql", R("supabase/schema.sql"));
await step("devtools/local-test/supplement.sql", R("devtools/local-test/supplement.sql"));

const migs = readdirSync(resolve(REPO, "supabase/migrations"));
const dated = migs.filter((f) => /^\d{14}_/.test(f)).sort();
const undated = migs.filter((f) => !/^\d{14}_/.test(f)).sort();
for (const f of [...undated, ...dated]) {
  await step(`migrations/${f}`, R(`supabase/migrations/${f}`), { quiet: true });
}
console.log(`  ok    all ${migs.length} migrations`);

// ---------------------------------------------------------------------------
// The staged agent files, in the workflow's own order.
// ---------------------------------------------------------------------------
const wf = R(".github/workflows/agent-foundation-tests.yml");
const fromWorkflow = [...wf.matchAll(/"supabase\/agent-foundation\/([^"]+\.sql)"/g)]
  .map((m) => m[1]);
const ordered = [...new Set(fromWorkflow)];

const allStaged = readdirSync(resolve(REPO, "supabase/agent-foundation"))
  .filter((f) => f.endsWith("_NOT_APPLIED.sql")).sort();
const rest = allStaged.filter((f) => !ordered.includes(f));

console.log(`\nSTAGED AGENT MIGRATIONS — ${allStaged.length} files`);
console.log(`  (${ordered.filter(f => allStaged.includes(f)).length} ordered by the workflow, ${rest.length} not listed there, applied in numeric order)`);
// The owner-manager identity, seeded at the stage the gate in 26 requires:
// after 01_schema has created sales_agent_managers, before 26 runs.
const MGR = "99999999-9999-4999-8999-000000000001";
const ownerSeed = R("devtools/local-test/agent-owner-seed.sql")
  .replaceAll(":'manager'", `'${MGR}'`);

for (const f of [...ordered.filter((f) => allStaged.includes(f)), ...rest]) {
  if (f.startsWith("26_")) {
    await step("agent-owner-seed.sql  (fixture, before 26)", ownerSeed);
  }
  await step(f.replace("_NOT_APPLIED.sql", ""), R(`supabase/agent-foundation/${f}`));
}

// ---------------------------------------------------------------------------
// The rest of what setup.sh does, in the same order: the fictional data, then
// the two accounts' CRM roles through the real RPCs.
// ---------------------------------------------------------------------------
const AGT = "99999999-9999-4999-8999-000000000002";
await db.exec(`insert into auth.users (id, email) values
  ('${MGR}', 'manager@quickstock.local'), ('${AGT}', 'agent@quickstock.local')
  on conflict (id) do nothing;`);

console.log("\nFICTIONAL DATA AND CRM ROLES");
const fill = (f) => R(`devtools/local-test/${f}`)
  .replaceAll(":'manager'", `'${MGR}'`).replaceAll(":'agent'", `'${AGT}'`);
await step("seed.sql", fill("seed.sql"));
await step("agent-provision.sql  (via the registry RPCs)", fill("agent-provision.sql"));

const facts = await db.query(`
  select 'manager is a manager' f,
         (select count(*) from public.sales_agent_managers
           where auth_user_id = $1 and owner_auth_id = $1) = 1 ok
  union all select 'agent profile is ACTIVE',
         coalesce((select bool_and(is_active) from public.sales_agent_profiles
           where auth_user_id = $2), false)
  union all select 'agent commission is 8%',
         coalesce((select bool_and(commission_pct = 8) from public.sales_agent_profiles
           where auth_user_id = $2), false)
  union all select 'agent is not also a manager',
         (select count(*) from public.sales_agent_managers where auth_user_id = $2) = 0
  union all select 'two customers assigned',
         (select count(*) from public.sales_agent_customer_assignments
           where agent_auth_id = $2) = 2
  union all select 'one customer left unassigned',
         (select count(*) from public.customers c where c.user_id = $1
           and not exists (select 1 from public.sales_agent_customer_assignments a
                            where a.customer_id = c.id)) = 1`, [MGR, AGT]);
for (const r of facts.rows) {
  console.log(`  ${r.ok ? "ok   " : "FAIL "} ${r.f}`);
  if (!r.ok) { bad++; fails.push({ label: r.f, msg: "assertion false" }); }
}

// The frontend flag, where it must and must not be.
console.log("\nTHE AGENT FEATURE FLAG");
const envTxt = (() => { try { return R("devtools/local-test/.env.local"); } catch { return null; } })();
const rootEnv = (() => { try { return R(".env.local"); } catch { return ""; } })();
if (envTxt === null) {
  console.log("  pending  devtools/local-test/.env.local is written by setup.sh (needs the running stack)");
} else {
  console.log(`  ${/^VITE_ENABLE_SALES_AGENTS=true$/m.test(envTxt) ? "ok   " : "FAIL "} set in devtools/local-test/.env.local`);
}
const leaked = /VITE_ENABLE_SALES_AGENTS/.test(rootEnv);
console.log(`  ${leaked ? "FAIL " : "ok   "} absent from the repo-root .env.local (production)`);
if (leaked) bad++;
const writesFlag = /VITE_ENABLE_SALES_AGENTS=true/.test(R("devtools/local-test/setup.sh"));
console.log(`  ${writesFlag ? "ok   " : "FAIL "} setup.sh writes it into the local env file`);
if (!writesFlag) bad++;

// ---------------------------------------------------------------------------
// Did the objects the agent screens need actually arrive?
// ---------------------------------------------------------------------------
const want = [
  "sales_agent_profiles", "sales_agent_managers", "sales_agent_customer_assignments",
  "sales_agent_order_attributions", "sales_agent_margin_exceptions",
  "sales_agent_delivery_alerts", "sales_agent_commission_entries",
  "sales_agent_commission_payouts",
];
const have = (await db.query(
  `select table_name from information_schema.tables where table_schema='public'`
)).rows.map((r) => r.table_name);
console.log("\nAGENT TABLES");
const missing = want.filter((t) => !have.includes(t));
console.log(missing.length ? `  MISSING: ${missing.join(", ")}` : `  all ${want.length} present`);

const fns = (await db.query(
  `select count(*)::int n from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
    where ns.nspname='public' and p.proname like 'sales_agent%'`)).rows[0].n;
console.log(`  sales_agent* functions: ${fns}`);

console.log(`\n==== ${bad ? "FAIL" : "PASS"} — ${bad} blocking error(s) ====`);
if (bad) {
  console.log("\nblocking errors, in order:");
  for (const f of fails) console.log(`  ${f.label}\n    ${f.msg}`);
}
process.exit(bad ? 1 : 0);
