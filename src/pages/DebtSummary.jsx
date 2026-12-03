import { invoicePosition, canDeleteInvoice } from "@/lib/invoiceBalance";
import { useMemo, useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { base44 } from "@/api/base44Client";
import { supabase } from "@/api/supabaseClient";
import { useAuth } from "@/lib/AuthContext";
import { agentUiCaps } from "@/lib/agentPermissions";
import { useNavigate } from "react-router-dom";
import { Loader2, BookUser, Search, Users, ChevronRight, Trash2 } from "lucide-react";
import { Checkbox } from "@/components/ui/checkbox";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { toast } from "sonner";
import { getPaymentStatusColor } from "@/utils/statusColors";
import { formatCurrency } from "@/utils/formatCurrency";
import { displayInvoiceNumber } from "@/utils/invoiceDisplay";

const DEBT_BLOCK_THRESHOLD = 5000;

export default function DebtSummary() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const syncedRef = useRef(false);

  const { crmRole } = useAuth();
  const caps = agentUiCaps(crmRole);
  const canBlock = caps.canBlockCustomers;
  const { data: customers = [], isLoading: loadingCustomers } = useQuery({
    queryKey: ["customers"],
    queryFn: () => base44.entities.Customer.list(),
  });

  const { data: invoices = [], isLoading: loadingInvoices } = useQuery({
    queryKey: ["invoices"],
    queryFn: () => base44.entities.Invoice.list("-date"),
  });
  // Credit notes are needed to compute a debt at all: an invoice credited by
  // 200 of 1,000 owes 800, and that cannot be read off the invoice row.
  const { data: creditNotes = [], isLoading: loadingCreditNotes, isError: creditNotesError } = useQuery({
    queryKey: ["credit_notes"],
    queryFn: () => base44.entities.CreditNote.list("-created_at"),
    staleTime: 60_000,
  });

  const rows = useMemo(() => {
    // ========================================================================
    // THE DEBT IS DERIVED, AND ITS SIGN IS KEPT
    // ========================================================================
    // This used to be `total - paid_amount`, skipping only invoices marked
    // "שולם", which had two defects: a credited invoice still counted as a
    // debt, and `if (debt <= 0) continue` silently discarded every refund the
    // business owed — the figure vanished rather than appearing on the other
    // side.
    //
    // Now each invoice's position is computed from its total, its CONFIRMED
    // credits and its payments, and the two sides are carried separately.
    const debtMap = new Map();
    const refundMap = new Map();
    for (const inv of invoices) {
      const pos = invoicePosition(inv, creditNotes);
      if (pos.debtAg > 0) {
        debtMap.set(inv.customer_id, (debtMap.get(inv.customer_id) || 0) + pos.debtAg / 100);
      }
      if (pos.refundDueAg > 0) {
        refundMap.set(inv.customer_id, (refundMap.get(inv.customer_id) || 0) + pos.refundDueAg / 100);
      }
    }
    // A customer who is owed money but owes none still belongs on the screen.
    for (const cid of refundMap.keys()) if (!debtMap.has(cid)) debtMap.set(cid, 0);

    const customerMap = new Map(customers.map(c => [c.id, c]));

    return Array.from(debtMap.entries())
      .map(([customerId, totalDebt]) => {
        const refundDue = refundMap.get(customerId) || 0;
        const c = customerMap.get(customerId);
        return {
          id: customerId,
          name: c?.name || "לקוח לא ידוע",
          phone: c?.mobile || c?.phone || "—",
          isBlocked: !!c?.is_blocked,
          totalDebt,
          refundDue,
        };
      })
      .sort((a, b) => b.totalDebt - a.totalDebt);
  }, [invoices, customers, creditNotes]);

  // Auto-block/unblock based on debt threshold, runs once per load when data is ready
  useEffect(() => {
    if (loadingCustomers || loadingInvoices || loadingCreditNotes || creditNotesError || syncedRef.current) return;
    if (customers.length === 0) return;
    syncedRef.current = true;

    const debtMap = new Map(rows.map(r => [r.id, r.totalDebt]));
    const updates = [];

    for (const c of customers) {
      const debt = debtMap.get(c.id) || 0;
      // Blocking or releasing a customer is the owner's commercial decision.
      if (!canBlock) continue;
      if (debt > DEBT_BLOCK_THRESHOLD && !c.is_blocked) {
        updates.push(base44.entities.Customer.update(c.id, { is_blocked: true }));
      } else if (debt <= DEBT_BLOCK_THRESHOLD && c.is_blocked) {
        updates.push(base44.entities.Customer.update(c.id, { is_blocked: false }));
      }
    }

    if (updates.length > 0) {
      Promise.all(updates).then(() => {
        queryClient.invalidateQueries({ queryKey: ["customers"] });
      });
    }
  }, [loadingCustomers, loadingInvoices, loadingCreditNotes, creditNotesError, canBlock, customers, rows, queryClient]);

  const grandTotal = rows.reduce((s, r) => s + r.totalDebt, 0);
  // Shown beside the debt, never subtracted from it: a customer who owes 1,000
  // on one invoice and is owed 1,000 on another is not a customer at zero.
  const grandRefundDue = rows.reduce((s, r) => s + (r.refundDue || 0), 0);
  const loading = loadingCustomers || loadingInvoices || loadingCreditNotes;

  const [selectedId, setSelectedId] = useState(null);
  const [sidebarSearch, setSidebarSearch] = useState("");

  // Invoice delete state
  const [deleteInvoiceId, setDeleteInvoiceId] = useState(null);
  const [selectedInvoiceIds, setSelectedInvoiceIds] = useState(new Set());
  const [bulkDeleteOpen, setBulkDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [singleDeleteConfirmed, setSingleDeleteConfirmed] = useState(false);
  const [bulkDeleteConfirmed, setBulkDeleteConfirmed] = useState(false);

  const filteredRows = useMemo(() => {
    if (!sidebarSearch.trim()) return rows;
    const q = sidebarSearch.toLowerCase();
    return rows.filter(r => r.name.toLowerCase().includes(q) || r.phone.includes(q));
  }, [rows, sidebarSearch]);

  const selectedRow = rows.find(r => r.id === selectedId) || null;

  // Every invoice of this customer that is NOT settled — owed to us or owed
  // back to them. The old filter tested payment_status and total - paid, so a
  // credited invoice stayed on the list and a refund never appeared on it.
  const selectedInvoices = useMemo(() => {
    if (!selectedId) return [];
    return invoices
      .filter(inv => inv.customer_id === selectedId
                  && invoicePosition(inv, creditNotes).outstandingAg !== 0)
      .sort((a, b) => (b.date || "").localeCompare(a.date || ""));
  }, [invoices, selectedId, creditNotes]);

  // Clear invoice selection when switching customers
  useEffect(() => { setSelectedInvoiceIds(new Set()); }, [selectedId]);

  const toggleSelectInvoice = (id) => {
    const next = new Set(selectedInvoiceIds);
    next.has(id) ? next.delete(id) : next.add(id);
    setSelectedInvoiceIds(next);
  };

  const isAllInvoicesSelected = selectedInvoices.length > 0 && selectedInvoices.every(i => selectedInvoiceIds.has(i.id));

  const toggleSelectAllInvoices = () => {
    setSelectedInvoiceIds(isAllInvoicesSelected ? new Set() : new Set(selectedInvoices.map(i => i.id)));
  };

  const deleteInvoiceWithPayments = async (id) => {
    // The one place both the single and the bulk delete pass through. An agent
    // never deletes an invoice; the invoices table also denies it directly.
    if (!caps.canWriteInvoices) throw new Error("מחיקת חשבונית היא פעולה של המנהל.");
    // ========================================================================
    // AN INVOICE WITH A CONFIRMED CREDIT DOCUMENT IS NOT DELETABLE
    // ========================================================================
    // Step 2 below deletes every credit note for the invoice. Once one of them
    // has a Finbot document, that document is issued and reported, and nothing
    // here can withdraw it — so the deletion would leave a live credit document
    // with no record in this system to account for it. Refused instead.
    const invoice = invoices.find(i => i.id === id);
    const gate = canDeleteInvoice(invoice ?? { id }, creditNotes);
    if (!gate.allowed) {
      throw Object.assign(new Error(gate.message), { stage: "confirmed_credit" });
    }
    // 1. Null out invoices.credit_note_id so the FK from invoices → credit_notes is released
    const { error: unlinkErr } = await supabase
      .from("invoices")
      .update({ credit_note_id: null, credited_at: null })
      .eq("id", id);
    if (unlinkErr) throw Object.assign(new Error(unlinkErr.message), { stage: "unlink_credit" });
    // 2. Delete credit notes that reference this invoice
    const { error: creditErr } = await supabase.from("credit_notes").delete().eq("invoice_id", id);
    if (creditErr) throw Object.assign(new Error(creditErr.message), { stage: "credit_notes" });
    // 3. Delete payments that reference this invoice
    const { error: paymentsErr } = await supabase.from("payments").delete().eq("invoice_id", id);
    if (paymentsErr) throw Object.assign(new Error(paymentsErr.message), { stage: "payments" });
    // 4. Delete the invoice itself
    await base44.entities.Invoice.delete(id);
  };

  const handleDeleteInvoice = async () => {
    const idToDelete = deleteInvoiceId;
    setDeleteInvoiceId(null);
    try {
      await deleteInvoiceWithPayments(idToDelete);
      queryClient.setQueryData(["invoices"], (old = []) => (old || []).filter(i => i.id !== idToDelete));
      toast.success("חשבונית נמחקה");
    } catch (err) {
      if (err.stage === "confirmed_credit") {
        toast.error(err.message);
      } else if (err.stage === "unlink_credit") {
        toast.error("שגיאה בניתוק זיכוי מהחשבונית");
      } else if (err.stage === "credit_notes") {
        toast.error("שגיאה במחיקת זיכויים קשורים לחשבונית");
      } else if (err.stage === "payments") {
        toast.error("שגיאה במחיקת תשלומים קשורים לחשבונית");
      } else {
        toast.error("שגיאה במחיקת החשבונית");
      }
    }
  };

  const handleBulkDeleteInvoices = async () => {
    setDeleting(true);
    const ids = [...selectedInvoiceIds];
    setSelectedInvoiceIds(new Set());
    setBulkDeleteOpen(false);
    const results = await Promise.allSettled(ids.map(id => deleteInvoiceWithPayments(id)));
    const failed = results.filter(r => r.status === "rejected");
    const succeeded = ids.length - failed.length;
    queryClient.setQueryData(["invoices"], (old = []) => (old || []).filter(i => !ids.includes(i.id)));
    if (succeeded > 0) toast.success(`${succeeded} חשבוניות נמחקו`);
    if (failed.length > 0) toast.error(`${failed.length} חשבוניות לא נמחקו עקב שגיאה`);
    setDeleting(false);
  };

  // const fmtILS = v => `₪${(v || 0).toLocaleString("he-IL", { minimumFractionDigits: 2 })}`;
  const fmtILS = v => formatCurrency(v);

  // ── Heillo design tokens ──
  const ACCENT = "#F5885E";
  const DARK   = "#120F1C";
  const MUTED  = "#B2B0B1";

  return (
    /* OLD: <div dir="rtl"> */
    <div className="heillo-page" dir="rtl">

      {/* ── Page header ── */}
      {/* OLD: <div className="flex items-center justify-between mb-6"> */}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 20, flexWrap: "wrap", gap: 12 }}>
        <div>
          {/* OLD: <h1 className="text-2xl font-bold">יתרות חוב</h1> */}
          <h1 style={{ fontSize: 22, fontWeight: 700, color: "var(--heillo-text-primary)", margin: 0, fontFamily: "'Heebo', sans-serif" }}>יתרות חוב</h1>
          {/* OLD: <p className="text-muted-foreground text-sm mt-0.5"> */}
          <p style={{ fontSize: 13, color: MUTED, margin: "2px 0 0", fontFamily: "'Heebo', sans-serif" }}>לקוחות עם חשבוניות שטרם שולמו במלואן</p>
        </div>
        {!loading && !creditNotesError && rows.length > 0 && (
          <div style={{ textAlign: "left" }}>
            {/* OLD: <p className="text-xs text-muted-foreground">סה״כ חוב מצטבר</p> */}
            <p style={{ fontSize: 11, color: MUTED, margin: "0 0 2px", fontFamily: "'Heebo', sans-serif" }}>סה״כ חוב מצטבר</p>
            {/* OLD: <p className="text-2xl font-bold text-red-600"> */}
            <p style={{ fontSize: 24, fontWeight: 700, color: ACCENT, margin: 0, fontFamily: "'Heebo', sans-serif" }}>{fmtILS(grandTotal)}</p>
            {grandRefundDue > 0 && (
              <p style={{ fontSize: 12, color: "#b45309", margin: "4px 0 0", fontFamily: "'Heebo', sans-serif" }}>
                מתוך כך {fmtILS(grandRefundDue)} יתרת זכות ללקוחות (זיכויים שעלו על התשלומים)
              </p>
            )}
          </div>
        )}
      </div>

      {creditNotesError ? (
        <div role="alert" className="heillo-card" style={{ padding: 24, color: "#b91c1c" }}>
          לא ניתן לחשב יתרות: טעינת הזיכויים נכשלה. רענן את הדף.
        </div>
      ) : loading ? (
        <div style={{ display: "flex", justifyContent: "center", padding: "64px 0" }}>
          <Loader2 style={{ width: 28, height: 28, color: MUTED, animation: "spin 1s linear infinite" }} />
        </div>
      ) : rows.length === 0 ? (
        /* OLD: <div className="bg-card rounded-xl border border-border flex flex-col items-center justify-center py-16 gap-3 text-muted-foreground"> */
        <div className="heillo-card" style={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", padding: "64px 0", gap: 10 }}>
          <BookUser style={{ width: 40, height: 40, color: MUTED, opacity: 0.4 }} />
          <p style={{ fontWeight: 500, color: DARK, margin: 0, fontFamily: "'Heebo', sans-serif" }}>אין יתרות חוב פתוחות</p>
          <p style={{ fontSize: 13, color: MUTED, margin: 0, fontFamily: "'Heebo', sans-serif" }}>כל החשבוניות שולמו במלואן</p>
        </div>
      ) : (
        /* sidebar + main layout */
        <div style={{ display: "flex", flexDirection: "row", gap: 16, alignItems: "flex-start" }}>

          {/* ── RIGHT: customer sidebar ── */}
          {/* OLD: <aside className={`shrink-0 bg-white rounded-lg shadow-sm border border-gray-100 flex flex-col overflow-hidden w-full lg:w-72 ${...}`}> */}
          <aside className={`heillo-card ${selectedId ? "hidden lg:flex" : "flex"}`}
            style={{ flexShrink: 0, flexDirection: "column", overflow: "hidden", width: "100%", maxWidth: 288, padding: 0 }}>
            {/* OLD: <div className="px-4 py-3 border-b border-gray-100"> */}
            <div style={{ padding: "12px 16px", borderBottom: "1px solid rgba(0,0,0,0.05)" }}>
              {/* OLD: <p className="text-xs font-semibold uppercase tracking-wider text-gray-400 flex items-center gap-1.5 mb-2"> */}
              <p style={{ fontSize: 10, fontWeight: 600, textTransform: "uppercase", letterSpacing: "0.06em", color: MUTED, display: "flex", alignItems: "center", gap: 6, margin: "0 0 10px", fontFamily: "'Heebo', sans-serif" }}>
                <Users style={{ width: 13, height: 13 }} /> לקוחות ({rows.length})
              </p>
              <div style={{ position: "relative" }}>
                <Search style={{ position: "absolute", right: 12, top: "50%", transform: "translateY(-50%)", width: 15, height: 15, color: MUTED, pointerEvents: "none" }} />
                {/* OLD: <Input placeholder="חיפוש לקוח..." className="pr-9 h-9 text-sm" /> */}
                <input placeholder="חיפוש לקוח..." value={sidebarSearch} onChange={e => setSidebarSearch(e.target.value)}
                  className="heillo-input" style={{ width: "100%", boxSizing: "border-box", paddingRight: 38, height: 36 }} />
              </div>
            </div>
            {/* OLD: <div className="overflow-y-auto thin-scrollbar max-h-[calc(100vh-16rem)] space-y-2 p-2"> */}
            <div className="thin-scrollbar" style={{ overflowY: "auto", maxHeight: "calc(100vh - 16rem)", padding: 8, display: "flex", flexDirection: "column", gap: 6 }}>
              {filteredRows.map(row => {
                const isSel = selectedId === row.id;
                return (
                  /* OLD: <button className={`w-full text-right rounded-lg p-4 transition-all duration-150 ${isSel ? "bg-amber-500 text-white shadow-md" : "bg-white shadow-sm hover:shadow-md text-foreground"}`}> */
                  <button key={row.id} onClick={() => setSelectedId(row.id)}
                    style={{
                      width: "100%", textAlign: "right", borderRadius: 16, padding: 14,
                      border: "none", cursor: "pointer", transition: "all 0.15s ease",
                      background: isSel ? ACCENT : "#FFFFFF",
                      color: isSel ? "#FFFFFF" : DARK,
                      boxShadow: isSel ? "0 4px 16px rgba(245,136,94,0.3)" : "var(--heillo-card-shadow)",
                      fontFamily: "'Heebo', sans-serif",
                    }}
                    onMouseEnter={e => { if (!isSel) e.currentTarget.style.background = "var(--heillo-accent-light)"; }}
                    onMouseLeave={e => { if (!isSel) e.currentTarget.style.background = "#FFFFFF"; }}
                  >
                    <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 8 }}>
                      <div style={{ minWidth: 0 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                          {/* OLD: <span className="font-bold text-lg leading-snug truncate"> */}
                          <span style={{ fontWeight: 700, fontSize: 14, lineHeight: 1.3, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{row.name}</span>
                          {row.isBlocked && (
                            /* OLD: <span className="shrink-0 text-xs font-medium bg-red-500 text-white px-2 py-0.5 rounded-full"> */
                            <span style={{ flexShrink: 0, fontSize: 10, fontWeight: 600, background: "#ef4444", color: "#fff", padding: "2px 8px", borderRadius: 99 }}>חסום</span>
                          )}
                        </div>
                        {row.phone && row.phone !== "—" && (
                          /* OLD: <span className={`text-sm ${isSel ? "text-white/70" : "text-gray-500"}`}> */
                          <span style={{ fontSize: 12, color: isSel ? "rgba(255,255,255,0.75)" : MUTED }}>{row.phone}</span>
                        )}
                      </div>
                      {/* OLD: <span className={`shrink-0 font-bold text-base rounded-full px-3 py-1 ${isSel ? "bg-white/20 text-white" : "bg-red-100 text-red-700"}`}> */}
                      <span style={{
                        flexShrink: 0, fontWeight: 700, fontSize: 13, borderRadius: 99, padding: "3px 10px",
                        background: isSel ? "rgba(255,255,255,0.2)" : "rgba(245,136,94,0.1)",
                        color: isSel ? "#FFFFFF" : ACCENT,
                      }}>
                        {fmtILS(row.totalDebt)}
                        {row.refundDue > 0 && (
                          <span style={{ display: "block", fontSize: 11, color: "#b45309", fontWeight: 500 }}>
                            זכות {fmtILS(row.refundDue)}
                          </span>
                        )}
                      </span>
                    </div>
                  </button>
                );
              })}
              {filteredRows.length === 0 && (
                <p style={{ fontSize: 13, color: MUTED, textAlign: "center", padding: "24px 0", fontFamily: "'Heebo', sans-serif" }}>לא נמצאו לקוחות</p>
              )}
            </div>
          </aside>

          {/* ── LEFT: main detail area ── */}
          {/* OLD: <div className={`flex-1 min-w-0 ${selectedId ? "block" : "hidden lg:block"}`}> */}
          <div className={selectedId ? "block" : "hidden lg:block"} style={{ flex: 1, minWidth: 0 }}>
            {!selectedRow ? (
              /* OLD: <div className="bg-white rounded-lg shadow-sm border border-gray-100 flex flex-col items-center justify-center py-20 gap-3 text-muted-foreground"> */
              <div className="heillo-card" style={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", padding: "80px 0", gap: 10 }}>
                <BookUser style={{ width: 40, height: 40, color: MUTED, opacity: 0.3 }} />
                <p style={{ fontWeight: 500, color: DARK, margin: 0, fontFamily: "'Heebo', sans-serif" }}>בחר לקוח מהרשימה</p>
                <p style={{ fontSize: 13, color: MUTED, margin: 0, fontFamily: "'Heebo', sans-serif" }}>לחץ על לקוח כדי לראות את פירוט החוב שלו</p>
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>

                {/* ── Customer header ── */}
                {/* OLD: <div className="bg-white rounded-lg shadow-sm border border-gray-100 p-5 flex items-center justify-between gap-4"> */}
                <div className="heillo-card" style={{ padding: 20, display: "flex", alignItems: "center", justifyContent: "space-between", gap: 16, flexWrap: "wrap" }}>
                  <div>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 4 }}>
                      {/* OLD: <button onClick={() => setSelectedId(null)} className="lg:hidden flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground transition-colors"> */}
                      <button onClick={() => setSelectedId(null)} className="lg:hidden"
                        style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 13, color: MUTED, background: "none", border: "none", cursor: "pointer", fontFamily: "'Heebo', sans-serif" }}>
                        <ChevronRight style={{ width: 15, height: 15 }} /> חזרה
                      </button>
                      {/* OLD: <h2 className="text-xl font-bold"> */}
                      <h2 style={{ fontSize: 18, fontWeight: 700, color: DARK, margin: 0, fontFamily: "'Heebo', sans-serif" }}>{selectedRow.name}</h2>
                    </div>
                    {/* OLD: <div className="flex gap-4 text-sm text-muted-foreground"> */}
                    <div style={{ display: "flex", gap: 16, fontSize: 13, color: MUTED, fontFamily: "'Heebo', sans-serif" }}>
                      {selectedRow.phone && selectedRow.phone !== "—" && <span>📞 {selectedRow.phone}</span>}
                      {selectedRow.isBlocked && <span style={{ color: "#ef4444", fontWeight: 500 }}>🚫 חסום</span>}
                    </div>
                  </div>
                  <div style={{ textAlign: "left", flexShrink: 0 }}>
                    {/* OLD: <p className="text-xs text-muted-foreground mb-0.5">יתרת חוב</p> */}
                    <p style={{ fontSize: 11, color: MUTED, margin: "0 0 2px", fontFamily: "'Heebo', sans-serif" }}>יתרת חוב</p>
                    {/* OLD: <p className="text-2xl font-bold text-red-600"> */}
                    <p style={{ fontSize: 24, fontWeight: 700, color: ACCENT, margin: 0, fontFamily: "'Heebo', sans-serif" }}>{fmtILS(selectedRow.totalDebt)}</p>
                    {selectedRow.refundDue > 0 && (
                      <p style={{ fontSize: 12, color: "#b45309", margin: "4px 0 0", fontFamily: "'Heebo', sans-serif" }}>
                        ועוד {fmtILS(selectedRow.refundDue)} יתרת זכות ללקוח
                      </p>
                    )}
                  </div>
                </div>

                {/* ── Invoice breakdown ── */}
                {/* OLD: <div className="bg-white rounded-lg shadow-sm border border-gray-100 overflow-hidden"> */}
                <div className="heillo-card">
                  {/* OLD: <div className="px-5 py-3 border-b border-gray-100 flex items-center justify-between"> */}
                  <div style={{ padding: "14px 20px", borderBottom: "1px solid rgba(0,0,0,0.05)", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
                    <h3 style={{ fontSize: 13, fontWeight: 600, color: DARK, margin: 0, fontFamily: "'Heebo', sans-serif" }}>חשבוניות פתוחות ({selectedInvoices.length})</h3>
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      {caps.canWriteInvoices && selectedInvoiceIds.size > 0 && (
                        <button
                          onClick={() => setBulkDeleteOpen(true)}
                          disabled={deleting}
                          style={{ fontSize: 12, padding: "6px 14px", display: "flex", alignItems: "center", gap: 5, background: "#ef4444", color: "#fff", border: "none", borderRadius: 10, cursor: "pointer", fontFamily: "'Heebo', sans-serif", fontWeight: 600 }}>
                          <Trash2 style={{ width: 13, height: 13 }} /> מחק בחירה ({selectedInvoiceIds.size})
                        </button>
                      )}
                      <button className="heillo-btn-primary"
                        style={{ fontSize: 12, padding: "6px 14px", display: "flex", alignItems: "center", gap: 5 }}
                        onClick={() => navigate(`/customer-ledger?customer=${selectedRow.id}`)}>
                        <BookUser style={{ width: 13, height: 13 }} /> פתח כרטסת
                      </button>
                    </div>
                  </div>
                  <div style={{ overflowX: "auto" }}>
                    {/* OLD: <Table className="[&_td]:py-3 [&_td]:px-4 [&_th]:px-4"><TableHeader><TableRow className="bg-gray-50"> */}
                    <table style={{ width: "100%", borderCollapse: "collapse", fontFamily: "'Heebo', sans-serif" }}>
                      <thead className="heillo-table-header">
                        <tr>
                          <th style={{ padding: "14px 12px 14px 20px", width: 36 }}>
                            <Checkbox checked={isAllInvoicesSelected} onCheckedChange={toggleSelectAllInvoices} />
                          </th>
                          {["מספר חשבונית", "תאריך", "סכום חשבונית", "שולם", "יתרה לתשלום", "סטטוס"].map(col => (
                            <th key={col} style={{ padding: "14px 20px", textAlign: "right", whiteSpace: "nowrap" }}>{col}</th>
                          ))}
                          <th style={{ padding: "14px 20px", width: 40 }} />
                        </tr>
                      </thead>
                      <tbody>
                        {selectedInvoices.map((inv, i) => {
                          const position = invoicePosition(inv, creditNotes);
                           const remaining = position.outstandingAg / 100;
                          const isChecked = selectedInvoiceIds.has(inv.id);
                          return (
                            <tr key={inv.id} className="heillo-table-row"
                              style={{ borderBottom: i < selectedInvoices.length - 1 ? "1px solid rgba(0,0,0,0.04)" : "none" }}>
                              <td style={{ padding: "14px 12px 14px 20px" }}>
                                <Checkbox checked={isChecked} onCheckedChange={() => toggleSelectInvoice(inv.id)} />
                              </td>
                              <td style={{ padding: "14px 20px", fontWeight: 600, fontSize: 13, color: DARK }}>#{displayInvoiceNumber(inv)}</td>
                              <td style={{ padding: "14px 20px", fontSize: 13, color: MUTED }}>{inv.date?.slice(0, 10).split("-").reverse().join("/") || "—"}</td>
                              <td style={{ padding: "14px 20px", fontSize: 13, color: DARK }}>{fmtILS(inv.total)}</td>
                              <td style={{ padding: "14px 20px", fontSize: 13, color: "#16a34a", fontWeight: 500 }}>{fmtILS(position.paidAg / 100)}</td>
                              <td style={{ padding: "14px 20px", fontSize: 13, fontWeight: 700, color: ACCENT }}>{fmtILS(remaining)}{position.creditedAg > 0 && <div style={{ fontSize: 11, fontWeight: 500, color: MUTED }}>לאחר זיכוי {fmtILS(position.creditedAg / 100)}</div>}</td>
                              <td style={{ padding: "14px 20px" }}>
                                <span className={`heillo-badge ${getPaymentStatusColor(inv.payment_status)}`}>{inv.payment_status}</span>
                              </td>
                              <td style={{ padding: "14px 20px" }}>
                                {/* Deleting an invoice deletes its payments
                                    and credit notes with it: the owner's act,
                                    never an agent's. */}
                                {caps.canWriteInvoices && (
                                <button onClick={() => setDeleteInvoiceId(inv.id)}
                                  style={{ background: "none", border: "none", cursor: "pointer", color: MUTED, display: "flex", alignItems: "center", padding: 4, borderRadius: 6 }}
                                  onMouseEnter={e => e.currentTarget.style.color = "#ef4444"}
                                  onMouseLeave={e => e.currentTarget.style.color = MUTED}>
                                  <Trash2 style={{ width: 15, height: 15 }} />
                                </button>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>

              </div>
            )}
          </div>
        </div>
      )}

      {/* Single invoice delete confirmation */}
      <AlertDialog open={!!deleteInvoiceId} onOpenChange={(open) => { if (!open) { setDeleteInvoiceId(null); setSingleDeleteConfirmed(false); } }}>
        <AlertDialogContent dir="rtl">
          <AlertDialogHeader>
            <AlertDialogTitle>מחיקת חשבונית</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                <p style={{ margin: 0, fontSize: 13, lineHeight: 1.6 }}>
                  <strong>שים לב:</strong> על פי חוק, יש לשמור חשבוניות. מחיקה היא בלתי הפיכה ותמחק לצמיתות גם זיכויים ותשלומים מקושרים.
                  פעולה זו מיועדת בעיקר לניקוי נתוני בדיקה שגויים — לא למחיקת חשבוניות אמיתיות.
                </p>
                <label style={{ display: "flex", alignItems: "flex-start", gap: 10, cursor: "pointer", fontSize: 13, lineHeight: 1.5 }}>
                  <Checkbox checked={singleDeleteConfirmed} onCheckedChange={setSingleDeleteConfirmed} style={{ marginTop: 2, flexShrink: 0 }} />
                  <span>אני מבין/ה שזו פעולה בלתי הפיכה ומאשר/ת שזו אינה חשבונית אמיתית שיש חובה לשמור</span>
                </label>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => setSingleDeleteConfirmed(false)}>ביטול</AlertDialogCancel>
            <AlertDialogAction onClick={handleDeleteInvoice} disabled={!singleDeleteConfirmed} className="bg-destructive text-destructive-foreground">מחק</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Bulk invoice delete confirmation */}
      <AlertDialog open={bulkDeleteOpen} onOpenChange={(open) => { setBulkDeleteOpen(open); if (!open) setBulkDeleteConfirmed(false); }}>
        <AlertDialogContent dir="rtl">
          <AlertDialogHeader>
            <AlertDialogTitle>מחיקת {selectedInvoiceIds.size} חשבוניות</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                <p style={{ margin: 0, fontSize: 13, lineHeight: 1.6 }}>
                  <strong>שים לב:</strong> על פי חוק, יש לשמור חשבוניות. מחיקה היא בלתי הפיכה ותמחק לצמיתות גם זיכויים ותשלומים מקושרים לכל אחת מהחשבוניות שנבחרו.
                  פעולה זו מיועדת בעיקר לניקוי נתוני בדיקה שגויים — לא למחיקת חשבוניות אמיתיות.
                </p>
                <label style={{ display: "flex", alignItems: "flex-start", gap: 10, cursor: "pointer", fontSize: 13, lineHeight: 1.5 }}>
                  <Checkbox checked={bulkDeleteConfirmed} onCheckedChange={setBulkDeleteConfirmed} style={{ marginTop: 2, flexShrink: 0 }} />
                  <span>אני מבין/ה שזו פעולה בלתי הפיכה ומאשר/ת שאלו אינן חשבוניות אמיתיות שיש חובה לשמור</span>
                </label>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => setBulkDeleteConfirmed(false)}>ביטול</AlertDialogCancel>
            <AlertDialogAction onClick={handleBulkDeleteInvoices} disabled={deleting || !bulkDeleteConfirmed} className="bg-destructive text-destructive-foreground">מחק הכל</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
