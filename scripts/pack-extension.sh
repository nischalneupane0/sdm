#!/bin/sh
# Zips the browser extension for stores / signing:
#   dist/sdm-chromium.zip   (Chrome Web Store, or "Load unpacked" after unzipping)
#   dist/sdm-firefox.zip    (upload to addons.mozilla.org as "unlisted" to get a signed .xpi)
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
ver=$(sed -n 's/^version = "\([^"]*\)"/\1/p' "$root/Cargo.toml" | head -n1)
ext="$root/extension"
out="$root/dist"
mkdir -p "$out"
for b in chromium firefox; do
  stage=$(mktemp -d)
  cp "$ext/common.js" "$ext/content.js" "$ext/background.js" "$ext/popup.html" "$ext/popup.js" "$stage/"
  cp -r "$ext/icons" "$stage/icons"
  python3 - "$ext/manifest.$b.json" "$stage/manifest.json" "$ver" "$b" << 'PY'
import json, sys
src, dst, ver, browser = sys.argv[1:5]
with open(src, "r", encoding="utf-8") as f:
    manifest = json.load(f)
manifest["version"] = ver
if browser == "chromium":
    # Chrome Web Store assigns/manages the store key and rejects uploads containing "key".
    manifest.pop("key", None)
with open(dst, "w", encoding="utf-8") as f:
    json.dump(manifest, f, indent=2)
    f.write("\n")
PY
  rm -f "$out/sdm-$b.zip"
  ( cd "$stage" && zip -qr "$out/sdm-$b.zip" . -x "*/.DS_Store" )
  rm -rf "$stage"
done
echo "Wrote $out/sdm-chromium.zip and $out/sdm-firefox.zip"
echo "Firefox signing: npx web-ext sign --channel=unlisted --source-dir <unzipped firefox folder> --api-key <AMO key> --api-secret <AMO secret>"
