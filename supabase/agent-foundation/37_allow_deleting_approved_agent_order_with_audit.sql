-- Allow the owner to delete an unfulfilled/uninvoiced agent order created
-- from an approved margin exception, retaining the complete approval audit.
-- No orders are deleted by applying this migration.
begin;
create or replace function public.manager_delete_unsupplied_agent_order(
  p_order_id uuid
) returns boolean
language plpgsql volatile security definer
set search_path = ''
as $delete$
declare
  v_actor uuid := auth.uid();
  v_order public.orders%rowtype;
  v_exception public.sales_agent_margin_exceptions%rowtype;
begin
  if v_actor is null then raise exception 'not_authenticated'; end if;
  if p_order_id is null then raise exception 'invalid_order'; end if;

  select * into v_order from public.orders o
  where o.id=p_order_id and o.user_id=v_actor for update;
  if not found then raise exception 'order_not_owned'; end if;

  -- Only owner-created agent orders with attribution; no broad owner delete bypass.
  if not exists (
    select 1 from public.sales_agent_order_attributions a
    where a.order_id=v_order.id
  ) then raise exception 'not_an_agent_order'; end if;

  -- An approved exception link is handled below by preserving an audit
  -- snapshot and detaching the FK atomically; all actual business effects
  -- still prevent deletion.
  if v_order.fulfilled is distinct from false
     or v_order.inventory_deducted is distinct from false
     or v_order.inventory_processed is distinct from false
     or v_order.invoiced_at is not null
     or exists (select 1 from public.order_inventory_effects e where e.order_id=v_order.id)
     or exists (select 1 from public.invoices i where i.order_id=v_order.id)
     or exists (select 1 from public.credit_notes c where c.order_id=v_order.id)
     or exists (select 1 from public.sales_agent_commission_entries c where c.order_id=v_order.id)
     or exists (select 1 from public.portal_orders p where p.linked_order_id=v_order.id)
     or exists (select 1 from public.quotes q where q.order_id=v_order.id)
  then raise exception 'agent_order_has_business_effects'; end if;

  -- Lock the linked approval so a concurrent operation cannot change it.
  select * into v_exception from public.sales_agent_margin_exceptions e
  where e.created_order_id=v_order.id for update;
  if found then
    if v_exception.status <> 'approved' or v_exception.decided_by is null
       or v_exception.created_order_at is null
       or not exists (
         select 1 from public.sales_agent_order_attributions a
         where a.order_id=v_order.id and a.agent_auth_id=v_exception.agent_auth_id
       )
    then raise exception 'agent_exception_link_inconsistent'; end if;

    -- Retain who approved, when, the original exact products and prices,
    -- original order number/id and who deleted it. The request remains
    -- approved but its deleted order cannot be reached by a foreign key.
    update public.sales_agent_margin_exceptions e
    set order_payload = e.order_payload || jsonb_build_object(
          'deleted_order_audit',jsonb_build_object(
            'order_id',v_order.id,
            'order_number',v_order.order_number,
            'order_created_at',v_exception.created_order_at,
            'deleted_at',transaction_timestamp(),
            'deleted_by',v_actor
          )),
        created_order_id=null,
        created_order_at=null
    where e.id=v_exception.id;
  end if;

  delete from public.sales_agent_delivery_alerts where order_id=v_order.id;
  delete from public.sales_agent_order_attributions where order_id=v_order.id;
  delete from public.orders where id=v_order.id and user_id=v_actor;
  return true;
end
$delete$;
commit;
