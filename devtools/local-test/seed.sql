-- FICTIONAL TEST DATA FOR THE LOCAL DATABASE ONLY.
--
-- Every name, number, phone and address here is invented. Nothing is copied
-- from production, and this file is never applied to it.
--
-- Call it with the two auth user ids the setup script created:
--   psql -v manager=<uuid> -v agent=<uuid> -f seed.sql
--
-- WHY EVERYTHING BELONGS TO THE MANAGER
-- Every table in this CRM is scoped by user_id, and its RLS policy is
-- "user_id = auth.uid()". A second login is therefore a SEPARATE, EMPTY
-- workspace, not a different view of the same data. The agent account is
-- created and seeded with nothing on purpose: that isolation is itself one of
-- the things the workflow run checks, and it is the honest state of the
-- feature as it exists today. The sales agent is a LABEL on an order, not a
-- login. See README.md.

BEGIN;

-- ---------------------------------------------------------------------------
-- Customers
-- ---------------------------------------------------------------------------
INSERT INTO public.customers (id, user_id, name, customer_type, crm_status,
                              contact_person, phone, email, address, city,
                              tax_id, payment_terms, discount_percent)
VALUES
  ('11111111-1111-4111-8111-000000000001', :'manager', 'מכולת הדקל בע״מ', 'עסקי',
   'לקוח פעיל', 'רונית בר', '03-5550101', 'ronit@dekel.test',
   'הדקל 12', 'תל אביב', '512345678', 'שוטף+30', 0),
  ('11111111-1111-4111-8111-000000000002', :'manager', 'קיוסק גלי', 'עסקי',
   'לקוח פעיל', 'גלי נוה', '04-5550202', 'gali@gali.test',
   'הים 3', 'חיפה', '523456789', 'שוטף+60', 2.5),
  ('11111111-1111-4111-8111-000000000003', :'manager', 'אולמי שדות', 'עסקי',
   'ליד חדש', 'שי שדות', '08-5550303', 'shai@sadot.test',
   'השדרה 44', 'באר שבע', '534567890', 'מזומן', 0)
ON CONFLICT (id) DO NOTHING;

-- ---------------------------------------------------------------------------
-- Products. Quantities are deliberately small so a credit's stock return is
-- visible at a glance.
-- ---------------------------------------------------------------------------
INSERT INTO public.products (id, user_id, name, sku, category, buy_price,
                             sell_price, quantity, min_quantity, unit)
VALUES
  ('22222222-2222-4222-8222-000000000001', :'manager', 'שתייה קלה 1.5 ליטר',
   'DRK-1500', 'שתייה', 3.20, 5.50, 120, 24, 'יחידה'),
  ('22222222-2222-4222-8222-000000000002', :'manager', 'חטיף מלוח 60 גרם',
   'SNK-060', 'חטיפים', 1.80, 3.20, 240, 48, 'יחידה'),
  ('22222222-2222-4222-8222-000000000003', :'manager', 'קרטון מפיות 24 יחידות',
   'PPR-024', 'חד פעמי', 18.00, 29.90, 40, 10, 'קרטון')
ON CONFLICT (id) DO NOTHING;

-- ---------------------------------------------------------------------------
-- Orders, one per agent.
--
-- THE AGENT LABELS ARE NOT INVENTED, and they are the only values here that
-- are not. The dropdowns in OrderCreateModal, QuoteEditor and Reports are
-- hardcoded lists of exactly these two strings, so an order seeded with any
-- other agent could not be reproduced through the UI and would never match the
-- report filter. Changing those lists would be changing application code.
-- ---------------------------------------------------------------------------
INSERT INTO public.orders (id, user_id, order_number, customer_id, customer_name,
                           date, delivery_date, items, subtotal, vat_rate,
                           vat_amount, total, status, agent, inventory_processed)
VALUES
  ('33333333-3333-4333-8333-000000000001', :'manager', 9001,
   '11111111-1111-4111-8111-000000000001', 'מכולת הדקל בע״מ',
   current_date - 9, current_date - 7,
   '[{"product_id":"22222222-2222-4222-8222-000000000001","name":"שתייה קלה 1.5 ליטר","quantity":24,"unit_price":5.50,"total":132.00,"buy_price":3.20,"buy_level":"unit","price_basis":"catalog_same_sold_unit_v1","packaging":{"product_id":"22222222-2222-4222-8222-000000000001","units_per_pack":6,"packs_per_carton":4,"buy_price_level":"carton"}},
     {"product_id":"22222222-2222-4222-8222-000000000002","name":"חטיף מלוח 60 גרם","quantity":48,"unit_price":3.20,"total":153.60,"buy_price":1.80}]'::jsonb,
   285.60, 18, 51.41, 337.01, 'הושלם', 'עומרי דדון', true),
  ('33333333-3333-4333-8333-000000000002', :'manager', 9002,
   '11111111-1111-4111-8111-000000000002', 'קיוסק גלי',
   current_date - 4, current_date - 2,
   '[{"product_id":"22222222-2222-4222-8222-000000000003","name":"קרטון מפיות 24 יחידות","quantity":5,"unit_price":29.90,"total":149.50,"buy_price":18.00}]'::jsonb,
   149.50, 18, 26.91, 176.41, 'הושלם', 'בן אסידו', true),
  ('33333333-3333-4333-8333-000000000003', :'manager', 9003,
   '11111111-1111-4111-8111-000000000003', 'אולמי שדות',
   current_date - 1, current_date + 2,
   '[{"product_id":"22222222-2222-4222-8222-000000000001","name":"שתייה קלה 1.5 ליטר","quantity":12,"unit_price":5.50,"total":66.00}]'::jsonb,
   66.00, 18, 11.88, 77.88, 'ממתין לאישור', 'עומרי דדון', false)
ON CONFLICT (id) DO NOTHING;

-- ---------------------------------------------------------------------------
-- Invoices. One fully paid, one partly paid, one untouched — enough for the
-- debt and statement screens to have something to show, and for a credit to
-- have somewhere to land.
-- ---------------------------------------------------------------------------
INSERT INTO public.invoices (id, user_id, invoice_number, order_id, customer_id,
                             customer_name, customer_tax_id, date, due_date,
                             items, subtotal, vat_rate, vat_amount, total,
                             paid_amount, payment_status, finbot_serial)
VALUES
  ('44444444-4444-4444-8444-000000000001', :'manager', 9101,
   '33333333-3333-4333-8333-000000000001',
   '11111111-1111-4111-8111-000000000001', 'מכולת הדקל בע״מ', '512345678',
   current_date - 7, current_date + 23,
   '[{"product_id":"22222222-2222-4222-8222-000000000001","name":"שתייה קלה 1.5 ליטר","quantity":24,"unit_price":5.50,"total":132.00,"buy_price":3.20,"buy_level":"unit","price_basis":"catalog_same_sold_unit_v1","packaging":{"product_id":"22222222-2222-4222-8222-000000000001","units_per_pack":6,"packs_per_carton":4,"buy_price_level":"carton"}},
     {"product_id":"22222222-2222-4222-8222-000000000002","name":"חטיף מלוח 60 גרם","quantity":48,"unit_price":3.20,"total":153.60,"buy_price":1.80}]'::jsonb,
   285.60, 18, 51.41, 337.01, 337.01, 'שולם', 'TEST-9101'),
  ('44444444-4444-4444-8444-000000000002', :'manager', 9102,
   '33333333-3333-4333-8333-000000000002',
   '11111111-1111-4111-8111-000000000002', 'קיוסק גלי', '523456789',
   current_date - 2, current_date + 58,
   '[{"product_id":"22222222-2222-4222-8222-000000000003","name":"קרטון מפיות 24 יחידות","quantity":5,"unit_price":29.90,"total":149.50,"buy_price":18.00}]'::jsonb,
   149.50, 18, 26.91, 176.41, 76.41, 'שולם חלקית', 'TEST-9102')
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.payments (id, user_id, invoice_id, invoice_number, customer_id,
                             customer_name, amount, payment_method, payment_date,
                             reference, status)
VALUES
  ('55555555-5555-4555-8555-000000000001', :'manager',
   '44444444-4444-4444-8444-000000000001', 9101,
   '11111111-1111-4111-8111-000000000001', 'מכולת הדקל בע״מ',
   337.01, 'העברה בנקאית', current_date - 5, 'TEST-TRN-1', 'שולם'),
  ('55555555-5555-4555-8555-000000000002', :'manager',
   '44444444-4444-4444-8444-000000000002', 9102,
   '11111111-1111-4111-8111-000000000002', 'קיוסק גלי',
   76.41, 'מזומן', current_date - 1, 'TEST-CSH-1', 'שולם')
ON CONFLICT (id) DO NOTHING;

-- No credit notes are seeded. The workflow run creates one, which is the point.

COMMIT;

SELECT 'customers' AS t, count(*) FROM public.customers WHERE user_id = :'manager'
UNION ALL SELECT 'products', count(*) FROM public.products WHERE user_id = :'manager'
UNION ALL SELECT 'orders',   count(*) FROM public.orders   WHERE user_id = :'manager'
UNION ALL SELECT 'invoices', count(*) FROM public.invoices WHERE user_id = :'manager'
UNION ALL SELECT 'payments', count(*) FROM public.payments WHERE user_id = :'manager'
UNION ALL SELECT 'agent workspace rows',
       (SELECT count(*) FROM public.orders WHERE user_id = :'agent');
