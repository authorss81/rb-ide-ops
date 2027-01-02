// Root smoke runner for the rb-lsp-diag component.
// Run with: rb run run_tests.rb
// Full suites live in tests/rb-lsp-diag_test.rbl (run with `rb test`).

import rb_lsp_diag
import rb_lsp_diag_theorems

set src to "let 😀 = 1\nset café to 😀"
set errors to [
  { line: 2, column: 5, length: 4, code: "RB002", severity: "warning", message: "Unknown variable café", hint: "" }
]
set mapped to rb_lsp_diag.map_compiler_errors(errors, src)
expect length(mapped) to be 1
expect mapped[0].range.start.line to be 1
expect mapped[0].range.start.character to be 4
expect rb_lsp_diag_theorems.diagnostic_record_well_formed(mapped[0], src) to be yes

// Malformed JSON and over-limit sources fail closed.
expect rb_lsp_diag.diagnostics_from_json("{not json", src) to be nothing
set huge to ""
set i to 0
while i < 70000
  set huge to huge + "a"
  set i to i + 1
end
expect rb_lsp_diag.is_source_within_limit(huge) to be no
expect length(rb_lsp_diag.split_lines(huge)) to be 0
expect rb_lsp_diag.map_compiler_errors(errors, huge) to be nothing
// Publication entry points fail closed instead of emitting an empty clear.
expect rb_lsp_diag.publish_params("file:///tmp/ok.rbl", errors, huge, 1) to be nothing
expect rb_lsp_diag.publish_notification("file:///tmp/ok.rbl", errors, huge, 1) to be nothing
expect rb_lsp_diag.publish_notification_json("file:///tmp/ok.rbl", errors, huge, 1) to be nothing
expect rb_lsp_diag.publish_params("file:///tmp/ok.rbl", errors, nothing, 1) to be nothing
expect rb_lsp_diag.publish_notification_json("file:///tmp/ok.rbl", errors, 42, 1) to be nothing

// Canonical URI validation and control-character stripping.
expect rb_lsp_diag.is_valid_uri("file:///tmp/ok.rbl") to be yes
expect rb_lsp_diag.is_valid_uri("file:///tmp/../secret.rbl") to be no
expect rb_lsp_diag.is_valid_uri("file:///tmp/%2E%2E/secret.rbl") to be no
expect rb_lsp_diag.sanitize_uri("https://example.com/a?x=1") to be ""
expect rb_lsp_diag.publish_params("https://example.com/a?x=1", errors, src, 1) to be nothing
expect rb_lsp_diag.publish_notification_json("https://example.com/a?x=1", errors, src, 1) to be nothing
set bidi to json_parse("\"\\u202e\"")
set tag_char to json_parse("\"\\udb40\\udc01\"")
set line_sep to json_parse("\"\\u2028\"")
set para_sep to json_parse("\"\\u2029\"")
expect rb_lsp_diag.strip_forbidden_characters("A" + bidi + tag_char + "B") to be "AB"
expect rb_lsp_diag.strip_forbidden_characters("A" + line_sep + "B" + para_sep + "C") to be "ABC"

// Forged indexed offsets cannot produce impossible ranges.
set forged to { ascii: no, offsets: [0, 1000000000000000] }
set span to rb_lsp_diag.utf16_span_offsets_indexed("a", forged, 0, 1)
expect span.start to be 0
expect span.finish to be 1
set range_value to rb_lsp_diag.error_range_in_lines_with_indices({ line: 1, column: 1, length: 1 }, ["a"], [forged])
expect range_value.finish.character to be 1

// advance_position stays within LSP-safe bounds.
set advanced to rb_lsp_diag.advance_position(["abc", "de"], 9007199254740991, 9007199254740991, 0)
expect advanced.line to be 1
expect advanced.character to be 0

// Wire serialization is bounded and emits LSP `end` positions.
set encoded to rb_lsp_diag.publish_notification_json("file:///tmp/ok.rbl", errors, src, 1)
set parsed to json_parse(encoded)
expect parsed.method to be "textDocument/publishDiagnostics"
expect parsed.params.uri to be "file:///tmp/ok.rbl"
expect length(parsed.params.diagnostics) to be 1
expect text.contains(encoded, "\"end\":") to be yes
