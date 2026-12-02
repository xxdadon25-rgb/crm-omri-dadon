import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { TrendingUp } from "lucide-react";

/**
 * The profitability popup.
 *
 * `profitMargin` may be NULL, and that is not an edge case to paper over: it
 * means at least one line could not be costed — no sale level, no purchase
 * level, or no purchase price — so any percentage shown here would be
 * invented. The popup then says so instead, and still shows what the document
 * sold, because revenue is never the uncertain part.
 */
import { useAuth } from "@/lib/AuthContext";
import { agentUiCaps } from "@/lib/agentPermissions";
export default function ProfitabilityModal({
  open,
  onOpenChange,
  // THE ONE EXCEPTION TO THE AGENT REFUSAL BELOW. A caller sets this only when
  // the figures were computed from lines a SERVER reader handed back for an
  // order the server confirmed is this agent's — see
  // sales_agent_order_items_with_cost. It is not a permission: the permission
  // is the assignment check inside that function, which the browser cannot
  // reach past. Without it an agent still sees nothing, so invoices, quotes
  // and the ledger are unchanged.
  agentScopeVerified = false,
  totalCostNet,
  totalSalesNet,
  totalProfit,
  profitMargin,
  itemCount,
  avgProfitPerItem,
  pendingLines = 0,
  pendingMessage = null,
  pendingDetails = [],
}) {
  // NO MARGIN FOR AN AGENT. This modal is the one place the CRM shows a
  // document's cost, profit and margin, and four screens use it — invoices,
  // the quote editor, the order view and the ledger preview — so refusing it
  // here covers all of them. The figures are the owner's profitability.
  const { crmRole } = useAuth();
  if (!agentUiCaps(crmRole).canSeeMargin && !agentScopeVerified) return null;
  const pending = profitMargin === null || profitMargin === undefined;
  const money = (v) => (v ?? 0).toLocaleString("he-IL", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const getProfitColor = (margin) => {
    if (margin === null || margin === undefined) return "text-amber-700";
    if (margin >= 30) return "text-green-700";
    if (margin >= 15) return "text-amber-700";
    return "text-red-600";
  };

  const getProfitBg = (margin) => {
    if (margin === null || margin === undefined) return "bg-amber-50";
    if (margin >= 30) return "bg-green-50";
    if (margin >= 15) return "bg-amber-50";
    return "bg-red-50";
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-sm" dir="rtl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <TrendingUp className="w-5 h-5 text-green-600" />
            📊 נתוני רווחיות
          </DialogTitle>
        </DialogHeader>
        <div className="space-y-3 mt-6">
          <div className="p-4 bg-muted rounded-lg text-center">
            <p className="text-xs text-muted-foreground mb-2">
              עלות כוללת (ללא מע״מ){pendingLines > 0 ? " — שורות מחושבות בלבד" : ""}
            </p>
            <p className="font-bold text-lg">₪{money(totalCostNet)}</p>
          </div>
          <div className="p-4 bg-muted rounded-lg text-center">
            <p className="text-xs text-muted-foreground mb-2">מכירה כוללת (ללא מע״מ)</p>
            <p className="font-bold text-lg">₪{money(totalSalesNet)}</p>
          </div>
          <div className={`p-4 ${getProfitBg(profitMargin)} rounded-lg text-center`}>
            <p className={`text-xs ${getProfitColor(profitMargin)} mb-2`}>
              {pending ? "רווח גולמי — לא ניתן לקבוע" : "רווח גולמי"}
            </p>
            <p className={`font-bold text-lg ${getProfitColor(profitMargin)}`}>
              {pending ? "—" : `₪${money(totalProfit)}`}
            </p>
          </div>
          <div className={`p-4 ${getProfitBg(profitMargin)} rounded-lg text-center`}>
            {/* A gross margin, over revenue — or an honest refusal. */}
            <p className={`text-xs ${getProfitColor(profitMargin)} mb-2`}>רווחיות % (מתוך המכירה)</p>
            <p className={`font-bold text-lg ${getProfitColor(profitMargin)}`}>
              {pending ? "ממתין להבהרה" : `${profitMargin.toFixed(1)}%`}
            </p>
            {pending && pendingMessage && (
              <p className="text-[11px] text-amber-800 mt-1 leading-relaxed">{pendingMessage}</p>
            )}
            {pending && pendingDetails.length > 0 && (
              <div className="text-right text-[11px] text-amber-900 mt-2 space-y-1">
                {pendingDetails.map((line, index) => (
                  <p key={index}><strong>{line.name}:</strong> {line.message}</p>
                ))}
              </div>
            )}
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="p-3 bg-muted rounded-lg text-center">
              <p className="text-xs text-muted-foreground mb-1">מספר פריטים</p>
              <p className="font-bold text-base">{itemCount}</p>
            </div>
            <div className="p-3 bg-muted rounded-lg text-center">
              <p className="text-xs text-muted-foreground mb-1">רווח ממוצע לפריט</p>
              {/* Withheld with the margin: an average of a profit we could
                  not compute would be the same invention in smaller type. */}
              <p className="font-bold text-base">
                {pending ? "—" : `₪${money(avgProfitPerItem)}`}
              </p>
            </div>
          </div>
        </div>
        <p className="text-xs text-muted-foreground mt-4 text-center">נתונים אלה מוצפנים לשימוש פנימי בלבד</p>
      </DialogContent>
    </Dialog>
  );
}