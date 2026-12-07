import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { supabase } from "@/api/supabaseClient";
import { useAuth } from "@/lib/AuthContext";
import { useState } from "react";
const labels = {
 blocked_orders:"לקוחות חסומים עם הזמנות פתוחות",high_debt:"חוב גבוה",stock_negative:"מלאי שלילי",missing_price:"מחיר חסר",price_margin:"מחיר הפסדי",stock_delivery:"אספקה ללא ניכוי מלאי",stock_reverse:"ניכוי ללא אספקה",payment_mirror:"התאמת תשלומים",credit_excess:"זיכוי מעבר לסכום",credit_unsettled:"זיכוי לא מאומת",paid_balance:"חוב בחשבונית ששולמה",payment_orphan:"תשלום ללא חשבונית",credit_orphan:"זיכוי ללא חשבונית",quote_status:"סטטוס הצעה",order_product:"מוצר חסר בהזמנה",duplicate_order:"מספר הזמנה כפול",duplicate_invoice:"מספר חשבונית חיצוני כפול",expense_total:"סכום הוצאה",agent_commission:"חישוב עמלת סוכן",portal_link:"קישור הזמנת פורטל"
};
function monthNow() {
 const parts=new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Jerusalem",year:"numeric",month:"2-digit"}).formatToParts(new Date());
 return parts.find(p=>p.type==="year").value+"-"+parts.find(p=>p.type==="month").value+"-01";
}
function useReport() {
 const {crmRole}=useAuth();
 return useQuery({queryKey:["monthly-control",monthNow()],enabled:crmRole==="manager",staleTime:60000,queryFn:async()=>{
  const {data,error}=await supabase.from("monthly_control_reports").select("month,ran_at,check_count,findings").eq("month",monthNow()).maybeSingle();
  if(error) throw error; return data;
 }});
}
export function MonthlyControlNotice() {
 const {crmRole}=useAuth();
 const {data,isLoading,isError}=useReport();
 const [dismissed,setDismissed]=useState(false);
 if(crmRole!=="manager" || isLoading || dismissed) return null;
 const key="monthly-control-seen-"+monthNow();
 let seen=false;try{seen=sessionStorage.getItem(key)==="1"}catch{}
 if(seen) return null;
 const message=isError?"לא ניתן לקרוא את דוח הבקרה החודשי":!data?"דוח הבקרה החודשי טרם זמין":`דוח הבקרה החודשי מוכן: ${data.findings.length} נקודות לבדיקה`;
 return <div dir="rtl" role="status" className="mb-3 rounded-lg border bg-white p-3 flex flex-wrap items-center gap-3"><strong>{message}</strong><Link className="underline" to="/quality-control">למרכז הבקרה</Link><button className="mr-auto underline" onClick={()=>{try{sessionStorage.setItem(key,"1")}catch{}setDismissed(true)}}>הבנתי</button></div>;
}
export default function MonthlyControlReport(){
 const {crmRole}=useAuth();const {data,isLoading,isError}=useReport();
 if(crmRole!=="manager")return null;
 return <section dir="rtl" className="heillo-card p-4 mb-4 space-y-3">
 <h2 className="font-bold text-lg">ביקורת חודשית אוטומטית</h2>
 <p>קריאה בלבד של הנתונים העסקיים. חריגה אינה בהכרח תקלה; לא מבוצעים תיקונים אוטומטיים.</p>
 {isLoading?<p>טוען דוח...</p>:isError?<p role="alert">שגיאה בטעינת הדוח. אין להסתמך על היעדר חריגות.</p>:!data?<p>טרם נשמר דוח לחודש הנוכחי.</p>:<>
 <p>{new Date(data.ran_at).toLocaleString("he-IL",{timeZone:"Asia/Jerusalem"})} · {data.check_count} סוגי בדיקות · {data.findings.length} נקודות לבדיקה</p>
 {data.findings.length===0?<p>לא נמצאו חריגות בבדיקות שנכללו בדוח.</p>:<div className="space-y-2">{[...data.findings].sort((a,b)=>Number(b.severity==="high")-Number(a.severity==="high")).map((f,i)=><div key={f.code+":"+f.ref+":"+i} className="border rounded p-2"><strong>{f.severity==="high"?"חשוב: ":"לעיון: "}{labels[f.code]||f.code}</strong><div>{f.label}</div><div>{f.detail}</div></div>)}</div>}
 </>}
 <p className="text-sm text-muted-foreground">הדוח אינו בדיקת הרשאות מקצה לקצה או שחזור גיבוי. מעקב הגיבוי היומי הקיים נשאר נפרד.</p>
 </section>;
}
