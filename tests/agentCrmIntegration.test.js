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
  AGENT_ALLOWED_ROUTE_PATHS, AGENT_FORBIDDEN_ROUTE_PATHS, canAccessCrmRoute, permittedNavigationGroups,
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

test("an agent's approved writes are routed, and the rest refused in words", () => {
  for (const op of ["create", "update", "delete"]) {
    // The approved write is tried first, then the refusal.
    assert.match(entities, new RegExp(`async ${op}\\([^)]*\\) \\{[\\s\\S]{0,420}agentWrite`),
      `${op}() does not route an approved agent write`);
    assert.match(entities, new RegExp(`async ${op}\\([^)]*\\) \\{[\\s\\S]{0,520}refuseAgentWrite`),
      `${op}() does not refuse an agent`);
  }
  // Only customers (create/edit/delete) and quotes (save) are routed.
  assert.match(scope, /sales_agent_create_customer/);
  assert.match(scope, /sales_agent_update_customer/);
  assert.match(scope, /sales_agent_delete_customer/);
  assert.match(scope, /sales_agent_save_quote/);
  // Products, orders, invoices and payments are not writable from the CRM.
  assert.doesNotMatch(scope, /tableName === "products" \&\& \(operation/);
  assert.doesNotMatch(scope, /tableName === "invoices"/);
  assert.doesNotMatch(scope, /tableName === "payments"/);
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
  // Only the commission report is left of the agent section; the other four
  // agent pages were duplicates of the original CRM and are denied now.
  assert.ok(sidebar.includes("/agent-commissions"));
  for (const p of ["/agent-dashboard", "/agent-orders", "/agent-customers",
                   "/agent-collections"]) {
    assert.ok(!sidebar.includes(`path: "${p}"`), `${p} is still offered`);
  }
});

test("the agent gets the owner's CRM, minus the manager-only pages", () => {
  for (const p of ["/", "/orders", "/customers", "/invoices", "/inventory",
                   "/reports", "/sales-catalog", "/product-catalog", "/quotes",
                   "/debt-summary", "/customer-ledger", "/documents"]) {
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

test("the approved UI caps are applied where the CRM offers an action", () => {
  const caps = read("src/lib/agentPermissions.js");
  assert.match(caps, /export function agentUiCaps/);

  // The margin surface: one modal, used by invoices, the quote editor, the
  // order view and the ledger preview, so refusing it there covers all four.
  const modal = read("src/components/documents/ProfitabilityModal.jsx");
  // The agent is refused unless the caller proves the server agreed this one
  // order is the agent's — see tests/agentProfitabilityScope.test.js.
  assert.match(modal, /canSeeMargin && !agentScopeVerified\) return null/);

  // Inventory is read-only, and its import/export and profit toggle are gone.
  const inv = read("src/pages/Inventory.jsx");
  for (const cap of ["canImportExport", "canWriteProducts", "canSeeMargin"]) {
    assert.match(inv, new RegExp(`caps\\.${cap}`), `Inventory ignores ${cap}`);
  }

  // Invoices: no delete, no credit, no partial credit.
  const invoices = read("src/pages/Invoices.jsx");
  assert.match(invoices, /hideFromAgent/);
  assert.match(invoices, /caps\.canIssueCredit && creditState/);

  // Blocking a customer over a debt threshold stays the owner's decision.
  assert.match(read("src/pages/DebtSummary.jsx"), /if \(!canBlock\) continue;/);

  // The statement screen reads the owner's rows for an agent.
  assert.match(read("src/pages/CustomerStatement.jsx"), /await scopeUserId\(\)/);
});

test("the approved deny list is exactly the one the owner gave", () => {
  assert.deepEqual([...AGENT_FORBIDDEN_ROUTE_PATHS].sort(), [
    "/agent-collections", "/agent-commission-admin", "/agent-customers",
    "/agent-dashboard", "/agent-exceptions", "/agent-management",
    "/agent-orders", "/agent-product-access", "/alerts", "/api-settings",
    "/backup", "/expenses", "/image-migration", "/import-products",
    "/invoice-logs", "/portal-access", "/price-migration", "/quality-control",
    "/revach-admin", "/settings", "/suppliers",
  ]);
  // The commission report is the only agent-section page left.
  assert.deepEqual([...AGENT_ALLOWED_ROUTE_PATHS], ["/agent-commissions"]);
  assert.equal(canAccessCrmRoute("agent", "/agent-commissions"), true);
});

test("the quote screen identifies the agent and converts through its workflow", () => {
  const qe = read("src/pages/QuoteEditor.jsx");
  // 4. No manual agent selection for an agent; the name comes from the profile.
  assert.match(qe, /from\("sales_agent_profiles"\)[\s\S]{0,120}display_name/);
  assert.match(qe, /!isAgent && !form\.agent/);
  assert.match(qe, /\{quoteId \|\| isAgent \? \(/);
  // 5. Conversion uses the agent workflow, never Order.create or a counter bump.
  assert.match(qe, /sales_agent_convert_quote_to_order/);
  const agentBranch = qe.slice(qe.indexOf("if (isAgent) {"), qe.indexOf("// Save latest state first"));
  assert.doesNotMatch(agentBranch, /entities\.Order\.create/);
  assert.doesNotMatch(agentBranch, /BusinessSettings\.update/);
  // The owner's path is untouched and still does both.
  assert.match(qe, /entities\.Order\.create\(orderData\)/);
  assert.match(qe, /BusinessSettings\.update\(businessSettings\.id, \{ order_counter/);
  // Below 40% the agent is sent to the EXISTING exception request.
  assert.match(qe, /margin_below_minimum_request_exception/);
});

test("the quote RPC guards guests, assignment and the order link", () => {
  const sql = read("supabase/agent-foundation/30_agent_approved_permissions_NOT_APPLIED.sql");
  // 1. guest quotes approved, and only refused when they name nobody
  assert.match(sql, /A GUEST QUOTE IS APPROVED AND STAYS APPROVED/);
  assert.match(sql, /guest_quote_needs_a_name/);
  // 2. a registered customer must be assigned
  assert.match(sql, /customer_not_assigned/);
  // 3. the link is never taken from the request, in either branch
  assert.match(sql, /order_link_not_settable_by_agent/);
  assert.doesNotMatch(sql, /order_id\s*=\s*coalesce\(nullif\(p_quote->>'order_id'/);
  // 5. conversion reuses the agent order RPC, and writes the link itself
  assert.match(sql, /from public\.sales_agent_create_order\(\s*\n?\s*p_request_id, v_quote\.customer_id/);
  assert.match(sql, /update public\.quotes set[\s\S]{0,160}order_number = v_order\.order_number/);
  // The client strips them too, so a normal save after a conversion still works.
  assert.match(read("src/lib/agentScope.js"), /order_id: _oid, order_number: _onum/);
});

test("a guest quote is editable only by the agent that raised it", () => {
  const sql = read("supabase/agent-foundation/30_agent_approved_permissions_NOT_APPLIED.sql");
  // quotes.agent is a display NAME, so an identity column carries the answer.
  assert.match(sql, /add column if not exists agent_auth_id uuid references auth\.users\(id\)/);
  assert.match(sql, /\(q\.customer_id is null and q\.agent_auth_id = v_caller\)/);
  // Creation still stamps it, and still allows a new guest quote.
  assert.match(sql, /A GUEST QUOTE IS APPROVED AND STAYS APPROVED/);
  assert.match(sql, /-- And its identity, which is what the update branch checks\.\s*\n\s*v_caller/);
  // The old, too-wide arm is gone.
  assert.doesNotMatch(sql, /and \(q\.customer_id is null or exists \(/);
});

test("the conversion response is sanitized on both paths", () => {
  const sql = read("supabase/agent-foundation/30_agent_approved_permissions_NOT_APPLIED.sql");
  const convert = sql.slice(sql.indexOf("function public.sales_agent_convert_quote_to_order"));
  // The replay reads the STORED row, which carries costs, so it strips too.
  assert.match(convert, /NO COST LEAVES WITH THIS RESPONSE EITHER/);
  const replay = convert.slice(convert.indexOf("Already converted"));
  assert.match(replay.slice(0, replay.indexOf("return v_order;")),
    /v_order\.items := coalesce\(\(/);
});

test("the sales catalogue orders through the agent RPC, and raises no quote first", () => {
  const sc = read("src/pages/SalesCatalog.jsx");
  const agentBranch = sc.slice(sc.indexOf("if (isAgent) {"),
                               sc.indexOf("const [{ data: quoteNum }, { data: orderNum }]"));
  // The agent path: the order RPC, and nothing written before it succeeds.
  assert.match(agentBranch, /supabase\.rpc\("sales_agent_create_order"/);
  assert.doesNotMatch(agentBranch, /Quote\.create/);
  assert.doesNotMatch(agentBranch, /Order\.create/);
  assert.doesNotMatch(agentBranch, /get_next_order_number/);
  // 40% and the existing exception route.
  assert.match(agentBranch, /margin_below_minimum_request_exception/);
  // One request id per submission, cleared only on success, so a retry cannot
  // produce two orders.
  assert.match(sc, /agentOrderRequestId = useRef\(null\)/);
  assert.match(agentBranch, /if \(!agentOrderRequestId\.current\) agentOrderRequestId\.current = crypto\.randomUUID\(\)/);
  assert.match(agentBranch, /agentOrderRequestId\.current = null;[\s\S]{0,200}navigate\("\/orders"\)/);

  // The owner's flow is still the quote-then-order pair, with both counters.
  const ownerBranch = sc.slice(sc.indexOf("const [{ data: quoteNum }, { data: orderNum }]"));
  assert.match(ownerBranch, /get_next_quote_number/);
  assert.match(ownerBranch, /get_next_order_number/);
  assert.match(ownerBranch, /entities\.Quote\.create\(quoteData\)/);
  assert.match(ownerBranch, /entities\.Order\.create\(\{/);
});

// ---------------------------------------------------------------------------
// The final consolidated permission pass. Each of these is a control the CRM
// used to offer every signed-in user, and which the owner reserved to itself.
// ---------------------------------------------------------------------------

test("an agent raises orders but never rewrites one", () => {
  const orders = read("src/pages/Orders.jsx");
  // The row's pencil and bin, and both bulk-delete bars, are behind the cap.
  assert.match(orders, /caps\.canEditHistoricalOrders \? \[/);
  assert.equal(
    (orders.match(/caps\.canEditHistoricalOrders && selected\.size > 0/g) || []).length,
    2, "a bulk-delete bar is still offered to an agent");
  // The view modal's edit button is withheld by handing it no handler, and the
  // modal must actually honour that rather than render a dead button.
  assert.match(orders, /onEdit=\{caps\.canEditHistoricalOrders/);
  assert.match(read("src/components/orders/OrderViewModal.jsx"), /\{onEdit && \(/);

  // Fulfilment is the owner's, and it is what moves stock.
  const modal = read("src/components/orders/OrderCreateModal.jsx");
  assert.match(modal, /\{!isAgent &&/);
  assert.match(modal, /fulfilled: false/);
  assert.match(modal, /"ממתין לאישור"/);
  // The agent is identified from its own profile; no agent picker.
  assert.match(modal, /display_name/);
});

test("a customer's commercial terms, and the owner's customers, stay the owner's", () => {
  const dialog = read("src/components/customers/CustomerDialog.jsx");
  assert.ok((dialog.match(/caps\.canSetCommercialTerms/g) || []).length >= 3,
    "a commercial field is still editable by an agent");
  const customers = read("src/pages/Customers.jsx");
  // Edit and delete follow who CREATED the customer, per the server.
  assert.match(customers, /myCreatedCustomerIds/);
  assert.ok((customers.match(/mayEditCustomer\(/g) || []).length >= 4);
  // A mixed bulk delete is the owner's; an agent deletes one at a time, through
  // the RPC that checks the creator and the financial history.
  assert.equal(
    (customers.match(/caps\.canBlockCustomers && selectedCustomers\.size > 0/g) || []).length,
    2);
});

test("invoices and the money around them are read-only for an agent", () => {
  const invoices = read("src/pages/Invoices.jsx");
  // The payment-status dropdown becomes a label: no status change at all.
  assert.match(invoices, /caps\.canWriteInvoices \? \(/);
  assert.match(invoices, /inv\.payment_status\}<\/span>/);

  // Every payment-registration entry point in the ledger.
  assert.match(read("src/components/ledger/LedgerPaymentsTab.jsx"),
    /caps\.canWritePayments &&/);
  const preview = read("src/components/ledger/LedgerInvoicePreview.jsx");
  assert.ok((preview.match(/caps\.canWritePayments/g) || []).length >= 2,
    "the ledger still offers an agent a payment or an attachment");

  // Debt summary and document centre: viewing and navigating, nothing removed.
  assert.match(read("src/pages/DebtSummary.jsx"),
    /caps\.canWriteInvoices && selectedInvoiceIds\.size > 0/);
  const docs = read("src/pages/DocumentCenter.jsx");
  assert.ok((docs.match(/caps\.canWriteInvoices/g) || []).length >= 2,
    "the document centre still lets an agent remove a document");
});

test("reports are the agent's own, and say so when a figure is unknown", () => {
  const reports = read("src/pages/Reports.jsx");
  // The agent filter is locked: the picker is replaced by the agent's own name.
  assert.match(reports, /isAgent \? \(/);
  assert.match(reports, /agentProfile\?\.display_name \|\| "—"/);
  // An unknown profit is never printed as ₪0 — in the tables or the export.
  assert.ok((reports.match(/profit == null \? "ממתין להבהרה"/g) || []).length >= 6,
    "a report still prints an unknown profit as a figure");
  // Export stays available.
  assert.match(reports, /const exportExcel = \(\) =>/);
  assert.match(reports, /jsPDF/);
});

test("hiding a button is never the rule: the API itself refuses an agent's write", () => {
  // Verified against production: each of these tables carries a RESTRICTIVE
  // deny for insert, update and delete whenever the caller has an agent
  // profile, so a direct PostgREST call fails regardless of the UI. The agent's
  // permitted writes go through the SECURITY DEFINER RPCs instead.
  const guard = read("supabase/agent-foundation/05_agent_direct_write_guard_NOT_APPLIED.sql");
  for (const t of ["customers", "orders", "products", "invoices", "payments",
                   "quotes", "credit_notes"]) {
    assert.ok(guard.includes(`'${t}'`), `${t} has no direct-write guard`);
  }
  for (const cmd of ["insert", "update", "delete"]) {
    assert.match(guard, new RegExp(`sales_agent_no_direct_${cmd} on public`));
    assert.match(guard, new RegExp(`as restrictive for ${cmd}`));
  }
});

test("issuing an invoice from an order is the owner's act", () => {
  const orders = read("src/pages/Orders.jsx");
  // The button is withheld by handing the modal no handler...
  assert.match(orders, /onCreateInvoice=\{caps\.canWriteInvoices \?/);
  // ...and the handler itself refuses, so a stale closure cannot issue one.
  assert.match(orders, /if \(!caps\.canWriteInvoices\) \{/);
  // The modal honours a missing handler rather than rendering a dead button.
  const modal = read("src/components/orders/OrderViewModal.jsx");
  assert.match(modal, /\{onCreateInvoice && \(/);
  // The owner's path is unchanged: same handler, same modal props.
  assert.match(orders, /const handleCreateInvoice = async \(order\) => \{/);
});

test("no invoice deletion is reachable from the debt summary for an agent", () => {
  const debt = read("src/pages/DebtSummary.jsx");
  // Per-invoice bin, and the bulk bar, both behind the cap.
  assert.match(debt, /caps\.canWriteInvoices && \(\n\s*<button onClick=\{\(\) => setDeleteInvoiceId/);
  assert.match(debt, /caps\.canWriteInvoices && selectedInvoiceIds\.size > 0/);
  // Single and bulk both pass through one function, and it refuses.
  assert.match(debt,
    /const deleteInvoiceWithPayments = async \(id\) => \{[\s\S]{0,400}?if \(!caps\.canWriteInvoices\) throw/);
});

test("an agent's report counts its assigned customers' whole history", () => {
  const reports = read("src/pages/Reports.jsx");
  // The name filter is NOT applied for an agent: the server already returned
  // only its assigned customers' rows, and re-filtering by agent name would
  // drop an older order that carries no name, or the owner's.
  assert.match(reports, /const effectiveAgentFilter = isAgent \? "all" : agentFilter;/);
  // Every order filter uses the effective value, none the raw one.
  assert.equal((reports.match(/effectiveAgentFilter === "all"/g) || []).length, 4);
  assert.ok(!/\bagentFilter === "all"/.test(reports),
    "a report still filters an agent's rows by agent name");
  // The owner keeps the picker and its value.
  assert.match(reports, /<Select value=\{agentFilter\} onValueChange=\{setAgentFilter\}>/);
});
