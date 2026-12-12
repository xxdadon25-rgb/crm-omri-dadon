import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { supabase } from "@/api/supabaseClient";
import { isStaffUser } from "@/api/supplierQuotes";
import { ACCEPTED, INBOX_BUCKET, listInbox, stageFile } from "./bulkSupplierInbox";
import { toast } from "sonner";
import { Upload, RefreshCw, FileText } from "lucide-react";

const STATUS = { saved: "נשמר", duplicate: "כבר בתיקיית הקליטה", failed: "נכשל" };
const sizeText = n => typeof n === "number" ? (n / 1024 / 1024).toFixed(2) + " MB" : "";
export default function BulkSupplierInbox() {
  const input = useRef(null);
  const lock = useRef(false);
  const [staff, setStaff] = useState(false);
  const [rows, setRows] = useState([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(null);
  const [outcomes, setOutcomes] = useState([]);
  const [search, setSearch] = useState("");
  const [showAll, setShowAll] = useState(false);
  const reload = useCallback(async () => {
    setLoading(true);
    try {
      setError("");
      if (!(await isStaffUser())) { setStaff(false); return; }
      setStaff(true);
      setRows(await listInbox(supabase.storage.from(INBOX_BUCKET)));
    } catch (e) { setError("לא ניתן לקרוא את תיקיית הקליטה: " + (e?.message || "")); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { reload(); }, [reload]);
  const upload = async (files) => {
    if (!files.length || lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    setOutcomes([]);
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
    } catch (e) { setError(e?.message || "הקליטה לא התחילה"); }
    finally { lock.current = false; setBusy(false); await reload(); }
  };
  useEffect(() => {
    if (!busy) return;
    const warn = e => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [busy]);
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
  const filtered = rows.filter(row => row.filename.toLowerCase().includes(search.toLowerCase()))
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
        <strong>{rows.length} קבצים שמורים לבדיקה</strong>
        <Button variant="outline" size="sm" disabled={busy || loading} onClick={reload}><RefreshCw size={14} className="ml-2" /> רענן</Button>
      </div>
      <input className="border rounded-md p-2 w-full my-3 text-sm" placeholder="חיפוש לפי שם קובץ" value={search} onChange={e => setSearch(e.target.value)} />
      {!loading && !visible.length && <p className="text-sm text-muted-foreground">אין קבצים להצגה</p>}
      <div className="max-h-96 overflow-auto divide-y">
        {visible.map(row => <div key={row.key} className="flex items-center gap-3 py-2">
          <FileText size={16} className="shrink-0" />
          <div className="min-w-0 flex-1"><div className="text-sm break-all">{row.filename}</div><div className="text-xs text-muted-foreground">{sizeText(row.size)} · {row.createdAt ? new Date(row.createdAt).toLocaleDateString("he-IL") : ""} · ממתין לבדיקה</div></div>
          <Button size="sm" variant="outline" onClick={() => open(row)}>הורד מקור</Button>
        </div>)}
      </div>
      {filtered.length > 30 && <Button variant="ghost" size="sm" onClick={() => setShowAll(v => !v)}>{showAll ? "הצג פחות" : "הצג את כל " + filtered.length + " הקבצים"}</Button>}
    </section>
  );
}
