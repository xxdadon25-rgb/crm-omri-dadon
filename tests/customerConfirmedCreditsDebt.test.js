import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { customerPosition, invoicePosition } from "../src/lib/invoiceBalance.js";

const customerId = "0f7bccfb-c7c5-4e1d-837b-c80bdf3bd0a7";
const invoices = [
  { id:"1069", customer_id:customerId, total:1020.70, paid_amount:1020.70, payment_status:"שולם" },
  { id:"1101", customer_id:customerId, total:712.484, paid_amount:712.484, payment_status:"שולם" },
  { id:"1119", customer_id:customerId, total:374, paid_amount:374, payment_status:"שולם" },
  { id:"1160", customer_id:customerId, total:1354, paid_amount:0, payment_status:"ממתין לתשלום" },
  { id:"1204", customer_id:customerId, total:1438, paid_amount:0, payment_status:"ממתין לתשלום" },
];
const credits = [
  { invoice_id:"1160", total:-480.85, finbot_status:"confirmed" },
  { invoice_id:"1204", total:-147.50, finbot_status:"confirmed" },
];
test("Hovav Hermon: confirmed credit notes must reduce outstanding", () => {
  assert.equal(invoicePosition(invoices[3], credits).outstandingAg, 87315);
  assert.equal(invoicePosition(invoices[4], credits).outstandingAg, 129050);
  assert.equal(customerPosition(invoices, credits).debtAg, 216365);
});
test("pending or failed credits must NOT reduce debt",()=>{
  const uncertain=credits.map(c=>({...c,finbot_status:"pending"}));
  assert.equal(customerPosition(invoices, uncertain).debtAg,279200);
});
test("both dashboard and detail use shared credit-aware invoice balance",()=>{
  const debt=readFileSync("src/pages/DebtSummary.jsx","utf8");
  const ledger=readFileSync("src/pages/CustomerLedger.jsx","utf8");
  assert.match(debt,/const position = invoicePosition\(inv, creditNotes\)/);
  assert.match(debt,/const remaining = position.outstandingAg \/ 100/);
  assert.match(debt,/loadingCreditNotes \|\| creditNotesError \|\| syncedRef.current/);
  assert.match(ledger,/const balances = customerPosition\(/);
  assert.match(ledger,/const totalOutstanding = balances.debt;/);
  assert.match(ledger,/creditNotesError/);
  assert.doesNotMatch(ledger,/\.filter\(i => i.payment_status !== "שולם"\)/);
});
