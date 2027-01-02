#!/usr/bin/env bash
# Operation-count regression gate for the max-size Unicode identifier/scan
# paths. The profiler tick count is deterministic interpreter work, so this
# catches a return to per-character forbidden-table scanning without relying
# on wall-clock timing across machines.
set -euo pipefail
# Pin the test harness's own helper lookup path too so caller PATH wrappers
# (grep/sed/mktemp/timeout/etc.) cannot spoof perf gate verdicts.
export PATH="/usr/bin:/bin"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

# Required gate: no environment-based green skip is permitted. A missing rb
# runtime or an explicit skip request is a gate failure, never a pass.
if [ -n "${TEXTMATE_ALLOW_PERF_SKIP:-}" ]; then
  echo "[FAIL] TEXTMATE_ALLOW_PERF_SKIP is not allowed; perf gate must run" >&2
  exit 1
fi
# Never resolve rb/python3 through PATH: verify pinned absolute binaries.
TRUSTED_RB="/usr/local/bin/rb"
TRUSTED_PYTHON3="/usr/bin/python3"
TRUSTED_TIMEOUT="/usr/bin/timeout"
SHIPPED_PIN="$ROOT/textmate/runtime_pins.sha256"

fail() {
  echo "[FAIL] $*" >&2
  exit 1
}

verify_binary_digest() {
  local bin_path="$1" expected="$2" label="$3" actual
  case "$bin_path" in
    /*) ;;
    *) fail "$label path must be absolute: $bin_path" ;;
  esac
  [ -f "$bin_path" ] || fail "$label file missing: $bin_path"
  case "$label" in
    module) ;;
    *) [ -x "$bin_path" ] || fail "$label binary is not executable: $bin_path" ;;
  esac
  actual="$(/usr/bin/sha256sum -- "$bin_path")" || fail "cannot hash $label: $bin_path"
  actual="${actual%% *}"
  [ "$actual" = "$expected" ] || fail "$label digest mismatch: $bin_path"
}

# shellcheck source=tests/lib/pin_strict.sh
. "$ROOT/tests/lib/pin_strict.sh"
parse_textmate_pin_file "$SHIPPED_PIN" fail
TRUSTED_RB_SHA256="${PIN_MAP[$TRUSTED_RB]:-}"
TRUSTED_PYTHON3_SHA256="${PIN_MAP[$TRUSTED_PYTHON3]:-}"
TRUSTED_TIMEOUT_SHA256="${PIN_MAP[$TRUSTED_TIMEOUT]:-}"
TRUSTED_MODULE_SHA256="${PIN_MAP[modules/textmate.rbl]:-}"
[ ${#TRUSTED_RB_SHA256} -eq 64 ] || fail "deployed runtime identity pin does not pin trusted rb: $TRUSTED_RB"
[ ${#TRUSTED_PYTHON3_SHA256} -eq 64 ] || fail "deployed runtime identity pin does not pin trusted python3: $TRUSTED_PYTHON3"
[ ${#TRUSTED_TIMEOUT_SHA256} -eq 64 ] || fail "deployed runtime identity pin does not pin trusted timeout: $TRUSTED_TIMEOUT"
[ ${#TRUSTED_MODULE_SHA256} -eq 64 ] || fail "deployed runtime identity pin does not pin allowlisted module: modules/textmate.rbl"
verify_binary_digest "$TRUSTED_RB" "$TRUSTED_RB_SHA256" "rb"
verify_binary_digest "$TRUSTED_PYTHON3" "$TRUSTED_PYTHON3_SHA256" "python3"
verify_binary_digest "$TRUSTED_TIMEOUT" "$TRUSTED_TIMEOUT_SHA256" "timeout"
verify_binary_digest "$ROOT/modules/textmate.rbl" "$TRUSTED_MODULE_SHA256" "module"
rb_bin="$TRUSTED_RB"
timeout_bin="$TRUSTED_TIMEOUT"

cd "$ROOT"
umask 077
# All probe/result files live in an unpredictable private directory created by
# mktemp (mode 0700) outside the repository, and the probe files themselves are
# also mktemp-created inside that private directory (no predictable repo-root
# path for a local symlink/path race to clobber or spoof).
tmpdir="$(mktemp -d "${TMPDIR:-/tmp}/textmate-perf.XXXXXX")"
chmod 700 "$tmpdir"
ln -s "$ROOT/modules" "$tmpdir/modules"
probe="$(mktemp "$tmpdir/probe.XXXXXX.rbl")"
probe2="$(mktemp "$tmpdir/token_probe.XXXXXX.rbl")"
out="$(mktemp "$tmpdir/out.XXXXXX")"
err="$(mktemp "$tmpdir/err.XXXXXX")"
out2="$(mktemp "$tmpdir/out2.XXXXXX")"
err2="$(mktemp "$tmpdir/err2.XXXXXX")"
cleanup() {
  rm -f "$probe" "$probe2" "$out" "$err" "$out2" "$err2"
  rm -rf "$tmpdir"
}
trap cleanup EXIT

# Write probe bytes through a descriptor opened with O_NOFOLLOW after verifying
# the fd/path inode identity, instead of a shell path redirection that follows
# symlinks if the path is swapped.
write_probe() {
  local target="$1"
  "$TRUSTED_PYTHON3" -I -c '
import errno, fcntl, os, stat, sys
path = sys.argv[1]
data = sys.stdin.buffer.read()
parent = os.path.dirname(os.path.abspath(path))
parent_st = os.lstat(parent)
if (stat.S_ISLNK(parent_st.st_mode) or not stat.S_ISDIR(parent_st.st_mode)
        or parent_st.st_uid != os.geteuid() or (stat.S_IMODE(parent_st.st_mode) & 0o077)):
    raise SystemExit("unsafe probe parent directory")
fd = os.open(path, os.O_WRONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
try:
    flags = fcntl.fcntl(fd, fcntl.F_GETFL)
    fcntl.fcntl(fd, fcntl.F_SETFL, flags & ~os.O_NONBLOCK)
    st = os.fstat(fd)
    pst = os.lstat(path)
    if (stat.S_ISLNK(pst.st_mode) or not stat.S_ISREG(st.st_mode)
            or st.st_uid != os.geteuid()
            or (st.st_dev, st.st_ino) != (pst.st_dev, pst.st_ino)):
        raise SystemExit("unsafe probe path")
    os.ftruncate(fd, 0)
    view = memoryview(data)
    while view:
        written = os.write(fd, view)
        if written <= 0:
            raise OSError("short write")
        view = view[written:]
    after = os.lstat(path)
    if (stat.S_ISLNK(after.st_mode)
            or (after.st_dev, after.st_ino) != (st.st_dev, st.st_ino)):
        raise SystemExit("probe path changed while writing")
finally:
    os.close(fd)
' "$target"
}

# Negative probe: a symlink planted at a probe path must never be followed or
# truncated, even if its victim is a regular file in the same private directory.
symlink_victim="$(mktemp "$tmpdir/victim.XXXXXX")"
printf 'PERF_PROBE_SYMLINK_VICTIM_UNCHANGED\n' > "$symlink_victim"
symlink_probe="$tmpdir/symlink_probe.XXXXXX.rbl"
ln -s "$symlink_victim" "$symlink_probe"
if printf 'SABOTAGE\n' | write_probe "$symlink_probe" >/dev/null 2>&1; then
  echo "[FAIL] write_probe followed a symlink at the probe path" >&2
  exit 1
fi
if ! grep -q 'PERF_PROBE_SYMLINK_VICTIM_UNCHANGED' "$symlink_victim"; then
  echo "[FAIL] write_probe modified symlink victim" >&2
  exit 1
fi
rm -f "$symlink_probe" "$symlink_victim"

# Negative probe: a FIFO at a probe path must fail immediately under
# O_NONBLOCK instead of blocking on an open with no reader.
if command -v mkfifo >/dev/null 2>&1; then
  fifo_probe="$tmpdir/fifo_probe.XXXXXX.rbl"
  mkfifo -m 600 "$fifo_probe"
  if printf 'SABOTAGE\n' | write_probe "$fifo_probe" >/dev/null 2>&1; then
    echo "[FAIL] write_probe accepted a FIFO at the probe path" >&2
    exit 1
  fi
  rm -f "$fifo_probe"
fi

write_probe "$probe" <<'EOF'
import textmate
set max_len to textmate.max_input_length()
expect max_len to be 4096
set chunk to "变量éΩλЖ漢"
set ident to ""
while (length of ident) + (length of chunk) <= max_len
  set ident to ident + chunk
end
set ident_remainder to max_len - (length of ident)
if ident_remainder > 0 then
  set ident to ident + text.slice(chunk, 0, ident_remainder)
end
expect length of ident to be max_len
expect textmate.is_identifier(ident) to be yes
expect length of textmate.lex_line(ident) to be 1
expect length of textmate.find_interpolation_spans(ident) to be 0
// Hostile max-token renderer/escaping path: hoisted single-pass escaping must
// stay bounded and never fall back to the forbidden table scan.
set one to textmate.encode_token("identifier.redblue", "<script>&" + "\u0001")
set hostile to []
set i to 0
while i < 256
  set hostile to push(hostile, one)
  set i to i + 1
end
set rh to textmate.render_tokens_html(hostile)
set rj to textmate.render_tokens_json(hostile)
expect length of rh > 0 to be yes
expect length of rj > 2 to be yes
expect length of rh <= textmate.max_render_length() to be yes
expect length of rj <= textmate.max_render_length() to be yes
expect contains(rh, "<script>") to be no
expect contains(rh, "identifier.redblue") to be yes
expect contains(rh, "&lt;script&gt;") to be yes
expect textmate.render_tokens_html([["<scope>", "x"]]) to be "error:invalid_scope"
expect textmate.render_tokens_json([["<scope>", "x"]]) to be "error:invalid_scope"
expect contains(rh, "\u0001") to be no
expect contains(rj, "<") to be no
expect contains(rj, "\u0001") to be no
// Near-bound huge-token container: 8 max-length tokens exceed the aggregate
// raw render budget (8 * (max_len + wrapper) > max_render_length). The
// aggregate pre-scan must reject this immediately without validating/escaping
// every huge token scalar.
set huge_tokens to []
set hi to 0
while hi < 8
  set huge_tokens to push(huge_tokens, ["identifier.redblue", ident])
  set hi to hi + 1
end
expect textmate.render_tokens_html(huge_tokens) to be "error:output_too_large"
expect textmate.render_tokens_json(huge_tokens) to be "error:output_too_large"
set special to ""
while length of special < max_len
  set special to special + "<&>\"\\\n\t\u0001"
end
set special to text.slice(special, 0, max_len)
set sj to textmate.json_escape(special)
expect length of sj <= 6 * max_len to be yes
print "PERF_PROBE_OK"
EOF

# Hard resource budgets: each probe runs under the pinned timeout binary with
# both a wall-clock ceiling and an RLIMIT_CPU ceiling; the pinned Python budget
# supervisor records measured child CPU/wall usage across probes and fails
# closed if either individual or aggregate wall/CPU budgets are exceeded.
PROBE1_WALL_BUDGET=15
PROBE1_CPU_BUDGET=15
PROBE2_WALL_BUDGET=20
PROBE2_CPU_BUDGET=20
TOTAL_WALL_BUDGET=35
TOTAL_CPU_BUDGET=35
if [ $((PROBE1_CPU_BUDGET + PROBE2_CPU_BUDGET)) -gt "$TOTAL_CPU_BUDGET" ]; then
  fail "per-probe CPU budgets exceed total CPU budget"
fi
if [ $((PROBE1_WALL_BUDGET + PROBE2_WALL_BUDGET)) -gt "$TOTAL_WALL_BUDGET" ]; then
  fail "per-probe wall budgets exceed total wall budget"
fi
total_start_seconds=$SECONDS
BUDGET_STATE="$tmpdir/perf-budget-state.json"

run_bounded_probe() {
  local wall_budget="$1" cpu_budget="$2" stdout_path="$3" stderr_path="$4"
  shift 4
  "$TRUSTED_PYTHON3" -I - "$BUDGET_STATE" "$wall_budget" "$cpu_budget" \
    "$TOTAL_WALL_BUDGET" "$TOTAL_CPU_BUDGET" "$timeout_bin" \
    "$stdout_path" "$stderr_path" "$@" <<'PY'
import json
import math
import os
import resource
import stat
import subprocess
import sys
import time

state_path = sys.argv[1]
wall_budget = float(sys.argv[2])
cpu_budget = float(sys.argv[3])
total_wall_budget = float(sys.argv[4])
total_cpu_budget = float(sys.argv[5])
timeout_bin = sys.argv[6]
stdout_path = sys.argv[7]
stderr_path = sys.argv[8]
command = sys.argv[9:]
for budget in (wall_budget, cpu_budget, total_wall_budget, total_cpu_budget):
    if not math.isfinite(budget) or budget <= 0:
        raise SystemExit("invalid performance budget")

def load_state():
    if not os.path.lexists(state_path):
        return 0.0, 0.0
    fd = os.open(state_path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_uid != os.geteuid():
            raise SystemExit("unsafe budget state file")
        raw = os.read(fd, 4096)
    finally:
        os.close(fd)
    if len(raw) >= 4096:
        raise SystemExit("oversized budget state file")
    data = json.loads(raw.decode("utf-8", "strict"))
    wall = float(data["wall"])
    cpu = float(data["cpu"])
    if not (math.isfinite(wall) and math.isfinite(cpu) and wall >= 0 and cpu >= 0):
        raise SystemExit("invalid budget state values")
    return wall, cpu

def save_state(wall, cpu):
    payload = json.dumps({"wall": wall, "cpu": cpu}, sort_keys=True).encode("ascii")
    tmp_path = state_path + ".tmp." + str(os.getpid())
    fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    try:
        view = memoryview(payload)
        while view:
            written = os.write(fd, view)
            if written <= 0:
                raise OSError("short write")
            view = view[written:]
        os.fsync(fd)
    finally:
        os.close(fd)
    os.replace(tmp_path, state_path)

def open_output(path):
    fd = os.open(path, os.O_WRONLY | os.O_TRUNC | os.O_NOFOLLOW | os.O_CLOEXEC)
    st = os.fstat(fd)
    if not stat.S_ISREG(st.st_mode) or st.st_uid != os.geteuid():
        os.close(fd)
        raise SystemExit("unsafe probe output path")
    return fd

prior_wall, prior_cpu = load_state()
out_fd = open_output(stdout_path)
err_fd = open_output(stderr_path)
wrapped = [
    timeout_bin,
    "--foreground",
    "--signal=TERM",
    "--kill-after=2",
    str(int(wall_budget)),
    "/bin/bash",
    "-c",
    'ulimit -t "$1"; shift; exec "$@"',
    "_",
    str(int(cpu_budget)),
    *command,
]
rusage_before = resource.getrusage(resource.RUSAGE_CHILDREN)
wall_start = time.monotonic()
try:
    proc = subprocess.Popen(
        wrapped,
        stdin=subprocess.DEVNULL,
        stdout=out_fd,
        stderr=err_fd,
        close_fds=True,
    )
finally:
    os.close(out_fd)
    os.close(err_fd)
try:
    status = proc.wait()
except BaseException:
    proc.kill()
    proc.wait()
    raise
wall_elapsed = time.monotonic() - wall_start
rusage_after = resource.getrusage(resource.RUSAGE_CHILDREN)
cpu_elapsed = (
    (rusage_after.ru_utime - rusage_before.ru_utime)
    + (rusage_after.ru_stime - rusage_before.ru_stime)
)
if not (math.isfinite(wall_elapsed) and math.isfinite(cpu_elapsed)):
    print("[FAIL] non-finite probe resource measurement", file=sys.stderr)
    raise SystemExit(124)
if status != 0:
    raise SystemExit(124 if status < 0 else status)
new_wall = prior_wall + wall_elapsed
new_cpu = prior_cpu + cpu_elapsed
if wall_elapsed > wall_budget or new_wall > total_wall_budget:
    print(
        "[FAIL] probe wall-clock budget exceeded (elapsed=%.3fs, limit=%.3fs, total=%.3fs, total_limit=%.3fs)"
        % (wall_elapsed, wall_budget, new_wall, total_wall_budget),
        file=sys.stderr,
    )
    raise SystemExit(124)
if cpu_elapsed > cpu_budget or new_cpu > total_cpu_budget:
    print(
        "[FAIL] probe CPU budget exceeded (cpu=%.3fs, limit=%.3fs, total_cpu=%.3fs, total_limit=%.3fs)"
        % (cpu_elapsed, cpu_budget, new_cpu, total_cpu_budget),
        file=sys.stderr,
    )
    raise SystemExit(124)
save_state(new_wall, new_cpu)
PY
}

if ! run_bounded_probe "$PROBE1_WALL_BUDGET" "$PROBE1_CPU_BUDGET" "$out" "$err" \
    "$rb_bin" profile "$probe"; then
  echo "[FAIL] max-size Unicode probe failed, timed out, or exceeded CPU budget" >&2
  cat "$out" >&2
  cat "$err" >&2
  exit 1
fi

if ! grep -q "PERF_PROBE_OK" "$out"; then
  echo "[FAIL] max-size Unicode probe did not complete" >&2
  cat "$out" >&2
  exit 1
fi

if ! grep -q '^textmate_is_identifier ' "$err" ||
   ! grep -q '^textmate_lex_line ' "$err" ||
   ! grep -q '^textmate_find_interpolation_spans ' "$err"; then
  echo "[FAIL] profile output missing max-size probe operations" >&2
  cat "$err" >&2
  exit 1
fi

# The old O(n x table) forbidden-table scan exploded interpreter work far
# beyond this budget. Current bounded binary-search/cache paths complete the
# max-size probe within the tightened max-input budget.
TICK_BUDGET_1=1000000
ticks="$(sed -n 's/^Profile: [0-9][0-9]* function(s), [0-9][0-9]* call(s), \([0-9][0-9]*\) tick(s)$/\1/p' "$err" | head -1)"
if [ -z "$ticks" ] || [ "$ticks" -gt "$TICK_BUDGET_1" ]; then
  echo "[FAIL] max-size Unicode operation budget exceeded (ticks=${ticks:-unknown}, limit=${TICK_BUDGET_1})" >&2
  cat "$err" >&2
  exit 1
fi

# The public table-string accessor must not be rescanned per character.
if grep -q '^unicode_identifier_forbidden ' "$err"; then
  echo "[FAIL] forbidden table accessor scanned during max-size Unicode probe" >&2
  cat "$err" >&2
  exit 1
fi

echo "[PASS] textmate max-size Unicode probe within operation budget (ticks=$ticks)"

# Max-token / max-span regression gate: a line of max-size string tokens and a
# line of max-size `${a}` spans must both stay linear. Per-token/per-span
# whole-string revalidation made these inputs quadratic (timeout) even though
# the small-span probe above passed.
write_probe "$probe2" <<'EOF'
import textmate
set max_len to textmate.max_input_length()
expect max_len to be 4096
set m to "$" + "{"
set str_block to ""
while (length of str_block) + 3 <= max_len
  set str_block to str_block + "\"a\""
end
set str_line to str_block
set str_tokens_count to (length of str_line) / 3
expect length of str_line to be str_tokens_count * 3
set str_tokens to textmate.lex_line(str_line)
expect length of str_tokens to be str_tokens_count
expect textmate.token_scope(str_tokens[0]) to be "string.quoted.double.redblue"
expect textmate.token_text(str_tokens[0]) to be "\"a\""
set punct_block to "*"
while length of punct_block < max_len
  set punct_block to punct_block + punct_block
end
set punct_line to text.slice(punct_block, 0, max_len)
set punct_tokens to textmate.lex_line(punct_line)
expect length of punct_tokens to be max_len
set span_block to m + "a}"
while length of span_block < max_len
  set span_block to span_block + span_block
end
set span_line to text.slice(span_block, 0, max_len - (max_len mod 4))
set span_count to (length of span_line) / 4
set spans to textmate.find_interpolation_spans(span_line)
expect length of spans to be span_count
set matches to textmate.find_interpolations(span_line)
expect length of matches to be span_count
set span_tokens to textmate.lex_line(span_line)
expect length of span_tokens to be span_count
// Pathological unclosed interpolation markers (many nested `${` with one
// closing brace) must stay linear, with no suffix rescanning.
set open_unit to m
while length of open_unit < max_len - 2
  set open_unit to open_unit + open_unit
end
set unclosed_line to text.slice(open_unit, 0, max_len - 2) + "x}"
expect length of unclosed_line to be max_len
expect textmate.has_interpolation(unclosed_line) to be "error:unterminated_interpolation"
expect starts_with(textmate.find_interpolation_spans(unclosed_line), "error:") to be yes
expect textmate.interpolate_checked(unclosed_line, "x", "y") to be "error:unterminated_interpolation"
// Repeated escapes inside one max-size string must scan/classify linearly.
set esc_unit to "\\\""
while length of esc_unit < max_len
  set esc_unit to esc_unit + esc_unit
end
set esc_body to text.slice(esc_unit, 0, max_len - 2)
set escaped_line to "\"" + esc_body + "\""
expect length of escaped_line to be max_len
expect textmate.is_string_literal(escaped_line) to be yes
set escaped_tokens to textmate.lex_line(escaped_line)
expect length of escaped_tokens to be 1
expect textmate.token_scope(escaped_tokens[0]) to be "string.quoted.double.redblue"
expect textmate.token_text(escaped_tokens[0]) to be escaped_line
print "TOKEN_PERF_OK"
EOF

if ! run_bounded_probe "$PROBE2_WALL_BUDGET" "$PROBE2_CPU_BUDGET" "$out2" "$err2" \
    "$rb_bin" profile "$probe2"; then
  echo "[FAIL] max-token/max-span probe failed, timed out, or exceeded CPU budget" >&2
  cat "$out2" >&2
  cat "$err2" >&2
  exit 1
fi
if ! grep -q "TOKEN_PERF_OK" "$out2"; then
  echo "[FAIL] max-token/max-span probe did not complete" >&2
  cat "$out2" >&2
  exit 1
fi
if ! grep -q '^textmate_lex_line ' "$err2" ||
   ! grep -q '^textmate_find_interpolation_spans ' "$err2" ||
   ! grep -q '^textmate_find_interpolations ' "$err2" ||
   ! grep -q '^textmate_is_string_literal ' "$err2" ||
   ! grep -q '^textmate_has_interpolation ' "$err2"; then
  echo "[FAIL] profile output missing max-token/max-span probe operations" >&2
  cat "$err2" >&2
  exit 1
fi
TICK_BUDGET_2=2500000
ticks2="$(sed -n 's/^Profile: [0-9][0-9]* function(s), [0-9][0-9]* call(s), \([0-9][0-9]*\) tick(s)$/\1/p' "$err2" | head -1)"
if [ -z "$ticks2" ] || [ "$ticks2" -gt "$TICK_BUDGET_2" ]; then
  echo "[FAIL] max-token/max-span operation budget exceeded (ticks=${ticks2:-unknown}, limit=${TICK_BUDGET_2})" >&2
  cat "$err2" >&2
  exit 1
fi
echo "[PASS] textmate max-token/max-span probe within operation budget (ticks=$ticks2)"
total_elapsed=$((SECONDS - total_start_seconds))
if [ "$total_elapsed" -gt "$TOTAL_WALL_BUDGET" ]; then
  echo "[FAIL] total perf gate wall-clock budget exceeded (elapsed=${total_elapsed}s, limit=${TOTAL_WALL_BUDGET}s)" >&2
  exit 1
fi
if [ ! -f "$BUDGET_STATE" ]; then
  echo "[FAIL] aggregate performance budget state was not recorded" >&2
  exit 1
fi

# Lock in the private-directory probe placement: no predictable repo-root
# probe path may ever be created by this gate.
if compgen -G "$ROOT/.textmate_perf_probe*" >/dev/null; then
  echo "[FAIL] predictable repo-root perf probe path was created" >&2
  exit 1
fi
