-- CRM ROLES FOR THE TWO TEST ACCOUNTS. LOCAL TEST FIXTURE ONLY.
--
--   psql -v manager=<uuid> -v agent=<uuid> -f agent-provision.sql
--
-- THIS GOES THROUGH THE REAL RPCs, not INSERTs.
--
-- sales_agent_register_disabled, sales_agent_activate and
-- sales_agent_set_customer_assignment each check that auth.uid() is a seeded
-- manager and that the identity is not a manager, a staff member or a portal
-- account. Writing the rows directly would skip all of that and the local
-- environment would be testing a state the application can never produce. So
-- the session impersonates the manager the way PostgREST does — by setting the
-- JWT claim auth.uid() reads — and calls the functions.
--
-- Run AFTER all 27 staged migrations (16 defines the registry, 20 the
-- activation) and after seed.sql, which creates the customers being assigned.

BEGIN;

-- auth.uid() = the manager, for this transaction only.
SET LOCAL ROLE postgres;
SET LOCAL "request.jwt.claim.sub" = :'manager';

-- 1. Register the agent. Lands DISABLED by design: the registry cannot
--    activate, and it cannot invent an auth user either — setup.sh created
--    both identities in local GoTrue first.
SELECT auth_user_id, display_name, commission_pct, is_active
  FROM public.sales_agent_register_disabled(:'agent', 'סוכן בדיקות מקומי', 8);

-- 2. Activate, which is the separate manager decision stage 20 added.
SELECT public.sales_agent_activate(:'agent') AS activated;

-- 3. Assign two of the three seeded customers, leaving the third unassigned —
--    an agent that can see everything proves nothing about scoping.
SELECT public.sales_agent_set_customer_assignment(
         :'agent', '11111111-1111-4111-8111-000000000001', true) AS assigned_dekel;
SELECT public.sales_agent_set_customer_assignment(
         :'agent', '11111111-1111-4111-8111-000000000002', true) AS assigned_gali;

COMMIT;

-- What the two accounts now are.
SELECT 'manager is a manager' AS fact,
       count(*) = 1 AS ok
  FROM public.sales_agent_managers
 WHERE auth_user_id = :'manager' AND owner_auth_id = :'manager'
UNION ALL
SELECT 'agent is active', bool_and(is_active)
  FROM public.sales_agent_profiles WHERE auth_user_id = :'agent'
UNION ALL
SELECT 'agent is not a manager', count(*) = 0
  FROM public.sales_agent_managers WHERE auth_user_id = :'agent'
UNION ALL
SELECT 'customers assigned to the agent', count(*) = 2
  FROM public.sales_agent_customer_assignments WHERE agent_auth_id = :'agent'
UNION ALL
SELECT 'one customer deliberately unassigned', count(*) = 1
  FROM public.customers c
 WHERE c.user_id = :'manager'
   AND NOT EXISTS (SELECT 1 FROM public.sales_agent_customer_assignments a
                    WHERE a.customer_id = c.id);
