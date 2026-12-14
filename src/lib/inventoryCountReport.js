import { zipSync, strToU8 } from "fflate";

export const stockLevel = unit => ({"יחידה":"unit","מטר":"unit","חבילה":"pack","מארז":"pack","קרטון":"carton"})[unit];
export function countValuation(line) {
  const price = line.buy_price == null ? NaN : Number(line.buy_price);
  const qty = line.counted_qty == null ? NaN : Number(line.counted_qty);
  if (!Number.isFinite(qty) || !Number.isFinite(price) || price <= 0) return { value: qty===0?0:null, unitPrice: null, note: "חסר מחיר קנייה או כמות" };
  const stock = stockLevel(line.unit), buy = line.buy_price_level;
  let unitPrice=price, note="בסיס מחיר לא אומת";
  if (buy && stock===buy) note="בסיס מחיר תואם";
  else if (buy) {
    const levels=["unit","pack","carton"], from=levels.indexOf(buy), to=levels.indexOf(stock);
    const factors=[Number(line.units_per_pack),Number(line.packs_per_carton)];
    const needed=factors.slice(Math.min(from,to),Math.max(from,to));
    if (from<0||to<0||line.unit==="מטר"||needed.some(n=>!Number.isFinite(n)||n<=0)) return {value:qty===0?0:null,unitPrice:null,note:"בסיס מחיר לא תואם / חסר יחס המרה"};
    const ratio=needed.reduce((a,b)=>a*b,1);
    unitPrice=from<to?price*ratio:price/ratio; note="הומר לפי אריזה שמורה";
  }
  return {value:Math.round(qty*unitPrice*100)/100,unitPrice,note};
}
export const needsPriceReview = line => line.counted_qty!=null && !["בסיס מחיר תואם","הומר לפי אריזה שמורה"].includes(countValuation(line).note);
export const priceReviewSummary = lines => ({
  positive:lines.filter(l=>Number(l.counted_qty)>0&&needsPriceReview(l)).length,
  zero:lines.filter(l=>l.counted_qty!=null&&Number(l.counted_qty)===0&&needsPriceReview(l)).length
});
const esc = s => String(s ?? "").replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g,"").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;");
function sheet(rows) {
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView rightToLeft="1" workbookViewId="0"/></sheetViews><cols><col min="1" max="1" width="45" customWidth="1"/><col min="2" max="10" width="19" customWidth="1"/></cols><sheetData>'+rows.map((r,i)=>'<row r="'+(i+1)+'">'+r.map((v,j)=>{const ref=String.fromCharCode(65+j)+(i+1);return typeof v==="number"&&Number.isFinite(v)?'<c r="'+ref+'"><v>'+v+'</v></c>':'<c r="'+ref+'" t="inlineStr"><is><t xml:space="preserve">'+esc(v)+'</t></is></c>';}).join("")+'</row>').join("")+'</sheetData></worksheet>';
}
export function buildCountWorkbook(session, lines) {
  const included=lines.filter(l=>l.counted_qty!=null);
  const vals=included.map(countValuation);
  const total=Math.round(vals.reduce((s,v)=>s+(v.value??0),0)*100)/100;
  const {positive:uncertain,zero}=priceReviewSummary(included);
  const rows=[
    ["ספירת מלאי – א.ד שיווק והפצה",session.status==="completed"?(session.partial?"ספירה חלקית מאושרת":"ספירה מלאה מאושרת"):"טיוטה – טרם אושרה"],
    ["תחילת ספירה",new Date(session.started_at).toLocaleString("he-IL",{timeZone:"Asia/Jerusalem"})],
    ["סיום ספירה",session.finished_at?new Date(session.finished_at).toLocaleString("he-IL",{timeZone:"Asia/Jerusalem"}):""],
    ["מוצרים שנספרו",included.length,"מתוך",lines.length],
    ["סה״כ שווי מחושב (כולל בסיס לא מאומת)",total],
    ["מוצרים עם מלאי שדורשים בדיקת מחיר/יחידה",uncertain,"מוצרים ללא מלאי לבדיקה בנפרד",zero],
    ["כמויות לפי הספירה בפועל במועד הסיום; מחירי הקנייה שנשמרו בספירה כולל תיקוני אימות שאושרו. יש לאמת בסיס מחיר לפני שימוש בשווי הסופי."],
    ["מוצר","מק״ט","ברקוד","קטגוריה","יחידת מלאי","כמות שנספרה בפועל","מחיר קנייה רשום","מחיר ליחידת מלאי","שווי מלאי","בדיקת בסיס מחיר"],
    ...included.map((l,i)=>[l.name,l.sku||"",l.barcode||"",l.category||"",l.unit||"",Number(l.counted_qty),l.buy_price==null?"":Number(l.buy_price),vals[i].unitPrice??"",vals[i].value??"",Number(l.counted_qty)===0?"אין מלאי – שווי אפס":vals[i].note])
  ];
  const files={
    "[Content_Types].xml":'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
    "_rels/.rels":'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>',
    "xl/workbook.xml":'<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="ספירת מלאי" sheetId="1" r:id="rId1"/></sheets></workbook>',
    "xl/_rels/workbook.xml.rels":'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
    "xl/worksheets/sheet1.xml":sheet(rows)
  };
  return zipSync(Object.fromEntries(Object.entries(files).map(([k,v])=>[k,strToU8(v)])));
}
