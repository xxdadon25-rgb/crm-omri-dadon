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
-- THE ACCESS CODE IS CHECKED HERE TOO.
--
-- The CRM gates every profitability popup behind the owner's code, but that
-- gate is a comparison in the browser: it decides which dialog to show, and
-- nothing stops a caller invoking this function directly. For the owner that
-- changed nothing — the owner reads its own rows anyway — but for an agent the
-- code would have been the only thing standing between it and a cost figure,
-- and it would not have been standing anywhere the agent could not step over.
--
-- So the code is re-checked against the OWNER'S OWN business_settings row,
-- with the same `|| '1234'` fallback the screens use when it has never been
-- set, so the owner's workflow and the code they already use are unchanged.
-- A wrong code raises one indistinguishable error and returns nothing.
--
-- NOT A BRUTE-FORCE DEFENCE. The code is short and this function can be
-- called in a loop; what it is, is the same gate the owner intended, applied
-- where it cannot be walked past. Throttling attempts needs somewhere to
-- record them, which is a schema change and is deliberately not in here.
--
-- Requires 01_schema (profiles, assignments), orders and business_settings.
begin;

-- The single-argument form from the first draft never reached production.
-- Dropped so the access code cannot be skipped by calling the old signature.
drop function if exists public.sales_agent_order_items_with_cost(uuid);

create or replace function public.sales_agent_order_items_with_cost(
  p_order_id uuid,
  p_access_code text
)
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $items$
declare
  v_caller uuid := auth.uid();
  v_owner uuid;
  v_order public.orders%rowtype;
  v_expected_code text;
begin
  if v_caller is null then raise exception 'not_authenticated'; end if;
  if p_order_id is null then raise exception 'invalid_order'; end if;

  select ap.owner_auth_id into v_owner
  from public.sales_agent_profiles ap
  where ap.auth_user_id = v_caller and ap.is_active = true;
  if v_owner is null then raise exception 'agent_not_active'; end if;

  select * into v_order
  from public.orders o
  where o.id = p_order_id and o.user_id = v_owner;
  if not found then raise exception 'order_not_in_agent_scope'; end if;

  -- THE ASSIGNMENT IS THE PERMISSION. Not the order's `agent` text column:
  -- that is a label, it is blank on everything raised before the agent
  -- existed, and the owner's approval is about the agent's CUSTOMERS, not
  -- about who happened to type the order.
  if not exists (
    select 1 from public.sales_agent_customer_assignments ca
    where ca.agent_auth_id = v_caller
      and ca.customer_id = v_order.customer_id
  ) then raise exception 'order_not_in_agent_scope'; end if;

  -- THE OWNER'S CODE, from the owner's own settings row. `coalesce` on a
  -- blank or absent value matches what the screens do, so a business that has
  -- never set one keeps working exactly as it does today.
  select coalesce(nullif(btrim(bs.profitability_access_code), ''), '1234')
    into v_expected_code
  from public.business_settings bs
  where bs.user_id = v_owner
  limit 1;
  v_expected_code := coalesce(v_expected_code, '1234');

  -- One error for a missing code and for a wrong one: a caller learns only
  -- that it was refused.
  if p_access_code is null
     or btrim(p_access_code) <> v_expected_code
  then raise exception 'profitability_code_invalid'; end if;

  -- The lines as stored, cost included. This is the agent's own customer's
  -- order, which is precisely what the owner approved it seeing.
  return coalesce(v_order.items, '[]'::jsonb);
end
$items$;

revoke all on function public.sales_agent_order_items_with_cost(uuid, text)
  from public, anon, authenticated;
grant execute on function public.sales_agent_order_items_with_cost(uuid, text)
  to authenticated;

comment on function public.sales_agent_order_items_with_cost(uuid, text) is
  'One order''s lines WITH cost, for the agent the order''s customer is '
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
