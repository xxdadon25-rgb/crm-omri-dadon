// One-file smoke test, isolated Preview only. No changes to Supabase data.
// Cannot run without private BACKUP_SMOKE_SECRET and explicit preview gate.
// Do not move this handler to production or enable recurring execution.
import { createHash, timingSafeEqual } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { get, list, put } from '@vercel/blob';

const LIMIT = 64 * 1024;
const PREFIX = 'quickstock-smoke-test/';
function authorized(req) {
  const expected = process.env.BACKUP_SMOKE_SECRET;
  const supplied = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
  if (process.env.VERCEL_ENV !== 'preview' || process.env.BACKUP_SMOKE_ENABLED !== 'true') return false;
  if (!expected || supplied.length !== expected.length + 7) return false;
  const value = supplied.startsWith('Bearer ') ? supplied.slice(7) : '';
  return value.length === expected.length && timingSafeEqual(Buffer.from(value), Buffer.from(expected));
}

async function findTinyProduct(supabase) {
  // Only a small non-PII product image is eligible.
  const bucket = supabase.storage.from('product-images');
  const queue = [''];
  while (queue.length) {
    const folder = queue.shift();
    for (let offset = 0;; offset += 100) {
      const { data, error } = await bucket.list(folder, {limit:100,offset,sortBy:{column:'name',order:'asc'}});
      if (error) throw new Error('Unable to list source images');
      for (const item of data ?? []) {
        const path = folder ? folder + '/' + item.name : item.name;
        if (!item.id) {
          if (item.name !== '.emptyFolderPlaceholder') queue.push(path);
        } else {
          const size = Number(item.metadata?.size);
          if (Number.isSafeInteger(size) && size > 0 && size <= LIMIT) return {path,size};
        }
      }
      if (!data || data.length < 100) break;
    }
  }
  throw new Error('No suitable tiny test image');
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ok:false});
  if (!authorized(req)) return res.status(401).json({ok:false});
  try {
    const url = process.env.VITE_SUPABASE_URL;
    const secret = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!url || !secret || !process.env.BLOB_STORE_ID) throw new Error('Unavailable private configuration');
    const supabase = createClient(url, secret, {auth:{persistSession:false,autoRefreshToken:false}});
    const image = await findTinyProduct(supabase);
    const {data,error} = await supabase.storage.from('product-images').download(image.path);
    if (error || !data) throw new Error('Unable to read source file');
    const bytes = Buffer.from(await data.arrayBuffer());
    if (bytes.length !== image.size) throw new Error('Source size changed');
    const digest = createHash('sha256').update(bytes).digest('hex');
    const blobPath = PREFIX + digest; // content-addressed & idempotent
    const existing = await list({prefix:blobPath,limit:100});
    if (!existing.blobs.some(b => b.pathname === blobPath && b.size === bytes.length)) {
      await put(blobPath, bytes, {access:'private',addRandomSuffix:false,contentType:'application/octet-stream'});
    }
    const copied = await get(blobPath, {access:'private',useCache:false});
    if (!copied || copied.statusCode !== 200 || !copied.stream) throw new Error('Unable to read private copy');
    const restored = Buffer.from(await new Response(copied.stream).arrayBuffer());
    if (restored.length !== image.size || createHash('sha256').update(restored).digest('hex') !== digest)
      throw new Error('SHA256 verification failed');
    return res.status(200).json({ok:true,files:1,bytes:restored.length,sha256_verified:true,source_unchanged:true});
  } catch (error) {
    console.error('Backup smoke test failed', error?.message?.slice(0,120));
    return res.status(500).json({ok:false,error:'Preview backup verification failed'});
  }
}
