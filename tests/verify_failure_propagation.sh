#!/usr/bin/env bash
# Verifies that the Redblue test runner does not print success or exit 0 on
# failed expectations: a passing control must exit 0 and a deliberately failing
# assertion must exit non-zero. This keeps `print "... tests passed"` from
# masking a broken or silent runner.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

# Never resolve rb through PATH: a PATH wrapper could fake the negative
# assertion result. Verify the pinned absolute runtime against the shipped pin
# with the strict fail-closed parser (duplicates/malformed entries rejected).
TRUSTED_RB="/usr/local/bin/rb"
SHIPPED_PIN="$ROOT/textmate/runtime_pins.sha256"
# shellcheck source=tests/lib/pin_strict.sh
. "$ROOT/tests/lib/pin_strict.sh"

fail_propagation() { echo "[FAIL] $*" >&2; exit 1; }

parse_textmate_pin_file "$SHIPPED_PIN" fail_propagation
TRUSTED_RB_SHA256="${PIN_MAP[$TRUSTED_RB]:-}"
if [ ${#TRUSTED_RB_SHA256} -ne 64 ] || [ ! -x "$TRUSTED_RB" ] || [ -L "$TRUSTED_RB" ]; then
  fail_propagation "pinned rb runtime unavailable; assertion-failure propagation test is required"
fi
case "$TRUSTED_RB_SHA256" in
  *[!0-9a-f]*) fail_propagation "pinned rb digest is not lowercase hex" ;;
esac
actual_rb_digest="$(/usr/bin/sha256sum -- "$TRUSTED_RB")" || fail_propagation "cannot hash pinned rb runtime"
actual_rb_digest="${actual_rb_digest%% *}"
if [ "$actual_rb_digest" != "$TRUSTED_RB_SHA256" ]; then
  fail_propagation "pinned rb runtime digest mismatch"
fi

cd "$ROOT"

if ! "$TRUSTED_RB" test "$ROOT/fixtures/positive/textmate_positive_fixture.rbl" >/dev/null 2>&1; then
  echo "[FAIL] positive control failed unexpectedly" >&2
  exit 1
fi

if "$TRUSTED_RB" test "$ROOT/fixtures/negative/textmate_negative_fixture.rbl" >/dev/null 2>&1; then
  echo "[FAIL] runner reported success on a deliberate assertion failure" >&2
  exit 1
fi

echo "[PASS] runner propagates assertion failures with a non-zero exit"
