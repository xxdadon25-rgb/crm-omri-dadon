import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { periodGrossProfit } from "../src/lib/periodProfit.js";
const page=readFileSync("src/pages/Reports.jsx","utf8");

test("pending profitability is a legitimate null, never a render-time numeric value",()=>{
  const result=periodGrossProfit([
    {date:"2026-12-03",items:[{name:"ללא מחיר עלות",quantity:1,unit_price:10,total:10,buy_price:null}]}
  ],[],()=>true);
  assert.equal(result.ok,false);
  assert.equal(result.totalSales,null);
});

test("reports page and hidden PDF never format a null profitability total",()=>{
  assert.match(page,/profitability\.totalSales == null \? "ממתין להבהרה"/);
  assert.match(page,/profitability\.totalSales == null \? \(/);
  assert.doesNotMatch(page,/>₪\{profitability\.totalSales\.toLocaleString\(\)\}<\/td>/);
  assert.doesNotMatch(page,/\["סך הכל מכירות", `₪\$\{profitability\.totalSales\.toLocaleString\(\)\}`\]/);
  assert.match(page,/profitability\.ok \? `₪\$\{profitability\.totalCost\.toLocaleString\(\)\}`/);
});
