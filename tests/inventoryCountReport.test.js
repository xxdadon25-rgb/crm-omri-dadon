import { test } from 'node:test';
import assert from 'node:assert/strict';
import { unzipSync, strFromU8 } from 'fflate';
import { countValuation,buildCountWorkbook } from '../src/lib/inventoryCountReport.js';
import { canAccessCrmRoute } from '../src/lib/agentPermissions.js';
test('stock count is manager only',()=>{assert.equal(canAccessCrmRoute('manager','/inventory-count'),true);assert.equal(canAccessCrmRoute('agent','/inventory-count'),false);assert.equal(canAccessCrmRoute('customer','/inventory-count'),false);});
test('stock valuation respects known packaging and flags unclear cost',()=>{assert.equal(countValuation({counted_qty:2,buy_price:1,unit:'קרטון',buy_price_level:'unit',units_per_pack:10,packs_per_carton:5}).value,100);assert.equal(countValuation({counted_qty:2,buy_price:1,unit:'קרטון',buy_price_level:'unit'}).value,null);assert.equal(countValuation({counted_qty:2,buy_price:1,unit:'קרטון'}).note,'בסיס מחיר לא אומת');});
test('xlsx uses counted rows only, keeps zero and escapes source text',()=>{const z=unzipSync(buildCountWorkbook({started_at:'2026-12-13T00:00:00Z',status:'completed',partial:true},[{name:'one & <safe>',sku:'001',counted_qty:0,system_qty:4,buy_price:10,unit:'יחידה'},{name:'NOT_COUNTED',counted_qty:null,system_qty:33,buy_price:10}]));const s=strFromU8(z['xl/worksheets/sheet1.xml']);assert.match(s,/one &amp; &lt;safe&gt;/);assert.match(s,/>001</);assert.match(s,/<c r="G9"><v>0<\/v>/);assert.doesNotMatch(s,/NOT_COUNTED/);});
