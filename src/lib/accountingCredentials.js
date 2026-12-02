/**
 * THE ACCOUNTING PROVIDER'S CREDENTIALS, OUT OF THE BROWSER'S REACH.
 *
 * They used to live in `business_settings` columns, and that table carries
 * `public_read_business_settings` as `using (true)` for role public with the
 * anon SELECT grant — so anything saved there was world-readable with the key
 * that ships in the bundle. The audit found them EMPTY in production, so
 * nothing leaked; what was wired up was a screen whose whole purpose is to
 * fill them in.
 *
 * They now live in a schema the API does not serve. A browser can set them and
 * can ask whether they are set — never what they are.
 *
 * Invoice issuance is untouched by any of this: supabase/functions/
 * finbot-invoice reads FINBOT_API_KEY from its own environment and has never
 * read these columns.
 */
import { supabase } from "@/api/supabaseClient";

/** @returns {Promise<{ok:boolean, api_url:string, api_company_id:string, api_key_set:boolean, api_key_hint:string, api_secret_set:boolean, api_secret_hint:string}>} */
export async function getAccountingCredentials() {
  const empty = {
    ok: false, api_url: "", api_company_id: "",
    api_key_set: false, api_key_hint: "",
    api_secret_set: false, api_secret_hint: "",
  };
  const { data, error } = await supabase.rpc("get_accounting_credentials_masked");
  if (error || data?.ok !== true) return empty;
  return { ...empty, ...data };
}

/**
 * Save. A field left undefined is NOT changed, which is what lets the screen
 * save a URL without the owner re-typing a secret it is never shown.
 *
 * @throws {Error} with a Hebrew message when the server refused
 */
export async function setAccountingCredentials(patch = {}) {
  const arg = (k) => (patch[k] === undefined ? null : String(patch[k]));
  const { data, error } = await supabase.rpc("set_accounting_credentials", {
    p_api_url: arg("api_url"),
    p_api_key: arg("api_key"),
    p_api_secret: arg("api_secret"),
    p_api_company_id: arg("api_company_id"),
  });
  if (!error && data?.ok === true) return;
  const message = error?.message || data?.reason || "";
  if (message.includes("not_a_business_owner")) {
    throw new Error("רק בעל העסק יכול לשנות את הגדרות ה‑API");
  }
  throw new Error("שמירת הגדרות ה‑API נכשלה");
}
