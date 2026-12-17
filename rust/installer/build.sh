#!/usr/bin/env bash
# Builds the Windows installer from a release build: rust/target/release/orbyte.exe + the sherpa DLLs (copied there by
# the build) + the app icon. Uses NSIS 3 (makensis on PATH, or the copy Tauri's tooling keeps in %LOCALAPPDATA%\tauri).
# Usage: (cd rust && cargo build --release -p orbyte) && bash rust/installer/build.sh
#
# Code signing (optional): set ORBYTE_SIGN_THUMBPRINT to the SHA-1 thumbprint of a code-signing certificate in your
# Windows certificate store (or ORBYTE_SIGN_PFX to a .pfx file, with its password in ORBYTE_SIGN_PFX_PASSWORD). Then
# orbyte.exe, the uninstaller and the installer are signed with signtool (from the Windows SDK, on PATH or in
# ORBYTE_SIGNTOOL) and timestamped (ORBYTE_SIGN_TIMESTAMP, default DigiCert's RFC 3161 server). Unset = unsigned, as before.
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

signing=""
[ -n "${ORBYTE_SIGN_THUMBPRINT:-}${ORBYTE_SIGN_PFX:-}" ] && signing=1
nsis_sign=()
if [ -n "$signing" ]; then
  bash "$here/installer/sign-one.sh" "$stage/orbyte.exe"
  # NSIS writes the uninstaller while it builds; !uninstfinalize has it signed before it is packed into the installer.
  export ORBYTE_SIGN_ONE="$(cygpath -w "$here/installer/sign-one.sh")"
  nsis_sign=(-DSIGN_UNINSTALLER)
fi

"$makensis" -V2 ${nsis_sign[@]+"${nsis_sign[@]}"} -DVERSION="$version" -DSRC="$(cygpath -w "$stage")" -DOUT="$(cygpath -w "$out")" "$(cygpath -w "$here/installer/orbyte.nsi")"
if [ -n "$signing" ]; then
  bash "$here/installer/sign-one.sh" "$out"
  MSYS_NO_PATHCONV=1 "${ORBYTE_SIGNTOOL:-signtool}" verify /pa "$(cygpath -w "$out")"
fi
ls -la "$out"
