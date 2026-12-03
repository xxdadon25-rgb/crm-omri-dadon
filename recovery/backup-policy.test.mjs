import test from 'node:test';
import assert from 'node:assert/strict';
import { planBackup, verifyManifest } from './backup-policy.mjs';
const hash = 'a'.repeat(64);
const old = {bucket:'product-images',path:'1.png',bytes:8,modified:'time1',blobPath:'quickstock-backup/objects/a',sha256:hash};
test('unchanged files reuse an existing verified blob reference', () => {
  const plan = planBackup([old], [old], 100, 150);
  assert.equal(plan.toCopy.length,0);
  assert.equal(plan.plannedNewBytes,0);
});
test('changed file is copied, prior version is not destroyed', () => {
  const plan = planBackup([{...old,modified:'time2'}], [old], 100, 150);
  assert.equal(plan.toCopy.length,1);
  assert.equal(plan.plannedNewBytes,8);
});
test('capacity limit halts before upload', () => {
  assert.throws(() => planBackup([{...old,modified:'time2'}], [old],145,150), /capacity/);
});
test('duplicate source paths are rejected', () => {
  assert.throws(()=>planBackup([old,old],[],0),/Duplicate/);
});
test('invalid manifest is rejected',()=>{
  assert.throws(()=>verifyManifest({version:1,count:1,bytes:4,items:[old]}),/mismatch/);
});
test('complete manifest is accepted',()=>{
  assert.equal(verifyManifest({version:1,count:1,bytes:8,items:[old]}),true);
});
