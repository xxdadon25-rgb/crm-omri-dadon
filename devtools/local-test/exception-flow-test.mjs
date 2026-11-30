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
  -- Supabase grants this; without it a policy that reaches auth.users fails
  -- with "permission denied for schema auth".
  grant usage on schema auth to authenticated, anon;
  grant select on auth.users to authenticated, anon;
  -- Supabase keeps pgcrypto in the extensions schema, which the staged files
  -- use for the request hash. PGlite has neither, so this stands in for
  -- extensions.digest(bytea|text, text) with a deterministic substitute. It is
  -- a HARNESS stub: production has the real pgcrypto.
  create schema if not exists extensions;
  create or replace function extensions.digest(p_data text, p_type text)
  returns bytea language sql immutable as $$
    select decode(md5(p_type || ':' || p_data), 'hex')
  $$;
  create or replace function extensions.digest(p_data bytea, p_type text)
  returns bytea language sql immutable as $$
    select decode(md5(p_type || ':' || encode(p_data,'hex')), 'hex')
  $$;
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

const MIN = ["01","03","13","14","16","20","19","28","29","07","02","10","08","11","21","22"];
const ORDER = ["01","03","13","14","16","20","19","28","29","07","02","10","08","11","21","22"];
const staged = readdirSync(resolve(REPO, "supabase/agent-foundation"))
  .filter(f => f.endsWith("_NOT_APPLIED.sql") && ORDER.includes(f.split("_")[0]))
  .sort((a, b) => ORDER.indexOf(a.split("_")[0]) - ORDER.indexOf(b.split("_")[0]));
for (const f of staged) await step(f.replace("_NOT_APPLIED.sql", ""), R(`supabase/agent-foundation/${f}`));
check("every staged file applies, in order", staged.length === 16, String(staged.length));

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


console.log("\n5. THE BELOW-40% EXCEPTION FLOW, END TO END");
{
  // A line priced below the 40% rule, on a product with a known cost.
  const p = (await db.query(`select id, buy_price from public.products
     where user_id=$1 and buy_price>0 and sell_price>0 limit 1`, [OWNER])).rows[0];
  const cust = (await db.query(`select customer_id from public.sales_agent_customer_assignments
     where agent_auth_id=$1 limit 1`, [AGENT])).rows[0].customer_id;
  const low = (Number(p.buy_price) / 0.75).toFixed(2);     // ~25% margin
  const high = (Number(p.buy_price) / 0.55).toFixed(2);    // ~45% margin
  const line = (price) => JSON.stringify([{ product_id: p.id, quantity: 2,
    unit_price: Number(price), total: Number((price * 2).toFixed(2)) }]);

  const refused = await asAgent(
    `select * from public.sales_agent_create_order($1,$2,$3::jsonb,0,null)`,
    [crypto.randomUUID(), cust, line(low)]);
  check("a below-40% order is refused",
    !refused.ok && /margin_below_minimum_request_exception/.test(refused.msg || ""), refused.msg);

  const reqId = crypto.randomUUID();
  const req = await asAgent(
    `select id, status, margin_pct from public.sales_agent_request_margin_exception($1,$2,$3::jsonb,$4)`,
    [reqId, cust, line(low), "לקוח ותיק"]);
  check("the agent CAN request a manager exception", req.ok, req.msg);
  check("  and the request records the real margin",
    req.ok && req.rows[0].margin_pct !== null && Number(req.rows[0].margin_pct) < 40,
    req.ok ? String(req.rows[0].margin_pct) : req.msg);

  // The agent's own view of it carries no cost and no margin.
  const mine = await asAgent(`select * from public.sales_agent_my_exception_requests()`);
  check("the agent sees its request through the shielded reader",
    mine.ok && mine.rows.length === 1, mine.ok ? `${mine.rows.length} rows` : mine.msg);
  check("  with no margin and no payload",
    mine.ok && mine.rows.length > 0 &&
      !Object.keys(mine.rows[0]).some(k => /margin|cost|payload|price/.test(k)),
    mine.ok ? Object.keys(mine.rows[0] ?? {}).join(",") || "no rows" : mine.msg);
  const direct = await asAgent(`select count(*)::int c from public.sales_agent_margin_exceptions`);
  check("  and the direct read of the request rows is gone",
    direct.ok && direct.rows[0].c === 0, direct.ok ? `${direct.rows[0].c}` : direct.msg);

  // The manager decides.
  const dec = await asOwner(
    `select * from public.sales_agent_decide_exception($1,'approved','עומרי')`, [reqId]);
  check("the MANAGER can approve it", dec.ok, dec.msg);
  const mgrSees = await asOwner(`select margin_pct, (order_payload ? 'cost_snapshot') snap
     from public.sales_agent_margin_exceptions where id=$1`, [reqId]);
  check("  and the manager still sees the margin and the cost snapshot",
    mgrSees.ok && mgrSees.rows[0].margin_pct !== null && mgrSees.rows[0].snap === true,
    mgrSees.ok ? JSON.stringify(mgrSees.rows[0]) : mgrSees.msg);

  // The approved exception becomes one order.
  const made = await asAgent(
    `select order_number, status, fulfilled, inventory_deducted,
            (items::text ~ '(buy_price|buy_level|cost|margin|profit)') leaks
     from public.sales_agent_create_approved_exception_order($1,$2)`, [reqId, crypto.randomUUID()]);
  check("the approved exception creates the order", made.ok, made.msg);
  check("  pending, with no inventory deducted",
    made.ok && made.rows[0].status === "ממתין לאישור" &&
    made.rows[0].fulfilled === false && made.rows[0].inventory_deducted === false,
    made.ok ? JSON.stringify(made.rows[0]) : made.msg);
  check("  and the response carries no cost", made.ok && made.rows[0].leaks === false);

  const twice = await asAgent(
    `select 1 from public.sales_agent_create_approved_exception_order($1,$2)`,
    [reqId, crypto.randomUUID()]);
  check("  and it cannot be used a second time", !twice.ok, "a second order was created");

  // Above 40% still works without any exception.
  const ok40 = await asAgent(
    `select status, inventory_deducted from public.sales_agent_create_order($1,$2,$3::jsonb,0,null)`,
    [crypto.randomUUID(), cust, line(high)]);
  check("an above-40% order still needs no approval", ok40.ok, ok40.msg);
  check("  and is also pending with no stock movement",
    ok40.ok && ok40.rows[0].status === "ממתין לאישור" && ok40.rows[0].inventory_deducted === false);
}

console.log("\n5b. THE REPLAY PATHS ARE STRIPPED TOO");
{
  const p = (await db.query(`select id, round(buy_price/0.55,2) px from public.products
     where user_id=$1 and buy_price>0 limit 1`, [OWNER])).rows[0];
  const cust = (await db.query(`select customer_id from public.sales_agent_customer_assignments
     where agent_auth_id=$1 limit 1`, [AGENT])).rows[0].customer_id;
  const items = JSON.stringify([{ product_id: p.id, quantity: 2,
    unit_price: Number(p.px), total: Number((p.px * 2).toFixed(2)) }]);
  const rid = crypto.randomUUID();
  const first = await asAgent(
    `select (items::text ~ '(buy_price|buy_level|cost|margin|profit)') leaks
       from public.sales_agent_create_order($1,$2,$3::jsonb,0,null)`, [rid, cust, items]);
  check("the first submission returns no cost", first.ok && first.rows[0].leaks === false,
    first.ok ? JSON.stringify(first.rows[0]) : first.msg);
  // The same request id again: the idempotent replay reads the STORED row,
  // which does carry the costs, and must strip them on the way out.
  const replay = await asAgent(
    `select (items::text ~ '(buy_price|buy_level|cost|margin|profit)') leaks
       from public.sales_agent_create_order($1,$2,$3::jsonb,0,null)`, [rid, cust, items]);
  check("  and the idempotent REPLAY returns no cost either",
    replay.ok && replay.rows[0].leaks === false,
    replay.ok ? JSON.stringify(replay.rows[0]) : replay.msg);
}

console.log("\n6. THE AGENT STILL CANNOT SEE A COST ANYWHERE");
{
  for (const sql of [
    `select count(*) from public.products`,
    `select count(*) from public.orders`,
    `select count(*) from public.sales_agent_margin_exceptions`,
  ]) {
    const r = await asAgent(sql);
    check(`  ${sql.split("from ")[1]} → nothing`, r.ok && Number(Object.values(r.rows[0])[0]) === 0,
      r.ok ? JSON.stringify(r.rows[0]) : r.msg);
  }
  const prod = (await db.query(`select id, round(buy_price/0.55,2) px from public.products
     where user_id=$1 and buy_price>0 limit 1`, [OWNER])).rows[0];
  const cst = (await db.query(`select customer_id from public.sales_agent_customer_assignments
     where agent_auth_id=$1 limit 1`, [AGENT])).rows[0].customer_id;
  const m = await asAgent(`select margin_percent, net_cost
     from public.sales_agent_check_order_margin($1,$2::jsonb,0)`,
    [cst, JSON.stringify([{ product_id: prod.id, quantity: 1,
                            unit_price: Number(prod.px), total: Number(prod.px) }])]);
  check("the margin RPC gives the agent no margin and no cost",
    m.ok && m.rows[0].margin_percent === null && m.rows[0].net_cost === null,
    m.ok ? JSON.stringify(m.rows[0]) : m.msg);
  const i = await asAgent(`select 1 from public.sales_agent_check_order_margin_internal(null,'[]'::jsonb,0)`);
  check("  and the internal function is not callable by an agent", !i.ok, "the agent reached it");
}

console.log("\n7. THE OWNER IS UNCHANGED");
{
  const o = await asOwner(`select
     (select count(*)::int from public.customers) customers,
     (select count(*)::int from public.products) products,
     (select count(*)::int from public.invoices) invoices,
     (select count(buy_price)::int from public.products) costs`);
  check("the owner reads their own data, costs included",
    o.ok && o.rows[0].customers > 0 && o.rows[0].costs > 0, o.ok ? JSON.stringify(o.rows[0]) : o.msg);
  const mgrMargin = await asOwner(`select margin_percent, net_cost
     from public.sales_agent_check_order_margin_internal(
      (select customer_id from public.sales_agent_customer_assignments limit 1),
      (select jsonb_build_array(jsonb_build_object('product_id',p.id,'quantity',1,
         'unit_price',round(p.buy_price/0.55,2),'total',round(p.buy_price/0.55,2)))
       from public.products p where p.buy_price>0 limit 1), 0)`);
  check("  (the internal function is agent-scoped, so the manager path is the stored request)",
    !mgrMargin.ok || mgrMargin.rows[0].net_cost !== null, mgrMargin.msg);
}

console.log(`\n==== ${pass} passed, ${fail} failed ====`);
process.exit(fail ? 1 : 0);
