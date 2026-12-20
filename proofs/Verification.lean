-- One target after a miss on an empty diff. Each token gives the whole
-- snapshot at that event. A sibling edit registers a version for later checks.
namespace Verification

inductive Version where
  | a | append | prepend | middle | b
  deriving BEq, DecidableEq

open Version

def path : Version → String
  | b => "b"
  | _ => "a"

def containsOld (old current : Version) : Bool :=
  old == current || (old == a && (current == append || current == prepend))

def remains (old current : Version) : Bool :=
  old == current || (old == a && current == append)

structure State where
  known : List Version := []
  evidence : Option Version := none

inductive Event where
  | edit (v : Version) (others : List Version)
  | sibling (v : Version) (others : List Version)
  | check (snapshot : List Version)
  | timeout (snapshot : List Version)

open Event

def recheck (s : State) (snapshot : List Version) : Option Version :=
  let preserved := snapshot.find? fun v =>
    s.known.contains v && s.evidence.any (containsOld · v)
  preserved.orElse fun _ =>
    match snapshot with
    | [v] => if s.known.contains v || s.evidence.any (path · == path v) then some v else none
    | _ => none

def step (s : State) : Event → State
  | edit v _ => ⟨v :: s.known, some v⟩
  | sibling v _ => { s with known := v :: s.known }
  | check snapshot => { s with evidence := recheck s snapshot }
  | timeout _ => { s with evidence := none }

def report (s : State) (final : List Version) : Option Version :=
  s.evidence.filter fun old => final.any (remains old)

theorem reverted (events : List Event) (final : List Version) (old : Version)
    (absent : final.any (remains old) = false) :
    report (events.foldl step {}) final ≠ some old := by
  unfold report
  cases (events.foldl step {}).evidence with
  | none => simp
  | some v =>
    by_cases h : v = old
    · simp [h, absent]
    · simp [Option.filter, h]

def histories : List (List Event) :=
  let start := edit a []
  let other := sibling b [a]
  let changes := [append, prepend].flatMap fun v =>
    [[start, other, sibling v [b]], [start, other, sibling v [b], check [v, b]]]
  changes ++ [[start], [start, check [middle]], [start, other, check [middle, b]],
    [start, timeout [a], check [middle]], [start, check [b]],
    [start, other, sibling middle [b], check [middle, b]],
    [start, other, timeout [a, b], check [a, b]],
    [start, other, check [a, b]], [start, check [a], other],
    [start, other, timeout [b]], [start, other, timeout [b], check [b]],
    [start, timeout [], sibling b [], check [b]]]

def name : Version → String
  | a => "a"
  | b => "b"
  | append => "append"
  | prepend => "prepend"
  | middle => "middle"

def snapshotText (vs : List Version) := String.intercalate "," (vs.map name)

def encode : Event → String
  | edit v vs => "edit:" ++ snapshotText (v :: vs)
  | sibling v vs => "sibling:" ++ snapshotText (v :: vs)
  | check vs => "check:" ++ snapshotText vs
  | timeout vs => "timeout:" ++ snapshotText vs

end Verification

open Verification Version

def main : IO Unit := do
  for events in histories do
    for final in [[], [a], [append], [prepend], [middle], [b], [a,b], [append,b], [prepend,b], [middle,b]] do
      let result := report (events.foldl step {}) final
      IO.println s!"{String.intercalate " " (events.map encode)}|{snapshotText final}|{(result.map path).getD "-"}"
