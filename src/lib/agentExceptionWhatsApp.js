/**
 * A free WhatsApp *share draft*. No message is sent by this code:
 * the agent chooses Omri, Ben or their shared group, then presses Send.
 * Only an already-persisted exception should be passed here.
 */
export function approvedExceptionWhatsAppShareUrl({
  agentName, customerName, marginPercent, reason, requestId,
}) {
  const pct = Number(marginPercent);
  const readableMargin = Number.isFinite(pct) ? pct.toFixed(2) + "%" : "לא זמין";
  const message = [
    "בקשת אישור חריגה חדשה - א.ד שיווק והפצה",
    "סוכן: " + (agentName || "סוכן"),
    "לקוח: " + (customerName || "לקוח"),
    "רווחיות: " + readableMargin + " (מתחת ל-40%)",
    "סיבה: " + (reason || "לא צוינה"),
    "מזהה בקשה: " + (requestId || "לא זמין"),
    "לבדיקה ואישור במערכת:",
    "https://adstock.co.il/agent-exceptions",
  ].join("\n");
  // WhatsApp's official text-only share URL: the user selects recipient(s).
  return "https://wa.me/?text=" + encodeURIComponent(message);
}
