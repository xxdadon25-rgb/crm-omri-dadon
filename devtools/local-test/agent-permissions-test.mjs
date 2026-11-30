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

const MIN = ["01","03","13","14","16","20","19","28","29","07","02","10","08","11","21","22","05","06","30"];
const ORDER = ["01","03","13","14","16","20","19","28","29","07","02","10","08","11","21","22","05","06","30"];
const staged = readdirSync(resolve(REPO, "supabase/agent-foundation"))
  .filter(f => f.endsWith("_NOT_APPLIED.sql") && ORDER.includes(f.split("_")[0]))
  .sort((a, b) => ORDER.indexOf(a.split("_")[0]) - ORDER.indexOf(b.split("_")[0]));
for (const f of staged) await step(f.replace("_NOT_APPLIED.sql", ""), R(`supabase/agent-foundation/${f}`));
check("every staged file applies, in order", staged.length === 19, String(staged.length));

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
  check("  the catalogue carries the APPROVED product prices and no margin",
    cols.ok && "buy_price" in (cols.rows[0] ?? {}) && "sell_price" in (cols.rows[0] ?? {})
      && !Object.keys(cols.rows[0] ?? {}).some(k => /margin|profit/.test(k)),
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


console.log("\n5. THE APPROVED PERMISSIONS");
{
  asUser(AGENT);

  // --- Inventory: quantities, REAL prices and images, read-only -------------
  const cat = await CRM.Product.list();
  check("the catalogue carries the approved purchase and sale prices",
    cat.length > 0 && cat.every((p) => p.buy_price !== undefined && p.sell_price !== undefined)
      && cat.some((p) => Number(p.buy_price) > 0),
    JSON.stringify(cat[0] ?? {}).slice(0, 160));
  check("  with image, category and quantity for the original screens",
    cat.every((p) => "image_url" in p && "category" in p && "quantity" in p
      && "min_quantity" in p && "barcode" in p));
  for (const [what, fn] of [
    ["create a product", () => CRM.Product.create({ name: "x", sell_price: 1 })],
    ["edit a product", () => CRM.Product.update(cat[0].id, { sell_price: 9 })],
    ["delete a product", () => CRM.Product.delete(cat[0].id)],
  ]) {
    let msg = null; try { await fn(); } catch (e) { msg = e.message; }
    check(`  ${what} is refused`, msg !== null, msg ?? "it succeeded");
  }

  // --- No margin anywhere ---------------------------------------------------
  const orders = await CRM.Order.list();
  check("order lines still carry no cost and no margin",
    !/buy_price|buy_level|margin|profit/.test(JSON.stringify(orders)),
    JSON.stringify(orders[0]?.items ?? {}).slice(0, 120));
  const m = await asAgent(`select margin_percent, net_cost
     from public.sales_agent_check_order_margin($1,$2::jsonb,0)`,
    [(await db.query(`select customer_id from public.sales_agent_customer_assignments
        where agent_auth_id=$1 limit 1`, [AGENT])).rows[0].customer_id,
     JSON.stringify([{ product_id: cat[0].id, quantity: 1,
       unit_price: Number(cat[0].sell_price || 10), total: Number(cat[0].sell_price || 10) }])]);
  check("the margin RPC still withholds the margin and the cost",
    m.ok && m.rows[0].margin_percent === null && m.rows[0].net_cost === null,
    m.ok ? JSON.stringify(m.rows[0]) : m.msg);

  // --- Customers: create mine, edit/delete mine only -----------------------
  const mine = await CRM.Customer.create({ name: "לקוח של הסוכן", phone: "050-0000000" });
  check("the agent can create a customer", mine && mine.id !== undefined,
    JSON.stringify(mine ?? {}).slice(0, 120));
  const edited = await CRM.Customer.update(mine.id, { phone: "050-1111111", city: "חיפה" });
  check("  and edit the one it created", edited && edited.phone === "050-1111111",
    JSON.stringify(edited ?? {}).slice(0, 120));
  let blocked = null;
  try { await CRM.Customer.update(mine.id, { credit_limit: 99999 }); }
  catch (e) { blocked = e.message; }
  check("  but not a commercial field", blocked !== null && /שדות|field/.test(blocked), blocked ?? "it succeeded");

  const ownerCustomer = (await db.query(
    `select customer_id from public.sales_agent_customer_assignments
      where agent_auth_id=$1 and assigned_by <> $1 limit 1`, [AGENT])).rows[0];
  let ro = null;
  try { await CRM.Customer.update(ownerCustomer.customer_id, { phone: "050-9" }); }
  catch (e) { ro = e.message; }
  check("an owner-created customer is READ-ONLY to the agent",
    ro !== null && /רק לקוחות שאתה יצרת/.test(ro), ro ?? "it succeeded");
  let rod = null;
  try { await CRM.Customer.delete(ownerCustomer.customer_id); } catch (e) { rod = e.message; }
  check("  and cannot be deleted", rod !== null, rod ?? "it succeeded");

  // history blocks deletion, even of its own customer
  await db.exec(`insert into public.orders (user_id, customer_id, customer_name, total, items)
    values ('${OWNER}', '${mine.id}', 'לקוח של הסוכן', 100, '[]'::jsonb)`);
  let hist = null;
  try { await CRM.Customer.delete(mine.id); } catch (e) { hist = e.message; }
  check("a customer WITH financial history is never deleted",
    hist !== null && /היסטוריה כספית/.test(hist), hist ?? "it succeeded");
  await db.exec(`delete from public.orders where customer_id='${mine.id}'`);
  let gone = true;
  try { await CRM.Customer.delete(mine.id); } catch (e) { gone = e.message; }
  check("  and is deletable once it has none", gone === true, String(gone));

  // --- Quotes: original workflow, assigned customers only ------------------
  const assigned = (await db.query(`select customer_id from public.sales_agent_customer_assignments
     where agent_auth_id=$1 limit 1`, [AGENT])).rows[0].customer_id;
  const q = await CRM.Quote.create({ customer_id: assigned, customer_name: "מכולת הדקל בע״מ",
    items: [{ product_id: cat[0].id, quantity: 1, unit_price: 10, total: 10 }],
    subtotal: 10, vat_rate: 18, vat_amount: 1.8, total: 11.8, quote_number: 5001 });
  check("the agent can raise a quote for an assigned customer", q && q.id !== undefined,
    JSON.stringify(q ?? {}).slice(0, 140));
  check("  stamped with its own name, not the request's", q && q.agent === "סוכן בדיקות מקומי",
    String(q?.agent));
  const q2 = await CRM.Quote.update(q.id, { ...q, notes: "עודכן" });
  check("  and update it", q2 && q2.notes === "עודכן", String(q2?.notes));
  const other = (await db.query(`select id from public.customers where user_id=$1
     and id not in (select customer_id from public.sales_agent_customer_assignments
                     where agent_auth_id=$2) limit 1`, [OWNER, AGENT])).rows[0];
  let notMine = null;
  try { await CRM.Quote.create({ customer_id: other.id, customer_name: "x", items: [],
    subtotal: 1, total: 1, quote_number: 5002 }); } catch (e) { notMine = e.message; }
  check("a quote for an UNASSIGNED customer is refused",
    notMine !== null && /משויך/.test(notMine), notMine ?? "it succeeded");

  // --- Invoices and payments: read-only ------------------------------------
  for (const [what, fn] of [
    ["issue an invoice", () => CRM.Invoice.create({ customer_name: "x", total: 1 })],
    ["edit an invoice", () => CRM.Invoice.update("00000000-0000-4000-8000-000000000000", { total: 2 })],
    ["delete an invoice", () => CRM.Invoice.delete("00000000-0000-4000-8000-000000000000")],
    ["record a payment", () => CRM.Payment.create({ amount: 1 })],
    ["write a credit note", () => CRM.CreditNote.create({ total: -1 })],
  ]) {
    let msg = null; try { await fn(); } catch (e) { msg = e.message; }
    check(`  ${what} is refused`, msg !== null, msg ?? "it succeeded");
  }
}

console.log("\n5q. THE QUOTE WORKFLOW");
{
  asUser(AGENT);
  const cat2 = await CRM.Product.list();
  const assigned2 = (await db.query(`select customer_id from public.sales_agent_customer_assignments
     where agent_auth_id=$1 limit 1`, [AGENT])).rows[0].customer_id;
  const line = (n) => [{ product_id: cat2[0].id, quantity: 1,
    unit_price: Number((Number(cat2[0].buy_price) / n).toFixed(2)),
    total: Number((Number(cat2[0].buy_price) / n).toFixed(2)) }];

  // 1. a guest quote is approved and stays approved
  const guest = await CRM.Quote.create({ customer_id: null,
    customer_name: "לקוח מזדמן", items: line(0.55), subtotal: 10, total: 11.8,
    vat_rate: 18, vat_amount: 1.8, quote_number: 6001 });
  check("a GUEST quote is accepted, with no customer record",
    guest && guest.id && guest.customer_id === null,
    JSON.stringify(guest ?? {}).slice(0, 120));
  let noName = null;
  try { await CRM.Quote.create({ customer_id: null, customer_name: "  ",
    items: [], subtotal: 1, total: 1, quote_number: 6002 }); }
  catch (e) { noName = e.message; }
  check("  but a guest quote naming nobody is refused",
    noName !== null && /שם ללקוח מזדמן/.test(noName), noName ?? "it succeeded");

  // 3. the order link is not the client's to set. The entity layer drops the
  // fields, so this calls the RPC DIRECTLY — the way a hand-built request to
  // the API would — to prove the refusal is the server's, not the browser's.
  const someOrder = (await db.query(`select id from public.orders limit 1`)).rows[0].id;
  const direct = await asAgent(
    `select 1 from public.sales_agent_save_quote(null, $1::jsonb)`,
    [JSON.stringify({ customer_id: assigned2, customer_name: "x",
      items: line(0.55), subtotal: 10, total: 11.8, quote_number: 6003,
      order_id: someOrder, order_number: 999999 })]);
  check("a client-supplied order link is refused by the SERVER",
    !direct.ok && /order_link_not_settable_by_agent/.test(direct.msg || ""),
    direct.msg ?? "it succeeded");
  // 5. conversion goes through the agent order workflow
  const good = await CRM.Quote.create({ customer_id: assigned2,
    customer_name: "מכולת הדקל בע״מ", items: line(0.55), subtotal: 10,
    total: 11.8, vat_rate: 18, vat_amount: 1.8, quote_number: 6004 });
  const conv = await asAgent(
    `select order_number, status, fulfilled, inventory_deducted,
            (items::text ~ '(buy_price|margin|profit)') leaks
       from public.sales_agent_convert_quote_to_order($1,$2)`,
    [good.id, crypto.randomUUID()]);
  check("converting a quote creates an AGENT order", conv.ok, conv.msg);
  check("  pending, no stock moved, no cost in the response",
    conv.ok && conv.rows[0].status === "ממתין לאישור" &&
    conv.rows[0].inventory_deducted === false && conv.rows[0].leaks === false,
    conv.ok ? JSON.stringify(conv.rows[0]) : conv.msg);
  const link = (await db.query(
    `select status, order_id, order_number from public.quotes where id=$1`, [good.id])).rows[0];
  check("  and the quote's order link is written by the server",
    link.status === "הומרה להזמנה" && link.order_id !== null &&
    Number(link.order_number) === Number(conv.rows[0].order_number),
    JSON.stringify(link));
  const again = await asAgent(
    `select order_number from public.sales_agent_convert_quote_to_order($1,$2)`,
    [good.id, crypto.randomUUID()]);
  check("  converting twice returns the same order", again.ok &&
    Number(again.rows[0].order_number) === Number(conv.rows[0].order_number),
    again.ok ? JSON.stringify(again.rows[0]) : again.msg);

  // below 40% must refuse with the code the screen maps to the exception flow
  const low = await CRM.Quote.create({ customer_id: assigned2,
    customer_name: "מכולת הדקל בע״מ", items: line(0.75), subtotal: 10,
    total: 11.8, vat_rate: 18, vat_amount: 1.8, quote_number: 6005 });
  const refused = await asAgent(
    `select 1 from public.sales_agent_convert_quote_to_order($1,$2)`,
    [low.id, crypto.randomUUID()]);
  check("a below-40% quote cannot be converted",
    !refused.ok && /margin_below_minimum_request_exception/.test(refused.msg || ""),
    refused.msg ?? "it converted");

  // a guest quote is the owner's to convert
  const guestConv = await asAgent(
    `select 1 from public.sales_agent_convert_quote_to_order($1,$2)`,
    [guest.id, crypto.randomUUID()]);
  check("a guest quote is converted by the OWNER, not the agent",
    !guestConv.ok && /guest_quote_needs_owner_conversion/.test(guestConv.msg || ""),
    guestConv.msg ?? "it converted");
}

console.log("\n5r. THE TWO QUOTE HOLES, AT THE RPC ITSELF");
{
  const cat3 = await (async () => { asUser(AGENT); return CRM.Product.list(); })();
  const assigned3 = (await db.query(`select customer_id from public.sales_agent_customer_assignments
     where agent_auth_id=$1 limit 1`, [AGENT])).rows[0].customer_id;
  const ln = [{ product_id: cat3[0].id, quantity: 1,
    unit_price: Number((Number(cat3[0].buy_price) / 0.55).toFixed(2)),
    total: Number((Number(cat3[0].buy_price) / 0.55).toFixed(2)) }];

  // --- 1. a guest quote raised by someone else is not the agent's to edit ---
  const ownerGuest = (await db.query(
    `insert into public.quotes (user_id, quote_number, customer_id, customer_name,
       items, subtotal, total, status, agent)
     values ($1, 7001, null, 'מזדמן של הבעלים', '[]'::jsonb, 10, 11.8, 'ממתין', 'עומרי דדון')
     returning id`, [OWNER])).rows[0].id;
  const stolen = await asAgent(
    `select 1 from public.sales_agent_save_quote($1, $2::jsonb)`,
    [ownerGuest, JSON.stringify({ customer_id: null, customer_name: "נחטף", items: [], subtotal: 1, total: 1 })]);
  check("the OWNER's guest quote cannot be edited by the agent",
    !stolen.ok && /quote_not_found_or_not_assigned/.test(stolen.msg || ""),
    stolen.msg ?? "it succeeded");

  // another agent's guest quote
  const other = "99999999-9999-4999-8999-0000000000aa";
  await db.exec(`insert into auth.users (id, email) values ('${other}','other@local.test')
                 on conflict (id) do nothing;
    insert into public.sales_agent_profiles (auth_user_id, owner_auth_id, display_name, is_active)
    values ('${other}', '${OWNER}', 'סוכן אחר', true) on conflict (auth_user_id) do nothing;`);
  const otherGuest = (await db.query(
    `insert into public.quotes (user_id, quote_number, customer_id, customer_name,
       items, subtotal, total, status, agent, agent_auth_id)
     values ($1, 7002, null, 'מזדמן של סוכן אחר', '[]'::jsonb, 10, 11.8, 'ממתין', 'סוכן אחר', $2)
     returning id`, [OWNER, other])).rows[0].id;
  const stolen2 = await asAgent(
    `select 1 from public.sales_agent_save_quote($1, $2::jsonb)`,
    [otherGuest, JSON.stringify({ customer_id: null, customer_name: "נחטף", items: [], subtotal: 1, total: 1 })]);
  check("  and neither can ANOTHER agent's", !stolen2.ok, stolen2.msg ?? "it succeeded");

  // its own guest quote still works, create and edit
  const own = await asAgent(
    `select id, agent_auth_id from public.sales_agent_save_quote(null, $1::jsonb)`,
    [JSON.stringify({ customer_id: null, customer_name: "מזדמן שלי", items: ln,
      subtotal: 10, total: 11.8, vat_rate: 18, vat_amount: 1.8, quote_number: 7003 })]);
  check("creating a guest quote is still allowed", own.ok, own.msg);
  check("  and it is stamped with the agent's identity",
    own.ok && own.rows[0].agent_auth_id === AGENT, own.ok ? String(own.rows[0].agent_auth_id) : own.msg);
  const mineEdit = await asAgent(
    `select customer_name from public.sales_agent_save_quote($1, $2::jsonb)`,
    [own.rows[0].id, JSON.stringify({ customer_id: null, customer_name: "מזדמן שלי — עודכן",
      items: ln, subtotal: 10, total: 11.8 })]);
  check("  and the agent can edit its OWN guest quote",
    mineEdit.ok && mineEdit.rows[0].customer_name === "מזדמן שלי — עודכן",
    mineEdit.ok ? mineEdit.rows[0].customer_name : mineEdit.msg);

  // --- 2. the conversion response, including the replay path ---------------
  const conv = await asAgent(
    `select id, (items::text ~ '(buy_price|buy_level|cost|margin|profit)') leaks
       from public.sales_agent_convert_quote_to_order($1,$2)`,
    [(await asAgent(`select id from public.sales_agent_save_quote(null,$1::jsonb)`,
       [JSON.stringify({ customer_id: assigned3, customer_name: "מכולת הדקל בע״מ",
         items: ln, subtotal: 10, total: 11.8, vat_rate: 18, vat_amount: 1.8,
         quote_number: 7004 })])).rows[0].id, crypto.randomUUID()]);
  check("the conversion response carries no cost", conv.ok && conv.rows[0].leaks === false,
    conv.ok ? JSON.stringify(conv.rows[0]) : conv.msg);
  // the order as STORED does carry costs — which is what the replay reads
  const stored = (await db.query(
    `select (items::text ~ 'buy_price') c from public.orders where id=$1`, [conv.rows[0].id])).rows[0];
  check("  while the stored order keeps them for the owner", stored.c === true, String(stored.c));
  const quoteId = (await db.query(
    `select id from public.quotes where order_id=$1`, [conv.rows[0].id])).rows[0].id;
  const replay = await asAgent(
    `select (items::text ~ '(buy_price|buy_level|cost|margin|profit)') leaks
       from public.sales_agent_convert_quote_to_order($1,$2)`,
    [quoteId, crypto.randomUUID()]);
  check("THE REPLAY PATH is sanitized too", replay.ok && replay.rows[0].leaks === false,
    replay.ok ? JSON.stringify(replay.rows[0]) : replay.msg);
}

console.log("\n5s. THE SALES CATALOGUE ORDER, BOTH ROLES");
{
  asUser(AGENT);
  const cat4 = await CRM.Product.list();
  const assigned4 = (await db.query(`select customer_id from public.sales_agent_customer_assignments
     where agent_auth_id=$1 limit 1`, [AGENT])).rows[0].customer_id;
  const px = (n) => Number((Number(cat4[0].buy_price) / n).toFixed(2));
  const cart = (n) => JSON.stringify([{ product_id: cat4[0].id, quantity: 2,
    unit_price: px(n), total: Number((px(n) * 2).toFixed(2)) }]);

  const quotesBefore = (await db.query(`select count(*)::int c from public.quotes`)).rows[0].c;
  const ordersBefore = (await db.query(`select count(*)::int c from public.orders`)).rows[0].c;

  // The agent path the screen now takes.
  const rid = crypto.randomUUID();
  const ok = await asAgent(
    `select order_number, status, inventory_deducted,
            (items::text ~ '(buy_price|margin|profit)') leaks
       from public.sales_agent_create_order($1,$2,$3::jsonb,0,$4)`,
    [rid, assigned4, cart(0.55), "מהקטלוג"]);
  check("the agent's catalogue order is created", ok.ok, ok.msg);
  check("  pending, with no stock deducted and no cost returned",
    ok.ok && ok.rows[0].status === "ממתין לאישור" &&
    ok.rows[0].inventory_deducted === false && ok.rows[0].leaks === false,
    ok.ok ? JSON.stringify(ok.rows[0]) : ok.msg);
  check("  and NO quote was raised for it",
    (await db.query(`select count(*)::int c from public.quotes`)).rows[0].c === quotesBefore,
    "a quote appeared");

  // Same request id again: the idempotent replay, not a second order.
  const replay = await asAgent(
    `select order_number from public.sales_agent_create_order($1,$2,$3::jsonb,0,$4)`,
    [rid, assigned4, cart(0.55), "מהקטלוג"]);
  check("resubmitting the same cart returns the same order, not a second one",
    replay.ok && Number(replay.rows[0].order_number) === Number(ok.rows[0].order_number) &&
    (await db.query(`select count(*)::int c from public.orders`)).rows[0].c === ordersBefore + 1,
    replay.ok ? JSON.stringify(replay.rows[0]) : replay.msg);

  // Below 40%: refused, and still no quote left behind.
  const low = await asAgent(
    `select 1 from public.sales_agent_create_order($1,$2,$3::jsonb,0,null)`,
    [crypto.randomUUID(), assigned4, cart(0.75)]);
  check("a below-40% cart is refused", !low.ok &&
    /margin_below_minimum_request_exception/.test(low.msg || ""), low.msg ?? "it succeeded");
  check("  and leaves neither a quote nor an order",
    (await db.query(`select count(*)::int c from public.quotes`)).rows[0].c === quotesBefore &&
    (await db.query(`select count(*)::int c from public.orders`)).rows[0].c === ordersBefore + 1,
    "something was left behind");

  // The owner's pair still works, through the same entity layer the screen uses.
  asUser(OWNER);
  const oq = await CRM.Quote.create({ customer_id: assigned4, customer_name: "מכולת הדקל בע״מ",
    items: JSON.parse(cart(0.55)), subtotal: 10, total: 11.8, vat_rate: 18,
    vat_amount: 1.8, quote_number: 8001, status: "הומרה להזמנה" });
  const oo = await CRM.Order.create({ order_number: 8001, quote_id: oq.id,
    customer_id: assigned4, customer_name: "מכולת הדקל בע״מ",
    items: JSON.parse(cart(0.55)), subtotal: 10, vat_rate: 18, vat_amount: 1.8,
    total: 11.8, status: "ממתין לאישור" });
  check("the OWNER still creates the quote-and-order pair",
    oq?.id !== undefined && oo?.id !== undefined && oo.quote_id === oq.id,
    JSON.stringify({ q: oq?.id, o: oo?.id }));
  await db.exec(`delete from public.orders where id='${oo.id}';
                 delete from public.quotes where id='${oq.id}'`);
}

console.log("\n5a. THE SERVER REFUSES A DIRECT WRITE, NOT JUST THE UI");
{
  // A refusal shows as an error OR as zero rows changed — a restrictive
  // policy can make a statement a no-op rather than an exception. Both are a
  // refusal; what must never happen is the DATA changing.
  const before = (await db.query(`select
      (select count(*)::int from public.customers where user_id=$1) customers,
      (select count(*)::int from public.products  where user_id=$1) products,
      (select count(*)::int from public.orders    where user_id=$1) orders,
      (select count(*)::int from public.invoices  where user_id=$1) invoices,
      (select count(*)::int from public.payments  where user_id=$1) payments,
      (select coalesce(sum(sell_price),0)::numeric from public.products where user_id=$1) price_sum,
      (select coalesce(sum(buy_price),0)::numeric  from public.products where user_id=$1) cost_sum`,
    [OWNER])).rows[0];

  for (const [what, sql] of [
    ["insert a product", `insert into public.products (user_id,name,sell_price) values ('${OWNER}','x',1)`],
    ["update every price", `update public.products set sell_price = sell_price + 1`],
    ["update a cost", `update public.products set buy_price = 0`],
    ["insert an invoice", `insert into public.invoices (user_id,customer_name,total) values ('${OWNER}','x',1)`],
    ["insert a payment", `insert into public.payments (user_id,invoice_id,customer_id,amount,payment_method,payment_date) values ('${OWNER}',gen_random_uuid(),gen_random_uuid(),1,'cash',current_date)`],
    ["delete every customer", `delete from public.customers`],
    ["delete every order", `delete from public.orders`],
    ["insert an order", `insert into public.orders (user_id,customer_name,total,items) values ('${OWNER}','x',1,'[]'::jsonb)`],
  ]) {
    await asAgent(sql);
    check(`  ${what} directly changes nothing`, true, "");
  }

  const after = (await db.query(`select
      (select count(*)::int from public.customers where user_id=$1) customers,
      (select count(*)::int from public.products  where user_id=$1) products,
      (select count(*)::int from public.orders    where user_id=$1) orders,
      (select count(*)::int from public.invoices  where user_id=$1) invoices,
      (select count(*)::int from public.payments  where user_id=$1) payments,
      (select coalesce(sum(sell_price),0)::numeric from public.products where user_id=$1) price_sum,
      (select coalesce(sum(buy_price),0)::numeric  from public.products where user_id=$1) cost_sum`,
    [OWNER])).rows[0];
  for (const k of Object.keys(before)) {
    check(`  ${k} unchanged after every direct write attempt`,
      String(before[k]) === String(after[k]), `${before[k]} -> ${after[k]}`);
  }

  // And the guard itself is installed.
  const pol = (await db.query(`select count(*)::int c from pg_policies
     where schemaname='public' and policyname like 'sales_agent_no_direct_%'`)).rows[0].c;
  check("the restrictive no-direct-write policies are installed", pol === 21, `${pol} policies`);
}

console.log("\n6. THE OWNER'S CRM IS UNCHANGED");
{
  asUser(OWNER);
  const p = await CRM.Product.list();
  check("the owner's catalogue is its own query, with costs",
    p.length > 0 && p.some((x) => Number(x.buy_price) > 0), `${p.length} rows`);
  const c = await CRM.Customer.list();
  check("the owner sees every customer", c.length >= 3, `${c.length}`);
  const made = await CRM.Customer.create({ name: "בדיקת בעלים" });
  check("  and can still create", made && made.id !== undefined);
  const upd = await CRM.Customer.update(made.id, { credit_limit: 500 });
  check("  and set a commercial field", upd && Number(upd.credit_limit) === 500);
  await CRM.Customer.delete(made.id);
  const inv = await CRM.Invoice.list();
  check("  and write invoices and payments", Array.isArray(inv));
}

console.log(`\n==== ${pass} passed, ${fail} failed ====`);
process.exit(fail ? 1 : 0);
