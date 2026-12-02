import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const main = readFileSync("src/main.jsx", "utf8");
const app = readFileSync("src/App.jsx", "utf8");
const boundary = readFileSync("src/components/AppErrorBoundary.jsx", "utf8");

test("lazy navigation catches chunk load failure and reloads only once", () => {
  assert.match(main, /addEventListener\('vite:preloadError'/);
  assert.match(main, /event\.preventDefault\(\)/);
  assert.match(main, /now - last < 90_000/);
  assert.match(main, /window\.location\.reload\(\)/);
});

test("React render failure shows a useful error state in both account roles", () => {
  assert.match(app, /<AppErrorBoundary key=\{location\.pathname\}>/);
  assert.match(main, /<AppErrorBoundary>\s*<App \/>/);
  assert.match(boundary, /getDerivedStateFromError/);
  assert.match(boundary, /הדף לא נטען כראוי/);
  assert.match(boundary, /window\.location\.assign\("\/"\)/);
  assert.match(boundary, /this\.props\.children/);
});

test("guard is UI-only; existing authenticated routes remain intact", () => {
  for (const route of ["/portal-access","/orders","/invoices","/agent-commissions","/customers"]) {
    assert.ok(app.includes('path="'+route+'"'), "missing route "+route);
  }
  assert.doesNotMatch(boundary, /supabase\.from\(|supabase\.rpc\(|localStorage\.clear/);
});
