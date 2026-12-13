import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { supabase } from "@/api/supabaseClient";
import { isStaffUser } from "@/api/supplierQuotes";
import { ACCEPTED, INBOX_BUCKET, listInbox, stageFile } from "./bulkSupplierInbox";
import { loadReviews, scanInbox, isExcluded, needsScan } from "./supplierIntakeReview";
import { needsDeepReview, verifyCandidates } from "./supplierIntakeDeepReview";
import { toast } from "sonner";
import { Upload, RefreshCw, FileText, Download } from "lucide-react";

import { EXPORT_HASH_PREFIX, selectExportRows, buildInboxZip } from "./supplierInboxExport";

const REVIEW_STATUS = { verified: "קובץ אומת", possible_duplicate: "חשד לכפילות — לבדיקה", confirmed_duplicate: "כפילות מאומתת", existing_document: "משויך למסמך קיים", read_error: "שגיאת קריאה — ניתן לנסות שוב" };
const STATUS = { saved: "נשמר", duplicate: "כבר בתיקיית הקליטה", failed: "נכשל" };
const sizeText = n => typeof n === "number" ? (n / 1024 / 1024).toFixed(2) + " MB" : "";
export default function BulkSupplierInbox() {
  const input = useRef(null);
  const lock = useRef(false);
  const autoDeep = useRef(false);
  const [deepProgress,setDeepProgress] = useState(null);
  const [onlyFlagged,setOnlyFlagged] = useState(false);
  const [staff, setStaff] = useState(false);
  const [rows, setRows] = useState([]);
  const [reviews, setReviews] = useState({});
  const [showExcluded, setShowExcluded] = useState(false);
  const [scanProgress, setScanProgress] = useState(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(null);
  const [outcomes, setOutcomes] = useState([]);
  const [search, setSearch] = useState("");
  const [showAll, setShowAll] = useState(false);
  const [exportIds, setExportIds] = useState(() => window.location.hash.startsWith(EXPORT_HASH_PREFIX)
    ? window.location.hash.slice(EXPORT_HASH_PREFIX.length) : "");
  const [exportProgress, setExportProgress] = useState(null);
  const exportSection = useRef(null);
  useEffect(() => {
    if (staff && !loading && window.location.hash.startsWith(EXPORT_HASH_PREFIX)) {
      exportSection.current?.scrollIntoView({ block: "center" });
    }
  }, [staff, loading]);
  useEffect(() => {
    const onHash = () => {
      if (window.location.hash.startsWith(EXPORT_HASH_PREFIX)) setExportIds(window.location.hash.slice(EXPORT_HASH_PREFIX.length));
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const reload = useCallback(async () => {
    setLoading(true);
    try {
      setError("");
      if (!(await isStaffUser())) { setStaff(false); return; }
      setStaff(true);
      setRows(await listInbox(supabase.storage.from(INBOX_BUCKET)));
      setReviews(await loadReviews(supabase));
    } catch (e) { setError("לא ניתן לקרוא את תיקיית הקליטה: " + (e?.message || "")); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { reload(); }, [reload]);
  const runScan = async (selected) => {
    if (!(await isStaffUser())) throw new Error("אין הרשאה לבדיקה");
    const bucket = supabase.storage.from(INBOX_BUCKET);
    const current = await loadReviews(supabase);
    const result = await scanInbox(supabase, bucket, selected ?? await listInbox(bucket), current, setScanProgress);
    setReviews(result.reviews);
    toast[result.failed ? "warning" : "success"]("נבדקו " + result.done + " קבצים; חשד לכפילות: " + result.possible + "; שגיאות: " + result.failed);
  };
  const runDeep = async () => {
    if (!(await isStaffUser())) throw new Error("אין הרשאה לבדיקה");
    const bucket = supabase.storage.from(INBOX_BUCKET);
    const result = await verifyCandidates(supabase,bucket,await listInbox(bucket),await loadReviews(supabase),setDeepProgress);
    setReviews(result.reviews);
    if(result.done) toast[result.failed?"warning":"success"]("נבדקו "+result.done+" חשדות; "+result.confirmed+" כפילויות חזותיות אומתו; "+result.failed+" לא נבדקו");
  };
  const checkDeep = async () => {
    if(lock.current) return;
    lock.current=true;setBusy(true);setError("");
    try {await runDeep();}
    catch(e){setError("בדיקת העומק נעצרה: "+(e?.message||"שגיאה")+". אפשר להמשיך מאותה נקודה.");}
    finally {lock.current=false;setBusy(false);await reload();}
  };
  useEffect(() => {
    if(!loading && staff && !busy && !autoDeep.current && Object.values(reviews).some(needsDeepReview)){
      autoDeep.current=true;void checkDeep();
    }
  },[loading,staff,busy,reviews]);
  const check = async () => {
    if (lock.current) return;
    lock.current = true; setBusy(true); setError(""); setProgress(null);
    try { await runScan(); await runDeep(); }
    catch (e) { setError("הבדיקה נעצרה: " + (e?.message || "שגיאה") + ". ניתן להמשיך מאותה נקודה."); }
    finally { lock.current=false;setBusy(false);await reload(); }
  };
  const upload = async (files) => {
    if (!files.length || lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    setOutcomes([]);
    setScanProgress(null);
    setProgress({ done: 0, total: files.length });
    const results = [];
    try {
      if (!(await isStaffUser())) throw new Error("אין הרשאה להעלות מסמכים");
      const bucket = supabase.storage.from(INBOX_BUCKET);
      const known = new Set((await listInbox(bucket)).map(row => row.hash));
      for (const file of files) {
        let result;
        try { result = await stageFile(bucket, file, known); }
        catch (e) { result = { status: "failed", message: e?.message || "שגיאה בהעלאה" }; }
        results.push({ name: file.name, ...result });
        setOutcomes([...results]);
        setProgress({ done: results.length, total: files.length });
      }
      const saved = results.filter(r => r.status === "saved").length;
      const failed = results.filter(r => r.status === "failed").length;
      toast[failed ? "warning" : "success"]("נשמרו " + saved + " קבצים; נכשלו " + failed);
      if (saved) { const paths = new Set(results.filter(r => r.status === "saved").map(r => r.path)); await runScan((await listInbox(bucket)).filter(r => paths.has(r.path))); await runDeep(); }
    } catch (e) { setError(e?.message || "הקליטה לא התחילה"); }
    finally { lock.current = false; setBusy(false); await reload(); }
  };
  useEffect(() => {
    if (!busy) return;
    const warn = e => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [busy]);
  const exportZip = async (selection) => {
    if (lock.current) return;
    lock.current = true; setBusy(true); setError("");
    try {
      if (!(await isStaffUser())) throw new Error("אין הרשאה להורדת מסמכים");
      const bytes = await buildInboxZip(supabase.storage.from(INBOX_BUCKET), selection(), setExportProgress);
      const url = URL.createObjectURL(new Blob([bytes], { type: "application/zip" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = "supplier-originals-" + new Date().toISOString().slice(0,10) + ".zip";
      document.body.appendChild(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      toast.success("קובץ ZIP מוכן להורדה");
    } catch (e) { setError(e?.message || "ההורדה נכשלה"); }
    finally { lock.current = false; setBusy(false); setExportProgress(null); }
  };
  const open = async (row) => {
    // Open immediately to avoid browsers blocking a popup after an async request.
    const tab = window.open("about:blank", "_blank");
    if (!tab) { toast.error("יש לאפשר פתיחת חלון חדש"); return; }
    try {
      tab.opener = null;
      const { data, error: e } = await supabase.storage.from(INBOX_BUCKET).createSignedUrl(row.path, 600, { download: row.filename });
      if (e || !data?.signedUrl) throw e || new Error("לא נמצא מסמך");
      tab.location.href = data.signedUrl;
    } catch (e) { tab.close(); toast.error(e?.message || "פתיחת המסמך נכשלה"); }
  };
  if (!staff) return null;
  const excluded = rows.filter(row => isExcluded(reviews[row.path])).length;
  const pending = rows.filter(row => needsScan(reviews[row.path])).length;
  const flagged = rows.filter(row => reviews[row.path]?.state === "possible_duplicate").length;
  const deepPending = rows.filter(row => needsDeepReview(reviews[row.path])).length;
  const filtered = rows.filter(row => (!onlyFlagged || reviews[row.path]?.state === "possible_duplicate") && (showExcluded || !isExcluded(reviews[row.path])) && row.filename.toLowerCase().includes(search.toLowerCase()))
    .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
  const visible = showAll ? filtered : filtered.slice(0, 30);
  return (
    <section className="heillo-card" dir="rtl" style={{ padding: 20, marginTop: 24, marginBottom: 24 }}>
      <h2 className="text-xl font-bold flex gap-2 items-center"><Upload size={22} /> קליטת חשבוניות ספקים מרוכזת</h2>
      <p className="text-sm text-muted-foreground mt-2">העלה חשבוניות ומחירונים רבים יחד. הקבצים נשמרים כפי שהם באחסון הפרטי, וממתינים לבדיקה. אין שינוי במלאי, במחירים או בהנהלת החשבונות.</p>
      <div className="mt-4 border border-dashed rounded-xl p-5 flex flex-col items-center gap-3"
        onDragOver={e => e.preventDefault()}
        onDrop={e => { e.preventDefault(); if (!busy && !loading) upload(Array.from(e.dataTransfer.files || [])); }}>
        <input type="file" ref={input} multiple accept={ACCEPTED} hidden disabled={busy || loading}
          onChange={e => { const files = Array.from(e.target.files || []); e.target.value = ""; upload(files); }} />
        <Button disabled={busy || loading} onClick={() => input.current?.click()}><Upload size={16} className="ml-2" /> בחר את כל הקבצים</Button>
        <span className="text-sm text-muted-foreground text-center">PDF, תמונות, Excel ו-CSV · עד 50MB לקובץ · ניתן לבחור קבצים רבים. השאר את המסך פתוח עד לסיום ההעלאה.</span>
        {progress && <div className="w-full max-w-lg"><progress className="w-full" max={progress.total} value={progress.done} /><p className="text-sm text-center">{progress.done} מתוך {progress.total} קבצים טופלו</p></div>}
      </div>
      {error && <p role="alert" className="text-red-700 mt-3">{error}</p>}
      {!!outcomes.length && <div className="mt-4">
        <p className="font-semibold text-sm">סיכום העלאה: {outcomes.filter(r => r.status === "saved").length} נשמרו · {outcomes.filter(r => r.status === "duplicate").length} כפולים · {outcomes.filter(r => r.status === "failed").length} נכשלו</p>
        <details className="mt-2"><summary className="cursor-pointer text-sm">פירוט לכל קובץ</summary>
          <ul className="max-h-64 overflow-auto text-sm">{outcomes.map((r, i) => <li key={i} className="py-1 break-all">{r.name} — {STATUS[r.status]}{r.message ? ": " + r.message : ""}</li>)}</ul>
        </details>
      </div>}
      <div className="flex items-center justify-between gap-2 flex-wrap mt-5">
        <strong>{rows.length} קבצי מקור · {excluded} מחוץ לתור · {pending} ממתינים לסריקה · {flagged} חשדות לכפילות</strong>
        <Button variant="outline" size="sm" disabled={busy || loading} onClick={reload}><RefreshCw size={14} className="ml-2" /> רענן</Button>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button disabled={busy || loading || !pending} onClick={check}>בדיקה מרוכזת ({pending})</Button>
        <Button variant="outline" disabled={busy || loading || !deepPending} onClick={checkDeep}>בדיקת עומק ({deepPending})</Button>
        <Button variant="outline" disabled={loading} onClick={()=>setOnlyFlagged(v=>!v)}>{onlyFlagged?"הצג כל הקבצים":"רק חשדות ("+flagged+")"}</Button>
        <Button variant="outline" disabled={loading} onClick={() => setShowExcluded(v => !v)}>{showExcluded ? "הסתר כפילויות ומסמכים קיימים" : "הצג " + excluded + " קבצים מחוץ לתור"}</Button>
      </div>
      <p className="text-xs text-muted-foreground mt-2">הבדיקה מאמתת את הקובץ ומזהה דמיון בין תמונות. היא אינה מאמתת עדיין סכומים או מספרי חשבוניות. בדיקת העומק משווה תמונות בגודל המקורי ומסמנת רק עותקים חזותיים כמעט זהים. חשדות אחרים נשארים לבדיקה. שום קובץ לא נמחק. השאר את המסך פתוח בזמן הבדיקה; ניתן להמשיך לאחר הפסקה.</p>
      {deepProgress && <div className="mt-2"><progress className="w-full" max={Math.max(1,deepProgress.total)} value={deepProgress.done}/><p className="text-sm">בדיקת עומק: {deepProgress.done} מתוך {deepProgress.total} חשדות נבדקו</p></div>}
      {scanProgress && <div className="mt-2"><progress className="w-full" max={Math.max(1,scanProgress.total)} value={scanProgress.done} /><p className="text-sm">{scanProgress.done} מתוך {scanProgress.total} קבצים נסרקו</p></div>}
      <input className="border rounded-md p-2 w-full my-3 text-sm" placeholder="חיפוש לפי שם קובץ" value={search} onChange={e => setSearch(e.target.value)} />
      {!loading && !visible.length && <p className="text-sm text-muted-foreground">אין קבצים להצגה</p>}
      <div className="border rounded-lg p-3 mb-3 space-y-2" id="supplier-export" ref={exportSection}>
        <h3 className="font-semibold text-sm flex items-center gap-2"><Download size={16} /> הורדת קבצים מרוכזת (ZIP)</h3>
        <textarea className="border rounded-md p-2 w-full text-sm" rows={2} dir="ltr"
          aria-label="מזהי קבצים להורדה" placeholder="מזהי קבצים (אופציונלי; הפרד בפסיק)"
          disabled={busy || loading} value={exportIds} onChange={e => setExportIds(e.target.value)} />
        <div className="flex flex-wrap gap-2">
          <Button disabled={busy || loading || !exportIds.trim()} onClick={() => exportZip(() => selectExportRows(rows, exportIds))}>הורד קבצים נבחרים ב-ZIP</Button>
          <Button variant="outline" disabled={busy || loading || !filtered.length} onClick={() => exportZip(() => filtered)}>הורד תוצאות סינון ({filtered.length})</Button>
        </div>
        <p className="text-xs text-muted-foreground">עד 100 קבצים או 80MB בכל הורדה. מסמכי המקור נשמרים ללא שינוי. השאר את המסך פתוח עד להורדה.</p>
        {exportProgress && <div role="status"><progress className="w-full" max={exportProgress.total} value={exportProgress.done}/><p className="text-sm">{exportProgress.done} מתוך {exportProgress.total} קבצים מוכנים</p></div>}
      </div>
      <div className="max-h-96 overflow-auto divide-y">
        {visible.map(row => <div key={row.key} className="flex items-center gap-3 py-2">
          <FileText size={16} className="shrink-0" />
          <div className="min-w-0 flex-1"><div className="text-sm break-all">{row.filename}</div><div className="text-xs text-muted-foreground">{sizeText(row.size)} · {row.createdAt ? new Date(row.createdAt).toLocaleDateString("he-IL") : ""} · {REVIEW_STATUS[reviews[row.path]?.state] || "ממתין לסריקה"}</div>{reviews[row.path]?.note && <div className="text-xs text-muted-foreground">{reviews[row.path].note}</div>}</div>
          {reviews[row.path]?.keep_path && rows.some(r => r.path === reviews[row.path].keep_path) && <Button size="sm" variant="outline" onClick={() => open(rows.find(r => r.path === reviews[row.path].keep_path))}>מסמך דומה</Button>}
          <Button size="sm" variant="outline" onClick={() => open(row)}>הורד מקור</Button>
        </div>)}
      </div>
      {filtered.length > 30 && <Button variant="ghost" size="sm" onClick={() => setShowAll(v => !v)}>{showAll ? "הצג פחות" : "הצג את כל " + filtered.length + " הקבצים"}</Button>}
    </section>
  );
}
