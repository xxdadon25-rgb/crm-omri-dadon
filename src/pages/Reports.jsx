// Reports page
import { useState, useMemo, useRef } from "react";
import { useAuth } from "@/lib/AuthContext";
import { supabase } from "@/api/supabaseClient";
import { formatCurrency } from "@/utils/formatCurrency";
import { documentProfit } from "@/lib/documentProfit";
import { periodGrossProfit, creditProfit, monthKey } from "@/lib/periodProfit";
import { cartLineForProfit } from "@/lib/cartProfit";
import { lineProfit } from "@/lib/packagingMath";
import { isConfirmedCredit, isUnsettledCredit, creditDocumentDate } from "@/lib/invoiceBalance";
import { useQuery } from "@tanstack/react-query";
import { base44 } from "@/api/base44Client";
import { BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, LineChart, Line } from "recharts";
import { TrendingUp, Users, Package, DollarSign, Download, BarChart3, FileText, Loader2 } from "lucide-react";
import { format, startOfDay, startOfWeek, startOfMonth, startOfYear, endOfDay } from "date-fns";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import jsPDF from "jspdf";
import html2canvas from "html2canvas";

const COLORS = ["hsl(48,96%,53%)", "hsl(200,60%,50%)", "hsl(150,50%,45%)", "hsl(280,60%,55%)"];
const STATUS_FILTER_OPTIONS = ["ממתין לאישור", "אושר", "בהכנה", "הושלם", "בוטל"];
const AGENT_OPTIONS = ["עומרי דדון", "בן אסידו"];

const CustomYAxisTick = ({ x, y, payload }) => (
  <text x={x - 40} y={y} textAnchor="end" dominantBaseline="middle" fontSize={11} fill="#666">
    {`${Number(payload.value).toLocaleString()} ₪`}
  </text>
);

export default function Reports() {
  const [dateRange, setDateRange] = useState("month");
  const [customStart, setCustomStart] = useState("");
  const [customEnd, setCustomEnd] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [agentFilter, setAgentFilter] = useState("all");
  // THE AGENT FILTER IS LOCKED FOR AN AGENT. It reports on its own work, so
  // "all agents" and the other names are not offered — the picker is replaced
  // by the agent's own name, read from the server.
  const { crmRole, user } = useAuth();
  const isAgent = crmRole === "agent";
  const { data: agentProfile } = useQuery({
    queryKey: ["agent-profile", user?.id],
    enabled: isAgent && !!user?.id,
    queryFn: async () => {
      const { data } = await supabase.from("sales_agent_profiles")
        .select("display_name").eq("auth_user_id", user.id).maybeSingle();
      return data ?? null;
    },
  });
  // WHAT LIMITS AN AGENT'S REPORT IS THE SERVER, NOT THIS NAME.
  //
  // An agent's orders arrive through sales_agent_order_history, which returns
  // only its assigned customers' orders; invoices, payments and customers are
  // limited to the same customers by the agent read policies. Filtering those
  // rows AGAIN by `order.agent === <the agent's name>` would quietly drop an
  // assigned customer's older order — one raised before the agent existed, or
  // entered with no agent name at all — and understate authorised sales on
  // every figure on this page.
  //
  // So for an agent the name filter is not applied: the rows are already its
  // own, and the label simply says whose report this is. For the owner nothing
  // changes — "all agents" or a chosen name, exactly as before.
  const effectiveAgentFilter = isAgent ? "all" : agentFilter;

  const { data: orders = [] } = useQuery({ queryKey: ["orders"], queryFn: () => base44.entities.Order.list("-created_date") });
  const { data: products = [] } = useQuery({ queryKey: ["products"], queryFn: () => base44.entities.Product.list("-created_date") });
  const { data: customers = [] } = useQuery({ queryKey: ["customers"], queryFn: () => base44.entities.Customer.list("-created_date") });
  const { data: businessSettingsList = [] } = useQuery({ queryKey: ["businessSettings"], queryFn: () => base44.entities.BusinessSettings.list() });
  // ==========================================================================
  // INVOICE-BASED NET REVENUE — A SECOND FIGURE, NOT A CORRECTION OF THE FIRST
  // ==========================================================================
  // Every sales figure on this page is derived from ORDERS, and orders have no
  // relationship to credit notes at all: no invoice_id, nothing to join on. So
  // they cannot be made credit-aware, and they are deliberately left exactly as
  // they are — changing them would silently restate every historical sales
  // number on the page.
  //
  // What a credit DOES change is invoiced revenue, so that is shown as its own
  // figure, from invoices, net of CONFIRMED credits only. The two answer
  // different questions and are labelled so: one is what was sold, the other is
  // what was billed and kept.
  const { data: invoices = [] } = useQuery({ queryKey: ["invoices"], queryFn: () => base44.entities.Invoice.list("-date"), staleTime: 0, refetchInterval: 60_000 });
  const { data: creditNotes = [] } = useQuery({ queryKey: ["credit_notes"], queryFn: () => base44.entities.CreditNote.list("-created_at"), staleTime: 0, refetchInterval: 60_000 });
  const businessSettings = businessSettingsList?.[0];

  // Helper to get date range
  const getDateRange = () => {
    const now = new Date();
    let start, end = endOfDay(now);

    switch (dateRange) {
      case "today":
        start = startOfDay(now);
        break;
      case "week":
        start = startOfWeek(now, { weekStartsOn: 0 });
        break;
      case "month":
        start = startOfMonth(now);
        break;
      case "year":
        start = startOfYear(now);
        break;
      case "custom":
        start = customStart ? new Date(customStart) : startOfMonth(now);
        end = customEnd ? new Date(customEnd) : endOfDay(now);
        break;
      default:
        start = startOfMonth(now);
    }

    return { start, end };
  };

  const { start: dateStart, end: dateEnd } = getDateRange();

  // Filter orders by date and status
  const filteredOrders = useMemo(() => {
    return orders.filter((order) => {
      if (!order.date) return false;
      const orderDate = new Date(order.date);
      const inDateRange = orderDate >= dateStart && orderDate <= dateEnd;
      const hasStatus = statusFilter === "all" || statusFilter === order.status;
      const hasAgent = effectiveAgentFilter === "all" || order.agent === effectiveAgentFilter;
      return inDateRange && hasStatus && hasAgent;
    });
  }, [orders, dateStart, dateEnd, statusFilter]);

  // ==========================================================================
  // TWO SEPARATE QUESTIONS ABOUT THE SAME CREDITS
  // ==========================================================================
  // 1. FINANCIAL REPORTING, by the documents' OWN dates. An invoice counts in
  //    the period it was issued; a credit document counts in the period IT was
  //    issued. This is the figure that reconciles with a filing, and it is the
  //    one shown by default.
  //
  //    A credit issued in March against a January invoice therefore reduces
  //    MARCH. It is not backdated into January, which would restate a period
  //    already closed and reported.
  //
  // 2. SALE-PERIOD ANALYSIS, which asks the different question "what did the
  //    sales of this period end up being worth after later credits". That one
  //    DOES attribute a credit to its invoice's period, and it is offered
  //    separately and labelled as analysis — never as the period's revenue.
  //
  // Only CONFIRMED credits appear in either. A credit whose Finbot document is
  // unverified has not reduced anything.
  const invoicedNet = useMemo(() => {
    const inRange = (d) => d instanceof Date && d >= dateStart && d <= dateEnd;
    const asDate = (v) => {
      if (!v) return null;
      const d = new Date(v);
      return Number.isNaN(d.getTime()) ? null : d;
    };

    const billed = invoices.filter(i => inRange(asDate(i.date)));
    const billedIds = new Set(billed.map(i => i.id));
    const gross = billed.reduce((s2, i) => s2 + (Number(i.total) || 0), 0);

    const confirmed = (creditNotes || []).filter(isConfirmedCredit);
    const amount = (cn) => Math.abs(Number(cn.total) || 0);

    // (1) By the credit document's own date.
    let credited = 0, undated = 0;
    for (const cn of confirmed) {
      const own = creditDocumentDate(cn);
      if (own === null) {
        // Not placed anywhere. `credit_notes` has no business date column, so
        // this is reportable rather than guessable.
        undated += amount(cn);
      } else if (inRange(own)) {
        credited += amount(cn);
      }
    }

    // (2) The other question: credits against THIS period's invoices, whenever
    // they were issued.
    const againstPeriodSales = confirmed
      .filter(cn => billedIds.has(cn.invoice_id))
      .reduce((s2, cn) => s2 + amount(cn), 0);

    const unsettled = (creditNotes || [])
      .filter(cn => isUnsettledCredit(cn)
                 && (inRange(creditDocumentDate(cn)) || billedIds.has(cn.invoice_id)))
      .reduce((s2, cn) => s2 + amount(cn), 0);

    return {
      gross, credited, net: gross - credited, undated, unsettled,
      againstPeriodSales, salePeriodNet: gross - againstPeriodSales,
      invoiceCount: billed.length,
    };
  }, [invoices, creditNotes, dateStart, dateEnd]);

  // Sales Summary
  const salesToday = useMemo(() => {
    const today = startOfDay(new Date());
    return orders
      .filter((o) => {
        if (!o.date) return false;
        const d = new Date(o.date);
        return d >= today && d <= endOfDay(new Date()) && (statusFilter === "all" || statusFilter === o.status) && (effectiveAgentFilter === "all" || o.agent === effectiveAgentFilter);
      })
      .reduce((sum, o) => sum + (o.subtotal || o.total || 0), 0);
  }, [orders, statusFilter, effectiveAgentFilter]);

  const salesMonth = useMemo(() => {
    const start = startOfMonth(new Date());
    return orders
      .filter((o) => {
        if (!o.date) return false;
        const d = new Date(o.date);
        return d >= start && (statusFilter === "all" || statusFilter === o.status) && (effectiveAgentFilter === "all" || o.agent === effectiveAgentFilter);
      })
      .reduce((sum, o) => sum + (o.subtotal || o.total || 0), 0);
  }, [orders, statusFilter, effectiveAgentFilter]);

  const salesYear = useMemo(() => {
    const start = startOfYear(new Date());
    return orders
      .filter((o) => {
        if (!o.date) return false;
        const d = new Date(o.date);
        return d >= start && (statusFilter === "all" || statusFilter === o.status) && (effectiveAgentFilter === "all" || o.agent === effectiveAgentFilter);
      })
      .reduce((sum, o) => sum + (o.subtotal || o.total || 0), 0);
  }, [orders, statusFilter, effectiveAgentFilter]);

  const totalOrders = filteredOrders.length;
  const avgPerOrder = totalOrders > 0 ? filteredOrders.reduce((sum, o) => sum + (o.subtotal || o.total || 0), 0) / totalOrders : 0;

  // Invoice-only gross profit. Order status/agent filters apply to the order
  // metrics, never to the independently issued invoice profit figures.
  const filteredInvoices = useMemo(() => {
    const from = format(dateStart, "yyyy-MM-dd");
    const to = format(dateEnd, "yyyy-MM-dd");
    return invoices.filter(i => typeof i.date === "string" &&
      i.date.slice(0, 10) >= from && i.date.slice(0, 10) <= to);
  }, [invoices, dateStart.getTime(), dateEnd.getTime()]);

  const profitability = useMemo(() =>
    periodGrossProfit(invoices, creditNotes, date => {
      if (typeof date !== "string") return false;
      return date.slice(0, 10) >= format(dateStart, "yyyy-MM-dd") &&
        date.slice(0, 10) <= format(dateEnd, "yyyy-MM-dd");
    }), [invoices, creditNotes, dateStart.getTime(), dateEnd.getTime()]);

  // For product/customer breakdowns, apply only credit documents whose own
  // accounting date falls in this reporting window. Each credit reverses the
  // corresponding invoice line's revenue AND purchase cost, never revenue only.
  const periodCredits = useMemo(() => {
    const from = format(dateStart, "yyyy-MM-dd");
    const to = format(dateEnd, "yyyy-MM-dd");
    return creditNotes.filter(cn => typeof cn.date === "string" &&
      cn.date.slice(0, 10) >= from && cn.date.slice(0, 10) <= to &&
      isConfirmedCredit(cn));
  }, [creditNotes, dateStart.getTime(), dateEnd.getTime()]);

  const topProducts = useMemo(() => {
    const m = new Map();
    const add = (item, sign) => {
      if (!item || item.is_header || !item.name) return;
      const key = item.product_id || item.name;
      if (!m.has(key)) m.set(key, { id: key, name: String(item.name), quantity: 0,
        sales: 0, profit: 0, pending: false });
      const row = m.get(key);
      row.quantity += sign * (Number(item.quantity) || 0);
      row.sales += sign * Math.abs(Number(item.total) || 0);
      const normalized = sign < 0
        ? { ...item, unit_price: Math.abs(Number(item.unit_price)),
            total: Math.abs(Number(item.total)) } : item;
      const cost = lineProfit(cartLineForProfit(normalized));
      if (!cost.ok) row.pending = true;
      else row.profit += sign * (Math.round(Math.abs(Number(item.total) || 0) * 100) - cost.cost) / 100;
    };
    filteredInvoices.forEach(inv => (inv.items || []).forEach(item => add(item, 1)));
    periodCredits.forEach(cn => {
      const credit = creditProfit(cn);
      if (!credit.ok) return;
      (cn.items || []).forEach(item => add(item, -1));
    });
    return [...m.values()].sort((a, b) => b.sales - a.sales).slice(0, 5)
      .map(x => ({ ...x, profit: x.pending || !profitability.ok ? null : Math.round(x.profit * 100) / 100 }));
  }, [filteredInvoices, periodCredits, profitability.ok]);

  const topCustomers = useMemo(() => {
    const m = new Map();
    const invoiceById = new Map(invoices.map(inv => [inv.id, inv]));
    const add = (key, name, result, sign) => {
      if (!m.has(key)) m.set(key, { id: key, name: name || "לקוח", orders: 0,
        total: 0, profit: 0, pending: false });
      const row = m.get(key);
      row.orders += sign;
      if (!result.ok) row.pending = true;
      else {
        row.total += sign * result.totalSalesNet;
        row.profit += sign * result.totalProfit;
      }
    };
    filteredInvoices.forEach(inv =>
      add(inv.customer_id || inv.customer_name || inv.id, inv.customer_name,
        documentProfit(inv.items || []), 1));
    periodCredits.forEach(cn => {
      const inv = invoiceById.get(cn.invoice_id);
      add(cn.customer_id || inv?.customer_id || inv?.customer_name || cn.invoice_id,
        inv?.customer_name || "לקוח", creditProfit(cn), 0);
      const key = cn.customer_id || inv?.customer_id || inv?.customer_name || cn.invoice_id;
      const r = creditProfit(cn);
      const row = m.get(key);
      if (!r.ok) row.pending = true;
      else { row.total -= r.totalSalesNet; row.profit -= r.totalProfit; }
    });
    return [...m.values()].sort((a, b) => b.total - a.total).slice(0, 5)
      .map(x => ({ ...x, profit: x.pending || !profitability.ok ? null : Math.round(x.profit * 100) / 100 }));
  }, [filteredInvoices, periodCredits, invoices, profitability.ok]);

  const monthlyData = useMemo(() => {
    const months = {};
    const now = new Date();
    for (let i = 5; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const key = format(d, "yyyy-MM");
      months[key] = { sales: 0, profit: 0, pending: false, month: format(d, "MMM") };
    }
    Object.keys(months).forEach(key => {
      const r = periodGrossProfit(invoices, creditNotes, d => monthKey(d) === key);
      months[key].sales = r.totalSalesNet;
      months[key].profit = r.totalProfit;
      months[key].pending = !r.ok;
    });
    return Object.values(months);
  }, [invoices, creditNotes]);

  // Top Products Chart
  const topProductsChart = topProducts.slice(0, 5).map((p) => ({
    name: (p.name || "").slice(0, 15),
    sales: p.sales,
    profit: p.profit,
  }));

  // Export to CSV with clean tabular structure
  const exportExcel = () => {
    const BOM = "\uFEFF";
    let csv = "";

    // Helper to add section
    const addSection = (title, headers, rows) => {
      csv += `${title}\n`;
      csv += headers.map(h => `"${h}"`).join(",") + "\n";
      rows.forEach(row => {
        csv += row.map(cell => `"${cell}"`).join(",") + "\n";
      });
      csv += "\n";
    };

    // Section 1: Sales Summary
    addSection(
      "סיכום מכירות",
      ["מטריקה", "ערך"],
      [
        ["סך הכל מכירות", profitability.totalSales == null ? "ממתין להבהרה" : `₪${profitability.totalSales.toLocaleString()}`],
        ["מכירות היום", `₪${salesToday.toLocaleString()}`],
        ["מכירות החודש", `₪${salesMonth.toLocaleString()}`],
        ["מכירות השנה", `₪${salesYear.toLocaleString()}`],
      ]
    );

    // Section 2: Profitability Summary
    addSection(
      "סיכום רווחיות",
      ["מטריקה", "ערך"],
      [
        ["עלות כוללת", profitability.ok ? `₪${profitability.totalCost.toLocaleString()}` : "ממתין להבהרה"],
        ["רווח גולמי", profitability.ok ? `₪${profitability.profit.toLocaleString()}` : "ממתין להבהרה"],
        ["שיעור רווחיות", profitability.profitMargin == null ? "ממתין להבהרה" : `${profitability.profitMargin.toFixed(2)}%`],
      ]
    );

    // Section 3: Top Products
    addSection(
      "מוצרים מובילים",
      ["מוצר", "כמות", "מכירות", "רווח"],
      topProducts.map(p => [p.name, String(p.quantity), `₪${p.sales.toLocaleString()}`, p.profit == null ? "ממתין להבהרה" : `₪${p.profit.toLocaleString()}`])
    );

    // Section 4: Top Customers
    addSection(
      "לקוחות מובילים",
      ["לקוח", "חשבוניות", "סה״כ מכירות", "רווח"],
      topCustomers.map(c => [c.name, String(c.orders), `₪${c.total.toLocaleString()}`, c.profit == null ? "ממתין להבהרה" : `₪${c.profit.toLocaleString()}`])
    );

    // Add metadata at the end
    csv += "מטא-דאטה,\n";
    csv += `"תאריך יצוא","${format(new Date(), "dd/MM/yyyy HH:mm")}"\n`;
    csv += `"טווח דוח","${dateRange === "custom" ? `${customStart} עד ${customEnd}` : dateRange}"\n`;
    csv += `"סטטוסים","${statusFilter === "all" ? "הכל" : statusFilter}"\n`;

    const blob = new Blob([BOM + csv], { type: "text/csv;charset=utf-8" });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = `דוח_מכירות_${format(new Date(), "dd-MM-yyyy")}.csv`;
    link.click();
  };

  const [generatingPDF, setGeneratingPDF] = useState(false);
  const reportRef = useRef(null);

  // Export to PDF using html2canvas (proven method)
  const exportPDF = async () => {
    if (!reportRef.current) return;
    setGeneratingPDF(true);
    try {
      const canvas = await html2canvas(reportRef.current, {
        scale: 2,
        useCORS: true,
        backgroundColor: "#ffffff",
        logging: false,
        allowTaint: true,
      });

      const PDF_W = 210;
      const PDF_H = 297;
      const pxPerMm = canvas.width / PDF_W;
      const pageHeightPx = PDF_H * pxPerMm;
      const totalPages = Math.ceil(canvas.height / pageHeightPx);
      const pdf = new jsPDF({ orientation: "portrait", unit: "mm", format: "a4" });

      for (let page = 0; page < totalPages; page++) {
        if (page > 0) pdf.addPage();
        const srcY = page * pageHeightPx;
        const srcH = Math.min(pageHeightPx, canvas.height - srcY);
        const pageCanvas = document.createElement("canvas");
        pageCanvas.width = canvas.width;
        pageCanvas.height = srcH;
        pageCanvas.getContext("2d").drawImage(canvas, 0, srcY, canvas.width, srcH, 0, 0, canvas.width, srcH);
        pdf.addImage(pageCanvas.toDataURL("image/jpeg", 0.95), "JPEG", 0, 0, PDF_W, srcH / pxPerMm);
      }

      pdf.save(`דוח_מכירות_${format(new Date(), "dd-MM-yyyy")}.pdf`);
    } catch (err) {
      console.error("PDF export failed:", err);
    } finally {
      setGeneratingPDF(false);
    }
  };

  // const stats = [
  //   { label: "מכירות היום", value: `₪${salesToday.toLocaleString()}`, icon: DollarSign },
  //   { label: "מכירות החודש", value: `₪${salesMonth.toLocaleString()}`, icon: TrendingUp },
  //   { label: "מכירות השנה", value: `₪${salesYear.toLocaleString()}`, icon: Package },
  //   { label: "ממוצע להזמנה", value: `₪${avgPerOrder.toLocaleString()}`, icon: Users },
  // ];
  const stats = [
    { label: "מכירות היום", value: formatCurrency(salesToday), icon: DollarSign },
    { label: "מכירות החודש", value: formatCurrency(salesMonth), icon: TrendingUp },
    { label: "מכירות השנה", value: formatCurrency(salesYear), icon: Package },
    { label: "ממוצע להזמנה", value: formatCurrency(avgPerOrder), icon: Users },
  ];

  // Kept out of `stats` ON PURPOSE. The four above are order-based and answer
  // "what was sold"; this answers "what was billed, after credits". Mixing them
  // into one row would invite reading them as the same kind of number.
  const invoicedStats = [
    { label: "חויב בתקופה (ברוטו)", value: formatCurrency(invoicedNet.gross) },
    { label: "זיכויים שהופקו בתקופה", value: `−${formatCurrency(invoicedNet.credited)}` },
    { label: "הכנסה נטו בתקופה", value: formatCurrency(invoicedNet.net), strong: true },
  ];

  return (
    <>
      {/* Hidden PDF render element — position:fixed so layout-neutral, lives outside scroll container */}
      <div
        ref={reportRef}
        style={{
          position: "fixed",
          top: "-9999px",
          left: "-9999px",
          width: "794px",
          background: "#ffffff",
          padding: "0",
          direction: "rtl",
          fontFamily: "'Heebo', Arial, sans-serif",
          color: "#1a1a1a",
          zIndex: -1,
        }}
      >
        {/* Header Section */}
        <div style={{ background: "linear-gradient(135deg, #f9d923 0%, #ffd700 100%)", padding: "30px 30px 20px", borderBottom: "3px solid #d4af37" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "start", marginBottom: "15px" }}>
            <div>
              <h1 style={{ fontSize: "32px", fontWeight: "bold", color: "#1a1a1a", margin: "0 0 5px 0" }}>דוח מכירות ורווחיות</h1>
              <p style={{ fontSize: "12px", color: "#555", margin: "0" }}>דוח ניהול עסקי משכלל</p>
            </div>
          </div>
        </div>

        {/* Company & Report Info */}
        <div style={{ padding: "25px 30px", borderBottom: "1px solid #e0e0e0", background: "#f9f9f9" }}>
          <table style={{ width: "100%", fontSize: "11px", lineHeight: "1.6" }}>
            <tbody>
              <tr>
                <td style={{ textAlign: "right", fontWeight: "600", width: "40%" }}>שם החברה:</td>
                <td style={{ textAlign: "right" }}>{businessSettings?.business_name || "חברה"}</td>
              </tr>
              <tr>
                <td style={{ textAlign: "right", fontWeight: "600" }}>תאריך יצוא:</td>
                <td style={{ textAlign: "right" }}>{format(new Date(), "dd/MM/yyyy HH:mm")}</td>
              </tr>
              <tr>
                <td style={{ textAlign: "right", fontWeight: "600" }}>טווח דוח:</td>
                <td style={{ textAlign: "right" }}>{dateRange === "custom" ? `${customStart} עד ${customEnd}` : dateRange}</td>
              </tr>
            </tbody>
          </table>
        </div>

        {/* KPI Cards Section */}
        <div style={{ padding: "25px 30px", background: "#fff" }}>
          <h2 style={{ fontSize: "16px", fontWeight: "bold", marginBottom: "15px", color: "#1a1a1a" }}>🎯 מדדי ביצוע (KPI)</h2>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr 1fr", gap: "12px" }}>
            {/* Sales Today */}
            <div style={{ background: "#fff8e1", border: "2px solid #ffd700", borderRadius: "8px", padding: "12px", textAlign: "center" }}>
              <p style={{ fontSize: "10px", color: "#666", margin: "0 0 5px 0", fontWeight: "600" }}>מכירות היום</p>
              <p style={{ fontSize: "16px", fontWeight: "bold", color: "#f9d923", margin: "0" }}>₪{salesToday.toLocaleString()}</p>
            </div>
            {/* Sales Month */}
            <div style={{ background: "#e3f2fd", border: "2px solid #2196f3", borderRadius: "8px", padding: "12px", textAlign: "center" }}>
              <p style={{ fontSize: "10px", color: "#666", margin: "0 0 5px 0", fontWeight: "600" }}>מכירות החודש</p>
              <p style={{ fontSize: "16px", fontWeight: "bold", color: "#2196f3", margin: "0" }}>₪{salesMonth.toLocaleString()}</p>
            </div>
            {/* Sales Year */}
            <div style={{ background: "#f3e5f5", border: "2px solid #9c27b0", borderRadius: "8px", padding: "12px", textAlign: "center" }}>
              <p style={{ fontSize: "10px", color: "#666", margin: "0 0 5px 0", fontWeight: "600" }}>מכירות השנה</p>
              <p style={{ fontSize: "16px", fontWeight: "bold", color: "#9c27b0", margin: "0" }}>₪{salesYear.toLocaleString()}</p>
            </div>
            {/* Order Count */}
            <div style={{ background: "#e8f5e9", border: "2px solid #4caf50", borderRadius: "8px", padding: "12px", textAlign: "center" }}>
              <p style={{ fontSize: "10px", color: "#666", margin: "0 0 5px 0", fontWeight: "600" }}>מספר הזמנות</p>
              <p style={{ fontSize: "16px", fontWeight: "bold", color: "#4caf50", margin: "0" }}>{filteredOrders.length}</p>
            </div>
          </div>
        </div>

        {/* Profitability Section */}
        <div style={{ padding: "25px 30px", borderTop: "2px solid #f0f0f0", background: "#fafafa" }}>
          <h2 style={{ fontSize: "16px", fontWeight: "bold", marginBottom: "15px", color: "#1a1a1a" }}>💰 רווחיות גולמית מחשבוניות</h2>
          {profitability.totalSales == null ? (
            <p style={{ fontSize: "12px", color: "#999", textAlign: "center", padding: "20px", background: "#fff", borderRadius: "6px" }}>הרווחיות ממתינה להבהרה — חסרים נתוני עלות מאומתים</p>
          ) : profitability.totalSales === 0 ? (
            <p style={{ fontSize: "12px", color: "#999", textAlign: "center", padding: "20px", background: "#fff", borderRadius: "6px" }}>אין נתונים לתקופה שנבחרה</p>
          ) : (
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "11px", background: "#fff" }}>
              <tbody>
                <tr style={{ borderBottom: "1px solid #e0e0e0" }}>
                  <td style={{ padding: "12px 15px", textAlign: "right", fontWeight: "600", width: "25%", background: "#f5f5f5" }}>מכירה כוללת</td>
                  <td style={{ padding: "12px 15px", textAlign: "right", fontWeight: "bold", color: "#2196f3" }}>₪{profitability.totalSales.toLocaleString()}</td>
                  <td style={{ padding: "12px 15px", textAlign: "right", fontWeight: "600", width: "25%", background: "#f5f5f5" }}>עלות כוללת</td>
                  <td style={{ padding: "12px 15px", textAlign: "right", fontWeight: "bold", color: "#ff9800" }}>{profitability.ok ? `₪${profitability.totalCost.toLocaleString()}` : "ממתין להבהרה"}</td>
                </tr>
                <tr>
                  <td style={{ padding: "12px 15px", textAlign: "right", fontWeight: "600", background: "#f5f5f5" }}>רווח גולמי אחרי זיכויים</td>
                  <td style={{ padding: "12px 15px", textAlign: "right", fontWeight: "bold", color: "#4caf50" }}>{profitability.ok ? `₪${profitability.profit.toLocaleString()}` : "ממתין להבהרה"}</td>
                  <td style={{ padding: "12px 15px", textAlign: "right", fontWeight: "600", background: "#f5f5f5" }}>שולי רווח</td>
                  <td style={{ padding: "12px 15px", textAlign: "right", fontWeight: "bold", color: "#4caf50", fontSize: "13px" }}>{profitability.profitMargin == null ? "ממתין להבהרה" : `${profitability.profitMargin.toFixed(1)}%`}</td>
                </tr>
              </tbody>
            </table>
          )}
        </div>

        {/* Top Products */}
        <div style={{ padding: "25px 30px", borderTop: "2px solid #f0f0f0", background: "#fff" }}>
          <h2 style={{ fontSize: "16px", fontWeight: "bold", marginBottom: "15px", color: "#1a1a1a" }}>📦 מוצרים מובילים</h2>
          {topProducts.length === 0 ? (
            <p style={{ fontSize: "12px", color: "#999", textAlign: "center", padding: "20px", background: "#f9f9f9", borderRadius: "6px" }}>אין נתונים לתקופה שנבחרה</p>
          ) : (
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "11px" }}>
              <thead>
                <tr style={{ background: "#f5f5f5", borderBottom: "2px solid #ddd" }}>
                  <th style={{ padding: "12px 15px", textAlign: "right", fontWeight: "600" }}>מוצר</th>
                  <th style={{ padding: "12px 15px", textAlign: "right", fontWeight: "600" }}>כמות</th>
                  <th style={{ padding: "12px 15px", textAlign: "right", fontWeight: "600" }}>מכירות</th>
                  <th style={{ padding: "12px 15px", textAlign: "right", fontWeight: "600" }}>רווח</th>
                </tr>
              </thead>
              <tbody>
                {topProducts.map((p, i) => (
                  <tr key={i} style={{ borderBottom: "1px solid #e0e0e0", background: i % 2 === 0 ? "#fff" : "#fafafa" }}>
                    <td style={{ padding: "12px 15px", textAlign: "right" }}>{p.name}</td>
                    <td style={{ padding: "12px 15px", textAlign: "right" }}>{p.quantity}</td>
                    <td style={{ padding: "12px 15px", textAlign: "right", fontWeight: "600", color: "#2196f3" }}>₪{p.sales.toLocaleString()}</td>
                    <td style={{ padding: "12px 15px", textAlign: "right", fontWeight: "600", color: "#4caf50" }}>{p.profit == null ? "ממתין להבהרה" : `₪${p.profit.toLocaleString()}`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        {/* Top Customers */}
        <div style={{ padding: "25px 30px", borderTop: "2px solid #f0f0f0", background: "#fafafa" }}>
          <h2 style={{ fontSize: "16px", fontWeight: "bold", marginBottom: "15px", color: "#1a1a1a" }}>👥 לקוחות מובילים</h2>
          {topCustomers.length === 0 ? (
            <p style={{ fontSize: "12px", color: "#999", textAlign: "center", padding: "20px", background: "#fff", borderRadius: "6px" }}>אין נתונים לתקופה שנבחרה</p>
          ) : (
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "11px", background: "#fff" }}>
              <thead>
                <tr style={{ background: "#f5f5f5", borderBottom: "2px solid #ddd" }}>
                  <th style={{ padding: "12px 15px", textAlign: "right", fontWeight: "600" }}>לקוח</th>
                  <th style={{ padding: "12px 15px", textAlign: "right", fontWeight: "600" }}>הזמנות</th>
                  <th style={{ padding: "12px 15px", textAlign: "right", fontWeight: "600" }}>סה״כ רכישות</th>
                  <th style={{ padding: "12px 15px", textAlign: "right", fontWeight: "600" }}>רווח</th>
                </tr>
              </thead>
              <tbody>
                {topCustomers.map((c, i) => (
                  <tr key={i} style={{ borderBottom: "1px solid #e0e0e0", background: i % 2 === 0 ? "#fff" : "#fafafa" }}>
                    <td style={{ padding: "12px 15px", textAlign: "right" }}>{c.name}</td>
                    <td style={{ padding: "12px 15px", textAlign: "right" }}>{c.orders}</td>
                    <td style={{ padding: "12px 15px", textAlign: "right", fontWeight: "600", color: "#2196f3" }}>₪{c.total.toLocaleString()}</td>
                    <td style={{ padding: "12px 15px", textAlign: "right", fontWeight: "600", color: "#4caf50" }}>{c.profit == null ? "ממתין להבהרה" : `₪${c.profit.toLocaleString()}`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        {/* Footer */}
        <div style={{ padding: "20px 30px", background: "#f5f5f5", borderTop: "2px solid #e0e0e0", fontSize: "10px", color: "#666", textAlign: "center" }}>
          <p style={{ margin: "0" }}>דוח זה נוצר אוטומטית ב-{businessSettings?.business_name || "מערכת"}</p>
          <p style={{ margin: "5px 0 0 0", fontStyle: "italic" }}>© {new Date().getFullYear()} - כל הזכויות שמורות</p>
        </div>
      </div>

      {/* OLD: <div className="overflow-y-auto thin-scrollbar max-h-[calc(100vh-4rem)]"> + <div className="sticky top-0 ..."><PageHeader .../> */}
      <div className="heillo-page" dir="rtl">

        {/* ── Sticky top section ── */}
        <div style={{ position: "sticky", top: 0, zIndex: 10, background: "transparent", paddingBottom: "16px", borderRadius: "0 0 16px 16px" }}>
        {/* Inline title */}
        <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", flexWrap: "wrap", gap: 12, marginBottom: 0 }}>
          <div>
            <h1 style={{ fontSize: 22, fontWeight: 700, color: "#120F1C", margin: 0, fontFamily: "'Heebo', sans-serif" }}>דוחות</h1>
            <p style={{ fontSize: 13, color: "#B2B0B1", margin: "3px 0 0", fontFamily: "'Heebo', sans-serif" }}>סקירה עסקית ונתונים סטטיסטיים</p>
          </div>
          {/* Export buttons — coral outline */}
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            {/* OLD: <Button onClick={exportExcel} variant="outline" size="sm" className="flex-1"> */}
            <button
              onClick={exportExcel}
              style={{ background: "#FFFFFF", border: "1px solid rgba(245,136,94,0.4)", borderRadius: 12, color: "#F5885E", fontSize: 13, fontWeight: 500, padding: "8px 16px", cursor: "pointer", display: "inline-flex", alignItems: "center", gap: 7, fontFamily: "'Heebo', sans-serif" }}
            >
              <Download style={{ width: 14, height: 14 }} /> ייצוא CSV
            </button>
            {/* OLD: <Button onClick={exportPDF} disabled={generatingPDF} variant="outline" size="sm" className="flex-1"> */}
            <button
              onClick={exportPDF}
              disabled={generatingPDF}
              style={{ background: "#FFFFFF", border: "1px solid rgba(245,136,94,0.4)", borderRadius: 12, color: "#F5885E", fontSize: 13, fontWeight: 500, padding: "8px 16px", cursor: "pointer", display: "inline-flex", alignItems: "center", gap: 7, fontFamily: "'Heebo', sans-serif", opacity: generatingPDF ? 0.7 : 1 }}
            >
              {generatingPDF ? <Loader2 style={{ width: 14, height: 14, animation: "spin 1s linear infinite" }} /> : <FileText style={{ width: 14, height: 14 }} />}
              ייצוא PDF
            </button>
          </div>
        </div>
        </div>{/* end sticky top section */}

        {/* Filter card */}
        {/* OLD: <div className="bg-card border border-border rounded-xl p-4 mt-1"> */}
        <div className="heillo-card" style={{ padding: 20, marginBottom: 20 }}>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(180px, 1fr))", gap: 12 }}>
            <div>
              {/* OLD: <label className="text-sm font-medium mb-2 block">טווח תאריכים</label> */}
              <label style={{ fontSize: 12, fontWeight: 500, color: "#120F1C", display: "block", marginBottom: 6, fontFamily: "'Heebo', sans-serif" }}>טווח תאריכים</label>
              <Select value={dateRange} onValueChange={setDateRange}>
                {/* OLD: <SelectTrigger> */}
                <SelectTrigger style={{ background: "#FFFFFF", border: "1px solid rgba(0,0,0,0.08)", borderRadius: 14, height: 40, fontSize: 13, color: "#120F1C", fontFamily: "'Heebo', sans-serif" }}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="today">היום</SelectItem>
                  <SelectItem value="week">השבוע</SelectItem>
                  <SelectItem value="month">החודש</SelectItem>
                  <SelectItem value="year">השנה</SelectItem>
                  <SelectItem value="custom">טווח מותאם</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div>
              {/* OLD: <label className="text-sm font-medium mb-2 block">סטטוס הזמנה</label> */}
              <label style={{ fontSize: 12, fontWeight: 500, color: "#120F1C", display: "block", marginBottom: 6, fontFamily: "'Heebo', sans-serif" }}>סטטוס הזמנה</label>
              <Select value={statusFilter} onValueChange={setStatusFilter}>
                {/* OLD: <SelectTrigger> */}
                <SelectTrigger style={{ background: "#FFFFFF", border: "1px solid rgba(0,0,0,0.08)", borderRadius: 14, height: 40, fontSize: 13, color: "#120F1C", fontFamily: "'Heebo', sans-serif" }}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">הכל</SelectItem>
                  {STATUS_FILTER_OPTIONS.map((status) => (
                    <SelectItem key={status} value={status}>{status}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div>
              {/* OLD: <label className="text-sm font-medium mb-2 block">סוכן</label> */}
              <label style={{ fontSize: 12, fontWeight: 500, color: "#120F1C", display: "block", marginBottom: 6, fontFamily: "'Heebo', sans-serif" }}>סוכן</label>
              {isAgent ? (
                <div style={{ background: "#FFFFFF", border: "1px solid rgba(0,0,0,0.08)", borderRadius: 14, height: 40, display: "flex", alignItems: "center", padding: "0 12px", fontSize: 13, color: "#120F1C", fontFamily: "'Heebo', sans-serif" }}>
                  {agentProfile?.display_name || "—"}
                </div>
              ) : (
              <Select value={agentFilter} onValueChange={setAgentFilter}>
                {/* OLD: <SelectTrigger> */}
                <SelectTrigger style={{ background: "#FFFFFF", border: "1px solid rgba(0,0,0,0.08)", borderRadius: 14, height: 40, fontSize: 13, color: "#120F1C", fontFamily: "'Heebo', sans-serif" }}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">כל הסוכנים</SelectItem>
                  {AGENT_OPTIONS.map((a) => (
                    <SelectItem key={a} value={a}>{a}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              )}
            </div>

            {dateRange === "custom" && (
              <>
                <div>
                  {/* OLD: <label className="text-sm font-medium mb-2 block">מתאריך</label><Input type="date" .../> */}
                  <label style={{ fontSize: 12, fontWeight: 500, color: "#120F1C", display: "block", marginBottom: 6, fontFamily: "'Heebo', sans-serif" }}>מתאריך</label>
                  <input type="date" className="heillo-input" value={customStart} onChange={(e) => setCustomStart(e.target.value)} style={{ height: 40, width: "100%" }} />
                </div>
                <div>
                  {/* OLD: <label className="text-sm font-medium mb-2 block">עד תאריך</label><Input type="date" .../> */}
                  <label style={{ fontSize: 12, fontWeight: 500, color: "#120F1C", display: "block", marginBottom: 6, fontFamily: "'Heebo', sans-serif" }}>עד תאריך</label>
                  <input type="date" className="heillo-input" value={customEnd} onChange={(e) => setCustomEnd(e.target.value)} style={{ height: 40, width: "100%" }} />
                </div>
              </>
            )}
          </div>
        </div>

        {/* Sales Summary KPI cards */}
        {/* OLD: <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-6 pt-4"> */}
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(180px, 1fr))", gap: 16, marginBottom: 20 }}>
          {stats.map((stat) => (
            /* OLD: <div key={stat.label} className="bg-card border border-border rounded-xl p-4"> */
            <div key={stat.label} className="heillo-card" style={{ padding: 20 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
                {/* OLD: <div className="p-2 rounded-lg bg-primary/10"><stat.icon className="w-5 h-5 text-primary" /></div> */}
                <div style={{ padding: 8, borderRadius: 10, background: "rgba(245,136,94,0.1)", flexShrink: 0 }}>
                  <stat.icon style={{ width: 18, height: 18, color: "#F5885E" }} />
                </div>
                <div>
                  {/* OLD: <p className="text-xs text-muted-foreground">{stat.label}</p> */}
                  <p style={{ fontSize: 11, color: "#B2B0B1", margin: 0, fontFamily: "'Heebo', sans-serif" }}>{stat.label}</p>
                  {/* OLD: <p className="text-xl font-bold">{stat.value}</p> */}
                  <p style={{ fontSize: 18, fontWeight: 700, color: "#120F1C", margin: "2px 0 0", fontFamily: "'Heebo', sans-serif" }}>{stat.value}</p>
                </div>
              </div>
            </div>
          ))}
        </div>

        {/* ── Invoiced revenue, net of CONFIRMED credits ──
            A separate block with its own heading, because it is a different
            kind of number from the four above: those are order-based and say
            what was sold, this is invoice-based and says what was billed and
            kept. Credits are attributed to the period of the invoice they
            reverse, so a closed period's revenue does not change later. */}
        <div className="heillo-card" style={{ padding: 20, marginBottom: 20 }}>
          <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 12, flexWrap: "wrap", marginBottom: 12 }}>
            <div>
              <p style={{ fontSize: 13, fontWeight: 600, color: "#120F1C", margin: 0, fontFamily: "'Heebo', sans-serif" }}>
                הכנסה מחשבוניות בתקופה
              </p>
              <p style={{ fontSize: 11, color: "#B2B0B1", margin: "2px 0 0", fontFamily: "'Heebo', sans-serif" }}>
                {invoicedNet.invoiceCount} חשבוניות · כולל מע״מ · לפי תאריכי המסמכים עצמם ·
                נפרד ממכירות לפי הזמנות שלמעלה
              </p>
            </div>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap", justifyContent: "flex-end" }}>
              {invoicedNet.unsettled > 0 && (
                <span style={{ fontSize: 11, color: "#7C2D12", background: "#FFF7ED", border: "1px solid #FED7AA", borderRadius: 10, padding: "4px 10px", fontFamily: "'Heebo', sans-serif" }}>
                  ועוד {formatCurrency(invoicedNet.unsettled)} זיכויים שטרם אומתו — לא נוכו
                </span>
              )}
              {/* A confirmed credit with no date of its own cannot be placed in
                  a period. It is named here rather than assigned to one. */}
              {invoicedNet.undated > 0 && (
                <span style={{ fontSize: 11, color: "#7C2D12", background: "#FEF2F2", border: "1px solid #FECACA", borderRadius: 10, padding: "4px 10px", fontFamily: "'Heebo', sans-serif" }}>
                  {formatCurrency(invoicedNet.undated)} זיכויים מאושרים ללא תאריך מסמך — לא שויכו לתקופה
                </span>
              )}
            </div>
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(170px, 1fr))", gap: 16 }}>
            {invoicedStats.map((st) => (
              <div key={st.label}>
                <p style={{ fontSize: 11, color: "#B2B0B1", margin: 0, fontFamily: "'Heebo', sans-serif" }}>{st.label}</p>
                <p style={{ fontSize: st.strong ? 20 : 16, fontWeight: st.strong ? 700 : 600, color: "#120F1C", margin: "2px 0 0", fontFamily: "'Heebo', sans-serif" }}>{st.value}</p>
              </div>
            ))}
          </div>

          {/* ── THE OTHER QUESTION, kept apart and labelled as analysis ──
              "What did this period's sales end up being worth after credits",
              which attributes a credit to the period of the INVOICE it
              reverses. Useful for judging a period's sales; NOT the period's
              revenue, and never the figure that reconciles with a filing. */}
          {invoicedNet.againstPeriodSales > 0 && (
            <div style={{ marginTop: 16, paddingTop: 14, borderTop: "1px dashed rgba(0,0,0,0.12)" }}>
              <p style={{ fontSize: 12, fontWeight: 600, color: "#120F1C", margin: 0, fontFamily: "'Heebo', sans-serif" }}>
                ניתוח: שווי מכירות התקופה אחרי זיכויים
              </p>
              <p style={{ fontSize: 11, color: "#B2B0B1", margin: "2px 0 10px", fontFamily: "'Heebo', sans-serif" }}>
                מייחס זיכוי לתקופת החשבונית שהוא מהפך, מתי שהופק. <strong>אינו</strong> ההכנסה של התקופה ואינו מתאים לדיווח
              </p>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(170px, 1fr))", gap: 16 }}>
                <div>
                  <p style={{ fontSize: 11, color: "#B2B0B1", margin: 0, fontFamily: "'Heebo', sans-serif" }}>זיכויים מול חשבוניות התקופה</p>
                  <p style={{ fontSize: 16, fontWeight: 600, color: "#120F1C", margin: "2px 0 0", fontFamily: "'Heebo', sans-serif" }}>−{formatCurrency(invoicedNet.againstPeriodSales)}</p>
                </div>
                <div>
                  <p style={{ fontSize: 11, color: "#B2B0B1", margin: 0, fontFamily: "'Heebo', sans-serif" }}>שווי מכירות התקופה נטו</p>
                  <p style={{ fontSize: 16, fontWeight: 600, color: "#120F1C", margin: "2px 0 0", fontFamily: "'Heebo', sans-serif" }}>{formatCurrency(invoicedNet.salePeriodNet)}</p>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Profitability Summary cards */}
        {/* OLD: <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-6"> */}
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(180px, 1fr))", gap: 16, marginBottom: 20 }}>
          {/* OLD: <div className="bg-card border border-border rounded-xl p-4"> */}
          <div className="heillo-card" style={{ padding: 20 }}>
            {/* OLD: <p className="text-xs text-muted-foreground mb-2">מכירה כוללת</p> */}
            <p style={{ fontSize: 11, color: "#B2B0B1", margin: "0 0 6px", fontFamily: "'Heebo', sans-serif" }}>מכירה כוללת</p>
            {/* OLD: <p className="text-2xl font-bold">{formatCurrency(profitability.totalSales)}</p> */}
            <p style={{ fontSize: 20, fontWeight: 700, color: "#120F1C", margin: 0, fontFamily: "'Heebo', sans-serif" }}>{profitability.totalSales == null ? "ממתין להבהרה" : formatCurrency(profitability.totalSales)}</p>
          </div>
          <div className="heillo-card" style={{ padding: 20 }}>
            <p style={{ fontSize: 11, color: "#B2B0B1", margin: "0 0 6px", fontFamily: "'Heebo', sans-serif" }}>עלות כוללת</p>
            <p style={{ fontSize: 20, fontWeight: 700, color: "#120F1C", margin: 0, fontFamily: "'Heebo', sans-serif" }}>{profitability.ok ? formatCurrency(profitability.totalCost) : "ממתין להבהרה"}</p>
          </div>
          <div className="heillo-card" style={{ padding: 20 }}>
            <p style={{ fontSize: 11, color: "#B2B0B1", margin: "0 0 6px", fontFamily: "'Heebo', sans-serif" }}>רווח גולמי אחרי זיכויים</p>
            {/* OLD: <p className="text-2xl font-bold text-green-600">{profitability.ok ? formatCurrency(profitability.profit) : "ממתין להבהרה"}</p> */}
            <p style={{ fontSize: 20, fontWeight: 700, color: "#16a34a", margin: 0, fontFamily: "'Heebo', sans-serif" }}>{profitability.ok ? formatCurrency(profitability.profit) : "ממתין להבהרה"}</p>
          </div>
          <div className="heillo-card" style={{ padding: 20 }}>
            <p style={{ fontSize: 11, color: "#B2B0B1", margin: "0 0 6px", fontFamily: "'Heebo', sans-serif" }}>רווחיות %</p>
            {/* OLD: <p className="text-2xl font-bold text-green-600">{profitability.profitMargin == null ? "ממתין להבהרה" : `${profitability.profitMargin.toFixed(1)}%`}</p> */}
            <p style={{ fontSize: 20, fontWeight: 700, color: "#16a34a", margin: 0, fontFamily: "'Heebo', sans-serif" }}>{profitability.profitMargin == null ? "ממתין להבהרה" : `${profitability.profitMargin.toFixed(1)}%`}</p>
          </div>
        </div>

        {/* Charts */}
        {/* OLD: <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 mb-6"> */}
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(420px, 1fr))", gap: 20, marginBottom: 20 }}>
          {/* OLD: <div className="bg-card border border-border rounded-xl p-6"> */}
          <div className="heillo-card" style={{ padding: 20 }}>
            {/* OLD: <h3 className="font-semibold mb-4">מכירות ורווח חודשיים (חשבוניות)</h3> */}
            <h3 style={{ fontSize: 14, fontWeight: 700, color: "#120F1C", margin: "0 0 16px", fontFamily: "'Heebo', sans-serif" }}>מכירות ורווח חודשיים (חשבוניות)</h3>
            <ResponsiveContainer width="100%" height={240}>
              <LineChart data={monthlyData}>
                <CartesianGrid strokeDasharray="3 3" stroke="rgba(0,0,0,0.06)" />
                <XAxis dataKey="month" tick={{ fontSize: 12 }} />
                <YAxis tick={<CustomYAxisTick />} tickLine={false} axisLine={true} width={100} />
                <Tooltip formatter={(v) => v == null ? "ממתין להבהרה" : `₪${Number(v).toLocaleString()}`} />
                {/* OLD: stroke="hsl(var(--primary))" / stroke="hsl(200,60%,50%)" */}
                <Line type="monotone" dataKey="sales" stroke="#F5885E" name="מכירות" strokeWidth={2} />
                <Line type="monotone" dataKey="profit" stroke="#CEB9B5" name="רווח" strokeWidth={2} />
              </LineChart>
            </ResponsiveContainer>
          </div>

          {/* OLD: <div className="bg-card border border-border rounded-xl p-6"> */}
          <div className="heillo-card" style={{ padding: 20 }}>
            {/* OLD: <h3 className="font-semibold mb-4">מוצרים מובילים</h3> */}
            <h3 style={{ fontSize: 14, fontWeight: 700, color: "#120F1C", margin: "0 0 16px", fontFamily: "'Heebo', sans-serif" }}>מוצרים מובילים</h3>
            {topProductsChart.length === 0 ? (
              /* OLD: <div className="flex items-center justify-center h-[240px] text-muted-foreground">אין נתונים</div> */
              <div style={{ display: "flex", alignItems: "center", justifyContent: "center", height: 240, color: "#B2B0B1", fontSize: 13, fontFamily: "'Heebo', sans-serif" }}>אין נתונים</div>
            ) : (
              <ResponsiveContainer width="100%" height={240}>
                <BarChart data={topProductsChart}>
                  <CartesianGrid strokeDasharray="3 3" stroke="rgba(0,0,0,0.06)" />
                  <XAxis dataKey="name" tick={{ fontSize: 12 }} />
                  <YAxis tick={<CustomYAxisTick />} tickLine={false} axisLine={true} width={100} />
                  <Tooltip formatter={(v) => v == null ? "ממתין להבהרה" : `₪${Number(v).toLocaleString()}`} />
                  {/* OLD: fill="hsl(var(--primary))" / fill="hsl(200,60%,50%)" */}
                  <Bar dataKey="sales" fill="#F5885E" name="מכירות" radius={[4, 4, 0, 0]} />
                  <Bar dataKey="profit" fill="#CEB9B5" name="רווח" radius={[4, 4, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            )}
          </div>
        </div>

        {/* Top Products Table */}
        {/* OLD: <div className="bg-card border border-border rounded-xl p-6 mb-6"> */}
        <div className="heillo-card" style={{ padding: 20, marginBottom: 20 }}>
          {/* OLD: <h3 className="font-semibold mb-4 flex items-center gap-2"><BarChart3 .../> מוצרים מובילים</h3> */}
          <h3 style={{ fontSize: 14, fontWeight: 700, color: "#120F1C", margin: "0 0 16px", display: "flex", alignItems: "center", gap: 8, fontFamily: "'Heebo', sans-serif" }}>
            <BarChart3 style={{ width: 16, height: 16, color: "#F5885E" }} /> מוצרים מובילים
          </h3>
          <div style={{ overflowX: "auto" }}>
            {/* OLD: <table className="w-full text-sm"><thead className="border-b"><tr>...<tr className="border-b hover:bg-muted/30"> */}
            <table style={{ width: "100%", borderCollapse: "collapse", fontFamily: "'Heebo', sans-serif" }}>
              <thead className="heillo-table-header"><tr>
                <th style={{ padding: "12px 20px", textAlign: "right", whiteSpace: "nowrap" }}>מוצר</th>
                <th style={{ padding: "12px 20px", textAlign: "right", whiteSpace: "nowrap" }}>כמות שנמכרה</th>
                <th style={{ padding: "12px 20px", textAlign: "right", whiteSpace: "nowrap" }}>סך מכירות</th>
                <th style={{ padding: "12px 20px", textAlign: "right", whiteSpace: "nowrap" }}>רווח</th>
              </tr></thead>
              <tbody>
                {topProducts.map((product) => (
                  <tr key={product.id} className="heillo-table-row">
                    <td style={{ padding: "12px 20px", fontSize: 13, color: "#120F1C", fontWeight: 500 }}>{product.name}</td>
                    <td style={{ padding: "12px 20px", fontSize: 13, color: "#120F1C" }}>{product.quantity}</td>
                    <td style={{ padding: "12px 20px", fontSize: 13, color: "#F5885E", fontWeight: 600 }}>{formatCurrency(product.sales)}</td>
                    <td style={{ padding: "12px 20px", fontSize: 13, color: "#16a34a", fontWeight: 600 }}>{product.profit == null ? "ממתין להבהרה" : formatCurrency(product.profit)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        {/* Top Customers Table */}
        {/* OLD: <div className="bg-card border border-border rounded-xl p-6"> */}
        <div className="heillo-card" style={{ padding: 20 }}>
          {/* OLD: <h3 className="font-semibold mb-4 flex items-center gap-2"><Users .../> לקוחות מובילים</h3> */}
          <h3 style={{ fontSize: 14, fontWeight: 700, color: "#120F1C", margin: "0 0 16px", display: "flex", alignItems: "center", gap: 8, fontFamily: "'Heebo', sans-serif" }}>
            <Users style={{ width: 16, height: 16, color: "#F5885E" }} /> לקוחות מובילים
          </h3>
          <div style={{ overflowX: "auto" }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontFamily: "'Heebo', sans-serif" }}>
              <thead className="heillo-table-header"><tr>
                <th style={{ padding: "12px 20px", textAlign: "right", whiteSpace: "nowrap" }}>לקוח</th>
                <th style={{ padding: "12px 20px", textAlign: "right", whiteSpace: "nowrap" }}>מספר חשבוניות</th>
                <th style={{ padding: "12px 20px", textAlign: "right", whiteSpace: "nowrap" }}>סך רכישות</th>
                <th style={{ padding: "12px 20px", textAlign: "right", whiteSpace: "nowrap" }}>רווח גולמי אחרי זיכויים</th>
              </tr></thead>
              <tbody>
                {topCustomers.map((customer) => (
                  <tr key={customer.id} className="heillo-table-row">
                    <td style={{ padding: "12px 20px", fontSize: 13, color: "#120F1C", fontWeight: 500 }}>{customer.name}</td>
                    <td style={{ padding: "12px 20px", fontSize: 13, color: "#120F1C" }}>{customer.orders}</td>
                    <td style={{ padding: "12px 20px", fontSize: 13, color: "#F5885E", fontWeight: 600 }}>{formatCurrency(customer.total)}</td>
                    <td style={{ padding: "12px 20px", fontSize: 13, color: "#16a34a", fontWeight: 600 }}>{customer.profit == null ? "ממתין להבהרה" : formatCurrency(customer.profit)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

      </div>

    </>
  );
}