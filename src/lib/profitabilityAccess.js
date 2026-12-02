/**
 * THE PROFITABILITY ACCESS CODE, ANSWERED BY THE SERVER.
 *
 * WHY THE BROWSER CANNOT DO THIS ANY MORE. Every screen used to compare the
 * typed code against `business_settings.profitability_access_code`, read with
 * the ordinary client. That column is readable by ANON — the table carries
 * `public_read_business_settings` as `using (true)` for role public, and anon
 * holds the SELECT grant — so the code was never a secret, and comparing
 * against it on the server would have been no better: a caller can read the
 * expected answer first.
 *
 * So the code now lives as a bcrypt hash in a table no API request can reach,
 * and the only thing anyone can do with a code is offer it and be told yes or
 * no. Ten wrong answers in fifteen minutes and the server stops answering.
 *
 * The owner's workflow is unchanged: the same code, the same dialog, the same
 * four screens. What changed is where the comparison happens.
 */
import { supabase } from "@/api/supabaseClient";

/**
 * @param {string} code the code the user typed
 * @returns {Promise<boolean>} true only when the server said so
 * @throws {Error} with a Hebrew message when the caller has been throttled,
 *                 or when the credential store has not been installed — both
 *                 of which a screen should say out loud rather than report as
 *                 "wrong code".
 */
export async function verifyProfitabilityCode(code) {
  const { data, error } = await supabase.rpc(
    "verify_profitability_access_code", { p_code: code ?? "" });

  if (error) {
    const message = error.message || "";
    if (message.includes("too_many_attempts")) {
      throw new Error("יותר מדי ניסיונות שגויים. נסה שוב בעוד 15 דקות.");
    }
    if (message.includes("code_not_initialised")
        || message.includes("no_business_context")) {
      throw new Error("קוד הגישה אינו מוגדר במערכת. פנה למנהל.");
    }
    // Anything else — including the function not existing yet — fails closed
    // as a refusal rather than letting a screen open without a verdict.
    return false;
  }
  return data === true;
}

/**
 * Change the code. The CURRENT one is required and is checked by the same
 * store, so the Settings screen no longer compares anything itself.
 *
 * @returns {Promise<void>} resolves on success
 * @throws {Error} with a Hebrew message naming what was refused
 */
export async function setProfitabilityCode(currentCode, newCode) {
  const { data, error } = await supabase.rpc("set_profitability_access_code",
    { p_current_code: currentCode ?? "", p_new_code: newCode ?? "" });
  if (!error && data?.ok === true) return;
  // A WRONG CURRENT CODE COMES BACK AS A VALUE, NOT AN ERROR. Changing the
  // code takes the current one, so it is another way to guess it, and it
  // shares the one lockout counter — which is why the function records the
  // failure and returns rather than raising: an exception would roll the
  // record back with the transaction.
  const message = error?.message || data?.reason || "";
  if (message.includes("profitability_code_invalid")) {
    throw new Error("הקוד הנוכחי שגוי");
  }
  if (message.includes("invalid_new_code")) {
    throw new Error("הקוד החדש חייב להיות באורך 4 עד 64 תווים");
  }
  if (message.includes("not_a_business_owner")) {
    throw new Error("רק בעל העסק יכול לשנות את קוד הגישה");
  }
  if (message.includes("code_not_initialised")) {
    throw new Error("קוד הגישה אינו מוגדר במערכת. פנה למנהל.");
  }
  if (message.includes("too_many_attempts")) {
    throw new Error("יותר מדי ניסיונות שגויים. נסה שוב בעוד 15 דקות.");
  }
  throw new Error("שמירת הקוד נכשלה");
}
