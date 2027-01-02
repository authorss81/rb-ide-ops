#!/usr/bin/env bash
# Operation-count work-bound gate for the ide-003 adversarial review finding:
# unclosed interpolation spans and repeated-escape strings must stay linear,
# not merely return the right output shape. Interpreter profile ticks are
# deterministic, so a quadratic rescan regression is caught by the doubling
# ratio rather than by wall-clock noise.
set -euo pipefail
export PATH="/usr/bin:/bin"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
TRUSTED_RB="/usr/local/bin/rb"
TRUSTED_TIMEOUT="/usr/bin/timeout"
SHIPPED_PIN="$ROOT/textmate/runtime_pins.sha256"

fail_bound() { echo "[FAIL] $*" >&2; exit 1; }

# shellcheck source=tests/lib/pin_strict.sh
. "$ROOT/tests/lib/pin_strict.sh"
parse_textmate_pin_file "$SHIPPED_PIN" fail_bound
RB_PIN="${PIN_MAP[$TRUSTED_RB]:-}"
TIMEOUT_PIN="${PIN_MAP[$TRUSTED_TIMEOUT]:-}"
MODULE_PIN="${PIN_MAP[modules/textmate.rbl]:-}"
[ ${#RB_PIN} -eq 64 ] && [ ${#TIMEOUT_PIN} -eq 64 ] && [ ${#MODULE_PIN} -eq 64 ] || fail_bound "missing pinned runtime/module identity"
[ -f "$TRUSTED_RB" ] && [ ! -L "$TRUSTED_RB" ] && [ -x "$TRUSTED_RB" ] || fail_bound "pinned rb unavailable"
[ -f "$TRUSTED_TIMEOUT" ] && [ -x "$TRUSTED_TIMEOUT" ] || fail_bound "pinned timeout unavailable"
actual_rb="$(/usr/bin/sha256sum -- "$TRUSTED_RB")"
actual_timeout="$(/usr/bin/sha256sum -- "$TRUSTED_TIMEOUT")"
actual_module="$(/usr/bin/sha256sum -- "$ROOT/modules/textmate.rbl")"
[ "${actual_rb%% *}" = "$RB_PIN" ] || fail_bound "pinned rb digest mismatch"
[ "${actual_timeout%% *}" = "$TIMEOUT_PIN" ] || fail_bound "pinned timeout digest mismatch"
[ "${actual_module%% *}" = "$MODULE_PIN" ] || fail_bound "pinned module digest mismatch"

tmpdir="$(mktemp -d "${TMPDIR:-/tmp}/textmate-work-bound.XXXXXX")"
chmod 700 "$tmpdir"
ln -s "$ROOT/modules" "$tmpdir/modules"
cleanup() { rm -rf "$tmpdir"; }
trap cleanup EXIT

# Measure deterministic profiler ticks for linear-time adversarial workloads
# near max_input_length() across every public scanner/escaper/framer/renderer.
# A baseline script constructs the same inputs but skips the API calls, so
# subtracting baseline ticks removes fixed interpreter start-up and setup cost
# before checking the doubling ratio. Quadratic rescans show ~4x net growth.
export TM_WB_TMPDIR="$tmpdir"
export TM_WB_RB="$TRUSTED_RB"
export TM_WB_TIMEOUT="$TRUSTED_TIMEOUT"
/usr/bin/python3 -I - <<'PY'
import os
import re
import subprocess
import sys

TMP = os.environ["TM_WB_TMPDIR"]
RB = os.environ["TM_WB_RB"]
TIMEOUT = os.environ["TM_WB_TIMEOUT"]

HELPER = r"""
to tm_wb_repeat(unit, target_len)
  set wb_out to unit
  while length of wb_out < target_len
    set wb_out to wb_out + wb_out
  end
  if length of wb_out > target_len then
    set wb_out to text.slice(wb_out, 0, target_len)
  end
  give back wb_out
end
"""

# Each scenario: (small_n, large_n, build_lines, call_lines). Both n values
# keep the generated input at/near max_input_length() (<=4096 scalars) while
# roughly doubling n between measurements.
SCENARIOS = {
    # Unclosed interpolation spans: every public span/interpolation scanner.
    "unclosed_interpolation": (
        1023,
        2047,
        [
            'set opens to tm_wb_repeat("$" + "{", 2 * N)',
            'set line to opens + "x}"',
            'expect length of line <= textmate.max_input_length() to be yes',
        ],
        [
            'expect textmate.has_interpolation(line) to be "error:unterminated_interpolation"',
            'expect textmate.has_interpolation_span(line) to be "error:unterminated_interpolation"',
            'expect textmate.find_interpolation_spans(line) to be "error:unterminated_interpolation"',
            'set fi to textmate.find_interpolations(line)',
            'expect fi to be "error:unterminated_interpolation"',
            'expect textmate.interpolate_checked(line, "x", "y") to be "error:unterminated_interpolation"',
            'expect textmate.interpolate(line, "x", "y") to be "error:unterminated_interpolation"',
            'expect textmate.interpolate_html_checked(line, "x", "y") to be "error:unterminated_interpolation"',
            'expect textmate.interpolate_json_checked(line, "x", "y") to be "error:unterminated_interpolation"',
            'expect textmate.scan_interpolation_end(line, 0) to be -1',
            'expect textmate.simple_interpolation_stop(line, 0) to be -1',
            'expect textmate.has_balanced_interpolation_content(line, 0, length of line) to be no',
            'expect textmate.has_nonempty_interpolation_body(line, 0, length of line) to be yes',
            'expect textmate.interpolation_name(line, 0, length of line) to be ""',
            'expect textmate.is_interpolation_atom(line) to be no',
        ],
    ),
    # Repeated escaped quotes inside a string literal (lexer/string scanner).
    "repeated_escaped_quote": (
        1023,
        2047,
        [
            r'set q to "\\" + "\""',
            r'set quoted to "\"" + tm_wb_repeat(q, 2 * N) + "\""',
            'expect length of quoted <= textmate.max_input_length() to be yes',
        ],
        [
            'expect textmate.is_string_literal(quoted) to be yes',
            'set ls to textmate.lex_string_validated(quoted, 0)',
            'expect ls[0] to be length of quoted',
            'expect textmate.lex_string(quoted, 0)[0] to be length of quoted',
            'set toks to textmate.lex_line(quoted)',
            'expect length of toks to be 1',
            'expect textmate.token_text(toks[0]) to be quoted',
        ],
    ),
    # Balanced deeply nested interpolation near the max scalar boundary.
    "nested_interpolation": (
        682,
        1365,
        [
            'set m to "$" + "{"',
            'set nested to tm_wb_repeat(m, 2 * N) + "x" + tm_wb_repeat("}", N)',
            'expect length of nested <= textmate.max_input_length() to be yes',
        ],
        [
            'expect textmate.has_interpolation(nested) to be yes',
            'set spans to textmate.find_interpolation_spans(nested)',
            'expect length of spans to be 1',
            'set fints to textmate.find_interpolations(nested)',
            'set ntoks to textmate.lex_line(nested)',
            'expect length of ntoks to be 1',
        ],
    ),
    # Comment-swallowed interpolation expression path.
    "interpolation_comment": (
        2043,
        4086,
        [
            r'set line to "\"" + "$" + "{x //" + tm_wb_repeat("a", N) + "\n}" + "\""',
            'expect length of line <= textmate.max_input_length() to be yes',
        ],
        [
            'expect textmate.has_interpolation(line) to be yes',
            'set spans to textmate.find_interpolation_spans(line)',
            'expect length of spans to be 1',
            'set ctoks to textmate.lex_line(line)',
            'expect textmate.is_list_value(ctoks) to be yes',
        ],
    ),
    # Long line-comment scanner path.
    "comment_line": (
        2047,
        4094,
        [
            'set line to "//" + tm_wb_repeat("a", N)',
            'expect length of line <= textmate.max_input_length() to be yes',
        ],
        [
            'expect textmate.is_comment(line) to be yes',
            'set toks to textmate.lex_line(line)',
            'expect length of toks to be 1',
            'expect textmate.token_text(toks[0]) to be line',
        ],
    ),
    # Unclosed long identifier interpolation: scanner/name predicates near
    # max input without an early delimiter failure.
    "unclosed_simple_interpolation": (
        2046,
        4094,
        [
            'set line to "$" + "{" + tm_wb_repeat("a", N)',
            'expect length of line <= textmate.max_input_length() to be yes',
        ],
        [
            'expect textmate.scan_interpolation_end(line, 0) to be -1',
            'expect textmate.simple_interpolation_stop(line, 0) to be -1',
            'expect textmate.has_nonempty_interpolation_body(line, 0, length of line) to be no',
            'expect textmate.has_balanced_interpolation_content(line, 0, length of line) to be no',
            'expect textmate.interpolation_name(line, 0, length of line) to be ""',
            'expect textmate.is_interpolation_atom(line) to be no',
            'expect textmate.has_interpolation(line) to be "error:unterminated_interpolation"',
            'expect textmate.interpolate_checked(line, "a", "x") to be "error:unterminated_interpolation"',
        ],
    ),
    # Long decimal scanner path near max input.
    "long_number": (
        2048,
        4096,
        [
            'set digits to tm_wb_repeat("1", N)',
            'expect length of digits to be N',
        ],
        [
            'expect textmate.is_number(digits) to be yes',
            'expect textmate.validate_text(digits) to be "ok"',
            'expect textmate.ensure_valid_text(digits) to be yes',
            'expect textmate.is_valid_text(digits) to be yes',
            'set trimmed to textmate.trim_line(digits)',
            'expect trimmed to be digits',
            'expect textmate.is_identifier(digits) to be no',
        ],
    ),
    # Long identifier lexer/classifier path near max input.
    "lex_long_identifier": (
        2048,
        4096,
        [
            'set ident to tm_wb_repeat("a", N)',
            'expect length of ident to be N',
        ],
        [
            'expect textmate.is_identifier(ident) to be yes',
            'set toks to textmate.lex_line(ident)',
            'expect length of toks to be 1',
            'expect textmate.token_text(toks[0]) to be ident',
            'expect textmate.classify_token(ident) to be "identifier.redblue"',
            'expect textmate.slice(ident, 0, N) to be ident',
            'expect textmate.trim_line(ident) to be ident',
            'expect textmate.token_scope(toks[0]) to be "identifier.redblue"',
            'expect textmate.is_valid_token_value(toks[0]) to be yes',
        ],
    ),
    # Control-heavy HTML escaping (direct + checked + highlight wrapper).
    "html_control_escape": (
        2048,
        4096,
        [
            r'set control to tm_wb_repeat("\u0001", N)',
            'expect length of control to be N',
        ],
        [
            'set h to textmate.html_escape(control)',
            'expect starts_with(h, "ok") to be yes',
            'set hc to textmate.html_escape_checked(control)',
            'expect starts_with(hc, "ok") to be yes',
            'set ht to textmate.highlight_token(control)',
            'expect starts_with(ht, "ok") to be yes',
        ],
    ),
    # Control-heavy JSON escaping (direct + checked).
    "json_control_escape": (
        2048,
        4096,
        [
            r'set control to tm_wb_repeat("\u0001", N)',
            'expect length of control to be N',
        ],
        [
            'set j to textmate.json_escape(control)',
            'expect starts_with(j, "ok") to be yes',
            'set jc to textmate.json_escape_checked(control)',
            'expect starts_with(jc, "ok") to be yes',
        ],
    ),
    # Many-placeholder literal interpolation near max input across plain,
    # HTML, and JSON public paths.
    "interpolate_many_placeholders": (
        2048,
        4096,
        [
            'set text to tm_wb_repeat("$" + "{" + "v" + "}", N)',
            'set quoteval to "\\""',
            'expect length of text to be N',
        ],
        [
            'expect starts_with(textmate.interpolate_checked(text, "v", "x"), "ok") to be yes',
            'expect starts_with(textmate.interpolate(text, "v", "x"), "ok") to be yes',
            'expect starts_with(textmate.interpolate_html_checked(text, "v", "<"), "ok") to be yes',
            'expect starts_with(textmate.interpolate_html(text, "v", "<"), "ok") to be yes',
            'expect starts_with(textmate.interpolate_json_checked(text, "v", quoteval), "ok") to be yes',
            'expect starts_with(textmate.interpolate_json(text, "v", quoteval), "ok") to be yes',
        ],
    ),
    # Context-escaped interpolation with a control-heavy max-size value (plain
    # and HTML paths each expand the value under the render bound).
    "interpolate_context_escape_html": (
        2048,
        4096,
        [
            r'set value to tm_wb_repeat("\u0001", N)',
            'set text to "$" + "{" + "v" + "}"',
            'expect length of value to be N',
        ],
        [
            'expect starts_with(textmate.interpolate_checked(text, "v", value), "ok") to be yes',
            'expect starts_with(textmate.interpolate(text, "v", value), "ok") to be yes',
            'expect starts_with(textmate.interpolate_html_checked(text, "v", value), "ok") to be yes',
            'expect starts_with(textmate.interpolate_html(text, "v", value), "ok") to be yes',
            r'expect starts_with(textmate.json_escape_char("\u0001"), "\\u0001") to be yes',
        ],
    ),
    # Context-escaped JSON interpolation with the same control-heavy max-size
    # value (quote/control escaping stays linear and render-bounded).
    "interpolate_context_escape_json": (
        2048,
        4096,
        [
            r'set value to tm_wb_repeat("\u0001", N)',
            'set text to "$" + "{" + "v" + "}"',
            'expect length of value to be N',
        ],
        [
            'expect starts_with(textmate.interpolate_json_checked(text, "v", value), "ok") to be yes',
            'expect starts_with(textmate.interpolate_json(text, "v", value), "ok") to be yes',
        ],
    ),
    # Framing near max input and unframing near max render bounds.
    "frame_and_unframe": (
        2046,
        4092,
        [
            'set raw to tm_wb_repeat("A", N)',
            'set expected_decoded to tm_wb_repeat("%", (8 * N) / 3)',
            'set encoded to tm_wb_repeat("%25", 8 * N)',
            'expect length of raw <= textmate.max_input_length() to be yes',
            'expect length of encoded <= textmate.max_render_length() to be yes',
        ],
        [
            'set fr to textmate.frame_ok_payload(raw)',
            'expect fr to be "ok" + "\t" + raw',
            'set un to textmate.unframe_ok_payload(encoded)',
            'expect un to be "ok" + "\t" + expected_decoded',
        ],
    ),
    # HTML token renderer with a near-max-size control-heavy token payload.
    # Each C0 control expands to 8 HTML scalars, so half controls plus half
    # plain scalars keeps the escaped render within max_render_length().
    "render_tokens_html_control": (
        2048,
        4096,
        [
            'set half to N / 2',
            r'set control to tm_wb_repeat("\u0001", half) + tm_wb_repeat("A", N - half)',
            'set tokens to [["string.quoted.double.redblue", control]]',
            'expect length of control to be N',
        ],
        [
            'set tok to textmate.encode_token("string.quoted.double.redblue", control)',
            'expect textmate.is_list_value(tok) to be yes',
            'expect textmate.is_known_scope("string.quoted.double.redblue") to be yes',
            'expect textmate.token_scope(tok) to be "string.quoted.double.redblue"',
            'expect textmate.token_text(tok) to be control',
            'expect textmate.is_valid_token_value(tok) to be yes',
            'set rh to textmate.render_tokens_html(tokens)',
            'expect starts_with(rh, "<span") to be yes',
        ],
    ),
    # JSON token renderer with control-heavy max-size token payload.
    "render_tokens_json_control": (
        2048,
        4096,
        [
            r'set control to tm_wb_repeat("\u0001", N)',
            'set tokens to [["string.quoted.double.redblue", control]]',
            'expect length of control to be N',
        ],
        [
            'set tok to textmate.encode_token("string.quoted.double.redblue", control)',
            'expect textmate.is_list_value(tok) to be yes',
            'expect textmate.is_known_scope("string.quoted.double.redblue") to be yes',
            'expect textmate.token_scope(tok) to be "string.quoted.double.redblue"',
            'expect textmate.token_text(tok) to be control',
            'expect textmate.is_valid_token_value(tok) to be yes',
            'set rj to textmate.render_tokens_json(tokens)',
            'expect starts_with(rj, "[" + "{") to be yes',
        ],
    ),
    # Direct html_escape/json_escape on adversarial control+markup payloads.
    "html_escape_adversarial_markup": (
        2048,
        4096,
        [
            r'set line to tm_wb_repeat("<&\"\u0001>", N)',
            'expect length of line <= textmate.max_input_length() to be yes',
        ],
        [
            'set h to textmate.html_escape_checked(line)',
            'expect starts_with(h, "ok\t") to be yes',
            'expect textmate.html_escape(line) to be h',
        ],
    ),
    "json_escape_adversarial_markup": (
        2048,
        4096,
        [
            r'set line to tm_wb_repeat("\"\\\n\u0001<", N)',
            'expect length of line <= textmate.max_input_length() to be yes',
        ],
        [
            'set j to textmate.json_escape_checked(line)',
            'expect starts_with(j, "ok\t") to be yes',
            'expect textmate.json_escape(line) to be j',
        ],
    ),
    # Public unframe_ok_payload, highlight_token, and both token renderers on
    # near-max payloads.
    "unframe_ok_payload_max": (
        2045,
        4093,
        [
            'set payload to tm_wb_repeat("A", N)',
            'set framed to "ok\t" + payload',
            'set tokens to [["identifier.redblue", payload]]',
            'expect length of payload <= textmate.max_input_length() to be yes',
        ],
        [
            'expect textmate.unframe_ok_payload(payload) to be framed',
            'expect textmate.frame_ok_payload(payload) to be framed',
            'expect starts_with(textmate.highlight_token(payload), "ok\t") to be yes',
            'set rh to textmate.render_tokens_html(tokens)',
            'expect starts_with(rh, "<span") to be yes',
            'set rj to textmate.render_tokens_json(tokens)',
            'expect starts_with(rj, "[" + "{") to be yes',
        ],
    ),
}


def write_probe(name, n, build_lines, call_lines, marker, suffix):
    body = [
        "import textmate",
        HELPER,
        "set N to %d" % n,
    ]
    body.extend(build_lines)
    body.extend(call_lines)
    body.append('print "%s"' % marker)
    path = os.path.join(TMP, "%s_%d_%s.rbl" % (name, n, suffix))
    with open(path, "w", encoding="utf-8", newline="\n") as handle:
        handle.write("\n".join(body) + "\n")
    return path


def measure(path, marker):
    proc = subprocess.run(
        [TIMEOUT, "--foreground", "--signal=TERM", "--kill-after=2", "90", RB, "profile", path],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        cwd=TMP,
        text=True,
        timeout=100,
    )
    if proc.returncode != 0:
        sys.stderr.write(proc.stderr)
        raise SystemExit("[FAIL] work-bound probe failed to complete: %s\n%s" % (path, proc.stdout))
    if marker not in proc.stdout:
        raise SystemExit("[FAIL] work-bound probe marker missing: %s\n%s" % (path, proc.stdout + proc.stderr))
    match = re.search(r"Profile: \d+ function\(s\), \d+ call\(s\), (\d+) tick\(s\)", proc.stderr)
    if not match:
        raise SystemExit("[FAIL] missing deterministic profile tick summary for %s" % path)
    return int(match.group(1))


errors = []
summary = []
absolute_limit = 8000000
ratio_limit = 2.55
for name, (small_n, large_n, build_lines, call_lines) in SCENARIOS.items():
    net = {}
    raw = {}
    base = {}
    for n in (small_n, large_n):
        marker = "WORK_BOUND_%s_%d" % (name, n)
        base_path = write_probe(name, n, build_lines, [], marker, "base")
        base_ticks = measure(base_path, marker)
        target_path = write_probe(name, n, build_lines, call_lines, marker, "target")
        target_ticks = measure(target_path, marker)
        base[n] = base_ticks
        raw[n] = target_ticks
        net[n] = target_ticks - base_ticks
    if net[small_n] <= 0 or net[large_n] <= 0:
        errors.append(
            "[FAIL] %s baseline subtraction produced non-positive work (base=%s target=%s)"
            % (name, base, raw)
        )
        continue
    ratio = net[large_n] / net[small_n]
    summary.append(
        "%s n=%d->%d net=%d->%d ratio=%.2f"
        % (name, small_n, large_n, net[small_n], net[large_n], ratio)
    )
    if net[large_n] > absolute_limit:
        errors.append(
            "[FAIL] %s absolute adversarial work budget exceeded (net=%d, limit=%d)"
            % (name, net[large_n], absolute_limit)
        )
    if ratio > ratio_limit:
        errors.append(
            "[FAIL] %s super-linear adversarial work (net=%d->%d, ratio=%.2f, limit=%.2f)"
            % (name, net[small_n], net[large_n], ratio, ratio_limit)
        )

if errors:
    for line in summary:
        print("[INFO] " + line)
    for err in errors:
        print(err, file=sys.stderr)
    raise SystemExit(1)
print("[PASS] textmate adversarial work stays linear across all public boundary paths")
for line in summary:
    print("[PASS] work-bound " + line)
PY
