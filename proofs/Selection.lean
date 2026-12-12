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
  cases r with
  | completed pass skip =>
    cases loaded <;> cases allowSkip <;> cases pass <;> cases skip <;>
      simp_all [validJUnitSuccess, sharedState, originalSuccess]
  | absent => cases loaded <;> simp_all [validJUnitSuccess, sharedState, originalSuccess]
  | failed => simp [validJUnitSuccess] at h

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
