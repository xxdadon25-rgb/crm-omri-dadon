import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const debt=readFileSync("src/pages/DebtSummary.jsx","utf8");
const entity=readFileSync("src/api/entities.js","utf8");
const ledger=readFileSync("src/pages/CustomerLedger.jsx","utf8");

test("debt summary sorts credit notes by an existing DB column",()=>{
  assert.match(debt,/base44\.entities\.CreditNote\.list\("-created_at"\)/);
  assert.doesNotMatch(debt,/base44\.entities\.CreditNote\.list\(\)/);
  assert.match(entity,/sort\.startsWith\('-'\)/);
  assert.match(ledger, /\.order\("created_at", \{ ascending: false \}\)/);
});
test("debt summary does not show incorrect totals or auto-block when credits fail",()=>{
  assert.match(debt,/!loading && !creditNotesError && rows\.length > 0/);
  assert.match(debt,/loadingCreditNotes \|\| creditNotesError \|\| syncedRef\.current/);
  assert.match(debt,/creditNotesError \? \(/);
});
