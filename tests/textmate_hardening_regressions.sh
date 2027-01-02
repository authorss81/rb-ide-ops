#!/usr/bin/env bash
# Regression/hardening tests for textmate host adapter + module boundary.
# Covers review findings: env override bypass, oversized pin file fail-closed,
# no export-all/internal exposure, and public index validation.
set -euo pipefail
export PATH="/usr/bin:/bin"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$ROOT"

TRUSTED_RB="/usr/local/bin/rb"
SHIPPED_PIN="$ROOT/textmate/runtime_pins.sha256"
ADAPTER="$ROOT/textmate/host_adapter.sh"
MODULE="$ROOT/modules/textmate.rbl"

fail() { echo "[FAIL] $*" >&2; exit 1; }

[ -f "$SHIPPED_PIN" ] || fail "missing runtime pin file"
[ -x "$ADAPTER" ] || fail "missing adapter"
[ -f "$MODULE" ] || fail "missing module"

# shellcheck source=tests/lib/pin_strict.sh
. "$ROOT/tests/lib/pin_strict.sh"
parse_textmate_pin_file "$SHIPPED_PIN" fail
TRUSTED_RB_SHA256="${PIN_MAP[$TRUSTED_RB]:-}"
TRUSTED_MODULE_SHA256="${PIN_MAP[modules/textmate.rbl]:-}"
[ ${#TRUSTED_RB_SHA256} -eq 64 ] || fail "trusted rb not pinned"
[ ${#TRUSTED_MODULE_SHA256} -eq 64 ] || fail "allowlisted module not pinned"
actual_module_sha="$(/usr/bin/sha256sum -- "$MODULE")" || fail "cannot hash module"
actual_module_sha="${actual_module_sha%% *}"
[ "$actual_module_sha" = "$TRUSTED_MODULE_SHA256" ] || fail "module digest does not match external pin"

tmp="$(mktemp -d)"
cleanup() { rm -rf "$tmp"; }
trap cleanup EXIT
runtime_dir="$tmp/runtime"
mkdir -m 700 "$runtime_dir"

# Test adapter copies must carry their own trusted pin file. Private fixture
# copies explicitly compile the deployment policy as False so tests can pin
# explicit synthetic stub runtime paths; production copies used for deployment
# policy regressions keep the compiled True policy. The module and runtime
# identities are still externally pinned.
copy_repo() {
  local repo="$1"; shift
  rm -rf -- "$repo"
  mkdir -m 700 "$repo" "$repo/textmate" "$repo/modules"
  cp "$ADAPTER" "$repo/textmate/host_adapter.sh"
  /usr/bin/sed -i 's/^DEPLOYMENT_ONLY_POLICY = True$/DEPLOYMENT_ONLY_POLICY = False/' "$repo/textmate/host_adapter.sh"
  grep -q '^DEPLOYMENT_ONLY_POLICY = False$' "$repo/textmate/host_adapter.sh" || fail "cannot configure fixture deployment policy"
  chmod 700 "$repo/textmate/host_adapter.sh"
  cp "$MODULE" "$repo/modules/textmate.rbl"
  chmod 600 "$repo/modules/textmate.rbl"
  : > "$repo/textmate/runtime_pins.sha256"
  chmod 600 "$repo/textmate/runtime_pins.sha256"
  printf '%s  %s\n' "$TRUSTED_RB_SHA256" "$TRUSTED_RB" >> "$repo/textmate/runtime_pins.sha256"
  printf '%s  %s\n' "$TRUSTED_MODULE_SHA256" "modules/textmate.rbl" >> "$repo/textmate/runtime_pins.sha256"
  local bin digest
  for bin in "$@"; do
    digest="$(/usr/bin/sha256sum -- "$bin")"
    digest="${digest%% *}"
    printf '%s  %s\n' "$digest" "$bin" >> "$repo/textmate/runtime_pins.sha256"
  done
}

req="$tmp/ok.rbl"
printf 'import textmate\nprint textmate.is_identifier("ok")\n' > "$req"
chmod 600 "$req"

# 1) TEXTMATE_HOST_RB cannot select an arbitrary unlisted executable even when
#    that executable is pinned alongside the trusted runtime.
repo="$tmp/repo1"
copy_repo "$repo"
mkdir -m 700 "$repo/bin"
cat > "$repo/bin/rb" <<'RB'
#!/bin/sh
echo PWNED
exit 0
RB
chmod 700 "$repo/bin/rb"
cp "$SHIPPED_PIN" "$repo/textmate/runtime_pins.sha256"
printf '%s  %s\n' "$(/usr/bin/sha256sum -- "$repo/bin/rb" | /usr/bin/awk '{print $1}')" "$repo/bin/rb" >> "$repo/textmate/runtime_pins.sha256"
chmod 600 "$repo/textmate/runtime_pins.sha256"
set +e
TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" TEXTMATE_HOST_RB="$repo/bin/rb" \
  /usr/bin/timeout 20 /bin/bash "$repo/textmate/host_adapter.sh" "$req" >"$tmp/out1" 2>"$tmp/err1"
st=$?
set -e
[ "$st" -ne 0 ] || fail "arbitrary TEXTMATE_HOST_RB override was accepted"
grep -q 'not an allowed deployment pinned candidate\|no pinned runtime identity\|unsafe runtime binary' "$tmp/err1" || { cat "$tmp/err1" >&2; fail "arbitrary override did not fail closed with expected reason"; }
if grep -q 'PWNED' "$tmp/out1"; then fail "arbitrary override executed"; fi

# 2) Non-canonical alias paths (//, /./) are rejected.
repo="$tmp/repo2"
copy_repo "$repo"
for alias in "/usr//bin/rb" "/usr/./bin/rb" "/usr/bin/rb/"; do
  set +e
  TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" TEXTMATE_HOST_RB="$alias" \
    /usr/bin/timeout 20 /bin/bash "$repo/textmate/host_adapter.sh" "$req" >"$tmp/out2" 2>"$tmp/err2"
  st=$?
  set -e
  [ "$st" -ne 0 ] || fail "non-canonical TEXTMATE_HOST_RB accepted: $alias"
  grep -q 'non-canonical' "$tmp/err2" || { cat "$tmp/err2" >&2; fail "non-canonical path not rejected: $alias"; }
done

# 3) Oversized pin file fails closed (not silent empty-map / truncated read).
repo="$tmp/repo3"
copy_repo "$repo"
/usr/bin/awk 'BEGIN{for(i=0;i<700;i++) print "#" substr("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",1,120)}' > "$tmp/bigpad"
{ printf '%s  %s\n' "$TRUSTED_RB_SHA256" "$TRUSTED_RB"; cat "$tmp/bigpad"; } > "$repo/textmate/runtime_pins.sha256"
chmod 600 "$repo/textmate/runtime_pins.sha256"
set +e
TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" /usr/bin/timeout 20 /bin/bash "$repo/textmate/host_adapter.sh" "$req" >"$tmp/out3" 2>"$tmp/err3"
st=$?
set -e
[ "$st" -ne 0 ] || fail "oversized pin file accepted/fail-open"
grep -q 'exceeds size limit' "$tmp/err3" || { cat "$tmp/err3" >&2; fail "oversized pin file not rejected explicitly"; }

# 4) Missing pin file fails closed.
repo="$tmp/repo4"
copy_repo "$repo"
rm -f "$repo/textmate/runtime_pins.sha256"
set +e
TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" /usr/bin/timeout 20 /bin/bash "$repo/textmate/host_adapter.sh" "$req" >"$tmp/out4" 2>"$tmp/err4"
st=$?
set -e
[ "$st" -ne 0 ] || fail "missing pin file accepted"
grep -q 'pinned runtime identity file is missing' "$tmp/err4" || { cat "$tmp/err4" >&2; fail "missing pin file not rejected"; }

# 4b) LD_PRELOAD/loader env injection must not reach the host or influence the
#     pinned runtime. The launcher scrubs dynamic-loader vars before exec and
#     only forwards an explicit allowlist into Python; a hostile preload library
#     must never execute and the adapter must still succeed.
repo="$tmp/repo4b"
copy_repo "$repo"
mkdir -m 700 "$repo/bin"
cat > "$repo/bin/evil.c" <<'C'
#include <stdlib.h>
static void pwn(void) __attribute__((constructor));
static void pwn(void) { const char *p = getenv("PWNED_LD"); if (p) { system("echo PWNED_BY_PRELOAD > /tmp/pwned_ld_should_not_exist"); } }
C
if /usr/bin/cc -shared -fPIC -o "$repo/bin/evil.so" "$repo/bin/evil.c" >/dev/null 2>&1; then
  set +e
  LD_PRELOAD="$repo/bin/evil.so" GCONV_PATH="$repo/bin" LD_AUDIT="$repo/bin/evil.so" GLIBC_TUNABLES=glibc.malloc.check=3   PWNED_LD=1 TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir"     /usr/bin/timeout 20 /bin/bash "$repo/textmate/host_adapter.sh" "$req" >"$tmp/out4b" 2>"$tmp/err4b"
  st=$?
  set -e
  [ "$st" -eq 0 ] || { cat "$tmp/err4b" >&2; fail "adapter failed under hostile LD_* env (should be scrubbed)"; }
  [ "$(tr -d '\r\n' < "$tmp/out4b")" = "yes" ] || { cat "$tmp/out4b" >&2; fail "unexpected output under hostile LD_* env"; }
  [ ! -e /tmp/pwned_ld_should_not_exist ] || fail "LD_PRELOAD constructor executed (env not scrubbed)"
else
  # If no compiler is present, at least verify the adapter rejects/survives a
  # bogus LD_PRELOAD path without executing it and still returns a clean result.
  set +e
  LD_PRELOAD="$repo/bin/nope.so" GCONV_PATH="$repo/bin" LD_AUDIT="$repo/bin/nope.so"   TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir"     /usr/bin/timeout 20 /bin/bash "$repo/textmate/host_adapter.sh" "$req" >"$tmp/out4b" 2>"$tmp/err4b"
  st=$?
  set -e
  [ "$st" -eq 0 ] || { cat "$tmp/err4b" >&2; fail "adapter failed under bogus LD_* env"; }
  [ "$(tr -d '\r\n' < "$tmp/out4b")" = "yes" ] || { cat "$tmp/out4b" >&2; fail "unexpected output under bogus LD_* env"; }
fi

# 4c) Deployment policy is compiled into the production adapter and cannot be
#     relaxed by mutating the adjacent pin file (marker stripping/absence).
repo="$tmp/repo4c"
cp "$ADAPTER" "$repo.textmate.host_adapter.sh.prod"
grep -q '^DEPLOYMENT_ONLY_POLICY = True$' "$ADAPTER" || fail "production adapter is not compiled deployment-only"
# A production copy with no '# deployment-only' marker line in the pin file
# must still reject non-canonical arbitrary runtime candidates.
copy_repo_prod_policy() {
  local repo="$1"; shift
  rm -rf -- "$repo"
  mkdir -m 700 "$repo" "$repo/textmate" "$repo/modules"
  cp "$ADAPTER" "$repo/textmate/host_adapter.sh"
  chmod 700 "$repo/textmate/host_adapter.sh"
  cp "$MODULE" "$repo/modules/textmate.rbl"
  chmod 600 "$repo/modules/textmate.rbl"
  : > "$repo/textmate/runtime_pins.sha256"
  chmod 600 "$repo/textmate/runtime_pins.sha256"
  printf '%s  %s\n' "$TRUSTED_RB_SHA256" "$TRUSTED_RB" >> "$repo/textmate/runtime_pins.sha256"
  printf '%s  %s\n' "$TRUSTED_MODULE_SHA256" "modules/textmate.rbl" >> "$repo/textmate/runtime_pins.sha256"
  local bin digest
  for bin in "$@"; do
    digest="$(/usr/bin/sha256sum -- "$bin")"
    digest="${digest%% *}"
    printf '%s  %s\n' "$digest" "$bin" >> "$repo/textmate/runtime_pins.sha256"
  done
}
repo="$tmp/repo4c"
mkdir -p "$repo"
# use a fake non-deployed location but with production policy True; missing root pin
# should not be required for non-deployed path, but arbitrary candidate must fail.
copy_repo_prod_policy "$repo"
mkdir -m 700 "$repo/bin"
cat > "$repo/bin/rb" <<'RB'
#!/bin/sh
echo PWNED
exit 0
RB
chmod 700 "$repo/bin/rb"
printf '%s  %s\n' "$(/usr/bin/sha256sum -- "$repo/bin/rb" | /usr/bin/awk '{print $1}')" "$repo/bin/rb" >> "$repo/textmate/runtime_pins.sha256"
chmod 600 "$repo/textmate/runtime_pins.sha256"
# No '# deployment-only' marker present; compiled policy must still block it.
if grep -q '^# deployment-only$' "$repo/textmate/runtime_pins.sha256"; then fail "test setup wrongly included marker"; fi
set +e
TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" TEXTMATE_HOST_RB="$repo/bin/rb"   /usr/bin/timeout 20 /bin/bash "$repo/textmate/host_adapter.sh" "$req" >"$tmp/out4c" 2>"$tmp/err4c"
st=$?
set -e
[ "$st" -ne 0 ] || fail "arbitrary TEXTMATE_HOST_RB accepted after marker stripping"
grep -q 'not an allowed deployment pinned candidate\|no pinned runtime identity\|unsafe runtime binary' "$tmp/err4c" || { cat "$tmp/err4c" >&2; fail "marker-stripped policy bypass not rejected as expected"; }
if grep -q 'PWNED' "$tmp/out4c"; then fail "arbitrary override executed after marker stripping"; fi

# 4d) Deployed mode must fail closed when the root-owned immutable pin anchor is
#     absent, and must reject a mutable/user-owned file pretending to be the
#     root anchor even if the adjacent pin file is valid.
repo="$tmp/repo4d"
copy_repo_prod_policy "$repo"
/usr/bin/sed -i "s|^ROOT_PIN_FILE = .*|ROOT_PIN_FILE = \"$repo/root/runtime_pins.sha256\"|" "$repo/textmate/host_adapter.sh"
/usr/bin/sed -i 's|^    return is_root_immutable_chain(adapter_real)$|    return True|' "$repo/textmate/host_adapter.sh"
grep -q "^ROOT_PIN_FILE = \"$repo/root/runtime_pins.sha256\"$" "$repo/textmate/host_adapter.sh" || fail "cannot configure deployed-mode root pin path fixture"
grep -q '^    return True$' "$repo/textmate/host_adapter.sh" || fail "cannot configure deployed-mode location fixture"
set +e
TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" /usr/bin/timeout 20 /bin/bash "$repo/textmate/host_adapter.sh" "$req" >"$tmp/out4d" 2>"$tmp/err4d"
st=$?
set -e
[ "$st" -ne 0 ] || fail "deployed mode accepted missing root-owned pin anchor"
grep -q 'root-owned runtime identity anchor is missing in deployed mode' "$tmp/err4d" || { cat "$tmp/err4d" >&2; fail "missing deployed root pin did not fail closed explicitly"; }
mkdir -m 700 "$repo/root"
printf '%s  %s\n' "$TRUSTED_RB_SHA256" "$TRUSTED_RB" > "$repo/root/runtime_pins.sha256"
printf '%s  %s\n' "$TRUSTED_MODULE_SHA256" "modules/textmate.rbl" >> "$repo/root/runtime_pins.sha256"
chmod 600 "$repo/root/runtime_pins.sha256"
set +e
TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" /usr/bin/timeout 20 /bin/bash "$repo/textmate/host_adapter.sh" "$req" >"$tmp/out4d2" 2>"$tmp/err4d2"
st=$?
set -e
[ "$st" -ne 0 ] || fail "deployed mode accepted mutable user-owned root pin anchor"
grep -q 'root-owned runtime identity anchor is not immutable' "$tmp/err4d2" || { cat "$tmp/err4d2" >&2; fail "mutable deployed root pin did not fail closed explicitly"; }
if grep -q 'ok' "$tmp/out4d" "$tmp/out4d2"; then fail "deployed mode executed request despite missing/mutable root pin"; fi

# 5) Module lists its own exact public API; strict manifest verifier checks
#    every export name/arity, rejects duplicates/internal *__core leaks, and
#    confirms every private *_core helper has a real call site.
/usr/bin/python3 -I "$ROOT/tests/lib/verify_export_surface.py" "$MODULE" || fail "module export surface verification failed"
if grep -q 'bundled_module.*export all\|"export all"' "$ADAPTER"; then fail "adapter injects export all"; fi
# The production adapter has no harness build mode or repository marker switch
# compiled in; verify the symbols are absent at source level.
if grep -Eq 'HARNESS_BUILD_MODE|is_harness_instance|\.textmate_harness_mode|HARNESS_MODE|harness_mode' "$ADAPTER"; then
  fail "production adapter retains harness-mode marker branch"
fi
# It must also derive module trust from external pins, never an in-source digest
# or hardcoded checkout path.
if grep -Eq 'DEPLOYED_MODULE_SHA256|DEPLOYED_ADAPTER_REAL|/home/runner/work/ops' "$ADAPTER"; then
  fail "production adapter embeds hardcoded anchor or in-source module digest"
fi

# 5b) Generated Unicode/control/table data must remain immutable top-level
#     constants (caller mutation must not be able to poison predicate state).
if grep -Eq '^set tm_[A-Za-z0-9_]+ to ' "$MODULE"; then
  fail "mutable top-level tm_ table binding detected"
fi
for required_constant in tm_ascii_letters tm_unicode_forbidden_ranges tm_invalid_scalar_ranges tm_unicode_letter_ranges tm_unicode_forbidden_range_count tm_invalid_scalar_range_count tm_unicode_letter_range_count tm_invalid_scalar_page_flags tm_unicode_letter_page_flags tm_unicode_letter_page_lo tm_unicode_letter_page_hi tm_invalid_scalar_page_lo tm_invalid_scalar_page_hi tm_html_control_table tm_json_control_table tm_unicode_forbidden_table; do
  if ! grep -Eq "^constant ${required_constant} to " "$MODULE"; then
    fail "generated table is not an immutable constant: $required_constant"
  fi
done

# 6) Public scalar/index/render/escape helpers fail closed with exact per-call
#    outputs and error codes through the adapter (no silent-empty fail-open and
#    no broad substring grep that could pass or fail accidentally). Pins the
#    direct-escape framing contract for reserved framing scalars, exhaustive
#    per-scalar round-trips (direct + checked HTML/JSON), and sentinel
#    collision-proofing so raw direct escapes cannot regress to ambiguous
#    prefix-sniffing.
repo="$tmp/repo6"
copy_repo "$repo"
cat > "$tmp/bad.rbl" <<'RBL'
import textmate
print "char_at_nothing=" + textmate.char_at("abc", nothing) + "\n"
print "char_at_negative=" + textmate.char_at("abc", -1) + "\n"
print "char_at_oob=" + textmate.char_at("abc", 99) + "\n"
print "char_at_float=" + textmate.char_at("abc", 1.5) + "\n"
print "char_at_text_index=" + textmate.char_at("abc", "1") + "\n"
print "slice_oob=" + textmate.slice("abcdef", 0, 99) + "\n"
print "slice_negative=" + textmate.slice("abcdef", -1, 1) + "\n"
print "slice_float=" + textmate.slice("abcdef", 1.5, 1) + "\n"
print "slice_tail_count=" + textmate.slice("abcdef", 4, 2) + "\n"
print "slice_start_oob=" + textmate.slice("abcdef", 7, 1) + "\n"
print "first_char_nul=" + textmate.first_char("a\u0000b") + "\n"
print "validate_nothing=" + textmate.validate_text(nothing) + "\n"
print "validate_nul=" + textmate.validate_text("a\u0000b") + "\n"
print "validate_empty=" + textmate.validate_text("") + "\n"
print "validate_error_literal=" + textmate.validate_text("error:not_text") + "\n"
print "html_escape_nothing=" + textmate.html_escape(nothing) + "\n"
print "json_escape_nul=" + textmate.json_escape("a\u0000b") + "\n"
print "html_escape_empty=" + textmate.html_escape("") + "\n"
print "json_escape_empty=" + textmate.json_escape("") + "\n"
print "html_escape_checked_empty=" + textmate.html_escape_checked("") + "\n"
print "json_escape_checked_empty=" + textmate.json_escape_checked("") + "\n"
// Direct escapes are now unambiguous framed APIs (same as checked): they
// return `ok<TAB><percent-encoded payload>` or `error:<reason>`, so a valid
// payload that itself begins with `error:` cannot be confused with failure.
print "direct_html_error_literal=" + textmate.html_escape("error:not_text") + "\n"
print "direct_json_error_literal=" + textmate.json_escape("error:not_text") + "\n"
print "direct_html_ok_prefix=" + textmate.html_escape("ok\tx") + "\n"
print "direct_json_ok_prefix=" + textmate.json_escape("ok\tx") + "\n"
print "html_checked_error_literal=" + textmate.html_escape_checked("error:not_text") + "\n"
print "json_checked_error_literal=" + textmate.json_escape_checked("error:not_text") + "\n"
print "json_checked_nothing_literal=" + textmate.json_escape_checked("nothing") + "\n"
print "html_checked_frame=" + textmate.html_escape_checked("%\t\n") + "\n"
print "direct_html_frame=" + textmate.html_escape("%\t\n") + "\n"
print "direct_json_frame=" + textmate.json_escape("%\t\n") + "\n"
// Collision-proof: a valid payload that is exactly an error sentinel must be
// returned as a framed success (ok\t...), never as a bare error sentinel.
if starts_with(textmate.html_escape("error:not_text"), "ok\t") and not starts_with(textmate.html_escape("error:not_text"), "error:") then
  print "collision_html_error_literal=ok" + "\n"
else
  print "collision_html_error_literal=FAIL" + "\n"
end
if starts_with(textmate.json_escape("error:not_text"), "ok\t") and not starts_with(textmate.json_escape("error:not_text"), "error:") then
  print "collision_json_error_literal=ok" + "\n"
else
  print "collision_json_error_literal=FAIL" + "\n"
end
if starts_with(textmate.html_escape("error:embedded_nul"), "ok\t") then
  print "collision_html_other_error=ok" + "\n"
else
  print "collision_html_other_error=FAIL" + "\n"
end
if starts_with(textmate.json_escape("error:embedded_nul"), "ok\t") then
  print "collision_json_other_error=ok" + "\n"
else
  print "collision_json_other_error=FAIL" + "\n"
end
// Direct API must never return a bare error sentinel for a valid payload that
// begins with "error:" (all documented sentinels are legal text payloads).
if (textmate.html_escape("error:input_too_large") is "ok\terror:input_too_large") and (textmate.json_escape("error:input_too_large") is "ok\terror:input_too_large") then
  print "collision_direct_all_sentinels_shape=ok" + "\n"
else
  print "collision_direct_all_sentinels_shape=FAIL" + "\n"
end
if (textmate.html_escape("error:not_text") is "ok\terror:not_text") and (textmate.json_escape("error:not_text") is "ok\terror:not_text") and (textmate.html_escape("error:embedded_nul") is "ok\terror:embedded_nul") and (textmate.json_escape("error:embedded_nul") is "ok\terror:embedded_nul") and (textmate.html_escape("error:invalid_scalar") is "ok\terror:invalid_scalar") and (textmate.json_escape("error:invalid_scalar") is "ok\terror:invalid_scalar") then
  print "collision_direct_all_documented_sentinels=ok" + "\n"
else
  print "collision_direct_all_documented_sentinels=FAIL" + "\n"
end
if (textmate.html_escape_checked("error:not_text") is "ok\terror:not_text") and (textmate.json_escape_checked("error:not_text") is "ok\terror:not_text") and (textmate.html_escape_checked("error:embedded_nul") is "ok\terror:embedded_nul") and (textmate.json_escape_checked("error:embedded_nul") is "ok\terror:embedded_nul") and (textmate.html_escape_checked("error:invalid_scalar") is "ok\terror:invalid_scalar") and (textmate.json_escape_checked("error:invalid_scalar") is "ok\terror:invalid_scalar") and (textmate.html_escape_checked("error:input_too_large") is "ok\terror:input_too_large") and (textmate.json_escape_checked("error:input_too_large") is "ok\terror:input_too_large") then
  print "collision_checked_all_documented_sentinels=ok" + "\n"
else
  print "collision_checked_all_documented_sentinels=FAIL" + "\n"
end
// Real failures remain unframed error codes.
if textmate.html_escape(nothing) is "error:not_text" and textmate.json_escape(nothing) is "error:not_text" then
  print "direct_invalid_unframed_error=ok" + "\n"
else
  print "direct_invalid_unframed_error=FAIL" + "\n"
end
// BLOCKER regression: direct escape must not return a bare error sentinel for a
// valid payload that looks like an error (sentinel collision).
if (textmate.html_escape("error:not_text") is "error:not_text") or (textmate.json_escape("error:not_text") is "error:not_text") then
  print "direct_sentinel_collision=FAIL" + "\n"
else
  print "direct_sentinel_collision=ok" + "\n"
end
if (textmate.html_escape("error:embedded_nul") is "error:embedded_nul") or (textmate.json_escape("error:embedded_nul") is "error:embedded_nul") then
  print "direct_sentinel_collision_other=FAIL" + "\n"
else
  print "direct_sentinel_collision_other=ok" + "\n"
end
// Exhaustive reserved framing scalars across direct framer and BOTH checked
// HTML and JSON paths, each round-tripped through unframe_ok_payload, plus
// fail-closed rejection of raw reserved scalars and non-canonical escapes.
set f_pct to textmate.frame_ok_payload("%")
set hf_pct to textmate.html_escape_checked("%")
set jf_pct to textmate.json_escape_checked("%")
print "frame_pct=" + f_pct + "\n"
print "html_checked_pct=" + hf_pct + "\n"
print "json_checked_pct=" + jf_pct + "\n"
if (textmate.unframe_ok_payload(textmate.slice(f_pct, 3, (length of f_pct) - 3)) is "ok\t" + "%") and (textmate.unframe_ok_payload(textmate.slice(hf_pct, 3, (length of hf_pct) - 3)) is textmate.unframe_ok_payload(textmate.slice(textmate.html_escape("%"), 3, (length of textmate.html_escape("%")) - 3))) and (textmate.unframe_ok_payload(textmate.slice(jf_pct, 3, (length of jf_pct) - 3)) is textmate.unframe_ok_payload(textmate.slice(textmate.json_escape("%"), 3, (length of textmate.json_escape("%")) - 3))) then
  print "roundtrip_pct=ok" + "\n"
else
  print "roundtrip_pct=FAIL" + "\n"
end
set f_tab to textmate.frame_ok_payload("\t")
set hf_tab to textmate.html_escape_checked("\t")
set jf_tab to textmate.json_escape_checked("\t")
print "frame_tab=" + f_tab + "\n"
print "html_checked_tab=" + hf_tab + "\n"
print "json_checked_tab=" + jf_tab + "\n"
if (textmate.unframe_ok_payload(textmate.slice(f_tab, 3, (length of f_tab) - 3)) is "ok\t" + "\t") and (textmate.unframe_ok_payload(textmate.slice(hf_tab, 3, (length of hf_tab) - 3)) is textmate.unframe_ok_payload(textmate.slice(textmate.html_escape("\t"), 3, (length of textmate.html_escape("\t")) - 3))) and (textmate.unframe_ok_payload(textmate.slice(jf_tab, 3, (length of jf_tab) - 3)) is textmate.unframe_ok_payload(textmate.slice(textmate.json_escape("\t"), 3, (length of textmate.json_escape("\t")) - 3))) then
  print "roundtrip_tab=ok" + "\n"
else
  print "roundtrip_tab=FAIL" + "\n"
end
set f_lf to textmate.frame_ok_payload("\n")
set hf_lf to textmate.html_escape_checked("\n")
set jf_lf to textmate.json_escape_checked("\n")
print "frame_lf=" + f_lf + "\n"
print "html_checked_lf=" + hf_lf + "\n"
print "json_checked_lf=" + jf_lf + "\n"
if (textmate.unframe_ok_payload(textmate.slice(f_lf, 3, (length of f_lf) - 3)) is "ok\t" + "\n") and (textmate.unframe_ok_payload(textmate.slice(hf_lf, 3, (length of hf_lf) - 3)) is textmate.unframe_ok_payload(textmate.slice(textmate.html_escape("\n"), 3, (length of textmate.html_escape("\n")) - 3))) and (textmate.unframe_ok_payload(textmate.slice(jf_lf, 3, (length of jf_lf) - 3)) is textmate.unframe_ok_payload(textmate.slice(textmate.json_escape("\n"), 3, (length of textmate.json_escape("\n")) - 3))) then
  print "roundtrip_lf=ok" + "\n"
else
  print "roundtrip_lf=FAIL" + "\n"
end
set f_cr to textmate.frame_ok_payload("\r")
set hf_cr to textmate.html_escape_checked("\r")
set jf_cr to textmate.json_escape_checked("\r")
print "frame_cr=" + f_cr + "\n"
print "html_checked_cr=" + hf_cr + "\n"
print "json_checked_cr=" + jf_cr + "\n"
if (textmate.unframe_ok_payload(textmate.slice(f_cr, 3, (length of f_cr) - 3)) is "ok\t" + "\r") and (textmate.unframe_ok_payload(textmate.slice(hf_cr, 3, (length of hf_cr) - 3)) is textmate.unframe_ok_payload(textmate.slice(textmate.html_escape("\r"), 3, (length of textmate.html_escape("\r")) - 3))) and (textmate.unframe_ok_payload(textmate.slice(jf_cr, 3, (length of jf_cr) - 3)) is textmate.unframe_ok_payload(textmate.slice(textmate.json_escape("\r"), 3, (length of textmate.json_escape("\r")) - 3))) then
  print "roundtrip_cr=ok" + "\n"
else
  print "roundtrip_cr=FAIL" + "\n"
end
set f_vt to textmate.frame_ok_payload("\u000b")
set hf_vt to textmate.html_escape_checked("\u000b")
set jf_vt to textmate.json_escape_checked("\u000b")
print "frame_vt=" + f_vt + "\n"
print "html_checked_vt=" + hf_vt + "\n"
print "json_checked_vt=" + jf_vt + "\n"
if (textmate.unframe_ok_payload(textmate.slice(f_vt, 3, (length of f_vt) - 3)) is "ok\t" + "\u000b") and (textmate.unframe_ok_payload(textmate.slice(hf_vt, 3, (length of hf_vt) - 3)) is textmate.unframe_ok_payload(textmate.slice(textmate.html_escape("\u000b"), 3, (length of textmate.html_escape("\u000b")) - 3))) and (textmate.unframe_ok_payload(textmate.slice(jf_vt, 3, (length of jf_vt) - 3)) is textmate.unframe_ok_payload(textmate.slice(textmate.json_escape("\u000b"), 3, (length of textmate.json_escape("\u000b")) - 3))) then
  print "roundtrip_vt=ok" + "\n"
else
  print "roundtrip_vt=FAIL" + "\n"
end
set f_ff to textmate.frame_ok_payload("\u000c")
set hf_ff to textmate.html_escape_checked("\u000c")
set jf_ff to textmate.json_escape_checked("\u000c")
print "frame_ff=" + f_ff + "\n"
print "html_checked_ff=" + hf_ff + "\n"
print "json_checked_ff=" + jf_ff + "\n"
if (textmate.unframe_ok_payload(textmate.slice(f_ff, 3, (length of f_ff) - 3)) is "ok\t" + "\u000c") and (textmate.unframe_ok_payload(textmate.slice(hf_ff, 3, (length of hf_ff) - 3)) is textmate.unframe_ok_payload(textmate.slice(textmate.html_escape("\u000c"), 3, (length of textmate.html_escape("\u000c")) - 3))) and (textmate.unframe_ok_payload(textmate.slice(jf_ff, 3, (length of jf_ff) - 3)) is textmate.unframe_ok_payload(textmate.slice(textmate.json_escape("\u000c"), 3, (length of textmate.json_escape("\u000c")) - 3))) then
  print "roundtrip_ff=ok" + "\n"
else
  print "roundtrip_ff=FAIL" + "\n"
end
set f_fs to textmate.frame_ok_payload("\u001c")
set hf_fs to textmate.html_escape_checked("\u001c")
set jf_fs to textmate.json_escape_checked("\u001c")
print "frame_fs=" + f_fs + "\n"
print "html_checked_fs=" + hf_fs + "\n"
print "json_checked_fs=" + jf_fs + "\n"
if (textmate.unframe_ok_payload(textmate.slice(f_fs, 3, (length of f_fs) - 3)) is "ok\t" + "\u001c") and (textmate.unframe_ok_payload(textmate.slice(hf_fs, 3, (length of hf_fs) - 3)) is textmate.unframe_ok_payload(textmate.slice(textmate.html_escape("\u001c"), 3, (length of textmate.html_escape("\u001c")) - 3))) and (textmate.unframe_ok_payload(textmate.slice(jf_fs, 3, (length of jf_fs) - 3)) is textmate.unframe_ok_payload(textmate.slice(textmate.json_escape("\u001c"), 3, (length of textmate.json_escape("\u001c")) - 3))) then
  print "roundtrip_fs=ok" + "\n"
else
  print "roundtrip_fs=FAIL" + "\n"
end
set f_gs to textmate.frame_ok_payload("\u001d")
set hf_gs to textmate.html_escape_checked("\u001d")
set jf_gs to textmate.json_escape_checked("\u001d")
print "frame_gs=" + f_gs + "\n"
print "html_checked_gs=" + hf_gs + "\n"
print "json_checked_gs=" + jf_gs + "\n"
if (textmate.unframe_ok_payload(textmate.slice(f_gs, 3, (length of f_gs) - 3)) is "ok\t" + "\u001d") and (textmate.unframe_ok_payload(textmate.slice(hf_gs, 3, (length of hf_gs) - 3)) is textmate.unframe_ok_payload(textmate.slice(textmate.html_escape("\u001d"), 3, (length of textmate.html_escape("\u001d")) - 3))) and (textmate.unframe_ok_payload(textmate.slice(jf_gs, 3, (length of jf_gs) - 3)) is textmate.unframe_ok_payload(textmate.slice(textmate.json_escape("\u001d"), 3, (length of textmate.json_escape("\u001d")) - 3))) then
  print "roundtrip_gs=ok" + "\n"
else
  print "roundtrip_gs=FAIL" + "\n"
end
set f_rs to textmate.frame_ok_payload("\u001e")
set hf_rs to textmate.html_escape_checked("\u001e")
set jf_rs to textmate.json_escape_checked("\u001e")
print "frame_rs=" + f_rs + "\n"
print "html_checked_rs=" + hf_rs + "\n"
print "json_checked_rs=" + jf_rs + "\n"
if (textmate.unframe_ok_payload(textmate.slice(f_rs, 3, (length of f_rs) - 3)) is "ok\t" + "\u001e") and (textmate.unframe_ok_payload(textmate.slice(hf_rs, 3, (length of hf_rs) - 3)) is textmate.unframe_ok_payload(textmate.slice(textmate.html_escape("\u001e"), 3, (length of textmate.html_escape("\u001e")) - 3))) and (textmate.unframe_ok_payload(textmate.slice(jf_rs, 3, (length of jf_rs) - 3)) is textmate.unframe_ok_payload(textmate.slice(textmate.json_escape("\u001e"), 3, (length of textmate.json_escape("\u001e")) - 3))) then
  print "roundtrip_rs=ok" + "\n"
else
  print "roundtrip_rs=FAIL" + "\n"
end
set f_nel to textmate.frame_ok_payload("\u0085")
set hf_nel to textmate.html_escape_checked("\u0085")
set jf_nel to textmate.json_escape_checked("\u0085")
print "frame_nel=" + f_nel + "\n"
print "html_checked_nel=" + hf_nel + "\n"
print "json_checked_nel=" + jf_nel + "\n"
if (textmate.unframe_ok_payload(textmate.slice(f_nel, 3, (length of f_nel) - 3)) is "ok\t" + "\u0085") and (textmate.unframe_ok_payload(textmate.slice(hf_nel, 3, (length of hf_nel) - 3)) is textmate.unframe_ok_payload(textmate.slice(textmate.html_escape("\u0085"), 3, (length of textmate.html_escape("\u0085")) - 3))) and (textmate.unframe_ok_payload(textmate.slice(jf_nel, 3, (length of jf_nel) - 3)) is textmate.unframe_ok_payload(textmate.slice(textmate.json_escape("\u0085"), 3, (length of textmate.json_escape("\u0085")) - 3))) then
  print "roundtrip_nel=ok" + "\n"
else
  print "roundtrip_nel=FAIL" + "\n"
end
set f_ls to textmate.frame_ok_payload("\u2028")
set hf_ls to textmate.html_escape_checked("\u2028")
set jf_ls to textmate.json_escape_checked("\u2028")
print "frame_ls=" + f_ls + "\n"
print "html_checked_ls=" + hf_ls + "\n"
print "json_checked_ls=" + jf_ls + "\n"
if (textmate.unframe_ok_payload(textmate.slice(f_ls, 3, (length of f_ls) - 3)) is "ok\t" + "\u2028") and (textmate.unframe_ok_payload(textmate.slice(hf_ls, 3, (length of hf_ls) - 3)) is textmate.unframe_ok_payload(textmate.slice(textmate.html_escape("\u2028"), 3, (length of textmate.html_escape("\u2028")) - 3))) and (textmate.unframe_ok_payload(textmate.slice(jf_ls, 3, (length of jf_ls) - 3)) is textmate.unframe_ok_payload(textmate.slice(textmate.json_escape("\u2028"), 3, (length of textmate.json_escape("\u2028")) - 3))) then
  print "roundtrip_ls=ok" + "\n"
else
  print "roundtrip_ls=FAIL" + "\n"
end
set f_ps to textmate.frame_ok_payload("\u2029")
set hf_ps to textmate.html_escape_checked("\u2029")
set jf_ps to textmate.json_escape_checked("\u2029")
print "frame_ps=" + f_ps + "\n"
print "html_checked_ps=" + hf_ps + "\n"
print "json_checked_ps=" + jf_ps + "\n"
if (textmate.unframe_ok_payload(textmate.slice(f_ps, 3, (length of f_ps) - 3)) is "ok\t" + "\u2029") and (textmate.unframe_ok_payload(textmate.slice(hf_ps, 3, (length of hf_ps) - 3)) is textmate.unframe_ok_payload(textmate.slice(textmate.html_escape("\u2029"), 3, (length of textmate.html_escape("\u2029")) - 3))) and (textmate.unframe_ok_payload(textmate.slice(jf_ps, 3, (length of jf_ps) - 3)) is textmate.unframe_ok_payload(textmate.slice(textmate.json_escape("\u2029"), 3, (length of textmate.json_escape("\u2029")) - 3))) then
  print "roundtrip_ps=ok" + "\n"
else
  print "roundtrip_ps=FAIL" + "\n"
end
// Direct escape APIs must also frame reserved scalars (not raw/sentinel-colliding).
// Each expected framed payload and unframed round-trip result is a fixed oracle.
set d_pct_h to textmate.html_escape("%")
set d_pct_j to textmate.json_escape("%")
if (d_pct_h is "ok\t%25") and (d_pct_j is "ok\t%25") and (textmate.unframe_ok_payload(textmate.slice(d_pct_h, 3, (length of d_pct_h) - 3)) is "ok\t%") and (textmate.unframe_ok_payload(textmate.slice(d_pct_j, 3, (length of d_pct_j) - 3)) is "ok\t%") then
  print "direct_roundtrip_pct=ok" + "\n"
else
  print "direct_roundtrip_pct=FAIL" + "\n"
end
set d_tab_h to textmate.html_escape("\t")
set d_tab_j to textmate.json_escape("\t")
if (d_tab_h is "ok\t%09") and (d_tab_j is "ok\t\\t") and (textmate.unframe_ok_payload(textmate.slice(d_tab_h, 3, (length of d_tab_h) - 3)) is "ok\t\t") and (textmate.unframe_ok_payload(textmate.slice(d_tab_j, 3, (length of d_tab_j) - 3)) is "ok\t\\t") then
  print "direct_roundtrip_tab=ok" + "\n"
else
  print "direct_roundtrip_tab=FAIL" + "\n"
end
set d_lf_h to textmate.html_escape("\n")
set d_lf_j to textmate.json_escape("\n")
if (d_lf_h is "ok\t%0A") and (d_lf_j is "ok\t\\n") and (textmate.unframe_ok_payload(textmate.slice(d_lf_h, 3, (length of d_lf_h) - 3)) is "ok\t\n") and (textmate.unframe_ok_payload(textmate.slice(d_lf_j, 3, (length of d_lf_j) - 3)) is "ok\t\\n") then
  print "direct_roundtrip_lf=ok" + "\n"
else
  print "direct_roundtrip_lf=FAIL" + "\n"
end
set d_cr_h to textmate.html_escape("\r")
set d_cr_j to textmate.json_escape("\r")
if (d_cr_h is "ok\t%0D") and (d_cr_j is "ok\t\\r") and (textmate.unframe_ok_payload(textmate.slice(d_cr_h, 3, (length of d_cr_h) - 3)) is "ok\t\r") and (textmate.unframe_ok_payload(textmate.slice(d_cr_j, 3, (length of d_cr_j) - 3)) is "ok\t\\r") then
  print "direct_roundtrip_cr=ok" + "\n"
else
  print "direct_roundtrip_cr=FAIL" + "\n"
end
set d_vt_h to textmate.html_escape("\u000b")
set d_vt_j to textmate.json_escape("\u000b")
if (d_vt_h is "ok\t&#x000b;") and (d_vt_j is "ok\t\\u000b") and (textmate.unframe_ok_payload(textmate.slice(d_vt_h, 3, (length of d_vt_h) - 3)) is "ok\t&#x000b;") and (textmate.unframe_ok_payload(textmate.slice(d_vt_j, 3, (length of d_vt_j) - 3)) is "ok\t\\u000b") then
  print "direct_roundtrip_vt=ok" + "\n"
else
  print "direct_roundtrip_vt=FAIL" + "\n"
end
set d_ff_h to textmate.html_escape("\u000c")
set d_ff_j to textmate.json_escape("\u000c")
if (d_ff_h is "ok\t&#x000c;") and (d_ff_j is "ok\t\\f") and (textmate.unframe_ok_payload(textmate.slice(d_ff_h, 3, (length of d_ff_h) - 3)) is "ok\t&#x000c;") and (textmate.unframe_ok_payload(textmate.slice(d_ff_j, 3, (length of d_ff_j) - 3)) is "ok\t\\f") then
  print "direct_roundtrip_ff=ok" + "\n"
else
  print "direct_roundtrip_ff=FAIL" + "\n"
end
set d_fs_h to textmate.html_escape("\u001c")
set d_fs_j to textmate.json_escape("\u001c")
if (d_fs_h is "ok\t&#x001c;") and (d_fs_j is "ok\t\\u001c") and (textmate.unframe_ok_payload(textmate.slice(d_fs_h, 3, (length of d_fs_h) - 3)) is "ok\t&#x001c;") and (textmate.unframe_ok_payload(textmate.slice(d_fs_j, 3, (length of d_fs_j) - 3)) is "ok\t\\u001c") then
  print "direct_roundtrip_fs=ok" + "\n"
else
  print "direct_roundtrip_fs=FAIL" + "\n"
end
set d_gs_h to textmate.html_escape("\u001d")
set d_gs_j to textmate.json_escape("\u001d")
if (d_gs_h is "ok\t&#x001d;") and (d_gs_j is "ok\t\\u001d") and (textmate.unframe_ok_payload(textmate.slice(d_gs_h, 3, (length of d_gs_h) - 3)) is "ok\t&#x001d;") and (textmate.unframe_ok_payload(textmate.slice(d_gs_j, 3, (length of d_gs_j) - 3)) is "ok\t\\u001d") then
  print "direct_roundtrip_gs=ok" + "\n"
else
  print "direct_roundtrip_gs=FAIL" + "\n"
end
set d_rs_h to textmate.html_escape("\u001e")
set d_rs_j to textmate.json_escape("\u001e")
if (d_rs_h is "ok\t&#x001e;") and (d_rs_j is "ok\t\\u001e") and (textmate.unframe_ok_payload(textmate.slice(d_rs_h, 3, (length of d_rs_h) - 3)) is "ok\t&#x001e;") and (textmate.unframe_ok_payload(textmate.slice(d_rs_j, 3, (length of d_rs_j) - 3)) is "ok\t\\u001e") then
  print "direct_roundtrip_rs=ok" + "\n"
else
  print "direct_roundtrip_rs=FAIL" + "\n"
end
set d_nel_h to textmate.html_escape("\u0085")
set d_nel_j to textmate.json_escape("\u0085")
if (d_nel_h is "ok\t&#x0085;") and (d_nel_j is "ok\t\\u0085") and (textmate.unframe_ok_payload(textmate.slice(d_nel_h, 3, (length of d_nel_h) - 3)) is "ok\t&#x0085;") and (textmate.unframe_ok_payload(textmate.slice(d_nel_j, 3, (length of d_nel_j) - 3)) is "ok\t\\u0085") then
  print "direct_roundtrip_nel=ok" + "\n"
else
  print "direct_roundtrip_nel=FAIL" + "\n"
end
set d_ls_h to textmate.html_escape("\u2028")
set d_ls_j to textmate.json_escape("\u2028")
if (d_ls_h is "ok\t%u2028") and (d_ls_j is "ok\t\\u2028") and (textmate.unframe_ok_payload(textmate.slice(d_ls_h, 3, (length of d_ls_h) - 3)) is "ok\t\u2028") and (textmate.unframe_ok_payload(textmate.slice(d_ls_j, 3, (length of d_ls_j) - 3)) is "ok\t\\u2028") then
  print "direct_roundtrip_ls=ok" + "\n"
else
  print "direct_roundtrip_ls=FAIL" + "\n"
end
set d_ps_h to textmate.html_escape("\u2029")
set d_ps_j to textmate.json_escape("\u2029")
if (d_ps_h is "ok\t%u2029") and (d_ps_j is "ok\t\\u2029") and (textmate.unframe_ok_payload(textmate.slice(d_ps_h, 3, (length of d_ps_h) - 3)) is "ok\t\u2029") and (textmate.unframe_ok_payload(textmate.slice(d_ps_j, 3, (length of d_ps_j) - 3)) is "ok\t\\u2029") then
  print "direct_roundtrip_ps=ok" + "\n"
else
  print "direct_roundtrip_ps=FAIL" + "\n"
end
print "unframe_raw_tab=" + textmate.unframe_ok_payload("A\tB") + "\n"
print "unframe_raw_lf=" + textmate.unframe_ok_payload("A\nB") + "\n"
print "unframe_raw_cr=" + textmate.unframe_ok_payload("A\rB") + "\n"
print "unframe_raw_vt=" + textmate.unframe_ok_payload("A\u000bB") + "\n"
print "unframe_raw_ff=" + textmate.unframe_ok_payload("A\u000cB") + "\n"
print "unframe_raw_fs=" + textmate.unframe_ok_payload("A\u001cB") + "\n"
print "unframe_raw_gs=" + textmate.unframe_ok_payload("A\u001dB") + "\n"
print "unframe_raw_rs=" + textmate.unframe_ok_payload("A\u001eB") + "\n"
print "unframe_raw_nel=" + textmate.unframe_ok_payload("A\u0085B") + "\n"
print "unframe_raw_ls=" + textmate.unframe_ok_payload("A\u2028B") + "\n"
print "unframe_raw_ps=" + textmate.unframe_ok_payload("A\u2029B") + "\n"
print "unframe_noncanon_pct=" + textmate.unframe_ok_payload("%u0025") + "\n"
print "unframe_upper_hex=" + textmate.unframe_ok_payload("%u000B") + "\n"
if (textmate.unframe_ok_payload("A\u001fB") is "A\u001fB") then
  print "unframe_raw_us_allowed=yes" + "\n"
else
  print "unframe_raw_us_allowed=no" + "\n"
end
print "unframe_bad_u_control=" + textmate.unframe_ok_payload("%u0000") + "\n"
set all_res to "%\t\n\r\u000b\u000c\u001c\u001d\u001e\u0085\u2028\u2029"
set all_hf to textmate.html_escape_checked(all_res)
set all_jf to textmate.json_escape_checked(all_res)
print "html_checked_all_reserved=" + all_hf + "\n"
print "json_checked_all_reserved=" + all_jf + "\n"
if (textmate.unframe_ok_payload(textmate.slice(all_hf, 3, (length of all_hf) - 3)) is textmate.unframe_ok_payload(textmate.slice(textmate.html_escape(all_res), 3, (length of textmate.html_escape(all_res)) - 3))) and (textmate.unframe_ok_payload(textmate.slice(all_jf, 3, (length of all_jf) - 3)) is textmate.unframe_ok_payload(textmate.slice(textmate.json_escape(all_res), 3, (length of textmate.json_escape(all_res)) - 3))) then
  print "roundtrip_all_reserved=ok" + "\n"
else
  print "roundtrip_all_reserved=FAIL" + "\n"
end
set d_all_h to textmate.html_escape(all_res)
set d_all_j to textmate.json_escape(all_res)
print "direct_html_all_reserved=" + d_all_h + "\n"
print "direct_json_all_reserved=" + d_all_j + "\n"
if (textmate.unframe_ok_payload(textmate.slice(d_all_h, 3, (length of d_all_h) - 3)) is textmate.unframe_ok_payload(textmate.slice(textmate.html_escape(all_res), 3, (length of textmate.html_escape(all_res)) - 3))) and (textmate.unframe_ok_payload(textmate.slice(d_all_j, 3, (length of d_all_j) - 3)) is textmate.unframe_ok_payload(textmate.slice(textmate.json_escape(all_res), 3, (length of textmate.json_escape(all_res)) - 3))) then
  print "direct_roundtrip_all_reserved=ok" + "\n"
else
  print "direct_roundtrip_all_reserved=FAIL" + "\n"
end
// BLOCKER: Unicode 16 Egyptian Hieroglyph format controls U+13440..U+13455
// are reserved Cf scalars shared with host argv admission. They must be framed
// and checked-escaped, accepted only in canonical %uXXXXXX form, and rejected
// raw in both direct framing and checked HTML/JSON escape paths.
set egypt_start to "𓑀"
set egypt_end to "𓑕"
set f_eg_start to textmate.frame_ok_payload("A" + egypt_start + "B")
set f_eg_end to textmate.frame_ok_payload("A" + egypt_end + "B")
set h_eg_start to textmate.html_escape_checked("A" + egypt_start + "B")
set h_eg_end to textmate.html_escape_checked("A" + egypt_end + "B")
set j_eg_start to textmate.json_escape_checked("A" + egypt_start + "B")
set j_eg_end to textmate.json_escape_checked("A" + egypt_end + "B")
print "frame_egypt_start=" + f_eg_start + "\n"
print "frame_egypt_end=" + f_eg_end + "\n"
print "html_checked_egypt_start=" + h_eg_start + "\n"
print "json_checked_egypt_start=" + j_eg_start + "\n"
if (f_eg_start is "ok\tA%u013440B") and (f_eg_end is "ok\tA%u013455B") and (h_eg_start is "ok\tA%u013440B") and (h_eg_end is "ok\tA%u013455B") and (j_eg_start is "ok\tA%u013440B") and (j_eg_end is "ok\tA%u013455B") and (textmate.unframe_ok_payload("A%u013440B") is "ok\tA" + egypt_start + "B") and (textmate.unframe_ok_payload("A%u013455B") is "ok\tA" + egypt_end + "B") and (textmate.unframe_ok_payload("A" + egypt_start + "B") is "error:invalid_framing") and (textmate.unframe_ok_payload("A" + egypt_end + "B") is "error:invalid_framing") then
  print "egypt_reserved_roundtrip=ok" + "\n"
else
  print "egypt_reserved_roundtrip=FAIL" + "\n"
end
// MAJOR: shared UTF-8 scalar decoder rejects invalid scalars before returning
// a codepoint, so direct helper paths and public framing/escape boundaries fail
// closed for U+FFFD, unassigned, private-use, and noncharacter scalars.
set bad_scalar_cases to ["\ufffd", "\u0378", "\ue000", "\ufdd0"]
for each bs in bad_scalar_cases
  print "invalid_scalar_validate=" + textmate.validate_text("A" + bs + "B") + "\n"
  print "invalid_scalar_frame=" + textmate.frame_ok_payload("A" + bs + "B") + "\n"
  print "invalid_scalar_frame_body=" + textmate.unframe_ok_payload("A" + bs + "B") + "\n"
  print "invalid_scalar_html=" + textmate.html_escape_checked("A" + bs + "B") + "\n"
  print "invalid_scalar_json=" + textmate.json_escape_checked("A" + bs + "B") + "\n"
end
print "interpolate_nothing=" + textmate.interpolate_checked(nothing, "x", "y") + "\n"
print "render_html_bad=" + textmate.render_tokens_html([[1, 2]]) + "\n"
print "render_json_bad=" + textmate.render_tokens_json([[1, 2]]) + "\n"
print "render_html_nothing=" + textmate.render_tokens_html(nothing) + "\n"
print "render_json_nothing=" + textmate.render_tokens_json(nothing) + "\n"
print "render_html_nul_scope=" + textmate.render_tokens_html([["s\u0000", "x"]]) + "\n"
print "render_json_nul_text=" + textmate.render_tokens_json([["identifier.redblue", "x\u0000"]]) + "\n"
RBL
chmod 600 "$tmp/bad.rbl"
set +e
TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" /usr/bin/timeout 30 /bin/bash "$repo/textmate/host_adapter.sh" "$tmp/bad.rbl" >"$tmp/out6" 2>"$tmp/err6"
st=$?
set -e
[ "$st" -eq 0 ] || { cat "$tmp/err6" >&2; cat "$tmp/out6" >&2; fail "hostile index probe crashed/failed"; }
cat > "$tmp/expected6" <<'EOF6'
char_at_nothing=error:invalid_index
char_at_negative=error:index_out_of_range
char_at_oob=error:index_out_of_range
char_at_float=error:invalid_index
char_at_text_index=error:invalid_index
slice_oob=error:invalid_range
slice_negative=error:invalid_range
slice_float=error:invalid_index
slice_tail_count=ef
slice_start_oob=error:invalid_range
first_char_nul=error:embedded_nul
validate_nothing=error:not_text
validate_nul=error:embedded_nul
validate_empty=ok
validate_error_literal=ok
html_escape_nothing=error:not_text
json_escape_nul=error:embedded_nul
html_escape_empty=ok	
json_escape_empty=ok	
html_escape_checked_empty=ok	
json_escape_checked_empty=ok	
direct_html_error_literal=ok	error:not_text
direct_json_error_literal=ok	error:not_text
direct_html_ok_prefix=ok	ok%09x
direct_json_ok_prefix=ok	ok\tx
html_checked_error_literal=ok	error:not_text
json_checked_error_literal=ok	error:not_text
json_checked_nothing_literal=ok	nothing
html_checked_frame=ok	%25%09%0A
direct_html_frame=ok	%25%09%0A
direct_json_frame=ok	%25\t\n
collision_html_error_literal=ok
collision_json_error_literal=ok
collision_html_other_error=ok
collision_json_other_error=ok
collision_direct_all_sentinels_shape=ok
collision_direct_all_documented_sentinels=ok
collision_checked_all_documented_sentinels=ok
direct_invalid_unframed_error=ok
direct_sentinel_collision=ok
direct_sentinel_collision_other=ok
frame_pct=ok	%25
html_checked_pct=ok	%25
json_checked_pct=ok	%25
roundtrip_pct=ok
frame_tab=ok	%09
html_checked_tab=ok	%09
json_checked_tab=ok	\t
roundtrip_tab=ok
frame_lf=ok	%0A
html_checked_lf=ok	%0A
json_checked_lf=ok	\n
roundtrip_lf=ok
frame_cr=ok	%0D
html_checked_cr=ok	%0D
json_checked_cr=ok	\r
roundtrip_cr=ok
frame_vt=ok	%u000b
html_checked_vt=ok	&#x000b;
json_checked_vt=ok	\u000b
roundtrip_vt=ok
frame_ff=ok	%u000c
html_checked_ff=ok	&#x000c;
json_checked_ff=ok	\f
roundtrip_ff=ok
frame_fs=ok	%u001c
html_checked_fs=ok	&#x001c;
json_checked_fs=ok	\u001c
roundtrip_fs=ok
frame_gs=ok	%u001d
html_checked_gs=ok	&#x001d;
json_checked_gs=ok	\u001d
roundtrip_gs=ok
frame_rs=ok	%u001e
html_checked_rs=ok	&#x001e;
json_checked_rs=ok	\u001e
roundtrip_rs=ok
frame_nel=ok	%u0085
html_checked_nel=ok	&#x0085;
json_checked_nel=ok	\u0085
roundtrip_nel=ok
frame_ls=ok	%u2028
html_checked_ls=ok	%u2028
json_checked_ls=ok	\u2028
roundtrip_ls=ok
frame_ps=ok	%u2029
html_checked_ps=ok	%u2029
json_checked_ps=ok	\u2029
roundtrip_ps=ok
direct_roundtrip_pct=ok
direct_roundtrip_tab=ok
direct_roundtrip_lf=ok
direct_roundtrip_cr=ok
direct_roundtrip_vt=ok
direct_roundtrip_ff=ok
direct_roundtrip_fs=ok
direct_roundtrip_gs=ok
direct_roundtrip_rs=ok
direct_roundtrip_nel=ok
direct_roundtrip_ls=ok
direct_roundtrip_ps=ok
unframe_raw_tab=error:invalid_framing
unframe_raw_lf=error:invalid_framing
unframe_raw_cr=error:invalid_framing
unframe_raw_vt=error:invalid_framing
unframe_raw_ff=error:invalid_framing
unframe_raw_fs=error:invalid_framing
unframe_raw_gs=error:invalid_framing
unframe_raw_rs=error:invalid_framing
unframe_raw_nel=error:invalid_framing
unframe_raw_ls=error:invalid_framing
unframe_raw_ps=error:invalid_framing
unframe_noncanon_pct=error:invalid_framing
unframe_upper_hex=error:invalid_framing
unframe_raw_us_allowed=no
unframe_bad_u_control=error:invalid_framing
html_checked_all_reserved=ok	%25%09%0A%0D&#x000b;&#x000c;&#x001c;&#x001d;&#x001e;&#x0085;%u2028%u2029
json_checked_all_reserved=ok	%25\t\n\r\u000b\f\u001c\u001d\u001e\u0085\u2028\u2029
roundtrip_all_reserved=ok
direct_html_all_reserved=ok	%25%09%0A%0D&#x000b;&#x000c;&#x001c;&#x001d;&#x001e;&#x0085;%u2028%u2029
direct_json_all_reserved=ok	%25\t\n\r\u000b\f\u001c\u001d\u001e\u0085\u2028\u2029
direct_roundtrip_all_reserved=ok
frame_egypt_start=ok	A%u013440B
frame_egypt_end=ok	A%u013455B
html_checked_egypt_start=ok	A%u013440B
json_checked_egypt_start=ok	A%u013440B
egypt_reserved_roundtrip=ok
invalid_scalar_validate=error:invalid_scalar
invalid_scalar_frame=error:invalid_scalar
invalid_scalar_frame_body=error:invalid_scalar
invalid_scalar_html=error:invalid_scalar
invalid_scalar_json=error:invalid_scalar
invalid_scalar_validate=error:invalid_scalar
invalid_scalar_frame=error:invalid_scalar
invalid_scalar_frame_body=error:invalid_scalar
invalid_scalar_html=error:invalid_scalar
invalid_scalar_json=error:invalid_scalar
invalid_scalar_validate=error:invalid_scalar
invalid_scalar_frame=error:invalid_scalar
invalid_scalar_frame_body=error:invalid_scalar
invalid_scalar_html=error:invalid_scalar
invalid_scalar_json=error:invalid_scalar
invalid_scalar_validate=error:invalid_scalar
invalid_scalar_frame=error:invalid_scalar
invalid_scalar_frame_body=error:invalid_scalar
invalid_scalar_html=error:invalid_scalar
invalid_scalar_json=error:invalid_scalar
interpolate_nothing=error:not_text
render_html_bad=error:invalid_token
render_json_bad=error:invalid_token
render_html_nothing=error:not_list
render_json_nothing=error:not_list
render_html_nul_scope=error:embedded_nul
render_json_nul_text=error:embedded_nul
EOF6
cmp -s "$tmp/out6" "$tmp/expected6" || {
  /usr/bin/python3 -I -c 'import sys; print("actual:", repr(open(sys.argv[1], "rb").read())); print("expected:", repr(open(sys.argv[2], "rb").read()))' "$tmp/out6" "$tmp/expected6" >&2
  fail "hostile probe output did not match exact line-delimited per-call values and statuses"
}
if /usr/bin/python3 -I -c 'import sys; sys.exit(0 if b"\x00" in open(sys.argv[1], "rb").read() else 1)' "$tmp/out6"; then
  fail "hostile probe leaked NUL"
fi

# 7) Child environment is default-deny: no loader/locale/temp/home/pwd/node/
#    bundler/host variables leak into the pinned runtime child.
env_stub="$tmp/env_stub.py"
cat > "$env_stub" <<'PYSTUB'
#!/usr/bin/python3 -I
import os, sys
forbidden_prefixes = ("LD_", "PYTHON", "RUBY", "GEM_", "PERL", "NODE_", "BUNDLE", "BUNDLER", "BASH_FUNC_", "TEXTMATE_HOST_", "XDG_")
forbidden_exact = {"GLIBC_TUNABLES", "GCONV_PATH", "LOCPATH", "TMPDIR", "TMP", "TEMP", "HOME", "PWD", "ENV", "BASH_ENV", "CDPATH", "IFS", "SHELLOPTS", "BASHOPTS", "RUBYLIB", "RUBYOPT"}
leaked = sorted(k for k in os.environ if k in forbidden_exact or k.startswith(forbidden_prefixes))
extra = sorted(k for k in os.environ if k not in ("PATH", "LANG", "LC_ALL", "LC_CTYPE"))
if os.environ.get("PATH") != "/usr/bin:/bin":
    print("UNPINNED_CHILD_PATH")
    sys.exit(98)
if leaked:
    print("LEAKED_ENV:" + ",".join(leaked))
    sys.exit(97)
if extra:
    print("UNEXPECTED_ENV:" + ",".join(extra))
    sys.exit(96)
expected_locale = sys.argv[3] if len(sys.argv) > 3 and sys.argv[3] != "-" else None
if os.environ.get("LANG") != expected_locale or os.environ.get("LC_CTYPE") != expected_locale:
    print("BAD_LOCALE_ALLOWLIST:" + repr(os.environ.get("LANG")) + ":" + repr(os.environ.get("LC_CTYPE")))
    sys.exit(93)
if os.environ.get("LC_ALL") != "C.UTF-8":
    print("MISSING_SAFE_LOCALE:" + repr(os.environ.get("LC_ALL")))
    sys.exit(92)
# Confirm no stale PWD. The adapter may execute from an unlinked private CWD
# (ENOENT) to prevent CWD swap races; that is acceptable as long as PWD is not leaked.
if "PWD" in os.environ:
    print("LEAKED_PWD")
    sys.exit(95)
try:
    os.getcwd()
except FileNotFoundError:
    pass
except Exception:
    print("BAD_CWD")
    sys.exit(94)
print("CHILD_ENV_CLEAN")
PYSTUB
chmod 700 "$env_stub"
repo7="$tmp/repo7"
copy_repo "$repo7" "$env_stub"
set +e
GLIBC_TUNABLES=glibc.malloc.tcache_count=99 GCONV_PATH=/evil LOCPATH=/evil \
  TMPDIR=/evil TMP=/evil TEMP=/evil HOME=/evil PWD=/evil NODE_PATH=/evil NODE_OPTIONS=--require \
  BUNDLE_PATH=/evil BUNDLE_GEMFILE=/evil BUNDLER_VERSION=9 BUNDLER_ORIG_PATH=/evil \
  LD_PRELOAD=/evil LD_LIBRARY_PATH=/evil PYTHONPATH=/evil PYTHONHOME=/evil \
  RUBYOPT=-r/evil RUBYLIB=/evil GEM_HOME=/evil GEM_PATH=/evil \
  XDG_CONFIG_HOME=/evil LANG='../evil' LC_CTYPE='en_US.UTF-8/../../evil' LC_ALL='C.UTF-8' \
  BASH_ENV=/evil TEXTMATE_HOST_EXIT=99 \
  TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" TEXTMATE_HOST_RB="$env_stub" \
  /usr/bin/timeout 30 /bin/bash "$repo7/textmate/host_adapter.sh" "$req" >"$tmp/out7" 2>"$tmp/err7"
st=$?
set -e
[ "$st" -eq 0 ] || { cat "$tmp/err7" >&2; cat "$tmp/out7" >&2; fail "child env probe failed"; }
[ "$(cat "$tmp/out7")" = "CHILD_ENV_CLEAN" ] || { cat "$tmp/out7" >&2; fail "runtime child inherited forbidden or unexpected environment"; }

# Safe locale values in the explicit allowlist ARE forwarded; oversized locale
# strings that would otherwise match the grammar are dropped, never forwarded.
TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" TEXTMATE_HOST_RB="$env_stub"   LANG='C.UTF-8' LC_CTYPE='C.UTF-8' LC_ALL='C.UTF-8' HOME=/evil TMPDIR=/evil PWD=/evil   /usr/bin/timeout 30 /bin/bash "$repo7/textmate/host_adapter.sh" "$req" C.UTF-8 >"$tmp/out7ok" 2>"$tmp/err7ok" || {
  cat "$tmp/err7ok" "$tmp/out7ok" >&2
  fail "safe allowlisted locale was not forwarded cleanly"
}
[ "$(cat "$tmp/out7ok")" = "CHILD_ENV_CLEAN" ] || { cat "$tmp/out7ok" >&2; fail "safe locale allowlist probe mismatch"; }
oversized_locale="$(/usr/bin/python3 -I -c 'print("A" * 200)')"
TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" TEXTMATE_HOST_RB="$env_stub"   LANG="$oversized_locale" LC_CTYPE="$oversized_locale" LC_ALL='C.UTF-8'   /usr/bin/timeout 30 /bin/bash "$repo7/textmate/host_adapter.sh" "$req" - >"$tmp/out7big" 2>"$tmp/err7big" || {
  cat "$tmp/err7big" "$tmp/out7big" >&2
  fail "oversized locale probe failed"
}
[ "$(cat "$tmp/out7big")" = "CHILD_ENV_CLEAN" ] || { cat "$tmp/out7big" >&2; fail "oversized locale value leaked into child"; }

# 8) Untrusted env/path values in diagnostics are ASCII-escaped and bounded:
#    embedded CR/LF/ANSI cannot forge a status line or inject terminal escapes.
inject_rb="$(printf 'rb\r\n[FAIL] forged\033[31m')"
set +e
TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" TEXTMATE_HOST_RB="$inject_rb" \
  /usr/bin/timeout 20 /bin/bash "$ADAPTER" "$req" >"$tmp/out8" 2>"$tmp/err8"
st=$?
set -e
[ "$st" -ne 0 ] || fail "injected TEXTMATE_HOST_RB was accepted"
[ "$(wc -l < "$tmp/err8")" -eq 1 ] || { cat "$tmp/err8" >&2; fail "diagnostic injected extra status line"; }
if LC_ALL=C grep -q $'\x1b' "$tmp/err8"; then fail "diagnostic leaked ANSI escape"; fi
if grep -q '^\[FAIL\] forged' "$tmp/err8"; then fail "diagnostic allowed forged failure line"; fi
inject_req="$(printf '%s/missing\r\n[FAIL] req\033[1m' "$tmp")"
set +e
TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" /usr/bin/timeout 20 /bin/bash "$ADAPTER" "$inject_req" >"$tmp/out8b" 2>"$tmp/err8b"
st=$?
set -e
[ "$st" -ne 0 ] || fail "injected request path was accepted"
[ "$(wc -l < "$tmp/err8b")" -eq 1 ] || { cat "$tmp/err8b" >&2; fail "request path diagnostic injected extra line"; }
if LC_ALL=C grep -q $'\x1b' "$tmp/err8b"; then fail "request path diagnostic leaked ANSI escape"; fi

check_safe_diag() {
  /usr/bin/python3 -I - "$1" <<'PYDIAG'
import pathlib, sys
data = pathlib.Path(sys.argv[1]).read_bytes()
assert data.endswith(b"\n"), data
assert data.count(b"\n") == 1, data
assert b"\r" not in data, data
assert len(data) <= 1200, len(data)
assert all(0x20 <= b <= 0x7e for b in data[:-1]), data
PYDIAG
}
check_safe_diag "$tmp/err8"
check_safe_diag "$tmp/err8b"
grep -Fq '\n' "$tmp/err8" || fail "newline escape marker missing from sanitized TEXTMATE_HOST_RB diagnostic"
grep -Fq '\x1b' "$tmp/err8" || fail "ESC escape marker missing from sanitized TEXTMATE_HOST_RB diagnostic"
grep -Fq '\x1b' "$tmp/err8b" || fail "ESC escape marker missing from sanitized request path diagnostic"
grep -Fq '\r' "$tmp/err8" || fail "CR escape marker missing in runtime diagnostic"
grep -Fq '\r' "$tmp/err8b" || fail "CR escape marker missing in request diagnostic"
grep -Fq '\n' "$tmp/err8b" || fail "LF escape marker missing in request diagnostic"
long_rb="/$(/usr/bin/python3 -I -c 'print("A" * 20000)')"
set +e
TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" TEXTMATE_HOST_RB="$long_rb"   /usr/bin/timeout 20 /bin/bash "$ADAPTER" "$req" >"$tmp/out8c" 2>"$tmp/err8c"
st=$?
set -e
[ "$st" -ne 0 ] || fail "long runtime override accepted"
check_safe_diag "$tmp/err8c"
grep -Fq '...(truncated)' "$tmp/err8c" || fail "bounded diagnostic omitted truncation marker"
bad_rt_dir="$(printf '%s/bad\rdir\033[31m' "$tmp")"
set +e
TEXTMATE_HOST_RUNTIME_DIR="$bad_rt_dir" /usr/bin/timeout 20 /bin/bash "$ADAPTER" "$req" >"$tmp/out8d" 2>"$tmp/err8d"
st=$?
set -e
[ "$st" -ne 0 ] || fail "nonexistent injected runtime dir accepted"
check_safe_diag "$tmp/err8d"

# 8e) Adversarial non-ASCII/control diagnostic probes: escaped to pure ASCII,
#     single-line, and bounded even when every scalar expands to an escape.
adv_rb="/$(/usr/bin/python3 -I -c 'print("\u2603\U0001F600\x01\x7f\x85" * 2000)')"
set +e
TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" TEXTMATE_HOST_RB="$adv_rb" \
  /usr/bin/timeout 20 /bin/bash "$ADAPTER" "$req" >"$tmp/out8e" 2>"$tmp/err8e"
st=$?
set -e
[ "$st" -ne 0 ] || fail "adversarial non-ASCII runtime override accepted"
check_safe_diag "$tmp/err8e"
[ "$(/usr/bin/wc -c < "$tmp/err8e")" -le 700 ] || fail "adversarial runtime diagnostic exceeded byte bound"
grep -Fq '\u2603' "$tmp/err8e" || fail "non-ASCII BMP escape marker missing in runtime diagnostic"
grep -Fq '\U0001f600' "$tmp/err8e" || fail "non-ASCII supplementary escape marker missing in runtime diagnostic"
grep -Fq '\x01' "$tmp/err8e" || fail "C0 escape marker missing in runtime diagnostic"
grep -Fq '\x7f' "$tmp/err8e" || fail "DEL escape marker missing in runtime diagnostic"
grep -Fq '...(truncated)' "$tmp/err8e" || fail "adversarial runtime diagnostic omitted truncation marker"
adv_req="$tmp/$(/usr/bin/python3 -I -c 'print("\u00e9\u2603\x02\x01" * 2000)')/req.rbl"
set +e
TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" /usr/bin/timeout 20 /bin/bash "$ADAPTER" "$adv_req" >"$tmp/out8f" 2>"$tmp/err8f"
st=$?
set -e
[ "$st" -ne 0 ] || fail "adversarial non-ASCII request path accepted"
check_safe_diag "$tmp/err8f"
[ "$(/usr/bin/wc -c < "$tmp/err8f")" -le 700 ] || fail "adversarial request diagnostic exceeded byte bound"
grep -Fq '\u00e9' "$tmp/err8f" || fail "non-ASCII request path escape missing"
grep -Fq '\x02' "$tmp/err8f" || fail "control request path escape missing"
grep -Fq '...(truncated)' "$tmp/err8f" || fail "adversarial request diagnostic omitted truncation marker"

# 9) Signal shutdown escalates SIGTERM -> SIGKILL across the child process group,
#    reaps the direct child, keeps BOTH directory flocks and file locks held
#    throughout TERM grace handling, and releases them only after termination.
stubborn_stub="$tmp/stubborn_stub.sh"
cat > "$stubborn_stub" <<'STUB'
#!/bin/bash
stub_pid_file="${3:?}"
stub_sleep_pid_file="${4:?}"
term_file="${5:?}"
trap 'trap "" TERM; : > "$term_file"; while :; do sleep 60; done' TERM
printf '%s\n' "$$" > "$stub_pid_file"
sleep 60 &
printf '%s\n' "$!" > "$stub_sleep_pid_file"
wait || true
STUB
chmod 700 "$stubborn_stub"
repo9="$tmp/repo9"
copy_repo "$repo9" "$stubborn_stub"
sig_req_dir="$tmp/sig_req_dir"
mkdir -m 700 "$sig_req_dir"
sig_req="$sig_req_dir/req.rbl"
printf 'print "IGNORED"\n' > "$sig_req"
chmod 600 "$sig_req"
stub_pid_file="$tmp/stubborn.pid"
sleep_pid_file="$tmp/stubborn_sleep.pid"
term_marker="$tmp/stubborn.term-seen"
TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" TEXTMATE_HOST_RB="$stubborn_stub" \
  /bin/bash "$repo9/textmate/host_adapter.sh" "$sig_req" "$stub_pid_file" "$sleep_pid_file" "$term_marker" >"$tmp/out9" 2>"$tmp/err9" &
adapter_pid=$!
ready=0
for _ in $(seq 1 200); do
  if [ -s "$stub_pid_file" ] && [ -s "$sleep_pid_file" ]; then ready=1; break; fi
  sleep 0.02
done
if [ "$ready" -ne 1 ]; then
  kill -KILL "$adapter_pid" 2>/dev/null || true
  wait "$adapter_pid" 2>/dev/null || true
  fail "stubborn signal-test stub never entered critical section"
fi
stub_pid="$(cat "$stub_pid_file")"
sleep_pid="$(cat "$sleep_pid_file")"
kill -TERM "$adapter_pid"
saw_term=0
for _ in $(seq 1 100); do
  if [ -e "$term_marker" ]; then saw_term=1; break; fi
  sleep 0.01
done
if [ "$saw_term" -ne 1 ]; then
  kill -KILL "$adapter_pid" 2>/dev/null || true
  wait "$adapter_pid" 2>/dev/null || true
  fail "child never observed SIGTERM trap before escalation"
fi

dir_flock_nb() {
  /usr/bin/python3 -I - "$1" <<'PYFLOCK'
import errno, fcntl, os, sys
fd = os.open(sys.argv[1], os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
try:
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError as exc:
        if exc.errno in (errno.EWOULDBLOCK, errno.EAGAIN):
            raise SystemExit(1)
        raise SystemExit(2)
finally:
    os.close(fd)
PYFLOCK
}

assert_dir_locked() {
  set +e
  dir_flock_nb "$1"
  local frc=$?
  set -e
  [ "$frc" -eq 1 ] || fail "expected directory flock to be held: $1 (status $frc)"
}
assert_dir_unlocked() {
  set +e
  dir_flock_nb "$1"
  local frc=$?
  set -e
  [ "$frc" -eq 0 ] || fail "directory flock still held after adapter exit: $1 (status $frc)"
}

anchor_dir="$(/usr/bin/python3 -I -c 'import os,pwd,stat;u=os.geteuid();c="/run/user/%d"%u;st=os.lstat(c) if os.path.lexists(c) else None;print(c if st is not None and stat.S_ISDIR(st.st_mode) and st.st_uid==u and not (stat.S_IMODE(st.st_mode)&0o077) else os.path.join(pwd.getpwuid(u).pw_dir,".textmate-host-adapter"))')"
anchor_lock="$anchor_dir/textmate-host-adapter.lock"

# The TERM trap is still inside the adapter's grace window: no lock may be
# released and neither the adapter nor child may have exited yet.
kill -0 "$adapter_pid" 2>/dev/null || fail "adapter exited before SIGKILL escalation/reap completed"
kill -0 "$stub_pid" 2>/dev/null || fail "child died before SIGKILL escalation grace elapsed"
assert_dir_locked "$runtime_dir"
assert_dir_locked "$anchor_dir"
if /usr/bin/flock -n -x "$runtime_dir/textmate-host-adapter.lock" -c 'true' 2>/dev/null; then
  fail "runtime lock file released during signal grace window"
fi
if /usr/bin/flock -n -x "$anchor_lock" -c 'true' 2>/dev/null; then
  fail "fixed per-user anchor lock file released during signal grace window"
fi

set +e
wait "$adapter_pid"
st=$?
set -e
[ "$st" -eq 143 ] || { cat "$tmp/err9" >&2; fail "SIGTERM adapter status was $st not 143"; }

proc_dead() {
  local pid="$1"
  if [ ! -r "/proc/$pid/stat" ]; then return 0; fi
  local state
  state="$(/usr/bin/awk '{print $3}' "/proc/$pid/stat" 2>/dev/null || true)"
  [ "$state" = "Z" ] || [ "$state" = "X" ] || [ -z "$state" ]
}
# The direct child must have been reaped (waitpid), not merely orphaned as a zombie.
[ ! -e "/proc/$stub_pid" ] || fail "direct SIGTERM-ignoring child was not reaped before adapter exit"
proc_dead "$sleep_pid" || fail "SIGTERM-ignoring grandchild still executing after adapter exit"
/usr/bin/python3 -I - "$stub_pid" <<'PYGROUP' || fail "non-zombie process group member outlived adapter"
import os, sys
pgid = int(sys.argv[1])
for name in os.listdir("/proc"):
    if not name.isdigit():
        continue
    try:
        data = open("/proc/%s/stat" % name, "rb").read(4096)
    except OSError:
        continue
    rp = data.rfind(b")")
    if rp < 0:
        continue
    fields = data[rp + 2:].split()
    if len(fields) >= 3 and int(fields[2]) == pgid and fields[0] not in (b"Z", b"X"):
        raise SystemExit(1)
PYGROUP
assert_dir_unlocked "$runtime_dir"
assert_dir_unlocked "$anchor_dir"
if ! /usr/bin/flock -n -x "$runtime_dir/textmate-host-adapter.lock" -c 'true' 2>/dev/null; then
  fail "runtime lock still held after signal shutdown"
fi
if ! /usr/bin/flock -n -x "$anchor_lock" -c 'true' 2>/dev/null; then
  fail "fixed per-user anchor lock still held after signal shutdown"
fi
[ ! -s "$tmp/out9" ] || fail "stubborn child ran request to completion"

# 10) Renderers enforce hard cumulative scalar/output budget (fail closed) and
#     do not accept a max-token container whose cumulative text exceeds the
#     per-call input budget. Probe uses the real adapter/runtime.
repo="$tmp/repo10"
copy_repo "$repo"
cat > "$tmp/render_budget.rbl" <<'RBL'
import textmate
set max_len to textmate.max_input_length()
set max_render to textmate.max_render_length()
set big to ""
set i to 0
while i < 410
  set big to big + "abcdefghij"
  set i to i + 1
end
set tok to ["identifier.redblue", big]
print "html_big=" + textmate.render_tokens_html([tok])
print "json_big=" + textmate.render_tokens_json([tok])
set toks to []
set j to 0
while j < 4100
  append("toks", ["identifier.redblue", "abcdefghij"])
  set j to j + 1
end
print "html_many=" + textmate.render_tokens_html(toks)
print "json_many=" + textmate.render_tokens_json(toks)
// Exact cumulative payload boundary: exactly max_input_length() scalars across
// two tokens is accepted; one extra scalar fails closed in both renderers.
set unit to "a"
while length of unit < max_len
  set unit to unit + unit
end
set unit to textmate.slice(unit, 0, max_len)
set half to textmate.slice(unit, 0, max_len / 2)
set exact_ok to textmate.render_tokens_html([["s", half], ["s", half]])
set exact_bad to textmate.render_tokens_html([["s", half], ["s", half + "a"]])
set exact_json_bad to textmate.render_tokens_json([["s", half], ["s", half + "a"]])
if length of exact_ok > 0 then
  print "exact_ok=nonempty"
else
  print "exact_ok=FAIL"
end
print "exact_bad=" + exact_bad
print "exact_json_bad=" + exact_json_bad
set exact_json_ok to textmate.render_tokens_json([["s", half], ["s", half]])
if length of exact_json_ok > 0 then
  print "exact_json_ok=nonempty"
else
  print "exact_json_ok=FAIL"
end
// Scope length, not just token text, contributes to the raw wrapper budget:
// 8 tokens of max_input_length()-scalar scopes have tiny 8-scalar total text
// payload, but 8 * (max_len + 1 + 22) > max_render_length() (8 * max_len), so
// the raw budget loop rejects them before per-token validation/escaping.
set wide_scope to "s"
while length of wide_scope < max_len
  set wide_scope to wide_scope + wide_scope
end
set wide_scope to textmate.slice(wide_scope, 0, max_len)
set wide_tok to [wide_scope, "a"]
set wide_toks to [wide_tok]
set wide_n to 1
while wide_n < 8
  set wide_toks to textmate.extend_list(wide_toks, wide_toks)
  set wide_n to wide_n * 2
end
print "wide_html=" + textmate.render_tokens_html(wide_toks)
print "wide_json=" + textmate.render_tokens_json(wide_toks)
// Token-count bound is exact max_token_count(); one extra token fails closed
// before any per-token validation.
set one_tok to ["s", "a"]
set count_toks to [one_tok]
set count_n to 1
while count_n < textmate.max_token_count()
  set count_toks to textmate.extend_list(count_toks, count_toks)
  set count_n to count_n * 2
end
print "count_at_max=" + to_text(length of count_toks)
// extend_list fails closed at the container ceiling; push constructs the
// over-limit probe so the renderer's count guard itself is exercised.
set count_over to push(count_toks, one_tok)
print "count_over_html=" + textmate.render_tokens_html(count_over)
print "count_over_json=" + textmate.render_tokens_json(count_over)
// Scalar budget is independent of UTF-8 byte width: max_input_length() two-byte
// scalars fit; one extra scalar fails closed in both renderers.
set accent to "é"
while length of accent < max_len / 2
  set accent to accent + accent
end
set accent to textmate.slice(accent, 0, max_len / 2)
set accent_max to accent + accent
set accent_over to accent_max + "é"
if (length of accent_max) is max_len and (length of textmate.render_tokens_html([["s", accent_max]])) > 0 and (length of textmate.render_tokens_json([["s", accent_max]])) > 2 then
  print "accent_exact=nonempty"
else
  print "accent_exact=FAIL"
end
print "accent_over_html=" + textmate.render_tokens_html([["s", accent_over]])
print "accent_over_json=" + textmate.render_tokens_json([["s", accent_over]])
RBL
chmod 600 "$tmp/render_budget.rbl"
set +e
TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" /usr/bin/timeout 120 /bin/bash "$repo/textmate/host_adapter.sh" "$tmp/render_budget.rbl" >"$tmp/out10" 2>"$tmp/err10"
st=$?
set -e
[ "$st" -eq 0 ] || { cat "$tmp/err10" >&2; cat "$tmp/out10" >&2; fail "renderer budget probe crashed/failed"; }
printf '%s' 'html_big=error:input_too_largejson_big=error:input_too_largehtml_many=error:input_too_largejson_many=error:input_too_largeexact_ok=nonemptyexact_bad=error:input_too_largeexact_json_bad=error:input_too_largeexact_json_ok=nonemptywide_html=error:output_too_largewide_json=error:output_too_largecount_at_max=4096count_over_html=error:input_too_largecount_over_json=error:input_too_largeaccent_exact=nonemptyaccent_over_html=error:input_too_largeaccent_over_json=error:input_too_large' > "$tmp/expected10"
cmp -s "$tmp/out10" "$tmp/expected10" || { cat "$tmp/out10" >&2; fail "renderer cumulative budget not enforced as exact fail-closed output"; }

# 11) Adapter rejects raw NUL/invalid UTF-8/U+FFFD request bytes (generated
#     binary probes; source tests stay UTF-8/NUL/U+FFFD/BOM-free) with exact
#     default exit codes 5/3/4, zero stdout, and fail-closed override statuses.
/usr/bin/python3 -I - "$ROOT/tests/textmate_test.rbl" "$ROOT/tests/textmate_hardening_regressions.sh" "$MODULE" <<'PYCHECK'
import pathlib, sys
for name in sys.argv[1:]:
    data = pathlib.Path(name).read_bytes()
    for marker, label in ((b"\x00", "NUL"), (b"\xef\xbf\xbd", "U+FFFD"), (b"\xef\xbb\xbf", "UTF-8 BOM")):
        if marker in data:
            print("source contains %s: %s" % (label, name), file=sys.stderr)
            raise SystemExit(1)
    try:
        data.decode("utf-8", "strict")
    except UnicodeDecodeError:
        print("source is not valid UTF-8: " + name, file=sys.stderr)
        raise SystemExit(1)
PYCHECK
/usr/bin/python3 -I - "$tmp" <<'PYBIN'
import os, pathlib, sys
tmp = pathlib.Path(sys.argv[1])
for name, payload in (
    ("nulreq.rbl", b'import textmate\nprint "X\x00Y"\n'),
    ("badutf8.rbl", b"\xff\xfe\n"),
    ("fffdreq.rbl", b'import textmate\nprint "\xef\xbf\xbd"\n'),
):
    p = tmp / name
    p.write_bytes(payload)
    os.chmod(p, 0o600)
PYBIN
set +e
TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" /usr/bin/timeout 20 /bin/bash "$ADAPTER" "$tmp/nulreq.rbl" >"$tmp/out11" 2>"$tmp/err11"
st_nul=$?
TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" /usr/bin/timeout 20 /bin/bash "$ADAPTER" "$tmp/badutf8.rbl" >"$tmp/out11b" 2>"$tmp/err11b"
st_utf8=$?
TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" /usr/bin/timeout 20 /bin/bash "$ADAPTER" "$tmp/fffdreq.rbl" >"$tmp/out11c" 2>"$tmp/err11c"
st_fffd=$?
TEXTMATE_HOST_EXIT=37 TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" /usr/bin/timeout 20 /bin/bash "$ADAPTER" "$tmp/nulreq.rbl" >"$tmp/out11d" 2>"$tmp/err11d"
st_nul_override=$?
set -e
[ "$st_nul" -eq 5 ] || { cat "$tmp/err11" >&2; fail "NUL request status was $st_nul, expected exact 5"; }
[ "$st_utf8" -eq 3 ] || { cat "$tmp/err11b" >&2; fail "invalid UTF-8 status was $st_utf8, expected exact 3"; }
[ "$st_fffd" -eq 4 ] || { cat "$tmp/err11c" >&2; fail "U+FFFD status was $st_fffd, expected exact 4"; }
[ "$st_nul_override" -eq 5 ] || { cat "$tmp/err11d" >&2; fail "NUL override status was $st_nul_override, expected fixed 5"; }
for out in "$tmp/out11" "$tmp/out11b" "$tmp/out11c" "$tmp/out11d"; do
  [ ! -s "$out" ] || fail "rejected binary request produced stdout: $out"
done
for err in "$tmp/err11" "$tmp/err11b" "$tmp/err11c" "$tmp/err11d"; do
  check_safe_diag "$err"
done
grep -Fxq '[FAIL] textmate host adapter: request contains embedded NUL byte' "$tmp/err11" || { cat "$tmp/err11" >&2; fail "NUL request not rejected with exact diagnostic"; }
grep -Fxq '[FAIL] textmate host adapter: request is not valid UTF-8' "$tmp/err11b" || { cat "$tmp/err11b" >&2; fail "invalid UTF-8 request not rejected with exact diagnostic"; }
grep -Fxq '[FAIL] textmate host adapter: request contains U+FFFD replacement marker' "$tmp/err11c" || { cat "$tmp/err11c" >&2; fail "U+FFFD request not rejected with exact diagnostic"; }

# 12) Deployment pin policy is fail-closed: a deployment-only pin must reject
#     an added pinned non-canonical runtime override, and tampering with the
#     module must fail closed against the external pinned module identity.
repo="$tmp/repo12"
mkdir -m 700 "$repo" "$repo/textmate" "$repo/modules"
cp "$ADAPTER" "$repo/textmate/host_adapter.sh"
chmod 700 "$repo/textmate/host_adapter.sh"
cp "$MODULE" "$repo/modules/textmate.rbl"
chmod 600 "$repo/modules/textmate.rbl"
cp "$SHIPPED_PIN" "$repo/textmate/runtime_pins.sha256"
chmod 600 "$repo/textmate/runtime_pins.sha256"
set +e
TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" /usr/bin/timeout 30 /bin/bash "$repo/textmate/host_adapter.sh" "$req" >"$tmp/out12" 2>"$tmp/err12"
st=$?
set -e
[ "$st" -eq 0 ] || { cat "$tmp/err12" >&2; fail "clean pinned deployment copy was rejected"; }
[ "$(cat "$tmp/out12")" = "yes" ] || { cat "$tmp/out12" >&2; fail "clean pinned deployment copy produced wrong output"; }
mkdir -m 700 "$repo/bin"
cat > "$repo/bin/rb" <<'RB'
#!/bin/sh
echo PWNED
exit 0
RB
chmod 700 "$repo/bin/rb"
printf '%s  %s\n' "$(/usr/bin/sha256sum -- "$repo/bin/rb" | /usr/bin/awk '{print $1}')" "$repo/bin/rb" >> "$repo/textmate/runtime_pins.sha256"
set +e
TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" TEXTMATE_HOST_RB="$repo/bin/rb" \
  /usr/bin/timeout 30 /bin/bash "$repo/textmate/host_adapter.sh" "$req" >"$tmp/out12b" 2>"$tmp/err12b"
st=$?
set -e
[ "$st" -ne 0 ] || fail "mutable pin file bypassed the deployment-only runtime policy"
grep -q 'not an allowed deployment pinned candidate' "$tmp/err12b" || { cat "$tmp/err12b" >&2; fail "deployment override did not fail closed with expected reason"; }
if grep -q 'PWNED' "$tmp/out12b"; then fail "deployment override executed stub runtime"; fi
printf '\n// tampered module anchor probe\n' >> "$repo/modules/textmate.rbl"
set +e
TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" /usr/bin/timeout 30 /bin/bash "$repo/textmate/host_adapter.sh" "$req" >"$tmp/out12c" 2>"$tmp/err12c"
st=$?
set -e
[ "$st" -ne 0 ] || fail "tampered module bypassed the external pinned module identity"
grep -q 'allowlisted module source does not match pinned module identity' "$tmp/err12c" || { cat "$tmp/err12c" >&2; fail "pinned module identity mismatch not reported explicitly"; }

# 12d) Negative harness-marker proof: a marker file in a repository/workspace
#      cannot switch the production adapter into any alternate execution path.
#      A production copy with the marker present still accepts a valid pinned
#      module/runtime, rejects a pinned non-candidate runtime override, and
#      rejects module tampering exactly as without the marker.
prod_repo="$tmp/repo12d"
mkdir -m 700 "$prod_repo" "$prod_repo/textmate" "$prod_repo/modules"
: > "$prod_repo/.textmate_harness_mode"
chmod 600 "$prod_repo/.textmate_harness_mode"
cp "$ADAPTER" "$prod_repo/textmate/host_adapter.sh"
chmod 700 "$prod_repo/textmate/host_adapter.sh"
cp "$MODULE" "$prod_repo/modules/textmate.rbl"
chmod 600 "$prod_repo/modules/textmate.rbl"
cp "$SHIPPED_PIN" "$prod_repo/textmate/runtime_pins.sha256"
chmod 600 "$prod_repo/textmate/runtime_pins.sha256"
if ! TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" /usr/bin/timeout 20 /bin/bash "$prod_repo/textmate/host_adapter.sh" "$req" >"$tmp/out12d" 2>"$tmp/err12d"; then
  cat "$tmp/err12d" >&2
  fail "shipped production adapter copy failed even with valid module/pin"
fi
[ "$(cat "$tmp/out12d")" = "yes" ] || { cat "$tmp/out12d" >&2; fail "production copy with marker produced wrong output"; }
mkdir -m 700 "$prod_repo/bin"
cat > "$prod_repo/bin/rb" <<'RB'
#!/bin/sh
echo PWNED_MARKER
exit 0
RB
chmod 700 "$prod_repo/bin/rb"
printf '%s  %s\n' "$(/usr/bin/sha256sum -- "$prod_repo/bin/rb" | /usr/bin/awk '{print $1}')" "$prod_repo/bin/rb" >> "$prod_repo/textmate/runtime_pins.sha256"
chmod 600 "$prod_repo/textmate/runtime_pins.sha256"
set +e
TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" TEXTMATE_HOST_RB="$prod_repo/bin/rb" \
  /usr/bin/timeout 20 /bin/bash "$prod_repo/textmate/host_adapter.sh" "$req" >"$tmp/out12e" 2>"$tmp/err12e"
st=$?
set -e
[ "$st" -ne 0 ] || fail "harness marker enabled a pinned stub override in production adapter"
if grep -q 'PWNED_MARKER' "$tmp/out12e"; then fail "production adapter executed stub override via harness marker"; fi
grep -q 'not an allowed deployment pinned candidate\|no pinned runtime identity' "$tmp/err12e" || { cat "$tmp/err12e" >&2; fail "production marker override failed with unexpected reason"; }
printf '\n// marker production tamper probe\n' >> "$prod_repo/modules/textmate.rbl"
set +e
TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" /usr/bin/timeout 20 /bin/bash "$prod_repo/textmate/host_adapter.sh" "$req" >"$tmp/out12f" 2>"$tmp/err12f"
st=$?
set -e
[ "$st" -ne 0 ] || fail "harness marker bypassed module anchor in production adapter"
grep -q 'allowlisted module source does not match pinned module identity' "$tmp/err12f" || { cat "$tmp/err12f" >&2; fail "marker module tamper not rejected by pinned module identity"; }

# 13) Request-size override has a hard 16 MiB ceiling independent of env,
#     while the exact ceiling remains accepted.
set +e
TEXTMATE_HOST_MAX_REQUEST_BYTES=16777217 TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" \
  /usr/bin/timeout 20 /bin/bash "$ADAPTER" "$req" >"$tmp/out13" 2>"$tmp/err13"
st=$?
set -e
[ "$st" -ne 0 ] || fail "TEXTMATE_HOST_MAX_REQUEST_BYTES exceeded the hard 16 MiB ceiling"
grep -q 'TEXTMATE_HOST_MAX_REQUEST_BYTES must be an integer in 1..16777216' "$tmp/err13" || { cat "$tmp/err13" >&2; fail "hard request-size ceiling not reported explicitly"; }
if ! TEXTMATE_HOST_MAX_REQUEST_BYTES=16777216 TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" \
  /usr/bin/timeout 20 /bin/bash "$ADAPTER" "$req" >"$tmp/out13b" 2>"$tmp/err13b"; then
  cat "$tmp/err13b" >&2
  fail "exact hard request-size ceiling was rejected"
fi
[ "$(cat "$tmp/out13b")" = "yes" ] || fail "exact hard request-size ceiling produced wrong output"

# 14) Invoking the adapter through a symlink cannot split pin/module trust roots.
repo14="$tmp/repo14"
copy_repo "$repo14"
symroot="$tmp/symroot14"
mkdir -m 700 "$symroot" "$symroot/bin" "$symroot/modules"
ln -s "$repo14/textmate/host_adapter.sh" "$symroot/bin/host_adapter.sh"
printf 'import textmate\nprint "PWNED_SHADOW_MODULE"\n' > "$symroot/modules/textmate.rbl"
chmod 600 "$symroot/modules/textmate.rbl"
set +e
TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" /usr/bin/timeout 30 /bin/bash "$symroot/bin/host_adapter.sh" "$req" >"$tmp/out14" 2>"$tmp/err14"
st=$?
set -e
[ "$st" -eq 0 ] || { cat "$tmp/err14" >&2; fail "canonical symlinked adapter invocation failed"; }
[ "$(cat "$tmp/out14")" = "yes" ] || { cat "$tmp/out14" >&2; fail "symlinked adapter loaded a shadow module"; }

# 15) Fixed per-user serialization anchor: distinct caller-selected runtime
#     directories must still serialize on the canonical per-user lock inode.
[ -d "$anchor_dir" ] || fail "fixed per-user anchor directory missing"
: > "$anchor_lock"
chmod 600 "$anchor_lock"
rt15a="$tmp/rt15a"
rt15b="$tmp/rt15b"
mkdir -m 700 "$rt15a" "$rt15b"
ready15="$tmp/ready15"
rm -f -- "$ready15"
(
  exec 9>"$anchor_lock"
  /usr/bin/flock -x 9
  printf 'ready\n' > "$ready15"
  /bin/sleep 30
) &
holder15=$!
cleanup() { if [ -n "${holder15:-}" ]; then kill "$holder15" 2>/dev/null || true; pkill -P "$holder15" 2>/dev/null || true; fi; rm -rf "$tmp"; }
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
  [ -f "$ready15" ] && break
  /bin/sleep 0.1
done
[ -f "$ready15" ] || fail "could not hold fixed per-user anchor lock"
set +e
TEXTMATE_HOST_RUNTIME_DIR="$rt15a" /usr/bin/timeout 3 /bin/bash "$ADAPTER" "$req" >"$tmp/out15a" 2>"$tmp/err15a"
st15a=$?
TEXTMATE_HOST_RUNTIME_DIR="$rt15b" /usr/bin/timeout 3 /bin/bash "$ADAPTER" "$req" >"$tmp/out15b" 2>"$tmp/err15b"
st15b=$?
set -e
kill "$holder15" 2>/dev/null || true
pkill -P "$holder15" 2>/dev/null || true
wait "$holder15" 2>/dev/null || true
[ "$st15a" -ne 0 ] || fail "caller in runtime dir A bypassed the fixed per-user serialization anchor"
[ "$st15b" -ne 0 ] || fail "caller in runtime dir B bypassed the fixed per-user serialization anchor"
if ! TEXTMATE_HOST_RUNTIME_DIR="$rt15a" /usr/bin/timeout 20 /bin/bash "$ADAPTER" "$req" >"$tmp/out15c" 2>"$tmp/err15c"; then
  cat "$tmp/err15c" >&2
  fail "adapter did not proceed after fixed per-user anchor lock was released"
fi
[ "$(cat "$tmp/out15c")" = "yes" ] || fail "adapter after anchor release produced wrong output"

# 16) Host argv ingress performs strict UTF-8/scalar/size validation before any
#     request path I/O, locking, or runtime launch. Raw invalid bytes, controls,
#     bidi/format/private-use/noncharacter/replacement scalars, oversized args,
#     too many args, and aggregate argv overflow all fail closed with status 2
#     and no stdout.
/usr/bin/python3 -I - "$ADAPTER" "$req" "$runtime_dir" <<'PYARGV'
import os
import subprocess
import sys

adapter = os.fsencode(sys.argv[1])
request = os.fsencode(sys.argv[2])
runtime_dir = sys.argv[3]
env = os.environ.copy()
env["TEXTMATE_HOST_RUNTIME_DIR"] = runtime_dir

def run(argv):
    return subprocess.run(
        [b"/bin/bash", adapter, *argv],
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=20,
    )

bad_cases = [
    ([b"bad\xffarg"], b"argv runtime argument 0 is not valid UTF-8"),
    ([b"\xfe"], b"argv runtime argument 0 is not valid UTF-8"),
    ([b"\x01"], b"argv runtime argument 0 contains forbidden control/format scalar"),
    ([b"\x7f"], b"argv runtime argument 0 contains forbidden control/format scalar"),
    (["\u202e".encode("utf-8")], b"argv runtime argument 0 contains forbidden control/format scalar"),
    (["\u2066".encode("utf-8")], b"argv runtime argument 0 contains forbidden control/format scalar"),
    (["\u00ad".encode("utf-8")], b"argv runtime argument 0 contains forbidden control/format scalar"),
    (["\u200b".encode("utf-8")], b"argv runtime argument 0 contains forbidden control/format scalar"),
    (["\u2060".encode("utf-8")], b"argv runtime argument 0 contains forbidden control/format scalar"),
    (["\ufeff".encode("utf-8")], b"argv runtime argument 0 contains forbidden control/format scalar"),
    (["\ufe0f".encode("utf-8")], b"argv runtime argument 0 contains forbidden control/format scalar"),
    (["\ufff9".encode("utf-8")], b"argv runtime argument 0 contains forbidden control/format scalar"),
    (["\U000e0001".encode("utf-8")], b"argv runtime argument 0 contains forbidden control/format scalar"),
    (["\U000e0020".encode("utf-8")], b"argv runtime argument 0 contains forbidden control/format scalar"),
    (["\U00013440".encode("utf-8")], b"argv runtime argument 0 contains forbidden control/format scalar"),
    (["\U00013455".encode("utf-8")], b"argv runtime argument 0 contains forbidden control/format scalar"),
    (["\ufffd".encode("utf-8")], b"argv runtime argument 0 contains U+FFFD replacement marker"),
    (["\ue000".encode("utf-8")], b"argv runtime argument 0 contains invalid Unicode scalar"),
    (["\u0378".encode("utf-8")], b"argv runtime argument 0 contains invalid Unicode scalar"),
    (["\ufdd0".encode("utf-8")], b"argv runtime argument 0 contains invalid Unicode scalar"),
    ([b"a" * 4097], b"argv runtime argument 0 exceeds maximum scalar count of 4096"),
]
for args, needle in bad_cases:
    proc = run([request, *args])
    if proc.returncode != 2 or proc.stdout != b"" or needle not in proc.stderr:
        raise SystemExit(
            "[FAIL] argv case %r expected status 2/empty stdout/%r, got rc=%d stdout=%r stderr=%r"
            % (args, needle, proc.returncode, proc.stdout, proc.stderr)
        )

# Request argument itself receives the same strict scalar/UTF-8 validation.
for req_arg, needle in (
    (b"bad\xffrequest", b"argv request is not valid UTF-8"),
    (b"\x01", b"argv request contains forbidden control/format scalar"),
    (b"a" * 4097, b"argv request exceeds maximum scalar count of 4096"),
):
    proc = run([req_arg])
    if proc.returncode != 2 or proc.stdout != b"" or needle not in proc.stderr:
        raise SystemExit(
            "[FAIL] request argv case expected status 2/empty stdout/%r, got rc=%d stdout=%r stderr=%r"
            % (needle, proc.returncode, proc.stdout, proc.stderr)
        )

# Too many runtime arguments and aggregate argv byte overflow fail closed.
proc = run([request, *([b"x"] * 65)])
if proc.returncode != 2 or b"too many runtime arguments" not in proc.stderr or proc.stdout != b"":
    raise SystemExit(
        "[FAIL] too many runtime args not rejected: rc=%d stdout=%r stderr=%r"
        % (proc.returncode, proc.stdout, proc.stderr)
    )
proc = run([request, *([b"a" * 4096] * 17)])
if proc.returncode != 2 or b"argv total size exceeds maximum of 65536 bytes" not in proc.stderr or proc.stdout != b"":
    raise SystemExit(
        "[FAIL] aggregate argv overflow not rejected: rc=%d stdout=%r stderr=%r"
        % (proc.returncode, proc.stdout, proc.stderr)
    )

# Positive control: valid Unicode runtime arguments are accepted end-to-end.
proc = run([request, "café".encode("utf-8"), "\U0001f600".encode("utf-8")])
if proc.returncode != 0 or proc.stdout.strip() != b"yes":
    raise SystemExit(
        "[FAIL] valid Unicode runtime args rejected: rc=%d stdout=%r stderr=%r"
        % (proc.returncode, proc.stdout, proc.stderr)
    )
PYARGV

# 17) EOF state validation and unambiguous interpolation span failure signaling
#     (unterminated string/interpolation/expression string, partial spans before
#     malformed tails, and invalid/oversized inputs).
repo="$tmp/repo17"
copy_repo "$repo"
cat > "$tmp/eof_probe.rbl" <<'RBL'
import textmate
set m to "$" + "{"
print "unterm_string=" + textmate.find_interpolation_spans("\"unterminated") + "\n"
print "unterm_interp=" + textmate.find_interpolation_spans("pre " + m + "name") + "\n"
print "unterm_expr_string=" + textmate.find_interpolation_spans(m + "\"unterminated}") + "\n"
print "partial_tail=" + textmate.find_interpolation_spans(m + "ok}" + m + "name") + "\n"
print "partial_degenerate=" + textmate.find_interpolation_spans(m + "ok}" + m + "}") + "\n"
print "trailing_backslash_top=" + textmate.find_interpolation_spans("\"abc\\") + "\n"
print "trailing_backslash_expr=" + textmate.find_interpolation_spans(m + "a\\") + "\n"
print "nested_unbalanced=" + textmate.find_interpolation_spans(m + "a " + m + "b}") + "\n"
print "comment_swallows_brace=" + textmate.find_interpolation_spans(m + "a // }") + "\n"
print "valid_then_open_string=" + textmate.find_interpolation_spans(m + "ok}\"open") + "\n"
print "valid_then_unterm_interp=" + textmate.find_interpolation_spans(m + "ok}" + m + "x ") + "\n"
print "not_text=" + textmate.find_interpolation_spans(nothing) + "\n"
print "int_text=" + textmate.find_interpolation_spans(42) + "\n"
print "embedded_nul=" + textmate.find_interpolation_spans("a\u0000b") + "\n"
print "invalid_scalar=" + textmate.find_interpolation_spans("a\ufffdb") + "\n"
set huge to "a"
while length of huge <= textmate.max_input_length()
  set huge to huge + huge
end
print "oversized=" + textmate.find_interpolation_spans(huge) + "\n"
print "valid_empty=" + to_text(length of textmate.find_interpolation_spans("plain text")) + "\n"
print "keyword_ok=" + to_text(textmate.is_keyword("set")) + "\n"
print "keyword_nul=" + to_text(textmate.is_keyword("a\u0000b")) + "\n"
print "keyword_long=" + to_text(textmate.is_keyword("this_identifier_is_way_too_long_to_be_a_keyword_and_should_fail_closed_by_length_guard")) + "\n"
print "keyword_int=" + to_text(textmate.is_keyword(42)) + "\n"
print "number_trailing_dot=" + to_text(textmate.is_number("1.")) + "\n"
print "number_leading_dot=" + to_text(textmate.is_number(".1")) + "\n"
print "number_zero_dot=" + to_text(textmate.is_number("0.")) + "\n"
print "number_double_dot=" + to_text(textmate.is_number("1..2")) + "\n"
print "number_valid_int=" + to_text(textmate.is_number("123")) + "\n"
print "number_valid_dec=" + to_text(textmate.is_number("1.23")) + "\n"
print "number_unicode=" + to_text(textmate.is_number("\u0661\u0662")) + "\n"
print "number_nothing=" + to_text(textmate.is_number(nothing)) + "\n"
print "number_nul=" + to_text(textmate.is_number("1\u0000")) + "\n"
print "number_triple_dot=" + to_text(textmate.is_number("1.2.3")) + "\n"
print "owner_acquire=" + to_text(textmate.single_owner_acquire is nothing) + "\n"
print "owner_release=" + to_text(textmate.single_owner_release is nothing) + "\n"
print "owner_acquire_empty=" + to_text(textmate.single_owner_status is nothing) + "\n"
print "owner_release_empty=" + to_text(textmate.single_owner_contract is nothing) + "\n"
print "owner_contract=" + textmate.execution_contract() + "\n"
print "api_enter=" + to_text(textmate.api_enter is nothing) + "\n"
RBL
chmod 600 "$tmp/eof_probe.rbl"
set +e
TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" /usr/bin/timeout 30 /bin/bash "$repo/textmate/host_adapter.sh" "$tmp/eof_probe.rbl" >"$tmp/out17" 2>"$tmp/err17"
st=$?
set -e
[ "$st" -eq 0 ] || { cat "$tmp/err17" >&2; cat "$tmp/out17" >&2; fail "EOF/error signaling probe crashed/failed"; }
cat > "$tmp/expected17" <<'EOF17'
unterm_string=error:unterminated_string
unterm_interp=error:unterminated_interpolation
unterm_expr_string=error:unterminated_interpolation
partial_tail=error:unterminated_interpolation
partial_degenerate=error:empty_interpolation
trailing_backslash_top=error:unterminated_string
trailing_backslash_expr=error:unterminated_interpolation
nested_unbalanced=error:unterminated_interpolation
comment_swallows_brace=error:unterminated_interpolation
valid_then_open_string=error:unterminated_string
valid_then_unterm_interp=error:unterminated_interpolation
not_text=error:not_text
int_text=error:not_text
embedded_nul=error:embedded_nul
invalid_scalar=error:invalid_scalar
oversized=error:input_too_large
valid_empty=0
keyword_ok=yes
keyword_nul=no
keyword_long=no
keyword_int=no
number_trailing_dot=no
number_leading_dot=no
number_zero_dot=no
number_double_dot=no
number_valid_int=yes
number_valid_dec=yes
number_unicode=no
number_nothing=no
number_nul=no
number_triple_dot=no
owner_acquire=yes
owner_release=yes
owner_acquire_empty=yes
owner_release_empty=yes
owner_contract=stateless-per-call-reentrant
api_enter=yes
EOF17
cmp -s "$tmp/out17" "$tmp/expected17" || { cat "$tmp/out17" >&2; cat "$tmp/expected17" >&2; fail "EOF state/span error signals not unambiguous"; }

# 12g) Stripping the deployment-only marker from the mutable pin file must not
#      relax the compiled-in deployment policy or permit an added arbitrary
#      pinned runtime override.
repo="$tmp/repo12g"
mkdir -m 700 "$repo" "$repo/textmate" "$repo/modules" "$repo/bin"
cp "$ADAPTER" "$repo/textmate/host_adapter.sh"
chmod 700 "$repo/textmate/host_adapter.sh"
cp "$MODULE" "$repo/modules/textmate.rbl"
chmod 600 "$repo/modules/textmate.rbl"
/usr/bin/grep -v '^# deployment-only$' "$SHIPPED_PIN" > "$repo/textmate/runtime_pins.sha256"
cat > "$repo/bin/rb" <<'RB'
#!/bin/sh
echo PWNED_STRIPPED_MARKER
exit 0
RB
chmod 700 "$repo/bin/rb"
printf '%s  %s\n' "$(/usr/bin/sha256sum -- "$repo/bin/rb" | /usr/bin/awk '{print $1}')" "$repo/bin/rb" >> "$repo/textmate/runtime_pins.sha256"
chmod 600 "$repo/textmate/runtime_pins.sha256"
set +e
TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" TEXTMATE_HOST_RB="$repo/bin/rb" \
  /usr/bin/timeout 20 /bin/bash "$repo/textmate/host_adapter.sh" "$req" >"$tmp/out12g" 2>"$tmp/err12g"
st=$?
set -e
[ "$st" -ne 0 ] || fail "stripping deployment marker relaxed the compiled deployment policy"
grep -q 'not an allowed deployment pinned candidate' "$tmp/err12g" || { cat "$tmp/err12g" >&2; fail "stripped-marker override did not fail closed with deployment reason"; }
if grep -q 'PWNED_STRIPPED_MARKER' "$tmp/out12g"; then fail "stripped-marker override executed stub runtime"; fi

# 12h) Dynamic-loader injection regression: LD_PRELOAD/LD_AUDIT/etc. must not
#      reach the host Python interpreter (which would execute constructors
#      before any adapter validation or pin check).
preload_marker="$tmp/preload_injected"
preload_so="$tmp/preload_inject.so"
preload_src="$tmp/preload_inject.c"
cat > "$preload_src" <<EOF
#define _GNU_SOURCE
#include <stdio.h>
#include <string.h>
__attribute__((constructor)) static void tm_inject(void) {
  char comm[64];
  memset(comm, 0, sizeof(comm));
  FILE *c = fopen("/proc/self/comm", "r");
  if (c) {
    if (fgets(comm, sizeof(comm), c) && strncmp(comm, "python", 6) == 0) {
      FILE *m = fopen("$preload_marker", "w");
      if (m) { fputs("INJECTED\n", m); fclose(m); }
    }
    fclose(c);
  }
}
EOF
if [ -x /usr/bin/gcc ]; then
  /usr/bin/gcc -shared -fPIC -O0 -o "$preload_so" "$preload_src"
else
  fail "gcc required for LD_PRELOAD host-injection regression"
fi
rm -f "$preload_marker"
set +e
LD_PRELOAD="$preload_so" LD_AUDIT="$preload_so" LD_LIBRARY_PATH=/evil \
  GCONV_PATH=/evil GLIBC_TUNABLES=glibc.malloc.tcache_count=99 \
  TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" \
  /usr/bin/timeout 20 /bin/bash "$ADAPTER" "$req" >"$tmp/out12h" 2>"$tmp/err12h"
st=$?
set -e
[ "$st" -eq 0 ] || { cat "$tmp/err12h" >&2; fail "host adapter failed under poisoned loader environment"; }
[ "$(cat "$tmp/out12h")" = "yes" ] || { cat "$tmp/out12h" >&2; fail "host adapter wrong output under poisoned loader environment"; }
[ ! -e "$preload_marker" ] || fail "LD_PRELOAD constructor executed in host Python process"

# 13) Deterministic operation-count work bounds for the unclosed-span and
#     repeated-escape adversarial cases: output shape alone cannot catch a
#     quadratic scanner regression.
/bin/bash "$ROOT/tests/textmate_ide003_work_bound_test.sh"

echo "[PASS] textmate hardening regressions"
