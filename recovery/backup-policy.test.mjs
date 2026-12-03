import test from 'node:test';
import assert from 'node:assert/strict';
import { planBackup, verifyManifest, makeUploadQuota, reusableSnapshotEntries, newestCompleteManifestBlob } from './backup-policy.mjs';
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

test('reuses a previously copied object after interrupted run', () => {
  const quota = makeUploadQuota([{pathname:'object-a',size:30}], 100, 10);
  assert.equal(quota.reserve('object-a',30),false);
  assert.equal(quota.reserve('object-b',40),true);
  assert.equal(quota.used(),70);
});
test('rejects object key collisions with differing sizes', () => {
  const quota = makeUploadQuota([{pathname:'object-a',size:30}], 100, 10);
  assert.throws(() => quota.reserve('object-a',31), /unexpected size/);
});
test('guards capacity before copying the new blob', () => {
  const quota = makeUploadQuota([{pathname:'object-a',size:70}], 100, 10);
  assert.throws(() => quota.reserve('object-b',21), /Capacity/);
});
test('reserves storage even with concurrent upload calls', async () => {
  const quota = makeUploadQuota([], 100, 10);
  const result = await Promise.allSettled([Promise.resolve().then(()=>quota.reserve('a',50)),Promise.resolve().then(()=>quota.reserve('b',50))]);
  assert.equal(result.filter(x=>x.status==='fulfilled').length,1);
  assert.equal(result.filter(x=>x.status==='rejected').length,1);
});

test('a missing previously backed-up object is not reused', () => {
  const safe = reusableSnapshotEntries([old], []);
  assert.equal(safe.length, 0);
  const plan = planBackup([old], safe, 0, 100);
  assert.equal(plan.toCopy.length, 1);
});
test('an unchanged previous object is reusable when Blob really has it', () => {
  const safe = reusableSnapshotEntries([old], [{pathname:old.blobPath,size:old.bytes}]);
  assert.equal(safe.length, 1);
  const plan = planBackup([old], safe, 0, 100);
  assert.equal(plan.toCopy.length, 0);
});
test('a truncated backup file must be recopied', () => {
  const safe = reusableSnapshotEntries([old], [{pathname:old.blobPath,size:old.bytes-1}]);
  assert.equal(safe.length, 0);
});
test('reusability requires a valid original checksum', () => {
  const safe = reusableSnapshotEntries([{...old,sha256:'x'}], [{pathname:old.blobPath,size:old.bytes}]);
  assert.equal(safe.length, 0);
});

test('chooses most recently uploaded snapshot, not misleading alphabetical filename', () => {
 const files=[
  {pathname:'quickstock-backup/manifests/initial-2026-12-04.json',uploadedAt:'2026-12-04T00:00:00Z'},
  {pathname:'quickstock-backup/manifests/2026-12-05T03-15-00-000Z.json',uploadedAt:'2026-12-05T03:15:00Z'},
  {pathname:'quickstock-backup/partial-manifests/other.json',uploadedAt:'2026-12-06T00:00:00Z'}
 ];
 assert.equal(newestCompleteManifestBlob(files).pathname,files[1].pathname);
});
test('fails closed if manifest timestamp is missing',()=>{
 assert.throws(()=>newestCompleteManifestBlob([{pathname:'quickstock-backup/manifests/a.json'}]),/time unavailable/);
});
test('handles no committed snapshots',()=>{
 assert.equal(newestCompleteManifestBlob([{pathname:'quickstock-backup/partial-manifests/x.json'}]),null);
});
