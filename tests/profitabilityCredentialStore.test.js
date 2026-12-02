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
  assert.match(store, /create table if not exists app_private\.business_private_settings/);
  // RLS on, forced, and NO policy is created for it: RLS with none denies all.
  assert.match(store, /alter table app_private\.business_private_settings enable row level security;/);
  assert.match(store, /alter table app_private\.business_private_settings force row level security;/);
  assert.ok(!/create policy[^;]*business_private_settings/.test(store),
    "a policy would make the credential selectable");
  assert.match(store,
    /revoke all on table app_private\.business_private_settings from public, anon, authenticated;/);
  // The attempt counter is just as unreachable.
  assert.match(store,
    /revoke all on table app_private\.profitability_code_attempts from public, anon, authenticated;/);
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
    /insert into app_private\.business_private_settings \(user_id, profitability_code_hash\)[\s\S]{0,400}coalesce\(nullif\(btrim\(bs\.profitability_access_code\), ''\), '1234'\)/);
  // ...before the column is emptied, or the code would be lost.
  assert.ok(store.indexOf("insert into app_private.business_private_settings")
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
  assert.match(store, /perform app_private\.profitability_attempts_clear\(v_caller\);/);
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
  // Setting a code is the business owner's alone — a refusal, not an attempt.
  assert.match(store, /'reason', 'not_a_business_owner'/);
  // Every function pins its search_path, the three helpers included.
  const applied = store.split("-- ===========================================================================\n-- ROLLBACK")[0];
  assert.equal((applied.match(/set search_path = ''/g) || []).length, 6);
  for (const sig of ["set_profitability_access_code\\(text, text\\)",
                     "verify_profitability_access_code\\(text\\)"]) {
    assert.match(store, new RegExp(`revoke all on function public\\.${sig}\\s*\\n\\s*from public, anon, authenticated;`));
    assert.match(store, new RegExp(`grant execute on function public\\.${sig}\\s*\\n\\s*to authenticated;`));
  }
});

test("the agent reader asks the store, not the public column", () => {
  assert.match(reader, /if not public\.verify_profitability_access_code\(p_access_code\) then/);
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

// ---------------------------------------------------------------------------
// A FAILED ATTEMPT THAT IS ROLLED BACK IS NOT AN ATTEMPT.
//
// `raise exception` aborts the transaction, and PostgREST wraps a request in
// one. A function that recorded a wrong answer and then raised would have the
// record rolled back with everything else, and the counter would never move —
// ten thousand guesses, each costing nothing. So nothing on either code path
// raises on a wrong code.
// ---------------------------------------------------------------------------

test("repeated wrong codes accumulate: nothing raises on a wrong one", () => {
  // The reader denies by RETURNING, so the failed-attempt record survives.
  assert.match(reader, /return jsonb_build_object\('ok', false,\s*\n\s*'reason', 'profitability_code_invalid'\)/);
  assert.ok(!/raise exception 'profitability_code_invalid'/.test(reader),
    "the reader still raises on a wrong code, rolling back the attempt");
  // So does the change-code path, which takes the current code and is
  // therefore another way to guess it.
  assert.match(store,
    /perform app_private\.profitability_attempt_failed\(v_caller\);\s*\n\s*return jsonb_build_object\('ok', false, 'reason', 'profitability_code_invalid'\)/);
  assert.ok(!/raise exception 'profitability_code_invalid'/.test(store));
  // The verifier records and returns false, never raises.
  assert.match(store,
    /perform app_private\.profitability_attempt_failed\(v_caller\);\s*\n\s*return false;/);

  // Scope refusals are returns too, so a probe cannot be told from a wrong
  // code by whether the transaction survived.
  assert.match(reader,
    /return jsonb_build_object\('ok', false, 'reason', 'order_not_in_agent_scope'\)/);
  assert.ok(!/raise exception 'order_not_in_agent_scope'/.test(reader));
  // The only raises left are the ones with no record to lose: no session, an
  // inactive agent, and the lockout itself.
  const raises = [...reader.matchAll(/raise exception '([a-z_]+)'/g)].map((m) => m[1]);
  assert.deepEqual(raises.sort(), ["agent_not_active", "not_authenticated"]);
});

test("the lockout counts both paths, and is checked before any comparison", () => {
  // One guard, one counter, used by the verifier and by the code change.
  assert.equal((store.match(/perform app_private\.profitability_attempts_guard\(v_caller\)/g) || []).length, 2,
    "one of the two code paths is not rate limited");
  assert.equal((store.match(/perform app_private\.profitability_attempt_failed\(v_caller\)/g) || []).length, 2);
  assert.equal((store.match(/perform app_private\.profitability_attempts_clear\(v_caller\)/g) || []).length, 2);
  // The guard raises before it writes anything, so the lockout itself has
  // nothing to roll back.
  const guard = store.slice(store.indexOf("function app_private.profitability_attempts_guard"),
                            store.indexOf("function app_private.profitability_attempt_failed"));
  assert.match(guard, /failed_count >= 10/);
  assert.match(guard, /raise exception 'too_many_attempts'/);
  assert.ok(!/insert into|update |delete from/.test(guard),
    "the guard writes before it refuses");
  assert.match(guard, /for update/, "two concurrent guesses could share a slot");
  // A correct answer clears the record, so ordinary use never locks anyone out.
  const clear = store.slice(store.indexOf("function app_private.profitability_attempts_clear"));
  assert.match(clear, /delete from app_private\.profitability_code_attempts/);
});

test("the private tables are unreachable without a session, and with one", () => {
  // Layer 1: a schema PostgREST does not serve, with usage revoked anyway.
  assert.match(store, /create schema if not exists app_private;/);
  assert.match(store, /revoke all on schema app_private from public, anon, authenticated;/);
  assert.match(store, /grant usage on schema app_private to postgres, service_role;/);
  // Layer 2 and 3, for both tables: no grant, RLS on and forced, no policies.
  for (const t of ["business_private_settings", "profitability_code_attempts"]) {
    assert.match(store, new RegExp(`alter table app_private\\.${t} \\n?\\s*enable row level security;|alter table app_private\\.${t} enable row level security;`));
    assert.match(store, new RegExp(`revoke all on table app_private\\.${t} from public, anon, authenticated;`));
    assert.ok(!new RegExp(`create policy[^;]*${t}`).test(store), `${t} has a policy`);
  }
  // The helpers are in app_private too, so no API role can call them even
  // though they write.
  assert.match(store,
    /revoke all on function app_private\.profitability_attempts_guard\(uuid\),\s*\n\s*app_private\.profitability_attempt_failed\(uuid\),\s*\n\s*app_private\.profitability_attempts_clear\(uuid\)\s*\n\s*from public, anon, authenticated;/);
  // Every entry point still refuses a caller with no session outright.
  assert.equal((store.match(/raise exception 'not_authenticated'/g) || []).length, 2);
});

test("the owner's code and settings workflow survive the change-code rewrite", () => {
  // Still: the current code is required, the new one is length-checked, and
  // only the business owner may change it.
  assert.match(store, /'not_a_business_owner'/);
  assert.match(store, /'invalid_new_code'/);
  assert.match(store, /extensions\.crypt\(p_current_code, v_hash\) <> v_hash/);
  // A success still replaces the hash and clears the public column.
  assert.match(store,
    /update app_private\.business_private_settings\s*\n\s*set profitability_code_hash =/);
  assert.match(store,
    /update public\.business_settings set profitability_access_code = null\s*\n\s*where user_id = v_caller;/);
  assert.match(store, /return jsonb_build_object\('ok', true\);/);
  // The screen reads the envelope rather than the absence of an error.
  const lib = read("src/lib/profitabilityAccess.js");
  assert.match(lib, /if \(!error && data\?\.ok === true\) return;/);
  assert.match(lib, /data\?\.reason/);
  assert.match(lib, /too_many_attempts[\s\S]{0,160}15 דקות/);
});

test("a denial never shows a cost, whatever shape it arrives in", () => {
  const modal = read("src/components/orders/OrderViewModal.jsx");
  // ok must be explicitly true AND the lines must be an array. An error, a
  // null, a missing ok, or a non-array all deny.
  assert.match(modal,
    /const denied = error \|\| !data \|\| data\.ok !== true \|\| !Array\.isArray\(data\.items\);/);
  // On denial: no lines, no claim of scope — so ProfitabilityModal returns
  // null for an agent and documentProfit has nothing to work from.
  assert.match(modal,
    /if \(denied\) \{\s*\n\s*setEnrichedItems\(\[\]\);\s*\n\s*setAgentScopeVerified\(false\);/);
  // The denial is reported to the dialog as a failure, so it stays open.
  const fn = modal.slice(modal.indexOf("const fetchAgentProfitability"));
  assert.ok(fn.indexOf("return false;") < fn.indexOf("setEnrichedItems(data.items)"));
  // A lockout is said out loud instead of reading as another wrong guess.
  assert.match(modal, /too_many_attempts[\s\S]{0,160}15 דקות/);
  // And the only thing that opens the popup is a verified fetch.
  assert.match(read("src/components/documents/ProfitabilityModal.jsx"),
    /if \(!agentUiCaps\(crmRole\)\.canSeeMargin && !agentScopeVerified\) return null;/);
});
