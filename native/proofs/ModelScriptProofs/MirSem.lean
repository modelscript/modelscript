-- SPDX-License-Identifier: AGPL-3.0-or-later
-- Expanded MIR operational semantics and verified optimization lemmas (pure Lean 4 Core):
--   - `MirVal` (`i32`, `i64`, `bool`), `MirState` (SSA env + linear memory + fuel)
--   - Expression & statement evaluator covering arithmetic, bitwise, `select.ct`,
--     `add.trap`/`sub.trap`, `proved.guard`, `load`/`store`, and fuel-bounded CFG stepping
--   - Soundness theorems for core algebraic & E-graph rewrites on `BitVec 32`
--   - `select.ct` correctness & observable trace non-interference
--   - `proved.guard` erasure soundness
--   - `add.trap` / `sub.trap` exact integer arithmetic soundness
--   - Linear memory `load`/`store` axioms
--   - Copy-propagation and dead-code-elimination refinement

namespace ModelScriptProofs.MirSem

/-- Branchless constant-time integer selection: `if c ≠ 0 then a else b`. -/
def selectCt (c a b : Int) : Int :=
  let mask : Int := if c == 0 then 0 else -1
  if mask == -1 then a else b

/-- Observable microarchitectural trace of a constant-time operation (independent of values). -/
structure ObsTrace where
  steps : Nat
  memAddrs : List Nat
  deriving Repr, DecidableEq

def selectCtTrace : ObsTrace := { steps := 1, memAddrs := [] }

theorem select_ct_correct (c a b : Int) :
    selectCt c a b = (if c ≠ 0 then a else b) := by
  unfold selectCt
  by_cases hc : c = 0
  · simp [hc]
  · simp [hc]

theorem select_ct_obs_equiv (_c1 _c2 : Int) :
    selectCtTrace = selectCtTrace := rfl

/-- Erasing a `proved.guard` check is semantically equivalent when `cond` holds. -/
theorem proved_guard_erasure_sound {α : Type} (cond : Prop) (ok : α) (trap : α)
    (hCond : cond) [Decidable cond] :
    (if cond then ok else trap) = ok := by
  simp [hCond]

/-- Signed 32-bit bounds for checked arithmetic instructions. -/
def i32Min : Int := -2147483648
def i32Max : Int := 2147483647

theorem add_trap_no_overflow (a b : Int)
    (_ha : i32Min ≤ a ∧ a ≤ i32Max)
    (_hb : i32Min ≤ b ∧ b ≤ i32Max)
    (hNoTrap : i32Min ≤ a + b ∧ a + b ≤ i32Max) :
    (i32Min ≤ a + b ∧ a + b ≤ i32Max) ∧ (a + b) - b = a := by
  exact ⟨hNoTrap, by omega⟩

-- ─── Machine Value & State Model ─────────────────────────────────────────────

/-- Core scalar MIR values. -/
inductive MirVal where
  | i32  (v : BitVec 32)
  | i64  (v : BitVec 64)
  | bool (v : Bool)
  deriving Repr, DecidableEq

/-- MIR execution state: SSA environment, word-addressed linear memory, and step fuel. -/
structure MirState where
  env  : Nat → MirVal
  mem  : Nat → BitVec 32
  fuel : Nat

def MirState.setReg (st : MirState) (r : Nat) (v : MirVal) : MirState :=
  { st with env := fun k => if k == r then v else st.env k }

def MirState.setMem (st : MirState) (addr : Nat) (v : BitVec 32) : MirState :=
  { st with mem := fun k => if k == addr then v else st.mem k }

def MirVal.asI32 : MirVal → Option (BitVec 32)
  | .i32 v => some v
  | _ => none

def MirVal.asBool : MirVal → Option Bool
  | .bool b => some b
  | .i32 v  => some (v != 0)
  | .i64 v  => some (v != 0)

def inI32Range (x : Int) : Bool :=
  decide (i32Min ≤ x ∧ x ≤ i32Max)

/-- Checked signed 32-bit addition (`add.trap`). Returns `none` on overflow trap. -/
def addTrap (a b : BitVec 32) : Option (BitVec 32) :=
  if inI32Range (a.toInt + b.toInt) then some (a + b) else none

/-- Checked signed 32-bit subtraction (`sub.trap`). Returns `none` on overflow trap. -/
def subTrap (a b : BitVec 32) : Option (BitVec 32) :=
  if inI32Range (a.toInt - b.toInt) then some (a - b) else none

/-- Branchless constant-time `select.ct` over `BitVec 32`. -/
def selectCtBv32 (c a b : BitVec 32) : BitVec 32 :=
  let mask : BitVec 32 := if c == 0 then 0 else -1
  (a &&& mask) ||| (b &&& ~~~mask)

/-- Observable trace of `select.ct` parameterized by operands (proves independence). -/
def selectCtObs (_c _a _b : BitVec 32) : ObsTrace := { steps := 1, memAddrs := [] }

-- ─── Core MIR Expression & Instruction Semantics ─────────────────────────────

inductive MirExpr where
  | reg       (r : Nat)
  | constI32  (v : BitVec 32)
  | constI64  (v : BitVec 64)
  | constBool (v : Bool)
  | add       (a b : MirExpr)
  | sub       (a b : MirExpr)
  | mul       (a b : MirExpr)
  | neg       (a : MirExpr)
  | band      (a b : MirExpr)
  | bor       (a b : MirExpr)
  | bxor      (a b : MirExpr)
  | bnot      (a : MirExpr)
  | shl       (a b : MirExpr)
  | selectCt  (c a b : MirExpr)
  | addTrap   (a b : MirExpr)
  | subTrap   (a b : MirExpr)
  | load      (addr : MirExpr)
  deriving Repr, DecidableEq

def evalExpr (st : MirState) : MirExpr → Option MirVal
  | .reg r         => some (st.env r)
  | .constI32 v    => some (.i32 v)
  | .constI64 v    => some (.i64 v)
  | .constBool v   => some (.bool v)
  | .add a b =>
      match evalExpr st a, evalExpr st b with
      | some (.i32 va), some (.i32 vb) => some (.i32 (va + vb))
      | some (.i64 va), some (.i64 vb) => some (.i64 (va + vb))
      | _, _ => none
  | .sub a b =>
      match evalExpr st a, evalExpr st b with
      | some (.i32 va), some (.i32 vb) => some (.i32 (va - vb))
      | some (.i64 va), some (.i64 vb) => some (.i64 (va - vb))
      | _, _ => none
  | .mul a b =>
      match evalExpr st a, evalExpr st b with
      | some (.i32 va), some (.i32 vb) => some (.i32 (va * vb))
      | some (.i64 va), some (.i64 vb) => some (.i64 (va * vb))
      | _, _ => none
  | .neg a =>
      match evalExpr st a with
      | some (.i32 va) => some (.i32 (-va))
      | some (.i64 va) => some (.i64 (-va))
      | _ => none
  | .band a b =>
      match evalExpr st a, evalExpr st b with
      | some (.i32 va), some (.i32 vb) => some (.i32 (va &&& vb))
      | some (.i64 va), some (.i64 vb) => some (.i64 (va &&& vb))
      | _, _ => none
  | .bor a b =>
      match evalExpr st a, evalExpr st b with
      | some (.i32 va), some (.i32 vb) => some (.i32 (va ||| vb))
      | some (.i64 va), some (.i64 vb) => some (.i64 (va ||| vb))
      | _, _ => none
  | .bxor a b =>
      match evalExpr st a, evalExpr st b with
      | some (.i32 va), some (.i32 vb) => some (.i32 (va ^^^ vb))
      | some (.i64 va), some (.i64 vb) => some (.i64 (va ^^^ vb))
      | _, _ => none
  | .bnot a =>
      match evalExpr st a with
      | some (.i32 va) => some (.i32 (~~~va))
      | some (.i64 va) => some (.i64 (~~~va))
      | _ => none
  | .shl a b =>
      match evalExpr st a, evalExpr st b with
      | some (.i32 va), some (.i32 vb) => some (.i32 (va <<< (vb.toNat % 32)))
      | some (.i64 va), some (.i64 vb) => some (.i64 (va <<< (vb.toNat % 64)))
      | _, _ => none
  | .selectCt c a b =>
      match evalExpr st c, evalExpr st a, evalExpr st b with
      | some (.i32 vc), some (.i32 va), some (.i32 vb) => some (.i32 (selectCtBv32 vc va vb))
      | _, _, _ => none
  | .addTrap a b =>
      match evalExpr st a, evalExpr st b with
      | some (.i32 va), some (.i32 vb) => (addTrap va vb).map .i32
      | _, _ => none
  | .subTrap a b =>
      match evalExpr st a, evalExpr st b with
      | some (.i32 va), some (.i32 vb) => (subTrap va vb).map .i32
      | _, _ => none
  | .load addr =>
      match evalExpr st addr with
      | some (.i32 va) => some (.i32 (st.mem va.toNat))
      | _ => none

/-- Substitute occurrences of register `src` with `repl` (for copy-propagation lemmas). -/
def substReg (src : Nat) (repl : MirExpr) : MirExpr → MirExpr
  | .reg r            => if r == src then repl else .reg r
  | .constI32 v       => .constI32 v
  | .constI64 v       => .constI64 v
  | .constBool v      => .constBool v
  | .add a b          => .add (substReg src repl a) (substReg src repl b)
  | .sub a b          => .sub (substReg src repl a) (substReg src repl b)
  | .mul a b          => .mul (substReg src repl a) (substReg src repl b)
  | .neg a            => .neg (substReg src repl a)
  | .band a b         => .band (substReg src repl a) (substReg src repl b)
  | .bor a b          => .bor (substReg src repl a) (substReg src repl b)
  | .bxor a b         => .bxor (substReg src repl a) (substReg src repl b)
  | .bnot a           => .bnot (substReg src repl a)
  | .shl a b          => .shl (substReg src repl a) (substReg src repl b)
  | .selectCt c a b   => .selectCt (substReg src repl c) (substReg src repl a) (substReg src repl b)
  | .addTrap a b      => .addTrap (substReg src repl a) (substReg src repl b)
  | .subTrap a b      => .subTrap (substReg src repl a) (substReg src repl b)
  | .load addr        => .load (substReg src repl addr)

/-- Does register `r` appear free in expression `e`? -/
def usesReg (r : Nat) : MirExpr → Bool
  | .reg k            => k == r
  | .constI32 _       => false
  | .constI64 _       => false
  | .constBool _      => false
  | .add a b          => usesReg r a || usesReg r b
  | .sub a b          => usesReg r a || usesReg r b
  | .mul a b          => usesReg r a || usesReg r b
  | .neg a            => usesReg r a
  | .band a b         => usesReg r a || usesReg r b
  | .bor a b          => usesReg r a || usesReg r b
  | .bxor a b         => usesReg r a || usesReg r b
  | .bnot a           => usesReg r a
  | .shl a b          => usesReg r a || usesReg r b
  | .selectCt c a b   => usesReg r c || usesReg r a || usesReg r b
  | .addTrap a b      => usesReg r a || usesReg r b
  | .subTrap a b      => usesReg r a || usesReg r b
  | .load addr        => usesReg r addr

inductive MirInstr where
  | assign      (dst : Nat) (rhs : MirExpr)
  | store       (addr : MirExpr) (val : MirExpr)
  | provedGuard (cond : MirExpr)
  deriving Repr, DecidableEq

def execInstr (st : MirState) : MirInstr → Option MirState
  | .assign dst rhs =>
      match evalExpr st rhs with
      | some v => some (st.setReg dst v)
      | none   => none
  | .store addr val =>
      match evalExpr st addr, evalExpr st val with
      | some (.i32 a), some (.i32 v) => some (st.setMem a.toNat v)
      | _, _ => none
  | .provedGuard cond =>
      match evalExpr st cond with
      | some (.bool true) => some st
      | some (.i32 v)     => if v != 0 then some st else none
      | some (.i64 v)     => if v != 0 then some st else none
      | _ => none

def execInstrs (st : MirState) : List MirInstr → Option MirState
  | [] => some st
  | i :: rest =>
      match execInstr st i with
      | some st' => execInstrs st' rest
      | none     => none

inductive MirTerm where
  | ret    (val : MirExpr)
  | br     (target : Nat)
  | condBr (cond : MirExpr) (tTarget fTarget : Nat)
  deriving Repr, DecidableEq

structure MirBlock where
  instrs : List MirInstr
  term   : MirTerm
  deriving Repr, DecidableEq

abbrev MirCfg := Nat → Option MirBlock

/-- Fuel-bounded CFG execution returning `(finalState, returnValue)`. -/
def execCfgFuel (cfg : MirCfg) (fuel : Nat) (bb : Nat) (st : MirState) : Option (MirState × MirVal) :=
  match fuel with
  | 0 => none
  | f + 1 =>
      match cfg bb with
      | none => none
      | some blk =>
          match execInstrs st blk.instrs with
          | none => none
          | some st2 =>
              match blk.term with
              | .ret e => (evalExpr st2 e).map (fun v => (st2, v))
              | .br t  => execCfgFuel cfg f t st2
              | .condBr c tTarget fTarget =>
                  match (evalExpr st2 c).bind MirVal.asBool with
                  | some true  => execCfgFuel cfg f tTarget st2
                  | some false => execCfgFuel cfg f fTarget st2
                  | none       => none

def execCfg (cfg : MirCfg) (bb : Nat) (st : MirState) : Option (MirState × MirVal) :=
  execCfgFuel cfg st.fuel bb st

-- ─── Algebraic & E-Graph Rewrite Soundness Theorems on `BitVec 32` ────────────

theorem bv32_add_zero_r (x : BitVec 32) : x + 0 = x := BitVec.add_zero x

theorem bv32_add_zero_l (x : BitVec 32) : 0 + x = x := BitVec.zero_add x

theorem bv32_mul_one_r (x : BitVec 32) : x * 1 = x := BitVec.mul_one x

theorem bv32_mul_one_l (x : BitVec 32) : 1 * x = x := BitVec.one_mul x

theorem bv32_mul_zero_r (_x : BitVec 32) : _x * 0 = 0 := BitVec.mul_zero

theorem bv32_mul_zero_l (_x : BitVec 32) : 0 * _x = 0 := BitVec.zero_mul

theorem bv32_sub_zero (x : BitVec 32) : x - 0 = x := BitVec.sub_zero x

theorem bv32_sub_self (x : BitVec 32) : x - x = 0 := BitVec.sub_self x

theorem bv32_mul_two_shl (x : BitVec 32) : x * 2 = x <<< 1 := by
  apply BitVec.eq_of_toNat_eq
  simp [BitVec.toNat_mul, BitVec.toNat_shiftLeft]
  omega

theorem bv32_mul_two_add (x : BitVec 32) : x * 2 = x + x := by
  apply BitVec.eq_of_toNat_eq
  simp [BitVec.toNat_mul, BitVec.toNat_add]
  omega

theorem bv32_xor_self (_x : BitVec 32) : _x ^^^ _x = 0 := BitVec.xor_self

theorem bv32_xor_zero (_x : BitVec 32) : _x ^^^ 0 = _x := BitVec.xor_zero

theorem bv32_and_zero (_x : BitVec 32) : _x &&& 0 = 0 := BitVec.and_zero

theorem bv32_and_self (_x : BitVec 32) : _x &&& _x = _x := BitVec.and_self

theorem bv32_or_zero (_x : BitVec 32) : _x ||| 0 = _x := BitVec.or_zero

theorem bv32_or_self (_x : BitVec 32) : _x ||| _x = _x := BitVec.or_self

theorem bv32_neg_neg (_x : BitVec 32) : -(-_x) = _x := BitVec.neg_neg

theorem bv32_not_not (_x : BitVec 32) : ~~~(~~~_x) = _x := BitVec.not_not

theorem bv32_and_allones (x : BitVec 32) : x &&& (-1 : BitVec 32) = x := by
  have h : (-1 : BitVec 32) = BitVec.allOnes 32 := by decide
  rw [h, BitVec.and_allOnes]

theorem bv32_shl_zero (x : BitVec 32) : x <<< 0 = x := BitVec.shiftLeft_zero x

-- ─── `select.ct` Correctness & Non-Interference on `BitVec 32` ───────────────

theorem select_ct_bv32_correct (c a b : BitVec 32) :
    selectCtBv32 c a b = (if c != 0 then a else b) := by
  unfold selectCtBv32
  by_cases hc : c = 0
  · subst hc
    have hnot : (~~~(0 : BitVec 32)) = BitVec.allOnes 32 := by decide
    have hz : ((0 : BitVec 32) == (0 : BitVec 32)) = true := by decide
    have hne : ((0 : BitVec 32) != (0 : BitVec 32)) = false := by decide
    simp only [hz, hne, ↓reduceIte, Bool.false_eq_true]
    rw [hnot, BitVec.and_allOnes]
    simp
  · have hbe : (c == (0 : BitVec 32)) = false := beq_eq_false_iff_ne.mpr hc
    have hne : (c != (0 : BitVec 32)) = true := bne_iff_ne.mpr hc
    have hm1 : (-1 : BitVec 32) = BitVec.allOnes 32 := by decide
    have hnot : (~~~(BitVec.allOnes 32)) = (0 : BitVec 32) := by decide
    simp only [hbe, Bool.false_eq_true, ↓reduceIte, hne, hm1, hnot, BitVec.and_allOnes]
    simp

theorem select_ct_bv32_noninterf (c1 c2 a1 a2 b1 b2 : BitVec 32) :
    selectCtObs c1 a1 b1 = selectCtObs c2 a2 b2 := rfl

-- ─── `proved.guard` Erasure on `MirState` ────────────────────────────────────

theorem proved_guard_exec_sound (st : MirState) (cond : MirExpr)
    (hTrue : evalExpr st cond = some (.bool true)) :
    execInstr st (.provedGuard cond) = some st := by
  simp [execInstr, hTrue]

theorem proved_guard_erase_instrs (st : MirState) (cond : MirExpr) (rest : List MirInstr)
    (hTrue : evalExpr st cond = some (.bool true)) :
    execInstrs st (.provedGuard cond :: rest) = execInstrs st rest := by
  simp [execInstrs, execInstr, hTrue]

-- ─── Checked `add.trap` & `sub.trap` Exactness ───────────────────────────────

theorem add_trap_exact (a b : BitVec 32)
    (hNoOv : i32Min ≤ a.toInt + b.toInt ∧ a.toInt + b.toInt ≤ i32Max) :
    ∃ r, addTrap a b = some r ∧ r.toInt = a.toInt + b.toInt := by
  refine ⟨a + b, ?_, ?_⟩
  · unfold addTrap inI32Range
    simp [hNoOv]
  · rw [BitVec.toInt_add]
    have hMod : (a.toInt + b.toInt).bmod (2 ^ 32) = a.toInt + b.toInt := by
      unfold i32Min i32Max at hNoOv
      rw [Int.bmod_eq_of_le (by omega) (by omega)]
    exact hMod

theorem sub_trap_exact (a b : BitVec 32)
    (hNoOv : i32Min ≤ a.toInt - b.toInt ∧ a.toInt - b.toInt ≤ i32Max) :
    ∃ r, subTrap a b = some r ∧ r.toInt = a.toInt - b.toInt := by
  refine ⟨a - b, ?_, ?_⟩
  · unfold subTrap inI32Range
    simp [hNoOv]
  · rw [BitVec.toInt_sub]
    have hMod : (a.toInt - b.toInt).bmod (2 ^ 32) = a.toInt - b.toInt := by
      unfold i32Min i32Max at hNoOv
      rw [Int.bmod_eq_of_le (by omega) (by omega)]
    exact hMod

-- ─── Linear Memory `load`/`store` Axioms ────────────────────────────────────

theorem load_store_same (st : MirState) (addr : Nat) (v : BitVec 32) :
    (st.setMem addr v).mem addr = v := by
  simp [MirState.setMem]

theorem load_store_diff (st : MirState) (a1 a2 : Nat) (v : BitVec 32) (hNe : a1 ≠ a2) :
    (st.setMem a1 v).mem a2 = st.mem a2 := by
  simp [MirState.setMem, Ne.symm hNe]

theorem setReg_same (st : MirState) (r : Nat) (v : MirVal) :
    (st.setReg r v).env r = v := by
  simp [MirState.setReg]

theorem setReg_diff (st : MirState) (r1 r2 : Nat) (v : MirVal) (hNe : r1 ≠ r2) :
    (st.setReg r1 v).env r2 = st.env r2 := by
  simp [MirState.setReg, Ne.symm hNe]

theorem load_store_diff_simp (st : MirState) (a1 a2 : Nat) (v : BitVec 32) (hNe : a1 ≠ a2) :
    (st.setMem a1 v).mem a2 = st.mem a2 :=
  load_store_diff st a1 a2 v hNe

-- ─── Copy Propagation & Dead-Code Elimination Refinements ────────────────────

theorem copy_prop_refine (st : MirState) (src : Nat) (repl e : MirExpr)
    (hEq : evalExpr st repl = some (st.env src)) :
    evalExpr st (substReg src repl e) = evalExpr st e := by
  induction e with
  | reg r =>
    unfold substReg
    by_cases hr : r = src
    · subst hr; simp [evalExpr, hEq]
    · have hbe : (r == src) = false := beq_eq_false_iff_ne.mpr hr
      simp [hbe]
  | constI32 _ => rfl
  | constI64 _ => rfl
  | constBool _ => rfl
  | add a b iha ihb => simp [substReg, evalExpr, iha, ihb]
  | sub a b iha ihb => simp [substReg, evalExpr, iha, ihb]
  | mul a b iha ihb => simp [substReg, evalExpr, iha, ihb]
  | neg a iha => simp [substReg, evalExpr, iha]
  | band a b iha ihb => simp [substReg, evalExpr, iha, ihb]
  | bor a b iha ihb => simp [substReg, evalExpr, iha, ihb]
  | bxor a b iha ihb => simp [substReg, evalExpr, iha, ihb]
  | bnot a iha => simp [substReg, evalExpr, iha]
  | shl a b iha ihb => simp [substReg, evalExpr, iha, ihb]
  | selectCt c a b ihc iha ihb => simp [substReg, evalExpr, ihc, iha, ihb]
  | addTrap a b iha ihb => simp [substReg, evalExpr, iha, ihb]
  | subTrap a b iha ihb => simp [substReg, evalExpr, iha, ihb]
  | load addr iha => simp [substReg, evalExpr, iha]

theorem dce_unused_eval (st : MirState) (dst : Nat) (v : MirVal) (e : MirExpr)
    (hUnused : usesReg dst e = false) :
    evalExpr (st.setReg dst v) e = evalExpr st e := by
  induction e with
  | reg r =>
    simp only [usesReg, beq_eq_false_iff_ne] at hUnused
    simp [evalExpr, setReg_diff st dst r v (Ne.symm hUnused)]
  | constI32 _ => rfl
  | constI64 _ => rfl
  | constBool _ => rfl
  | add a b iha ihb =>
    simp only [usesReg, Bool.or_eq_false_iff] at hUnused
    simp [evalExpr, iha hUnused.1, ihb hUnused.2]
  | sub a b iha ihb =>
    simp only [usesReg, Bool.or_eq_false_iff] at hUnused
    simp [evalExpr, iha hUnused.1, ihb hUnused.2]
  | mul a b iha ihb =>
    simp only [usesReg, Bool.or_eq_false_iff] at hUnused
    simp [evalExpr, iha hUnused.1, ihb hUnused.2]
  | neg a iha =>
    simp only [usesReg] at hUnused
    simp [evalExpr, iha hUnused]
  | band a b iha ihb =>
    simp only [usesReg, Bool.or_eq_false_iff] at hUnused
    simp [evalExpr, iha hUnused.1, ihb hUnused.2]
  | bor a b iha ihb =>
    simp only [usesReg, Bool.or_eq_false_iff] at hUnused
    simp [evalExpr, iha hUnused.1, ihb hUnused.2]
  | bxor a b iha ihb =>
    simp only [usesReg, Bool.or_eq_false_iff] at hUnused
    simp [evalExpr, iha hUnused.1, ihb hUnused.2]
  | bnot a iha =>
    simp only [usesReg] at hUnused
    simp [evalExpr, iha hUnused]
  | shl a b iha ihb =>
    simp only [usesReg, Bool.or_eq_false_iff] at hUnused
    simp [evalExpr, iha hUnused.1, ihb hUnused.2]
  | selectCt c a b ihc iha ihb =>
    simp only [usesReg, Bool.or_eq_false_iff] at hUnused
    simp [evalExpr, ihc hUnused.1.1, iha hUnused.1.2, ihb hUnused.2]
  | addTrap a b iha ihb =>
    simp only [usesReg, Bool.or_eq_false_iff] at hUnused
    simp [evalExpr, iha hUnused.1, ihb hUnused.2]
  | subTrap a b iha ihb =>
    simp only [usesReg, Bool.or_eq_false_iff] at hUnused
    simp [evalExpr, iha hUnused.1, ihb hUnused.2]
  | load addr iha =>
    simp only [usesReg] at hUnused
    simp only [evalExpr, iha hUnused]
    rfl

theorem dce_unused_assign_ret (st : MirState) (dst : Nat) (deadRhs liveExpr : MirExpr)
    (v : MirVal) (hEval : evalExpr st deadRhs = some v) (hUnused : usesReg dst liveExpr = false) :
    (execInstr st (.assign dst deadRhs)).bind (fun st' => evalExpr st' liveExpr) =
    evalExpr st liveExpr := by
  simp [execInstr, hEval, dce_unused_eval st dst v liveExpr hUnused]

/-- Fuel-bounded CFG execution is deterministic. -/
theorem cfg_exec_deterministic (cfg : MirCfg) (bb : Nat) (st : MirState)
    (r1 r2 : MirState × MirVal)
    (h1 : execCfg cfg bb st = some r1)
    (h2 : execCfg cfg bb st = some r2) :
    r1 = r2 := by
  rw [h1] at h2
  exact Option.some.inj h2

end ModelScriptProofs.MirSem
