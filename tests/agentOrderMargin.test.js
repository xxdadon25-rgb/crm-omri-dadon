/**
 * THE 40% PREVIEW MUST AGREE WITH THE SERVER, OR IT IS WORSE THAN NOTHING.
 *
 * These cases are read off the deployed
 * `sales_agent_check_order_margin_internal`: the order of the roundings, the
 * boundary at exactly 40%, the refusals it raises rather than answers, and the
 * agora arithmetic. A disagreement here is a figure shown to an agent that the
 * save will then contradict.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  agentOrderMargin, marginUnknownText, AGENT_MIN_MARGIN_PERCENT,
} from "../src/lib/agentOrderMargin.js";

const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");

// A line as the form builds it: total is the discounted extended amount.
const line = (o) => ({
  product_id: "11111111-1111-1111-1111-111111111111",
  quantity: 1, unit_price: 100, discount: 0, total: 100, ...o,
});
const catalogue = (buy, sell = null, extra = {}) => () =>
  ({ buy_price: buy, sell_price: sell, ...extra });

test("the minimum is the owner's 40%", () => {
  assert.equal(AGENT_MIN_MARGIN_PERCENT, 40);
});

test("a healthy order reports its profit, its margin and its net revenue", () => {
  // 10 x ₪100 = ₪1,000 net; cost ₪40 each = ₪400. Profit ₪600, margin 60%.
  const r = agentOrderMargin(
    [line({ quantity: 10, unit_price: 100, total: 1000 })], catalogue(40));
  assert.equal(r.status, "ok");
  assert.equal(r.profit, 600);
  assert.equal(r.netRevenue, 1000);
  assert.equal(r.netCost, 400);
  assert.equal(r.marginPercent, 60);
  assert.equal(r.reason, null);
});

test("exactly 40% is allowed; a hair under is not", () => {
  // ₪100 net against ₪60 cost is exactly 40%.
  assert.equal(agentOrderMargin([line()], catalogue(60)).status, "ok");
  // One agora more cost is below it, and the server refuses at the same point.
  const below = agentOrderMargin([line()], catalogue(60.01));
  assert.equal(below.status, "below_minimum");
  assert.equal(below.reason, "manager_exception_required");
  assert.ok(below.marginPercent < 40);
});

test("a line discount lowers the revenue, and the rounding order is the server's", () => {
  // round(round(33.33 * 100) * 3 * (1 - 10/100)) = round(3333 * 2.7) = 8999
  const r = agentOrderMargin(
    [line({ quantity: 3, unit_price: 33.33, discount: 10, total: 89.99 })],
    catalogue(10));
  assert.equal(r.status, "ok");
  assert.equal(r.netRevenue, 89.99);
  assert.equal(r.netCost, 30);
  assert.equal(r.profit, 59.99);
});

test("a total that does not match quantity, price and discount is not a margin", () => {
  const r = agentOrderMargin(
    [line({ quantity: 2, unit_price: 100, total: 150 })], catalogue(10));
  assert.equal(r.status, "unknown");
  assert.equal(r.reason, "inconsistent_line_total");
  // A hidden third decimal is refused too: it would reach the invoice.
  assert.equal(agentOrderMargin([line({ total: 100.005, unit_price: 100.005 })],
    catalogue(10)).reason, "inconsistent_line_total");
});

test("an unknown cost is never a zero, and never a 100% margin", () => {
  for (const buy of [null, undefined, 0, -5, "abc"]) {
    const r = agentOrderMargin([line()], catalogue(buy));
    assert.equal(r.status, "unknown", `buy_price ${buy}`);
    assert.equal(r.reason, "cost_missing");
    // Nothing numeric is offered at all, so no screen can print ₪0.
    assert.equal(r.profit, null);
    assert.equal(r.marginPercent, null);
    assert.equal(r.netCost, null);
  }
  assert.match(marginUnknownText("cost_missing"), /ממתין להבהרה/);
});

test("an out-of-band price is a question for the owner, not a 99% margin", () => {
  // The catalogue's own prices are inspected: sell > buy x 12.
  assert.equal(agentOrderMargin([line()], catalogue(1, 100)).reason,
    "sale_unit_needs_clarification");
  // And the entered price is inspected, so a different price cannot slip past.
  assert.equal(agentOrderMargin([line({ unit_price: 100, total: 100 })],
    catalogue(1)).reason, "sale_unit_needs_clarification");
  // buy > price x 3 is the other side of the band.
  assert.equal(agentOrderMargin([line()], catalogue(400)).reason,
    "sale_unit_needs_clarification");
  // A line sold at a level its cost is not quoted at: refused, not guessed.
  assert.equal(agentOrderMargin(
    [line({ sale_level: "carton", buy_level: "unit" })], catalogue(40)).reason,
    "sale_unit_needs_clarification");
  assert.equal(agentOrderMargin(
    [line({ sale_level_review: true })], catalogue(40)).reason,
    "sale_unit_needs_clarification");
  assert.equal(agentOrderMargin(
    [line({ price_basis: "something_else" })], catalogue(40)).reason,
    "sale_unit_needs_clarification");
});

test("a blocked or missing product yields no figure", () => {
  assert.equal(agentOrderMargin([line()], () => null).reason, "product_not_found");
  assert.equal(agentOrderMargin([line()],
    catalogue(40, 100, { orderable: false })).reason, "agent_product_blocked");
});

test("an empty order is empty, not zero profit", () => {
  for (const items of [[], null, undefined]) {
    const r = agentOrderMargin(items, catalogue(40));
    assert.equal(r.status, "empty");
    assert.equal(r.profit, null);
  }
});

test("several lines are summed in agora before the verdict", () => {
  // 40% on one line and 20% on another is 30% overall: below the minimum,
  // even though one of the two lines on its own would pass.
  const r = agentOrderMargin([
    line({ total: 100, unit_price: 100, product_id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa" }),
    line({ total: 100, unit_price: 100, product_id: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb" }),
  ], (id) => (id.startsWith("a") ? { buy_price: 60 } : { buy_price: 80 }));
  assert.equal(r.status, "below_minimum");
  assert.equal(r.netRevenue, 200);
  assert.equal(r.netCost, 140);
  assert.equal(r.profit, 60);
  assert.equal(r.marginPercent, 30);
});

// ---------------------------------------------------------------------------
// The form itself.
// ---------------------------------------------------------------------------

test("the order form shows the live figure to an agent only, and saves the same way", () => {
  const modal = read("src/components/orders/OrderCreateModal.jsx");
  // Agent-only, and recomputed from the items and the catalogue.
  assert.match(modal, /isAgent\s*\?\s*\n?\s*agentOrderMargin\(form\.items/);
  assert.match(modal, /\[isAgent, form\.items, productById\],/);
  assert.match(modal, /\{isAgent && liveMargin && liveMargin\.status !== "empty" && \(/);
  // Approved / below-minimum is stated, with the minimum named.
  assert.match(modal, /מאושר — מעל \$\{AGENT_MIN_MARGIN_PERCENT\}%/);
  assert.match(modal, /מתחת למינימום \$\{AGENT_MIN_MARGIN_PERCENT\}%/);
  // An unknown cost shows the words, not a figure.
  assert.match(modal, /marginUnknownText\(liveMargin\.reason\)/);
  assert.match(modal, /liveMargin\.status === "unknown" \? \(/);
  // THE SAVE IS UNCHANGED: still the server RPC, which re-checks the margin.
  assert.match(modal, /supabase\.rpc\("sales_agent_create_order"/);
  // The preview never gates the save, so it cannot be used to bypass anything.
  assert.ok(!/liveMargin[\s\S]{0,80}return;/.test(
    modal.slice(modal.indexOf("const handleSave"))),
    "the preview blocks the save instead of the server");
});

test("the approval request appears at once, and stale state is dropped", () => {
  const modal = read("src/components/orders/OrderCreateModal.jsx");
  // Below the minimum opens the request panel with no failed save first, and a
  // server refusal outranks the browser's own figure.
  assert.match(modal,
    /setNeedsException\(liveMargin\?\.status === "below_minimum" \|\| serverRefusedMargin\)/);
  assert.match(modal, /setServerRefusedMargin\(true\);/);

  // ONE FINGERPRINT of everything the margin depends on: the customer and
  // every line's product, quantity, price, discount and total.
  const key = modal.slice(modal.indexOf("const orderShapeKey"),
                          modal.indexOf("const liveMargin"));
  for (const field of ["form.customer_id", "i.product_id", "i.quantity",
                       "i.unit_price", "i.discount ?? 0", "i.total"]) {
    assert.ok(key.includes(field), `the fingerprint ignores ${field}`);
  }
  // ...and one effect that drops the stale state when it moves.
  assert.match(modal,
    /setExceptionReason\(""\);\s*\n\s*exceptionRequestId\.current = null;\s*\n\s*setServerRefusedMargin\(false\);\s*\n\s*\}, \[isAgent, orderShapeKey\]\);/);
  // The margin and the panel both recompute off that same fingerprint.
  assert.match(modal, /\[isAgent, serverRefusedMargin, orderShapeKey,/);
  // The old per-setter copy of the reset is gone, so there is one place only.
  assert.equal((modal.match(/setServerRefusedMargin\(false\)/g) || []).length, 3);

  // The same request RPC as before — not a second approval route.
  assert.match(modal, /supabase\.rpc\("sales_agent_request_margin_exception"/);
  assert.match(modal, /לא תיווצר הזמנה ולא ישתנה המלאי/);
});

test("a reason typed for one order never travels to the next", () => {
  // The reason is required by the request path, so clearing it is what stops a
  // request about different goods being sent with the old justification.
  const modal = read("src/components/orders/OrderCreateModal.jsx");
  assert.match(modal, /if \(!exceptionReason\.trim\(\)\) \{ toast\.error/);
  // The idempotency key is minted per request and dropped with the reason, so
  // a retry after a change cannot re-send the previous request's id.
  assert.match(modal,
    /if \(!exceptionRequestId\.current\) exceptionRequestId\.current = crypto\.randomUUID\(\)/);
  // Opening the form starts clean too.
  assert.match(modal,
    /setNeedsException\(false\);\s*\n\s*setServerRefusedMargin\(false\);\s*\n\s*setExceptionReason\(""\);/);
});

test("the last price a customer actually paid comes from every order, not the agent's", () => {
  // The map is built from the orders list with no agent filter at all, so an
  // order raised by the owner or another agent still sets the last price. For
  // an agent that list is sales_agent_order_history — its assigned customers'
  // orders, whoever raised them.
  const orders = read("src/pages/Orders.jsx");
  const fn = orders.slice(orders.indexOf("const getLastCustomerPrices"),
                          orders.indexOf("const getSalePatterns"));
  assert.match(fn, /o\.customer_id === customerId/);
  assert.ok(!/\.agent\b/.test(fn), "the last-price map is filtered by agent");
  assert.match(fn, /EXCLUDED = new Set\(\["בוטל", "טיוטה"\]\)/);
  // unit_price is the stored per-sold-unit price, so the packaging basis the
  // line was sold at is preserved rather than recomputed.
  assert.match(fn, /Number\(it\?\.unit_price\)/);
  // It reaches the original form, and the form passes it to the items editor.
  assert.match(orders, /getLastCustomerPrices=\{getLastCustomerPrices\}/);
  const modal = read("src/components/orders/OrderCreateModal.jsx");
  assert.match(modal, /lastPriceByProduct=\{lastPriceByProduct\}/);
  assert.match(read("src/components/documents/ItemsEditor.jsx"),
    /מחיר אחרון ללקוח/);
});
