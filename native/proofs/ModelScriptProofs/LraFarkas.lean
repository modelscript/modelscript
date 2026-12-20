-- SPDX-License-Identifier: AGPL-3.0-or-later
-- Soundness proof for `verifyLraFarkasCert` & `verifyLraIntFarkasCert`
-- in `native/packages/compiler/src/verify/cert.ms`.
--
-- For linear inequalities `a_k · x ≤ b_k`, if there exist positive weights `λ_k > 0`
-- such that `∑ λ_k a_k = 0` and `∑ λ_k b_k < 0`, then no assignment `x` satisfies all
-- inequalities simultaneously (Farkas' Lemma, sound direction).

namespace ModelScriptProofs.LraFarkas

def dot (x a : List Int) : Int :=
  match x, a with
  | vx :: xs, va :: as => vx * va + dot xs as
  | _, _ => 0

structure LraHyp where
  coeffs : List Int
  rhs    : Int
  deriving Repr, DecidableEq

def LraHyp.holds (x : List Int) (h : LraHyp) : Prop :=
  dot x h.coeffs ≤ h.rhs

structure LraTerm where
  hyp   : LraHyp
  coeff : Int
  deriving Repr, DecidableEq

def weightedLhs (x : List Int) : List LraTerm → Int
  | [] => 0
  | t :: ts => t.coeff * dot x t.hyp.coeffs + weightedLhs x ts

def weightedRhs : List LraTerm → Int
  | [] => 0
  | t :: ts => t.coeff * t.hyp.rhs + weightedRhs ts

theorem weightedLhs_le_weightedRhs (x : List Int) (ts : List LraTerm)
    (hPos : ∀ t ∈ ts, 0 < t.coeff)
    (hHolds : ∀ t ∈ ts, t.hyp.holds x) :
    weightedLhs x ts ≤ weightedRhs ts := by
  induction ts with
  | nil => simp [weightedLhs, weightedRhs]
  | cons t ts ih =>
    have htPos : 0 ≤ t.coeff := Int.le_of_lt (hPos t List.mem_cons_self)
    have htHolds : dot x t.hyp.coeffs ≤ t.hyp.rhs := hHolds t List.mem_cons_self
    have hMul : t.coeff * dot x t.hyp.coeffs ≤ t.coeff * t.hyp.rhs :=
      Int.mul_le_mul_of_nonneg_left htHolds htPos
    have hTail : weightedLhs x ts ≤ weightedRhs ts :=
      ih (fun u hu => hPos u (List.mem_cons_of_mem _ hu))
         (fun u hu => hHolds u (List.mem_cons_of_mem _ hu))
    simp [weightedLhs, weightedRhs]
    exact Int.add_le_add hMul hTail

theorem lra_farkas_sound (ts : List LraTerm)
    (hPos : ∀ t ∈ ts, 0 < t.coeff)
    (hCancel : ∀ x : List Int, weightedLhs x ts = 0)
    (hNeg : weightedRhs ts < 0) :
    ¬ ∃ x : List Int, ∀ t ∈ ts, t.hyp.holds x := by
  rintro ⟨x, hHolds⟩
  have hLe : weightedLhs x ts ≤ weightedRhs ts := weightedLhs_le_weightedRhs x ts hPos hHolds
  rw [hCancel x] at hLe
  omega

-- ─── Computable decidable checker for live Lean 4 replay ─────────────────────

def listGetD (xs : List Int) (k : Nat) : Int :=
  match xs, k with
  | x :: _, 0 => x
  | _ :: rest, k' + 1 => listGetD rest k'
  | [], _ => 0

def colSum (ts : List LraTerm) (col : Nat) : Int :=
  match ts with
  | [] => 0
  | t :: rest => t.coeff * listGetD t.hyp.coeffs col + colSum rest col

def allPos (ts : List LraTerm) : Bool :=
  match ts with
  | [] => true
  | t :: rest => decide (0 < t.coeff) && allPos rest

def allLenEq (numVars : Nat) (ts : List LraTerm) : Bool :=
  match ts with
  | [] => true
  | t :: rest => (t.hyp.coeffs.length == numVars) && allLenEq numVars rest

def allColsZero (ts : List LraTerm) : Nat → Bool
  | 0 => true
  | n + 1 => (colSum ts n == 0) && allColsZero ts n

def verifyLraFarkas (numVars : Nat) (ts : List LraTerm) : Bool :=
  allPos ts && allLenEq numVars ts && allColsZero ts numVars && decide (weightedRhs ts < 0)

theorem allPos_sound (ts : List LraTerm) (h : allPos ts = true) :
    ∀ t ∈ ts, 0 < t.coeff := by
  induction ts with
  | nil => intro t ht; cases ht
  | cons u us ih =>
    simp only [allPos, Bool.and_eq_true, decide_eq_true_eq] at h
    intro t ht
    cases List.mem_cons.mp ht with
    | inl hEq => rw [hEq]; exact h.1
    | inr ht' => exact ih h.2 t ht'

theorem allColsZero_sound (ts : List LraTerm) (n : Nat) (h : allColsZero ts n = true) :
    ∀ c, c < n → colSum ts c = 0 := by
  induction n with
  | zero => intro c hc; omega
  | succ k ih =>
    simp only [allColsZero, Bool.and_eq_true, beq_iff_eq] at h
    intro c hc
    by_cases hck : c = k
    · rw [hck]; exact h.1
    · exact ih h.2 c (by omega)

def tailTerm (t : LraTerm) : LraTerm :=
  { hyp := { coeffs := t.hyp.coeffs.tail, rhs := t.hyp.rhs }, coeff := t.coeff }

theorem weightedLhs_cons_decomp (vx : Int) (xs : List Int) (ts : List LraTerm) :
    weightedLhs (vx :: xs) ts =
    vx * colSum ts 0 + weightedLhs xs (ts.map tailTerm) := by
  induction ts with
  | nil => simp [weightedLhs, colSum]
  | cons t rest ih =>
    cases hC : t.hyp.coeffs with
    | nil =>
      simp only [weightedLhs, colSum, hC, listGetD, dot, List.map_cons, tailTerm, List.tail_nil, Int.mul_zero, Int.zero_add, ih]
    | cons c0 cs =>
      simp only [weightedLhs, colSum, hC, listGetD, dot, List.map_cons, tailTerm, List.tail_cons, ih, Int.mul_add]
      have hSw : t.coeff * (vx * c0) = vx * (t.coeff * c0) := by
        rw [← Int.mul_assoc, Int.mul_comm t.coeff vx, Int.mul_assoc]
      rw [hSw]
      omega

theorem weightedLhs_nil (ts : List LraTerm) : weightedLhs [] ts = 0 := by
  induction ts with
  | nil => rfl
  | cons t rest ih => simp [weightedLhs, dot, ih]

theorem colSum_tail (ts : List LraTerm) (col : Nat) :
    colSum (ts.map tailTerm) col = colSum ts (col + 1) := by
  induction ts with
  | nil => rfl
  | cons t rest ih =>
    cases hC : t.hyp.coeffs with
    | nil => simp [colSum, tailTerm, hC, listGetD, ih]
    | cons c0 cs => simp [colSum, tailTerm, hC, listGetD, ih]

theorem weightedLhs_eq_zero_of_cols (x : List Int) (ts : List LraTerm) (n : Nat)
    (hAll : ∀ c, c < n → colSum ts c = 0)
    (hLen : ∀ t ∈ ts, t.hyp.coeffs.length ≤ n) :
    weightedLhs x ts = 0 := by
  induction x generalizing ts n with
  | nil => exact weightedLhs_nil ts
  | cons vx xs ihx =>
    cases n with
    | zero =>
      induction ts with
      | nil => rfl
      | cons t rest ih =>
        have ht0 := hLen t List.mem_cons_self
        have hNil : t.hyp.coeffs = [] := List.eq_nil_of_length_eq_zero (by omega)
        simp only [weightedLhs, hNil, dot, Int.mul_zero, Int.zero_add]
        exact ih (fun c hc => by omega) (fun u hu => hLen u (List.mem_cons_of_mem _ hu))
    | succ k =>
      rw [weightedLhs_cons_decomp, hAll 0 (Nat.zero_lt_succ k), Int.mul_zero, Int.zero_add]
      exact ihx (ts.map tailTerm) k
        (fun c hc => by
          rw [colSum_tail]
          exact hAll (c + 1) (by omega))
        (fun u hu => by
          simp only [List.mem_map] at hu
          rcases hu with ⟨t, ht, rfl⟩
          have := hLen t ht
          cases hC : t.hyp.coeffs with
          | nil => simp [tailTerm, hC]
          | cons _ cs =>
            simp only [tailTerm, hC, List.tail_cons]
            rw [hC] at this
            simp only [List.length_cons] at this
            omega)

theorem allLenEq_le (numVars : Nat) (ts : List LraTerm) (h : allLenEq numVars ts = true) :
    ∀ t ∈ ts, t.hyp.coeffs.length ≤ numVars := by
  induction ts with
  | nil => intro t ht; cases ht
  | cons u us ih =>
    simp only [allLenEq, Bool.and_eq_true, beq_iff_eq] at h
    intro t ht
    cases List.mem_cons.mp ht with
    | inl hEq => rw [hEq]; omega
    | inr ht' => exact ih h.2 t ht'

theorem lra_farkas_decidable_sound (numVars : Nat) (ts : List LraTerm)
    (h : verifyLraFarkas numVars ts = true) :
    ¬ ∃ x : List Int, ∀ t ∈ ts, t.hyp.holds x := by
  unfold verifyLraFarkas at h
  simp only [Bool.and_eq_true, decide_eq_true_eq] at h
  rcases h with ⟨⟨⟨hPosB, hLenB⟩, hColsB⟩, hNeg⟩
  have hPos := allPos_sound ts hPosB
  have hLen := allLenEq_le numVars ts hLenB
  have hCols := allColsZero_sound ts numVars hColsB
  apply lra_farkas_sound ts hPos _ hNeg
  intro x
  exact weightedLhs_eq_zero_of_cols x ts numVars hCols hLen

end ModelScriptProofs.LraFarkas
