begin;
create table inventory_count_private.valuation_history (
  id bigint generated always as identity primary key,
  session_id uuid not null references public.inventory_count_sessions(id),
  product_id uuid not null,
  actor uuid not null,
  changed_at timestamptz not null default now(),
  previous jsonb not null,
  revised jsonb not null
);
alter table inventory_count_private.valuation_history enable row level security;
revoke all on inventory_count_private.valuation_history from public,anon,authenticated;
create function inventory_count_private.review_price(
  p_session uuid,p_product uuid,p_price numeric,p_level text,p_units numeric,p_packs numeric,p_expected jsonb
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
  actor uuid := auth.uid();
  l public.inventory_count_lines%rowtype;
  prod public.products%rowtype;
  pkg public.supplier_quote_product_packages%rowtype;
  prev jsonb; rev jsonb; stock text;
begin
  if actor is null or not public.sales_agent_is_manager(actor) then raise exception 'manager_required'; end if;
  perform 1 from public.inventory_count_sessions where id=p_session and user_id=actor and status='completed'
    and id=(select id from public.inventory_count_sessions where user_id=actor and status='completed' order by finished_at desc,id desc limit 1) for update;
  if not found then raise exception 'latest_completed_count_required'; end if;
  select * into l from public.inventory_count_lines where session_id=p_session and product_id=p_product and counted_qty is not null for update;
  if not found then raise exception 'product_not_in_count'; end if;
  select * into prod from public.products where id=p_product and user_id=actor for update;
  if not found then raise exception 'product_removed'; end if;
  select * into pkg from public.supplier_quote_product_packages where user_id=actor and product_id=p_product for update;
  prev := jsonb_build_object('buy_price',l.buy_price,'buy_price_level',l.buy_price_level,'units_per_pack',l.units_per_pack,'packs_per_carton',l.packs_per_carton);
  if prev is distinct from p_expected then raise exception 'price_review_stale'; end if;
  if prod.unit is distinct from l.unit or prod.buy_price is distinct from l.buy_price
    or pkg.buy_price_level is distinct from l.buy_price_level or pkg.units_per_pack is distinct from l.units_per_pack or pkg.packs_per_carton is distinct from l.packs_per_carton then raise exception 'catalog_price_changed'; end if;
  if p_price is null or p_price <= 0 or p_price > 1000000000 or p_price::text in ('NaN','Infinity','-Infinity')
    or p_level is null or p_level not in ('unit','pack','carton')
    or (p_units is not null and (p_units<=0 or p_units>1000000000 or p_units::text in ('NaN','Infinity','-Infinity')))
    or (p_packs is not null and (p_packs<=0 or p_packs>1000000000 or p_packs::text in ('NaN','Infinity','-Infinity'))) then raise exception 'invalid_price_review'; end if;
  stock := case l.unit when 'יחידה' then 'unit' when 'מטר' then 'unit' when 'חבילה' then 'pack' when 'מארז' then 'pack' when 'קרטון' then 'carton' end;
  if stock is null or (l.unit='מטר' and p_level<>'unit') then raise exception 'invalid_price_review'; end if;
  if stock<>p_level then
    if (stock='unit' or p_level='unit') and p_units is null then raise exception 'packaging_required'; end if;
    if (stock='carton' or p_level='carton') and p_packs is null then raise exception 'packaging_required'; end if;
  end if;
  rev := jsonb_build_object('buy_price',p_price,'buy_price_level',p_level,'units_per_pack',p_units,'packs_per_carton',p_packs);
  insert into inventory_count_private.valuation_history(session_id,product_id,actor,previous,revised) values(p_session,p_product,actor,prev,rev);
  if prod.buy_price is distinct from p_price then
    update public.products set buy_price=p_price where id=p_product and user_id=actor;
  end if;
  insert into public.supplier_quote_product_packages(user_id,product_id,buy_price_level,units_per_pack,packs_per_carton,updated_at)
  values(actor,p_product,p_level,p_units,p_packs,now())
  on conflict(user_id,product_id) do update set buy_price_level=excluded.buy_price_level,units_per_pack=excluded.units_per_pack,packs_per_carton=excluded.packs_per_carton,updated_at=now()
    where public.supplier_quote_product_packages.buy_price_level is not distinct from l.buy_price_level and public.supplier_quote_product_packages.units_per_pack is not distinct from l.units_per_pack and public.supplier_quote_product_packages.packs_per_carton is not distinct from l.packs_per_carton;
  if not found then raise exception 'catalog_price_changed'; end if;
  update public.inventory_count_lines set buy_price=p_price,buy_price_level=p_level,units_per_pack=p_units,packs_per_carton=p_packs where session_id=p_session and product_id=p_product;
  return rev;
end $$;
revoke all on function inventory_count_private.review_price(uuid,uuid,numeric,text,numeric,numeric,jsonb) from public,anon,authenticated;
grant execute on function inventory_count_private.review_price(uuid,uuid,numeric,text,numeric,numeric,jsonb) to authenticated;
create function public.inventory_count_review_price(p_session uuid,p_product uuid,p_price numeric,p_level text,p_units numeric,p_packs numeric,p_expected jsonb)
returns jsonb language sql security invoker set search_path='' as $$
  select inventory_count_private.review_price(p_session,p_product,p_price,p_level,p_units,p_packs,p_expected)
$$;
revoke all on function public.inventory_count_review_price(uuid,uuid,numeric,text,numeric,numeric,jsonb) from public,anon,authenticated;
grant execute on function public.inventory_count_review_price(uuid,uuid,numeric,text,numeric,numeric,jsonb) to authenticated;
commit;
