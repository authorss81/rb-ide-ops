#!/usr/bin/env bash
# =============================================================================
# ops-core/verify.sh — Tooling & IDE Verification Gate
# Usage: ops-core/verify.sh <component> [target_repo]
# =============================================================================

set -euo pipefail

TARGET="${1:-all}"
IDE_DIR="${2:-../target-repo}"

echo "=== IDE Delta Gate: $TARGET ==="
[ -d "$IDE_DIR" ] || { echo "[FAIL] Missing ide repo at $IDE_DIR" >&2; exit 2; }
[ -d "$IDE_DIR/$TARGET" ] || { echo "[FAIL] Missing component directory $IDE_DIR/$TARGET" >&2; exit 3; }
if git -C "$IDE_DIR" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    NEW_RB=$( { git -C "$IDE_DIR" ls-files --others --exclude-standard -- "*.rb" "**/*.rb"; git -C "$IDE_DIR" diff --cached --name-only --diff-filter=A -- "*.rb" "**/*.rb"; } 2>/dev/null || true )
    if [ -n "$NEW_RB" ]; then
        echo "[FAIL] Newly created .rb file(s) detected — rename to .rbl (never create new .rb files):" >&2
        echo "$NEW_RB" >&2
        exit 9
    fi
fi
echo "[PASS] IDE component '$TARGET' layout check passed."
