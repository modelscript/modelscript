-- SPDX-License-Identifier: AGPL-3.0-or-later
-- Soundness proof for `verifyIntervalCmpCert` in `native/packages/compiler/src/verify/cert.ms`.
--
-- Proves over any ordered scalar domain (instantiated to `Int` here; identical
-- order axioms hold for `Rat` and outward-rounded finite `Float` enclosures)
-- that if `x ∈ [l.lo, l.hi]`, `y ∈ [r.lo, r.hi]`, and `verifyIntervalCmpCert op l r = true`,
-- then `op x y` holds.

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

end ModelScriptProofs.IntervalCmp
