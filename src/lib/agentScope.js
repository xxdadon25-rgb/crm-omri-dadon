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
    // `orderable` is the server's verdict on a line the agent may price; the
    // catalogue pages read `is_active`, so both are present and no cost is.
    return (data ?? []).map((p) => ({ ...p, buy_price: null }));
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

export async function refuseAgentWrite(tableName, operation) {
  const s = await getAgentScope();
  if (!s.isAgent) return;
  throw Object.assign(
    new Error(`סוכן אינו מורשה ל${operation} ב"${tableName}". פעולה זו של המנהל.`),
    { code: "AGENT_WRITE_FORBIDDEN", table: tableName, operation },
  );
}
