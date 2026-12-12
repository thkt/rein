namespace ProjectTraversal

variable {Path : Type} [DecidableEq Path]

def insertNew (order : List Path) (path : Path) :=
  if path ∈ order then order else order ++ [path]

def insertionOrder (visited pending : List Path) := pending.foldl insertNew visited

theorem visited_prefix (visited pending : List Path) :
    ∃ suffix, insertionOrder visited pending = visited ++ suffix := by
  induction pending generalizing visited with
  | nil => exact ⟨[], by simp [insertionOrder]⟩
  | cons x xs ih =>
    obtain ⟨tail, h⟩ := ih (insertNew visited x)
    change insertionOrder (insertNew visited x) xs = _ at h
    by_cases hx : x ∈ visited
    · exact ⟨tail, by simpa [insertionOrder, insertNew, hx] using h⟩
    · exact ⟨x :: tail, by simpa [insertionOrder, insertNew, hx, List.append_assoc] using h⟩

theorem skipping_visited_preserves_order
    (visited pending : List Path) (x : Path) (seen : x ∈ visited) :
    insertionOrder visited (x :: pending) = insertionOrder visited pending := by
  simp [insertionOrder, insertNew, seen]

theorem next_project (visited pending : List Path) (x : Path) (fresh : x ∉ visited) :
    ∃ tail, insertionOrder visited (x :: pending) = visited ++ x :: tail := by
  obtain ⟨tail, h⟩ := visited_prefix (visited ++ [x]) pending
  exact ⟨tail, by simpa [insertionOrder, insertNew, fresh, List.append_assoc] using h⟩

theorem appending_references_preserves_insertion_order
    (visited pending refs : List Path) (x : Path) (fresh : x ∉ visited) :
    insertionOrder (visited ++ [x]) (pending ++ refs) =
      refs.foldl insertNew (insertionOrder visited (x :: pending)) := by
  simp [insertionOrder, List.foldl_append, insertNew, fresh]

variable {Path : Type} [DecidableEq Path]

def queries (refs : Path → List Path) (remaining : List Path) : List Path → List Path
  | [] => []
  | x :: tail =>
    if _h : x ∈ remaining then
      x :: queries refs (remaining.erase x) (tail ++ refs x)
    else queries refs remaining tail
termination_by pending => (remaining.length, pending.length)
decreasing_by
  · apply Prod.Lex.left
    simp [List.length_erase_of_mem _h, Nat.sub_lt, List.length_pos_of_mem _h]
  · exact Prod.Lex.right _ (by simp)

theorem query_mem (refs : Path → List Path) (remaining pending : List Path) :
    ∀ x ∈ queries refs remaining pending, x ∈ remaining := by
  fun_induction queries refs remaining pending with
  | case1 => simp
  | case2 remaining x tail hx ih =>
    intro y hy
    rcases List.mem_cons.mp hy with rfl | h
    · exact hx
    · exact List.mem_of_mem_erase (ih y h)
  | case3 remaining x tail hx ih => exact ih

theorem once_per_project (refs : Path → List Path) (remaining pending : List Path)
    (unique : remaining.Nodup) : (queries refs remaining pending).Nodup := by
  fun_induction queries refs remaining pending with
  | case1 => simp
  | case2 remaining x tail hx ih =>
    apply List.nodup_cons.mpr
    exact ⟨fun h => unique.not_mem_erase (query_mem _ _ _ x h), ih (unique.erase _)⟩
  | case3 remaining x tail hx ih => exact ih unique

theorem queued_project (refs : Path → List Path) (remaining pending : List Path) (y : Path)
    (eligible : y ∈ remaining) (queued : y ∈ pending) : y ∈ queries refs remaining pending := by
  fun_induction queries refs remaining pending with
  | case1 => simp_all
  | case2 remaining x tail hx ih =>
    by_cases eq : y = x
    · simp [eq]
    · have later : y ∈ tail := (List.mem_cons.mp queued).resolve_left eq
      exact List.mem_cons_of_mem _ (ih (by simpa [List.mem_erase_of_ne eq] using eligible)
        (List.mem_append_left _ later))
  | case3 remaining x tail hx ih =>
    have ne : y ≠ x := fun eq => hx (eq ▸ eligible)
    exact ih eligible ((List.mem_cons.mp queued).resolve_left ne)

theorem follows_reference (refs : Path → List Path) (remaining pending : List Path) :
    ∀ x ∈ queries refs remaining pending, ∀ y ∈ refs x, y ∈ remaining →
      y ∈ queries refs remaining pending := by
  fun_induction queries refs remaining pending with
  | case1 => simp
  | case2 remaining first tail hf ih =>
    intro x hx y hy eligible
    by_cases eq : y = first
    · simp [eq]
    · have later : y ∈ remaining.erase first := by
        simpa [List.mem_erase_of_ne eq] using eligible
      apply List.mem_cons_of_mem
      rcases List.mem_cons.mp hx with rfl | inTail
      · exact queued_project _ _ _ _ later (List.mem_append_right _ hy)
      · exact ih x inTail y hy later
  | case3 remaining first tail hf ih => exact ih

def freshChain : Nat → List Nat → List Nat
  | 0, queue => queue
  | _ + 1, [] => []
  | steps + 1, x :: rest => freshChain steps (rest ++ [x + 1])

theorem fresh_reference_chain_never_empties (steps first : Nat) :
    freshChain steps [first] = [first + steps] := by
  induction steps generalizing first with
  | zero => rfl
  | succ n ih => simpa [freshChain, Nat.add_assoc, Nat.add_comm, Nat.add_left_comm] using ih (first + 1)

end ProjectTraversal
