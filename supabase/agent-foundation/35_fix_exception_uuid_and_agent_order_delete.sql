-- Correction of UUID validator in v34 and safe deletion of unsupplied agent test orders.
-- Existing approved exception records untouched.
begin;
-- Approved sales-agent margin exceptions must materialize as pending orders atomically.
-- Existing approved exceptions are NOT backfilled here: avoid duplicate orders.
-- Safe rollback: restore original manager decision function from prior migration.
begin;

create or replace function public.sales_agent_decide_exception(
  p_exception_id uuid, p_decision text, p_approver_label text
) returns boolean
language plpgsql volatile security definer
set search_path = ''
as $approve$
declare
  v_manager uuid := auth.uid();
  v_req public.sales_agent_margin_exceptions%rowtype;
  v_profile public.sales_agent_profiles%rowtype;
  v_customer public.customers%rowtype;
  v_settings public.business_settings%rowtype;
  v_product public.products%rowtype;
  v_line jsonb;
  v_snapshot jsonb;
  v_lines jsonb;
  v_items jsonb := '[]'::jsonb;
  v_qty numeric;
  v_price numeric;
  v_discount numeric;
  v_total numeric;
  v_line_sales bigint;
  v_sales bigint := 0;
  v_cost bigint := 0;
  v_margin numeric;
  v_number integer;
  v_order_id uuid := gen_random_uuid();
  v_subtotal numeric;
  v_vat numeric;
  v_created_at timestamptz;
  v_idx integer;
begin
  if v_manager is null then raise exception 'not_authenticated'; end if;
  if p_exception_id is null or p_decision not in ('approved','rejected')
     or p_approver_label not in ('עומרי','בן') then
    raise exception 'invalid_exception_decision';
  end if;

  -- Serialise concurrent decisions: the loser must not create a duplicate.
  select * into v_req from public.sales_agent_margin_exceptions
  where id = p_exception_id for update;
  if not found or v_req.status <> 'pending' then return false; end if;

  select * into v_profile from public.sales_agent_profiles p
  where p.auth_user_id = v_req.agent_auth_id and p.is_active = true
  for share;
  if not found then raise exception 'agent_not_active'; end if;

  if not exists (
    select 1 from public.sales_agent_managers m
    where m.auth_user_id = v_manager
      and m.owner_auth_id = v_profile.owner_auth_id
  ) then return false; end if;

  if p_decision = 'rejected' then
    update public.sales_agent_margin_exceptions
    set status = 'rejected', approved_by_label = p_approver_label,
        decided_by = v_manager, decided_at = transaction_timestamp()
    where id = v_req.id;
    return true;
  end if;

  -- Revalidate every property before turning the approved exception into
  -- an actual order. The server ignores client-supplied costs and VAT.
  select * into v_customer from public.customers c
   where c.id = v_req.customer_id and c.user_id = v_profile.owner_auth_id
   for share;
  if not found then raise exception 'customer_not_found'; end if;
  if not exists (
    select 1 from public.sales_agent_customer_assignments a
    where a.agent_auth_id = v_req.agent_auth_id
      and a.customer_id = v_req.customer_id
  ) then raise exception 'customer_not_assigned'; end if;

  v_lines := v_req.order_payload->'items';
  if v_lines is null or jsonb_typeof(v_lines) <> 'array'
     or jsonb_array_length(v_lines) not between 1 and 250
     or jsonb_typeof(v_req.order_payload->'cost_snapshot') <> 'array'
     or jsonb_array_length(v_req.order_payload->'cost_snapshot')
           <> jsonb_array_length(v_lines)
  then raise exception 'invalid_exception_snapshot'; end if;

  -- Serialise order numbering with the owner's original order RPC.
  select * into v_settings from public.business_settings s
  where s.user_id = v_profile.owner_auth_id
  order by s.created_date limit 1 for update;
  if not found or v_settings.vat_rate is null
     or v_settings.vat_rate < 0 or v_settings.vat_rate > 100
  then raise exception 'business_settings_invalid'; end if;

  -- Lock catalogue rows before checking approval snapshot / constructing order.
  perform 1 from public.products p
  where p.user_id = v_profile.owner_auth_id
    and p.id in (
      select (i.value->>'product_id')::uuid
      from jsonb_array_elements(v_lines) i(value)
      where i.value->>'product_id' ~
        '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    )
  order by p.id for share;

  for v_line, v_idx in
    select value, ordinality::integer
    from jsonb_array_elements(v_lines) with ordinality
  loop
    if jsonb_typeof(v_line) <> 'object'
       or coalesce(v_line->>'product_id','') !~
         '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}
       or coalesce(v_line->>'quantity','') !~ '^[0-9]+([.][0-9]+)?$'
       or coalesce(v_line->>'unit_price','') !~ '^[0-9]+([.][0-9]+)?$'
       or coalesce(v_line->>'total','') !~ '^[0-9]+([.][0-9]+)?$'
       or coalesce(v_line->>'discount','0') !~ '^[0-9]+([.][0-9]+)?$'
    then raise exception 'invalid_exception_line'; end if;

    v_qty := (v_line->>'quantity')::numeric;
    v_price := (v_line->>'unit_price')::numeric;
    v_discount := coalesce((v_line->>'discount')::numeric,0);
    v_total := (v_line->>'total')::numeric;
    if v_qty <= 0 or v_qty > 1000000 or v_price < 0
       or v_price > 100000000 or v_discount < 0 or v_discount > 100
       or v_total <= 0 or v_total <> round(v_total,2)
    then raise exception 'invalid_exception_line'; end if;

    -- Same sale-unit validation as sales_agent_check_order_margin_internal.
    if coalesce(v_line->>'sale_level_review','false') = 'true'
       or (v_line ? 'sale_level' and v_line ? 'buy_level'
           and v_line->>'sale_level' <> v_line->>'buy_level')
       or (v_line ? 'price_basis'
           and v_line->>'price_basis' <> 'catalog_same_sold_unit_v1')
       or (v_line ? 'sale_level'
           and v_line->>'sale_level' not in ('unit','pack','carton'))
       or (v_line ? 'buy_level'
           and v_line->>'buy_level' not in ('unit','pack','carton'))
    then raise exception 'sale_unit_needs_clarification'; end if;

    select * into v_product from public.products p
    where p.id = (v_line->>'product_id')::uuid
      and p.user_id = v_profile.owner_auth_id and p.is_active is true;
    if not found then raise exception 'product_not_found'; end if;
    if exists (
      select 1 from public.sales_agent_product_blocks b
      where b.owner_auth_id = v_profile.owner_auth_id and b.product_id = v_product.id
    ) then raise exception 'agent_product_blocked'; end if;
    if v_product.buy_price is null or v_product.buy_price <= 0
    then raise exception 'cost_missing'; end if;

    v_snapshot := (v_req.order_payload->'cost_snapshot')->(v_idx-1);
    if v_snapshot is null or v_snapshot->>'product_id' is distinct from v_product.id::text
       or (v_snapshot->>'buy_price')::numeric is distinct from v_product.buy_price
       or coalesce((v_snapshot->>'active')::boolean,false) is distinct from true
    then raise exception 'exception_cost_changed_request_again'; end if;

    if (v_product.sell_price is not null and v_product.sell_price > 0
        and (v_product.buy_price > v_product.sell_price * 3
             or v_product.sell_price > v_product.buy_price * 12))
       or (v_price > 0 and
         (v_product.buy_price > v_price * 3
           or v_price > v_product.buy_price * 12))
    then raise exception 'sale_unit_needs_clarification'; end if;

    v_line_sales := round(round(v_price*100) * v_qty
                          * (1-v_discount/100))::bigint;
    if v_line_sales <> round(v_total*100)::bigint
    then raise exception 'inconsistent_line_total'; end if;

    v_sales := v_sales + v_line_sales;
    v_cost := v_cost + round(v_product.buy_price*100*v_qty)::bigint;
    v_items := v_items || jsonb_build_array(jsonb_build_object(
      'product_id',v_product.id,
      'name',v_product.name, 'sku',v_product.sku,
      'unit',v_product.unit, 'meters_per_roll',v_product.meters_per_roll,
      'quantity',v_qty,'unit_price',v_price,'discount',v_discount,
      'total',v_total,'buy_price',v_product.buy_price,
      'buy_level','unit','sale_level','unit',
      'price_basis','catalog_same_sold_unit_v1',
      'sale_level_source','confirmed','packaging',null
    ));
  end loop;

  if v_sales <= 0 then raise exception 'no_net_revenue'; end if;
  v_margin := (v_sales-v_cost)::numeric * 100 / v_sales;
  if v_margin >= 40 or round(v_margin,4) <> round(v_req.margin_pct,4)
  then raise exception 'exception_margin_changed_request_again'; end if;

  v_subtotal := v_sales::numeric / 100;
  v_vat := round(v_subtotal * v_settings.vat_rate / 100,2);

  select greatest(coalesce(v_settings.order_counter,1000),
                  coalesce(max(o.order_number),1000))+1
    into v_number from public.orders o
  where o.user_id = v_profile.owner_auth_id;

  -- Create only once, in the same transaction as the approval.
  insert into public.orders (
    user_id,order_number,customer_id,customer_name,customer_tax_id,
    date,items,subtotal,gross_total,discount_amount,vat_rate,vat_amount,
    total,notes,status,fulfilled,inventory_deducted,inventory_processed,agent
  ) values (
    v_profile.owner_auth_id,v_number,v_customer.id,v_customer.name,
    v_customer.tax_id,current_date,v_items,v_subtotal,v_subtotal,0,
    v_settings.vat_rate,v_vat,v_subtotal+v_vat,null,
    'ממתין לאישור',false,false,false,v_profile.display_name
  ) returning id into v_order_id;

  insert into public.sales_agent_order_attributions (
    order_id,agent_auth_id,commission_pct_attributed
  ) values (v_order_id,v_req.agent_auth_id,v_profile.commission_pct);

  insert into public.sales_agent_delivery_alerts(order_id,agent_auth_id)
  values (v_order_id,v_req.agent_auth_id)
  on conflict (order_id) do nothing;

  update public.business_settings
  set order_counter=v_number where id=v_settings.id;

  update public.sales_agent_margin_exceptions
  set status='approved',approved_by_label=p_approver_label,
      decided_by=v_manager,decided_at=transaction_timestamp(),
      created_order_id=v_order_id,created_order_at=transaction_timestamp()
  where id=v_req.id;

  return true;
end
$approve$;

revoke all on function public.sales_agent_decide_exception(uuid,text,text)
 from public, anon, authenticated;
grant execute on function public.sales_agent_decide_exception(uuid,text,text)
 to authenticated;
commit;

       or coalesce(v_line->>'quantity','') !~ '^[0-9]+([.][0-9]+)?$'
       or coalesce(v_line->>'unit_price','') !~ '^[0-9]+([.][0-9]+)?$'
       or coalesce(v_line->>'total','') !~ '^[0-9]+([.][0-9]+)?$'
       or coalesce(v_line->>'discount','0') !~ '^[0-9]+([.][0-9]+)?$'
    then raise exception 'invalid_exception_line'; end if;

    v_qty := (v_line->>'quantity')::numeric;
    v_price := (v_line->>'unit_price')::numeric;
    v_discount := coalesce((v_line->>'discount')::numeric,0);
    v_total := (v_line->>'total')::numeric;
    if v_qty <= 0 or v_qty > 1000000 or v_price < 0
       or v_price > 100000000 or v_discount < 0 or v_discount > 100
       or v_total <= 0 or v_total <> round(v_total,2)
    then raise exception 'invalid_exception_line'; end if;

    -- Same sale-unit validation as sales_agent_check_order_margin_internal.
    if coalesce(v_line->>'sale_level_review','false') = 'true'
       or (v_line ? 'sale_level' and v_line ? 'buy_level'
           and v_line->>'sale_level' <> v_line->>'buy_level')
       or (v_line ? 'price_basis'
           and v_line->>'price_basis' <> 'catalog_same_sold_unit_v1')
       or (v_line ? 'sale_level'
           and v_line->>'sale_level' not in ('unit','pack','carton'))
       or (v_line ? 'buy_level'
           and v_line->>'buy_level' not in ('unit','pack','carton'))
    then raise exception 'sale_unit_needs_clarification'; end if;

    select * into v_product from public.products p
    where p.id = (v_line->>'product_id')::uuid
      and p.user_id = v_profile.owner_auth_id and p.is_active is true;
    if not found then raise exception 'product_not_found'; end if;
    if exists (
      select 1 from public.sales_agent_product_blocks b
      where b.owner_auth_id = v_profile.owner_auth_id and b.product_id = v_product.id
    ) then raise exception 'agent_product_blocked'; end if;
    if v_product.buy_price is null or v_product.buy_price <= 0
    then raise exception 'cost_missing'; end if;

    v_snapshot := (v_req.order_payload->'cost_snapshot')->(v_idx-1);
    if v_snapshot is null or v_snapshot->>'product_id' is distinct from v_product.id::text
       or (v_snapshot->>'buy_price')::numeric is distinct from v_product.buy_price
       or coalesce((v_snapshot->>'active')::boolean,false) is distinct from true
    then raise exception 'exception_cost_changed_request_again'; end if;

    if (v_product.sell_price is not null and v_product.sell_price > 0
        and (v_product.buy_price > v_product.sell_price * 3
             or v_product.sell_price > v_product.buy_price * 12))
       or (v_price > 0 and
         (v_product.buy_price > v_price * 3
           or v_price > v_product.buy_price * 12))
    then raise exception 'sale_unit_needs_clarification'; end if;

    v_line_sales := round(round(v_price*100) * v_qty
                          * (1-v_discount/100))::bigint;
    if v_line_sales <> round(v_total*100)::bigint
    then raise exception 'inconsistent_line_total'; end if;

    v_sales := v_sales + v_line_sales;
    v_cost := v_cost + round(v_product.buy_price*100*v_qty)::bigint;
    v_items := v_items || jsonb_build_array(jsonb_build_object(
      'product_id',v_product.id,
      'name',v_product.name, 'sku',v_product.sku,
      'unit',v_product.unit, 'meters_per_roll',v_product.meters_per_roll,
      'quantity',v_qty,'unit_price',v_price,'discount',v_discount,
      'total',v_total,'buy_price',v_product.buy_price,
      'buy_level','unit','sale_level','unit',
      'price_basis','catalog_same_sold_unit_v1',
      'sale_level_source','confirmed','packaging',null
    ));
  end loop;

  if v_sales <= 0 then raise exception 'no_net_revenue'; end if;
  v_margin := (v_sales-v_cost)::numeric * 100 / v_sales;
  if v_margin >= 40 or round(v_margin,4) <> round(v_req.margin_pct,4)
  then raise exception 'exception_margin_changed_request_again'; end if;

  v_subtotal := v_sales::numeric / 100;
  v_vat := round(v_subtotal * v_settings.vat_rate / 100,2);

  select greatest(coalesce(v_settings.order_counter,1000),
                  coalesce(max(o.order_number),1000))+1
    into v_number from public.orders o
  where o.user_id = v_profile.owner_auth_id;

  -- Create only once, in the same transaction as the approval.
  insert into public.orders (
    user_id,order_number,customer_id,customer_name,customer_tax_id,
    date,items,subtotal,gross_total,discount_amount,vat_rate,vat_amount,
    total,notes,status,fulfilled,inventory_deducted,inventory_processed,agent
  ) values (
    v_profile.owner_auth_id,v_number,v_customer.id,v_customer.name,
    v_customer.tax_id,current_date,v_items,v_subtotal,v_subtotal,0,
    v_settings.vat_rate,v_vat,v_subtotal+v_vat,null,
    'ממתין לאישור',false,false,false,v_profile.display_name
  ) returning id into v_order_id;

  insert into public.sales_agent_order_attributions (
    order_id,agent_auth_id,commission_pct_attributed
  ) values (v_order_id,v_req.agent_auth_id,v_profile.commission_pct);

  insert into public.sales_agent_delivery_alerts(order_id,agent_auth_id)
  values (v_order_id,v_req.agent_auth_id)
  on conflict (order_id) do nothing;

  update public.business_settings
  set order_counter=v_number where id=v_settings.id;

  update public.sales_agent_margin_exceptions
  set status='approved',approved_by_label=p_approver_label,
      decided_by=v_manager,decided_at=transaction_timestamp(),
      created_order_id=v_order_id,created_order_at=transaction_timestamp()
  where id=v_req.id;

  return true;
end
$approve$;

revoke all on function public.sales_agent_decide_exception(uuid,text,text)
 from public, anon, authenticated;
grant execute on function public.sales_agent_decide_exception(uuid,text,text)
 to authenticated;

-- Owner-only safe deletion of an unfulfilled/uninvoiced agent order.
-- DO NOT weaken FKs: remove attribution inside the same transaction.
-- Existing owner order delete path is unchanged for non-agent orders.
create or replace function public.manager_delete_unsupplied_agent_order(
  p_order_id uuid
) returns boolean
language plpgsql volatile security definer
set search_path = ''
as $delete$
declare
  v_actor uuid := auth.uid();
  v_order public.orders%rowtype;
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

  -- No stock effects, invoices, ledger movements, commissions, credit notes,
  -- approved exception links, or other externally referenced order data.
  if v_order.fulfilled is distinct from false
     or v_order.inventory_deducted is distinct from false
     or v_order.inventory_processed is distinct from false
     or v_order.invoiced_at is not null
     or exists (select 1 from public.order_inventory_effects e where e.order_id=v_order.id)
     or exists (select 1 from public.invoices i where i.order_id=v_order.id)
     or exists (select 1 from public.credit_notes c where c.order_id=v_order.id)
     or exists (select 1 from public.sales_agent_commission_entries c where c.order_id=v_order.id)
     or exists (select 1 from public.sales_agent_margin_exceptions e where e.created_order_id=v_order.id)
     or exists (select 1 from public.portal_orders p where p.linked_order_id=v_order.id)
     or exists (select 1 from public.quotes q where q.order_id=v_order.id)
  then raise exception 'agent_order_has_business_effects'; end if;

  delete from public.sales_agent_delivery_alerts where order_id=v_order.id;
  delete from public.sales_agent_order_attributions where order_id=v_order.id;
  delete from public.orders where id=v_order.id and user_id=v_actor;
  return true;
end
$delete$;

revoke all on function public.manager_delete_unsupplied_agent_order(uuid)
 from public, anon, authenticated;
grant execute on function public.manager_delete_unsupplied_agent_order(uuid)
 to authenticated;

commit;
