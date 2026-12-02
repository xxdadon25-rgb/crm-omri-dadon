import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const migration = readFileSync(
  "supabase/agent-foundation/34_approved_exception_creates_order.sql", "utf8");
const view = readFileSync("src/pages/AgentExceptions.jsx", "utf8");

test("manager approval atomically creates one pending, unsupplied order", () => {
  assert.match(migration, /select \* into v_req from public\.sales_agent_margin_exceptions[\s\S]*for update;/);
  assert.match(migration, /if not found or v_req\.status <> 'pending' then return false;/);
  assert.match(migration, /if p_decision = 'rejected' then[\s\S]*return true;/);
  assert.match(migration, /insert into public\.orders/);
  assert.match(migration, /'ממתין לאישור',false,false,false,v_profile\.display_name/);
  assert.match(migration, /insert into public\.sales_agent_order_attributions/);
  assert.match(migration, /insert into public\.sales_agent_delivery_alerts/);
  assert.match(migration, /created_order_id=v_order_id,created_order_at=transaction_timestamp\(\)/);
  assert.match(migration, /begin;[\s\S]*create or replace function[\s\S]*commit;/);
});

test("manager must belong to agent's business; current assignment and catalogue prices are checked", () => {
  assert.match(migration, /m\.auth_user_id = v_manager/);
  assert.match(migration, /m\.owner_auth_id = v_profile\.owner_auth_id/);
  assert.match(migration, /a\.agent_auth_id = v_req\.agent_auth_id/);
  assert.match(migration, /v_snapshot->>'product_id' is distinct from v_product\.id::text/);
  assert.match(migration, /v_snapshot->>'buy_price'\)::numeric is distinct from v_product\.buy_price/);
  assert.match(migration, /exception_cost_changed_request_again/);
  assert.match(migration, /round\(v_margin,4\) <> round\(v_req\.margin_pct,4\)/);
  assert.match(migration, /v_line_sales <> round\(v_total\*100\)::bigint/);
  assert.match(migration, /agent_product_blocked/);
});

test("UI correctly reports order creation and refreshes order cache", () => {
  assert.match(view, /החריגה אושרה וההזמנה נוצרה/);
  assert.match(view, /queryKey: \["orders"\]/);
  assert.match(view, /אין הפחתת מלאי עד סימון אספקה/);
});
