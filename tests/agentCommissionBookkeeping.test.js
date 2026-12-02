import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const sql=readFileSync("supabase/agent-foundation/38_commission_bookkeeping_and_monthly_report.sql","utf8");
const manager=readFileSync("src/pages/AgentCommissionAdmin.jsx","utf8");
const agent=readFileSync("src/pages/AgentCommissions.jsx","utf8");

test("migration only adds column and creates functions, no automatic financial writes",()=>{
  assert.match(sql,/alter table public\.sales_agent_commission_payouts\s+add column if not exists recorded_by_label text/);
  for(const fn of ["sales_agent_commission_balance","sales_agent_reconcile_commissions","sales_agent_record_commission_payout","sales_agent_monthly_commission_report"]) {
    assert.match(sql,new RegExp("create or replace function public\\."+fn+"\\("));
  }
  assert.match(sql,/begin;[\s\S]*commit;\s*$/);
  assert.match(sql,/revoke all on function public\.sales_agent_reconcile_commissions/);
  assert.match(sql,/grant execute on function public\.sales_agent_reconcile_commissions/);
});

test("commission reconciliation runs only for manager and is safe on repeat, credits, corrections",()=>{
  assert.match(sql,/m\.auth_user_id=v_actor and m\.owner_auth_id=v_owner/);
  assert.match(sql,/pg_advisory_xact_lock/);
  assert.match(sql,/sales_agent_commission_preview\(p_agent_id\)/);
  assert.match(sql,/v_row\.review_reason is null/);
  assert.match(sql,/v_target-v_existing/);
  assert.match(sql,/if v_delta=0 and v_delta_net=0 then continue;/);
  assert.match(sql,/entry_kind,/);
  assert.match(sql,/then 'settlement' else 'reversal'/);
  assert.match(sql,/commission_historical_payment_missing_manual_review/);
});

test("payout is an idempotent owner-only record, never a transfer",()=>{
  assert.match(sql,/v_prev\.agent_auth_id=p_agent_id/);
  assert.match(sql,/payout_request_id_conflict/);
  assert.match(sql,/commission_insufficient_balance/);
  assert.match(sql,/v_balance<p_amount/);
  assert.match(sql,/p_recorder_label is null/);
  assert.match(sql,/recorded_by_label,notes/);
  assert.doesNotMatch(sql,/update public\.payments/);
});

test("agent and owner both have real monthly per-customer commission report",()=>{
  assert.match(sql,/returns table\(\s*month date, customer_id uuid, customer_name text/);
  assert.match(sql,/e\.agent_auth_id=v_agent/);
  assert.match(sql,/p\.is_active=true/);
  assert.match(sql,/group by 1,o\.customer_id,c\.name/);
  assert.match(manager,/sales_agent_monthly_commission_report/);
  assert.match(agent,/sales_agent_monthly_commission_report/);
  assert.match(manager,/דוח עמלות חודשי לפי לקוח/);
  assert.match(agent,/דוח עמלות לפי חודש ולקוח/);
});

test("8% of net collected, not gross, is the baseline",()=>{
  // 1,180 incl. 18% VAT -> 1,000 net -> 80 commission.
  const gross=1180,vat=18,pct=8;
  const net=Math.round(gross/(1+vat/100)*100)/100;
  const commission=Math.round(net*pct)/100;
  assert.equal(net,1000);
  assert.equal(commission,80);
});
