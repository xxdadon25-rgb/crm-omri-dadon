/**
 * THE ACCOUNTING CREDENTIAL COLUMNS.
 *
 * Audited against production: api_key, api_secret and api_url are EMPTY, only
 * api_company_id holds a value, no database function references any of them,
 * and invoice issuance reads FINBOT_API_KEY from the edge function's own
 * environment — never this table. So nothing has leaked, and nothing that
 * issues an invoice can be broken by moving them.
 *
 * What was wired up was two screens whose purpose is to fill those columns in.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";

const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");
const sql = read("supabase/agent-foundation/33_accounting_credentials_NOT_APPLIED.sql");

test("invoice issuance does not read these columns, and is not touched", () => {
  // The one integration that issues an invoice.
  const finbot = read("supabase/functions/finbot-invoice/index.ts");
  assert.match(finbot, /Deno\.env\.get\("FINBOT_API_KEY"\)/);
  assert.ok(!/business_settings/.test(finbot),
    "finbot-invoice reads business_settings after all");
  for (const col of ["api_key", "api_secret", "api_company_id"]) {
    assert.ok(!finbot.includes(col), `finbot-invoice reads ${col}`);
  }
  // And this migration alters no edge function and no secret: FINBOT_API_KEY
  // appears only in the rotation plan, as the thing that is NOT affected.
  assert.match(sql, /FINBOT_API_KEY is a separate secret/);
  assert.ok(!/create function[^\n]*finbot|alter[^\n]*finbot/i.test(sql));
});

test("the credentials move to the unexposed schema, and the columns are retired", () => {
  assert.match(sql, /create table if not exists app_private\.business_accounting_credentials/);
  assert.match(sql, /enable row level security/);
  assert.match(sql, /force row level security/);
  assert.match(sql,
    /revoke all on table app_private\.business_accounting_credentials\s*\n\s*from public, anon, authenticated;/);
  assert.ok(!/create policy[^;]*business_accounting_credentials/.test(sql));
  // Carried across BEFORE the columns are emptied.
  assert.ok(sql.indexOf("insert into app_private.business_accounting_credentials")
          < sql.indexOf("update public.business_settings\n   set api_url = null"));
  // All four are nulled and kept null by the trigger, which also keeps doing
  // what 32 installed it for.
  for (const col of ["api_url", "api_key", "api_secret", "api_company_id"]) {
    assert.match(sql, new RegExp(`new\\.${col} := null;`));
  }
  assert.match(sql, /new\.profitability_access_code := null;/);
  // One BEFORE trigger either way: the name from 32 is reused.
  assert.match(sql,
    /drop trigger if exists business_settings_retire_access_code\s*\n\s*on public\.business_settings;/);
  // The columns are kept, not dropped: older clients send whole rows.
  assert.ok(!/drop column/.test(sql));
});

test("a browser can set them and ask whether they are set, never read them", () => {
  // Masked: the key and secret come back as a boolean plus four characters.
  assert.match(sql, /'api_key_set', v_row\.api_key is not null/);
  assert.match(sql, /'api_key_hint', case when v_row\.api_key is null then ''\s*\n\s*else right\(v_row\.api_key, 4\) end/);
  assert.match(sql, /'api_secret_set', v_row\.api_secret is not null/);
  assert.ok(!/'api_key', v_row\.api_key/.test(sql), "the key itself is returned");
  assert.ok(!/'api_secret', v_row\.api_secret/.test(sql), "the secret itself is returned");
  // Owner only, both ways, and both grant to authenticated after a revoke.
  assert.equal((sql.match(/'not_a_business_owner'/g) || []).length, 2);
  for (const sig of ["set_accounting_credentials\\(text, text, text, text\\)",
                     "get_accounting_credentials_masked\\(\\)"]) {
    assert.match(sql, new RegExp(`revoke all on function public\\.${sig}\\s*\\n\\s*from public, anon, authenticated;`));
    assert.match(sql, new RegExp(`grant execute on function public\\.${sig}\\s*\\n\\s*to authenticated;`));
  }
  // Every function in the applied part pins its search_path.
  const applied = sql.split("-- ROLLBACK")[0];
  assert.equal((applied.match(/set search_path = ''/g) || []).length, 3);
  assert.equal((applied.match(/create or replace function/g) || []).length, 3);
});

test("a null argument leaves a credential alone, so saving a URL cannot wipe a key", () => {
  assert.match(sql,
    /api_key = case when p_api_key is null then c\.api_key\s*\n\s*else nullif\(btrim\(p_api_key\), ''\) end/);
  // The screen omits an untouched secret field rather than sending "".
  const screen = read("src/pages/ApiSettings.jsx");
  assert.match(screen, /\.\.\.\(form\.api_key \? \{ api_key: form\.api_key \} : \{\}\)/);
  assert.match(screen, /\.\.\.\(form\.api_secret \? \{ api_secret: form\.api_secret \} : \{\}\)/);
  const lib = read("src/lib/accountingCredentials.js");
  assert.match(lib, /patch\[k\] === undefined \? null : String\(patch\[k\]\)/);
});

test("no screen reads or writes the columns any longer", () => {
  const offenders = [];
  const walk = (dir) => {
    for (const e of readdirSync(new URL("../" + dir, import.meta.url), { withFileTypes: true })) {
      const p = `${dir}/${e.name}`;
      if (e.isDirectory()) { walk(p); continue; }
      if (!/\.jsx?$/.test(e.name)) continue;
      for (const line of read(p).split("\n")) {
        if (!/\b(api_key|api_secret|api_company_id)\b/.test(line)) continue;
        // Comments explaining the move, the masked RPC's own field names, and
        // the local form state are not reads of the columns.
        if (/^\s*(\/\/|\*|\/\*)/.test(line) || line.includes(" * ")) continue;
        if (/api_key_set|api_key_hint|api_secret_set|api_secret_hint/.test(line)) continue;
        if (p.includes("accountingCredentials.js") || p.includes("ApiSettings.jsx")) continue;
        offenders.push(`${p}: ${line.trim()}`);
      }
    }
  };
  walk("src");
  assert.deepEqual(offenders, []);
  // The main settings form no longer carries them at all.
  const settings = read("src/pages/Settings.jsx");
  assert.ok(!/form\.api_/.test(settings));
  assert.match(settings, /מוגדרים במסך/);
});

test("rotation is planned and explicitly not performed", () => {
  assert.match(sql, /CREDENTIAL ROTATION — PLANNED, NOT PERFORMED/);
  // The evidence, and the limit of the evidence, are both stated.
  assert.match(sql, /api_key and api_secret are empty in production/);
  assert.match(sql, /Whether a value was ever stored there in the\n-- past/);
  // The order puts the migration before a new value is ever entered, and the
  // provider-side revoke last.
  assert.ok(sql.indexOf("Apply 32 and 33 and deploy the frontend")
          < sql.indexOf("Revoke the old credential at the provider"));
  assert.match(sql, /FINBOT_API_KEY is a separate secret/);
  // Nothing in the migration rotates anything.
  assert.ok(!/gen_random_uuid\(\)|rotate\s+now/i.test(sql));
});

test("the migration has a rollback, and says what it costs", () => {
  assert.match(sql, /^-- ROLLBACK$/m);
  assert.match(sql, /re-exposing them to anon/);
  assert.match(sql, /The frontend must roll back with this/);
  assert.match(sql, /Requires 32 \(for the app_private schema\)\. Apply 32 first\./);
});
