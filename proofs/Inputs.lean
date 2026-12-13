namespace GitPaths

abbrev Path := List Char

def trimEnd (text : Path) : Path := (text.reverse.dropWhile Char.isWhitespace).reverse

def readPrefix (dir : Path) := trimEnd (dir ++ ['/', '\n'])

theorem preserve_prefix (dir : Path) : readPrefix dir = dir ++ ['/'] := by
  simp [readPrefix, trimEnd, List.dropWhile, Char.isWhitespace]

theorem preserve_inside (dir file : Path) :
    ∃ suffix, dir ++ ['/'] ++ file = readPrefix dir ++ suffix ∧ suffix = file := by
  exact ⟨file, by rw [preserve_prefix]; exact ⟨rfl, rfl⟩⟩

theorem old_trim_loses_leading_space :
    (readPrefix [' ', 'p']).dropWhile Char.isWhitespace = ['p', '/'] ∧
    readPrefix [' ', 'p'] ≠ ['p', '/'] := by decide

theorem distinct_directories (a b : Path) (different : a ≠ b) :
    readPrefix a ≠ readPrefix b := by
  simpa [preserve_prefix] using different

end GitPaths

namespace Discovery

variable {Manager : Type}

def nearest : List (List Manager) → Option (List Manager)
  | [] => none
  | [] :: rest => nearest rest
  | managers :: _ => some managers

theorem nearer_hides_ancestors (manager : Manager) (others : List Manager)
    (ancestors : List (List Manager)) :
    nearest ((manager :: others) :: ancestors) = some (manager :: others) := by rfl

theorem empty_levels_do_not_change_choice (levels : Nat) (dirs : List (List Manager)) :
    nearest (List.replicate levels [] ++ dirs) = nearest dirs := by
  induction levels with
  | zero => rfl
  | succ n ih => simpa [List.replicate_succ, nearest] using ih

def unambiguous (hints : List Manager) (m : Manager) :=
  m ∈ hints ∧ ∀ n ∈ hints, n = m

theorem unique_manager (hints : List Manager) (a b : Manager)
    (ha : unambiguous hints a) (hb : unambiguous hints b) : a = b := hb.2 a ha.1

theorem conflicting_declaration (a b : Manager) (rest : List Manager) (conflict : a ≠ b) :
    ¬ ∃ m, unambiguous (a :: b :: rest) m := by
  rintro ⟨m, _, all⟩
  exact conflict ((all a (by simp)).trans (all b (by simp)).symm)

inductive Line where
  | blank | section (install : Bool) | key (dottedInstall : Bool)

def outside (header : Option Bool) : List Line → Bool
  | [] => false
  | .blank :: tail => outside header tail
  | .section install :: tail => outside (some install) tail
  | .key dotted :: tail => !(header.getD dotted) || outside header tail

theorem install_only (header : Option Bool) (lines : List Line) :
    outside header (.section true :: lines.map (fun _ => Line.key false)) = false := by
  simp only [outside]
  induction lines with
  | nil => rfl
  | cons _ _ ih => simpa [outside] using ih

theorem dotted_inside_other_section :
    outside none [.key true] = false ∧ outside none [.section false, .key true] = true := by decide

end Discovery

namespace Recorder

variable {Token : Type} [DecidableEq Token]

def attach (preload : Token) (options : List Token) :=
  options.filter (· != preload) ++ [preload]

theorem attach_idempotent (p : Token) (options : List Token) :
    attach p (attach p options) = attach p options := by
  simp [attach, List.filter_append, List.filter_filter]

theorem attach_once (p : Token) (options : List Token) :
    (attach p options).filter (· == p) = [p] := by
  simp [attach, List.filter_append, List.filter_filter]

theorem other_options_unchanged (p : Token) (options : List Token) :
    (attach p options).filter (· != p) = options.filter (· != p) := by
  simp [attach, List.filter_append, List.filter_filter]

structure Input where
  owner : Nat
  path : Nat
  kind : Nat
  deriving DecidableEq

def add (seen : Input → Bool) (entry : Input) := fun x => x == entry || seen x

theorem records_iff (seen : Input → Bool) (entries : List Input) (x : Input) :
    entries.foldl add seen x = true ↔ seen x = true ∨ x ∈ entries := by
  induction entries generalizing seen with
  | nil => simp
  | cons y ys ih => simp [ih, add, or_assoc, or_left_comm]

theorem duplicate_is_harmless (seen : Input → Bool) (a : Input) :
    add (add seen a) a = add seen a := by
  funext x
  simp [add]

theorem order_independent (seen : Input → Bool) (xs ys : List Input)
    (same : ∀ x, x ∈ xs ↔ x ∈ ys) : xs.foldl add seen = ys.foldl add seen := by
  funext x
  apply Bool.eq_iff_iff.mpr
  rw [records_iff, records_iff, same x]

theorem path_alone_conflates_owners :
    let a : Input := ⟨0, 1, 0⟩
    let b : Input := ⟨1, 1, 0⟩
    a.path = b.path ∧ add (fun _ => false) a b = false := by decide

end Recorder

namespace GitPaths

def stripLF (s : Path) := if s.getLast? = some '\n' then s.dropLast else s

theorem path_roundtrip (p : Path) : stripLF (p ++ ['\n']) = p := by
  simp [stripLF]

theorem old_trim_alias :
    trimEnd ['w', ' ', '\n'] = trimEnd ['w', '\n'] ∧
    stripLF ['w', ' ', '\n'] ≠ stripLF ['w', '\n'] := by decide

theorem line_delimiter_collision :
    ['x','\n','y','\n'] = ['x','\n'] ++ ['y','\n'] ∧
    ['x','\n','y','\x00'] ≠ ['x','\x00'] ++ ['y','\x00'] := by decide

theorem read_nul (p rest : Path) (valid : '\x00' ∉ p) :
    (p ++ '\x00' :: rest).takeWhile (· != '\x00') = p := by
  induction p with
  | nil => simp
  | cons c cs ih =>
    simp only [List.mem_cons, not_or] at valid
    have h : c ≠ '\x00' := Ne.symm valid.1
    simp [h, ih valid.2]

end GitPaths
