import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { invoicePosition, CREDIT_STATE } from "../src/lib/invoiceBalance.js";
const source=readFileSync("src/components/ledger/LedgerInvoicesTab.jsx","utf8");

function state(total,credit,paid){
  const invoice={id:"a",total,paid_amount:paid};
  const notes=credit?[{invoice_id:"a",total:-credit,finbot_status:"confirmed"}]:[];
  const p=invoicePosition(invoice,notes);
  const label=p.paidAg>0?(p.outstandingAg<=0?"שולם":"שולם חלקית")
    :(p.netReceivableAg>0?"ממתין לתשלום":null);
  return {credit:p.state,payment:label,outstanding:p.outstandingAg};
}

test("partially credited, unpaid invoice remains pending rather than paid",()=>{
  assert.deepEqual(state(1438,147.50,0),
    {credit:CREDIT_STATE.PARTIAL,payment:"ממתין לתשלום",outstanding:129050});
});
test("partially credited invoice after complete net payment shows paid",()=>{
  assert.deepEqual(state(1438,147.50,1290.50),
    {credit:CREDIT_STATE.PARTIAL,payment:"שולם",outstanding:0});
});
test("partially credited invoice with partial actual payment shows partially paid",()=>{
  assert.deepEqual(state(1354,480.85,300),
    {credit:CREDIT_STATE.PARTIAL,payment:"שולם חלקית",outstanding:57315});
});
test("full credit without actual collection does not falsely show paid",()=>{
  assert.deepEqual(state(100,100,0),
    {credit:CREDIT_STATE.FULL,payment:null,outstanding:0});
});
test("UI renders separate credit and payment status badges",()=>{
  assert.match(source,/const creditLabel = pos\.state/);
  assert.match(source,/const paymentLabel = pos\.paidAg > 0/);
  assert.match(source,/pos\.outstandingAg <= 0 \? "שולם" : "שולם חלקית"/);
  assert.match(source,/<Badge className=\{getPaymentStatusColor\(paymentLabel\)\}>\{paymentLabel\}<\/Badge>/);
});
