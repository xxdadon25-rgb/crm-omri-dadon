import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  DEFAULT_AGENT_COMMISSION_PERCENT,
  commissionForSettledGrossPayment,
} from "../src/lib/agentCommission.js";

test("default commission is the agreed 8% on net cash collected", () => {
  assert.equal(DEFAULT_AGENT_COMMISSION_PERCENT, 8);
  assert.equal(commissionForSettledGrossPayment(23600, 18), 1600);
});

test("a partial settled receipt earns commission only on that portion", () => {
  assert.equal(commissionForSettledGrossPayment(1180, 18), 80);
  assert.equal(commissionForSettledGrossPayment(590, 18), 40);
});

test("historical invoice VAT is not assumed to be today's VAT", () => {
  assert.equal(commissionForSettledGrossPayment(1170, 17), 80);
  assert.equal(commissionForSettledGrossPayment(1180, 18), 80);
  assert.equal(commissionForSettledGrossPayment(1000, 0), 80);
});

test("different authorized rates use the same VAT normalization", () => {
  assert.equal(commissionForSettledGrossPayment(1180, 18, 5), 50);
  assert.equal(commissionForSettledGrossPayment(1180, 18, 0), 0);
  assert.equal(commissionForSettledGrossPayment(1180, 18, 100), 1000);
});

test("invalid amounts and rates are rejected rather than silently counted", () => {
  const cases = [
    [-1, 18, 8], [100, -1, 8], [100, 101, 8],
    [100, 18, -1], [100, 18, 101], [Infinity, 18, 8],
    ["not-money", 18, 8], [100, NaN, 8],
    [null, 18, 8], [undefined, 18, 8],
    [100, null, 8], [100, undefined, 8], [100, "", 8],
  ];
  for (const args of cases) assert.equal(commissionForSettledGrossPayment(...args), null);
});

test("round once, to agorot, for a settled payment allocation", () => {
  assert.equal(commissionForSettledGrossPayment(1.18, 18), 0.08);
  assert.equal(commissionForSettledGrossPayment(11.8, 18), 0.8);
});

// Settlement status, invoice-owner mapping, monthly billing splits, refunds,
// grouped receipts, and payout deduplication are SERVER checks; these tests
// deliberately make no claim that raw payments have been verified as settled.

// A phased rollout can install the ledger without the manager bookkeeping RPCs
// 17 (record payout) and 18 (balance). PostgREST reports a missing function as
// PGRST202; treating that as a load failure took the whole admin screen down,
// ledger and preview included.
test("a not-installed commission RPC is tolerated, not thrown", () => {
  const src = readFileSync(new URL("../src/pages/AgentCommissionAdmin.jsx", import.meta.url), "utf8");
  // PGRST202 is PostgREST's answer for a function that does not exist.
  assert.match(src, /error\.code === "PGRST202"/);
  assert.match(src, /Could not find the function\|does not exist/);
  // Only the two optional RPCs are tolerated; the table reads still throw.
  assert.match(src, /const previewR=tolerateMissing\(preview\), balanceR=tolerateMissing\(balance\)/);
  assert.match(src, /for\(const result of \[agents,ledger,payouts,previewR,balanceR\]\)\{\s*if\(result\.error\)throw result\.error/);
});

test("the admin screen hides the balance and the payout form when 18 is absent", () => {
  const src = readFileSync(new URL("../src/pages/AgentCommissionAdmin.jsx", import.meta.url), "utf8");
  // No figure that looks real while the balance RPC is missing.
  assert.match(src, /missing\?\.balance\?"לא מותקן":money\(balance\)/);
  // The payout form, which needs 17 and a real balance, is not offered.
  assert.match(src, /!q\.error&&!data\?\.missing\?\.balance&&<>/);
  // And a payout attempt against a missing 17 says so instead of "failed".
  assert.match(src, /isRpcNotInstalled\(error\)\)\{[\s\S]*?מיגרציה 17/);
});
