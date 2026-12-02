-- Agent commission ledger completion.
-- Safe rollout: creates functions and adds one audit label column only.
-- Applying this migration never writes or adjusts a payment, invoice, order,
-- commission entry or payout. Reconciliation is a separate manager action.
begin;

alter table public.sales_agent_commission_payouts
  add column if not exists recorded_by_label text;

create or replace function public.sales_agent_commission_balance(
  p_agent_id uuid default null
)
returns table(total_commission_accrued numeric, payouts_recorded numeric, current_balance numeric)
language plpgsql stable security definer set search_path=''
as $balance$
declare
  v_actor uuid := auth.uid();
  v_agent uuid := coalesce(p_agent_id,auth.uid());
  v_owner uuid;
begin
  if v_actor is null then raise exception 'not_authenticated'; end if;
  select owner_auth_id into v_owner from public.sales_agent_profiles
  where auth_user_id=v_agent;
  if v_owner is null then raise exception 'agent_not_found'; end if;
  if not exists(select 1 from public.sales_agent_managers
    where owner_auth_id=v_owner and auth_user_id=v_actor)
    and not (v_actor=v_agent and exists(select 1
      from public.sales_agent_profiles where auth_user_id=v_agent and is_active))
  then raise exception 'not_authorized'; end if;
  return query
  select coalesce((select sum(e.commission_amount)
                    from public.sales_agent_commission_entries e
                    where e.agent_auth_id=v_agent),0)::numeric as accrued,
         coalesce((select sum(p.amount)
                    from public.sales_agent_commission_payouts p
                    where p.agent_auth_id=v_agent),0)::numeric as paid,
         (coalesce((select sum(e.commission_amount)
                    from public.sales_agent_commission_entries e
                    where e.agent_auth_id=v_agent),0)
         -coalesce((select sum(p.amount)
                    from public.sales_agent_commission_payouts p
                    where p.agent_auth_id=v_agent),0))::numeric as remaining;
end
$balance$;

create or replace function public.sales_agent_reconcile_commissions(
  p_agent_id uuid
)
returns table(new_settlements integer, new_reversals integer)
language plpgsql volatile security definer set search_path=''
as $reconcile$
declare
  v_actor uuid := auth.uid();
  v_owner uuid;
  v_row record;
  v_existing numeric;
  v_existing_net numeric;
  v_target numeric;
  v_target_net numeric;
  v_delta numeric;
  v_delta_net numeric;
  v_new_settlements integer := 0;
  v_new_reversals integer := 0;
  v_sequence integer;
  v_key text;
begin
  if v_actor is null or p_agent_id is null then raise exception 'not_authenticated'; end if;
  select owner_auth_id into v_owner from public.sales_agent_profiles
    where auth_user_id=p_agent_id;
  if v_owner is null or not exists(select 1 from public.sales_agent_managers m
    where m.auth_user_id=v_actor and m.owner_auth_id=v_owner)
  then raise exception 'not_authorized'; end if;

  -- One reconciler per agent at a time; keeps every adjustment idempotent.
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('agent-commission:'||p_agent_id::text,0));

  -- Refuse to silently reconcile payments deleted after a prior settlement.
  if exists(select 1 from public.sales_agent_commission_entries e
      where e.agent_auth_id=p_agent_id and e.payment_id is null)
  then raise exception 'commission_historical_payment_missing_manual_review'; end if;

  -- Preview enforces approved receipts, invoice links, VAT, credits and
  -- ambiguous allocations. An ineligible receipt has a target of ZERO,
  -- reversing a previously booked amount without deleting the audit trail.
  for v_row in
    select * from public.sales_agent_commission_preview(p_agent_id)
  loop
    if v_row.payment_id is null or v_row.order_id is null or v_row.invoice_id is null
       or v_row.commission_pct is null
    then raise exception 'commission_preview_incomplete'; end if;

    -- Explicitly hold the underlying payment while reconciling it.
    perform 1 from public.payments p where p.id=v_row.payment_id
      and p.user_id=v_owner for share;
    if not found then raise exception 'commission_payment_missing'; end if;
    perform 1 from public.invoices i where i.id=v_row.invoice_id
      and i.user_id=v_owner for share;
    if not found then raise exception 'commission_invoice_missing'; end if;

    select coalesce(sum(e.commission_amount),0),
           coalesce(sum(e.net_collected),0), count(*)::integer
      into v_existing,v_existing_net,v_sequence
    from public.sales_agent_commission_entries e
    where e.agent_auth_id=p_agent_id and e.payment_id=v_row.payment_id;

    v_target:=case when v_row.review_reason is null
                 then round(v_row.commission_amount,2) else 0 end;
    v_target_net:=case when v_row.review_reason is null
                 then round(v_row.net_received,2) else 0 end;
    v_delta:=round(v_target-v_existing,2);
    v_delta_net:=round(v_target_net-v_existing_net,2);
    if v_delta=0 and v_delta_net=0 then continue; end if;

    -- Do not silently record an adjustment whose commission and collected
    -- amounts move in opposite directions (requires manual review).
    if (v_delta>0 and v_delta_net<0) or
       (v_delta<0 and v_delta_net>0)
    then raise exception 'commission_adjustment_inconsistent'; end if;

    v_sequence:=v_sequence+1;
    v_key:='agent:commission:'||p_agent_id::text||':payment:'||
       v_row.payment_id::text||':seq:'||v_sequence::text;

    insert into public.sales_agent_commission_entries (
       agent_auth_id,order_id,invoice_id,payment_id,entry_kind,
       source_key,settled_on,net_collected,commission_pct,commission_amount
    ) values (
       p_agent_id,v_row.order_id,v_row.invoice_id,v_row.payment_id,
       case when v_delta>=0 then 'settlement' else 'reversal' end,
       v_key,coalesce(v_row.payment_date,current_date),
       v_delta_net,v_row.commission_pct,v_delta
    );
    if v_delta>=0 then
      v_new_settlements:=v_new_settlements+1;
    else
      v_new_reversals:=v_new_reversals+1;
    end if;
  end loop;
  return query select v_new_settlements,v_new_reversals;
end
$reconcile$;

create or replace function public.sales_agent_record_commission_payout(
  p_payout_id uuid,p_agent_id uuid,p_period_month date,p_amount numeric,
  p_recorder_label text,p_notes text default null
)
returns boolean
language plpgsql volatile security definer set search_path=''
as $payout$
declare
  v_actor uuid:=auth.uid();
  v_owner uuid;
  v_prev public.sales_agent_commission_payouts%rowtype;
  v_balance numeric;
begin
  if v_actor is null or p_agent_id is null or p_payout_id is null
    then raise exception 'not_authenticated'; end if;
  select owner_auth_id into v_owner from public.sales_agent_profiles
    where auth_user_id=p_agent_id;
  if v_owner is null or not exists(select 1 from public.sales_agent_managers m
    where m.auth_user_id=v_actor and m.owner_auth_id=v_owner)
  then raise exception 'not_authorized'; end if;
  if p_amount is null or p_amount<=0 or p_amount>10000000
     or round(p_amount,2)<>p_amount
     or p_period_month is null or extract(day from p_period_month)<>1
     or p_recorder_label is null or p_recorder_label not in ('עומרי','בן')
     or length(coalesce(p_notes,''))>1000
  then raise exception 'invalid_commission_payout'; end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('agent-commission:'||p_agent_id::text,0));
  -- The caller may retry after a lost network response. The same UUID is a
  -- success only for the exact same already-recorded payout.
  select * into v_prev from public.sales_agent_commission_payouts
    where id=p_payout_id;
  if found then
    if v_prev.agent_auth_id=p_agent_id
      and v_prev.period_month=p_period_month
      and v_prev.amount=p_amount and v_prev.recorded_by=v_actor
      and v_prev.recorded_by_label=p_recorder_label
      and v_prev.notes is not distinct from nullif(pg_catalog.btrim(p_notes),'')
    then return true; end if;
    raise exception 'payout_request_id_conflict';
  end if;
  select current_balance into v_balance
    from public.sales_agent_commission_balance(p_agent_id);
  if v_balance is null or v_balance<p_amount
  then raise exception 'commission_insufficient_balance'; end if;

  insert into public.sales_agent_commission_payouts(
    id,agent_auth_id,period_month,amount,paid_at,recorded_by,
    recorded_by_label,notes
  ) values (
    p_payout_id,p_agent_id,p_period_month,p_amount,
    transaction_timestamp(),v_actor,p_recorder_label,
    nullif(pg_catalog.btrim(p_notes),'')
  );
  return true;
end
$payout$;

-- Manager and the agent see monthly details scoped to their own business.
-- Entries represent recorded, reconciled actual receipts (and reversals).
create or replace function public.sales_agent_monthly_commission_report(
  p_agent_id uuid default null,p_month date default null
)
returns table(
  month date, customer_id uuid, customer_name text,
  net_collected numeric, commission_amount numeric,
  transaction_count bigint
)
language plpgsql stable security definer set search_path=''
as $monthly$
declare
  v_actor uuid:=auth.uid();
  v_agent uuid:=coalesce(p_agent_id,auth.uid());
  v_owner uuid;
begin
  if v_actor is null then raise exception 'not_authenticated'; end if;
  select owner_auth_id into v_owner from public.sales_agent_profiles
  where auth_user_id=v_agent;
  if v_owner is null then raise exception 'agent_not_found'; end if;
  if not exists(select 1 from public.sales_agent_managers m
      where m.auth_user_id=v_actor and m.owner_auth_id=v_owner)
     and not (v_actor=v_agent and exists(
       select 1 from public.sales_agent_profiles p
       where p.auth_user_id=v_agent and p.is_active=true))
  then raise exception 'not_authorized'; end if;
  if p_month is not null and extract(day from p_month)<>1
  then raise exception 'invalid_report_month'; end if;
  return query
  select pg_catalog.date_trunc('month',e.settled_on::timestamp)::date as month,
     o.customer_id,c.name::text,
     round(sum(e.net_collected),2)::numeric,
     round(sum(e.commission_amount),2)::numeric,
     count(*)::bigint
  from public.sales_agent_commission_entries e
  join public.orders o on o.id=e.order_id and o.user_id=v_owner
  join public.customers c on c.id=o.customer_id and c.user_id=v_owner
  where e.agent_auth_id=v_agent
    and (p_month is null or
       e.settled_on>=p_month and e.settled_on<(p_month+interval '1 month'))
  group by 1,o.customer_id,c.name
  order by 1 desc,c.name;
end
$monthly$;

revoke all on function public.sales_agent_commission_balance(uuid) from public,anon,authenticated;
revoke all on function public.sales_agent_reconcile_commissions(uuid) from public,anon,authenticated;
revoke all on function public.sales_agent_record_commission_payout(uuid,uuid,date,numeric,text,text) from public,anon,authenticated;
revoke all on function public.sales_agent_monthly_commission_report(uuid,date) from public,anon,authenticated;
grant execute on function public.sales_agent_commission_balance(uuid) to authenticated;
grant execute on function public.sales_agent_reconcile_commissions(uuid) to authenticated;
grant execute on function public.sales_agent_record_commission_payout(uuid,uuid,date,numeric,text,text) to authenticated;
grant execute on function public.sales_agent_monthly_commission_report(uuid,date) to authenticated;
commit;