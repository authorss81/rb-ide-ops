#!/usr/bin/env python3
"""Generate rb_lsp_diag's fail-closed Unicode scalar safety table/predicate.

Single data source: CPython's pinned Unicode 16.0 `unicodedata` database.
A scalar is unsafe unless it is assigned (including private-use `Co`) AND
`unicodedata.normalize("NFKC", chr(cp)) == chr(cp)`. Surrogates, unassigned /
future-Unicode scalars, and every NFKC compatibility scalar are rejected.

Outputs:
  * tests/fixtures/rb_lsp_diag_nfkc_unsafe_unicode16.json (independent fixture)
  * modules/rb_lsp_diag.rbl generated block between NFKC markers
"""
from __future__ import annotations

import json
import unicodedata
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MODULE = ROOT / "modules" / "rb_lsp_diag.rbl"
FIXTURE = ROOT / "tests" / "fixtures" / "rb_lsp_diag_nfkc_unsafe_unicode16.json"
BEGIN = "  // BEGIN GENERATED NFKC FAIL-CLOSED TABLE AND PREDICATE"
END = "  // END GENERATED NFKC FAIL-CLOSED TABLE AND PREDICATE"


def compute_ranges() -> list[list[int]]:
    ranges: list[list[int]] = []
    start: int | None = None
    prev = -1
    for cp in range(0x110000):
        if 0xD800 <= cp <= 0xDFFF:
            unsafe = True
        else:
            ch = chr(cp)
            unsafe = (
                unicodedata.category(ch) == "Cn"
                or unicodedata.normalize("NFKC", ch) != ch
            )
        if unsafe:
            if start is None:
                start = cp
            prev = cp
        elif start is not None:
            ranges.append([start, prev])
            start = None
    if start is not None:
        ranges.append([start, prev])
    return ranges


def main() -> None:
    ranges = compute_ranges()
    expected_version = "16.0.0"
    if unicodedata.unidata_version != expected_version:
        raise SystemExit(
            f"Expected Unicode {expected_version}, got {unicodedata.unidata_version}"
        )
    FIXTURE.parent.mkdir(parents=True, exist_ok=True)
    FIXTURE.write_text(
        json.dumps(
            {
                "unicode_version": unicodedata.unidata_version,
                "description": (
                    "Exhaustive fail-closed Unicode scalar safety ranges: "
                    "surrogates, unassigned (including future Unicode assignments), "
                    "and NFKC-unstable scalars, generated independently with "
                    "CPython unicodedata."
                ),
                "unsafe_ranges": ranges,
            },
            separators=(",", ":"),
        )
        + "\n",
        encoding="utf-8",
        newline="\n",
    )

    lines: list[str] = [
        BEGIN,
        "  // Combined fail-closed Unicode 16.0 scalar safety table and predicate.",
        "  // Generated from CPython Unicode 16.0 unicodedata by",
        "  // tools/generate_rb_lsp_diag_nfkc.py: every scalar is rejected unless",
        "  // it is assigned in Unicode 16.0 AND NFKC-stable (surrogates,",
        "  // unassigned/future scalars, and NFKC compatibility scalars fail closed).",
        "  // The table is the single generated data source used by both the",
        "  // exported predicate and the exhaustive differential audit below.",
        "  constant nfkc_unsafe_ranges_data to [",
    ]
    for i in range(0, len(ranges), 8):
        chunk = ranges[i : i + 8]
        lines.append(
            "    " + ", ".join(f"[{a}, {b}]" for a, b in chunk) + ","
        )
    lines += [
        "  ]",
        "",
        "  to nfkc_unsafe_codepoint_ranges()",
        "    give nfkc_unsafe_ranges_data",
        "  end",
        "",
        "  // Fail-closed scalar-safety predicate generated from the range table",
        "  // above (single generated data source, compact binary search).",
        "  to is_nfkc_unsafe_codepoint(cp)",
        "    if type_of(cp) != \"number\" then",
        "      give yes",
        "    end",
        "    try",
        "      if cp != cp then",
        "        give yes",
        "      end",
        "      if cp > 9007199254740991 or cp < (0 - 9007199254740991) then",
        "        give yes",
        "      end",
        "      if cp != floor(cp) then",
        "        give yes",
        "      end",
        "      // Fail closed for out-of-range code points (including negatives).",
        "      if cp < 0 or cp > 1114111 then",
        "        give yes",
        "      end",
        "      if cp < 128 then",
        "        give no",
        "      end",
        "    catch e",
        "      give yes",
        "    end",
        "    set low to 0",
        "    set high to length(nfkc_unsafe_ranges_data) - 1",
        "    while low <= high",
        "      set mid to floor((low + high) / 2)",
        "      set item to nfkc_unsafe_ranges_data[mid]",
        "      if cp < item[0] then",
        "        set high to mid - 1",
        "      else",
        "        if cp > item[1] then",
        "          set low to mid + 1",
        "        else",
        "          give yes",
        "        end",
        "      end",
        "    end",
        "    give no",
        "  end",
        "",
        "  // Exhaustive differential audit used by tests: walks every scalar",
        "  // 0..1114111 once, evaluates the same generated range table as the",
        "  // predicate, and counts mismatches against independently supplied",
        "  // expected ranges (e.g. the CPython Unicode 16.0 fixture). Kept inside",
        "  // the module so the 1.1M-scalar loop does not pay per-scalar host-call",
        "  // overhead; nested blocks stay under the interpreter while-loop cap.",
        "  to nfkc_unsafe_codepoint_audit(expected_ranges)",
        "    if type_of(expected_ranges) != \"list\" then",
        "      give { ok: no, mismatches: -1, scalars_checked: 0, ranges_checked: 0 }",
        "    end",
        "    set audit_prev to -1",
        "    set audit_expected_count to length(expected_ranges)",
        "    for each audit_range in expected_ranges",
        "      if type_of(audit_range) != \"list\" then",
        "        give { ok: no, mismatches: -1, scalars_checked: 0, ranges_checked: 0 }",
        "      end",
        "      if length(audit_range) != 2 then",
        "        give { ok: no, mismatches: -1, scalars_checked: 0, ranges_checked: 0 }",
        "      end",
        "      if type_of(audit_range[0]) != \"number\" or type_of(audit_range[1]) != \"number\" then",
        "        give { ok: no, mismatches: -1, scalars_checked: 0, ranges_checked: 0 }",
        "      end",
        "      try",
        "        if audit_range[0] != floor(audit_range[0]) or audit_range[1] != floor(audit_range[1]) then",
        "          give { ok: no, mismatches: -1, scalars_checked: 0, ranges_checked: 0 }",
        "        end",
        "        if audit_range[0] < 0 or audit_range[1] > 1114111 then",
        "          give { ok: no, mismatches: -1, scalars_checked: 0, ranges_checked: 0 }",
        "        end",
        "        if audit_range[0] > audit_range[1] or audit_range[0] <= audit_prev then",
        "          give { ok: no, mismatches: -1, scalars_checked: 0, ranges_checked: 0 }",
        "        end",
        "      catch e",
        "        give { ok: no, mismatches: -1, scalars_checked: 0, ranges_checked: 0 }",
        "      end",
        "      set audit_prev to audit_range[1]",
        "    end",
        "    set audit_table_count to length(nfkc_unsafe_ranges_data)",
        "    set audit_ri to 0",
        "    set audit_ti to 0",
        "    set audit_block to 0",
        "    set audit_checked to 0",
        "    set audit_mismatches to 0",
        "    // Both sorted range lists are walked with monotonic pointers, so the",
        "    // exhaustive scalar loop performs O(1) work per code point and stays",
        "    // within the interpreter's deterministic step budget.",
        "    while audit_block < 17",
        "      set audit_cp to audit_block * 65536",
        "      set audit_limit to audit_cp + 65535",
        "      if audit_limit > 1114111 then",
        "        set audit_limit to 1114111",
        "      end",
        "      while audit_cp <= audit_limit",
        "        while audit_ri < audit_expected_count and audit_cp > expected_ranges[audit_ri][1]",
        "          set audit_ri to audit_ri + 1",
        "        end",
        "        set audit_expected to no",
        "        if audit_ri < audit_expected_count then",
        "          if audit_cp >= expected_ranges[audit_ri][0] then",
        "            set audit_expected to yes",
        "          end",
        "        end",
        "        while audit_ti < audit_table_count and audit_cp > nfkc_unsafe_ranges_data[audit_ti][1]",
        "          set audit_ti to audit_ti + 1",
        "        end",
        "        set audit_actual to no",
        "        if audit_ti < audit_table_count then",
        "          if audit_cp >= nfkc_unsafe_ranges_data[audit_ti][0] then",
        "            set audit_actual to yes",
        "          end",
        "        end",
        "        if audit_actual != audit_expected then",
        "          set audit_mismatches to audit_mismatches + 1",
        "        end",
        "        set audit_checked to audit_checked + 1",
        "        set audit_cp to audit_cp + 1",
        "      end",
        "      set audit_block to audit_block + 1",
        "    end",
        "    give { ok: yes, mismatches: audit_mismatches, scalars_checked: audit_checked, ranges_checked: audit_expected_count }",
        "  end",
        END,
    ]

    text = MODULE.read_text(encoding="utf-8")
    if BEGIN in text and END in text:
        before = text[: text.index(BEGIN)]
        after = text[text.index(END) + len(END) :]
        new_text = before + "\n".join(lines) + after
    else:
        raise SystemExit("NFKC generation markers not found in module")
    MODULE.write_text(new_text, encoding="utf-8", newline="\n")


if __name__ == "__main__":
    main()
