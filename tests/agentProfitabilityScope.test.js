/**
 * THE AGENT'S OWN ORDER, COSTED — AND NOTHING ELSE.
 *
 * Two things had to be true before the profitability popup could open for an
 * agent: the figures must come from lines the SERVER agreed this agent may
 * see, and nothing else may open with them.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { agentUiCaps } from "../src/lib/agentPermissions.js";

const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");

test("the scope is decided in the database, from the assignment", () => {
  const sql = read("supabase/agent-foundation/31_agent_order_profitability_NOT_APPLIED.sql");
  assert.match(sql, /create or replace function public\.sales_agent_order_items_with_cost/);
  assert.match(sql, /security definer/);
  assert.match(sql, /set search_path = ''/);
  // An active profile, the owner's own order, and the customer assigned here.
  assert.match(sql, /ap\.is_active = true/);
  assert.match(sql, /raise exception 'agent_not_active'/);
  assert.match(sql, /o\.user_id = v_owner/);
  assert.match(sql, /sales_agent_customer_assignments ca[\s\S]{0,200}ca\.agent_auth_id = v_caller/);
  assert.equal((sql.match(/raise exception 'order_not_in_agent_scope'/g) || []).length, 2,
    "an unassigned customer's order, or another owner's, is not refused");
  // The order's `agent` text column is a label, not a permission.
  assert.ok(!/o\.agent\s*=/.test(sql), "scope leans on the order's agent name");
  // Executable by a signed-in caller only, and the grant is narrowed first.
  assert.match(sql, /revoke all on function public\.sales_agent_order_items_with_cost\(uuid\)\s*\n\s*from public, anon, authenticated;/);
  assert.match(sql, /grant execute on function public\.sales_agent_order_items_with_cost\(uuid\)\s*\n\s*to authenticated;/);
  // One order at a time: no listing, no catalogue, no other document type.
  assert.match(sql, /returns jsonb/);
  assert.match(sql, /coalesce\(v_order\.items, '\[\]'::jsonb\)/);
});

test("the order view asks that reader, and fails closed", () => {
  const modal = read("src/components/orders/OrderViewModal.jsx");
  assert.match(modal, /supabase\.rpc\(\s*\n?\s*"sales_agent_order_items_with_cost", \{ p_order_id: order\.id \}\)/);
  // Out of scope, or the reader not deployed: no items, and no claim of scope.
  assert.match(modal,
    /if \(error \|\| !Array\.isArray\(data\)\) \{ setEnrichedItems\(\[\]\); return; \}/);
  assert.match(modal, /setAgentScopeVerified\(true\);/);
  // The owner's enrichment path is untouched: still the direct products read.
  assert.match(modal, /from\("products"\)\s*\n\s*\.select\("id, buy_price"\)/);
  // The SAME calculation as the owner's, not a second one.
  assert.match(modal, /documentProfit\(enrichedItems\)/);
  assert.ok(!/documentProfit\([^)]*agent/i.test(modal));
});

test("only a server-verified order opens the popup for an agent", () => {
  const popup = read("src/components/documents/ProfitabilityModal.jsx");
  assert.match(popup, /agentScopeVerified = false,/);
  assert.match(popup,
    /if \(!agentUiCaps\(crmRole\)\.canSeeMargin && !agentScopeVerified\) return null;/);
  // Only the order view passes it. The other three callers are unchanged, so
  // invoices, quotes and the ledger still show an agent nothing.
  assert.match(read("src/components/orders/OrderViewModal.jsx"),
    /agentScopeVerified=\{agentScopeVerified\}/);
  for (const caller of ["src/pages/Invoices.jsx", "src/pages/QuoteEditor.jsx",
                        "src/components/ledger/LedgerInvoicePreview.jsx"]) {
    assert.ok(!read(caller).includes("agentScopeVerified"),
      `${caller} now opens profitability for an agent`);
  }
  // The cap itself is unchanged: an agent still has no general margin access.
  assert.equal(agentUiCaps("agent").canSeeMargin, false);
  assert.equal(agentUiCaps("manager").canSeeMargin, true);
});

test("the access code and the manager's behaviour are preserved", () => {
  const modal = read("src/components/orders/OrderViewModal.jsx");
  // The code still gates the popup, for everyone, and the fallback is unchanged.
  assert.match(modal, /correctCode=\{businessSettings\?\.profitability_access_code \|\| "1234"\}/);
  assert.match(modal, /onSuccess=\{\(\) => \{ setAccessCodeOpen\(false\); setProfitabilityModalOpen\(true\); \}\}/);
});

// ---------------------------------------------------------------------------
// The pending-exception badge.
// ---------------------------------------------------------------------------

test("the sidebar counts pending exceptions, for the manager only", () => {
  const sidebar = read("src/components/layout/Sidebar.jsx");
  assert.match(sidebar, /queryKey: \["agent-exceptions-pending-count"\]/);
  // Pending only — an approved or rejected request is not a thing to chase.
  assert.match(sidebar, /\.eq\("status", "pending"\)/);
  // The count without the rows: those carry the manager's cost snapshots.
  assert.match(sidebar, /\{ count: "exact", head: true \}/);
  // Managers only, and it refreshes on its own.
  assert.match(sidebar, /enabled: crmRole === "manager" && AGENT_FEATURES_ENABLED/);
  assert.match(sidebar, /refetchInterval: 60_000/);
  assert.match(sidebar,
    /const pendingExceptionCount = crmRole === "manager" \? pendingExceptions : 0;/);
  // Beside חריגות סוכנים, and nowhere else.
  assert.match(sidebar,
    /item\.path === "\/agent-exceptions" && pendingExceptionCount > 0 && \(/);
  // The existing portal badge is untouched.
  assert.match(sidebar, /item\.path === "\/portal-access" && pendingCount > 0 && \(/);
  // An agent is never offered that page in the first place.
  assert.match(read("src/lib/agentPermissions.js"), /"\/agent-exceptions"/);
});

test("a decision clears the badge at once, not on the next refetch", () => {
  const page = read("src/pages/AgentExceptions.jsx");
  assert.match(page, /invalidateQueries\(\{ queryKey: \["agent-exceptions-pending-count"\] \}\)/);
  // It runs after the decision whether or not the RPC accepted it: a refusal
  // means someone else decided, which also changes the count.
  const after = page.slice(page.indexOf('"sales_agent_decide_exception"'));
  assert.ok(after.indexOf('["agent-exceptions-pending-count"]') > 0);
  assert.ok(after.indexOf('["agent-exceptions-pending-count"]')
          > after.indexOf('["sales-agent-margin-exceptions"]'));
});
