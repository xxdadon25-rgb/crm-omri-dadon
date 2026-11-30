// LOCAL ONLY. Proves the test database can be built from files in this repo,
// before anything is installed. Touches no network and no production.
import { PGlite } from "@electric-sql/pglite";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const db = await PGlite.create();

// Supabase's own bits that schema.sql assumes exist.
// gen_random_uuid() without pgcrypto, which PGlite does not ship.
await db.exec(`create or replace function public.gen_random_uuid() returns uuid
  language sql volatile as $$ select md5(random()::text || clock_timestamp()::text)::uuid $$;`);

await db.exec(`
  do $$ begin
    create role anon noinherit;        exception when duplicate_object then null; end $$;
  do $$ begin
    create role authenticated noinherit; exception when duplicate_object then null; end $$;
  do $$ begin
    create role service_role noinherit; exception when duplicate_object then null; end $$;
  create schema if not exists auth;
  -- PGlite-only: the real local Supabase stack ships storage.buckets.
  create schema if not exists storage;
  create table if not exists storage.buckets (id text primary key, name text,
    public boolean default false, file_size_limit bigint, allowed_mime_types text[]);
  create table if not exists storage.objects (id uuid primary key default public.gen_random_uuid(),
    bucket_id text, name text, owner uuid);
  create table if not exists auth.users (
    id uuid primary key, email text unique, raw_user_meta_data jsonb);
  create or replace function auth.uid() returns uuid language sql stable
    as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
`);

// gen_random_uuid() without pgcrypto, which PGlite does not ship.
await db.exec(`create schema if not exists public;`);
await db.exec(`create or replace function public.gen_random_uuid() returns uuid
  language sql volatile as $$ select md5(random()::text || clock_timestamp()::text)::uuid $$;`);

const step = async (label, sql) => {
  try { await db.exec(sql); console.log(`  ok    ${label}`); return true; }
  catch (e) {
    console.log(`  FAIL  ${label}\n        ${String(e.message).split("\n")[0]}`);
    try { await db.exec("rollback"); } catch {}
    return false;
  }
};

let bad = 0;
console.log("baseline");
if (!await step("supabase/schema.sql", readFileSync(resolve(REPO, "supabase/schema.sql"), "utf8"))) bad++;

const sup = resolve(REPO, "devtools/local-test/supplement.sql");
if (existsSync(sup)) {
  if (!await step("devtools/local-test/supplement.sql", readFileSync(sup, "utf8"))) bad++;
}

console.log("migrations");
// ORDER MATTERS, AND FILENAME ORDER IS WRONG HERE. Five migrations have no
// timestamp prefix, so a plain sort puts them LAST — yet 20261020190000
// depends on the RPC that add_save_order_with_inventory_rpc.sql creates. They
// are the base44-era files and must run first. `supabase db reset` sorts by
// filename, so the local stack needs them renamed or applied in this order.
const files = readdirSync(resolve(REPO, "supabase/migrations"));
const dated = files.filter(f => /^\d{14}_/.test(f)).sort();
const undated = files.filter(f => !/^\d{14}_/.test(f)).sort();
for (const f of [...undated, ...dated]) {
  if (!await step(f, readFileSync(resolve(REPO, "supabase/migrations", f), "utf8"))) bad++;
}

const t = await db.query(`select table_name from information_schema.tables
  where table_schema='public' order by 1`);
console.log(`\n${t.rows.length} tables: ${t.rows.map(r => r.table_name).join(", ")}`);
// The seed, with psql's :'var' substituted the way psql would.
const MGR = "99999999-9999-4999-8999-000000000001";
const AGT = "99999999-9999-4999-8999-000000000002";
await db.exec(`insert into auth.users (id, email) values
  ('${MGR}', 'manager@local.test'), ('${AGT}', 'agent@local.test');`);
console.log("\nseed");
const seed = readFileSync(resolve(REPO, "devtools/local-test/seed.sql"), "utf8")
  .replaceAll(":'manager'", `'${MGR}'`).replaceAll(":'agent'", `'${AGT}'`);
if (!await step("devtools/local-test/seed.sql", seed)) bad++;

// Columns the application reads that the reconstructed schema may lack.
const need = {
  invoices: ["credited_at", "credit_note_id", "finbot_serial", "paid_amount", "items", "total"],
  orders:   ["agent", "status", "items", "total_override"],
  quotes:   ["agent"],
  products: ["quantity", "sell_price", "buy_price"],
  credit_notes: ["finbot_status", "operation_id", "date", "finbot_resolution_note"],
};
console.log("\ncolumns the application needs");
for (const [t, cols] of Object.entries(need)) {
  const have = (await db.query(
    `select column_name from information_schema.columns
      where table_schema='public' and table_name=$1`, [t])).rows.map(r => r.column_name);
  const miss = cols.filter(c => !have.includes(c));
  if (miss.length) { console.log(`  MISSING ${t}: ${miss.join(", ")}`); bad++; }
  else console.log(`  ok      ${t}`);
}

console.log(bad ? `\n${bad} step(s) failed` : "\nthe test database builds from this repo");
process.exit(bad ? 1 : 0);
