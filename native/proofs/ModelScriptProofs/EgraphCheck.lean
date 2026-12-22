-- SPDX-License-Identifier: AGPL-3.0-or-later
-- Machine-checked E-graph rewrite derivation checker in pure Lean 4 Core.
--
-- Rule IDs match `native/packages/compiler/src/passes/mir-opt/mir-egraph.ms`:
--   1=ADD_ZERO_R, 2=ADD_ZERO_L, 3=SUB_ZERO, 4=SUB_SELF, 5=MUL_ONE_R, 6=MUL_ONE_L,
--   7=MUL_ZERO_R, 8=MUL_ZERO_L, 10=AND_ZERO, 11=OR_ZERO, 12=XOR_ZERO, 13=XOR_SELF,
--   14=AND_SELF, 15=OR_SELF, 16=SHL_ZERO, 18=AND_ALLONES, 19=MUL_POW2_SHL,
--   20=MUL_TWO_ADD, 23=CONST_FOLD, 24=COMM_CANON, 25=ASSOC_ADD, 26=ASSOC_MUL,
--   27=NEG_NEG, 28=NOT_NOT.
-- Evaluates over exact wrapping `BitVec 32` semantics and proves `checkEgraphDerivation_sound`.

namespace ModelScriptProofs.EgraphCheck

inductive EExpr where
  | const  (v : Int)
  | var    (id : Nat)
  | add    (a b : EExpr)
  | sub    (a b : EExpr)
  | mul    (a b : EExpr)
  | neg    (a : EExpr)
  | xor    (a b : EExpr)
  | and    (a b : EExpr)
  | or     (a b : EExpr)
  | shl    (a b : EExpr)
  | bitnot (a : EExpr)
  deriving Repr, DecidableEq

def eval (ρ : Nat → BitVec 32) : EExpr → BitVec 32
  | .const v  => BitVec.ofInt 32 v
  | .var id   => ρ id
  | .add a b  => eval ρ a + eval ρ b
  | .sub a b  => eval ρ a - eval ρ b
  | .mul a b  => eval ρ a * eval ρ b
  | .neg a    => -(eval ρ a)
  | .xor a b  => eval ρ a ^^^ eval ρ b
  | .and a b  => eval ρ a &&& eval ρ b
  | .or  a b  => eval ρ a ||| eval ρ b
  | .shl a b  => eval ρ a <<< ((eval ρ b).toNat % 32)
  | .bitnot a => ~~~(eval ρ a)

/-- E-graph rewrite rules matching `mir-egraph.ms` rule IDs. -/
inductive EgRule where
  | refl        -- 0
  | addZeroR    -- 1
  | addZeroL    -- 2
  | subZero     -- 3
  | subSelf     -- 4
  | mulOneR     -- 5
  | mulOneL     -- 6
  | mulZeroR    -- 7
  | mulZeroL    -- 8
  | andZero     -- 10
  | orZero      -- 11
  | xorZero     -- 12
  | xorSelf     -- 13
  | andSelf     -- 14
  | orSelf      -- 15
  | shlZero     -- 16
  | andAllOnes  -- 18
  | mulPow2Shl  -- 19
  | mulTwoAdd   -- 20
  | constFold   -- 23
  | commCanon   -- 24
  | assocAdd    -- 25
  | assocMul    -- 26
  | negNeg      -- 27
  | notNot      -- 28
  deriving Repr, DecidableEq

def EgRule.toId : EgRule → Nat
  | .refl       => 0
  | .addZeroR   => 1
  | .addZeroL   => 2
  | .subZero    => 3
  | .subSelf    => 4
  | .mulOneR    => 5
  | .mulOneL    => 6
  | .mulZeroR   => 7
  | .mulZeroL   => 8
  | .andZero    => 10
  | .orZero     => 11
  | .xorZero    => 12
  | .xorSelf    => 13
  | .andSelf    => 14
  | .orSelf     => 15
  | .shlZero    => 16
  | .andAllOnes => 18
  | .mulPow2Shl => 19
  | .mulTwoAdd  => 20
  | .constFold  => 23
  | .commCanon  => 24
  | .assocAdd   => 25
  | .assocMul   => 26
  | .negNeg     => 27
  | .notNot     => 28

def EgRule.ofId : Nat → Option EgRule
  | 0  => some .refl
  | 1  => some .addZeroR
  | 2  => some .addZeroL
  | 3  => some .subZero
  | 4  => some .subSelf
  | 5  => some .mulOneR
  | 6  => some .mulOneL
  | 7  => some .mulZeroR
  | 8  => some .mulZeroL
  | 10 => some .andZero
  | 11 => some .orZero
  | 12 => some .xorZero
  | 13 => some .xorSelf
  | 14 => some .andSelf
  | 15 => some .orSelf
  | 16 => some .shlZero
  | 18 => some .andAllOnes
  | 19 => some .mulPow2Shl
  | 20 => some .mulTwoAdd
  | 23 => some .constFold
  | 24 => some .commCanon
  | 25 => some .assocAdd
  | 26 => some .assocMul
  | 27 => some .negNeg
  | 28 => some .notNot
  | _  => none

def isZeroConst (e : EExpr) : Bool :=
  match e with
  | .const v => BitVec.ofInt 32 v == 0
  | _        => false

def isOneConst (e : EExpr) : Bool :=
  match e with
  | .const v => BitVec.ofInt 32 v == 1
  | _        => false

def isAllOnesConst (e : EExpr) : Bool :=
  match e with
  | .const v => BitVec.ofInt 32 v == BitVec.allOnes 32
  | _        => false

def evalConstBv : EExpr → Option (BitVec 32)
  | .const v  => some (BitVec.ofInt 32 v)
  | .var _    => none
  | .add a b  => do return (← evalConstBv a) + (← evalConstBv b)
  | .sub a b  => do return (← evalConstBv a) - (← evalConstBv b)
  | .mul a b  => do return (← evalConstBv a) * (← evalConstBv b)
  | .neg a    => do return -(← evalConstBv a)
  | .xor a b  => do return (← evalConstBv a) ^^^ (← evalConstBv b)
  | .and a b  => do return (← evalConstBv a) &&& (← evalConstBv b)
  | .or  a b  => do return (← evalConstBv a) ||| (← evalConstBv b)
  | .shl a b  => do return (← evalConstBv a) <<< ((← evalConstBv b).toNat % 32)
  | .bitnot a => do return ~~~(← evalConstBv a)

theorem evalConstBv_sound (ρ : Nat → BitVec 32) (e : EExpr) (v : BitVec 32)
    (h : evalConstBv e = some v) : eval ρ e = v := by
  induction e generalizing v with
  | const c => simp [evalConstBv] at h; subst h; rfl
  | var _   => simp [evalConstBv] at h
  | add a b iha ihb =>
    simp only [evalConstBv, Option.bind_eq_bind] at h
    cases ha : evalConstBv a with
    | none => simp [ha] at h
    | some va =>
      cases hb : evalConstBv b with
      | none => simp [ha, hb] at h
      | some vb => simp [ha, hb] at h; subst h; simp [eval, iha va ha, ihb vb hb]
  | sub a b iha ihb =>
    simp only [evalConstBv, Option.bind_eq_bind] at h
    cases ha : evalConstBv a with
    | none => simp [ha] at h
    | some va =>
      cases hb : evalConstBv b with
      | none => simp [ha, hb] at h
      | some vb => simp [ha, hb] at h; subst h; simp [eval, iha va ha, ihb vb hb]
  | mul a b iha ihb =>
    simp only [evalConstBv, Option.bind_eq_bind] at h
    cases ha : evalConstBv a with
    | none => simp [ha] at h
    | some va =>
      cases hb : evalConstBv b with
      | none => simp [ha, hb] at h
      | some vb => simp [ha, hb] at h; subst h; simp [eval, iha va ha, ihb vb hb]
  | neg a iha =>
    simp only [evalConstBv, Option.bind_eq_bind] at h
    cases ha : evalConstBv a with
    | none => simp [ha] at h
    | some va => simp [ha] at h; subst h; simp [eval, iha va ha]
  | xor a b iha ihb =>
    simp only [evalConstBv, Option.bind_eq_bind] at h
    cases ha : evalConstBv a with
    | none => simp [ha] at h
    | some va =>
      cases hb : evalConstBv b with
      | none => simp [ha, hb] at h
      | some vb => simp [ha, hb] at h; subst h; simp [eval, iha va ha, ihb vb hb]
  | and a b iha ihb =>
    simp only [evalConstBv, Option.bind_eq_bind] at h
    cases ha : evalConstBv a with
    | none => simp [ha] at h
    | some va =>
      cases hb : evalConstBv b with
      | none => simp [ha, hb] at h
      | some vb => simp [ha, hb] at h; subst h; simp [eval, iha va ha, ihb vb hb]
  | or a b iha ihb =>
    simp only [evalConstBv, Option.bind_eq_bind] at h
    cases ha : evalConstBv a with
    | none => simp [ha] at h
    | some va =>
      cases hb : evalConstBv b with
      | none => simp [ha, hb] at h
      | some vb => simp [ha, hb] at h; subst h; simp [eval, iha va ha, ihb vb hb]
  | shl a b iha ihb =>
    simp only [evalConstBv, Option.bind_eq_bind] at h
    cases ha : evalConstBv a with
    | none => simp [ha] at h
    | some va =>
      cases hb : evalConstBv b with
      | none => simp [ha, hb] at h
      | some vb => simp [ha, hb] at h; subst h; simp [eval, iha va ha, ihb vb hb]
  | bitnot a iha =>
    simp only [evalConstBv, Option.bind_eq_bind] at h
    cases ha : evalConstBv a with
    | none => simp [ha] at h
    | some va => simp [ha] at h; subst h; simp [eval, iha va ha]

/-- Single-step E-graph rewrite rule checker matching `mir-egraph.ms`. -/
def checkEgraphRule (r : EgRule) (e1 e2 : EExpr) : Bool :=
  match r, e1, e2 with
  | .refl, a, b => a == b
  | .addZeroR, .add x z, y => isZeroConst z && (x == y)
  | .addZeroL, .add z x, y => isZeroConst z && (x == y)
  | .subZero,  .sub x z, y => isZeroConst z && (x == y)
  | .subSelf,  .sub x y, z => (x == y) && isZeroConst z
  | .mulOneR,  .mul x o, y => isOneConst o && (x == y)
  | .mulOneL,  .mul o x, y => isOneConst o && (x == y)
  | .mulZeroR, .mul _ z, r0 => isZeroConst z && isZeroConst r0
  | .mulZeroL, .mul z _, r0 => isZeroConst z && isZeroConst r0
  | .andZero,  .and a b, r0 => (isZeroConst a || isZeroConst b) && isZeroConst r0
  | .orZero,   .or a b, y => (isZeroConst b && (a == y)) || (isZeroConst a && (b == y))
  | .xorZero,  .xor a b, y => (isZeroConst b && (a == y)) || (isZeroConst a && (b == y))
  | .xorSelf,  .xor x y, z => (x == y) && isZeroConst z
  | .andSelf,  .and x y, z => (x == y) && (x == z)
  | .orSelf,   .or x y, z => (x == y) && (x == z)
  | .shlZero,  .shl x z, y => isZeroConst z && (x == y)
  | .andAllOnes, .and a b, y => (isAllOnesConst b && (a == y)) || (isAllOnesConst a && (b == y))
  | .mulPow2Shl, .mul x (.const c), .shl y (.const k) =>
      (x == y) && decide (0 ≤ k ∧ k < 32) && (BitVec.ofInt 32 c == ((1 : BitVec 32) <<< k.toNat))
  | .mulTwoAdd, .mul x (.const c), .add y1 y2 =>
      (BitVec.ofInt 32 c == 2) && (x == y1) && (x == y2)
  | .mulTwoAdd, .mul (.const c) x, .add y1 y2 =>
      (BitVec.ofInt 32 c == 2) && (x == y1) && (x == y2)
  | .constFold, a, .const cv =>
      match evalConstBv a with
      | some v => v == BitVec.ofInt 32 cv
      | none   => false
  | .commCanon, .add a b, .add c d => (a == d) && (b == c)
  | .commCanon, .mul a b, .mul c d => (a == d) && (b == c)
  | .commCanon, .and a b, .and c d => (a == d) && (b == c)
  | .commCanon, .or  a b, .or  c d => (a == d) && (b == c)
  | .commCanon, .xor a b, .xor c d => (a == d) && (b == c)
  | .assocAdd, .add (.add a b) c, .add x (.add y z) => (a == x) && (b == y) && (c == z)
  | .assocMul, .mul (.mul a b) c, .mul x (.mul y z) => (a == x) && (b == y) && (c == z)
  | .negNeg, .neg (.neg x), y => x == y
  | .notNot, .bitnot (.bitnot x), y => x == y
  | _, _, _ => false

theorem isZeroConst_sound (ρ : Nat → BitVec 32) (e : EExpr) (h : isZeroConst e = true) :
    eval ρ e = 0 := by
  cases e <;> simp only [isZeroConst, beq_iff_eq] at h
  · simp [eval, h]
  all_goals cases h

theorem isOneConst_sound (ρ : Nat → BitVec 32) (e : EExpr) (h : isOneConst e = true) :
    eval ρ e = 1 := by
  cases e <;> simp only [isOneConst, beq_iff_eq] at h
  · simp [eval, h]
  all_goals cases h

theorem isAllOnesConst_sound (ρ : Nat → BitVec 32) (e : EExpr) (h : isAllOnesConst e = true) :
    eval ρ e = BitVec.allOnes 32 := by
  cases e <;> simp only [isAllOnesConst, beq_iff_eq] at h
  · simp [eval, h]
  all_goals cases h

theorem checkEgraphRule_sound (ρ : Nat → BitVec 32) (r : EgRule) (e1 e2 : EExpr)
    (h : checkEgraphRule r e1 e2 = true) :
    eval ρ e1 = eval ρ e2 := by
  cases r with
  | refl =>
    simp only [checkEgraphRule, beq_iff_eq] at h
    rw [h]
  | addZeroR =>
    cases e1 with
    | add x z =>
      simp only [checkEgraphRule, Bool.and_eq_true, beq_iff_eq] at h
      simp [eval, isZeroConst_sound ρ z h.1, h.2]
    | _ => cases h
  | addZeroL =>
    cases e1 with
    | add z x =>
      simp only [checkEgraphRule, Bool.and_eq_true, beq_iff_eq] at h
      simp [eval, isZeroConst_sound ρ z h.1, h.2]
    | _ => cases h
  | subZero =>
    cases e1 with
    | sub x z =>
      simp only [checkEgraphRule, Bool.and_eq_true, beq_iff_eq] at h
      simp [eval, isZeroConst_sound ρ z h.1, h.2]
    | _ => cases h
  | subSelf =>
    cases e1 with
    | sub x y =>
      simp only [checkEgraphRule, Bool.and_eq_true, beq_iff_eq] at h
      simp [eval, h.1, isZeroConst_sound ρ e2 h.2]
    | _ => cases h
  | mulOneR =>
    cases e1 with
    | mul x o =>
      simp only [checkEgraphRule, Bool.and_eq_true, beq_iff_eq] at h
      simp [eval, isOneConst_sound ρ o h.1, h.2]
    | _ => cases h
  | mulOneL =>
    cases e1 with
    | mul o x =>
      simp only [checkEgraphRule, Bool.and_eq_true, beq_iff_eq] at h
      simp [eval, isOneConst_sound ρ o h.1, h.2]
    | _ => cases h
  | mulZeroR =>
    cases e1 with
    | mul x z =>
      simp only [checkEgraphRule, Bool.and_eq_true] at h
      simp [eval, isZeroConst_sound ρ z h.1, isZeroConst_sound ρ e2 h.2]
    | _ => cases h
  | mulZeroL =>
    cases e1 with
    | mul z x =>
      simp only [checkEgraphRule, Bool.and_eq_true] at h
      simp [eval, isZeroConst_sound ρ z h.1, isZeroConst_sound ρ e2 h.2]
    | _ => cases h
  | andZero =>
    cases e1 with
    | and a b =>
      simp only [checkEgraphRule, Bool.and_eq_true, Bool.or_eq_true] at h
      rcases h.1 with ha | hb
      · simp [eval, isZeroConst_sound ρ a ha, isZeroConst_sound ρ e2 h.2]
      · simp [eval, isZeroConst_sound ρ b hb, isZeroConst_sound ρ e2 h.2]
    | _ => cases h
  | orZero =>
    cases e1 with
    | or a b =>
      simp only [checkEgraphRule, Bool.and_eq_true, Bool.or_eq_true, beq_iff_eq] at h
      rcases h with ⟨hb, ha⟩ | ⟨ha, hb⟩
      · simp [eval, isZeroConst_sound ρ b hb, ha]
      · simp [eval, isZeroConst_sound ρ a ha, hb]
    | _ => cases h
  | xorZero =>
    cases e1 with
    | xor a b =>
      simp only [checkEgraphRule, Bool.and_eq_true, Bool.or_eq_true, beq_iff_eq] at h
      rcases h with ⟨hb, ha⟩ | ⟨ha, hb⟩
      · simp [eval, isZeroConst_sound ρ b hb, ha]
      · simp [eval, isZeroConst_sound ρ a ha, hb]
    | _ => cases h
  | xorSelf =>
    cases e1 with
    | xor x y =>
      simp only [checkEgraphRule, Bool.and_eq_true, beq_iff_eq] at h
      simp [eval, h.1, isZeroConst_sound ρ e2 h.2]
    | _ => cases h
  | andSelf =>
    cases e1 with
    | and x y =>
      simp only [checkEgraphRule, Bool.and_eq_true, beq_iff_eq] at h
      simp [eval, ← h.1, h.2]
    | _ => cases h
  | orSelf =>
    cases e1 with
    | or x y =>
      simp only [checkEgraphRule, Bool.and_eq_true, beq_iff_eq] at h
      simp [eval, ← h.1, h.2]
    | _ => cases h
  | shlZero =>
    cases e1 with
    | shl x z =>
      simp only [checkEgraphRule, Bool.and_eq_true, beq_iff_eq] at h
      simp [eval, isZeroConst_sound ρ z h.1, h.2]
    | _ => cases h
  | andAllOnes =>
    cases e1 with
    | and a b =>
      simp only [checkEgraphRule, Bool.and_eq_true, Bool.or_eq_true, beq_iff_eq] at h
      rcases h with ⟨hb, ha⟩ | ⟨ha, hb⟩
      · simp only [eval, isAllOnesConst_sound ρ b hb, ha, BitVec.and_allOnes]
      · simp only [eval, isAllOnesConst_sound ρ a ha, hb, BitVec.allOnes_and]
    | _ => cases h
  | mulPow2Shl =>
    cases e1 with
    | mul x rhs =>
      cases rhs with
      | const c =>
        cases e2 with
        | shl y sh =>
          cases sh with
          | const k =>
            simp only [checkEgraphRule, Bool.and_eq_true, beq_iff_eq, decide_eq_true_eq] at h
            rcases h with ⟨⟨hxy, hk⟩, hc⟩
            subst hxy
            simp only [eval, hc]
            have hkMod : (BitVec.ofInt 32 k).toNat % 32 = k.toNat := by
              rw [BitVec.toNat_ofInt]
              omega
            rw [hkMod]
            apply BitVec.eq_of_toNat_eq
            have hOne : (1 : BitVec 32).toNat = 1 := rfl
            simp only [BitVec.toNat_mul, BitVec.toNat_shiftLeft, hOne]
            have hPow : 1 <<< k.toNat % 2 ^ 32 = 2 ^ k.toNat := by
              have hlt : k.toNat < 32 := by omega
              rw [Nat.shiftLeft_eq, Nat.one_mul,
                  Nat.mod_eq_of_lt (Nat.pow_lt_pow_right (by omega) hlt)]
            rw [hPow, Nat.shiftLeft_eq]
          | _ => cases h
        | _ => cases h
      | _ => cases h
    | _ => cases h
  | mulTwoAdd =>
    cases e1 with
    | mul a b =>
      cases e2 with
      | add y1 y2 =>
        by_cases hR : ∃ c, b = .const c ∧ BitVec.ofInt 32 c = 2 ∧ a = y1 ∧ a = y2
        · rcases hR with ⟨c, rfl, hc, rfl, rfl⟩
          simp only [eval, hc]
          apply BitVec.eq_of_toNat_eq
          simp [BitVec.toNat_mul, BitVec.toNat_add]; omega
        · by_cases hL : ∃ c, a = .const c ∧ BitVec.ofInt 32 c = 2 ∧ b = y1 ∧ b = y2
          · rcases hL with ⟨c, rfl, hc, rfl, rfl⟩
            simp only [eval, hc]
            apply BitVec.eq_of_toNat_eq
            simp [BitVec.toNat_mul, BitVec.toNat_add]; omega
          · exfalso
            cases a with
            | const c1 =>
              cases b with
              | const c2 =>
                simp only [checkEgraphRule, Bool.and_eq_true, beq_iff_eq] at h
                exact hR ⟨c2, rfl, h.1.1, h.1.2, h.2⟩
              | _ =>
                simp only [checkEgraphRule, Bool.and_eq_true, beq_iff_eq] at h
                exact hL ⟨c1, rfl, h.1.1, h.1.2, h.2⟩
            | _ =>
              cases b with
              | const c2 =>
                simp only [checkEgraphRule, Bool.and_eq_true, beq_iff_eq] at h
                exact hR ⟨c2, rfl, h.1.1, h.1.2, h.2⟩
              | _ => cases h
      | _ =>
        cases a <;> cases b <;> cases h
    | _ => cases h
  | constFold =>
    cases e2 with
    | const cv =>
      simp only [checkEgraphRule] at h
      split at h
      · rename_i v hEv
        have hv : v = BitVec.ofInt 32 cv := beq_iff_eq.mp h
        subst hv
        exact evalConstBv_sound ρ e1 (BitVec.ofInt 32 cv) hEv
      · cases h
    | _ => cases h
  | commCanon =>
    cases e1 with
    | add a b =>
      cases e2 with
      | add c d =>
        simp only [checkEgraphRule, Bool.and_eq_true, beq_iff_eq] at h
        rcases h with ⟨rfl, rfl⟩
        exact BitVec.add_comm (eval ρ a) (eval ρ b)
      | _ => cases h
    | mul a b =>
      cases e2 with
      | mul c d =>
        simp only [checkEgraphRule, Bool.and_eq_true, beq_iff_eq] at h
        rcases h with ⟨rfl, rfl⟩
        exact BitVec.mul_comm (eval ρ a) (eval ρ b)
      | _ => cases h
    | xor a b =>
      cases e2 with
      | xor c d =>
        simp only [checkEgraphRule, Bool.and_eq_true, beq_iff_eq] at h
        rcases h with ⟨rfl, rfl⟩
        exact BitVec.xor_comm (eval ρ a) (eval ρ b)
      | _ => cases h
    | and a b =>
      cases e2 with
      | and c d =>
        simp only [checkEgraphRule, Bool.and_eq_true, beq_iff_eq] at h
        rcases h with ⟨rfl, rfl⟩
        exact BitVec.and_comm (eval ρ a) (eval ρ b)
      | _ => cases h
    | or a b =>
      cases e2 with
      | or c d =>
        simp only [checkEgraphRule, Bool.and_eq_true, beq_iff_eq] at h
        rcases h with ⟨rfl, rfl⟩
        exact BitVec.or_comm (eval ρ a) (eval ρ b)
      | _ => cases h
    | _ => cases h
  | assocAdd =>
    cases e1 with
    | add l c =>
      cases l with
      | add a b =>
        cases e2 with
        | add x r =>
          cases r with
          | add y z =>
            simp only [checkEgraphRule, Bool.and_eq_true, beq_iff_eq] at h
            rcases h with ⟨⟨h1, h2⟩, h3⟩
            subst h1; subst h2; subst h3
            exact BitVec.add_assoc _ _ _
          | _ => cases h
        | _ => cases h
      | _ => cases h
    | _ => cases h
  | assocMul =>
    cases e1 with
    | mul l c =>
      cases l with
      | mul a b =>
        cases e2 with
        | mul x r =>
          cases r with
          | mul y z =>
            simp only [checkEgraphRule, Bool.and_eq_true, beq_iff_eq] at h
            rcases h with ⟨⟨h1, h2⟩, h3⟩
            subst h1; subst h2; subst h3
            exact BitVec.mul_assoc _ _ _
          | _ => cases h
        | _ => cases h
      | _ => cases h
    | _ => cases h
  | negNeg =>
    cases e1 with
    | neg inner =>
      cases inner with
      | neg x =>
        simp only [checkEgraphRule, beq_iff_eq] at h
        subst h
        exact BitVec.neg_neg
      | _ => cases h
    | _ => cases h
  | notNot =>
    cases e1 with
    | bitnot inner =>
      cases inner with
      | bitnot x =>
        simp only [checkEgraphRule, beq_iff_eq] at h
        subst h
        exact BitVec.not_not
      | _ => cases h
    | _ => cases h

/-- Structured proof derivation tree supporting congruence, symmetry, and transitivity. -/
inductive EgDeriv where
  | rule    (r : EgRule) (e1 e2 : EExpr)
  | symm    (d : EgDeriv)
  | trans   (d1 d2 : EgDeriv)
  | congAdd (d1 d2 : EgDeriv)
  | congSub (d1 d2 : EgDeriv)
  | congMul (d1 d2 : EgDeriv)
  | congXor (d1 d2 : EgDeriv)
  | congAnd (d1 d2 : EgDeriv)
  | congOr  (d1 d2 : EgDeriv)
  | congShl (d1 d2 : EgDeriv)
  | congNeg (d : EgDeriv)
  | congNot (d : EgDeriv)
  deriving Repr, DecidableEq

/-- Checks a derivation tree and returns the proved `(lhs, rhs)` pair if valid. -/
def checkEgraphDerivTree : EgDeriv → Option (EExpr × EExpr)
  | .rule r e1 e2 => if checkEgraphRule r e1 e2 then some (e1, e2) else none
  | .symm d => (checkEgraphDerivTree d).map (fun p => (p.2, p.1))
  | .trans d1 d2 =>
      match checkEgraphDerivTree d1, checkEgraphDerivTree d2 with
      | some (a, b), some (c, e) => if b == c then some (a, e) else none
      | _, _ => none
  | .congAdd d1 d2 =>
      match checkEgraphDerivTree d1, checkEgraphDerivTree d2 with
      | some (a, b), some (c, e) => some (.add a c, .add b e)
      | _, _ => none
  | .congSub d1 d2 =>
      match checkEgraphDerivTree d1, checkEgraphDerivTree d2 with
      | some (a, b), some (c, e) => some (.sub a c, .sub b e)
      | _, _ => none
  | .congMul d1 d2 =>
      match checkEgraphDerivTree d1, checkEgraphDerivTree d2 with
      | some (a, b), some (c, e) => some (.mul a c, .mul b e)
      | _, _ => none
  | .congXor d1 d2 =>
      match checkEgraphDerivTree d1, checkEgraphDerivTree d2 with
      | some (a, b), some (c, e) => some (.xor a c, .xor b e)
      | _, _ => none
  | .congAnd d1 d2 =>
      match checkEgraphDerivTree d1, checkEgraphDerivTree d2 with
      | some (a, b), some (c, e) => some (.and a c, .and b e)
      | _, _ => none
  | .congOr d1 d2 =>
      match checkEgraphDerivTree d1, checkEgraphDerivTree d2 with
      | some (a, b), some (c, e) => some (.or a c, .or b e)
      | _, _ => none
  | .congShl d1 d2 =>
      match checkEgraphDerivTree d1, checkEgraphDerivTree d2 with
      | some (a, b), some (c, e) => some (.shl a c, .shl b e)
      | _, _ => none
  | .congNeg d =>
      (checkEgraphDerivTree d).map (fun p => (.neg p.1, .neg p.2))
  | .congNot d =>
      (checkEgraphDerivTree d).map (fun p => (.bitnot p.1, .bitnot p.2))

theorem checkEgraphDerivTree_sound (ρ : Nat → BitVec 32) (d : EgDeriv) (e1 e2 : EExpr)
    (h : checkEgraphDerivTree d = some (e1, e2)) :
    eval ρ e1 = eval ρ e2 := by
  induction d generalizing e1 e2 with
  | rule r a b =>
    simp only [checkEgraphDerivTree] at h
    split at h
    · rename_i hR
      simp only [Option.some.injEq, Prod.mk.injEq] at h
      rcases h with ⟨rfl, rfl⟩
      exact checkEgraphRule_sound ρ r a b hR
    · contradiction
  | symm d ih =>
    simp only [checkEgraphDerivTree, Option.map_eq_some_iff] at h
    rcases h with ⟨⟨a, b⟩, hD, hEq⟩
    simp only [Prod.mk.injEq] at hEq
    rcases hEq with ⟨rfl, rfl⟩
    exact (ih a b hD).symm
  | trans d1 d2 ih1 ih2 =>
    simp only [checkEgraphDerivTree] at h
    split at h
    · rename_i a b c e h1 h2
      split at h
      · rename_i hMid
        simp only [Option.some.injEq, Prod.mk.injEq] at h
        rcases h with ⟨rfl, rfl⟩
        have hb := beq_iff_eq.mp hMid
        have e1 := ih1 a b h1
        have e2 := ih2 c e h2
        rw [hb] at e1
        exact e1.trans e2
      · contradiction
    · contradiction
  | congAdd d1 d2 ih1 ih2 =>
    simp only [checkEgraphDerivTree] at h
    split at h
    · rename_i a b c e h1 h2
      simp only [Option.some.injEq, Prod.mk.injEq] at h
      rcases h with ⟨rfl, rfl⟩
      simp [eval, ih1 a b h1, ih2 c e h2]
    · contradiction
  | congSub d1 d2 ih1 ih2 =>
    simp only [checkEgraphDerivTree] at h
    split at h
    · rename_i a b c e h1 h2
      simp only [Option.some.injEq, Prod.mk.injEq] at h
      rcases h with ⟨rfl, rfl⟩
      simp [eval, ih1 a b h1, ih2 c e h2]
    · contradiction
  | congMul d1 d2 ih1 ih2 =>
    simp only [checkEgraphDerivTree] at h
    split at h
    · rename_i a b c e h1 h2
      simp only [Option.some.injEq, Prod.mk.injEq] at h
      rcases h with ⟨rfl, rfl⟩
      simp [eval, ih1 a b h1, ih2 c e h2]
    · contradiction
  | congXor d1 d2 ih1 ih2 =>
    simp only [checkEgraphDerivTree] at h
    split at h
    · rename_i a b c e h1 h2
      simp only [Option.some.injEq, Prod.mk.injEq] at h
      rcases h with ⟨rfl, rfl⟩
      simp [eval, ih1 a b h1, ih2 c e h2]
    · contradiction
  | congAnd d1 d2 ih1 ih2 =>
    simp only [checkEgraphDerivTree] at h
    split at h
    · rename_i a b c e h1 h2
      simp only [Option.some.injEq, Prod.mk.injEq] at h
      rcases h with ⟨rfl, rfl⟩
      simp [eval, ih1 a b h1, ih2 c e h2]
    · contradiction
  | congOr d1 d2 ih1 ih2 =>
    simp only [checkEgraphDerivTree] at h
    split at h
    · rename_i a b c e h1 h2
      simp only [Option.some.injEq, Prod.mk.injEq] at h
      rcases h with ⟨rfl, rfl⟩
      simp [eval, ih1 a b h1, ih2 c e h2]
    · contradiction
  | congShl d1 d2 ih1 ih2 =>
    simp only [checkEgraphDerivTree] at h
    split at h
    · rename_i a b c e h1 h2
      simp only [Option.some.injEq, Prod.mk.injEq] at h
      rcases h with ⟨rfl, rfl⟩
      simp [eval, ih1 a b h1, ih2 c e h2]
    · contradiction
  | congNeg d ih =>
    simp only [checkEgraphDerivTree, Option.map_eq_some_iff] at h
    rcases h with ⟨⟨a, b⟩, hD, hEq⟩
    simp only [Prod.mk.injEq] at hEq
    rcases hEq with ⟨rfl, rfl⟩
    simp [eval, ih a b hD]
  | congNot d ih =>
    simp only [checkEgraphDerivTree, Option.map_eq_some_iff] at h
    rcases h with ⟨⟨a, b⟩, hD, hEq⟩
    simp only [Prod.mk.injEq] at hEq
    rcases hEq with ⟨rfl, rfl⟩
    simp [eval, ih a b hD]

/-- Top-level decidable derivation checker: verifies `d` proves `e1 = e2`. -/
def checkEgraphDerivation (e1 e2 : EExpr) (d : EgDeriv) : Bool :=
  checkEgraphDerivTree d == some (e1, e2)

/-- Soundness theorem for the E-graph derivation checker. -/
theorem checkEgraphDerivation_sound (ρ : Nat → BitVec 32) (e1 e2 : EExpr) (d : EgDeriv)
    (h : checkEgraphDerivation e1 e2 d = true) :
    eval ρ e1 = eval ρ e2 := by
  unfold checkEgraphDerivation at h
  exact checkEgraphDerivTree_sound ρ d e1 e2 (beq_iff_eq.mp h)

end ModelScriptProofs.EgraphCheck
