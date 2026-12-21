#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

lean=(lean +leanprover/lean4:v4.36.0 -DwarningAsError=true)
for file in proofs/*.lean; do
  echo "Checking $file"
  case "$file" in
    proofs/Selection.lean)
      "${lean[@]}" --run "$file" | bun scripts/check-selection.ts ;;
    proofs/Verification.lean)
      "${lean[@]}" --run "$file" | bun scripts/check-verification.ts ;;
    *)
      "${lean[@]}" "$file" ;;
  esac
done
