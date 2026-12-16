#!/usr/bin/env bash
# Builds the Windows installer from a release build: rust/target/release/orbyte.exe + the sherpa DLLs (copied there by
# the build) + the app icon. Uses NSIS 3 (makensis on PATH, or the copy Tauri's tooling keeps in %LOCALAPPDATA%\tauri).
# Usage: (cd rust && cargo build --release -p orbyte) && bash rust/installer/build.sh
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
rel="$here/target/release"
stage="$here/target/installer-stage"
version="$(grep -m1 '"version"' "$here/app/tauri.conf.json" | sed -E 's/.*"([0-9.]+)".*/\1/')"
makensis="$(command -v makensis || true)"
[ -n "$makensis" ] || makensis="$LOCALAPPDATA/tauri/NSIS/makensis.exe"
[ -x "$makensis" ] || { echo "NSIS not found"; exit 1; }
rm -rf "$stage" && mkdir -p "$stage"
for f in orbyte.exe sherpa-onnx-c-api.dll onnxruntime.dll onnxruntime_providers_shared.dll; do cp "$rel/$f" "$stage/"; done
cp "$here/app/icons/icon.ico" "$stage/"
out="$here/target/Orbyte-$version-setup.exe"
"$makensis" -V2 -DVERSION="$version" -DSRC="$(cygpath -w "$stage")" -DOUT="$(cygpath -w "$out")" "$(cygpath -w "$here/installer/orbyte.nsi")"
ls -la "$out"
