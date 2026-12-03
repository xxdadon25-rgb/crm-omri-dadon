// Prepared disaster-recovery Storage mirror. NOT activated on production.
// Security: CRON_SECRET authorization + explicit feature flag.
// Immutable content objects; complete manifests are written last.
// Never delete or modify the source Supabase objects.
import { createHash } from 'node:crypto';
import { list, get, put } from '@vercel/blob';
import { createClient } from '@supabase/supabase-js';
import { planBackup, verifyManifest, makeUploadQuota, reusableSnapshotEntries } from '../recovery/backup-policy.mjs';

const BUCKETS = ['delivery-documents', 'expense-attachments', 'payment-attachments',
  'payment-receipts', 'product-images', 'supplier-quotes'];
const PREFIX = 'quickstock-backup/';
const MAX_BYTES = 750 * 1024 * 1024; // guard below current 1GB hobby allowance
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_IN_FLIGHT = 4;
const MAX_UPLOADS_PER_RUN = 100; // bounded uploads; progress resumes from existing content-addressed objects
const REQUEST_BUDGET_MS = 240_000;
export const config = { maxDuration: 300 };

function assertConfigured(request) {
  if (!process.env.CRON_SECRET || request.headers.authorization !== `Bearer ${process.env.CRON_SECRET}`)
    throw Object.assign(new Error('Unauthorized'), { status: 401 });
  if (process.env.ENABLE_STORAGE_BACKUP !== 'true')
    throw Object.assign(new Error('Backup not enabled'), { status: 503 });
  if (!process.env.SUPABASE_SERVICE_ROLE_KEY || !process.env.VITE_SUPABASE_URL || !process.env.BLOB_STORE_ID)
    throw Object.assign(new Error('Missing backup configuration'), { status: 503 });
}

async function allBlobs(prefix) {
  const found = []; let cursor;
  do {
    const page = await list({ prefix, limit: 1000, ...(cursor ? { cursor } : {}) });
    found.push(...page.blobs);
    cursor = page.hasMore ? page.cursor : undefined;
    if (page.hasMore && !cursor) throw new Error('Blob pagination failed');
  } while (cursor);
  return found;
}

async function readManifest(blob) {
  if (!blob) return null;
  const result = await get(blob.url, { access: 'private' });
  if (!result?.stream) throw new Error('Cannot read previous manifest');
  const data = await new Response(result.stream).json();
  if (data.version !== 1 || !Array.isArray(data.items)) throw new Error('Invalid manifest');
  return data;
}

async function listSource(supabase) {
  const files = [];
  for (const bucket of BUCKETS) {
    async function visit(prefix='') {
      let offset=0;
      do {
        const { data, error } = await supabase.storage.from(bucket).list(prefix, {
          limit: 100, offset, sortBy: { column: 'name', order: 'asc' }
        });
        if (error) throw new Error(`Cannot list source bucket ${bucket}: ${error.message}`);
        for (const file of data ?? []) {
          if (!file.name || file.name === '.emptyFolderPlaceholder') continue;
          const name = prefix ? prefix + '/' + file.name : file.name;
          if (!file.id) await visit(name);
          else {
            const bytes = Number(file.metadata?.size);
            if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > MAX_FILE_BYTES)
              throw new Error('Source file size invalid: ' + bucket);
            files.push({ bucket, path: name, bytes, modified: file.updated_at ?? file.created_at ?? null });
          }
        }
        if (!data || data.length < 100) break;
        offset += 100;
      } while (true);
    }
    await visit();
  }
  return files;
}

async function runBackup() {
  const started = Date.now();
  const supabase = createClient(process.env.VITE_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { persistSession: false, autoRefreshToken: false } });
  const [blobs, source] = await Promise.all([allBlobs(PREFIX), listSource(supabase)]);
  const totalStored = blobs.reduce((n, b) => n + Number(b.size || 0), 0);
  const manifests = blobs.filter(b => b.pathname.startsWith(PREFIX+'manifests/') && b.pathname.endsWith('.json'))
    .sort((a,b)=>a.pathname.localeCompare(b.pathname));
  const previous = await readManifest(manifests.at(-1));
  if (previous) verifyManifest(previous);
  // A partial previous run can already contain new objects. Use actual per-put accounting below.
  const availablePrevious = reusableSnapshotEntries(previous?.items ?? [], blobs);
  const plan = planBackup(source, availablePrevious, 0, MAX_BYTES);
  const quota = makeUploadQuota(blobs, MAX_BYTES);
  const items = new Array(source.length);
  const newFiles = [];
  for (let i=0; i<plan.files.length; i++) {
    if (plan.files[i].reused)
      items[i] = {...source[i], blobPath: plan.files[i].previous.blobPath,
        sha256: plan.files[i].previous.sha256};
    else newFiles.push(i);
  }
  // In-flight copies are limited. A failed copy prevents the new manifest from publishing.
  let index=0;
  let uploaded=0;
  async function worker() {
    while(index<newFiles.length) {
      const at=newFiles[index++], file=source[at];
      if(Date.now()-started>REQUEST_BUDGET_MS) throw new Error('Runtime budget exhausted; no snapshot committed');
      const {data,error}=await supabase.storage.from(file.bucket).download(file.path);
      if(error || !data) throw new Error('Cannot download source '+file.bucket);
      const bytes=Buffer.from(await data.arrayBuffer());
      if(bytes.length!==file.bytes) throw new Error('Source changed during download');
      const sha256=createHash('sha256').update(bytes).digest('hex');
      const keyHash=createHash('sha256').update(file.bucket+'\u0000'+file.path).digest('hex');
      const blobPath=PREFIX+'objects/'+keyHash+'/'+sha256;
      // If an earlier interrupted run uploaded it, use that immutable content object.
      if (quota.reserve(blobPath, bytes.length)) {
        if (uploaded >= MAX_UPLOADS_PER_RUN) {
          // Release is not needed: the quota reservation is local to this invocation.
          // No partial manifest is published; the next run discovers existing objects.
          continue;
        }
        uploaded++;
        await put(blobPath, bytes, {access:'private', addRandomSuffix:false, contentType:'application/octet-stream'});
      }
      items[at]={...file,blobPath,sha256};
    }
  }
  await Promise.all(Array.from({length:Math.min(MAX_IN_FLIGHT,newFiles.length)},()=>worker()));
  if(items.some(x=>!x)) {
    return {complete:false, uploaded, remaining:items.filter(x=>!x).length,
      sourceCount:source.length, note:'Partial upload: no complete snapshot published'};
  }
  const stamp=new Date().toISOString().replace(/[:.]/g,'-');
  const manifest={version:1, createdAt:new Date().toISOString(), sourceProject:'nzmpxacaovhtmyvhtjtb',
    items, count:items.length, bytes:items.reduce((x,i)=>x+i.bytes,0)};
  verifyManifest(manifest);
  // Fail closed if the live source changed while copying; do not publish an inconsistent snapshot.
  const sourceAfter = await listSource(supabase);
  const fingerprint = arr => createHash('sha256')
    .update(JSON.stringify(arr.map(x => [x.bucket, x.path, x.bytes, x.modified])
      .sort((a,b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))))
    .digest('hex');
  if (fingerprint(sourceAfter) !== fingerprint(source))
    throw new Error('Source changed during backup; snapshot not committed');
  // Check the actual object listing again before committing to catch unusual cost growth.
  const actualBlobs=await allBlobs(PREFIX);
  const manifestBytes=Buffer.byteLength(JSON.stringify(manifest));
  if(actualBlobs.reduce((n,b)=>n+Number(b.size||0),0)+manifestBytes>MAX_BYTES)
    throw new Error('Storage threshold exceeded; snapshot not committed');
  await put(PREFIX+'manifests/'+stamp+'.json', JSON.stringify(manifest),
    {access:'private',addRandomSuffix:false,contentType:'application/json'});
  return {count:items.length,changed:newFiles.length,bytes:manifest.bytes,
    snapshot:stamp, warning:'No restore validation yet'};
}

export default async function handler(req,res) {
  if(req.method!=='GET') return res.status(405).json({ok:false});
  try {
    assertConfigured(req);
    const result=await runBackup();
    return res.status(200).json({ok:true,...result});
  } catch(e) {
    const status=e?.status??500;
    // Do not leak object paths, customers or credentials in HTTP responses.
    console.error('Storage mirror failed',e?.message?.slice(0,180));
    return res.status(status).json({ok:false,error:status===401?'Unauthorized':'Backup failed or disabled'});
  }
}
