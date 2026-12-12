namespace CommitGate

structure ReflogEntry where
  id : Nat
  commit : Bool
  head : Nat
deriving DecidableEq, Repr

abbrev OldestFirstReflog := List ReflogEntry

def scanAll (added : OldestFirstReflog) : Bool := added.any (·.commit)

def headMoved (before : Nat) (added : OldestFirstReflog) : Bool :=
  match added.getLast? with
  | none => false
  | some e => e.head != before

def headMovedAndNewestIsCommit (before : Nat) (added : OldestFirstReflog) : Bool :=
  match added.getLast? with
  | none => false
  | some e => e.head != before && e.commit

theorem scanAll_iff
    (added : OldestFirstReflog) : scanAll added = true ↔ ∃ e ∈ added, e.commit = true := by
  simp [scanAll]

theorem headMoved_misses_commit_then_reset :
    headMoved 0 [⟨1, true, 1⟩, ⟨2, false, 0⟩] = false ∧
    scanAll [⟨1, true, 1⟩, ⟨2, false, 0⟩] = true := by decide

theorem newest_entry_check_misses_commit_then_switch :
    headMovedAndNewestIsCommit 0 [⟨1, true, 1⟩, ⟨2, false, 2⟩] = false ∧
    scanAll [⟨1, true, 1⟩, ⟨2, false, 2⟩] = true := by decide

theorem fast_forward_moves_head_without_local_commit :
    headMoved 0 [⟨1, false, 1⟩] = true ∧ scanAll [⟨1, false, 1⟩] = false := by decide

inductive Event
  | append (entries : OldestFirstReflog)
  | scan

structure State where
  log : OldestFirstReflog
  cursor : Nat
  seen : OldestFirstReflog

def step (s : State) : Event → State
  | .append entries => { s with log := s.log ++ entries }
  | .scan =>
    { s with cursor := s.log.length, seen := s.seen ++ (s.log.drop s.cursor).filter (·.commit) }

def run (s : State) (events : List Event) : State := events.foldl step s

def start (log : OldestFirstReflog) : State := ⟨log, log.length, []⟩

def Inv (base : Nat) (s : State) : Prop :=
  base ≤ s.cursor ∧ s.cursor ≤ s.log.length ∧
  s.seen = ((s.log.take s.cursor).drop base).filter (·.commit)

theorem drop_split (l : OldestFirstReflog) (b c : Nat) (hb : b ≤ c) (hc : c ≤ l.length) :
    l.drop b = (l.take c).drop b ++ l.drop c := by
  have h : b ≤ (l.take c).length := by simp [List.length_take]; omega
  calc l.drop b = (l.take c ++ l.drop c).drop b := by rw [List.take_append_drop]
    _ = (l.take c).drop b ++ l.drop c := List.drop_append_of_le_length h

theorem inv_step (base : Nat) (s : State) (e : Event) (h : Inv base s) : Inv base (step s e) := by
  obtain ⟨hb, hc, hs⟩ := h
  cases e with
  | append entries =>
    refine ⟨hb, ?_, ?_⟩
    · simp [step]; omega
    · simp [step, hs, List.take_append_of_le_length hc]
  | scan =>
    refine ⟨by simp [step]; omega, by simp [step], ?_⟩
    simp only [step, List.take_length]
    rw [hs, drop_split s.log base s.cursor hb hc, List.filter_append]

theorem inv_run (base : Nat) (s : State) (events : List Event) (h : Inv base s) :
    Inv base (run s events) := by
  induction events generalizing s with
  | nil => exact h
  | cons e rest ih => exact ih (step s e) (inv_step base s e h)

theorem scan_sees_appended_commits_once_in_order (log : OldestFirstReflog) (events : List Event) :
    (run (start log) (events ++ [.scan])).seen =
    ((run (start log) (events ++ [.scan])).log.drop log.length).filter (·.commit) := by
  have h : Inv log.length (start log) := by simp [Inv, start]
  have h2 := inv_run log.length (start log) events h
  have h3 := inv_step log.length _ .scan h2
  have e : run (start log) (events ++ [.scan]) = step (run (start log) events) .scan := by
    simp [run, List.foldl_append]
  rw [e]
  obtain ⟨_, _, hs⟩ := h3
  rw [hs]
  simp [step]

def bashCallWindow (before after : OldestFirstReflog) : OldestFirstReflog :=
  (after.drop before.length).filter (·.commit)

theorem per_call_windows_miss_background_commit :
    let c : ReflogEntry := ⟨1, true, 1⟩
    bashCallWindow [] [] = [] ∧ bashCallWindow [c] [c] = [] ∧
    (run (start []) [.scan, .append [c], .scan]).seen = [c] := by decide

def expire (k : Nat) (s : State) : State := { s with log := s.log.drop k }

theorem count_cursor_misses_commit_after_expiry :
    let old : ReflogEntry := ⟨1, false, 1⟩
    let c : ReflogEntry := ⟨2, true, 2⟩
    (step (step (expire 1 (start [old])) (.append [c])) .scan).seen = [] := by decide

def afterNewest (target : Nat) (log : OldestFirstReflog) : OldestFirstReflog :=
  (log.reverse.takeWhile (·.id != target)).reverse

theorem newest_match_skips_commit_between_duplicate_entries :
    afterNewest 7 [⟨7, false, 0⟩, ⟨8, true, 1⟩, ⟨7, false, 0⟩] = [] := by decide

def afterOldest (target : Nat) (log : OldestFirstReflog) : OldestFirstReflog :=
  if log.any (·.id == target) then (log.dropWhile (·.id != target)).drop 1 else log

theorem oldest_match_keeps_commit_between_duplicate_entries :
    afterOldest 7 [⟨7, false, 0⟩, ⟨8, true, 1⟩, ⟨7, false, 0⟩] =
    [⟨8, true, 1⟩, ⟨7, false, 0⟩] := by decide

theorem dropWhile_reach (c : ReflogEntry) (pre post : OldestFirstReflog) :
    ∃ extra, ((pre ++ c :: post).dropWhile (·.id != c.id)).drop 1 = extra ++ post := by
  induction pre with
  | nil => exact ⟨[], by simp⟩
  | cons x rest ih =>
    by_cases h : x.id = c.id
    · exact ⟨rest ++ [c], by simp [h]⟩
    · obtain ⟨extra, he⟩ := ih
      exact ⟨extra, by simp [h, he]⟩

theorem afterOldest_keeps (pre : OldestFirstReflog) (c : ReflogEntry) (post : OldestFirstReflog) :
    ∃ extra, afterOldest c.id (pre ++ c :: post) = extra ++ post := by
  have hany : (pre ++ c :: post).any (·.id == c.id) = true := by simp
  obtain ⟨extra, he⟩ := dropWhile_reach c pre post
  exact ⟨extra, by simp only [afterOldest, hany, ite_true, he]⟩

theorem afterOldest_exact
    (pre : OldestFirstReflog) (c : ReflogEntry) (post : OldestFirstReflog) (h : ∀ e ∈ pre, e.id ≠ c.id) :
    afterOldest c.id (pre ++ c :: post) = post := by
  have hany : (pre ++ c :: post).any (·.id == c.id) = true := by simp
  have hd : (pre ++ c :: post).dropWhile (·.id != c.id) = c :: post := by
    induction pre with
    | nil => simp
    | cons x rest ih =>
      have hx : x.id ≠ c.id := h x (List.mem_cons_self)
      have hr : ∀ e ∈ rest, e.id ≠ c.id := fun e he => h e (List.mem_cons_of_mem x he)
      simp [hx, ih hr]
  simp only [afterOldest, hany, ite_true, hd, List.drop_one, List.tail_cons]

theorem expired_cursor_rescans_whole_log
    (target : Nat) (log : OldestFirstReflog) (h : ∀ e ∈ log, e.id ≠ target) :
    afterOldest target log = log := by
  have hany : log.any (·.id == target) = false := by
    simp only [List.any_eq_false]
    intro e he
    simp [h e he]
  simp [afterOldest, hany]

inductive Verdict
  | denied | silent | reported
deriving DecidableEq, Repr

def frontDenies (ok : Nat → Bool) (checked : Bool) (p : Nat) : Bool := checked && !ok p

def backRuns (checked committed : Bool) (p q : Nat) : Bool := committed && !(checked && p == q)

def gate (ok : Nat → Bool) (checked committed : Bool) (p q : Nat) : Verdict :=
  if frontDenies ok checked p then .denied
  else if backRuns checked committed p q && !ok q then .reported
  else .silent

theorem silent_commit_passes (ok : Nat → Bool) (checked : Bool) (p q : Nat)
    (h : gate ok checked true p q = .silent) : ok q = true := by
  cases checked <;> cases hp : ok p <;> cases hq : ok q <;>
    simp_all [gate, frontDenies, backRuns]

theorem reported_only_failing_commit (ok : Nat → Bool) (checked committed : Bool) (p q : Nat)
    (h : gate ok checked committed p q = .reported) : committed = true ∧ ok q = false := by
  cases checked <;> cases committed <;> cases hp : ok p <;> cases hq : ok q <;>
    simp_all [gate, frontDenies, backRuns]

theorem no_second_run (checked : Bool) (p : Nat) : backRuns checked true p p = !checked := by
  cases checked <;> simp [backRuns]

theorem no_commit_no_run (checked : Bool) (p q : Nat) : backRuns checked false p q = false := by
  simp [backRuns]

def skipRecheckAfterAnyPrecheck (ok : Nat → Bool) (checked committed : Bool) (p q : Nat) : Verdict :=
  if frontDenies ok checked p then .denied
  else if committed && !checked && !ok q then .reported
  else .silent

theorem skipping_recheck_misses_edit_before_commit :
    skipRecheckAfterAnyPrecheck (· == 0) true true 0 1 = .silent ∧
    gate (· == 0) true true 0 1 = .reported := by decide

theorem precheck_denies_repair_and_commit :
    gate (· == 0) true true 1 0 = .denied := by decide

inductive Store
  | snapshot | reread
deriving DecidableEq

structure Race where
  len : Nat
  cursor : Nat
  a : Option (Nat × Nat)
  b : Option (Nat × Nat)
  aDone : Bool
  bDone : Bool
  appended : Bool
  seen : List Nat
deriving DecidableEq

def finish (store : Store) (s : Race) (from_ to : Nat) : Nat × List Nat :=
  (match store with
    | .snapshot => to
    | .reread => s.len,
   s.seen ++ (List.range to).drop from_)

def moves (store : Store) (s : Race) : List Race :=
  (if s.appended then [] else [{ s with len := s.len + 1, appended := true }]) ++
  (match s.a, s.aDone with
    | none, false => [{ s with a := some (s.cursor, s.len) }]
    | some (f, t), _ =>
      let r := finish store s f t
      [{ s with cursor := r.1, seen := r.2, a := none, aDone := true }]
    | none, true => []) ++
  (match s.b, s.bDone with
    | none, false => [{ s with b := some (s.cursor, s.len) }]
    | some (f, t), _ =>
      let r := finish store s f t
      [{ s with cursor := r.1, seen := r.2, b := none, bDone := true }]
    | none, true => [])

def explore (store : Store) : Nat → List Race → List Race
  | 0, states => states
  | n + 1, states =>
    explore store n (states.flatMap fun s => match moves store s with
      | [] => [s]
      | next => next)

def seenAfterFinalScan (s : Race) : List Nat := s.seen ++ (List.range s.len).drop s.cursor

def outcomes (store : Store) : List (List Nat) :=
  (explore store 5 [⟨1, 1, none, none, false, false, false, []⟩]).map seenAfterFinalScan

theorem snapshot_cursor_never_misses_concurrent_commit :
    (outcomes .snapshot).all (·.contains 1) = true := by decide

theorem snapshot_cursor_can_repeat_check :
    (outcomes .snapshot).any (fun seen => seen.count 1 == 2) = true := by decide

theorem rereading_length_can_skip_concurrent_commit :
    (outcomes .reread).any (fun seen => !seen.contains 1) = true := by decide

inductive Host
  | claude | agy
deriving DecidableEq, Repr

inductive Layer
  | front | back
deriving DecidableEq, Repr

abbrev Text := List Char

structure Findings where
  failed : Bool
  noticed : Bool
  reason : Text
  notice : Text
deriving DecidableEq, Repr

inductive Output
  | nothing
  | emptyObject
  | deny (reason : Text) (systemMessage : Option Text)
  | block (reason : Text) (systemMessage : Option Text)
  | notice (text : Text)
  | overwrite (text : Text)
deriving DecidableEq, Repr

def systemMessage (f : Findings) : Option Text := if f.noticed then some f.notice else none

def overwriteText (result : Option Text) (message : Text) : Text :=
  match result with
  | some text => text ++ ['\n', '\n'] ++ message
  | none => message

def claudeFront : Option Findings → Output
  | none => .nothing
  | some f =>
    if f.failed then .deny f.reason (systemMessage f)
    else if f.noticed then .notice f.notice
    else .nothing

def claudeBack : Option Findings → Output
  | none => .nothing
  | some f =>
    if f.failed then .block f.reason (systemMessage f)
    else if f.noticed then .notice f.notice
    else .nothing

def agyFront : Option Findings → Output
  | none => .nothing
  | some f => if f.failed then .deny f.reason none else .nothing

def agyBack (found : Option Findings) (result : Option Text) : Output :=
  match found with
  | none => .emptyObject
  | some f =>
    if f.failed then .overwrite (overwriteText result f.reason)
    else if f.noticed then
      match result with
      | some text => .overwrite (overwriteText (some text) f.notice)
      | none => .emptyObject
    else .emptyObject

def output (host : Host) (layer : Layer) (found : Option Findings) (result : Option Text) : Output :=
  match host, layer with
  | .claude, .front => claudeFront found
  | .claude, .back => claudeBack found
  | .agy, .front => agyFront found
  | .agy, .back => agyBack found result

def reports (reason : Text) : Output → Prop
  | .deny given _ => given = reason
  | .block given _ => given = reason
  | .overwrite text => reason <:+ text
  | _ => False

def refuses : Output → Bool
  | .deny _ _ | .block _ _ => true
  | _ => false

def writesBytes : Output → Bool
  | .nothing => false
  | _ => true

def hasFailure : Option Findings → Bool
  | some f => f.failed
  | none => false

theorem overwriteText_starts_with_result (text message : Text) :
    text <+: overwriteText (some text) message := by
  simp [overwriteText, List.append_assoc]

theorem overwriteText_ends_with_message (result : Option Text) (message : Text) :
    message <:+ overwriteText result message := by
  cases result with
  | none => simp [overwriteText]
  | some text => exact ⟨text ++ ['\n', '\n'], by simp [overwriteText]⟩

theorem failure_reaches_every_host (host : Host) (layer : Layer) (f : Findings)
    (result : Option Text) (h : f.failed = true) :
    reports f.reason (output host layer (some f) result) := by
  cases host <;> cases layer <;>
    simp [output, claudeFront, claudeBack, agyFront, agyBack, h, reports,
      overwriteText_ends_with_message]

theorem refuses_only_failure (host : Host) (layer : Layer) (found : Option Findings)
    (result : Option Text) (h : refuses (output host layer found result) = true) :
    hasFailure found = true := by
  rcases found with _ | ⟨failed, noticed, reason, notice⟩
  · cases host <;> cases layer <;>
      simp [output, claudeFront, claudeBack, agyFront, agyBack, refuses] at h
  · cases host <;> cases layer <;> cases failed <;> cases noticed <;> cases result <;>
      simp_all [output, claudeFront, claudeBack, agyFront, agyBack, refuses, hasFailure]

theorem agy_front_writes_iff_failure (found : Option Findings) (result : Option Text) :
    writesBytes (output .agy .front found result) = hasFailure found := by
  rcases found with _ | ⟨failed, noticed, reason, notice⟩
  · rfl
  · cases failed <;> simp [output, agyFront, writesBytes, hasFailure]

theorem agy_back_always_writes (found : Option Findings) (result : Option Text) :
    writesBytes (output .agy .back found result) = true := by
  rcases found with _ | ⟨failed, noticed, reason, notice⟩
  · rfl
  · cases failed <;> cases noticed <;> cases result <;> simp [output, agyBack, writesBytes]

theorem agy_back_overwrite_starts_with_result (found : Option Findings) (given text : Text)
    (h : output .agy .back found (some given) = .overwrite text) : given <+: text := by
  rcases found with _ | ⟨failed, noticed, reason, notice⟩
  · simp [output, agyBack] at h
  · cases failed <;> cases noticed <;> simp [output, agyBack] at h <;>
      (subst h; exact overwriteText_starts_with_result _ _)

theorem agy_back_overwrites_without_result_only_on_failure (found : Option Findings) (text : Text)
    (h : output .agy .back found none = .overwrite text) : hasFailure found = true := by
  rcases found with _ | ⟨failed, noticed, reason, notice⟩
  · simp [output, agyBack] at h
  · cases failed <;> cases noticed <;> simp_all [output, agyBack, hasFailure]

theorem agy_writes_no_bare_notice (layer : Layer) (found : Option Findings) (result : Option Text)
    (text : Text) : output .agy layer found result ≠ .notice text := by
  rcases found with _ | ⟨failed, noticed, reason, notice⟩
  · cases layer <;> simp [output, agyFront, agyBack]
  · cases layer <;> cases failed <;> cases noticed <;> cases result <;>
      simp [output, agyFront, agyBack]

end CommitGate

namespace CommitGate

def sharedFront (host : Host) : Option Findings → Output
  | none => .nothing
  | some f =>
    if host = .agy then if f.failed then .deny f.reason none else .nothing
    else if !f.failed && !f.noticed then .nothing
    else if f.failed then .deny f.reason (systemMessage f) else .notice f.notice

def sharedBack (host : Host) (found : Option Findings) (result : Option Text) : Output :=
  let reason := found.bind fun f => if f.failed then some f.reason else none
  let notice := found.bind systemMessage
  match host, reason, notice, result with
  | .claude, some r, n, _ => .block r n
  | .claude, none, some n, _ => .notice n
  | .claude, none, none, _ => .nothing
  | .agy, some r, _, _ => .overwrite (overwriteText result r)
  | .agy, none, some n, some t => .overwrite (overwriteText (some t) n)
  | .agy, none, _, _ => .emptyObject

theorem shared_output_eq (host : Host) (layer : Layer) (found : Option Findings)
    (result : Option Text) :
    (match layer with
    | .front => sharedFront host found
    | .back => sharedBack host found result) = output host layer found result := by
  rcases found with _ | ⟨failed, noticed, reason, notice⟩
  · cases host <;> cases layer <;> cases result <;> rfl
  · cases host <;> cases layer <;> cases result <;> cases failed <;> cases noticed <;> rfl

end CommitGate
