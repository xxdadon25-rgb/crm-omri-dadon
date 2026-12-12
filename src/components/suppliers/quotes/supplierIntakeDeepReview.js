import {fileHash} from "./bulkSupplierInbox.js";
import {REVIEW_TABLE} from "./supplierIntakeReview.js";

export const DEEP_PREFIX = "בדיקת עומק:";
export const needsDeepReview = r => r?.state === "possible_duplicate" && !String(r.note || "").startsWith(DEEP_PREFIX);

// Strict full-resolution JPEG comparison. Only near-identical images with
// negligible noise in every local block may be excluded; all others stay visible.
export function samePixels(a,b) {
  if(a.length!==b.length) return false;
  for(let i=0;i<a.length;i++) if(a[i]!==b[i]) return false;
  return true;
}
export function measureTile(a,b,w,h) {
  let sum=0,max=0,localMax=0;
  if(a.length!==b.length || a.length!==w*h*4) return {max:Infinity,sum:Infinity,localMax:Infinity};
  for(let top=0;top<h;top+=32) for(let left=0;left<w;left+=32) {
    let local=0,n=0;
    for(let y=top;y<Math.min(top+32,h);y++) for(let x=left;x<Math.min(left+32,w);x++) {
      const i=(y*w+x)*4;
      for(let k=0;k<4;k++){const d=Math.abs(a[i+k]-b[i+k]);local+=d;max=Math.max(max,d);n++;}
    }
    sum+=local;localMax=Math.max(localMax,local/n);
  }
  return {sum,max,localMax};
}
async function openImage(bucket,row) {
  const {data,error}=await bucket.download(row.path);
  if(error || !data) throw error || new Error("מסמך חסר");
  if(await fileHash(data)!==row.hash) throw new Error("חתימת המקור השתנתה");
  const header=new Uint8Array(await data.slice(0,3).arrayBuffer());
  if(header[0]!==255 || header[1]!==216 || header[2]!==255) return null;
  const url=URL.createObjectURL(data);
  const img=new Image();
  try {
    await new Promise((ok,fail)=>{img.onload=ok;img.onerror=()=>fail(new Error("לא ניתן לפענח תמונה"));img.src=url;});
    return {img,dispose(){img.src="";URL.revokeObjectURL(url);}};
  } catch(e){URL.revokeObjectURL(url);throw e;}
}
export async function compareJpegs(bucket,a,b) {
  if(!/\.jpe?g$/i.test(a.filename) || !/\.jpe?g$/i.test(b.filename)) return {exact:false,note:"פורמט אחר — נדרש אימות תוכן"};
  let first,second;
  try {
    first=await openImage(bucket,a); second=await openImage(bucket,b);
    if(!first || !second) return {exact:false,note:"פורמט תמונה לא נתמך"};
    const x=first.img,y=second.img,W=x.naturalWidth,H=x.naturalHeight;
    if(!W||!H||W!==y.naturalWidth||H!==y.naturalHeight) return {exact:false,note:"מידות תמונה שונות — נדרש אימות תוכן"};
    if(W*H<500000 || W*H>16000000) return {exact:false,note:"תמונה גדולה — נדרש אימות תוכן"};
    let sum=0;
    const canvas=document.createElement("canvas"),ctx=canvas.getContext("2d",{willReadFrequently:true});
    if(!ctx) throw new Error("אין תמיכה בהשוואת תמונות");
    for(let top=0;top<H;top+=512) for(let left=0;left<W;left+=512){
      const w=Math.min(512,W-left),h=Math.min(512,H-top);
      canvas.width=w;canvas.height=h;
      ctx.drawImage(x,left,top,w,h,0,0,w,h);
      const p=ctx.getImageData(0,0,w,h).data;
      ctx.clearRect(0,0,w,h);ctx.drawImage(y,left,top,w,h,0,0,w,h);
      const stats=measureTile(p,ctx.getImageData(0,0,w,h).data,w,h);
      if(stats.max>12 || stats.localMax>1.5) return {exact:false,note:"נמצא הבדל מקומי — נדרש אימות מספר חשבונית"};
      sum+=stats.sum;
    }
    if(sum/(W*H*4)>.015) return {exact:false,note:"נמצא הבדל חזותי — נדרש אימות מספר חשבונית"};
    return {exact:true,note:sum===0?"כל הפיקסלים זהים ברזולוציה המקורית":"עותק חזותי זהה כמעט לחלוטין ברזולוציה המקורית (הבדלי דחיסה מזעריים בלבד)"};
  } finally {first?.dispose();second?.dispose();}
}
export async function verifyCandidates(client,bucket,rows,reviews,onProgress) {
  const byPath=new Map(rows.map(r=>[r.path,r]));
  const pending=Object.values(reviews).filter(needsDeepReview);
  const all={...reviews};let done=0,confirmed=0,failed=0;
  onProgress({done,total:pending.length});
  for(const r of pending) {
    try {
      const row=byPath.get(r.path),target=byPath.get(r.keep_path);
      if(!row||!target||row.path===target.path) throw new Error("מקור השוואה חסר");
      const result=await compareJpegs(bucket,row,target);
      // Never remove an original or alter stock/price data. Keep the candidate link.
      const patch={state:result.exact?"confirmed_duplicate":"possible_duplicate",note:DEEP_PREFIX+" "+result.note,scanned_at:new Date().toISOString()};
      const {data,error}=await client.from(REVIEW_TABLE).update(patch).eq("path",r.path).eq("state","possible_duplicate").eq("keep_path",r.keep_path).select("path").maybeSingle();
      if(error) throw error;
      if(data){all[r.path]={...r,...patch};if(result.exact)confirmed++;}
    } catch(e){failed++;console.warn("Supplier intake comparison failed",e?.message||"unknown");}
    onProgress({done:++done,total:pending.length});
  }
  return {reviews:all,done,confirmed,failed};
}
