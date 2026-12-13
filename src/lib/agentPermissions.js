/**
 * Frontend navigation gating ONLY. All data/API authorization must be
 * enforced server-side with RLS and hardened RPCs before activating agents.
 *
 * Explicit allowlist; new routes are forbidden for agents by default.
 * Managers keep every existing route (no regression).
 */
// Agent-facing screens are dedicated and read/write only through guarded RPCs.
// Legacy CRM pages contain manager mutations and must remain manager-only.
// What is left of the dedicated agent section. Everything else an agent does
// happens in the original CRM pages.
export const AGENT_ALLOWED_ROUTE_PATHS = Object.freeze([
  "/agent-commissions",
]);

function normalizePath(pathname) {
  if (typeof pathname !== "string") return null;
  const path = pathname.split("?")[0].split("#")[0];
  if (!path.startsWith("/") || path.startsWith("//")) return null;
  return path.length > 1 ? path.replace(/\/+$/, "") : "/";
}

/**
 * Roles are resolved using trusted staff/agent profile checks.
 * This is NOT a credential validator and MUST NOT be used as an API guard.
 * @param {'manager'|'agent'|'customer'|null|undefined} role
 */
// Routes an agent must never open, because the page's whole purpose is a
// manager operation: other people's access, the owner's billing identity,
// migrations, backups and the cross-business admin console. Everything else in
// the CRM is reachable, and each page's own sensitive actions stay blocked by
// the server and refused in words by the entity layer.
//
// This is navigation, not authorization. Nothing here is the reason an agent
// cannot change a price or read a cost; the database is.
export const AGENT_FORBIDDEN_ROUTE_PATHS = Object.freeze([
  // The approved deny list. Each of these is an owner responsibility: buying,
  // stock intake, business configuration, other people's access, or the
  // cross-business console. Nothing here is the reason an agent cannot change
  // a price or see a margin — the database is.
  "/inventory-count",      // owner-only stock count and valuation
  "/import-products",      // product import
  "/suppliers",            // supplier records and purchasing
  "/expenses",
  "/quality-control",
  "/alerts",
  "/invoice-logs",         // API logs
  "/settings",
  "/api-settings",
  "/backup",
  "/revach-admin",
  "/price-migration",
  "/image-migration",
  "/portal-access",
  // The four redundant agent-only pages: the agent works in the original CRM,
  // so a second dashboard, order screen, customer list and collection tracker
  // are duplicates. Only "העמלות שלי" remains of the agent section.
  "/agent-dashboard",
  "/agent-orders",
  "/agent-customers",
  "/agent-collections",
  // Manager-side agent administration.
  "/agent-exceptions",
  "/agent-management",
  "/agent-commission-admin",
  "/agent-product-access",
]);

export function canAccessCrmRoute(role, pathname) {
  const path = normalizePath(pathname);
  if (!path) return false;
  // A traversal-shaped path matches no route and is refused for everyone
  // except the manager, whose access this function does not restrict at all.
  if (path.includes("..")) return role === "manager";
  if (role === "manager") return true;
  if (role === "agent_pending") return path === "/agent-setup";
  if (role !== "agent") return false;
  if (AGENT_FORBIDDEN_ROUTE_PATHS.includes(path)) return false;
  // The agent works in the ORIGINAL CRM: the same layout, the same pages and
  // the same order form as the owner, reading the owner's data through the
  // shielded readers. The dedicated agent screens remain available too.
  return true;
}

/**
 * Applies menu restriction to existing Sidebar group objects.
 * Never mutates imported navigation metadata.
 */
/**
 * What the CRM's own screens may OFFER an agent. The database decides what is
 * permitted; this only keeps a button from pretending otherwise.
 *
 * Approved: read inventory with real product prices, create customers, edit
 * and delete only the ones it created, raise quotes and orders for assigned
 * customers. Not approved: product writes, imports and exports, invoices,
 * payments, credits, and any margin figure.
 */
export function agentUiCaps(role) {
  const isAgent = role === "agent";
  return {
    isAgent,
    canWriteProducts: !isAgent,
    canImportExport: !isAgent,
    canWriteInvoices: !isAgent,
    canWritePayments: !isAgent,
    canIssueCredit: !isAgent,
    canSeeMargin: !isAgent,
    canBlockCustomers: !isAgent,
    // Commercial policy on a customer — terms, discounts, limits, blocking —
    // stays the owner's, whoever created the customer.
    canSetCommercialTerms: !isAgent,
    canChangeFulfillment: !isAgent,
    // An order that already exists is a document with stock and money behind
    // it. An agent raises new ones; it never rewrites or removes an old one.
    canEditHistoricalOrders: !isAgent,
  };
}

export function permittedNavigationGroups(groups, role) {
  if (!Array.isArray(groups)) return [];
  return groups
    .map(group => ({
      ...group,
      items: (group.items || []).filter(item => canAccessCrmRoute(role, item.path)),
    }))
    .filter(group => group.items.length > 0);
}

/**
 * Default-deny for untrusted or disabled agent state.
 * Both role AND active flag must be confirmed by the server.
 */
export function resolveCrmRole({ verifiedManager = false, activeAgent = false } = {}) {
  if (verifiedManager) return "manager";
  if (activeAgent) return "agent";
  return null;
}
