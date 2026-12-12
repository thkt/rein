namespace RuntimeContracts

variable {File : Type}

def quality (collected assurance : File → Prop) (file : File) :=
  collected file ∧ ¬ assurance file

theorem classification_partition (all assurance : File → Prop)
    (valid : ∀ f, assurance f → all f) (f : File) :
    (all f ↔ quality all assurance f ∨ assurance f) ∧ ¬ (quality all assurance f ∧ assurance f) := by
  unfold quality
  specialize valid f
  by_cases h : assurance f <;> simp_all

theorem completed_bounds (selected completed candidates : File → Prop)
    (covered : ∀ f, selected f → completed f) (inside : ∀ f, completed f → candidates f)
    (full : selected = candidates) : completed = candidates := by
  subst selected
  exact funext fun f => propext ⟨inside f, covered f⟩

theorem extra_quality_can_complete :
    (∀ n : Nat, n = 1 → n ≤ 1) ∧ (∀ n : Nat, n ≤ 1 → n ≤ 2) ∧
    (0 : Nat) ≤ 1 ∧ (0 : Nat) ≠ 1 := by
  refine ⟨?_, ?_, by decide, by decide⟩ <;> intro n h <;> omega

inductive RecordReason where
  | rejected | stale | absent
  deriving DecidableEq

def oldReason (rejected usable stale : Bool) : Option RecordReason :=
  if rejected then some .rejected else if usable then none
  else if stale then some .stale else some .absent

def reason (rejected usable stale : Bool) : Option RecordReason :=
  let missing := if stale then RecordReason.stale else .absent
  let fallback := if usable then none else some missing
  if rejected then some .rejected else fallback

theorem reason_eq (rejected usable stale : Bool) :
    reason rejected usable stale = oldReason rejected usable stale := by
  cases rejected <;> cases usable <;> cases stale <;> rfl

theorem no_force_iff (rejected usable stale : Bool) :
    reason rejected usable stale = none ↔ rejected = false ∧ usable = true := by
  cases rejected <;> cases usable <;> cases stale <;> decide

def verified (version comparison basis readable sameHash : Bool) :=
  version && comparison && basis && readable && sameHash

theorem reuse_requires_all (v c b r h : Bool) :
    verified v c b r h = true ↔ v ∧ c ∧ b ∧ r ∧ h := by
  simp [verified, and_assoc]

theorem snapshot_does_not_exclude_intermediate_edits :
    verified true true true true (decide ((1 : Nat) = 1)) = true ∧
    [1, 2, 1].any (fun n => n != 1) = true := by decide

inductive Completion where
  | error | cancelled | timedOut | rejected | returned
  deriving DecidableEq

def complete (error cancel timeout failed reportRequired hasReport : Bool) :=
  if error then Completion.error
  else if timeout && !cancel then .timedOut
  else if cancel then .cancelled
  else if failed || (reportRequired && !hasReport) then .rejected
  else .returned

theorem returns_iff (err cancel timeout failed required reported : Bool) :
    complete err cancel timeout failed required reported = .returned ↔
    ¬err ∧ ¬cancel ∧ ¬timeout ∧ ¬failed ∧ (required → reported) := by
  cases err <;> cases cancel <;> cases timeout <;> cases failed <;>
    cases required <;> cases reported <;> decide

theorem cancelled_timeout_is_not_a_timeout_result (err fail req report : Bool) :
    complete err true true fail req report ≠ .timedOut := by
  cases err <;> simp [complete]

inductive Judgment where
  | unobserved | unchanged | killed
  deriving DecidableEq

def judge (baseline timeout zero signal evidence control : Bool) :=
  if !baseline || timeout then Judgment.unobserved
  else if zero then .unchanged
  else if signal || !evidence || !control then .unobserved else .killed

theorem killed_iff (b t z s e c : Bool) :
    judge b t z s e c = .killed ↔ b ∧ ¬t ∧ ¬z ∧ ¬s ∧ e ∧ c := by
  cases b <;> cases t <;> cases z <;> cases s <;> cases e <;> cases c <;> decide

theorem nonzero_is_insufficient :
    judge true false false false false true = .unobserved ∧
    judge true false false false true false = .unobserved := by decide

inductive Edit where
  | kept | restored | conflict
  deriving DecidableEq

def finish (check unchanged zero canRestore : Bool) :=
  if check && unchanged && zero then Edit.kept else if canRestore then .restored else .conflict

theorem kept_iff (check unchanged zero canRestore : Bool) :
    finish check unchanged zero canRestore = .kept ↔ check ∧ unchanged ∧ zero := by
  cases check <;> cases unchanged <;> cases zero <;> cases canRestore <;> decide

theorem failed_check_need_not_restore : finish false false false false = .conflict := by decide

inductive Remote where
  | absent | same | different
  deriving DecidableEq

inductive Action where
  | stop | push | reuse
  deriving DecidableEq

def publish (matchesRequest matchesTree validIndex validCommit clean : Bool) (remote : Remote) :=
  if !(matchesRequest && matchesTree && validIndex && validCommit && clean) then Action.stop
  else match remote with
    | .absent => .push
    | .same => .reuse
    | .different => .stop

theorem publish_iff (request tree index commit clean : Bool) (remote : Remote) :
    publish request tree index commit clean remote ≠ .stop ↔
    request ∧ tree ∧ index ∧ commit ∧ clean ∧ remote ≠ .different := by
  cases remote <;> simp [publish, and_assoc]

theorem retry_does_not_push (r t i c clean : Bool) :
    publish r t i c clean .same ≠ .push := by
  unfold publish
  split <;> decide

end RuntimeContracts

namespace Placement

inductive Plan where
  | unchanged | write | conflict | downgrade
  deriving DecidableEq

def plan (changed present update clean newer : Bool) :=
  if !changed then Plan.unchanged
  else if !present then .write
  else if update && newer then .downgrade
  else if !update || !clean then .conflict else .write

theorem overwrite_iff (changed update clean newer : Bool) :
    plan changed true update clean newer = .write ↔ changed ∧ update ∧ clean ∧ ¬newer := by
  cases changed <;> cases update <;> cases clean <;> cases newer <;> decide

def allowed (plans : List Plan) := plans.all fun p => p == .write || p == .unchanged

theorem conflict_blocks_all (plans : List Plan) (h : .conflict ∈ plans ∨ .downgrade ∈ plans) :
    allowed plans = false := by
  apply Bool.eq_false_iff.mpr
  intro ok
  have each := List.all_eq_true.mp ok
  rcases h with h | h
  · exact absurd (each .conflict h) (by decide)
  · exact absurd (each .downgrade h) (by decide)

theorem new_file_does_not_require_clean_status :
    plan true false true false false = .write := by decide

end Placement

namespace RecordsInput

inductive Key where
  | ordinary (name : Nat) | proto
  deriving DecidableEq

def oldRead (entries : List (Key × String)) := entries.filter (fun e => e.1 != .proto)

theorem old_read_loses_proto :
    oldRead [(.proto, "digest")] = [] := by decide

def decode (entries : List (Key × String)) (key : Key) :=
  entries.reverse.lookup key

theorem read_after_write (entries : List (Key × String)) (key : Key) (digest : String) :
    decode (entries ++ [(key, digest)]) key = some digest := by
  simp [decode]

theorem other_keys_preserved (entries : List (Key × String)) (k other : Key)
    (different : other ≠ k) (digest : String) :
    decode (entries ++ [(k, digest)]) other = decode entries other := by
  have ne : (other == k) = false := by simp [different]
  simp [decode, List.lookup, ne]

end RecordsInput

namespace EditTransaction

variable {Path Content : Type} [DecidableEq Path] [DecidableEq Content]

structure Edit (Path Content : Type) where
  path : Path
  before : Option Content
  after : Option Content

abbrev Tree (Path Content : Type) := Path → Option Content

def write (tree : Tree Path Content) (path : Path) (value : Option Content) : Tree Path Content :=
  fun p => if p = path then value else tree p

def restore (tree : Tree Path Content) (e : Edit Path Content) :=
  if tree e.path = e.after then write tree e.path e.before else tree

theorem concurrent_change_preserved (tree : Tree Path Content) (e : Edit Path Content)
    (different : tree e.path ≠ e.after) : restore tree e = tree := by
  simp [restore, different]

theorem roundtrip (tree : Tree Path Content) (e : Edit Path Content)
    (checked : tree e.path = e.before) :
    restore (write tree e.path e.after) e = tree := by
  funext p
  by_cases eq : p = e.path <;> simp [restore, write, eq, checked]

inductive Applied : Tree Path Content → List (Edit Path Content) → Tree Path Content → Prop
  | nil (tree) : Applied tree [] tree
  | push {start tree edits} (e : Edit Path Content)
    (prior : Applied start edits tree) (checked : tree e.path = e.before) :
    Applied start (e :: edits) (write tree e.path e.after)

theorem rollback_any_prefix {start current : Tree Path Content} {undo : List (Edit Path Content)}
    (applied : Applied start undo current) : undo.foldl restore current = start := by
  induction applied with
  | nil => rfl
  | push e _ checked ih => rw [List.foldl_cons, roundtrip _ _ checked, ih]

end EditTransaction
