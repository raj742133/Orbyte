#!/usr/bin/env bash
# Builds rust/target/sherpa: the sherpa-onnx 2.0.1 DLLs the Electron app already installs (node_modules/
# sherpa-onnx-win-x64) plus MSVC import libraries made from their exports, so `--features sherpa` links without
# downloading prebuilt binaries. The crate is pinned to the same version (=2.0.1) as these DLLs.
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
src="$here/../node_modules/sherpa-onnx-win-x64"
out="$here/target/sherpa"
[ -f "$src/sherpa-onnx-c-api.dll" ] || { echo "missing $src (run npm install first)"; exit 1; }
grep -q '"version": "2.0.1"' "$src/package.json" || { echo "expected sherpa-onnx-win-x64 2.0.1"; exit 1; }
vswhere="/c/Program Files (x86)/Microsoft Visual Studio/Installer/vswhere.exe"
bin="$(dirname "$("$vswhere" -latest -products '*' -find 'VC/Tools/MSVC/*/bin/Hostx64/x64/lib.exe' | head -1 | tr '\\' '/')")"
mkdir -p "$out"
for name in sherpa-onnx-c-api onnxruntime; do
  cp "$src/$name.dll" "$out/"
  { echo "LIBRARY $name"; echo "EXPORTS";
    "$bin/dumpbin.exe" -nologo -exports "$(cygpath -w "$src/$name.dll")" | tr -d '\r' | awk '/ordinal +hint +RVA +name/{f=1; next} f && NF>=4 && $1 ~ /^[0-9]+$/ {print "    " $4} f && /Summary/{exit}'; } > "$out/$name.def"
  "$bin/lib.exe" -nologo -machine:x64 -def:"$(cygpath -w "$out/$name.def")" -out:"$(cygpath -w "$out/$name.lib")" >/dev/null
done
cp "$src/onnxruntime_providers_shared.dll" "$out/"
ls "$out"
