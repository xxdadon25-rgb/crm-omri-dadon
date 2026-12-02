import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const sql=readFileSync("supabase/agent-foundation/35_fix_exception_uuid_and_agent_order_delete.sql","utf8");
const ui=readFileSync("src/pages/Orders.jsx","utf8");

test("correct UUID regex matches five-section product IDs in agent exception approval",()=>{
  const fixed="^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$";
  assert.ok(sql.includes(fixed));
  assert.match(sql,/coalesce\(v_line->>'product_id',''\) !~/);
  assert.ok(!sql.includes("coalesce(v_line->>'product_id','') !~\n         '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'"));
  assert.match(sql,/update public\.sales_agent_margin_exceptions[\s\S]*created_order_id=v_order_id/);
});

test("agent order deletion is owner-only and refuses orders with business effects",()=>{
  assert.match(sql,/o\.id=p_order_id and o\.user_id=v_actor for update/);
  assert.match(sql,/not_an_agent_order/);
  for(const table of ["order_inventory_effects","invoices","credit_notes","sales_agent_commission_entries","sales_agent_margin_exceptions","portal_orders","quotes"]){
    assert.ok(sql.includes("public."+table),table+" reference guard missing");
  }
  assert.match(sql,/inventory_processed is distinct from false/);
  assert.match(sql,/invoiced_at is not null/);
  const attr=sql.indexOf("delete from public.sales_agent_order_attributions");
  const orders=sql.indexOf("delete from public.orders where id=");
  assert.ok(attr>0 && orders>attr);
  assert.match(sql,/begin;[\s\S]*create or replace function public\.manager_delete_unsupplied_agent_order[\s\S]*commit;/);
});

test("single and bulk delete use the same safe fallback and do not falsely report success",()=>{
  assert.match(ui,/sales_agent_order_attributions_order_id_fkey/);
  assert.match(ui,/supabase\.rpc\("manager_delete_unsupplied_agent_order"/);
  assert.match(ui,/await deleteOrderSafely\(idToDelete\)/);
  assert.match(ui,/Promise\.allSettled\(ids\.map\(id => deleteOrderSafely\(id\)\)\)/);
  assert.match(ui,/failed\.forEach\(id => deletedOrderIds\.delete\(id\)\)/);
  assert.match(ui,/if \(failed\.length > 0\) toast\.error/);
});
