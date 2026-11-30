/** DEV HARNESS ONLY — sonner stand-in that records instead of rendering. */
export const toasts = [];
const push = (level) => (m) => { toasts.push({ level, m }); console.log(`[toast:${level}]`, m); };
export const toast = Object.assign(push("info"), {
  success: push("success"), error: push("error"),
  warning: push("warning"), info: push("info"),
});
