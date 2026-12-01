/**
 * WHAT THE AGENT CUSTOMER RPCs ACCEPT, as production defines them.
 *
 * The CRM's customer dialog posts its WHOLE form — the empty commercial
 * fields included, because they are part of its initial state — and
 * `sales_agent_create_customer` refuses any key it does not know with
 * `unknown_customer_field`. So an agent could not create a customer at all.
 *
 * The projection belongs on the agent's write path rather than in the dialog:
 * the owner's form keeps its original shape and behaviour, and every screen
 * that creates a customer is fixed at once.
 *
 * This module is deliberately free of imports so the lists and the projection
 * can be tested directly against the deployed function signatures.
 */

/** The nine keys `sales_agent_create_customer` knows. */
export const CUSTOMER_CREATE_FIELDS = Object.freeze([
  "name", "contact_person", "phone", "mobile", "email",
  "address", "city", "tax_id", "notes",
]);

/**
 * `sales_agent_update_customer` takes those nine plus the two CRM
 * classifications, which only mean anything once the row exists.
 */
export const CUSTOMER_UPDATE_FIELDS = Object.freeze([
  ...CUSTOMER_CREATE_FIELDS, "customer_type", "crm_status",
]);

/**
 * Keep the permitted keys the payload actually carries, and drop the rest.
 *
 * Dropping rather than sending is the point: the server refuses the whole
 * request over one unknown key, and an agent may not set those fields in any
 * case, so there is nothing to lose by leaving them out.
 *
 * `dropEmpty` is for a PATCH. An untouched field arrives as "" from the
 * dialog's initial state, and the RPC trims "" to null — correct for a new
 * row, but it would BLANK a value on an existing one, so an empty string is
 * left out of a patch instead of sent.
 *
 * @param {object|null|undefined} payload the screen's form
 * @param {readonly string[]} allowed CUSTOMER_CREATE_FIELDS or CUSTOMER_UPDATE_FIELDS
 * @param {{dropEmpty?: boolean}} [opts]
 * @returns {object} a payload the RPC accepts
 */
export function onlyCustomerFields(payload, allowed, { dropEmpty = false } = {}) {
  const out = {};
  for (const key of allowed) {
    if (!payload || !Object.prototype.hasOwnProperty.call(payload, key)) continue;
    const value = payload[key];
    if (value === undefined || value === null) continue;
    if (dropEmpty && typeof value === "string" && value.trim() === "") continue;
    out[key] = value;
  }
  return out;
}
