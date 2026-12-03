// PREVIEW-only single-use recovery inventory: records original paths for already copied objects.
// Creates a clearly marked PARTIAL manifest in private Blob, NEVER a complete snapshot.
// Only SSO-protected Preview; bounded 1 write, expiry, no source mutations.
import { createHash } from 'node:crypto';
import { list, put } from '@vercel/blob';
import { createClient } from '@supabase/supabase-js';
import { verifyManifest } from '../recovery/backup-policy.mjs';
const BUCKETS=['delivery-documents','expense-attachments','payment-attachments','payment-receipts','product-images','supplier-quotes'];
const PREFIX='quickstock-backup/';
const PARTIAL_PATH=PREFIX+'partial-manifests/2026-12-04-first-100.json';
const EXPIRES=Date.parse('2026-12-04T04:30:00Z');
async function listAll(prefix) {
  let cursor;const objects=[];
  do {
    const page=await list({prefix,limit:1000,...(cursor?{cursor}:{})});
    objects.push(...page.blobs);
    if(!page.hasMore)break;
    cursor=page.cursor;if(!cursor)throw Error('Missing Blob listing cursor');
  }while(true);
  return objects;
}
async function sourceFiles(sb) {
  const files=[];
  for(const bucket of BUCKETS) {
    async function scan(prefix='') {
      for(let offset=0;;offset+=100) {
        const {data,error}=await sb.storage.from(bucket).list(prefix,{limit:100,offset,sortBy:{column:'name',order:'asc'}});
        if(error)throw Error('Cannot inventory Supabase');
        for(const f of data??[]) {
          const path=prefix?prefix+'/'+f.name:f.name;
          if(!f.id) {
            if(f.name!=='.emptyFolderPlaceholder')await scan(path);
          }else{
            const bytes=Number(f.metadata?.size);
            if(!Number.isSafeInteger(bytes)||bytes<0)throw Error('Invalid source size');
            files.push({bucket,path,bytes,modified:f.updated_at??f.created_at??null});
          }
        }
        if(!data||data.length<100)break;
      }
    }
    await scan();
  }
  return files;
}
export default async function handler(req,res) {
  res.setHeader('Cache-Control','private, no-store');
  if(req.method!=='GET')return res.status(405).json({ok:false});
  if(process.env.VERCEL_ENV!=='preview'||process.env.RECOVERY_MANIFEST_PREVIEW!=='true'||Date.now()>EXPIRES)
    return res.status(404).json({ok:false});
  if(!process.env.VITE_SUPABASE_URL||!process.env.SUPABASE_SERVICE_ROLE_KEY||!process.env.BLOB_STORE_ID)
    return res.status(503).json({ok:false});
  try {
    const blobs=await listAll(PREFIX);
    if(blobs.some(b=>b.pathname===PARTIAL_PATH))
      return res.status(200).json({ok:true,already_saved:true,complete:false});
    const copies=blobs.filter(b=>b.pathname.startsWith(PREFIX+'objects/'));
    if(copies.length>100||copies.length<1)throw Error('Unexpected copy count');
    const byKey=new Map();
    for(const b of copies){
      const parts=b.pathname.split('/');
      if(parts.length!==4||!/^[a-f0-9]{64}$/.test(parts[2])||!/^[a-f0-9]{64}$/.test(parts[3]))
        throw Error('Invalid stored object pathname');
      if(byKey.has(parts[2]))throw Error('Multiple content versions for same path');
      byKey.set(parts[2],b);
    }
    const sb=createClient(process.env.VITE_SUPABASE_URL,process.env.SUPABASE_SERVICE_ROLE_KEY,
       {auth:{persistSession:false,autoRefreshToken:false}});
    const source=await sourceFiles(sb);
    const used=new Set();const items=[];
    for(const f of source) {
      const key=createHash('sha256').update(f.bucket+String.fromCharCode(0)+f.path).digest('hex');
      const stored=byKey.get(key);
      if(!stored)continue;
      if(stored.size!==f.bytes)throw Error('Source object changed after copy; partial manifest not committed');
      items.push({...f,blobPath:stored.pathname,sha256:stored.pathname.split('/').at(-1)});
      used.add(key);
    }
    if(used.size!==copies.length)throw Error('Cannot resolve original location of stored object');
    const manifest={version:1,complete:false,kind:'partial-inventory',createdAt:new Date().toISOString(),
      sourceProject:'nzmpxacaovhtmyvhtjtb',sourceCount:source.length,items,count:items.length,
      bytes:items.reduce((s,x)=>s+x.bytes,0)};
    verifyManifest(manifest);
    const encoded=JSON.stringify(manifest);
    if(Buffer.byteLength(encoded)>1024*1024)throw Error('Unexpected manifest size');
    await put(PARTIAL_PATH,encoded,{access:'private',addRandomSuffix:false,contentType:'application/json'});
    return res.status(200).json({ok:true,complete:false,sourceCount:source.length,
      mapped:items.length,originalPathsSaved:true,manifestBytes:Buffer.byteLength(encoded)});
  }catch(e){
    console.error('Partial manifest failure',String(e?.message??'unknown').slice(0,110));
    return res.status(503).json({ok:false,reason:'inventory_failed'});
  }
}
