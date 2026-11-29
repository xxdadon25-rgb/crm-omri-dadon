-- STAGED ONLY. NOT APPLIED TO PRODUCTION.
--
-- AN EXCEPTION REQUEST CARRIES A COST SNAPSHOT.
--
-- 10_margin_exception_request stores
--     order_payload = {"items": …, "cost_snapshot": …}
-- and 22 does the same for a manual total. The snapshot is there for a good
-- reason: 11 refuses to turn an approved exception into an order if the costs
-- have moved since the manager looked at it. But the policy installed by
-- 01_schema reads
--     agent_auth_id = auth.uid() OR <the manager of this agent's owner>
-- so the AGENT can select its own request rows — including that snapshot, and
-- including margin_pct, which is the profitability figure 07 withholds.
--
-- Nothing has leaked yet: the table is empty, because the earlier attempt to
-- suppress the margin inside the shared function made 10 fail on margin_pct
-- NOT NULL. This closes the hole before the first request exists.
--
-- WHAT THIS CHANGES
--   * replaces that one policy with a MANAGER-ONLY policy. The manager keeps
--     exactly the access they have today: same expression, minus the agent arm.
--   * adds a sanitized reader for the agent's own requests, carrying what the
--     agent screen shows — status, reason, when, which customer, whether it
--     became an order — and neither the cost snapshot nor the margin.
--
-- Requires 01_schema. Independent of 02/10/11/22, which only write the rows.
begin;

-- ---------------------------------------------------------------------------
-- 1. The agent's direct read goes; the manager's stays, unchanged.
-- ---------------------------------------------------------------------------
drop policy if exists agent_exception_read on public.sales_agent_margin_exceptions;

create policy agent_exception_read_manager_only
on public.sales_agent_margin_exceptions
for select to authenticated
using (
  exists (
    select 1 from public.sales_agent_profiles p
    where p.auth_user_id = sales_agent_margin_exceptions.agent_auth_id
      and public.sales_agent_is_manager(p.owner_auth_id)
  )
);

-- ---------------------------------------------------------------------------
-- 2. The agent's own requests, without the cost snapshot or the margin.
--
-- created_order_id is included: the agent needs to know whether an approved
-- request already became an order, and it is an id, not a figure.
-- ---------------------------------------------------------------------------
create or replace function public.sales_agent_my_exception_requests()
returns table (
  id uuid, customer_id uuid, status text, reason text,
  requested_at timestamptz, decided_at timestamptz, created_order_id uuid
)
language plpgsql stable security definer
set search_path = ''
as $mine$
declare v_caller uuid := auth.uid();
begin
  if v_caller is null then raise exception 'not_authenticated'; end if;
  -- An inactive agent gets nothing, the same rule the other readers apply.
  if not exists (select 1 from public.sales_agent_profiles ap
                  where ap.auth_user_id = v_caller and ap.is_active = true)
  then raise exception 'agent_not_active'; end if;

  return query
  select e.id, e.customer_id, e.status, e.reason,
         e.requested_at, e.decided_at, e.created_order_id
  from public.sales_agent_margin_exceptions e
  where e.agent_auth_id = v_caller
  order by e.requested_at desc
  limit 50;
end
$mine$;

revoke all on function public.sales_agent_my_exception_requests()
  from public, anon, authenticated;
grant execute on function public.sales_agent_my_exception_requests() to authenticated;

commit;

-- ROLLBACK
--
-- drop function if exists public.sales_agent_my_exception_requests();
-- drop policy if exists agent_exception_read_manager_only
--   on public.sales_agent_margin_exceptions;
-- and recreate agent_exception_read as 01_schema defines it, which restores
-- the agent's read of the cost snapshot.
