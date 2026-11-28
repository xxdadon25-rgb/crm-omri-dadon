/**
 * A recovery link must end at a password form, never inside the CRM.
 *
 * WHY THIS EXISTS. Supabase's recovery link carries its token in the URL, and
 * the client is created with detectSessionInUrl, so the token becomes a REAL
 * SESSION the moment the app loads. From that instant the user is
 * authenticated: AuthContext resolves a role, ProtectedRoute lets them in, and
 * they are in the application without ever having chosen a password. That is
 * the bug — the session is genuine, so nothing downstream can tell that the
 * password behind it was never set.
 *
 * The only reliable marker is the URL the browser arrived with, and it is
 * short-lived: detectSessionInUrl strips the hash as soon as the client is
 * constructed. So this module reads the URL AT IMPORT TIME and must be imported
 * before the Supabase client is created — main.jsx imports it first.
 *
 * The marker lives in sessionStorage: it has to survive the redirect and the
 * re-render, and it has to disappear when the tab closes, so an abandoned
 * recovery cannot trap a later visitor in that tab.
 */
const FLAG = "quickstock.password_recovery_pending";

const read = (key) => {
  try { return window.sessionStorage.getItem(key); } catch { return null; }
};
const write = (key, value) => {
  try { window.sessionStorage.setItem(key, value); } catch { /* private mode */ }
};
const drop = (key) => {
  try { window.sessionStorage.removeItem(key); } catch { /* private mode */ }
};

/** Does this URL carry a Supabase password-recovery hand-off? */
export function urlIsRecovery(href = window.location.href) {
  let url;
  try { url = new URL(href); } catch { return false; }
  // The implicit flow puts type=recovery in the hash; the PKCE flow puts it in
  // the query beside a code. Both are checked, and nothing else counts.
  const hash = new URLSearchParams((url.hash || "").replace(/^#/, ""));
  if (hash.get("type") === "recovery") return true;
  if (url.searchParams.get("type") === "recovery") return true;
  return false;
}

/**
 * Called once, at import, before the Supabase client exists.
 * Marking is one-way here: only finishing or abandoning the flow clears it.
 */
export function captureRecoveryFromUrl() {
  if (typeof window === "undefined") return false;
  if (urlIsRecovery()) write(FLAG, "1");
  return read(FLAG) === "1";
}

export function isRecoveryPending() {
  if (typeof window === "undefined") return false;
  return read(FLAG) === "1";
}

/** After the password is actually changed, or when the user abandons the flow. */
export function clearRecovery() {
  drop(FLAG);
}

captureRecoveryFromUrl();
