-- SPDX-License-Identifier: AGPL-3.0-or-later
-- Soundness proof for `verifyLraFarkasCert` in `native/packages/compiler/src/verify/cert.ms`.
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

end ModelScriptProofs.LraFarkas
