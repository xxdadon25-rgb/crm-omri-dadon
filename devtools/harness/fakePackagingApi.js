/**
 * DEV HARNESS ONLY — an in-memory stand-in for src/api/productPackaging.js.
 *
 * It exists so the real components can be driven in a real browser without a
 * Supabase session: nothing here reaches the network, so production data
 * cannot be read or written, and the pending migration is not needed.
 *
 * The store is module-level and survives re-renders, which is what makes
 * "saved" and "still saved after a reload of the cart" observable.
 */
export const store = new Map();          // productId -> { units_per_pack, packs_per_carton, buy_price_level }
export const log = [];                   // every call, so the page can show them

export async function fetchPackagingFor(productId) {
  log.push(`read ${productId}`);
  return { ok: true, packaging: store.get(productId) ?? null, error: null };
}

export async function fetchPackaging(ids = []) {
  const map = new Map();
  for (const id of ids) if (store.has(id)) map.set(id, store.get(id));
  return { ok: true, map, error: null };
}

export async function savePackaging(productId, fields = {}) {
  log.push(`save ${productId} ${JSON.stringify(fields)}`);
  const next = { ...(store.get(productId) || {}) };
  for (const [k, v] of Object.entries(fields)) {
    if (v === null || v === "") { next[k] = null; continue; }
    if (k === "buy_price_level") {
      if (!["unit", "pack", "carton"].includes(v)) {
        return { ok: false, error: "רמת אריזה לא חוקית למחיר הקנייה" };
      }
      next[k] = v;
      continue;
    }
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) {
      return { ok: false, error: "נתוני האריזה חייבים להיות מספר גדול מאפס" };
    }
    next[k] = n;
  }
  store.set(productId, next);
  return { ok: true, error: null, saved: true };
}

export async function resolveCostBasis(productId) {
  const { packaging } = await fetchPackagingFor(productId);
  return { ok: true, packaging, buyLevel: packaging?.buy_price_level ?? null, derived: false };
}
