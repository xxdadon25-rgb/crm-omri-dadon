import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { approvedExceptionWhatsAppShareUrl } from "../src/lib/agentExceptionWhatsApp.js";

test("free WhatsApp share link includes only request metadata and manager link", () => {
  const url=approvedExceptionWhatsAppShareUrl({
    agentName:"שי רוזנברג",
    customerName:"שי בדיקה",
    marginPercent:37.2705,
    reason:"לקוח חשוב",
    requestId:"f50c59b2-7141-49b8-a499-4e4ffa42c03b",
  });
  assert.ok(url.startsWith("https://wa.me/?text="));
  const text=decodeURIComponent(url.split("?text=")[1]);
  assert.match(text,/שי רוזנברג/);
  assert.match(text,/שי בדיקה/);
  assert.match(text,/37\.27%/);
  assert.match(text,/לקוח חשוב/);
  assert.match(text,/https:\/\/adstock.co.il\/agent-exceptions/);
  assert.doesNotMatch(text,/buy_price|cost_snapshot|api_secret/);
});

test("request persists first, then opens WhatsApp; failed request closes tab", () => {
  const src=readFileSync("src/components/orders/OrderCreateModal.jsx","utf8");
  const start=src.indexOf("  const requestMarginException = async () => {");
  const end=src.indexOf("  const handleSave = async () => {", start);
  const fn=src.slice(start,end);
  const rpc=fn.indexOf('supabase.rpc("sales_agent_request_margin_exception"');
  const reject=fn.indexOf("if (error) throw error;");
  const share=fn.indexOf("shareTab.location.replace(shareUrl)");
  assert.ok(rpc > 0 && reject > rpc && share > reject);
  assert.match(fn,/window\.open\("about:blank", "_blank"\)/);
  assert.match(fn,/if \(shareTab && !shareTab.closed\) shareTab.close\(\)/);
  assert.match(fn,/exceptionRequestId\.current = null/);
  assert.match(fn,/label: whatsappOpened \? "פתח שוב WhatsApp" : "פתח WhatsApp"/);
  assert.match(src,/שלח בקשת אישור \+ WhatsApp/);
});
