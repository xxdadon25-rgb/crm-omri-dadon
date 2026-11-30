-- LOCAL TEST DATABASE ONLY. NEVER APPLY THIS TO PRODUCTION.
--
-- supabase/schema.sql holds 18 tables, but three more were created out of band
-- in the Supabase dashboard and exist in no file in this repo:
--
--     credit_notes            -- the credit-note migrations ALTER it
--     customer_portal_access  -- the portal RPCs and price policies read it
--     staff_members           -- every supplier-quote policy is gated on it
--
-- Without them `supabase db reset` stops on the first migration that needs
-- one. These definitions are RECONSTRUCTED from what the migrations, the RPCs
-- and the application actually reference. They are good enough to exercise the
-- workflow locally and are NOT a description of production: a column
-- production has and nothing in this repo reads is absent here.
--
-- If a local test fails on a missing column, add it HERE. Never the other way
-- round.

-- ---------------------------------------------------------------------------
-- COLUMNS THAT EXIST ONLY IN PRODUCTION
--
-- These were added in the dashboard, so schema.sql does not have them and the
-- application breaks locally without them:
--
--   invoices.credited_at     set when a full credit is confirmed
--   invoices.credit_note_id  which credit note closed it
--   invoices.finbot_serial   the Finbot document this invoice was issued as
--   orders.agent             THE SALES AGENT — a text label, see the README
--   quotes.agent             the same label on a quote
-- ---------------------------------------------------------------------------
ALTER TABLE public.invoices
  ADD COLUMN IF NOT EXISTS credited_at    TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS credit_note_id UUID,
  ADD COLUMN IF NOT EXISTS finbot_serial  TEXT;

ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS agent TEXT;
ALTER TABLE public.quotes
  ADD COLUMN IF NOT EXISTS agent          TEXT,
  ADD COLUMN IF NOT EXISTS gross_total    NUMERIC,
  ADD COLUMN IF NOT EXISTS customer_notes TEXT,
  ADD COLUMN IF NOT EXISTS internal_notes TEXT,
  ADD COLUMN IF NOT EXISTS agent_notes    TEXT;

-- orders.fulfilled — the delivery flag. The staged sales-agent migration
-- 12_delivery_alert_sync builds its alert trigger on it and stops without it.
-- Boolean, exactly as tests/agent-db/00_fixture.sql:47 declares it.
ALTER TABLE public.orders ADD COLUMN IF NOT EXISTS fulfilled BOOLEAN;

-- Also created out of band, and written by the staged agent order RPCs.
-- Verified present in production.
ALTER TABLE public.orders
  ADD COLUMN IF NOT EXISTS gross_total        NUMERIC,
  ADD COLUMN IF NOT EXISTS discount_amount    NUMERIC,
  ADD COLUMN IF NOT EXISTS inventory_deducted BOOLEAN DEFAULT FALSE;

-- ---------------------------------------------------------------------------
-- THE LEGACY NUMBER COUNTERS
--
-- Two sequences and two SECURITY DEFINER wrappers that exist in production and
-- in no file here. Staged migration 24 hardens them and 26 replaces them, so
-- both stop on a schema that lacks them.
--
-- Copied from tests/agent-db/22_live_sequence_fixture.sql, which the CI
-- workflow describes as taken from live introspection — including the EXECUTE
-- grant to `anon`, which is the very thing stages 24 and 26 exist to remove.
-- Recreating that grant here is deliberate: without it the hardening has
-- nothing to harden and the local run would prove nothing.
-- ---------------------------------------------------------------------------
CREATE SEQUENCE IF NOT EXISTS public.order_number_seq START WITH 10000;
CREATE SEQUENCE IF NOT EXISTS public.quote_number_seq START WITH 20000;
GRANT USAGE, UPDATE ON SEQUENCE public.order_number_seq, public.quote_number_seq
  TO authenticated, anon;

CREATE OR REPLACE FUNCTION public.get_next_order_number()
RETURNS BIGINT LANGUAGE sql SECURITY DEFINER
AS $old_order$ SELECT nextval('order_number_seq'); $old_order$;

CREATE OR REPLACE FUNCTION public.get_next_quote_number()
RETURNS BIGINT LANGUAGE sql SECURITY DEFINER
AS $old_quote$ SELECT nextval('quote_number_seq'); $old_quote$;

GRANT EXECUTE ON FUNCTION public.get_next_order_number() TO authenticated, anon;
GRANT EXECUTE ON FUNCTION public.get_next_quote_number() TO authenticated, anon;

-- ---------------------------------------------------------------------------
-- credit_notes — the shape the Gate A and Gate B migrations expect to find.
-- Both of them then add their own columns on top, exactly as in production.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.credit_notes (
  id                          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id                     UUID NOT NULL,
  credit_note_number          TEXT UNIQUE,
  invoice_id                  UUID REFERENCES public.invoices(id),
  order_id                    UUID,
  customer_id                 UUID,
  items                       JSONB DEFAULT '[]'::jsonb,
  total                       NUMERIC,
  reason                      TEXT,
  external_credit_note_number TEXT,
  external_credit_note_url    TEXT,
  created_at                  TIMESTAMPTZ DEFAULT now(),
  created_by                  TEXT
);

ALTER TABLE public.credit_notes ENABLE ROW LEVEL SECURITY;

-- The owner reaches their own rows and nobody else's — the same rule every
-- other table in schema.sql uses, and the rule the RPCs were written against.
DROP POLICY IF EXISTS credit_notes_owner ON public.credit_notes;
CREATE POLICY credit_notes_owner ON public.credit_notes
  FOR ALL TO authenticated
  USING (user_id = auth.uid())
  WITH CHECK (user_id = auth.uid());

CREATE INDEX IF NOT EXISTS credit_notes_invoice_idx
  ON public.credit_notes (user_id, invoice_id);

-- ---------------------------------------------------------------------------
-- customer_portal_access — read by the portal RPCs and the customer-price
-- policies. add_portal_deleted_at.sql drops the NOT NULL on phone_or_email
-- and adds portal_deleted_at, so both start as the migration expects.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.customer_portal_access (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        UUID,
  customer_id    UUID REFERENCES public.customers(id),
  auth_user_id   UUID,
  phone_or_email TEXT NOT NULL,
  is_active      BOOLEAN DEFAULT true,
  created_at     TIMESTAMPTZ DEFAULT now()
);

ALTER TABLE public.customer_portal_access ENABLE ROW LEVEL SECURITY;

-- ---------------------------------------------------------------------------
-- staff_members — the gate on every supplier-quote policy. A row here means
-- "this auth user is staff"; the supplier-quote tables are readable only to
-- someone who has one.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.staff_members (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  auth_user_id UUID UNIQUE,
  name         TEXT,
  role         TEXT,
  created_at   TIMESTAMPTZ DEFAULT now()
);

ALTER TABLE public.staff_members ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS staff_members_self ON public.staff_members;
CREATE POLICY staff_members_self ON public.staff_members
  FOR SELECT TO authenticated
  USING (auth_user_id = auth.uid());
