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
  decide +revert

theorem no_force_iff (rejected usable stale : Bool) :
    reason rejected usable stale = none ↔ rejected = false ∧ usable = true := by
  decide +revert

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
  decide +revert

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
  decide +revert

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
  decide +revert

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
  decide +revert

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

namespace VerifiedRun

variable {Snapshot : Type}

inductive Event (α : Type) where
  | full (value : α)
  | partialRun | exempt | audit | failed | unavailable
  deriving DecidableEq

def step (old : Option Snapshot) : Event Snapshot → Option Snapshot
  | .full value => some value
  | _ => old

def run (old : Option Snapshot) (events : List (Event Snapshot)) :=
  events.foldl step old

theorem append (old : Option Snapshot) (xs ys : List (Event Snapshot)) :
    run old (xs ++ ys) = run (run old xs) ys := List.foldl_append

theorem no_save (old : Option Snapshot) (events : List (Event Snapshot))
    (h : ∀ v, Event.full v ∉ events) : run old events = old := by
  induction events with
  | nil => rfl
  | cons e es ih =>
    have tail : ∀ v, Event.full v ∉ es := fun v hv => h v (List.mem_cons_of_mem e hv)
    cases e with
    | full v => exact False.elim (h v (by simp))
    | _ => exact ih tail

theorem last_full (old : Option Snapshot) (xs ys : List (Event Snapshot)) (v : Snapshot)
    (h : ∀ w, Event.full w ∉ ys) :
    run old (xs ++ .full v :: ys) = some v := by
  rw [append]
  exact no_save (some v) ys h

theorem share_prefix (old : Option Snapshot) (v : Snapshot) (observations next : List (Event Snapshot))
    (h : ∀ w, Event.full w ∉ observations) :
    run old ((.full v :: observations) ++ next) = run old (.full v :: next) := by
  rw [append]
  change run (run (some v) observations) next = run (some v) next
  rw [no_save _ _ h]

theorem failure_does_not_invalidate_prior_success :
    run none [.full 1, .failed] = some (1 : Nat) := by decide

theorem partial_does_not_certify :
    run none [.partialRun, .audit, .unavailable] = (none : Option Nat) := by decide

def project (f : Snapshot → Value) : Event Snapshot → Event Value
  | .full value => .full (f value)
  | .partialRun => .partialRun
  | .exempt => .exempt
  | .audit => .audit
  | .failed => .failed
  | .unavailable => .unavailable

theorem project_run (f : Snapshot → Value) (events : List (Event Snapshot)) (old : Option Snapshot) :
    (run old events).map f = run (old.map f) (events.map (project f)) := by
  induction events generalizing old with
  | nil => rfl
  | cons event events ih =>
    cases event <;> simp only [run, List.map_cons, List.foldl_cons, project, step, Option.map] <;>
      exact ih _

inductive FileState (Digest : Type) where
  | unrecorded | deleted | present (hash : Digest)

def reuseDeletion (version comparison basis : Bool) (recorded : Option (FileState Digest)) :=
  RuntimeContracts.verified version comparison basis true (recorded matches some .deleted)

theorem deletion_reusable_iff {Path Digest : Type} (path : Path)
    (snapshot : Path → FileState Digest) (v c b : Bool)
    (before after : List (Event (Path → FileState Digest)))
    (noNewSave : ∀ w, Event.full w ∉ after) :
    reuseDeletion v c b (run none ((before ++ .full snapshot :: after).map
      (project (fun s => s path)))) = true ↔
      v ∧ c ∧ b ∧ snapshot path = .deleted := by
  rw [← Option.map_none (f := fun s : Path → FileState Digest => s path), ← project_run,
    last_full _ _ _ _ noNewSave, Option.map_some]
  cases snapshot path <;> simp [reuseDeletion, RuntimeContracts.reuse_requires_all]

end VerifiedRun

namespace Placement

def twoPass (changed present update clean newer : Bool) :=
  let downgrade := changed && present && update && newer
  let conflict := changed && present && (!update || !clean)
  if downgrade then Plan.downgrade else if conflict then .conflict
  else if changed then .write else .unchanged

theorem single_pass_eq (changed present update clean newer : Bool) :
    plan changed present update clean newer = twoPass changed present update clean newer := by
  decide +revert

inductive Decision where
  | proceed | stopConflict | stopDowngrade
  deriving DecidableEq

def combine : Plan → Decision → Decision
  | .downgrade, _ | _, .stopDowngrade => .stopDowngrade
  | .conflict, _ | _, .stopConflict => .stopConflict
  | _, _ => .proceed

def decideBatch (ps : List Plan) := ps.foldr combine Decision.proceed

theorem downgrade_first (ps : List Plan) :
    decideBatch ps = .stopDowngrade ↔ .downgrade ∈ ps := by
  induction ps with
  | nil => simp [decideBatch]
  | cons p ps ih =>
    change combine p (decideBatch ps) = _ ↔ _
    rw [List.mem_cons, ← ih]
    cases p <;> cases decideBatch ps <;> decide

theorem proceed_iff (ps : List Plan) :
    decideBatch ps = .proceed ↔ allowed ps = true := by
  induction ps with
  | nil => decide
  | cons p ps ih =>
    change combine p (decideBatch ps) = _ ↔ _
    simp only [allowed, List.all_cons, Bool.and_eq_true] at ih ⊢
    rw [← ih]
    cases p <;> cases decideBatch ps <;> decide

theorem ignored_is_not_clean (ignored : Bool) :
    plan true true true (!ignored) false = .write ↔ ignored = false := by
  decide +revert

end Placement

namespace HookDispatch

inductive Action where
  | skip | prepare | check | prepareAndCheck | scan
  deriving DecidableEq

def separate (front session commit target : Bool) : Action :=
  if front then
    if (!commit && !session) || !target then .skip
    else if !commit then .prepare else if session then .prepareAndCheck else .check
  else if session && target then .scan else .skip

def shared (front session commit target : Bool) : Action :=
  let direct := front && commit
  if (!direct && !session) || !target then .skip
  else if !front && session then .scan
  else if !session then .check else if direct then .prepareAndCheck else .prepare

theorem same_dispatch (front session commit target : Bool) :
    separate front session commit target = shared front session commit target := by
  decide +revert

theorem scan_iff (front session commit target : Bool) :
    shared front session commit target = .scan ↔ ¬front ∧ session ∧ target := by
  decide +revert

end HookDispatch
