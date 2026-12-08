do $guard$
declare f record;
begin
  for f in select p.oid::regprocedure as signature from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.prosecdef and p.proname in ('credit_note_confirm','credit_note_reserve','credit_note_resolve','credit_note_check_items','credit_note_return_lines','get_next_order_number','get_next_quote_number','link_portal_customer_on_signup','handle_new_portal_user') and has_function_privilege('anon',p.oid,'EXECUTE')
  loop
    execute format('grant execute on function %s to authenticated, service_role', f.signature);
    execute format('revoke execute on function %s from public, anon', f.signature);
  end loop;
end $guard$;
alter function public.get_next_order_number() set search_path = public, pg_temp;
alter function public.get_next_quote_number() set search_path = public, pg_temp;
