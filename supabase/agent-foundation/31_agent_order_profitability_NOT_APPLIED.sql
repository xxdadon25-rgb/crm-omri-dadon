-- STAGED ONLY. NOT APPLIED TO PRODUCTION.
--
-- THE AGENT'S OWN ORDER, COSTED — AND NOTHING ELSE.
--
-- WHAT IS BROKEN TODAY. The profitability popup is the one place the CRM shows
-- a document's cost, profit and margin, and it refuses every agent outright,
-- even with the access code. The owner has since approved an agent seeing the
-- profitability of ITS OWN customers' orders. It cannot be done by lifting the
-- refusal alone, for two independent reasons:
--
--   1. 28_agent_cost_shield removed the agent's direct read of `orders`, and
--      `sales_agent_order_history` STRIPS buy_price, buy_level, cost and the
--      packaging purchase level out of every line. So an agent's copy of its
--      own order carries no cost at all.
--   2. `sales_agent_catalog` returns a product's buy_price but neither its
--      purchase LEVEL nor its packaging, and the margin arithmetic needs both:
--      a price quoted per carton charged once per unit sold is exactly how
--      order #1197 turned ₪86 of profit into a ₪34,814 loss.
--
-- WHAT THIS ADDS. One reader that returns the lines of ONE order, with the
-- cost fields the existing calculation needs put back, and only when the
-- server itself agrees the order is the agent's to see:
--
--   * an ACTIVE agent profile, as every other reader requires;
--   * the order belongs to that agent's business owner;
--   * the order's customer is ASSIGNED to this agent.
--
-- The scope is therefore decided here, in the database, from the assignment
-- table — not by a filter in the browser over a wider list. An agent that
-- passes another customer's order id gets `order_not_in_agent_scope`, whatever
-- the UI believes.
--
-- WHY LINES AND NOT A FIGURE. The profitability arithmetic lives in
-- src/lib/documentProfit.js and src/lib/cartProfit.js: packaging
-- normalisation, the pending/review distinction, and a table of individually
-- owner-verified historical price bases. Re-implementing that in SQL would be
-- a second copy of the owner's accounting, free to drift from the first. So the
-- server decides WHO may see WHICH order, and the one existing calculation
-- does the maths — the same figures the owner sees for the same order.
--
-- WHAT IS STILL WITHHELD. Another customer's order, an unassigned customer's
-- anything, the catalogue at large, and every other document type. This reader
-- answers for one order id at a time and returns its lines only.
--
-- THE ACCESS CODE IS CHECKED HERE TOO — AGAINST THE PRIVATE STORE.
--
-- The CRM gates every profitability popup behind the owner's code, but that
-- gate is a comparison in the browser: it decides which dialog to show, and
-- nothing stops a caller invoking this function directly. For the owner that
-- changed nothing — the owner reads its own rows anyway — but for an agent the
-- code would have been the only thing standing between it and a cost figure,
-- and it would not have been standing anywhere the agent could not step over.
--
-- It is NOT checked against business_settings.profitability_access_code.
-- That column is readable by anon — public_read_business_settings is
-- `using (true)` for role public, and anon holds the SELECT grant — so a
-- caller can read the expected answer before offering it. 32 moves the code
-- into a private store as a bcrypt hash and empties that column; this function
-- asks that store, which is rate limited and can only say yes or no.
--
-- A REFUSAL IS A RETURN VALUE, NOT AN EXCEPTION.
--
-- `raise exception` aborts the transaction, and PostgREST wraps a request in
-- one — so raising after the verifier recorded a wrong answer would roll that
-- record back and the lockout counter would never move. Ten thousand guesses
-- would each cost nothing. So this function answers
--     {"ok": false, "reason": "..."}
-- and the caller treats anything that is not ok as a refusal and shows no
-- figures. Only a caller with no session, or one already locked out, raises —
-- and neither of those has a record to lose.
--
-- Requires 01_schema (profiles, assignments), orders, and
-- 32_profitability_credential_store — APPLY 32 FIRST. Without it
-- verify_profitability_access_code does not exist and this function refuses
-- every request, which is the safe direction.
begin;

-- The single-argument form from the first draft never reached production.
-- Dropped so the access code cannot be skipped by calling the old signature.
drop function if exists public.sales_agent_order_items_with_cost(uuid);

create or replace function public.sales_agent_order_items_with_cost(
  p_order_id uuid,
  p_access_code text
)
returns jsonb
-- VOLATILE, not stable: the code check records a failed attempt, which is a
-- write. A stable function may not write, and would be free to be cached.
language plpgsql volatile security definer
set search_path = ''
as $items$
declare
  v_caller uuid := auth.uid();
  v_owner uuid;
  v_order public.orders%rowtype;
begin
  if v_caller is null then raise exception 'not_authenticated'; end if;
  if p_order_id is null then
    return jsonb_build_object('ok', false, 'reason', 'invalid_order');
  end if;

  select ap.owner_auth_id into v_owner
  from public.sales_agent_profiles ap
  where ap.auth_user_id = v_caller and ap.is_active = true;
  if v_owner is null then raise exception 'agent_not_active'; end if;

  select * into v_order
  from public.orders o
  where o.id = p_order_id and o.user_id = v_owner;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'order_not_in_agent_scope');
  end if;

  -- THE ASSIGNMENT IS THE PERMISSION. Not the order's `agent` text column:
  -- that is a label, it is blank on everything raised before the agent
  -- existed, and the owner's approval is about the agent's CUSTOMERS, not
  -- about who happened to type the order.
  if not exists (
    select 1 from public.sales_agent_customer_assignments ca
    where ca.agent_auth_id = v_caller
      and ca.customer_id = v_order.customer_id
  ) then
    return jsonb_build_object('ok', false, 'reason', 'order_not_in_agent_scope');
  end if;

  -- THE CODE, answered by the private store. It resolves this caller's
  -- business from the same active agent profile checked above, RECORDS the
  -- failure if there is one, and refuses to answer at all after ten in
  -- fifteen minutes (which is the one case that raises, before any write).
  -- One reason for a missing code and for a wrong one: a caller learns only
  -- that it was refused.
  if not public.verify_profitability_access_code(p_access_code) then
    return jsonb_build_object('ok', false,
                              'reason', 'profitability_code_invalid');
  end if;

  -- The lines as stored, cost included. This is the agent's own customer's
  -- order, which is precisely what the owner approved it seeing.
  return jsonb_build_object('ok', true,
                            'items', coalesce(v_order.items, '[]'::jsonb));
end
$items$;

revoke all on function public.sales_agent_order_items_with_cost(uuid, text)
  from public, anon, authenticated;
grant execute on function public.sales_agent_order_items_with_cost(uuid, text)
  to authenticated;

comment on function public.sales_agent_order_items_with_cost(uuid, text) is
  'An {ok, items} envelope: one order''s lines WITH cost, for the agent the '
  'order''s customer is '
  'assigned to. Scope is checked here, not in the browser. Used by the '
  'profitability popup so the agent sees the same figures the owner does for '
  'the same order; every other document type and customer stays withheld. '
  'The owner''s profitability access code is verified here, not only in the '
  'browser.';

commit;

-- ROLLBACK
--
-- drop function if exists public.sales_agent_order_items_with_cost(uuid, text);
--
-- The popup then shows an agent nothing again, which is the behaviour before
-- the owner's approval. No other function or policy depends on this one.
