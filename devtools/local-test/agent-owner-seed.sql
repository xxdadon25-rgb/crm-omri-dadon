-- THE OWNER-MANAGER IDENTITY. LOCAL TEST FIXTURE ONLY.
--
-- Staged migration 26_manager_only_sequence_wrappers opens with a gate that
-- raises `owner_manager_identity_not_seeded` unless
--
--   * at least one public.business_settings row exists, and
--   * EVERY settings owner has a sales_agent_managers row whose
--     auth_user_id and owner_auth_id both equal that owner's user_id
--
-- That is not a defect to work around: 26 takes the legacy number counters
-- away from anon and hands them to managers only, so an unseeded owner would
-- lose the ability to create a quote. The gate is the migration refusing to
-- lock the owner out of their own CRM.
--
-- STAGE MATTERS. This runs AFTER 01_schema (which creates
-- sales_agent_managers) and BEFORE 26. Earlier and the table does not exist;
-- later and 26 has already refused.
--
-- CI seeds the same two rows from tests/agent-db/10_integration.sql:4 with its
-- own synthetic uuid. This file takes the manager's id as a parameter so the
-- browser environment can seed the REAL local auth user that setup.sh created:
--
--   psql -v manager=<uuid> -f agent-owner-seed.sql
--
-- Everything here is fictional and local.

BEGIN;

-- The auth user, if this is running against a bare database rather than a live
-- local GoTrue that already holds it.
INSERT INTO auth.users (id) VALUES (:'manager')
ON CONFLICT (id) DO NOTHING;

-- The settings row the gate looks for. One per owner.
INSERT INTO public.business_settings (user_id, business_name, vat_rate)
SELECT :'manager', 'א.ד בדיקות מקומיות', 18
WHERE NOT EXISTS (
  SELECT 1 FROM public.business_settings WHERE user_id = :'manager'
);

-- The owner as their own manager: auth_user_id = owner_auth_id, which is what
-- the gate tests for.
INSERT INTO public.sales_agent_managers (auth_user_id, owner_auth_id)
VALUES (:'manager', :'manager')
ON CONFLICT (auth_user_id) DO NOTHING;

COMMIT;

-- The gate's own condition, so a failure here is reported by this file rather
-- than by the migration three steps later.
DO $verify$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.business_settings s)
     OR EXISTS (
       SELECT 1 FROM public.business_settings s
        WHERE NOT EXISTS (
          SELECT 1 FROM public.sales_agent_managers m
           WHERE m.owner_auth_id = s.user_id AND m.auth_user_id = s.user_id)
     )
  THEN RAISE EXCEPTION 'agent-owner-seed: the owner-manager gate would still refuse';
  END IF;
END
$verify$;
