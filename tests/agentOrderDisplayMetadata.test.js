import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const sql=readFileSync("supabase/agent-foundation/36_agent_order_display_metadata.sql","utf8");
const view=readFileSync("src/pages/Orders.jsx","utf8");

test("agent order display metadata hides all costs and is scoped server-side",()=>{
  assert.match(sql,/returns table\(order_id uuid, agent_name text, exception_approved boolean, approved_by text\)/);
  assert.match(sql,/security definer/);
  assert.match(sql,/p\.is_active=true/);
  assert.match(sql,/o\.user_id=v_owner/);
  assert.match(sql,/ca\.agent_auth_id=v_actor and ca\.customer_id=o\.customer_id/);
  assert.match(sql,/not v_is_agent or exists/);
  assert.match(sql,/e\.created_order_id=o\.id and e\.status='approved'/);
  assert.doesNotMatch(sql,/v_order\.items|o\.items|buy_price|net_cost|margin_pct|profit_pct/);
});

test("both order lists display agent names and approved exception badges",()=>{
  assert.match(view,/queryKey: \["agent-order-display-metadata"\]/);
  assert.match(view,/supabase\.rpc\("sales_agent_order_display_metadata"\)/);
  assert.match(view,/order\.agent \|\| agentOrderMetadata\[order\.id\]\?\.agent_name \|\| "—"/);
  assert.match(view,/agentOrderMetadata\[order\.id\]\?\.exception_approved/);
  assert.match(view,/חריגה אושרה/);
  assert.match(view,/approved_by/);
  assert.match(view,/enabled: AGENT_FEATURES_ENABLED && \(crmRole === "agent" \|\| crmRole === "manager"\)/);
});