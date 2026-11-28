import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
const read=(p)=>readFileSync(new URL("../"+p,import.meta.url),"utf8");
const auth=read("src/lib/AuthContext.jsx");
const guard=read("src/components/ProtectedRoute.jsx");
const routes=read("src/lib/agentPermissions.js");
const login=read("src/pages/Login.jsx");

test("session transitions invalidate stale agent and manager role checks",()=>{
 assert.match(auth,/authRevision\s*=\s*useRef\(0\)/);
 assert.match(auth,/revision\s*=\s*\+\+authRevision\.current/);
 assert.match(auth,/if\s*\(revision !== authRevision\.current\) return/);
 assert.match(auth,/setIsLoadingAuth\(true\);\s*setIsStaff\(null\);\s*setCrmRole\(null\)/);
 assert.match(auth,/setCrmRole\(role\);\s*setIsStaff\(!!role\);\s*setIsLoadingAuth\(false\)/);
 assert.match(auth,/catch\s*\{[\s\S]*?applyRole\(null\)/);
 assert.match(auth,/authRevision\.current \+= 1; subscription\.unsubscribe\(\)/);
 assert.match(auth,/const logout[\s\S]*?authRevision\.current \+= 1/);
});
test("agent verification checks active trusted server profile, not user_metadata",()=>{
 assert.match(auth,/\.from\('sales_agent_profiles'\)/);
 assert.match(auth,/\.eq\('auth_user_id', u\.id\)/);
 assert.match(auth,/\.eq\('is_active', true\)/);
 assert.match(guard,/isLoadingAuth \|\| !authChecked \|\| isStaff === null/);
 assert.match(guard,/canAccessCrmRoute\(crmRole, location\.pathname\)/);
 assert.match(routes,/role !== "agent"/);
 assert.match(login,/supabase\.auth\.signInWithPassword/);
});

// ── THE AGENT ADDRESS IS NOT A PRIVILEGE ───────────────────────────────────
// The browser bypass returns 'manager' before any server lookup runs, so an
// address listed in it is an admin grant that no RLS policy can take back.
// Only the owner may be in it.
test("STAFF_EMAILS grants the owner, and nobody else",()=>{
 const list=auth.match(/const STAFF_EMAILS = \[([^\]]*)\]/);
 assert.ok(list,"STAFF_EMAILS not found");
 const emails=list[1].split(",").map(s=>s.trim().replace(/^['"]|['"]$/g,"")).filter(Boolean);
 assert.deepEqual(emails,["xxdadon25@gmail.com"]);
});

test("the agent address appears in no access decision anywhere",()=>{
 // Two appearances are not access: an outgoing reply-to header and a line of
 // business contact details printed on a quote.
 const allowed=new Set(["api/send-email.js","src/pages/QuotePDFPreview.jsx"]);
 const roots=["src","supabase/functions","api"];
 const hits=[];
 const walk=(dir)=>{
  for(const e of readdirSync(new URL("../"+dir+"/",import.meta.url),{withFileTypes:true})){
   const p=dir+"/"+e.name;
   if(e.isDirectory()){walk(p);continue;}
   if(!/\.(js|jsx|ts|tsx)$/.test(e.name))continue;
   if(read(p).includes("a.d.shivuk555@gmail.com")&&!allowed.has(p))hits.push(p);
  }
 };
 for(const r of roots)walk(r);
 assert.deepEqual(hits,[],"the agent address is used in: "+hits.join(", "));
});

test("privileged Edge functions authorize on staff_members and fail closed",()=>{
 for(const fn of ["revach-proxy","delete-portal-customer","reset-portal-password",
                  "supplier-purchasing-assistant","supplier-purchasing-telegram"]){
  const src=read(`supabase/functions/${fn}/index.ts`);
  assert.match(src,/staff_members/,`${fn} does not consult staff_members`);
  assert.match(src,/auth_user_id/,`${fn} does not match the caller's id`);
  // No server-side decision may be made from an email or from user_metadata,
  // both of which the holder of an account can influence.
  assert.doesNotMatch(src,/a\.d\.shivuk555|STAFF_EMAILS\s*=/, `${fn} embeds an email allowlist`);
  assert.doesNotMatch(src,/user_metadata\s*(\?\.|\[|\.)\s*role/,`${fn} trusts user_metadata.role`);
 }
 // The proxy is the one with real admin reach; it must refuse on a failed
 // lookup rather than fall through.
 const proxy=read("supabase/functions/revach-proxy/index.ts");
 assert.match(proxy,/if \(staffError\)[\s\S]{0,120}50[03]/);
 assert.match(proxy,/if \(!staffRow\)[\s\S]{0,120}403/);
});

test("no SQL policy or function decides access from an email or user_metadata",()=>{
 for(const dir of ["supabase/migrations","supabase/agent-foundation"]){
  for(const f of readdirSync(new URL("../"+dir+"/",import.meta.url))){
   if(!f.endsWith(".sql"))continue;
   const sql=read(`${dir}/${f}`);
   assert.doesNotMatch(sql,/auth\.jwt\(\)\s*->>\s*'email'/,`${f} authorizes by JWT email`);
   assert.doesNotMatch(sql,/raw_user_meta_data\s*->>\s*'role'/,`${f} authorizes by user_metadata.role`);
   assert.doesNotMatch(sql,/a\.d\.shivuk555/,`${f} names the agent address`);
  }
 }
});
