-- Monthly control audit: additive only. Run in a transaction.
begin;
create table public.monthly_control_reports (
  user_id uuid not null,
  month date not null,
  ran_at timestamptz not null default now(),
  findings jsonb not null check (jsonb_typeof(findings)='array'),
  check_count integer not null,
  primary key(user_id,month)
);
alter table public.monthly_control_reports enable row level security;
revoke all on public.monthly_control_reports from public, anon, authenticated;
grant select on public.monthly_control_reports to authenticated;
grant select,insert on public.monthly_control_reports to service_role;
create policy monthly_owner_read on public.monthly_control_reports for select to authenticated using ((select auth.uid())=user_id and user_id='d959c2cc-d212-475d-bf85-35cb3090f6dd'::uuid);
create function public.run_monthly_control_report() returns jsonb
language plpgsql security invoker set search_path='' as $$
declare m date := date_trunc('month', now() at time zone 'Asia/Jerusalem')::date;
  result jsonb;
begin
  if exists(select 1 from public.monthly_control_reports where user_id='d959c2cc-d212-475d-bf85-35cb3090f6dd'::uuid and month=m) then
    return jsonb_build_object('ok',true,'already_exists',true,'month',m);
  end if;
  select coalesce(jsonb_agg(to_jsonb(f)), '[]'::jsonb) into result from (
with owner as (select 'd959c2cc-d212-475d-bf85-35cb3090f6dd'::uuid id),
p as (select * from public.products where user_id=(select id from owner)),
i as (select * from public.invoices where user_id=(select id from owner)),
o as (select * from public.orders where user_id=(select id from owner)),
c as (select * from public.customers where user_id=(select id from owner)),
q as (select * from public.quotes where user_id=(select id from owner)),
cn as (select * from public.credit_notes where user_id=(select id from owner)),
pay as (select * from public.payments where user_id=(select id from owner)),
e as (select * from public.expenses where user_id=(select id from owner)),
credits as (select invoice_id,sum(round(abs(coalesce(total,0))*100)) amount from cn where finbot_status='confirmed' or (finbot_status is null and nullif(trim(external_credit_note_number),'') is not null) group by invoice_id),
paid as (select invoice_id,sum(round(abs(coalesce(amount,0))*100)) amount from pay where status='אושר' group by invoice_id),
positions as (select i.*,round(abs(coalesce(i.total,0))*100)-least(round(abs(coalesce(i.total,0))*100),coalesce(credits.amount,case when i.credited_at is not null or i.credit_note_id is not null then round(abs(coalesce(i.total,0))*100) else 0 end))-round(abs(coalesce(i.paid_amount,0))*100) balance,coalesce(paid.amount,0) payment_sum,coalesce(credits.amount,0) credit_sum from i left join credits on credits.invoice_id=i.id left join paid on paid.invoice_id=i.id),
findings as (
select 'blocked_orders' code,'review' severity,c.id::text ref,c.name label,concat(count(*),' הזמנות פתוחות; בדוק אם החסימה מכוונת') detail from c join o on o.customer_id=c.id where c.is_blocked and o.status not in ('הושלם','בוטל') group by c.id,c.name
union all select 'high_debt','review',c.id::text,c.name,concat('חוב פתוח ',sum(greatest(positions.balance,0))/100) from c join positions on positions.customer_id=c.id where c.is_blocked is not true group by c.id,c.name having sum(greatest(positions.balance,0))>500000
union all 
select 'stock_negative','high',id::text,name,quantity::text from p where quantity<0
union all select 'missing_price','review',id::text,name,concat('מק״ט ',sku,': קנייה ',coalesce(buy_price::text,'חסר'),', מכירה ',coalesce(sell_price::text,'חסר')) from p where is_active is true and (coalesce(buy_price,0)<=0 or coalesce(sell_price,0)<=0)
union all select 'price_margin','high',id::text,name,concat(buy_price,' / ',sell_price) from p where buy_price>0 and sell_price>0 and buy_price>=sell_price
union all select 'stock_delivery','review',id::text,concat('הזמנה ',order_number,' – ',customer_name),'סופקה ללא ניכוי מלאי; ייתכן חריג מאושר' from o where fulfilled and inventory_deducted is not true
union all select 'stock_reverse','review',id::text,concat('הזמנה ',order_number,' – ',customer_name),'נוכה מלאי אך לא סופקה' from o where fulfilled is not true and inventory_deducted
union all select 'payment_mirror','review',id::text,concat('חשבונית ',coalesce(external_invoice_number,invoice_number::text),' – ',customer_name),concat('שולם רשום ',paid_amount,'; תשלומים מאושרים ',payment_sum/100) from positions where abs(round(abs(coalesce(paid_amount,0))*100)-payment_sum)>1
union all select 'credit_excess','high',id::text,concat('חשבונית ',coalesce(external_invoice_number,invoice_number::text),' – ',customer_name),concat('זיכויים ',credit_sum/100,' מול ',total) from positions where credit_sum>round(abs(coalesce(total,0))*100)+1
union all select 'credit_unsettled','high',id::text,concat('זיכוי ',coalesce(credit_note_number,id::text)),coalesce(finbot_status,'לא ידוע') from cn where finbot_status in ('pending','uncertain','failed')
union all select 'paid_balance','review',id::text,concat('חשבונית ',coalesce(external_invoice_number,invoice_number::text),' – ',customer_name),concat('שולם אך נותר חוב ',balance/100) from positions where payment_status='שולם' and balance>1
union all select 'payment_orphan','high',pay.id::text,coalesce(pay.customer_name,'תשלום'),concat('חשבונית חסרה: ',pay.invoice_number) from pay where invoice_id is not null and not exists(select 1 from i where i.id=pay.invoice_id)
union all select 'credit_orphan','high',cn.id::text,concat('זיכוי ',cn.credit_note_number),'חשבונית מקור חסרה' from cn where invoice_id is not null and not exists(select 1 from i where i.id=cn.invoice_id)
union all select 'quote_status','review',q.id::text,concat('הצעה ',quote_number,' – ',customer_name),'הומרה אך סטטוס לא עודכן' from q where status in ('טיוטה','ממתין לאישור') and exists(select 1 from o where o.quote_id=q.id)
union all select 'order_product','high',concat(o.id,':',j->>'product_id'),concat('הזמנה ',order_number,' – ',customer_name),coalesce(j->>'name',j->>'product_name',j->>'product_id') from o cross join lateral jsonb_array_elements(case when jsonb_typeof(o.items)='array' then o.items else '[]'::jsonb end) j where status not in ('הושלם','בוטל') and nullif(j->>'product_id','') is not null and not exists(select 1 from p where p.id::text=j->>'product_id')
union all select 'duplicate_order','review',order_number::text,concat('הזמנה ',order_number),concat(count(*),' רשומות') from o where order_number is not null group by order_number having count(*)>1
union all select 'duplicate_invoice','high',external_invoice_number,concat('חשבונית חיצונית ',external_invoice_number),concat(count(*),' רשומות') from i where nullif(trim(external_invoice_number),'') is not null group by external_invoice_number having count(*)>1
union all select 'expense_total','review',id::text,coalesce(payee,'הוצאה'),concat('נטו + מע״מ ',coalesce(amount_net,0)+coalesce(vat_amount,0),' מול ברוטו ',amount_gross) from e where amount_gross is not null and abs(coalesce(amount_net,0)+coalesce(vat_amount,0)-amount_gross)>0.02
union all select 'agent_commission','review',a.id::text,concat('עמלה ',a.settled_on),concat('עמלה ',a.commission_amount,' מול בסיס ',a.net_collected,' × ',a.commission_pct,'%') from public.sales_agent_commission_entries a join public.sales_agent_profiles s on s.auth_user_id=a.agent_auth_id where s.owner_auth_id=(select id from owner) and abs(a.commission_amount-a.net_collected*a.commission_pct/100)>0.02
union all select 'portal_link','high',po.id::text,concat('הזמנת פורטל ',po.created_at::date),'הזמנה מקושרת חסרה' from public.portal_orders po join c on c.id=po.customer_id where po.linked_order_id is not null and not exists(select 1 from o where o.id=po.linked_order_id)
)
select code,severity,ref,label,detail from findings order by severity,code,ref
  ) f;
  insert into public.monthly_control_reports(user_id,month,findings,check_count)
  values ('d959c2cc-d212-475d-bf85-35cb3090f6dd'::uuid,m,result,20) on conflict(user_id,month) do nothing;
  return jsonb_build_object('ok',true,'month',m,'count',jsonb_array_length(result));
end;
$$;
revoke all on function public.run_monthly_control_report() from public, anon, authenticated;
grant execute on function public.run_monthly_control_report() to service_role;
commit;
