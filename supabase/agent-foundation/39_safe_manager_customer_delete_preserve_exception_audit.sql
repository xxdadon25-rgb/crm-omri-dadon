-- Safe owner deletion for CRM customer records; never cascade financial/business records.
-- Approved, detached sales-agent exception approvals are retained as audit history.
BEGIN;
ALTER TABLE public.sales_agent_margin_exceptions ALTER COLUMN customer_id DROP NOT NULL;

CREATE OR REPLACE FUNCTION public.manager_delete_customer_safely(p_customer_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $fn$
DECLARE
  v_actor uuid := auth.uid();
  v_name text;
BEGIN
  IF v_actor IS NULL OR p_customer_id IS NULL THEN
    RAISE EXCEPTION 'not_authenticated';
  END IF;
  SELECT c.name INTO v_name FROM public.customers c
    WHERE c.id=p_customer_id AND c.user_id=v_actor FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'customer_not_found_or_not_owned'; END IF;

  -- No generated document, portal order or financial record may disappear,
  -- and no CRM work item may be orphaned by deleting its customer.
  IF EXISTS(SELECT 1 FROM public.orders WHERE customer_id=p_customer_id)
     OR EXISTS(SELECT 1 FROM public.invoices WHERE customer_id=p_customer_id)
     OR EXISTS(SELECT 1 FROM public.payments WHERE customer_id=p_customer_id)
     OR EXISTS(SELECT 1 FROM public.quotes WHERE customer_id=p_customer_id)
     OR EXISTS(SELECT 1 FROM public.credit_notes WHERE customer_id=p_customer_id)
     OR EXISTS(SELECT 1 FROM public.portal_orders WHERE customer_id=p_customer_id)
     OR EXISTS(SELECT 1 FROM public.crm_tasks WHERE customer_id=p_customer_id)
     OR EXISTS(SELECT 1 FROM public.repair_tickets WHERE customer_id=p_customer_id)
  THEN RAISE EXCEPTION 'customer_has_business_history'; END IF;

  -- A pending exception is a live approval workflow and must retain a
  -- valid customer. Never detach an exception attached to an active order.
  IF EXISTS(SELECT 1 FROM public.sales_agent_margin_exceptions e
      WHERE e.customer_id=p_customer_id
        AND (e.status='pending' OR e.created_order_id IS NOT NULL))
  THEN RAISE EXCEPTION 'customer_has_active_exception'; END IF;

  -- Historical exception approval audits stay intact, including prior
  -- deleted_order_audit entries. Snapshot the display name before detaching
  -- the FK, so history remains understandable after deletion.
  UPDATE public.sales_agent_margin_exceptions e
     SET customer_id=NULL,
         order_payload=coalesce(e.order_payload,'{}'::jsonb) ||
           pg_catalog.jsonb_build_object(
             'deleted_customer_audit',
             pg_catalog.jsonb_build_object(
               'customer_id',p_customer_id,
               'customer_name',v_name,
               'deleted_by',v_actor,
               'deleted_at',transaction_timestamp()
             ))
   WHERE e.customer_id=p_customer_id;

  -- CASCADE cleans only optional customer configuration (portal access,
  -- prices, agent assignments, customer tasks and blocked-product rules).
  -- Financial/business records were explicitly protected above.
  DELETE FROM public.customers c WHERE c.id=p_customer_id AND c.user_id=v_actor;
  IF NOT FOUND THEN RAISE EXCEPTION 'customer_delete_not_completed'; END IF;
  RETURN true;
END
$fn$;

REVOKE ALL ON FUNCTION public.manager_delete_customer_safely(uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.manager_delete_customer_safely(uuid) TO authenticated;
COMMIT;