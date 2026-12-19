-- SPDX-License-Identifier: AGPL-3.0-or-later
-- Soundness proof for `verifyOctFarkasCert` in `native/packages/compiler/src/verify/cert.ms`.
--
-- Each Octagon hypothesis `h = (i, j, c)` encodes `s_j - s_i <= c` where:
--   s_{2*v}   =  x v
--   s_{2*v+1} = -x v
-- A Farkas certificate is a list of `(hyp, coeff)` pairs with every `coeff > 0`.
-- If the weighted sum cancels all variable coefficients (net coeff = 0 for every `v`)
-- and `rhsSum < 0`, then no assignment `x : Nat → Int` can satisfy all hypotheses.

namespace ModelScriptProofs.OctFarkas

/-- Signed variable index: node `2*v` is `+x_v`, node `2*v+1` is `-x_v`. -/
def evalNode (x : Nat → Int) (node : Nat) : Int :=
  let v := node / 2
  if node % 2 == 0 then x v else -(x v)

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
if every weight is strictly positive, the weighted LHS identically cancels to `0`
(equivalent to `coef[2*v] - coef[2*v+1] == 0` for all `v`), and `sumRhs ts < 0`,
then the hypotheses are unsatisfiable over `Int`.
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

end ModelScriptProofs.OctFarkas
