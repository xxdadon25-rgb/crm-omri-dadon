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

const MIN = ["01", "03", "13", "16", "20"];
const staged = readdirSync(resolve(REPO, "supabase/agent-foundation"))
  .filter(f => f.endsWith("_NOT_APPLIED.sql") && MIN.includes(f.split("_")[0]))
  .sort((a, b) => MIN.indexOf(a.split("_")[0]) - MIN.indexOf(b.split("_")[0]));
for (const f of staged) await step(f.replace("_NOT_APPLIED.sql", ""), R(`supabase/agent-foundation/${f}`));
check("exactly the five staged files were applied", staged.length === 5, String(staged.length));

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
// The bridge: every statement runs as `authenticated` with the caller's claim.
// ---------------------------------------------------------------------------
let CALLER = null;
globalThis.__sql = async (text, params) => {
  await db.exec("begin");
  try {
    await db.query(`select set_config('request.jwt.claim.sub', $1, true)`, [CALLER ?? ""]);
    await db.query(`select set_config('request.jwt.claim.role', 'authenticated', true)`);
    await db.exec("set local role authenticated");
    const res = await db.query(text, params);
    await db.exec("commit");
    return res;
  } catch (e) {
    try { await db.exec("rollback"); } catch {}
    if (process.env.QS_DEBUG) console.log("   [sql error]", String(e.message).split("\n")[0], "|", text.slice(0, 90));
    throw e;
  }
};

if (process.env.QS_DEBUG) {
  for (const [who, id] of [["owner", OWNER], ["agent", AGENT]]) {
    CALLER = id;
    for (const [label, text, params] of [
      ["staff_members", `select "id" from "staff_members" where "auth_user_id" = $1 limit 2`, [id]],
      ["agent profile", `select "auth_user_id" from "sales_agent_profiles" where "auth_user_id" = $1 and "is_active" = $2 limit 2`, [id, true]],
    ]) {
      try { const r = await globalThis.__sql(text, params);
        console.log(`   [probe] ${who} ${label}: ${r.rows.length} row(s)`); }
      catch (e) { console.log(`   [probe] ${who} ${label}: ERROR ${String(e.message).split("\n")[0]}`); }
    }
  }
  CALLER = null;
}

// ---------------------------------------------------------------------------
console.log("\n2. THE APPLICATION, with the real router and the real guard");
// ---------------------------------------------------------------------------
const tmp = mkdtempSync(join(tmpdir(), "qs-agent-login-"));
const entry = join(tmp, "entry.jsx");
writeFileSync(entry, `
import React from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter, Routes, Route, Navigate } from "react-router-dom";
import { AuthProvider, useAuth } from "@/lib/AuthContext";
import ProtectedRoute from "@/components/ProtectedRoute";

// A stand-in for the pages, so the test is about ROUTING and the ROLE, not
// about what any screen renders. The real ProtectedRoute, the real
// canAccessCrmRoute and the real AuthContext are all used unchanged.
const Where = ({ name }) => {
  const { crmRole } = useAuth();
  return React.createElement("div", { id: "where", "data-role": String(crmRole) }, name);
};
window.__render = (path) => {
  createRoot(document.getElementById("root")).render(
    React.createElement(AuthProvider, null,
      React.createElement(MemoryRouter, { initialEntries: [path] },
        React.createElement(Routes, null,
          React.createElement(Route, { path: "/login", element: React.createElement(Where, { name: "LOGIN" }) }),
          React.createElement(Route, { path: "/portal/login", element: React.createElement(Where, { name: "PORTAL-LOGIN" }) }),
          React.createElement(Route, { path: "/reset-password", element: React.createElement(Where, { name: "RESET" }) }),
          React.createElement(Route, {
            element: React.createElement(ProtectedRoute, {
              unauthenticatedElement: React.createElement(Navigate, { to: "/login", replace: true }) }) },
            React.createElement(Route, { path: "/", element: React.createElement(Where, { name: "CRM-DASHBOARD" }) }),
            React.createElement(Route, { path: "/invoices", element: React.createElement(Where, { name: "CRM-INVOICES" }) }),
            React.createElement(Route, { path: "/agent-dashboard", element: React.createElement(Where, { name: "AGENT-DASHBOARD" }) }),
            React.createElement(Route, { path: "/agent-orders", element: React.createElement(Where, { name: "AGENT-ORDERS" }) }),
          React.createElement(Route, { path: "/settings", element: React.createElement(Where, { name: "CRM-SETTINGS" }) }),
          ),
        ))));
};
`);
const bundle = await esbuild.build({
  entryPoints: [entry], bundle: true, write: false, format: "iife", jsx: "automatic",
  loader: { ".js": "jsx" },
  define: {
    "process.env.NODE_ENV": '"development"',
    // The agent feature flag, ON for this isolated run only.
    "import.meta.env.VITE_ENABLE_SALES_AGENTS": '"true"',
    "import.meta.env.MODE": '"test"',
    "import.meta.env.DEV": "true",
    "import.meta.env.PROD": "false",
  },
  alias: {
    "@/api/supabaseClient": resolve(HERE, "fake-postgrest.js"),
    "@": resolve(REPO, "src"),
  },
  absWorkingDir: REPO, nodePaths: [resolve(REPO, "node_modules")], logLevel: "error",
});
const code = bundle.outputFiles[0].text;

const land = async (userId, path = "/") => {
  CALLER = userId;
  const dom = new JSDOM(`<!doctype html><html><body><div id="root"></div></body></html>`,
    { url: "http://localhost/" + path.replace(/^\//, ""), runScripts: "outside-only" });
  const w = dom.window;
  w.__session = userId ? { user: { id: userId, email: userId + "@local.test" } } : null;
  // The bundle runs INSIDE jsdom, where globalThis is the window — so the
  // bridge has to live there, not on Node's global.
  w.__sql = (text, params) => globalThis.__sql(text, params);
  globalThis.window = w; globalThis.document = w.document;
  if (process.env.QS_DEBUG) { w.console = console; w.__qsDebug = true; w.__qsLog = (m) => console.log("   [app]", m); }
  w.eval(code);
  w.__render(path);
  for (let i = 0; i < 120; i++) {
    const el = w.document.getElementById("where");
    if (el) return { at: el.textContent, role: el.getAttribute("data-role") };
    await new Promise((r) => w.setTimeout(r, 1));
  }
  return { at: "(never settled)", role: null };
};

// ---------------------------------------------------------------------------
console.log("\n3. WHERE EACH ACCOUNT LANDS");
// ---------------------------------------------------------------------------
// The agent now works in the ORIGINAL CRM, so "/" is the CRM dashboard — the
// same page the owner sees, filled from the owner's data through the shielded
// readers. The dedicated agent screens remain reachable as well.
const agent = await land(AGENT, "/");
check("THE AGENT REACHES THE CRM", agent.at === "CRM-DASHBOARD", `${agent.at} (role ${agent.role})`);
check("  and its role came from the profile row", agent.role === "agent", String(agent.role));

const agentDeep = await land(AGENT, "/agent-orders");
check("the agent may open its own order screen", agentDeep.at === "AGENT-ORDERS", agentDeep.at);

const agentInv = await land(AGENT, "/invoices");
check("the agent may open the CRM's invoices page", agentInv.at === "CRM-INVOICES", agentInv.at);
// What it sees there is decided by the agent policies, and its sensitive
// operations are refused by the entity layer — covered by crm-as-agent-test.
const agentSettings = await land(AGENT, "/settings");
check("  but a manager-only page still bounces it", agentSettings.at !== "CRM-SETTINGS",
  agentSettings.at);

const owner = await land(OWNER, "/");
check("THE OWNER STILL REACHES THE CRM", owner.at === "CRM-DASHBOARD", `${owner.at} (role ${owner.role})`);
check("  as manager, from the staff_members row", owner.role === "manager", String(owner.role));
const ownerInv = await land(OWNER, "/invoices");
check("  and every CRM page stays open to the owner", ownerInv.at === "CRM-INVOICES", ownerInv.at);

const nobody = await land(NOBODY, "/");
check("an account with NO record reaches nothing", nobody.at === "PORTAL-LOGIN", nobody.at);
const anon = await land(null, "/");
check("no session goes to the login page", anon.at === "LOGIN", anon.at);

// ---------------------------------------------------------------------------
console.log("\n4. REVOCATION IS A ROW, NOT A DEPLOY");
// ---------------------------------------------------------------------------
await db.exec(`update public.sales_agent_profiles set is_active = false where auth_user_id = '${AGENT}';`);
const revoked = await land(AGENT, "/");
check("deactivating the profile removes access immediately", revoked.at === "PORTAL-LOGIN",
  `${revoked.at} (role ${revoked.role})`);
await db.exec(`update public.sales_agent_profiles set is_active = true where auth_user_id = '${AGENT}';`);
const back = await land(AGENT, "/");
check("  and re-activating restores it", back.at === "CRM-DASHBOARD", back.at);

console.log(`\n==== ${pass} passed, ${fail} failed ====`);
process.exit(fail ? 1 : 0);
