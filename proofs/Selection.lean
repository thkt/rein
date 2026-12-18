namespace BunSelection

variable {Path : Type}

def withExplicitInputs (prior : Option (List Path)) : List Path → Option (List Path)
  | [] => prior
  | p :: ps => withExplicitInputs (some (p :: prior.getD [])) ps

theorem missing_iff (prior : Option (List Path)) (explicit : List Path) :
    withExplicitInputs prior explicit = none ↔ prior = none ∧ explicit = [] := by
  induction explicit generalizing prior with
  | nil => simp [withExplicitInputs]
  | cons p ps ih => simp [withExplicitInputs, ih]

theorem reaches_iff (prior : Option (List Path)) (explicit : List Path) (p : Path) :
    p ∈ (withExplicitInputs prior explicit).getD [] ↔ p ∈ prior.getD [] ∨ p ∈ explicit := by
  induction explicit generalizing prior with
  | nil => simp [withExplicitInputs]
  | cons x xs ih =>
    rw [withExplicitInputs, ih]
    simp [or_comm, or_left_comm, or_assoc]

theorem adding_explicit_inputs_twice_preserves_reach
    (prior : Option (List Path)) (explicit : List Path) (p : Path) :
    (p ∈ explicit ∨ p ∈ (withExplicitInputs prior explicit).getD []) ↔
    (p ∈ explicit ∨ p ∈ prior.getD []) := by
  rw [reaches_iff]
  simp [or_comm]

end BunSelection

namespace BunBatch

inductive Result where
  | absent | failed | completed (hasPass hasSkip : Bool)

inductive State where
  | excluded | failed | passed | skipped
  deriving DecidableEq

def validJUnitSuccess (loaded allowSkip : Bool) : Result → Bool
  | .absent => !loaded
  | .failed => false
  | .completed _ skip => loaded && (allowSkip || !skip)

def originalSuccess : Result → State
  | .absent => .excluded
  | .failed => .failed
  | .completed pass _ => if pass then .passed else .skipped

def sharedState (loaded allowSkip : Bool) (r : Result) : State :=
  if !loaded then .excluded else match r with
    | .completed pass skip => if pass && (allowSkip || !skip) then .passed else .skipped
    | _ => .failed

theorem success_state_eq (loaded allowSkip : Bool) (r : Result)
    (h : validJUnitSuccess loaded allowSkip r = true) :
    sharedState loaded allowSkip r = originalSuccess r := by
  cases r <;> decide +revert

end BunBatch

namespace TransposeReads

def testsReadingChangedPath [DecidableEq P] (p : P) (changes : List P) (reads : T → List P) :
    List T → List T
  | [] => []
  | t :: ts =>
    if p ∈ changes ∧ p ∈ reads t then t :: testsReadingChangedPath p changes reads ts
    else testsReadingChangedPath p changes reads ts

theorem identical_row [DecidableEq P] (p : P) (changes : List P) (asked : p ∈ changes)
    (reads : T → List P) (quality : List T) :
    testsReadingChangedPath p changes reads quality = quality.filter (fun t => decide (p ∈ reads t)) := by
  induction quality with
  | nil => rfl
  | cons t ts ih =>
    by_cases hit : p ∈ reads t <;> simp [testsReadingChangedPath, asked, hit, ih]

theorem smaller_set_bounds_membership_checks (changes : Nat) (recordSizes : List Nat) :
    (recordSizes.map (min changes)).sum ≤ recordSizes.length * changes := by
  induction recordSizes with
  | nil => simp
  | cons size sizes ih =>
    simp only [List.map_cons, List.sum_cons, List.length_cons, Nat.succ_mul]
    have bound : min changes size ≤ changes := Nat.min_le_left ..
    omega

end TransposeReads

namespace Quality

inductive Choice where
  | all | some | exempt | none
  deriving DecidableEq

def fallback (full selected exempt : Bool) : Choice :=
  if full then .all else if selected then .some else if exempt then .exempt else .none

def original (forced record inputs unknown selected exempt : Bool) :=
  if forced then Choice.all else fallback (inputs || unknown || record) selected exempt

def unified (forced record inputs unknown selected exempt : Bool) :=
  let known := !forced && inputs
  let unreached := !forced && unknown
  fallback (known || unreached || (forced || record)) selected exempt

theorem selection_eq (forced record inputs unknown selected exempt : Bool) :
    unified forced record inputs unknown selected exempt =
      original forced record inputs unknown selected exempt := by
  cases forced <;> simp [unified, original, fallback]

theorem all_iff (forced record inputs unknown selected exempt : Bool) :
    unified forced record inputs unknown selected exempt = .all ↔
    forced ∨ record ∨ inputs ∨ unknown := by
  rw [selection_eq]
  decide +revert

theorem selected_iff {T : Type} (quality : List T) (chosen : T → Bool) (file : T) :
    file ∈ quality.filter chosen ↔ file ∈ quality ∧ chosen file = true := List.mem_filter

theorem ignored_but_used (direct reached : List Nat) (ignored : Bool) :
    (ignored = true ∧ (direct.length > 0 ∨ reached.length > 0)) ↔
    (ignored = true ∧ (direct ++ reached).length > 0) := by
  rw [List.length_append]
  cases ignored <;> simp <;> omega

theorem full_success_only (choice : Choice) (success : Bool) :
    (match choice with
     | .all => success
     | _ => false) = true ↔ choice = .all ∧ success = true := by
  cases choice <;> simp

theorem selected_may_equal_all :
    fallback false true false = .some ∧ [1, 2].filter (fun _ => true) = [1, 2] := by decide

end Quality

def main : IO Unit := do
  for i in [:64] do
    let forced := i.testBit 0
    let record := i.testBit 1
    let inputs := i.testBit 2
    let unknown := i.testBit 3
    let selected := i.testBit 4
    let exempt := i.testBit 5
    let kind := match Quality.unified forced record inputs unknown selected exempt with
      | .all => "all"
      | .some => "some"
      | .exempt => "exempt"
      | .none => "none"
    IO.println s!"{forced} {record} {inputs} {unknown} {selected} {exempt} {kind}"
