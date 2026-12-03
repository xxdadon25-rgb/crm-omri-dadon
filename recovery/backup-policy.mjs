export const SAFETY_LIMIT_BYTES = 750 * 1024 * 1024;

export function planBackup(source, previousItems, existingStoredBytes, limitBytes = SAFETY_LIMIT_BYTES) {
  if (!Number.isSafeInteger(existingStoredBytes) || existingStoredBytes < 0) throw new Error('Invalid stored size');
  const previous = new Map(previousItems.map(item => [JSON.stringify([item.bucket, item.path]), item]));
  const files = [];
  let plannedNewBytes = 0;
  const seen = new Set();
  for (const item of source) {
    const key = JSON.stringify([item.bucket, item.path]);
    if (seen.has(key)) throw new Error('Duplicate source path');
    seen.add(key);
    if (!Number.isSafeInteger(item.bytes) || item.bytes < 0) throw new Error('Invalid source size');
    const old = previous.get(key);
    const reused = !!(old && old.bytes === item.bytes && old.modified === item.modified && old.blobPath && old.sha256);
    if (!reused) plannedNewBytes += item.bytes;
    if (!Number.isSafeInteger(plannedNewBytes)) throw new Error('Overflow');
    files.push({ ...item, reused, previous: reused ? old : null });
  }
  if (existingStoredBytes + plannedNewBytes > limitBytes) throw new Error('Backup capacity exceeded');
  return { files, plannedNewBytes, toCopy: files.filter(item => !item.reused) };
}

export function verifyManifest(manifest) {
  if (manifest.version !== 1 || !Array.isArray(manifest.items)) throw new Error('Invalid manifest');
  const keys = new Set();
  for (const item of manifest.items) {
    if (!item.bucket || !item.path || !item.blobPath || !/^[a-f0-9]{64}$/.test(item.sha256)) throw new Error('Invalid manifest item');
    if (!Number.isSafeInteger(item.bytes) || item.bytes < 0) throw new Error('Invalid manifest item size');
    const key = JSON.stringify([item.bucket, item.path]);
    if (keys.has(key)) throw new Error('Duplicate manifest path');
    keys.add(key);
  }
  if (manifest.items.length !== manifest.count || manifest.items.reduce((sum, item) => sum + item.bytes, 0) !== manifest.bytes)
    throw new Error('Manifest count/size mismatch');
  return true;
}
