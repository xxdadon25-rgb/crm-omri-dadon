import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";

const file=readFileSync(new URL("../src/pages/AgentDashboard.jsx",import.meta.url),"utf8");

test("agent dashboard counts the entire delivery queue, including null fulfilled states",()=>{
  // The direct read of public.orders was removed: orders.items carries
  // buy_price and a JSON column cannot be masked by a policy, so the agent
  // reads orders only through sales_agent_* readers. The invariant this test
  // protects is unchanged — the delivery figure is still produced AT THE
  // DATABASE over every permitted row, never by filtering a page client-side.
  assert.match(file,/supabase\.rpc\("sales_agent_open_delivery_count"\)/);
  assert.match(file,/pendingDeliveries:Number\(pendingDeliveries\.data\?\?0\)/);
  // The exceptions listing may remain limited; only the delivery count must be unbounded.
  assert.doesNotMatch(file,/orders\.data.*\.filter\(/);
});

test("dashboard remains restricted to authenticated active agent workspace",()=>{
  assert.match(file,/AGENT_FEATURES_ENABLED && crmRole==="agent"/);
  assert.match(file,/enabled:allowed/);
  assert.match(file,/if\(!allowed\)return/);
});
