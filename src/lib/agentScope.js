/**
 * THE AGENT'S SCOPE, resolved from the server and nothing else.
 *
 * WHY THIS EXISTS. The CRM's entity layer reads every table with
 * `.eq('user_id', <the signed-in user>)`. For the owner that is exactly right.
 * For an agent it means EVERY PAGE IS EMPTY, because an agent owns no rows —
 * the data belongs to the owner, and what the agent may see of it is decided
 * by the agent policies, not by ownership. That one filter, not the policies,
 * is why the real CRM looked broken for the agent.
 *
 * So the entity layer asks here instead: whose rows am I reading, and may I
 * read this table directly at all?
 *
 * WHAT THIS IS NOT. It is not an authorization boundary. Every answer below
 * comes from `sales_agent_profiles` — a row the server owns — and everything
 * it permits is still enforced by RLS and by the SECURITY DEFINER readers. A
 * tampered answer here can only make the UI emptier, never wider: claiming to
 * be an agent of a business the server disagrees about returns no rows.
 */
import { supabase } from "@/api/supabaseClient";
// The field lists the agent customer RPCs accept, and the projection onto
// them. Kept in their own module so they can be tested against the
// deployed function signatures without a Supabase client.
import { CUSTOMER_CREATE_FIELDS, CUSTOMER_UPDATE_FIELDS, onlyCustomerFields }
  from "@/lib/agentCustomerFields";

// Tables whose rows carry a purchase cost. The agent reads them only through
// the shielded readers; a direct select is refused by the policies anyway, and
// routing them here keeps the UI from asking.
const COST_BEARING = new Set(["products", "orders"]);

// Resolved once per signed-in session. Cheap, and avoids a profile lookup
// before every list() the CRM performs.
let cached = null;
let inFlight = null;

export function resetAgentScope() {
  cached = null;
  inFlight = null;
}

/**
 * @returns {Promise<{userId: string|null, isAgent: boolean, ownerId: string|null}>}
 */
export async function getAgentScope() {
  if (cached) return cached;
  if (inFlight) return inFlight;

  inFlight = (async () => {
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return { userId: null, isAgent: false, ownerId: null };

    // An ACTIVE profile is what makes someone an agent. An inactive one is
    // nobody, which is how a manager revokes access without a deploy.
    const { data, error } = await supabase
      .from("sales_agent_profiles")
      .select("owner_auth_id")
      .eq("auth_user_id", user.id)
      .eq("is_active", true)
      .maybeSingle();

    // A failed lookup must not silently widen scope: treat it as "not an
    // agent", which reads the caller's own rows and shows nothing extra.
    if (error || !data) return { userId: user.id, isAgent: false, ownerId: null };
    return { userId: user.id, isAgent: true, ownerId: data.owner_auth_id };
  })();

  cached = await inFlight;
  inFlight = null;
  return cached;
}

/** Whose rows a list/filter should read. The owner's, when the caller is their agent. */
export async function scopeUserId() {
  const s = await getAgentScope();
  return s.isAgent ? s.ownerId : s.userId;
}

/** Does this table have to be read through a shielded reader for this caller? */
export async function mustUseReader(tableName) {
  const s = await getAgentScope();
  return s.isAgent && COST_BEARING.has(tableName);
}

/**
 * The shielded read, shaped like the rows the CRM pages already expect.
 * `sales_agent_catalog` and `sales_agent_order_history` are the functions the
 * agent screens already use — reused here rather than duplicated.
 */
export async function readViaReader(tableName) {
  if (tableName === "products") {
    const { data, error } = await supabase.rpc("sales_agent_catalog");
    if (error) throw error;
    // The reader returns exactly the approved fields: quantities, the real
    // buy and sell prices, the image and the category. `orderable` is the
    // server's verdict on a line the agent may price. buy_price is no longer
    // blanked here — the owner approved the agent seeing a PRODUCT's cost;
    // what stays hidden is a document's margin and an order line's cost.
    return data ?? [];
  }
  if (tableName === "orders") {
    const { data, error } = await supabase.rpc("sales_agent_order_history",
      { p_customer_id: null });
    if (error) throw error;
    return data ?? [];
  }
  throw new Error(`agentScope: no shielded reader for ${tableName}`);
}

/**
 * Writes an agent may not perform from the CRM.
 *
 * The database already refuses them: every owner table is scoped by
 * `user_id = auth.uid()` for writes, and the agent tables have no write policy
 * at all, so an insert or update from an agent session fails. This turns that
 * refusal into something a person can read, in the place that asked for it,
 * instead of a PostgREST error — and it keeps the CRM's own buttons from
 * pretending an action succeeded.
 *
 * Agents DO create orders, but through sales_agent_create_order, which
 * enforces the 40% rule and records the attribution. That path is in
 * OrderCreateModal, not here.
 */
/**
 * The product catalogue, for pages that query `products` directly instead of
 * going through the entity layer — Dashboard, Inventory, Suppliers and
 * QualityControl. They were the four pages still empty for an agent.
 *
 * The owner keeps the original query, with its server-side filters and
 * paging. An agent gets the shielded catalogue, which is already limited to
 * the owner's active, unblocked products and carries no cost, so filtering and
 * paging it in the browser reveals nothing that was not already sent.
 *
 * @returns {Promise<{isAgent: boolean, rows: any[]|null}>} rows is null for the
 *          owner, whose caller should run its own query unchanged.
 */
export async function scopedProducts() {
  const s = await getAgentScope();
  if (!s.isAgent) return { isAgent: false, rows: null };
  return { isAgent: true, rows: await readViaReader("products") };
}

/**
 * The writes the owner approved for an agent, routed to the RPC that enforces
 * them. Returns null when this caller/table/operation is not one of them, so
 * the entity layer falls through to its refusal.
 *
 * Each RPC re-checks everything: the active profile, the customer assignment,
 * who created the customer, and whether it carries financial history. Nothing
 * here is a permission; it is a route to the place that decides.
 */
// A function returning a composite row hands back one object through
// PostgREST and a one-row array through some clients; the entity layer's
// callers expect the row.
const oneRow = (data) => (Array.isArray(data) ? data[0] ?? null : data);

export async function agentWrite(tableName, operation, id, payload) {
  const s = await getAgentScope();
  if (!s.isAgent) return null;

  if (tableName === "customers") {
    if (operation === "create") {
      // p_request_id is the RPC's idempotency key, as on the order path.
      const { data, error } = await supabase.rpc("sales_agent_create_customer",
        { p_request_id: crypto.randomUUID(),
          p_customer: onlyCustomerFields(payload, CUSTOMER_CREATE_FIELDS) });
      if (error) throw translate(error);
      return { row: oneRow(data) };
    }
    if (operation === "update") {
      const { data, error } = await supabase.rpc("sales_agent_update_customer",
        { p_customer_id: id,
          p_patch: onlyCustomerFields(payload, CUSTOMER_UPDATE_FIELDS,
            { dropEmpty: true }) });
      if (error) throw translate(error);
      return { row: oneRow(data) };
    }
    if (operation === "delete") {
      const { error } = await supabase.rpc("sales_agent_delete_customer",
        { p_customer_id: id });
      if (error) throw translate(error);
      return { row: null };
    }
  }

  if (tableName === "quotes" && (operation === "create" || operation === "update")) {
    // The order link is written only by the conversion RPC. The quote screen
    // keeps these fields in its form state, so they are dropped here rather
    // than sent and refused — a save after a conversion must still work.
    const { order_id: _oid, order_number: _onum, ...quote } = payload ?? {};
    const { data, error } = await supabase.rpc("sales_agent_save_quote",
      { p_quote_id: operation === "update" ? id : null, p_quote: quote });
    if (error) throw translate(error);
    return { row: oneRow(data) };
  }

  return null;
}

// The server's reasons, in the words the screen should show.
const REASONS = {
  customer_not_created_by_agent: "ניתן לערוך או למחוק רק לקוחות שאתה יצרת.",
  customer_has_financial_history: "ללקוח יש היסטוריה כספית ולכן אינו ניתן למחיקה.",
  customer_not_assigned: "הלקוח אינו משויך אליך.",
  field_not_editable_by_agent: "אחד השדות אינו ניתן לעריכה על ידי סוכן.",
  unknown_customer_field: "אחד השדות אינו נתמך ביצירת לקוח על ידי סוכן.",
  invalid_customer_name: "יש להזין שם לקוח.",
  customer_request_id_in_use: "השמירה נכשלה, נסה שוב.",
  customer_not_found: "הלקוח לא נמצא.",
  agent_not_active: "חשבון הסוכן אינו פעיל.",
  quote_not_found_or_not_assigned: "הצעת המחיר אינה של לקוח המשויך אליך.",
  guest_quote_needs_a_name: "יש להזין שם ללקוח מזדמן.",
  order_link_not_settable_by_agent: "קישור ההזמנה נקבע רק בהמרה להזמנה.",
  guest_quote_needs_owner_conversion: "הצעת מחיר ללקוח מזדמן מומרת להזמנה על ידי המנהל.",
};

function translate(error) {
  const key = Object.keys(REASONS).find((k) => (error?.message || "").includes(k));
  return Object.assign(new Error(key ? REASONS[key] : (error?.message || "הפעולה נדחתה")),
    { code: error?.code, serverReason: key ?? null });
}

/**
 * The customers THIS agent created, as the server records it: an assignment
 * row whose assigned_by is the agent itself. The owner's customers come back
 * assigned but not created, and are read-only.
 *
 * The screens use this to hide the edit and delete controls. The RPCs check
 * the same thing again, so hiding is a courtesy, not the rule.
 */
export async function myCreatedCustomerIds() {
  const s = await getAgentScope();
  if (!s.isAgent) return null;          // the owner created all of them
  const { data, error } = await supabase
    .from("sales_agent_customer_assignments")
    .select("customer_id, assigned_by, agent_auth_id");
  if (error) return new Set();          // fail closed: nothing is editable
  return new Set((data ?? [])
    .filter((r) => r.agent_auth_id === s.userId && r.assigned_by === s.userId)
    .map((r) => r.customer_id));
}

export async function refuseAgentWrite(tableName, operation) {
  const s = await getAgentScope();
  if (!s.isAgent) return;
  throw Object.assign(
    new Error(`סוכן אינו מורשה ל${operation} ב"${tableName}". פעולה זו של המנהל.`),
    { code: "AGENT_WRITE_FORBIDDEN", table: tableName, operation },
  );
}
