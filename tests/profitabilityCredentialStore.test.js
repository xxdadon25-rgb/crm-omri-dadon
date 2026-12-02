/**
 * THE ACCESS CODE WAS PUBLIC.
 *
 * public.business_settings carries `public_read_business_settings` as
 * `using (true)` for role `public`, and anon holds the SELECT grant — verified
 * in production. So profitability_access_code could be read in one request
 * with the key that ships in the browser bundle, and checking it on the server
 * against that same column was no better: the caller can read the expected
 * answer first.
 *
 * These tests pin the shape of the fix: a store no API request can reach, a
 * hash rather than the code, a throttle, and no screen left comparing.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";

const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");
const store = read("supabase/agent-foundation/32_profitability_credential_store_NOT_APPLIED.sql");
const reader = read("supabase/agent-foundation/31_agent_order_profitability_NOT_APPLIED.sql");

test("the store is reachable only through its own functions", () => {
  assert.match(store, /create table if not exists public\.business_private_settings/);
  // RLS on, forced, and NO policy is created for it: RLS with none denies all.
  assert.match(store, /alter table public\.business_private_settings enable row level security;/);
  assert.match(store, /alter table public\.business_private_settings force row level security;/);
  assert.ok(!/create policy[^;]*business_private_settings/.test(store),
    "a policy would make the credential selectable");
  assert.match(store,
    /revoke all on table public\.business_private_settings from public, anon, authenticated;/);
  // The attempt counter is just as unreachable.
  assert.match(store,
    /revoke all on table public\.profitability_code_attempts from public, anon, authenticated;/);
  assert.ok(!/create policy[^;]*profitability_code_attempts/.test(store));
});

test("the database never holds the code, only a hash of it", () => {
  // bcrypt, with a per-row salt, through pgcrypto in the extensions schema.
  assert.equal((store.match(/extensions\.gen_salt\('bf'\)/g) || []).length, 2,
    "a code is stored or set without a fresh bcrypt salt");
  assert.match(store, /profitability_code_hash text/);
  // Comparison is crypt(offered, stored) = stored, never an equality on text.
  assert.match(store, /extensions\.crypt\(p_code, v_hash\) = v_hash/);
  assert.match(store, /extensions\.crypt\(p_current_code, v_hash\) <> v_hash/);
  assert.ok(!/profitability_code_hash\s*=\s*p_/.test(store),
    "a code is written without hashing");
});

test("the owner's existing code keeps working, and is carried over first", () => {
  // Seeded from the current column, with the screens' own blank fallback.
  assert.match(store,
    /insert into public\.business_private_settings \(user_id, profitability_code_hash\)[\s\S]{0,400}coalesce\(nullif\(btrim\(bs\.profitability_access_code\), ''\), '1234'\)/);
  // ...before the column is emptied, or the code would be lost.
  assert.ok(store.indexOf("insert into public.business_private_settings")
          < store.indexOf("update public.business_settings set profitability_access_code = null"),
    "the column is emptied before the code is carried across");
  // One transaction, so a failure leaves neither half applied.
  assert.match(store, /^begin;/m);
  assert.match(store, /^commit;/m);
});

test("the plaintext column is emptied and cannot be refilled", () => {
  assert.match(store,
    /update public\.business_settings set profitability_access_code = null/);
  // A stale client saving the Settings form must not start failing, and must
  // not put a readable code back either.
  assert.match(store, /new\.profitability_access_code := null;/);
  assert.match(store,
    /create trigger business_settings_retire_access_code\s*\n\s*before insert or update on public\.business_settings/);
  // The column is kept, not dropped: whole-row updates from older clients.
  assert.ok(!/drop column[^;]*profitability_access_code/.test(store));
  assert.match(store, /comment on column public\.business_settings\.profitability_access_code is/);
});

test("the public read policy every public page depends on is left alone", () => {
  // Narrowing it is a separate change with its own blast radius: the PDF views
  // and the portal read the business identity through it.
  assert.ok(!/drop policy[^;]*public_read_business_settings/.test(store));
  assert.ok(!/create policy[^;]*business_settings/.test(store));
  assert.ok(!/revoke[^;]*on table public\.business_settings/.test(store));
  // And the api_* exposure it also causes is reported rather than rewritten.
  assert.match(store, /STILL OPEN, FOR THE OWNER TO DECIDE — NOT CHANGED HERE/);
  assert.match(store, /api_key, api_secret and api_company_id/);
});

test("ten wrong answers in fifteen minutes and it stops answering", () => {
  assert.match(store, /failed_count >= 10/);
  assert.match(store, /raise exception 'too_many_attempts'/);
  assert.match(store, /interval '15 minutes'/);
  // The throttle is consulted BEFORE the comparison, or it would not throttle.
  assert.ok(store.indexOf("raise exception 'too_many_attempts'")
          < store.indexOf("extensions.crypt(p_code, v_hash) = v_hash"));
  // Only failures count, and a correct answer clears the record.
  assert.match(store,
    /delete from public\.profitability_code_attempts\s*\n\s*where actor_auth_id = v_caller;/);
  // A function that writes cannot be stable.
  assert.match(store,
    /function public\.verify_profitability_access_code\([\s\S]{0,120}language plpgsql volatile security definer/);
  assert.match(reader, /language plpgsql volatile security definer/);
});

test("the caller never nominates whose code it is offering", () => {
  // Own business, then its active agent profile, then a manager's owner.
  assert.match(store, /from public\.business_settings bs where bs\.user_id = v_caller/);
  assert.match(store,
    /from public\.sales_agent_profiles ap\s*\n\s*where ap\.auth_user_id = v_caller and ap\.is_active = true/);
  assert.match(store, /from public\.sales_agent_managers m\s*\n\s*where m\.auth_user_id = v_caller/);
  assert.match(store, /raise exception 'no_business_context'/);
  // Setting a code is the business owner's alone.
  assert.match(store, /raise exception 'not_a_business_owner'/);
  // Every function pins its search_path and is granted only to authenticated.
  assert.equal((store.match(/set search_path = ''/g) || []).length, 3);
  for (const sig of ["set_profitability_access_code\\(text, text\\)",
                     "verify_profitability_access_code\\(text\\)"]) {
    assert.match(store, new RegExp(`revoke all on function public\\.${sig}\\s*\\n\\s*from public, anon, authenticated;`));
    assert.match(store, new RegExp(`grant execute on function public\\.${sig}\\s*\\n\\s*to authenticated;`));
  }
});

test("the agent reader asks the store, not the public column", () => {
  assert.match(reader, /if not public\.verify_profitability_access_code\(p_access_code\)\s*\n\s*then raise exception 'profitability_code_invalid'/);
  // No executable line of the reader touches business_settings any more.
  const code = reader.split("-- ROLLBACK")[0].split("\n")
    .filter((l) => !l.trimStart().startsWith("--")).join("\n");
  assert.ok(!/business_settings/.test(code),
    "the reader still reads the publicly readable table");
  assert.ok(!/v_expected_code/.test(code), "the old plaintext comparison is still there");
  // Scope first, then the code, then the lines.
  assert.ok(reader.indexOf("order_not_in_agent_scope")
          < reader.indexOf("verify_profitability_access_code"));
  assert.ok(reader.indexOf("verify_profitability_access_code")
          < reader.indexOf("coalesce(v_order.items"));
  // 32 must be applied first, and the reader says so.
  assert.match(reader, /APPLY 32 FIRST/);
});

test("no screen compares the code itself any more", () => {
  // Not one of the four access dialogs, and not the Settings screen.
  const dialogs = ["src/pages/Invoices.jsx", "src/pages/QuoteEditor.jsx",
                   "src/components/ledger/LedgerInvoicePreview.jsx",
                   "src/components/orders/OrderViewModal.jsx"];
  for (const f of dialogs) {
    const src = read(f);
    assert.match(src, /validate=\{/, `${f} does not validate on the server`);
    assert.ok(!/correctCode=/.test(src), `${f} still passes a correctCode`);
  }
  // Nothing in src reads the column at all, outside the comments that explain
  // why not.
  const offenders = [];
  const walk = (dir) => {
    for (const entry of readdirSync(new URL("../" + dir, import.meta.url), { withFileTypes: true })) {
      const p = `${dir}/${entry.name}`;
      if (entry.isDirectory()) { walk(p); continue; }
      if (!/\.jsx?$/.test(entry.name)) continue;
      for (const line of read(p).split("\n")) {
        // The RPC names contain the column name; it is a bare reference to
        // the COLUMN that must be gone.
        if (!/(?<!_)profitability_access_code(?!")/.test(
              line.replace(/"(verify|set)_profitability_access_code"/g, ""))) continue;
        if (/^\s*(\/\/|\*|\/\*)/.test(line) || line.includes(" * ")) continue;
        offenders.push(`${p}: ${line.trim()}`);
      }
    }
  };
  walk("src");
  assert.deepEqual(offenders, []);
});

test("the Settings screen sets the code through the store", () => {
  const settings = read("src/pages/Settings.jsx");
  assert.match(settings, /await setProfitabilityCode\(currentCodeInput, newCodeInput\)/);
  // The current-code comparison is gone, and the column write with it.
  assert.ok(!/currentCodeInput !== form\.profitability_access_code/.test(settings));
  assert.ok(!/update\(\{ profitability_access_code/.test(settings));
  // The form no longer carries a credential to a publicly readable table.
  assert.ok(!/profitability_access_code: /.test(settings.replace(/^\s*\/\/.*$/gm, "")));
  // The remaining client-side checks are the harmless ones: confirmation and
  // a minimum length.
  assert.match(settings, /newCodeInput !== confirmCodeInput/);
  assert.match(settings, /newCodeInput\.length < 4/);
});

test("a throttled or unconfigured code is said out loud, not read as wrong", () => {
  const lib = read("src/lib/profitabilityAccess.js");
  assert.match(lib, /too_many_attempts[\s\S]{0,160}15 דקות/);
  assert.match(lib, /code_not_initialised[\s\S]{0,200}אינו מוגדר/);
  // Anything else fails CLOSED: a screen never opens without a verdict.
  assert.match(lib, /\/\/ as a refusal rather than letting a screen open without a verdict\.\s*\n\s*return false;/);
  assert.match(lib, /return data === true;/);
  const dialog = read("src/components/documents/ProfitabilityAccessDialog.jsx");
  assert.match(dialog, /catch \(err\) \{[\s\S]{0,200}setError\(err\?\.message/);
});
