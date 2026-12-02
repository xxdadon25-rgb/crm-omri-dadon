// FIRST, before any module can create the Supabase client: the recovery token
// lives in the URL only until detectSessionInUrl consumes it.
import '@/lib/passwordRecovery'
import React from 'react'
import ReactDOM from 'react-dom/client'
import App from '@/App.jsx'
import AppErrorBoundary from '@/components/AppErrorBoundary.jsx'
import '@/index.css'
import '@/styles/heillo.css'

// In standalone PWA mode, continuously remove any Base44 editor badges injected by the platform
if (window.matchMedia('(display-mode: standalone)').matches) {
  const BADGE_SELECTORS = [
    '[data-base44-badge]',
    '[class*="base44-badge"]',
    '[id*="base44-badge"]',
    '[class*="edit-with-base44"]',
    '[id*="edit-with-base44"]',
    '[class*="b44-badge"]',
    '[class*="builder-badge"]',
    '[class*="preview-badge"]',
    '[class*="editor-badge"]',
    '[class*="floating-badge"]',
  ].join(',');

  const removeBadges = () => {
    document.querySelectorAll(BADGE_SELECTORS).forEach(el => el.remove());
  };

  // Run once immediately and then watch for dynamically injected elements
  removeBadges();
  const observer = new MutationObserver(removeBadges);
  observer.observe(document.body, { childList: true, subtree: true });
}

// Vite emits this when a route's versioned JS/CSS chunk is unavailable
// (often because an open tab predates a new deployment). A one-time reload
// fetches the current index/chunks; never loop if the network remains broken.
window.addEventListener('vite:preloadError', (event) => {
  event.preventDefault();
  const storageKey = 'quickstock:last-chunk-recovery';
  let last = 0;
  try { last = Number(sessionStorage.getItem(storageKey) || 0); } catch {}
  const now = Date.now();
  if (now - last < 90_000) {
    console.error('Route chunk still unavailable after recovery', event.payload);
    return; // React's error boundary shows a retry button instead of a blank page.
  }
  try { sessionStorage.setItem(storageKey, String(now)); } catch {}
  window.location.reload();
});

ReactDOM.createRoot(document.getElementById('root')).render(
  <AppErrorBoundary>
    <App />
  </AppErrorBoundary>
)