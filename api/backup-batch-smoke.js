// Temporary Preview-only bounded product-image backup batch.
// Read-only Supabase, private Blob, no user data or secret in responses.
// Closed automatically after the cutoff. Delete route after verification.
import {createHash} from 'node:crypto';
import {createClient} from '@supabase/supabase-js';
import {get,put,list} from '@vercel/blob';

const DEADLINE=Date.parse('2026-12-04T01:30:00Z');
const OBJECTS_PREFIX='quickstock-backup/objects/';
const TARGET=20;
const MAX_FILE=16384;
const MAX_BATCH=TARGET*MAX_FILE;

export default async function handler(req,res) {
  res.setHeader('Cache-Control','private, no-store');
  if(req.method!=='GET') return res.status(405).json({ok:false});
  if(process.env.VERCEL_ENV!=='preview' || Date.now() > DEADLINE || process.env.BACKUP_BATCH_PREVIEW!=='true')
    return res.status(404).json({ok:false});
  if(!process.env.BLOB_STORE_ID || !process.env.VITE_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY)
    return res.status(503).json({ok:false,reason:'configuration'});
  try {
    const supabase=createClient(process.env.VITE_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY,
       {auth:{persistSession:false,autoRefreshToken:false}});
    const bucket=supabase.storage.from('product-images');
    // Only the first 20 eligible small product images, never payment/expense/PII documents.
    const eligible=[];
    async function visit(prefix='') {
      for(let offset=0;offset<1000 && eligible.length<TARGET;offset+=100){
        const {data,error}=await bucket.list(prefix,{limit:100,offset,sortBy:{column:'name',order:'asc'}});
        if(error) throw Error('Source listing failed');
        for(const f of data??[]){
          if(eligible.length>=TARGET) break;
          const path=prefix?prefix+'/'+f.name:f.name;
          if(!f.id) {
            if(f.name!=='.emptyFolderPlaceholder') await visit(path);
          } else {
            const bytes=Number(f.metadata?.size);
            if(Number.isSafeInteger(bytes) && bytes>0 && bytes<=MAX_FILE) eligible.push({path,bytes});
          }
        }
        if(!data||data.length<100) break;
      }
    }
    await visit();
    if(eligible.length!==TARGET) throw Error('Fewer than 20 eligible files');

    const prior=await list({prefix:OBJECTS_PREFIX,limit:1000});
    if(prior.hasMore) throw Error('Unexpected large object list');
    const existing=new Map(prior.blobs.map(x=>[x.pathname,x.size]));
    let newUploads=0;
    let checked=0;
    let bytesVerified=0;
    for(const file of eligible){
      const {data,error}=await bucket.download(file.path);
      if(error||!data) throw Error('Source download failed');
      const raw=Buffer.from(await data.arrayBuffer());
      if(raw.length!==file.bytes) throw Error('Source size changed');
      const digest=createHash('sha256').update(raw).digest('hex');
      const nameHash=createHash('sha256').update('product-images'+String.fromCharCode(0)+file.path).digest('hex');
      const pathname=OBJECTS_PREFIX+nameHash+'/'+digest;
      if(!existing.has(pathname)){
        if(bytesVerified+raw.length>MAX_BATCH) throw Error('Quota guard');
        await put(pathname,raw,{access:'private',addRandomSuffix:false,contentType:'application/octet-stream'});
        newUploads++;
      } else if(existing.get(pathname)!==raw.length) throw Error('Stored size mismatch');
      const copy=await get(pathname,{access:'private',useCache:false});
      if(!copy || copy.statusCode!==200 || !copy.stream) throw Error('Readback failed');
      const b=Buffer.from(await new Response(copy.stream).arrayBuffer());
      if(b.length!==raw.length || createHash('sha256').update(b).digest('hex')!==digest)
         throw Error('Verification failed');
      checked++;
      bytesVerified+=raw.length;
    }
    return res.status(200).json({ok:true,complete:checked===TARGET,verified:checked,uploaded:newUploads,bytes:bytesVerified,source_modified:false});
  }catch(error){
    console.error('Bounded Preview storage batch failed',String(error?.message??'').slice(0,100));
    return res.status(503).json({ok:false,reason:'batch_failed'});
  }
}
