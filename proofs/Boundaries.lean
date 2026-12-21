-- Model at the boundary after decoding. Counts are natural numbers.
namespace ReportCounts

def accept (success allow : Bool) (passed total : Nat) : Prop :=
  success = true ∧ 0 < total ∧ total ≤ 9007199254740991 ∧
  0 < passed ∧ passed ≤ total ∧ (allow = true ∨ passed = total)

theorem strict {ok : Bool} {p n : Nat} (h : accept ok false p n) :
    ok = true ∧ 0 < p ∧ p = n := by
  simp [accept] at h
  exact ⟨h.1, h.2.2.2.1, h.2.2.2.2.2⟩

theorem skippedBound {ok : Bool} {p n : Nat} (h : accept ok true p n) :
    0 < p ∧ p ≤ n := ⟨h.2.2.2.1, h.2.2.2.2.1⟩

end ReportCounts

namespace Diagnosis
-- Lexicographic positions, half-open ranges within one revision and file.
abbrev Point := Nat × Nat
def lt (a b : Point) := a.1 < b.1 ∨ (a.1 = b.1 ∧ a.2 < b.2)
def inside (p a b : Point) := ¬ lt p a ∧ lt p b
def overlap (a b c d : Point) := lt a d ∧ lt c b

theorem uniqueCharge {p a b c d : Point} (h : ¬ overlap a b c d)
    (left : inside p a b) : ¬ inside p c d := by
  unfold inside at *
  unfold overlap at h
  unfold lt at *
  omega

theorem touching (a b c : Point) : ¬ overlap a b b c := by
  unfold overlap lt
  omega

theorem everyOverlapHasWitness {a b c d : Point}
    (ab : lt a b) (cd : lt c d) (h : overlap a b c d) :
    ∃ p, inside p a b ∧ inside p c d := by
  by_cases ac : lt a c
  · refine ⟨c, ?_⟩
    unfold inside
    unfold overlap at h
    unfold lt at *
    omega
  · refine ⟨a, ?_⟩
    unfold inside
    unfold overlap at h
    unfold lt at *
    omega
end Diagnosis

namespace Speed
-- Integer gains in a common time unit, already sorted. No rounding model.
def stable (low high sum : Int) := low > 0 ∧ low > high - low ∧ sum > 0

theorem three {a b c : Int} (ab : a ≤ b) (bc : b ≤ c)
    (h : stable a c (a+b+c)) : 0 < a ∧ 0 < b ∧ 0 < c ∧ c < 2*a := by
  unfold stable at h
  omega

theorem six {a b c d e f : Int} (bc : b ≤ c) (cd : c ≤ d) (de : d ≤ e) (ef : e ≤ f)
    (h : stable b f (a+b+c+d+e+f)) :
    0 < b ∧ 0 < c ∧ 0 < d ∧ 0 < e ∧ 0 < f ∧ -a < b+c+d+e+f := by
  unfold stable at h
  omega

theorem oneLossAllowed : stable 2 3 (-1+2+2+2+2+3) := by
  unfold stable
  decide
end Speed

namespace Control
-- A transition of local-controls.reduce either advances one position
-- or deletes a candidate and restarts. The length never increases.
def rank (size index : Nat) := size * (size + 1) + (size - index)
theorem advance (n i : Nat) (h : i < n) : rank n (i+1) < rank n i := by
  unfold rank
  omega

theorem restart (n i : Nat) : rank n 0 < rank (n+1) i := by
  unfold rank
  simp only [Nat.add_mul, Nat.mul_add, Nat.one_mul, Nat.mul_one]
  omega

-- For nonmonotone observations no single removal need succeed even when
-- a smaller witness exists. Bits 1,2,4 represent three distinct files.
def hit (mask : Nat) := mask = 7 ∨ mask = 1
theorem localNotGlobal :
    hit 7 ∧ ¬ hit 6 ∧ ¬ hit 5 ∧ ¬ hit 3 ∧ hit 1 := by
  unfold hit
  decide
end Control

namespace VerifiedInputs
variable {Path Digest : Type}
abbrev Snapshot (P D : Type) := P → Option D

def eligible (saved now : Snapshot Path Digest) (p : Path) : Prop :=
  (∀ q, saved q ≠ none → now q ≠ none) ∧ saved p ≠ none ∧ saved p = now p

theorem reverted {saved now : Snapshot Path Digest} {q : Path}
    (old : saved q ≠ none) (absent : now q = none) (p : Path) :
    ¬ eligible saved now p := fun h => h.1 q old absent

theorem added {saved now : Snapshot Path Digest} {p : Path}
    (extra : saved p = none) : ¬ eligible saved now p := fun h => h.2.1 extra

-- Filewise equality alone cannot certify joint behaviour.
theorem pairCounterexample :
    let saved := fun _ : Bool => some 2
    let now := fun p : Bool => if p then some 2 else none
    saved true = now true ∧ ¬ eligible saved now true := by
  exact ⟨rfl, reverted (q := false) (by decide) rfl true⟩
end VerifiedInputs
