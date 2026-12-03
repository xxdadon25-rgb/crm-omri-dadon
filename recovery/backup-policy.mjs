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

export function makeUploadQuota(existingBlobs, maxBytes = SAFETY_LIMIT_BYTES, headroomBytes = 1024 * 1024) {
  if (!Array.isArray(existingBlobs) || !Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new Error('Invalid storage quota');
  const objects = new Map();
  let reserved = 0;
  for (const object of existingBlobs) {
    if (!object.pathname || !Number.isSafeInteger(object.size) || object.size < 0 || objects.has(object.pathname))
      throw new Error('Invalid or duplicate stored object');
    objects.set(object.pathname, object.size);
    reserved += object.size;
  }
  if (reserved + headroomBytes > maxBytes) throw new Error('Existing backup exceeds capacity guard');
  return {
    reserve(path, bytes) {
      if (!path || !Number.isSafeInteger(bytes) || bytes < 0) throw new Error('Invalid upload');
      if (objects.has(path)) {
        if (objects.get(path) !== bytes) throw new Error('Existing object has unexpected size');
        return false;
      }
      if (reserved + bytes + headroomBytes > maxBytes) throw new Error('Capacity guard reached before upload');
      objects.set(path, bytes);
      reserved += bytes;
      return true;
    },
    used() { return reserved; }
  };
}

export function reusableSnapshotEntries(previousItems, storedBlobs) {
  // Missing or mismatched Blob objects must be fetched again from the source.
  // Otherwise a new manifest could point at an object that cannot be restored.
  const available = new Map(storedBlobs.map(blob => [blob.pathname, blob.size]));
  return previousItems.filter(item =>
    item.blobPath &&
    Number.isSafeInteger(item.bytes) &&
    available.get(item.blobPath) === item.bytes &&
    /^[a-f0-9]{64}$/.test(item.sha256 ?? '')
  );
}

export function newestCompleteManifestBlob(blobs) {
  const manifests = blobs.filter(x => typeof x.pathname==='string'
    && x.pathname.startsWith('quickstock-backup/manifests/')
    && x.pathname.endsWith('.json')
    && !x.pathname.slice('quickstock-backup/manifests/'.length).includes('/'));
  if (manifests.length===0) return null;
  const dated=manifests.map(x => {
    const stamp=x.uploadedAt ?? x.uploaded_at ?? x.createdAt;
    const ms=new Date(stamp).getTime();
    if(!Number.isFinite(ms)) throw new Error('Manifest upload time unavailable; cannot choose newest safely');
    return {blob:x,ms};
  });
  dated.sort((a,b)=>b.ms-a.ms);
  return dated[0].blob;
}
