import { useState, useEffect, useMemo, useRef } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ArrowLeft, FileText, Loader2, Link2, TrendingUp } from "lucide-react";
import { formatDate } from "@/lib/dateUtils";
import { supabase } from "@/api/supabaseClient";
import DocumentActions from "@/components/documents/DocumentActions";
import DocumentTotals from "@/components/documents/DocumentTotals";
import ProfitabilityAccessDialog from "@/components/documents/ProfitabilityAccessDialog";
import ProfitabilityModal from "@/components/documents/ProfitabilityModal";
import { documentProfit } from "@/lib/documentProfit";
import { useAuth } from "@/lib/AuthContext";
import { verifyProfitabilityCode } from "@/lib/profitabilityAccess";

// const statusColors = {
//   "טיוטה": "bg-gray-100 text-gray-700",
//   "ממתין לאישור": "bg-yellow-100 text-yellow-800",
//   "אושר": "bg-blue-100 text-blue-800",
//   "בהכנה": "bg-purple-100 text-purple-800",
//   "הושלם": "bg-green-100 text-green-800",
//   "בוטל": "bg-red-100 text-red-800",
// };
import { getOrderStatusColor } from "@/utils/statusColors";

export default function OrderViewModal({ open, onOpenChange, order, onEdit, onDocument, onBackToQuote, onCreateInvoice, creatingInvoice, customers, quotes, businessSettings }) {
  // ── Profitability ─────────────────────────────────────────────────────────
  // Same behaviour as the Invoices and Quotes screens, reusing the same two
  // generic components. Every hook below sits ABOVE the `if (!order)` guard:
  // that early return is a conditional path, and a hook declared after it would
  // change hook order between renders.
  const [accessCodeOpen, setAccessCodeOpen] = useState(false);
  const [profitabilityModalOpen, setProfitabilityModalOpen] = useState(false);
  const [enrichedItems, setEnrichedItems] = useState([]);

  // Older documents can carry items with no buy_price. Where the item still
  // knows its product, the cost is read from the catalog and merged into a COPY
  // — order.items is never mutated.
  // AN AGENT'S COPY OF ITS OWN ORDER HAS NO COST IN IT.
  //
  // The cost shield strips buy_price, buy_level and the packaging purchase
  // level out of every line an agent reads, and the agent catalogue carries a
  // product's cost but not its purchase level — so neither source can cost a
  // line. The owner has approved an agent seeing the profitability of its own
  // customers' orders, and the server decides which those are: the reader
  // checks the assignment AND the owner's access code, and refuses anything
  // else outright.
  //
  // What comes back is fed to the SAME documentProfit as the owner's, so the
  // agent sees the owner's figures for that order, not a second calculation.
  //
  // It is fetched when the code is entered, not when the dialog opens: the
  // code is what authorises it, so there is nothing to ask for before it.
  const { crmRole } = useAuth();
  const isAgent = crmRole === "agent";
  const [agentScopeVerified, setAgentScopeVerified] = useState(false);

  // WHICH REQUEST THE ANSWER BELONGS TO.
  //
  // Switching orders, or closing the popup, leaves a request in flight. Its
  // answer would otherwise arrive and mark the CURRENT order verified with the
  // PREVIOUS order's lines — the agent would be looking at another document's
  // profit under this document's number. Every fetch takes the token that was
  // current when it started, and a stale answer is dropped unread.
  const profitabilityToken = useRef(0);
  const dropAgentProfitability = () => {
    profitabilityToken.current += 1;
    setAgentScopeVerified(false);
    setEnrichedItems([]);
  };

  // The code, checked by the server that holds it, and the lines in the same
  // call — a yes IS the payload, so there is no window where one is true and
  // the other is not.
  const fetchAgentProfitability = async (accessCode) => {
    const token = (profitabilityToken.current += 1);
    const { data, error } = await supabase.rpc(
      "sales_agent_order_items_with_cost",
      { p_order_id: order.id, p_access_code: accessCode });
    // Another order was selected, or the popup was closed, while this was out.
    if (token !== profitabilityToken.current) return false;

    // A REFUSAL ARRIVES AS A VALUE, NOT AN ERROR.
    //
    // The reader cannot raise on a wrong code: raising would roll back the
    // failed-attempt record that the lockout counts, so it answers
    // {ok: false, reason} instead. Anything that is not an explicit ok with an
    // array of lines is a refusal — a wrong code, an order out of this agent's
    // scope, or a reader that is not deployed yet — and nothing is shown.
    const denied = error || !data || data.ok !== true || !Array.isArray(data.items);
    if (denied) {
      setEnrichedItems([]);
      setAgentScopeVerified(false);
      // Being locked out is not another wrong guess, and the dialog says so.
      if ((error?.message || "").includes("too_many_attempts")) {
        throw new Error("יותר מדי ניסיונות שגויים. נסה שוב בעוד 15 דקות.");
      }
      return false;
    }
    setEnrichedItems(data.items);
    setAgentScopeVerified(true);
    return true;
  };

  // An agent's lines are never enriched from the catalogue: the reader above
  // is the only source, and it answers only with a code.
  useEffect(() => {
    if (isAgent) { dropAgentProfitability(); return; }
    if (!order?.id) { setEnrichedItems([]); return; }
    const enrichItems = async () => {
      const items = order.items || [];
      const missingIds = items
        .filter(i => (i.buy_price === undefined || i.buy_price === null || i.buy_price === "") && i.product_id)
        .map(i => i.product_id);
      if (missingIds.length === 0) { setEnrichedItems(items); return; }
      const { data: products } = await supabase
        .from("products")
        .select("id, buy_price")
        .in("id", missingIds);
      const priceMap = {};
      (products || []).forEach(p => { priceMap[p.id] = p.buy_price; });
      setEnrichedItems(items.map(i => {
        if ((i.buy_price === undefined || i.buy_price === null || i.buy_price === "") && i.product_id && priceMap[i.product_id] != null) {
          return { ...i, buy_price: priceMap[i.product_id] };
        }
        return i;
      }));
    };
    enrichItems();
  }, [order?.id, order?.items, isAgent]);

  // Identical formulas to Invoices.jsx — margin is over COST, not revenue.
  // ONE shared calculation for every document popup: the cost is normalised
  // through the product's packaging and the margin is over REVENUE. The old
  // local formulas were `Σ buy_price × quantity` with a margin over cost,
  // which charged a per-carton purchase price once per unit sold. See
  // src/lib/documentProfit.js.
  const profit = useMemo(() => documentProfit(enrichedItems), [enrichedItems]);

  if (!order) return null;

  const customer = customers?.find(c => c.id === order.customer_id);
  const quote = quotes?.find(q => q.id === order.quote_id);

  const handleWhatsAppLink = () => {
    const phone = customer?.mobile || customer?.phone || "";
    const cleaned = phone.replace(/\D/g, "");
    const intlPhone = cleaned.startsWith("0") ? "972" + cleaned.slice(1) : cleaned;
    const pdfUrl = `${window.location.origin}/order-pdf/${order.id}`;
    const total = (order.total || 0).toLocaleString("he-IL", { minimumFractionDigits: 2 });
    // The business name comes from settings, like every other customer-facing
    // surface. It used to be a literal here, which is how a stale name survived
    // in the one message customers actually read.
    const businessName = businessSettings?.business_name || "העסק שלי";
    const msg = `שלום ${order.customer_name},\n\nהזמנה מספר #${order.order_number} מ${businessName}\nסה"כ לתשלום: ${total}₪\n\nלצפייה בהזמנה: ${pdfUrl}\n\nלפרטים נוספים צרו קשר.`;
    window.open(`https://wa.me/${intlPhone}?text=${encodeURIComponent(msg)}`, "_blank");
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto" dir="rtl">
        <DialogHeader>
          <DialogTitle>הזמנה #{order.order_number || "---"}</DialogTitle>
        </DialogHeader>

        <div className="space-y-6">
          {/* Header Info */}
          <div className="grid grid-cols-2 gap-4 pb-4 border-b">
            <div>
              <p className="text-xs text-muted-foreground">לקוח</p>
              <p className="font-medium">{order.customer_name}</p>
            </div>
            <div>
              <p className="text-xs text-muted-foreground">תאריך הזמנה</p>
              <p className="font-medium">{formatDate(order.date)}</p>
            </div>
            <div>
              <p className="text-xs text-muted-foreground">סטטוס</p>
              <Badge className={getOrderStatusColor(order.status)}>
                {order.status}
              </Badge>
            </div>
            {order.delivery_date && (
              <div>
                <p className="text-xs text-muted-foreground">תאריך אספקה</p>
                <p className="font-medium">{formatDate(order.delivery_date)}</p>
              </div>
            )}
          </div>

          {/* Items Table */}
          {order.items && order.items.length > 0 && (
            <div>
              <h3 className="text-sm font-semibold mb-3">פרטי הזמנה</h3>
              <div className="border rounded-lg overflow-hidden">
                <Table>
                  <TableHeader>
                    <TableRow className="bg-muted/50">
                      <TableHead className="text-right">שם מוצר</TableHead>
                      <TableHead className="text-right">SKU</TableHead>
                      <TableHead className="text-center">כמות</TableHead>
                      <TableHead className="text-center">מחיר</TableHead>
                      <TableHead className="text-center">סה"כ</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {order.items.map((item, idx) => (
                      <TableRow key={idx}>
                        <TableCell className="text-right">{item.name}</TableCell>
                        <TableCell className="text-right text-xs text-muted-foreground">{item.sku || "-"}</TableCell>
                        <TableCell className="text-center">{item.quantity}</TableCell>
                        <TableCell className="text-center">₪{item.unit_price?.toLocaleString()}</TableCell>
                        <TableCell className="text-center font-medium">₪{item.total?.toLocaleString()}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </div>
          )}

          {/* Totals */}
          {(() => {
            const items = order.items || [];
            const computedGross = items.reduce((s, i) => s + (i.quantity || 0) * (i.unit_price || 0), 0);
            const grossTotal = order.gross_total != null ? order.gross_total : computedGross;
            const subtotal = order.subtotal || 0;
            const discountTotal = order.discount_amount != null ? order.discount_amount : grossTotal - subtotal;
            const effectivePct = grossTotal > 0 ? (discountTotal / grossTotal) * 100 : 0;
            return (
              <DocumentTotals
                grossTotal={grossTotal}
                netSubtotal={subtotal}
                discountTotal={discountTotal}
                effectiveDiscountPercent={effectivePct}
                vatRate={order.vat_rate || 17}
                /* With a manual total, `total` must be the DERIVED figure so the
                   component can show the gap against it; the chosen amount comes
                   in separately. Without one, the stored total is passed exactly
                   as before, so an unadjusted order renders identically. */
                total={order.total_override != null ? subtotal + (order.vat_amount || 0) : order.total}
                totalOverride={order.total_override ?? null}
              />
            );
          })()}

          {/* Notes */}
          {order.notes && (
            <div>
              <h3 className="text-sm font-semibold mb-2">הערות</h3>
              <p className="text-sm text-muted-foreground bg-muted/30 rounded p-3">{order.notes}</p>
            </div>
          )}

          {/* Delivery Address */}
          {order.delivery_address && (
            <div>
              <h3 className="text-sm font-semibold mb-2">כתובת משלוח</h3>
              <p className="text-sm text-muted-foreground">{order.delivery_address}</p>
            </div>
          )}

          {/* Action Buttons */}
          <div className="flex flex-col gap-2 pt-4 border-t">
            {/* No onEdit means the caller may not edit this order (an agent
                viewing the owner's history); don't offer the button at all. */}
            {onEdit && (
              <Button variant="outline" size="sm" onClick={onEdit} className="w-full">
                ✏️ עריכה
              </Button>
            )}

            {/* PDF sharing — uses native share sheet on mobile */}
            <DocumentActions
              type="order"
              doc={order}
              businessSettings={businessSettings}
              customerPhone={customer?.mobile || customer?.phone}
              customerEmail={customer?.email}
            />

            <Button
              variant="outline"
              size="sm"
              onClick={handleWhatsAppLink}
              className="w-full text-green-600 border-green-200 hover:bg-green-50"
            >
              <Link2 className="w-4 h-4 ml-1" /> קישור WhatsApp להזמנה
            </Button>

            <Button
              variant="outline"
              size="sm"
              onClick={() => setAccessCodeOpen(true)}
              className="w-full text-green-700 border-green-200 hover:bg-green-50"
            >
              <TrendingUp className="w-4 h-4 ml-1" /> רווחיות
            </Button>

            {/* No onCreateInvoice means the caller may not issue one (an
                agent): issuing a tax document is the owner's act. */}
            {onCreateInvoice && (
              <Button
                variant="outline"
                size="sm"
                onClick={onCreateInvoice}
                disabled={creatingInvoice}
                className="w-full text-primary border-primary/30 bg-primary/5 hover:bg-primary/10"
              >
                {creatingInvoice
                  ? <Loader2 className="w-4 h-4 ml-1 animate-spin" />
                  : <FileText className="w-4 h-4 ml-1" />}
                צור חשבונית
              </Button>
            )}
            {quote && (
              <Button variant="outline" size="sm" onClick={onBackToQuote} className="w-full text-blue-700 border-blue-200">
                <ArrowLeft className="w-4 h-4 ml-1" /> חזור להצעת המחיר המקורית
              </Button>
            )}
          </div>
        </div>

        {/* Same two-step gate as Invoices and Quotes: the code unlocks the
            figures, and the fallback code matches the existing screens. */}
        <ProfitabilityAccessDialog
          open={accessCodeOpen}
          onOpenChange={setAccessCodeOpen}
          // THE CODE IS CHECKED BY THE SERVER, FOR BOTH.
          //
          // business_settings.profitability_access_code is readable by anon, so
          // comparing against it was never a gate — and 32 empties it, which
          // would have left every screen falling back to "1234".
          //
          // An agent's code goes to the reader that returns the lines in the
          // same answer, so there is no window where the code is accepted but
          // the payload is not. The owner's goes to the verifier, which is the
          // same store, and the owner's own enrichment path is untouched.
          validate={isAgent ? fetchAgentProfitability : verifyProfitabilityCode}
          onSuccess={() => { setAccessCodeOpen(false); setProfitabilityModalOpen(true); }}
        />
        <ProfitabilityModal
          open={profitabilityModalOpen}
          onOpenChange={(v) => {
            setProfitabilityModalOpen(v);
            // Closing it discards the agent's figures and invalidates anything
            // still in flight, so reopening asks for the code again.
            if (!v && isAgent) dropAgentProfitability();
          }}
          agentScopeVerified={agentScopeVerified}
          totalCostNet={profit.totalCostNet}
          totalSalesNet={profit.totalSalesNet}
          totalProfit={profit.totalProfit}
          profitMargin={profit.profitMargin}
          pendingLines={profit.pendingLines}
          pendingMessage={profit.message}
          pendingDetails={profit.pendingDetails}
          itemCount={profit.itemCount}
          avgProfitPerItem={profit.avgProfitPerItem}
        />
      </DialogContent>
    </Dialog>
  );
}