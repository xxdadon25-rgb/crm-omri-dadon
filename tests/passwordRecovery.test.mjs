// THE WHOLE RECOVERY FLOW, driven through the real screen.
//
//   node tests/passwordRecovery.test.mjs        (needs: npm i --no-save jsdom)
//
// The real ResetPassword component is bundled with esbuild, with
// @/api/supabaseClient replaced by a fake that records what it was asked to do,
// and rendered into jsdom. Nothing talks to Supabase, no user and no password
// anywhere is touched.
import { JSDOM } from "jsdom";
import * as esbuild from "esbuild";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const check = (what, ok, extra = "") => {
  if (ok) { pass++; console.log(`  PASS  ${what}`); }
  else { fail++; console.log(`  FAIL  ${what}${extra ? "  " + extra : ""}`); }
};

// ---------------------------------------------------------------------------
// The fake client. updateUser and signOut only record the call.
// ---------------------------------------------------------------------------
const tmp = mkdtempSync(join(tmpdir(), "qs-recovery-"));
writeFileSync(join(tmp, "fakeSupabase.js"), `
export const calls = { updateUser: [], signOut: 0, listeners: [] };
export const supabase = {
  auth: {
    onAuthStateChange(cb) {
      calls.listeners.push(cb);
      return { data: { subscription: { unsubscribe() {} } } };
    },
    async getSession() { return { data: { session: globalThis.__session ?? null } }; },
    async updateUser(args) {
      calls.updateUser.push(args);
      return globalThis.__updateFails
        ? { error: { message: "New password should be different from the old password." } }
        : { error: null };
    },
    async signOut() { calls.signOut += 1; return { error: null }; },
  },
};
export default supabase;
`);

const entry = join(tmp, "entry.jsx");
writeFileSync(entry, `
import React from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import ResetPassword from "@/pages/ResetPassword.jsx";
import { calls } from "fake-supabase";
import * as recovery from "@/lib/passwordRecovery";
window.__render = () => {
  const host = document.getElementById("root");
  // The screen renders a <Link>, so it needs a router context.
  createRoot(host).render(
    React.createElement(MemoryRouter, { initialEntries: ["/reset-password"] },
      React.createElement(ResetPassword)));
};
window.__calls = calls;
window.__recovery = recovery;
`);

const bundle = await esbuild.build({
  entryPoints: [entry],
  bundle: true, write: false, format: "iife", jsx: "automatic",
  loader: { ".js": "jsx" },
  define: { "process.env.NODE_ENV": '"development"' },
  alias: {
    "fake-supabase": join(tmp, "fakeSupabase.js"),
    "@/api/supabaseClient": join(tmp, "fakeSupabase.js"),
    "@": resolve(REPO, "src"),
  },
  // The entry lives in a temp dir, so esbuild needs to be told where this
  // project's modules are.
  absWorkingDir: REPO,
  nodePaths: [resolve(REPO, "node_modules")],
  logLevel: "error",
});
const code = bundle.outputFiles[0].text;

const boot = async ({ href, session }) => {
  const dom = new JSDOM(`<!doctype html><html><body><div id="root"></div></body></html>`, {
    url: href, runScripts: "outside-only", pretendToBeVisual: true,
  });
  const w = dom.window;
  w.__session = session ?? null;
  w.__updateFails = false;
  // jsdom has no sessionStorage quirks to work around, but the module must see
  // a real one, and location.href is what it reads at import.
  w.eval(code);
  w.__render();
  // React 18 renders asynchronously and readiness waits on getSession(), so
  // settle until the screen has actually decided: either the form or the
  // invalid-link message. A fixed number of ticks was flaky.
  // The FIRST render is always the invalid-link screen, because readiness is
  // decided asynchronously. So when a recovery is pending, wait for the form;
  // otherwise wait for the refusal. Waiting for "either" would always stop on
  // the initial render and test nothing.
  const wantForm = w.__recovery.isRecoveryPending();
  for (let i = 0; i < 80; i++) {
    const ok = wantForm
      ? w.document.querySelector("#password")
      : /קישור לא תקין/.test(w.document.body.textContent);
    if (ok) break;
    await new Promise((r) => w.setTimeout(r, 1));
  }
  return w;
};

const text = (w) => w.document.body.textContent.replace(/\s+/g, " ");
const typeInto = (w, el, value) => {
  if (!el) throw new Error("typeInto: the field is not on the page");
  const setter = Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype, "value").set;
  setter.call(el, value);
  el.dispatchEvent(new w.Event("input", { bubbles: true }));
};

const RECOVERY_URL = "http://localhost/reset-password#access_token=fake&type=recovery";
const PLAIN_URL = "http://localhost/reset-password";

// ---------------------------------------------------------------------------
console.log("\n1. A RECOVERY LINK SHOWS THE PASSWORD FORM");
{
  const w = await boot({ href: RECOVERY_URL, session: { user: { id: "u1" } } });
  check("the flag was captured from the URL", w.__recovery.isRecoveryPending());
  const pw = w.document.querySelector("#password");
  const cf = w.document.querySelector("#confirm");
  check("a new-password field is shown", !!pw);
  check("a confirmation field is shown", !!cf);
  check("it is not the invalid-link screen", !/קישור לא תקין/.test(text(w)), text(w).slice(0, 80));
  check("nothing was updated just by arriving", w.__calls.updateUser.length === 0);
}

// ---------------------------------------------------------------------------
console.log("\n2. THE EVENT IS NOT REQUIRED — THE HASH IS ALREADY CONSUMED");
{
  // This is the actual bug: by the time the page mounts, PASSWORD_RECOVERY has
  // already fired, so a page that waits for the event shows "invalid link".
  const w = await boot({ href: RECOVERY_URL, session: { user: { id: "u1" } } });
  check("the form appears without any PASSWORD_RECOVERY event",
    !!w.document.querySelector("#password"));
  check("  and no listener had to fire", w.__calls.listeners.length >= 1);
}

// ---------------------------------------------------------------------------
console.log("\n3. WITHOUT A RECOVERY LINK THERE IS NO FORM");
{
  const w = await boot({ href: PLAIN_URL, session: null });
  check("no flag", !w.__recovery.isRecoveryPending());
  check("the invalid-link screen is shown", /קישור לא תקין/.test(text(w)));
  check("  and no password field exists", !w.document.querySelector("#password"));
}

// ---------------------------------------------------------------------------
console.log("\n4. THE FORM REFUSES A SHORT OR MISMATCHED PASSWORD");
{
  const w = await boot({ href: RECOVERY_URL, session: { user: { id: "u1" } } });
  const form = w.document.querySelector("form");
  typeInto(w, w.document.querySelector("#password"), "abc");
  typeInto(w, w.document.querySelector("#confirm"), "abc");
  form.dispatchEvent(new w.Event("submit", { bubbles: true, cancelable: true }));
  await new Promise((r) => w.setTimeout(r, 0));
  check("a 3-character password is refused", /לפחות 6 תווים/.test(text(w)), text(w).slice(0, 90));
  check("  and nothing was sent to Supabase", w.__calls.updateUser.length === 0);

  typeInto(w, w.document.querySelector("#password"), "correct-horse");
  typeInto(w, w.document.querySelector("#confirm"), "correct-hoers");
  form.dispatchEvent(new w.Event("submit", { bubbles: true, cancelable: true }));
  await new Promise((r) => w.setTimeout(r, 0));
  check("a mismatch is refused", /אינן תואמות/.test(text(w)), text(w).slice(0, 90));
  check("  and still nothing was sent", w.__calls.updateUser.length === 0);
}

// ---------------------------------------------------------------------------
console.log("\n5. A GOOD PASSWORD IS SET, THE SESSION ENDS, THE FLAG CLEARS");
{
  const w = await boot({ href: RECOVERY_URL, session: { user: { id: "u1" } } });
  const form = w.document.querySelector("form");
  typeInto(w, w.document.querySelector("#password"), "correct-horse-battery");
  typeInto(w, w.document.querySelector("#confirm"), "correct-horse-battery");
  form.dispatchEvent(new w.Event("submit", { bubbles: true, cancelable: true }));
  for (let i = 0; i < 6; i++) await new Promise((r) => w.setTimeout(r, 0));

  check("updateUser was called exactly once", w.__calls.updateUser.length === 1,
    String(w.__calls.updateUser.length));
  check("  with the typed password",
    w.__calls.updateUser[0]?.password === "correct-horse-battery");
  check("  and with nothing else", Object.keys(w.__calls.updateUser[0] ?? {}).join() === "password");
  check("the recovery session was signed out", w.__calls.signOut === 1, String(w.__calls.signOut));
  check("THE FLAG IS CLEARED — the app is reachable again",
    !w.__recovery.isRecoveryPending());
  check("the success screen is shown", /בהצלחה/.test(text(w)), text(w).slice(0, 80));
}

// ---------------------------------------------------------------------------
console.log("\n6. A FAILED UPDATE KEEPS THE FLOW SHUT");
{
  const w = await boot({ href: RECOVERY_URL, session: { user: { id: "u1" } } });
  w.__updateFails = true;
  const form = w.document.querySelector("form");
  typeInto(w, w.document.querySelector("#password"), "correct-horse-battery");
  typeInto(w, w.document.querySelector("#confirm"), "correct-horse-battery");
  form.dispatchEvent(new w.Event("submit", { bubbles: true, cancelable: true }));
  for (let i = 0; i < 6; i++) await new Promise((r) => w.setTimeout(r, 0));

  check("the error is shown", /different from the old password/.test(text(w)), text(w).slice(0, 120));
  check("THE FLAG IS STILL SET — no way into the app", w.__recovery.isRecoveryPending());
  check("  and the session was NOT signed out", w.__calls.signOut === 0);
}

// ---------------------------------------------------------------------------
console.log("\n7. THE GUARD AND THE URL RULE");
{
  const guard = readFileSync(resolve(REPO, "src/components/ProtectedRoute.jsx"), "utf8");
  check("ProtectedRoute redirects a pending recovery to the form",
    /isRecoveryPending\(\)\)\s*\{\s*return <Navigate to="\/reset-password" replace \/>/.test(guard));
  const idx = guard.indexOf("isRecoveryPending()");
  check("  before the loading check, so no render slips through",
    idx > 0 && idx < guard.indexOf("isLoadingAuth || !authChecked"));
  const main = readFileSync(resolve(REPO, "src/main.jsx"), "utf8");
  check("main.jsx captures the URL before the client is created",
    main.indexOf("@/lib/passwordRecovery") < main.indexOf("@/App.jsx"));

  const { urlIsRecovery } = await import("../src/lib/passwordRecovery.js");
  check("hash type=recovery counts",
    urlIsRecovery("http://x/reset-password#access_token=a&type=recovery"));
  check("query type=recovery counts (PKCE)",
    urlIsRecovery("http://x/reset-password?code=abc&type=recovery"));
  check("an ordinary magic-link sign-in does NOT count",
    !urlIsRecovery("http://x/#access_token=a&type=magiclink"));
  check("a plain URL does not count", !urlIsRecovery("http://x/reset-password"));
  // The common misconfiguration: the Supabase project's redirect allow-list
  // does not contain /reset-password, so the link lands on the Site URL with
  // the recovery hash attached. The flag is set from the URL wherever it
  // lands, and ProtectedRoute sends it to the form — which is why the capture
  // is global and not inside the reset page.
  check("a recovery hash on the site root still counts",
    urlIsRecovery("http://x/#access_token=a&type=recovery"));
  check("rubbish does not count", !urlIsRecovery("not a url"));
}

console.log(`\n==== ${pass} passed, ${fail} failed ====`);
process.exit(fail ? 1 : 0);
