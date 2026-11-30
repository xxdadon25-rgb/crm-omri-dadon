import { PGlite } from "@electric-sql/pglite";
import { readFileSync, readdirSync } from "node:fs";
const REPO = "/Users/macbookpro/Downloads/stoic-quick-stock-flow (7)";
const R = (p) => readFileSync(`${REPO}/${p}`, "utf8");
const man = JSON.parse(R("supabase/agent-foundation/RELEASE_MANIFEST_REVIEW_ONLY.json"));
const core = man.phases[0].files.map(f => f.split("/").pop());
// Exactly what production already has, then exactly the eight proposed, in
// the order the CI workflow uses.
const APPLIED = ["01","03","13","14","16","20"];
const NEW     = ["19","28","07","02","10","08","11","21","22"];
const keep = [...APPLIED, ...NEW];
const pos = (f) => keep.indexOf(f.split("_")[0]);
// 28 is the cost shield: a security follow-up, not part of the original 22.
const extra = readdirSync(`${REPO}/supabase/agent-foundation`)
  .filter(f => /^28_.*_NOT_APPLIED\.sql$/.test(f));
const set = [...core, ...extra].filter(f => keep.includes(f.split("_")[0]))
  .sort((a,b)=>pos(a)-pos(b));

const db = await PGlite.create();
await db.exec(`
  create or replace function public.gen_random_uuid() returns uuid language sql volatile
    as $$ select md5(random()::text||clock_timestamp()::text)::uuid $$;
  do $$ begin create role anon noinherit; exception when duplicate_object then null; end $$;
  do $$ begin create role authenticated noinherit; exception when duplicate_object then null; end $$;
  do $$ begin create role service_role noinherit; exception when duplicate_object then null; end $$;
  create schema if not exists auth; create schema if not exists storage;
  create table if not exists storage.buckets (id text primary key, name text, public boolean default false,
    file_size_limit bigint, allowed_mime_types text[]);
  create table if not exists storage.objects (id uuid primary key default public.gen_random_uuid(),
    bucket_id text, name text, owner uuid);
  create table if not exists auth.users (id uuid primary key, email text unique, raw_user_meta_data jsonb);
  create or replace function auth.uid() returns uuid language sql stable
    as $$ select nullif(current_setting('request.jwt.claim.sub', true),'')::uuid $$;
  create or replace function auth.role() returns text language sql stable
    as $$ select coalesce(nullif(current_setting('request.jwt.claim.role',true),''),'authenticated') $$;
  create or replace function auth.jwt() returns jsonb language sql stable
    as $$ select coalesce(nullif(current_setting('request.jwt.claims',true),'')::jsonb,'{}'::jsonb) $$;
`);
let bad = 0;
const run = async (label, sql) => {
  try { await db.exec(sql); } catch (e) {
    console.log(`  FAIL ${label}: ${String(e.message).split("\n")[0]}`); bad++;
    try { await db.exec("rollback"); } catch {}
  }
};
await run("schema.sql", R("supabase/schema.sql"));
await run("supplement.sql", R("devtools/local-test/supplement.sql"));
const m = readdirSync(`${REPO}/supabase/migrations`);
for (const f of [...m.filter(f=>!/^\d{14}_/.test(f)).sort(), ...m.filter(f=>/^\d{14}_/.test(f)).sort()])
  await run(f, R(`supabase/migrations/${f}`));
console.log(`applying ${set.length} files: production has [${APPLIED.join(" ")}], proposed [${NEW.join(" ")}]`);
for (const f of set) await run(f, R(`supabase/agent-foundation/${f}`));

// Every RPC the three in-scope screen groups call must exist.
const need = ["sales_agent_check_order_margin",
  "sales_agent_create_order","sales_agent_register_disabled","sales_agent_activate",
  "sales_agent_set_customer_assignment","sales_agent_disable","sales_agent_commission_preview",
  "sales_agent_preview_manual_total","sales_agent_create_order_with_total",
  "sales_agent_request_margin_exception","sales_agent_request_total_exception",
  "sales_agent_create_approved_exception_order","sales_agent_decide_exception"];
const have = (await db.query(`select proname from pg_proc p join pg_namespace n on n.oid=p.pronamespace
  where n.nspname='public' and proname like 'sales_agent%'`)).rows.map(r=>r.proname);
const miss = need.filter(f=>!have.includes(f));
console.log(miss.length ? `  MISSING RPCs: ${miss.join(", ")}` : `  all ${need.length} in-scope RPCs present`);
console.log(bad ? `RESULT: FAIL (${bad})` : "RESULT: PASS");
process.exit(bad || miss.length ? 1 : 0);
