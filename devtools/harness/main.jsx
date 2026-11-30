/**
 * DEV HARNESS ONLY — the real packaging flow, in a real browser.
 *
 * WHY THIS EXISTS
 *   jsdom cannot run Radix, so the dialog itself — focus, portals, the actual
 *   buttons — was never exercised. This mounts the REAL
 *   PackagingClarifyDialog and the REAL ProfitPanel, with the real
 *   packagingMath behind them, and an in-memory store in place of Supabase.
 *
 *   Nothing here touches production: there is no network call, no session, and
 *   the pending migration is irrelevant because no column is read.
 *
 * It is not part of the application. It has its own Vite config
 * (vite.harness.config.js) and its own entry, so it is never routed, never
 * imported by src/, and never built.
 */
import React, { useState, useCallback } from "react";
import { createRoot } from "react-dom/client";
import PackagingClarifyDialog from "@/components/sales/PackagingClarifyDialog";
import ProfitPanel from "@/components/sales/ProfitPanel";
import ProfitabilityBadge from "@/components/sales/ProfitabilityBadge";
import { clarificationFor } from "@/lib/packagingMath";
import { resolveCostBasis, store, log } from "./fakePackagingApi";
import { toasts } from "./fakeToast";
import "@/index.css";

// An ISOLATED test product. Not a real one, not from the catalogue.
const TEST = {
  id: "TEST-PRODUCT-0001",
  name: "מוצר בדיקה — כוסות",
  sell_price: 60,          // a carton price
  buy_price: 2,            // per unit, as the owner will confirm
  packPrice: 15,           // what a pack sells for
};
// An EXISTING-style product with no cost at all: must stay usable, margin pending.
const LEGACY = {
  id: "TEST-PRODUCT-LEGACY",
  name: "מוצר קיים — ללא מחיר קנייה",
  sell_price: 40,
  buy_price: null,
};

function Harness() {
  const [cart, setCart] = useState([]);
  const [clarify, setClarify] = useState(null);
  const [orders, setOrders] = useState([]);
  const [tick, setTick] = useState(0);

  const add = useCallback(async (product, unitPrice) => {
    setCart((prev) => prev.some(i => i.product_id === product.id) ? prev : [...prev, {
      product_id: product.id, name: product.name, quantity: 1,
      unit_price: unitPrice, total: unitPrice,
      buy_price: product.buy_price, discount: 0,
      packaging: null, sale_level: null, buy_level: null,
    }]);

    const { ok, packaging, buyLevel } = await resolveCostBasis(product.id);
    if (!ok) return;
    setCart(prev => prev.map(i => i.product_id === product.id
      ? { ...i, packaging: packaging ?? null, buy_level: buyLevel ?? null } : i));

    const need = clarificationFor({
      unitPrice, buyPrice: product.buy_price, packaging, saleLevel: null, buyLevel,
    });
    if (!need.ask) return;
    setClarify({
      productId: product.id, productName: product.name,
      packaging: packaging ?? {}, kind: need.kind,
      level: need.kind === "packaging" ? need.level : null,
      buyLevel: buyLevel ?? null, missing: need.missing,
    });
  }, []);

  const createOrder = () => {
    setOrders(o => [...o, JSON.parse(JSON.stringify(cart))]);
    setCart([]);
    setTick(t => t + 1);
  };

  const row = (label, value) => (
    <div style={{ display: "flex", gap: 8, fontSize: 12 }}>
      <span style={{ color: "#6b7280", minWidth: 190 }}>{label}</span>
      <span data-testid={label} style={{ fontWeight: 600 }}>{value}</span>
    </div>
  );

  return (
    <div dir="rtl" style={{ fontFamily: "system-ui", padding: 20, maxWidth: 760, margin: "0 auto" }}>
      <h1 style={{ fontSize: 18 }}>בדיקת אריזות ורווחיות — סביבה מבודדת</h1>
      <p style={{ fontSize: 12, color: "#6b7280" }}>
        אין חיבור ל-Supabase ואין נתוני אמת. המאגר הוא בזיכרון בלבד.
      </p>

      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", margin: "12px 0" }}>
        <button id="add-carton" onClick={() => add(TEST, TEST.sell_price)}>
          הוסף לסל במחיר קרטון (₪60)
        </button>
        <button id="add-pack" onClick={() => add(TEST, TEST.packPrice)}>
          הוסף לסל במחיר מארז (₪15)
        </button>
        <button id="add-legacy" onClick={() => add(LEGACY, LEGACY.sell_price)}>
          הוסף מוצר קיים ללא מחיר קנייה
        </button>
        <button id="create-order" onClick={createOrder} disabled={cart.length === 0}>
          צור הזמנה
        </button>
      </div>

      <div id="state" style={{ border: "1px solid #e5e7eb", borderRadius: 8, padding: 12, marginBottom: 12 }}>
        {row("מוצרים בסל", String(cart.length))}
        {row("הזמנות שנוצרו", String(orders.length))}
        {row("מאגר האריזות", JSON.stringify([...store.entries()]))}
        {row("קריאות למאגר", String(log.length))}
        {row("הודעות", JSON.stringify(toasts.map(t => t.m)))}
      </div>

      {cart.length > 0 && (
        <div id="cart" style={{ border: "1px solid #e5e7eb", borderRadius: 8 }}>
          {cart.map(i => (
            <div key={i.product_id} style={{ display: "flex", justifyContent: "space-between",
              alignItems: "center", padding: 10, borderBottom: "1px solid #f3f4f6" }}>
              <span style={{ fontSize: 13 }}>
                {i.name} · ₪{i.unit_price} ·{" "}
                <span data-testid={`level-${i.product_id}`}>{i.sale_level || "ללא רמה"}</span>
              </span>
              <ProfitabilityBadge item={i} />
            </div>
          ))}
          <ProfitPanel items={cart} />
        </div>
      )}

      {orders.map((o, n) => (
        <div key={n} style={{ marginTop: 12, border: "1px dashed #d1d5db", borderRadius: 8, padding: 10 }}>
          <strong style={{ fontSize: 13 }}>הזמנה {n + 1}</strong>
          <pre data-testid={`order-${n + 1}`} style={{ fontSize: 11, whiteSpace: "pre-wrap", margin: "6px 0 0" }}>
            {JSON.stringify(o.map(l => ({ sale_level: l.sale_level, buy_level: l.buy_level,
              unit_price: l.unit_price, packaging: l.packaging })), null, 1)}
          </pre>
          <ProfitPanel items={o} />
        </div>
      ))}

      <PackagingClarifyDialog
        open={!!clarify}
        onOpenChange={(v) => { if (!v) setClarify(null); }}
        request={clarify}
        onResolved={(res) => {
          if (!res) return;
          setCart(prev => prev.map(i => i.product_id === res.productId
            ? { ...i, sale_level: res.saleLevel, buy_level: res.buyLevel, packaging: res.packaging }
            : i));
        }}
      />
      <span id="tick" style={{ display: "none" }}>{tick}</span>
    </div>
  );
}

createRoot(document.getElementById("root")).render(<Harness />);
