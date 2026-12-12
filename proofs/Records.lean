namespace DependencyRecords

inductive State (α : Type)
  | running | skipped | excluded
  | passed (inputs : α)
  | failed (inputs : Option α)

def modules {α} : State α → Option α
  | .passed inputs => some inputs
  | .failed inputs => inputs
  | _ => none

def excluded {α} : State α → Bool
  | .excluded => true
  | _ => false

def ran {α} (settled : Bool) (s : State α) : Option α :=
  if settled then modules s else none

def failed {α} (settled : Bool) (s : State α) : Bool :=
  (ran settled s).isNone && !excluded s

def writeThenDelete {α β} (old : Option β) (encode : α → Option β) (settled : Bool) (s : State α) :=
  let written := match ran settled s with
    | none => old
    | some inputs => encode inputs
  if failed settled s then none else written

def update {α} (settled : Bool) (s : State α) : Option (Option α) :=
  if excluded s then none else some (if settled then modules s else none)

def applyCacheUpdate {α β} (old : Option β) (encode : α → Option β) (settled : Bool) (s : State α) :=
  match update settled s with
  | none => old
  | some payload => payload.bind encode

theorem write_delete_disjoint {α} (settled : Bool) (s : State α) (a : α)
    (written : ran settled s = some a) : failed settled s = false := by
  simp [failed, written]

theorem cache_eq {α β} (old : Option β) (encode : α → Option β) (settled : Bool) (s : State α) :
    applyCacheUpdate old encode settled s = writeThenDelete old encode settled s := by
  cases settled <;> cases s <;>
    simp_all [applyCacheUpdate, writeThenDelete, update, failed, ran, excluded, modules]
  rename_i payload
  cases payload <;> rfl

theorem whole_cache_eq {Key α β : Type} (prior : Key → Option β) (states : Key → Option (State α))
    (encode : Key → α → Option β) (settled : Bool) :
    (fun k => (states k).elim (prior k) (applyCacheUpdate (prior k) (encode k) settled)) =
    (fun k => (states k).elim (prior k) (writeThenDelete (prior k) (encode k) settled)) := by
  funext k
  cases states k <;> simp [cache_eq]

theorem unsettled_run_preserves_excluded_but_clears_running :
    applyCacheUpdate (some 1) some false (.excluded : State Nat) = some 1 ∧
    applyCacheUpdate (some 1) some false (.running : State Nat) = none := by decide

theorem settled_failure_keeps_only_recorded_modules :
    applyCacheUpdate none some true (.failed (some 7)) = some 7 ∧
    applyCacheUpdate none some true (.failed (none : Option Nat)) = none := by decide

theorem after_supplement {α β} (old : Option β) (encode : α → Option β)
    (inputs : α) (usable : Bool) :
    applyCacheUpdate old encode usable (.passed inputs) = (if usable then encode inputs else none) ∧
    applyCacheUpdate old encode usable (.excluded : State α) = old ∧
    applyCacheUpdate old encode usable (.running : State α) = none ∧
    applyCacheUpdate old encode usable (.failed (some inputs)) = (if usable then encode inputs else none) := by
  cases usable <;> exact ⟨rfl, rfl, rfl, rfl⟩

def overwriteBatch {K α : Type} (group : K → Bool) (previous replacement : K → State α) :=
  fun key => if group key then replacement key else previous key

theorem supplemental_save {K α β : Type} (group : K → Bool) (first : K → State α)
    (report : Option (K → State α)) (prior : K → Option β) (encode : K → α → Option β) :
    let started := overwriteBatch group first (fun _ => .running)
    let finished := report.elim started (overwriteBatch group started)
    (fun k => applyCacheUpdate (prior k) (encode k) report.isSome (finished k)) =
    (fun k => if group k then
       report.bind (fun outcome => writeThenDelete (prior k) (encode k) true (outcome k))
     else writeThenDelete (prior k) (encode k) report.isSome (first k)) := by
  funext k
  cases report <;> cases h : group k <;> simp [overwriteBatch, h, cache_eq] <;> rfl

end DependencyRecords

namespace DirectoryIndex

inductive Dir where
  | root (name : String)
  | child (parent : Dir) (name : String)
  deriving DecidableEq

def chain : Dir → List Dir
  | .root n => [.root n]
  | .child p n => .child p n :: chain p

def fresh (seen : Dir → Bool) : Dir → List Dir
  | .root n => if seen (.root n) then [] else [.root n]
  | .child p n => if seen (.child p n) then [] else .child p n :: fresh seen p

def Closed (seen : Dir → Bool) := ∀ p q, seen p = true → q ∈ chain p → seen q = true

theorem suffix (p q r : Dir) (hq : q ∈ chain p) (hr : r ∈ chain q) : r ∈ chain p := by
  induction p with
  | root n =>
    have eq : q = .root n := by simpa [chain] using hq
    exact eq ▸ hr
  | child p n ih =>
    rcases List.mem_cons.mp hq with h | h
    · exact h ▸ hr
    · exact List.mem_cons_of_mem _ (ih h)

theorem same_marks (seen : Dir → Bool) (closed : Closed seen) (p q : Dir) :
    (seen q = true ∨ q ∈ fresh seen p) ↔ (seen q = true ∨ q ∈ chain p) := by
  induction p with
  | root n =>
    by_cases h : seen (.root n) = true
    · simp [fresh, chain, h]; rintro rfl; exact h
    · simp [fresh, chain, h]
  | child p n ih =>
    by_cases h : seen (.child p n) = true
    · simp only [fresh, h, ite_true, List.not_mem_nil, or_false]
      exact ⟨Or.inl, fun hq => hq.elim id (closed _ _ h)⟩
    · simp only [fresh, h, chain, List.mem_cons]
      grind

theorem marking_ancestors_preserves_closure (seen : Dir → Bool) (h : Closed seen) (p : Dir) :
    Closed (fun q => seen q || decide (q ∈ fresh seen p)) := by
  intro q r hq hr
  simp only [Bool.or_eq_true, decide_eq_true_eq] at hq ⊢
  apply (same_marks seen h p r).mpr
  rcases (same_marks seen h p q).mp hq with old | added
  · exact Or.inl (h q r old hr)
  · exact Or.inr (suffix p q r added hr)

end DirectoryIndex
