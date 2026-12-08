import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { verifyProfitabilityCode } from "@/lib/profitabilityAccess";
import { useAuth } from "@/lib/AuthContext";
import { agentUiCaps } from "@/lib/agentPermissions";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Download, MessageCircle, X, Wallet, Paperclip, Camera, ExternalLink, Loader2, Trash2, TrendingUp } from "lucide-react";
import { formatDate } from "@/lib/dateUtils";
import { useState, useEffect, useRef, useMemo } from "react";
import { supabase } from "@/api/supabaseClient";
import { openPrivateDocument } from "@/lib/privateDocumentLinks";
import { deleteAttachmentLink } from "@/lib/attachmentLinks";
import { toast } from "sonner";

// const paymentColors = {
//   "ממתין לתשלום": "bg-orange-100 text-orange-700",
//   "שולם חלקית": "bg-yellow-100 text-yellow-700",
//   "שולם": "bg-green-100 text-green-700",
//   "באיחור": "bg-red-100 text-red-700",
// };
import { getPaymentStatusColor } from "@/utils/statusColors";
import { formatWhatsAppMessage } from "@/utils/formatWhatsAppMessage";
import { displayInvoiceNumber } from "@/utils/invoiceDisplay";
import { hasFinbotPdf, downloadFinbotPdf } from "@/utils/finbotPdfActions";
import ProfitabilityAccessDialog from "@/components/documents/ProfitabilityAccessDialog";
import ProfitabilityModal from "@/components/documents/ProfitabilityModal";
import { documentProfit } from "@/lib/documentProfit";

const BUCKET = "payment-attachments";

export default function LedgerInvoicePreview({ invoice, onClose, businessSettings, selectedCustomer, onRecordPayment }) {
  // Viewing is kept in full — the invoice, its payments, its receipts and the
  // PDF. Registering a payment and touching its attachments are the owner's.
  const { crmRole } = useAuth();
  const caps = agentUiCaps(crmRole);
  const [attachments, setAttachments] = useState([]);
  const [loadingAttachments, setLoadingAttachments] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [accessCodeOpen, setAccessCodeOpen] = useState(false);
  const [profitabilityModalOpen, setProfitabilityModalOpen] = useState(false);
  const [enrichedItems, setEnrichedItems] = useState([]);
  const fileInputRef = useRef(null);
  const cameraInputRef = useRef(null);

  // ONE shared calculation for every document popup: the cost is normalised
  // through the product's packaging and the margin is over REVENUE. The old
  // local formula was `Σ buy_price × quantity` with a margin over cost, which
  // charged a per-carton purchase price once per unit sold. See
  // src/lib/documentProfit.js.
  const profit = useMemo(() => documentProfit(enrichedItems), [enrichedItems]);

  useEffect(() => {
    if (!invoice?.id) { setEnrichedItems([]); return; }
    fetchAttachments();
    enrichItemsWithCost();
  }, [invoice?.id]);

  const enrichItemsWithCost = async () => {
    const items = invoice?.items || [];
    const missingIds = items
      .filter(i => (i.buy_price === undefined || i.buy_price === null || i.buy_price === "") && i.product_id)
      .map(i => i.product_id);

    if (missingIds.length === 0) {
      setEnrichedItems(items);
      return;
    }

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

  const fetchAttachments = async () => {
    setLoadingAttachments(true);
    try {
      const { data, error } = await supabase
        .from("invoice_attachments")
        .select("*")
        .eq("invoice_id", invoice.id)
        .order("created_at", { ascending: false });
      if (!error) setAttachments(data || []);
    } finally {
      setLoadingAttachments(false);
    }
  };

  const uploadFile = async (file) => {
    if (!file) return;
    setUploading(true);
    try {
      const ext = file.name.split(".").pop();
      const safeName = `${Date.now()}_${file.name.replace(/[^a-zA-Z0-9._-]/g, "_")}`;
      const filePath = `${invoice.id}/${safeName}`;

      const { error: uploadError } = await supabase.storage
        .from(BUCKET)
        .upload(filePath, file, { upsert: false });

      if (uploadError) {
        toast.error("שגיאה בהעלאת הקובץ: " + uploadError.message);
        return;
      }

      const { data: { publicUrl } } = supabase.storage.from(BUCKET).getPublicUrl(filePath);

      const { error: dbError } = await supabase
        .from("invoice_attachments")
        .insert({ invoice_id: invoice.id, file_url: publicUrl, file_name: file.name });

      if (dbError) {
        toast.error("שגיאה בשמירת הקובץ: " + dbError.message);
        return;
      }

      toast.success("הקובץ צורף בהצלחה");
      fetchAttachments();
    } finally {
      setUploading(false);
    }
  };

  const handleFileChange = (e) => {
    const file = e.target.files?.[0];
    if (file) uploadFile(file);
    e.target.value = "";
  };

  const handleDelete = async (attachment) => {
    // The same file can be attached to several invoices — one cheque paying
    // several of them is stored once and linked from each. Removing the
    // storage object here would blank the attachment on all of them, so this
    // removes only THIS invoice's link and deletes the file when it was the
    // last reference. See src/lib/attachmentLinks.js.
    const res = await deleteAttachmentLink({ supabase, bucket: BUCKET, attachment });
    if (!res.ok) {
      toast.error(res.error || "שגיאה במחיקת הצרופה");
      return;
    }
    setAttachments(prev => prev.filter(a => a.id !== attachment.id));
    toast.success("הצרופה נמחקה");
    if (res.warning) toast.warning(res.warning);
  };

  if (!invoice) return null;

  const handlePDF = () => {
    downloadFinbotPdf(invoice);
  };

  const handleWhatsApp = () => {
    const customerName = selectedCustomer?.name || invoice.customer_name || "";
    const msg = formatWhatsAppMessage(businessSettings?.whatsapp_template, { name: customerName, number: displayInvoiceNumber(invoice) !== "—" ? displayInvoiceNumber(invoice) : invoice.id, amount: (invoice.total || 0).toLocaleString("he-IL", { minimumFractionDigits: 2, maximumFractionDigits: 2 }), docType: "חשבונית" });
    const bankDetails = "\n\nלתשלום בהעברה בנקאית:\nבנק לאומי (10)\nסניף: 882\nחשבון: 11814/48\nעל שם: א.ד שיווק והפצה";
    const finalMsg = (invoice.external_pdf_url ? `${msg}\n\n${invoice.external_pdf_url}` : msg) + bankDetails;
    window.open(`https://wa.me/?text=${encodeURIComponent(finalMsg)}`, "_blank");
  };

  return (
    <Dialog open={!!invoice} onOpenChange={onClose}>
      <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto" dir="rtl">
        <DialogHeader>
          <DialogTitle className="flex items-center justify-between">
            <span>חשבונית #{displayInvoiceNumber(invoice)}</span>
            <Badge className={getPaymentStatusColor(invoice.payment_status)}>
              {invoice.payment_status || "—"}
            </Badge>
          </DialogTitle>
        </DialogHeader>

        <div className="grid grid-cols-2 gap-4 text-sm border border-border rounded-lg p-4 bg-muted/30">
          <div>
            <p className="font-semibold text-muted-foreground mb-1">מפרטי</p>
            <p className="font-bold">{businessSettings?.business_name || "העסק שלי"}</p>
            {businessSettings?.address && <p>{businessSettings.address}</p>}
            {businessSettings?.tax_id && <p>ח.פ: {businessSettings.tax_id}</p>}
          </div>
          <div>
            <p className="font-semibold text-muted-foreground mb-1">לקוח</p>
            <p className="font-bold">{invoice.customer_name}</p>
            {invoice.customer_tax_id && <p>ח.פ: {invoice.customer_tax_id}</p>}
            {invoice.customer_address && <p>{invoice.customer_address}</p>}
          </div>
        </div>

        <div className="grid grid-cols-2 gap-4 text-sm">
          <div><span className="text-muted-foreground">תאריך חשבונית: </span><span className="font-medium">{formatDate(invoice.date)}</span></div>
          {invoice.due_date && (
            <div><span className="text-muted-foreground">לתשלום עד: </span><span className="font-medium">{formatDate(invoice.due_date)}</span></div>
          )}
        </div>

        <div className="border border-border rounded-lg overflow-hidden">
          <table className="w-full text-sm">
            <thead className="bg-muted/50">
              <tr>
                <th className="text-right px-3 py-2">פריט</th>
                <th className="text-right px-3 py-2">כמות</th>
                <th className="text-right px-3 py-2">מחיר יחידה</th>
                <th className="text-right px-3 py-2">הנחה %</th>
                <th className="text-right px-3 py-2">סה״כ</th>
              </tr>
            </thead>
            <tbody>
              {(invoice.items || []).map((item, i) => (
                <tr key={i} className="border-t border-border hover:bg-muted/20">
                  <td className="px-3 py-2 font-medium">{item.name}</td>
                  <td className="px-3 py-2">{item.quantity} {item.unit || ""}</td>
                  <td className="px-3 py-2">₪{(item.unit_price || 0).toLocaleString()}</td>
                  <td className="px-3 py-2">{item.discount ? `${item.discount}%` : "—"}</td>
                  <td className="px-3 py-2 font-medium">₪{(item.total || 0).toLocaleString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="flex justify-end">
          <div className="w-64 space-y-1 text-sm">
            {invoice.subtotal != null && (
              <div className="flex justify-between">
                <span className="text-muted-foreground">סה״כ לפני מע״מ</span>
                <span>₪{(invoice.subtotal || 0).toLocaleString()}</span>
              </div>
            )}
            {/* Same reconciliation row as on the order. On a MONTHLY invoice this
                is the aggregate of every included order's adjustment, which is
                why it is labelled by sign rather than per order. */}
            {(() => {
              const adj = Math.round(((invoice.total || 0) - (invoice.subtotal || 0) - (invoice.vat_amount || 0)) * 100) / 100;
              if (Math.abs(adj) < 0.005) return null;
              return (
                <div className={`flex justify-between ${adj < 0 ? "text-red-600" : "text-amber-700"}`}>
                  <span>התאמת סכום</span>
                  <span>{adj < 0 ? "-" : "+"}₪{Math.abs(adj).toLocaleString()}</span>
                </div>
              );
            })()}
            {invoice.vat_amount != null && (
              <div className="flex justify-between">
                <span className="text-muted-foreground">מע״מ ({invoice.vat_rate || 17}%)</span>
                <span>₪{(invoice.vat_amount || 0).toLocaleString()}</span>
              </div>
            )}
            <div className="flex justify-between font-bold text-base border-t border-border pt-1 mt-1">
              <span>סה״כ</span>
              <span>₪{(invoice.total || 0).toLocaleString()}</span>
            </div>
            {invoice.paid_amount > 0 && (
              <div className="flex justify-between text-green-700">
                <span>שולם</span>
                <span>₪{(invoice.paid_amount || 0).toLocaleString()}</span>
              </div>
            )}
            {invoice.payment_status !== "שולם" && (
              <div className="flex justify-between font-bold text-red-600 border-t border-border pt-1 mt-1">
                <span>יתרה לתשלום</span>
                <span>₪{((invoice.total || 0) - (invoice.paid_amount || 0)).toLocaleString()}</span>
              </div>
            )}
          </div>
        </div>

        {invoice.notes && (
          <div className="text-sm">
            <span className="font-medium text-muted-foreground">הערות: </span>
            <span>{invoice.notes}</span>
          </div>
        )}

        {/* ── PAYMENT ATTACHMENTS ─────────────────────────────────────────── */}
        <div className="border border-border rounded-lg p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h4 className="text-sm font-semibold flex items-center gap-2">
              <Paperclip className="w-4 h-4" /> צירוף תשלום
            </h4>
            <div className="flex gap-2">
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*,application/pdf"
                className="hidden"
                onChange={handleFileChange}
              />
              <input
                ref={cameraInputRef}
                type="file"
                accept="image/*"
                capture="environment"
                className="hidden"
                onChange={handleFileChange}
              />
              {caps.canWritePayments && (<>
              <Button
                variant="outline"
                size="sm"
                disabled={uploading}
                onClick={() => fileInputRef.current?.click()}
                className="gap-1.5 text-xs"
              >
                {uploading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Paperclip className="w-3.5 h-3.5" />}
                העלאת קובץ
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={uploading}
                onClick={() => cameraInputRef.current?.click()}
                className="gap-1.5 text-xs"
              >
                <Camera className="w-3.5 h-3.5" />
                צילום
              </Button>
              </>)}
            </div>
          </div>

          {loadingAttachments ? (
            <div className="flex justify-center py-3">
              <Loader2 className="w-5 h-5 animate-spin text-muted-foreground" />
            </div>
          ) : attachments.length === 0 ? (
            <p className="text-xs text-muted-foreground text-center py-2">אין צרופות עדיין</p>
          ) : (
            <ul className="space-y-1.5">
              {attachments.map(att => (
                <li key={att.id} className="flex items-center justify-between gap-2 text-sm bg-muted/30 rounded-lg px-3 py-2">
                  <span className="truncate flex-1 text-xs">{att.file_name}</span>
                  <div className="flex gap-1 flex-shrink-0">
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-7 w-7"
                      onClick={() => openPrivateDocument(supabase, att.file_url, "payment-attachments").catch(() => toast.error("לא ניתן לפתוח את המסמך"))}
                      title="פתח"
                    >
                      <ExternalLink className="w-3.5 h-3.5" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-7 w-7 text-destructive hover:text-destructive"
                      onClick={() => handleDelete(att)}
                      title="מחק"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="flex gap-2 pt-2 border-t border-border flex-wrap">
          <Button onClick={handlePDF} className="gap-2" disabled={!hasFinbotPdf(invoice)} title={hasFinbotPdf(invoice) ? undefined : "אין חשבונית פינבוט"}>
            <Download className="w-4 h-4" />
            הורדת PDF
          </Button>
          <Button variant="outline" onClick={handleWhatsApp} className="gap-2 text-green-700 border-green-300 hover:bg-green-50">
            <MessageCircle className="w-4 h-4" />
            WhatsApp
          </Button>
          <Button variant="outline" onClick={() => setAccessCodeOpen(true)} className="gap-2 border-green-200 text-green-700 hover:bg-green-50">
            <TrendingUp className="w-4 h-4" /> רווחיות
          </Button>
          {caps.canWritePayments && invoice.payment_status !== "שולם" && onRecordPayment && (
            <Button variant="default" className="gap-2 bg-green-600 hover:bg-green-700" onClick={() => { onClose(); onRecordPayment(invoice); }}>
              <Wallet className="w-4 h-4" />
              רישום תשלום
            </Button>
          )}
          <Button variant="outline" onClick={onClose}>
            <X className="w-4 h-4 ml-1" /> סגור
          </Button>
        </div>

        <ProfitabilityAccessDialog
          open={accessCodeOpen}
          onOpenChange={setAccessCodeOpen}
          // THE CODE IS CHECKED BY THE SERVER. The column it used to be
          // compared against is readable by anon, so the comparison was
          // never a gate; the store that answers now holds only a hash.
          validate={verifyProfitabilityCode}
          onSuccess={() => { setAccessCodeOpen(false); setProfitabilityModalOpen(true); }}
        />
        <ProfitabilityModal
          open={profitabilityModalOpen}
          onOpenChange={setProfitabilityModalOpen}
          totalCostNet={profit.totalCostNet}
          totalSalesNet={profit.totalSalesNet}
          totalProfit={profit.totalProfit}
          profitMargin={profit.profitMargin}
          pendingLines={profit.pendingLines}
          pendingMessage={profit.message}
          itemCount={profit.itemCount}
          avgProfitPerItem={profit.avgProfitPerItem}
        />
      </DialogContent>
    </Dialog>
  );
}
