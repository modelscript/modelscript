-- SPDX-License-Identifier: AGPL-3.0-or-later
-- Machine-checked LRAT (RUP unit-propagation) unsatisfiability checker in pure Lean 4 Core.
--
-- Proves `checkLrat_unsat`: if `checkLrat cnf steps = true`, then no truth assignment
-- `α : Nat → Bool` satisfies every clause in `cnf`.

namespace ModelScriptProofs.LratCheck

structure Lit where
  var : Nat
  neg : Bool
  deriving Repr, DecidableEq

def Lit.flip (l : Lit) : Lit := { var := l.var, neg := !l.neg }

def Lit.eval (α : Nat → Bool) (l : Lit) : Bool :=
  if l.neg then !(α l.var) else α l.var

theorem Lit.eval_flip (α : Nat → Bool) (l : Lit) :
    (l.flip).eval α = !(l.eval α) := by
  cases l with
  | mk v n => cases n <;> simp [Lit.flip, Lit.eval]

theorem Lit.flip_invol (l : Lit) : l.flip.flip = l := by
  cases l with
  | mk v n => cases n <;> rfl

abbrev Clause := List Lit
abbrev Cnf := List (Nat × Clause)
abbrev PAssign := List Lit

def Clause.eval (α : Nat → Bool) (c : Clause) : Bool :=
  c.any (Lit.eval α)

def Cnf.eval (α : Nat → Bool) (f : Cnf) : Bool :=
  f.all (fun p => p.2.eval α)

def lookupClause (cnf : Cnf) (cid : Nat) : Option Clause :=
  match cnf with
  | [] => none
  | (id, cl) :: rest => if id == cid then some cl else lookupClause rest cid

theorem lookupClause_mem (cnf : Cnf) (cid : Nat) (cl : Clause)
    (h : lookupClause cnf cid = some cl) : (cid, cl) ∈ cnf := by
  induction cnf with
  | nil => simp [lookupClause] at h
  | cons p rest ih =>
    rcases p with ⟨id, c⟩
    simp only [lookupClause] at h
    by_cases hEq : id = cid
    · subst hEq
      simp only [beq_self_eq_true, ↓reduceIte, Option.some.injEq] at h
      subst h
      exact List.mem_cons_self
    · have hbe : (id == cid) = false := beq_eq_false_iff_ne.mpr hEq
      simp only [hbe, Bool.false_eq_true, ↓reduceIte] at h
      exact List.mem_cons_of_mem _ (ih h)

inductive HintRes where
  | conflict
  | unit (l : Lit)
  | invalid
  deriving Repr, DecidableEq

/-- Collect unassigned/non-falsified literals in `c` given partial assignment `pa`
    (where every literal in `pa` is assumed TRUE). -/
def scanClause (pa : PAssign) (unitAcc : Option Lit) : Clause → HintRes
  | [] =>
      match unitAcc with
      | none   => .conflict
      | some u => .unit u
  | l :: rest =>
      if pa.contains l then .invalid
      else if pa.contains l.flip then scanClause pa unitAcc rest
      else match unitAcc with
        | none   => scanClause pa (some l) rest
        | some u => if u == l then scanClause pa (some u) rest else .invalid

def analyzeClause (pa : PAssign) (c : Clause) : HintRes :=
  scanClause pa none c

/-- Once `unitAcc = some u`, `scanClause` never returns `.conflict`. -/
theorem scanClause_some_ne_conflict (pa : PAssign) (u : Lit) (c : Clause) :
    scanClause pa (some u) c ≠ .conflict := by
  induction c generalizing u with
  | nil => simp [scanClause]
  | cons l rest ih =>
    simp only [scanClause]
    split
    · intro h; cases h
    · split
      · exact ih u
      · split
        · exact ih u
        · intro h; cases h

theorem scanClause_some_unit_sound (α : Nat → Bool) (pa : PAssign) (u : Lit) (c : Clause) (w : Lit)
    (hPa : ∀ l ∈ pa, l.eval α = true)
    (hRes : scanClause pa (some u) c = .unit w) :
    w = u ∧ (u.eval α = true ∨ c.eval α = false) := by
  induction c generalizing u with
  | nil =>
    simp only [scanClause, HintRes.unit.injEq] at hRes
    exact ⟨hRes.symm, Or.inr rfl⟩
  | cons l rest ih =>
    simp only [scanClause] at hRes
    split at hRes
    · cases hRes
    · split at hRes
      · rename_i hFlip
        have hFlipTrue : l.flip.eval α = true := hPa l.flip (List.contains_iff_mem.mp hFlip)
        have hLFalse : l.eval α = false := by
          rw [Lit.eval_flip] at hFlipTrue
          cases hl : l.eval α <;> simp [hl] at hFlipTrue ⊢
        rcases ih u hRes with ⟨rfl, hOr⟩
        refine ⟨rfl, ?_⟩
        rcases hOr with hu | hRest
        · exact Or.inl hu
        · have hrf : rest.any (Lit.eval α) = false := hRest
          exact Or.inr (by simp only [Clause.eval, List.any_cons, hLFalse, hrf, Bool.false_or])
      · split at hRes
        · rename_i hEq
          have hlu : u = l := beq_iff_eq.mp hEq
          subst hlu
          rcases ih u hRes with ⟨rfl, hOr⟩
          refine ⟨rfl, ?_⟩
          cases hu : Lit.eval α w
          · rcases hOr with hContra | hRest
            · simp [hu] at hContra
            · have hrf : rest.any (Lit.eval α) = false := hRest
              exact Or.inr (by simp only [Clause.eval, List.any_cons, hu, hrf, Bool.false_or])
          · exact Or.inl rfl
        · cases hRes

theorem analyzeClause_conflict_false (α : Nat → Bool) (pa : PAssign) (c : Clause)
    (hPa : ∀ l ∈ pa, l.eval α = true)
    (hRes : analyzeClause pa c = .conflict) :
    c.eval α = false := by
  unfold analyzeClause at hRes
  induction c with
  | nil => rfl
  | cons l rest ih =>
    simp only [scanClause] at hRes
    split at hRes
    · cases hRes
    · split at hRes
      · rename_i hFlip
        have hFlipTrue : l.flip.eval α = true := hPa l.flip (List.contains_iff_mem.mp hFlip)
        have hLFalse : l.eval α = false := by
          rw [Lit.eval_flip] at hFlipTrue
          cases hl : l.eval α <;> simp [hl] at hFlipTrue ⊢
        have hrf : rest.any (Lit.eval α) = false := ih hRes
        simp only [Clause.eval, List.any_cons, hLFalse, hrf, Bool.false_or]
      · exact absurd hRes (scanClause_some_ne_conflict pa l rest)

theorem analyzeClause_unit_true (α : Nat → Bool) (pa : PAssign) (c : Clause) (u : Lit)
    (hPa : ∀ l ∈ pa, l.eval α = true)
    (hSat : c.eval α = true)
    (hRes : analyzeClause pa c = .unit u) :
    u.eval α = true := by
  unfold analyzeClause at hRes
  induction c with
  | nil => simp [Clause.eval] at hSat
  | cons l rest ih =>
    simp only [scanClause] at hRes
    split at hRes
    · cases hRes
    · split at hRes
      · rename_i hFlip
        have hFlipTrue : l.flip.eval α = true := hPa l.flip (List.contains_iff_mem.mp hFlip)
        have hLFalse : l.eval α = false := by
          rw [Lit.eval_flip] at hFlipTrue
          cases hl : l.eval α <;> simp [hl] at hFlipTrue ⊢
        simp only [Clause.eval, List.any_cons, hLFalse, Bool.false_or] at hSat
        exact ih hSat hRes
      · rcases scanClause_some_unit_sound α pa l rest u hPa hRes with ⟨rfl, hOr⟩
        rcases hOr with hl | hRestFalse
        · exact hl
        · simp only [Clause.eval, List.any_cons] at hSat
          rw [show rest.any (Lit.eval α) = false from hRestFalse, Bool.or_false] at hSat
          exact hSat

/-- Replay a list of hint clause IDs under partial assignment `pa`. -/
def checkRupHints (cnf : Cnf) (pa : PAssign) : List Nat → Bool
  | [] => false
  | hid :: rest =>
      match lookupClause cnf hid with
      | none => false
      | some cl =>
          match analyzeClause pa cl with
          | .conflict => true
          | .unit u   => checkRupHints cnf (u :: pa) rest
          | .invalid  => false

theorem checkRupHints_unsat (cnf : Cnf) (pa : PAssign) (hints : List Nat) (α : Nat → Bool)
    (hCnf : Cnf.eval α cnf = true)
    (hPa : ∀ l ∈ pa, l.eval α = true)
    (hCheck : checkRupHints cnf pa hints = true) : False := by
  induction hints generalizing pa with
  | nil => simp [checkRupHints] at hCheck
  | cons hid rest ih =>
    simp only [checkRupHints] at hCheck
    split at hCheck
    · cases hCheck
    · rename_i cl hLook
      have hMem : (hid, cl) ∈ cnf := lookupClause_mem cnf hid cl hLook
      have hClSat : cl.eval α = true := by
        unfold Cnf.eval at hCnf
        exact List.all_eq_true.mp hCnf (hid, cl) hMem
      split at hCheck
      · rename_i hConf
        have hFalse := analyzeClause_conflict_false α pa cl hPa hConf
        rw [hClSat] at hFalse
        cases hFalse
      · rename_i u hUnit
        have hUTrue : u.eval α = true := analyzeClause_unit_true α pa cl u hPa hClSat hUnit
        have hPa' : ∀ l ∈ u :: pa, l.eval α = true := by
          intro l hl
          cases List.mem_cons.mp hl with
          | inl hEq => rw [hEq]; exact hUTrue
          | inr hm  => exact hPa l hm
        exact ih (u :: pa) hPa' hCheck
      · cases hCheck

/-- Check a single RUP (Reverse Unit Propagation) step deriving clause `cand` from `cnf`. -/
def checkRupStep (cnf : Cnf) (cand : Clause) (hints : List Nat) : Bool :=
  checkRupHints cnf (cand.map Lit.flip) hints

theorem checkRupStep_sound (cnf : Cnf) (cand : Clause) (hints : List Nat) (α : Nat → Bool)
    (hCnf : Cnf.eval α cnf = true)
    (hCheck : checkRupStep cnf cand hints = true) :
    cand.eval α = true := by
  unfold checkRupStep at hCheck
  cases hSat : cand.eval α with
  | true => rfl
  | false =>
    exfalso
    have hPa : ∀ l ∈ cand.map Lit.flip, l.eval α = true := by
      intro l hl
      rcases List.mem_map.mp hl with ⟨orig, hOrig, rfl⟩
      have hOrigFalse : orig.eval α = false := by
        cases hx : orig.eval α with
        | false => rfl
        | true =>
          have hAny : cand.any (Lit.eval α) = true := List.any_eq_true.mpr ⟨orig, hOrig, hx⟩
          change cand.any (Lit.eval α) = false at hSat
          rw [hAny] at hSat
          cases hSat
      rw [Lit.eval_flip, hOrigFalse]
      rfl
    exact checkRupHints_unsat cnf (cand.map Lit.flip) hints α hCnf hPa hCheck

structure LratStep where
  id     : Nat
  clause : Clause
  hints  : List Nat
  deriving Repr, DecidableEq

/-- Full LRAT proof replay: returns `true` iff the empty clause is validly derived by RUP. -/
def checkLrat (cnf : Cnf) : List LratStep → Bool
  | [] => false
  | st :: rest =>
      if checkRupStep cnf st.clause st.hints then
        if st.clause.isEmpty then true
        else checkLrat ((st.id, st.clause) :: cnf) rest
      else false

/-- Soundness theorem for LRAT proof replay:
    if `checkLrat cnf steps = true`, then `cnf` is unsatisfiable. -/
theorem checkLrat_unsat (cnf : Cnf) (steps : List LratStep)
    (h : checkLrat cnf steps = true) :
    ¬ ∃ α : Nat → Bool, Cnf.eval α cnf = true := by
  rintro ⟨α, hCnf⟩
  induction steps generalizing cnf with
  | nil => simp [checkLrat] at h
  | cons st rest ih =>
    simp only [checkLrat] at h
    split at h
    · rename_i hStep
      have hCandSat : st.clause.eval α = true :=
        checkRupStep_sound cnf st.clause st.hints α hCnf hStep
      split at h
      · rename_i hEmpty
        have hNil : st.clause = [] := List.isEmpty_iff.mp hEmpty
        rw [hNil] at hCandSat
        simp [Clause.eval] at hCandSat
      · have hCnf' : Cnf.eval α ((st.id, st.clause) :: cnf) = true := by
          unfold Cnf.eval at hCnf ⊢
          simp only [List.all_cons, hCandSat, Bool.true_and]
          exact hCnf
        exact ih ((st.id, st.clause) :: cnf) h hCnf'
    · cases h

end ModelScriptProofs.LratCheck
