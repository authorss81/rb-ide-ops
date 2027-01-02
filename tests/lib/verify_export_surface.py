#!/usr/bin/env python3
"""Strict, fail-closed export-surface verifier for modules/textmate.rbl.

Checks the exact public symbol allowlist and arities, canonical export syntax,
absence of duplicate definitions/exports, and that every internal ``*_core``
helper remains private and is referenced by at least one caller.
"""
import re
import sys
from pathlib import Path

EXPECTED = {
    "max_input_length": 0, "max_render_length": 0, "max_token_count": 0,
    "execution_contract": 0, "malformed_utf8_policy": 0,
    "keywords": 0, "is_text_value": 1, "is_list_value": 1,
    "is_integer_value": 1, "is_keyword": 1, "first_char": 1, "char_at": 2,
    "slice": 3, "contains_nul": 1, "hex_nibble": 1, "hex_byte_at": 2,
    "is_invalid_scalar_codepoint": 1, "char_codepoint": 1,
    "is_unicode_letter_codepoint": 1, "validate_text": 1,
    "ensure_valid_text": 1, "is_valid_text": 1, "is_ascii_letter": 1,
    "is_digit": 1, "is_space_char": 1, "is_line_terminator_char": 1,
    "trim_line_validated": 1,
    "trim_line": 1, "is_control_char": 1, "ascii_non_identifier": 1,
    "unicode_identifier_forbidden_codepoint": 1,
    "is_unicode_forbidden_char": 1, "is_unicode_identifier_spoof": 1,
    "unicode_identifier_forbidden": 0,
    "unicode_identifier_forbidden_ranges": 0,
    "is_unicode_spoofing_char": 1, "is_ascii_non_identifier_exact": 1,
    "is_identifier_start": 1, "is_identifier_part": 1,
    "is_identifier_validated": 1, "is_identifier": 1, "is_number": 1,
    "is_operator_char": 1, "is_punctuation_char": 1,
    "html_control_table": 0, "hex_digit_char": 1, "frame_ok_payload": 1,
    "unframe_ok_payload": 1, "html_escape": 1, "html_escape_checked": 1,
    "json_control_table": 0, "json_escape_char": 1, "json_escape": 1,
    "json_escape_checked": 1, "highlight_token": 1, "is_comment": 1,
    "scan_interpolation_end_validated": 2, "scan_interpolation_end": 2,
    "simple_interpolation_stop_validated": 2,
    "simple_interpolation_stop": 2,
    "has_nonempty_interpolation_body_validated": 3,
    "has_nonempty_interpolation_body": 3,
    "has_balanced_interpolation_content_validated": 3,
    "has_balanced_interpolation_content": 3,
    "is_string_literal": 1, "interpolation_name_validated": 3,
    "interpolation_name": 3, "find_interpolation_spans_validated": 1,
    "find_interpolation_spans": 1, "find_interpolations_validated": 1,
    "find_interpolations": 1, "has_interpolation_span": 1,
    "has_interpolation": 1, "is_interpolation_atom": 1,
    "interpolate_checked": 3, "interpolate": 3,
    "interpolate_html_checked": 3, "interpolate_html": 3,
    "interpolate_json_checked": 3, "interpolate_json": 3, "extend_list": 2,
    "encode_token": 2, "is_valid_token_value": 1, "token_scope": 1,
    "token_text": 1, "lex_string_validated": 2, "lex_string": 2,
    "lex_line": 1, "classify_token": 1, "is_known_scope": 1,
    "render_tokens_html": 1, "render_tokens_json": 1,
}


def fail(msg):
    print("[FAIL] export surface: " + msg, file=sys.stderr)
    raise SystemExit(1)


def main():
    if len(sys.argv) != 2:
        fail("usage: verify_export_surface.py <module.rbl>")
    raw = Path(sys.argv[1]).read_bytes()
    if raw.startswith(b"\xef\xbb\xbf"):
        fail("module contains UTF-8 BOM")
    if b"\r" in raw:
        fail("module contains CR bytes")
    if b"\x00" in raw:
        fail("module contains NUL bytes")
    try:
        source = raw.decode("utf-8", "strict")
    except UnicodeDecodeError:
        fail("module is not valid UTF-8")

    export_lines = []
    for lineno, line in enumerate(source.splitlines(), 1):
        if line.startswith("export"):
            if not re.fullmatch(r"export [A-Za-z_][A-Za-z0-9_]*(?:, [A-Za-z_][A-Za-z0-9_]*)*", line):
                fail(f"malformed export directive at line {lineno}: {line!r}")
            export_lines.append((lineno, line))
        elif line.startswith("to ") or line.startswith("constant "):
            if not re.match(r"^(?:to [A-Za-z_][A-Za-z0-9_]*\([^)]*\)|constant [A-Za-z_][A-Za-z0-9_]* to )$", line):
                # Definition lines are checked structurally below; only reject
                # malformed export-like declarations here.
                if re.match(r"^to\b", line) is None and re.match(r"^constant\b", line) is None:
                    fail(f"malformed declaration at line {lineno}: {line!r}")
    if len(export_lines) != 1:
        fail(f"expected exactly one export directive, found {len(export_lines)}")
    export_text = export_lines[0][1]
    exported = export_text[len("export "):].split(", ")
    if len(exported) != len(set(exported)):
        fail("duplicate exported name")
    if "all" in exported:
        fail("export all is forbidden")
    if set(exported) != set(EXPECTED):
        missing = sorted(set(EXPECTED) - set(exported))
        extra = sorted(set(exported) - set(EXPECTED))
        fail(f"export allowlist mismatch (missing={missing}, extra={extra})")

    defs = {}
    def_lines = {}
    for lineno, line in enumerate(source.splitlines(), 1):
        match = re.fullmatch(r"to ([A-Za-z_][A-Za-z0-9_]*)\(([^)]*)\)", line)
        if match is None:
            continue
        name, args = match.groups()
        if name in defs:
            fail(f"duplicate function definition: {name}")
        if args.strip() == "":
            arity = 0
            params = []
        else:
            params = [p.strip() for p in args.split(",")]
            if any(not re.fullmatch(r"[a-z][a-z0-9_]*", p) for p in params):
                fail(f"non-canonical parameter list for {name}: {args!r}")
            if len(params) != len(set(params)):
                fail(f"duplicate parameter in {name}: {args!r}")
            arity = len(params)
        defs[name] = arity
        def_lines[name] = lineno

    for name in exported:
        if name not in defs:
            fail(f"exported name has no top-level definition: {name}")
        if defs[name] != EXPECTED[name]:
            fail(f"exported arity mismatch for {name}: {defs[name]} != {EXPECTED[name]}")
        if name.startswith("_") or name.endswith("_core") or name.endswith("_internal") or name.endswith("_trusted") or name.startswith("tm_") or "_unchecked" in name:
            fail(f"internal helper exported: {name}")

    core_helpers = sorted(n for n in defs if n.endswith("_core"))
    if not core_helpers:
        fail("no internal *_core helpers found")
    for helper in core_helpers:
        if helper in exported:
            fail(f"internal *_core helper exported: {helper}")
        references = len(re.findall(r"(?<![A-Za-z0-9_])" + re.escape(helper) + r"(?![A-Za-z0-9_])", source))
        # One definition line plus at least one call site.
        if references < 2:
            fail(f"internal *_core helper has no call site: {helper}")

    # Every non-exported top-level helper must not be reachable via export all.
    if re.search(r"(?m)^export\s+all\b", source):
        fail("export all detected")
    print(f"[PASS] export surface exact ({len(exported)} public symbols, {len(core_helpers)} private *_core helpers)")


if __name__ == "__main__":
    main()
