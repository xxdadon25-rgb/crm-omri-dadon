/**
 * THE 40% RULE, COMPUTED BEFORE THE SAVE — THE SERVER'S ARITHMETIC, EXACTLY.
 *
 * WHY THIS EXISTS. The agent used to learn an order was below the minimum only
 * by trying to save it and being refused. The rule itself has not moved: the
 * order is still created by `sales_agent_create_order`, which calls
 * `sales_agent_check_order_margin_internal` and refuses on its verdict. What
 * this adds is the same figure, in front of the agent, while it still has the
 * price in its hand.
 *
 * SO THIS IS A PREVIEW, NOT A PERMISSION. Nothing here decides anything. A
 * forged number in the browser buys nothing: the server recomputes from its
 * own catalogue on every save and on every exception request. If this ever
 * disagreed with the server, the server wins and the save is refused — which
 * is why the arithmetic below is transcribed from the deployed function rather
 * than re-derived, down to the order of the roundings.
 *
 * THE COST IT USES is `products.buy_price` from `sales_agent_catalog()`, the
 * one cost figure the owner approved an agent seeing. A document's own margin
 * and an order line's stored cost remain withheld.
 *
 * WHAT IT REFUSES TO GUESS. A missing or zero cost is not evidence that the
 * goods were free, and a wildly out-of-band price is not evidence of a 99%
 * margin — in both cases the server raises rather than answers, and so does
 * this: the status is `unknown`, which the screen shows as "ממתין להבהרה".
 * Never a zero, which would read as a real figure.
 */

/** The owner's minimum gross margin for an agent's order, in percent. */
export const AGENT_MIN_MARGIN_PERCENT = 40;

const isPositiveNumeric = (v) =>
  typeof v === "number" ? Number.isFinite(v) : /^[0-9]+([.][0-9]+)?$/.test(String(v ?? ""));

const num = (v) => Number(v);

/**
 * The margin of a set of order lines, in integer agora, as the server does it.
 *
 * @param {Array<object>} items the form's lines
 * @param {(productId: string) => ({buy_price?: number, sell_price?: number}|null|undefined)} lookupProduct
 * @returns {{
 *   status: "ok"|"below_minimum"|"unknown"|"empty",
 *   reason: string|null,
 *   netRevenue: number|null, netCost: number|null,
 *   profit: number|null, marginPercent: number|null,
 * }}
 */
export function agentOrderMargin(items, lookupProduct) {
  const unknown = (reason) => ({
    status: "unknown", reason,
    netRevenue: null, netCost: null, profit: null, marginPercent: null,
  });

  if (!Array.isArray(items) || items.length === 0) {
    return { status: "empty", reason: null,
      netRevenue: null, netCost: null, profit: null, marginPercent: null };
  }
  if (items.length > 250) return unknown("invalid_items");

  let salesAgorot = 0;
  let costAgorot = 0;

  for (const item of items) {
    if (!item || typeof item !== "object") return unknown("invalid_line");
    if (!isPositiveNumeric(item.quantity) || !isPositiveNumeric(item.unit_price)
        || !isPositiveNumeric(item.total)
        || !isPositiveNumeric(item.discount ?? 0)
        || !item.product_id) {
      return unknown("invalid_line");
    }

    const quantity = num(item.quantity);
    const unitPrice = num(item.unit_price);
    const discount = num(item.discount ?? 0);
    const lineTotal = num(item.total);

    if (quantity <= 0 || quantity > 1000000
        || unitPrice < 0 || unitPrice > 100000000
        || discount < 0 || discount > 100 || lineTotal <= 0) {
      return unknown("invalid_line");
    }

    // A line whose sale level is not the level its cost is quoted at is a
    // question for the owner, not a margin. Same test as the server's.
    if (String(item.sale_level_review ?? "false") === "true"
        || (item.sale_level != null && item.buy_level != null
            && String(item.sale_level) !== String(item.buy_level))
        || (item.price_basis != null
            && item.price_basis !== "catalog_same_sold_unit_v1")
        || (item.sale_level != null
            && !["unit", "pack", "carton"].includes(String(item.sale_level)))
        || (item.buy_level != null
            && !["unit", "pack", "carton"].includes(String(item.buy_level)))) {
      return unknown("sale_unit_needs_clarification");
    }

    const product = lookupProduct ? lookupProduct(item.product_id) : null;
    if (!product) return unknown("product_not_found");
    // The catalogue tells the agent whether a line may be priced at all.
    if (product.orderable === false) return unknown("agent_product_blocked");

    const buyPrice = Number(product.buy_price);
    if (!Number.isFinite(buyPrice) || buyPrice <= 0) return unknown("cost_missing");

    const sellPrice = Number(product.sell_price);
    if ((Number.isFinite(sellPrice) && sellPrice > 0
         && (buyPrice > sellPrice * 3 || sellPrice > buyPrice * 12))
        || (unitPrice > 0
            && (buyPrice > unitPrice * 3 || unitPrice > buyPrice * 12))) {
      return unknown("sale_unit_needs_clarification");
    }

    // Round the quoted unit price to agora first, then the discounted
    // extended line once — the order matters, and it is the server's.
    const lineSales = Math.round(Math.round(unitPrice * 100) * quantity
      * (1 - discount / 100));
    // A third decimal in the stored total would survive into the invoice as a
    // different amount, so the server refuses it; and the total must be what
    // the quantity, price and discount actually come to.
    if (Math.round(lineTotal * 100) / 100 !== lineTotal
        || lineSales !== Math.round(lineTotal * 100)) {
      return unknown("inconsistent_line_total");
    }

    costAgorot += Math.round(buyPrice * 100 * quantity);
    salesAgorot += lineSales;
  }

  if (salesAgorot <= 0) return unknown("no_net_revenue");

  const profitAgorot = salesAgorot - costAgorot;
  const allowed = profitAgorot * 100 >= AGENT_MIN_MARGIN_PERCENT * salesAgorot;

  return {
    status: allowed ? "ok" : "below_minimum",
    reason: allowed ? null : "manager_exception_required",
    netRevenue: salesAgorot / 100,
    netCost: costAgorot / 100,
    profit: profitAgorot / 100,
    marginPercent: Math.round(profitAgorot * 100 * 1e6 / salesAgorot) / 1e6,
  };
}

/** The reasons an order's margin cannot be shown, in the words to show. */
export const MARGIN_UNKNOWN_REASONS = {
  cost_missing: "ממתין להבהרה — חסר מחיר קנייה לפריט",
  sale_unit_needs_clarification: "ממתין להבהרה — יחידת המכירה טעונה בירור",
  agent_product_blocked: "הפריט חסום להזמנה",
  product_not_found: "ממתין להבהרה — פריט לא נמצא בקטלוג",
  inconsistent_line_total: "ממתין להבהרה — סכום השורה אינו עקבי",
  invalid_line: "ממתין להבהרה — שורה חסרה או שגויה",
  invalid_items: "ממתין להבהרה — יותר מ‑250 שורות",
  no_net_revenue: "ממתין להבהרה — אין הכנסה נטו",
  document_discount_not_yet_supported: "ממתין להבהרה — הנחת מסמך אינה נתמכת",
};

export const marginUnknownText = (reason) =>
  MARGIN_UNKNOWN_REASONS[reason] || "ממתין להבהרה";

/**
 * THE LINE TOTAL, AS THE SERVER INSISTS IT BE.
 *
 * The items editor computes `total = qty * price * (1 - discount/100)` as a
 * plain float, so 3 x ₪33.33 less 10% comes out as ₪89.991. The server refuses
 * that line twice over: a stored total must have no third decimal, because it
 * would reach the issued invoice as a different amount, and it must equal the
 * quantity, price and discount rounded ITS way — the quoted price to agora
 * first, then the discounted extended line once.
 *
 * So an agent's order with any discount on it was refused at save time with
 * `inconsistent_line_total`.
 *
 * This rounds the total to exactly what the server computes, which is not a way
 * around the validation — it is the validation's own arithmetic, applied before
 * the payload is built rather than discovered after it is rejected. The server
 * still recomputes and still refuses anything that does not match.
 *
 * The owner's path is untouched: the editor keeps its own figure, and this is
 * applied only to what an agent previews and submits.
 *
 * @param {Array<object>} items
 * @returns {Array<object>} the same lines, with agora-exact totals
 */
export function normalizeAgentLineTotals(items) {
  if (!Array.isArray(items)) return items;
  return items.map((item) => {
    if (!item || typeof item !== "object") return item;
    const quantity = Number(item.quantity);
    const unitPrice = Number(item.unit_price);
    const discount = Number(item.discount ?? 0);
    // A row still being typed — no quantity yet, no price yet — is left alone
    // rather than given a total of zero that looks like a real figure.
    if (!Number.isFinite(quantity) || !Number.isFinite(unitPrice)
        || !Number.isFinite(discount)
        || quantity <= 0 || unitPrice <= 0) {
      return item;
    }
    const agorot = Math.round(Math.round(unitPrice * 100) * quantity
      * (1 - discount / 100));
    const total = agorot / 100;
    return total === item.total ? item : { ...item, total };
  });
}
