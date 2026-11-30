-- STAGED ONLY. NOT APPLIED TO PRODUCTION.
--
-- THE APPROVED AGENT PERMISSIONS, enforced where it counts.
--
-- Everything the UI will allow is decided here, so a hand-built request to the
-- API reaches the same answer as a button. Requires 01, 03, 05, 06, 19, 28.
--
-- WHAT CHANGES, AND WHY
--
-- 1. THE CATALOGUE NOW CARRIES THE PURCHASE PRICE. The owner approved the
--    agent seeing the actual buy and sell prices of PRODUCTS, so the shielded
--    catalogue returns buy_price, the image and the category — the fields the
--    original Inventory and Product Catalog screens render.
--
--    What stays hidden is unchanged and deliberate: order-line cost snapshots
--    (sales_agent_order_history still strips them) and every margin figure
--    (sales_agent_check_order_margin still returns the verdict with
--    margin_percent and net_cost null). A product's price is a fact the agent
--    sells on; a document's margin is the owner's profitability.
--
-- 2. AN AGENT MAY EDIT AND DELETE ONLY THE CUSTOMERS IT CREATED. There is no
--    "created_by" on public.customers, and inventing one would mean touching an
--    owner table. The record already exists:
--    sales_agent_customer_assignments.assigned_by, which 06 sets to the agent
--    for a customer the agent created, and which is the owner for a customer
--    the owner assigned. So "mine" means: an assignment to me, assigned by me.
--
-- 3. A CUSTOMER WITH FINANCIAL HISTORY IS NEVER DELETED, by anyone going
--    through these functions — not even its creator. Orders, invoices,
--    payments, quotes and credit notes all count as history.
--
-- 4. QUOTES KEEP THE ORIGINAL WORKFLOW. 05 blocks every direct agent write, so
--    the quote screen's create and update go through RPCs that re-check the
--    assignment and stamp the owner, leaving numbering to the existing
--    get_next_quote_number.
begin;

-- ---------------------------------------------------------------------------
-- 1. The catalogue, with the approved prices and the images.
-- ---------------------------------------------------------------------------
drop function if exists public.sales_agent_catalog();

create or replace function public.sales_agent_catalog()
returns table (
  id uuid, name text, sku text, barcode text, unit text, category text,
  image_url text, buy_price numeric, sell_price numeric,
  quantity numeric, min_quantity numeric, is_active boolean, orderable boolean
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
  select p.id, p.name, p.sku, p.barcode, p.unit, p.category,
         p.image_url, p.buy_price, p.sell_price,
         p.quantity, p.min_quantity, p.is_active,
         (p.buy_price is not null and p.buy_price > 0
          and not (p.sell_price is not null and p.sell_price > 0
                   and (p.buy_price > p.sell_price * 3 or p.sell_price > p.buy_price * 12)))
  from public.products p
  where p.user_id = v_owner
    and not exists (select 1 from public.sales_agent_product_blocks b
                     where b.product_id = p.id and b.owner_auth_id = v_owner);
end
$catalog$;

revoke all on function public.sales_agent_catalog() from public, anon, authenticated;
grant execute on function public.sales_agent_catalog() to authenticated;

-- ---------------------------------------------------------------------------
-- 2+3. The agent's own customers: edit, and delete only without history.
-- ---------------------------------------------------------------------------
create or replace function public.sales_agent_customer_is_mine(p_customer_id uuid)
returns boolean
language sql stable security definer
set search_path = ''
as $mine$
  select exists (
    select 1
    from public.sales_agent_customer_assignments ca
    join public.sales_agent_profiles ap on ap.auth_user_id = ca.agent_auth_id
    join public.customers c on c.id = ca.customer_id
    where ca.customer_id = p_customer_id
      and ca.agent_auth_id = auth.uid()
      -- created BY this agent, not merely assigned to it
      and ca.assigned_by = auth.uid()
      and ap.is_active = true
      and c.user_id = ap.owner_auth_id
  );
$mine$;

revoke all on function public.sales_agent_customer_is_mine(uuid) from public, anon, authenticated;
grant execute on function public.sales_agent_customer_is_mine(uuid) to authenticated;

-- The fields an agent may change. Anything else — credit_limit,
-- discount_percent, is_blocked, is_active — is the owner's commercial policy
-- and is not patchable here, whoever created the customer.
create or replace function public.sales_agent_update_customer(
  p_customer_id uuid,
  p_patch jsonb
)
returns public.customers
language plpgsql security definer
set search_path = ''
as $upd$
declare v_caller uuid := auth.uid();
        v_owner uuid;
        v_row public.customers;
        v_key text;
begin
  if v_caller is null then raise exception 'not_authenticated'; end if;
  select ap.owner_auth_id into v_owner from public.sales_agent_profiles ap
   where ap.auth_user_id = v_caller and ap.is_active = true;
  if v_owner is null then raise exception 'agent_not_active'; end if;
  if not public.sales_agent_customer_is_mine(p_customer_id)
  then raise exception 'customer_not_created_by_agent'; end if;
  if p_patch is null or jsonb_typeof(p_patch) <> 'object'
  then raise exception 'invalid_patch'; end if;

  for v_key in select jsonb_object_keys(p_patch) loop
    if v_key not in ('name','contact_person','phone','mobile','email',
                     'address','city','tax_id','notes','customer_type','crm_status')
    then raise exception 'field_not_editable_by_agent: %', v_key; end if;
  end loop;

  update public.customers c set
    name           = coalesce(nullif(btrim(p_patch->>'name'),''), c.name),
    contact_person = case when p_patch ? 'contact_person' then nullif(btrim(p_patch->>'contact_person'),'') else c.contact_person end,
    phone          = case when p_patch ? 'phone'          then nullif(btrim(p_patch->>'phone'),'')          else c.phone end,
    mobile         = case when p_patch ? 'mobile'         then nullif(btrim(p_patch->>'mobile'),'')         else c.mobile end,
    email          = case when p_patch ? 'email'          then nullif(btrim(p_patch->>'email'),'')          else c.email end,
    address        = case when p_patch ? 'address'        then nullif(btrim(p_patch->>'address'),'')        else c.address end,
    city           = case when p_patch ? 'city'           then nullif(btrim(p_patch->>'city'),'')           else c.city end,
    tax_id         = case when p_patch ? 'tax_id'         then nullif(btrim(p_patch->>'tax_id'),'')         else c.tax_id end,
    notes          = case when p_patch ? 'notes'          then nullif(btrim(p_patch->>'notes'),'')          else c.notes end,
    customer_type  = coalesce(nullif(btrim(p_patch->>'customer_type'),''), c.customer_type),
    crm_status     = coalesce(nullif(btrim(p_patch->>'crm_status'),''), c.crm_status)
  where c.id = p_customer_id and c.user_id = v_owner
  returning * into v_row;
  if not found then raise exception 'customer_not_found'; end if;
  return v_row;
end
$upd$;

revoke all on function public.sales_agent_update_customer(uuid,jsonb) from public, anon, authenticated;
grant execute on function public.sales_agent_update_customer(uuid,jsonb) to authenticated;

create or replace function public.sales_agent_delete_customer(p_customer_id uuid)
returns boolean
language plpgsql security definer
set search_path = ''
as $del$
declare v_caller uuid := auth.uid();
        v_owner uuid;
        v_history integer;
begin
  if v_caller is null then raise exception 'not_authenticated'; end if;
  select ap.owner_auth_id into v_owner from public.sales_agent_profiles ap
   where ap.auth_user_id = v_caller and ap.is_active = true;
  if v_owner is null then raise exception 'agent_not_active'; end if;
  if not public.sales_agent_customer_is_mine(p_customer_id)
  then raise exception 'customer_not_created_by_agent'; end if;

  -- FINANCIAL HISTORY IS NOT DELETABLE, and a customer that carries any is
  -- not either. A quote counts: it is a document that was sent out.
  select (select count(*) from public.orders      where customer_id = p_customer_id)
       + (select count(*) from public.invoices    where customer_id = p_customer_id)
       + (select count(*) from public.payments    where customer_id = p_customer_id)
       + (select count(*) from public.quotes      where customer_id = p_customer_id)
       + (select count(*) from public.credit_notes where customer_id = p_customer_id)
    into v_history;
  if v_history > 0 then raise exception 'customer_has_financial_history'; end if;

  delete from public.sales_agent_customer_assignments where customer_id = p_customer_id;
  delete from public.customers where id = p_customer_id and user_id = v_owner;
  return true;
end
$del$;

revoke all on function public.sales_agent_delete_customer(uuid) from public, anon, authenticated;
grant execute on function public.sales_agent_delete_customer(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- 3b. WHO RAISED A QUOTE.
--
-- "A guest quote" has no customer, so there is no assignment to check — and
-- the first version let an agent edit ANY guest quote of the business,
-- including the owner's own and another agent's. quotes.agent holds a display
-- NAME, which is a label: two profiles could carry the same one, and the
-- owner's quotes carry a name from a hardcoded list. A label cannot decide
-- who may edit a document.
--
-- So the identity is recorded: nullable, written only by the agent save path,
-- and never by the owner's. Every existing row keeps NULL, which reads as
-- "not raised by an agent" — the correct answer for all of them.
-- ---------------------------------------------------------------------------
alter table public.quotes
  add column if not exists agent_auth_id uuid references auth.users(id) on delete set null;

comment on column public.quotes.agent_auth_id is
  'The sales agent that raised this quote, stamped by sales_agent_save_quote. NULL for every quote the owner raised. It is the only trustworthy answer to "may this agent edit this quote", because quotes.agent is a display name and not an identity.';

create index if not exists quotes_agent_auth_idx
  on public.quotes(agent_auth_id) where agent_auth_id is not null;

-- ---------------------------------------------------------------------------
-- 4. Quotes, through the original screen.
--
-- The quote body is taken as it is built today, with the owner stamped and the
-- customer re-checked against the assignment. Totals are the screen's, exactly
-- as for the owner — a quote moves no stock and no money, and the 40% rule is
-- enforced when the quote becomes an ORDER, by the order RPC.
-- ---------------------------------------------------------------------------
create or replace function public.sales_agent_save_quote(
  p_quote_id uuid,          -- null to create
  p_quote jsonb
)
returns public.quotes
language plpgsql security definer
set search_path = ''
as $quote$
declare v_caller uuid := auth.uid();
        v_owner uuid;
        v_customer uuid;
        v_row public.quotes;
begin
  if v_caller is null then raise exception 'not_authenticated'; end if;
  select ap.owner_auth_id into v_owner from public.sales_agent_profiles ap
   where ap.auth_user_id = v_caller and ap.is_active = true;
  if v_owner is null then raise exception 'agent_not_active'; end if;
  if p_quote is null or jsonb_typeof(p_quote) <> 'object'
  then raise exception 'invalid_quote'; end if;

  v_customer := nullif(p_quote->>'customer_id','')::uuid;

  -- A GUEST QUOTE IS APPROVED AND STAYS APPROVED. A walk-in has no customer
  -- record, so there is nothing to be assigned: customer_id is null and the
  -- typed name carries the document, exactly as for the owner. It is refused
  -- only if it names nobody at all.
  if v_customer is null then
    if nullif(btrim(coalesce(p_quote->>'customer_name','')),'') is null
    then raise exception 'guest_quote_needs_a_name'; end if;
  else
    -- A REGISTERED customer must be one assigned to this active agent.
    if not exists (
         select 1 from public.sales_agent_customer_assignments ca
         where ca.customer_id = v_customer and ca.agent_auth_id = v_caller)
    then raise exception 'customer_not_assigned'; end if;
  end if;

  -- 3. THE ORDER LINK IS NOT THE CLIENT'S TO SET.
  -- order_id and order_number say "this quote became that order". Accepting
  -- them from the request would let an agent attach its quote to any order of
  -- the business, including one it may not see, and read the link back. The
  -- link is written only by the conversion path, which creates the order
  -- itself through sales_agent_create_order.
  if p_quote ? 'order_id' or p_quote ? 'order_number' then
    raise exception 'order_link_not_settable_by_agent';
  end if;

  if p_quote_id is null then
    insert into public.quotes (
      user_id, quote_number, customer_id, customer_name, customer_tax_id,
      date, valid_until, items, subtotal, discount_amount, vat_rate,
      vat_amount, total, gross_total, notes, status, agent, agent_auth_id
    ) values (
      v_owner,
      nullif(p_quote->>'quote_number','')::integer,
      v_customer,
      p_quote->>'customer_name',
      nullif(p_quote->>'customer_tax_id',''),
      nullif(p_quote->>'date','')::date,
      nullif(p_quote->>'valid_until','')::date,
      coalesce(p_quote->'items','[]'::jsonb),
      nullif(p_quote->>'subtotal','')::numeric,
      nullif(p_quote->>'discount_amount','')::numeric,
      nullif(p_quote->>'vat_rate','')::numeric,
      nullif(p_quote->>'vat_amount','')::numeric,
      nullif(p_quote->>'total','')::numeric,
      nullif(p_quote->>'gross_total','')::numeric,
      nullif(p_quote->>'notes',''),
      coalesce(nullif(p_quote->>'status',''), 'ממתין'),
      -- The agent's own display name; not taken from the request.
      (select display_name from public.sales_agent_profiles
        where auth_user_id = v_caller),
      -- And its identity, which is what the update branch checks.
      v_caller
    ) returning * into v_row;
  else
    update public.quotes q set
      customer_id     = v_customer,
      customer_name   = coalesce(p_quote->>'customer_name', q.customer_name),
      customer_tax_id = nullif(p_quote->>'customer_tax_id',''),
      date            = coalesce(nullif(p_quote->>'date','')::date, q.date),
      valid_until     = nullif(p_quote->>'valid_until','')::date,
      items           = coalesce(p_quote->'items', q.items),
      subtotal        = coalesce(nullif(p_quote->>'subtotal','')::numeric, q.subtotal),
      discount_amount = nullif(p_quote->>'discount_amount','')::numeric,
      vat_rate        = coalesce(nullif(p_quote->>'vat_rate','')::numeric, q.vat_rate),
      vat_amount      = coalesce(nullif(p_quote->>'vat_amount','')::numeric, q.vat_amount),
      total           = coalesce(nullif(p_quote->>'total','')::numeric, q.total),
      gross_total     = coalesce(nullif(p_quote->>'gross_total','')::numeric, q.gross_total),
      notes           = nullif(p_quote->>'notes',''),
      status          = coalesce(nullif(p_quote->>'status',''), q.status)
      -- order_id and order_number are deliberately NOT patchable here; see the
      -- refusal above. sales_agent_convert_quote_to_order writes them.
    where q.id = p_quote_id
      and q.user_id = v_owner
      and (
        -- A GUEST quote: editable only by the agent that raised it. The
        -- owner's guest quotes and another agent's are not this agent's to
        -- change, and without the stamp there is nothing to prove otherwise.
        (q.customer_id is null and q.agent_auth_id = v_caller)
        -- A REGISTERED customer's quote: the assignment decides, as before,
        -- and the agent that raised it keeps access if the assignment moves.
        or (q.customer_id is not null and (
             q.agent_auth_id = v_caller
             or exists (select 1 from public.sales_agent_customer_assignments ca
                         where ca.customer_id = q.customer_id
                           and ca.agent_auth_id = v_caller)))
      )
    returning * into v_row;
    if not found then raise exception 'quote_not_found_or_not_assigned'; end if;
  end if;

  return v_row;
end
$quote$;

revoke all on function public.sales_agent_save_quote(uuid,jsonb) from public, anon, authenticated;
grant execute on function public.sales_agent_save_quote(uuid,jsonb) to authenticated;

-- ---------------------------------------------------------------------------
-- 5. QUOTE -> ORDER, through the agent order workflow.
--
-- The owner's screen creates the order itself and bumps the settings counter.
-- An agent may do neither: the order has to pass the 40% rule, carry the
-- attribution and the commission rate, and leave the stock alone, which is
-- exactly what sales_agent_create_order does. So the conversion calls it and
-- then records the link — the only place order_id and order_number are
-- written, and never from the request.
--
-- Below 40% this refuses with the same code the order path uses, so the
-- screen can send the agent to the existing exception request instead of
-- inventing a second approval route.
-- ---------------------------------------------------------------------------
create or replace function public.sales_agent_convert_quote_to_order(
  p_quote_id uuid,
  p_request_id uuid
)
returns public.orders
language plpgsql security definer
set search_path = ''
as $convert$
declare v_caller uuid := auth.uid();
        v_owner uuid;
        v_quote public.quotes;
        v_order public.orders;
begin
  if v_caller is null then raise exception 'not_authenticated'; end if;
  select ap.owner_auth_id into v_owner from public.sales_agent_profiles ap
   where ap.auth_user_id = v_caller and ap.is_active = true;
  if v_owner is null then raise exception 'agent_not_active'; end if;

  select * into v_quote from public.quotes q
   where q.id = p_quote_id and q.user_id = v_owner
   for update;
  if not found then raise exception 'quote_not_found'; end if;

  -- The same rule as saving: a registered customer must be assigned. A guest
  -- quote cannot become an agent order, because an agent order is attributed
  -- to an assigned customer — the owner converts those.
  if v_quote.customer_id is null then
    raise exception 'guest_quote_needs_owner_conversion';
  end if;
  if not exists (select 1 from public.sales_agent_customer_assignments ca
                  where ca.customer_id = v_quote.customer_id
                    and ca.agent_auth_id = v_caller)
  then raise exception 'customer_not_assigned'; end if;

  if v_quote.order_id is not null then
    -- Already converted: hand back the order it became, so a double click is
    -- harmless.
    select * into v_order from public.orders where id = v_quote.order_id;
  -- NO COST LEAVES WITH THIS RESPONSE EITHER. The row is read straight from
  -- public.orders here, so unlike the freshly created one it has NOT been
  -- through the strip inside sales_agent_create_order. Same key list, top
  -- level and inside packaging.
  v_order.items := coalesce((
    select pg_catalog.jsonb_agg(
             case when jsonb_typeof(line -> 'packaging') = 'object'
               then (line - array['buy_price','buy_level','cost','unit_cost','cost_price',
                                  'profit','margin','margin_pct','profit_pct',
                                  'buy_price_level','base_cost']::text[])
                    || pg_catalog.jsonb_build_object('packaging',
                         (line -> 'packaging') - array['buy_price_level','buy_price','cost']::text[])
               else line - array['buy_price','buy_level','cost','unit_cost','cost_price',
                                 'profit','margin','margin_pct','profit_pct',
                                 'buy_price_level','base_cost']::text[]
             end order by ord)
    from pg_catalog.jsonb_array_elements(coalesce(v_order.items,'[]'::jsonb))
         with ordinality as t(line, ord)
  ), '[]'::jsonb);
    return v_order;
  end if;

  -- The 40% rule, the attribution, the commission snapshot and the pending
  -- status all come from here. It raises
  -- margin_below_minimum_request_exception below the rule.
  select * into v_order from public.sales_agent_create_order(
    p_request_id, v_quote.customer_id, coalesce(v_quote.items,'[]'::jsonb), 0,
    coalesce(v_quote.notes, ''));

  update public.quotes set
    status       = 'הומרה להזמנה',
    order_id     = v_order.id,
    order_number = v_order.order_number
  where id = p_quote_id and user_id = v_owner;

  return v_order;
end
$convert$;

revoke all on function public.sales_agent_convert_quote_to_order(uuid,uuid)
  from public, anon, authenticated;
grant execute on function public.sales_agent_convert_quote_to_order(uuid,uuid)
  to authenticated;

commit;

-- ROLLBACK
--
-- drop function if exists public.sales_agent_convert_quote_to_order(uuid,uuid);
-- drop function if exists public.sales_agent_save_quote(uuid,jsonb);
-- drop function if exists public.sales_agent_delete_customer(uuid);
-- drop function if exists public.sales_agent_update_customer(uuid,jsonb);
-- drop function if exists public.sales_agent_customer_is_mine(uuid);
-- and re-create sales_agent_catalog() from 28_agent_cost_shield, which returns
-- the catalogue WITHOUT buy_price. No owner row is touched by any of this.
