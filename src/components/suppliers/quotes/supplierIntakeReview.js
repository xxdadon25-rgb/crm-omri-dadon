import { fileHash } from "./bulkSupplierInbox.js";

export const REVIEW_TABLE = "supplier_intake_review";
export const isExcluded = review => ["confirmed_duplicate", "existing_document"].includes(review?.state);
export const needsScan = review => !review || review.state === "read_error";
export async function loadReviews(client) {
  const reviews = {};
  for (let offset = 0; ; offset += 500) {
    const { data, error } = await client.from(REVIEW_TABLE).select("*").order("path").range(offset, offset + 499);
    if (error) throw error;
    for (const row of data || []) reviews[row.path] = row;
    if (!data || data.length < 500) return reviews;
  }
}
function toHex(bits) {
  let out = "";
  for (let i = 0; i < bits.length; i += 4) out += parseInt(bits.slice(i,i+4).join(""),2).toString(16);
  return out;
}
export function distance(a, b) {
  if (!a || !b || a.length !== 64 || b.length !== 64) return Infinity;
  const pop = [0,1,1,2,1,2,2,3,1,2,2,3,2,3,3,4];
  return [...a].reduce((n,c,i) => n + pop[parseInt(c,16)^parseInt(b[i],16)], 0);
}
export function findCandidate(review, reviews) {
  if (!review.image_dhash || !review.width || !review.height) return null;
  let best = null, score = Infinity;
  for (const other of Object.values(reviews)) {
    if (other.path === review.path || isExcluded(other) || !other.hash_verified || !other.width || !other.height) continue;
    if (Math.abs(Math.log((other.width/other.height)/(review.width/review.height))) > .035) continue;
    const d = distance(review.image_dhash,other.image_dhash), a = distance(review.image_ahash,other.image_ahash);
    if (d <= 12 && a <= 12 && d + a < score) { best = other; score = d + a; }
  }
  return best;
}
async function fingerprint(blob) {
  const url = URL.createObjectURL(blob);
  const img = new Image();
  try {
    await new Promise((resolve,reject) => { img.onload=resolve; img.onerror=()=>reject(new Error("תמונה לא ניתנת לפתיחה")); img.src=url; });
    const canvas = document.createElement("canvas");
    canvas.width=17; canvas.height=16;
    const ctx=canvas.getContext("2d");
    if (!ctx) throw new Error("אין תמיכה בעיבוד תמונות");
    ctx.fillStyle="#fff";ctx.fillRect(0,0,17,16);ctx.drawImage(img,0,0,17,16);
    const pixels=ctx.getImageData(0,0,17,16).data;
    const gray=Array.from({length:272},(_,i)=>pixels[i*4]*.299+pixels[i*4+1]*.587+pixels[i*4+2]*.114);
    const d=[], samples=[];
    for(let y=0;y<16;y++) for(let x=0;x<16;x++){ const i=y*17+x; d.push(gray[i]>gray[i+1]?1:0); samples.push(gray[i]); }
    const avg=samples.reduce((s,v)=>s+v,0)/samples.length;
    return {image_dhash:toHex(d),image_ahash:toHex(samples.map(v=>v>avg?1:0)),width:img.naturalWidth,height:img.naturalHeight};
  } finally { img.src=""; URL.revokeObjectURL(url); }
}
export async function scanInbox(client,bucket,rows,reviews,onProgress) {
  const all={...reviews};
  const pending=rows.filter(r=>needsScan(all[r.path]));
  let done=0,failed=0,possible=0;
  onProgress({done,total:pending.length});
  for (const row of pending) {
    let review={path:row.path,state:"verified",hash_verified:false,image_dhash:null,image_ahash:null,width:null,height:null,keep_path:null,note:null,scanned_at:new Date().toISOString()};
    try {
      const {data,error}=await bucket.download(row.path);
      if(error || !data) throw error || new Error("קובץ לא נמצא");
      if(await fileHash(data)!==row.hash) throw new Error("חתימת הקובץ אינה תואמת");
      review.hash_verified=true;
      if (/\.(jpe?g|png|webp|heic|heif|tiff?)$/i.test(row.filename)) {
        try { Object.assign(review,await fingerprint(data)); }
        catch { review.note="הקובץ אומת; לא ניתן להשוות תמונה בדפדפן זה"; }
      } else { review.note="שלמות הקובץ אומתה; תוכן ומספר חשבונית טרם אומתו"; }
      const candidate=findCandidate(review,all);
      if(candidate) { review.state="possible_duplicate";review.keep_path=candidate.path;review.note="דמיון חזותי בלבד — נדרש אימות מספר החשבונית";possible++; }
    } catch(e) { review.state="read_error";review.note=e?.message||"שגיאת קריאה";failed++; }
    const {error}=await client.from(REVIEW_TABLE).upsert(review,{onConflict:"path"});
    if(error) throw error; // stop rather than pretend results were saved
    all[row.path]=review;
    onProgress({done:++done,total:pending.length});
  }
  return {reviews:all,done,failed,possible};
}
