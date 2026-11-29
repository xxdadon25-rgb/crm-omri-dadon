-- STAGED ONLY. NOT APPLIED TO PRODUCTION.
--
-- THE AGENT MUST NOT SEE WHAT THE GOODS COST.
--
-- 03_agent_read_rls gave the agent a row-level read on public.products and
-- public.orders. Both carry purchase costs:
--
--   products.buy_price            a column, selected directly today
--   orders.items[].buy_price      inside the JSON, so no column grant can mask it
--
-- Verified in production as the live agent identity: 713 products with a
-- buy_price and 7 orders of the assigned customer, every one of them carrying
-- buy_price inside items. PostgREST lets the holder of that session select
-- those fields directly, so hiding them in the frontend hides nothing.
--
-- WHY A COLUMN GRANT CANNOT FIX THIS. The owner and the agent are the SAME
-- PostgreSQL role, `authenticated`; they are told apart by row-level policies,
-- which cannot mask a column, and `items` is one column holding both the lines
-- the agent may see and the cost it may not. So the agent's direct read has to
-- go, and the permitted history has to come back through a function that
-- decides, server-side, what leaves the database.
--
-- WHAT THIS CHANGES
--   * drops the two agent read policies that expose cost. The OWNER's own
--     policies are untouched — nothing here mentions them.
--   * adds two SECURITY DEFINER readers carrying the SAME gating the dropped
--     policies had, returning no cost of any kind.
--   * `orderable` replaces the frontend's cost-based pre-filter, so the client
--     never needs buy_price to decide what to list.
--
-- Requires 01_schema and 19_agent_only_product_blocks.
begin;

do $require$
begin
  if not exists (select 1 from information_schema.tables
                  where table_schema='public' and table_name='sales_agent_product_blocks')
  then raise exception 'cost_shield_requires_19_agent_only_product_blocks'; end if;
end
$require$;

-- ---------------------------------------------------------------------------
-- 1. The direct reads go.
-- ---------------------------------------------------------------------------
drop policy if exists "sales_agent_products_read_owner_catalog" on public.products;
drop policy if exists "sales_agent_orders_read_assigned" on public.orders;

-- ---------------------------------------------------------------------------
-- 2. The catalogue, without cost.
--
-- Same gate as the dropped policy: an ACTIVE profile whose owner owns the
-- product. Blocked products are left out, which the policy could not do.
-- `orderable` is the pre-filter agentProductCanBeOrdered used to compute from
-- buy_price, decided here instead so the cost never travels.
-- ---------------------------------------------------------------------------
create or replace function public.sales_agent_catalog()
returns table (
  id uuid, name text, sku text, unit text,
  sell_price numeric, quantity numeric, is_active boolean, orderable boolean
)
language plpgsql stable security definer
set search_path = ''
as $catalog$
declare v_caller uuid := auth.uid();
        v_owner uuid;
begin
  if v_caller is null then raise exception 'not_authenticated'; end if;

  select ap.owner_auth_id into v_owner
  from public.sales_agent_profiles ap
  where ap.auth_user_id = v_caller and ap.is_active = true;
  if v_owner is null then raise exception 'agent_not_active'; end if;

  return query
  select p.id, p.name, p.sku, p.unit,
         p.sell_price, p.quantity, p.is_active,
         -- The same refusals as before, evaluated where the cost lives.
         (p.buy_price is not null and p.buy_price > 0
          and not (p.sell_price is not null and p.sell_price > 0
                   and (p.buy_price > p.sell_price * 3 or p.sell_price > p.buy_price * 12)))
  from public.products p
  where p.user_id = v_owner
    and p.is_active = true
    -- The block list is keyed by OWNER, not by agent: a blocked product is
    -- blocked for every agent of that business.
    and not exists (select 1 from public.sales_agent_product_blocks b
                     where b.product_id = p.id and b.owner_auth_id = v_owner);
end
$catalog$;

revoke all on function public.sales_agent_catalog() from public, anon, authenticated;
grant execute on function public.sales_agent_catalog() to authenticated;

-- ---------------------------------------------------------------------------
-- 3. The assigned customer's history, with every cost key removed.
--
-- Same gate as the dropped policy, including history from before the
-- assignment, and revoked the moment the assignment or the profile goes.
-- Each line is stripped by KEY NAME, so a line keeps what the agent needs —
-- product, quantity, the price it was sold at — and loses what it must not
-- have. A key added to items later is not automatically disclosed: it is
-- carried only if it is not in this list, so the list is reviewed whenever
-- order lines gain a field.
-- ---------------------------------------------------------------------------
create or replace function public.sales_agent_order_history(
  p_customer_id uuid default null
)
returns table (
  id uuid, customer_id uuid, order_number integer, date date,
  status text, total numeric, items jsonb
)
language plpgsql stable security definer
set search_path = ''
as $history$
declare v_caller uuid := auth.uid();
        v_owner uuid;
begin
  if v_caller is null then raise exception 'not_authenticated'; end if;

  select ap.owner_auth_id into v_owner
  from public.sales_agent_profiles ap
  where ap.auth_user_id = v_caller and ap.is_active = true;
  if v_owner is null then raise exception 'agent_not_active'; end if;

  return query
  select o.id, o.customer_id, o.order_number, o.date, o.status, o.total,
         coalesce((
           select pg_catalog.jsonb_agg(
                    -- Strip by key name, at the top level AND inside packaging.
                    -- The real shape of a production order line is
                    --   buy_level, buy_price, discount, meters_per_roll, name,
                    --   packaging, price_basis, product_id, quantity,
                    --   sale_level, sale_level_review, sale_level_source, sku,
                    --   total, unit, unit_price
                    -- so a flat strip left buy_level and, nested,
                    -- packaging.buy_price_level readable: the number was gone
                    -- but the cost BASIS was not. packaging keeps
                    -- units_per_pack and packs_per_carton, which an agent
                    -- needs in order to order by the pack.
                    -- One array delete, not a chain of minus operators: with
                    -- search_path pinned to '' an untyped literal is ambiguous
                    -- between jsonb - text, - text[] and - integer.
                    case when jsonb_typeof(line -> 'packaging') = 'object'
                      then (line - array['buy_price','buy_level','cost','unit_cost','cost_price',
                      'profit','margin','margin_pct','profit_pct',
                      'buy_price_level','base_cost']::text[])
                           || pg_catalog.jsonb_build_object('packaging',
                                (line -> 'packaging') - array['buy_price','buy_level','cost','unit_cost','cost_price',
                      'profit','margin','margin_pct','profit_pct',
                      'buy_price_level','base_cost']::text[])
                      else line - array['buy_price','buy_level','cost','unit_cost','cost_price',
                      'profit','margin','margin_pct','profit_pct',
                      'buy_price_level','base_cost']::text[]
                    end
                    order by ord)
           from pg_catalog.jsonb_array_elements(coalesce(o.items,'[]'::jsonb))
                with ordinality as t(line, ord)
         ), '[]'::jsonb)
  from public.orders o
  where o.user_id = v_owner
    and o.customer_id is not null
    and (p_customer_id is null or o.customer_id = p_customer_id)
    and exists (select 1 from public.sales_agent_customer_assignments ca
                 where ca.customer_id = o.customer_id
                   and ca.agent_auth_id = v_caller);
end
$history$;

revoke all on function public.sales_agent_order_history(uuid) from public, anon, authenticated;
grant execute on function public.sales_agent_order_history(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- 4. The open-delivery count, computed in the database.
--
-- The dashboard used `select id, count exact, head` with an `or` filter on
-- fulfilled, deliberately so the figure is unbounded — it must not undercount
-- once the agent can see more orders than a page holds. That query needed the
-- direct read that is now gone, so the count is produced here instead, over
-- the same assigned-customer rows, still at the database and still unbounded.
-- ---------------------------------------------------------------------------
create or replace function public.sales_agent_open_delivery_count()
returns integer
language plpgsql stable security definer
set search_path = ''
as $deliveries$
declare v_caller uuid := auth.uid();
        v_owner uuid;
        v_count integer;
begin
  if v_caller is null then raise exception 'not_authenticated'; end if;

  select ap.owner_auth_id into v_owner
  from public.sales_agent_profiles ap
  where ap.auth_user_id = v_caller and ap.is_active = true;
  if v_owner is null then raise exception 'agent_not_active'; end if;

  select count(*) into v_count
  from public.orders o
  where o.user_id = v_owner
    and o.customer_id is not null
    and (o.fulfilled is null or o.fulfilled = false)
    and exists (select 1 from public.sales_agent_customer_assignments ca
                 where ca.customer_id = o.customer_id
                   and ca.agent_auth_id = v_caller);
  return v_count;
end
$deliveries$;

revoke all on function public.sales_agent_open_delivery_count() from public, anon, authenticated;
grant execute on function public.sales_agent_open_delivery_count() to authenticated;

commit;

-- ROLLBACK
--
-- drop function if exists public.sales_agent_open_delivery_count();
-- drop function if exists public.sales_agent_order_history(uuid);
-- drop function if exists public.sales_agent_catalog();
-- and recreate the two policies exactly as 03_agent_read_rls defines them.
-- Recreating them restores the exposure, so it is a step backwards, not a fix.
