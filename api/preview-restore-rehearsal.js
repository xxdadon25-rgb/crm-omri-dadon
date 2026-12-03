// Temporary independent restore rehearsal using ONLY private backup Blob data.
// Never reads Supabase, never writes either source or destination. Preview/expiry gated.
import {createHash} from 'node:crypto';
import {list,get} from '@vercel/blob';
import {verifyManifest} from '../recovery/backup-policy.mjs';

const MANIFEST='quickstock-backup/manifests/initial-2026-12-04.json';
const EXPIRES=Date.parse('2026-12-04T07:00:00Z');
async function enumerate(prefix=''){
 const result=[];let cursor;
 do {
  const page=await list({prefix,limit:1000,...(cursor?{cursor}:{})});
  result.push(...page.blobs);
  if(!page.hasMore)break;
  cursor=page.cursor;if(!cursor)throw Error('Pagination failed');
 }while(true);
 return result;
}
export default async function handler(req,res){
 res.setHeader('Cache-Control','private, no-store');
 if(req.method!=='GET')return res.status(405).json({ok:false});
 if(process.env.VERCEL_ENV!=='preview' || process.env.RECOVERY_AUDIT_PREVIEW!=='true' || Date.now()>EXPIRES)
   return res.status(404).json({ok:false});
 try {
  const stored=await enumerate();
  const manifestBlob=stored.find(x=>x.pathname===MANIFEST);
  if(!manifestBlob)throw Error('Complete manifest not found');
  const document=await get(MANIFEST,{access:'private',useCache:false});
  if(!document?.stream)throw Error('Cannot read private manifest');
  const manifest=await new Response(document.stream).json();
  verifyManifest(manifest);
  if(manifest.complete!==true||manifest.count!==954 || manifest.sourceProject!=='nzmpxacaovhtmyvhtjtb')
    throw Error('Incorrect snapshot identity');
  const byPath=new Map(stored.map(x=>[x.pathname,x.size]));
  let total=0;
  const paths=new Set();
  const sample=new Map();
  for(const item of manifest.items) {
   if(byPath.get(item.blobPath)!==item.bytes)throw Error('Missing or mismatched backup object');
   const key=JSON.stringify([item.bucket,item.path]);
   if(paths.has(key))throw Error('Duplicate original file path');
   paths.add(key);
   total+=item.bytes;
   if(!sample.has(item.bucket))sample.set(item.bucket,item);
  }
  if(total!==manifest.bytes || sample.size!==6)throw Error('Unexpected backup count/size/bucket coverage');
  let checked=0;
  for(const item of sample.values()) {
   const file=await get(item.blobPath,{access:'private',useCache:false});
   if(!file?.stream)throw Error('Restore sample unavailable');
   const content=Buffer.from(await new Response(file.stream).arrayBuffer());
   if(content.length!==item.bytes || createHash('sha256').update(content).digest('hex')!==item.sha256)
     throw Error('Restore sample SHA256 mismatch');
   checked++;
  }
  return res.status(200).json({ok:true,restoreRehearsal:true,sourceNotUsed:true,complete:true,
    manifestEntries:manifest.count,listedObjects:stored.length,coveredBuckets:sample.size,
    sampleFilesReadAndVerified:checked,manifestBytes:manifest.bytes});
 }catch(e){
  console.error('Restore audit failed',String(e?.message??'unknown').slice(0,110));
  return res.status(503).json({ok:false,reason:'rehearsal_failed'});
 }
}
