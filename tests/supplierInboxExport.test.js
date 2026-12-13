import { test } from "node:test";
import assert from "node:assert/strict";
import { unzipSync } from "fflate";
import { fileHash, inboxKey, readInboxKey } from "../src/components/suppliers/quotes/bulkSupplierInbox.js";
import { selectExportRows, validateExportRows, buildInboxZip, MAX_EXPORT_BYTES } from "../src/components/suppliers/quotes/supplierInboxExport.js";

async function fixture(name, contents) {
  const data = new Blob([contents]);
  const hash = await fileHash(data);
  return { row: { ...readInboxKey(inboxKey(hash,name)), size: data.size }, data };
}
test("selects precise prefixes, deduplicates and refuses missing or invalid IDs", async () => {
  const {row:a} = await fixture("a.pdf","one");
  const {row:b} = await fixture("b.pdf","two");
  assert.deepEqual(selectExportRows([a,b], a.hash.slice(0,8)+","+b.hash.slice(0,8)+" "+a.hash), [a,b]);
  assert.throws(()=>selectExportRows([a,b],"ffffffff"), /מזהה/);
  assert.throws(()=>selectExportRows([a,b],"../../"), /מזהי/);
  assert.throws(()=>selectExportRows([a,a],a.hash.slice(0,8)), /חד/);
});
test("ZIP preserves both originals exactly even with identical names", async () => {
  const a=await fixture("חשבונית.png","one"), b=await fixture("חשבונית.png","two");
  const storage=new Map([[a.row.path,a.data],[b.row.path,b.data]]);
  const progress=[];
  const bytes=await buildInboxZip({download: async path=>({data:storage.get(path)})},[a.row,b.row],p=>progress.push(p));
  const entries=Object.entries(unzipSync(bytes));
  assert.equal(entries.length,2);
  assert.deepEqual(entries.map(([,v])=>new TextDecoder().decode(v)),["one","two"]);
  assert.equal(entries[0][0],"חשבונית.png");
  assert.deepEqual(progress.map(p=>p.done),[0,1,2]);
});
test("fails closed on corrupt, inaccessible, forged or oversized files", async () => {
  const a=await fixture("../a.pdf","one");
  await assert.rejects(buildInboxZip({download:async()=>({data:new Blob(["tampered"])})},[a.row]),/שלמות/);
  await assert.rejects(buildInboxZip({download:async()=>({error:new Error("denied")})},[a.row]),/להוריד/);
  assert.throws(()=>validateExportRows([{...a.row,path:"other/private"}]),/תקינה/);
  assert.throws(()=>validateExportRows([{...a.row,size:MAX_EXPORT_BYTES+1}]),/80MB/);
  const zip=unzipSync(await buildInboxZip({download:async()=>({data:a.data})},[a.row]));
  assert.ok(Object.keys(zip).every(n=>!n.includes("/")&&!n.startsWith(".")));
});
