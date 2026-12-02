-- STAGED ONLY. NOT APPLIED TO PRODUCTION.
--
-- THE ACCOUNTING CREDENTIAL COLUMNS, OUT OF A PUBLICLY READABLE TABLE.
--
-- ===========================================================================
-- THE AUDIT, read-only against production, 2026-12-02
-- ===========================================================================
-- THE EXPOSURE
--   public.business_settings carries public_read_business_settings as
--   `using (true)` for role public, and has_table_privilege('anon', …,
--   'SELECT') is true. api_url, api_key, api_secret and api_company_id sit in
--   that table, so anyone with the anon key — which ships in the browser
--   bundle — can select them.
--
-- EVERY READER AND WRITER, as found:
--   * src/pages/ApiSettings.jsx   — reads all four into a form, writes all
--                                   four. The only dedicated screen.
--   * src/pages/Settings.jsx      — the same four fields again, in the main
--                                   settings form, read and written.
--   * No other file under src/ touches them.
--   * No database function, view or trigger references them:
--       select count(*) from pg_proc … prosrc ilike '%api_secret%' → 0
--   * NO EDGE FUNCTION USES THEM. Invoice issuance is supabase/functions/
--     finbot-invoice, and it reads its credential from Deno.env.get(
--     "FINBOT_API_KEY") — a function secret, never this table. The other
--     functions use SUPABASE_SERVICE_ROLE_KEY and the Telegram secrets.
--
-- WHAT IS ACTUALLY IN THEM, in production right now:
--     api_key        → 0 rows non-empty
--     api_secret     → 0 rows non-empty
--     api_url        → 0 rows non-empty
--     api_company_id → 1 row  non-empty
--
--   So no secret is stored there today, and nothing can have leaked from
--   these columns in their current state. The one populated value is a
--   company identifier, not a credential.
--
-- WHY IT STILL MATTERS. The columns are wired to two screens that write
-- them. The moment the owner fills them in — which is what the screens are
-- for — a real secret becomes world-readable. This closes the door before
-- that happens rather than after.
--
-- WHY INVOICE ISSUANCE CANNOT BE INTERRUPTED BY THIS. It does not read these
-- columns, and this migration does not touch finbot-invoice, FINBOT_API_KEY,
-- or any function. There is no code path from an issued invoice to these
-- columns at all.
--
-- ===========================================================================
-- WHAT THIS MIGRATION DOES
-- ===========================================================================
--   1. Moves the four values into app_private.business_accounting_credentials
--      — the schema 32 created, which PostgREST does not serve and which anon
--      and authenticated have no usage on.
--   2. Empties the columns and keeps them empty with a trigger, exactly as 32
--      does for the profitability code, so a stale client saving either
--      settings form cannot put a credential back into a public table.
--   3. Gives the owner two RPCs: one to set them, one to read a MASKED view of
--      them, so the settings screens keep working without ever shipping a
--      secret to a browser again.
--
-- Requires 32 (for the app_private schema). Apply 32 first.
begin;

-- ---------------------------------------------------------------------------
-- 1. The store. Same three layers as 32: unexposed schema, no grant, RLS on
--    with no policies.
-- ---------------------------------------------------------------------------
create table if not exists app_private.business_accounting_credentials (
  user_id uuid primary key references auth.users(id) on delete cascade,
  api_url text,
  api_key text,
  api_secret text,
  api_company_id text,
  updated_at timestamptz not null default now()
);

alter table app_private.business_accounting_credentials
  enable row level security;
alter table app_private.business_accounting_credentials
  force row level security;
revoke all on table app_private.business_accounting_credentials
  from public, anon, authenticated;

comment on table app_private.business_accounting_credentials is
  'The accounting provider''s URL, key, secret and company id, per business '
  'owner. Moved out of public.business_settings, which anon can select. '
  'Reached only by the SECURITY DEFINER functions below and by the service '
  'role; never add a policy here.';

-- ---------------------------------------------------------------------------
-- 2. Carry whatever is there across FIRST, then empty the columns.
--
-- Today that is one company id and three empty strings, but the migration
-- must not depend on that: a value added between the audit and the apply is
-- carried too.
-- ---------------------------------------------------------------------------
insert into app_private.business_accounting_credentials
  (user_id, api_url, api_key, api_secret, api_company_id)
select bs.user_id,
       nullif(btrim(bs.api_url), ''),
       nullif(btrim(bs.api_key), ''),
       nullif(btrim(bs.api_secret), ''),
       nullif(btrim(bs.api_company_id), '')
from public.business_settings bs
where bs.user_id is not null
on conflict (user_id) do nothing;

update public.business_settings
   set api_url = null, api_key = null, api_secret = null, api_company_id = null
 where api_url is not null or api_key is not null
    or api_secret is not null or api_company_id is not null;

-- ---------------------------------------------------------------------------
-- 3. Keep them empty. A write is discarded, not refused, so an old client
--    saving the settings form does not start failing — it simply no longer
--    sets a credential this way.
--
-- 32 installed a trigger on this table for the profitability code. This
-- REPLACES that function with one that retires both, and the trigger name
-- from 32 is reused, so there is exactly one BEFORE trigger either way.
-- ---------------------------------------------------------------------------
create or replace function public.business_settings_retire_access_code()
returns trigger
language plpgsql
set search_path = ''
as $retire$
begin
  -- The profitability code lives, hashed, in app_private; the accounting
  -- credentials live there too. Neither belongs in a table anon can select.
  new.profitability_access_code := null;
  new.api_url := null;
  new.api_key := null;
  new.api_secret := null;
  new.api_company_id := null;
  return new;
end
$retire$;

drop trigger if exists business_settings_retire_access_code
  on public.business_settings;
create trigger business_settings_retire_access_code
  before insert or update on public.business_settings
  for each row execute function public.business_settings_retire_access_code();

comment on column public.business_settings.api_key is
  'RETIRED and always NULL. See app_private.business_accounting_credentials.';
comment on column public.business_settings.api_secret is
  'RETIRED and always NULL. See app_private.business_accounting_credentials.';
comment on column public.business_settings.api_company_id is
  'RETIRED and always NULL. See app_private.business_accounting_credentials.';
comment on column public.business_settings.api_url is
  'RETIRED and always NULL. See app_private.business_accounting_credentials.';

-- ---------------------------------------------------------------------------
-- 4. Setting them. The business owner only.
--
-- A null argument means "leave this one alone", so the screen can save the
-- URL without re-typing the secret. An empty string means "clear it", which
-- is the only way to remove one deliberately.
-- ---------------------------------------------------------------------------
create or replace function public.set_accounting_credentials(
  p_api_url text default null,
  p_api_key text default null,
  p_api_secret text default null,
  p_api_company_id text default null
)
returns jsonb
language plpgsql volatile security definer
set search_path = ''
as $set$
declare v_caller uuid := auth.uid();
begin
  if v_caller is null then raise exception 'not_authenticated'; end if;
  if not exists (select 1 from public.business_settings bs
                  where bs.user_id = v_caller)
  then return jsonb_build_object('ok', false, 'reason', 'not_a_business_owner'); end if;

  insert into app_private.business_accounting_credentials (user_id)
  values (v_caller)
  on conflict (user_id) do nothing;

  update app_private.business_accounting_credentials c
     set api_url = case when p_api_url is null then c.api_url
                        else nullif(btrim(p_api_url), '') end,
         api_key = case when p_api_key is null then c.api_key
                        else nullif(btrim(p_api_key), '') end,
         api_secret = case when p_api_secret is null then c.api_secret
                        else nullif(btrim(p_api_secret), '') end,
         api_company_id = case when p_api_company_id is null then c.api_company_id
                        else nullif(btrim(p_api_company_id), '') end,
         updated_at = now()
   where c.user_id = v_caller;

  return jsonb_build_object('ok', true);
end
$set$;

revoke all on function public.set_accounting_credentials(text, text, text, text)
  from public, anon, authenticated;
grant execute on function public.set_accounting_credentials(text, text, text, text)
  to authenticated;

-- ---------------------------------------------------------------------------
-- 5. Showing them. MASKED — the screens need to say whether a credential is
--    configured, not what it is.
--
-- The URL and the company id are returned in full: one is an endpoint the
-- owner typed and the other an account number at the provider, and the screen
-- displays the URL today. The key and the secret come back only as a yes or a
-- no plus the last four characters, which is enough to tell two keys apart and
-- not enough to use one.
-- ---------------------------------------------------------------------------
create or replace function public.get_accounting_credentials_masked()
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $get$
declare
  v_caller uuid := auth.uid();
  v_row app_private.business_accounting_credentials%rowtype;
begin
  if v_caller is null then raise exception 'not_authenticated'; end if;
  if not exists (select 1 from public.business_settings bs
                  where bs.user_id = v_caller)
  then return jsonb_build_object('ok', false, 'reason', 'not_a_business_owner'); end if;

  select * into v_row from app_private.business_accounting_credentials c
  where c.user_id = v_caller;

  return jsonb_build_object(
    'ok', true,
    'api_url', coalesce(v_row.api_url, ''),
    'api_company_id', coalesce(v_row.api_company_id, ''),
    'api_key_set', v_row.api_key is not null,
    'api_key_hint', case when v_row.api_key is null then ''
                         else right(v_row.api_key, 4) end,
    'api_secret_set', v_row.api_secret is not null,
    'api_secret_hint', case when v_row.api_secret is null then ''
                            else right(v_row.api_secret, 4) end);
end
$get$;

revoke all on function public.get_accounting_credentials_masked()
  from public, anon, authenticated;
grant execute on function public.get_accounting_credentials_masked()
  to authenticated;

comment on function public.get_accounting_credentials_masked() is
  'Whether each accounting credential is configured, plus the last four '
  'characters of the key and secret. Never the values: a browser has no use '
  'for them, and this table exists because the previous one could be read.';

commit;

-- ===========================================================================
-- ROLLBACK
-- ===========================================================================
-- THE ORDER MATTERS, AND THE OBVIOUS ORDER IS WRONG.
--
-- The trigger this migration installs nulls all four columns BEFORE every
-- insert and update. So an UPDATE that copies the stored values back into
-- business_settings while that trigger is live is silently nulled: the
-- statement succeeds, reports rows updated, and changes nothing. The trigger
-- has to come off first, and go back on afterwards — and all of it in ONE
-- transaction, or a failure halfway leaves the table with no trigger at all
-- and a window in which a client can write a credential into a publicly
-- readable column.
--
-- DDL is transactional in PostgreSQL, so dropping and recreating the trigger
-- inside the transaction is safe: the lock taken on business_settings holds
-- until commit, no concurrent writer sees the table without its trigger, and
-- a rollback puts the original trigger back untouched.
--
-- RUN AS A WHOLE. Copy from `begin;` to `commit;`.
--
--   begin;
--
--   -- 1. THE TRIGGER COMES OFF FIRST, or step 2 writes nothing. The function
--   --    is left in place: step 3 replaces its body, and dropping it here
--   --    would fail anyway while the trigger still depends on it.
--   drop trigger if exists business_settings_retire_access_code
--     on public.business_settings;
--
--   -- 2. The values go back where they were. This RE-EXPOSES them to anon,
--   --    which is what a rollback of this migration means.
--   update public.business_settings bs
--      set api_url = c.api_url,
--          api_key = c.api_key,
--          api_secret = c.api_secret,
--          api_company_id = c.api_company_id
--     from app_private.business_accounting_credentials c
--    where c.user_id = bs.user_id;
--
--   -- 3. 32's function, restored exactly: it retires the profitability code
--   --    and nothing else, so the four columns stay writable.
--   create or replace function public.business_settings_retire_access_code()
--   returns trigger
--   language plpgsql
--   set search_path = ''
--   as $retire$
--   begin
--     new.profitability_access_code := null;
--     return new;
--   end
--   $retire$;
--
--   -- 4. And back on, under the same name, so the profitability code is
--   --    still kept out of the public table from here on.
--   create trigger business_settings_retire_access_code
--     before insert or update on public.business_settings
--     for each row execute function public.business_settings_retire_access_code();
--
--   -- 5. Only this migration's own objects go. The profitability credential
--   --    store from 32 — app_private itself, business_private_settings,
--   --    profitability_code_attempts, the throttle helpers and the two
--   --    profitability RPCs — is NOT touched: 32 stands on its own, and
--   --    dropping the schema would take it with this.
--   drop function if exists public.get_accounting_credentials_masked();
--   drop function if exists
--     public.set_accounting_credentials(text, text, text, text);
--   drop table if exists app_private.business_accounting_credentials;
--
--   commit;
--
-- VERIFY, after committing:
--   select api_url, api_company_id,
--          api_key is not null as has_key, api_secret is not null as has_secret
--     from public.business_settings;                 -- the values are back
--   select tgname from pg_trigger t join pg_class c on c.oid = t.tgrelid
--    where c.relname = 'business_settings' and not t.tgisinternal;
--                                                    -- one trigger, restored
--   select to_regclass('app_private.business_private_settings');
--                                                    -- 32 is still there
--
-- THE SIMPLER PATH. If no api_key or api_secret is in use — and at the time of
-- writing both are empty in production — skip step 2 entirely and re-enter the
-- values through the API settings screen. Step 2 is only worth its risk when a
-- value exists that nobody has another copy of.
--
-- The frontend must roll back with this: a screen calling
-- get_accounting_credentials_masked would show nothing configured once the
-- function is gone.
--
-- ===========================================================================
-- CREDENTIAL ROTATION — PLANNED, NOT PERFORMED
-- ===========================================================================
-- Nothing is rotated by this migration, and nothing should be rotated before
-- the owner says so: a rotation that is not coordinated with the provider
-- stops invoice issuance.
--
-- WHAT THE EVIDENCE SAYS. api_key and api_secret are empty in production, so
-- there is no credential in these columns to have leaked, and no rotation is
-- required on account of this exposure.
--
-- WHAT THE EVIDENCE DOES NOT SAY. Whether a value was ever stored there in the
-- past and later cleared. That cannot be read from the current rows. If the
-- owner recalls ever saving a key or secret into the API settings screen, the
-- safe assumption is that it was world-readable for as long as it sat there,
-- and it should be treated as burned.
--
-- THE ORDER, when the owner decides to rotate:
--   1. Apply 32 and 33 and deploy the frontend, so a new value is never
--      written to a public table.
--   2. Issue the new credential at the provider, keeping the old one live.
--   3. Enter it through the API settings screen, which now writes through
--      set_accounting_credentials.
--   4. Issue ONE test invoice and confirm it reaches the provider.
--   5. Revoke the old credential at the provider.
--   6. FINBOT_API_KEY is a separate secret, held in the edge function's
--      environment and never in this table. It is not affected by this
--      exposure and is rotated through the Supabase dashboard, not here.
-- Steps 2 to 5 are the owner's to perform at the provider; none of them is
-- a database change.
