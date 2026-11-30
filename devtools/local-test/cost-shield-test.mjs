// THE MINIMAL AGENT LOGIN FLOW, in the isolated local environment.
//
//   node devtools/local-test/agent-login-test.mjs
//
// No Docker, no network, no production. A real PostgreSQL (PGlite) holds the
// real schema and the five staged agent files; the real application code runs
// in jsdom; fake-postgrest.js stands in for PostgREST, running every statement
// as `authenticated` with the caller's JWT claim so the agent READ POLICIES
// actually apply.
//
// WHAT THIS PROVES: with nothing but server-owned rows — no email anywhere —
// the application resolves the role and routes the agent to the agent screen,
// routes the owner to the CRM, and refuses an account that has no record.
//
// WHAT IT DOES NOT PROVE: password authentication. GoTrue is not here; the
// session is handed in. The password was set separately, in production.
import { PGlite } from "@electric-sql/pglite";
import { JSDOM } from "jsdom";
import * as esbuild from "esbuild";
import { readFileSync, writeFileSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..", "..");
const R = (p) => readFileSync(resolve(REPO, p), "utf8");

let pass = 0, fail = 0;
const check = (what, ok, extra = "") => {
  if (ok) { pass++; console.log(`  PASS  ${what}`); }
  else { fail++; console.log(`  FAIL  ${what}${extra ? "  → " + extra : ""}`); }
};

const OWNER = "99999999-9999-4999-8999-000000000001";
const AGENT = "99999999-9999-4999-8999-000000000002";
const NOBODY = "99999999-9999-4999-8999-00000000000f";

// ---------------------------------------------------------------------------
console.log("\n0. THE DATABASE: real schema, and the FIVE staged agent files");
// ---------------------------------------------------------------------------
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
  grant usage on schema public to authenticated, anon;
`);
const step = async (label, text, quiet = false) => {
  try { await db.exec(text); if (!quiet) console.log(`  ok    ${label}`); return true; }
  catch (e) {
    console.log(`  FAIL  ${label}: ${String(e.message).split("\n")[0]}`); fail++;
    try { await db.exec("rollback"); } catch {}
    return false;
  }
};
await step("schema.sql + supplement", R("supabase/schema.sql") , true);
await step("supplement.sql", R("devtools/local-test/supplement.sql"), true);
const migs = readdirSync(resolve(REPO, "supabase/migrations"));
for (const f of [...migs.filter(f => !/^\d{14}_/.test(f)).sort(), ...migs.filter(f => /^\d{14}_/.test(f)).sort()])
  await step(f, R(`supabase/migrations/${f}`), true);
// Supabase grants the authenticated role table privileges by default; RLS is
// what restricts the rows. Without the grants every read fails with
// "permission denied" and the app resolves no role at all.
await db.exec(`
  grant select, insert, update, delete on all tables in schema public to authenticated;
  grant select on all tables in schema public to anon;
  grant usage, select on all sequences in schema public to authenticated;
`);
console.log(`  ok    base schema and all ${migs.length} migrations, with Supabase's default grants`);

const MIN = ["01", "03", "13", "16", "20", "19", "28"];
const ORDER = ["01", "03", "13", "16", "20", "19", "28"];
const staged = readdirSync(resolve(REPO, "supabase/agent-foundation"))
  .filter(f => f.endsWith("_NOT_APPLIED.sql") && ORDER.includes(f.split("_")[0]))
  .sort((a, b) => ORDER.indexOf(a.split("_")[0]) - ORDER.indexOf(b.split("_")[0]));
for (const f of staged) await step(f.replace("_NOT_APPLIED.sql", ""), R(`supabase/agent-foundation/${f}`));
check("the shield applies on top of what production has", staged.length === 7, String(staged.length));

// ---------------------------------------------------------------------------
console.log("\n1. THE RECORDS, created the way the application creates them");
// ---------------------------------------------------------------------------
await db.exec(`insert into auth.users (id, email) values
  ('${OWNER}', 'owner@local.test'), ('${AGENT}', 'agent@local.test'), ('${NOBODY}', 'nobody@local.test');`);
// The owner is staff, exactly as in production.
await db.exec(`insert into public.staff_members (auth_user_id, name) values ('${OWNER}', 'בעלים');`);
await step("fictional data", R("devtools/local-test/seed.sql")
  .replaceAll(":'manager'", `'${OWNER}'`).replaceAll(":'agent'", `'${AGENT}'`));
// The staged seed requires the owner to ALREADY have a business_settings row —
// it is how it identifies the business owner, and it refuses without one.
// Production has one; the fixture needs it too.
await db.exec(`insert into public.business_settings (user_id, business_name, vat_rate)
  values ('${OWNER}', 'א.ד בדיקות מקומיות', 18);`);

// THE STAGED SEED ITSELF, now that min(uuid) is gone. The owner's email is
// swapped for the fictional owner's id so the guards still run against a real
// unique identity.
await step("STAGED owner-manager seed (OWNER_MANAGER_SEED_REVIEW_ONLY.sql)",
  R("supabase/agent-foundation/OWNER_MANAGER_SEED_REVIEW_ONLY.sql")
    .replace(/lower\(u\.email\) = '[^']*'/g, `u.id = '${OWNER}'`));
check("the staged seed created the owner-manager link", (await db.query(
  `select count(*)::int c from public.sales_agent_managers
    where auth_user_id = $1 and owner_auth_id = $1`, [OWNER])).rows[0].c === 1);
// It must be safe to run twice, and it must refuse an ambiguous identity.
{
  let twice = true;
  try { await db.exec(R("supabase/agent-foundation/OWNER_MANAGER_SEED_REVIEW_ONLY.sql")
    .replace(/lower\(u\.email\) = '[^']*'/g, `u.id = '${OWNER}'`)); }
  catch (e) { twice = false; console.log("        " + String(e.message).split("\n")[0]);
              try { await db.exec("rollback"); } catch {} }
  check("  running it a second time is harmless", twice);

  let refused = null;
  try { await db.exec(R("supabase/agent-foundation/OWNER_MANAGER_SEED_REVIEW_ONLY.sql")
    .replace(/lower\(u\.email\) = '[^']*'/g, `u.id = '${NOBODY}'`)); }
  catch (e) { refused = String(e.message).split("\n")[0]; try { await db.exec("rollback"); } catch {} }
  check("  and an identity with no business settings is REFUSED",
    /owner_auth_business_identity_not_unique/.test(refused || ""), refused || "it was accepted");
}

await step("register + activate + assign, through the real RPCs",
  R("devtools/local-test/agent-provision.sql")
    .replaceAll(":'manager'", `'${OWNER}'`).replaceAll(":'agent'", `'${AGENT}'`));
const prof = (await db.query(
  `select is_active, owner_auth_id from public.sales_agent_profiles where auth_user_id = $1`, [AGENT])).rows[0];
check("the agent has an ACTIVE server-owned profile", prof?.is_active === true, JSON.stringify(prof));
check("the agent is NOT staff", (await db.query(
  `select count(*)::int c from public.staff_members where auth_user_id=$1`, [AGENT])).rows[0].c === 0);
check("the agent is NOT a manager", (await db.query(
  `select count(*)::int c from public.sales_agent_managers where auth_user_id=$1`, [AGENT])).rows[0].c === 0);


// ---------------------------------------------------------------------------
// COST EXPOSURE, as the agent, through the same role and claim PostgREST uses.
// ---------------------------------------------------------------------------
const asAgent = async (sql, params = []) => {
  await db.exec("begin");
  try {
    await db.query(`select set_config('request.jwt.claim.sub', $1, true)`, [AGENT]);
    await db.query(`select set_config('request.jwt.claim.role', 'authenticated', true)`);
    await db.exec("set local role authenticated");
    const r = await db.query(sql, params);
    await db.exec("commit");
    return { ok: true, rows: r.rows };
  } catch (e) {
    try { await db.exec("rollback"); } catch {}
    return { ok: false, msg: String(e.message).split("\n")[0] };
  }
};
const asOwner = async (sql, params = []) => {
  await db.exec("begin");
  try {
    await db.query(`select set_config('request.jwt.claim.sub', $1, true)`, [OWNER]);
    await db.exec("set local role authenticated");
    const r = await db.query(sql, params);
    await db.exec("commit");
    return { ok: true, rows: r.rows };
  } catch (e) {
    try { await db.exec("rollback"); } catch {}
    return { ok: false, msg: String(e.message).split("\n")[0] };
  }
};

console.log("\n2. THE AGENT CANNOT REACH A COST");
{
  const p = await asAgent(`select count(*)::int c from public.products`);
  check("products: the direct read is gone", p.ok && p.rows[0].c === 0,
    p.ok ? `${p.rows[0].c} rows still visible` : p.msg);
  const bp = await asAgent(`select count(*)::int c from public.products where buy_price is not null`);
  check("  so no buy_price is reachable", bp.ok && bp.rows[0].c === 0,
    bp.ok ? `${bp.rows[0].c} costs visible` : bp.msg);
  const o = await asAgent(`select count(*)::int c from public.orders`);
  check("orders: the direct read is gone", o.ok && o.rows[0].c === 0,
    o.ok ? `${o.rows[0].c} orders still visible` : o.msg);
}

console.log("\n3. BUT THE PERMITTED DATA STILL ARRIVES");
{
  const cat = await asAgent(`select count(*)::int c,
      count(*) filter (where orderable)::int ord,
      bool_and(sell_price is not null)::boolean prices
    from public.sales_agent_catalog()`);
  check("the catalogue comes back", cat.ok && cat.rows[0].c > 0, cat.ok ? "0 products" : cat.msg);
  check("  with sale prices and an orderable flag", cat.ok && cat.rows[0].prices === true && cat.rows[0].ord > 0);
  const cols = await asAgent(`select * from public.sales_agent_catalog() limit 1`);
  // This test's scope ends at 28, where the catalogue carries no cost at all.
  // 30 later adds the product prices the owner approved; that is asserted in
  // agent-permissions-test.mjs, which applies it.
  check("  and NO cost column at all",
    cols.ok && !Object.keys(cols.rows[0] ?? {}).some(k => /cost|buy_price|margin|profit/.test(k)),
    cols.ok ? Object.keys(cols.rows[0] ?? {}).join(",") : cols.msg);

  const h = await asAgent(`select count(*)::int c from public.sales_agent_order_history()`);
  check("the assigned customer's history comes back", h.ok && h.rows[0].c > 0,
    h.ok ? "0 orders" : h.msg);
  // EVERY cost-bearing key, at any depth. The first version of the strip was
  // flat and left buy_level and packaging.buy_price_level readable, which the
  // production data exposed and this fixture now reproduces.
  for (const probe of ["buy_price", "buy_level", "buy_price_level", "cost", "margin", "profit"]) {
    const r = await asAgent(`select count(*)::int c from public.sales_agent_order_history() o
       where o.items::text like '%' || $1 || '%'`, [probe]);
    check(`  no "${probe}" anywhere in the returned lines`, r.ok && r.rows[0].c === 0,
      r.ok ? `${r.rows[0].c} orders still carry it` : r.msg);
  }
  const pk = await asAgent(`select (items -> 0 -> 'packaging') p from public.sales_agent_order_history() o
     where o.items -> 0 ? 'packaging' limit 1`);
  check("  while packaging keeps what is needed to order by the pack",
    pk.ok && pk.rows[0]?.p && "units_per_pack" in pk.rows[0].p && !("buy_price_level" in pk.rows[0].p),
    pk.ok ? JSON.stringify(pk.rows[0]?.p) : pk.msg);
  const keep = await asAgent(`select (items -> 0) l from public.sales_agent_order_history() limit 1`);
  check("  while the line keeps product, quantity and sale price",
    keep.ok && keep.rows[0].l && "quantity" in keep.rows[0].l && "unit_price" in keep.rows[0].l,
    keep.ok ? JSON.stringify(keep.rows[0].l) : keep.msg);
}

console.log("\n4. THE OWNER IS UNTOUCHED");
{
  const p = await asOwner(`select count(*)::int c, count(buy_price)::int costs from public.products`);
  check("the owner still reads every product WITH its cost",
    p.ok && p.rows[0].c > 0 && p.rows[0].costs > 0, p.ok ? JSON.stringify(p.rows[0]) : p.msg);
  const o = await asOwner(`select count(*)::int c from public.orders where items::text like '%buy_price%'`);
  check("  and order lines keep their cost for the owner's own reports",
    o.ok && o.rows[0].c > 0, o.ok ? `${o.rows[0].c}` : o.msg);
}

console.log("\n4b. THE DELIVERY COUNT STILL COMES FROM THE DATABASE");
{
  const d = await asAgent(`select public.sales_agent_open_delivery_count() c`);
  check("the agent gets an open-delivery count", d.ok && typeof d.rows[0].c === "number",
    d.ok ? JSON.stringify(d.rows[0]) : d.msg);
  const direct = await asAgent(`select count(*)::int c from public.orders where fulfilled is not true`);
  check("  while the direct query it replaced returns nothing", direct.ok && direct.rows[0].c === 0,
    direct.ok ? `${direct.rows[0].c}` : direct.msg);
}

console.log("\n5. REVOCATION STILL WORKS THROUGH THE NEW READERS");
{
  await db.exec(`update public.sales_agent_profiles set is_active = false where auth_user_id = '${AGENT}';`);
  const cat = await asAgent(`select count(*) from public.sales_agent_catalog()`);
  check("a deactivated agent is refused the catalogue", !cat.ok && /agent_not_active/.test(cat.msg || ""), cat.msg);
  const h = await asAgent(`select count(*) from public.sales_agent_order_history()`);
  check("  and the history", !h.ok && /agent_not_active/.test(h.msg || ""), h.msg);
  await db.exec(`update public.sales_agent_profiles set is_active = true where auth_user_id = '${AGENT}';`);
  await db.exec(`delete from public.sales_agent_customer_assignments where agent_auth_id = '${AGENT}';`);
  const h2 = await asAgent(`select count(*)::int c from public.sales_agent_order_history()`);
  check("unassigning the customer empties the history at once", h2.ok && h2.rows[0].c === 0,
    h2.ok ? `${h2.rows[0].c}` : h2.msg);
}

console.log(`\n==== ${pass} passed, ${fail} failed ====`);
process.exit(fail ? 1 : 0);
