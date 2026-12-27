#!/bin/sh
# Zips the Chromium browser extension:
#   default:    dist/sdm-chromium.zip   (Chrome Web Store upload; strips manifest "key")
#   --unpacked: dist/sdm-extension.zip  (GitHub Release / Load Unpacked; keeps pinned "key")
set -eu
mode="store"
if [ "${1:-}" = "--unpacked" ]; then
  mode="unpacked"
fi
root=$(cd "$(dirname "$0")/.." && pwd)
ver=$(sed -n 's/^version = "\([^"]*\)"/\1/p' "$root/Cargo.toml" | head -n1)
ext="$root/sdm_extension"
out="$root/dist"
mkdir -p "$out"
if [ "$mode" = "unpacked" ]; then
  archive="$out/sdm-extension.zip"
else
  archive="$out/sdm-chromium.zip"
fi
python3 - "$ext" "$archive" "$ver" "$mode" << 'PY'
import json, os, sys, zipfile

ext_dir, archive_path, ver, mode = sys.argv[1:5]
src_manifest = os.path.join(ext_dir, "manifest.json" if mode == "unpacked" else "manifest.chromium.json")
with open(src_manifest, "r", encoding="utf-8") as f:
    manifest = json.load(f)
manifest["version"] = ver
if mode != "unpacked":
    # Chrome Web Store assigns/manages the store key and rejects uploads containing "key".
    manifest.pop("key", None)

files = [
    "common.js",
    "content.js",
    "hook.js",
    "background.js",
    "popup.html",
    "popup.js",
]
dirs = ["icons", "fonts"]

if os.path.exists(archive_path):
    os.remove(archive_path)

with zipfile.ZipFile(archive_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
    zf.writestr("manifest.json", json.dumps(manifest, indent=2) + "\n")
    for name in files:
        zf.write(os.path.join(ext_dir, name), name)
    for subdir in dirs:
        base = os.path.join(ext_dir, subdir)
        for root, _, names in os.walk(base):
            for name in sorted(names):
                if name == ".DS_Store":
                    continue
                full = os.path.join(root, name)
                rel = os.path.relpath(full, ext_dir).replace(os.sep, "/")
                zf.write(full, rel)
PY
echo "Wrote $archive"
