// Build-time read-only proof. Never runs on production builds.
import {list,get} from '@vercel/blob';
if(process.env.VERCEL_ENV==='preview'){
  if(!process.env.BLOB_STORE_ID)throw Error('Preview missing existing private Blob store ID');
  const page=await list({prefix:'quickstock-backup/manifests/',limit:5});
  if(!page.blobs.some(x=>x.pathname==='quickstock-backup/manifests/initial-2026-12-04.json'))
    throw Error('OIDC preview cannot list initial private manifest');
  const result=await get('quickstock-backup/manifests/initial-2026-12-04.json',{access:'private',useCache:false});
  if(!result?.stream)throw Error('OIDC preview cannot read private manifest');
  const data=await new Response(result.stream).json();
  if(data.version!==1||data.complete!==true||data.count!==954)
    throw Error('Private manifest contents failed preview verification');
  console.log('PASS: Vercel preview OIDC can list and read the existing PRIVATE Blob backup');
}
