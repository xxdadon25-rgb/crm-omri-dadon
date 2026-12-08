import MonthlyControlReport from "@/components/MonthlyControlReport";
import { toAgorot, toShekels } from "@/lib/packagingMath";
import { invoicePosition } from "@/lib/invoiceBalance";
import { useState, useEffect, useCallback } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { supabase } from "@/api/supabaseClient";
import { scopedProducts } from "@/lib/agentScope";
import { formatCurrency } from "@/utils/formatCurrency";
import { displayInvoiceNumber } from "@/utils/invoiceDisplay";
import { RefreshCw, CheckCircle2, AlertTriangle, XCircle, Loader2 } from "lucide-react";

// ─── helpers ────────────────────────────────────────────────────────────────

function fmtDate(d) {
  if (!d) return "—";
  return d.slice(0, 10).split("-").reverse().join("/");
}

async function getUserId() {
  const { data: { user } } = await supabase.auth.getUser();
  return user?.id;
}

// ─── Check queries ───────────────────────────────────────────────────────────

async function checkNegativeStock() {
  // The agent reads the shielded catalogue; the owner's query is unchanged.
  const scoped = await scopedProducts();
  if (scoped.isAgent) return scoped.rows.filter((p) => Number(p.quantity) < 0);
  const uid = await getUserId();
  const { data, error } = await supabase
    .from("products")
    .select("id,name,sku,barcode,quantity")
    .eq("user_id", uid)
    .lt("quantity", 0);
  if (error) throw error;
  return data ?? [];
}

async function checkBlockedWithOpenOrders() {
  const uid = await getUserId();
  // Fetch open orders
  const { data: orders, error: oErr } = await supabase
    .from("orders")
    .select("id,order_number,date,customer_id,customer_name,status")
    .eq("user_id", uid)
    .not("status", "in", '("הושלם","בוטל")');
  if (oErr) throw oErr;
  if (!orders?.length) return [];

  // Fetch blocked customers
  const { data: customers, error: cErr } = await supabase
    .from("customers")
    .select("id,name,is_blocked")
    .eq("user_id", uid)
    .eq("is_blocked", true);
  if (cErr) throw cErr;

  const blockedIds = new Set((customers ?? []).map(c => c.id));
  return orders.filter(o => blockedIds.has(o.customer_id));
}

async function checkOverpaidInvoices() {
  const uid = await getUserId();
  const { data, error } = await supabase
    .from("invoices")
    .select("id,invoice_number,external_invoice_number,customer_name,total,paid_amount")
    .eq("user_id", uid)
    .filter("paid_amount", "gt", "total");
  if (error) throw error;
  // supabase column comparison filter may not work cross-column; filter client-side as fallback
  const all = data ?? [];
  return all.filter(i => (toAgorot(i.paid_amount) ?? 0) > (toAgorot(i.total) ?? 0));
}

async function checkOverpaidInvoicesFallback() {
  const uid = await getUserId();
  const { data, error } = await supabase
    .from("invoices")
    .select("id,invoice_number,external_invoice_number,customer_name,total,paid_amount")
    .eq("user_id", uid)
    .gt("paid_amount", 0);
  if (error) throw error;
  return (data ?? []).filter(i => (toAgorot(i.paid_amount) ?? 0) > (toAgorot(i.total) ?? 0));
}

async function checkHighDebtNotBlocked() {
  const uid = await getUserId();
  const [{ data: customers, error: cErr }, { data: invoices, error: iErr }, {data: credits,error: creditErr}] = await Promise.all([
    supabase.from("customers").select("id,name,is_blocked").eq("user_id", uid).eq("is_blocked", false),
    supabase.from("invoices").select("id,customer_id,total,paid_amount,credited_at,credit_note_id").eq("user_id", uid),
    supabase.from("credit_notes").select("invoice_id,total,finbot_status,external_credit_note_number").eq("user_id",uid),
  ]);
  if (cErr) throw cErr;
  if (iErr) throw iErr;
  if (creditErr) throw creditErr;

  const debtMap = new Map();
  for (const inv of invoices ?? []) {
    const debt = invoicePosition(inv,credits).debtAg / 100;
    if (debt > 0) debtMap.set(inv.customer_id, (debtMap.get(inv.customer_id) || 0) + debt);
  }

  return (customers ?? [])
    .map(c => ({ ...c, totalDebt: debtMap.get(c.id) || 0 }))
    .filter(c => c.totalDebt > 7000);
}

async function checkFulfilledNoDeduction() {
  const uid = await getUserId();
  const { data, error } = await supabase
    .from("orders")
    .select("id,order_number,date,customer_name,fulfilled,inventory_deducted")
    .eq("user_id", uid)
    .eq("fulfilled", true)
    .or("inventory_deducted.is.null,inventory_deducted.eq.false");
  if (error) throw error;
  return data ?? [];
}

async function checkStaleSupplierOrders() {
  const uid = await getUserId();
  const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  const [{ data: orders, error: oErr }, { data: suppliers, error: sErr }] = await Promise.all([
    supabase.from("supplier_orders")
      .select("id,supplier_id,order_date,status,created_at")
      .eq("user_id", uid)
      .not("status", "in", '("הושלם","בוטל")')
      .lt("created_at", cutoff),
    supabase.from("suppliers").select("id,name").eq("user_id", uid),
  ]);
  if (oErr) throw oErr;
  if (sErr) throw sErr;
  const nameMap = Object.fromEntries((suppliers ?? []).map(s => [s.id, s.name]));
  return (orders ?? []).map(o => ({ ...o, supplier_name: nameMap[o.supplier_id] || "—" }));
}

async function checkConvertedQuotesWrongStatus() {
  const uid = await getUserId();
  const [{ data: quotes, error: qErr }, { data: orders, error: oErr }] = await Promise.all([
    supabase.from("quotes")
      .select("id,quote_number,customer_name,status")
      .eq("user_id", uid)
      .in("status", ["טיוטה", "ממתין לאישור"]),
    supabase.from("orders").select("quote_id").eq("user_id", uid).not("quote_id", "is", null),
  ]);
  if (qErr) throw qErr;
  if (oErr) throw oErr;
  const linkedQuoteIds = new Set((orders ?? []).map(o => o.quote_id).filter(Boolean));
  return (quotes ?? []).filter(q => linkedQuoteIds.has(q.id));
}

async function checkOrderMissingProducts() {
  const uid = await getUserId();
  const scoped = await scopedProducts();
  const [{ data: orders, error: oErr }, { data: products, error: pErr }] = await Promise.all([
    // Orders: the agent's own reader returns the assigned customers' orders
    // with their line costs stripped, which is all this check reads.
    scoped.isAgent
      ? supabase.rpc("sales_agent_order_history", { p_customer_id: null })
      : supabase.from("orders")
          .select("id,order_number,customer_name,items")
          .eq("user_id", uid)
          .not("status", "in", '("הושלם","בוטל")'),
    scoped.isAgent
      ? Promise.resolve({ data: scoped.rows.map((p) => ({ id: p.id })), error: null })
      : supabase.from("products").select("id").eq("user_id", uid),
  ]);
  if (oErr) throw oErr;
  if (pErr) throw pErr;
  const productIds = new Set((products ?? []).map(p => p.id));
  const issues = [];
  for (const order of orders ?? []) {
    const items = Array.isArray(order.items) ? order.items : [];
    for (const item of items) {
      if (item.product_id && !productIds.has(item.product_id)) {
        issues.push({
          key: `${order.id}-${item.product_id}`,
          order_number: order.order_number,
          customer_name: order.customer_name,
          missing_name: item.name || item.product_name || "—",
          missing_id: item.product_id,
        });
      }
    }
  }
  return issues;
}

async function checkDuplicateDocNumbers() {
  const uid = await getUserId();
  const [{ data: invoices,error: ie }, { data: quotes,error: qe }, { data: orders,error: oe }] = await Promise.all([
    supabase.from("invoices").select("external_invoice_number").eq("user_id", uid),
    supabase.from("quotes").select("quote_number").eq("user_id", uid),
    supabase.from("orders").select("order_number").eq("user_id", uid),
  ]);
  if (ie || qe || oe) throw (ie || qe || oe);
  const dupes = [];
  const findDupes = (rows, field, label) => {
    const counts = {};
    for (const r of rows ?? []) {
      const v = r[field];
      if (v != null && String(v).trim() !== "") counts[v] = (counts[v] || 0) + 1;
    }
    for (const [num, count] of Object.entries(counts)) {
      if (count > 1) dupes.push({ key: `${label}-${num}`, type: label, number: num, count });
    }
  };
  findDupes(invoices, "external_invoice_number", "חשבונית חיצונית");
  findDupes(quotes, "quote_number", "הצעת מחיר");
  findDupes(orders, "order_number", "הזמנה");
  return dupes;
}

async function checkBuyPriceHigherThanSell() {
  const uid = await getUserId();
  const { data, error } = await supabase
    .from("products")
    .select("id,name,sku,buy_price,sell_price")
    .eq("user_id", uid)
    .gt("buy_price", 0)
    .gt("sell_price", 0);
  if (error) throw error;
  return (data ?? []).filter(p => (p.buy_price || 0) >= (p.sell_price || 0));
}

// ─── Technical health checks ────────────────────────────────────────────────

async function pingDatabase() {
  const t0 = performance.now();
  const { error } = await supabase.from("products").select("count", { count: "exact", head: true });
  const ms = Math.round(performance.now() - t0);
  if (error) return { status: "error", ms };
  if (ms > 5000) return { status: "slow_critical", ms };
  if (ms > 2000) return { status: "slow", ms };
  return { status: "ok", ms };
}

async function pingStorage(bucket) {
  const { error } = await supabase.storage.from(bucket).list("", { limit: 1 });
  return { status: error ? "error" : "ok", error: error?.message };
}

async function pingProductsFetch() {
  const t0 = performance.now();
  const { error } = await supabase.from("products").select("id");
  const ms = Math.round(performance.now() - t0);
  if (error) return { status: "error", ms };
  if (ms > 3000) return { status: "very_slow", ms };
  if (ms > 1000) return { status: "slow", ms };
  return { status: "ok", ms };
}

// ─── Heillo design tokens (module-level for sub-components) ─────────────────
const _DARK  = "#120F1C";
const _MUTED = "#B2B0B1";
const _ACCENT = "#F5885E";

// ─── Sub-components ──────────────────────────────────────────────────────────

function CheckCard({ title, description, isLoading, error, issues, children }) {
  const count = issues?.length ?? 0;
  const ok = !error && count === 0;

  return (
    /* OLD: <div className="bg-card border border-border rounded-xl overflow-hidden"> */
    <div className="heillo-card" style={{ overflow: "hidden" }}>
      {/* OLD: <div className="px-5 py-4 flex items-start justify-between gap-3 border-b border-border"> */}
      <div style={{ padding: "16px 20px", display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 12, borderBottom: "1px solid rgba(0,0,0,0.05)" }}>
        <div>
          {/* OLD: <h3 className="font-semibold text-base">{title}</h3> */}
          <h3 style={{ fontSize: 15, fontWeight: 700, color: _DARK, margin: 0, fontFamily: "'Heebo', sans-serif" }}>{title}</h3>
          {/* OLD: <p className="text-sm text-muted-foreground mt-0.5">{description}</p> */}
          <p style={{ fontSize: 13, color: _MUTED, margin: "2px 0 0", fontFamily: "'Heebo', sans-serif" }}>{description}</p>
        </div>
        <div style={{ flexShrink: 0, marginTop: 2 }}>
          {isLoading ? (
            /* OLD: <Badge className="bg-gray-100 text-gray-500">בודק...</Badge> */
            <span className="heillo-badge" style={{ background: "rgba(0,0,0,0.05)", color: _MUTED }}>בודק...</span>
          ) : error ? (
            /* OLD: <Badge className="bg-red-100 text-red-700">שגיאה</Badge> */
            <span className="heillo-badge" style={{ background: "rgba(239,68,68,0.1)", color: "#ef4444" }}>שגיאה</span>
          ) : ok ? (
            /* OLD: <Badge className="bg-green-100 text-green-700 flex items-center gap-1"><CheckCircle2 .../> תקין</Badge> */
            <span className="heillo-badge" style={{ background: "rgba(22,163,74,0.1)", color: "#15803d", display: "inline-flex", alignItems: "center", gap: 5 }}>
              <CheckCircle2 style={{ width: 13, height: 13 }} /> תקין
            </span>
          ) : (
            /* OLD: <Badge className="bg-amber-100 text-amber-700 flex items-center gap-1"><AlertTriangle .../> {count} בעיות</Badge> */
            <span className="heillo-badge" style={{ background: "rgba(245,136,94,0.12)", color: _ACCENT, display: "inline-flex", alignItems: "center", gap: 5 }}>
              <AlertTriangle style={{ width: 13, height: 13 }} /> {count} בעיות
            </span>
          )}
        </div>
      </div>

      {!isLoading && !error && count > 0 && (
        <div style={{ overflowX: "auto" }}>{children}</div>
      )}

      {!isLoading && !error && ok && (
        /* OLD: <div className="px-5 py-4 text-sm text-green-600 flex items-center gap-2"> */
        <div style={{ padding: "14px 20px", fontSize: 13, color: "#16a34a", display: "flex", alignItems: "center", gap: 8, fontFamily: "'Heebo', sans-serif" }}>
          <CheckCircle2 style={{ width: 15, height: 15 }} /> לא נמצאו בעיות
        </div>
      )}

      {error && (
        /* OLD: <div className="px-5 py-4 text-sm text-red-600"> */
        <div style={{ padding: "14px 20px", fontSize: 13, color: "#ef4444", fontFamily: "'Heebo', sans-serif" }}>
          שגיאה בטעינה: {error.message}
        </div>
      )}
    </div>
  );
}

function TechCheckCard({ title, description, loading, badge, detail }) {
  return (
    /* OLD: <div className="bg-card border border-border rounded-xl overflow-hidden"> */
    <div className="heillo-card" style={{ padding: 16 }}>
      {/* OLD: <div className="px-5 py-4 flex items-start justify-between gap-3"> */}
      <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 12 }}>
        <div>
          {/* OLD: <h3 className="font-semibold text-base">{title}</h3> */}
          <h3 style={{ fontSize: 14, fontWeight: 700, color: _DARK, margin: 0, fontFamily: "'Heebo', sans-serif" }}>{title}</h3>
          {/* OLD: <p className="text-sm text-muted-foreground mt-0.5">{description}</p> */}
          <p style={{ fontSize: 12, color: _MUTED, margin: "2px 0 0", fontFamily: "'Heebo', sans-serif" }}>{description}</p>
          {!loading && detail && <p style={{ fontSize: 12, fontWeight: 500, color: _DARK, margin: "4px 0 0", fontFamily: "'Heebo', sans-serif" }}>{detail}</p>}
        </div>
        <div style={{ flexShrink: 0, marginTop: 2 }}>
          {loading ? (
            /* OLD: <Badge className="bg-gray-100 text-gray-500 flex items-center gap-1"><Loader2 .../> בודק...</Badge> */
            <span className="heillo-badge" style={{ background: "rgba(0,0,0,0.05)", color: _MUTED, display: "inline-flex", alignItems: "center", gap: 5 }}>
              <Loader2 style={{ width: 12, height: 12, animation: "spin 1s linear infinite" }} /> בודק...
            </span>
          ) : badge}
        </div>
      </div>
    </div>
  );
}

// ─── Page ────────────────────────────────────────────────────────────────────

export default function QualityControl() {
  const queryClient = useQueryClient();

  const initTech = { loading: true, result: null };
  const [tech11, setTech11] = useState(initTech);
  const [tech12, setTech12] = useState(initTech);
  const [tech13, setTech13] = useState(initTech);
  const [tech14, setTech14] = useState(initTech);

  const runTechChecks = useCallback(async () => {
    setTech11({ loading: true, result: null });
    setTech12({ loading: true, result: null });
    setTech13({ loading: true, result: null });
    setTech14({ loading: true, result: null });
    const [r11, r12, r13, r14] = await Promise.all([
      pingDatabase(),
      pingStorage("product-images"),
      pingStorage("delivery-documents"),
      pingProductsFetch(),
    ]);
    setTech11({ loading: false, result: r11 });
    setTech12({ loading: false, result: r12 });
    setTech13({ loading: false, result: r13 });
    setTech14({ loading: false, result: r14 });
  }, []);

  useEffect(() => { runTechChecks(); }, [runTechChecks]);

  const { data: negStock = [],          isLoading: l1, error: e1 } = useQuery({ queryKey: ["qc_neg_stock"],             queryFn: checkNegativeStock });
  const { data: blockedOrders = [],     isLoading: l2, error: e2 } = useQuery({ queryKey: ["qc_blocked_orders"],        queryFn: checkBlockedWithOpenOrders });
  const { data: overpaid = [],          isLoading: l3, error: e3 } = useQuery({ queryKey: ["qc_overpaid"],              queryFn: checkOverpaidInvoicesFallback });
  const { data: highDebt = [],          isLoading: l4, error: e4 } = useQuery({ queryKey: ["qc_high_debt"],             queryFn: checkHighDebtNotBlocked });
  const { data: fulfilledNoDeduct = [], isLoading: l5, error: e5 } = useQuery({ queryKey: ["qc_fulfilled_no_deduct"],   queryFn: checkFulfilledNoDeduction });
  const { data: staleSupplierOrders=[], isLoading: l6, error: e6 } = useQuery({ queryKey: ["qc_stale_supplier_orders"], queryFn: checkStaleSupplierOrders });
  const { data: convertedQuotes = [],   isLoading: l7, error: e7 } = useQuery({ queryKey: ["qc_converted_quotes"],      queryFn: checkConvertedQuotesWrongStatus });
  const { data: missingProducts = [],   isLoading: l8, error: e8 } = useQuery({ queryKey: ["qc_missing_products"],      queryFn: checkOrderMissingProducts });
  const { data: dupeDocs = [],          isLoading: l9, error: e9 } = useQuery({ queryKey: ["qc_dupe_docs"],             queryFn: checkDuplicateDocNumbers });
  const { data: buyGtSell = [],         isLoading: l10,error: e10} = useQuery({ queryKey: ["qc_buy_gt_sell"],           queryFn: checkBuyPriceHigherThanSell });

  function refresh() {
    queryClient.invalidateQueries({queryKey:["monthly-control"]});
    ["qc_neg_stock","qc_blocked_orders","qc_overpaid","qc_high_debt","qc_fulfilled_no_deduct",
     "qc_stale_supplier_orders","qc_converted_quotes","qc_missing_products","qc_dupe_docs","qc_buy_gt_sell"
    ].forEach(k => {
      queryClient.removeQueries({ queryKey: [k] });
      queryClient.invalidateQueries({ queryKey: [k] });
    });
    runTechChecks();
  }

  const totalIssues = negStock.length + blockedOrders.length + overpaid.length + highDebt.length +
    fulfilledNoDeduct.length + staleSupplierOrders.length + convertedQuotes.length +
    missingProducts.length + dupeDocs.length + buyGtSell.length;

  const ACCENT = "#F5885E";
  const DARK   = "#120F1C";
  const MUTED  = "#B2B0B1";

  const tblStyle = { width: "100%", borderCollapse: "collapse", fontFamily: "'Heebo', sans-serif" };
  const thStyle  = { padding: "12px 20px", textAlign: "right", whiteSpace: "nowrap" };
  const tdBase   = { padding: "12px 20px", fontSize: 13, textAlign: "right", color: DARK };
  const tdMuted  = { ...tdBase, color: MUTED };
  const tdBold   = { ...tdBase, fontWeight: 700 };
  const tdRed    = { ...tdBase, fontWeight: 700, color: "#ef4444" };
  const tdAmber  = { ...tdBase, fontWeight: 700, color: "#b45309" };
  const rowRed   = { background: "rgba(239,68,68,0.025)" };
  const rowAmber = { background: "rgba(234,88,12,0.025)" };

  return (
    /* OLD: <div dir="rtl"> */
    <div className="heillo-page" dir="rtl">

      {/* ── Sticky top section ── */}
      <div style={{ position: "sticky", top: 0, zIndex: 10, background: "transparent", paddingBottom: "16px", borderRadius: "0 0 16px 16px" }}>

      {/* OLD: <div className="sticky top-0 z-10 bg-background shadow-md border-b border-gray-200 pb-3"> ... <PageHeader .../> */}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 12, marginBottom: 0 }}>
        <div>
          <h1 style={{ fontSize: 22, fontWeight: 700, color: DARK, margin: 0, fontFamily: "'Heebo', sans-serif" }}>מרכז בקרה</h1>
          <p style={{ fontSize: 13, color: MUTED, margin: "3px 0 0", fontFamily: "'Heebo', sans-serif" }}>בדיקות תקינות מערכת</p>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          {totalIssues > 0 && (
            /* OLD: <Badge className="bg-amber-100 text-amber-700">{totalIssues} חריגות בבדיקות החיות</Badge> */
            <span className="heillo-badge" style={{ background: "rgba(245,136,94,0.12)", color: ACCENT }}>{totalIssues} בעיות סה״כ</span>
          )}
          {/* OLD: <Button variant="outline" size="sm" onClick={refresh} className="flex items-center gap-2"> */}
          <button className="heillo-btn-primary" onClick={refresh} style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
            <RefreshCw style={{ width: 14, height: 14 }} /> רענן בדיקות
          </button>
        </div>
      </div>
      </div>{/* end sticky top section */}

      {/* OLD: <div className="p-4 space-y-4"> */}
      <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>

        <MonthlyControlReport />
        {/* CHECK 1 — Negative stock */}
        <CheckCard
          title="מוצרים עם מלאי שלילי"
          description="מוצרים שכמות המלאי שלהם ירדה מתחת לאפס"
          isLoading={l1} error={e1} issues={negStock}
        >
          {/* OLD: <Table><TableHeader><TableRow className="bg-muted/50">...<TableBody>... */}
          <table style={tblStyle}>
            <thead className="heillo-table-header"><tr>
              <th style={thStyle}>שם מוצר</th>
              <th style={thStyle}>מק״ט</th>
              <th style={thStyle}>ברקוד</th>
              <th style={thStyle}>כמות נוכחית</th>
            </tr></thead>
            <tbody>
              {negStock.map(p => (
                <tr key={p.id} className="heillo-table-row" style={rowRed}>
                  <td style={{ ...tdBase, fontWeight: 600 }}>{p.name}</td>
                  <td style={tdMuted}>{p.sku || "—"}</td>
                  <td style={tdMuted}>{p.barcode || "—"}</td>
                  <td style={tdRed}>{p.quantity}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </CheckCard>

        {/* CHECK 2 — Blocked customer with open orders */}
        <CheckCard
          title="לקוח חסום עם הזמנות פתוחות"
          description="הזמנות פעילות ששייכות ללקוחות המסומנים כחסומים"
          isLoading={l2} error={e2} issues={blockedOrders}
        >
          {Array.from(new Set(blockedOrders.map(o => o.customer_id))).map(customerId => {
            const orders = blockedOrders.filter(o => o.customer_id === customerId);
            return (
              <details key={customerId} style={{ borderBottom: "1px solid rgba(0,0,0,0.06)" }}>
                <summary style={{ padding: "14px 20px", cursor: "pointer", fontWeight: 600 }}>
                  {orders[0]?.customer_name || "—"} — {orders.length} הזמנות פתוחות
                </summary>
          <table style={tblStyle}>
            <thead className="heillo-table-header"><tr>
              <th style={thStyle}>שם לקוח</th>
              <th style={thStyle}>מספר הזמנה</th>
              <th style={thStyle}>תאריך</th>
              <th style={thStyle}>סטטוס</th>
            </tr></thead>
            <tbody>
              {orders.map(o => (
                <tr key={o.id} className="heillo-table-row" style={rowAmber}>
                  <td style={{ ...tdBase, fontWeight: 600 }}>{o.customer_name || "—"}</td>
                  <td style={tdBase}>#{o.order_number}</td>
                  <td style={tdMuted}>{fmtDate(o.date)}</td>
                  <td style={tdBase}>
                    {/* OLD: <Badge className="bg-amber-100 text-amber-700">{o.status}</Badge> */}
                    <span className="heillo-badge" style={{ background: "rgba(180,83,9,0.1)", color: "#b45309" }}>{o.status}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
              </details>
            );
          })}
        </CheckCard>

        {/* CHECK 3 — Overpaid invoices */}
        <CheckCard
          title="חשבונית ששולמה יותר מהסכום שלה"
          description="חשבוניות שבהן סכום התשלום גבוה מסכום החשבונית"
          isLoading={l3} error={e3} issues={overpaid}
        >
          <table style={tblStyle}>
            <thead className="heillo-table-header"><tr>
              <th style={thStyle}>מספר חשבונית</th>
              <th style={thStyle}>לקוח</th>
              <th style={thStyle}>סכום חשבונית</th>
              <th style={thStyle}>שולם</th>
              <th style={thStyle}>עודף</th>
            </tr></thead>
            <tbody>
              {overpaid.map(inv => (
                <tr key={inv.id} className="heillo-table-row" style={rowRed}>
                  <td style={{ ...tdBase, fontWeight: 600 }}>#{displayInvoiceNumber(inv)}</td>
                  <td style={tdBase}>{inv.customer_name || "—"}</td>
                  <td style={tdBase}>{formatCurrency(inv.total)}</td>
                  <td style={{ ...tdBase, color: "#ef4444", fontWeight: 500 }}>{formatCurrency(inv.paid_amount)}</td>
                  <td style={tdRed}>{formatCurrency(toShekels((toAgorot(inv.paid_amount) ?? 0) - (toAgorot(inv.total) ?? 0)))}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </CheckCard>

        {/* CHECK 4 — High debt, not blocked */}
        <CheckCard
          title="לקוח עם חוב מעל 7,000₪ שאינו חסום"
          description="לקוחות עם חוב מצטבר גבוה שטרם סומנו כחסומים"
          isLoading={l4} error={e4} issues={highDebt}
        >
          <table style={tblStyle}>
            <thead className="heillo-table-header"><tr>
              <th style={thStyle}>שם לקוח</th>
              <th style={thStyle}>חוב כולל</th>
            </tr></thead>
            <tbody>
              {highDebt.map(c => (
                <tr key={c.id} className="heillo-table-row" style={rowAmber}>
                  <td style={{ ...tdBase, fontWeight: 600 }}>{c.name}</td>
                  <td style={tdAmber}>{formatCurrency(c.totalDebt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </CheckCard>

        {/* CHECK 5 — Fulfilled but inventory not deducted */}
        <CheckCard
          title="הזמנה סופקה אבל מלאי לא הופחת"
          description="הזמנות שסומנו כ'סופק' אך ללא רישום ניכוי מלאי"
          isLoading={l5} error={e5} issues={fulfilledNoDeduct}
        >
          <table style={tblStyle}>
            <thead className="heillo-table-header"><tr>
              <th style={thStyle}>מספר הזמנה</th>
              <th style={thStyle}>לקוח</th>
              <th style={thStyle}>תאריך</th>
            </tr></thead>
            <tbody>
              {fulfilledNoDeduct.map(o => (
                <tr key={o.id} className="heillo-table-row" style={rowAmber}>
                  <td style={{ ...tdBase, fontWeight: 600 }}>#{o.order_number}</td>
                  <td style={tdBase}>{o.customer_name || "—"}</td>
                  <td style={tdMuted}>{fmtDate(o.date)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </CheckCard>

        {/* CHECK 6 — Stale open supplier orders (>30 days) */}
        <CheckCard
          title="הזמנה לספק לא נסגרה (מעל 30 יום)"
          description="הזמנות ספק שסטטוסן לא 'הושלם' או 'בוטל' ומועד פתיחתן לפני יותר מ-30 יום"
          isLoading={l6} error={e6} issues={staleSupplierOrders}
        >
          <table style={tblStyle}>
            <thead className="heillo-table-header"><tr>
              <th style={thStyle}>ספק</th>
              <th style={thStyle}>תאריך הזמנה</th>
              <th style={thStyle}>סטטוס</th>
            </tr></thead>
            <tbody>
              {staleSupplierOrders.map(o => (
                <tr key={o.id} className="heillo-table-row" style={rowAmber}>
                  <td style={{ ...tdBase, fontWeight: 600 }}>{o.supplier_name}</td>
                  <td style={tdMuted}>{fmtDate(o.order_date || o.created_at)}</td>
                  <td style={tdBase}>
                    {/* OLD: <Badge className="bg-amber-100 text-amber-700">{o.status || "—"}</Badge> */}
                    <span className="heillo-badge" style={{ background: "rgba(180,83,9,0.1)", color: "#b45309" }}>{o.status || "—"}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </CheckCard>

        {/* CHECK 7 — Converted quotes with wrong status */}
        <CheckCard
          title="הצעת מחיר שהומרה אבל סטטוס לא עודכן"
          description="הצעות מחיר שיש להן הזמנה מקושרת אך סטטוסן עדיין 'טיוטה' או 'ממתין לאישור'"
          isLoading={l7} error={e7} issues={convertedQuotes}
        >
          <table style={tblStyle}>
            <thead className="heillo-table-header"><tr>
              <th style={thStyle}>מספר הצעה</th>
              <th style={thStyle}>לקוח</th>
              <th style={thStyle}>סטטוס</th>
            </tr></thead>
            <tbody>
              {convertedQuotes.map(q => (
                <tr key={q.id} className="heillo-table-row" style={rowAmber}>
                  <td style={{ ...tdBase, fontWeight: 600 }}>#{q.quote_number}</td>
                  <td style={tdBase}>{q.customer_name || "—"}</td>
                  <td style={tdBase}>
                    {/* OLD: <Badge className="bg-gray-100 text-gray-600">{q.status}</Badge> */}
                    <span className="heillo-badge" style={{ background: "rgba(0,0,0,0.05)", color: MUTED }}>{q.status}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </CheckCard>

        {/* CHECK 8 — Open orders with deleted products */}
        <CheckCard
          title="הזמנה עם מוצרים שלא קיימים בקטלוג"
          description="הזמנות פתוחות שמכילות פריטים שמוצר הבסיס שלהם נמחק מהקטלוג"
          isLoading={l8} error={e8} issues={missingProducts}
        >
          <table style={tblStyle}>
            <thead className="heillo-table-header"><tr>
              <th style={thStyle}>מספר הזמנה</th>
              <th style={thStyle}>לקוח</th>
              <th style={thStyle}>מוצר חסר</th>
            </tr></thead>
            <tbody>
              {missingProducts.map(row => (
                <tr key={row.key} className="heillo-table-row" style={rowRed}>
                  <td style={{ ...tdBase, fontWeight: 600 }}>#{row.order_number}</td>
                  <td style={tdBase}>{row.customer_name || "—"}</td>
                  <td style={{ ...tdBase, color: "#ef4444" }}>{row.missing_name}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </CheckCard>

        {/* CHECK 9 — Duplicate document numbers */}
        <CheckCard
          title="מספרי מסמכים כפולים"
          description="מספרי חשבוניות, הצעות מחיר או הזמנות שמופיעים יותר מפעם אחת במערכת"
          isLoading={l9} error={e9} issues={dupeDocs}
        >
          <table style={tblStyle}>
            <thead className="heillo-table-header"><tr>
              <th style={thStyle}>סוג מסמך</th>
              <th style={thStyle}>מספר</th>
              <th style={thStyle}>כמות כפולים</th>
            </tr></thead>
            <tbody>
              {dupeDocs.map(row => (
                <tr key={row.key} className="heillo-table-row" style={rowRed}>
                  <td style={{ ...tdBase, fontWeight: 600 }}>{row.type}</td>
                  <td style={tdBase}>#{row.number}</td>
                  <td style={tdRed}>{row.count}×</td>
                </tr>
              ))}
            </tbody>
          </table>
        </CheckCard>

        {/* CHECK 10 — Buy price >= sell price */}
        <CheckCard
          title="מחיר קנייה גבוה ממחיר מכירה"
          description="מוצרים שמחיר הקנייה שלהם שווה או גבוה ממחיר המכירה — פוטנציאל הפסד"
          isLoading={l10} error={e10} issues={buyGtSell}
        >
          <table style={tblStyle}>
            <thead className="heillo-table-header"><tr>
              <th style={thStyle}>שם מוצר</th>
              <th style={thStyle}>מק״ט</th>
              <th style={thStyle}>מחיר קנייה</th>
              <th style={thStyle}>מחיר מכירה</th>
            </tr></thead>
            <tbody>
              {buyGtSell.map(p => (
                <tr key={p.id} className="heillo-table-row" style={rowRed}>
                  <td style={{ ...tdBase, fontWeight: 600 }}>{p.name}</td>
                  <td style={tdMuted}>{p.sku || "—"}</td>
                  <td style={tdRed}>{formatCurrency(p.buy_price)}</td>
                  <td style={tdBase}>{formatCurrency(p.sell_price)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </CheckCard>

        {/* ── Technical health checks section ── */}
        <div style={{ paddingTop: 8 }}>
          {/* OLD: <h2 className="text-base font-bold text-muted-foreground px-1 pb-3 border-b border-border mb-4">בדיקות טכניות</h2> */}
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, marginBottom: 16 }}>
          <h2 style={{ color: "var(--heillo-text-primary)", fontWeight: 700, fontSize: 15, margin: 0, fontFamily: "'Heebo', sans-serif" }}>בדיקות טכניות</h2>
            <button type="button" className="heillo-btn-primary" onClick={runTechChecks} disabled={tech11.loading || tech12.loading || tech13.loading || tech14.loading} style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
              <RefreshCw style={{ width: 14, height: 14 }} /> הרץ בדיקות טכניות
            </button>
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <TechCheckCard
              title="חיבור לSupabase"
              description="בדיקת תקינות החיבור למסד הנתונים"
              loading={tech11.loading}
              detail={tech11.result?.ms != null ? `זמן תגובה: ${tech11.result.ms}ms` : undefined}
              badge={
                tech11.result?.status === "ok" ? (
                  /* OLD: <Badge className="bg-green-100 text-green-700 ..."> */
                  <span className="heillo-badge" style={{ background: "rgba(22,163,74,0.1)", color: "#15803d", display: "inline-flex", alignItems: "center", gap: 5 }}><CheckCircle2 style={{ width: 12, height: 12 }} /> תקין</span>
                ) : tech11.result?.status === "slow" ? (
                  <span className="heillo-badge" style={{ background: "rgba(180,83,9,0.1)", color: "#b45309", display: "inline-flex", alignItems: "center", gap: 5 }}><AlertTriangle style={{ width: 12, height: 12 }} /> איטי</span>
                ) : (
                  <span className="heillo-badge" style={{ background: "rgba(239,68,68,0.1)", color: "#ef4444", display: "inline-flex", alignItems: "center", gap: 5 }}><XCircle style={{ width: 12, height: 12 }} /> כשל</span>
                )
              }
            />

            <TechCheckCard
              title="Storage — תמונות מוצרים"
              description={`גישה ל-bucket: product-images`}
              loading={tech12.loading}
              detail={tech12.result?.error || undefined}
              badge={
                tech12.result?.status === "ok" ? (
                  <span className="heillo-badge" style={{ background: "rgba(22,163,74,0.1)", color: "#15803d", display: "inline-flex", alignItems: "center", gap: 5 }}><CheckCircle2 style={{ width: 12, height: 12 }} /> נגיש</span>
                ) : (
                  <span className="heillo-badge" style={{ background: "rgba(239,68,68,0.1)", color: "#ef4444", display: "inline-flex", alignItems: "center", gap: 5 }}><XCircle style={{ width: 12, height: 12 }} /> לא נגיש</span>
                )
              }
            />

            <TechCheckCard
              title="Storage — מסמכי משלוח"
              description={`גישה ל-bucket: delivery-documents`}
              loading={tech13.loading}
              detail={tech13.result?.error || undefined}
              badge={
                tech13.result?.status === "ok" ? (
                  <span className="heillo-badge" style={{ background: "rgba(22,163,74,0.1)", color: "#15803d", display: "inline-flex", alignItems: "center", gap: 5 }}><CheckCircle2 style={{ width: 12, height: 12 }} /> נגיש</span>
                ) : (
                  <span className="heillo-badge" style={{ background: "rgba(239,68,68,0.1)", color: "#ef4444", display: "inline-flex", alignItems: "center", gap: 5 }}><XCircle style={{ width: 12, height: 12 }} /> לא נגיש</span>
                )
              }
            />

            <TechCheckCard
              title="זמן תגובה כללי"
              description="זמן טעינת מזהי המוצרים"
              loading={tech14.loading}
              detail={tech14.result?.ms != null ? `זמן תגובה: ${tech14.result.ms}ms` : undefined}
              badge={
                tech14.result?.status === "ok" ? (
                  <span className="heillo-badge" style={{ background: "rgba(22,163,74,0.1)", color: "#15803d", display: "inline-flex", alignItems: "center", gap: 5 }}><CheckCircle2 style={{ width: 12, height: 12 }} /> מהיר</span>
                ) : tech14.result?.status === "slow" ? (
                  <span className="heillo-badge" style={{ background: "rgba(180,83,9,0.1)", color: "#b45309", display: "inline-flex", alignItems: "center", gap: 5 }}><AlertTriangle style={{ width: 12, height: 12 }} /> איטי</span>
                ) : tech14.result?.status === "very_slow" ? (
                  <span className="heillo-badge" style={{ background: "rgba(239,68,68,0.1)", color: "#ef4444", display: "inline-flex", alignItems: "center", gap: 5 }}><XCircle style={{ width: 12, height: 12 }} /> איטי מאוד</span>
                ) : (
                  <span className="heillo-badge" style={{ background: "rgba(239,68,68,0.1)", color: "#ef4444", display: "inline-flex", alignItems: "center", gap: 5 }}><XCircle style={{ width: 12, height: 12 }} /> כשל</span>
                )
              }
            />
          </div>
        </div>

        <div className="heillo-card p-4">
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 12 }}>
            <div>
              <h2 className="font-bold">בדיקות מערכת מלאות</h2>
              <p>הרצה חוזרת של כל בדיקות התקינות והבדיקות הטכניות בקריאה בלבד.</p>
            </div>
            <button type="button" className="heillo-btn-primary" onClick={refresh} disabled={l1 || l2 || l3 || l4 || l5 || l6 || l7 || l8 || l9 || l10 || tech11.loading || tech12.loading || tech13.loading || tech14.loading} style={{ display: "inline-flex", alignItems: "center", gap: 7 }}>
              <RefreshCw style={{ width: 14, height: 14 }} /> הרץ בדיקות מלאות
            </button>
          </div>
          <p style={{ fontSize: 12, marginTop: 8 }}>בדיקות יצירה, שינוי ומחיקה זמינות רק בסביבת בדיקה מבודדת, להגנה על נתוני העסק.</p>
        </div>
      </div>
    </div>
  );
}
