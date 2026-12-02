import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const sql = readFileSync("supabase/agent-foundation/37_allow_deleting_approved_agent_order_with_audit.sql", "utf8");

test("an approved exception may be detached only inside the owner's safe delete transaction", () => {
  assert.match(sql,/begin;\s*create or replace function/);
  assert.match(sql,/where o\.id=p_order_id and o\.user_id=v_actor for update/);
  assert.match(sql,/where e\.created_order_id=v_order\.id for update/);
  assert.match(sql,/v_exception\.status <> 'approved'/);
  assert.match(sql,/a\.agent_auth_id=v_exception\.agent_auth_id/);
  assert.match(sql,/update public\.sales_agent_margin_exceptions/);
  assert.match(sql,/deleted_order_audit/);
  assert.match(sql,/created_order_id=null,\s*created_order_at=null/);
  assert.match(sql,/delete from public\.sales_agent_order_attributions/);
  assert.match(sql,/delete from public\.orders/);
  assert.match(sql,/commit;\s*$/);
});

test("deleting an agent order still blocks all real business effects", () => {
  for (const fragment of [
    "v_order.fulfilled is distinct from false",
    "v_order.inventory_deducted is distinct from false",
    "v_order.inventory_processed is distinct from false",
    "v_order.invoiced_at is not null",
    "public.order_inventory_effects",
    "public.invoices",
    "public.credit_notes",
    "public.sales_agent_commission_entries",
    "public.portal_orders",
    "public.quotes",
  ]) assert.ok(sql.includes(fragment), fragment);
});

test("migration never deletes a customer order or invoice on application",()=>{
  assert.match(sql,/create or replace function public\.manager_delete_unsupplied_agent_order/);
  assert.match(sql,/order_payload = e\.order_payload \|\| jsonb_build_object/);
  assert.match(sql,/created_order_id=null/);
});