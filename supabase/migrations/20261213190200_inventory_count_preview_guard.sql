-- Reject stale confirmation when another device changed the saved count.
create function inventory_count_private.finalize_preview(p_session uuid,p_partial boolean,p_preview jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare actor uuid:=auth.uid(); expected jsonb;
begin
 if actor is null or not public.sales_agent_is_manager(actor) then raise exception 'manager_required'; end if;
 perform 1 from public.inventory_count_sessions where id=p_session and user_id=actor and status='draft' for update;
 if not found then raise exception 'count_not_open'; end if;
 select coalesce(jsonb_object_agg(product_id::text,counted_qty),'{}'::jsonb) into expected
 from public.inventory_count_lines where session_id=p_session and counted_qty is not null;
 if expected is distinct from p_preview then raise exception 'count_preview_changed'; end if;
 return inventory_count_private.perform('finalize',p_session,null,null,p_partial);
end $$;
revoke all on function inventory_count_private.finalize_preview(uuid,boolean,jsonb) from public,anon,authenticated;
grant execute on function inventory_count_private.finalize_preview(uuid,boolean,jsonb) to authenticated;
-- Keep existing generic RPC but finalization must go through preview guard.
create or replace function public.inventory_count_action(p_action text,p_session uuid default null,p_product uuid default null,p_qty numeric default null,p_partial boolean default false)
returns jsonb language plpgsql security invoker set search_path='' as $$
begin
 if p_action='finalize' then raise exception 'preview_required'; end if;
 return inventory_count_private.perform(p_action,p_session,p_product,p_qty,p_partial);
end $$;
create function public.inventory_count_finalize(p_session uuid,p_partial boolean,p_preview jsonb)
returns jsonb language sql security invoker set search_path='' as $$
 select inventory_count_private.finalize_preview(p_session,p_partial,p_preview)
$$;
revoke all on function public.inventory_count_finalize(uuid,boolean,jsonb) from public,anon,authenticated;
grant execute on function public.inventory_count_finalize(uuid,boolean,jsonb) to authenticated;
