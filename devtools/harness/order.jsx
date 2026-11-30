/**
 * DEV HARNESS ONLY — the REAL OrderCreateModal, the modal /orders → "הזמנה
 * חדשה" opens, mounted in a real browser against in-memory fakes.
 *
 * The components are the real ones, Radix included, so this exercises exactly
 * what the owner clicks. Only base44, the packaging API and sonner are
 * replaced, which is what keeps it isolated: no session, no network, no
 * production row can be read or written, and no order is created anywhere but
 * in this page's memory.
 */
import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import OrderCreateModal from "@/components/orders/OrderCreateModal";
import { store, log } from "./fakePackagingApi";
import { created } from "./fakeBase44";
import { toasts } from "./fakeToast";
import "@/index.css";

const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

function Harness() {
  const [open, setOpen] = useState(false);
  const [, force] = useState(0);
  return (
    <div dir="rtl" style={{ fontFamily: "system-ui", padding: 20 }}>
      <h1 style={{ fontSize: 16 }}>/orders → הזמנה חדשה — סביבה מבודדת</h1>
      <button id="open-modal" onClick={() => setOpen(true)}>הזמנה חדשה</button>
      <button id="refresh" onClick={() => force(n => n + 1)}>רענן מצב</button>
      <pre id="state" style={{ fontSize: 11, background: "#f6f6f6", padding: 8 }}>
        {JSON.stringify({
          packagingStore: [...store.entries()],
          reads: log.length,
          ordersCreated: created.length,
          toasts: toasts.map(t => t.m),
        }, null, 1)}
      </pre>
      <OrderCreateModal
        open={open}
        onOpenChange={setOpen}
        onCreated={() => { setOpen(false); force(n => n + 1); }}
        getLastCustomerPrices={async () => ({})}
      />
    </div>
  );
}

createRoot(document.getElementById("root")).render(
  <QueryClientProvider client={qc}><Harness /></QueryClientProvider>
);
