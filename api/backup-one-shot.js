// Temporary read-back smoke test; GET is intentionally one-time and time-limited.
// Only works on SSO-protected Preview deployments, never in Production.
// Delete after verification. Does not edit/delete source data.
import { createHash } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { get, list, put } from '@vercel/blob';

const EXPIRES = Date.parse('2026-12-03T23:05:00Z');
const PREFIX = 'quickstock-smoke-test/';
const MAX_BYTES = 4096;

export default async function handler(req,res) {
  res.setHeader('Cache-Control','no-store, private');
  if (req.method !== 'GET') return res.status(405).json({ok:false});
  if (process.env.VERCEL_ENV !== 'preview' || process.env.BACKUP_SMOKE_ENABLED !== 'true' || Date.now()>EXPIRES)
    return res.status(404).json({ok:false});
  if (!process.env.VITE_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY || !process.env.BLOB_STORE_ID)
    return res.status(503).json({ok:false});

  try {
    // Strict one-object quota: no further uploads once ANY prior smoke-test object exists.
    const prior=await list({prefix:PREFIX,limit:5});
    if (prior.blobs.length) {
      return res.status(200).json({ok:true,already_done:true,objects:prior.blobs.length,
        bytes:prior.blobs.reduce((s,o)=>s+o.size,0)});
    }
    const supabase=createClient(process.env.VITE_SUPABASE_URL,process.env.SUPABASE_SERVICE_ROLE_KEY,
      {auth:{persistSession:false,autoRefreshToken:false}});
    const bucket=supabase.storage.from('product-images');
    let chosen=null;
    async function scan(prefix='') {
      for(let offset=0;offset<1000;offset+=100) {
        const {data,error}=await bucket.list(prefix,{limit:100,offset,sortBy:{column:'name',order:'asc'}});
        if(error) throw new Error('Source listing failed');
        for(const file of data??[]) {
          const path=prefix?prefix+'/'+file.name:file.name;
          if(file.id) {
            const bytes=Number(file.metadata?.size);
            if(Number.isSafeInteger(bytes)&&bytes>0&&bytes<=MAX_BYTES) return {path,bytes};
          } else if(file.name!=='.emptyFolderPlaceholder') {
            const found=await scan(path);
            if(found) return found;
          }
        }
        if(!data||data.length<100) break;
      }
      return null;
    }
    chosen=await scan();
    if(!chosen) throw new Error('No small product image in storage');
    const {data,error}=await bucket.download(chosen.path);
    if(error||!data) throw new Error('Download failed');
    const input=Buffer.from(await data.arrayBuffer());
    if(input.length!==chosen.bytes) throw new Error('Source file size changed');
    const hash=createHash('sha256').update(input).digest('hex');
    const path=PREFIX+hash;
    await put(path,input,{access:'private',addRandomSuffix:false,contentType:'application/octet-stream'});
    const response=await get(path,{access:'private',useCache:false});
    if(!response||response.statusCode!==200||!response.stream) throw new Error('Read-back failed');
    const copy=Buffer.from(await new Response(response.stream).arrayBuffer());
    const verified=copy.length===input.length && createHash('sha256').update(copy).digest('hex')===hash;
    if(!verified) throw new Error('Read-back integrity check failed');
    return res.status(200).json({ok:true,verified:true,files:1,bytes:copy.length,source_modified:false});
  } catch(error) {
    console.error('Recovery smoke failed',String(error?.message??'error').slice(0,100));
    return res.status(503).json({ok:false,reason:'verification_failed'});
  }
}
