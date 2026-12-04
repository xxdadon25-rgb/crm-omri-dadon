// Upload a validated PostgreSQL 17 custom-format archive to an existing
// PRIVATE Vercel Blob store. Never log or publish database contents.
// Intended for GitHub Actions after pg_dump + pg_restore validation.
import { readFile, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { get, list, put } from '@vercel/blob';

const file = process.argv[2];
const token = process.env.BLOB_READ_WRITE_TOKEN;
const PREFIX = 'quickstock-backup/database/';
const STORE_LIMIT = 750 * 1024 * 1024; // fail closed below 1 GB plan storage
const MAX_DUMP = 32 * 1024 * 1024;
if (!file || !token) throw new Error('Archive path or private Blob token missing');
const meta = await stat(file);
if (!meta.isFile() || meta.size < 1024 || meta.size > MAX_DUMP)
  throw new Error('Archive size outside safety limits');
const content = await readFile(file);
const sha = createHash('sha256').update(content).digest('hex');
const pages = [];
let cursor;
do {
  const result = await list({limit:1000, ...(cursor ? {cursor} : {}), token});
  pages.push(...result.blobs);
  cursor = result.hasMore ? result.cursor : undefined;
  if (result.hasMore && !cursor) throw new Error('Blob pagination failed');
} while(cursor);
const used = pages.reduce((n,b)=>n+Number(b.size||0),0);
if (used + content.length > STORE_LIMIT) throw new Error('Backup store safety cap exceeded');
const stamp = new Date().toISOString().replace(/[:.]/g,'-');
const pathname = PREFIX + stamp + '-' + sha + '.dump';
const existing = pages.find(x=>x.pathname===pathname);
if (existing) throw new Error('Archive pathname already exists; refusing overwrite');
await put(pathname,content,{access:'private',addRandomSuffix:false,contentType:'application/octet-stream', token});
const restored=await get(pathname,{access:'private',useCache:false,token});
if (!restored?.stream) throw new Error('Private archive readback failed');
const bytes=Buffer.from(await new Response(restored.stream).arrayBuffer());
if (bytes.length !== content.length || createHash('sha256').update(bytes).digest('hex') !== sha)
  throw new Error('Private archive SHA256 readback mismatch');
console.log('PASS: private database backup uploaded and verified; bytes='+bytes.length+' sha256='+sha);
