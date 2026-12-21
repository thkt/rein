#!/bin/sh
set -eu
cd "$(dirname "$0")/.."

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
