-- Check with: lean +leanprover/lean4:v4.36.0 proofs/TestTimeout.lean
-- Which timeout a Bun test gets, by where the timeout is written and how bun test was started.
-- The resolution order is an assumption about Bun, observed on Bun 1.4.5.
-- tests/bun-timeout.test.ts pins the part of it that rein relies on.
-- The theorems are consequences of that order. They say nothing about rein's code:
-- that rein keeps --timeout out of testArgs and bunArgs is checked by tests/batch.test.ts.
namespace TestTimeout

def bunDefault : Nat := 5000

-- How bun test was started.
structure Run where
  -- --timeout on the command line or in BUN_OPTIONS.
  flag : Option Nat
  -- setDefaultTimeout called once per process: by a preload,
  -- or by a shared module when it is first imported.
  once : Option Nat
  -- --isolate or --parallel: each file gets a fresh global.
  isolated : Bool
  -- The file is the first one of its process.
  first : Bool
deriving DecidableEq, Repr

-- Where a test file and a test write their own timeout.
structure Placement where
  -- setDefaultTimeout called while the body of the test file runs,
  -- directly or through a function the body calls.
  file : Option Nat
  -- The timeout given to the test itself.
  test : Option Nat
deriving DecidableEq, Repr

-- A call made once per process reaches the first file only,
-- unless each file gets a fresh global.
def onceSeen (run : Run) : Option Nat :=
  if run.isolated || run.first then run.once else none

def effective (run : Run) (placed : Placement) : Nat :=
  match placed.test, placed.file, onceSeen run, run.flag with
  | some own, _, _, _ => own
  | none, some declared, _, _ => declared
  | none, none, some loaded, _ => loaded
  | none, none, none, some given => given
  | none, none, none, none => bunDefault

-- 1. A timeout written in the test file does not depend on how bun test was started.

theorem test_placement_ignores_run (a b : Run) (file : Option Nat) (own : Nat) :
    effective a ⟨file, some own⟩ = effective b ⟨file, some own⟩ := by
  simp [effective]

theorem file_placement_ignores_run (a b : Run) (declared : Nat) (test : Option Nat) :
    effective a ⟨some declared, test⟩ = effective b ⟨some declared, test⟩ := by
  cases test <;> simp [effective]

-- 2. With no timeout in any flag and no call made once per process, every run gives
-- every test the same timeout, wherever the timeout is written.

def plain (run : Run) : Prop := run.flag = none ∧ run.once = none

theorem plain_runs_agree (a b : Run) (placed : Placement) (ha : plain a) (hb : plain b) :
    effective a placed = effective b placed := by
  obtain ⟨fa, oa⟩ := ha
  obtain ⟨fb, ob⟩ := hb
  cases hfile : placed.file <;> cases htest : placed.test <;>
    simp [effective, onceSeen, fa, oa, fb, ob, hfile, htest]

-- 3. The two placements that depend on the run.

-- A flag: the script passes --timeout, a direct bun test does not.
example : effective ⟨some 300000, none, true, true⟩ ⟨none, none⟩ = 300000 ∧
          effective ⟨none, none, true, true⟩ ⟨none, none⟩ = 5000 := by decide

-- A call made once per process: the second file of one process falls back to the default.
example : effective ⟨none, some 300000, false, true⟩ ⟨none, none⟩ = 300000 ∧
          effective ⟨none, some 300000, false, false⟩ ⟨none, none⟩ = 5000 := by decide

-- 4. mutation adds a flag of three times the default and changes nothing else.
-- A timeout written in the test file gets no extra time; a test with none gets the flag.

def mutationRun (run : Run) : Run := { run with flag := some (3 * bunDefault) }

theorem mutation_gives_no_extra_time_to_file_placement
    (run : Run) (declared : Nat) (test : Option Nat) :
    effective (mutationRun run) ⟨some declared, test⟩ = effective run ⟨some declared, test⟩ :=
  file_placement_ignores_run _ _ _ _

theorem mutation_gives_no_extra_time_to_test_placement
    (run : Run) (file : Option Nat) (own : Nat) :
    effective (mutationRun run) ⟨file, some own⟩ = effective run ⟨file, some own⟩ :=
  test_placement_ignores_run _ _ _ _

theorem mutation_triples_the_default (run : Run) (h : onceSeen run = none) :
    effective (mutationRun run) ⟨none, none⟩ = 3 * bunDefault := by
  have h' : onceSeen (mutationRun run) = none := by
    simpa [onceSeen, mutationRun] using h
  unfold effective
  rw [h']
  rfl

end TestTimeout
