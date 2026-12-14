import { test } from 'node:test';
import assert from 'node:assert/strict';
import { unzipSync, strFromU8 } from 'fflate';
import { countValuation,buildCountWorkbook } from '../src/lib/inventoryCountReport.js';
import { canAccessCrmRoute } from '../src/lib/agentPermissions.js';
test('stock count is manager only',()=>{assert.equal(canAccessCrmRoute('manager','/inventory-count'),true);assert.equal(canAccessCrmRoute('agent','/inventory-count'),false);assert.equal(canAccessCrmRoute('customer','/inventory-count'),false);});
test('stock valuation respects known packaging and flags unclear cost',()=>{assert.equal(countValuation({counted_qty:2,buy_price:1,unit:'קרטון',buy_price_level:'unit',units_per_pack:10,packs_per_carton:5}).value,100);assert.equal(countValuation({counted_qty:2,buy_price:1,unit:'קרטון',buy_price_level:'unit'}).value,null);assert.equal(countValuation({counted_qty:2,buy_price:1,unit:'קרטון'}).note,'בסיס מחיר לא אומת');});
test('xlsx uses counted rows only, keeps zero and escapes source text',()=>{const z=unzipSync(buildCountWorkbook({started_at:'2026-12-13T00:00:00Z',status:'completed',partial:true},[{name:'one & <safe>',sku:'001',counted_qty:0,system_qty:4,buy_price:10,unit:'יחידה'},{name:'NOT_COUNTED',counted_qty:null,system_qty:33,buy_price:10}]));const s=strFromU8(z['xl/worksheets/sheet1.xml']);assert.match(s,/one &amp; &lt;safe&gt;/);assert.match(s,/>001</);assert.match(s,/<c r="F9"><v>0<\/v>/);assert.doesNotMatch(s,/NOT_COUNTED/);});

test('accountant workbook omits historical stock and differences but keeps the final physical count',()=>{const z=unzipSync(buildCountWorkbook({started_at:'2026-12-13T00:00:00Z',status:'completed',partial:false},[{name:'product',counted_qty:22,system_qty:9999,buy_price:15,unit:'יחידה',buy_price_level:'unit'}]));const s=strFromU8(z['xl/worksheets/sheet1.xml']);assert.match(s,/כמות שנספרה בפועל/);assert.doesNotMatch(s,/כמות במערכת|פער|9999/);assert.match(s,/<c r="F9"><v>22<\/v>/);assert.match(s,/<c r="I9"><v>330<\/v>/);});
test('zero stock review is separated from valuation issues',async()=>{
  const {priceReviewSummary}=await import('../src/lib/inventoryCountReport.js');
  const lines=[{counted_qty:2,buy_price:10,unit:'יחידה'},{counted_qty:0,buy_price:null,unit:'קרטון'},{counted_qty:3,buy_price:1,unit:'יחידה',buy_price_level:'unit'},{counted_qty:null,buy_price:0}];
  assert.deepEqual(priceReviewSummary(lines),{positive:1,zero:1});
  const s=strFromU8(unzipSync(buildCountWorkbook({started_at:'2026-12-13T00:00:00Z',status:'completed'},lines))['xl/worksheets/sheet1.xml']);
  assert.match(s,/מוצרים עם מלאי שדורשים בדיקת מחיר\/יחידה/);
  assert.match(s,/מוצרים ללא מלאי לבדיקה בנפרד/);
  assert.match(s,/אין מלאי – שווי אפס/);
});
test('pack-carton conversion only needs packs per carton; metre pricing is per metre',()=>{
  assert.equal(countValuation({counted_qty:2,buy_price:10,unit:'קרטון',buy_price_level:'pack',packs_per_carton:5}).value,100);
  assert.equal(countValuation({counted_qty:2,buy_price:50,unit:'חבילה',buy_price_level:'carton',packs_per_carton:5}).value,20);
  assert.equal(countValuation({counted_qty:2,buy_price:10,unit:'מטר',buy_price_level:'unit'}).value,20);
});
