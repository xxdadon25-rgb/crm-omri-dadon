-- Owner-only stock count. Existing stock is written only by the explicit atomic finalize.
begin;
create schema if not exists inventory_count_private;
revoke all on schema inventory_count_private from public, anon, authenticated;
grant usage on schema inventory_count_private to authenticated;

create table public.inventory_count_sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id),
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  status text not null default 'draft' check(status in ('draft','completed','cancelled')),
  partial boolean not null default false
);
create unique index inventory_count_one_draft on public.inventory_count_sessions(user_id) where status='draft';
create table public.inventory_count_lines (
  session_id uuid not null references public.inventory_count_sessions(id),
  product_id uuid not null,
  name text not null, sku text, barcode text, category text, unit text,
  system_qty numeric not null,
  counted_qty numeric check(counted_qty is null or (counted_qty >= 0 and counted_qty <= 1000000000)),
  counted_at timestamptz,
  buy_price numeric, buy_price_level text, units_per_pack numeric, packs_per_carton numeric,
  primary key(session_id,product_id)
);
alter table public.inventory_count_sessions enable row level security;
alter table public.inventory_count_lines enable row level security;
revoke all on public.inventory_count_sessions, public.inventory_count_lines from public,anon,authenticated;
grant select on public.inventory_count_sessions,public.inventory_count_lines to authenticated;
create policy count_session_owner on public.inventory_count_sessions for select to authenticated
  using (user_id=(select auth.uid()) and public.sales_agent_is_manager((select auth.uid())));
create policy count_line_owner on public.inventory_count_lines for select to authenticated
  using (exists(select 1 from public.inventory_count_sessions s where s.id=session_id and s.user_id=(select auth.uid()) and public.sales_agent_is_manager((select auth.uid()))));

create function inventory_count_private.perform(p_action text, p_session uuid, p_product uuid, p_qty numeric, p_partial boolean)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  actor uuid := auth.uid();
  sid uuid;
  st text;
  l public.inventory_count_lines%rowtype;
  cur numeric;
  n int;
  total int;
  counted int;
  conflicts int;
begin
  if actor is null or not public.sales_agent_is_manager(actor) then raise exception 'manager_required'; end if;
  if p_action='start' then
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(actor::text, 9741));
    select id into sid from public.inventory_count_sessions where user_id=actor and status='draft';
    if sid is null then
      insert into public.inventory_count_sessions(user_id) values(actor) returning id into sid;
    end if;
  else
    sid := p_session;
  end if;
  select status into st from public.inventory_count_sessions where id=sid and user_id=actor for update;
  if not found or st <> 'draft' then raise exception 'count_not_open'; end if;
  if p_action in ('start','sync') then
    insert into public.inventory_count_lines(session_id,product_id,name,sku,barcode,category,unit,system_qty,buy_price,buy_price_level,units_per_pack,packs_per_carton)
    select sid,p.id,p.name,p.sku,p.barcode,p.category,p.unit,coalesce(p.quantity,0),p.buy_price,pp.buy_price_level,pp.units_per_pack,pp.packs_per_carton
    from public.products p left join public.supplier_quote_product_packages pp on pp.product_id=p.id and pp.user_id=p.user_id
    where p.user_id=actor on conflict do nothing;
    return jsonb_build_object('id',sid);
  elsif p_action in ('save','reset') then
    select * into l from public.inventory_count_lines where session_id=sid and product_id=p_product;
    if not found then raise exception 'product_not_in_count'; end if;
    select coalesce(quantity,0) into cur from public.products where id=p_product and user_id=actor for update;
    if not found then raise exception 'product_removed'; end if;
    if p_action='reset' then
      update public.inventory_count_lines set system_qty=cur,counted_qty=null,counted_at=null where session_id=sid and product_id=p_product;
    else
      if p_qty is null or p_qty < 0 or p_qty > 1000000000 or p_qty::text='NaN' then raise exception 'invalid_quantity'; end if;
      if cur is distinct from l.system_qty then raise exception 'quantity_changed_recount'; end if;
      update public.inventory_count_lines set counted_qty=p_qty,counted_at=now() where session_id=sid and product_id=p_product;
    end if;
    return jsonb_build_object('id',sid,'system_qty',cur);
  elsif p_action='cancel' then
    update public.inventory_count_sessions set status='cancelled',finished_at=now() where id=sid;
    return jsonb_build_object('id',sid);
  elsif p_action='finalize' then
    select count(*),count(counted_qty) into total,counted from public.inventory_count_lines where session_id=sid;
    if counted=0 then raise exception 'nothing_counted'; end if;
    if not coalesce(p_partial,false) and (counted<>total or exists(select 1 from public.products p where p.user_id=actor and not exists(select 1 from public.inventory_count_lines x where x.session_id=sid and x.product_id=p.id))) then raise exception 'count_incomplete'; end if;
    -- Deterministic row lock, then reject the entire transaction if any quantity changed.
    perform p.id from public.products p join public.inventory_count_lines x on x.product_id=p.id
      where x.session_id=sid and x.counted_qty is not null and p.user_id=actor order by p.id for update of p;
    select count(*) into conflicts from public.inventory_count_lines x left join public.products p on p.id=x.product_id and p.user_id=actor
      where x.session_id=sid and x.counted_qty is not null and (p.id is null or coalesce(p.quantity,0) is distinct from x.system_qty);
    if conflicts>0 then raise exception 'quantity_changed_recount'; end if;
    insert into public.inventory_movements(user_id,product_id,product_name,product_sku,movement_type,quantity,quantity_before,quantity_after,reference_type,reference_id,notes,performed_by)
    select actor,product_id,name,sku,'התאמת מלאי',abs(counted_qty-system_qty),system_qty,counted_qty,'inventory_count',sid,'ספירת מלאי מאושרת',actor::text
    from public.inventory_count_lines where session_id=sid and counted_qty is not null and counted_qty<>system_qty;
    update public.products p set quantity=x.counted_qty from public.inventory_count_lines x
      where x.session_id=sid and x.counted_qty is not null and p.id=x.product_id and p.user_id=actor and x.counted_qty<>x.system_qty;
    get diagnostics n = row_count;
    update public.inventory_count_sessions set status='completed',finished_at=now(),partial=coalesce(p_partial,false) where id=sid;
    return jsonb_build_object('id',sid,'changed',n,'counted',counted);
  else raise exception 'invalid_action';
  end if;
end $$;
revoke all on function inventory_count_private.perform(text,uuid,uuid,numeric,boolean) from public,anon,authenticated;
grant execute on function inventory_count_private.perform(text,uuid,uuid,numeric,boolean) to authenticated;

create function public.inventory_count_action(p_action text,p_session uuid default null,p_product uuid default null,p_qty numeric default null,p_partial boolean default false)
returns jsonb language sql security invoker set search_path='' as $$
  select inventory_count_private.perform(p_action,p_session,p_product,p_qty,p_partial)
$$;
revoke all on function public.inventory_count_action(text,uuid,uuid,numeric,boolean) from public,anon,authenticated;
grant execute on function public.inventory_count_action(text,uuid,uuid,numeric,boolean) to authenticated;
commit;
