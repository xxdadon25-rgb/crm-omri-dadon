import test from "node:test";
import assert from "node:assert/strict";
import {
  AGENT_ALLOWED_ROUTE_PATHS, canAccessCrmRoute,
  permittedNavigationGroups, resolveCrmRole,
} from "../src/lib/agentPermissions.js";

test("unknown roles cannot access manager or agent pages", () => {
  for (const role of [null, undefined, "customer", "staff", "admin", ""]) {
    for (const path of ["/", "/orders", "/customers"]) {
      assert.equal(canAccessCrmRoute(role, path), false);
    }
  }
});

test("manager retains all valid existing CRM pages", () => {
  for (const path of ["/", "/orders", "/inventory", "/settings", "/revach-admin", "/backup"]) {
    assert.equal(canAccessCrmRoute("manager", path), true);
  }
});

test("the agent works inside the ORIGINAL CRM, not a separate workspace", () => {
  // The owner asked for the real interface: the same layout, sidebar and
  // pages, reading the owner's data through the shielded readers. Categories
  // are deliberately NOT hidden yet — each page's sensitive operations stay
  // blocked by the database and refused in words by the entity layer, and the
  // owner reviews the categories after the integration.
  for (const path of [
    "/", "/orders", "/customers", "/customers/abc", "/invoices", "/quotes",
    "/inventory", "/sales-catalog", "/product-catalog", "/reports",
    "/debt-summary", "/documents", "/customer-ledger",
  ]) {
    assert.equal(canAccessCrmRoute("agent", path), true, path);
  }
  // The dedicated agent screens remain reachable alongside them.
  for (const path of AGENT_ALLOWED_ROUTE_PATHS) {
    assert.equal(canAccessCrmRoute("agent", path), true, path);
  }
});

test("agent denied the manager-only pages and malformed URLs", () => {
  for (const path of [
    // The approved deny list: buying, stock intake, configuration, other
    // people's access, logs, and manager-side agent administration.
    "/import-products", "/suppliers", "/expenses", "/quality-control",
    "/alerts", "/invoice-logs", "/settings", "/api-settings", "/backup",
    "/revach-admin", "/price-migration", "/image-migration", "/portal-access",
    "/agent-exceptions", "/agent-management", "/agent-commission-admin",
    "/agent-product-access",
    // Malformed or traversal-shaped paths match no route at all.
    "/customers/../settings", "//settings", "settings", "",
  ]) {
    assert.equal(canAccessCrmRoute("agent", path), false, path);
  }
});

test("navigation filtering leaves manager intact without mutating source", () => {
  const groups = [
    { label: "main", items: [{path:"/"},{path:"/settings"}] },
    { label: "sales", items: [{path:"/orders"},{path:"/suppliers"}] },
    { label: "hidden", items: [{path:"/backup"}] },
  ];
  // The sidebar is now the owner's sidebar: the agent keeps every category,
  // minus the entries whose page is a manager operation. Categories are not
  // hidden until the owner has reviewed them.
  const agent = permittedNavigationGroups(groups,"agent");
  // "/suppliers" is on the approved deny list now, so the sales group keeps
  // only the order entry.
  assert.deepEqual(agent.map(g=>[g.label,g.items.map(i=>i.path)]),
    [["main",["/"]],["sales",["/orders"]]]);
  // "/settings" and "/backup" are dropped, and the source is untouched.
  assert.equal(groups[0].items.length,2);
  assert.equal(groups[2].items.length,1);
  const manager=permittedNavigationGroups(groups,"manager");
  assert.deepEqual(manager.map(g=>g.items.length),[2,2,1]);
});

test("unverified or inactive profile is denied", () => {
  assert.equal(resolveCrmRole({verifiedManager:true}),"manager");
  assert.equal(resolveCrmRole({activeAgent:true}),"agent");
  assert.equal(resolveCrmRole({}),null);
  assert.equal(resolveCrmRole({activeAgent:false}),null);
});
