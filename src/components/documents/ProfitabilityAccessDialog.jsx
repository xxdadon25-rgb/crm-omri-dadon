import { useState } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Lock } from "lucide-react";

/**
 * `validate` — OPTIONAL, AND IT IS THE SERVER.
 *
 * Without it the dialog compares against `correctCode` in the browser, which
 * is what every owner screen does and is left exactly as it was: the owner
 * reads its own figures either way, so the comparison only chooses a dialog.
 *
 * With it, the code is sent to a server function that holds the real one and
 * answers yes or no — used where the code is the ONLY thing withholding a
 * figure, as it is for an agent, and a comparison the caller performs itself
 * would be no gate at all.
 */
export default function ProfitabilityAccessDialog({ open, onOpenChange, correctCode, onSuccess, validate = null }) {
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [checking, setChecking] = useState(false);

  const handleSubmit = async () => {
    if (validate) {
      setChecking(true);
      try {
        const ok = await validate(code);
        if (!ok) { setError("קוד שגוי"); setCode(""); return; }
        onSuccess(code);
        setCode("");
        setError("");
      } catch (err) {
        // Throttled, or no code configured: say which, rather than letting it
        // read as another wrong guess.
        setError(err?.message || "קוד שגוי");
        setCode("");
      } finally {
        setChecking(false);
      }
      return;
    }
    if (code === correctCode) {
      onSuccess(code);
      setCode("");
      setError("");
    } else {
      setError("קוד שגוי");
      setCode("");
    }
  };

  const handleOpenChange = (newOpen) => {
    if (!newOpen) {
      setCode("");
      setError("");
    }
    onOpenChange(newOpen);
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="max-w-sm" dir="rtl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Lock className="w-5 h-5" />
            הזן קוד גישה
          </DialogTitle>
        </DialogHeader>
        <div className="space-y-4 py-4">
          <div className="space-y-2">
            <Label>קוד גישה</Label>
            <Input
              type="password"
              placeholder="הקלד קוד גישה"
              value={code}
              onChange={(e) => {
                setCode(e.target.value);
                setError("");
              }}
              onKeyDown={(e) => e.key === "Enter" && !checking && handleSubmit()}
              autoFocus
            />
            {error && <p className="text-sm text-destructive">{error}</p>}
          </div>
        </div>
        <DialogFooter className="flex-row-reverse gap-2">
          <Button variant="outline" onClick={() => handleOpenChange(false)}>
            ביטול
          </Button>
          <Button onClick={handleSubmit} disabled={checking}>
            {checking ? "בודק..." : "כניסה"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}