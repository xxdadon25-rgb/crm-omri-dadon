import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const sql=readFileSync("supabase/agent-foundation/39_safe_manager_customer_delete_preserve_exception_audit.sql","utf8");
const ui=readFileSync("src/pages/Customers.jsx","utf8");

test("safe deletion belongs only to authenticated owner and never deletes financial records",()=>{
  assert.match(sql,/c\.user_id=v_actor FOR UPDATE/);
  for(const table of ["orders","invoices","payments","quotes","credit_notes","portal_orders","crm_tasks","repair_tickets"]) {
    assert.match(sql,new RegExp("EXISTS\\(SELECT 1 FROM public\\."+table+" WHERE customer_id=p_customer_id\\)"));
  }
  assert.doesNotMatch(sql,/DELETE FROM public\.(orders|invoices|payments|quotes|credit_notes|portal_orders)/i);
  assert.match(sql,/customer_has_business_history/);
  assert.match(sql,/customer_has_active_exception/);
});

test("historic agent approvals remain intact when customer removed",()=>{
  assert.match(sql,/ALTER COLUMN customer_id DROP NOT NULL/);
  assert.match(sql,/UPDATE public\.sales_agent_margin_exceptions/);
  assert.match(sql,/SET customer_id=NULL/);
  assert.match(sql,/deleted_customer_audit/);
  assert.match(sql,/customer_name',v_name/);
  assert.doesNotMatch(sql,/DELETE FROM public\.sales_agent_margin_exceptions/i);
});

test("individual and bulk deletion only report actual successful deletions",()=>{
  assert.match(ui,/supabase\.rpc\("manager_delete_customer_safely"/);
  assert.match(ui,/data !== true/);
  assert.match(ui,/await deleteCustomerSafely\(idToDelete\)/);
  assert.match(ui,/await deleteCustomerSafely\(id\)/);
  assert.match(ui,/deletedIds\.push\(id\)/);
  assert.match(ui,/failed\.push\(/);
  assert.doesNotMatch(ui,/Promise\.allSettled\(ids\.map\(id => base44\.entities\.Customer\.delete/);
  assert.match(ui,/customerDeleteError/);
});
