namespace TestTimeout

def bunDefault : Nat := 5000

structure Run where
  timeoutFlag : Option Nat
  processDefault : Option Nat
  freshGlobalPerFile : Bool
  firstFile : Bool
deriving DecidableEq, Repr

structure Placement where
  file : Option Nat
  test : Option Nat
deriving DecidableEq, Repr

def visibleProcessDefault (run : Run) : Option Nat :=
  if run.freshGlobalPerFile || run.firstFile then run.processDefault else none

def effectiveBunTimeout (run : Run) (placed : Placement) : Nat :=
  match placed.test, placed.file, visibleProcessDefault run, run.timeoutFlag with
  | some own, _, _, _ => own
  | none, some declared, _, _ => declared
  | none, none, some loaded, _ => loaded
  | none, none, none, some given => given
  | none, none, none, none => bunDefault

theorem test_placement_ignores_run (a b : Run) (file : Option Nat) (own : Nat) :
    effectiveBunTimeout a ⟨file, some own⟩ = effectiveBunTimeout b ⟨file, some own⟩ := by
  simp [effectiveBunTimeout]

theorem file_placement_ignores_run (a b : Run) (declared : Nat) (test : Option Nat) :
    effectiveBunTimeout a ⟨some declared, test⟩ = effectiveBunTimeout b ⟨some declared, test⟩ := by
  cases test <;> simp [effectiveBunTimeout]

def noRunOverride (run : Run) : Prop := run.timeoutFlag = none ∧ run.processDefault = none

theorem plain_runs_agree
    (a b : Run) (placed : Placement) (ha : noRunOverride a) (hb : noRunOverride b) :
    effectiveBunTimeout a placed = effectiveBunTimeout b placed := by
  obtain ⟨fa, oa⟩ := ha
  obtain ⟨fb, ob⟩ := hb
  cases hfile : placed.file <;> cases htest : placed.test <;>
    simp [effectiveBunTimeout, visibleProcessDefault, fa, oa, fb, ob, hfile, htest]

theorem script_timeout_flag_differs_from_direct_run :
    effectiveBunTimeout ⟨some 300000, none, true, true⟩ ⟨none, none⟩ = 300000 ∧
    effectiveBunTimeout ⟨none, none, true, true⟩ ⟨none, none⟩ = 5000 := by decide

theorem process_default_expires_after_first_shared_file :
    effectiveBunTimeout ⟨none, some 300000, false, true⟩ ⟨none, none⟩ = 300000 ∧
    effectiveBunTimeout ⟨none, some 300000, false, false⟩ ⟨none, none⟩ = 5000 := by decide

def mutationRun (run : Run) : Run := { run with timeoutFlag := some (3 * bunDefault) }

theorem mutation_gives_no_extra_time_to_file_placement
    (run : Run) (declared : Nat) (test : Option Nat) :
    effectiveBunTimeout (mutationRun run) ⟨some declared, test⟩ =
      effectiveBunTimeout run ⟨some declared, test⟩ :=
  file_placement_ignores_run _ _ _ _

theorem mutation_gives_no_extra_time_to_test_placement
    (run : Run) (file : Option Nat) (own : Nat) :
    effectiveBunTimeout (mutationRun run) ⟨file, some own⟩ =
      effectiveBunTimeout run ⟨file, some own⟩ :=
  test_placement_ignores_run _ _ _ _

theorem mutation_triples_the_default (run : Run) (h : visibleProcessDefault run = none) :
    effectiveBunTimeout (mutationRun run) ⟨none, none⟩ = 3 * bunDefault := by
  have h' : visibleProcessDefault (mutationRun run) = none := by
    simpa [visibleProcessDefault, mutationRun] using h
  unfold effectiveBunTimeout
  rw [h']
  rfl

end TestTimeout
