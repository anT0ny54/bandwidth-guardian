#!/usr/bin/env bash
# Bandwidth Guardian — reproducible extension build

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUTDIR="$ROOT_DIR/dist"
GITHUB_OUTPUT_FILE=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --out)
      [[ $# -ge 2 ]] || { echo "ERROR: --out requires a directory" >&2; exit 2; }
      OUTDIR="$2"
      shift 2
      ;;
    --github-output)
      [[ $# -ge 2 ]] || { echo "ERROR: --github-output requires a file" >&2; exit 2; }
      GITHUB_OUTPUT_FILE="$2"
      shift 2
      ;;
    *)
      echo "Usage: bash build.sh [--out DIR] [--github-output FILE]" >&2
      exit 2
      ;;
  esac
done

OUTDIR="$(mkdir -p "$OUTDIR" && cd "$OUTDIR" && pwd)"

# Read and validate the manifest version exactly once. The package filename,
# embedded manifest and optional GitHub Actions output all use this value.
VERSION="$(python3 - "$ROOT_DIR/manifest.json" <<'PY'
import json, re, sys

with open(sys.argv[1], encoding='utf-8') as f:
    manifest = json.load(f)
version = manifest.get('version')
if not isinstance(version, str) or not re.fullmatch(
    r"(?:0|[1-9][0-9]{0,4})\.(?:0|[1-9][0-9]{0,4})\.(?:0|[1-9][0-9]{0,4})", version
):
    raise SystemExit(f"ERROR: invalid extension version: {version!r}")
parts = [int(part) for part in version.split('.')]
if any(part > 65535 for part in parts) or not any(parts):
    raise SystemExit(f"ERROR: invalid Chrome extension version: {version!r}")
print(version)
PY
)"

# Fast preflight: validate every shipped JavaScript file before packaging.
# This catches syntax regressions early and requires only the Node runtime.
# Classic scripts (service worker, prehook, content, shared defaults) must be
# checked AS classic scripts: copying them to .mjs checks them as ES modules,
# which rejects classic-script-only constructs they are allowed to use and
# gives false confidence for files that ship as classic scripts.
CHECK_TMP="$(mktemp -d)"
for js in service-worker.js prehook.js content.js popup.js options.js defaults.js; do
  case "$js" in
    popup.js|options.js) ext="mjs" ;;  # ES module syntax
    *)                   ext="js"  ;;  # classic script
  esac
  cp "$ROOT_DIR/$js" "$CHECK_TMP/${js%.js}.$ext"
  node --check "$CHECK_TMP/${js%.js}.$ext" >/dev/null || {
    echo "ERROR: JavaScript syntax check failed: $js" >&2
    rm -rf "$CHECK_TMP"
    exit 1
  }
done
rm -rf "$CHECK_TMP"

# The manifest is the single source of truth; do not pin a release version.
ZIPFILE="$OUTDIR/bandwidth-guardian-$VERSION.zip"
SOURCE_DATE_EPOCH=1709856000

INCLUDE=(
  manifest.json
  defaults.js
  service-worker.js
  prehook.js
  content.js
  popup.html
  popup.js
  options.html
  options.js
  _locales
  icons
  LICENSE
)

STAGING="$(mktemp -d)"
trap 'rm -rf "$STAGING"' EXIT

for item in "${INCLUDE[@]}"; do
  if [[ ! -e "$ROOT_DIR/$item" ]]; then
    echo "ERROR: required build file is missing: $item" >&2
    exit 1
  fi
  cp -R "$ROOT_DIR/$item" "$STAGING/"
done

python3 - "$STAGING/manifest.json" "$VERSION" "${INCLUDE[@]}" <<'PY'
import json, os, sys
manifest_path, expected_version = sys.argv[1:3]
with open(manifest_path, encoding='utf-8') as f:
    manifest = json.load(f)
assert manifest.get('manifest_version') == 3, 'Manifest V3 required'
if manifest.get('version') != expected_version:
    raise SystemExit('Manifest version changed while the package was being built')
root = os.path.dirname(manifest_path)
for item in sys.argv[3:]:
    if not os.path.exists(os.path.join(root, item)):
        raise SystemExit(f'Missing staged item: {item}')

# Every file the manifest references must be in the package.
refs = set()
def collect(v):
    if isinstance(v, str):
        if v.endswith(('.js', '.html', '.png', '.json')):
            refs.add(v)
    elif isinstance(v, dict):
        for x in v.values(): collect(x)
    elif isinstance(v, list):
        for x in v: collect(x)
collect({k: v for k, v in manifest.items() if k != 'browser_specific_settings'})
for ref in sorted(refs):
    if not os.path.exists(os.path.join(root, ref)):
        raise SystemExit(f'Manifest references missing file: {ref}')
PY

find "$STAGING" -type d -exec chmod 755 {} +
find "$STAGING" -type f -exec chmod 644 {} +
# Fix every staged entry's mtime to the source epoch. Python is already required
# above, and `touch -d @EPOCH` is GNU-only: BSD/macOS touch rejects it, so the
# build could not run there. One Python pass also replaces a find per entry.
python3 - "$STAGING" "$SOURCE_DATE_EPOCH" <<'PY'
import os, sys
root, epoch = sys.argv[1], int(sys.argv[2])
os.utime(root, (epoch, epoch))
for dirpath, dirnames, filenames in os.walk(root):
    for name in dirnames + filenames:
        os.utime(os.path.join(dirpath, name), (epoch, epoch))
PY
rm -f "$ZIPFILE"
(
  cd "$STAGING"
  find . -type f -print | sed 's#^\.\/##' | LC_ALL=C sort | TZ=UTC zip -X -q "$ZIPFILE" -@
)

unzip -tq "$ZIPFILE" >/dev/null
ZIP_ENTRIES="$(unzip -Z1 "$ZIPFILE")"
grep -Fxq 'manifest.json' <<< "$ZIP_ENTRIES"
grep -Fxq 'popup.html' <<< "$ZIP_ENTRIES"
grep -Fxq 'options.html' <<< "$ZIP_ENTRIES"
# NOTE: a bare `! cmd` is exempt from `set -e`, so use an explicit if.
if grep -q '^bandwidth-guardian-main/' <<< "$ZIP_ENTRIES"; then
  echo "ERROR: zip contains a top-level project folder" >&2
  exit 1
fi

# The release workflow consumes this output instead of parsing manifest.json
# independently. Emit it only after the ZIP and its manifest have been verified.
if [[ -n "$GITHUB_OUTPUT_FILE" ]]; then
  printf 'version=%s\n' "$VERSION" >> "$GITHUB_OUTPUT_FILE"
fi

echo "Built: $ZIPFILE"
echo "Version: $VERSION"
# Hash with Python: sha256sum is not installed by default on macOS/BSD.
SHA256="$(python3 -c 'import hashlib, sys; print(hashlib.sha256(open(sys.argv[1], "rb").read()).hexdigest())' "$ZIPFILE")"
echo "SHA256: $SHA256"
