import { createClient } from '@supabase/supabase-js';
export default async function handler(req,res) {
  res.setHeader('Cache-Control','no-store');
  if(req.method!=='GET') return res.status(405).json({ok:false});
  if(!process.env.CRON_SECRET || req.headers.authorization !== 'Bearer '+process.env.CRON_SECRET) return res.status(401).json({ok:false});
  if(process.env.VERCEL_ENV !== 'production') return res.status(403).json({ok:false});
  if(!process.env.VITE_SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) return res.status(503).json({ok:false});
  try {
    const db=createClient(process.env.VITE_SUPABASE_URL,process.env.SUPABASE_SERVICE_ROLE_KEY,{auth:{persistSession:false,autoRefreshToken:false}});
    const {data,error}=await db.rpc('run_monthly_control_report');
    if(error || !data?.ok) throw new Error('audit failed');
    return res.status(200).json(data);
  } catch { return res.status(500).json({ok:false,error:'Monthly audit failed'}); }
}
