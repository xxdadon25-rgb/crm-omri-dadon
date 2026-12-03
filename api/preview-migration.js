// TEMPORARY Preview-only bounded migration test. Remove after trials.
// Reads Supabase Storage only. Writes private Vercel Blob content-addressed objects.
// No snapshot is declared complete here. Hard limits and expiry prevent unbounded copying.
import { createHash } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { list, get, put } from '@vercel/blob';
const PREFIX = 'quickstock-backup/objects/';
const BUCKETS = ['delivery-documents','expense-attachments','payment-attachments','payment-receipts','product-images','supplier-quotes'];
const DEADLINE = Date.parse('2026-12-04T04:00:00Z');
const MAX_CUMULATIVE_OBJECTS = 100;
const MAX_PER_RUN = 25;
const MAX_RUN_BYTES = 12 * 1024 * 1024;
const MAX_STORE_BYTES = 700 * 1024 * 1024;
const STOP_AFTER_MS = 47000;

async function allBlobs() {
  let cursor; const items=[];
  do {
    const result = await list({limit:1000,...(cursor?{cursor}:{})});
    items.push(...result.blobs);
    if(!result.hasMore) break;
    cursor=result.cursor;
    if(!cursor) throw Error('Bad object listing cursor');
  } while(true);
  return items;
}
async function sourceInventory(supabase) {
  const files=[];
  for(const name of BUCKETS) {
    const bucket=supabase.storage.from(name);
    async function visit(folder='') {
      for(let offset=0;;offset+=100) {
        const {data,error}=await bucket.list(folder,{limit:100,offset,sortBy:{column:'name',order:'asc'}});
        if(error) throw Error('Source listing failed');
        for(const f of data??[]) {
          const path=folder ? folder+'/'+f.name:f.name;
          if(f.id) {
            const bytes=Number(f.metadata?.size);
            if(Number.isSafeInteger(bytes)&&bytes>=0) files.push({bucket:name,path,bytes});
          } else if(f.name!=='.emptyFolderPlaceholder') {
            await visit(path);
          }
        }
        if(!data||data.length<100)break;
      }
    }
    await visit();
  }
  return files.sort((a,b)=>a.bytes-b.bytes);
}
export default async function handler(req,res) {
  res.setHeader('Cache-Control','private, no-store');
  if(req.method!=='GET') return res.status(405).json({ok:false});
  if(process.env.VERCEL_ENV!=='preview' || process.env.RECOVERY_MIGRATION_PREVIEW!=='true' || Date.now()>DEADLINE)
    return res.status(404).json({ok:false});
  if(!process.env.BLOB_STORE_ID||!process.env.VITE_SUPABASE_URL||!process.env.SUPABASE_SERVICE_ROLE_KEY)
    return res.status(503).json({ok:false,reason:'missing_credentials'});
  const started=Date.now();
  try {
    const supabase=createClient(process.env.VITE_SUPABASE_URL,process.env.SUPABASE_SERVICE_ROLE_KEY,
      {auth:{persistSession:false,autoRefreshToken:false}});
    const [stored,source]=await Promise.all([allBlobs(),sourceInventory(supabase)]);
    const existing=new Map(stored.map(x=>[x.pathname,x.size]));
    const used=stored.reduce((s,x)=>s+x.size,0);
    const existingCopies=stored.filter(x=>x.pathname.startsWith(PREFIX)).length;
    if(existingCopies>=MAX_CUMULATIVE_OBJECTS) return res.status(200).json({ok:true,limit_reached:true,existing:existingCopies,sourceCount:source.length});
    let verified=0, uploaded=0, newBytes=0, already=0;
    for(const f of source) {
      if(uploaded>=MAX_PER_RUN || existingCopies+uploaded>=MAX_CUMULATIVE_OBJECTS
         || Date.now()-started>STOP_AFTER_MS) break;
      if(f.bytes>6*1024*1024 || newBytes+f.bytes>MAX_RUN_BYTES)break;
      const {data,error}=await supabase.storage.from(f.bucket).download(f.path);
      if(error||!data)throw Error('Source file read failed');
      const raw=Buffer.from(await data.arrayBuffer());
      if(raw.length!==f.bytes) throw Error('Source file changed');
      const sha=createHash('sha256').update(raw).digest('hex');
      const key=createHash('sha256').update(f.bucket+String.fromCharCode(0)+f.path).digest('hex');
      const blobPath=PREFIX+key+'/'+sha;
      if(existing.has(blobPath)) {
        if(existing.get(blobPath)!==raw.length)throw Error('Stored object size mismatch');
        already++;
        continue;
      }
      if(used+newBytes+raw.length+1024*1024 > MAX_STORE_BYTES)break;
      await put(blobPath,raw,{access:'private',addRandomSuffix:false,contentType:'application/octet-stream'});
      const response=await get(blobPath,{access:'private',useCache:false});
      if(!response||response.statusCode!==200||!response.stream)throw Error('Readback failed');
      const copied=Buffer.from(await new Response(response.stream).arrayBuffer());
      if(copied.length!==raw.length || createHash('sha256').update(copied).digest('hex')!==sha)
        throw Error('Integrity mismatch');
      existing.set(blobPath,raw.length);
      verified++;
      uploaded++;
      newBytes+=raw.length;
    }
    return res.status(200).json({ok:true,sourceCount:source.length,previousCopies:existingCopies,
      uploaded,verified,bytes:newBytes,existingNow:existingCopies+uploaded,
      completeSnapshot:false,sourceModified:false});
  } catch(error) {
    console.error('Recovery preview migration failure',String(error?.message??'unknown').slice(0,110));
    return res.status(503).json({ok:false,reason:'migration_failed'});
  }
}
