-- SPDX-License-Identifier: AGPL-3.0-or-later
-- Machine-checked Linear Horn Clause (CHC) safety certificate verifier in pure Lean 4 Core.
--
-- Reuses `LraFarkas.LraHyp`, `LraFarkas.dot`, and column-cancellation lemmas to verify:
--   1. Initiation:  `Init(s) => I(s)` via non-negative Farkas weights
--   2. Consecution: `I(s) ∧ Trans(s, s') => I(s')` via non-negative Farkas weights
--   3. Safety:      `I(s) ∧ Bad(s) => False` via non-negative Farkas refutation
-- Proves `checkHornCert_sound`: `∀ n s, Reachable sys n s → ¬ Bad(s)`.

import ModelScriptProofs.LraFarkas

namespace ModelScriptProofs.HornCheck

open ModelScriptProofs.LraFarkas

def zipTerms : List LraHyp → List Int → List LraTerm
  | h :: hs, w :: ws => { hyp := h, coeff := w } :: zipTerms hs ws
  | _, _ => []

def allNonNeg : List Int → Bool
  | [] => true
  | w :: ws => decide (0 ≤ w) && allNonNeg ws

theorem allNonNeg_zipTerms (hs : List LraHyp) (ws : List Int)
    (hNN : allNonNeg ws = true) :
    ∀ t ∈ zipTerms hs ws, 0 ≤ t.coeff := by
  induction hs generalizing ws with
  | nil => intro t ht; simp [zipTerms] at ht
  | cons h hrest ih =>
    cases ws with
    | nil => intro t ht; simp [zipTerms] at ht
    | cons w wrest =>
      simp only [allNonNeg, Bool.and_eq_true, decide_eq_true_eq] at hNN
      intro t ht
      simp only [zipTerms, List.mem_cons] at ht
      rcases ht with rfl | ht'
      · exact hNN.1
      · exact ih wrest hNN.2 t ht'

theorem zipTerms_hyps_mem (hs : List LraHyp) (ws : List Int) :
    ∀ t ∈ zipTerms hs ws, t.hyp ∈ hs := by
  induction hs generalizing ws with
  | nil => intro t ht; simp [zipTerms] at ht
  | cons h hrest ih =>
    cases ws with
    | nil => intro t ht; simp [zipTerms] at ht
    | cons w wrest =>
      intro t ht
      simp only [zipTerms, List.mem_cons] at ht
      rcases ht with rfl | ht'
      · exact List.mem_cons_self
      · exact List.mem_cons_of_mem _ (ih wrest t ht')

theorem weightedLhs_le_weightedRhs_nonneg (x : List Int) (ts : List LraTerm)
    (hNN : ∀ t ∈ ts, 0 ≤ t.coeff)
    (hHolds : ∀ t ∈ ts, t.hyp.holds x) :
    weightedLhs x ts ≤ weightedRhs ts := by
  induction ts with
  | nil => simp [weightedLhs, weightedRhs]
  | cons t ts ih =>
    have htNN : 0 ≤ t.coeff := hNN t List.mem_cons_self
    have htHolds : dot x t.hyp.coeffs ≤ t.hyp.rhs := hHolds t List.mem_cons_self
    have hMul : t.coeff * dot x t.hyp.coeffs ≤ t.coeff * t.hyp.rhs :=
      Int.mul_le_mul_of_nonneg_left htHolds htNN
    have hTail : weightedLhs x ts ≤ weightedRhs ts :=
      ih (fun u hu => hNN u (List.mem_cons_of_mem _ hu))
         (fun u hu => hHolds u (List.mem_cons_of_mem _ hu))
    simp [weightedLhs, weightedRhs]
    exact Int.add_le_add hMul hTail

def allColsMatch (ts : List LraTerm) (target : List Int) : Nat → Bool
  | 0 => true
  | n + 1 => (colSum ts n == listGetD target n) && allColsMatch ts target n

theorem allColsMatch_sound (ts : List LraTerm) (target : List Int) (n : Nat)
    (h : allColsMatch ts target n = true) :
    ∀ c, c < n → colSum ts c = listGetD target c := by
  induction n with
  | zero => intro c hc; omega
  | succ k ih =>
    simp only [allColsMatch, Bool.and_eq_true, beq_iff_eq] at h
    intro c hc
    by_cases hck : c = k
    · rw [hck]; exact h.1
    · exact ih h.2 c (by omega)

theorem dot_eq_weightedLhs_of_cols (x target : List Int) (ts : List LraTerm) (n : Nat)
    (hLenX : x.length = n)
    (hAll : ∀ c, c < n → colSum ts c = listGetD target c) :
    dot x target = weightedLhs x ts := by
  induction x generalizing target ts n with
  | nil => simp [dot, weightedLhs_nil]
  | cons vx xs ih =>
    cases n with
    | zero => simp at hLenX
    | succ k =>
      have hLenXs : xs.length = k := by simp at hLenX; exact hLenX
      rw [weightedLhs_cons_decomp, hAll 0 (Nat.zero_lt_succ k)]
      cases target with
      | nil =>
        simp only [dot, listGetD, Int.mul_zero, Int.zero_add]
        have hRest := ih [] (ts.map tailTerm) k hLenXs (fun c hc => by
          rw [colSum_tail]
          simpa [listGetD] using hAll (c + 1) (by omega))
        simpa [dot] using hRest
      | cons t0 tsT =>
        simp only [dot, listGetD]
        have hRest := ih tsT (ts.map tailTerm) k hLenXs (fun c hc => by
          rw [colSum_tail]
          simpa [listGetD] using hAll (c + 1) (by omega))
        rw [hRest]

/-- Check that non-negative weights prove `hyps => target` over `dim`-dimensional state `x`. -/
def checkFarkasImplies (dim : Nat) (hyps : List LraHyp) (weights : List Int) (target : LraHyp) : Bool :=
  (hyps.length == weights.length) &&
  (target.coeffs.length == dim) &&
  allNonNeg weights &&
  allColsMatch (zipTerms hyps weights) target.coeffs dim &&
  decide (weightedRhs (zipTerms hyps weights) ≤ target.rhs)

theorem checkFarkasImplies_sound (dim : Nat) (hyps : List LraHyp) (weights : List Int)
    (target : LraHyp) (x : List Int)
    (hLenX : x.length = dim)
    (hHyps : ∀ h ∈ hyps, h.holds x)
    (hOk : checkFarkasImplies dim hyps weights target = true) :
    target.holds x := by
  unfold checkFarkasImplies at hOk
  simp only [Bool.and_eq_true, beq_iff_eq, decide_eq_true_eq] at hOk
  rcases hOk with ⟨⟨⟨⟨_, _⟩, hNN⟩, hCols⟩, hRhs⟩
  have hMatch := allColsMatch_sound (zipTerms hyps weights) target.coeffs dim hCols
  have hDotEq := dot_eq_weightedLhs_of_cols x target.coeffs (zipTerms hyps weights) dim hLenX hMatch
  have hLe := weightedLhs_le_weightedRhs_nonneg x (zipTerms hyps weights)
    (allNonNeg_zipTerms hyps weights hNN)
    (fun t ht => hHyps t.hyp (zipTerms_hyps_mem hyps weights t ht))
  unfold LraHyp.holds
  rw [hDotEq]
  omega

/-- Check that non-negative weights refute `hyps` over `dim`-dimensional state `x`. -/
def checkFarkasUnsat (dim : Nat) (hyps : List LraHyp) (weights : List Int) : Bool :=
  (hyps.length == weights.length) &&
  allNonNeg weights &&
  allColsZero (zipTerms hyps weights) dim &&
  decide (weightedRhs (zipTerms hyps weights) < 0)

theorem checkFarkasUnsat_sound (dim : Nat) (hyps : List LraHyp) (weights : List Int) (x : List Int)
    (_hLenX : x.length = dim)
    (hAllLen : ∀ h ∈ hyps, h.coeffs.length ≤ dim)
    (hOk : checkFarkasUnsat dim hyps weights = true) :
    ¬ ∀ h ∈ hyps, h.holds x := by
  unfold checkFarkasUnsat at hOk
  simp only [Bool.and_eq_true, beq_iff_eq, decide_eq_true_eq] at hOk
  rcases hOk with ⟨⟨⟨_, hNN⟩, hCols⟩, hNeg⟩
  intro hHyps
  have hZero := allColsZero_sound (zipTerms hyps weights) dim hCols
  have hWZero := weightedLhs_eq_zero_of_cols x (zipTerms hyps weights) dim hZero
    (fun t ht => hAllLen t.hyp (zipTerms_hyps_mem hyps weights t ht))
  have hLe := weightedLhs_le_weightedRhs_nonneg x (zipTerms hyps weights)
    (allNonNeg_zipTerms hyps weights hNN)
    (fun t ht => hHyps t.hyp (zipTerms_hyps_mem hyps weights t ht))
  rw [hWZero] at hLe
  omega

-- ─── Linear Horn Clause System & Safety Theorem ──────────────────────────────

def zeros (n : Nat) : List Int := List.replicate n (0 : Int)

def padRight (n : Nat) (h : LraHyp) : LraHyp :=
  { coeffs := h.coeffs ++ zeros n, rhs := h.rhs }

def padLeft (n : Nat) (h : LraHyp) : LraHyp :=
  { coeffs := zeros n ++ h.coeffs, rhs := h.rhs }

theorem dot_zeros_right (xs : List Int) (n : Nat) : dot xs (zeros n) = 0 := by
  induction xs generalizing n with
  | nil => simp [dot]
  | cons x rest ih =>
    cases n with
    | zero => rfl
    | succ k =>
      simp only [zeros, List.replicate_succ, dot, Int.mul_zero, Int.zero_add]
      exact ih k

theorem dot_zeros_left (xs : List Int) (n : Nat) : dot xs (zeros n) = 0 := dot_zeros_right xs n

theorem dot_append_zeros_right (s s' a : List Int) (n : Nat) (hLen : s.length = a.length) :
    dot (s ++ s') (a ++ zeros n) = dot s a := by
  induction s generalizing a with
  | nil =>
    cases a with
    | nil =>
      simp only [List.nil_append, dot]
      exact dot_zeros_right s' n
    | cons _ _ => simp at hLen
  | cons x xs ih =>
    cases a with
    | nil => simp at hLen
    | cons c cs =>
      simp only [List.length_cons, Nat.add_right_cancel_iff] at hLen
      simp [dot, ih cs hLen]

theorem dot_append_zeros_left (s s' a : List Int) (n : Nat) (hLen : s.length = n) :
    dot (s ++ s') (zeros n ++ a) = dot s' a := by
  induction s generalizing n with
  | nil =>
    cases n with
    | zero => simp [zeros]
    | succ _ => simp at hLen
  | cons x xs ih =>
    cases n with
    | zero => simp at hLen
    | succ k =>
      simp only [List.length_cons, Nat.add_right_cancel_iff] at hLen
      simp only [zeros, List.replicate_succ, List.cons_append, dot, Int.mul_zero, Int.zero_add]
      exact ih k hLen

theorem padRight_holds (s s' : List Int) (n : Nat) (h : LraHyp)
    (hLen : h.coeffs.length = s.length) :
    (padRight n h).holds (s ++ s') ↔ h.holds s := by
  unfold LraHyp.holds padRight
  rw [dot_append_zeros_right s s' h.coeffs n hLen.symm]

theorem padLeft_holds (s s' : List Int) (n : Nat) (h : LraHyp)
    (hLen : s.length = n) :
    (padLeft n h).holds (s ++ s') ↔ h.holds s' := by
  unfold LraHyp.holds padLeft
  rw [dot_append_zeros_left s s' h.coeffs n hLen]

structure HornSystem where
  numVars : Nat
  init    : List LraHyp
  trans   : List LraHyp
  bad     : List LraHyp
  inv     : List LraHyp
  deriving Repr, DecidableEq

structure HornCert where
  initWeights : List (List Int)
  stepWeights : List (List Int)
  badWeights  : List Int
  deriving Repr, DecidableEq

def allLenLe (dim : Nat) (hyps : List LraHyp) : Bool :=
  match hyps with
  | [] => true
  | h :: rest => decide (h.coeffs.length ≤ dim) && allLenLe dim rest

theorem allLenLe_sound (dim : Nat) (hyps : List LraHyp) (hOk : allLenLe dim hyps = true) :
    ∀ h ∈ hyps, h.coeffs.length ≤ dim := by
  induction hyps with
  | nil => intro h hm; cases hm
  | cons a rest ih =>
    simp only [allLenLe, Bool.and_eq_true, decide_eq_true_eq] at hOk
    intro h hm
    cases List.mem_cons.mp hm with
    | inl hEq => rw [hEq]; exact hOk.1
    | inr hm' => exact ih hOk.2 h hm'

def checkAllImplies (dim : Nat) (hyps : List LraHyp) : List LraHyp → List (List Int) → Bool
  | [], [] => true
  | g :: gs, ws :: wss => checkFarkasImplies dim hyps ws g && checkAllImplies dim hyps gs wss
  | _, _ => false

theorem checkAllImplies_sound (dim : Nat) (hyps goals : List LraHyp) (wss : List (List Int))
    (x : List Int) (hLenX : x.length = dim)
    (hHyps : ∀ h ∈ hyps, h.holds x)
    (hOk : checkAllImplies dim hyps goals wss = true) :
    ∀ g ∈ goals, g.holds x := by
  induction goals generalizing wss with
  | nil => intro g hg; cases hg
  | cons g gs ih =>
    cases wss with
    | nil => simp [checkAllImplies] at hOk
    | cons ws wss' =>
      simp only [checkAllImplies, Bool.and_eq_true] at hOk
      intro q hq
      cases List.mem_cons.mp hq with
      | inl hEq =>
        rw [hEq]
        exact checkFarkasImplies_sound dim hyps ws g x hLenX hHyps hOk.1
      | inr hq' => exact ih wss' hOk.2 q hq'

def allLenExact (dim : Nat) (hyps : List LraHyp) : Bool :=
  match hyps with
  | [] => true
  | h :: rest => (h.coeffs.length == dim) && allLenExact dim rest

theorem allLenExact_sound (dim : Nat) (hyps : List LraHyp) (hOk : allLenExact dim hyps = true) :
    ∀ h ∈ hyps, h.coeffs.length = dim := by
  induction hyps with
  | nil => intro h hm; cases hm
  | cons a rest ih =>
    simp only [allLenExact, Bool.and_eq_true, beq_iff_eq] at hOk
    intro h hm
    cases List.mem_cons.mp hm with
    | inl hEq => rw [hEq]; exact hOk.1
    | inr hm' => exact ih hOk.2 h hm'

def checkHornCert (sys : HornSystem) (cert : HornCert) : Bool :=
  let stepHyps := sys.inv.map (padRight sys.numVars) ++ sys.trans
  let stepGoals := sys.inv.map (padLeft sys.numVars)
  allLenExact sys.numVars sys.inv &&
  allLenLe sys.numVars sys.bad &&
  checkAllImplies sys.numVars sys.init sys.inv cert.initWeights &&
  checkAllImplies (sys.numVars + sys.numVars) stepHyps stepGoals cert.stepWeights &&
  checkFarkasUnsat sys.numVars (sys.inv ++ sys.bad) cert.badWeights

inductive Reachable (sys : HornSystem) : Nat → List Int → Prop where
  | init (s : List Int) (hLen : s.length = sys.numVars)
         (hInit : ∀ h ∈ sys.init, h.holds s) : Reachable sys 0 s
  | step (n : Nat) (s s' : List Int)
         (hReach : Reachable sys n s)
         (hLen' : s'.length = sys.numVars)
         (hTrans : ∀ h ∈ sys.trans, h.holds (s ++ s')) : Reachable sys (n + 1) s'

theorem reachable_len (sys : HornSystem) (n : Nat) (s : List Int)
    (hR : Reachable sys n s) : s.length = sys.numVars := by
  cases hR with
  | init _ hL _ => exact hL
  | step _ _ _ _ hL' _ => exact hL'

/-- Soundness theorem for Horn clause (CHC) safety certificates:
    every reachable state `s` at any step `n` satisfies `¬ Bad(s)`. -/
theorem checkHornCert_sound (sys : HornSystem) (cert : HornCert)
    (hOk : checkHornCert sys cert = true) :
    ∀ (n : Nat) (s : List Int), Reachable sys n s → ¬ (∀ h ∈ sys.bad, h.holds s) := by
  unfold checkHornCert at hOk
  simp only [Bool.and_eq_true] at hOk
  rcases hOk with ⟨⟨⟨⟨hInvLenB, hBadLenB⟩, hInitB⟩, hStepB⟩, hSafeB⟩
  have hInvLenEq := allLenExact_sound sys.numVars sys.inv hInvLenB
  have hInvLen : ∀ h ∈ sys.inv, h.coeffs.length ≤ sys.numVars :=
    fun h hh => Nat.le_of_eq (hInvLenEq h hh)
  have hBadLen := allLenLe_sound sys.numVars sys.bad hBadLenB
  have hInvInd : ∀ n s, Reachable sys n s → ∀ h ∈ sys.inv, h.holds s := by
    intro n s hR
    induction hR with
    | init s0 hLen0 hInit0 =>
      exact checkAllImplies_sound sys.numVars sys.init sys.inv cert.initWeights s0 hLen0 hInit0 hInitB
    | step k sp s' hReach hLen' hTrans ih =>
      have hLenSp : sp.length = sys.numVars := reachable_len sys k sp hReach
      have hLenPair : (sp ++ s').length = sys.numVars + sys.numVars := by
        simp [List.length_append, hLenSp, hLen']
      have hStepHyps : ∀ h ∈ sys.inv.map (padRight sys.numVars) ++ sys.trans, h.holds (sp ++ s') := by
        intro h hh
        cases List.mem_append.mp hh with
        | inl hL =>
          rcases List.mem_map.mp hL with ⟨invH, hInvMem, rfl⟩
          have hCLen : invH.coeffs.length = sys.numVars := hInvLenEq invH hInvMem
          exact (padRight_holds sp s' sys.numVars invH (by rw [hCLen, hLenSp])).mpr (ih invH hInvMem)
        | inr hR => exact hTrans h hR
      have hGoals := checkAllImplies_sound (sys.numVars + sys.numVars)
        (sys.inv.map (padRight sys.numVars) ++ sys.trans)
        (sys.inv.map (padLeft sys.numVars))
        cert.stepWeights (sp ++ s') hLenPair hStepHyps hStepB
      intro invH hInvMem
      have hLeftH : (padLeft sys.numVars invH).holds (sp ++ s') :=
        hGoals (padLeft sys.numVars invH) (List.mem_map.mpr ⟨invH, hInvMem, rfl⟩)
      exact (padLeft_holds sp s' sys.numVars invH hLenSp).mp hLeftH
  intro n s hR hBad
  have hLenS : s.length = sys.numVars := reachable_len sys n s hR
  have hAllLen : ∀ h ∈ sys.inv ++ sys.bad, h.coeffs.length ≤ sys.numVars := by
    intro h hh
    cases List.mem_append.mp hh with
    | inl hL => exact hInvLen h hL
    | inr hR' => exact hBadLen h hR'
  have hUnsat := checkFarkasUnsat_sound sys.numVars (sys.inv ++ sys.bad) cert.badWeights s
    hLenS hAllLen hSafeB
  apply hUnsat
  intro h hh
  cases List.mem_append.mp hh with
  | inl hL => exact hInvInd n s hR h hL
  | inr hR' => exact hBad h hR'

end ModelScriptProofs.HornCheck
