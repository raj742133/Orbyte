#!/usr/bin/env bash
# Signs one file with signtool, from the ORBYTE_SIGN_* settings build.sh documents. Used by build.sh for orbyte.exe and
# the installer, and by NSIS (!uninstfinalize) for the uninstaller it writes while building.
set -euo pipefail
f="$1"
args=()
if [ -n "${ORBYTE_SIGN_THUMBPRINT:-}" ]; then
  args=(/sha1 "$ORBYTE_SIGN_THUMBPRINT")
elif [ -n "${ORBYTE_SIGN_PFX:-}" ]; then
  args=(/f "$(cygpath -w "$ORBYTE_SIGN_PFX")")
  [ -n "${ORBYTE_SIGN_PFX_PASSWORD:-}" ] && args+=(/p "$ORBYTE_SIGN_PFX_PASSWORD")
else
  echo "sign-one.sh: no ORBYTE_SIGN_THUMBPRINT or ORBYTE_SIGN_PFX" >&2; exit 1
fi
signtool="${ORBYTE_SIGNTOOL:-$(command -v signtool || true)}"
[ -n "$signtool" ] && [ -x "$signtool" ] || { echo "signtool not found (set ORBYTE_SIGNTOOL)" >&2; exit 1; }
MSYS_NO_PATHCONV=1 "$signtool" sign /fd sha256 /td sha256 /tr "${ORBYTE_SIGN_TIMESTAMP:-http://timestamp.digicert.com}" "${args[@]}" "$(cygpath -w "$f")"
