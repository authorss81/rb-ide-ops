#!/usr/bin/env bash
# Strict, fail-closed parser for textmate SHA-256 pin files.
# Usage: parse_textmate_pin_file <pin_file> <fail_function>
# Populates global associative array PIN_MAP[target]=digest and
# PIN_DEPLOYMENT_ONLY=1 when the exact "# deployment-only" marker is present.
# Rejects symlinks, CR/NUL-free malformed lines, non-lowercase digests, non-two-
# space separators, duplicates, non-canonical paths, and empty pin files.
parse_textmate_pin_file() {
  local pin_path="$1"
  local fail_fn="$2"
  local line digest target line_no=0
  [ -f "$pin_path" ] && [ ! -L "$pin_path" ] || "$fail_fn" "missing or symlinked pin file: $pin_path"
  declare -gA PIN_MAP=()
  PIN_DEPLOYMENT_ONLY=0
  while IFS= read -r line || [ -n "$line" ]; do
    line_no=$((line_no + 1))
    case "$line" in
      *$'\r'*) "$fail_fn" "pin file contains CR at line $line_no" ;;
    esac
    [ -n "$line" ] || continue
    case "$line" in
      \#*)
        if [ "$line" = "# deployment-only" ]; then
          if [ "$PIN_DEPLOYMENT_ONLY" -ne 0 ]; then
            "$fail_fn" "duplicate deployment-only marker in pin file"
          fi
          PIN_DEPLOYMENT_ONLY=1
        fi
        continue
        ;;
    esac
    if [[ ! "$line" =~ ^([0-9a-f]{64})\ \ ([^[:space:]]+)$ ]]; then
      "$fail_fn" "invalid pin entry at line $line_no: $line"
    fi
    digest="${BASH_REMATCH[1]}"
    target="${BASH_REMATCH[2]}"
    if [ "$target" != "modules/textmate.rbl" ]; then
      case "$target" in
        /*) ;;
        *) "$fail_fn" "non-canonical pin path at line $line_no: $target" ;;
      esac
      case "$target" in
        /|//*|*/|*/./*|*/../*|*//*|*/.|*/..|*$'\t'*|*' '*)
          "$fail_fn" "non-canonical pin path at line $line_no: $target"
          ;;
      esac
    fi
    if [ -n "${PIN_MAP[$target]+x}" ]; then
      "$fail_fn" "duplicate pin entry for $target"
    fi
    PIN_MAP["$target"]="$digest"
  done < "$pin_path"
  if [ "${#PIN_MAP[@]}" -eq 0 ]; then
    "$fail_fn" "pin file has no entries"
  fi
}
