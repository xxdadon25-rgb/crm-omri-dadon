import { useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { ClipboardList, Search, ArrowRight, Check, Download, RefreshCw, AlertTriangle } from "lucide-react";
import { supabase } from "@/api/supabaseClient";
import { useAuth } from "@/lib/AuthContext";
import { buildCountWorkbook, countValuation } from "@/lib/inventoryCountReport";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";

const fmt = n => Number(n).toLocaleString("he-IL",{maximumFractionDigits:3});
const money = n => Number(n).toLocaleString("he-IL",{style:"currency",currency:"ILS"});
const errors = {count_preview_changed:"הספירה השתנתה ממכשיר אחר. רענן ובדוק שוב את הפערים.",quantity_changed_recount:"כמות המלאי השתנתה מאז פתיחת הספירה. רענן את המוצר וספור אותו מחדש.",count_incomplete:"יש מוצרים שטרם נספרו או מוצרים שנוספו. סנכרן והשלם או אשר ספירה חלקית.",product_removed:"המוצר הוסר מהמלאי. לא ניתן לעדכנו.",nothing_counted:"טרם נספרו מוצרים.",count_not_open:"הספירה כבר אינה פתוחה."};
async function action(p_action,params={}) {
  const {data,error}=await supabase.rpc("inventory_count_action",{p_action,...params});
  if(error) throw new Error(errors[error.message]||error.message);
  return data;
}
async function pageAll(table,select,filter,order) {
  const result=[];
  for(let from=0;;from+=500) {
    const {data,error}=await filter(supabase.from(table).select(select)).order(order).range(from,from+499);
    if(error) throw error;
    result.push(...data);
    if(data.length<500) return result;
  }
}
function CountRow({line,locked,conflict,onSave,onReset}) {
  const [value,setValue]=useState(line.counted_qty==null?"":String(line.counted_qty));
  const [busy,setBusy]=useState(false);
  useEffect(()=>setValue(line.counted_qty==null?"":String(line.counted_qty)),[line.counted_qty,line.system_qty]);
  const valid=value.trim()!==""&&Number.isFinite(Number(value))&&Number(value)>=0;
  const done=line.counted_qty!=null;
  const save=async()=>{if(!valid||busy)return;setBusy(true);try{await onSave(line,Number(value));}finally{setBusy(false);}};
  return <div className="grid grid-cols-[1fr_auto] gap-3 items-center border-b p-3 md:grid-cols-[minmax(220px,2fr)_minmax(95px,1fr)_minmax(140px,1fr)_auto]">
    <div className="min-w-0"><div className="font-semibold break-words">{line.name}</div><div className="text-xs text-muted-foreground break-words">{line.sku?("מק״ט "+line.sku+" · "):""}{line.category||""} · {line.unit||"יחידה לא מוגדרת"}</div>{conflict&&<div className="text-xs text-red-600">כמות השתנתה – נדרשת ספירה חוזרת</div>}</div>
    <div className="text-sm text-muted-foreground text-center">במערכת <strong className="block text-foreground">{fmt(line.system_qty)}</strong></div>
    <div className="flex items-center gap-2">
      <input aria-label={"כמות שנספרה "+line.name} type="number" min="0" step="any" inputMode="decimal" placeholder="כמות" value={value} onChange={e=>setValue(e.target.value)} onKeyDown={e=>{if(e.key==="Enter"){e.preventDefault();save();}}} disabled={locked||busy||conflict} className="w-24 min-h-11 rounded-lg border text-lg px-2 bg-white text-center"/>
      {!locked&&<Button disabled={!valid||busy||conflict||done&&Number(value)===Number(line.counted_qty)} onClick={save} size="sm" className="min-h-11">שמור</Button>}
    </div>
    <div className="flex flex-wrap justify-end items-center gap-2 text-sm">{done&&<span className="text-green-700 inline-flex items-center gap-1"><Check size={16}/> נספר · {fmt(Number(line.counted_qty)-Number(line.system_qty))}</span>}{!locked&&(conflict||done)&&<button className="text-xs underline text-slate-700 min-h-10" disabled={busy} onClick={()=>onReset(line)}>ספירה מחדש</button>}</div>
  </div>;
}
export default function InventoryCount(){
  const {crmRole}=useAuth();const navigate=useNavigate();const qc=useQueryClient();
  const [sessions,setSessions]=useState([]),[session,setSession]=useState(null),[lines,setLines]=useState([]),[current,setCurrent]=useState({}),[loading,setLoading]=useState(true),[busy,setBusy]=useState(false),[search,setSearch]=useState(""),[category,setCategory]=useState("all"),[filter,setFilter]=useState("all"),[limit,setLimit]=useState(40),[confirm,setConfirm]=useState(false),[ready,setReady]=useState(false);
  const getSessions=useCallback(async()=>{const {data,error}=await supabase.from("inventory_count_sessions").select("*").order("started_at",{ascending:false});if(error)throw error;setSessions(data);return data;},[]);
  const getLines=useCallback(async(s)=>{const rows=await pageAll("inventory_count_lines","*",q=>q.eq("session_id",s.id),"product_id");setLines(rows);if(s.status==="draft"){const {data:{user}}=await supabase.auth.getUser();const p=await pageAll("products","id,quantity",q=>q.eq("user_id",user.id),"id");setCurrent(Object.fromEntries(p.map(x=>[x.id,Number(x.quantity??0)])));}else setCurrent({});},[]);
  const open=useCallback(async(s)=>{setLoading(true);setReady(false);setSession(s);setLines([]);setSearch("");setCategory("all");setFilter("all");setLimit(40);try{await getLines(s);setReady(true);}catch(e){toast.error(e.message);}finally{setLoading(false);}},[getLines]);
  useEffect(()=>{if(crmRole!=="manager"){setLoading(false);return;}getSessions().then(a=>{const draft=a.find(x=>x.status==="draft");if(draft)return open(draft);}).catch(e=>toast.error(e.message)).finally(()=>setLoading(false));},[crmRole,getSessions,open]);
  const execute=async(fn)=>{setBusy(true);try{await fn();}catch(e){toast.error(e.message);}finally{setBusy(false);}};
  const start=()=>execute(async()=>{const r=await action("start");const a=await getSessions();await open(a.find(x=>x.id===r.id));});
  const save=async(l,qty)=>{try{const r=await action("save",{p_session:session.id,p_product:l.product_id,p_qty:qty});setLines(v=>v.map(x=>x.product_id===l.product_id?{...x,counted_qty:qty,counted_at:new Date().toISOString(),system_qty:r.system_qty}:x));toast.success("הכמות נשמרה");}catch(e){toast.error(e.message);try{await getLines(session);}catch{} }};
  const reset=async(l)=>{if(!window.confirm("למחוק את הכמות שנספרה ולספור מחדש?"))return;await execute(async()=>{await action("reset",{p_session:session.id,p_product:l.product_id});await getLines(session);});};
  const counted=lines.filter(l=>l.counted_qty!=null);
  const mismatch=l=>session?.status==="draft"&&(!Object.hasOwn(current,l.product_id)||current[l.product_id]!==Number(l.system_qty));
  const conflicts=lines.filter(l=>l.counted_qty!=null&&mismatch(l));
  const categories=useMemo(()=>[...new Set(lines.map(l=>l.category).filter(Boolean))].sort((a,b)=>a.localeCompare(b,"he")),[lines]);
  const visible=useMemo(()=>lines.filter(l=>{const q=search.trim().toLowerCase();return (!q||[l.name,l.sku,l.barcode].some(x=>String(x||"").toLowerCase().includes(q)))&&(category==="all"||category===l.category)&&(filter==="all"||filter==="uncounted"&&l.counted_qty==null||filter==="counted"&&l.counted_qty!=null||filter==="diff"&&l.counted_qty!=null&&Number(l.counted_qty)!==Number(l.system_qty)||filter==="conflict"&&mismatch(l));}).sort((a,b)=>a.name.localeCompare(b.name,"he")),[lines,search,category,filter,current,session]);
  useEffect(()=>setLimit(40),[search,category,filter]);
  const vals=counted.map(countValuation),value=vals.reduce((s,v)=>s+(v.value??0),0),uncertain=vals.filter(v=>v.value==null||v.note==="בסיס מחיר לא אומת").length;
  const finalize=()=>execute(async()=>{const {data:r,error}=await supabase.rpc("inventory_count_finalize",{p_session:session.id,p_partial:counted.length!==lines.length,p_preview:Object.fromEntries(counted.map(l=>[l.product_id,Number(l.counted_qty)]))});if(error){setConfirm(false);await getLines(session);throw new Error(errors[error.message]||error.message);}await qc.invalidateQueries({queryKey:["products"]});await qc.invalidateQueries({queryKey:["inventory-movements"]});const a=await getSessions();await open(a.find(x=>x.id===session.id));setConfirm(false);toast.success("הספירה אושרה. עודכנו "+r.changed+" מוצרים.");});
  const exportFile=()=>{const blob=new Blob([buildCountWorkbook(session,lines)],{type:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"});const url=URL.createObjectURL(blob);const a=document.createElement("a");a.href=url;a.download="inventory-count-"+session.started_at.slice(0,10)+".xlsx";a.click();setTimeout(()=>URL.revokeObjectURL(url),10000);};
  if(crmRole!=="manager")return <div className="p-6">אין הרשאה לספירת מלאי.</div>;
  return <main dir="rtl" className="min-h-screen bg-[#eff0f2] p-3 md:p-8 space-y-4">
    <header className="flex flex-wrap items-center justify-between gap-3"><div className="flex items-center gap-3"><Button variant="outline" size="icon" onClick={()=>navigate("/inventory")} aria-label="חזרה למלאי"><ArrowRight/></Button><div><h1 className="text-2xl font-bold">ספירת מלאי</h1><p className="text-sm text-muted-foreground">ניהול מלאי · ספירה פיזית ודוח לרואה החשבון</p></div></div><Button onClick={start} disabled={busy||loading}><ClipboardList size={17} className="ml-2"/>{sessions.some(s=>s.status==="draft")?"המשך ספירה פתוחה":"ספירה חדשה"}</Button></header>
    {sessions.length>0&&<div className="bg-white rounded-2xl p-3 flex gap-2 items-center"><label htmlFor="count-session">ספירות</label><select id="count-session" className="border rounded-lg p-2 flex-1 min-w-0" value={session?.id||""} onChange={e=>{const s=sessions.find(x=>x.id===e.target.value);if(s)open(s);}}><option value="">בחר ספירה</option>{sessions.map(s=><option key={s.id} value={s.id}>{new Date(s.started_at).toLocaleString("he-IL")} · {s.status==="draft"?"פתוחה":s.status==="completed"?(s.partial?"חלקית מאושרת":"מלאה מאושרת"):"בוטלה"}</option>)}</select></div>}
    {loading?<div className="p-6">טוען...</div>:!session?<div className="rounded-2xl bg-white p-8 text-center">לחץ על ״ספירה חדשה״ כדי להתחיל. הכמויות יישארו ללא שינוי עד אישור סופי.</div>:<>
      <section className="rounded-2xl bg-white p-4 space-y-3">
      <div className="flex flex-wrap justify-between items-center gap-2"><strong>{session.status==="draft"?"ספירה פתוחה":session.status==="completed"?"ספירה מאושרת":"ספירה בוטלה"}</strong><span>{counted.length} מתוך {lines.length} מוצרים נספרו</span></div>
      <div role="progressbar" aria-valuenow={counted.length} aria-valuemax={lines.length||1} aria-valuemin={0} className="h-2 bg-slate-100 rounded-full overflow-hidden"><div className="h-full bg-green-600" style={{width:(lines.length?100*counted.length/lines.length:0)+"%"}}/></div>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-2 text-sm"><div>פערים <strong className="block text-xl">{counted.filter(l=>Number(l.counted_qty)!==Number(l.system_qty)).length}</strong></div><div>לא נספרו <strong className="block text-xl">{lines.length-counted.length}</strong></div><div>שווי מחושב <strong className="block text-xl">{money(value)}</strong></div><div>מחיר/יחידה לבדיקה <strong className="block text-xl">{uncertain}</strong></div></div>
      <p className="text-xs text-muted-foreground">שווי זמני לפי מחיר הקנייה בתחילת הספירה. בסיסי מחיר לא מאומתים ושורות חסרות מסומנים בדוח. רק מוצרים שנספרו נכללים.</p>
      <div className="flex flex-wrap gap-2"><Button variant="outline" disabled={!counted.length||!ready} onClick={exportFile}><Download size={16} className="ml-1"/> Excel לרואה חשבון</Button>{session.status==="draft"&&<><Button variant="outline" disabled={busy||!ready} onClick={()=>execute(async()=>{await action("sync",{p_session:session.id});await getLines(session);})}><RefreshCw size={16} className="ml-1"/> סנכרן מלאי</Button><Button disabled={busy||!ready||!counted.length||conflicts.length>0} onClick={()=>setConfirm(true)}>בדיקת פערים וסיום</Button><Button variant="ghost" disabled={busy} onClick={()=>{if(window.confirm("לבטל את הספירה הפתוחה? המלאי לא ישתנה."))execute(async()=>{await action("cancel",{p_session:session.id});const a=await getSessions();await open(a.find(x=>x.id===session.id));});}}>בטל ספירה</Button></>}</div>
      {conflicts.length>0&&<div className="text-red-700 flex gap-2"><AlertTriangle size={18}/> {conflicts.length} פריטים שנספרו השתנו במלאי. ספור מחדש לפני סיום.</div>}
      </section>
      <section className="rounded-2xl bg-white overflow-hidden">
      <div className="p-3 flex flex-wrap gap-2 items-center"><div className="flex flex-1 min-w-[160px] items-center gap-2"><Search size={18}/><input aria-label="חיפוש מוצר" className="border rounded-lg p-3 w-full" placeholder="שם, מק״ט או ברקוד" value={search} onChange={e=>setSearch(e.target.value)}/></div><select aria-label="קטגוריה" className="rounded-lg border p-3 max-w-full" value={category} onChange={e=>setCategory(e.target.value)}><option value="all">כל הקטגוריות</option>{categories.map(c=><option key={c}>{c}</option>)}</select><select aria-label="סינון" className="rounded-lg border p-3" value={filter} onChange={e=>setFilter(e.target.value)}><option value="all">הכל</option><option value="uncounted">טרם נספרו</option><option value="counted">נספרו</option><option value="diff">פערים</option><option value="conflict">שינוי במלאי</option></select></div>
      {visible.slice(0,limit).map(l=><CountRow key={session.id+l.product_id} line={l} locked={session.status!=="draft"||!ready||busy} conflict={mismatch(l)} onSave={save} onReset={reset}/>)}
      {!visible.length&&<p className="p-5 text-muted-foreground">אין מוצרים לתצוגה.</p>}
      {visible.length>limit&&<div className="p-3 text-center"><Button variant="outline" onClick={()=>setLimit(v=>v+40)}>הצג עוד ({visible.length-limit})</Button></div>}
      </section>
      {confirm&&<div role="dialog" aria-modal="true" className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4"><div className="bg-white rounded-2xl p-5 max-w-lg w-full space-y-4"><h2 className="text-xl font-bold">אישור ספירת מלאי {counted.length<lines.length?"חלקית":"מלאה"}</h2><p>יעודכנו רק הכמויות ב-{counted.filter(l=>Number(l.counted_qty)!==Number(l.system_qty)).length} מוצרים. {lines.length-counted.length} מוצרים שלא נספרו יישארו ללא שינוי. מחירים וחשבוניות לא ישתנו.</p><p className="text-sm">אפשר לחזור למסך ולבחור סינון ״פערים״ לפני האישור.</p><div className="flex gap-2"><Button variant="outline" disabled={busy} onClick={()=>{setConfirm(false);setFilter("diff");}}>חזור לפערים</Button><Button disabled={busy||!ready} onClick={finalize}>{busy?"מעדכן...":"אשר ועדכן מלאי"}</Button></div></div></div>}
    </>}
  </main>;
}
