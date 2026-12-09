-- Check with: lean +leanprover/lean4:v4.36.0 proofs/Selection.lean
-- One test at a time. none is a missing dependency record, some [] an empty record.
-- explicit lists the changed inputs that target this test, including the test itself.
namespace BunSelection

variable {Path : Type}

def augmented (prior : Option (List Path)) : List Path → Option (List Path)
  | [] => prior
  | p :: ps => augmented (some (p :: prior.getD [])) ps

theorem missing_iff (prior : Option (List Path)) (explicit : List Path) :
    augmented prior explicit = none ↔ prior = none ∧ explicit = [] := by
  induction explicit generalizing prior with
  | nil => simp [augmented]
  | cons p ps ih => simp [augmented, ih]

theorem reaches_iff (prior : Option (List Path)) (explicit : List Path) (p : Path) :
    p ∈ (augmented prior explicit).getD [] ↔ p ∈ prior.getD [] ∨ p ∈ explicit := by
  induction explicit generalizing prior with
  | nil => simp [augmented]
  | cons x xs ih =>
    rw [augmented, ih]
    simp [or_comm, or_left_comm, or_assoc]

-- selectQuality adds explicit edges a second time in the original.
theorem combined_reach_iff (prior : Option (List Path)) (explicit : List Path) (p : Path) :
    (p ∈ explicit ∨ p ∈ (augmented prior explicit).getD []) ↔
    (p ∈ explicit ∨ p ∈ prior.getD []) := by
  rw [reaches_iff]
  simp [or_comm]

end BunSelection

namespace BunBatch

-- Absence, explicit failures, and the two flags read from a validated JUnit result.
inductive Result where
  | absent | failed | completed (hasPass hasSkip : Bool)

inductive State where
  | excluded | failed | passed | skipped
  deriving DecidableEq

-- Successful batches have equal record/report domains. readBunReport rejects any
-- failure and rejects positive skipped counts when allowSkipped is false.
def validSuccess (loaded allowSkip : Bool) : Result → Bool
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
    (h : validSuccess loaded allowSkip r = true) :
    sharedState loaded allowSkip r = originalSuccess r := by
  cases r with
  | completed pass skip =>
    cases loaded <;> cases allowSkip <;> cases pass <;> cases skip <;> simp_all [validSuccess, sharedState, originalSuccess]
  | absent => cases loaded <;> simp_all [validSuccess, sharedState, originalSuccess]
  | failed => simp [validSuccess] at h

end BunBatch

namespace TransposeReads

-- A row of the old table filters the ordered quality list for one path.
-- The new traversal appends the file to every changed path in its input set.
def column [DecidableEq P] (p : P) (changes : List P) (reads : T → List P) :
    List T → List T
  | [] => []
  | t :: ts =>
    if p ∈ changes ∧ p ∈ reads t then t :: column p changes reads ts
    else column p changes reads ts

theorem identical_row [DecidableEq P] (p : P) (changes : List P) (asked : p ∈ changes)
    (reads : T → List P) (quality : List T) :
    column p changes reads quality = quality.filter (fun t => decide (p ∈ reads t)) := by
  induction quality with
  | nil => rfl
  | cons t ts ih =>
    by_cases hit : p ∈ reads t <;> simp [column, asked, hit, ih]

end TransposeReads

namespace TransposeReads

-- For built-in sets/maps, intersection iterates the smaller key collection.
-- Count only the keys inspected to find memberships, excluding output writes.
theorem intersection_visits (changes : Nat) (recordSizes : List Nat) :
    (recordSizes.map (min changes)).sum ≤ recordSizes.length * changes := by
  induction recordSizes with
  | nil => simp
  | cons size sizes ih =>
    simp only [List.map_cons, List.sum_cons, List.length_cons, Nat.succ_mul]
    have bound : min changes size ≤ changes := Nat.min_le_left ..
    omega

end TransposeReads
