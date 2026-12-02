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
  // Both refusals are RETURNS, not raises: a raise would roll back the
  // failed-attempt record the lockout counts. Two of them — another owner's
  // order, and an unassigned customer's.
  assert.equal(
    (sql.match(/return jsonb_build_object\('ok', false, 'reason', 'order_not_in_agent_scope'\)/g) || []).length,
    2, "an unassigned customer's order, or another owner's, is not refused");
  // The order's `agent` text column is a label, not a permission.
  assert.ok(!/o\.agent\s*=/.test(sql), "scope leans on the order's agent name");
  // Executable by a signed-in caller only, and the grant is narrowed first.
  assert.match(sql, /revoke all on function public\.sales_agent_order_items_with_cost\(uuid, text\)\s*\n\s*from public, anon, authenticated;/);
  assert.match(sql, /grant execute on function public\.sales_agent_order_items_with_cost\(uuid, text\)\s*\n\s*to authenticated;/);
  // One order at a time: no listing, no catalogue, no other document type.
  assert.match(sql, /returns jsonb/);
  assert.match(sql,
    /return jsonb_build_object\('ok', true,\s*\n\s*'items', coalesce\(v_order\.items, '\[\]'::jsonb\)\)/);
});

test("the order view asks that reader, and fails closed", () => {
  const modal = read("src/components/orders/OrderViewModal.jsx");
  assert.match(modal, /supabase\.rpc\(\s*\n?\s*"sales_agent_order_items_with_cost",/);
  // Out of scope, a wrong code, or the reader not deployed: no items, and no
  // claim of scope.
  assert.match(modal,
    /const denied = error \|\| !data \|\| data\.ok !== true \|\| !Array\.isArray\(data\.items\);/);
  assert.match(modal,
    /if \(denied\) \{\s*\n\s*setEnrichedItems\(\[\]\);\s*\n\s*setAgentScopeVerified\(false\);/);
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

test("the access code still gates the popup, for everyone", () => {
  const modal = read("src/components/orders/OrderViewModal.jsx");
  // The gate is unchanged in behaviour; what moved is where the comparison
  // happens — see tests/profitabilityCredentialStore.test.js for why.
  assert.match(modal, /validate=\{isAgent \? fetchAgentProfitability : verifyProfitabilityCode\}/);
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

// ---------------------------------------------------------------------------
// Review of 29fcb92: the code was a browser comparison, and a late answer
// could land on the wrong order.
// ---------------------------------------------------------------------------

test("the access code is verified by the server, not only in the dialog", () => {
  const sql = read("supabase/agent-foundation/31_agent_order_profitability_NOT_APPLIED.sql");
  // The code is an argument, and the old signature is dropped so it cannot be
  // skipped by calling the one-argument form.
  assert.match(sql, /p_access_code text/);
  assert.match(sql,
    /drop function if exists public\.sales_agent_order_items_with_cost\(uuid\);/);
  // Answered by the private store, because the column it used to be compared
  // against is readable by anon.
  // A denial is a RETURN, not a raise: raising would roll back the
  // failed-attempt record the lockout counts.
  assert.match(sql, /if not public\.verify_profitability_access_code\(p_access_code\) then/);
  assert.match(sql,
    /return jsonb_build_object\('ok', false,\s*\n\s*'reason', 'profitability_code_invalid'\)/);
  // The check comes BEFORE the lines are returned.
  assert.ok(sql.indexOf("profitability_code_invalid")
          < sql.indexOf("coalesce(v_order.items"));
  // Scope is still checked, and still first.
  assert.ok(sql.indexOf("order_not_in_agent_scope")
          < sql.indexOf("profitability_code_invalid"));
  // The grant follows the new signature.
  assert.match(sql, /grant execute on function public\.sales_agent_order_items_with_cost\(uuid, text\)/);
  assert.ok(!/function public\.sales_agent_order_items_with_cost\(uuid\)\s*\n\s*to authenticated/.test(sql));
});

test("the agent's code goes to the reader that returns the lines", () => {
  const dialog = read("src/components/documents/ProfitabilityAccessDialog.jsx");
  // Opt-in: without `validate` the dialog behaves exactly as before.
  assert.match(dialog, /validate = null \}\) \{/);
  assert.match(dialog, /if \(validate\) \{/);
  assert.match(dialog, /const ok = await validate\(code\);/);
  // The comparison path is still there for any caller that has no validator.
  assert.match(dialog, /if \(code === correctCode\) \{/);
  // A failed server check says the same thing a failed comparison does.
  assert.equal((dialog.match(/setError\("קוד שגוי"\)/g) || []).length, 2);
  // And the button cannot be pressed twice while the server is answering.
  assert.match(dialog, /disabled=\{checking\}/);

  const modal = read("src/components/orders/OrderViewModal.jsx");
  assert.match(modal, /validate=\{isAgent \? fetchAgentProfitability : verifyProfitabilityCode\}/);
  // The code is sent with the request, and nothing is fetched before it.
  assert.match(modal,
    /\{ p_order_id: order\.id, p_access_code: accessCode \}/);
  // The owner's code is verified by the same store, not by this screen.
  assert.match(modal, /: verifyProfitabilityCode\}/);
});

test("a late answer cannot verify the order that is on screen now", () => {
  const modal = read("src/components/orders/OrderViewModal.jsx");
  // Every fetch takes the token current when it started...
  assert.match(modal, /const token = \(profitabilityToken\.current \+= 1\);/);
  // ...and an answer that arrives after the token moved is dropped unread,
  // BEFORE anything is set.
  assert.match(modal,
    /if \(token !== profitabilityToken\.current\) return false;/);
  const fn = modal.slice(modal.indexOf("const fetchAgentProfitability"));
  assert.ok(fn.indexOf("token !== profitabilityToken.current")
          < fn.indexOf("setAgentScopeVerified(true)"),
    "a stale answer can still mark the order verified");
  assert.ok(fn.indexOf("token !== profitabilityToken.current") < fn.indexOf("setEnrichedItems(data.items)"),
    "a stale answer can still display another order's lines");

  // Switching orders and closing the popup both move the token and clear what
  // was shown, so nothing stale survives either.
  assert.match(modal,
    /const dropAgentProfitability = \(\) => \{\s*\n\s*profitabilityToken\.current \+= 1;\s*\n\s*setAgentScopeVerified\(false\);\s*\n\s*setEnrichedItems\(\[\]\);/);
  assert.match(modal, /if \(isAgent\) \{ dropAgentProfitability\(\); return; \}/);
  assert.match(modal, /if \(!v && isAgent\) dropAgentProfitability\(\);/);
  // An agent's lines come only from that reader: the catalogue enrichment is
  // the owner's path and now returns before it for an agent.
  const effect = modal.slice(modal.indexOf("if (isAgent) { dropAgentProfitability(); return; }"));
  assert.ok(effect.indexOf('from("products")') > 0);
});

test("the pending-exception badge is untouched by this review", () => {
  const sidebar = read("src/components/layout/Sidebar.jsx");
  assert.match(sidebar, /queryKey: \["agent-exceptions-pending-count"\]/);
  assert.match(sidebar, /\.eq\("status", "pending"\)/);
  assert.match(sidebar, /\{ count: "exact", head: true \}/);
  assert.match(sidebar, /enabled: crmRole === "manager" && AGENT_FEATURES_ENABLED/);
  assert.match(sidebar,
    /item\.path === "\/agent-exceptions" && pendingExceptionCount > 0 && \(/);
  assert.match(read("src/pages/AgentExceptions.jsx"),
    /invalidateQueries\(\{ queryKey: \["agent-exceptions-pending-count"\] \}\)/);
});
