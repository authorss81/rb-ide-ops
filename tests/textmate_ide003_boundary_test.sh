#!/usr/bin/env bash
# Focused ide-003 review boundary gate: render-budget-aware checked escape
# framing, max_token_count-bounded extend_list, and invalid-scalar fail-closed
# Unicode predicates. Runs as one bounded interpreter process.
set -euo pipefail
export PATH="/usr/bin:/bin"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$ROOT"

TRUSTED_RB="/usr/local/bin/rb"
TRUSTED_PYTHON3="/usr/bin/python3"
SHIPPED_PIN="$ROOT/textmate/runtime_pins.sha256"
MODULE="$ROOT/modules/textmate.rbl"
ADAPTER="$ROOT/textmate/host_adapter.sh"
TEST="$ROOT/tests/textmate_ide003_boundary_test.rbl"

fail_boundary() { echo "[FAIL] $*" >&2; exit 1; }

# Security gate: never resolve rb/python3 through PATH. Verify the pinned
# runtime identities before running the boundary DSL through the real runner.
[ -x /usr/bin/sha256sum ] || fail_boundary "required sha256sum is missing"
[ -x /usr/bin/stat ] || fail_boundary "required stat is missing"
[ -f "$SHIPPED_PIN" ] && [ ! -L "$SHIPPED_PIN" ] || fail_boundary "missing or symlinked deployed runtime identity pin file"
pin_mode="$(/usr/bin/stat -c '%a' -- "$SHIPPED_PIN")" || fail_boundary "cannot stat pin file"
pin_uid="$(/usr/bin/stat -c '%u' -- "$SHIPPED_PIN")" || fail_boundary "cannot stat pin file owner"
if [ "$pin_uid" != "0" ] && [ "$pin_uid" != "$(id -u)" ]; then
  fail_boundary "deployed runtime identity pin file is not owned by root or this user"
fi
if [ $((8#$pin_mode & 022)) -ne 0 ]; then
  fail_boundary "deployed runtime identity pin file is group/other writable"
fi
# shellcheck source=tests/lib/pin_strict.sh
. "$ROOT/tests/lib/pin_strict.sh"

parse_textmate_pin_file "$SHIPPED_PIN" fail_boundary
TRUSTED_RB_SHA256="${PIN_MAP[$TRUSTED_RB]:-}"
TRUSTED_PYTHON3_SHA256="${PIN_MAP[$TRUSTED_PYTHON3]:-}"
TRUSTED_MODULE_SHA256="${PIN_MAP[modules/textmate.rbl]:-}"
[ "$PIN_DEPLOYMENT_ONLY" -eq 1 ] || fail_boundary "deployed pin file is missing deployment-only policy marker"
[ ${#TRUSTED_RB_SHA256} -eq 64 ] || fail_boundary "deployed runtime identity pin does not pin trusted rb: $TRUSTED_RB"
[ ${#TRUSTED_PYTHON3_SHA256} -eq 64 ] || fail_boundary "deployed runtime identity pin does not pin trusted python3: $TRUSTED_PYTHON3"
[ ${#TRUSTED_MODULE_SHA256} -eq 64 ] || fail_boundary "deployed runtime identity pin does not pin module: modules/textmate.rbl"
case "$TRUSTED_RB_SHA256$TRUSTED_PYTHON3_SHA256$TRUSTED_MODULE_SHA256" in
  *[!0-9a-f]*) fail_boundary "deployed runtime/module pin digest is not lowercase hex" ;;
esac
[ -f "$TRUSTED_RB" ] && [ ! -L "$TRUSTED_RB" ] && [ -x "$TRUSTED_RB" ] || fail_boundary "pinned rb runtime unavailable or symlinked: $TRUSTED_RB"
rb_uid="$(/usr/bin/stat -c '%u' -- "$TRUSTED_RB")" || fail_boundary "cannot stat rb owner"
rb_mode="$(/usr/bin/stat -c '%a' -- "$TRUSTED_RB")" || fail_boundary "cannot stat rb mode"
if [ "$rb_uid" != "0" ] && [ "$rb_uid" != "$(id -u)" ]; then
  fail_boundary "rb runtime is not a trusted root/user-owned binary"
fi
if [ $((8#$rb_mode & 022)) -ne 0 ] || [ $((8#$rb_mode & 111)) -eq 0 ]; then
  fail_boundary "rb runtime has unsafe permissions or is not executable"
fi
actual_rb_digest="$(/usr/bin/sha256sum -- "$TRUSTED_RB")" || fail_boundary "cannot hash pinned rb runtime"
actual_rb_digest="${actual_rb_digest%% *}"
if [ "$actual_rb_digest" != "$TRUSTED_RB_SHA256" ]; then
  fail_boundary "pinned rb runtime digest mismatch"
fi
[ -f "$TRUSTED_PYTHON3" ] && [ -x "$TRUSTED_PYTHON3" ] || fail_boundary "pinned python3 runtime unavailable"
actual_py_digest="$(/usr/bin/sha256sum -- "$TRUSTED_PYTHON3")" || fail_boundary "cannot hash pinned python3 runtime"
actual_py_digest="${actual_py_digest%% *}"
if [ "$actual_py_digest" != "$TRUSTED_PYTHON3_SHA256" ]; then
  fail_boundary "pinned python3 runtime digest mismatch"
fi

[ -f "$MODULE" ] || fail_boundary "missing textmate module"
[ -f "$TEST" ] || fail_boundary "missing boundary test"

# The module identity is pinned externally in runtime_pins.sha256 (never an
# in-source digest in the adapter); verify the working tree module matches the
# immutable external pin so the adapter cannot reject a stale/tampered module.
module_sha="$(/usr/bin/sha256sum -- "$MODULE")" || fail_boundary "cannot hash module"
module_sha="${module_sha%% *}"
if [ "$module_sha" != "$TRUSTED_MODULE_SHA256" ]; then
  fail_boundary "module digest does not match external runtime pin"
fi

/usr/bin/timeout 300 "$TRUSTED_RB" test "$TEST"
echo "[PASS] textmate ide-003 boundary tests"
