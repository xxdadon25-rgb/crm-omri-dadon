// LOCAL TEST SERVER ONLY. Never used to build or deploy the application.
//
// A copy of the app's own vite.config.js with three changes, and the first of
// them is the important one:
//
//   envDir  -> devtools/local-test
//              The repo root holds .env.local with the PRODUCTION Supabase URL
//              and key. Vite loads .env.local in every mode, so running the
//              app with the normal config CANNOT be made to point somewhere
//              else — it would silently talk to production. Moving envDir
//              means the root .env.local is never read at all, and the only
//              credentials this server can see are the local ones written next
//              to this file.
//   port    -> 5180, so it cannot collide with the app's own dev server (5173)
//              or the component harness (5179).
//   build   -> absent. This config never builds anything.
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import path from "path";
import { fileURLToPath } from "url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");

export default defineConfig({
  root: REPO,
  envDir: HERE,
  plugins: [react()],
  resolve: {
    alias: {
      "@": path.resolve(REPO, "src"),
    },
  },
  server: { port: 5180, strictPort: true, open: false },
});
