#!/bin/sh
set -eu
cd "$(dirname "$0")/.."

# Compare the inventory as a multiset so duplicate rows also fail.
actual=$(for file in src/*.ts; do basename "$file" .ts; done | LC_ALL=C sort)
listed=$(awk -F '|' '/^\| [a-z][a-z-]*(, [a-z-]+)* \|/ { print $2 }' docs/invariants.md |
  tr -d ' ' | tr ',' '\n' | LC_ALL=C sort)
if [ "$actual" != "$listed" ]; then
  echo 'src と docs/invariants.md の一覧が一致しません' >&2
  printf 'src:\n%s\n索引:\n%s\n' "$actual" "$listed" >&2
  exit 1
fi
for test in $(awk -F '|' '/^\| [a-z][a-z-]*(, [a-z-]+)* \|/ { print $5 }' docs/invariants.md | tr ',' ' '); do
  [ -f "tests/$test.test.ts" ] || { echo "テストがありません: $test" >&2; exit 1; }
done

result=$(z3 proofs/RecordPublication.smt2)
expected='sat
unsat
unsat
sat
unsat
unsat'
if [ "$result" != "$expected" ]; then
  echo "RecordPublication の検査結果が想定と異なります: $result" >&2
  exit 1
fi
