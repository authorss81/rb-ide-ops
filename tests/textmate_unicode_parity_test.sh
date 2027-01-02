#!/usr/bin/env bash
# Exhaustive Unicode 16.0.0 parity gate for modules/textmate.rbl.
#
# Verifies the generated source tables and exercises every codepoint in
# 0..0x10FFFF through the exported scalar/identifier predicates in parallel
# chunks (the interpreter has a per-process step budget). It also verifies:
#   * 530 forbidden ranges match lean/textmate.lean exactly;
#   * 729 invalid-scalar ranges and 676 letter ranges match the pinned
#     canonical artifact tests/fixtures/textmate_unicode_16_0_0_canonical.json
#     and the canonical Unicode 16.0.0 membership sets;
#   * both 4352-entry page-flag tables (256-codepoint pages) match ranges;
#   * the local Python unicodedata version is pinned to Unicode 16.0.0 and the
#     generated ranges agree with it (fail closed, never conditionally skip);
#   * public validate_text, char/codepoint decoding, and every scalar/char
#     predicate (is_identifier_start, is_identifier_part, is_identifier,
#     is_unicode_forbidden_char, spoofing, ASCII/control/space/operator/
#     punctuation helpers) agree exhaustively with the canonical tables for
#     every host-representable Unicode scalar in parallel chunks.
set -euo pipefail
# Pin the test harness's own helper lookup path too so caller PATH wrappers
# (id/dirname/etc.) cannot spoof gate metadata or locate a fake repository.
export PATH="/usr/bin:/bin"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

# Security gate: never resolve rb/python3 through PATH (a PATH wrapper could
# fake UNICODE_META_OK/UNICODE_CHUNK_OK and bypass the exhaustive checks).
# Verify the absolute binaries against pinned SHA-256 identities first.
TRUSTED_RB="/usr/local/bin/rb"
TRUSTED_PYTHON3="/usr/bin/python3"
SHIPPED_PIN="$ROOT/textmate/runtime_pins.sha256"

fail_parity() {
  echo "[FAIL] $*" >&2
  exit 1
}

verify_binary_digest() {
  local bin_path="$1" expected="$2" label="$3" actual
  case "$bin_path" in
    /*) ;;
    *) fail_parity "$label path must be absolute: $bin_path" ;;
  esac
  [ -f "$bin_path" ] || fail_parity "$label file missing: $bin_path"
  case "$label" in
    module) ;;
    *) [ -x "$bin_path" ] || fail_parity "$label binary is not executable: $bin_path" ;;
  esac
  actual="$(/usr/bin/sha256sum -- "$bin_path")" || fail_parity "cannot hash $label: $bin_path"
  actual="${actual%% *}"
  if [ "$actual" != "$expected" ]; then
    fail_parity "$label digest mismatch: $bin_path"
  fi
}

# shellcheck source=tests/lib/pin_strict.sh
. "$ROOT/tests/lib/pin_strict.sh"
parse_textmate_pin_file "$SHIPPED_PIN" fail_parity
pin_mode="$(/usr/bin/stat -c '%a' -- "$SHIPPED_PIN")"
pin_uid="$(/usr/bin/stat -c '%u' -- "$SHIPPED_PIN")"
if [ "$pin_uid" != "0" ] && [ "$pin_uid" != "$(id -u)" ]; then
  fail_parity "deployed runtime identity pin file is not owned by root or this user"
fi
if [ $((8#$pin_mode & 022)) -ne 0 ]; then
  fail_parity "deployed runtime identity pin file is group/other writable"
fi
TRUSTED_RB_SHA256="${PIN_MAP[$TRUSTED_RB]:-}"
TRUSTED_PYTHON3_SHA256="${PIN_MAP[$TRUSTED_PYTHON3]:-}"
TRUSTED_MODULE_SHA256="${PIN_MAP[modules/textmate.rbl]:-}"
if [ ${#TRUSTED_RB_SHA256} -ne 64 ]; then
  fail_parity "deployed runtime identity pin does not pin trusted rb: $TRUSTED_RB"
fi
if [ ${#TRUSTED_PYTHON3_SHA256} -ne 64 ]; then
  fail_parity "deployed runtime identity pin does not pin trusted python3: $TRUSTED_PYTHON3"
fi
if [ ${#TRUSTED_MODULE_SHA256} -ne 64 ]; then
  fail_parity "deployed runtime identity pin does not pin allowlisted module: modules/textmate.rbl"
fi
verify_binary_digest "$TRUSTED_RB" "$TRUSTED_RB_SHA256" "rb"
verify_binary_digest "$TRUSTED_PYTHON3" "$TRUSTED_PYTHON3_SHA256" "python3"
verify_binary_digest "$ROOT/modules/textmate.rbl" "$TRUSTED_MODULE_SHA256" "module"

export TEXTMATE_UNICODE_ROOT="$ROOT"
export TEXTMATE_TRUSTED_RB="$TRUSTED_RB"
export TEXTMATE_TRUSTED_RB_SHA256="$TRUSTED_RB_SHA256"
export TEXTMATE_TRUSTED_PYTHON3="$TRUSTED_PYTHON3"
export TEXTMATE_TRUSTED_PYTHON3_SHA256="$TRUSTED_PYTHON3_SHA256"
export TEXTMATE_TRUSTED_MODULE_SHA256="$TRUSTED_MODULE_SHA256"
"$TRUSTED_PYTHON3" -I - <<'PY'
import concurrent.futures
import hashlib
import json
import os
import subprocess
import sys
import tempfile
import unicodedata

ROOT = os.environ["TEXTMATE_UNICODE_ROOT"]
TRUSTED_RB = os.environ["TEXTMATE_TRUSTED_RB"]
TRUSTED_RB_SHA256 = os.environ["TEXTMATE_TRUSTED_RB_SHA256"]
TRUSTED_PYTHON3 = os.environ["TEXTMATE_TRUSTED_PYTHON3"]
TRUSTED_PYTHON3_SHA256 = os.environ["TEXTMATE_TRUSTED_PYTHON3_SHA256"]
TRUSTED_MODULE_SHA256 = os.environ["TEXTMATE_TRUSTED_MODULE_SHA256"]
MODULE_PATH = os.path.join(ROOT, "modules", "textmate.rbl")
LEAN_PATH = os.path.join(ROOT, "lean", "textmate.lean")
CANONICAL_PATH = os.path.join(
    ROOT, "tests", "fixtures", "textmate_unicode_16_0_0_canonical.json"
)
MAX_CP = 0x110000
PAGE_COUNT = MAX_CP // 256


def fail(message):
    print("[FAIL] " + message, file=sys.stderr)
    raise SystemExit(1)


def check(condition, message):
    if not condition:
        fail(message)


def verify_pinned_binary(path, expected_sha256, label):
    check(os.path.isabs(path), label + " runtime must be an absolute pinned path")
    check(os.path.isfile(path) and os.access(path, os.X_OK),
          label + " runtime binary is missing or not executable: " + path)
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    check(digest.hexdigest() == expected_sha256,
          label + " runtime binary digest mismatch: " + path)


def source_lines(source):
    check("\ufeff" not in source[:1], "module source contains UTF-8 BOM")
    check("\r" not in source, "module source contains CR bytes")
    check("\x00" not in source, "module source contains NUL bytes")
    return source.splitlines()


def locate_table_line(lines, name):
    found = []
    for lineno, line in enumerate(lines, 1):
        if line.startswith("constant " + name + " to ") or line.startswith("set " + name + " to "):
            found.append((lineno, line))
    check(len(found) == 1, "expected exactly one table definition for " + name + ", found " + str(len(found)))
    return found[0][1]


def table_line_body(lines, name):
    line = locate_table_line(lines, name)
    for prefix in ("constant ", "set "):
        marker = prefix + name + " to "
        if line.startswith(marker):
            return line[len(marker):]
    fail("missing table line for " + name)
    raise AssertionError


def parse_uint(text, pos, what):
    start = pos
    while pos < len(text) and text[pos].isdigit():
        pos += 1
    check(pos > start, "expected unsigned integer in " + what)
    token = text[start:pos]
    check(token == "0" or not token.startswith("0"), "non-canonical integer in " + what + ": " + token)
    return int(token), pos


def parse_range_table_body(name, body):
    check(body.startswith("[[") and body.endswith("]]"), "malformed range table " + name)
    # Parse the interior strictly as `[lo, hi], [lo, hi], ...` without regex.
    inner = body[1:-1]  # strips outer `[` / `]`, leaving `[lo, hi], ...`
    check(inner.startswith("[") and inner.endswith("]"), "malformed range table " + name)
    ranges = []
    pos = 0
    while pos < len(inner):
        check(inner[pos] == "[", "expected '[' in " + name + " at offset " + str(pos))
        pos += 1
        lo, pos = parse_uint(inner, pos, name)
        check(inner[pos:pos + 2] == ", ", "expected ', ' in " + name + " at offset " + str(pos))
        pos += 2
        hi, pos = parse_uint(inner, pos, name)
        check(pos < len(inner) and inner[pos] == "]", "expected ']' in " + name + " at offset " + str(pos))
        pos += 1
        ranges.append((lo, hi))
        if pos < len(inner):
            check(inner[pos:pos + 2] == ", ", "expected range separator in " + name + " at offset " + str(pos))
            pos += 2
    return ranges


def parse_ranges(lines, name):
    return parse_range_table_body(name, table_line_body(lines, name))


def parse_flags(lines, name):
    body = table_line_body(lines, name)
    check(body.startswith("[") and body.endswith("]"), "malformed flag table " + name)
    inner = body[1:-1]
    flags = []
    if inner == "":
        return flags
    pos = 0
    while pos < len(inner):
        value, pos = parse_uint(inner, pos, name)
        check(value in (0, 1, 2), "flag outside {0,1,2} in " + name)
        flags.append(value)
        if pos < len(inner):
            check(inner[pos:pos + 2] == ", ", "expected flag separator in " + name)
            pos += 2
    return flags


def parse_count(lines, name):
    body = table_line_body(lines, name)
    value, pos = parse_uint(body, 0, name)
    check(pos == len(body), "trailing characters in count " + name)
    return value


def parse_forbidden_table(body):
    check(body.startswith('"') and body.endswith('"'), "malformed forbidden table string literal")
    literal = body[1:-1]
    out = []
    i = 0
    while i < len(literal):
        ch = literal[i]
        if ch != "\\":
            check(ch != '"', "unescaped quote in forbidden table literal")
            out.append(ch)
            i += 1
            continue
        check(i + 1 < len(literal), "truncated escape in literal")
        nxt = literal[i + 1]
        if nxt == "u":
            check(i + 6 <= len(literal), "truncated \\u escape in literal")
            digits = literal[i + 2:i + 6]
            check(all(c in "0123456789abcdefABCDEF" for c in digits),
                  "non-hex \\u escape in forbidden table")
            out.append(chr(int(digits, 16)))
            i += 6
        elif nxt in ("\\", '"', "n", "r", "t"):
            out.append({"\\": "\\", '"': '"', "n": "\n", "r": "\r", "t": "\t"}[nxt])
            i += 2
        else:
            fail("unexpected string escape in forbidden table: \\" + nxt)
    return "".join(out)


def is_identifier_token(token):
    if not token:
        return False
    first = token[0]
    if not (first.isascii() and (first.isalpha() or first == "_")):
        return False
    return all(c.isascii() and (c.isalnum() or c == "_") for c in token[1:])


def parse_export_line(lines):
    export_lines = [line for line in lines if line.startswith("export ")]
    check(len(export_lines) == 1, "expected exactly one export line")
    body = export_lines[0][len("export "):]
    check(", " in body or is_identifier_token(body), "malformed export list")
    names = body.split(", ")
    check(all(is_identifier_token(name) for name in names), "malformed export symbol name")
    check(len(names) == len(set(names)), "duplicate export symbol")
    return names


def membership_array(ranges):
    arr = bytearray(MAX_CP)
    for lo, hi in ranges:
        arr[lo:hi + 1] = b"\x01" * (hi - lo + 1)
    return arr


def validate_ranges(name, ranges, expected_count):
    check(len(ranges) == expected_count,
          f"{name}: expected {expected_count} ranges, found {len(ranges)}")
    previous_hi = -1
    for lo, hi in ranges:
        check(0 <= lo <= hi < MAX_CP, f"{name}: invalid range [{lo}, {hi}]")
        check(lo > previous_hi, f"{name}: ranges not sorted/disjoint at [{lo}, {hi}]")
        previous_hi = hi


def expected_page_flags(arr):
    flags = []
    for page in range(PAGE_COUNT):
        chunk = arr[page * 256:(page + 1) * 256]
        total = sum(chunk)
        if total == 0:
            flags.append(0)
        elif total == 256:
            flags.append(2)
        else:
            flags.append(1)
    return flags


def run_rbl(script_path, cwd, timeout=300):
    try:
        proc = subprocess.run(
            [TRUSTED_RB, script_path],
            cwd=cwd,
            text=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=timeout,
        )
    except subprocess.TimeoutExpired:
        fail(f"rb timed out after {timeout}s for {script_path}")
    if proc.returncode != 0:
        fail(
            "rb failed for " + script_path +
            "\n--- stdout ---\n" + proc.stdout +
            "\n--- stderr ---\n" + proc.stderr
        )
    return proc.stdout, proc.stderr


def run_rbl_flat(script_path, cwd, timeout=1800):
    try:
        proc = subprocess.run(
            [TRUSTED_RB, "run", "--interpreter", script_path],
            cwd=cwd,
            text=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=timeout,
        )
    except subprocess.TimeoutExpired:
        fail(f"rb timed out after {timeout}s for {script_path}")
    if proc.returncode != 0:
        fail(
            "rb failed for " + script_path +
            "\n--- stdout ---\n" + proc.stdout +
            "\n--- stderr ---\n" + proc.stderr
        )
    return proc.stdout, proc.stderr


def main():
    verify_pinned_binary(TRUSTED_RB, TRUSTED_RB_SHA256, "rb")
    verify_pinned_binary(TRUSTED_PYTHON3, TRUSTED_PYTHON3_SHA256, "python3")
    with open(MODULE_PATH, "rb") as handle:
        raw_module = handle.read()
    check(hashlib.sha256(raw_module).hexdigest() == TRUSTED_MODULE_SHA256,
          "module source does not match pinned module identity")
    source = raw_module.decode("utf-8", "strict")
    with open(LEAN_PATH, "r", encoding="utf-8") as handle:
        lean_source = handle.read()
    with open(CANONICAL_PATH, "r", encoding="utf-8") as handle:
        canonical = json.load(handle)

    lines = source_lines(source)
    verifier = os.path.join(ROOT, "tests", "lib", "verify_export_surface.py")
    proc = subprocess.run(
        [TRUSTED_PYTHON3, "-I", verifier, MODULE_PATH],
        text=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=60,
    )
    check(proc.returncode == 0,
          "exact export surface verification failed: " + (proc.stderr or proc.stdout).strip())
    parse_export_line(lines)

    check(canonical.get("unicode_version") == "16.0.0",
          "canonical Unicode artifact is not pinned to 16.0.0")
    canonical_forbidden = [tuple(pair) for pair in canonical["forbidden_ranges"]]
    canonical_invalid = [tuple(pair) for pair in canonical["invalid_scalar_ranges"]]
    canonical_letter = [tuple(pair) for pair in canonical["letter_ranges"]]
    validate_ranges("canonical forbidden", canonical_forbidden, 530)
    validate_ranges("canonical invalid", canonical_invalid, 729)
    validate_ranges("canonical letter", canonical_letter, 676)

    forbidden = parse_ranges(lines, "tm_unicode_forbidden_ranges")
    invalid = parse_ranges(lines, "tm_invalid_scalar_ranges")
    letter = parse_ranges(lines, "tm_unicode_letter_ranges")
    invalid_flags = parse_flags(lines, "tm_invalid_scalar_page_flags")
    letter_flags = parse_flags(lines, "tm_unicode_letter_page_flags")

    validate_ranges("forbidden", forbidden, 530)
    validate_ranges("invalid", invalid, 729)
    validate_ranges("letter", letter, 676)
    check(parse_count(lines, "tm_unicode_forbidden_range_count") == 530,
          "tm_unicode_forbidden_range_count is not 530")
    check(parse_count(lines, "tm_invalid_scalar_range_count") == 729,
          "tm_invalid_scalar_range_count is not 729")
    check(parse_count(lines, "tm_unicode_letter_range_count") == 676,
          "tm_unicode_letter_range_count is not 676")
    check(forbidden == canonical_forbidden,
          "tm_unicode_forbidden_ranges does not match pinned canonical artifact")
    check(invalid == canonical_invalid,
          "tm_invalid_scalar_ranges does not match pinned canonical artifact")
    check(letter == canonical_letter,
          "tm_unicode_letter_ranges does not match pinned canonical artifact")

    # Strict Lean parser: exact declaration line followed by one exact
    # continuation line holding a parenthesized pair list only.
    lean_lines = lean_source.splitlines()
    decl_starts = [idx for idx, line in enumerate(lean_lines)
                   if line.startswith("def unicodeIdentifierForbiddenRanges : List (Nat × Nat) :=")]
    check(len(decl_starts) == 1, "missing Lean unicodeIdentifierForbiddenRanges")
    decl_idx = decl_starts[0]
    decl_prefix = "def unicodeIdentifierForbiddenRanges : List (Nat × Nat) := "
    inline_body = lean_lines[decl_idx][len(decl_prefix):] \
        if lean_lines[decl_idx].startswith(decl_prefix) else ""
    if inline_body:
        lean_body = inline_body
    else:
        check(lean_lines[decl_idx] == decl_prefix.rstrip(),
              "malformed Lean unicodeIdentifierForbiddenRanges declaration")
        check(decl_idx + 1 < len(lean_lines),
              "missing Lean unicodeIdentifierForbiddenRanges body")
        continuation = lean_lines[decl_idx + 1]
        check(continuation.startswith("  "),
              "Lean forbidden range body must be indented exactly two spaces")
        lean_body = continuation[2:]
        check(not lean_body.startswith(" "),
              "Lean forbidden range body has excess indentation")
    check(lean_body.startswith("[") and lean_body.endswith("]"), "malformed Lean forbidden range list")
    lean_inner = lean_body[1:-1]
    lean_forbidden = []
    pos = 0
    while pos < len(lean_inner):
        check(lean_inner[pos] == "(", "malformed Lean pair open at offset " + str(pos))
        pos += 1
        lo, pos = parse_uint(lean_inner, pos, "Lean forbidden ranges")
        check(lean_inner[pos:pos + 1] == ",", "malformed Lean pair separator")
        pos += 1
        hi, pos = parse_uint(lean_inner, pos, "Lean forbidden ranges")
        check(pos < len(lean_inner) and lean_inner[pos] == ")", "malformed Lean pair close")
        pos += 1
        lean_forbidden.append((lo, hi))
        if pos < len(lean_inner):
            check(lean_inner[pos:pos + 2] == ", ", "malformed Lean pair separator")
            pos += 2
    check(forbidden == lean_forbidden,
          "tm_unicode_forbidden_ranges does not exactly match Lean model ranges")

    invalid_arr = membership_array(invalid)
    letter_arr = membership_array(letter)
    forbidden_arr = membership_array(forbidden)
    canonical_invalid_arr = membership_array(canonical_invalid)
    canonical_letter_arr = membership_array(canonical_letter)
    check(invalid_arr == canonical_invalid_arr and letter_arr == canonical_letter_arr,
          "module membership tables disagree with pinned canonical artifact")

    forbidden_table = parse_forbidden_table(table_line_body(lines, "tm_unicode_forbidden_table"))
    expected_forbidden_table = "".join(
        chr(cp) for lo, hi in canonical_forbidden for cp in range(lo, hi + 1)
    )
    check(forbidden_table == expected_forbidden_table,
          "tm_unicode_forbidden_table does not equal expanded canonical forbidden ranges")
    expected_forbidden_len = len(expected_forbidden_table)
    expected_forbidden_hash = hashlib.sha256(
        expected_forbidden_table.encode("utf-8")
    ).hexdigest()

    check(unicodedata.unidata_version == "16.0.0",
          "Python unicodedata is Unicode " + unicodedata.unidata_version +
          ", expected pinned Unicode 16.0.0 (fail closed)")
    expected_invalid = bytearray(MAX_CP)
    expected_letter = bytearray(MAX_CP)
    for cp in range(MAX_CP):
        category = unicodedata.category(chr(cp))
        if cp == 0xFFFD or category in ("Cn", "Co", "Cs"):
            expected_invalid[cp] = 1
        if category.startswith("L") and not forbidden_arr[cp]:
            expected_letter[cp] = 1
    check(invalid_arr == expected_invalid,
          "invalid scalar ranges disagree with Python Unicode 16.0.0 categories")
    check(letter_arr == expected_letter,
          "letter ranges disagree with Python Unicode 16.0.0 L* minus forbidden")

    expected_invalid_flags = expected_page_flags(invalid_arr)
    expected_letter_flags = expected_page_flags(letter_arr)
    check(len(invalid_flags) == PAGE_COUNT,
          f"invalid page flags length {len(invalid_flags)} != {PAGE_COUNT}")
    check(len(letter_flags) == PAGE_COUNT,
          f"letter page flags length {len(letter_flags)} != {PAGE_COUNT}")
    check(invalid_flags == expected_invalid_flags,
          "invalid page flag table disagrees with ranges")
    check(letter_flags == expected_letter_flags,
          "letter page flag table disagrees with ranges")
    check(set(invalid_flags) <= {0, 1, 2} and set(letter_flags) <= {0, 1, 2},
          "page flag table contains values outside {0,1,2}")
    for page in range(PAGE_COUNT):
        for cp in (page * 256, page * 256 + 255):
            if invalid_flags[page] == 0:
                check(not invalid_arr[cp],
                      f"invalid page {page} empty flag mismatch at U+{cp:04X}")
            elif invalid_flags[page] == 2:
                check(bool(invalid_arr[cp]),
                      f"invalid page {page} full flag mismatch at U+{cp:04X}")
            if letter_flags[page] == 0:
                check(not letter_arr[cp],
                      f"letter page {page} empty flag mismatch at U+{cp:04X}")
            elif letter_flags[page] == 2:
                check(bool(letter_arr[cp]),
                      f"letter page {page} full flag mismatch at U+{cp:04X}")

    # Module forbidden predicate semantics: ASCII controls/NUL/DEL/C1 are
    # forbidden, printable ASCII is handled by ASCII identifier helpers, and
    # >= 0xA0 is forbidden unless it is a valid Unicode letter.
    forbidden_pred_arr = bytearray(MAX_CP)
    for cp in range(160, MAX_CP):
        if invalid_arr[cp] or not letter_arr[cp]:
            forbidden_pred_arr[cp] = 1
    for cp in range(0, 32):
        forbidden_pred_arr[cp] = 1
    for cp in range(127, 160):
        forbidden_pred_arr[cp] = 1

    exported_names = set(parse_export_line(lines))
    required_public = {
        "is_identifier_start",
        "is_identifier_part",
        "is_identifier",
        "is_unicode_forbidden_char",
        "is_unicode_identifier_spoof",
        "is_unicode_spoofing_char",
        "is_ascii_letter",
        "is_digit",
        "is_space_char",
        "is_control_char",
        "ascii_non_identifier",
        "is_ascii_non_identifier_exact",
        "is_operator_char",
        "is_punctuation_char",
        "char_codepoint",
        "validate_text",
    }
    missing_public = sorted(required_public - exported_names)
    check(not missing_public,
          "missing public predicate exports: " + ", ".join(missing_public))

    # Independent canonical expectations for every scalar/char predicate.
    ascii_letters = set(range(65, 91)) | set(range(97, 123))
    ascii_digits = set(range(48, 58))
    ascii_spaces = {0x20, 0x09, 0x0D, 0x0A}
    unicode_spaces = {
        0x0085, 0x00A0, 0x1680, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000,
    } | set(range(0x2000, 0x200B))
    ascii_symbols = (
        set(range(0x20, 0x7F)) - ascii_letters - ascii_digits - {0x5F}
    )
    operator_chars = set(map(ord, "+-*/%=<>!&|^~?"))
    punctuation_chars = set(map(ord, "()[]{},.;:"))

    def validation_expected(cp):
        # Surrogates cannot be constructed as host scalar strings from valid
        # UTF-8; every other representable scalar is checked publicly. The
        # surrogate range is exercised explicitly below via byte construction.
        if 0xD800 <= cp <= 0xDFFF:
            return "surrogate_byte_rejected"
        if cp == 0:
            return "error:embedded_nul"
        if invalid_arr[cp]:
            return "error:invalid_scalar"
        return "ok"

    def char_expectations(cp):
        valid_text = cp != 0 and not invalid_arr[cp]
        ascii_letter = cp in ascii_letters
        digit = cp in ascii_digits
        space = cp in ascii_spaces or cp in unicode_spaces
        control = cp <= 0x1F or 0x7F <= cp <= 0x9F
        ascii_nonid = (
            cp in ascii_symbols or cp <= 0x1F or cp == 0x7F
        )
        exact_nonid = ascii_nonid or 0x80 <= cp <= 0x9F
        forbidden_cp = (
            cp <= 31
            or 127 <= cp <= 159
            or (cp >= 160 and (invalid_arr[cp] or not letter_arr[cp]))
        )
        start_core = (
            cp == 95
            or ascii_letter
            or (cp >= 160 and bool(letter_arr[cp]))
        )
        start = valid_text and start_core
        part = valid_text and (start_core or digit)
        ident = valid_text and start_core
        forbidden_char = (not valid_text) or bool(forbidden_cp)
        spoof = (
            (not valid_text)
            or control
            or space
            or bool(forbidden_cp)
        )
        char_cp = cp if valid_text else -1
        return (
            char_cp,
            bool(start),
            bool(part),
            bool(ident),
            bool(forbidden_char),
            bool(spoof),
            bool(spoof),
            ascii_letter,
            digit,
            space,
            control,
            ascii_nonid,
            exact_nonid,
            cp in operator_chars,
            cp in punctuation_chars,
        )

    def representable(cp):
        return not (0xD800 <= cp <= 0xDFFF)

    def expected_vector(cp):
        base = (
            bool(invalid_arr[cp]),
            bool(letter_arr[cp]),
            bool(forbidden_pred_arr[cp]),
            validation_expected(cp),
            representable(cp),
        )
        if representable(cp):
            return base + char_expectations(cp)
        return base

    def bundle_flat(script_path, flat_path):
        bundled_path = flat_path + ".bundle.rbl"
        try:
            proc = subprocess.run(
                [TRUSTED_RB, "bundle", script_path, "-o", bundled_path],
                cwd=native_dir,
                text=True,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=120,
            )
        except subprocess.TimeoutExpired:
            fail(f"rb bundle timed out for {script_path}")
        if proc.returncode != 0:
            fail(
                "rb bundle failed for " + script_path +
                "\n--- stdout ---\n" + proc.stdout +
                "\n--- stderr ---\n" + proc.stderr
            )
        with open(bundled_path, "r", encoding="utf-8") as handle:
            bundled_lines = handle.read().splitlines()
        check(bool(bundled_lines) and bundled_lines[0].strip() == "module textmate",
              "unexpected bundle header for " + script_path)
        flat_lines = []
        index = 1
        while index < len(bundled_lines):
            line = bundled_lines[index]
            if line.strip() == "export all":
                end_index = index + 1
                while (end_index < len(bundled_lines) and
                       bundled_lines[end_index].strip() == ""):
                    end_index += 1
                check(end_index < len(bundled_lines) and
                      bundled_lines[end_index].strip() == "end",
                      "missing module terminator in bundle for " + script_path)
                index = end_index + 1
                while index < len(bundled_lines):
                    body_line = bundled_lines[index]
                    if body_line.strip() == "import textmate":
                        index += 1
                        continue
                    flat_lines.append(body_line.replace("textmate.", ""))
                    index += 1
                break
            flat_lines.append(line)
            index += 1
        check(any(line.strip() == "set bad to 0" for line in flat_lines),
              "flattened bundle lost test body for " + script_path)
        with open(flat_path, "w", encoding="utf-8") as handle:
            handle.write("\n".join(flat_lines) + "\n")

    with tempfile.TemporaryDirectory(prefix="textmate-unicode-parity.") as tmp:
        native_dir = os.path.join(tmp, "native")
        os.makedirs(native_dir)
        os.symlink(os.path.join(ROOT, "modules"), os.path.join(native_dir, "modules"))

        # Exact public range snapshot (all 530 ranges) and expanded table hash.
        meta_lines = [
            "import textmate",
            "set rs to textmate.unicode_identifier_forbidden_ranges()",
            "expect length of rs to be 530",
        ]
        for index, (lo, hi) in enumerate(forbidden):
            meta_lines.append(f"expect rs[{index}] to be [{lo}, {hi}]")
        meta_lines.extend([
            f"expect length of textmate.unicode_identifier_forbidden() to be {expected_forbidden_len}",
            f'expect hash_sha256(textmate.unicode_identifier_forbidden()) to be "{expected_forbidden_hash}"',
            'print "UNICODE_META_OK"',
        ])
        meta_path = os.path.join(native_dir, "meta.rbl")
        with open(meta_path, "w", encoding="utf-8") as handle:
            handle.write("\n".join(meta_lines) + "\n")
        meta_out, _ = run_rbl(meta_path, native_dir, timeout=60)
        check("UNICODE_META_OK" in meta_out,
              "Unicode range snapshot/table metadata probe failed")

        # Exhaustive 0..0x10FFFF predicate differential, split into chunks so
        # no interpreter process exceeds its step budget. Chunks are bundled to
        # a flat temporary script (module body inlined, public function names
        # preserved) and run on the interpreter engine; this keeps the full
        # exhaustive gate tractable while still invoking every public predicate
        # for every host-representable scalar.
        # 68 pages (17,408 codepoints) per process keeps the exhaustive
        # predicate differential comfortably inside the runtime's 32M-step
        # per-process budget while covering all 4,352 Unicode pages exactly
        # (64 chunks) with no reduced assertions or skipped scalars.
        chunk_pages = 68
        chunks = []
        total_chunks = PAGE_COUNT // chunk_pages
        check(total_chunks * chunk_pages == PAGE_COUNT,
              "chunk page split does not cover all Unicode pages")
        for chunk_index in range(total_chunks):
            first_page = chunk_index * chunk_pages
            base = first_page * 256
            end = min(MAX_CP - 1, (first_page + chunk_pages) * 256 - 1)
            points = [base]
            previous = expected_vector(base)
            for cp in range(base + 1, end + 1):
                current = expected_vector(cp)
                if current != previous:
                    points.append(cp)
                    previous = current
            points.append(end + 1)
            lines = [
                "import textmate",
                "set bad to 0",
                "set hdig to \"0123456789abcdef\"",
                "to hex_byte(value)",
                "  give back text.slice(hdig, (value - (value mod 16)) / 16, 1) + text.slice(hdig, value mod 16, 1)",
                "end",
                "to scalar_hex(cp)",
                "  if cp < 128 then",
                "    give back hex_byte(cp)",
                "  end",
                "  if cp < 2048 then",
                "    give back hex_byte(192 + ((cp - (cp mod 64)) / 64)) + hex_byte(128 + (cp mod 64))",
                "  end",
                "  if cp < 65536 then",
                "    give back hex_byte(224 + ((cp - (cp mod 4096)) / 4096)) + hex_byte(128 + (((cp mod 4096) - (cp mod 64)) / 64)) + hex_byte(128 + (cp mod 64))",
                "  end",
                "  give back hex_byte(240 + ((cp - (cp mod 262144)) / 262144)) + hex_byte(128 + (((cp mod 262144) - (cp mod 4096)) / 4096)) + hex_byte(128 + (((cp mod 4096) - (cp mod 64)) / 64)) + hex_byte(128 + (cp mod 64))",
                "end",
            ]

            def append_bool_check(expr, expected):
                if expected:
                    lines.append(f"  if not {expr} then")
                else:
                    lines.append(f"  if {expr} then")
                lines.append("    set bad to bad + 1")
                lines.append("  end")

            for idx in range(len(points) - 1):
                lo = points[idx]
                hi = points[idx + 1] - 1
                vec = expected_vector(lo)
                inv_expected = vec[0]
                let_expected = vec[1]
                forb_expected = vec[2]
                val_expected = vec[3]
                is_representable = vec[4]
                lines.append(f"set cp to {lo}")
                lines.append(f"while cp <= {hi}")
                append_bool_check(
                    "textmate.is_invalid_scalar_codepoint(cp)", inv_expected
                )
                append_bool_check(
                    "textmate.is_unicode_letter_codepoint(cp)", let_expected
                )
                append_bool_check(
                    "textmate.unicode_identifier_forbidden_codepoint(cp)",
                    forb_expected,
                )
                if is_representable:
                    lines.append(
                        "  set scalar_text to bytes_text(hex_decode(scalar_hex(cp)))"
                    )
                    lines.append(
                        "  set validation to textmate.validate_text(scalar_text)"
                    )
                    lines.append(f'  if validation is not "{val_expected}" then')
                    lines.append("    set bad to bad + 1")
                    lines.append("  end")
                    (
                        char_cp_expected,
                        start_expected,
                        part_expected,
                        ident_expected,
                        forbidden_char_expected,
                        spoof_expected,
                        spoofing_expected,
                        ascii_letter_expected,
                        digit_expected,
                        space_expected,
                        control_expected,
                        ascii_nonid_expected,
                        exact_nonid_expected,
                        operator_expected,
                        punct_expected,
                    ) = vec[5:]
                    lines.append(
                        f"  if textmate.char_codepoint(scalar_text) is not {char_cp_expected} then"
                    )
                    lines.append("    set bad to bad + 1")
                    lines.append("  end")
                    append_bool_check(
                        "textmate.is_identifier_start(scalar_text)",
                        start_expected,
                    )
                    append_bool_check(
                        "textmate.is_identifier_part(scalar_text)",
                        part_expected,
                    )
                    append_bool_check(
                        "textmate.is_identifier(scalar_text)",
                        ident_expected,
                    )
                    append_bool_check(
                        "textmate.is_unicode_forbidden_char(scalar_text)",
                        forbidden_char_expected,
                    )
                    append_bool_check(
                        "textmate.is_unicode_identifier_spoof(scalar_text)",
                        spoof_expected,
                    )
                    append_bool_check(
                        "textmate.is_unicode_spoofing_char(scalar_text)",
                        spoofing_expected,
                    )
                    append_bool_check(
                        "textmate.is_ascii_letter(scalar_text)",
                        ascii_letter_expected,
                    )
                    append_bool_check(
                        "textmate.is_digit(scalar_text)",
                        digit_expected,
                    )
                    append_bool_check(
                        "textmate.is_space_char(scalar_text)",
                        space_expected,
                    )
                    append_bool_check(
                        "textmate.is_control_char(scalar_text)",
                        control_expected,
                    )
                    append_bool_check(
                        "textmate.ascii_non_identifier(scalar_text)",
                        ascii_nonid_expected,
                    )
                    append_bool_check(
                        "textmate.is_ascii_non_identifier_exact(scalar_text)",
                        exact_nonid_expected,
                    )
                    append_bool_check(
                        "textmate.is_operator_char(scalar_text)",
                        operator_expected,
                    )
                    append_bool_check(
                        "textmate.is_punctuation_char(scalar_text)",
                        punct_expected,
                    )
                else:
                    # Surrogates must be rejected at the byte/scalar
                    # construction boundary; no valid scalar string may exist.
                    lines.append("  set surrogate_rejected to no")
                    lines.append("  try")
                    lines.append(
                        "    set scalar_text to bytes_text(hex_decode(scalar_hex(cp)))"
                    )
                    lines.append("  catch surrogate_error")
                    lines.append("    set surrogate_rejected to yes")
                    lines.append("  end")
                    lines.append("  if not surrogate_rejected then")
                    lines.append("    set bad to bad + 1")
                    lines.append("  end")
                lines.append("  set cp to cp + 1")
                lines.append("end")
            lines.extend([
                "expect bad to be 0",
                f'print "UNICODE_CHUNK_OK {base} {end}"',
            ])
            chunk_path = os.path.join(native_dir, f"chunk_{chunk_index:02d}.rbl")
            with open(chunk_path, "w", encoding="utf-8") as handle:
                handle.write("\n".join(lines) + "\n")
            flat_path = os.path.join(native_dir, f"chunk_{chunk_index:02d}_flat.rbl")
            bundle_flat(chunk_path, flat_path)
            chunks.append((flat_path, base, end))

        # Per-chunk timeout is an anti-hang backstop; predicate correctness is
        # asserted per codepoint (`expect bad to be 0`), never inferred from
        # timing.
        workers = max(1, min(4, os.cpu_count() or 1))
        with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
            futures = {
                pool.submit(run_rbl_flat, path, native_dir, 1800): (path, base, end)
                for path, base, end in chunks
            }
            for future in concurrent.futures.as_completed(futures):
                path, base, end = futures[future]
                out, _ = future.result()
                check(f"UNICODE_CHUNK_OK {base} {end}" in out,
                      f"exhaustive predicate chunk {base}..{end} did not complete")

    print(
        "[PASS] exhaustive Unicode parity verified "
        f"(canonical artifact + 530 forbidden ranges, 729 invalid ranges, "
        f"676 letter ranges, {PAGE_COUNT} page flags per table, public validate_text and all "
        "scalar/char predicates over all host-representable scalars plus explicit surrogate "
        "byte-construction rejection)"
    )


try:
    main()
except SystemExit:
    raise
except Exception as exc:
    fail(f"unexpected error: {type(exc).__name__}: {exc}")
PY
