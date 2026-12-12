namespace Verification

inductive Status where
  | unknown | existing | added
  deriving DecidableEq

inductive Event where
  | otherEdit | missed | failed | detected | editedDetection
  deriving DecidableEq

structure History where
  edited : Bool
  missed : Bool
  sinceMiss : Bool
  deriving DecidableEq

def advance (h : History) : Event → History
  | .otherEdit | .editedDetection => ⟨true, h.missed, h.missed⟩
  | .missed => { h with missed := true, sinceMiss := false }
  | _ => h

structure Flags where
  existing : Bool
  added : Bool
  deriving DecidableEq

def previous (f : Flags) (h : History) : Event → Flags
  | .otherEdit => f
  | .missed | .failed => { f with added := false }
  | e =>
    if !(advance h e).edited || f.existing then { f with existing := true }
    else if e = .editedDetection ∨ h.sinceMiss then { f with added := true }
    else f

def step (s : Status) (h : History) : Event → Status
  | .otherEdit => s
  | .missed | .failed => if s = .added then .unknown else s
  | e =>
    if !(advance h e).edited || s == .existing then .existing
    else if e = .editedDetection ∨ h.sinceMiss then .added
    else s

def encode (s : Status) : Flags := ⟨s == .existing, s == .added⟩

def Valid (s : Status) (h : History) : Prop :=
  (s = .added → h.edited = true) ∧
  (h.sinceMiss = true → h.edited = true ∧ h.missed = true)

theorem simulation (s : Status) (h : History) (e : Event) (ok : Valid s h) :
    previous (encode s) h e = encode (step s h e) ∧ Valid (step s h e) (advance h e) := by
  obtain ⟨edited, missed, sinceMiss⟩ := h
  cases s <;> cases e <;> cases edited <;> cases missed <;> cases sinceMiss <;>
    simp_all [Valid, previous, encode, step, advance] <;> decide

def replay (s : Status) (h : History) : List Event → Status
  | [] => s
  | e :: es => replay (step s h e) (advance h e) es

def oldReplay (f : Flags) (h : History) : List Event → Flags
  | [] => f
  | e :: es => oldReplay (previous f h e) (advance h e) es

theorem equivalent (events : List Event) (s : Status) (h : History) (ok : Valid s h) :
    oldReplay (encode s) h events = encode (replay s h events) := by
  induction events generalizing s h with
  | nil => rfl
  | cons e es ih =>
    obtain ⟨same, valid⟩ := simulation s h e ok
    rw [oldReplay, replay, same, ih _ _ valid]

def initial : History := ⟨false, false, false⟩

theorem never_both (events : List Event) :
    oldReplay ⟨false, false⟩ initial events ≠ ⟨true, true⟩ := by
  change oldReplay (encode .unknown) initial events ≠ _
  rw [equivalent events .unknown initial (by simp [Valid, initial])]
  cases replay .unknown initial events <;> decide

theorem existing_is_permanent (events : List Event) (h : History) :
    replay .existing h events = .existing := by
  induction events generalizing h with
  | nil => rfl
  | cons e es ih =>
    have keep : step .existing h e = .existing := by cases e <;> simp [step]
    rw [replay, keep, ih]

theorem sibling_detection_needs_prior_miss :
    replay .unknown initial [.otherEdit, .detected] = .unknown ∧
    replay .unknown initial [.missed, .otherEdit, .detected] = .added := by decide

theorem earlier_miss_does_not_imply_fresh_evidence :
    replay .unknown initial [.missed, .otherEdit, .detected, .failed, .detected] = .added := by decide

theorem later_miss_resets_evidence :
    replay .unknown initial [.missed, .otherEdit, .detected, .missed, .detected] = .unknown := by decide

structure Log where
  edits : Nat
  lastMiss : Option Nat

def record (log : Log) : Event → Log
  | .otherEdit | .editedDetection => { log with edits := log.edits + 1 }
  | .missed => { log with lastMiss := some log.edits }
  | _ => log

def summary (log : Log) : History :=
  ⟨decide (0 < log.edits), log.lastMiss.isSome,
    log.lastMiss.any (fun n => decide (n < log.edits))⟩

def bounded (log : Log) := ∀ n, log.lastMiss = some n → n ≤ log.edits

theorem summary_step (log : Log) (e : Event) (ok : bounded log) :
    summary (record log e) = advance (summary log) e ∧ bounded (record log e) := by
  obtain ⟨edits, _ | missed⟩ := log
  · cases e <;> simp [summary, record, advance, bounded] <;> rfl
  · have le : missed ≤ edits := ok missed rfl
    have lt : missed < edits + 1 := by omega
    cases e <;> simp [summary, record, advance, bounded, le, lt] <;>
      first | rfl | exact ⟨rfl, rfl⟩ | omega

theorem summary_valid (log : Log) (ok : bounded log) : Valid .unknown (summary log) := by
  obtain ⟨edits, _ | missed⟩ := log
  · simp [Valid, summary]
  · have le := ok missed rfl
    simp [Valid, summary]
    omega

end Verification
