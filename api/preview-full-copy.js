// TEMPORARY guarded Preview-only bounded full initial Storage mirror.
// No source writes, no public listing, no actual production cron.
// Runs until 2026-12-04T06:00:00Z. Remove after completion.
import { createHash } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { list, get, put } from '@vercel/blob';
import { verifyManifest } from '../recovery/backup-policy.mjs';
const BUCKETS=['delivery-documents','expense-attachments','payment-attachments','payment-receipts','product-images','supplier-quotes'];
const OBJECT_PREFIX='quickstock-backup/objects/';
const MANIFEST_PATH='quickstock-backup/manifests/initial-2026-12-04.json';
const EXPIRES=Date.parse('2026-12-04T06:00:00Z');
const PER_RUN_MAX=80;
const MAX_OBJECTS=954;
const MAX_NEW_BYTES=42*1024*1024;
const MAX_STORED_BYTES=700*1024*1024;
const MAX_DURATION_MS=46000;

async function enumerate(prefix='') {
  const result=[];let cursor;
  do{
    const page=await list({prefix,limit:1000,...(cursor?{cursor}:{})});
    result.push(...page.blobs);
    if(!page.hasMore)break;
    cursor=page.cursor;
    if(!cursor)throw Error('Pagination incomplete');
  }while(true);
  return result;
}
async function inventory(sb){
  const records=[];
  for(const bucket of BUCKETS){
    async function visit(dir=''){
      for(let offset=0;;offset+=100){
        const {data,error}=await sb.storage.from(bucket).list(dir,{limit:100,offset,sortBy:{column:'name',order:'asc'}});
        if(error)throw Error('Source inventory failure');
        for(const item of data??[]){
          const path=dir?dir+'/'+item.name:item.name;
          if(!item.id){
            if(item.name!=='.emptyFolderPlaceholder')await visit(path);
          }else{
            const size=Number(item.metadata?.size);
            if(!Number.isSafeInteger(size)||size<0||size>20*1024*1024)throw Error('Unexpected file size');
            records.push({bucket,path,bytes:size,modified:item.updated_at??item.created_at??null});
          }
        }
        if(!data||data.length<100)break;
      }
    }
    await visit();
  }
  records.sort((a,b)=>a.bytes-b.bytes||a.bucket.localeCompare(b.bucket)||a.path.localeCompare(b.path));
  return records;
}
function keyFor(f){return createHash('sha256').update(f.bucket+String.fromCharCode(0)+f.path).digest('hex');}
export default async function handler(req,res){
  res.setHeader('Cache-Control','no-store, private');
  if(req.method!=='GET')return res.status(405).json({ok:false});
  if(process.env.VERCEL_ENV!=='preview'||process.env.RECOVERY_FULL_COPY_PREVIEW!=='true'||Date.now()>EXPIRES)
    return res.status(404).json({ok:false});
  if(!process.env.BLOB_STORE_ID||!process.env.VITE_SUPABASE_URL||!process.env.SUPABASE_SERVICE_ROLE_KEY)
    return res.status(503).json({ok:false,reason:'missing_configuration'});
  const started=Date.now();
  try{
    const sb=createClient(process.env.VITE_SUPABASE_URL,process.env.SUPABASE_SERVICE_ROLE_KEY,
      {auth:{persistSession:false,autoRefreshToken:false}});
    const [all,source]=await Promise.all([enumerate(),inventory(sb)]);
    if(source.length>MAX_OBJECTS||source.length<100)throw Error('Unexpected source object count');
    const storedBytes=all.reduce((n,b)=>n+b.size,0);
    if(storedBytes>MAX_STORED_BYTES)throw Error('Storage safety threshold');
    if(all.some(b=>b.pathname===MANIFEST_PATH))
      return res.status(200).json({ok:true,alreadyComplete:true,sourceCount:source.length});
    const objects=all.filter(b=>b.pathname.startsWith(OBJECT_PREFIX));
    if(objects.length>MAX_OBJECTS)throw Error('Unexpected backup object count');
    const byKey=new Map();
    for(const blob of objects){
      const fragments=blob.pathname.split('/');
      if(fragments.length!==4 || !/^[a-f0-9]{64}$/.test(fragments[2])
         || !/^[a-f0-9]{64}$/.test(fragments[3]))throw Error('Malformed object key');
      if(byKey.has(fragments[2]))throw Error('Duplicate object versions require manual review');
      byKey.set(fragments[2],blob);
    }
    let uploaded=0, verified=0, uploadedBytes=0;
    // Select work before parallelism so the per-run byte and upload limits are deterministic.
    const pending=[];
    let plannedBytes=0;
    for(const f of source){
      const key=keyFor(f);
      const existing=byKey.get(key);
      if(existing){
        if(existing.size!==f.bytes)throw Error('Source file changed after copy; stop for review');
        continue;
      }
      if(pending.length>=60 || plannedBytes+f.bytes>MAX_NEW_BYTES
        || storedBytes+plannedBytes+f.bytes+1024*1024>MAX_STORED_BYTES)break;
      pending.push({f,key});
      plannedBytes+=f.bytes;
    }
    let next=0;
    async function worker(){
      while(next<pending.length) {
        if(Date.now()-started>MAX_DURATION_MS-6000)return;
        const {f,key}=pending[next++];
        const {data,error}=await sb.storage.from(f.bucket).download(f.path);
        if(error||!data)throw Error('Source file download failed');
        const bytes=Buffer.from(await data.arrayBuffer());
        if(bytes.length!==f.bytes)throw Error('Source file changed during backup');
        const sha=createHash('sha256').update(bytes).digest('hex');
        const pathname=OBJECT_PREFIX+key+'/'+sha;
        await put(pathname,bytes,{access:'private',addRandomSuffix:false,contentType:'application/octet-stream'});
        const back=await get(pathname,{access:'private',useCache:false});
        if(!back||back.statusCode!==200||!back.stream)throw Error('Private readback failed');
        const restored=Buffer.from(await new Response(back.stream).arrayBuffer());
        if(restored.length!==bytes.length||createHash('sha256').update(restored).digest('hex')!==sha)
          throw Error('SHA256 readback mismatch');
        byKey.set(key,{pathname,size:bytes.length});
        uploaded++;verified++;uploadedBytes+=bytes.length;
      }
    }
    await Promise.all(Array.from({length:Math.min(5,pending.length)},()=>worker()));
    const entries=[];
    for(const f of source){
      const b=byKey.get(keyFor(f));
      if(b) entries.push({...f,blobPath:b.pathname,sha256:b.pathname.split('/').at(-1)});
    }
    const remaining=source.length-byKey.size;
    if(remaining>0)return res.status(202).json({ok:true,complete:false,sourceCount:source.length,
      stored:byKey.size,uploaded,verified,bytes:uploadedBytes,remaining});
    if(byKey.size!==source.length)throw Error('Object count inconsistent');
    // Recheck source inventory before marking full. A late mutation will prevent publication.
    const again=await inventory(sb);
    const fingerprint=a=>createHash('sha256').update(JSON.stringify(a.map(x=>[x.bucket,x.path,x.bytes,x.modified]))).digest('hex');
    if(fingerprint(source)!==fingerprint(again))throw Error('Source changed; full snapshot withheld');
    const manifest={version:1,complete:true,createdAt:new Date().toISOString(),
      sourceProject:'nzmpxacaovhtmyvhtjtb',items:entries,count:entries.length,
      bytes:entries.reduce((n,i)=>n+i.bytes,0),sourceFingerprint:fingerprint(source)};
    verifyManifest(manifest);
    const body=JSON.stringify(manifest);
    if(Buffer.byteLength(body)>1024*1024)throw Error('Unexpected manifest length');
    // Count final store bytes, including partial manifests; deny if nearing threshold.
    if((await enumerate()).reduce((n,b)=>n+b.size,0)+Buffer.byteLength(body)>MAX_STORED_BYTES)
      throw Error('Storage threshold before complete manifest');
    await put(MANIFEST_PATH,body,{access:'private',addRandomSuffix:false,contentType:'application/json'});
    const readBack=await get(MANIFEST_PATH,{access:'private',useCache:false});
    if(!readBack?.stream)throw Error('Manifest readback failed');
    const restored=await new Response(readBack.stream).json();
    verifyManifest(restored);
    if(restored.count!==source.length || restored.complete!==true)throw Error('Manifest verification failed');
    return res.status(200).json({ok:true,complete:true,sourceCount:source.length,
      stored:byKey.size,uploaded,verified,bytes:manifest.bytes,manifestVerified:true});
  }catch(e){
    console.error('Recovery initial copy error',String(e?.message??'unknown').slice(0,150));
    return res.status(503).json({ok:false,reason:'initial_copy_failed'});
  }
}
