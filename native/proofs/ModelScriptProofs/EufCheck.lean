-- SPDX-License-Identifier: AGPL-3.0-or-later
-- Machine-checked EUF (Equality with Uninterpreted Functions) proof derivation checker
-- in pure Lean 4 Core.
--
-- Supports `refl`, `symm`, `trans`, `cong`, and `hyp` rules and proves `checkEufProof_sound`:
-- if every hypothesis holds under an arbitrary interpretation `I` and `checkEufProof` accepts
-- the proof, then the goal terms have equal denotations under `I`.

namespace ModelScriptProofs.EufCheck

inductive EufTerm where
  | var (id : Nat)
  | app (sym : Nat) (args : List EufTerm)
  deriving Repr

mutual
  def termEq : EufTerm → EufTerm → Bool
    | .var a, .var b         => a == b
    | .app s1 a1, .app s2 a2 => (s1 == s2) && termListEq a1 a2
    | _, _                   => false

  def termListEq : List EufTerm → List EufTerm → Bool
    | [], []             => true
    | x :: xs, y :: ys   => termEq x y && termListEq xs ys
    | _, _               => false
end

instance : BEq EufTerm := ⟨termEq⟩

mutual
  theorem termEq_sound : ∀ (a b : EufTerm), termEq a b = true → a = b
    | .var x, .var y, h => by
        simp only [termEq, beq_iff_eq] at h
        rw [h]
    | .app s1 a1, .app s2 a2, h => by
        simp only [termEq, Bool.and_eq_true, beq_iff_eq] at h
        rw [h.1, termListEq_sound a1 a2 h.2]
    | .var _, .app _ _, h => by cases h
    | .app _ _, .var _, h => by cases h

  theorem termListEq_sound : ∀ (xs ys : List EufTerm), termListEq xs ys = true → xs = ys
    | [], [], _ => rfl
    | x :: xs, y :: ys, h => by
        simp only [termListEq, Bool.and_eq_true] at h
        rw [termEq_sound x y h.1, termListEq_sound xs ys h.2]
    | [], _ :: _, h => by cases h
    | _ :: _, [], h => by cases h
end

mutual
  theorem termEq_refl : ∀ (a : EufTerm), termEq a a = true
    | .var x => by simp [termEq]
    | .app s args => by simp [termEq, termListEq_refl args]

  theorem termListEq_refl : ∀ (xs : List EufTerm), termListEq xs xs = true
    | [] => rfl
    | x :: xs => by simp [termListEq, termEq_refl x, termListEq_refl xs]
end

theorem term_beq_iff (a b : EufTerm) : (a == b) = true ↔ a = b := by
  constructor
  · exact termEq_sound a b
  · intro h; subst h; exact termEq_refl a

structure EufInterp (α : Type) where
  envVar : Nat → α
  envFun : Nat → List α → α

mutual
  def evalTerm {α : Type} (I : EufInterp α) : EufTerm → α
    | .var id        => I.envVar id
    | .app sym args  => I.envFun sym (evalTerms I args)

  def evalTerms {α : Type} (I : EufInterp α) : List EufTerm → List α
    | []      => []
    | t :: ts => evalTerm I t :: evalTerms I ts
end

structure EufEq where
  lhs : EufTerm
  rhs : EufTerm
  deriving Repr

def eufEqBeq (a b : EufEq) : Bool :=
  termEq a.lhs b.lhs && termEq a.rhs b.rhs

instance : BEq EufEq := ⟨eufEqBeq⟩

theorem eufEq_beq_sound (a b : EufEq) (h : (a == b) = true) : a = b := by
  cases a with
  | mk l1 r1 =>
    cases b with
    | mk l2 r2 =>
      change (termEq l1 l2 && termEq r1 r2) = true at h
      simp only [Bool.and_eq_true] at h
      rw [termEq_sound l1 l2 h.1, termEq_sound r1 r2 h.2]

inductive EufStep where
  | refl  (t : EufTerm)
  | symm  (prem : Nat)
  | trans (p1 p2 : Nat)
  | cong  (sym : Nat) (lhsArgs rhsArgs : List EufTerm) (prems : List Nat)
  | hyp   (idx : Nat)
  deriving Repr

def listGetOpt {β : Type} : List β → Nat → Option β
  | [], _ => none
  | x :: _, 0 => some x
  | _ :: xs, n + 1 => listGetOpt xs n

theorem listGetOpt_mem {β : Type} (xs : List β) (n : Nat) (x : β)
    (h : listGetOpt xs n = some x) : x ∈ xs := by
  induction xs generalizing n with
  | nil => simp [listGetOpt] at h
  | cons a rest ih =>
    cases n with
    | zero =>
      simp only [listGetOpt, Option.some.injEq] at h
      subst h
      exact List.mem_cons_self
    | succ k =>
      simp only [listGetOpt] at h
      exact List.mem_cons_of_mem _ (ih k h)

/-- Verify pairwise congruence premises for argument lists `lhsArgs` and `rhsArgs`. -/
def checkCongArgs (proved : List EufEq) : List EufTerm → List EufTerm → List Nat → Bool
  | [], [], [] => true
  | la :: las, ra :: ras, p :: ps =>
      match listGetOpt proved p with
      | none => false
      | some eq => termEq eq.lhs la && termEq eq.rhs ra && checkCongArgs proved las ras ps
  | _, _, _ => false

theorem checkCongArgs_sound {α : Type} (I : EufInterp α)
    (proved : List EufEq) (las ras : List EufTerm) (ps : List Nat)
    (hProved : ∀ eq ∈ proved, evalTerm I eq.lhs = evalTerm I eq.rhs)
    (hOk : checkCongArgs proved las ras ps = true) :
    evalTerms I las = evalTerms I ras := by
  induction las generalizing ras ps with
  | nil =>
    cases ras <;> cases ps <;> simp [checkCongArgs, evalTerms] at hOk ⊢
  | cons la lrest ih =>
    cases ras with
    | nil => simp [checkCongArgs] at hOk
    | cons ra rrest =>
      cases ps with
      | nil => simp [checkCongArgs] at hOk
      | cons p prest =>
        simp only [checkCongArgs] at hOk
        split at hOk
        · cases hOk
        · rename_i eq hGet
          simp only [Bool.and_eq_true] at hOk
          rcases hOk with ⟨⟨hL, hR⟩, hTail⟩
          have hEq := hProved eq (listGetOpt_mem proved p eq hGet)
          rw [termEq_sound eq.lhs la hL, termEq_sound eq.rhs ra hR] at hEq
          simp only [evalTerms, hEq, ih rrest prest hTail]

/-- Check one EUF derivation step against hypotheses `hyps` and already-proved equalities `proved`. -/
def checkEufStep (hyps proved : List EufEq) : EufStep → Option EufEq
  | .refl t => some { lhs := t, rhs := t }
  | .symm p =>
      match listGetOpt proved p with
      | some eq => some { lhs := eq.rhs, rhs := eq.lhs }
      | none    => none
  | .trans p1 p2 =>
      match listGetOpt proved p1, listGetOpt proved p2 with
      | some e1, some e2 =>
          if termEq e1.rhs e2.lhs then some { lhs := e1.lhs, rhs := e2.rhs } else none
      | _, _ => none
  | .cong sym lArgs rArgs prems =>
      if checkCongArgs proved lArgs rArgs prems then
        some { lhs := .app sym lArgs, rhs := .app sym rArgs }
      else none
  | .hyp idx => listGetOpt hyps idx

theorem checkEufStep_sound {α : Type} (I : EufInterp α)
    (hyps proved : List EufEq) (st : EufStep) (out : EufEq)
    (hHyps : ∀ h ∈ hyps, evalTerm I h.lhs = evalTerm I h.rhs)
    (hProved : ∀ p ∈ proved, evalTerm I p.lhs = evalTerm I p.rhs)
    (hOk : checkEufStep hyps proved st = some out) :
    evalTerm I out.lhs = evalTerm I out.rhs := by
  cases st with
  | refl t =>
    simp only [checkEufStep, Option.some.injEq] at hOk
    subst hOk; rfl
  | symm p =>
    simp only [checkEufStep] at hOk
    split at hOk
    · rename_i eq hGet
      simp only [Option.some.injEq] at hOk
      subst hOk
      exact (hProved eq (listGetOpt_mem proved p eq hGet)).symm
    · cases hOk
  | trans p1 p2 =>
    simp only [checkEufStep] at hOk
    split at hOk
    · rename_i e1 e2 hG1 hG2
      split at hOk
      · rename_i hMid
        simp only [Option.some.injEq] at hOk
        subst hOk
        have h1 := hProved e1 (listGetOpt_mem proved p1 e1 hG1)
        have h2 := hProved e2 (listGetOpt_mem proved p2 e2 hG2)
        have hm := termEq_sound e1.rhs e2.lhs hMid
        rw [hm] at h1
        exact h1.trans h2
      · cases hOk
    · cases hOk
  | cong sym lArgs rArgs prems =>
    simp only [checkEufStep] at hOk
    split at hOk
    · rename_i hCong
      simp only [Option.some.injEq] at hOk
      subst hOk
      simp only [evalTerm]
      exact congrArg (I.envFun sym) (checkCongArgs_sound I proved lArgs rArgs prems hProved hCong)
    · cases hOk
  | hyp idx =>
    simp only [checkEufStep] at hOk
    exact hHyps out (listGetOpt_mem hyps idx out hOk)

/-- Replay a full sequence of EUF derivation steps. -/
def replayEufSteps (hyps proved : List EufEq) : List EufStep → Option (List EufEq)
  | [] => some proved
  | st :: rest =>
      match checkEufStep hyps proved st with
      | none    => none
      | some eq => replayEufSteps hyps (proved ++ [eq]) rest

theorem replayEufSteps_sound {α : Type} (I : EufInterp α)
    (hyps proved out : List EufEq) (steps : List EufStep)
    (hHyps : ∀ h ∈ hyps, evalTerm I h.lhs = evalTerm I h.rhs)
    (hProved : ∀ p ∈ proved, evalTerm I p.lhs = evalTerm I p.rhs)
    (hOk : replayEufSteps hyps proved steps = some out) :
    ∀ eq ∈ out, evalTerm I eq.lhs = evalTerm I eq.rhs := by
  induction steps generalizing proved with
  | nil =>
    simp only [replayEufSteps, Option.some.injEq] at hOk
    subst hOk
    exact hProved
  | cons st rest ih =>
    simp only [replayEufSteps] at hOk
    split at hOk
    · cases hOk
    · rename_i eq hStep
      have hEqSound := checkEufStep_sound I hyps proved st eq hHyps hProved hStep
      have hProved' : ∀ p ∈ proved ++ [eq], evalTerm I p.lhs = evalTerm I p.rhs := by
        intro p hp
        cases List.mem_append.mp hp with
        | inl hL => exact hProved p hL
        | inr hR =>
          simp only [List.mem_singleton] at hR
          subst hR; exact hEqSound
      exact ih (proved ++ [eq]) hProved' hOk

def anyEufEq (goal : EufEq) : List EufEq → Bool
  | []      => false
  | x :: xs => eufEqBeq x goal || anyEufEq goal xs

theorem anyEufEq_sound (goal : EufEq) (xs : List EufEq)
    (h : anyEufEq goal xs = true) : goal ∈ xs := by
  induction xs with
  | nil => cases h
  | cons x rest ih =>
    simp only [anyEufEq, Bool.or_eq_true] at h
    rcases h with hEq | hTail
    · have : x = goal := eufEq_beq_sound x goal hEq
      subst this; exact List.mem_cons_self
    · exact List.mem_cons_of_mem _ (ih hTail)

/-- Check that `steps` validly derives `goal` from `hyps`. -/
def checkEufProof (hyps : List EufEq) (steps : List EufStep) (goal : EufEq) : Bool :=
  match replayEufSteps hyps [] steps with
  | none        => false
  | some proved => anyEufEq goal proved

/-- Soundness theorem for the EUF proof checker. -/
theorem checkEufProof_sound {α : Type} (I : EufInterp α)
    (hyps : List EufEq) (steps : List EufStep) (goal : EufEq)
    (hHyps : ∀ h ∈ hyps, evalTerm I h.lhs = evalTerm I h.rhs)
    (hOk : checkEufProof hyps steps goal = true) :
    evalTerm I goal.lhs = evalTerm I goal.rhs := by
  unfold checkEufProof at hOk
  split at hOk
  · cases hOk
  · rename_i proved hReplay
    have hMem : goal ∈ proved := anyEufEq_sound goal proved hOk
    have hAll := replayEufSteps_sound I hyps [] proved steps hHyps (fun _ h => nomatch h) hReplay
    exact hAll goal hMem

end ModelScriptProofs.EufCheck
