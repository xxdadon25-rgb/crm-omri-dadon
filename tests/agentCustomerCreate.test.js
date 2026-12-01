/**
 * THE AGENT COULD NOT CREATE A CUSTOMER.
 *
 * The dialog posted its whole form; `sales_agent_create_customer` refuses one
 * unknown key with `unknown_customer_field`; and the dialog had no catch, so
 * the button stayed on "שומר..." with nothing said.
 *
 * The first test below is a real unit test of the projection. The rest are
 * source contracts, because the screens cannot be mounted here.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  CUSTOMER_CREATE_FIELDS, CUSTOMER_UPDATE_FIELDS, onlyCustomerFields,
} from "../src/lib/agentCustomerFields.js";

const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");

// The dialog's initial state, as it reaches the write path: every ordinary
// field, plus the commercial ones the agent never sees but the form still
// carries, plus the row metadata a create must not send.
const DIALOG_FORM = {
  name: "חנות הפינה", contact_person: "שי", phone: "03-1234567",
  mobile: "052-0000000", email: "shop@example.com", address: "הרצל 1",
  city: "תל אביב", tax_id: "123456789", notes: "לקוח חדש",
  customer_type: "קמעונאי", crm_status: "ליד",
  payment_terms: "", discount_percent: "", is_blocked: false,
  credit_limit: "", user_id: "someone-else", id: "not-mine",
  created_date: "2026-01-01",
};

test("a create sends exactly the nine fields the RPC knows, and nothing else", () => {
  const sent = onlyCustomerFields(DIALOG_FORM, CUSTOMER_CREATE_FIELDS);
  assert.deepEqual(Object.keys(sent).sort(), [...CUSTOMER_CREATE_FIELDS].sort());
  // The keys that made the server refuse the whole request are gone.
  for (const k of ["payment_terms", "discount_percent", "is_blocked",
                   "credit_limit", "user_id", "id", "created_date",
                   "customer_type", "crm_status"]) {
    assert.ok(!(k in sent), `${k} is still sent to the create RPC`);
  }
  // And the values are passed through untouched.
  assert.equal(sent.name, "חנות הפינה");
  assert.equal(sent.tax_id, "123456789");
});

test("the field lists match the deployed RPC signatures", () => {
  assert.deepEqual([...CUSTOMER_CREATE_FIELDS], [
    "name", "contact_person", "phone", "mobile", "email",
    "address", "city", "tax_id", "notes",
  ]);
  // Update takes those nine plus the two CRM classifications.
  assert.deepEqual([...CUSTOMER_UPDATE_FIELDS].slice(9),
    ["customer_type", "crm_status"]);
  assert.equal(CUSTOMER_UPDATE_FIELDS.length, 11);
});

test("a patch never blanks a field the user did not touch", () => {
  const patch = onlyCustomerFields(
    { name: "חנות הפינה", phone: "", notes: "   ", city: "חיפה",
      crm_status: "לקוח", is_blocked: true },
    CUSTOMER_UPDATE_FIELDS, { dropEmpty: true });
  // An untouched field arrives as "" and the RPC would trim it to null.
  assert.deepEqual(patch, { name: "חנות הפינה", city: "חיפה", crm_status: "לקוח" });
});

test("an absent, null or empty payload yields an empty object, never a crash", () => {
  for (const p of [undefined, null, {}]) {
    assert.deepEqual(onlyCustomerFields(p, CUSTOMER_CREATE_FIELDS), {});
  }
  // A key present but null is not sent: the RPC's own default applies.
  assert.deepEqual(onlyCustomerFields({ name: "א", phone: null },
    CUSTOMER_CREATE_FIELDS), { name: "א" });
  // Only the allowed list is ever walked, so a prototype key cannot leak.
  assert.deepEqual(onlyCustomerFields(Object.create({ name: "inherited" }),
    CUSTOMER_CREATE_FIELDS), {});
});

test("the agent's write path projects, and the owner's does not", () => {
  const scope = read("src/lib/agentScope.js");
  assert.match(scope, /onlyCustomerFields\(payload, CUSTOMER_CREATE_FIELDS\)/);
  assert.match(scope, /onlyCustomerFields\(payload, CUSTOMER_UPDATE_FIELDS,\s*\{ dropEmpty: true \}\)/);
  // The projection is on the AGENT branch only: agentWrite returns null for
  // the owner before any of it, so the owner's form is sent as it always was.
  assert.match(scope, /if \(!s\.isAgent\) return null;/);
  const dialog = read("src/components/customers/CustomerDialog.jsx");
  assert.match(dialog, /base44\.entities\.Customer\.create\(form\)/);
  assert.match(dialog, /base44\.entities\.Customer\.update\(customer\.id, form\)/);
});

test("a refused save gives the button back and says why", () => {
  const dialog = read("src/components/customers/CustomerDialog.jsx");
  assert.match(dialog, /try \{/);
  assert.match(dialog, /catch \(err\) \{\s*\n\s*toast\.error\(err\?\.message/);
  assert.match(dialog, /finally \{\s*\n\s*setSaving\(false\);/);
  // The dialog closes only on success, so a failed save keeps the form.
  const body = dialog.slice(dialog.indexOf("const handleSubmit"));
  assert.ok(body.indexOf("onOpenChange(false);") < body.indexOf("catch (err)"),
    "the dialog closes even when the save failed");
  // The server's reasons are translated, including the one that caused this.
  const scope = read("src/lib/agentScope.js");
  assert.match(scope, /unknown_customer_field: "/);
  assert.match(scope, /invalid_customer_name: "/);
});

test("a created customer is the creating agent's, and the controls know it", () => {
  // The assignment is written by the RPC in the same transaction as the
  // insert, with assigned_by = the agent, which is what "mine" means.
  const sql = read("supabase/agent-foundation/30_agent_approved_permissions_NOT_APPLIED.sql");
  assert.match(sql, /sales_agent_customer_assignments/);
  // The dialog re-asks for that list, or the new customer looks like the
  // owner's — read-only — until the page is reloaded.
  const dialog = read("src/components/customers/CustomerDialog.jsx");
  assert.match(dialog,
    /invalidateQueries\(\{ queryKey: \["agent-created-customers"\] \}\)/);
  // ...which is the prefix of the key the page actually uses.
  assert.match(read("src/pages/Customers.jsx"),
    /queryKey: \["agent-created-customers", crmRole\]/);
});
