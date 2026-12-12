// Staging-only supplier document inbox. No CRM writes or OCR.
export const INBOX_BUCKET = "supplier-quotes";
export const INBOX_PREFIX = "bulk-intake-v1";
export const MAX_FILE_BYTES = 50 * 1024 * 1024;
export const ACCEPTED = ".pdf,.jpg,.jpeg,.png,.webp,.heic,.heif,.tif,.tiff,.xlsx,.xls,.csv";
const ALLOWED = new Set(ACCEPTED.split(","));
const KEY_RE = /^([0-9a-f]{64})--([A-Za-z0-9_-]+)$/;
export function fileProblem(file) {
  const ext = "." + String(file.name).split(".").pop().toLowerCase();
  if (!ALLOWED.has(ext)) return "סוג קובץ לא נתמך";
  if (!file.size) return "קובץ ריק";
  if (file.size > MAX_FILE_BYTES) return "קובץ גדול מ־50MB";
  return null;
}
export async function fileHash(file) {
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, "0")).join("");
}
export function inboxKey(hash, filename) {
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error("Invalid content hash");
  const bytes = new TextEncoder().encode(filename);
  const name = btoa(Array.from(bytes, b => String.fromCharCode(b)).join(""))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  if (!name || name.length > 850) throw new Error("שם קובץ ארוך מדי");
  return hash + "--" + name;
}
export function readInboxKey(key) {
  const m = KEY_RE.exec(key);
  if (!m) return null;
  try {
    const raw = atob(m[2].replace(/-/g, "+").replace(/_/g, "/"));
    const filename = new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(raw, c => c.charCodeAt(0)));
    return { hash: m[1], filename, key, path: INBOX_PREFIX + "/" + key };
  } catch { return null; }
}
export async function listInbox(bucket) {
  const result = [];
  for (let offset = 0; ; offset += 100) {
    const { data, error } = await bucket.list(INBOX_PREFIX, { limit: 100, offset, sortBy: { column: "name", order: "asc" } });
    if (error) throw error;
    for (const o of data || []) {
      const decoded = readInboxKey(o.name);
      if (o.id && decoded) result.push({ ...decoded, size: o.metadata?.size, createdAt: o.created_at });
    }
    if (!data || data.length < 100) break;
  }
  return result;
}
export async function stageFile(bucket, file, knownHashes) {
  const problem = fileProblem(file);
  if (problem) throw new Error(problem);
  const hash = await fileHash(file);
  if (knownHashes.has(hash)) return { status: "duplicate", hash };
  const key = inboxKey(hash, file.name);
  const path = INBOX_PREFIX + "/" + key;
  // Objects are immutable here; the original bytes are uploaded, never OCR images.
  const { error } = await bucket.upload(path, file, { upsert: false, contentType: file.type || "application/octet-stream" });
  if (error) {
    // A prior successful upload with a lost response, or a competing tab.
    const rows = await listInbox(bucket);
    if (rows.some(row => row.hash === hash)) {
      knownHashes.add(hash);
      return { status: "duplicate", hash };
    }
    throw error;
  }
  knownHashes.add(hash);
  return { status: "saved", hash, path };
}
