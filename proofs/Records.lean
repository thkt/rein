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

namespace SelectionSoundness

variable {Test File Value : Type}

structure Entry (File Value : Type) where
  inputs : File → Prop
  snapshot : File → Value
  failed : Bool

abbrev Cache (Test File Value : Type) := Test → Option (Entry File Value)

def certified (passes : Test → (File → Value) → Prop) (cache : Cache Test File Value) :=
  ∀ t r, cache t = some r → r.failed = false →
    ∀ work, (∀ f, r.inputs f → r.snapshot f = work f) → passes t work

def reusable (diff : File → Prop) (work : File → Value) (r : Entry File Value) :=
  (∀ f, r.inputs f → diff f ∨ r.snapshot f = work f) ∧
  ¬ (∃ f, r.inputs f ∧ diff f) ∧ r.failed = false

def selected (diff : File → Prop) (work : File → Value) (cache : Cache Test File Value) (t : Test) :=
  ¬ ∃ r, cache t = some r ∧ reusable diff work r

theorem reusable_iff (diff : File → Prop) (work : File → Value) (r : Entry File Value) :
    reusable diff work r ↔
      r.failed = false ∧ ∀ f, r.inputs f → ¬diff f ∧ r.snapshot f = work f := by
  constructor
  · rintro ⟨adopt, outside, passed⟩
    refine ⟨passed, fun f hf => ?_⟩
    have absent : ¬diff f := fun hd => outside ⟨f, hf, hd⟩
    exact ⟨absent, (adopt f hf).resolve_left absent⟩
  · rintro ⟨passed, intact⟩
    exact ⟨fun f hf => Or.inr (intact f hf).2,
      fun ⟨f, hf, hd⟩ => (intact f hf).1 hd, passed⟩

theorem sound (passes : Test → (File → Value) → Prop) (cache : Cache Test File Value)
    (diff : File → Prop) (work : File → Value) (valid : certified passes cache)
    (success : ∀ t, selected diff work cache t → passes t work) : ∀ t, passes t work := by
  intro t
  by_cases skip : ∃ r, cache t = some r ∧ reusable diff work r
  · obtain ⟨r, found, reuse⟩ := skip
    obtain ⟨passed, intact⟩ := (reusable_iff _ _ _).mp reuse
    exact valid t r found passed work fun f hf => (intact f hf).2
  · exact success t skip

def replace (cache : Cache Test File Value) (t : Test) (entry : Option (Entry File Value))
    [DecidableEq Test] : Cache Test File Value := fun other => if other = t then entry else cache other

theorem preserve [DecidableEq Test] (passes : Test → (File → Value) → Prop)
    (cache : Cache Test File Value) (valid : certified passes cache) (t : Test)
    (entry : Option (Entry File Value))
    (observed : ∀ r, entry = some r → r.failed = false →
      ∀ work, (∀ f, r.inputs f → r.snapshot f = work f) → passes t work) :
    certified passes (replace cache t entry) := by
  intro other r found
  by_cases same : other = t
  · subst other
    exact observed r (by simpa [replace] using found)
  · exact valid other r (by simpa [replace, same] using found)

theorem failure_requires_no_certificate [DecidableEq Test]
    (passes : Test → (File → Value) → Prop) (cache : Cache Test File Value)
    (valid : certified passes cache) (t : Test) (inputs : File → Prop) (work : File → Value) :
    certified passes (replace cache t (some ⟨inputs, work, true⟩)) := by
  apply preserve _ _ valid
  rintro r h
  cases h
  simp

theorem missing_input_counterexample :
    ∃ (cache : Cache Unit Unit Bool) (work : Unit → Bool),
      (∀ t, selected (fun _ => True) work cache t → work t = true) ∧
      ¬ (∀ t, work t = true) := by
  refine ⟨fun _ => some ⟨fun _ => False, fun _ => true, false⟩, fun _ => false, ?_⟩
  simp [selected, reusable]

end SelectionSoundness

namespace SelectionSoundness

variable {Test File Value : Type}

def complete (cache : Cache Test File Value) (work : File → Value) :=
  ∀ t, ∃ r, cache t = some r ∧ r.failed = false ∧
    ∀ f, r.inputs f → r.snapshot f = work f

theorem no_waste (cache : Cache Test File Value) (work : File → Value)
    (ok : complete cache work) (t : Test) : ¬ selected (fun _ => False) work cache t := by
  obtain ⟨r, found, passed, same⟩ := ok t
  exact fun chosen => chosen ⟨r, found, (reusable_iff _ _ _).mpr
    ⟨passed, fun f h => ⟨by simp, same f h⟩⟩⟩

theorem success_refreshes_all (cache next : Cache Test File Value)
    (diff : File → Prop) (work : File → Value)
    (save : ∀ t, selected diff work cache t → ∃ inputs, next t = some ⟨inputs, work, false⟩)
    (keep : ∀ t, ¬selected diff work cache t → next t = cache t) :
    complete next work := by
  intro t
  by_cases run : selected diff work cache t
  · obtain ⟨inputs, saved⟩ := save t run
    exact ⟨_, saved, rfl, fun _ _ => rfl⟩
  · rw [keep t run]
    unfold selected at run
    obtain ⟨r, found, reuse⟩ := Classical.byContradiction run
    obtain ⟨passed, same⟩ := (reusable_iff _ _ _).mp reuse
    exact ⟨r, found, passed, fun f hf => (same f hf).2⟩

theorem no_loss (cache next : Cache Test File Value) (chosen : Test → Prop)
    (save : ∀ t, chosen t → (next t).isSome)
    (keep : ∀ t, ¬chosen t → next t = cache t) (t : Test) (prior : (cache t).isSome) :
    (next t).isSome := by
  by_cases run : chosen t
  · exact save t run
  · rwa [keep t run]

end SelectionSoundness
