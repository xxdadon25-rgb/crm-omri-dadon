#!/usr/bin/env python3
"""Read-only export of Supabase Storage objects to a local ZIP plus integrity manifest.

Required env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY.
No data is written back to Supabase. ZIP is SENSITIVE; encrypt and store privately.
"""
import hashlib
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from datetime import datetime, timezone
from pathlib import Path

BUCKETS = (
    "delivery-documents",
    "expense-attachments",
    "payment-attachments",
    "payment-receipts",
    "product-images",
    "supplier-quotes",
)
URL = os.environ.get("SUPABASE_URL", "").rstrip("/")
KEY = os.environ.get("SUPABASE_SERVICE_ROLE_KEY", "")
OUTPUT = Path(sys.argv[1]) if len(sys.argv) > 1 else Path("quickstock-storage-backup.zip")
if not URL.startswith("https://") or not KEY:
    sys.exit("Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in the local environment.")

HEADERS = {"apikey": KEY, "Authorization": "Bearer " + KEY}

def request(path, payload=None):
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = dict(HEADERS)
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(URL + path, data=data, headers=headers, method="POST" if data is not None else "GET")
    return urllib.request.urlopen(req, timeout=90)

def list_files(bucket, prefix=""):
    offset = 0
    while True:
        path = "/storage/v1/object/list/" + urllib.parse.quote(bucket, safe="")
        payload = {"prefix": prefix, "limit": 100, "offset": offset, "sortBy": {"column": "name", "order": "asc"}}
        with request(path, payload) as resp:
            entries = json.load(resp)
        if not isinstance(entries, list):
            raise RuntimeError("Unexpected Storage listing response")
        for entry in entries:
            name = entry.get("name", "")
            if not name or name in (".", ".."):
                continue
            full = prefix + name
            if entry.get("id") is None:
                yield from list_files(bucket, full.rstrip("/") + "/")
            else:
                yield full
        if len(entries) < 100:
            return
        offset += len(entries)

def export():
    OUTPUT.parent.mkdir(parents=True, exist_ok=True)
    if OUTPUT.exists():
        sys.exit("Refusing to overwrite an existing backup")
    partial = OUTPUT.with_name(OUTPUT.name + ".partial")
    if partial.exists():
        sys.exit("A partial export already exists; inspect it first")
    manifest = {"created_at_utc": datetime.now(timezone.utc).isoformat(), "source_project_url": URL, "files": []}
    try:
        with zipfile.ZipFile(partial, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6, allowZip64=True) as z:
            for bucket in BUCKETS:
                for name in list_files(bucket):
                    encoded = urllib.parse.quote(bucket + "/" + name, safe="/")
                    location = "storage/" + bucket + "/" + name
                    if location.startswith("/") or ".." in Path(location).parts:
                        raise ValueError("Unsafe object path")
                    digest = hashlib.sha256()
                    length = 0
                    with request("/storage/v1/object/authenticated/" + encoded) as source:
                        with z.open(location, "w", force_zip64=True) as dest:
                            while True:
                                chunk = source.read(1024 * 1024)
                                if not chunk:
                                    break
                                digest.update(chunk)
                                length += len(chunk)
                                dest.write(chunk)
                    manifest["files"].append({"bucket": bucket, "path": name, "sha256": digest.hexdigest(), "bytes": length})
            z.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2))
        partial.rename(OUTPUT)
    except BaseException:
        if partial.exists():
            partial.unlink()
        raise
    print(json.dumps({"file_count": len(manifest["files"]), "bytes": sum(x["bytes"] for x in manifest["files"]), "archive": str(OUTPUT)}, ensure_ascii=False))

if __name__ == "__main__":
    export()
