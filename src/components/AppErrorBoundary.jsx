import React from "react";

/**
 * Prevent a failed React route from leaving the entire CRM as an empty screen.
 * A page error never changes data or signs the user out.
 */
export default class AppErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    console.error("QuickStock view failed", error, info?.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <main dir="rtl" role="alert" className="min-h-[240px] flex items-center justify-center p-6">
        <div className="bg-white rounded-xl border shadow-sm max-w-lg w-full p-6 text-center space-y-4">
          <h1 className="text-xl font-bold">הדף לא נטען כראוי</h1>
          <p className="text-sm text-slate-600">
            התרחשה תקלה זמנית בתצוגה. הנתונים שלך לא נמחקו.
          </p>
          <div className="flex flex-wrap gap-3 justify-center">
            <button
              className="bg-slate-900 text-white rounded-lg px-5 py-2"
              type="button"
              onClick={() => window.location.reload()}
            >
              טען מחדש
            </button>
            <button
              className="border rounded-lg px-5 py-2"
              type="button"
              onClick={() => { window.location.assign("/"); }}
            >
              חזור לדשבורד
            </button>
          </div>
        </div>
      </main>
    );
  }
}
