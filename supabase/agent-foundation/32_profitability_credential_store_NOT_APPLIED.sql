-- STAGED ONLY. NOT APPLIED TO PRODUCTION.
--
-- THE PROFITABILITY CODE IS PUBLICLY READABLE TODAY.
--
-- WHAT WAS FOUND IN PRODUCTION
--   public.business_settings carries a SELECT policy
--       public_read_business_settings   roles={public}   using (true)
--   and both anon and authenticated hold the SELECT grant. Verified:
--       has_table_privilege('anon','public.business_settings','SELECT') = true
--
--   The table holds profitability_access_code. So the code that is supposed to
--   withhold every document's cost and margin can be read, in one request,
--   with the anon key that ships in the browser bundle. Checking it on the
--   server against that same column is theatre: the caller can read the
--   expected answer first.
--
--   THE SAME POLICY ALSO EXPOSES api_key, api_secret and api_company_id — the
--   accounting-provider credentials. That is a separate and larger problem
--   than this migration's subject, it needs the owner's decision about the
--   integration, and it is deliberately NOT changed here. It is reported, not
--   silently rewritten. See the note at the bottom.
--
-- WHAT THIS MIGRATION DOES
--   1. A private credential store in a schema the API does not expose at all:
--      app_private. PostgREST serves only the schemas Supabase is configured
--      to expose (public, graphql_public), and `usage` on app_private is
--      revoked from anon and authenticated on top of that. RLS is enabled with
--      NO policies as a third layer. Only the SECURITY DEFINER functions below
--      reach these tables, and they decide for themselves.
--   2. The code is kept as a bcrypt hash, so the store does not hold the
--      secret either. Nothing in the database can tell anyone the code; it can
--      only say yes or no to one that is offered.
--   3. The existing code is carried across, hashed, before anything else
--      changes — so the code the owner uses today keeps working.
--   4. The plaintext column is then emptied and a trigger keeps it empty, so
--      a stale client that writes a code back cannot re-expose one.
--   5. Rate limiting: ten wrong answers per caller per fifteen minutes, after
--      which the function refuses to look at a code at all. A four-character
--      code is otherwise ten thousand requests away from anyone.
--
-- WHAT IS DELIBERATELY UNCHANGED
--   public_read_business_settings itself. Every public page — the quote, order,
--   invoice and credit-note PDF views — and the customer portal read the
--   business identity through it, and the PDF edge functions select a fixed
--   column list from it with the service role. Narrowing that policy is a
--   separate change with its own blast radius; emptying the secret column
--   achieves the same end for this credential without touching any of them.
--
-- Requires: business_settings, pgcrypto (present, in schema extensions),
-- 01_schema for the agent profiles used by the agent-facing verifier.
begin;

-- ---------------------------------------------------------------------------
-- 1. The store, in a schema no API request can reach.
--
-- Three independent layers, because one of them being misconfigured later
-- should not be enough: the schema is not exposed by PostgREST, `usage` on it
-- is revoked from the API roles, and RLS is on with no policies.
-- ---------------------------------------------------------------------------
create schema if not exists app_private;

revoke all on schema app_private from public, anon, authenticated;
grant usage on schema app_private to postgres, service_role;

comment on schema app_private is
  'Server-side only. Not exposed through PostgREST and not granted to anon or '
  'authenticated: reached solely by SECURITY DEFINER functions in public.';

create table if not exists app_private.business_private_settings (
  user_id uuid primary key references auth.users(id) on delete cascade,
  profitability_code_hash text,
  updated_at timestamptz not null default now()
);

alter table app_private.business_private_settings enable row level security;
alter table app_private.business_private_settings force row level security;

revoke all on table app_private.business_private_settings from public, anon, authenticated;

comment on table app_private.business_private_settings is
  'Private per-owner credentials. RLS is on with NO policies, and no role '
  'holds a grant: it is reachable only through the SECURITY DEFINER functions '
  'in this migration. Never add a policy here — a credential that an API '
  'request can select is not a credential.';

-- ---------------------------------------------------------------------------
-- 2. Failed attempts, so a short code cannot simply be guessed.
--
-- One row per caller. Only failures are counted: a correct code resets the
-- window, so ordinary use never accumulates.
-- ---------------------------------------------------------------------------
create table if not exists app_private.profitability_code_attempts (
  actor_auth_id uuid primary key references auth.users(id) on delete cascade,
  failed_count integer not null default 0,
  window_started_at timestamptz not null default now(),
  last_failed_at timestamptz
);

alter table app_private.profitability_code_attempts enable row level security;
alter table app_private.profitability_code_attempts force row level security;
revoke all on table app_private.profitability_code_attempts from public, anon, authenticated;

comment on table app_private.profitability_code_attempts is
  'Wrong profitability-code answers per caller. Written only by '
  'public.verify_profitability_access_code. Not readable through the API: a '
  'caller learning its own remaining attempts is a hint it does not need.';

-- ---------------------------------------------------------------------------
-- 3. Carry the existing code across FIRST, hashed.
--
-- The screens treat a blank code as '1234', so a business that never set one
-- gets that same effective code here and nothing changes for it either.
-- ---------------------------------------------------------------------------
insert into app_private.business_private_settings (user_id, profitability_code_hash)
select bs.user_id,
       extensions.crypt(
         coalesce(nullif(btrim(bs.profitability_access_code), ''), '1234'),
         extensions.gen_salt('bf'))
from public.business_settings bs
where bs.user_id is not null
on conflict (user_id) do nothing;

-- ---------------------------------------------------------------------------
-- 3b. THE THROTTLE, AS TWO FUNCTIONS BOTH SIDES SHARE.
--
-- WHY A FAILURE MAY NOT BE RAISED. `raise exception` aborts the transaction,
-- and PostgREST wraps a request in one — so a function that recorded a wrong
-- answer and then raised would have the record rolled back with everything
-- else, and the counter would never move. Ten thousand guesses would each cost
-- nothing.
--
-- So nothing below raises on a wrong code. The attempt is recorded, the
-- function RETURNS a denial, and the caller treats that as a refusal. Only
-- being locked out raises, and that happens before any write.
-- ---------------------------------------------------------------------------
create or replace function app_private.profitability_attempts_guard(
  p_actor uuid
)
returns void
language plpgsql volatile
set search_path = ''
as $guard$
declare v_attempt app_private.profitability_code_attempts%rowtype;
begin
  select * into v_attempt
  from app_private.profitability_code_attempts a
  where a.actor_auth_id = p_actor
  for update;

  -- Ten failures inside the window and the function stops looking at codes
  -- at all. Raised BEFORE anything is written, so there is nothing to lose.
  if found and v_attempt.window_started_at > now() - interval '15 minutes'
     and v_attempt.failed_count >= 10
  then raise exception 'too_many_attempts'; end if;
end
$guard$;

create or replace function app_private.profitability_attempt_failed(
  p_actor uuid
)
returns void
language plpgsql volatile
set search_path = ''
as $failed$
begin
  insert into app_private.profitability_code_attempts
    (actor_auth_id, failed_count, window_started_at, last_failed_at)
  values (p_actor, 1, now(), now())
  on conflict (actor_auth_id) do update
    set failed_count = case
          when app_private.profitability_code_attempts.window_started_at
                 > now() - interval '15 minutes'
          then app_private.profitability_code_attempts.failed_count + 1
          else 1 end,
        window_started_at = case
          when app_private.profitability_code_attempts.window_started_at
                 > now() - interval '15 minutes'
          then app_private.profitability_code_attempts.window_started_at
          else now() end,
        last_failed_at = now();
end
$failed$;

create or replace function app_private.profitability_attempts_clear(
  p_actor uuid
)
returns void
language plpgsql volatile
set search_path = ''
as $clear$
begin
  delete from app_private.profitability_code_attempts
   where actor_auth_id = p_actor;
end
$clear$;

-- ---------------------------------------------------------------------------
-- 4. Setting a new code. The owner only; never an agent, never anon.
--
-- The CURRENT code is required, exactly as the Settings screen asks for it
-- today — but it is now checked here rather than against a column the caller
-- could have read.
-- ---------------------------------------------------------------------------
create or replace function public.set_profitability_access_code(
  p_current_code text,
  p_new_code text
)
-- A DENIAL IS A RETURN VALUE, NOT AN EXCEPTION. A wrong current code is a
-- failed attempt and must stay recorded; raising would roll the record back.
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $set$
declare
  v_caller uuid := auth.uid();
  v_hash text;
begin
  if v_caller is null then raise exception 'not_authenticated'; end if;

  -- Only the owner of a business_settings row sets that business's code. An
  -- agent has no row of its own, so it is refused here. Not an attempt: it is
  -- not a guess at a code.
  if not exists (select 1 from public.business_settings bs
                  where bs.user_id = v_caller)
  then return jsonb_build_object('ok', false, 'reason', 'not_a_business_owner'); end if;

  if p_new_code is null or length(btrim(p_new_code)) < 4
     or length(btrim(p_new_code)) > 64
  then return jsonb_build_object('ok', false, 'reason', 'invalid_new_code'); end if;

  -- CHANGING THE CODE IS RATE LIMITED TOO. It takes the current code, so it is
  -- another way to guess it, and it shares the one counter — ten failures
  -- across both paths, not ten each.
  perform app_private.profitability_attempts_guard(v_caller);

  select ps.profitability_code_hash into v_hash
  from app_private.business_private_settings ps where ps.user_id = v_caller;

  -- A business with no stored hash yet is in the state this migration seeds,
  -- so this cannot be used to set a first code without knowing the old one.
  if v_hash is null
  then return jsonb_build_object('ok', false, 'reason', 'code_not_initialised'); end if;

  if p_current_code is null
     or extensions.crypt(p_current_code, v_hash) <> v_hash then
    perform app_private.profitability_attempt_failed(v_caller);
    return jsonb_build_object('ok', false, 'reason', 'profitability_code_invalid');
  end if;

  perform app_private.profitability_attempts_clear(v_caller);

  update app_private.business_private_settings
     set profitability_code_hash =
           extensions.crypt(btrim(p_new_code), extensions.gen_salt('bf')),
         updated_at = now()
   where user_id = v_caller;

  -- Keep the public column empty whatever the client sends.
  update public.business_settings set profitability_access_code = null
   where user_id = v_caller;

  return jsonb_build_object('ok', true);
end
$set$;

-- The helpers are app_private, so no API role can call them directly even
-- though they are volatile.
revoke all on function app_private.profitability_attempts_guard(uuid),
  app_private.profitability_attempt_failed(uuid),
  app_private.profitability_attempts_clear(uuid)
  from public, anon, authenticated;

revoke all on function public.set_profitability_access_code(text, text)
  from public, anon, authenticated;
grant execute on function public.set_profitability_access_code(text, text)
  to authenticated;

-- ---------------------------------------------------------------------------
-- 5. Answering a code. Yes or no, rate limited, and it never says more.
--
-- p_owner is the business whose code is being offered: the caller's own, or —
-- for an agent — the owner the agent's active profile names. Resolved here;
-- a caller cannot nominate someone else's business.
-- ---------------------------------------------------------------------------
create or replace function public.verify_profitability_access_code(
  p_code text
)
returns boolean
language plpgsql volatile security definer
set search_path = ''
as $verify$
declare
  v_caller uuid := auth.uid();
  v_owner uuid;
  v_hash text;
  v_ok boolean;
begin
  if v_caller is null then raise exception 'not_authenticated'; end if;

  -- WHOSE CODE. The caller's own business, or the business of the agent
  -- profile that belongs to the caller. Nothing else resolves.
  select bs.user_id into v_owner
  from public.business_settings bs where bs.user_id = v_caller;

  if v_owner is null then
    select ap.owner_auth_id into v_owner
    from public.sales_agent_profiles ap
    where ap.auth_user_id = v_caller and ap.is_active = true;
  end if;
  -- A MANAGER WHO IS NOT THE BUSINESS OWNER. There is one manager today and
  -- it is the owner, so this changes nothing now — but a second staff account
  -- added later must not silently lose profitability on every screen.
  if v_owner is null then
    select m.owner_auth_id into v_owner
    from public.sales_agent_managers m
    where m.auth_user_id = v_caller
    limit 1;
  end if;
  if v_owner is null then raise exception 'no_business_context'; end if;

  -- THE THROTTLE, BEFORE THE COMPARISON. Ten failures in fifteen minutes and
  -- the function stops answering, so a four-character code is not simply
  -- enumerated. The window is per caller, which is the identity an attacker
  -- would have to keep creating to get past it. Shared with the code-change
  -- path: ten failures across both, not ten each.
  perform app_private.profitability_attempts_guard(v_caller);

  select ps.profitability_code_hash into v_hash
  from app_private.business_private_settings ps where ps.user_id = v_owner;
  if v_hash is null then raise exception 'code_not_initialised'; end if;

  v_ok := p_code is not null and extensions.crypt(p_code, v_hash) = v_hash;

  if v_ok then
    -- A correct answer clears the record: ordinary use never accumulates.
    perform app_private.profitability_attempts_clear(v_caller);
    return true;
  end if;

  -- RECORDED AND RETURNED, NEVER RAISED. See 3b: an exception here would roll
  -- the record back with the transaction and the counter would never move.
  perform app_private.profitability_attempt_failed(v_caller);
  return false;
end
$verify$;

revoke all on function public.verify_profitability_access_code(text)
  from public, anon, authenticated;
grant execute on function public.verify_profitability_access_code(text)
  to authenticated;

comment on function public.verify_profitability_access_code(text) is
  'Yes or no to one offered profitability code, for the caller''s own '
  'business or the business its active agent profile names. Rate limited to '
  'ten failures per caller per fifteen minutes. Never returns the code, and '
  'never says which part was wrong.';

-- ---------------------------------------------------------------------------
-- 6. Empty the plaintext column, and keep it empty.
--
-- The column is kept rather than dropped: the Settings and API-settings
-- screens write whole rows, and a dropped column would fail those updates
-- until every client is redeployed. The trigger makes a write to it a no-op,
-- so an old client cannot put a readable code back.
-- ---------------------------------------------------------------------------
update public.business_settings set profitability_access_code = null
 where profitability_access_code is not null;

create or replace function public.business_settings_retire_access_code()
returns trigger
language plpgsql
set search_path = ''
as $retire$
begin
  -- The code now lives, hashed, in business_private_settings. Silently
  -- discarded rather than refused: a stale client saving the Settings form
  -- must not start failing, it just no longer sets a code this way.
  new.profitability_access_code := null;
  return new;
end
$retire$;

drop trigger if exists business_settings_retire_access_code
  on public.business_settings;
create trigger business_settings_retire_access_code
  before insert or update on public.business_settings
  for each row execute function public.business_settings_retire_access_code();

comment on column public.business_settings.profitability_access_code is
  'RETIRED and always NULL. This table is readable by anon through '
  'public_read_business_settings, so a code here is public. The real one is a '
  'bcrypt hash in business_private_settings; use '
  'verify_profitability_access_code / set_profitability_access_code.';

commit;

-- ===========================================================================
-- ROLLBACK
-- ===========================================================================
-- The owner's code is NOT recoverable from the hash, so a rollback must set a
-- known one. Replace '1234' below with the code the owner wants restored.
--
--   begin;
--   drop trigger if exists business_settings_retire_access_code
--     on public.business_settings;
--   drop function if exists public.business_settings_retire_access_code();
--   update public.business_settings set profitability_access_code = '1234'
--    where user_id is not null;          -- re-exposes it to anon, as before
--   drop function if exists public.verify_profitability_access_code(text);
--   drop function if exists public.set_profitability_access_code(text, text);
--   drop table if exists app_private.profitability_code_attempts;
--   drop table if exists app_private.business_private_settings;
--   commit;
--
-- Frontend callers must be rolled back together with this: after the rollback
-- the verifier no longer exists, and a screen that asks for it would refuse
-- every code.
--
-- ===========================================================================
-- STILL OPEN, FOR THE OWNER TO DECIDE — NOT CHANGED HERE
-- ===========================================================================
-- public_read_business_settings (roles={public}, using true) also exposes
-- api_key, api_secret and api_company_id to anyone holding the anon key. They
-- are the accounting-provider credentials, they are not part of this
-- credential's story, and moving them touches the invoice integration and the
-- API settings screen. The options, for a separate change:
--
--   a. move them into business_private_settings as well, and have the invoice
--      functions read them with the service role (they already run with it);
--   b. keep them where they are and narrow public_read_business_settings to
--      the identity columns the public pages actually need — business_name,
--      email, address, phone, tax_id, logo_url — which means replacing the
--      policy with a view or a column-level grant, since RLS cannot restrict
--      columns;
--   c. rotate them at the provider and treat the current values as burned.
--
-- (a) and (c) together are the only combination that assumes the current
-- values may already be known.
