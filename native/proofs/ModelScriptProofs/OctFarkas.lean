-- SPDX-License-Identifier: AGPL-3.0-or-later
-- Soundness proof for `verifyOctFarkasCert` in `native/packages/compiler/src/verify/cert.ms`.
--
-- Each Octagon hypothesis `h = (i, j, c)` encodes `s_j - s_i <= c` where:
--   s_{2*v}   =  x v
--   s_{2*v+1} = -x v
-- Provides both the abstract Farkas theorem (`oct_farkas_sound`), the computable
-- decidable certificate checker (`verifyOctFarkas` + `oct_farkas_decidable_sound`),
-- and Miné integer tightening soundness (`mine_tighten_sound`).

namespace ModelScriptProofs.OctFarkas

/-- Signed variable index: node `2*v` is `+x_v`, node `2*v+1` is `-x_v`. -/
def evalNode (x : Nat → Int) (node : Nat) : Int :=
  let v := node / 2
  if node % 2 == 0 then x v else -(x v)

def flipNode (node : Nat) : Nat :=
  if node % 2 == 0 then node + 1 else node - 1

theorem evalNode_flip (x : Nat → Int) (node : Nat) :
    evalNode x (flipNode node) = -evalNode x node := by
  unfold evalNode flipNode
  have hMod : node % 2 = 0 ∨ node % 2 = 1 := by omega
  rcases hMod with h0 | h1
  · have hd : (node + 1) / 2 = node / 2 := by omega
    have hm : (node + 1) % 2 = 1 := by omega
    simp [h0, hd, hm]
  · have hd : (node - 1) / 2 = node / 2 := by omega
    have hm : (node - 1) % 2 = 0 := by omega
    simp [h1, hd, hm]

/-- Soundness of Miné integer tightening (`floorDiv2(bi + bj)` via Lean `Int.ediv`). -/
theorem mine_tighten_sound (x : Nat → Int) (i j : Nat) (bi bj : Int)
    (hi : evalNode x (flipNode i) - evalNode x i ≤ bi)
    (hj : evalNode x j - evalNode x (flipNode j) ≤ bj) :
    evalNode x j - evalNode x i ≤ (bi + bj) / 2 := by
  rw [evalNode_flip] at hi hj
  omega

structure OctHyp where
  i : Nat
  j : Nat
  c : Int
  deriving Repr, DecidableEq

def OctHyp.holds (x : Nat → Int) (h : OctHyp) : Prop :=
  evalNode x h.j - evalNode x h.i ≤ h.c

structure FarkasTerm where
  hyp   : OctHyp
  coeff : Int
  deriving Repr, DecidableEq

def sumLhs (x : Nat → Int) : List FarkasTerm → Int
  | [] => 0
  | t :: ts => t.coeff * (evalNode x t.hyp.j - evalNode x t.hyp.i) + sumLhs x ts

def sumRhs : List FarkasTerm → Int
  | [] => 0
  | t :: ts => t.coeff * t.hyp.c + sumRhs ts

/-- If every term has `coeff > 0` and holds under `x`, then `sumLhs x ts ≤ sumRhs ts`. -/
theorem sumLhs_le_sumRhs (x : Nat → Int) (ts : List FarkasTerm)
    (hPos : ∀ t ∈ ts, 0 < t.coeff)
    (hHolds : ∀ t ∈ ts, t.hyp.holds x) :
    sumLhs x ts ≤ sumRhs ts := by
  induction ts with
  | nil => simp [sumLhs, sumRhs]
  | cons t ts ih =>
    have htPos : 0 ≤ t.coeff := Int.le_of_lt (hPos t List.mem_cons_self)
    have htHolds : evalNode x t.hyp.j - evalNode x t.hyp.i ≤ t.hyp.c :=
      hHolds t List.mem_cons_self
    have hMul : t.coeff * (evalNode x t.hyp.j - evalNode x t.hyp.i) ≤ t.coeff * t.hyp.c :=
      Int.mul_le_mul_of_nonneg_left htHolds htPos
    have hTail : sumLhs x ts ≤ sumRhs ts :=
      ih (fun u hu => hPos u (List.mem_cons_of_mem _ hu))
         (fun u hu => hHolds u (List.mem_cons_of_mem _ hu))
    simp [sumLhs, sumRhs]
    exact Int.add_le_add hMul hTail

/--
Soundness of pure Octagon Farkas refutation (`tightenSlack == 0` in `cert.ms`):
if every weight is strictly positive, the weighted LHS identically cancels to `0`,
and `sumRhs ts < 0`, then the hypotheses are unsatisfiable over `Int`.
-/
theorem oct_farkas_sound (ts : List FarkasTerm)
    (hPos : ∀ t ∈ ts, 0 < t.coeff)
    (hCancel : ∀ x : Nat → Int, sumLhs x ts = 0)
    (hNeg : sumRhs ts < 0) :
    ¬ ∃ x : Nat → Int, ∀ t ∈ ts, t.hyp.holds x := by
  rintro ⟨x, hHolds⟩
  have hLe : sumLhs x ts ≤ sumRhs ts := sumLhs_le_sumRhs x ts hPos hHolds
  rw [hCancel x] at hLe
  omega

-- ─── Computable decidable checker for live Lean 4 replay ─────────────────────

def nodeSignForVar (node v : Nat) : Int :=
  if node == 2 * v then 1
  else if node == 2 * v + 1 then -1
  else 0

def termVarCoeff (t : FarkasTerm) (v : Nat) : Int :=
  t.coeff * (nodeSignForVar t.hyp.j v - nodeSignForVar t.hyp.i v)

def netCoeff (ts : List FarkasTerm) (v : Nat) : Int :=
  match ts with
  | [] => 0
  | t :: rest => termVarCoeff t v + netCoeff rest v

def sumDotVars (x : Nat → Int) (f : Nat → Int) : Nat → Int
  | 0 => 0
  | n + 1 => sumDotVars x f n + x n * f n

theorem sumDotVars_zero (x : Nat → Int) (f : Nat → Int) (n : Nat)
    (h : ∀ v, v < n → f v = 0) :
    sumDotVars x f n = 0 := by
  induction n with
  | zero => rfl
  | succ k ih =>
    simp [sumDotVars, ih (fun v hv => h v (Nat.lt_succ_of_lt hv)), h k (Nat.lt_succ_self k)]

theorem sumDotVars_nodeSign (x : Nat → Int) (node n : Nat) (hLt : node / 2 < n) :
    sumDotVars x (fun v => nodeSignForVar node v) n = evalNode x node := by
  induction n with
  | zero => omega
  | succ k ih =>
    simp only [sumDotVars]
    by_cases hv : node / 2 = k
    · have hPrev : sumDotVars x (fun v => nodeSignForVar node v) k = 0 :=
        sumDotVars_zero x _ k (fun v hvk => by
          unfold nodeSignForVar
          have hne1 : node ≠ 2 * v := by omega
          have hne2 : node ≠ 2 * v + 1 := by omega
          simp [hne1, hne2])
      rw [hPrev, Int.zero_add]
      unfold nodeSignForVar evalNode
      have hMod : node % 2 = 0 ∨ node % 2 = 1 := by omega
      rcases hMod with h0 | h1
      · have hEq : node = 2 * k := by omega
        simp [hEq]
      · have hEq : node = 2 * k + 1 := by omega
        have hd : (2 * k + 1) / 2 = k := by omega
        simp [hEq, hd]
    · have hLtK : node / 2 < k := by omega
      have hCur : nodeSignForVar node k = 0 := by
        unfold nodeSignForVar
        have hne1 : node ≠ 2 * k := by omega
        have hne2 : node ≠ 2 * k + 1 := by omega
        simp [hne1, hne2]
      rw [ih hLtK, hCur, Int.mul_zero, Int.add_zero]

theorem sumDotVars_add (x : Nat → Int) (f g : Nat → Int) (n : Nat) :
    sumDotVars x (fun v => f v + g v) n = sumDotVars x f n + sumDotVars x g n := by
  induction n with
  | zero => simp [sumDotVars]
  | succ k ih =>
    simp only [sumDotVars, ih, Int.mul_add]
    omega

theorem sumDotVars_sub (x : Nat → Int) (f g : Nat → Int) (n : Nat) :
    sumDotVars x (fun v => f v - g v) n = sumDotVars x f n - sumDotVars x g n := by
  induction n with
  | zero => simp [sumDotVars]
  | succ k ih =>
    simp only [sumDotVars, ih, Int.mul_sub]
    omega

theorem sumDotVars_mul_left (x : Nat → Int) (c : Int) (f : Nat → Int) (n : Nat) :
    sumDotVars x (fun v => c * f v) n = c * sumDotVars x f n := by
  induction n with
  | zero => simp [sumDotVars]
  | succ k ih =>
    simp only [sumDotVars, ih, Int.mul_add]
    have hSwap : x k * (c * f k) = c * (x k * f k) := by
      rw [← Int.mul_assoc, Int.mul_comm (x k) c, Int.mul_assoc]
    rw [hSwap]

def allPos (ts : List FarkasTerm) : Bool :=
  match ts with
  | [] => true
  | t :: rest => decide (0 < t.coeff) && allPos rest

def inRange (numVars : Nat) (ts : List FarkasTerm) : Bool :=
  match ts with
  | [] => true
  | t :: rest => decide (t.hyp.i / 2 < numVars ∧ t.hyp.j / 2 < numVars) && inRange numVars rest

def allZeroCoeffs (ts : List FarkasTerm) : Nat → Bool
  | 0 => true
  | n + 1 => (netCoeff ts n == 0) && allZeroCoeffs ts n

def verifyOctFarkas (numVars : Nat) (ts : List FarkasTerm) : Bool :=
  allPos ts && inRange numVars ts && allZeroCoeffs ts numVars && decide (sumRhs ts < 0)

theorem allPos_sound (ts : List FarkasTerm) (h : allPos ts = true) :
    ∀ t ∈ ts, 0 < t.coeff := by
  induction ts with
  | nil => intro t ht; cases ht
  | cons u us ih =>
    simp only [allPos, Bool.and_eq_true, decide_eq_true_eq] at h
    intro t ht
    cases List.mem_cons.mp ht with
    | inl hEq => rw [hEq]; exact h.1
    | inr ht' => exact ih h.2 t ht'

theorem inRange_sound (numVars : Nat) (ts : List FarkasTerm) (h : inRange numVars ts = true) :
    ∀ t ∈ ts, t.hyp.i / 2 < numVars ∧ t.hyp.j / 2 < numVars := by
  induction ts with
  | nil => intro t ht; cases ht
  | cons u us ih =>
    simp only [inRange, Bool.and_eq_true, decide_eq_true_eq] at h
    intro t ht
    cases List.mem_cons.mp ht with
    | inl hEq => rw [hEq]; exact h.1
    | inr ht' => exact ih h.2 t ht'

theorem allZeroCoeffs_sound (ts : List FarkasTerm) (n : Nat) (h : allZeroCoeffs ts n = true) :
    ∀ v, v < n → netCoeff ts v = 0 := by
  induction n with
  | zero => intro v hv; omega
  | succ k ih =>
    simp only [allZeroCoeffs, Bool.and_eq_true, beq_iff_eq] at h
    intro v hv
    by_cases hvk : v = k
    · rw [hvk]; exact h.1
    · exact ih h.2 v (by omega)

theorem sumLhs_eq_sumDotVars (x : Nat → Int) (numVars : Nat) (ts : List FarkasTerm)
    (hRange : ∀ t ∈ ts, t.hyp.i / 2 < numVars ∧ t.hyp.j / 2 < numVars) :
    sumLhs x ts = sumDotVars x (netCoeff ts) numVars := by
  induction ts with
  | nil =>
    simp only [sumLhs]
    exact (sumDotVars_zero x _ numVars (fun _ _ => rfl)).symm
  | cons t rest ih =>
    have ht := hRange t List.mem_cons_self
    have hRest := fun u hu => hRange u (List.mem_cons_of_mem _ hu)
    simp only [sumLhs, netCoeff]
    rw [sumDotVars_add, ih hRest]
    unfold termVarCoeff
    rw [sumDotVars_mul_left, sumDotVars_sub]
    rw [sumDotVars_nodeSign x t.hyp.j numVars ht.2]
    rw [sumDotVars_nodeSign x t.hyp.i numVars ht.1]

theorem oct_farkas_decidable_sound (numVars : Nat) (ts : List FarkasTerm)
    (h : verifyOctFarkas numVars ts = true) :
    ¬ ∃ x : Nat → Int, ∀ t ∈ ts, t.hyp.holds x := by
  unfold verifyOctFarkas at h
  simp only [Bool.and_eq_true, decide_eq_true_eq] at h
  rcases h with ⟨⟨⟨hPosB, hRangeB⟩, hZeroB⟩, hNeg⟩
  have hPos := allPos_sound ts hPosB
  have hRange := inRange_sound numVars ts hRangeB
  have hZero := allZeroCoeffs_sound ts numVars hZeroB
  apply oct_farkas_sound ts hPos _ hNeg
  intro x
  rw [sumLhs_eq_sumDotVars x numVars ts hRange]
  exact sumDotVars_zero x (netCoeff ts) numVars hZero

end ModelScriptProofs.OctFarkas
