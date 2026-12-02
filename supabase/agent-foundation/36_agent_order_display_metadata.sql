-- Read-only display metadata for agent orders in the shared Orders page.
-- Never returns item costs or any document profitability figures.
begin;
create or replace function public.sales_agent_order_display_metadata()
returns table(order_id uuid, agent_name text, exception_approved boolean, approved_by text)
language plpgsql stable security definer
set search_path = ''
as $meta$
declare
  v_actor uuid := auth.uid();
  v_owner uuid;
  v_is_agent boolean := false;
begin
  if v_actor is null then raise exception 'not_authenticated'; end if;
  select s.user_id into v_owner from public.business_settings s
  where s.user_id = v_actor limit 1;
  if v_owner is null then
    select m.owner_auth_id into v_owner
    from public.sales_agent_managers m where m.auth_user_id=v_actor limit 1;
  end if;
  if v_owner is null then
    select p.owner_auth_id into v_owner
    from public.sales_agent_profiles p
    where p.auth_user_id=v_actor and p.is_active=true limit 1;
    if v_owner is not null then v_is_agent := true; end if;
  end if;
  if v_owner is null then raise exception 'not_authorized'; end if;

  return query
  select o.id,
         coalesce(nullif(p.display_name,''),nullif(o.agent,''))::text,
         (e.id is not null and e.status='approved')::boolean,
         e.approved_by_label::text
  from public.orders o
  left join public.sales_agent_order_attributions a on a.order_id=o.id
  left join public.sales_agent_profiles p on p.auth_user_id=a.agent_auth_id
  left join public.sales_agent_margin_exceptions e
    on e.created_order_id=o.id and e.status='approved'
  where o.user_id=v_owner
    and (a.order_id is not null or e.id is not null)
    and (not v_is_agent or exists (
      select 1 from public.sales_agent_customer_assignments ca
      where ca.agent_auth_id=v_actor and ca.customer_id=o.customer_id
    ));
end
$meta$;
revoke all on function public.sales_agent_order_display_metadata()
 from public, anon, authenticated;
grant execute on function public.sales_agent_order_display_metadata()
 to authenticated;
commit;
-- Rollback: drop function if exists public.sales_agent_order_display_metadata();