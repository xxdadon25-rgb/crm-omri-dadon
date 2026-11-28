// THE PUBLIC PDF CONTRACT, between each Edge function and the page that calls it.
//
// Customer-facing PDF links are the one part of this system an outsider sees,
// and the frontend and the function are deployed by DIFFERENT mechanisms —
// Vercel ships the page, the Supabase CLI ships the function. Ship one without
// the other and a customer gets a broken link or a document with no business
// identity on it. These checks state the contract so that cannot pass quietly.
//
// Deno is not installed, so the functions are not executed here; what is
// verified is that every field a page reads is a field its function returns,
// and that neither needs anything production does not already have.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");

const PAIRS = [
  { fn: "public-order-pdf",       page: "src/pages/OrderPDFPreview.jsx",      doc: "order",       table: "orders" },
  { fn: "public-credit-note-pdf", page: "src/pages/CreditNotePDFPreview.jsx", doc: "credit_note", table: "credit_notes" },
  { fn: "public-quote-pdf",       page: "src/pages/QuotePDFPreview.jsx",      doc: "quote",       table: "quotes" },
];

for (const { fn, page, doc, table } of PAIRS) {
  test(`${fn}: the page calls it, and it answers with what the page reads`, () => {
    const src = read(`supabase/functions/${fn}/index.ts`);
    const ui = read(page);

    // The page must go through the function, never read the table anonymously.
    assert.match(ui, new RegExp(`functions\\.invoke\\(\\s*\\n?\\s*"${fn}"`),
      `${page} does not invoke ${fn}`);
    assert.doesNotMatch(ui, new RegExp(`from\\("${table}"\\)`),
      `${page} still reads ${table} directly`);
    assert.doesNotMatch(ui, /from\("business_settings"\)/,
      `${page} still reads business_settings directly`);

    // Both sides must agree on the document key and on `business`.
    assert.match(src, new RegExp(`${doc}:\\s*\\{`), `${fn} does not return a ${doc} object`);
    assert.match(src, /business:\s*\{/, `${fn} does not return a business object`);
    assert.match(ui, new RegExp(`\\.${doc}\\b|\\[\\s*"${doc}"\\s*\\]`), `${page} never reads .${doc}`);
    assert.match(ui, /\.business\b/, `${page} never reads .business`);

    // It must run on the database production has today: service role, the
    // document table, and business_settings. Nothing staged, nothing agent.
    assert.match(src, /SERVICE_ROLE_KEY/);
    assert.doesNotMatch(src, /sales_agent/, `${fn} depends on staged agent objects`);
  });
}

test("the DEPLOYED order function predates the contract — order matters", () => {
  // This is the live gap, recorded so the deployment sequence is not guessed:
  // the version in production returns no `business` object, so the new page
  // would render an order PDF with no business identity. The functions go
  // first, or together — never after.
  const pageWantsBusiness = /setBusinessSettings\(\s*orderResponse\.business/
    .test(read("src/pages/OrderPDFPreview.jsx"));
  assert.ok(pageWantsBusiness,
    "OrderPDFPreview no longer takes business from the function; re-check the deployment order");
});

test("every public PDF function refuses a request that names no document", () => {
  for (const { fn } of PAIRS) {
    const src = read(`supabase/functions/${fn}/index.ts`);
    assert.match(src, /invalid_(order|credit_note|quote)_id/, `${fn} has no id validation`);
    assert.match(src, /UUID_RE|uuid/i, `${fn} does not check the id shape`);
    // A customer must never be handed a database message.
    assert.doesNotMatch(src, /error\.message/, `${fn} may leak a database message`);
  }
});
