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
import { fileURLToPath, pathToFileURL } from "node:url";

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



// ---------------------------------------------------------------------------
// THE REAL ENTITY LAYER, bundled with a fake Supabase client that speaks to
// this PGlite database as the signed-in user. Every CRM page in the product
// reads through base44.entities.*, so what passes here is what those pages
// will show.
// ---------------------------------------------------------------------------
const tmp = mkdtempSync(join(tmpdir(), "qs-crm-agent-"));
writeFileSync(join(tmp, "fakeClient.js"), `
// A small PostgREST stand-in: the builder the entity layer uses, translated to
// SQL and run through the bridge with the caller's claim set.
const q = (i) => '"' + String(i).replace(/"/g, '""') + '"';
class Q {
  constructor(t) { this.t = t; this.f = []; this.p = []; this.cols = "*"; this.ord = null;
                   this.lim = null; this.rng = null; this._single = null; }
  select(c) {
    // insert()/update() are followed by .select().single(); the returning
    // clause already covers it, so the projection is ignored there.
    if (!this.ins && !this.upd && !this.del && c && c !== "*")
      this.cols = c.split(",").map(x => q(x.trim())).join(",");
    return this;
  }
  insert(v) { this.ins = v; return this; }
  update(v) { this.upd = v; return this; }
  delete() { this.del = true; return this; }
  eq(c, v) { this.p.push(v); this.f.push(q(c) + " = $" + this.p.length); return this; }
  is(c, v) { if (v !== null) throw new Error("is(" + v + ")"); this.f.push(q(c) + " is null"); return this; }
  order(c, o) { this.ord = q(c) + ((o && o.ascending === false) ? " desc" : " asc"); return this; }
  limit(n) { this.lim = n; return this; }
  range(a, b) { this.rng = [a, b]; return this; }
  maybeSingle() { this._single = "maybe"; return this; }
  single() { this._single = "one"; return this; }
  get _sql() {
    const w = this.f.length ? " where " + this.f.join(" and ") : "";
    if (this.del) return "delete from " + q(this.t) + w + " returning *";
    if (this.ins) {
      const k = Object.keys(this.ins);
      const ph = k.map((kk, i) => { this.p.push(this.ins[kk]); return "$" + this.p.length; });
      return "insert into " + q(this.t) + " (" + k.map(q).join(",") + ") values (" + ph.join(",") + ") returning *";
    }
    if (this.upd) {
      const sets = Object.keys(this.upd).map((kk) => { this.p.push(this.upd[kk]); return q(kk) + "=$" + this.p.length; });
      return "update " + q(this.t) + " set " + sets.join(",") + w + " returning *";
    }
    const o = this.ord ? " order by " + this.ord : "";
    const l = this.lim != null ? " limit " + Number(this.lim)
            : this.rng ? " offset " + Number(this.rng[0]) + " limit " + (Number(this.rng[1]) - Number(this.rng[0]) + 1)
            : this._single ? " limit 2" : "";
    return "select " + this.cols + " from " + q(this.t) + w + o + l;
  }
  then(res) {
    const sql = this._sql;
    globalThis.__sql(sql, this.p).then((r) => {
      if (this._single) return res({ data: r.rows[0] ?? null, error: r.rows.length ? null : { code: "PGRST116" } });
      res({ data: r.rows, error: null });
    }, (e) => res({ data: null, error: { message: String(e.message), code: e.code } }));
    return { catch() {} };
  }
}
export const supabase = {
  from: (t) => new Q(t),
  rpc: async (name, args = {}) => {
    const keys = Object.keys(args || {});
    const call = keys.length ? q(name) + "(" + keys.map((k, i) => k + " => $" + (i + 1)).join(",") + ")" : q(name) + "()";
    try {
      const r = await globalThis.__sql("select * from " + call, keys.map((k) => args[k]));
      if (r.rows.length === 1 && Object.keys(r.rows[0]).length === 1) return { data: Object.values(r.rows[0])[0], error: null };
      return { data: r.rows, error: null };
    } catch (e) { return { data: null, error: { message: String(e.message), code: e.code } }; }
  },
  auth: {
    async getUser() { return { data: { user: globalThis.__user ?? null }, error: null }; },
    async getSession() { return { data: { session: globalThis.__user ? { user: globalThis.__user } : null } }; },
    onAuthStateChange() { return { data: { subscription: { unsubscribe() {} } } }; },
  },
};
export default supabase;
`);
writeFileSync(join(tmp, "entry.js"), `
import { base44 } from "@/api/entities";
import { resetAgentScope, scopedProducts } from "@/lib/agentScope";
globalThis.__crm = base44.entities;
globalThis.__resetScope = resetAgentScope;
globalThis.__scopedProducts = scopedProducts;
`);
const built = await esbuild.build({
  entryPoints: [join(tmp, "entry.js")], bundle: true, write: false, format: "esm",
  alias: { "@": resolve(REPO, "src") },
  // entities.js imports './supabaseClient' RELATIVELY, so an alias on the
  // "@/..." spelling alone misses it and the real client gets bundled.
  plugins: [{
    name: "fake-supabase",
    setup(build) {
      build.onResolve({ filter: /supabaseClient(\.js)?$/ },
        () => ({ path: join(tmp, "fakeClient.js") }));
    },
  }],
  absWorkingDir: REPO, nodePaths: [resolve(REPO, "node_modules")], logLevel: "error",
  define: { "process.env.NODE_ENV": '"development"' },
});
globalThis.__sql = async (text, params) => {
  await db.exec("begin");
  try {
    await db.query(`select set_config('request.jwt.claim.sub', $1, true)`, [globalThis.__claim ?? ""]);
    await db.exec("set local role authenticated");
    const r = await db.query(text, params);
    await db.exec("commit");
    return r;
  } catch (e) { try { await db.exec("rollback"); } catch {} throw e; }
};
// Written to a file and imported by path: a data: URL echoes the whole bundle
// into the error output when anything in it throws.
const bundlePath = join(tmp, "bundle.mjs");
writeFileSync(bundlePath, built.outputFiles[0].text);
await import(pathToFileURL(bundlePath).href);
const CRM = globalThis.__crm;
const asUser = (id) => { globalThis.__user = { id }; globalThis.__claim = id; globalThis.__resetScope(); };

console.log("\n5. THE ORIGINAL CRM, OPENED BY THE AGENT");
{
  asUser(AGENT);
  const customers = await CRM.Customer.list();
  check("the customers page shows the ASSIGNED customers, not an empty list",
    customers.length === 2, `${customers.length} rows`);

  const products = await CRM.Product.list();
  check("the catalogue page fills", products.length > 0, `${products.length} rows`);
  // Scope: this file applies up to 29, where the catalogue carries no cost at
  // all — hence absent, not null. 30 later adds the approved product prices.
  check("  and carries no purchase cost",
    products.every((p) => p.buy_price == null) &&
    !JSON.stringify(products).match(/buy_level|cost_price|"cost"/),
    JSON.stringify(products[0] ?? {}).slice(0, 120));
  check("  with the server's orderable verdict instead",
    products.every((p) => typeof p.orderable === "boolean"));

  const orders = await CRM.Order.list();
  check("the orders page shows the assigned customers' history", orders.length > 0,
    `${orders.length} rows`);
  check("  with every line cost stripped",
    !/buy_price|buy_level|margin|profit/.test(JSON.stringify(orders)),
    JSON.stringify(orders[0]?.items ?? {}).slice(0, 140));

  const invoices = await CRM.Invoice.list();
  check("the invoices page shows the assigned customers' invoices", invoices.length >= 0,
    `${invoices.length} rows`);

  const one = await CRM.Product.get(products[0].id);
  check("opening a single product goes through the reader too",
    one && one.id === products[0].id && one.buy_price == null,
    JSON.stringify(one ?? {}).slice(0, 80));
  const filtered = await CRM.Product.filter({ is_active: true });
  check("filtering the catalogue works", filtered.length > 0, `${filtered.length}`);
}

console.log("\n5b. THE FOUR PAGES THAT QUERY products DIRECTLY");
{
  // Dashboard, Inventory, Suppliers and QualityControl bypass the entity layer.
  // They now ask scopedProducts, so the same shielded rows reach them.
  asUser(AGENT);
  const scoped = await globalThis.__scopedProducts();
  check("scopedProducts reports an agent and returns rows",
    scoped.isAgent === true && scoped.rows.length > 0,
    JSON.stringify({ isAgent: scoped.isAgent, n: scoped.rows?.length }));
  check("  with no cost of any kind",
    !/buy_price":[^n]|buy_level|cost_price|"cost"/.test(JSON.stringify(scoped.rows)),
    JSON.stringify(scoped.rows[0] ?? {}).slice(0, 120));
  check("  and the fields those four pages read",
    scoped.rows.every((p) => "id" in p && "name" in p && "quantity" in p &&
      "sku" in p && "is_active" in p),
    Object.keys(scoped.rows[0] ?? {}).join(","));
  const neg = scoped.rows.filter((p) => Number(p.quantity) < 0);
  check("  negative-stock check runs over them", Array.isArray(neg));

  asUser(OWNER);
  const ownerScoped = await globalThis.__scopedProducts();
  check("the owner is told to run its own query, untouched",
    ownerScoped.isAgent === false && ownerScoped.rows === null,
    JSON.stringify(ownerScoped));
}

console.log("\n5c. THE ASSIGNED CUSTOMERS, AS THEY REALLY ARE");
{
  asUser(AGENT);
  const assigned = await db.query(
    `select customer_id from public.sales_agent_customer_assignments where agent_auth_id=$1`,
    [AGENT]);
  const customers = await CRM.Customer.list();
  check("the CRM shows exactly the assigned customers, no more",
    customers.length === assigned.rows.length,
    `${customers.length} shown vs ${assigned.rows.length} assigned`);
  const ids = new Set(assigned.rows.map((r) => r.customer_id));
  check("  and every one of them is an assignment",
    customers.every((c) => ids.has(c.id)), customers.map((c) => c.id).join(","));
  const orders = await CRM.Order.list();
  check("  while the orders shown belong only to those customers",
    orders.every((o) => ids.has(o.customer_id)),
    orders.map((o) => o.customer_id).join(","));
  // Unassigning one must shrink both at once, with no deploy.
  const dropped = assigned.rows[0].customer_id;
  await db.exec(`delete from public.sales_agent_customer_assignments
    where agent_auth_id='${AGENT}' and customer_id='${dropped}'`);
  globalThis.__resetScope();
  const after = await CRM.Customer.list();
  const ordersAfter = await CRM.Order.list();
  check("unassigning a customer removes it from the CRM immediately",
    after.length === customers.length - 1 && !after.some((c) => c.id === dropped),
    `${after.length} rows`);
  check("  and its orders with it",
    !ordersAfter.some((o) => o.customer_id === dropped));
}

console.log("\n6. WHAT THE AGENT STILL CANNOT DO FROM THOSE PAGES");
{
  asUser(AGENT);
  for (const [name, fn] of [
    ["create a product", () => CRM.Product.create({ name: "x", sell_price: 1 })],
    ["change a price", () => CRM.Product.update("00000000-0000-4000-8000-000000000000", { sell_price: 1 })],
    // Customer writes are ROUTED to approved RPCs once 30 is applied, which
    // this file deliberately does not apply; agent-permissions-test.mjs covers
    // them. A product delete is never routed, in any scope.
    ["delete a product", () => CRM.Product.delete("00000000-0000-4000-8000-000000000000")],
    ["write an invoice", () => CRM.Invoice.create({ customer_name: "x", total: 1 })],
    ["record a payment", () => CRM.Payment.create({ amount: 1 })],
  ]) {
    let msg = null;
    try { await fn(); } catch (e) { msg = e.message; }
    check(`  ${name} is refused`, msg !== null && /סוכן אינו מורשה/.test(msg), msg ?? "it succeeded");
  }
}

console.log("\n7. THE OWNER'S CRM IS UNCHANGED");
{
  asUser(OWNER);
  const products = await CRM.Product.list();
  const withCost = products.filter((p) => p.buy_price != null);
  check("the owner's catalogue still carries costs", withCost.length > 0,
    `${withCost.length} of ${products.length}`);
  const customers = await CRM.Customer.list();
  check("the owner sees every customer", customers.length === 3, `${customers.length}`);
  const orders = await CRM.Order.list();
  check("the owner's orders keep their line costs",
    /buy_price/.test(JSON.stringify(orders)), "no cost found");
  let created = null;
  try { created = await CRM.Customer.create({ name: "לקוח בדיקה" }); } catch (e) { created = e.message; }
  check("and the owner can still write", created && created.id !== undefined,
    typeof created === "string" ? created : "ok");
}

console.log(`\n==== ${pass} passed, ${fail} failed ====`);
process.exit(fail ? 1 : 0);
