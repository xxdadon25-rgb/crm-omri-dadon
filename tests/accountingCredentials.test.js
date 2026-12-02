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
  assert.match(sql, /RE-EXPOSES them to anon/);
  assert.match(sql, /The frontend must roll back with this/);
  assert.match(sql, /Requires 32 \(for the app_private schema\)\. Apply 32 first\./);
});

test("the rollback is executable: the trigger comes off before the restore", () => {
  // THE BUG THIS PINS. The trigger nulls all four columns before every write,
  // so an UPDATE that copies the stored values back while it is live succeeds,
  // reports rows updated, and changes nothing.
  const rollback = sql.slice(sql.indexOf("-- ROLLBACK"));
  const step = (needle) => {
    const at = rollback.indexOf(needle);
    assert.ok(at > 0, `the rollback never does: ${needle}`);
    return at;
  };

  const dropTrigger = step("drop trigger if exists business_settings_retire_access_code");
  const restore = step("set api_url = c.api_url");
  const restoreFn = step("create or replace function public.business_settings_retire_access_code()");
  const recreate = step("create trigger business_settings_retire_access_code");
  const dropTable = step("drop table if exists app_private.business_accounting_credentials");

  // 1 → 2 → 3 → 4 → 5, in that order.
  assert.ok(dropTrigger < restore, "the restore runs while the trigger is live");
  assert.ok(restore < restoreFn, "32's function is restored before the values are");
  assert.ok(restoreFn < recreate, "the trigger is recreated before its function exists");
  assert.ok(recreate < dropTable, "this migration's table is dropped too early");

  // One transaction around all of it. Matched on the statement lines, not on
  // the prose that also says "copy from begin; to commit;".
  const begin = rollback.search(/^--\s+begin;$/m);
  const commit = rollback.search(/^--\s+commit;$/m);
  assert.ok(begin > 0 && commit > begin, "the rollback is not one transaction");
  assert.ok(begin < dropTrigger && commit > dropTable,
    "a step falls outside the transaction");
  assert.equal((rollback.match(/^--\s+begin;$/gm) || []).length, 1);
  assert.equal((rollback.match(/^--\s+commit;$/gm) || []).length, 1);

  // The restored function is 32's: the profitability code and nothing else.
  const restored = rollback.slice(restoreFn, recreate);
  assert.match(restored, /new\.profitability_access_code := null;/);
  for (const col of ["api_url", "api_key", "api_secret", "api_company_id"]) {
    assert.ok(!restored.includes(`new.${col} := null`),
      `the restored trigger still nulls ${col}`);
  }
  assert.match(restored, /set search_path = ''/);

  // The restore copies all four values back from the private store.
  const update = rollback.slice(restore, restoreFn);
  for (const col of ["api_url", "api_key", "api_secret", "api_company_id"]) {
    assert.match(update, new RegExp(`${col} = c\\.${col}`));
  }
  assert.match(update, /from app_private\.business_accounting_credentials c/);
  assert.match(update, /where c\.user_id = bs\.user_id/);
});

test("the rollback preserves the profitability credential store from 32", () => {
  const rollback = sql.slice(sql.indexOf("-- ROLLBACK"));
  // Only this migration's own objects are dropped.
  const dropped = [...rollback.matchAll(/^--\s+drop (table|function|schema|trigger)[^;]*;/gm)]
    .map((m) => m[0]);
  for (const line of dropped) {
    for (const kept of ["app_private.business_private_settings",
                        "app_private.profitability_code_attempts",
                        "profitability_attempts_guard", "profitability_attempt_failed",
                        "profitability_attempts_clear",
                        "verify_profitability_access_code",
                        "set_profitability_access_code",
                        "schema app_private", "schema if exists app_private"]) {
      assert.ok(!line.includes(kept),
        `the rollback drops ${kept}, which belongs to 32`);
    }
  }
  // Said out loud, so nobody adds a schema drop later.
  assert.match(rollback, /is NOT touched: 32 stands on its own/);
  // And a check that 32 survived is offered.
  assert.match(rollback, /select to_regclass\('app_private\.business_private_settings'\)/);
});
