import { createHash } from 'node:crypto';

// Pure offline check. This module neither contacts Supabase nor writes to storage.
export function buildRestorePlan(manifest, remoteObjects) {
  if (!manifest || manifest.version !== 1 || !Array.isArray(manifest.items)) {
    throw new Error('Invalid backup manifest');
  }
  if (!Number.isSafeInteger(manifest.count) || manifest.count !== manifest.items.length) {
    throw new Error('Manifest file count mismatch');
  }
  const paths = new Set();
  const remote = new Map(remoteObjects.map(item => [item.pathname, item]));
  const tasks = [];
  let totalBytes = 0;
  for (const item of manifest.items) {
    if (!item.bucket || !item.path || !item.blobPath || !/^[a-f0-9]{64}$/.test(item.sha256)) {
      throw new Error('Invalid item data');
    }
    if (!Number.isSafeInteger(item.bytes) || item.bytes < 0) throw new Error('Invalid item size');
    const key = JSON.stringify([item.bucket, item.path]);
    if (paths.has(key)) throw new Error('Duplicate source path in manifest');
    paths.add(key);
    const stored = remote.get(item.blobPath);
    if (!stored) throw new Error('Referenced backup object is missing');
    if (stored.size !== item.bytes) throw new Error('Backup object size mismatch');
    tasks.push({bucket:item.bucket,path:item.path,blobPath:item.blobPath,bytes:item.bytes,sha256:item.sha256});
    totalBytes += item.bytes;
  }
  if (manifest.bytes !== totalBytes) throw new Error('Manifest total bytes mismatch');
  return {count:tasks.length,bytes:totalBytes,tasks};
}

export function verifyDownloadedBackupObject(bytes, task) {
  const input = Buffer.from(bytes);
  if (input.length !== task.bytes) throw new Error('Downloaded object size mismatch');
  const computed = createHash('sha256').update(input).digest('hex');
  if (computed !== task.sha256) throw new Error('Downloaded object checksum mismatch');
  return true;
}
