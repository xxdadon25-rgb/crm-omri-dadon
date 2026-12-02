import { useState, useMemo, useEffect, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { base44 } from "@/api/base44Client";
import { supabase } from "@/api/supabaseClient";
import { useAuth } from "@/lib/AuthContext";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import ItemsEditor from "@/components/documents/ItemsEditor";
import DocumentTotals from "@/components/documents/DocumentTotals";
import { toast } from "sonner";
import { approvedExceptionWhatsAppShareUrl } from "@/lib/agentExceptionWhatsApp";
import { agentOrderMargin, marginUnknownText, normalizeAgentLineTotals,
  AGENT_MIN_MARGIN_PERCENT } from "@/lib/agentOrderMargin";

export default function OrderCreateModal({ open, onOpenChange, onCreated, getLastCustomerPrices, getSalePatterns }) {
  const queryClient = useQueryClient();
  const { crmRole, user } = useAuth();
  const isAgent = crmRole === "agent";
  // The agent's own name, from its profile. The owner keeps the hardcoded list;
  // an agent is never offered Omri or Ben, and never picks who the order is for.
  const { data: agentProfile } = useQuery({
    queryKey: ["agent-profile", user?.id],
    enabled: isAgent && !!user?.id,
    queryFn: async () => {
      const { data } = await supabase.from("sales_agent_profiles")
        .select("display_name").eq("auth_user_id", user.id).maybeSingle();
      return data ?? null;
    },
  });
  // An under-40% order is refused by the server. The agent asks for approval
  // from here, through the SAME request RPC the agent screen uses.
  const [exceptionReason, setExceptionReason] = useState("");
  const [needsException, setNeedsException] = useState(false);
  // The server refused this order's margin. Kept apart from the live preview:
  // if the two ever disagree, the SERVER's refusal stands, and the request
  // panel must not vanish because the browser's figure looked fine.
  const [serverRefusedMargin, setServerRefusedMargin] = useState(false);
  const [showMargin, setShowMargin] = useState(false);
  const exceptionRequestId = useRef(null);

  const { data: customers = [] } = useQuery({
    queryKey: ["customers"],
    queryFn: () => base44.entities.Customer.list("-created_date"),
  });
  const { data: products = [] } = useQuery({
    queryKey: ["products"],
    queryFn: () => base44.entities.Product.list(),
  });
  const { data: categories = [] } = useQuery({
    queryKey: ["categories"],
    queryFn: () => base44.entities.Category.list(),
  });
  const { data: settings = [] } = useQuery({
    queryKey: ["settings"],
    queryFn: () => base44.entities.BusinessSettings.list(),
  });
  const businessSettings = settings[0];

  const { data: invoices = [] } = useQuery({
    queryKey: ["invoices"],
    queryFn: () => base44.entities.Invoice.list(),
    staleTime: 60_000,
  });

  const emptyForm = () => ({
    customer_id: "",
    customer_name: "",
    customer_tax_id: "",
    date: new Date().toISOString().split("T")[0],
    delivery_date: "",
    delivery_address: "",
    items: [],
    notes: "",
    status: "ממתין לאישור",
    // An agent order is always created unsupplied: only the owner marks an
    // order supplied, and only that moves stock.
    fulfilled: null,
    vat_rate: businessSettings?.vat_rate || 17,
    agent: "",
  });

  const [form, setForm] = useState(emptyForm);
  const [saving, setSaving] = useState(false);
  const createRequestId = useRef(null);
  // The final amount the user typed, or null for "use the calculated one".
  const [totalOverride, setTotalOverride] = useState(null);

  // Reset form each time the modal opens
  useEffect(() => {
    if (open) {
      createRequestId.current = null;
      setForm({
        ...emptyForm(),
        vat_rate: businessSettings?.vat_rate || 17,
      });
      setTotalOverride(null);
    }
  }, [open, businessSettings?.vat_rate]);

  const vatRate = form.vat_rate || 17;
  // Informational last-price map for the selected customer (new order → no self to exclude).
  const lastPriceByProduct = useMemo(
    () => (getLastCustomerPrices ? getLastCustomerPrices(form.customer_id, null) : {}),
    [getLastCustomerPrices, form.customer_id],
  );
  // What each product's prices have meant on earlier orders. Not customer
  // scoped: the level a price refers to is a product fact. A new order has no
  // self to exclude.
  const salePatterns = useMemo(
    () => (getSalePatterns ? getSalePatterns(null) : null),
    [getSalePatterns],
  );
  const subtotal = useMemo(() => form.items.reduce((s, i) => s + (i.total || 0), 0), [form.items]);
  const grossTotal = useMemo(() => form.items.reduce((s, i) => s + (i.quantity || 0) * (i.unit_price || 0), 0), [form.items]);
  const discountTotal = grossTotal - subtotal;
  const vatAmount = subtotal * (vatRate / 100);
  const computedTotal = subtotal + vatAmount;
  // What the order is actually for. The lines, their quantities, their prices
  // and the VAT are untouched by a manual total — only this figure changes.
  const total = totalOverride != null ? totalOverride : computedTotal;

  // ---- what actually gets STORED when a manual total is in force ----------
  //
  // The adjustment is treated as a TAXABLE amount, because that is the only
  // reading that both reconciles and survives the accounting export: the export
  // sends net lines and lets the provider add VAT, so there is no way to express
  // a VAT-exempt correction through it.
  //
  // So the goods are untouched, the adjustment is carried NET, and the VAT is
  // the REMAINDER rather than a product of the subtotal:
  //
  //     subtotal + adjustment_net + vat_amount = total,  exactly
  //
  // Computing VAT as the remainder rather than as net x rate is what makes that
  // identity hold to the agora instead of to within a rounding error. The
  // adjustment itself is never stored on the order: it is recoverable at any
  // time as total - subtotal - vat_amount.
  const r2 = (v) => Math.round(v * 100) / 100;
  const overrideActive = totalOverride != null;
  const storedSubtotal = overrideActive ? r2(subtotal) : subtotal;
  const adjustmentNet = overrideActive
    ? r2(totalOverride / (1 + vatRate / 100) - storedSubtotal)
    : 0;
  const storedVatAmount = overrideActive
    ? r2(totalOverride - storedSubtotal - adjustmentNet)
    : vatAmount;

  // ---- LIVE PROFITABILITY, FOR THE AGENT, BEFORE THE SAVE ----------------
  //
  // The agent used to discover an order was below the owner's 40% minimum only
  // by trying to save it. The figure is the server's own arithmetic, recomputed
  // here from the catalogue cost the owner approved the agent seeing, so the
  // agent can fix a price instead of being refused.
  //
  // It is a preview and nothing more. The order is still created by
  // sales_agent_create_order, which recomputes the margin from its own
  // catalogue and refuses below the minimum whatever this says.
  const productById = useMemo(() => {
    const m = new Map();
    for (const p of products) m.set(p.id, p);
    return m;
  }, [products]);

  // WHAT THE MARGIN DEPENDS ON, AS ONE VALUE.
  //
  // The customer decides whether the order is the agent's to raise at all, and
  // the lines, their quantities, prices and discounts decide the figure. When
  // any of them moves this string changes, and everything written about the
  // PREVIOUS order has to go — the reason the agent typed, the idempotency key
  // that would re-send that request, and a refusal the server gave about goods
  // that are no longer in the form.
  const orderShapeKey = useMemo(() => JSON.stringify([
    form.customer_id,
    form.items.map((i) => [i.product_id, i.quantity, i.unit_price,
                           i.discount ?? 0, i.total]),
  ]), [form.customer_id, form.items]);

  useEffect(() => {
    if (!isAgent) return;
    setExceptionReason("");
    exceptionRequestId.current = null;
    setServerRefusedMargin(false);
  }, [isAgent, orderShapeKey]);

  const liveMargin = useMemo(
    () => (isAgent
      ? agentOrderMargin(normalizeAgentLineTotals(form.items),
          (id) => productById.get(id))
      : null),
    [isAgent, form.items, productById],
  );

  // THE APPROVAL REQUEST APPEARS AS SOON AS THE ORDER IS BELOW THE MINIMUM,
  // with no failed save first. And a stale request is dropped the moment the
  // goods or the prices change: the reason was written about a different
  // order, and the idempotency key would otherwise re-send that one.
  useEffect(() => {
    if (!isAgent) return;
    // The panel stays up when the NEW order is also below the minimum — with
    // an empty reason, because the old one was about different goods.
    const below = liveMargin?.status === "below_minimum" || serverRefusedMargin;
    setNeedsException(below);
    // The approval action lives inside the profitability block, so being
    // below the minimum opens it rather than leaving the agent to look.
    if (below) setShowMargin(true);
  }, [isAgent, serverRefusedMargin, orderShapeKey,
      liveMargin?.status, liveMargin?.netRevenue, liveMargin?.netCost]);

  // Any change to the goods discards the manual total: it was chosen against a
  // figure that no longer exists, and silently keeping it would quietly change
  // the size of the adjustment. The user can type a new one straight away.
  const setItemsAndClearOverride = (items) => {
    // An agent's line totals are rounded the way the server requires, or the
    // save is refused with inconsistent_line_total on any discounted line.
    // The owner's lines are left exactly as the editor computed them.
    setForm(prev => ({ ...prev,
      items: isAgent ? normalizeAgentLineTotals(items) : items }));
    setTotalOverride(null);
    // The stale exception state is dropped by the orderShapeKey effect, which
    // also catches a change made anywhere else in the form.
  };

  const handleCustomerChange = (id) => {
    const c = customers.find(x => x.id === id);
    if (c?.is_blocked) {
      const debt = invoices
        .filter(inv => inv.customer_id === id && inv.payment_status !== "שולם")
        .reduce((s, inv) => s + Math.max(0, (inv.total || 0) - (inv.paid_amount || 0)), 0);
      const debtStr = debt > 0 ? ` (חוב: ${debt.toLocaleString("he-IL", { minimumFractionDigits: 0 })}₪)` : "";
      toast.warning(`⚠️ לקוח זה מסומן כחסום${debtStr}`);
    }
    setForm(prev => ({
      ...prev,
      customer_id: id,
      customer_name: c?.name || "",
      customer_tax_id: c?.tax_id || "",
      delivery_address: c?.address || "",
    }));
  };

  // Reset per open, and force the agent defaults.
  useEffect(() => {
    if (!open) return;
    if (isAgent) {
      setForm(prev => ({ ...prev, fulfilled: false, status: "ממתין לאישור" }));
      setNeedsException(false);
      setServerRefusedMargin(false);
      setShowMargin(false);
      setExceptionReason("");
    }
  }, [open, isAgent]);
  useEffect(() => {
    if (!isAgent) return;
    const name = agentProfile?.display_name;
    if (name && form.agent !== name) setForm(prev => ({ ...prev, agent: name }));
  }, [isAgent, agentProfile?.display_name]);

  const requestMarginException = async () => {
    if (!form.customer_id || form.items.length === 0) return;
    if (!exceptionReason.trim()) { toast.error("יש לציין סיבה לבקשת החריגה"); return; }

    // Open a tab inside the user gesture; after an await, browsers often block
    // popups. Never show the WhatsApp draft until the DB confirms the request.
    const shareTab = window.open("about:blank", "_blank");
    if (shareTab) shareTab.opener = null;
    setSaving(true);
    try {
      if (!exceptionRequestId.current) exceptionRequestId.current = crypto.randomUUID();
      const id = exceptionRequestId.current;
      const { data, error } = await supabase.rpc("sales_agent_request_margin_exception", {
        p_request_id: id,
        p_customer_id: form.customer_id,
        p_items: normalizeAgentLineTotals(form.items),
        p_reason: exceptionReason.trim(),
      });
      if (error) throw error;
      const shareUrl = approvedExceptionWhatsAppShareUrl({
        agentName: agentProfile?.display_name,
        customerName: form.customer_name,
        marginPercent: data?.margin_pct,
        reason: data?.reason || exceptionReason.trim(),
        requestId: data?.id || id,
      });
      exceptionRequestId.current = null;
      let whatsappOpened = false;
      try {
        if (shareTab && !shareTab.closed) {
          shareTab.location.replace(shareUrl);
          whatsappOpened = true;
        }
      } catch {
        // If the popup was blocked, offer a real user-click fallback.
      }
      toast.success(whatsappOpened
        ? "הבקשה נשמרה במערכת. בחר עומרי ובן (או קבוצה) ב-WhatsApp ולחץ שלח."
        : "הבקשה נשמרה במערכת, אך WhatsApp לא נפתח אוטומטית.", {
        duration: 15000,
        action: {
          label: whatsappOpened ? "פתח שוב WhatsApp" : "פתח WhatsApp",
          onClick: () => window.open(shareUrl, "_blank", "noopener,noreferrer"),
        },
      });
      setServerRefusedMargin(false);
      setNeedsException(false);
      onOpenChange(false);
    } catch (err) {
      if (shareTab && !shareTab.closed) shareTab.close();
      toast.error("לא ניתן לשמור את בקשת החריגה. WhatsApp לא נפתח.");
    } finally {
      setSaving(false);
    }
  };

  const handleSave = async () => {
    if (!form.customer_id) { toast.error("יש לבחור לקוח"); return; }
    // An agent does not pick who the order belongs to: the server stamps the
    // attribution from the signed-in profile.
    if (!isAgent && !form.agent) { toast.error("יש לבחור סוכן"); return; }
    if (form.items.length === 0) { toast.error("יש להוסיף לפחות פריט אחד"); return; }
    // Fulfilment is the owner's call; an agent order is always created pending.
    if (!isAgent && form.fulfilled === null) {
      toast.error("יש לציין האם ההזמנה סופקה ללקוח"); return; }

    setSaving(true);
    try {
      const orderData = {
        customer_id: form.customer_id,
        customer_name: form.customer_name,
        customer_tax_id: form.customer_tax_id || "",
        date: form.date,
        delivery_date: form.delivery_date || null,
        delivery_address: form.delivery_address || "",
        items: form.items,
        subtotal: storedSubtotal,
        gross_total: grossTotal,
        discount_amount: discountTotal,
        vat_rate: vatRate,
        vat_amount: storedVatAmount,
        total,
        total_override: totalOverride,
        notes: form.notes || "",
        status: form.status,
        fulfilled: !!form.fulfilled,
        agent: form.agent || "",
      };

      // One database transaction creates the order and moves stock.
      // Keep this ID across a failed network attempt so retry is idempotent.
      if (!createRequestId.current) createRequestId.current = crypto.randomUUID();

      // AN AGENT SAVES THROUGH ITS OWN RPC, in the same form.
      // create_order_with_inventory is the owner's path: it writes the owner's
      // rows and moves stock, which an agent may not do. sales_agent_create_order
      // enforces the 40% rule on the server, records the attribution and the
      // commission rate, and leaves the order pending with no stock movement
      // for the owner to approve. Below 40% it refuses, and the agent asks for
      // a manager exception instead — the same flow the agent screen uses.
      let created;
      if (isAgent) {
        const { data, error } = await supabase.rpc("sales_agent_create_order", {
          p_request_id: createRequestId.current,
          p_customer_id: form.customer_id,
          p_items: normalizeAgentLineTotals(form.items),
          p_document_discount_net: 0,
          p_notes: form.notes || null,
        });
        if (error) {
          if (/margin_below_minimum_request_exception/.test(error.message || "")) {
            // The approval request lives in this form now.
            setServerRefusedMargin(true);
            setNeedsException(true);
            toast.error("ההזמנה מתחת ל־40% רווחיות. ניתן לבקש אישור מנהל כאן.");
            return;
          }
          throw error;
        }
        created = data;
      } else {
        const { data, error } = await supabase.rpc("create_order_with_inventory", {
          p_request_id: createRequestId.current,
          p_order: orderData,
        });
        if (error) throw error;
        created = data;
      }
      if (!created) throw new Error("order_create_failed");

      createRequestId.current = null;
      queryClient.invalidateQueries({ queryKey: ["settings"] });
      queryClient.removeQueries({ queryKey: ["products"] });
      queryClient.invalidateQueries({ queryKey: ["products"] });

      // Remove stale optimistic product snapshots for items touched by this order.
      try {
        const raw = sessionStorage.getItem("pendingProductUpdates");
        if (raw) {
          const touched = new Set(created.items?.map(i => i.product_id).filter(Boolean));
          const remaining = JSON.parse(raw).filter(p => !touched.has(p.id));
          if (remaining.length) sessionStorage.setItem("pendingProductUpdates", JSON.stringify(remaining));
          else sessionStorage.removeItem("pendingProductUpdates");
        }
      } catch {}

      sessionStorage.setItem("pendingOrder", JSON.stringify(created));
      queryClient.setQueryData(["orders"], (old = []) =>
        [created, ...(Array.isArray(old) ? old.filter(o => o.id !== created.id) : [])]
      );

      toast.success(`הזמנה #${created.order_number} נוצרה בהצלחה`);
      onOpenChange(false);
      if (onCreated) onCreated(created);
    } catch (err) {
      toast.error("שגיאה ביצירת הזמנה: " + err.message);
    } finally {
      setSaving(false);
    }
  };

  const STATUSES = ["טיוטה", "ממתין לאישור", "אושר", "בהכנה", "הושלם", "בוטל"];
  const AGENTS = ["עומרי דדון", "בן אסידו"];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-3xl max-h-[90vh] overflow-y-auto" dir="rtl">
        <DialogHeader>
          <DialogTitle>הזמנה חדשה</DialogTitle>
        </DialogHeader>

        <div className="space-y-5">
          {/* Header fields */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            <div className="space-y-1.5 lg:col-span-2">
              <Label>לקוח *</Label>
              <Select value={form.customer_id} onValueChange={handleCustomerChange}>
                <SelectTrigger><SelectValue placeholder="בחר לקוח" /></SelectTrigger>
                <SelectContent>
                  {customers.map(c => (
                    <SelectItem key={c.id} value={c.id}>
                      {c.name} {c.customer_type === "עסקי" ? "🏢" : "👤"}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1.5">
              <Label>סטטוס</Label>
              <Select value={form.status} onValueChange={(val) => setForm({ ...form, status: val })}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  {STATUSES.map(s => <SelectItem key={s} value={s}>{s}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-1.5">
              <Label>תאריך הזמנה</Label>
              <Input type="date" value={form.date} onChange={(e) => setForm({ ...form, date: e.target.value })} />
            </div>

            <div className="space-y-1.5">
              <Label>תאריך אספקה</Label>
              <Input type="date" value={form.delivery_date} onChange={(e) => setForm({ ...form, delivery_date: e.target.value })} />
            </div>

            <div className="space-y-1.5">
              <Label>מע״מ %</Label>
              <Input type="number" value={form.vat_rate} onChange={(e) => setForm({ ...form, vat_rate: parseFloat(e.target.value) || 0 })} />
            </div>

            <div className="space-y-1.5">
              <Label>סוכן {!isAgent && <span className="text-destructive">*</span>}</Label>
              {isAgent ? (
                <div className="h-9 flex items-center px-3 rounded-md border border-input bg-muted/30 text-sm">
                  {form.agent || agentProfile?.display_name
                    || <span className="text-muted-foreground">—</span>}
                </div>
              ) : (
                <Select value={form.agent} onValueChange={(val) => setForm({ ...form, agent: val })}>
                  <SelectTrigger className={!form.agent ? "border-destructive/50" : ""}><SelectValue placeholder="בחר סוכן" /></SelectTrigger>
                  <SelectContent>
                    {AGENTS.map(a => <SelectItem key={a} value={a}>{a}</SelectItem>)}
                  </SelectContent>
                </Select>
              )}
            </div>

            <div className="space-y-1.5 sm:col-span-2 lg:col-span-3">
              <Label>כתובת משלוח</Label>
              <Input value={form.delivery_address} onChange={(e) => setForm({ ...form, delivery_address: e.target.value })} placeholder="כתובת משלוח..." />
            </div>
          </div>

          {/* Items */}
          <div className="border border-border rounded-lg p-4">
            <ItemsEditor
              items={form.items}
              setItems={setItemsAndClearOverride}
              defaultDiscount={customers.find(c => c.id === form.customer_id)?.discount_percent || 0}
              products={products}
              categories={categories}
              vatRate={vatRate}
              lastPriceByProduct={lastPriceByProduct}
              salePatterns={salePatterns}
            />
            <div className="mt-4">
              <DocumentTotals
                grossTotal={grossTotal}
                netSubtotal={subtotal}
                discountTotal={discountTotal}
                effectiveDiscountPercent={grossTotal > 0 ? (discountTotal / grossTotal) * 100 : 0}
                vatRate={vatRate}
                total={computedTotal}
                totalOverride={totalOverride}
                editableTotal
                onTotalChange={setTotalOverride}
              />
            </div>
          </div>

          {/* Fulfilled — the OWNER's decision only. An agent order is created
              unsupplied, and only the owner marking it supplied moves stock. */}
          {!isAgent && <div className={`rounded-lg border-2 p-4 ${form.fulfilled === null ? "border-red-400 bg-red-50" : "border-border bg-muted/20"}`}>
            <p className="text-sm font-semibold mb-3">
              האם ההזמנה סופקה ללקוח? <span className="text-red-500">*</span>
            </p>
            <div className="flex gap-3">
              <button
                type="button"
                onClick={() => setForm({ ...form, fulfilled: true })}
                className={`flex-1 py-2 px-4 rounded-lg border-2 text-sm font-medium transition-all ${
                  form.fulfilled === true
                    ? "border-green-500 bg-green-100 text-green-800"
                    : "border-border bg-background text-foreground hover:border-green-400"
                }`}
              >
                ✅ כן, סופק
              </button>
              <button
                type="button"
                onClick={() => setForm({ ...form, fulfilled: false })}
                className={`flex-1 py-2 px-4 rounded-lg border-2 text-sm font-medium transition-all ${
                  form.fulfilled === false
                    ? "border-orange-500 bg-orange-100 text-orange-800"
                    : "border-border bg-background text-foreground hover:border-orange-400"
                }`}
              >
                ⏳ לא, טרם סופק
              </button>
            </div>
            {form.fulfilled === null && (
              <p className="text-xs text-red-500 mt-2">שדה חובה — יש לבחור אחת מהאפשרויות</p>
            )}
          </div>}

          {/* Notes */}
          <div className="space-y-1.5">
            <Label>הערות</Label>
            <Textarea
              value={form.notes}
              onChange={(e) => setForm({ ...form, notes: e.target.value })}
              rows={3}
              placeholder="הערות על ההזמנה..."
            />
          </div>

          {/* PROFITABILITY, ON REQUEST. A button rather than a panel that is
              always on screen — and it opens by itself when the order is below
              the minimum, because the approval request lives inside it. */}
          {isAgent && (
            <div className="space-y-2 pt-2 border-t">
              <Button type="button" variant="outline" className="w-full"
                onClick={() => setShowMargin((v) => !v)}
                disabled={liveMargin?.status === "empty"}>
                {showMargin ? "הסתר רווחיות" : "רווחיות"}
              </Button>
              {showMargin && (
                <>
              {liveMargin && liveMargin.status !== "empty" && (
                <div className={`rounded-lg border-2 p-4 ${
                  liveMargin.status === "ok" ? "border-emerald-400 bg-emerald-50"
                    : liveMargin.status === "below_minimum" ? "border-orange-400 bg-orange-50"
                    : "border-border bg-muted/20"}`}>
                  <div className="flex items-center justify-between mb-2">
                    <p className="text-sm font-semibold">רווחיות ההזמנה</p>
                    <span className={`text-xs font-semibold rounded-full px-3 py-1 ${
                      liveMargin.status === "ok" ? "bg-emerald-100 text-emerald-800"
                        : liveMargin.status === "below_minimum" ? "bg-orange-100 text-orange-800"
                        : "bg-muted text-muted-foreground"}`}>
                      {liveMargin.status === "ok"
                        ? `מאושר — מעל ${AGENT_MIN_MARGIN_PERCENT}%`
                        : liveMargin.status === "below_minimum"
                          ? `מתחת למינימום ${AGENT_MIN_MARGIN_PERCENT}%`
                          : marginUnknownText(liveMargin.reason)}
                    </span>
                  </div>
                  {/* A cost that is not known is never shown as a zero. */}
                  {liveMargin.status === "unknown" ? (
                    <p className="text-xs text-muted-foreground">
                      לא ניתן לחשב רווחיות עבור ההזמנה הזו. ניתן להמשיך — השרת יבדוק
                      את ההזמנה בשמירה.
                    </p>
                  ) : (
                    <div className="grid grid-cols-3 gap-3 text-sm">
                      <div>
                        <p className="text-xs text-muted-foreground">רווח גולמי</p>
                        <p className="font-semibold">
                          {liveMargin.profit.toLocaleString("he-IL",
                            { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ₪
                        </p>
                      </div>
                      <div>
                        <p className="text-xs text-muted-foreground">שיעור רווחיות</p>
                        <p className="font-semibold">{liveMargin.marginPercent.toFixed(1)}%</p>
                      </div>
                      <div>
                        <p className="text-xs text-muted-foreground">הכנסה נטו</p>
                        <p className="font-semibold">
                          {liveMargin.netRevenue.toLocaleString("he-IL",
                            { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ₪
                        </p>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Under 40%: the approval request, in this form. The same RPC the
                  agent screen uses — not a second approval route. */}
              {needsException && (
                <div className="rounded-lg border-2 border-orange-400 bg-orange-50 p-4">
                  <p className="text-sm font-semibold mb-2">
                    ההזמנה מתחת ל־40% רווחיות — בקשת אישור מנהל
                  </p>
                  <p className="text-xs text-muted-foreground mb-3">
                    לא תיווצר הזמנה ולא ישתנה המלאי עד לאישור המנהל.
                  </p>
                  <Input value={exceptionReason} className="mb-3"
                    onChange={(e) => setExceptionReason(e.target.value)}
                    placeholder="סיבת החריגה (חובה)" />
                  <Button type="button" onClick={requestMarginException} disabled={saving}>
                      {saving ? "שומר בקשה..." : "שלח בקשת אישור + WhatsApp"}
                    </Button>
                    <p className="text-xs text-muted-foreground mt-2">
                      הבקשה נשמרת אצל המנהל, ואז נפתח WhatsApp עם הודעה מוכנה.
                      יש לבחור עומרי ובן או קבוצה משותפת וללחוץ ״שלח״.
                    </p>
                </div>
              )}
                </>
              )}
            </div>
          )}

          {/* Actions */}
          <div className="flex gap-2 pt-2 border-t">
            <Button variant="outline" onClick={() => onOpenChange(false)} className="flex-1" disabled={saving}>
              ביטול
            </Button>
            <Button onClick={handleSave} disabled={saving} className="flex-1">
              {saving ? "שומר..." : "צור הזמנה"}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}