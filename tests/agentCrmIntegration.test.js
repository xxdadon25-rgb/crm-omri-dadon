// THE AGENT INSIDE THE ORIGINAL CRM.
//
// The integration is one adapter, not a second application: the CRM's shared
// entity layer asks agentScope whose rows it is reading and whether the table
// has to come through a shielded reader. These checks pin the three things
// that make that safe, in the place each one lives.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  AGENT_FORBIDDEN_ROUTE_PATHS, canAccessCrmRoute, permittedNavigationGroups,
} from "../src/lib/agentPermissions.js";

const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");
const entities = read("src/api/entities.js");
const scope = read("src/lib/agentScope.js");
const modal = read("src/components/orders/OrderCreateModal.jsx");

test("the entity layer reads the OWNER's rows for an agent, not the agent's", () => {
  // The single filter that made every CRM page empty for an agent.
  assert.doesNotMatch(entities, /\.eq\('user_id', user\?\.id\)\.order/);
  assert.match(entities, /const scopedTo = await scopeUserId\(\);/);
  assert.match(entities, /\.eq\('user_id', scopedTo\)/);
  // And the scope comes from a server row, never from the browser.
  assert.match(scope, /\.from\("sales_agent_profiles"\)/);
  assert.match(scope, /\.eq\("is_active", true\)/);
  assert.match(scope, /if \(error \|\| !data\) return \{ userId: user\.id, isAgent: false/);
});

test("cost-bearing tables are served only through the shielded readers", () => {
  assert.match(scope, /const COST_BEARING = new Set\(\["products", "orders"\]\)/);
  assert.match(scope, /sales_agent_catalog/);
  assert.match(scope, /sales_agent_order_history/);
  // list, filter and get all honour it — a page that slipped through would
  // hit the table directly and get nothing, or a cost.
  assert.equal((entities.match(/mustUseReader\(tableName\)/g) || []).length, 3);
  // Nothing in the adapter asks for a cost column.
  assert.doesNotMatch(scope, /select\([^)]*buy_price/);
});

test("an agent's writes are refused in words, in every mutating method", () => {
  for (const op of ["create", "update", "delete"]) {
    assert.match(entities, new RegExp(`async ${op}\\([^)]*\\) \\{[\\s\\S]{0,200}refuseAgentWrite`),
      `${op}() does not refuse an agent`);
  }
  assert.match(scope, /AGENT_WRITE_FORBIDDEN/);
  // The refusal is a message, not the security boundary, and says so.
  assert.match(scope, /The database already refuses them/);
});

test("the agent order form saves through the agent RPC, not the owner's", () => {
  assert.match(modal, /crmRole === "agent"/);
  assert.match(modal, /supabase\.rpc\("sales_agent_create_order"/);
  // The owner's path is still there, unchanged, for the owner.
  assert.match(modal, /supabase\.rpc\("create_order_with_inventory"/);
  // Below 40% the agent is told to ask for approval rather than shown a raw error.
  assert.match(modal, /margin_below_minimum_request_exception/);
  // An agent neither stamps the attribution nor marks an order supplied.
  assert.match(modal, /!isAgent && !form\.agent/);
  assert.match(modal, /!isAgent && form\.fulfilled === null/);
});

test("the four pages that query products directly go through scopedProducts", () => {
  // They bypass the entity layer, so the adapter has to be asked by name.
  for (const page of ["src/pages/Dashboard.jsx", "src/pages/Inventory.jsx",
                      "src/pages/Suppliers.jsx", "src/pages/QualityControl.jsx"]) {
    const src = read(page);
    assert.match(src, /scopedProducts/, `${page} still reads products unscoped`);
    assert.match(src, /from "@\/lib\/agentScope"/, page);
  }
  // Inventory must feed the screen's own pipeline, not return early from a
  // function whose job is to set state.
  const inv = read("src/pages/Inventory.jsx");
  assert.match(inv, /agentMatchCount/);
  assert.doesNotMatch(inv, /return matches\.slice/);
  // QualityControl's order check uses the agent's own reader.
  assert.match(read("src/pages/QualityControl.jsx"),
    /sales_agent_order_history/);
  assert.match(scope, /export async function scopedProducts/);
});

test("the sidebar is the owner's sidebar, with the agent's own group appended", () => {
  const sidebar = read("src/components/layout/Sidebar.jsx");
  // It used to be REPLACED by a five-item agent menu.
  assert.match(sidebar, /\[\.\.\.permittedNavigationGroups\(navGroups, crmRole\), agentOwnGroup\]/);
  assert.match(sidebar, /THE AGENT GETS THE OWNER'S SIDEBAR/);
  // The agent's own screens are still offered, as their own group.
  for (const p of ["/agent-dashboard", "/agent-orders", "/agent-customers",
                   "/agent-collections", "/agent-commissions"]) {
    assert.ok(sidebar.includes(p), p);
  }
});

test("the agent gets the owner's CRM, minus the manager-only pages", () => {
  for (const p of ["/", "/orders", "/customers", "/invoices", "/inventory",
                   "/reports", "/sales-catalog", "/quotes", "/debt-summary"]) {
    assert.equal(canAccessCrmRoute("agent", p), true, p);
  }
  for (const p of AGENT_FORBIDDEN_ROUTE_PATHS) {
    assert.equal(canAccessCrmRoute("agent", p), false, p);
  }
  // Categories are not hidden: a group keeps every item whose page is allowed.
  const groups = [{ label: "ops", items: [{ path: "/orders" }, { path: "/inventory" },
                                          { path: "/settings" }] }];
  const [ops] = permittedNavigationGroups(groups, "agent");
  assert.deepEqual(ops.items.map((i) => i.path), ["/orders", "/inventory"]);
  // The manager's sidebar is untouched.
  assert.deepEqual(
    permittedNavigationGroups(groups, "manager")[0].items.map((i) => i.path),
    ["/orders", "/inventory", "/settings"]);
});
