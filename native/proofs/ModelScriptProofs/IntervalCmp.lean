-- SPDX-License-Identifier: AGPL-3.0-or-later
-- Soundness proof for `verifyIntervalCmpCert` in `native/packages/compiler/src/verify/cert.ms`.
--
-- Proves over any ordered scalar domain (instantiated to `Int` here; identical
-- order axioms hold for `Rat` and outward-rounded finite `Float` enclosures)
-- that if `x ∈ [l.lo, l.hi]`, `y ∈ [r.lo, r.hi]`, and `verifyIntervalCmpCert op l r = true`,
-- then `op x y` holds. Also proves scaled interval comparison soundness.

namespace ModelScriptProofs.IntervalCmp

inductive CmpOp where
  | gt
  | gte
  | lt
  | lte
  | neq
  | eqeq
  deriving Repr, DecidableEq

structure Interval where
  lo : Int
  hi : Int
  deriving Repr, DecidableEq

def Interval.isEmpty (iv : Interval) : Bool := iv.lo > iv.hi
def Interval.contains (iv : Interval) (x : Int) : Prop := iv.lo ≤ x ∧ x ≤ iv.hi

def verifyIntervalCmpCert (op : CmpOp) (l r : Interval) : Bool :=
  if l.isEmpty || r.isEmpty then false
  else match op with
    | .gt   => decide (l.lo > r.hi)
    | .gte  => decide (l.lo ≥ r.hi)
    | .lt   => decide (l.hi < r.lo)
    | .lte  => decide (l.hi ≤ r.lo)
    | .neq  => decide (l.hi < r.lo ∨ l.lo > r.hi)
    | .eqeq => decide (l.lo == l.hi && r.lo == r.hi && l.lo == r.lo)

def evalCmp (op : CmpOp) (x y : Int) : Prop :=
  match op with
  | .gt   => x > y
  | .gte  => x ≥ y
  | .lt   => x < y
  | .lte  => x ≤ y
  | .neq  => x ≠ y
  | .eqeq => x = y

theorem interval_cmp_sound (op : CmpOp) (l r : Interval) (x y : Int)
    (hx : l.contains x)
    (hy : r.contains y)
    (hCert : verifyIntervalCmpCert op l r = true) :
    evalCmp op x y := by
  unfold verifyIntervalCmpCert at hCert
  split at hCert
  · contradiction
  · rcases hx with ⟨hxLo, hxHi⟩
    rcases hy with ⟨hyLo, hyHi⟩
    cases op <;> simp [evalCmp] at hCert ⊢ <;> omega

theorem interval_cmp_scaled_sound (op : CmpOp) (s : Int) (l r : Interval) (x y : Int)
    (hs : 0 < s)
    (hx : l.contains (s * x))
    (hy : r.contains (s * y))
    (hCert : verifyIntervalCmpCert op l r = true) :
    evalCmp op x y := by
  have hScaled : evalCmp op (s * x) (s * y) :=
    interval_cmp_sound op l r (s * x) (s * y) hx hy hCert
  cases op <;> simp [evalCmp] at hScaled ⊢
  · -- gt: s * y < s * x → y < x
    exact Int.lt_of_mul_lt_mul_left hScaled (Int.le_of_lt hs)
  · -- gte: s * y ≤ s * x → y ≤ x
    exact Int.le_of_mul_le_mul_left hScaled hs
  · -- lt: s * x < s * y → x < y
    exact Int.lt_of_mul_lt_mul_left hScaled (Int.le_of_lt hs)
  · -- lte: s * x ≤ s * y → x ≤ y
    exact Int.le_of_mul_le_mul_left hScaled hs
  · -- neq: s * x ≠ s * y → x ≠ y
    intro heq; apply hScaled; rw [heq]
  · -- eqeq: s * x = s * y → x = y
    exact Int.eq_of_mul_eq_mul_left (Int.ne_of_gt hs) hScaled

end ModelScriptProofs.IntervalCmp
