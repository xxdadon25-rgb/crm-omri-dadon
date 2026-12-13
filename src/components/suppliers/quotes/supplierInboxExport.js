// Read-only export of private inbox originals. Uses the existing authenticated
// Storage client and verifies each original against its content-addressed key.
import { zipSync } from "fflate";
import { fileHash, readInboxKey } from "./bulkSupplierInbox.js";

export const MAX_EXPORT_BYTES = 80 * 1024 * 1024;
export const MAX_EXPORT_FILES = 100;
export const EXPORT_HASH_PREFIX = "#supplier-export=";

export function exportPrefixes(value) {
  const parts = String(value || "").trim().toLowerCase().split(/[\s,;]+/).filter(Boolean);
  if (parts.length > MAX_EXPORT_FILES || parts.some(p => !/^[a-f0-9]{8,64}$/.test(p))) {
    throw new Error("יש להזין מזהי קובץ תקינים (8–64 תווים הקסדצימליים)");
  }
  return [...new Set(parts)];
}

export function selectExportRows(rows, value) {
  const prefixes = exportPrefixes(value);
  const selected = new Map();
  for (const prefix of prefixes) {
    const matches = rows.filter(row => row.hash.startsWith(prefix));
    if (matches.length !== 1) throw new Error("מזהה חסר או לא חד־משמעי: " + prefix);
    selected.set(matches[0].path, matches[0]);
  }
  return [...selected.values()];
}

export function validateExportRows(rows) {
  if (!rows.length) throw new Error("לא נבחרו קבצים להורדה");
  if (rows.length > MAX_EXPORT_FILES) throw new Error("אפשר להוריד עד 100 קבצים יחד; צמצם את הבחירה");
  let size = 0;
  const paths = new Set();
  for (const row of rows) {
    const key = readInboxKey(row.key);
    if (!key || key.hash !== row.hash || key.path !== row.path || key.filename !== row.filename || paths.has(row.path)) {
      throw new Error("בחירת קבצים לא תקינה");
    }
    paths.add(row.path);
    size += Number(row.size) || 0;
  }
  if (size > MAX_EXPORT_BYTES) throw new Error("הבחירה גדולה מ־80MB; צמצם את הבחירה");
}

function safeName(name) {
  return String(name).replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, "_").replace(/^\.+/, "_").trim() || "document";
}

export async function buildInboxZip(bucket, rows, onProgress = () => {}) {
  validateExportRows(rows);
  const files = Object.create(null);
  const names = new Set();
  let bytes = 0;
  onProgress({ done: 0, total: rows.length });
  for (const row of rows) {
    const { data, error } = await bucket.download(row.path);
    if (error || !data) throw new Error("לא ניתן להוריד: " + row.filename);
    bytes += data.size;
    if (bytes > MAX_EXPORT_BYTES) throw new Error("הבחירה גדולה מ־80MB; צמצם את הבחירה");
    if (await fileHash(data) !== row.hash) throw new Error("שלמות הקובץ לא אומתה: " + row.filename);
    const original = safeName(row.filename);
    let name = original;
    let n = 0;
    while (names.has(name.toLowerCase())) name = row.hash.slice(0, 12) + "-" + (++n) + "-" + original;
    names.add(name.toLowerCase());
    files[name] = new Uint8Array(await data.arrayBuffer());
    onProgress({ done: names.size, total: rows.length });
  }
  // Original images and PDFs are already compressed. Store without recompression
  // to minimize CPU time and preserve bytes on mobile.
  return zipSync(files, { level: 0 });
}
