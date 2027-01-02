#!/usr/bin/env python3
"""Generate rb_lsp_diag's Unicode 16 word-scalar range table/predicate/audit.

Single authoritative data source: CPython's pinned Unicode 16.0
`unicodedata.category`. A scalar is a word scalar iff its General_Category is
L* (letters), M* (marks), N* (numbers), or Pc (connector punctuation).

Outputs:
  * tests/fixtures/rb_lsp_diag_word_unicode16.json (independent fixture)
  * modules/rb_lsp_diag.rbl generated block between WORD markers
"""
from __future__ import annotations

import json
import unicodedata
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MODULE = ROOT / "modules" / "rb_lsp_diag.rbl"
FIXTURE = ROOT / "tests" / "fixtures" / "rb_lsp_diag_word_unicode16.json"
BEGIN = "  // BEGIN GENERATED UNICODE WORD TABLE AND PREDICATE"
END = "  // END GENERATED UNICODE WORD TABLE AND PREDICATE"


def is_word_cp(cp: int) -> bool:
    if 0xD800 <= cp <= 0xDFFF:
        return False
    cat = unicodedata.category(chr(cp))
    return cat[0] in ("L", "M", "N") or cat == "Pc"


def compute_ranges() -> list[list[int]]:
    ranges: list[list[int]] = []
    start: int | None = None
    prev = -1
    for cp in range(0x110000):
        if is_word_cp(cp):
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
    expected_version = "16.0.0"
    if unicodedata.unidata_version != expected_version:
        raise SystemExit(
            f"Expected Unicode {expected_version}, got {unicodedata.unidata_version}"
        )
    ranges = compute_ranges()
    FIXTURE.parent.mkdir(parents=True, exist_ok=True)
    FIXTURE.write_text(
        json.dumps(
            {
                "unicode_version": unicodedata.unidata_version,
                "description": (
                    "Exhaustive Unicode 16.0 word scalar ranges: General_Category "
                    "L*, M*, N*, and Pc, generated independently with CPython "
                    "unicodedata."
                ),
                "word_ranges": ranges,
            },
            separators=(",", ":"),
        )
        + "\n",
        encoding="utf-8",
        newline="\n",
    )

    lines: list[str] = [
        BEGIN,
        "  // Generated from CPython Unicode 16.0 unicodedata by",
        "  // tools/generate_rb_lsp_diag_word_unicode.py. Word scalars are exactly",
        "  // General_Category L*, M*, N*, and Pc. Do not hand-edit.",
        "  constant unicode_word_ranges_data to [",
    ]
    for i in range(0, len(ranges), 8):
        chunk = ranges[i : i + 8]
        lines.append("    " + ", ".join(f"[{a}, {b}]" for a, b in chunk) + ",")
    lines += [
        "  ]",
        "",
        "  to unicode_word_codepoint_ranges()",
        "    set uwcr_out to []",
        "    for each uwcr_range in unicode_word_ranges_data",
        "      append(\"uwcr_out\", [uwcr_range[0], uwcr_range[1]])",
        "    end",
        "    give uwcr_out",
        "  end",
        "",
        "  // Unicode 16.0 category-accurate word scalar classification (L*, M*, N*",
        "  // plus connector punctuation). Table generated from authoritative",
        "  // unicodedata and audited by unicode_word_codepoint_audit().",
        "  to is_unicode_word_codepoint(cp)",
        "    if is_finite_number(cp) == no then",
        "      give no",
        "    end",
        "    if cp != floor(cp) then",
        "      give no",
        "    end",
        "    if cp < 0 or cp > 1114111 then",
        "      give no",
        "    end",
        "    if cp < 128 then",
        "      if cp == 95 then",
        "        give yes",
        "      end",
        "      if cp >= 48 and cp <= 57 then",
        "        give yes",
        "      end",
        "      if cp >= 65 and cp <= 90 then",
        "        give yes",
        "      end",
        "      if cp >= 97 and cp <= 122 then",
        "        give yes",
        "      end",
        "      give no",
        "    end",
        "    set wc_low to 0",
        "    set wc_high to length(unicode_word_ranges_data) - 1",
        "    while wc_low <= wc_high",
        "      set wc_mid to floor((wc_low + wc_high) / 2)",
        "      set wc_item to unicode_word_ranges_data[wc_mid]",
        "      if cp < wc_item[0] then",
        "        set wc_high to wc_mid - 1",
        "      else",
        "        if cp > wc_item[1] then",
        "          set wc_low to wc_mid + 1",
        "        else",
        "          give yes",
        "        end",
        "      end",
        "    end",
        "    give no",
        "  end",
        "",
        "  // Exhaustive scalar differential audit: walks every scalar 0..1114111",
        "  // once, comparing the generated word range table against independently",
        "  // supplied expected ranges (tests/fixtures/rb_lsp_diag_word_unicode16.json).",
        "  to unicode_word_codepoint_audit(expected_ranges)",
        "    if type_of(expected_ranges) != \"list\" then",
        "      give { ok: no, mismatches: -1, scalars_checked: 0, ranges_checked: 0 }",
        "    end",
        "    if length(expected_ranges) > 4096 then",
        "      give { ok: no, mismatches: -1, scalars_checked: 0, ranges_checked: 0 }",
        "    end",
        "    set wca_prev to -1",
        "    set wca_expected_count to length(expected_ranges)",
        "    for each wca_range in expected_ranges",
        "      if type_of(wca_range) != \"list\" then",
        "        give { ok: no, mismatches: -1, scalars_checked: 0, ranges_checked: 0 }",
        "      end",
        "      if length(wca_range) != 2 then",
        "        give { ok: no, mismatches: -1, scalars_checked: 0, ranges_checked: 0 }",
        "      end",
        "      if type_of(wca_range[0]) != \"number\" or type_of(wca_range[1]) != \"number\" then",
        "        give { ok: no, mismatches: -1, scalars_checked: 0, ranges_checked: 0 }",
        "      end",
        "      if is_finite_number(wca_range[0]) == no or is_finite_number(wca_range[1]) == no then",
        "        give { ok: no, mismatches: -1, scalars_checked: 0, ranges_checked: 0 }",
        "      end",
        "      try",
        "        if wca_range[0] != floor(wca_range[0]) or wca_range[1] != floor(wca_range[1]) then",
        "          give { ok: no, mismatches: -1, scalars_checked: 0, ranges_checked: 0 }",
        "        end",
        "        if wca_range[0] < 0 or wca_range[1] > 1114111 then",
        "          give { ok: no, mismatches: -1, scalars_checked: 0, ranges_checked: 0 }",
        "        end",
        "        if wca_range[0] > wca_range[1] or wca_range[0] <= wca_prev then",
        "          give { ok: no, mismatches: -1, scalars_checked: 0, ranges_checked: 0 }",
        "        end",
        "      catch e",
        "        give { ok: no, mismatches: -1, scalars_checked: 0, ranges_checked: 0 }",
        "      end",
        "      set wca_prev to wca_range[1]",
        "    end",
        "    set wca_table_count to length(unicode_word_ranges_data)",
        "    set wca_ri to 0",
        "    set wca_ti to 0",
        "    set wca_block to 0",
        "    set wca_checked to 0",
        "    set wca_mismatches to 0",
        "    while wca_block < 17",
        "      set wca_cp to wca_block * 65536",
        "      set wca_limit to wca_cp + 65535",
        "      if wca_limit > 1114111 then",
        "        set wca_limit to 1114111",
        "      end",
        "      while wca_cp <= wca_limit",
        "        while wca_ri < wca_expected_count and wca_cp > expected_ranges[wca_ri][1]",
        "          set wca_ri to wca_ri + 1",
        "        end",
        "        set wca_expected to no",
        "        if wca_ri < wca_expected_count then",
        "          if wca_cp >= expected_ranges[wca_ri][0] then",
        "            set wca_expected to yes",
        "          end",
        "        end",
        "        while wca_ti < wca_table_count and wca_cp > unicode_word_ranges_data[wca_ti][1]",
        "          set wca_ti to wca_ti + 1",
        "        end",
        "        set wca_actual to no",
        "        if wca_ti < wca_table_count then",
        "          if wca_cp >= unicode_word_ranges_data[wca_ti][0] then",
        "            set wca_actual to yes",
        "          end",
        "        end",
        "        if wca_actual != wca_expected then",
        "          set wca_mismatches to wca_mismatches + 1",
        "        end",
        "        set wca_checked to wca_checked + 1",
        "        set wca_cp to wca_cp + 1",
        "      end",
        "      set wca_block to wca_block + 1",
        "    end",
        "    set wca_ok to no",
        "    if wca_mismatches == 0 then",
        "      set wca_ok to yes",
        "    end",
        "    give { ok: wca_ok, mismatches: wca_mismatches, scalars_checked: wca_checked, ranges_checked: wca_expected_count }",
        "  end",
        END,
    ]
    generated = "\n".join(lines) + "\n"

    src = MODULE.read_text(encoding="utf-8")
    # Prefer existing generated markers so reruns are idempotent and do not
    # accumulate duplicate BEGIN/END marker comments.
    start = src.find(BEGIN)
    if start >= 0:
        end_pos = src.find(END, start)
        if end_pos < 0:
            raise SystemExit("Found WORD begin marker without end marker")
        end = end_pos + len(END)
    else:
        start_marker = "  // Unicode 16.0 category-accurate word scalar classification"
        end_marker = "  to word_position_is_unicode(bytes, pos)"
        start = src.find(start_marker)
        end = src.find(end_marker)
        if start < 0 or end < 0 or end <= start:
            raise SystemExit("Could not locate word predicate block in module")
    new_src = src[:start] + generated.rstrip("\n") + "\n\n" + src[end:].lstrip("\n")
    MODULE.write_text(new_src, encoding="utf-8", newline="\n")
    print(f"Generated {len(ranges)} word ranges; fixture={FIXTURE}")


if __name__ == "__main__":
    main()
