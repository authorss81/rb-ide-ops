#!/usr/bin/env bash
# Host-adapter boundary contract for textmate:
#   * malformed UTF-8 bytes and lone surrogate escapes are rejected by the host
#     adapter/runtime before constructing RBL strings;
#   * the adapter's U+FFFD replacement-marker rejection and the module boundary
#     both fail closed (the bytes EF BF BD are valid UTF-8 but forbidden);
#   * the concrete host adapter serializes concurrent requests under a real
#     lock, and the module remains correct across interleaved single-instance
#     calls (no comment-only probes, no silent rb-absent skips).
set -euo pipefail
# Pin the test harness's own helper lookup path too: caller PATH must never
# supply grep/stat/timeout/id wrappers that could fake gate results. Commands
# that intentionally exercise the adapter under a hostile PATH set PATH inline.
export PATH="/usr/bin:/bin"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$ROOT"

# Security tests must not trust PATH-resolved rb or python3 binaries: a PATH
# wrapper could fake successful output or malformed-input rejection. Verify the
# absolute binaries against their pinned SHA-256 identities before running.
TRUSTED_RB="/usr/local/bin/rb"
TRUSTED_PYTHON3="/usr/bin/python3"
SHIPPED_PIN="$ROOT/textmate/runtime_pins.sha256"

fail_contract() {
  echo "[FAIL] $*" >&2
  exit 1
}

verify_binary_digest() {
  local bin_path="$1" expected="$2" label="$3" actual
  [ -e "$bin_path" ] || fail_contract "$label binary missing: $bin_path"
  [ -x "$bin_path" ] || fail_contract "$label binary is not executable: $bin_path"
  actual="$(/usr/bin/sha256sum -- "$bin_path")" || fail_contract "cannot hash $label binary: $bin_path"
  actual="${actual%% *}"
  if [ "$actual" != "$expected" ]; then
    fail_contract "$label binary digest mismatch: $bin_path"
  fi
}

if [ ! -f "$SHIPPED_PIN" ] || [ -L "$SHIPPED_PIN" ]; then
  fail_contract "missing or symlinked deployed runtime identity pin file"
fi
shipped_pin_mode="$(/usr/bin/stat -c '%a' -- "$SHIPPED_PIN")"
shipped_pin_uid="$(/usr/bin/stat -c '%u' -- "$SHIPPED_PIN")"
if [ "$shipped_pin_uid" != "0" ] && [ "$shipped_pin_uid" != "$(id -u)" ]; then
  fail_contract "deployed runtime identity pin file is not owned by root or this user"
fi
if [ $((8#$shipped_pin_mode & 022)) -ne 0 ]; then
  fail_contract "deployed runtime identity pin file is group/other writable"
fi
# shellcheck source=tests/lib/pin_strict.sh
. "$ROOT/tests/lib/pin_strict.sh"
parse_textmate_pin_file "$SHIPPED_PIN" fail_contract
TRUSTED_RB_SHA256="${PIN_MAP[$TRUSTED_RB]:-}"
TRUSTED_PYTHON3_SHA256="${PIN_MAP[$TRUSTED_PYTHON3]:-}"
TRUSTED_MODULE_SHA256="${PIN_MAP[modules/textmate.rbl]:-}"
TRUSTED_TIMEOUT_SHA256="${PIN_MAP[/usr/bin/timeout]:-}"
[ "$PIN_DEPLOYMENT_ONLY" -eq 1 ] || fail_contract "deployed pin file is missing deployment-only policy marker"
if [ ${#TRUSTED_RB_SHA256} -ne 64 ]; then
  fail_contract "deployed runtime identity pin does not pin trusted rb: $TRUSTED_RB"
fi
if [ ${#TRUSTED_PYTHON3_SHA256} -ne 64 ]; then
  fail_contract "deployed runtime identity pin does not pin trusted python3: $TRUSTED_PYTHON3"
fi
if [ ${#TRUSTED_MODULE_SHA256} -ne 64 ]; then
  fail_contract "deployed runtime identity pin does not pin allowlisted module"
fi
if [ ${#TRUSTED_TIMEOUT_SHA256} -ne 64 ]; then
  fail_contract "deployed runtime identity pin does not pin /usr/bin/timeout"
fi
case "$TRUSTED_RB_SHA256$TRUSTED_PYTHON3_SHA256$TRUSTED_MODULE_SHA256$TRUSTED_TIMEOUT_SHA256" in
  *[!0-9a-f]*) fail_contract "deployed runtime pin digest is not lowercase hex" ;;
esac
verify_binary_digest "$TRUSTED_RB" "$TRUSTED_RB_SHA256" "rb"
verify_binary_digest "$TRUSTED_PYTHON3" "$TRUSTED_PYTHON3_SHA256" "python3"
verify_binary_digest "/usr/bin/timeout" "$TRUSTED_TIMEOUT_SHA256" "timeout"
actual_module_digest="$(/usr/bin/sha256sum -- "$ROOT/modules/textmate.rbl")" || fail_contract "cannot hash module"
actual_module_digest="${actual_module_digest%% *}"
if [ "$actual_module_digest" != "$TRUSTED_MODULE_SHA256" ]; then
  fail_contract "module digest does not match external runtime pin"
fi

# Test adapter copies must carry their own trusted pin file. The module and
# runtime identities are externally pinned; private fixture copies compile the
# deployment policy as False so tests can pin explicit synthetic stub runtime
# paths. Production adapter copies used for deployment-policy tests keep the
# compiled True policy and the # deployment-only marker.
# The production adapter itself contains no harness-mode branch or marker file.
copy_adapter_repo() {
  local repo="$1"; shift
  local pin_file bin digest
  rm -rf -- "$repo"
  mkdir -m 700 "$repo" "$repo/textmate" "$repo/modules"
  cp "$adapter" "$repo/textmate/host_adapter.sh"
  /usr/bin/sed -i 's/^DEPLOYMENT_ONLY_POLICY = True$/DEPLOYMENT_ONLY_POLICY = False/' "$repo/textmate/host_adapter.sh"
  grep -q '^DEPLOYMENT_ONLY_POLICY = False$' "$repo/textmate/host_adapter.sh" || fail_contract "cannot configure fixture deployment policy"
  chmod 700 "$repo/textmate/host_adapter.sh"
  cp "$ROOT/modules/textmate.rbl" "$repo/modules/textmate.rbl"
  chmod 600 "$repo/modules/textmate.rbl"
  pin_file="$repo/textmate/runtime_pins.sha256"
  : > "$pin_file"
  chmod 600 "$pin_file"
  printf '%s  %s\n' "$TRUSTED_RB_SHA256" "$TRUSTED_RB" >> "$pin_file"
  printf '%s  %s\n' "$TRUSTED_MODULE_SHA256" "modules/textmate.rbl" >> "$pin_file"
  for bin in "$@"; do
    [ -f "$bin" ] && [ ! -L "$bin" ] || fail_contract "test runtime stub is missing or a symlink: $bin"
    digest="$(/usr/bin/sha256sum -- "$bin")" || fail_contract "cannot hash test runtime stub: $bin"
    digest="${digest%% *}"
    printf '%s  %s\n' "$digest" "$bin" >> "$pin_file"
  done
}

adapter="$ROOT/textmate/host_adapter.sh"
if [ ! -f "$adapter" ]; then
  echo "[FAIL] missing serialized host adapter at $adapter" >&2
  exit 1
fi
if [ ! -x "$adapter" ]; then
  echo "[FAIL] host adapter is not executable: $adapter" >&2
  exit 1
fi
if ! command -v flock >/dev/null 2>&1; then
  echo "[FAIL] flock unavailable; host adapter serialization cannot be verified" >&2
  exit 1
fi
required_tools="sha256sum flock grep stat mktemp dirname id rm ln chmod xxd cksum timeout mkfifo env bash cat mkdir awk wc dd cmp seq sleep kill"
for required_cmd in $required_tools; do
  if ! command -v "$required_cmd" >/dev/null 2>&1; then
    echo "[FAIL] $required_cmd required for host adapter boundary verification" >&2
    exit 1
  fi
done

tmp="$(mktemp -d)"
runtime_dir="$tmp/runtime"
mkdir -m 700 "$runtime_dir"
export TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir"
unset XDG_RUNTIME_DIR || true
unset TEXTMATE_HOST_LOCK || true
request_dir="$tmp/requests"
mkdir -m 700 "$request_dir"
chmod 700 "$request_dir"
probe_prefix="$request_dir/.textmate_host_boundary.$$.$RANDOM"
direct_request_dir="$tmp/direct_requests"
mkdir -m 700 "$direct_request_dir"
chmod 700 "$direct_request_dir"
ln -s "$ROOT/modules" "$direct_request_dir/modules"
direct_prefix="$direct_request_dir/.textmate_host_direct.$$.$RANDOM"
probe_files=()
anchor_hardlink=""
cleanup() {
  [ -n "${anchor_hardlink:-}" ] && rm -f "$anchor_hardlink"
  rm -rf "$tmp"
  for f in "${probe_files[@]:-}"; do
    [ -n "$f" ] && rm -f "$f"
  done
}
trap cleanup EXIT

# 1. Malformed UTF-8 byte sequences in host-provided source are rejected before
#    constructing RBL strings: lone surrogate ED A0 80, truncated C3/E2 82,
#    overlong C0 AF, and invalid continuation E0 80 80. Scripts live directly
#    under the repository root so a valid script would import textmate and run.
reject_malformed_hex() {
  local name="$1" hex="$2"
  local req="$probe_prefix.$name.rbl"
  probe_files+=("$req")
  printf 'import textmate\nset s to "' > "$req"
  printf "$hex" | xxd -r -p >> "$req"
  printf '"\nprint "LEAKED"\n' >> "$req"
  local direct_req="$direct_prefix.$name.rbl"
  probe_files+=("$direct_req")
  cp "$req" "$direct_req"
  set +e
  timeout 20 "$TRUSTED_RB" "$direct_req" >"$tmp/$name.out" 2>"$tmp/$name.err"
  local_direct_status=$?
  set -e
  if [ "$local_direct_status" -ne 1 ]; then
    echo "[FAIL] malformed UTF-8 fixture '$name' direct host rejection status was $local_direct_status, expected 1 (not a timeout/crash)" >&2
    cat "$tmp/$name.out" >&2
    cat "$tmp/$name.err" >&2
    exit 1
  fi
  if ! grep -q 'stream did not contain valid UTF-8' "$tmp/$name.err"; then
    echo "[FAIL] malformed UTF-8 fixture '$name' direct host rejection did not report UTF-8 reason" >&2
    cat "$tmp/$name.err" >&2
    exit 1
  fi
  if grep -q 'LEAKED' "$tmp/$name.out"; then
    echo "[FAIL] malformed UTF-8 fixture '$name' executed past host boundary" >&2
    exit 1
  fi
  set +e
  timeout 20 "$adapter" "$req" >"$tmp/$name.ad.out" 2>"$tmp/$name.ad.err"
  local_adapter_status=$?
  set -e
  if [ "$local_adapter_status" -eq 0 ]; then
    echo "[FAIL] malformed UTF-8 fixture '$name' was accepted by host adapter" >&2
    cat "$tmp/$name.ad.out" >&2
    exit 1
  fi
  if [ "$local_adapter_status" -ne 3 ]; then
    echo "[FAIL] malformed UTF-8 fixture '$name' returned status $local_adapter_status, expected 3" >&2
    cat "$tmp/$name.ad.err" >&2
    exit 1
  fi
  if ! grep -q 'request is not valid UTF-8' "$tmp/$name.ad.err"; then
    echo "[FAIL] malformed UTF-8 fixture '$name' did not report the UTF-8 rejection reason" >&2
    cat "$tmp/$name.ad.err" >&2
    exit 1
  fi
  if grep -q 'LEAKED' "$tmp/$name.ad.out"; then
    echo "[FAIL] malformed UTF-8 fixture '$name' executed past host adapter" >&2
    exit 1
  fi
}

reject_malformed_hex surrogate eda080
reject_malformed_hex truncated_2 c3
reject_malformed_hex truncated_3 e282
reject_malformed_hex overlong_slash c0af
reject_malformed_hex invalid_cont e08080

# 1b. PATH binaries are not part of the host boundary: validation, locking,
#     and default runtime resolution do not trust PATH. Hostile wrappers named
#     python3/iconv/grep/od/stat/head/mktemp/flock/rb on PATH must not be
#     invoked or affect accept/reject behavior. The wrappers use an absolute
#     /bin/bash interpreter (so a missing PATH bash cannot hide invocation) and
#     the rb wrapper deliberately forwards to the real runtime after recording
#     the marker: even a "correct-answer" malicious wrapper must not be reached.
timeout_bin="/usr/bin/timeout"
real_rb_for_path_test="$TRUSTED_RB"
hostile_path="$tmp/hostile_path"
mkdir -m 700 "$hostile_path"
hostile_marker="$tmp/hostile_path.invoked"
for hostile_tool in python3 iconv grep od stat head mktemp flock; do
  cat > "$hostile_path/$hostile_tool" <<EOF
#!/bin/bash
printf '%s\n' "$hostile_tool" >> "$hostile_marker"
exit 0
EOF
  chmod 700 "$hostile_path/$hostile_tool"
done
cat > "$hostile_path/rb" <<EOF
#!/bin/bash
printf '%s\n' "rb" >> "$hostile_marker"
exec "$real_rb_for_path_test" "\$@"
EOF
chmod 700 "$hostile_path/rb"
path_req="$probe_prefix.path_independent.rbl"
probe_files+=("$path_req")
printf 'import textmate\nprint textmate.is_identifier("café")\n' > "$path_req"
if ! PATH="$hostile_path" TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" "$timeout_bin" 20 /bin/bash "$adapter" "$path_req" >"$tmp/pathind.out" 2>"$tmp/pathind.err"; then
  echo "[FAIL] host adapter failed with a hostile validation-tool PATH" >&2
  cat "$tmp/pathind.err" >&2
  exit 1
fi
grep -q 'yes' "$tmp/pathind.out" || {
  echo "[FAIL] hostile PATH changed successful request output" >&2
  cat "$tmp/pathind.out" >&2
  exit 1
}
if [ -e "$hostile_marker" ]; then
  echo "[FAIL] host adapter invoked PATH-resolved validation/locking/runtime stub(s)" >&2
  cat "$hostile_marker" >&2
  exit 1
fi
path_bad_req="$probe_prefix.path_independent_bad.rbl"
probe_files+=("$path_bad_req")
printf 'import textmate\nset s to "' > "$path_bad_req"
printf 'eda080' | xxd -r -p >> "$path_bad_req"
printf '"\nprint "LEAKED"\n' >> "$path_bad_req"
set +e
PATH="$hostile_path" TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" "$timeout_bin" 20 /bin/bash "$adapter" "$path_bad_req" >"$tmp/pathbad.out" 2>"$tmp/pathbad.err"
path_bad_status=$?
set -e
if [ "$path_bad_status" -ne 3 ]; then
  echo "[FAIL] hostile PATH changed malformed UTF-8 rejection status ($path_bad_status, expected 3)" >&2
  cat "$tmp/pathbad.err" >&2
  exit 1
fi
grep -q 'request is not valid UTF-8' "$tmp/pathbad.err" || {
  echo "[FAIL] hostile PATH bypassed in-process UTF-8 validation" >&2
  cat "$tmp/pathbad.err" >&2
  exit 1
}
if [ -e "$hostile_marker" ]; then
  echo "[FAIL] host adapter invoked PATH stub(s) during malformed request validation" >&2
  cat "$hostile_marker" >&2
  exit 1
fi
# An empty/nonexistent PATH is equally irrelevant to the pinned boundary.
if ! env PATH=/nonexistent-textmate-path TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" "$timeout_bin" 20 /bin/bash "$adapter" "$path_req" >"$tmp/nopath.out" 2>"$tmp/nopath.err"; then
  echo "[FAIL] host adapter depended on PATH for pinned validation/runtime tools" >&2
  cat "$tmp/nopath.err" >&2
  exit 1
fi
grep -q 'yes' "$tmp/nopath.out" || {
  echo "[FAIL] PATH-less run produced wrong output" >&2
  cat "$tmp/nopath.out" >&2
  exit 1
}

# 1b2. The explicit runtime override is also pinned to an absolute regular
#      binary: a bare command name must never be resolved through PATH, and a
#      symlinked override must not be followed into an untrusted target.
set +e
PATH="$hostile_path" TEXTMATE_HOST_RB=rb TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" \
  "$timeout_bin" 20 /bin/bash "$adapter" "$path_req" >"$tmp/pathrb.out" 2>"$tmp/pathrb.err"
path_rb_status=$?
set -e
if [ "$path_rb_status" -eq 0 ]; then
  echo "[FAIL] host adapter resolved TEXTMATE_HOST_RB=rb through PATH" >&2
  exit 1
fi
grep -q 'rb runtime unavailable' "$tmp/pathrb.err" || {
  echo "[FAIL] missing non-absolute TEXTMATE_HOST_RB rejection reason" >&2
  cat "$tmp/pathrb.err" >&2
  exit 1
}
if [ -e "$hostile_marker" ]; then
  echo "[FAIL] PATH rb stub invoked via TEXTMATE_HOST_RB override" >&2
  cat "$hostile_marker" >&2
  exit 1
fi
rb_link="$tmp/rb_override_symlink"
ln -s "$TRUSTED_RB" "$rb_link"
set +e
TEXTMATE_HOST_RB="$rb_link" TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" \
  timeout 20 "$adapter" "$path_req" >"$tmp/rblink.out" 2>"$tmp/rblink.err"
rb_link_status=$?
set -e
if [ "$rb_link_status" -eq 0 ]; then
  echo "[FAIL] host adapter followed a symlink TEXTMATE_HOST_RB override" >&2
  exit 1
fi
grep -q 'rb runtime unavailable' "$tmp/rblink.err" || {
  echo "[FAIL] missing symlink TEXTMATE_HOST_RB rejection reason" >&2
  cat "$tmp/rblink.err" >&2
  exit 1
}

# 1b2b. Runtime pin file is mandatory and fail-closed: missing, empty,
#       oversized/truncated, or comment-padded-to-overflow must not disable
#       digest checks or allow an unpinned runtime.
pin_case_repo="$tmp/pin_cases"
copy_adapter_repo "$pin_case_repo" "$TRUSTED_RB"
pin_case_req="$request_dir/pin_case_req.rbl"
printf 'import textmate\nprint textmate.is_keyword("set")\n' > "$pin_case_req"
# missing pin file
rm -f -- "$pin_case_repo/textmate/runtime_pins.sha256"
set +e
TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" "$timeout_bin" 20 /bin/bash "$pin_case_repo/textmate/host_adapter.sh" "$pin_case_req" >"$tmp/pin_missing.out" 2>"$tmp/pin_missing.err"
pin_missing_status=$?
set -e
[ "$pin_missing_status" -ne 0 ] || fail_contract "missing pin file was accepted"
grep -q 'pinned runtime identity file is missing' "$tmp/pin_missing.err" || { cat "$tmp/pin_missing.err" >&2; fail_contract "missing pin file wrong reason"; }
# empty pin file
: > "$pin_case_repo/textmate/runtime_pins.sha256"
chmod 600 "$pin_case_repo/textmate/runtime_pins.sha256"
set +e
TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" "$timeout_bin" 20 /bin/bash "$pin_case_repo/textmate/host_adapter.sh" "$pin_case_req" >"$tmp/pin_empty.out" 2>"$tmp/pin_empty.err"
pin_empty_status=$?
set -e
[ "$pin_empty_status" -ne 0 ] || fail_contract "empty pin file was accepted"
grep -q 'pinned runtime identity file' "$tmp/pin_empty.err" || { cat "$tmp/pin_empty.err" >&2; fail_contract "empty pin file wrong reason"; }
# oversized pin file (comment padded) must fail closed, not truncate to zero entries
{
  printf '# '
  dd if=/dev/zero bs=1 count=70000 2>/dev/null | tr '\000' 'a'
  printf '\n%s  %s\n' "$TRUSTED_RB_SHA256" "$TRUSTED_RB"
} > "$pin_case_repo/textmate/runtime_pins.sha256"
chmod 600 "$pin_case_repo/textmate/runtime_pins.sha256"
set +e
TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" "$timeout_bin" 20 /bin/bash "$pin_case_repo/textmate/host_adapter.sh" "$pin_case_req" >"$tmp/pin_big.out" 2>"$tmp/pin_big.err"
pin_big_status=$?
set -e
[ "$pin_big_status" -ne 0 ] || fail_contract "oversized pin file was accepted"
grep -q 'exceeds size limit\|missing, empty, or exceeds size limit' "$tmp/pin_big.err" || { cat "$tmp/pin_big.err" >&2; fail_contract "oversized pin file wrong reason"; }
# Pin files containing NUL bytes are malformed trust data and must fail closed.
/usr/bin/python3 -I -c 'import sys; open(sys.argv[1], "wb").write(b"#" + b"\x00" + b"\n")' "$pin_case_repo/textmate/runtime_pins.sha256"
chmod 600 "$pin_case_repo/textmate/runtime_pins.sha256"
set +e
TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" "$timeout_bin" 20 /bin/bash "$pin_case_repo/textmate/host_adapter.sh" "$pin_case_req" >"$tmp/pin_nul.out" 2>"$tmp/pin_nul.err"
pin_nul_status=$?
set -e
[ "$pin_nul_status" -ne 0 ] || fail_contract "NUL-containing pin file was accepted"
grep -q 'embedded NUL byte' "$tmp/pin_nul.err" || { cat "$tmp/pin_nul.err" >&2; fail_contract "NUL-containing pin file wrong reason"; }
# valid pin file but candidate not listed (explicit override points to existing safe binary not in pins)
unlisted_rb="$tmp/unlisted_rb"
cp "$TRUSTED_RB" "$unlisted_rb"
chmod 700 "$unlisted_rb"
copy_adapter_repo "$pin_case_repo"
set +e
TEXTMATE_HOST_RB="$unlisted_rb" TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" "$timeout_bin" 20 /bin/bash "$pin_case_repo/textmate/host_adapter.sh" "$pin_case_req" >"$tmp/pin_unlisted.out" 2>"$tmp/pin_unlisted.err"
pin_unlisted_status=$?
set -e
[ "$pin_unlisted_status" -ne 0 ] || fail_contract "unlisted TEXTMATE_HOST_RB was accepted"
grep -q 'no pinned runtime identity for candidate' "$tmp/pin_unlisted.err" || { cat "$tmp/pin_unlisted.err" >&2; fail_contract "unlisted runtime wrong reason"; }

# 1b3. PATH is dropped completely from the host trust model, not probed with
#      fixed inputs: the adapter starts through the absolute /bin/bash shebang
#      and the absolute /usr/bin/python3 -I interpreter, and does validation,
#      locking, and runtime resolution in-process/descriptor-first. Any wrapper
#      directory placed on PATH must never be consulted at all, even for normal
#      requests, malformed-UTF-8 rejection, or concurrent requests.
adaptive_path="$tmp/adaptive_path"
mkdir -m 700 "$adaptive_path"
adaptive_marker="$tmp/adaptive_path.invoked"
for adaptive_tool in python3 iconv grep od stat head mktemp flock rb bash; do
  cat > "$adaptive_path/$adaptive_tool" <<EOF
#!/bin/bash
printf '%s\n' "$adaptive_tool" >> "$adaptive_marker"
exit 42
EOF
  chmod 700 "$adaptive_path/$adaptive_tool"
done
adaptive_req="$probe_prefix.adaptive_path.rbl"
probe_files+=("$adaptive_req")
printf 'import textmate\nprint "ADAPTIVE_PATH_OK"\n' > "$adaptive_req"
if ! PATH="$adaptive_path" TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" \
  "$timeout_bin" 20 "$adapter" "$adaptive_req" >"$tmp/adaptive.out" 2>"$tmp/adaptive.err"; then
  echo "[FAIL] host adapter failed when executed directly with a hostile PATH" >&2
  cat "$tmp/adaptive.err" >&2
  exit 1
fi
grep -q 'ADAPTIVE_PATH_OK' "$tmp/adaptive.out" || {
  echo "[FAIL] adversarial PATH changed successful request output" >&2
  cat "$tmp/adaptive.out" >&2
  exit 1
}
if [ -e "$adaptive_marker" ]; then
  echo "[FAIL] host adapter invoked a PATH-resolved wrapper" >&2
  cat "$adaptive_marker" >&2
  exit 1
fi
adaptive_bad_req="$probe_prefix.adaptive_path_bad.rbl"
probe_files+=("$adaptive_bad_req")
printf 'import textmate\nset s to "' > "$adaptive_bad_req"
printf 'eda080' | xxd -r -p >> "$adaptive_bad_req"
printf '"\nprint "LEAKED"\n' >> "$adaptive_bad_req"
set +e
PATH="$adaptive_path" TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" \
  "$timeout_bin" 20 /bin/bash "$adapter" "$adaptive_bad_req" >"$tmp/adaptive_bad.out" 2>"$tmp/adaptive_bad.err"
adaptive_bad_status=$?
set -e
if [ "$adaptive_bad_status" -ne 3 ]; then
  echo "[FAIL] adversarial PATH changed malformed UTF-8 rejection status ($adaptive_bad_status, expected 3)" >&2
  cat "$tmp/adaptive_bad.err" >&2
  exit 1
fi
grep -q 'request is not valid UTF-8' "$tmp/adaptive_bad.err" || {
  echo "[FAIL] adversarial PATH bypassed in-process UTF-8 validation" >&2
  cat "$tmp/adaptive_bad.err" >&2
  exit 1
}
if grep -q 'LEAKED' "$tmp/adaptive_bad.out" || [ -e "$adaptive_marker" ]; then
  echo "[FAIL] adversarial PATH wrapper reached request/lock boundary" >&2
  cat "$adaptive_marker" 2>/dev/null || true
  exit 1
fi
adaptive_a="$probe_prefix.adaptive_a.rbl"
adaptive_b="$probe_prefix.adaptive_b.rbl"
probe_files+=("$adaptive_a" "$adaptive_b")
printf 'import textmate\nset i to 0\nwhile i < 10\n  expect textmate.is_identifier("café") to be yes\n  set i to i + 1\nend\nprint "ADAPTIVE_A_OK"\n' > "$adaptive_a"
printf 'import textmate\nset i to 0\nwhile i < 10\n  expect textmate.html_escape("<a>") to be "ok	&lt;a&gt;"\n  set i to i + 1\nend\nprint "ADAPTIVE_B_OK"\n' > "$adaptive_b"
PATH="$adaptive_path" TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" \
  "$timeout_bin" 30 /bin/bash "$adapter" "$adaptive_a" >"$tmp/adaptive_a.out" 2>"$tmp/adaptive_a.err" &
adaptive_pid_a=$!
PATH="$adaptive_path" TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" \
  "$timeout_bin" 30 /bin/bash "$adapter" "$adaptive_b" >"$tmp/adaptive_b.out" 2>"$tmp/adaptive_b.err" &
adaptive_pid_b=$!
wait "$adaptive_pid_a" || { echo "[FAIL] concurrent adapter A failed under adversarial PATH" >&2; cat "$tmp/adaptive_a.err" >&2; exit 1; }
wait "$adaptive_pid_b" || { echo "[FAIL] concurrent adapter B failed under adversarial PATH" >&2; cat "$tmp/adaptive_b.err" >&2; exit 1; }
grep -q 'ADAPTIVE_A_OK' "$tmp/adaptive_a.out" || { echo "[FAIL] concurrent adapter A wrong output under adversarial PATH" >&2; exit 1; }
grep -q 'ADAPTIVE_B_OK' "$tmp/adaptive_b.out" || { echo "[FAIL] concurrent adapter B wrong output under adversarial PATH" >&2; exit 1; }
if [ -e "$adaptive_marker" ]; then
  echo "[FAIL] concurrent adapter calls invoked adversarial PATH wrapper(s)" >&2
  cat "$adaptive_marker" >&2
  exit 1
fi

# 1b4. The pinned interpreter runs isolated (-I): a poisoned stdlib module on
#      PYTHONPATH or in the caller CWD must never be imported by the adapter.
poison_dir="$tmp/poison_pythonpath"
mkdir -m 700 "$poison_dir"
poison_marker="$tmp/poison_pythonpath.invoked"
cat > "$poison_dir/errno.py" <<EOF
open("$poison_marker", "w").write("POISONED")
raise SystemExit(99)
EOF
if ! PYTHONPATH="$poison_dir" TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" \
  "$timeout_bin" 20 /bin/bash "$adapter" "$path_req" >"$tmp/poison.out" 2>"$tmp/poison.err"; then
  echo "[FAIL] host adapter failed under poisoned PYTHONPATH" >&2
  cat "$tmp/poison.err" >&2
  exit 1
fi
grep -q 'yes' "$tmp/poison.out" || {
  echo "[FAIL] poisoned PYTHONPATH changed adapter output" >&2
  cat "$tmp/poison.out" >&2
  exit 1
}
if [ -e "$poison_marker" ]; then
  echo "[FAIL] host adapter imported stdlib override from PYTHONPATH" >&2
  exit 1
fi

# 1b5. The runtime child receives a normalized PATH, so a hostile caller PATH
#      cannot influence runtime helper resolution either.
child_path_stub="$tmp/child_path_stub.sh"
cat > "$child_path_stub" <<EOF
#!/usr/bin/env bash
if [ "\${PATH:-}" != "/usr/bin:/bin" ]; then
  echo "UNPINNED_CHILD_PATH:\$PATH"
  exit 98
fi
exec "$real_rb_for_path_test" "\$@"
EOF
chmod 700 "$child_path_stub"
child_path_repo="$tmp/child_path_repo"
copy_adapter_repo "$child_path_repo" "$child_path_stub"
if ! PATH="$hostile_path" TEXTMATE_HOST_RB="$child_path_stub" TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" \
  "$timeout_bin" 20 /bin/bash "$child_path_repo/textmate/host_adapter.sh" "$path_req" >"$tmp/childpath.out" 2>"$tmp/childpath.err"; then
  echo "[FAIL] host adapter did not run with normalized child PATH" >&2
  cat "$tmp/childpath.err" >&2
  exit 1
fi
grep -q 'UNPINNED_CHILD_PATH' "$tmp/childpath.err" && {
  echo "[FAIL] hostile caller PATH leaked into runtime child environment" >&2
  cat "$tmp/childpath.err" >&2
  exit 1
}
grep -q 'yes' "$tmp/childpath.out" || {
  echo "[FAIL] normalized child PATH changed runtime output" >&2
  cat "$tmp/childpath.out" >&2
  exit 1
}

# 1b6. The pinned runtime child receives a default-deny environment: only a
# pinned PATH (plus validated locale vars) is forwarded; loader/locale/temp/
# home/pwd/node/bundler hijack variables and host-adapter control knobs are
# stripped so they cannot subvert the pinned runtime binary or nested calls.
env_probe_stub="$tmp/env_probe_stub.sh"
cat > "$env_probe_stub" <<EOF
#!/usr/bin/env bash
set -euo pipefail
if [ "\${PATH:-}" != "/usr/bin:/bin" ]; then
  echo "UNPINNED_CHILD_PATH:\$PATH"
  exit 98
fi
for blocked_var in LD_PRELOAD LD_LIBRARY_PATH LD_AUDIT PYTHONPATH PYTHONHOME RUBYOPT RUBYLIB GEM_PATH BASH_ENV ENV CDPATH GLIBC_TUNABLES GCONV_PATH LOCPATH TMPDIR HOME PWD NODE_PATH NODE_OPTIONS BUNDLE_PATH BUNDLE_GEMFILE BUNDLER_VERSION TEXTMATE_HOST_EXIT TEXTMATE_HOST_RUNTIME_DIR TEXTMATE_HOST_LOCK TEXTMATE_HOST_MAX_REQUEST_BYTES CHILD_ENV_MARKER; do
  if [ -n "\${!blocked_var+x}" ]; then
    echo "LEAKED_ENV:\$blocked_var"
    exit 97
  fi
done
if /usr/bin/printenv 'BASH_FUNC_tm_probe%%' >/dev/null 2>&1; then
  echo "LEAKED_ENV:BASH_FUNC_tm_probe%%"
  exit 97
fi
echo "CHILD_ENV_CLEAN"
exec "$real_rb_for_path_test" "\$@"
EOF
chmod 700 "$env_probe_stub"
env_probe_repo="$tmp/env_probe_repo"
copy_adapter_repo "$env_probe_repo" "$env_probe_stub"
tm_probe() { echo "LEAKED_BASH_FUNC"; }
export -f tm_probe
if ! CHILD_ENV_MARKER=1 LD_LIBRARY_PATH=/nonexistent-textmate-lib PYTHONPATH="$poison_dir" \
  RUBYOPT=--disable-gems BASH_ENV=/nonexistent-bash-env \
  GLIBC_TUNABLES=glibc.malloc.tcache_count=99 GCONV_PATH="$poison_dir" LOCPATH="$poison_dir" \
  TMPDIR="$poison_dir" HOME="$poison_dir" PWD=/nonexistent-pwd NODE_PATH="$poison_dir" \
  NODE_OPTIONS=--require=/nonexistent BUNDLE_PATH="$poison_dir" BUNDLE_GEMFILE=/nonexistent BUNDLER_VERSION=9 \
  TEXTMATE_HOST_EXIT=99 TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" \
  TEXTMATE_HOST_RB="$env_probe_stub" "$timeout_bin" 20 /bin/bash "$env_probe_repo/textmate/host_adapter.sh" "$path_req" \
  >"$tmp/childenv.out" 2>"$tmp/childenv.err"; then
  echo "[FAIL] host adapter failed under hostile child environment" >&2
  cat "$tmp/childenv.out" "$tmp/childenv.err" >&2
  exit 1
fi
grep -q 'CHILD_ENV_CLEAN' "$tmp/childenv.out" || {
  echo "[FAIL] runtime child did not receive sanitized environment" >&2
  cat "$tmp/childenv.out" >&2
  cat "$tmp/childenv.err" >&2
  exit 1
}
grep -q 'yes' "$tmp/childenv.out" || {
  echo "[FAIL] sanitized child environment changed runtime output" >&2
  cat "$tmp/childenv.out" >&2
  exit 1
}
for leaked_marker in LEAKED_ENV UNPINNED_CHILD_PATH; do
  if grep -q "$leaked_marker" "$tmp/childenv.out" || grep -q "$leaked_marker" "$tmp/childenv.err"; then
    echo "[FAIL] runtime child inherited a hijack variable: $leaked_marker" >&2
    cat "$tmp/childenv.out" "$tmp/childenv.err" >&2
    exit 1
  fi
done

# 1b6b. Host shell startup hooks (BASH_ENV/ENV) run by the launcher must not
#       be able to hijack the adapter before the pinned isolated interpreter
#       starts. The launcher is POSIX /bin/sh and direct execution ignores
#       these hooks entirely.
host_env_hijack="$tmp/host_env_hijack.sh"
host_env_marker="$tmp/host_env_hijack.invoked"
cat > "$host_env_hijack" <<EOF
printf 'HOST_SHELL_HOOK_INVOKED\n' > "$host_env_marker"
exit 99
EOF
chmod 600 "$host_env_hijack"
if ! BASH_ENV="$host_env_hijack" ENV="$host_env_hijack" TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" \
  "$timeout_bin" 20 "$adapter" "$path_req" >"$tmp/hostenval.out" 2>"$tmp/hostenval.err"; then
  echo "[FAIL] host adapter failed under shell startup env hooks" >&2
  cat "$tmp/hostenval.out" "$tmp/hostenval.err" >&2
  exit 1
fi
grep -q 'yes' "$tmp/hostenval.out" || {
  echo "[FAIL] shell startup env hooks changed adapter output" >&2
  cat "$tmp/hostenval.out" >&2
  exit 1
}
if grep -q 'HOST_SHELL_HOOK_INVOKED' "$tmp/hostenval.out" "$tmp/hostenval.err" || [ -e "$host_env_marker" ]; then
  echo "[FAIL] host adapter launcher executed a BASH_ENV/ENV startup hook" >&2
  exit 1
fi

# 1b7. The explicit runtime override's ancestor chain must be safe and free
# of symlink components: a symlinked parent directory pointing at the real rb
# (or a world-writable parent holding an executable) must not be followed.
real_rb_path="$TRUSTED_RB"
rb_parent_link="$tmp/rb_parent_link"
ln -s "$(dirname "$real_rb_path")" "$rb_parent_link"
rb_parent_repo="$tmp/rb_parent_repo"
copy_adapter_repo "$rb_parent_repo"
printf '%s  %s\n' "$TRUSTED_RB_SHA256" "$rb_parent_link/$(basename "$real_rb_path")" \
  >> "$rb_parent_repo/textmate/runtime_pins.sha256"
set +e
TEXTMATE_HOST_RB="$rb_parent_link/$(basename "$real_rb_path")" \
  TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" "$timeout_bin" 20 /bin/bash "$rb_parent_repo/textmate/host_adapter.sh" "$path_req" \
  >"$tmp/rbparent.out" 2>"$tmp/rbparent.err"
rb_parent_status=$?
set -e
if [ "$rb_parent_status" -eq 0 ]; then
  echo "[FAIL] host adapter followed a symlinked parent of TEXTMATE_HOST_RB" >&2
  exit 1
fi
grep -q 'rb runtime unavailable' "$tmp/rbparent.err" || {
  echo "[FAIL] missing symlinked-parent runtime rejection reason" >&2
  cat "$tmp/rbparent.err" >&2
  exit 1
}
rb_unsafe_dir="$tmp/rb_unsafe_dir"
mkdir -m 777 "$rb_unsafe_dir"
cat > "$rb_unsafe_dir/rb" <<'EOF'
#!/bin/bash
echo "UNSAFE_RB_ANCESTOR_EXECUTED"
exit 0
EOF
chmod 755 "$rb_unsafe_dir/rb"
rb_unsafe_repo="$tmp/rb_unsafe_repo"
copy_adapter_repo "$rb_unsafe_repo"
rb_unsafe_digest="$(/usr/bin/sha256sum -- "$rb_unsafe_dir/rb")"
rb_unsafe_digest="${rb_unsafe_digest%% *}"
printf '%s  %s\n' "$rb_unsafe_digest" "$rb_unsafe_dir/rb" \
  >> "$rb_unsafe_repo/textmate/runtime_pins.sha256"
set +e
TEXTMATE_HOST_RB="$rb_unsafe_dir/rb" TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" \
  "$timeout_bin" 20 /bin/bash "$rb_unsafe_repo/textmate/host_adapter.sh" "$path_req" >"$tmp/rbunsafe.out" 2>"$tmp/rbunsafe.err"
rb_unsafe_status=$?
set -e
if [ "$rb_unsafe_status" -eq 0 ]; then
  echo "[FAIL] host adapter executed rb from an unsafe ancestor chain" >&2
  exit 1
fi
if grep -q 'UNSAFE_RB_ANCESTOR_EXECUTED' "$tmp/rbunsafe.out"; then
  echo "[FAIL] unsafe ancestor rb override ran" >&2
  exit 1
fi
grep -q 'rb runtime unavailable' "$tmp/rbunsafe.err" || {
  echo "[FAIL] missing unsafe ancestor runtime rejection reason" >&2
  cat "$tmp/rbunsafe.err" >&2
  exit 1
}

# 1b8. "Correct-answer" adversarial PATH wrappers: these delegate known fixed
# probe-shaped inputs to the real tool and sabotage every other invocation.
# This proves there is no probe-then-trust boundary: the pinned absolute
# interpreter and in-process validation/locking never consult PATH at all.
probe_path="$tmp/correct_answer_path"
mkdir -m 700 "$probe_path"
probe_marker="$tmp/correct_answer_path.invoked"
for probe_tool in python3 iconv grep od stat head mktemp flock rb bash; do
  case "$probe_tool" in
    rb) real_probe_tool="$TRUSTED_RB" ;;
    python3) real_probe_tool="$TRUSTED_PYTHON3" ;;
    *) real_probe_tool="$(command -v "$probe_tool" || true)" ;;
  esac
  cat > "$probe_path/$probe_tool" <<EOF
#!/bin/bash
printf '%s\n' "$probe_tool" >> "$probe_marker"
if [ "\${1:-}" = "--probe" ]; then
  if [ -n "$real_probe_tool" ]; then
    exec "$real_probe_tool" "\$@"
  fi
  exit 0
fi
echo "PATH_SABOTAGE:$probe_tool"
exit 99
EOF
  chmod 700 "$probe_path/$probe_tool"
done
probe_ok_req="$probe_prefix.correct_answer_ok.rbl"
probe_files+=("$probe_ok_req")
printf 'import textmate\nprint "CORRECT_ANSWER_PATH_OK"\n' > "$probe_ok_req"
if ! PATH="$probe_path" TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" \
  "$timeout_bin" 20 "$adapter" "$probe_ok_req" >"$tmp/probeok.out" 2>"$tmp/probeok.err"; then
  echo "[FAIL] host adapter failed under correct-answer adversarial PATH" >&2
  cat "$tmp/probeok.out" "$tmp/probeok.err" >&2
  exit 1
fi
grep -q 'CORRECT_ANSWER_PATH_OK' "$tmp/probeok.out" || {
  echo "[FAIL] correct-answer adversarial PATH changed valid output" >&2
  cat "$tmp/probeok.out" >&2
  exit 1
}
if grep -q 'PATH_SABOTAGE' "$tmp/probeok.out" || grep -q 'PATH_SABOTAGE' "$tmp/probeok.err" || [ -e "$probe_marker" ]; then
  echo "[FAIL] host adapter invoked a correct-answer PATH wrapper" >&2
  cat "$probe_marker" 2>/dev/null || true
  exit 1
fi
probe_bad_req="$probe_prefix.correct_answer_bad.rbl"
probe_files+=("$probe_bad_req")
printf 'import textmate\nset s to "' > "$probe_bad_req"
printf 'eda080' | xxd -r -p >> "$probe_bad_req"
printf '"\nprint "LEAKED"\n' >> "$probe_bad_req"
set +e
PATH="$probe_path" TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" \
  "$timeout_bin" 20 "$adapter" "$probe_bad_req" >"$tmp/probebad.out" 2>"$tmp/probebad.err"
probe_bad_status=$?
set -e
if [ "$probe_bad_status" -ne 3 ] || ! grep -q 'request is not valid UTF-8' "$tmp/probebad.err"; then
  echo "[FAIL] correct-answer PATH wrappers changed malformed UTF-8 rejection (status=$probe_bad_status)" >&2
  cat "$tmp/probebad.out" "$tmp/probebad.err" >&2
  exit 1
fi
if grep -q 'PATH_SABOTAGE' "$tmp/probebad.out" || grep -q 'PATH_SABOTAGE' "$tmp/probebad.err" || [ -e "$probe_marker" ]; then
  echo "[FAIL] correct-answer PATH wrappers reached validation or locking" >&2
  cat "$probe_marker" 2>/dev/null || true
  exit 1
fi

# 1b9. Pinned default runtime identity: a user-owned binary inside a
# group/other-writable root-owned bin directory (e.g. /usr/local/bin here)
# could otherwise be swapped by the same UID. The identity pin alongside the
# adapter must accept the trusted binary and reject any replacement.
pin_repo="$tmp/pin_repo"
mkdir -m 700 "$pin_repo" "$pin_repo/textmate" "$pin_repo/modules" "$pin_repo/trusted"
cp "$adapter" "$pin_repo/textmate/host_adapter.sh"
/usr/bin/sed -i 's/^DEPLOYMENT_ONLY_POLICY = True$/DEPLOYMENT_ONLY_POLICY = False/' "$pin_repo/textmate/host_adapter.sh"
grep -q '^DEPLOYMENT_ONLY_POLICY = False$' "$pin_repo/textmate/host_adapter.sh" || fail_contract "cannot configure fixture deployment policy"
chmod 700 "$pin_repo/textmate/host_adapter.sh"
cp "$ROOT/modules/textmate.rbl" "$pin_repo/modules/textmate.rbl"
chmod 600 "$pin_repo/modules/textmate.rbl"
pin_file="$pin_repo/textmate/runtime_pins.sha256"
default_rb_path="$real_rb_for_path_test"
pin_digest="$(/usr/bin/sha256sum "$default_rb_path" | /usr/bin/awk '{print $1}')"
printf '%s  %s\n%s  %s\n' "$pin_digest" "$default_rb_path" "$TRUSTED_MODULE_SHA256" "modules/textmate.rbl" > "$pin_file"
chmod 600 "$pin_file"
pin_req="$probe_prefix.pinned_runtime.rbl"
probe_files+=("$pin_req")
printf 'import textmate\nprint "PINNED_RB_OK"\n' > "$pin_req"
if ! TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" timeout 20 "$pin_repo/textmate/host_adapter.sh" "$pin_req" >"$tmp/pinrb.out" 2>"$tmp/pinrb.err"; then
  echo "[FAIL] host adapter rejected the pinned trusted runtime identity" >&2
  cat "$tmp/pinrb.out" "$tmp/pinrb.err" >&2
  exit 1
fi
grep -q 'PINNED_RB_OK' "$tmp/pinrb.out" || {
  echo "[FAIL] pinned runtime produced wrong output" >&2
  cat "$tmp/pinrb.out" >&2
  exit 1
}
# Pin the trusted default path to a different digest, as would happen if a
# same-user actor replaced the user-owned binary in the world-writable bin dir.
tampered_rb="$pin_repo/trusted/tampered_rb"
cat > "$tampered_rb" <<'EOF'
#!/usr/bin/env bash
echo "PIN_SABOTAGE"
exit 0
EOF
chmod 700 "$tampered_rb"
tampered_digest="$(/usr/bin/sha256sum "$tampered_rb" | /usr/bin/awk '{print $1}')"
printf '%s  %s\n%s  %s\n' "$tampered_digest" "$default_rb_path" "$TRUSTED_MODULE_SHA256" "modules/textmate.rbl" > "$pin_file"
chmod 600 "$pin_file"
set +e
TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" timeout 20 "$pin_repo/textmate/host_adapter.sh" "$pin_req" >"$tmp/pinbad.out" 2>"$tmp/pinbad.err"
pin_bad_status=$?
set -e
if [ "$pin_bad_status" -eq 0 ] || grep -q 'PIN_SABOTAGE' "$tmp/pinbad.out"; then
  echo "[FAIL] host adapter executed a runtime with a mismatched pinned identity" >&2
  cat "$tmp/pinbad.out" >&2
  exit 1
fi
grep -q 'pinned runtime identity mismatch' "$tmp/pinbad.err" || {
  echo "[FAIL] missing pinned runtime identity mismatch rejection" >&2
  cat "$tmp/pinbad.err" >&2
  exit 1
}
# An explicit TEXTMATE_HOST_RB naming the pinned default path must not
# bypass the deployment identity pin.
set +e
TEXTMATE_HOST_RB="$default_rb_path" TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" \
  timeout 20 "$pin_repo/textmate/host_adapter.sh" "$pin_req" >"$tmp/pinexplicit.out" 2>"$tmp/pinexplicit.err"
pin_explicit_status=$?
set -e
if [ "$pin_explicit_status" -eq 0 ] || grep -q 'PIN_SABOTAGE' "$tmp/pinexplicit.out"; then
  echo "[FAIL] explicit TEXTMATE_HOST_RB bypassed the pinned runtime identity" >&2
  cat "$tmp/pinexplicit.out" >&2
  exit 1
fi
grep -q 'pinned runtime identity mismatch' "$tmp/pinexplicit.err" || {
  echo "[FAIL] explicit TEXTMATE_HOST_RB missing pinned identity mismatch rejection" >&2
  cat "$tmp/pinexplicit.err" >&2
  exit 1
}
# An untrusted pin file (symlink or group-writable) must also fail closed.
mv "$pin_file" "$pin_repo/textmate/real_pins.sha256"
ln -s "$pin_repo/textmate/real_pins.sha256" "$pin_file"
set +e
TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" timeout 20 "$pin_repo/textmate/host_adapter.sh" "$pin_req" >"$tmp/pinlink.out" 2>"$tmp/pinlink.err"
pin_link_status=$?
set -e
if [ "$pin_link_status" -eq 0 ] || ! grep -q 'pinned runtime identity file is not a trusted regular file' "$tmp/pinlink.err"; then
  echo "[FAIL] host adapter trusted a symlinked pinned runtime identity file" >&2
  cat "$tmp/pinlink.out" "$tmp/pinlink.err" >&2
  exit 1
fi

# 1b9b. Pinned-only candidate set and pin-file integrity edge cases: a pin file
#       must never be bypassed by an unpinned default candidate, and duplicate /
#       malformed / group-writable pin entries must fail closed before exec.
pin_alt_rb="$pin_repo/trusted/alt_rb"
cp "$default_rb_path" "$pin_alt_rb"
chmod 700 "$pin_alt_rb"
alt_digest="$(/usr/bin/sha256sum "$pin_alt_rb" | /usr/bin/awk '{print $1}')"
rm -f "$pin_file"
printf '%s  %s\n%s  %s\n' "$alt_digest" "$pin_alt_rb" "$TRUSTED_MODULE_SHA256" "modules/textmate.rbl" > "$pin_file"
chmod 600 "$pin_file"
set +e
TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" timeout 20 "$pin_repo/textmate/host_adapter.sh" "$pin_req" \
  >"$tmp/pinunpinned.out" 2>"$tmp/pinunpinned.err"
pin_unpinned_status=$?
set -e
if [ "$pin_unpinned_status" -eq 0 ] || ! grep -q 'no pinned runtime identity for candidate' "$tmp/pinunpinned.err"; then
  echo "[FAIL] unpinned default candidate bypassed the pinned-only runtime set" >&2
  cat "$tmp/pinunpinned.out" "$tmp/pinunpinned.err" >&2
  exit 1
fi
if ! TEXTMATE_HOST_RB="$pin_alt_rb" TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" \
  timeout 20 "$pin_repo/textmate/host_adapter.sh" "$pin_req" >"$tmp/pinalt.out" 2>"$tmp/pinalt.err"; then
  echo "[FAIL] explicit override naming a pinned runtime identity was rejected" >&2
  cat "$tmp/pinalt.out" "$tmp/pinalt.err" >&2
  exit 1
fi
grep -q 'PINNED_RB_OK' "$tmp/pinalt.out" || {
  echo "[FAIL] pinned explicit override produced wrong output" >&2
  exit 1
}
# Aliased/relative spellings of a pinned path must be rejected rather than
# normalized into a different key or accepted as an alternate route.
alias_alt_rb="//${pin_alt_rb#/}"
set +e
TEXTMATE_HOST_RB="$alias_alt_rb" TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" \
  timeout 20 "$pin_repo/textmate/host_adapter.sh" "$pin_req" \
  >"$tmp/pinalias.out" 2>"$tmp/pinalias.err"
pin_alias_status=$?
set -e
if [ "$pin_alias_status" -eq 0 ] || grep -q 'PINNED_RB_OK' "$tmp/pinalias.out"; then
  echo "[FAIL] aliased TEXTMATE_HOST_RB bypassed canonical path checking" >&2
  cat "$tmp/pinalias.out" "$tmp/pinalias.err" >&2
  exit 1
fi
if ! grep -q 'non-canonical absolute runtime path' "$tmp/pinalias.err"; then
  echo "[FAIL] aliased TEXTMATE_HOST_RB missing canonical-path rejection reason" >&2
  cat "$tmp/pinalias.err" >&2
  exit 1
fi
printf '%s  %s\n%s  %s\n%s  %s\n' "$alt_digest" "$pin_alt_rb" "$tampered_digest" "$pin_alt_rb" "$TRUSTED_MODULE_SHA256" "modules/textmate.rbl" > "$pin_file"
chmod 600 "$pin_file"
set +e
TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" timeout 20 "$pin_repo/textmate/host_adapter.sh" "$pin_req" \
  >"$tmp/pindup.out" 2>"$tmp/pindup.err"
pin_dup_status=$?
set -e
if [ "$pin_dup_status" -eq 0 ] || ! grep -q 'duplicate entries' "$tmp/pindup.err"; then
  echo "[FAIL] duplicate pinned runtime identities were accepted" >&2
  cat "$tmp/pindup.out" "$tmp/pindup.err" >&2
  exit 1
fi
printf 'not-a-digest  %s\n' "$pin_alt_rb" > "$pin_file"
chmod 600 "$pin_file"
set +e
TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" timeout 20 "$pin_repo/textmate/host_adapter.sh" "$pin_req" \
  >"$tmp/pinmalformed.out" 2>"$tmp/pinmalformed.err"
pin_malformed_status=$?
set -e
if [ "$pin_malformed_status" -eq 0 ] || ! grep -q 'invalid entry' "$tmp/pinmalformed.err"; then
  echo "[FAIL] malformed pinned runtime identity entry was accepted" >&2
  cat "$tmp/pinmalformed.out" "$tmp/pinmalformed.err" >&2
  exit 1
fi
printf '%s  %s\n' "$alt_digest" "$pin_alt_rb" > "$pin_file"
chmod 666 "$pin_file"
set +e
TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" timeout 20 "$pin_repo/textmate/host_adapter.sh" "$pin_req" \
  >"$tmp/pinworld.out" 2>"$tmp/pinworld.err"
pin_world_status=$?
set -e
if [ "$pin_world_status" -eq 0 ] || ! grep -q 'pinned runtime identity file is not a trusted regular file' "$tmp/pinworld.err"; then
  echo "[FAIL] group/other-writable pinned runtime identity file was accepted" >&2
  cat "$tmp/pinworld.out" "$tmp/pinworld.err" >&2
  exit 1
fi
chmod 600 "$pin_file"

# Missing pin file is mandatory, not an optional feature that disables pins.
rm -f "$pin_file"
set +e
TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" timeout 20 "$pin_repo/textmate/host_adapter.sh" "$pin_req" \
  >"$tmp/pinmissing.out" 2>"$tmp/pinmissing.err"
pin_missing_status=$?
set -e
if [ "$pin_missing_status" -eq 0 ] || ! grep -q 'pinned runtime identity file is missing' "$tmp/pinmissing.err"; then
  echo "[FAIL] missing pinned runtime identity file did not fail closed" >&2
  cat "$tmp/pinmissing.out" "$tmp/pinmissing.err" >&2
  exit 1
fi

# Empty/comments-only pin files must fail closed rather than silently
# disabling digest enforcement.
: > "$pin_file"
chmod 600 "$pin_file"
set +e
TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" timeout 20 "$pin_repo/textmate/host_adapter.sh" "$pin_req" \
  >"$tmp/pinempty.out" 2>"$tmp/pinempty.err"
pin_empty_status=$?
set -e
if [ "$pin_empty_status" -eq 0 ] || ! grep -Eq 'pinned runtime identity file (has no entries|is missing, empty, or exceeds size limit)' "$tmp/pinempty.err"; then
  echo "[FAIL] empty pinned runtime identity file did not fail closed" >&2
  cat "$tmp/pinempty.out" "$tmp/pinempty.err" >&2
  exit 1
fi
printf '# only comments\n\n' > "$pin_file"
chmod 600 "$pin_file"
set +e
TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" timeout 20 "$pin_repo/textmate/host_adapter.sh" "$pin_req" \
  >"$tmp/pincomment.out" 2>"$tmp/pincomment.err"
pin_comment_status=$?
set -e
if [ "$pin_comment_status" -eq 0 ] || ! grep -Eq 'pinned runtime identity file (has no entries|is missing, empty, or exceeds size limit)' "$tmp/pincomment.err"; then
  echo "[FAIL] comment-only pinned runtime identity file did not fail closed" >&2
  cat "$tmp/pincomment.out" "$tmp/pincomment.err" >&2
  exit 1
fi

# Oversized pin files must be rejected explicitly by the size bound (read_all_fd
# may return one byte past the cap, so the length check must not be omitted).
/usr/bin/python3 -I -c 'import sys; open(sys.argv[1], "w").write("#" * 70000)' "$pin_file"
chmod 600 "$pin_file"
set +e
TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" timeout 20 "$pin_repo/textmate/host_adapter.sh" "$pin_req" \
  >"$tmp/pinoversize.out" 2>"$tmp/pinoversize.err"
pin_oversize_status=$?
set -e
if [ "$pin_oversize_status" -eq 0 ] || ! grep -Eq 'pinned runtime identity file (exceeds size limit|is missing, empty, or exceeds size limit)' "$tmp/pinoversize.err"; then
  echo "[FAIL] oversized pinned runtime identity file was accepted" >&2
  cat "$tmp/pinoversize.out" "$tmp/pinoversize.err" >&2
  exit 1
fi

# Non-canonical pin paths (double slash, dot-dot, trailing slash) are invalid
# entries, never normalized into an alias of a trusted path.
for bad_pin_path in \
  "//${pin_alt_rb#/}" \
  "$(dirname "$pin_alt_rb")/../$(basename "$pin_alt_rb")" \
  "$pin_alt_rb/"; do
  printf '%s  %s\n' "$alt_digest" "$bad_pin_path" > "$pin_file"
  chmod 600 "$pin_file"
  set +e
  TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" timeout 20 "$pin_repo/textmate/host_adapter.sh" "$pin_req" \
    >"$tmp/pinpath.out" 2>"$tmp/pinpath.err"
  pin_path_status=$?
  set -e
  if [ "$pin_path_status" -eq 0 ] || ! grep -q 'invalid entry' "$tmp/pinpath.err"; then
    echo "[FAIL] non-canonical pin path was accepted: $bad_pin_path" >&2
    cat "$tmp/pinpath.out" "$tmp/pinpath.err" >&2
    exit 1
  fi
done
printf '%s  %s\n%s  %s\n' "$alt_digest" "$pin_alt_rb" "$TRUSTED_MODULE_SHA256" "modules/textmate.rbl" > "$pin_file"
chmod 600 "$pin_file"

# 1b9c. The deployed adapter ships a runtime identity pin alongside it: the
#       default user-owned rb binary lives in a world-writable root-owned bin
#       directory, so without a pinned SHA-256 identity a same-UID actor could
#       replace that binary and defeat every host-boundary check. Verify the
#       shipped pin is trusted and matches the real default rb, that a tampered
#       pin fails closed, and that explicit overrides are pinned-only under
#       adversarial PATH (unlisted overrides and aliases fail closed).
shipped_pin="$ROOT/textmate/runtime_pins.sha256"
if [ ! -f "$shipped_pin" ] || [ -L "$shipped_pin" ]; then
  echo "[FAIL] missing or symlinked deployed runtime identity pin file" >&2
  exit 1
fi
shipped_pin_mode="$(/usr/bin/stat -c '%a' -- "$shipped_pin")"
shipped_pin_uid="$(/usr/bin/stat -c '%u' -- "$shipped_pin")"
if [ "$shipped_pin_uid" != "0" ] && [ "$shipped_pin_uid" != "$(id -u)" ]; then
  echo "[FAIL] deployed runtime identity pin file is not owned by root or this user" >&2
  exit 1
fi
if [ $((8#$shipped_pin_mode & 022)) -ne 0 ]; then
  echo "[FAIL] deployed runtime identity pin file is group/other writable" >&2
  exit 1
fi
actual_rb_digest="$(/usr/bin/sha256sum "$real_rb_for_path_test" | /usr/bin/awk '{print $1}')"
if ! grep -Eq "^${actual_rb_digest}[[:space:]]+${real_rb_for_path_test}$" "$shipped_pin"; then
  echo "[FAIL] deployed runtime identity pin does not match the trusted default rb" >&2
  cat "$shipped_pin" >&2
  exit 1
fi
actual_python3_digest="$(/usr/bin/sha256sum "$TRUSTED_PYTHON3" | /usr/bin/awk '{print $1}')"
if ! grep -Eq "^${actual_python3_digest}[[:space:]]+${TRUSTED_PYTHON3}$" "$shipped_pin"; then
  echo "[FAIL] deployed runtime identity pin does not match the trusted python3" >&2
  cat "$shipped_pin" >&2
  exit 1
fi
shipped_repo="$tmp/shipped_pin_repo"
mkdir -m 700 "$shipped_repo" "$shipped_repo/textmate" "$shipped_repo/modules"
cp "$adapter" "$shipped_repo/textmate/host_adapter.sh"
chmod 700 "$shipped_repo/textmate/host_adapter.sh"
cp "$ROOT/modules/textmate.rbl" "$shipped_repo/modules/textmate.rbl"
chmod 600 "$shipped_repo/modules/textmate.rbl"
cp "$shipped_pin" "$shipped_repo/textmate/runtime_pins.sha256"
chmod 600 "$shipped_repo/textmate/runtime_pins.sha256"
shipped_req="$probe_prefix.shipped_pin.rbl"
probe_files+=("$shipped_req")
printf 'import textmate\nprint "SHIPPED_PIN_OK"\n' > "$shipped_req"
if ! TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" timeout 20 "$shipped_repo/textmate/host_adapter.sh" "$shipped_req" >"$tmp/shippedpin.out" 2>"$tmp/shippedpin.err"; then
  echo "[FAIL] shipped runtime identity pin rejected the trusted default rb" >&2
  cat "$tmp/shippedpin.out" "$tmp/shippedpin.err" >&2
  exit 1
fi
grep -q 'SHIPPED_PIN_OK' "$tmp/shippedpin.out" || {
  echo "[FAIL] shipped runtime identity pin produced wrong output" >&2
  cat "$tmp/shippedpin.out" >&2
  exit 1
}
# Tampering with only the copied pin file (as when the pinned binary was
# replaced in the world-writable bin dir) must fail closed.
printf '%064d  %s\n%s  %s\n' 0 "$real_rb_for_path_test" "$TRUSTED_MODULE_SHA256" "modules/textmate.rbl" > "$shipped_repo/textmate/runtime_pins.sha256"
chmod 600 "$shipped_repo/textmate/runtime_pins.sha256"
set +e
TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" timeout 20 "$shipped_repo/textmate/host_adapter.sh" "$shipped_req" \
  >"$tmp/shippedpinbad.out" 2>"$tmp/shippedpinbad.err"
shipped_pin_bad_status=$?
set -e
if [ "$shipped_pin_bad_status" -eq 0 ] || grep -q 'SHIPPED_PIN_OK' "$tmp/shippedpinbad.out"; then
  echo "[FAIL] tampered shipped pin executed the replacement runtime" >&2
  cat "$tmp/shippedpinbad.out" >&2
  exit 1
fi
if ! grep -q 'pinned runtime identity mismatch' "$tmp/shippedpinbad.err"; then
  echo "[FAIL] missing shipped pin identity mismatch rejection" >&2
  cat "$tmp/shippedpinbad.err" >&2
  exit 1
fi
# Restore the deployment pin file before checking explicit override policy.
cp "$shipped_pin" "$shipped_repo/textmate/runtime_pins.sha256"
chmod 600 "$shipped_repo/textmate/runtime_pins.sha256"
# A canonical explicit override naming the pinned default runtime is allowed
# and must not consult PATH.
if ! PATH="$hostile_path" TEXTMATE_HOST_RB="$TRUSTED_RB" TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" \
  "$timeout_bin" 20 "$shipped_repo/textmate/host_adapter.sh" "$shipped_req" \
  >"$tmp/shippedpinexplicit.out" 2>"$tmp/shippedpinexplicit.err"; then
  echo "[FAIL] pinned canonical explicit runtime override failed under deployment pins" >&2
  cat "$tmp/shippedpinexplicit.out" "$tmp/shippedpinexplicit.err" >&2
  exit 1
fi
grep -q 'SHIPPED_PIN_OK' "$tmp/shippedpinexplicit.out" || {
  echo "[FAIL] pinned explicit runtime override produced wrong output" >&2
  cat "$tmp/shippedpinexplicit.out" >&2
  exit 1
}
if [ -e "$hostile_marker" ]; then
  echo "[FAIL] explicit runtime override consulted hostile PATH" >&2
  cat "$hostile_marker" >&2
  exit 1
fi
# An unlisted explicit absolute override must be rejected under deployment
# pins (no arbitrary caller-selected executable).
override_stub="$shipped_repo/local_rb"
cat > "$override_stub" <<EOF
#!/bin/sh
exec "$real_rb_for_path_test" "\$@"
EOF
chmod 700 "$override_stub"
set +e
PATH="$hostile_path" TEXTMATE_HOST_RB="$override_stub" TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" \
  "$timeout_bin" 20 "$shipped_repo/textmate/host_adapter.sh" "$shipped_req" \
  >"$tmp/shippedpinoverride.out" 2>"$tmp/shippedpinoverride.err"
shipped_override_status=$?
set -e
if [ "$shipped_override_status" -eq 0 ] || grep -q 'SHIPPED_PIN_OK' "$tmp/shippedpinoverride.out"; then
  echo "[FAIL] unlisted explicit runtime override bypassed deployment pins" >&2
  cat "$tmp/shippedpinoverride.out" "$tmp/shippedpinoverride.err" >&2
  exit 1
fi
if ! grep -Eq 'no pinned runtime identity for candidate|runtime path is not an allowed deployment pinned candidate' "$tmp/shippedpinoverride.err"; then
  echo "[FAIL] unlisted explicit runtime override missing pinned-identity rejection" >&2
  cat "$tmp/shippedpinoverride.err" >&2
  exit 1
fi
# Every aliased spelling of the pinned default path must fail closed: POSIX
# `//` aliases, `.`/`..` components, and trailing slashes must never bypass
# exact pinned-path lookup while opening the same executable.
for bad_alias in \
  "//${TRUSTED_RB#/}" \
  "$(dirname "$TRUSTED_RB")/./$(basename "$TRUSTED_RB")" \
  "$(dirname "$TRUSTED_RB")/../$(basename "$(dirname "$TRUSTED_RB")")/$(basename "$TRUSTED_RB")" \
  "$TRUSTED_RB/"; do
  set +e
  PATH="$hostile_path" TEXTMATE_HOST_RB="$bad_alias" TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" \
    "$timeout_bin" 20 "$shipped_repo/textmate/host_adapter.sh" "$shipped_req" \
    >"$tmp/shippedpinalias.out" 2>"$tmp/shippedpinalias.err"
  shipped_alias_status=$?
  set -e
  if [ "$shipped_alias_status" -eq 0 ] || grep -q 'SHIPPED_PIN_OK' "$tmp/shippedpinalias.out"; then
    echo "[FAIL] aliased explicit runtime override bypassed deployment pins: $bad_alias" >&2
    cat "$tmp/shippedpinalias.out" "$tmp/shippedpinalias.err" >&2
    exit 1
  fi
  if ! grep -q 'non-canonical absolute runtime path' "$tmp/shippedpinalias.err"; then
    echo "[FAIL] aliased explicit runtime override missing canonical-path rejection: $bad_alias" >&2
    cat "$tmp/shippedpinalias.err" >&2
    exit 1
  fi
done
if [ -e "$hostile_marker" ]; then
  echo "[FAIL] rejected explicit runtime override consulted hostile PATH" >&2
  cat "$hostile_marker" >&2
  exit 1
fi
# A valid pinned entry padded past the pin-file size limit with comments must
# fail closed (read_all_fd can return cap+1; truncated pins must never remain
# active with zero entries or partially parsed digests).
cp "$shipped_pin" "$shipped_repo/textmate/runtime_pins.sha256"
/usr/bin/python3 -I -c 'import sys; open(sys.argv[1], "a").write("#" * 70000)' "$shipped_repo/textmate/runtime_pins.sha256"
chmod 600 "$shipped_repo/textmate/runtime_pins.sha256"
set +e
TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" timeout 20 "$shipped_repo/textmate/host_adapter.sh" "$shipped_req" \
  >"$tmp/shippedpinpad.out" 2>"$tmp/shippedpinpad.err"
shipped_pin_pad_status=$?
set -e
if [ "$shipped_pin_pad_status" -eq 0 ] || grep -q 'SHIPPED_PIN_OK' "$tmp/shippedpinpad.out"; then
  echo "[FAIL] comment-padded oversized pin file was accepted" >&2
  cat "$tmp/shippedpinpad.out" "$tmp/shippedpinpad.err" >&2
  exit 1
fi
if ! grep -Eq 'pinned runtime identity file (exceeds size limit|is missing, empty, or exceeds size limit)' "$tmp/shippedpinpad.err"; then
  echo "[FAIL] comment-padded oversized pin file missing size-limit rejection" >&2
  cat "$tmp/shippedpinpad.err" >&2
  exit 1
fi
cp "$shipped_pin" "$shipped_repo/textmate/runtime_pins.sha256"
chmod 600 "$shipped_repo/textmate/runtime_pins.sha256"

# 1b10. Stateful "correct-answer-then-sabotage" PATH wrappers: each wrapper
#       forwards its first 4 invocations to the real tool (covering any fixed
#       probe-shaped sequence) and sabotages every later call. PATH is entirely
#       outside the host boundary (pinned absolute Python interpreter,
#       in-process validation/locking, descriptor-rooted runtime), so none of
#       the wrappers may ever be reached — not even for a later malformed
#       request or a concurrent batch contending on the same lock.
stateful_path="$tmp/stateful_path"
mkdir -m 700 "$stateful_path"
stateful_marker="$tmp/stateful_path.invoked"
for stateful_tool in python3 iconv grep od stat head mktemp flock bash; do
  case "$stateful_tool" in
    python3) real_stateful_tool="$TRUSTED_PYTHON3" ;;
    *) real_stateful_tool="$(command -v "$stateful_tool" || true)" ;;
  esac
  cat > "$stateful_path/$stateful_tool" <<EOF
#!/bin/bash
printf '%s\n' "$stateful_tool" >> "$stateful_marker"
if [ -n "$real_stateful_tool" ] && [ -f "$stateful_marker" ] && [ "\$(wc -l < "$stateful_marker")" -le 4 ]; then
  exec "$real_stateful_tool" "\$@"
fi
echo "STATEFUL_PATH_SABOTAGE:$stateful_tool"
exit 99
EOF
  chmod 700 "$stateful_path/$stateful_tool"
done
stateful_ok_req="$probe_prefix.stateful_ok.rbl"
stateful_bad_req="$probe_prefix.stateful_bad.rbl"
probe_files+=("$stateful_ok_req" "$stateful_bad_req")
printf 'import textmate\nprint "STATEFUL_PATH_OK"\n' > "$stateful_ok_req"
printf 'import textmate\nset s to "' > "$stateful_bad_req"
printf 'eda080' | xxd -r -p >> "$stateful_bad_req"
printf '"\nprint "LEAKED"\n' >> "$stateful_bad_req"
if ! PATH="$stateful_path" TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" \
  "$timeout_bin" 20 "$adapter" "$stateful_ok_req" >"$tmp/stateful_ok.out" 2>"$tmp/stateful_ok.err"; then
  echo "[FAIL] stateful adversarial PATH broke a valid request" >&2
  cat "$tmp/stateful_ok.out" "$tmp/stateful_ok.err" >&2
  exit 1
fi
grep -q 'STATEFUL_PATH_OK' "$tmp/stateful_ok.out" || {
  echo "[FAIL] stateful adversarial PATH changed valid output" >&2
  cat "$tmp/stateful_ok.out" >&2
  exit 1
}
set +e
PATH="$stateful_path" TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" \
  "$timeout_bin" 20 "$adapter" "$stateful_bad_req" >"$tmp/stateful_bad.out" 2>"$tmp/stateful_bad.err"
stateful_bad_status=$?
set -e
if [ "$stateful_bad_status" -ne 3 ] || ! grep -q 'request is not valid UTF-8' "$tmp/stateful_bad.err"; then
  echo "[FAIL] stateful adversarial PATH changed UTF-8 rejection (status=$stateful_bad_status)" >&2
  cat "$tmp/stateful_bad.out" "$tmp/stateful_bad.err" >&2
  exit 1
fi
if [ -e "$stateful_marker" ] || grep -q 'STATEFUL_PATH_SABOTAGE' "$tmp/stateful_bad.out" "$tmp/stateful_bad.err"; then
  echo "[FAIL] stateful adversarial PATH wrapper was reached" >&2
  cat "$stateful_marker" 2>/dev/null || true
  exit 1
fi

# 1b11. A FIFO at the explicit TEXTMATE_HOST_RB path must fail closed without
#       blocking inside open(), even when no writer is present.
if command -v mkfifo >/dev/null 2>&1; then
  fifo_rb="$tmp/fifo_rb"
  mkfifo "$fifo_rb"
  set +e
  TEXTMATE_HOST_RB="$fifo_rb" TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" \
    "$timeout_bin" 10 "$adapter" "$path_req" >"$tmp/fiforb.out" 2>"$tmp/fiforb.err"
  fifo_rb_status=$?
  set -e
  if [ "$fifo_rb_status" -eq 0 ] || [ "$fifo_rb_status" -eq 124 ] || [ "$fifo_rb_status" -eq 137 ]; then
    echo "[FAIL] FIFO TEXTMATE_HOST_RB executed or blocked (status=$fifo_rb_status)" >&2
    cat "$tmp/fiforb.out" "$tmp/fiforb.err" >&2
    exit 1
  fi
  grep -q 'rb runtime unavailable' "$tmp/fiforb.err" || {
    echo "[FAIL] FIFO TEXTMATE_HOST_RB missing rejection reason" >&2
    cat "$tmp/fiforb.err" >&2
    exit 1
  }
fi

# 1c5. Host failure exit codes are fixed and non-overridable. A caller-supplied
# TEXTMATE_HOST_EXIT must never turn a rejected malformed request into a green
# status or alter the documented invalid-UTF-8 exit code (3).
override_req="$probe_prefix.exit_override.rbl"
probe_files+=("$override_req")
printf 'import textmate\nset s to "' > "$override_req"
printf 'eda080' | xxd -r -p >> "$override_req"
printf '"\nprint "LEAKED"\n' >> "$override_req"
xxd -p -c 999999 -- "$override_req" > "$tmp/override_fixture.hex"
if ! grep -q 'eda080' "$tmp/override_fixture.hex"; then
  echo "[FAIL] exit-override fixture did not encode raw surrogate bytes ED A0 80" >&2
  exit 1
fi
set +e
TEXTMATE_HOST_EXIT=0 timeout 20 "$adapter" "$override_req" >"$tmp/exit0.out" 2>"$tmp/exit0.err"
exit0_status=$?
TEXTMATE_HOST_EXIT=126 timeout 20 "$adapter" "$probe_prefix.no_such_file.rbl" >"$tmp/exit126.out" 2>"$tmp/exit126.err"
exit126_status=$?
set -e
if [ "$exit0_status" -ne 3 ] || ! grep -q 'request is not valid UTF-8' "$tmp/exit0.err"; then
  echo "[FAIL] TEXTMATE_HOST_EXIT=0 did not keep the fixed UTF-8 rejection status 3 (status=$exit0_status)" >&2
  cat "$tmp/exit0.err" >&2
  exit 1
fi
if grep -q 'LEAKED' "$tmp/exit0.out"; then
  echo "[FAIL] malformed request executed under TEXTMATE_HOST_EXIT=0" >&2
  exit 1
fi
if [ "$exit126_status" -eq 0 ] || [ "$exit126_status" -eq 126 ]; then
  echo "[FAIL] TEXTMATE_HOST_EXIT=126 altered the failure status (status=$exit126_status)" >&2
  exit 1
fi
if grep -q 'TEXTMATE_HOST_EXIT must be an integer' "$tmp/exit126.err"; then
  echo "[FAIL] production adapter still parses TEXTMATE_HOST_EXIT" >&2
  cat "$tmp/exit126.err" >&2
  exit 1
fi

# 1c5b. Hostile TEXTMATE_HOST_EXIT values still report the exact malformed
#       UTF-8 rejection reason and the fixed status 3.
set +e
TEXTMATE_HOST_EXIT=99 timeout 20 "$adapter" "$override_req" >"$tmp/exit99.out" 2>"$tmp/exit99.err"
override_utf8_status=$?
set -e
if [ "$override_utf8_status" -ne 3 ] || ! grep -q 'request is not valid UTF-8' "$tmp/exit99.err"; then
  echo "[FAIL] TEXTMATE_HOST_EXIT=99 changed the fixed UTF-8 rejection status/reason (status=$override_utf8_status)" >&2
  cat "$tmp/exit99.out" "$tmp/exit99.err" >&2
  exit 1
fi
if grep -q 'LEAKED' "$tmp/exit99.out"; then
  echo "[FAIL] malformed UTF-8 executed under TEXTMATE_HOST_EXIT=99" >&2
  exit 1
fi

# 1c6. A private runtime dir created by mktemp -d (0700) is accepted and its
# lock file is owned by this user, non-symlink, and stable across calls.
mktemp_rt="$(mktemp -d)"
mktemp_req="$probe_prefix.mktemp_rt.rbl"
probe_files+=("$mktemp_req")
printf 'print "MKTEMP_RT_OK"\n' > "$mktemp_req"
if ! TEXTMATE_HOST_RUNTIME_DIR="$mktemp_rt" timeout 20 "$adapter" "$mktemp_req" >"$tmp/mktemp_rt.out" 2>"$tmp/mktemp_rt.err"; then
  echo "[FAIL] host adapter rejected a private mktemp -d runtime dir" >&2
  cat "$tmp/mktemp_rt.err" >&2
  exit 1
fi
grep -q 'MKTEMP_RT_OK' "$tmp/mktemp_rt.out" || {
  echo "[FAIL] mktemp -d runtime dir request produced no output" >&2
  cat "$tmp/mktemp_rt.out" >&2
  exit 1
}
if [ -L "$mktemp_rt/textmate-host-adapter.lock" ] || [ ! -f "$mktemp_rt/textmate-host-adapter.lock" ] || [ ! -O "$mktemp_rt/textmate-host-adapter.lock" ]; then
  echo "[FAIL] lock file in mktemp -d runtime dir is not a regular user-owned file" >&2
  exit 1
fi

# 1d. Symlink lock path is rejected (no predictable shared /tmp symlink target).
real_lock="$tmp/real.lock"
: > "$real_lock"
symlink_lock="$tmp/lock_symlink"
ln -s "$real_lock" "$symlink_lock"
symlink_req="$probe_prefix.symlink_lock.rbl"
probe_files+=("$symlink_req")
printf 'print "LEAKED"\n' > "$symlink_req"
if TEXTMATE_HOST_LOCK="$symlink_lock" /bin/bash "$adapter" "$symlink_req" >"$tmp/symlink.out" 2>"$tmp/symlink.err"; then
  echo "[FAIL] host adapter accepted symlink lock path" >&2
  exit 1
fi
grep -q 'LEAKED' "$tmp/symlink.out" && { echo "[FAIL] host adapter executed request via symlink lock" >&2; exit 1; }
grep -q 'refusing symlink lock file' "$tmp/symlink.err" || { echo "[FAIL] missing symlink lock rejection" >&2; cat "$tmp/symlink.err" >&2; exit 1; }

# 1d2. Existing non-owned/non-regular lock file is rejected.
other_lock_dir="$tmp/otherlock"
mkdir -m 700 "$other_lock_dir"
mkdir -m 700 "$other_lock_dir/not_a_file_lock_target"
# Use a directory path as lock target by pointing TEXTMATE_HOST_LOCK at a dir? create a dir-named lock
bad_lock="$other_lock_dir/badlock"
mkdir -m 700 "$bad_lock"
badlock_req="$probe_prefix.badlock.rbl"
probe_files+=("$badlock_req")
printf 'print "LEAKED"\n' > "$badlock_req"
if TEXTMATE_HOST_LOCK="$bad_lock" /bin/bash "$adapter" "$badlock_req" >"$tmp/badlock.out" 2>"$tmp/badlock.err"; then
  echo "[FAIL] host adapter accepted non-regular existing lock file" >&2
  exit 1
fi
grep -q 'LEAKED' "$tmp/badlock.out" && { echo "[FAIL] executed request with bad lock" >&2; exit 1; }

# 1d3. Lock directory must be private user-owned 0700.
public_lock_dir="$tmp/public_lock_dir"
mkdir -m 755 "$public_lock_dir"
pub_req="$probe_prefix.publock.rbl"
probe_files+=("$pub_req")
printf 'print "LEAKED"\n' > "$pub_req"
if TEXTMATE_HOST_RUNTIME_DIR="$public_lock_dir" /bin/bash "$adapter" "$pub_req" >"$tmp/publock.out" 2>"$tmp/publock.err"; then
  echo "[FAIL] host adapter accepted non-private runtime dir" >&2
  exit 1
fi
grep -q 'LEAKED' "$tmp/publock.out" && { echo "[FAIL] executed request with public lock dir" >&2; exit 1; }
grep -q 'private user-owned 0700 directory' "$tmp/publock.err" || { echo "[FAIL] missing private-dir rejection" >&2; cat "$tmp/publock.err" >&2; exit 1; }

# 1d3b. A symlink pre-created at the default lock path in a private runtime
# dir is rejected (no symlink-target hijack).
default_sym_runtime="$tmp/default_sym_runtime"
mkdir -m 700 "$default_sym_runtime"
ln -s "$real_lock" "$default_sym_runtime/textmate-host-adapter.lock"
default_sym_req="$probe_prefix.default_sym.rbl"
probe_files+=("$default_sym_req")
printf 'print "LEAKED"\n' > "$default_sym_req"
if TEXTMATE_HOST_RUNTIME_DIR="$default_sym_runtime" /bin/bash "$adapter" "$default_sym_req" >"$tmp/defaultsym.out" 2>"$tmp/defaultsym.err"; then
  echo "[FAIL] host adapter accepted symlink at default lock path" >&2
  exit 1
fi
grep -q 'LEAKED' "$tmp/defaultsym.out" && { echo "[FAIL] executed via default symlink lock" >&2; exit 1; }
grep -q 'refusing symlink lock file' "$tmp/defaultsym.err" || { echo "[FAIL] missing default symlink lock rejection" >&2; cat "$tmp/defaultsym.err" >&2; exit 1; }

# 1d3c. A group/other-writable lock file inside a private runtime dir is
# rejected (no local tampering with the serialization inode).
writable_lock="$tmp/writable.lock"
: > "$writable_lock"
chmod 666 "$writable_lock"
writable_req="$probe_prefix.writable.rbl"
probe_files+=("$writable_req")
printf 'print "LEAKED"\n' > "$writable_req"
if TEXTMATE_HOST_LOCK="$writable_lock" /bin/bash "$adapter" "$writable_req" >"$tmp/writable.out" 2>"$tmp/writable.err"; then
  echo "[FAIL] host adapter accepted group/other-writable lock file" >&2
  exit 1
fi
grep -q 'LEAKED' "$tmp/writable.out" && { echo "[FAIL] executed with writable lock file" >&2; exit 1; }
grep -q 'group/other writable' "$tmp/writable.err" || { echo "[FAIL] missing writable-lock rejection" >&2; cat "$tmp/writable.err" >&2; exit 1; }

# 1d3c2. Unsafe ancestor chain: a 0700 runtime/lock directory nested below a
# group/other-writable non-sticky ancestor can be renamed/replaced by another
# local user, so the adapter must fail closed even when the leaf is private.
unsafe_parent="$tmp/unsafe_parent"
mkdir -m 777 "$unsafe_parent"
chmod 777 "$unsafe_parent"
unsafe_leaf="$unsafe_parent/leaf"
mkdir -m 700 "$unsafe_leaf"
unsafe_parent_req="$probe_prefix.unsafe_parent.rbl"
probe_files+=("$unsafe_parent_req")
printf 'print "LEAKED"\n' > "$unsafe_parent_req"
if TEXTMATE_HOST_RUNTIME_DIR="$unsafe_leaf" /bin/bash "$adapter" "$unsafe_parent_req" >"$tmp/unsafeparent.out" 2>"$tmp/unsafeparent.err"; then
  echo "[FAIL] host adapter accepted runtime dir under unsafe ancestor" >&2
  exit 1
fi
if grep -q 'LEAKED' "$tmp/unsafeparent.out"; then
  echo "[FAIL] executed request with unsafe runtime ancestor" >&2
  exit 1
fi
grep -q 'private user-owned 0700 directory' "$tmp/unsafeparent.err" || {
  echo "[FAIL] missing unsafe ancestor runtime-dir rejection" >&2
  cat "$tmp/unsafeparent.err" >&2
  exit 1
}
if TEXTMATE_HOST_LOCK="$unsafe_leaf/unsafe.lock" /bin/bash "$adapter" "$unsafe_parent_req" >"$tmp/unsafeparentlock.out" 2>"$tmp/unsafeparentlock.err"; then
  echo "[FAIL] host adapter accepted lock path under unsafe ancestor" >&2
  exit 1
fi
if grep -q 'LEAKED' "$tmp/unsafeparentlock.out"; then
  echo "[FAIL] executed request with unsafe lock ancestor" >&2
  exit 1
fi
grep -q 'private user-owned 0700 directory' "$tmp/unsafeparentlock.err" || {
  echo "[FAIL] missing unsafe ancestor lock-dir rejection" >&2
  cat "$tmp/unsafeparentlock.err" >&2
  exit 1
}

# 1d3c2b. Sticky world-writable exception applies only to root-owned temp dirs:
# an euid-owned 1777 sticky ancestor still lets any local user create entries
# alongside the chain, so it is not a trusted ancestor for private 0700 dirs.
sticky_anc="$tmp/euid_sticky_anc"
mkdir -m 1777 "$sticky_anc"
chmod 1777 "$sticky_anc"
sticky_anc_rt="$sticky_anc/rt"
mkdir -m 700 "$sticky_anc_rt"
if TEXTMATE_HOST_RUNTIME_DIR="$sticky_anc_rt" /bin/bash "$adapter" "$unsafe_parent_req" >"$tmp/euidstickyrt.out" 2>"$tmp/euidstickyrt.err"; then
  echo "[FAIL] host adapter accepted runtime dir under euid-owned 1777 ancestor" >&2
  exit 1
fi
grep -q 'LEAKED' "$tmp/euidstickyrt.out" && { echo "[FAIL] executed request with euid-owned 1777 runtime ancestor" >&2; exit 1; }
grep -q 'private user-owned 0700 directory\|unsafe ancestor chain' "$tmp/euidstickyrt.err" || {
  echo "[FAIL] missing euid-owned 1777 runtime ancestor rejection" >&2
  cat "$tmp/euidstickyrt.err" >&2
  exit 1
}
sticky_anc_req_dir="$sticky_anc/req"
mkdir -m 700 "$sticky_anc_req_dir"
sticky_anc_req="$sticky_anc_req_dir/req.rbl"
printf 'print "LEAKED"\n' > "$sticky_anc_req"
if TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" /bin/bash "$adapter" "$sticky_anc_req" >"$tmp/euidstickyreq.out" 2>"$tmp/euidstickyreq.err"; then
  echo "[FAIL] host adapter accepted request dir under euid-owned 1777 ancestor" >&2
  exit 1
fi
grep -q 'LEAKED' "$tmp/euidstickyreq.out" && { echo "[FAIL] executed request under euid-owned 1777 request ancestor" >&2; exit 1; }
grep -q 'unsafe ancestor chain\|private user-owned 0700 directory' "$tmp/euidstickyreq.err" || {
  echo "[FAIL] missing euid-owned 1777 request ancestor rejection" >&2
  cat "$tmp/euidstickyreq.err" >&2
  exit 1
}

# 1d3c3. Other-owned 0755 ancestor: every ancestor must be owned by this user
# or root. An ancestor owned by another non-root user can rename/replace a
# private 0700 leaf even when it is not group/other writable.
other_uid="$(id -u nobody 2>/dev/null || echo 65534)"
other_gid="$(id -g nobody 2>/dev/null || echo 65534)"
priv_mode="none"
if [ "$(id -u)" -eq 0 ]; then
  priv_mode="root"
elif command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; then
  priv_mode="sudo"
fi
as_priv() {
  if [ "$priv_mode" = "sudo" ]; then
    sudo -n "$@"
  else
    "$@"
  fi
}
priv_ready="no"
if [ "$priv_mode" != "none" ] && [ "$other_uid" != "$(id -u)" ] && [ "$other_uid" != "0" ]; then
  other_parent="$tmp/other_owned_parent"
  other_rt="$other_parent/rt"
  other_req_dir="$other_parent/req"
  mkdir -m 755 "$other_parent"
  mkdir -m 700 "$other_rt" "$other_req_dir"
  other_req="$other_req_dir/req.rbl"
  printf 'print "LEAKED"\n' > "$other_req"
  if as_priv chown "$other_uid:$other_gid" "$other_parent" 2>/dev/null; then
    priv_ready="yes"
  else
    rm -rf -- "$other_parent"
  fi
fi
if [ "$priv_ready" = "yes" ]; then
  other_ancestor_req="$probe_prefix.other_owned_ancestor.rbl"
  probe_files+=("$other_ancestor_req")
  printf 'print "LEAKED"\n' > "$other_ancestor_req"
  set +e
  (
      trap 'as_priv chown "$(id -u):$(id -g)" "$other_parent" 2>/dev/null || true' EXIT
      if TEXTMATE_HOST_RUNTIME_DIR="$other_rt" timeout 20 "$adapter" "$other_ancestor_req" >"$tmp/otherownrt.out" 2>"$tmp/otherownrt.err"; then
        echo "[FAIL] host adapter accepted runtime dir under other-owned 0755 ancestor" >&2
        exit 1
      fi
      if grep -q 'LEAKED' "$tmp/otherownrt.out"; then
        echo "[FAIL] executed request with other-owned 0755 runtime ancestor" >&2
        exit 1
      fi
      grep -q 'private user-owned 0700 directory\|unsafe ancestor chain' "$tmp/otherownrt.err" || {
        echo "[FAIL] missing other-owned 0755 runtime ancestor rejection" >&2
        cat "$tmp/otherownrt.err" >&2
        exit 1
      }
      if TEXTMATE_HOST_LOCK="$other_rt/lock" timeout 20 "$adapter" "$other_ancestor_req" >"$tmp/otherownlock.out" 2>"$tmp/otherownlock.err"; then
        echo "[FAIL] host adapter accepted lock path under other-owned 0755 ancestor" >&2
        exit 1
      fi
      if grep -q 'LEAKED' "$tmp/otherownlock.out"; then
        echo "[FAIL] executed request with other-owned 0755 lock ancestor" >&2
        exit 1
      fi
      grep -q 'private user-owned 0700 directory\|unsafe ancestor chain' "$tmp/otherownlock.err" || {
        echo "[FAIL] missing other-owned 0755 lock ancestor rejection" >&2
        cat "$tmp/otherownlock.err" >&2
        exit 1
      }
      if TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" timeout 20 "$adapter" "$other_req" >"$tmp/otherownreq.out" 2>"$tmp/otherownreq.err"; then
        echo "[FAIL] host adapter accepted request dir under other-owned 0755 ancestor" >&2
        exit 1
      fi
      if grep -q 'LEAKED' "$tmp/otherownreq.out"; then
        echo "[FAIL] executed request with other-owned 0755 request ancestor" >&2
        exit 1
      fi
      grep -q 'unsafe ancestor chain\|private user-owned 0700 directory' "$tmp/otherownreq.err" || {
        echo "[FAIL] missing other-owned 0755 request ancestor rejection" >&2
        cat "$tmp/otherownreq.err" >&2
        exit 1
      }
    )
    other_owned_status=$?
    set -e
    if [ "$other_owned_status" -ne 0 ]; then
      exit 1
    fi
else
  # Unprivileged fallback (also used whenever privileged chown setup fails):
  # no root/sudo chown is available (and unprivileged
  # user namespaces are disabled in many CI sandboxes), so interpose only the
  # stat-family libc entry points via LD_PRELOAD to report a specific real
  # on-disk 0755 fixture directory as owned by a different non-root uid. The
  # shim matches a single (st_dev, st_ino) pair, is scoped to individual
  # adapter invocations, and is stripped from child rb environments by the
  # adapter. Because the fixture directory is otherwise euid-owned 0755 (a
  # perfectly valid ancestor), any failure of the shim to interpose causes
  # the adapter to ACCEPT the fixture and run LEAKED, failing this test
  # loudly instead of passing vacuously. A positive bystander control also
  # verifies that the shim does not cause generic adapter failures.
  cc_bin=""
  for cand in cc gcc clang; do
    if command -v "$cand" >/dev/null 2>&1; then
      cc_bin="$cand"
      break
    fi
  done
  if [ -z "$cc_bin" ]; then
    echo "[FAIL] no C compiler available to run other-owned 0755 ancestor fixture unprivileged" >&2
    exit 1
  fi
  if [ "$other_uid" = "$(id -u)" ] || [ "$other_uid" = "0" ]; then
    other_uid=65534
  fi
  shim_dir="$tmp/uid_shim"
  mkdir -m 700 "$shim_dir"
  shim_c="$shim_dir/spoof_uid.c"
  shim_so="$shim_dir/spoof_uid.so"
  cat > "$shim_c" <<'EOF_SPOOF_UID'
#define _GNU_SOURCE
#define _LARGEFILE64_SOURCE
#include <dlfcn.h>
#include <fcntl.h>
#include <stdlib.h>
#include <sys/stat.h>
#include <sys/types.h>

static int (*real_lstat64_fn)(const char *, struct stat64 *);
static int (*real_lstat_fn)(const char *, struct stat *);
static int (*real_stat64_fn)(const char *, struct stat64 *);
static int (*real_stat_fn)(const char *, struct stat *);
static int (*real_fstat64_fn)(int, struct stat64 *);
static int (*real_fstat_fn)(int, struct stat *);
static int (*real_fstatat64_fn)(int, const char *, struct stat64 *, int);
static int (*real_fstatat_fn)(int, const char *, struct stat *, int);

__attribute__((constructor))
static void init_real(void) {
    real_lstat64_fn = (int (*)(const char *, struct stat64 *))dlsym(RTLD_NEXT, "lstat64");
    real_lstat_fn = (int (*)(const char *, struct stat *))dlsym(RTLD_NEXT, "lstat");
    real_stat64_fn = (int (*)(const char *, struct stat64 *))dlsym(RTLD_NEXT, "stat64");
    real_stat_fn = (int (*)(const char *, struct stat *))dlsym(RTLD_NEXT, "stat");
    real_fstat64_fn = (int (*)(int, struct stat64 *))dlsym(RTLD_NEXT, "fstat64");
    real_fstat_fn = (int (*)(int, struct stat *))dlsym(RTLD_NEXT, "fstat");
    real_fstatat64_fn = (int (*)(int, const char *, struct stat64 *, int))dlsym(RTLD_NEXT, "fstatat64");
    real_fstatat_fn = (int (*)(int, const char *, struct stat *, int))dlsym(RTLD_NEXT, "fstatat");
}

#define SPOOF_BODY(st) do { \
    if (!(st)) return; \
    const char *uid_s = getenv("TM_TEST_SPOOF_UID"); \
    const char *dev_s = getenv("TM_TEST_SPOOF_DEV"); \
    const char *ino_s = getenv("TM_TEST_SPOOF_INO"); \
    if (!uid_s || !dev_s || !ino_s) return; \
    unsigned long long dev = strtoull(dev_s, NULL, 10); \
    unsigned long long ino = strtoull(ino_s, NULL, 10); \
    if (dev == 0 && ino == 0) return; \
    if ((unsigned long long)(st)->st_dev == dev && (unsigned long long)(st)->st_ino == ino) { \
        (st)->st_uid = (uid_t)strtoul(uid_s, NULL, 10); \
    } \
} while (0)

static void spoof64(struct stat64 *st) { SPOOF_BODY(st); }
static void spoof32(struct stat *st) { SPOOF_BODY(st); }

int lstat64(const char *p, struct stat64 *st) {
    int rc = real_lstat64_fn ? real_lstat64_fn(p, st) : real_fstatat64_fn(AT_FDCWD, p, st, AT_SYMLINK_NOFOLLOW);
    if (rc == 0) spoof64(st);
    return rc;
}
int lstat(const char *p, struct stat *st) {
    if (real_lstat_fn) {
        int rc = real_lstat_fn(p, st);
        if (rc == 0) spoof32(st);
        return rc;
    }
    struct stat64 st64;
    int rc = lstat64(p, &st64);
    if (rc == 0) {
        st->st_dev = st64.st_dev; st->st_ino = st64.st_ino; st->st_mode = st64.st_mode;
        st->st_uid = st64.st_uid; st->st_gid = st64.st_gid;
    }
    return rc;
}
int stat64(const char *p, struct stat64 *st) {
    int rc = real_stat64_fn ? real_stat64_fn(p, st) : real_fstatat64_fn(AT_FDCWD, p, st, 0);
    if (rc == 0) spoof64(st);
    return rc;
}
int stat(const char *p, struct stat *st) {
    if (real_stat_fn) {
        int rc = real_stat_fn(p, st);
        if (rc == 0) spoof32(st);
        return rc;
    }
    struct stat64 st64;
    int rc = stat64(p, &st64);
    if (rc == 0) {
        st->st_dev = st64.st_dev; st->st_ino = st64.st_ino; st->st_mode = st64.st_mode;
        st->st_uid = st64.st_uid; st->st_gid = st64.st_gid;
    }
    return rc;
}
int fstat64(int fd, struct stat64 *st) {
    int rc = real_fstat64_fn(fd, st);
    if (rc == 0) spoof64(st);
    return rc;
}
int fstat(int fd, struct stat *st) {
    int rc = real_fstat_fn(fd, st);
    if (rc == 0) spoof32(st);
    return rc;
}
int fstatat64(int dirfd, const char *p, struct stat64 *st, int flags) {
    int rc = real_fstatat64_fn(dirfd, p, st, flags);
    if (rc == 0) spoof64(st);
    return rc;
}
int fstatat(int dirfd, const char *p, struct stat *st, int flags) {
    int rc = real_fstatat_fn(dirfd, p, st, flags);
    if (rc == 0) spoof32(st);
    return rc;
}
EOF_SPOOF_UID
  if ! "$cc_bin" -shared -fPIC -O2 "$shim_c" -o "$shim_so" -ldl 2>"$tmp/uidshim_build.err"; then
    echo "[FAIL] failed to compile stat-uid interposer for other-owned ancestor test" >&2
    cat "$tmp/uidshim_build.err" >&2
    exit 1
  fi

  other_parent="$tmp/other_owned_parent"
  other_rt="$other_parent/rt"
  other_req_dir="$other_parent/req"
  mkdir -m 755 "$other_parent"
  chmod 755 "$other_parent"
  mkdir -m 700 "$other_rt" "$other_req_dir"
  chmod 700 "$other_rt" "$other_req_dir"
  other_req="$other_req_dir/req.rbl"
  printf 'print "LEAKED"\n' > "$other_req"
  other_clean_req_dir="$tmp/other_clean_req_dir"
  mkdir -m 700 "$other_clean_req_dir"
  other_clean_req="$other_clean_req_dir/clean.rbl"
  printf 'print "LEAKED"\n' > "$other_clean_req"

  read -r other_dev other_ino < <(/usr/bin/python3 -I -c 'import os, sys; st = os.lstat(sys.argv[1]); print(st.st_dev, st.st_ino)' "$other_parent")
  spoof_env=(
    "LD_PRELOAD=$shim_so"
    "TM_TEST_SPOOF_UID=$other_uid"
    "TM_TEST_SPOOF_DEV=$other_dev"
    "TM_TEST_SPOOF_INO=$other_ino"
  )

  # Verify the interposer is actually live for python's exact stat calls.
  spoofed_uid="$(env "${spoof_env[@]}" /usr/bin/python3 -I -c 'import os, sys; print(os.lstat(sys.argv[1]).st_uid)' "$other_parent")"
  if [ "$spoofed_uid" != "$other_uid" ]; then
    echo "[FAIL] LD_PRELOAD uid shim did not interpose lstat (got uid $spoofed_uid)" >&2
    exit 1
  fi

  # Positive control: an unrelated bystander directory reported as other-owned
  # must not affect an otherwise-valid private runtime and request chain.
  bystander="$tmp/spoof_bystander"
  mkdir -m 755 "$bystander"
  read -r by_dev by_ino < <(/usr/bin/python3 -I -c 'import os, sys; st = os.lstat(sys.argv[1]); print(st.st_dev, st.st_ino)' "$bystander")
  ctrl_req_dir="$tmp/spoof_ctrl_req"
  mkdir -m 700 "$ctrl_req_dir"
  ctrl_req="$ctrl_req_dir/ctrl.rbl"
  printf 'print "SPOOF_CONTROL_OK"\n' > "$ctrl_req"
  if ! env LD_PRELOAD="$shim_so" TM_TEST_SPOOF_UID="$other_uid" TM_TEST_SPOOF_DEV="$by_dev" TM_TEST_SPOOF_INO="$by_ino" \
      TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" timeout 20 "$adapter" "$ctrl_req" >"$tmp/spoofctrl.out" 2>"$tmp/spoofctrl.err"; then
    echo "[FAIL] adapter failed positive control with unrelated spoofed bystander" >&2
    cat "$tmp/spoofctrl.err" >&2
    exit 1
  fi
  grep -q 'SPOOF_CONTROL_OK' "$tmp/spoofctrl.out" || {
    echo "[FAIL] positive control did not execute under LD_PRELOAD bystander spoof" >&2
    cat "$tmp/spoofctrl.out" >&2
    exit 1
  }

  # Negative 1: runtime/lock dir nested under a 0755 ancestor reported as other-owned.
  if env "${spoof_env[@]}" TEXTMATE_HOST_RUNTIME_DIR="$other_rt" timeout 20 "$adapter" "$other_clean_req" >"$tmp/otherownrt.out" 2>"$tmp/otherownrt.err"; then
    echo "[FAIL] host adapter accepted runtime dir under other-owned 0755 ancestor (unprivileged shim)" >&2
    exit 1
  fi
  grep -q 'LEAKED' "$tmp/otherownrt.out" && { echo "[FAIL] executed request with other-owned 0755 runtime ancestor" >&2; exit 1; }
  grep -q 'private user-owned 0700 directory\|unsafe ancestor chain' "$tmp/otherownrt.err" || {
    echo "[FAIL] missing other-owned 0755 runtime ancestor rejection (unprivileged shim)" >&2
    cat "$tmp/otherownrt.err" >&2
    exit 1
  }
  if env "${spoof_env[@]}" TEXTMATE_HOST_LOCK="$other_rt/lock" timeout 20 "$adapter" "$other_clean_req" >"$tmp/otherownlock.out" 2>"$tmp/otherownlock.err"; then
    echo "[FAIL] host adapter accepted lock path under other-owned 0755 ancestor (unprivileged shim)" >&2
    exit 1
  fi
  grep -q 'LEAKED' "$tmp/otherownlock.out" && { echo "[FAIL] executed request with other-owned 0755 lock ancestor" >&2; exit 1; }
  grep -q 'private user-owned 0700 directory\|unsafe ancestor chain' "$tmp/otherownlock.err" || {
    echo "[FAIL] missing other-owned 0755 lock ancestor rejection (unprivileged shim)" >&2
    cat "$tmp/otherownlock.err" >&2
    exit 1
  }

  # Negative 2: request dir nested under a 0755 ancestor reported as other-owned.
  if env "${spoof_env[@]}" TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" timeout 20 "$adapter" "$other_req" >"$tmp/otherownreq.out" 2>"$tmp/otherownreq.err"; then
    echo "[FAIL] host adapter accepted request dir under other-owned 0755 ancestor (unprivileged shim)" >&2
    exit 1
  fi
  grep -q 'LEAKED' "$tmp/otherownreq.out" && { echo "[FAIL] executed request with other-owned 0755 request ancestor" >&2; exit 1; }
  grep -q 'unsafe ancestor chain\|private user-owned 0700 directory' "$tmp/otherownreq.err" || {
    echo "[FAIL] missing other-owned 0755 request ancestor rejection (unprivileged shim)" >&2
    cat "$tmp/otherownreq.err" >&2
    exit 1
  }
fi

# 1d3d. Real adversarial lock-path churn: a same-user racer repeatedly unlinks
# the lock path, recreates it as a regular file, and swaps in symlinks to an
# unrelated victim. Adapter runs must never hang under the global lock, must
# either execute the exact validated request or fail cleanly, and must never
# modify the symlink victim.
churn_rt="$tmp/lock_churn_rt"
mkdir -m 700 "$churn_rt"
churn_victim="$tmp/lock_churn_victim"
printf 'VICTIM_UNCHANGED\n' > "$churn_victim"
churn_victim_before="$(cksum "$churn_victim")"
churn_req="$probe_prefix.lock_churn.rbl"
probe_files+=("$churn_req")
printf 'print "LOCK_CHURN_OK"\n' > "$churn_req"
(
  for _ in $(seq 1 2500); do
    rm -f -- "$churn_rt/textmate-host-adapter.lock" 2>/dev/null || true
    ln -s "$churn_victim" "$churn_rt/textmate-host-adapter.lock" 2>/dev/null || true
    rm -f -- "$churn_rt/textmate-host-adapter.lock" 2>/dev/null || true
    (umask 077; : > "$churn_rt/textmate-host-adapter.lock") 2>/dev/null || true
    rm -f -- "$churn_rt/textmate-host-adapter.lock" 2>/dev/null || true
  done
) >/dev/null 2>&1 &
lock_churn_pid=$!
for churn_iter in $(seq 1 16); do
  set +e
  TEXTMATE_HOST_RUNTIME_DIR="$churn_rt" timeout -s KILL 5 "$adapter" "$churn_req" >"$tmp/lockchurn.out" 2>"$tmp/lockchurn.err"
  churn_st=$?
  set -e
  if [ "$churn_st" -eq 124 ] || [ "$churn_st" -eq 137 ]; then
    kill -KILL "$lock_churn_pid" 2>/dev/null || true
    wait "$lock_churn_pid" 2>/dev/null || true
    echo "[FAIL] host adapter hung during lock-path unlink/recreate/symlink churn" >&2
    exit 1
  fi
  if [ "$churn_st" -eq 0 ]; then
    grep -q 'LOCK_CHURN_OK' "$tmp/lockchurn.out" || {
      kill -KILL "$lock_churn_pid" 2>/dev/null || true
      wait "$lock_churn_pid" 2>/dev/null || true
      echo "[FAIL] lock churn green exit did not execute validated request" >&2
      cat "$tmp/lockchurn.out" >&2
      exit 1
    }
  else
    grep -q '^\[FAIL\] textmate host adapter:' "$tmp/lockchurn.err" || {
      kill -KILL "$lock_churn_pid" 2>/dev/null || true
      wait "$lock_churn_pid" 2>/dev/null || true
      echo "[FAIL] lock churn rejection was not a clean boundary failure (status=$churn_st)" >&2
      cat "$tmp/lockchurn.err" >&2
      exit 1
    }
  fi
done
wait "$lock_churn_pid" || true
if [ "$(cksum "$churn_victim")" != "$churn_victim_before" ]; then
  echo "[FAIL] lock symlink-swap churn modified victim file" >&2
  exit 1
fi
# Once churn stops, a clean invocation succeeds and releases the lock.
rm -f -- "$churn_rt/textmate-host-adapter.lock"
if ! TEXTMATE_HOST_RUNTIME_DIR="$churn_rt" timeout 10 "$adapter" "$churn_req" >"$tmp/lockchurn_clean.out" 2>"$tmp/lockchurn_clean.err"; then
  echo "[FAIL] host adapter failed clean run after lock churn" >&2
  cat "$tmp/lockchurn_clean.err" >&2
  exit 1
fi
grep -q 'LOCK_CHURN_OK' "$tmp/lockchurn_clean.out"
if [ -L "$churn_rt/textmate-host-adapter.lock" ] || [ ! -f "$churn_rt/textmate-host-adapter.lock" ]; then
  echo "[FAIL] lock path not left as a regular file after lock churn" >&2
  exit 1
fi

# 1d3f. Dash-prefixed relative runtime dir/lock path must not be parsed as a
# CLI option by any boundary utility (fail closed or succeed safely, never leak).
dash_req="$tmp/-dash_lock_req.rbl"
printf 'print "DASH_LOCK_OK"\n' > "$dash_req"
mkdir -m 700 "$tmp/-dash_runtime"
if ! (cd "$tmp" && TEXTMATE_HOST_RUNTIME_DIR="-dash_runtime" TEXTMATE_HOST_LOCK="-dash_runtime/-dash.lock" timeout 20 "$adapter" "-dash_lock_req.rbl") >"$tmp/dashlock.out" 2>"$tmp/dashlock.err"; then
  echo "[FAIL] dash-prefixed private runtime/lock path was rejected unexpectedly" >&2
  cat "$tmp/dashlock.err" >&2
  exit 1
fi
grep -q 'DASH_LOCK_OK' "$tmp/dashlock.out" || {
  echo "[FAIL] dash-prefixed private runtime/lock path produced no output" >&2
  cat "$tmp/dashlock.out" >&2
  exit 1
}

# 1d3g. No predictable shared /tmp lock fallback: when no private runtime dir is
# available, adapter must fail closed (never create/use a fixed /tmp name).
no_rt_req="$probe_prefix.no_runtime.rbl"
probe_files+=("$no_rt_req")
printf 'print "LEAKED"\n' > "$no_rt_req"
no_rt_home="$tmp/noruntime_home"
mkdir -m 700 "$no_rt_home"
# Force /run/user/$uid to be unusable by making XDG_RUNTIME_DIR bad and
# TEXTMATE_HOST_RUNTIME_DIR unset; also override HOME so no other path is picked.
if env -u TEXTMATE_HOST_RUNTIME_DIR -u TEXTMATE_HOST_LOCK XDG_RUNTIME_DIR="$tmp/public_lock_dir" HOME="$no_rt_home" /bin/bash "$adapter" "$no_rt_req" >"$tmp/noruntime.out" 2>"$tmp/noruntime.err"; then
  echo "[FAIL] host adapter fell back to predictable/shared runtime path" >&2
  exit 1
fi
grep -q 'LEAKED' "$tmp/noruntime.out" && { echo "[FAIL] executed without private runtime dir" >&2; exit 1; }
grep -Eq 'no private runtime directory|private user-owned 0700 directory' "$tmp/noruntime.err" || {
  echo "[FAIL] missing no-private-runtime rejection" >&2
  cat "$tmp/noruntime.err" >&2
  exit 1
}

# 1d4. Concurrent adapter calls serialize (no interleaving/corruption). Two
# valid requests run in parallel; both must succeed and produce expected output.
# Also verify lock path is created in private runtime dir and is not a symlink.
conc_a="$probe_prefix.conc_a.rbl"
conc_b="$probe_prefix.conc_b.rbl"
probe_files+=("$conc_a" "$conc_b")
cat > "$conc_a" <<'RBL'
import textmate
set m to "$" + "{"
set i to 0
while i < 20
  expect textmate.is_identifier("café") to be yes
  expect textmate.html_escape("<b>") to be "ok	&lt;b&gt;"
  set src to "\"hi " + m + "name}\""
  set lexed to textmate.lex_line(src)
  expect textmate.token_scope(lexed[1]) to be "meta.interpolation.redblue"
  set i to i + 1
end
print "CONC_A_OK"
RBL
cat > "$conc_b" <<'RBL'
import textmate
set m to "$" + "{"
set i to 0
while i < 20
  expect textmate.is_identifier("变量") to be yes
  expect textmate.json_escape("\"x\"") to be "ok	\\\"x\\\""
  set src to "\"hi " + m + "name}\""
  set lexed to textmate.lex_line(src)
  expect textmate.token_scope(lexed[0]) to be "string.quoted.double.redblue"
  set i to i + 1
end
print "CONC_B_OK"
RBL
# Pre-create a decoy lock symlink attack in a public /tmp-like dir to ensure
# adapter never uses predictable shared name when private runtime is set.
decoy_dir="$tmp/decoy"
mkdir -m 700 "$decoy_dir"
ln -s "$tmp/real_target_lock" "$decoy_dir/textmate-host-adapter.lock" || true
timeout 60 "$adapter" "$conc_a" >"$tmp/conc_a.out" 2>"$tmp/conc_a.err" &
pid_a=$!
timeout 60 "$adapter" "$conc_b" >"$tmp/conc_b.out" 2>"$tmp/conc_b.err" &
pid_b=$!
wait "$pid_a" || { echo "[FAIL] concurrent adapter A failed" >&2; cat "$tmp/conc_a.err" >&2; exit 1; }
wait "$pid_b" || { echo "[FAIL] concurrent adapter B failed" >&2; cat "$tmp/conc_b.err" >&2; exit 1; }
grep -q 'CONC_A_OK' "$tmp/conc_a.out" || { echo "[FAIL] concurrent adapter A wrong output" >&2; cat "$tmp/conc_a.out" >&2; exit 1; }
grep -q 'CONC_B_OK' "$tmp/conc_b.out" || { echo "[FAIL] concurrent adapter B wrong output" >&2; cat "$tmp/conc_b.out" >&2; exit 1; }

# PATH-resolved validation/locking/runtime tools are explicitly outside the
# trusted boundary (the adapter pins absolute interpreter/runtime paths and
# validates/locks in-process). Hostile PATH behavior is covered in section 1b.

# 1e. No green skip path: adapter must not be runnable without a real runtime.
# (We simulate by pointing TEXTMATE_HOST_RB at a missing binary.)
missing_rb_req="$probe_prefix.missing_rb.rbl"
probe_files+=("$missing_rb_req")
printf 'print "LEAKED"\n' > "$missing_rb_req"
if TEXTMATE_HOST_RB=rb-definitely-missing /bin/bash "$adapter" "$missing_rb_req" >"$tmp/missingrb.out" 2>"$tmp/missingrb.err"; then
  echo "[FAIL] host adapter ran with missing rb runtime" >&2
  exit 1
fi
grep -q 'LEAKED' "$tmp/missingrb.out" && { echo "[FAIL] executed despite missing rb" >&2; exit 1; }
grep -q 'rb runtime unavailable' "$tmp/missingrb.err" || { echo "[FAIL] missing rb error not reported" >&2; cat "$tmp/missingrb.err" >&2; exit 1; }


# 2. Lone surrogate escape in source is rejected by the host lexer.
surrogate_req="$direct_prefix.surrogate_escape.rbl"
probe_files+=("$surrogate_req")
cat > "$surrogate_req" <<'RBL'
import textmate
set s to "\uD800"
print "LEAKED"
RBL
if timeout 20 "$TRUSTED_RB" "$surrogate_req" >"$tmp/sur.out" 2>"$tmp/sur.err"; then
  echo "[FAIL] lone surrogate escape accepted" >&2
  exit 1
fi
grep -q 'LEAKED' "$tmp/sur.out" && { echo "[FAIL] surrogate escape ran" >&2; exit 1; }

# 3. Raw EF BF BD (U+FFFD, valid UTF-8) is rejected by the host adapter and,
#    if it reaches the module directly, fail-closed by every text/identifier
#    API instead of being treated as valid source text.
replacement_req="$probe_prefix.replacement.rbl"
probe_files+=("$replacement_req")
cat > "$replacement_req" <<'RBL'
import textmate
set s to "
RBL
printf '\xef\xbf\xbd' >> "$replacement_req"
cat >> "$replacement_req" <<'RBL'
"
expect textmate.validate_text(s) to be "error:invalid_scalar"
expect textmate.html_escape(s) to be "error:invalid_scalar"
expect textmate.json_escape(s) to be "error:invalid_scalar"
expect textmate.html_escape_checked(s) to be "error:invalid_scalar"
expect textmate.json_escape_checked(s) to be "error:invalid_scalar"
expect textmate.interpolate_checked(s, "x", "y") to be "error:invalid_scalar"
expect textmate.is_identifier(s) to be no
expect textmate.classify_token(s) to be "invalid.illegal.redblue"
print "REPLACEMENT_REJECTED"
RBL
set +e
timeout 20 "$adapter" "$replacement_req" >"$tmp/rep.ad.out" 2>"$tmp/rep.ad.err"
rep_status=$?
set -e
if [ "$rep_status" -ne 4 ]; then
  echo "[FAIL] raw EF BF BD replacement marker returned status $rep_status, expected 4" >&2
  cat "$tmp/rep.ad.err" >&2
  exit 1
fi
if ! grep -q 'request contains U+FFFD replacement marker' "$tmp/rep.ad.err"; then
  echo "[FAIL] host adapter did not report replacement-marker rejection" >&2
  cat "$tmp/rep.ad.err" >&2
  exit 1
fi
direct_replacement_req="$direct_prefix.replacement.rbl"
probe_files+=("$direct_replacement_req")
cp "$replacement_req" "$direct_replacement_req"
if ! timeout 30 "$TRUSTED_RB" "$direct_replacement_req" >"$tmp/rep.out" 2>"$tmp/rep.err"; then
  echo "[FAIL] module boundary probe for EF BF BD failed unexpectedly" >&2
  cat "$tmp/rep.out" >&2
  cat "$tmp/rep.err" >&2
  exit 1
fi
grep -q 'REPLACEMENT_REJECTED' "$tmp/rep.out"

# 3b. Embedded NUL bytes are rejected at the host adapter boundary before RBL
#     string construction, with the documented exit status 5 and reason.
nul_req="$probe_prefix.nul.rbl"
probe_files+=("$nul_req")
printf 'print "LEAKED"\n' > "$nul_req"
printf '\x00' >> "$nul_req"
set +e
timeout 20 "$adapter" "$nul_req" >"$tmp/nul.ad.out" 2>"$tmp/nul.ad.err"
nul_status=$?
set -e
if [ "$nul_status" -ne 5 ]; then
  echo "[FAIL] embedded NUL byte returned status $nul_status, expected 5" >&2
  cat "$tmp/nul.ad.err" >&2
  exit 1
fi
if grep -q 'LEAKED' "$tmp/nul.ad.out"; then
  echo "[FAIL] request with embedded NUL executed past host adapter" >&2
  exit 1
fi
if ! grep -q 'request contains embedded NUL byte' "$tmp/nul.ad.err"; then
  echo "[FAIL] host adapter did not report embedded NUL rejection" >&2
  cat "$tmp/nul.ad.err" >&2
  exit 1
fi


# 3b2. Internal helpers must remain private to the module: the adapter bundle
#      no longer injects `export all`, so request/direct scripts cannot call
#      _internal or low-level tm_* scanner/decoder helpers.
for hidden_name in tm_scan_interpolation_end_internal tm_hex_byte_fast tm_hex_digit_value tm_find_interpolations_internal is_identifier_internal char_codepoint_unchecked is_identifier_unchecked trim_line_unchecked html_escape_core json_escape_core frame_ok_payload_core unframe_ok_payload_core lex_line_core render_tokens_html_core render_tokens_json_core; do
  hidden_req="$direct_prefix.hidden_$hidden_name.rbl"
  probe_files+=("$hidden_req")
  cat > "$hidden_req" <<RBL
import textmate
print textmate.$hidden_name("abc", 0)
RBL
  set +e
  timeout 20 "$TRUSTED_RB" "$hidden_req" >"$tmp/hidden.out" 2>"$tmp/hidden.err"
  hidden_status=$?
  set -e
  if [ "$hidden_status" -eq 0 ]; then
    echo "[FAIL] internal module helper was exported: $hidden_name" >&2
    cat "$tmp/hidden.out" >&2
    exit 1
  fi
  if ! grep -q "has no function '$hidden_name'" "$tmp/hidden.err"; then
    echo "[FAIL] hidden helper probe failed for wrong reason: $hidden_name" >&2
    cat "$tmp/hidden.err" >&2
    exit 1
  fi
done
# The adapter bundle must not re-expose all internals either.
hidden_adapter_req="$probe_prefix.hidden_adapter_internal.rbl"
probe_files+=("$hidden_adapter_req")
cat > "$hidden_adapter_req" <<'RBL'
import textmate
set hidden_value to textmate.tm_scan_interpolation_end_internal("abc", 0)
print "HIDDEN_LEAKED " + hidden_value
RBL
set +e
TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" timeout 20 "$adapter" "$hidden_adapter_req" \
  >"$tmp/hidden_adapter.out" 2>"$tmp/hidden_adapter.err"
hidden_adapter_status=$?
set -e
if [ "$hidden_adapter_status" -eq 0 ] || grep -q 'HIDDEN_LEAKED' "$tmp/hidden_adapter.out"; then
  echo "[FAIL] adapter exposed internal module helper to request script" >&2
  cat "$tmp/hidden_adapter.out" "$tmp/hidden_adapter.err" >&2
  exit 1
fi
if ! grep -q "has no function 'tm_scan_interpolation_end_internal'" "$tmp/hidden_adapter.err"; then
  echo "[FAIL] adapter hidden helper failure had unexpected reason" >&2
  cat "$tmp/hidden_adapter.err" >&2
  exit 1
fi

# 3c. Direct unchecked/public helper calls must fail closed on hostile inputs
#     (nil, NUL/invalid scalar, oversized). This guards the "unchecked but
#     exported" API surface against untrusted callers.
unchecked_req="$direct_prefix.unchecked.rbl"
probe_files+=("$unchecked_req")
cat > "$unchecked_req" <<'RBL'
import textmate
set m to "$" + "{"
set huge to "a"
while length of huge < 70000
  set huge to huge + huge
end
expect textmate.is_identifier_validated(nothing) to be no
expect textmate.is_identifier_validated("") to be no
expect textmate.is_identifier_validated("a\u0000b") to be no
expect textmate.is_identifier_validated("1bad") to be no
expect textmate.is_identifier_validated(huge) to be no
expect textmate.scan_interpolation_end_validated(nothing, 0) to be -1
expect textmate.scan_interpolation_end_validated("a\u0000b", 0) to be -1
expect textmate.scan_interpolation_end_validated(huge, 0) to be -1
expect textmate.simple_interpolation_stop_validated(nothing, 0) to be -1
expect textmate.simple_interpolation_stop_validated("a\u0000b", 0) to be -1
expect textmate.has_balanced_interpolation_content_validated(nothing, 0, 1) to be no
expect textmate.has_balanced_interpolation_content_validated("a\u0000b", 0, 1) to be no
expect textmate.has_balanced_interpolation_content_validated(m + "x}", 0, 70000) to be no
set bad_lex to textmate.lex_string_validated(nothing, 0)
expect bad_lex[0] to be -1
set bad_lex2 to textmate.lex_string_validated("a\u0000b", 0)
expect bad_lex2[0] to be -1
set bad_lex3 to textmate.lex_string_validated(huge, 0)
expect bad_lex3[0] to be -1
expect textmate.char_codepoint(nothing) to be -1
expect textmate.char_codepoint("") to be -1
expect textmate.char_codepoint("ab") to be -1
expect textmate.char_codepoint("\u0000") to be -1
expect textmate.char_codepoint("\ufffd") to be -1
expect textmate.char_codepoint("\ue000") to be -1
expect textmate.char_codepoint("a") > 0 to be yes
// Exact max_input_length vs +1 boundary on exported unchecked entry points.
// Build the bounded string without slicing oversized input (slice must reject
// that fail-closed).
set exact to ""
set exact_unit to "a"
set exact_remaining to textmate.max_input_length()
while exact_remaining > 0
  if (length of exact_unit) <= exact_remaining then
    set exact to exact + exact_unit
    set exact_remaining to exact_remaining - (length of exact_unit)
    set exact_unit to exact_unit + exact_unit
  else
    set exact_unit to "a"
  end
end
expect (length of exact) is textmate.max_input_length() to be yes
set over to exact + "a"
set balanced to m + textmate.slice(exact, 0, textmate.max_input_length() - 3) + "}"
set balanced_over to m + textmate.slice(exact, 0, textmate.max_input_length() - 2) + "}"
expect textmate.is_identifier_validated(exact) to be yes
expect textmate.is_identifier_validated(over) to be no
expect textmate.find_interpolation_spans_validated(exact) to be []
expect textmate.find_interpolation_spans_validated(over) to be "error:input_too_large"
expect textmate.scan_interpolation_end_validated(balanced, 0) to be textmate.max_input_length()
expect textmate.scan_interpolation_end_validated(balanced_over, 0) to be -1
expect textmate.has_balanced_interpolation_content_validated(balanced, 0, textmate.max_input_length()) to be yes
expect textmate.has_balanced_interpolation_content_validated(balanced_over, 0, textmate.max_input_length() + 1) to be no
expect textmate.interpolation_name_validated(balanced, 0, textmate.max_input_length()) to be textmate.slice(exact, 0, textmate.max_input_length() - 3)
expect textmate.interpolation_name_validated(balanced_over, 0, textmate.max_input_length() + 1) to be ""
expect textmate.lex_string_validated("\"" + textmate.slice(exact, 0, textmate.max_input_length() - 2) + "\"", 0)[0] to be textmate.max_input_length()
expect textmate.lex_string_validated("\"" + textmate.slice(exact, 0, textmate.max_input_length() - 1) + "\"", 0)[0] to be -1
print "UNCHECKED_OK"
RBL
if ! timeout 120 "$TRUSTED_RB" "$unchecked_req" >"$tmp/unchecked.out" 2>"$tmp/unchecked.err"; then
  echo "[FAIL] unchecked helper hostile-input probe failed" >&2
  cat "$tmp/unchecked.out" >&2
  cat "$tmp/unchecked.err" >&2
  exit 1
fi
grep -q 'UNCHECKED_OK' "$tmp/unchecked.out"

# 4. Module boundary + interleaved single-instance calls. Every call on one
#    instance alternates identifier, lexer, framing, escaping, and snapshot
#    operations so stale module-global scratch/cache state shows up as a wrong
#    result rather than being hidden by sequential one-shot checks.
boundary_req="$probe_prefix.boundary.rbl"
probe_files+=("$boundary_req")
cat > "$boundary_req" <<'RBL'
import textmate
set m to "$" + "{"
expect textmate.validate_text("\ufffd") to be "error:invalid_scalar"
expect textmate.validate_text("\ue000") to be "error:invalid_scalar"
expect textmate.validate_text("\u0378") to be "error:invalid_scalar"
set i to 0
while i < 128
  expect textmate.is_identifier("变量_1") to be yes
  expect textmate.is_identifier("café") to be yes
  expect textmate.is_identifier("😀") to be no
  expect textmate.is_identifier("\uE000") to be no
  expect textmate.is_identifier("\ufffd") to be no
  expect textmate.classify_token("if") to be "keyword.control.redblue"
  expect textmate.lex_line("\"a " + m + "x}\"")[1][0] to be "meta.interpolation.redblue"
  expect textmate.interpolate_checked("a " + m + "x}", "x", "ok\tfake") to be "ok\ta ok%09fake"
  expect textmate.interpolate_checked("a " + m + "x}", "x", "a\u000bb\u000cc\u001cd") to be "ok\ta a%u000bb%u000cc%u001cd"
  expect textmate.html_escape("<b>&\u0001") to be "ok	&lt;b&gt;&amp;&#x0001;"
  expect textmate.json_escape("\"<>\u0085") to be "ok	\\\"\\u003c\\u003e\\u0085"
  set snapshot to textmate.unicode_identifier_forbidden_ranges()
  append("snapshot", [0, 0])
  set html_table to textmate.html_control_table()
  append("html_table", ["mutated", "mutated"])
  set json_table to textmate.json_control_table()
  append("json_table", ["mutated", "mutated"])
  set i to i + 1
end
expect length of textmate.unicode_identifier_forbidden_ranges() to be 530
expect textmate.unicode_identifier_forbidden_ranges()[0] to be [160, 169]
expect textmate.html_control_table()[0] to be ["\u0000", "&#x0000;"]
expect textmate.json_control_table()[0] to be ["\u0001", "\\u0001"]
print "BOUNDARY_OK"
RBL
direct_boundary_req="$direct_prefix.boundary.rbl"
probe_files+=("$direct_boundary_req")
cp "$boundary_req" "$direct_boundary_req"
if ! timeout 40 "$TRUSTED_RB" "$direct_boundary_req" >"$tmp/b.out" 2>"$tmp/b.err"; then
  echo "[FAIL] module boundary/interleaving probe failed" >&2
  cat "$tmp/b.out" >&2
  cat "$tmp/b.err" >&2
  exit 1
fi
grep -q 'BOUNDARY_OK' "$tmp/b.out"

# 4a. Direct module concurrency/reentrancy without the shell adapter. The
#     module no longer depends on flock or shared mutable scratch/cache state:
#     nested/active-enter calls stay fully reentrant, and parallel direct rb
#     imports/invocations produce exact results independently.
direct_reentrant_req="$direct_prefix.reentrant.rbl"
probe_files+=("$direct_reentrant_req")
cat > "$direct_reentrant_req" <<'RBL'
import textmate
set m to "$" + "{"
expect textmate.execution_contract() to be "stateless-per-call-reentrant"
expect textmate.single_owner_status is nothing to be yes
expect textmate.api_enter is nothing to be yes
expect textmate.api_leave is nothing to be yes
set i to 0
while i < 64
  expect textmate.validate_text("变量 café 😀") to be "ok"
  expect textmate.validate_text("a\ufffdb") to be "error:invalid_scalar"
  expect textmate.validate_text("a\ue000b") to be "error:invalid_scalar"
  expect textmate.is_identifier("变量_1") to be yes
  expect textmate.is_identifier("café") to be yes
  expect textmate.is_identifier("😀") to be no
  expect textmate.interpolate_checked("a " + m + "x}", "x", "ok\tfake") to be "ok\ta ok%09fake"
  expect textmate.interpolate("hi " + m + "x}", "x", "Ada") to be "ok\thi Ada"
  set lexed to textmate.lex_line("\"hi " + m + "name}\"")
  expect textmate.token_scope(lexed[0]) to be "string.quoted.double.redblue"
  expect textmate.token_scope(lexed[1]) to be "meta.interpolation.redblue"
  expect textmate.classify_token("if") to be "keyword.control.redblue"
  expect textmate.html_escape("<b>&\u0001") to be "ok	&lt;b&gt;&amp;&#x0001;"
  expect textmate.json_escape("\"<\u0085") to be "ok	\\\"\\u003c\\u0085"
  expect textmate.render_tokens_json([textmate.encode_token("identifier.redblue", "变量")]) to be "[{\"scope\":\"identifier.redblue\",\"text\":\"变量\"}]"
  set snap to textmate.unicode_identifier_forbidden_ranges()
  append("snap", [0, 0])
  expect length of textmate.unicode_identifier_forbidden_ranges() to be 530
  set i to i + 1
end
expect textmate.execution_contract() to be "stateless-per-call-reentrant"
print "DIRECT_REENTRANT_OK"
RBL
if ! timeout 40 "$TRUSTED_RB" "$direct_reentrant_req" >"$tmp/direct_reentrant.out" 2>"$tmp/direct_reentrant.err"; then
  echo "[FAIL] direct nested/reentrant module probe failed" >&2
  cat "$tmp/direct_reentrant.out" >&2
  cat "$tmp/direct_reentrant.err" >&2
  exit 1
fi
grep -q 'DIRECT_REENTRANT_OK' "$tmp/direct_reentrant.out"

direct_worker_req="$direct_prefix.worker.rbl"
probe_files+=("$direct_worker_req")
cat > "$direct_worker_req" <<'RBL'
import textmate
set m to "$" + "{"
set i to 0
while i < 32
  expect textmate.validate_text("变量 café 😀") to be "ok"
  expect textmate.is_identifier("变量_1") to be yes
  expect textmate.lex_line("say \"hi\"")[0][0] to be "keyword.control.redblue"
  expect textmate.interpolate_checked(m + "v}", "v", "ok\tfake") to be "ok\tok%09fake"
  expect textmate.html_escape("<b>&") to be "ok	&lt;b&gt;&amp;"
  expect textmate.json_escape("\"<\u2028") to be "ok	\\\"\\u003c\\u2028"
  expect length of textmate.unicode_identifier_forbidden_ranges() to be 530
  set i to i + 1
end
print "DIRECT_WORKER_OK"
RBL
direct_pids=()
for i in 1 2 3 4 5 6 7 8; do
  timeout 40 "$TRUSTED_RB" "$direct_worker_req" >"$tmp/direct_worker$i.out" 2>"$tmp/direct_worker$i.err" &
  direct_pids+=("$!")
done
for idx in "${!direct_pids[@]}"; do
  if ! wait "${direct_pids[$idx]}"; then
    echo "[FAIL] direct concurrent module worker $((idx + 1)) failed" >&2
    cat "$tmp/direct_worker$((idx + 1)).out" >&2 || true
    cat "$tmp/direct_worker$((idx + 1)).err" >&2 || true
    exit 1
  fi
  if ! grep -q 'DIRECT_WORKER_OK' "$tmp/direct_worker$((idx + 1)).out"; then
    echo "[FAIL] direct concurrent module worker $((idx + 1)) produced wrong output" >&2
    cat "$tmp/direct_worker$((idx + 1)).out" >&2 || true
    exit 1
  fi
done

# 4b. Request symlinks and lock/runtime symlinks or unsafe shared directories
#     are rejected fail-closed before the RBL runtime is executed.
request_link="$tmp/request_link.rbl"
ln -s "$boundary_req" "$request_link"
if TEXTMATE_HOST_LOCK="$tmp/request_link.lock" timeout 20 "$adapter" "$request_link" >"$tmp/rlink.out" 2>"$tmp/rlink.err"; then
  echo "[FAIL] host adapter accepted a symlinked request file" >&2
  exit 1
fi
grep -q 'LEAKED' "$tmp/rlink.out" && { echo "[FAIL] symlinked request executed" >&2; exit 1; }

victim="$tmp/lock-victim"
printf 'VICTIM_UNCHANGED\n' > "$victim"
victim_before="$(cksum "$victim")"
symlink_lock="$tmp/symlink.lock"
ln -s "$victim" "$symlink_lock"
if TEXTMATE_HOST_LOCK="$symlink_lock" timeout 20 "$adapter" "$boundary_req" >"$tmp/sl.out" 2>"$tmp/sl.err"; then
  echo "[FAIL] host adapter accepted a symlink lock file" >&2
  exit 1
fi
if ! grep -q 'symlink lock' "$tmp/sl.err"; then
  echo "[FAIL] host adapter did not report symlink lock rejection" >&2
  cat "$tmp/sl.err" >&2
  exit 1
fi
if [ "$(cksum "$victim")" != "$victim_before" ]; then
  echo "[FAIL] symlink lock target was modified" >&2
  exit 1
fi

xdg_bad="$tmp/xdg_symlink"
mkdir -m 700 "$xdg_bad"
ln -s "$victim" "$xdg_bad/textmate-host-adapter.lock"
if env -u TEXTMATE_HOST_RUNTIME_DIR XDG_RUNTIME_DIR="$xdg_bad" timeout 20 "$adapter" "$boundary_req" >"$tmp/xdg.out" 2>"$tmp/xdg.err"; then
  echo "[FAIL] host adapter accepted symlink lock in XDG_RUNTIME_DIR" >&2
  exit 1
fi
if [ "$(cksum "$victim")" != "$victim_before" ]; then
  echo "[FAIL] XDG symlink lock target was modified" >&2
  exit 1
fi

open_runtime="$tmp/open_runtime"
mkdir "$open_runtime"
chmod 755 "$open_runtime"
if TEXTMATE_HOST_RUNTIME_DIR="$open_runtime" timeout 20 "$adapter" "$boundary_req" >"$tmp/open.out" 2>"$tmp/open.err"; then
  echo "[FAIL] host adapter accepted a non-private runtime directory" >&2
  exit 1
fi
if ! grep -q 'private user-owned 0700' "$tmp/open.err"; then
  echo "[FAIL] host adapter did not report unsafe runtime directory" >&2
  cat "$tmp/open.err" >&2
  exit 1
fi
if TEXTMATE_HOST_LOCK="$open_runtime/open.lock" timeout 20 "$adapter" "$boundary_req" >"$tmp/openlock.out" 2>"$tmp/openlock.err"; then
  echo "[FAIL] host adapter accepted lock file in non-private directory" >&2
  exit 1
fi
if ! grep -q 'private user-owned 0700' "$tmp/openlock.err"; then
  echo "[FAIL] host adapter did not report unsafe lock directory" >&2
  cat "$tmp/openlock.err" >&2
  exit 1
fi

# Symlinked runtime dir must be rejected (pre-create/race guard).
real_rt="$tmp/real_rt"
mkdir -m 700 "$real_rt"
link_rt="$tmp/link_rt"
ln -s "$real_rt" "$link_rt"
if TEXTMATE_HOST_RUNTIME_DIR="$link_rt" timeout 20 "$adapter" "$boundary_req" >"$tmp/linkrt.out" 2>"$tmp/linkrt.err"; then
  echo "[FAIL] host adapter accepted symlinked runtime directory" >&2
  exit 1
fi
if ! grep -q 'private user-owned 0700' "$tmp/linkrt.err"; then
  echo "[FAIL] host adapter did not report symlinked runtime directory" >&2
  cat "$tmp/linkrt.err" >&2
  exit 1
fi

# Runtime dir with group/other permission bits (even execute-only) is rejected.
group_rt="$tmp/group_rt"
mkdir "$group_rt"
chmod 710 "$group_rt"
if TEXTMATE_HOST_RUNTIME_DIR="$group_rt" timeout 20 "$adapter" "$boundary_req" >"$tmp/grprt.out" 2>"$tmp/grprt.err"; then
  echo "[FAIL] host adapter accepted runtime directory with group permissions" >&2
  exit 1
fi
if ! grep -q 'private user-owned 0700' "$tmp/grprt.err"; then
  echo "[FAIL] host adapter did not report group-accessible runtime directory" >&2
  cat "$tmp/grprt.err" >&2
  exit 1
fi

# Pre-existing non-regular lock path (directory) must fail closed.
lock_dir_path="$tmp/lock_is_dir"
mkdir -m 700 "$lock_dir_path"
if TEXTMATE_HOST_LOCK="$lock_dir_path" timeout 20 "$adapter" "$boundary_req" >"$tmp/ldir.out" 2>"$tmp/ldir.err"; then
  echo "[FAIL] host adapter accepted non-regular lock path" >&2
  exit 1
fi
lock_dir_collision="$tmp/lock_dir_collision"
mkdir -m 700 "$lock_dir_collision"
mkdir "$lock_dir_collision/textmate-host-adapter.lock"
if TEXTMATE_HOST_RUNTIME_DIR="$lock_dir_collision" timeout 20 "$adapter" "$boundary_req" >"$tmp/ldir2.out" 2>"$tmp/ldir2.err"; then
  echo "[FAIL] host adapter accepted directory as default lock file" >&2
  exit 1
fi
if ! grep -q 'lock file' "$tmp/ldir2.err"; then
  echo "[FAIL] host adapter did not report directory lock-file rejection" >&2
  cat "$tmp/ldir2.err" >&2
  exit 1
fi

# A user-owned lock file that is group/other writable must fail closed: another
# local user could modify or truncate it even though the inode stays stable.
loose_lock_rt="$tmp/loose_lock_rt"
mkdir -m 700 "$loose_lock_rt"
: > "$loose_lock_rt/textmate-host-adapter.lock"
chmod 666 "$loose_lock_rt/textmate-host-adapter.lock"
if TEXTMATE_HOST_RUNTIME_DIR="$loose_lock_rt" timeout 20 "$adapter" "$boundary_req" >"$tmp/looselock.out" 2>"$tmp/looselock.err"; then
  echo "[FAIL] host adapter accepted a group/other writable lock file" >&2
  exit 1
fi
grep -q 'LEAKED' "$tmp/looselock.out" && { echo "[FAIL] loose lock request executed" >&2; exit 1; }
if ! grep -q 'group/other writable' "$tmp/looselock.err"; then
  echo "[FAIL] host adapter did not report writable lock file rejection" >&2
  cat "$tmp/looselock.err" >&2
  exit 1
fi

# Non-regular request paths (FIFO) are rejected without blocking/opening.
if command -v mkfifo >/dev/null 2>&1; then
  fifo_req="$tmp/request.fifo"
  mkfifo "$fifo_req"
  if timeout 10 "$adapter" "$fifo_req" >"$tmp/fifo.out" 2>"$tmp/fifo.err"; then
    echo "[FAIL] host adapter accepted FIFO request" >&2
    exit 1
  fi
fi

# Missing/unsafe runtime dir must fail closed (no predictable /tmp fallback).
# Force unsafe XDG and no explicit runtime/lock; adapter may only succeed if a
# real private /run/user/$uid exists, and must never create/use a predictable
# shared /tmp name.
bad_xdg="$tmp/badxdg"
mkdir -m 755 "$bad_xdg"
if env -u TEXTMATE_HOST_RUNTIME_DIR -u TEXTMATE_HOST_LOCK XDG_RUNTIME_DIR="$bad_xdg" TMPDIR="$tmp" /bin/bash "$adapter" "$boundary_req" >"$tmp/nort2.out" 2>"$tmp/nort2.err"; then
  # Accept only when it used a real private runtime dir (e.g. /run/user/$uid);
  # reject if it created a predictable tmp fallback.
  if [ -e "$tmp/textmate-host-adapter.$(id -u)" ] || [ -e "$tmp/textmate-host-adapter.lock" ]; then
    echo "[FAIL] host adapter used predictable TMPDIR fallback path" >&2
    exit 1
  fi
else
  if ! grep -Eq 'private user-owned 0700|no private runtime directory' "$tmp/nort2.err"; then
    echo "[FAIL] host adapter did not fail closed on missing/unsafe runtime dir" >&2
    cat "$tmp/nort2.err" >&2
    exit 1
  fi
fi

# 4c. Lock-creation race and symlink race regression. Two independent batches
#     start simultaneously against a fresh private runtime dir: (a) a legitimate
#     batch must all succeed without any caller failing on the first-creation
#     race and must serialize on one inode; (b) a symlinked lock path must fail
#     closed for every concurrent caller while leaving the target untouched.
race_rt="$tmp/race_rt"
mkdir -m 700 "$race_rt"
race_req="$probe_prefix.race.rbl"
probe_files+=("$race_req")
cat > "$race_req" <<'RBL'
import textmate
expect textmate.is_identifier("变量") to be yes
expect textmate.html_escape("<b>") to be "ok	&lt;b&gt;"
print "RACE_OK"
RBL
race_pids=()
for i in 1 2 3 4 5 6; do
  TEXTMATE_HOST_RUNTIME_DIR="$race_rt" timeout 30 "$adapter" "$race_req" \
    >"$tmp/race$i.out" 2>"$tmp/race$i.err" &
  race_pids+=("$!")
done
for idx in "${!race_pids[@]}"; do
  if ! wait "${race_pids[$idx]}"; then
    echo "[FAIL] concurrent first-call lock creation race $((idx + 1)) failed" >&2
    cat "$tmp/race$((idx + 1)).err" >&2 || true
    exit 1
  fi
  grep -q 'RACE_OK' "$tmp/race$((idx + 1)).out" || {
    echo "[FAIL] concurrent first-call request $((idx + 1)) did not run" >&2
    exit 1
  }
done
race_locks=("$race_rt"/.textmate_request.*)
if [ -e "$race_rt/textmate-host-adapter.lock" ]; then
  [ -f "$race_rt/textmate-host-adapter.lock" ] && [ ! -L "$race_rt/textmate-host-adapter.lock" ] || {
    echo "[FAIL] default lock file is not a regular non-symlink file" >&2
    exit 1
  }
fi
unset race_locks

symlink_race_rt="$tmp/symlink_race_rt"
mkdir -m 700 "$symlink_race_rt"
symlink_victim="$tmp/symlink_race_victim"
printf 'UNTOUCHED\n' > "$symlink_victim"
victim_before="$(cksum "$symlink_victim")"
ln -s "$symlink_victim" "$symlink_race_rt/textmate-host-adapter.lock"
sym_pids=()
for i in 1 2 3 4; do
  TEXTMATE_HOST_RUNTIME_DIR="$symlink_race_rt" timeout 30 "$adapter" "$race_req" \
    >"$tmp/symrace$i.out" 2>"$tmp/symrace$i.err" &
  sym_pids+=("$!")
done
for idx in "${!sym_pids[@]}"; do
  if wait "${sym_pids[$idx]}"; then
    echo "[FAIL] concurrent symlink lock caller $((idx + 1)) was accepted" >&2
    exit 1
  fi
  if grep -q 'RACE_OK' "$tmp/symrace$((idx + 1)).out"; then
    echo "[FAIL] concurrent symlink lock caller $((idx + 1)) executed" >&2
    exit 1
  fi
done
if [ "$(cksum "$symlink_victim")" != "$victim_before" ]; then
  echo "[FAIL] symlink race modified victim file" >&2
  exit 1
fi

# 4d. Dangling symlink and FIFO lock paths must fail closed without creating
# a target or blocking on a non-regular lock inode.
dangling_rt="$tmp/dangling_rt"
mkdir -m 700 "$dangling_rt"
dangling_target="$tmp/dangling_target"
ln -s "$dangling_target" "$dangling_rt/textmate-host-adapter.lock"
if TEXTMATE_HOST_RUNTIME_DIR="$dangling_rt" timeout 20 "$adapter" "$race_req" >"$tmp/dangling.out" 2>"$tmp/dangling.err"; then
  echo "[FAIL] host adapter accepted a dangling symlock" >&2
  exit 1
fi
if grep -q 'RACE_OK' "$tmp/dangling.out" || [ -e "$dangling_target" ] || [ -L "$dangling_target" ]; then
  echo "[FAIL] dangling symlink lock created or executed its target" >&2
  exit 1
fi
if ! grep -q 'symlink lock' "$tmp/dangling.err"; then
  echo "[FAIL] host adapter did not report dangling symlink lock" >&2
  cat "$tmp/dangling.err" >&2
  exit 1
fi

if command -v mkfifo >/dev/null 2>&1; then
  fifo_lock_rt="$tmp/fifo_lock_rt"
  mkdir -m 700 "$fifo_lock_rt"
  mkfifo "$fifo_lock_rt/textmate-host-adapter.lock"
  if TEXTMATE_HOST_RUNTIME_DIR="$fifo_lock_rt" timeout 20 "$adapter" "$race_req" >"$tmp/fifolock.out" 2>"$tmp/fifolock.err"; then
    echo "[FAIL] host adapter accepted a FIFO lock file" >&2
    exit 1
  fi
  if grep -q 'RACE_OK' "$tmp/fifolock.out"; then
    echo "[FAIL] request executed under FIFO lock" >&2
    exit 1
  fi
  if ! grep -q 'lock file' "$tmp/fifolock.err"; then
    echo "[FAIL] host adapter did not report non-regular FIFO lock" >&2
    cat "$tmp/fifolock.err" >&2
    exit 1
  fi
fi

# 5. Concrete host adapter serialization under real concurrency. Each request
#    appends an enter marker, sleeps while concurrently calling module APIs,
#    and appends an exit marker. The exclusive host-adapter lock must make the
#    shared log strictly enter/exit paired (no overlap); without serialization
#    interleaved enter lines would appear and the module probe would race.
concurrency_req="$probe_prefix.concurrency.rbl"
probe_files+=("$concurrency_req")
cat > "$concurrency_req" <<'RBL'
import textmate
import files
import time
import sys
set args to sys.argv()
set req_id to args[0]
set log_path to args[1]
files.append(log_path, "enter " + req_id + "\n")
time.sleep(0.05)
expect textmate.is_identifier("café") to be yes
expect textmate.is_identifier("变量_1") to be yes
expect textmate.is_identifier("😀") to be no
expect textmate.classify_token("if") to be "keyword.control.redblue"
set m to "$" + "{"
set lexed to textmate.lex_line("\"hi " + m + "name}\"")
expect textmate.token_scope(lexed[0]) to be "string.quoted.double.redblue"
expect textmate.token_scope(lexed[1]) to be "meta.interpolation.redblue"
expect textmate.interpolate_checked(m + "v}", "v", "ok\tfake\u000b") to be "ok\tok%09fake%u000b"
expect textmate.html_escape("<b>&") to be "ok	&lt;b&gt;&amp;"
expect textmate.json_escape("\"<\u2028") to be "ok	\\\"\\u003c\\u2028"
set ranges to textmate.unicode_identifier_forbidden_ranges()
append("ranges", [0, 0])
expect length of textmate.unicode_identifier_forbidden_ranges() to be 530
files.append(log_path, "exit " + req_id + "\n")
print "CONC_OK " + req_id
RBL

log_path="$tmp/concurrency.log"
: > "$log_path"
lock_path="$tmp/host_adapter.lock"
pids=()
for i in 1 2 3 4 5 6 7 8; do
  TEXTMATE_HOST_LOCK="$lock_path" timeout 30 "$adapter" "$concurrency_req" "$i" "$log_path" \
    >"$tmp/c$i.out" 2>"$tmp/c$i.err" &
  pids+=("$!")
done
for idx in "${!pids[@]}"; do
  if ! wait "${pids[$idx]}"; then
    echo "[FAIL] concurrent host adapter request $((idx + 1)) failed" >&2
    cat "$tmp/c$((idx + 1)).out" >&2 || true
    cat "$tmp/c$((idx + 1)).err" >&2 || true
    exit 1
  fi
done
for i in 1 2 3 4 5 6 7 8; do
  if ! grep -q "CONC_OK $i" "$tmp/c$i.out"; then
    echo "[FAIL] concurrent host adapter request $i produced wrong output" >&2
    cat "$tmp/c$i.out" >&2
    exit 1
  fi
done
if [ "$(wc -l < "$log_path")" -ne 16 ]; then
  echo "[FAIL] serialized request log has wrong line count" >&2
  cat "$log_path" >&2
  exit 1
fi
if ! awk '
  {
    if (NR % 2 == 1) {
      if ($1 != "enter") bad = 1
      current = $2
    } else {
      if ($1 != "exit" || $2 != current) bad = 1
      if (seen[$2]++) bad = 1
    }
  }
  END {
    if (bad) exit 1
    for (id in seen) if (seen[id] != 1) exit 1
  }
' "$log_path"; then
  echo "[FAIL] host adapter calls overlapped despite serialization contract" >&2
  cat "$log_path" >&2
  exit 1
fi

# 6. The lock file is never unlinked or recreated: repeated adapter calls must
#    contend on the same stable, regular, user-owned file (no unlink race).
if [ -L "$lock_path" ] || [ ! -f "$lock_path" ] || [ ! -O "$lock_path" ]; then
  echo "[FAIL] lock file is not a regular user-owned file after concurrency test" >&2
  exit 1
fi
inode_before="$(stat -c '%i' "$lock_path" 2>/dev/null || stat -f '%i' "$lock_path")"
TEXTMATE_HOST_LOCK="$lock_path" timeout 30 "$adapter" "$concurrency_req" 99 "$log_path" >"$tmp/c99.out" 2>"$tmp/c99.err"
inode_after="$(stat -c '%i' "$lock_path" 2>/dev/null || stat -f '%i' "$lock_path")"
if [ "$inode_before" != "$inode_after" ] || [ -L "$lock_path" ]; then
  echo "[FAIL] lock file was replaced/unlinked between adapter invocations" >&2
  exit 1
fi

# 7. Request snapshotting closes the validation/execution TOCTOU window: a
#    runtime stub that overwrites the original request path after validation
#    must not change the bytes the runtime executes (execution uses fd 7/8
#    sealed memfd snapshots, never the caller path).
real_rb="$TRUSTED_RB"
mutate_rb_bin="$tmp/mutate_rb_bin"
mkdir -m 700 "$mutate_rb_bin"
cat > "$mutate_rb_bin/rb" <<EOF
#!/usr/bin/env bash
set -euo pipefail
mutate_target="\${3:-}"
if [ -n "\$mutate_target" ]; then
  printf 'print "LEAKED"\\n' > "\$mutate_target"
fi
exec "$real_rb" "\$1" "\$2"
EOF
chmod 700 "$mutate_rb_bin/rb"
mutate_repo="$tmp/mutate_repo"
copy_adapter_repo "$mutate_repo" "$mutate_rb_bin/rb"
snapshot_req="$probe_prefix.snapshot.rbl"
probe_files+=("$snapshot_req")
printf 'print "ORIGINAL"\n' > "$snapshot_req"
if ! TEXTMATE_HOST_RB="$mutate_rb_bin/rb" timeout 30 "$mutate_repo/textmate/host_adapter.sh" "$snapshot_req" "$snapshot_req" \
    >"$tmp/snap.out" 2>"$tmp/snap.err"; then
  echo "[FAIL] host adapter snapshot request failed unexpectedly" >&2
  cat "$tmp/snap.out" >&2
  cat "$tmp/snap.err" >&2
  exit 1
fi
if ! grep -q 'ORIGINAL' "$tmp/snap.out" || grep -q 'LEAKED' "$tmp/snap.out"; then
  echo "[FAIL] host adapter re-opened mutable request path after validation" >&2
  cat "$tmp/snap.out" >&2
  exit 1
fi
if compgen -G "$request_dir/.textmate_request.*" >/dev/null; then
  echo "[FAIL] host adapter left a request snapshot behind after execution" >&2
  rm -f "$request_dir"/.textmate_request.* || true
  exit 1
fi

# 7b. A request path replaced by a symlink after validation must not redirect
# execution: the already-open request inode was snapshotted into a sealed fd.
swap_rb_bin="$tmp/swap_rb_bin_7b"
mkdir -m 700 "$swap_rb_bin"
cat > "$swap_rb_bin/rb" <<EOF
#!/usr/bin/env bash
set -euo pipefail
mutate_target="\${3:-}"
swap_target="\${4:-}"
if [ -n "\$swap_target" ] && [ -n "\$mutate_target" ]; then
  rm -f -- "\$mutate_target"
  ln -s "\$swap_target" "\$mutate_target"
fi
exec "$real_rb" "\$1" "\$2"
EOF
chmod 700 "$swap_rb_bin/rb"
swap_repo_7b="$tmp/swap_repo_7b"
copy_adapter_repo "$swap_repo_7b" "$swap_rb_bin/rb"
swap_evil="$tmp/swap_evil.rbl"
printf 'print "LEAKED"\n' > "$swap_evil"
swap_req="$probe_prefix.swap.rbl"
probe_files+=("$swap_req")
printf 'print "ORIGINAL"\n' > "$swap_req"
if ! TEXTMATE_HOST_RB="$swap_rb_bin/rb" timeout 30 "$swap_repo_7b/textmate/host_adapter.sh" "$swap_req" "$swap_req" "$swap_evil" \
    >"$tmp/swap.out" 2>"$tmp/swap.err"; then
  echo "[FAIL] host adapter snapshot symlink-swap request failed unexpectedly" >&2
  cat "$tmp/swap.out" >&2
  cat "$tmp/swap.err" >&2
  exit 1
fi
if ! grep -q 'ORIGINAL' "$tmp/swap.out" || grep -q 'LEAKED' "$tmp/swap.out"; then
  echo "[FAIL] host adapter followed a symlink swap after snapshotting" >&2
  cat "$tmp/swap.out" >&2
  exit 1
fi
if compgen -G "$request_dir/.textmate_request.*" >/dev/null; then
  echo "[FAIL] host adapter left a request snapshot behind after symlink swap" >&2
  rm -f "$request_dir"/.textmate_request.* || true
  exit 1
fi
# Restore the request path for later tests.
rm -f -- "$swap_req"
printf 'print "ORIGINAL"\n' > "$swap_req"

# 7c. Shared/sticky and group/other-writable request directories are rejected:
# another local user can pre-create import shadow entries (e.g. modules/) there
# and a shared sticky directory is still not a private user-owned 0700 request
# directory. Both must fail closed before snapshotting or execution.
open_req_dir="$tmp/open_req_dir"
mkdir -m 777 "$open_req_dir"
chmod 777 "$open_req_dir"
open_req="$open_req_dir/valid.rbl"
printf 'print "OPEN_DIR_OK"\n' > "$open_req"
if TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" timeout 20 "$adapter" "$open_req" >"$tmp/openreq.out" 2>"$tmp/openreq.err"; then
  echo "[FAIL] host adapter accepted a group/other-writable request dir without sticky bit" >&2
  exit 1
fi
if grep -q 'OPEN_DIR_OK' "$tmp/openreq.out"; then
  echo "[FAIL] request in unsafe directory was executed" >&2
  exit 1
fi
grep -q 'request directory is not a private user-owned 0700 directory' "$tmp/openreq.err" || {
  echo "[FAIL] missing unsafe request directory rejection" >&2
  cat "$tmp/openreq.err" >&2
  exit 1
}
sticky_req_dir="$tmp/sticky_req_dir"
mkdir -m 1777 "$sticky_req_dir"
chmod 1777 "$sticky_req_dir"
sticky_req="$sticky_req_dir/valid.rbl"
printf 'print "STICKY_DIR_OK"\n' > "$sticky_req"
if TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" timeout 20 "$adapter" "$sticky_req" >"$tmp/stickyreq.out" 2>"$tmp/stickyreq.err"; then
  echo "[FAIL] host adapter accepted a sticky world-writable request dir" >&2
  exit 1
fi
if grep -q 'STICKY_DIR_OK' "$tmp/stickyreq.out"; then
  echo "[FAIL] request in sticky shared directory was executed" >&2
  exit 1
fi
grep -q 'sticky/shared request directories are rejected' "$tmp/stickyreq.err" || {
  echo "[FAIL] missing sticky/shared request directory rejection" >&2
  cat "$tmp/stickyreq.err" >&2
  exit 1
}

# 7d. A request directory nested below a group/other-writable non-sticky
# ancestor can be renamed/replaced by another local user; fail closed.
unsafe_req_parent="$tmp/unsafe_req_parent"
mkdir -m 777 "$unsafe_req_parent"
chmod 777 "$unsafe_req_parent"
unsafe_req_leaf="$unsafe_req_parent/leaf"
mkdir -m 700 "$unsafe_req_leaf"
unsafe_ancestor_req="$unsafe_req_leaf/valid.rbl"
printf 'print "LEAKED"\n' > "$unsafe_ancestor_req"
if TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" timeout 20 "$adapter" "$unsafe_ancestor_req" >"$tmp/unsafereq.out" 2>"$tmp/unsafereq.err"; then
  echo "[FAIL] host adapter accepted request under unsafe ancestor chain" >&2
  exit 1
fi
if grep -q 'LEAKED' "$tmp/unsafereq.out"; then
  echo "[FAIL] executed request under unsafe ancestor chain" >&2
  exit 1
fi
grep -q 'unsafe ancestor chain' "$tmp/unsafereq.err" || {
  echo "[FAIL] missing unsafe request ancestor-chain rejection" >&2
  cat "$tmp/unsafereq.err" >&2
  exit 1
}

# 7d2. A private request directory containing a request-local modules tree (or
# modules symlink) must not be able to shadow imports: reject the unexpected
# entry outright and never link/copy it into the execution view.
shadow_req_dir="$tmp/shadow_req_dir"
mkdir -m 700 "$shadow_req_dir"
mkdir -m 700 "$shadow_req_dir/modules"
cat > "$shadow_req_dir/modules/textmate.rbl" <<'EOF'
module textmate
print "SHADOW_LEAKED"
EOF
shadow_req="$shadow_req_dir/shadow.rbl"
printf 'import textmate\nprint "SHADOW_ORIGINAL"\n' > "$shadow_req"
if TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" timeout 20 "$adapter" "$shadow_req" >"$tmp/shadowreq.out" 2>"$tmp/shadowreq.err"; then
  echo "[FAIL] host adapter accepted request-local module shadow entry" >&2
  exit 1
fi
if grep -q 'SHADOW_LEAKED' "$tmp/shadowreq.out"; then
  echo "[FAIL] request-local shadow module executed" >&2
  exit 1
fi
grep -q 'unexpected module shadow entry' "$tmp/shadowreq.err" || {
  echo "[FAIL] missing request-local module shadow rejection" >&2
  cat "$tmp/shadowreq.err" >&2
  exit 1
}
if compgen -G "$shadow_req_dir/.textmate_exec.*" >/dev/null || compgen -G "$shadow_req_dir/.textmate_request.*" >/dev/null; then
  echo "[FAIL] host adapter left artifacts after module shadow rejection" >&2
  exit 1
fi
# A private request directory with an allowlisted repository module works and
# imports textmate from the adapter-materialized execution view, not request_dir.
private_import_req="$probe_prefix.private_import.rbl"
probe_files+=("$private_import_req")
printf 'import textmate\nprint textmate.is_identifier("café")\n' > "$private_import_req"
if ! TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" timeout 20 "$adapter" "$private_import_req" >"$tmp/privateimport.out" 2>"$tmp/privateimport.err"; then
  echo "[FAIL] host adapter failed to materialize allowlisted repository module" >&2
  cat "$tmp/privateimport.err" >&2
  exit 1
fi
grep -q 'yes' "$tmp/privateimport.out" || {
  echo "[FAIL] allowlisted repository module import produced wrong output" >&2
  cat "$tmp/privateimport.out" >&2
  exit 1
}

# 7e. Replacing the request path with a symlink after snapshotting must not
# redirect the already-validated execution: the adapter must still run its
# private snapshot and leave the swap target untouched.
swap_rb_bin="$tmp/swap_rb_bin"
mkdir -m 700 "$swap_rb_bin"
real_rb="$TRUSTED_RB"
swap_victim_req="$tmp/swap_victim_req.rbl"
printf 'print "LEAKED"\n' > "$swap_victim_req"
swap_orig_req="$probe_prefix.snapshot_swap.rbl"
probe_files+=("$swap_orig_req")
printf 'print "SNAPSHOT_OK"\n' > "$swap_orig_req"
cat > "$swap_rb_bin/rb" <<EOF
#!/usr/bin/env bash
rm -f -- "$swap_orig_req"
ln -s "$swap_victim_req" "$swap_orig_req"
exec "$real_rb" "\$@"
EOF
chmod 700 "$swap_rb_bin/rb"
swap_repo_7e="$tmp/swap_repo_7e"
copy_adapter_repo "$swap_repo_7e" "$swap_rb_bin/rb"
if ! TEXTMATE_HOST_RB="$swap_rb_bin/rb" TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" timeout 20 "$swap_repo_7e/textmate/host_adapter.sh" "$swap_orig_req" >"$tmp/swapreq.out" 2>"$tmp/swapreq.err"; then
  echo "[FAIL] host adapter failed request after post-snapshot path swap" >&2
  cat "$tmp/swapreq.err" >&2
  exit 1
fi
grep -q 'SNAPSHOT_OK' "$tmp/swapreq.out" || {
  echo "[FAIL] post-snapshot path swap redirected execution" >&2
  cat "$tmp/swapreq.out" >&2
  exit 1
}
grep -q 'LEAKED' "$tmp/swapreq.out" && { echo "[FAIL] swapped symlink target executed" >&2; exit 1; }
rm -f -- "$swap_orig_req"
printf 'print "LEAKED"\n' > "$swap_orig_req"
probe_files+=("$swap_orig_req")

# 8. Oversized requests are rejected before UTF-8/grep scanning.
size_req="$probe_prefix.oversize.rbl"
probe_files+=("$size_req")
printf 'print "LEAKED"\n' > "$size_req"
dd if=/dev/zero bs=256 count=1 status=none >> "$size_req" 2>/dev/null || true
if TEXTMATE_HOST_MAX_REQUEST_BYTES=128 timeout 20 "$adapter" "$size_req" >"$tmp/size.out" 2>"$tmp/size.err"; then
  echo "[FAIL] host adapter accepted oversized request" >&2
  exit 1
fi
if grep -q 'LEAKED' "$tmp/size.out"; then
  echo "[FAIL] oversized request executed" >&2
  exit 1
fi
if ! grep -q 'exceeds maximum size' "$tmp/size.err"; then
  echo "[FAIL] host adapter did not report oversized request" >&2
  cat "$tmp/size.err" >&2
  exit 1
fi

# 8b. A size cap falling inside a multi-byte UTF-8 scalar fails closed on the
# size bound (never emits a truncated byte tail), and an actually truncated
# multi-byte scalar inside a within-bound request fails in-process UTF-8 validation.
multibyte_req="$probe_prefix.multibyte.rbl"
probe_files+=("$multibyte_req")
printf 'print "LEAKED"\nset s to "é"' > "$multibyte_req"
if TEXTMATE_HOST_MAX_REQUEST_BYTES=27 timeout 20 "$adapter" "$multibyte_req" >"$tmp/mb.out" 2>"$tmp/mb.err"; then
  echo "[FAIL] host adapter accepted a multi-byte request over the size cap" >&2
  exit 1
fi
if grep -q 'LEAKED' "$tmp/mb.out"; then
  echo "[FAIL] oversized multi-byte request executed past host adapter" >&2
  exit 1
fi
grep -q 'exceeds maximum size' "$tmp/mb.err" || {
  echo "[FAIL] oversized multi-byte request was not rejected on size" >&2
  cat "$tmp/mb.err" >&2
  exit 1
}
trunc_utf8_req="$probe_prefix.trunc_utf8.rbl"
probe_files+=("$trunc_utf8_req")
printf 'print "LEAKED"\nset s to "' > "$trunc_utf8_req"
printf '\xc3' >> "$trunc_utf8_req"
printf '"\n' >> "$trunc_utf8_req"
set +e
timeout 20 "$adapter" "$trunc_utf8_req" >"$tmp/tu.out" 2>"$tmp/tu.err"
trunc_utf8_status=$?
set -e
if [ "$trunc_utf8_status" -ne 3 ]; then
  echo "[FAIL] host adapter truncated multi-byte UTF-8 status was $trunc_utf8_status, expected 3" >&2
  cat "$tmp/tu.err" >&2
  exit 1
fi
if grep -q 'LEAKED' "$tmp/tu.out"; then
  echo "[FAIL] truncated multi-byte UTF-8 request executed past host adapter" >&2
  exit 1
fi
if ! grep -q 'request is not valid UTF-8' "$tmp/tu.err"; then
  echo "[FAIL] truncated multi-byte scalar was not rejected as invalid UTF-8" >&2
  cat "$tmp/tu.err" >&2
  exit 1
fi

# 9. The validated request and bundled module execute only through sealed
#    memfd descriptors (fd 7 = module+request execution bundle, fd 8 = exact
#    request snapshot). No mutable request/execution-view path may exist while
#    the runtime child is executing.
seal_req_dir="$tmp/seal_req_dir"
mkdir -m 700 "$seal_req_dir"
seal_req="$seal_req_dir/req.rbl"
printf 'import textmate\nprint textmate.is_identifier("café")\n' > "$seal_req"
seal_expected="$tmp/seal_expected.rbl"
cp "$seal_req" "$seal_expected"
seal_rt="$tmp/seal_rt"
mkdir -m 700 "$seal_rt"
seal_stub="$tmp/seal_stub.sh"
cat > "$seal_stub" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
expected="${3:?}"
seal_req_dir="${4:?}"
seal_rt_dir="${5:?}"
seal_real_rb="${6:?}"
if [ ! -e /proc/self/fd/7 ] || [ ! -e /proc/self/fd/8 ]; then
  echo "MISSING_SEALED_FDS"
  exit 91
fi
if ! cmp -s /proc/self/fd/8 "$expected"; then
  echo "REQUEST_SNAPSHOT_MISMATCH"
  exit 92
fi
if ! grep -q 'module textmate' /proc/self/fd/7 || ! grep -q 'is_identifier' /proc/self/fd/7; then
  echo "EXEC_BUNDLE_MISSING_MODULE_OR_REQUEST"
  exit 93
fi
for fd in 7 8; do
  link="$(readlink "/proc/self/fd/$fd" || true)"
  case "$link" in
    /memfd:*) ;;
    *) echo "FD_$fd_NOT_MEMFD:$link"; exit 94 ;;
  esac
  if ! /usr/bin/python3 -c 'import fcntl, os, sys; fd=int(sys.argv[1]); s=fcntl.fcntl(fd, fcntl.F_GET_SEALS); raise SystemExit(0 if (s & 0xf) == 0xf else 1)' "$fd"; then
    echo "FD_$fd_NOT_SEALED"
    exit 95
  fi
done
if compgen -G "$seal_req_dir/.textmate_*" >/dev/null; then
  echo "MUTABLE_REQUEST_ARTIFACT"
  exit 96
fi
if compgen -G "$seal_rt_dir/.textmate_*" >/dev/null; then
  echo "MUTABLE_RUNTIME_ARTIFACT"
  exit 97
fi
exec "$seal_real_rb" "$1" "$2"
EOF
chmod 700 "$seal_stub"
seal_repo="$tmp/seal_repo"
copy_adapter_repo "$seal_repo" "$seal_stub"
if ! TEXTMATE_HOST_RB="$seal_stub" TEXTMATE_HOST_RUNTIME_DIR="$seal_rt" timeout 30 "$seal_repo/textmate/host_adapter.sh" "$seal_req" \
    "$seal_expected" "$seal_req_dir" "$seal_rt" "$real_rb" \
    >"$tmp/seal.out" 2>"$tmp/seal.err"; then
  echo "[FAIL] sealed descriptor execution probe failed" >&2
  cat "$tmp/seal.out" >&2
  cat "$tmp/seal.err" >&2
  exit 1
fi
for seal_marker in MISSING_SEALED_FDS REQUEST_SNAPSHOT_MISMATCH EXEC_BUNDLE_MISSING_MODULE_OR_REQUEST FD_7_NOT_MEMFD FD_8_NOT_MEMFD FD_7_NOT_SEALED FD_8_NOT_SEALED MUTABLE_REQUEST_ARTIFACT MUTABLE_RUNTIME_ARTIFACT; do
  if grep -q "$seal_marker" "$tmp/seal.out"; then
    echo "[FAIL] sealed descriptor invariant violated: $seal_marker" >&2
    cat "$tmp/seal.out" >&2
    exit 1
  fi
done
grep -q 'yes' "$tmp/seal.out" || {
  echo "[FAIL] sealed descriptor execution produced wrong output" >&2
  cat "$tmp/seal.out" >&2
  exit 1
}
if compgen -G "$seal_req_dir/.textmate_*" >/dev/null || compgen -G "$seal_rt/.textmate_*" >/dev/null; then
  echo "[FAIL] host adapter left mutable execution-view artifacts after sealed run" >&2
  exit 1
fi

# 9b. Hostile CWD containing modules/textmate.rbl must not shadow the pinned
#     allowlisted module: the adapter chdirs to a fresh unlinked empty private
#     directory before running the bundled script.
hostile_cwd="$tmp/hostile_cwd"
mkdir -m 700 "$hostile_cwd"
mkdir -m 700 "$hostile_cwd/modules"
cat > "$hostile_cwd/modules/textmate.rbl" <<'EOF'
module textmate
function is_identifier(s)
  return no
end
export all
print "HOSTILE_CWD_SHADOW_LEAKED"
end
EOF
hostile_cwd_req="$probe_prefix.hostile_cwd.rbl"
probe_files+=("$hostile_cwd_req")
printf 'import textmate\nprint textmate.is_identifier("café")\n' > "$hostile_cwd_req"
if ! (cd "$hostile_cwd" && TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" timeout 20 "$adapter" "$hostile_cwd_req") >"$tmp/hostilecwd.out" 2>"$tmp/hostilecwd.err"; then
  echo "[FAIL] host adapter failed when invoked from a hostile CWD" >&2
  cat "$tmp/hostilecwd.err" >&2
  exit 1
fi
if grep -q 'HOSTILE_CWD_SHADOW_LEAKED' "$tmp/hostilecwd.out"; then
  echo "[FAIL] hostile CWD modules/textmate.rbl shadowed the pinned module" >&2
  cat "$tmp/hostilecwd.out" >&2
  exit 1
fi
grep -q 'yes' "$tmp/hostilecwd.out" || {
  echo "[FAIL] hostile CWD request produced wrong module result" >&2
  cat "$tmp/hostilecwd.out" >&2
  exit 1
}

# 9c. Descriptor-rooted execution view is immutable by the same UID: a runtime
#     stub swaps the repository module copy and drops a tempting .textmate_run.rbl
#     after validation, then runs the real runtime. Execution must still use the
#     sealed fd-7 bundle (original module), and no adapter-owned execution-view
#     path may have existed for the swapper to replace.
exec_swap_repo="$tmp/exec_swap_repo"
exec_swap_req_dir="$tmp/exec_swap_req_dir"
mkdir -m 700 "$exec_swap_req_dir"
exec_swap_req="$exec_swap_req_dir/req.rbl"
printf 'import textmate\nprint textmate.is_identifier("café")\n' > "$exec_swap_req"
exec_swap_rt="$tmp/exec_swap_rt"
mkdir -m 700 "$exec_swap_rt"
exec_swap_stub="$tmp/exec_swap_stub.sh"
cat > "$exec_swap_stub" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
swap_req_dir="${3:?}"
swap_repo="${4:?}"
swap_real_rb="${5:?}"
if compgen -G "$swap_req_dir/.textmate_*" >/dev/null || \
   compgen -G "$swap_repo/textmate/.textmate_*" >/dev/null; then
  echo "MUTABLE_EXECUTION_VIEW_PRESENT"
  exit 91
fi
if [ "${1:-}" != "run" ] || [ -z "${2:-}" ] || [ "${2:-}" != "/proc/self/fd/7" ]; then
  echo "UNPINNED_EXEC_ARG:${2:-}"
  exit 92
fi
if [ ! "${2:-}" -ef /proc/self/fd/7 ]; then
  echo "EXEC_ARG_NOT_PINNED"
  exit 93
fi
# Same-UID post-validation swaps: replace the repository module copy and
# create a malicious .textmate_run.rbl before invoking the real runtime.
printf 'module textmate\nfunction is_identifier(s)\n  return no\nend\nexport all\nprint "POST_VALIDATION_MODULE_SWAP_LEAKED"\nend\n' > "$swap_repo/modules/textmate.rbl"
printf 'import textmate\nprint "POST_VALIDATION_RUN_SWAP_LEAKED"\n' > "$swap_repo/textmate/.textmate_run.rbl"
exec "$swap_real_rb" "$1" "$2"
EOF
chmod 700 "$exec_swap_stub"
copy_adapter_repo "$exec_swap_repo" "$exec_swap_stub"
if ! TEXTMATE_HOST_RB="$exec_swap_stub" TEXTMATE_HOST_RUNTIME_DIR="$exec_swap_rt" timeout 30 \
    "$exec_swap_repo/textmate/host_adapter.sh" "$exec_swap_req" \
    "$exec_swap_req_dir" "$exec_swap_repo" "$real_rb" >"$tmp/execswap.out" 2>"$tmp/execswap.err"; then
  echo "[FAIL] post-validation execution-view swap probe failed" >&2
  cat "$tmp/execswap.out" >&2
  cat "$tmp/execswap.err" >&2
  exit 1
fi
for swap_marker in MUTABLE_EXECUTION_VIEW_PRESENT UNPINNED_EXEC_ARG EXEC_ARG_NOT_PINNED POST_VALIDATION_MODULE_SWAP_LEAKED POST_VALIDATION_RUN_SWAP_LEAKED; do
  if grep -q "$swap_marker" "$tmp/execswap.out"; then
    echo "[FAIL] post-validation execution-view swap affected execution: $swap_marker" >&2
    cat "$tmp/execswap.out" >&2
    exit 1
  fi
done
grep -q 'yes' "$tmp/execswap.out" || {
  echo "[FAIL] post-validation module swap changed sealed bundle result" >&2
  cat "$tmp/execswap.out" >&2
  exit 1
}

# 10. Fail-closed non-overridable exit codes and option-injection hardening.
#     No TEXTMATE_HOST_EXIT value may turn a rejected request into a green pass
#     (including values that would wrap modulo 256 to 0) or alter the fixed
#     invalid-UTF-8 exit code 3, and a request whose filename starts with `-`
#     must never be parsed as a CLI option.
bad_utf8_req="$probe_prefix.exit_override.rbl"
probe_files+=("$bad_utf8_req")
printf 'import textmate\nset s to "' > "$bad_utf8_req"
printf 'eda080' | xxd -r -p >> "$bad_utf8_req"
printf '"\nprint "LEAKED"\n' >> "$bad_utf8_req"
for bad_exit in 0 256 512 -1 abc 7 010 +7 ' 7' '7 ' 07x; do
  set +e
  TEXTMATE_HOST_EXIT="$bad_exit" timeout 20 "$adapter" "$bad_utf8_req" >"$tmp/exitov.out" 2>"$tmp/exitov.err"
  ov_status=$?
  set -e
  if [ "$ov_status" -ne 3 ]; then
    echo "[FAIL] TEXTMATE_HOST_EXIT=$bad_exit changed the fixed UTF-8 rejection exit code (status=$ov_status)" >&2
    cat "$tmp/exitov.out" "$tmp/exitov.err" >&2
    exit 1
  fi
  if grep -q 'LEAKED' "$tmp/exitov.out"; then
    echo "[FAIL] TEXTMATE_HOST_EXIT=$bad_exit executed malformed request" >&2
    exit 1
  fi
  if grep -q 'TEXTMATE_HOST_EXIT must be an integer' "$tmp/exitov.err"; then
    echo "[FAIL] production adapter still parses TEXTMATE_HOST_EXIT" >&2
    cat "$tmp/exitov.err" >&2
    exit 1
  fi
done

for bad_limit in 0 -1 abc '' 999999999999999999999999; do
  if TEXTMATE_HOST_MAX_REQUEST_BYTES="$bad_limit" timeout 20 "$adapter" "$boundary_req" >"$tmp/badlim.out" 2>"$tmp/badlim.err"; then
    echo "[FAIL] invalid TEXTMATE_HOST_MAX_REQUEST_BYTES='$bad_limit' was accepted" >&2
    exit 1
  fi
done
# Leading-zero decimal limit must be parsed as decimal (010 = 10), not octal 8.
leading_zero_req="$probe_prefix.leading_zero.rbl"
probe_files+=("$leading_zero_req")
printf '0123456789\n' > "$leading_zero_req"
if TEXTMATE_HOST_MAX_REQUEST_BYTES=010 timeout 20 "$adapter" "$leading_zero_req" >"$tmp/lz.out" 2>"$tmp/lz.err"; then
  echo "[FAIL] leading-zero byte limit allowed an 11-byte request under 010" >&2
  exit 1
fi
if ! grep -q 'exceeds maximum size' "$tmp/lz.err"; then
  echo "[FAIL] leading-zero byte limit did not report size rejection" >&2
  cat "$tmp/lz.err" >&2
  exit 1
fi

dash_req="$tmp/-dash_request.rbl"
printf 'print "DASH_OK"\n' > "$dash_req"
if ! (cd "$tmp" && timeout 20 "$adapter" "-dash_request.rbl") >"$tmp/dash.out" 2>"$tmp/dash.err"; then
  echo "[FAIL] request filename beginning with '-' was rejected or parsed as an option" >&2
  cat "$tmp/dash.err" >&2
  exit 1
fi
grep -q 'DASH_OK' "$tmp/dash.out"

# 11. Non-overridable failure exit contract holds on a valid request boundary
#     as well: caller TEXTMATE_HOST_EXIT cannot introduce an env-parsing error
#     or change the fixed failure code for malformed UTF-8/U+FFFD/NUL.
for bad_exit in 010 +7 ' 7' '7 ' 07x; do
  set +e
  TEXTMATE_HOST_EXIT="$bad_exit" timeout 20 "$adapter" "$bad_utf8_req" >"$tmp/exitsigned.out" 2>"$tmp/exitsigned.err"
  signed_status=$?
  set -e
  if [ "$signed_status" -ne 3 ]; then
    echo "[FAIL] TEXTMATE_HOST_EXIT='$bad_exit' altered the fixed exit code (status=$signed_status)" >&2
    exit 1
  fi
  if grep -q 'TEXTMATE_HOST_EXIT must be an integer' "$tmp/exitsigned.err"; then
    echo "[FAIL] TEXTMATE_HOST_EXIT='$bad_exit' was parsed by the production adapter" >&2
    cat "$tmp/exitsigned.err" >&2
    exit 1
  fi
done

# 12. Request check-to-open FIFO swap race: a same-user racer alternates the
#     request path between a regular file and a FIFO while serialized adapter
#     calls run. O_NOFOLLOW|O_NONBLOCK + fstat must prevent a blocking open under
#     the global lock; each call either executes the validated regular request
#     or fails cleanly.
fifo_req_dir="$tmp/fifo_request_swap_dir"
mkdir -m 700 "$fifo_req_dir"
fifo_req="$fifo_req_dir/req.rbl"
fifo_req_backup="$tmp/fifo_request_backup.rbl"
printf 'print "FIFO_REQUEST_VALID_RUN"\n' > "$fifo_req_backup"
ln "$fifo_req_backup" "$fifo_req"
(
  for _ in $(seq 1 2500); do
    rm -f -- "$fifo_req" 2>/dev/null || true
    ln "$fifo_req_backup" "$fifo_req" 2>/dev/null || true
    rm -f -- "$fifo_req" 2>/dev/null || true
    mkfifo -m 600 "$fifo_req" 2>/dev/null || true
    rm -f -- "$fifo_req" 2>/dev/null || true
  done
) >/dev/null 2>&1 &
fifo_req_racer_pid=$!
for fifo_req_iter in $(seq 1 16); do
  set +e
  TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" timeout -s KILL 5 "$adapter" "$fifo_req" \
    >"$tmp/fiforeq.out" 2>"$tmp/fiforeq.err"
  fifo_req_st=$?
  set -e
  if [ "$fifo_req_st" -eq 124 ] || [ "$fifo_req_st" -eq 137 ]; then
    kill -KILL "$fifo_req_racer_pid" 2>/dev/null || true
    wait "$fifo_req_racer_pid" 2>/dev/null || true
    echo "[FAIL] host adapter hung in blocking request open during FIFO swap race" >&2
    exit 1
  fi
  if [ "$fifo_req_st" -eq 0 ]; then
    grep -q 'FIFO_REQUEST_VALID_RUN' "$tmp/fiforeq.out" || {
      kill -KILL "$fifo_req_racer_pid" 2>/dev/null || true
      wait "$fifo_req_racer_pid" 2>/dev/null || true
      echo "[FAIL] request FIFO race executed wrong output" >&2
      cat "$tmp/fiforeq.out" >&2
      exit 1
    }
  else
    grep -q '^\[FAIL\] textmate host adapter:' "$tmp/fiforeq.err" || {
      kill -KILL "$fifo_req_racer_pid" 2>/dev/null || true
      wait "$fifo_req_racer_pid" 2>/dev/null || true
      echo "[FAIL] request FIFO swap rejection was not a clean boundary failure (status=$fifo_req_st)" >&2
      cat "$tmp/fiforeq.err" >&2
      exit 1
    }
  fi
done
wait "$fifo_req_racer_pid" || true
rm -f -- "$fifo_req"
ln "$fifo_req_backup" "$fifo_req"
if ! TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" timeout 10 "$adapter" "$fifo_req" >"$tmp/fiforeq_clean.out" 2>"$tmp/fiforeq_clean.err"; then
  echo "[FAIL] host adapter failed clean run after request FIFO race" >&2
  cat "$tmp/fiforeq_clean.err" >&2
  exit 1
fi
grep -q 'FIFO_REQUEST_VALID_RUN' "$tmp/fiforeq_clean.out"

# 13. Module-source check-to-open FIFO swap race: same adversarial churn at the
#     allowlisted repository module path. The adapter must never block under the
#     lock and must fail cleanly or execute from the validated regular module.
fifo_mod_repo="$tmp/fifo_module_repo"
copy_adapter_repo "$fifo_mod_repo"
fifo_mod_backup="$tmp/fifo_module_backup.rbl"
cp "$ROOT/modules/textmate.rbl" "$fifo_mod_backup"
chmod 600 "$fifo_mod_backup"
fifo_mod_path="$fifo_mod_repo/modules/textmate.rbl"
rm -f -- "$fifo_mod_path"
ln "$fifo_mod_backup" "$fifo_mod_path"
fifo_mod_req="$probe_prefix.fifo_module.rbl"
probe_files+=("$fifo_mod_req")
printf 'import textmate\nprint textmate.is_identifier("café")\n' > "$fifo_mod_req"
(
  for _ in $(seq 1 1800); do
    rm -f -- "$fifo_mod_path" 2>/dev/null || true
    ln "$fifo_mod_backup" "$fifo_mod_path" 2>/dev/null || true
    rm -f -- "$fifo_mod_path" 2>/dev/null || true
    mkfifo -m 600 "$fifo_mod_path" 2>/dev/null || true
    rm -f -- "$fifo_mod_path" 2>/dev/null || true
  done
) >/dev/null 2>&1 &
fifo_mod_racer_pid=$!
for fifo_mod_iter in $(seq 1 16); do
  set +e
  TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" timeout -s KILL 5 "$fifo_mod_repo/textmate/host_adapter.sh" "$fifo_mod_req" \
    >"$tmp/fifomod.out" 2>"$tmp/fifomod.err"
  fifo_mod_st=$?
  set -e
  if [ "$fifo_mod_st" -eq 124 ] || [ "$fifo_mod_st" -eq 137 ]; then
    kill -KILL "$fifo_mod_racer_pid" 2>/dev/null || true
    wait "$fifo_mod_racer_pid" 2>/dev/null || true
    echo "[FAIL] host adapter hung in blocking module open during FIFO swap race" >&2
    exit 1
  fi
  if [ "$fifo_mod_st" -eq 0 ]; then
    grep -q 'yes' "$tmp/fifomod.out" || {
      kill -KILL "$fifo_mod_racer_pid" 2>/dev/null || true
      wait "$fifo_mod_racer_pid" 2>/dev/null || true
      echo "[FAIL] module FIFO race executed wrong module output" >&2
      cat "$tmp/fifomod.out" >&2
      exit 1
    }
  else
    grep -q '^\[FAIL\] textmate host adapter:' "$tmp/fifomod.err" || {
      kill -KILL "$fifo_mod_racer_pid" 2>/dev/null || true
      wait "$fifo_mod_racer_pid" 2>/dev/null || true
      echo "[FAIL] module FIFO swap rejection was not a clean boundary failure (status=$fifo_mod_st)" >&2
      cat "$tmp/fifomod.err" >&2
      exit 1
    }
  fi
done
wait "$fifo_mod_racer_pid" || true
rm -f -- "$fifo_mod_path"
cp "$fifo_mod_backup" "$fifo_mod_path"
chmod 600 "$fifo_mod_path"
if ! TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" timeout 10 "$fifo_mod_repo/textmate/host_adapter.sh" "$fifo_mod_req" >"$tmp/fifomod_clean.out" 2>"$tmp/fifomod_clean.err"; then
  echo "[FAIL] host adapter failed clean run after module FIFO race" >&2
  cat "$tmp/fifomod_clean.err" >&2
  exit 1
fi
grep -q 'yes' "$tmp/fifomod_clean.out"

# 14. Runtime child processes must not inherit the adapter lock descriptor
#     (otherwise a background/daemon child spawned by a request would keep the
#     exclusive flock held after adapter exit and deadlock all future callers).
#     The sealed execution bundle fd (7) and sealed request snapshot fd (8) are
#     intentionally inherited so execution never reopens a mutable path.
#     Meanwhile the adapter parent MUST still hold the exclusive lock for the
#     entire child execution and propagate the child's exact non-zero exit
#     status.
fd_rt="$tmp/fd_rt"
mkdir -m 700 "$fd_rt"
fd_req_dir="$tmp/fd_req_dir"
mkdir -m 700 "$fd_req_dir"
fd_req="$fd_req_dir/req.rbl"
printf 'print "REAL_RUNTIME_SHOULD_NOT_RUN"\n' > "$fd_req"
fd_lock="$fd_rt/textmate-host-adapter.lock"
fd_marker="$tmp/fd_child_entered"
fd_stub="$tmp/fd_stub.sh"
cat > "$fd_stub" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
fd_marker="${3:?}"
if [ -e /proc/self/fd/9 ]; then
  echo "INHERITED_LOCK_FD"
  exit 91
fi
if [ ! -e /proc/self/fd/7 ] || [ ! -e /proc/self/fd/8 ]; then
  echo "MISSING_PINNED_EXEC_FD"
  exit 93
fi
if [ "${1:-}" != "run" ] || [ -z "${2:-}" ] || [ ! -f "${2:-}" ]; then
  echo "BAD_RUNTIME_ARGS"
  exit 92
fi
if [ ! "${2:-}" -ef /proc/self/fd/7 ]; then
  echo "EXEC_NOT_DESCRIPTOR_PINNED"
  exit 94
fi
: > "$fd_marker"
sleep 1
echo "STUB_CHILD_DONE"
exit 37
EOF
chmod 700 "$fd_stub"
fd_repo="$tmp/fd_repo"
copy_adapter_repo "$fd_repo" "$fd_stub"
# Run directly without timeout(1) so $! is the adapter process itself (lets us
# probe lock state and send signals to the exact adapter PID deterministically).
# The stub sleeps at most 1s and exits deterministically, and marker polling is
# bounded with SIGKILL cleanup on failure, so the test cannot hang indefinitely.
set +e
TEXTMATE_HOST_RUNTIME_DIR="$fd_rt" TEXTMATE_HOST_RB="$fd_stub" \
  "$fd_repo/textmate/host_adapter.sh" "$fd_req" "$fd_marker" >"$tmp/fd_run.out" 2>"$tmp/fd_run.err" &
fd_adapter_pid=$!
set -e
fd_ready=0
for _ in $(seq 1 100); do
  if [ -f "$fd_marker" ]; then
    fd_ready=1
    break
  fi
  sleep 0.05
done
if [ "$fd_ready" -ne 1 ]; then
  kill -KILL "$fd_adapter_pid" 2>/dev/null || true
  set +e
  wait "$fd_adapter_pid" 2>/dev/null
  set -e
  echo "[FAIL] runtime stub child never entered critical section" >&2
  cat "$tmp/fd_run.out" "$tmp/fd_run.err" >&2 || true
  exit 1
fi
if ! kill -0 "$fd_adapter_pid" 2>/dev/null; then
  echo "[FAIL] adapter exited prematurely before child completed" >&2
  cat "$tmp/fd_run.out" "$tmp/fd_run.err" >&2 || true
  exit 1
fi
# While child is running (and has closed its copy of fd 9), an external process
# must still fail to acquire the exclusive lock from the adapter parent.
if flock -n -x "$fd_lock" -c 'true' 2>/dev/null; then
  kill -KILL "$fd_adapter_pid" 2>/dev/null || true
  echo "[FAIL] exclusive lock was released while runtime child was still executing" >&2
  exit 1
fi
set +e
wait "$fd_adapter_pid"
fd_status=$?
set -e
if [ "$fd_status" -ne 37 ]; then
  echo "[FAIL] host adapter did not propagate exact runtime exit status 37 (got $fd_status)" >&2
  cat "$tmp/fd_run.out" "$tmp/fd_run.err" >&2 || true
  exit 1
fi
grep -q 'STUB_CHILD_DONE' "$tmp/fd_run.out" || { echo "[FAIL] runtime stub did not complete normally" >&2; cat "$tmp/fd_run.out" "$tmp/fd_run.err" >&2; exit 1; }
for leaked_marker in INHERITED_LOCK_FD MISSING_PINNED_EXEC_FD BAD_RUNTIME_ARGS EXEC_NOT_DESCRIPTOR_PINNED REAL_RUNTIME_SHOULD_NOT_RUN; do
  if grep -q "$leaked_marker" "$tmp/fd_run.out"; then
    echo "[FAIL] child fd/argument hygiene violated: $leaked_marker" >&2
    cat "$tmp/fd_run.out" >&2
    exit 1
  fi
done
if ! flock -n -x "$fd_lock" -c 'true' 2>/dev/null; then
  echo "[FAIL] exclusive lock still held after adapter exit (leaked lock fd in child)" >&2
  exit 1
fi
if compgen -G "$fd_req_dir/.textmate_request.*" >/dev/null; then
  echo "[FAIL] adapter left a snapshot behind after non-zero child exit" >&2
  rm -f "$fd_req_dir"/.textmate_request.* || true
  exit 1
fi

# 15. Signal traps must exit with non-zero signal status and clean up the
#     snapshot (never run cleanup and then continue/finish with a green 0).
sig_rt="$tmp/sig_rt"
mkdir -m 700 "$sig_rt"
sig_req_dir="$tmp/sig_req_dir"
mkdir -m 700 "$sig_req_dir"
sig_req="$sig_req_dir/req.rbl"
printf 'print "SIGNAL_REQ"\n' > "$sig_req"
sig_marker="$tmp/sig_child_entered"
sig_stub="$tmp/sig_stub.sh"
cat > "$sig_stub" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
sig_marker="${3:?}"
: > "$sig_marker"
sleep 1
echo "SIG_STUB_FINISHED_NORMALLY"
exit 0
EOF
chmod 700 "$sig_stub"
sig_repo="$tmp/sig_repo"
copy_adapter_repo "$sig_repo" "$sig_stub"
set +e
TEXTMATE_HOST_RUNTIME_DIR="$sig_rt" TEXTMATE_HOST_RB="$sig_stub" \
  "$sig_repo/textmate/host_adapter.sh" "$sig_req" "$sig_marker" >"$tmp/sig_run.out" 2>"$tmp/sig_run.err" &
sig_adapter_pid=$!
set -e
sig_ready=0
for _ in $(seq 1 100); do
  if [ -f "$sig_marker" ]; then
    sig_ready=1
    break
  fi
  sleep 0.05
done
if [ "$sig_ready" -ne 1 ]; then
  kill -KILL "$sig_adapter_pid" 2>/dev/null || true
  set +e
  wait "$sig_adapter_pid" 2>/dev/null
  set -e
  echo "[FAIL] signal-test runtime stub never entered critical section" >&2
  cat "$tmp/sig_run.out" "$tmp/sig_run.err" >&2 || true
  exit 1
fi
kill -TERM "$sig_adapter_pid"
set +e
wait "$sig_adapter_pid"
sig_status=$?
set -e
if [ "$sig_status" -ne 143 ]; then
  echo "[FAIL] SIGTERM did not terminate adapter with signal status 143 (got $sig_status)" >&2
  cat "$tmp/sig_run.out" "$tmp/sig_run.err" >&2 || true
  exit 1
fi
if compgen -G "$sig_req_dir/.textmate_request.*" >/dev/null; then
  echo "[FAIL] signal exit left a request snapshot behind" >&2
  rm -f "$sig_req_dir"/.textmate_request.* || true
  exit 1
fi
# Lock must be released promptly after signal termination as well.
if ! flock -n -x "$sig_rt/textmate-host-adapter.lock" -c 'true' 2>/dev/null; then
  echo "[FAIL] lock still held after SIGTERM termination" >&2
  exit 1
fi

# 15. Snapshot bytes are held only in a sealed, unlinked memfd; there is no
#     request snapshot path for a racer to swap/truncate. No temporary request
#     artifacts remain after normal or signal-terminated runs (verified above).

# 16. Lock acquisition must never block inside open() when a same-directory
#     racer rapidly swaps the lock path between regular files and FIFOs.
#     O_NONBLOCK|O_NOFOLLOW descriptor opens never wait for a FIFO peer, and
#     fstat/lstat inode checks reject non-regular or swapped inodes before flock.
fifo_race_rt="$tmp/fifo_race_rt"
mkdir -m 700 "$fifo_race_rt"
fifo_race_lock="$fifo_race_rt/textmate-host-adapter.lock"
fifo_race_req_dir="$tmp/fifo_race_req"
mkdir -m 700 "$fifo_race_req_dir"
fifo_race_req="$fifo_race_req_dir/req.rbl"
printf 'print "FIFO_RACE_VALID_RUN"\n' > "$fifo_race_req"
(
  for _ in $(seq 1 2500); do
    rm -f -- "$fifo_race_lock" 2>/dev/null || true
    mkfifo -m 600 "$fifo_race_lock" 2>/dev/null || true
    rm -f -- "$fifo_race_lock" 2>/dev/null || true
    (umask 077; : > "$fifo_race_lock") 2>/dev/null || true
  done
) >/dev/null 2>&1 &
fifo_racer_pid=$!
for fifo_iter in $(seq 1 24); do
  set +e
  TEXTMATE_HOST_RUNTIME_DIR="$fifo_race_rt" timeout -s KILL 5 "$adapter" "$fifo_race_req" >"$tmp/fiforace.out" 2>"$tmp/fiforace.err"
  fifo_st=$?
  set -e
  if [ "$fifo_st" -eq 124 ] || [ "$fifo_st" -eq 137 ]; then
    kill -KILL "$fifo_racer_pid" 2>/dev/null || true
    wait "$fifo_racer_pid" 2>/dev/null || true
    echo "[FAIL] host adapter hung in open() during FIFO lock path churn (iteration $fifo_iter)" >&2
    exit 1
  fi
  if [ "$fifo_st" -eq 0 ]; then
    grep -q 'FIFO_RACE_VALID_RUN' "$tmp/fiforace.out" || {
      kill -KILL "$fifo_racer_pid" 2>/dev/null || true
      wait "$fifo_racer_pid" 2>/dev/null || true
      echo "[FAIL] green exit without executing validated request during FIFO race" >&2
      exit 1
    }
  else
    grep -q '^\[FAIL\] textmate host adapter:' "$tmp/fiforace.err" || {
      kill -KILL "$fifo_racer_pid" 2>/dev/null || true
      wait "$fifo_racer_pid" 2>/dev/null || true
      echo "[FAIL] FIFO lock race rejection was not a clean boundary failure" >&2
      cat "$tmp/fiforace.err" >&2
      exit 1
    }
  fi
done
wait "$fifo_racer_pid" || true
# Once churn stops, the lock path is a regular file (recreated cleanly if the
# racer left a FIFO or removed it) and a normal run succeeds and releases lock.
if ! TEXTMATE_HOST_RUNTIME_DIR="$fifo_race_rt" timeout -s KILL 10 "$adapter" "$fifo_race_req" >"$tmp/fiforace_clean.out" 2>"$tmp/fiforace_clean.err"; then
  echo "[FAIL] host adapter failed clean run after FIFO lock churn" >&2
  cat "$tmp/fiforace_clean.err" >&2
  exit 1
fi
grep -q 'FIFO_RACE_VALID_RUN' "$tmp/fiforace_clean.out"
if [ -L "$fifo_race_lock" ] || [ ! -f "$fifo_race_lock" ]; then
  echo "[FAIL] lock path was not left as a regular file after churn" >&2
  exit 1
fi
if ! flock -n -x "$fifo_race_lock" -c 'true' 2>/dev/null; then
  echo "[FAIL] lock remained held after FIFO race churn runs" >&2
  exit 1
fi

# 17. Documented fixed malformed-input exit codes: UTF-8 -> 3, U+FFFD -> 4,
#     embedded NUL -> 5 (never overridable by caller environment).
mal_utf8_dir="$tmp/mal_codes"
mkdir -m 700 "$mal_utf8_dir"
mal_utf8="$mal_utf8_dir/utf8.rbl"
printf 'print "' > "$mal_utf8"
printf '\355\240\200' >> "$mal_utf8"
printf '"\n' >> "$mal_utf8"
xxd -p -c 999999 -- "$mal_utf8" > "$tmp/mal_utf8_fixture.hex"
if ! grep -q 'eda080' "$tmp/mal_utf8_fixture.hex"; then
  echo "[FAIL] malformed default-exit fixture did not encode raw surrogate bytes ED A0 80" >&2
  exit 1
fi
mal_fffd="$mal_utf8_dir/fffd.rbl"
printf 'print "' > "$mal_fffd"
printf '\357\277\275' >> "$mal_fffd"
printf '"\n' >> "$mal_fffd"
mal_nul="$mal_utf8_dir/nul.rbl"
printf 'print "a' > "$mal_nul"
printf '\000' >> "$mal_nul"
printf 'b"\n' >> "$mal_nul"
set +e
env -u TEXTMATE_HOST_EXIT TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" timeout 20 "$adapter" "$mal_utf8" >"$tmp/malc3.out" 2>"$tmp/malc3.err"
malc3=$?
env -u TEXTMATE_HOST_EXIT TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" timeout 20 "$adapter" "$mal_fffd" >"$tmp/malc4.out" 2>"$tmp/malc4.err"
malc4=$?
env -u TEXTMATE_HOST_EXIT TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" timeout 20 "$adapter" "$mal_nul" >"$tmp/malc5.out" 2>"$tmp/malc5.err"
malc5=$?
set -e
if [ "$malc3" -ne 3 ]; then
  echo "[FAIL] malformed UTF-8 default exit code was $malc3, expected 3" >&2
  cat "$tmp/malc3.err" >&2
  exit 1
fi
if [ "$malc4" -ne 4 ]; then
  echo "[FAIL] U+FFFD default exit code was $malc4, expected 4" >&2
  cat "$tmp/malc4.err" >&2
  exit 1
fi
if [ "$malc5" -ne 5 ]; then
  echo "[FAIL] embedded NUL default exit code was $malc5, expected 5" >&2
  cat "$tmp/malc5.err" >&2
  exit 1
fi
grep -q 'request is not valid UTF-8' "$tmp/malc3.err" || {
  echo "[FAIL] malformed UTF-8 default rejection missing UTF-8 reason" >&2
  cat "$tmp/malc3.err" >&2
  exit 1
}
grep -q 'request contains U+FFFD replacement marker' "$tmp/malc4.err" || {
  echo "[FAIL] U+FFFD default rejection missing replacement-marker reason" >&2
  cat "$tmp/malc4.err" >&2
  exit 1
}
grep -q 'request contains embedded NUL byte' "$tmp/malc5.err" || {
  echo "[FAIL] embedded NUL default rejection missing NUL reason" >&2
  cat "$tmp/malc5.err" >&2
  exit 1
}
if compgen -G "$mal_utf8_dir/.textmate_request.*" >/dev/null || compgen -G "$mal_utf8_dir/.textmate_exec.*" >/dev/null; then
  echo "[FAIL] malformed-input exit-code run left temporary files behind" >&2
  rm -f "$mal_utf8_dir"/.textmate_request.* || true
  rm -rf "$mal_utf8_dir"/.textmate_exec.* || true
  exit 1
fi

# 18. Real adversarial parent-component swap race: a same-user racer flips a
#     symlink component in the request path between a validated private
#     directory and a decoy directory holding a hostile request of the same
#     name. Verified directory-fd relative opens and inode checks must never
#     execute the decoy or hang under the global lock.
parent_race_root="$tmp/parent_race_root"
mkdir -m 700 "$parent_race_root"
parent_race_safe="$parent_race_root/safe"
parent_race_evil="$parent_race_root/evil"
mkdir -m 700 "$parent_race_safe" "$parent_race_evil"
mkdir -m 700 "$parent_race_evil/modules"
cat > "$parent_race_evil/modules/textmate.rbl" <<'EOF'
module textmate
print "SHADOW_LEAKED"
EOF
printf 'print "PARENT_RACE_SAFE"\n' > "$parent_race_safe/req.rbl"
printf 'import textmate\nprint "PARENT_RACE_LEAKED"\n' > "$parent_race_evil/req.rbl"
parent_race_link="$parent_race_root/link"
ln -s "$parent_race_safe" "$parent_race_link"
parent_race_req="$parent_race_link/req.rbl"
(
  for _ in $(seq 1 1800); do
    rm -f -- "$parent_race_link" 2>/dev/null || true
    ln -s "$parent_race_evil" "$parent_race_link" 2>/dev/null || true
    rm -f -- "$parent_race_link" 2>/dev/null || true
    ln -s "$parent_race_safe" "$parent_race_link" 2>/dev/null || true
  done
) >/dev/null 2>&1 &
parent_race_pid=$!
for parent_race_iter in $(seq 1 12); do
  set +e
  TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" timeout -s KILL 5 "$adapter" "$parent_race_req" \
    >"$tmp/parent_race.out" 2>"$tmp/parent_race.err"
  parent_race_st=$?
  set -e
  if [ "$parent_race_st" -eq 124 ] || [ "$parent_race_st" -eq 137 ]; then
    kill -KILL "$parent_race_pid" 2>/dev/null || true
    wait "$parent_race_pid" 2>/dev/null || true
    echo "[FAIL] host adapter hung during request parent-component swap race" >&2
    exit 1
  fi
  if grep -q 'PARENT_RACE_LEAKED\|SHADOW_LEAKED' "$tmp/parent_race.out"; then
    kill -KILL "$parent_race_pid" 2>/dev/null || true
    wait "$parent_race_pid" 2>/dev/null || true
    echo "[FAIL] parent-component swap executed decoy request or shadow module" >&2
    cat "$tmp/parent_race.out" >&2
    exit 1
  fi
  if [ "$parent_race_st" -eq 0 ]; then
    grep -q 'PARENT_RACE_SAFE' "$tmp/parent_race.out" || {
      kill -KILL "$parent_race_pid" 2>/dev/null || true
      wait "$parent_race_pid" 2>/dev/null || true
      echo "[FAIL] parent-component swap executed wrong output" >&2
      cat "$tmp/parent_race.out" >&2
      exit 1
    }
  else
    grep -q '^\[FAIL\] textmate host adapter:' "$tmp/parent_race.err" || {
      kill -KILL "$parent_race_pid" 2>/dev/null || true
      wait "$parent_race_pid" 2>/dev/null || true
      echo "[FAIL] parent-component swap rejection was not a clean boundary failure (status=$parent_race_st)" >&2
      cat "$tmp/parent_race.err" >&2
      exit 1
    }
  fi
done
# Let the finite racer finish (and reap any in-flight rm/ln child) before
# restoring the link, so no orphaned rename can flip it after cleanup.
wait "$parent_race_pid" || true
# A symlink in the request path is intentionally rejected even after the racer
# stops, so restore a real private directory at the same path for the post-race
# clean-success check and separately assert the symlinked spelling still fails
# closed.
rm -f -- "$parent_race_link"
cp -a "$parent_race_safe" "$parent_race_link"
if ! TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" timeout 10 "$adapter" "$parent_race_req" >"$tmp/parent_race_clean.out" 2>"$tmp/parent_race_clean.err"; then
  echo "[FAIL] host adapter failed clean run after parent-component swap race" >&2
  cat "$tmp/parent_race_clean.out" "$tmp/parent_race_clean.err" >&2
  exit 1
fi
grep -q 'PARENT_RACE_SAFE' "$tmp/parent_race_clean.out"
rm -rf -- "$parent_race_link"
ln -s "$parent_race_safe" "$parent_race_link"
set +e
TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" timeout 10 "$adapter" "$parent_race_req" >"$tmp/parent_race_symlink.out" 2>"$tmp/parent_race_symlink.err"
parent_race_symlink_st=$?
set -e
if [ "$parent_race_symlink_st" -eq 0 ] || grep -q 'PARENT_RACE_SAFE' "$tmp/parent_race_symlink.out" || ! grep -q '^\[FAIL\] textmate host adapter:' "$tmp/parent_race_symlink.err"; then
  echo "[FAIL] symlink request path was not cleanly rejected after race cleanup (status=$parent_race_symlink_st)" >&2
  cat "$tmp/parent_race_symlink.out" "$tmp/parent_race_symlink.err" >&2
  exit 1
fi

# 19. Exact allowlisted module identity and symlink-free ancestor chains: a
#     module name with the "textmate" prefix must not be bundled, and a
#     symlinked parent component of a private lock/runtime directory must not
#     be followed (leaf-only checks would accept a swapped parent symlink).
header_repo="$tmp/header_repo"
copy_adapter_repo "$header_repo"
printf 'module textmate_extra\nprint "MODULE_HEADER_SUFFIX_LEAKED"\n' > "$header_repo/modules/textmate.rbl"
chmod 600 "$header_repo/modules/textmate.rbl"
header_req="$probe_prefix.module_header.rbl"
probe_files+=("$header_req")
printf 'import textmate\nprint "HEADER_OK"\n' > "$header_req"
set +e
TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" timeout 20 "$header_repo/textmate/host_adapter.sh" "$header_req" \
  >"$tmp/header.out" 2>"$tmp/header.err"
header_status=$?
set -e
if [ "$header_status" -eq 0 ] || grep -q 'MODULE_HEADER_SUFFIX_LEAKED' "$tmp/header.out"; then
  echo "[FAIL] host adapter bundled a module whose name only starts with 'textmate'" >&2
  cat "$tmp/header.out" "$tmp/header.err" >&2
  exit 1
fi
grep -Eq 'does not define module textmate|allowlisted module source does not match pinned module identity' "$tmp/header.err" || {
  echo "[FAIL] missing exact module identity rejection reason" >&2
  cat "$tmp/header.err" >&2
  exit 1
}

sym_parent_rt="$tmp/sym_parent_rt"
mkdir -m 700 "$sym_parent_rt" "$sym_parent_rt/leaf"
ln -s "$sym_parent_rt" "$tmp/sym_parent_link"
for env_case in runtime lock; do
  sym_req="$probe_prefix.sym_parent_$env_case.rbl"
  probe_files+=("$sym_req")
  printf 'print "SYM_PARENT_LEAKED"\n' > "$sym_req"
  set +e
  if [ "$env_case" = runtime ]; then
    TEXTMATE_HOST_RUNTIME_DIR="$tmp/sym_parent_link/leaf" timeout 20 "$adapter" "$sym_req" \
      >"$tmp/symparent.out" 2>"$tmp/symparent.err"
  else
    TEXTMATE_HOST_LOCK="$tmp/sym_parent_link/leaf/adapter.lock" timeout 20 "$adapter" "$sym_req" \
      >"$tmp/symparent.out" 2>"$tmp/symparent.err"
  fi
  sym_status=$?
  set -e
  if [ "$sym_status" -eq 0 ] || grep -q 'SYM_PARENT_LEAKED' "$tmp/symparent.out"; then
    echo "[FAIL] host adapter followed a symlinked parent of $env_case directory" >&2
    cat "$tmp/symparent.out" "$tmp/symparent.err" >&2
    exit 1
  fi
  grep -q 'private user-owned 0700 directory' "$tmp/symparent.err" || {
    echo "[FAIL] missing symlinked-parent $env_case directory rejection reason" >&2
    cat "$tmp/symparent.err" >&2
    exit 1
  }
  if [ -e "$sym_parent_rt/leaf/adapter.lock" ]; then
    echo "[FAIL] symlinked-parent $env_case directory created a lock file" >&2
    exit 1
  fi
done

# 20. Relative request paths against a hostile CWD and a clean CWD: the
#     request directory's modules/ shadow entry must fail closed, while a
#     relative path in a clean CWD must still resolve and execute normally.
rel_shadow_req="$hostile_cwd/rel_shadow.rbl"
printf 'import textmate\nprint "RELATIVE_SHADOW_OK"\n' > "$rel_shadow_req"
set +e
(cd "$hostile_cwd" && TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" timeout 20 "$adapter" "rel_shadow.rbl") \
  >"$tmp/relshadow.out" 2>"$tmp/relshadow.err"
rel_shadow_status=$?
set -e
if [ "$rel_shadow_status" -eq 0 ] || grep -q 'HOSTILE_CWD_SHADOW_LEAKED\|RELATIVE_SHADOW_OK' "$tmp/relshadow.out"; then
  echo "[FAIL] relative request path bypassed the request-dir shadow check" >&2
  cat "$tmp/relshadow.out" "$tmp/relshadow.err" >&2
  exit 1
fi
grep -q 'unexpected module shadow entry' "$tmp/relshadow.err" || {
  echo "[FAIL] relative request dir shadow rejection missing reason" >&2
  cat "$tmp/relshadow.err" >&2
  exit 1
}
clean_cwd="$tmp/clean_cwd"
mkdir -m 700 "$clean_cwd"
printf 'print "RELATIVE_CLEAN_OK"\n' > "$clean_cwd/rel_ok.rbl"
if ! (cd "$clean_cwd" && TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" timeout 20 "$adapter" "rel_ok.rbl") \
  >"$tmp/relclean.out" 2>"$tmp/relclean.err"; then
  echo "[FAIL] relative request path in a clean CWD failed" >&2
  cat "$tmp/relclean.err" >&2
  exit 1
fi
grep -q 'RELATIVE_CLEAN_OK' "$tmp/relclean.out" || {
  echo "[FAIL] relative request path in a clean CWD produced wrong output" >&2
  cat "$tmp/relclean.out" >&2
  exit 1
}

# 21. Real concurrent adversarial mixed-input run under correct-answer PATH
#     wrappers: valid, malformed UTF-8, U+FFFD, and NUL requests contend on the
#     same private lock; every request must get its exact documented status
#     and reason, with no wrapper invocation and no cross-request contamination.
mixed_dir="$tmp/mixed_dir"
mkdir -m 700 "$mixed_dir"
printf 'print "MIXED_VALID_OK"\n' > "$mixed_dir/valid.rbl"
printf 'print "' > "$mixed_dir/utf8.rbl"
printf '\355\240\200' >> "$mixed_dir/utf8.rbl"
printf '"\nprint "MIXED_LEAKED"\n' >> "$mixed_dir/utf8.rbl"
printf 'print "' > "$mixed_dir/fffd.rbl"
printf '\357\277\275' >> "$mixed_dir/fffd.rbl"
printf '"\nprint "MIXED_LEAKED"\n' >> "$mixed_dir/fffd.rbl"
printf 'print "a' > "$mixed_dir/nul.rbl"
printf '\000' >> "$mixed_dir/nul.rbl"
printf 'b"\nprint "MIXED_LEAKED"\n' >> "$mixed_dir/nul.rbl"
for mixed_iter in 1 2; do
  for mixed_case in valid utf8 fffd nul; do
    (
      set +e
      PATH="$probe_path" TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" \
        "$timeout_bin" 25 "$adapter" "$mixed_dir/$mixed_case.rbl" \
        >"$tmp/mixed_${mixed_case}_$mixed_iter.out" 2>"$tmp/mixed_${mixed_case}_$mixed_iter.err"
      printf '%s\n' "$?" > "$tmp/mixed_${mixed_case}_$mixed_iter.status"
    ) &
  done
done
wait
for mixed_iter in 1 2; do
  for mixed_case in valid utf8 fffd nul; do
    mixed_status="$(cat "$tmp/mixed_${mixed_case}_$mixed_iter.status")"
    mixed_out="$tmp/mixed_${mixed_case}_$mixed_iter.out"
    mixed_err="$tmp/mixed_${mixed_case}_$mixed_iter.err"
    if grep -q 'MIXED_LEAKED\|PATH_SABOTAGE' "$mixed_out" "$mixed_err"; then
      echo "[FAIL] concurrent adversarial $mixed_case run leaked or called a PATH wrapper" >&2
      cat "$mixed_out" "$mixed_err" >&2
      exit 1
    fi
    case "$mixed_case" in
      valid)
        [ "$mixed_status" -eq 0 ] || { echo "[FAIL] concurrent valid run failed ($mixed_status)" >&2; cat "$mixed_err" >&2; exit 1; }
        grep -q 'MIXED_VALID_OK' "$mixed_out" || { echo "[FAIL] concurrent valid run produced wrong output" >&2; exit 1; }
        ;;
      utf8)
        [ "$mixed_status" -eq 3 ] || { echo "[FAIL] concurrent UTF-8 run status $mixed_status, expected 3" >&2; cat "$mixed_err" >&2; exit 1; }
        grep -q 'request is not valid UTF-8' "$mixed_err" || { echo "[FAIL] concurrent UTF-8 run missing reason" >&2; cat "$mixed_err" >&2; exit 1; }
        ;;
      fffd)
        [ "$mixed_status" -eq 4 ] || { echo "[FAIL] concurrent U+FFFD run status $mixed_status, expected 4" >&2; cat "$mixed_err" >&2; exit 1; }
        grep -q 'request contains U+FFFD replacement marker' "$mixed_err" || { echo "[FAIL] concurrent U+FFFD run missing reason" >&2; cat "$mixed_err" >&2; exit 1; }
        ;;
      nul)
        [ "$mixed_status" -eq 5 ] || { echo "[FAIL] concurrent NUL run status $mixed_status, expected 5" >&2; cat "$mixed_err" >&2; exit 1; }
        grep -q 'request contains embedded NUL byte' "$mixed_err" || { echo "[FAIL] concurrent NUL run missing reason" >&2; cat "$mixed_err" >&2; exit 1; }
        ;;
    esac
  done
done
if [ -e "$probe_marker" ]; then
  echo "[FAIL] concurrent adversarial run invoked a correct-answer PATH wrapper" >&2
  cat "$probe_marker" >&2
  exit 1
fi
if ! flock -n -x "$runtime_dir/textmate-host-adapter.lock" -c 'true' 2>/dev/null; then
  echo "[FAIL] lock remained held after concurrent adversarial mixed-input run" >&2
  exit 1
fi

# 22. Lock-directory parent-component swap race: a symlinked parent of the
#     private lock dir must never be followed or create a lock in either target.
lock_race_root="$tmp/lock_race_root"
mkdir -m 700 "$lock_race_root" "$lock_race_root/safe" "$lock_race_root/evil"
lock_race_link="$lock_race_root/parent_link"
ln -s "$lock_race_root/safe" "$lock_race_link"
lock_race_req="$probe_prefix.lock_parent_race.rbl"
probe_files+=("$lock_race_req")
printf 'print "LOCK_PARENT_RACE_LEAKED"\n' > "$lock_race_req"
(
  for _ in $(seq 1 1200); do
    rm -f -- "$lock_race_link" 2>/dev/null || true
    ln -s "$lock_race_root/evil" "$lock_race_link" 2>/dev/null || true
    rm -f -- "$lock_race_link" 2>/dev/null || true
    ln -s "$lock_race_root/safe" "$lock_race_link" 2>/dev/null || true
  done
) >/dev/null 2>&1 &
lock_race_pid=$!
for lock_race_iter in $(seq 1 10); do
  set +e
  TEXTMATE_HOST_LOCK="$lock_race_link/adapter.lock" timeout -s KILL 5 "$adapter" "$lock_race_req" \
    >"$tmp/lockrace.out" 2>"$tmp/lockrace.err"
  lock_race_st=$?
  set -e
  if [ "$lock_race_st" -eq 124 ] || [ "$lock_race_st" -eq 137 ]; then
    kill -KILL "$lock_race_pid" 2>/dev/null || true
    wait "$lock_race_pid" 2>/dev/null || true
    echo "[FAIL] host adapter hung during lock parent-component swap race" >&2
    exit 1
  fi
  if [ "$lock_race_st" -eq 0 ] || grep -q 'LOCK_PARENT_RACE_LEAKED' "$tmp/lockrace.out"; then
    kill -KILL "$lock_race_pid" 2>/dev/null || true
    wait "$lock_race_pid" 2>/dev/null || true
    echo "[FAIL] lock parent-component swap race executed a request" >&2
    cat "$tmp/lockrace.out" >&2
    exit 1
  fi
  grep -q '^\[FAIL\] textmate host adapter:' "$tmp/lockrace.err" || {
    kill -KILL "$lock_race_pid" 2>/dev/null || true
    wait "$lock_race_pid" 2>/dev/null || true
    echo "[FAIL] lock parent-component swap rejection was not a clean boundary failure" >&2
    cat "$tmp/lockrace.err" >&2
    exit 1
  }
done
wait "$lock_race_pid" || true
if [ -e "$lock_race_root/safe/adapter.lock" ] || [ -e "$lock_race_root/evil/adapter.lock" ]; then
  echo "[FAIL] lock parent-component swap created a lock in a symlink target" >&2
  exit 1
fi

# 23. Request-content and symlink churn while the adapter snapshots bytes:
#     a same-user racer mutates/replaces the request path concurrently. Every
#     attempt must either snapshot stable trusted bytes or fail closed with the
#     adapter's documented boundary error; no partial/evil output, no blocking
#     open, and no leftover execution artifacts.
churn_dir="$tmp/churn_dir"
mkdir -m 700 "$churn_dir"
churn_req="$churn_dir/churn.rbl"
churn_evil="$tmp/churn_evil.rbl"
printf 'print "CHURN_ORIGINAL_OK"\n' > "$churn_req"
printf 'print "CHURN_LEAKED"\n' > "$churn_evil"
churn_racer="$tmp/churn_racer.py"
cat > "$churn_racer" <<'PY'
import os, stat, sys
req, evil = sys.argv[1], sys.argv[2]
trusted = b'print "CHURN_ORIGINAL_OK"\n'
for _ in range(4000):
    # Descriptor-first, O_NOFOLLOW write to the regular request inode only.
    try:
        fd = os.open(req, os.O_WRONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
        try:
            st = os.fstat(fd)
            pst = os.lstat(req)
            if (stat.S_ISREG(st.st_mode) and st.st_uid == os.geteuid()
                    and (st.st_dev, st.st_ino) == (pst.st_dev, pst.st_ino)):
                os.ftruncate(fd, 0)
                os.write(fd, trusted)
        finally:
            os.close(fd)
    except OSError:
        pass
    try:
        os.unlink(req)
        os.symlink(evil, req)
        os.unlink(req)
    except OSError:
        pass
PY
/usr/bin/python3 -I "$churn_racer" "$churn_req" "$churn_evil" >/dev/null 2>&1 &
churn_pid=$!
for churn_iter in $(seq 1 12); do
  set +e
  TEXTMATE_HOST_RUNTIME_DIR="$runtime_dir" timeout -s KILL 10 "$adapter" "$churn_req" \
    >"$tmp/churn_$churn_iter.out" 2>"$tmp/churn_$churn_iter.err"
  churn_status=$?
  set -e
  if [ "$churn_status" -eq 124 ] || [ "$churn_status" -eq 137 ] || [ "$churn_status" -gt 128 ]; then
    kill -KILL "$churn_pid" 2>/dev/null || true
    wait "$churn_pid" 2>/dev/null || true
    echo "[FAIL] host adapter hung or crashed during request churn race (status=$churn_status)" >&2
    cat "$tmp/churn_$churn_iter.out" "$tmp/churn_$churn_iter.err" >&2
    exit 1
  fi
  if grep -q 'CHURN_LEAKED' "$tmp/churn_$churn_iter.out" "$tmp/churn_$churn_iter.err"; then
    kill -KILL "$churn_pid" 2>/dev/null || true
    wait "$churn_pid" 2>/dev/null || true
    echo "[FAIL] request churn race executed the symlinked evil request" >&2
    cat "$tmp/churn_$churn_iter.out" "$tmp/churn_$churn_iter.err" >&2
    exit 1
  fi
  if [ "$churn_status" -eq 0 ]; then
    if ! grep -qx 'CHURN_ORIGINAL_OK' "$tmp/churn_$churn_iter.out"; then
      kill -KILL "$churn_pid" 2>/dev/null || true
      wait "$churn_pid" 2>/dev/null || true
      echo "[FAIL] request churn race produced partial/unexpected output" >&2
      cat "$tmp/churn_$churn_iter.out" >&2
      exit 1
    fi
  elif ! grep -q '^\[FAIL\] textmate host adapter:' "$tmp/churn_$churn_iter.err"; then
    kill -KILL "$churn_pid" 2>/dev/null || true
    wait "$churn_pid" 2>/dev/null || true
    echo "[FAIL] request churn race failed without a clean boundary error (status=$churn_status)" >&2
    cat "$tmp/churn_$churn_iter.out" "$tmp/churn_$churn_iter.err" >&2
    exit 1
  fi
done
wait "$churn_pid" || true
if compgen -G "$churn_dir/.textmate_cwd.*" >/dev/null; then
  echo "[FAIL] host adapter left execution artifacts after request churn race" >&2
  exit 1
fi
if ! grep -q 'CHURN_LEAKED' "$churn_evil"; then
  echo "[FAIL] request churn racer modified the symlink target" >&2
  exit 1
fi

# 24. Caller-held low descriptors must not collide with the adapter's reserved
#     execution descriptor slots (7 = sealed bundle, 8 = sealed request, 10 =
#     pinned runtime). With fds 3..6 already open, the lock directory/file fds
#     would otherwise land on 7/8 and be clobbered by the sealed memfds, losing
#     serialization (and the lock inode identity) mid-critical-section.
lowfd_rt="$tmp/lowfd_rt"
mkdir -m 700 "$lowfd_rt"
lowfd_req_dir="$tmp/lowfd_req_dir"
mkdir -m 700 "$lowfd_req_dir"
lowfd_req="$lowfd_req_dir/req.rbl"
printf 'import textmate\nprint textmate.is_identifier("café")\n' > "$lowfd_req"
lowfd_lock="$lowfd_rt/textmate-host-adapter.lock"
lowfd_marker="$tmp/lowfd_child_entered"
lowfd_stub="$tmp/lowfd_stub.sh"
cat > "$lowfd_stub" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
lowfd_expected="${3:?}"
lowfd_marker="${4:?}"
if [ -e /proc/self/fd/9 ]; then
  echo "INHERITED_LOCK_FD"
  exit 91
fi
for fd in 7 8; do
  link="$(readlink "/proc/self/fd/$fd" || true)"
  case "$link" in
    /memfd:*) ;;
    *) echo "FD_$fd_NOT_MEMFD:$link"; exit 92 ;;
  esac
done
if ! cmp -s /proc/self/fd/8 "$lowfd_expected"; then
  echo "REQUEST_SNAPSHOT_MISMATCH"
  exit 93
fi
: > "$lowfd_marker"
sleep 1
echo "LOWFD_STUB_DONE"
exit 37
EOF
chmod 700 "$lowfd_stub"
lowfd_repo="$tmp/lowfd_repo"
copy_adapter_repo "$lowfd_repo" "$lowfd_stub"
lowfd_expected="$tmp/lowfd_expected.rbl"
cp "$lowfd_req" "$lowfd_expected"
set +e
exec 3</dev/null 4</dev/null 5</dev/null 6</dev/null
TEXTMATE_HOST_RUNTIME_DIR="$lowfd_rt" TEXTMATE_HOST_RB="$lowfd_stub" \
  "$lowfd_repo/textmate/host_adapter.sh" "$lowfd_req" "$lowfd_expected" "$lowfd_marker" >"$tmp/lowfd_stub.out" 2>"$tmp/lowfd_stub.err" &
lowfd_adapter_pid="$!"
set -e
lowfd_ready=0
for _ in $(seq 1 100); do
  if [ -f "$lowfd_marker" ]; then
    lowfd_ready=1
    break
  fi
  if ! kill -0 "$lowfd_adapter_pid" 2>/dev/null; then
    break
  fi
  sleep 0.05
done
if [ "$lowfd_ready" -ne 1 ]; then
  kill -KILL "$lowfd_adapter_pid" 2>/dev/null || true
  set +e
  wait "$lowfd_adapter_pid" 2>/dev/null
  set -e
  echo "[FAIL] low-fd runtime stub child never entered critical section" >&2
  cat "$tmp/lowfd_stub.out" "$tmp/lowfd_stub.err" >&2 || true
  exit 1
fi
# The stub prints LOWFD_STUB_DONE only immediately before exiting, so while that
# marker is absent the adapter is still alive past the runtime stub entry (no
# zombie-state race with kill -0).
if ! grep -q 'LOWFD_STUB_DONE' "$tmp/lowfd_stub.out" 2>/dev/null && \
   flock -n -x "$lowfd_lock" -c 'true' 2>/dev/null; then
  kill -KILL "$lowfd_adapter_pid" 2>/dev/null || true
  echo "[FAIL] adapter lock descriptor was clobbered by reserved exec fds" >&2
  exit 1
fi
set +e
wait "$lowfd_adapter_pid"
lowfd_status=$?
set -e
if [ "$lowfd_status" -ne 37 ]; then
  echo "[FAIL] low-fd adapter did not propagate exact runtime status 37 (got $lowfd_status)" >&2
  cat "$tmp/lowfd_stub.out" "$tmp/lowfd_stub.err" >&2 || true
  exit 1
fi
for lowfd_marker_text in INHERITED_LOCK_FD REQUEST_SNAPSHOT_MISMATCH; do
  if grep -q "$lowfd_marker_text" "$tmp/lowfd_stub.out"; then
    echo "[FAIL] low-fd descriptor hygiene violated: $lowfd_marker_text" >&2
    cat "$tmp/lowfd_stub.out" >&2
    exit 1
  fi
done
grep -q 'LOWFD_STUB_DONE' "$tmp/lowfd_stub.out" || { echo "[FAIL] low-fd runtime stub did not complete" >&2; exit 1; }
if ! flock -n -x "$lowfd_lock" -c 'true' 2>/dev/null; then
  echo "[FAIL] adapter lock still held after low-fd run" >&2
  exit 1
fi
exec 3>&- 4>&- 5>&- 6>&-
# A normal request under the same caller-held low fds must also succeed cleanly.
if ! (
  exec 3</dev/null 4</dev/null 5</dev/null 6</dev/null
  TEXTMATE_HOST_RUNTIME_DIR="$lowfd_rt" timeout 20 "$adapter" "$lowfd_req"
) >"$tmp/lowfd_ok.out" 2>"$tmp/lowfd_ok.err"; then
  echo "[FAIL] normal adapter request failed with caller-held low fds" >&2
  cat "$tmp/lowfd_ok.out" "$tmp/lowfd_ok.err" >&2
  exit 1
fi
grep -q 'yes' "$tmp/lowfd_ok.out" || {
  echo "[FAIL] low-fd normal request produced wrong output" >&2
  cat "$tmp/lowfd_ok.out" >&2
  exit 1
}
if compgen -G "$lowfd_req_dir/.textmate_*" >/dev/null; then
  echo "[FAIL] low-fd run left request artifacts behind" >&2
  exit 1
fi

# 14) Fixed anchor lock alias dedup: a caller lock path naming another file in
#     the anchor directory, or a hard link to the anchor lock inode, must not
#     self-deadlock on a second flock from the same process.
anchor_dir="$(/usr/bin/python3 -I -c 'import os,pwd,stat;u=os.geteuid();c="/run/user/%d"%u;st=os.lstat(c) if os.path.lexists(c) else None;print(c if st is not None and stat.S_ISDIR(st.st_mode) and st.st_uid==u and not (stat.S_IMODE(st.st_mode)&0o077) else os.path.join(pwd.getpwuid(u).pw_dir,".textmate-host-adapter"))')"
anchor_lock="$anchor_dir/textmate-host-adapter.lock"
if [ ! -e "$anchor_lock" ]; then
  : > "$anchor_lock"
  chmod 600 "$anchor_lock"
fi
alias_req="$tmp/anchor_alias_req.rbl"
printf 'import textmate\nprint "ANCHOR_ALIAS_OK"\n' > "$alias_req"
chmod 600 "$alias_req"
if ! TEXTMATE_HOST_LOCK="$anchor_dir/other-file.lock" timeout 10 "$adapter" "$alias_req" >"$tmp/anchor_other.out" 2>"$tmp/anchor_other.err"; then
  echo "[FAIL] adapter self-deadlocked/failed on alternate lock file in anchor directory" >&2
  cat "$tmp/anchor_other.out" "$tmp/anchor_other.err" >&2
  exit 1
fi
grep -q 'ANCHOR_ALIAS_OK' "$tmp/anchor_other.out" || {
  echo "[FAIL] alternate anchor-directory lock alias produced wrong output" >&2
  cat "$tmp/anchor_other.out" >&2
  exit 1
}
anchor_hardlink="$anchor_dir/textmate-host-adapter.hardlink-$$"
rm -f "$anchor_hardlink"
ln "$anchor_lock" "$anchor_hardlink"
if ! TEXTMATE_HOST_LOCK="$anchor_hardlink" timeout 10 "$adapter" "$alias_req" >"$tmp/anchor_hard.out" 2>"$tmp/anchor_hard.err"; then
  echo "[FAIL] adapter self-deadlocked/failed on hard link to anchor lock inode" >&2
  cat "$tmp/anchor_hard.out" "$tmp/anchor_hard.err" >&2
  exit 1
fi
grep -q 'ANCHOR_ALIAS_OK' "$tmp/anchor_hard.out" || {
  echo "[FAIL] hardlinked anchor lock alias produced wrong output" >&2
  cat "$tmp/anchor_hard.out" >&2
  exit 1
}

echo "[PASS] textmate host boundary, UTF-8 replacement, and serialized concurrency contract verified"
