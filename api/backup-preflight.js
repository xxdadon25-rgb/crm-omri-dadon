// Read-only preview preflight: only service reachability, never source names or secrets.
// Never execute in production; protected Preview deployment access is required.
import { list } from '@vercel/blob';
import { createClient } from '@supabase/supabase-js';

export default async function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ok:false});
  if (process.env.VERCEL_ENV !== 'preview') return res.status(404).json({ok:false});
  const supabaseUrl = process.env.VITE_SUPABASE_URL;
  const secret = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const storeId = process.env.BLOB_STORE_ID;
  if (!supabaseUrl || !secret || !storeId)
    return res.status(503).json({ok:false,reason:'missing_configuration'});

  try {
    const sb = createClient(supabaseUrl, secret, {
      auth:{persistSession:false,autoRefreshToken:false}
    });
    // This performs one listing of a public product image bucket via the service key, read-only.
    const {data,error} = await sb.storage.from('product-images').list('',{limit:1});
    if (error) throw new Error('Source listing unavailable');
    const objects = await list({prefix:'quickstock-backup/',limit:1});
    if (!Array.isArray(data) || !Array.isArray(objects.blobs)) throw new Error('Unexpected response');
    return res.status(200).json({ok:true,preview:true,source_read:true,private_blob_list:true});
  } catch(e) {
    console.error('Backup preflight failure',e?.message?.slice(0,80));
    return res.status(503).json({ok:false,reason:'service_unavailable'});
  }
}
