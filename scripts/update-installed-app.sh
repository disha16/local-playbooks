#!/usr/bin/env bash
# Puts this folder's app code into an already installed Mac app, without a full rebuild.
# The app is sealed again afterwards. macOS only lets the recorder share the app's Screen Recording
# permission when that seal is valid. Resealing means the permission must be allowed once more.
# usage: scripts/update-installed-app.sh "<path to Local Playbooks.app>" <empty work folder>
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"; app="$1"; work="$2"
resources="$app/Contents/Resources"
asar() { npx --yes @electron/asar "$@"; }
mkdir -p "$work"
asar extract "$resources/app.asar" "$work/code"
rm -rf "$work/code/desktop" "$work/code/src"
cp -R "$root/desktop" "$root/src" "$root/package.json" "$root/THIRD_PARTY_NOTICES.md" "$work/code/"
asar pack "$work/code" "$work/app.asar" --unpack-dir "node_modules/{node-llama-cpp,@node-llama-cpp,onnxruntime-node,sharp,@img,@reflink/reflink-darwin-arm64}{,/**}"
# A wrong unpack rule packs native libraries where they cannot be loaded. Stop before touching the app.
if ! asar list -i "$work/app.asar" | grep -q "^unpack.*onnxruntime_binding.node" || asar list -i "$work/app.asar" | grep -qE "^pack .*\.(node|dylib)$"; then
  echo "Native libraries were not left unpacked; nothing was changed." >&2; exit 1
fi
cp "$root/engine-bin/darwin-arm64/playbooks-recorder" "$resources/engine-bin/playbooks-recorder"
cp "$work/app.asar" "$resources/app.asar.new"
mv "$resources/app.asar.new" "$resources/app.asar"
rm -rf "$work/code" "$work/app.asar" "$work/app.asar.unpacked"
codesign --force --sign - "$resources/engine-bin/playbooks-recorder"
codesign --force --sign - "$app"
codesign --verify --deep --strict "$app"
echo "Updated and sealed $app"
