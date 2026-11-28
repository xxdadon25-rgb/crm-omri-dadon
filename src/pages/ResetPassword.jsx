import React, { useState, useEffect } from "react";
import { Link } from "react-router-dom";
import { supabase } from "@/api/supabaseClient";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Lock, Loader2, AlertTriangle, CheckCircle2 } from "lucide-react";
import AuthLayout from "@/components/AuthLayout";
import { isRecoveryPending, clearRecovery } from "@/lib/passwordRecovery";

// Supabase's own floor is 6. Stated here so the form refuses before the server
// does, rather than turning a policy into a confusing English API error.
const MIN_PASSWORD = 6;

export default function ResetPassword() {
  const [ready, setReady] = useState(false);       // Supabase session from recovery link
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [done, setDone] = useState(false);

  // READINESS CANNOT DEPEND ON CATCHING THE EVENT.
  // detectSessionInUrl consumes the recovery token while the Supabase client is
  // being created — which happens when AuthContext is imported, before this
  // page mounts. PASSWORD_RECOVERY has therefore usually already fired by the
  // time this subscription exists, and waiting for it showed "invalid link" on
  // a link that was perfectly valid.
  //
  // So: the flag says a recovery hand-off arrived (set from the URL at startup),
  // and getSession confirms the token really did produce a session. The event is
  // still honoured, for the case where this page loads first.
  useEffect(() => {
    let alive = true;
    const { data: { subscription } } = supabase.auth.onAuthStateChange((event) => {
      if (event === "PASSWORD_RECOVERY") setReady(true);
    });
    if (isRecoveryPending()) {
      supabase.auth.getSession().then(({ data: { session } }) => {
        if (alive && session) setReady(true);
      });
    }
    return () => { alive = false; subscription.unsubscribe(); };
  }, []);

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError("");
    if (newPassword.length < MIN_PASSWORD) {
      setError(`הסיסמה חייבת להכיל לפחות ${MIN_PASSWORD} תווים`);
      return;
    }
    if (newPassword !== confirmPassword) {
      setError("הסיסמאות אינן תואמות");
      return;
    }
    setLoading(true);
    try {
      const { error: err } = await supabase.auth.updateUser({ password: newPassword });
      if (err) throw err;
      // THE FLOW IS OVER ONLY NOW. The flag is what keeps the recovery session
      // out of the application, so it is cleared only after the password has
      // actually changed — and the session is ended, so the new password is
      // used to sign in rather than the link.
      clearRecovery();
      await supabase.auth.signOut();
      setDone(true);
      setTimeout(() => (window.location.href = "/login"), 2000);
    } catch (err) {
      setError(err.message || "שגיאה באיפוס הסיסמה");
    } finally {
      setLoading(false);
    }
  };

  if (done) {
    return (
      <AuthLayout icon={CheckCircle2} title="סיסמה אופסה בהצלחה" subtitle="מועבר להתחברות...">
        <p className="text-sm text-center text-muted-foreground">הסיסמה שלך עודכנה. מועבר לדף ההתחברות.</p>
      </AuthLayout>
    );
  }

  if (!ready) {
    return (
      <AuthLayout
        icon={AlertTriangle}
        title="קישור לא תקין"
        subtitle="קישור איפוס הסיסמה חסר או לא תקין"
        footer={<Link to="/forgot-password" onClick={() => { clearRecovery(); }}
          className="text-primary font-medium hover:underline">בקש קישור חדש</Link>}
      >
        <p className="text-sm text-foreground text-center">
          הקישור שבו השתמשת נראה לא שלם. בקש אימייל חדש לאיפוס סיסמה.
        </p>
      </AuthLayout>
    );
  }

  return (
    <AuthLayout icon={Lock} title="סיסמה חדשה" subtitle="הזן את הסיסמה החדשה שלך">
      {error && (
        <div className="mb-4 p-3 rounded-lg bg-destructive/10 text-destructive text-sm">{error}</div>
      )}
      <form onSubmit={handleSubmit} className="space-y-4">
        <div className="space-y-2">
          <Label htmlFor="password">סיסמה חדשה</Label>
          <div className="relative">
            <Lock className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
            <Input id="password" type="password" autoComplete="new-password" autoFocus placeholder="••••••••"
              value={newPassword} onChange={(e) => setNewPassword(e.target.value)} className="pl-10 h-12" required />
          </div>
        </div>
        <div className="space-y-2">
          <Label htmlFor="confirm">אימות סיסמה</Label>
          <div className="relative">
            <Lock className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
            <Input id="confirm" type="password" autoComplete="new-password" placeholder="••••••••"
              value={confirmPassword} onChange={(e) => setConfirmPassword(e.target.value)} className="pl-10 h-12" required />
          </div>
        </div>
        <Button type="submit" className="w-full h-12 font-medium" disabled={loading}>
          {loading ? <><Loader2 className="w-4 h-4 ml-2 animate-spin" />מאפס...</> : "אפס סיסמה"}
        </Button>
        {/* An unfinished recovery blocks the application by design, so it needs
            a way out that is not "close the tab". This ends the recovery
            session without changing any password. */}
        <button type="button" className="w-full text-sm text-muted-foreground hover:underline"
          onClick={async () => { clearRecovery(); await supabase.auth.signOut();
                                 window.location.href = "/login"; }}>
          ביטול וחזרה להתחברות
        </button>
      </form>
    </AuthLayout>
  );
}
