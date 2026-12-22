-- SPDX-License-Identifier: AGPL-3.0-or-later
-- Machine-checked SOS / Cholesky Positive Semi-Definite (PSD) certificate checker
-- in pure Lean 4 Core.
--
-- Checks an exact scaled integer factorization `d * Q = L * L^T` where `d > 0`, `Q` is
-- symmetric, and `L` is lower-triangular. Proves `checkCholeskyPsd_nonneg`:
--   `∀ x, 0 ≤ x^T Q x` (because `d * x^T Q x = ∑_k (∑_i L_{i,k} x_i)^2 ≥ 0`).

namespace ModelScriptProofs.SosCheck

abbrev IntMat := List (List Int)

def getEntry (m : IntMat) (i j : Nat) : Int :=
  match m[i]? with
  | none     => 0
  | some row => match row[j]? with
    | none   => 0
    | some v => v

def getVec (x : List Int) (i : Nat) : Int :=
  match x[i]? with
  | none   => 0
  | some v => v

def finSum : Nat → (Nat → Int) → Int
  | 0, _     => 0
  | n + 1, f => finSum n f + f n

theorem finSum_nonneg (n : Nat) (f : Nat → Int) (h : ∀ k, k < n → 0 ≤ f k) :
    0 ≤ finSum n f := by
  induction n with
  | zero => simp [finSum]
  | succ k ih =>
    simp only [finSum]
    have h1 := ih (fun i hi => h i (Nat.lt_succ_of_lt hi))
    have h2 := h k (Nat.lt_succ_self k)
    omega

theorem finSum_congr (n : Nat) (f g : Nat → Int) (h : ∀ k, k < n → f k = g k) :
    finSum n f = finSum n g := by
  induction n with
  | zero => rfl
  | succ k ih =>
    simp only [finSum]
    rw [ih (fun i hi => h i (Nat.lt_succ_of_lt hi)), h k (Nat.lt_succ_self k)]

theorem finSum_add (n : Nat) (f g : Nat → Int) :
    finSum n (fun k => f k + g k) = finSum n f + finSum n g := by
  induction n with
  | zero => simp [finSum]
  | succ k ih =>
    simp only [finSum, ih]
    omega

theorem finSum_mul_left (n : Nat) (c : Int) (f : Nat → Int) :
    finSum n (fun k => c * f k) = c * finSum n f := by
  induction n with
  | zero => simp [finSum]
  | succ k ih =>
    simp only [finSum, ih, Int.mul_add]

theorem finSum_mul_right (n : Nat) (f : Nat → Int) (c : Int) :
    finSum n (fun k => f k * c) = finSum n f * c := by
  induction n with
  | zero => simp [finSum]
  | succ k ih =>
    simp only [finSum, ih, Int.add_mul]

theorem finSum_swap (n m : Nat) (f : Nat → Nat → Int) :
    finSum n (fun i => finSum m (fun j => f i j)) =
    finSum m (fun j => finSum n (fun i => f i j)) := by
  induction n with
  | zero =>
    simp only [finSum]
    induction m with
    | zero => rfl
    | succ j ih =>
      simp only [finSum]
      rw [← ih]
      rfl
  | succ k ih =>
    simp only [finSum, ih]
    exact (finSum_add m (fun j => finSum k (fun i => f i j)) (fun j => f k j)).symm

private theorem int_mul_self_nonneg (a : Int) : 0 ≤ a * a := by
  by_cases h : 0 ≤ a
  · exact Int.mul_nonneg h h
  · have hNeg : 0 ≤ -a := by omega
    have hEq : a * a = (-a) * (-a) := by simp [Int.neg_mul, Int.mul_neg]
    rw [hEq]
    exact Int.mul_nonneg hNeg hNeg

private theorem int_quad_term_rearr (xi xj lik ljk : Int) :
    xi * (lik * ljk) * xj = (lik * xi) * (ljk * xj) := by
  calc
    xi * (lik * ljk) * xj
      = (xi * lik) * (ljk * xj) := by
          rw [← Int.mul_assoc xi lik ljk, Int.mul_assoc (xi * lik) ljk xj]
    _ = (lik * xi) * (ljk * xj) := by
          rw [Int.mul_comm xi lik]

private theorem int_scale_quad_rearr (d xi qij xj : Int) :
    d * (xi * qij * xj) = xi * (d * qij) * xj := by
  calc
    d * (xi * qij * xj)
      = (d * (xi * qij)) * xj := (Int.mul_assoc d (xi * qij) xj).symm
    _ = ((d * xi) * qij) * xj := by rw [Int.mul_assoc d xi qij]
    _ = ((xi * d) * qij) * xj := by rw [Int.mul_comm d xi]
    _ = (xi * (d * qij)) * xj := by rw [Int.mul_assoc xi d qij]

/-- Entry `(i, j)` of `L * L^T` over dimension `n`. -/
def lltEntry (n : Nat) (l : IntMat) (i j : Nat) : Int :=
  finSum n (fun k => getEntry l i k * getEntry l j k)

/-- Quadratic form `x^T Q x` over dimension `n`. -/
def quadForm (n : Nat) (q : IntMat) (x : List Int) : Int :=
  finSum n (fun i => finSum n (fun j => getVec x i * getEntry q i j * getVec x j))

/-- `k`-th entry of `L^T * x`: `∑_{i < n} L_{i,k} * x_i`. -/
def colDot (n : Nat) (l : IntMat) (k : Nat) (x : List Int) : Int :=
  finSum n (fun i => getEntry l i k * getVec x i)

/-- Sum of squares `∑_{k < n} (f k)^2`. -/
def sumSqFin (n : Nat) (f : Nat → Int) : Int :=
  finSum n (fun k => f k * f k)

theorem sumSqFin_nonneg (n : Nat) (f : Nat → Int) : 0 ≤ sumSqFin n f := by
  apply finSum_nonneg
  intro k _
  exact int_mul_self_nonneg (f k)

theorem quadForm_llt_eq_sumSq (n : Nat) (l : IntMat) (x : List Int) :
    finSum n (fun i => finSum n (fun j => getVec x i * lltEntry n l i j * getVec x j)) =
    sumSqFin n (fun k => colDot n l k x) := by
  unfold lltEntry sumSqFin colDot
  calc
    finSum n (fun i => finSum n (fun j => getVec x i * finSum n (fun k => getEntry l i k * getEntry l j k) * getVec x j))
      = finSum n (fun i => finSum n (fun j => finSum n (fun k => (getEntry l i k * getVec x i) * (getEntry l j k * getVec x j)))) := by
          apply finSum_congr; intro i _
          apply finSum_congr; intro j _
          rw [← finSum_mul_left n (getVec x i), ← finSum_mul_right n _ (getVec x j)]
          apply finSum_congr; intro k _
          exact int_quad_term_rearr (getVec x i) (getVec x j) (getEntry l i k) (getEntry l j k)
    _ = finSum n (fun i => finSum n (fun k => finSum n (fun j => (getEntry l i k * getVec x i) * (getEntry l j k * getVec x j)))) := by
          apply finSum_congr; intro i _
          exact finSum_swap n n _
    _ = finSum n (fun k => finSum n (fun i => finSum n (fun j => (getEntry l i k * getVec x i) * (getEntry l j k * getVec x j)))) := by
          exact finSum_swap n n _
    _ = finSum n (fun k => finSum n (fun i => getEntry l i k * getVec x i) * finSum n (fun j => getEntry l j k * getVec x j)) := by
          apply finSum_congr; intro k _
          rw [← finSum_mul_right n]
          apply finSum_congr; intro i _
          rw [← finSum_mul_left n]

/-- Check that every entry above the main diagonal of `l` is `0`. -/
def checkLowerTriRow (l : IntMat) (i : Nat) : Nat → Bool
  | 0 => true
  | j + 1 => (if j > i then getEntry l i j == 0 else true) && checkLowerTriRow l i j

def checkLowerTri (n : Nat) (l : IntMat) : Nat → Bool
  | 0 => true
  | i + 1 => checkLowerTriRow l i n && checkLowerTri n l i

def checkSymRow (q : IntMat) (i : Nat) : Nat → Bool
  | 0 => true
  | j + 1 => (getEntry q i j == getEntry q j i) && checkSymRow q i j

def checkSym (n : Nat) (q : IntMat) : Nat → Bool
  | 0 => true
  | i + 1 => checkSymRow q i n && checkSym n q i

def checkFactRow (n : Nat) (d : Int) (q l : IntMat) (i : Nat) : Nat → Bool
  | 0 => true
  | j + 1 => (d * getEntry q i j == lltEntry n l i j) && checkFactRow n d q l i j

def checkFact (n : Nat) (d : Int) (q l : IntMat) : Nat → Bool
  | 0 => true
  | i + 1 => checkFactRow n d q l i n && checkFact n d q l i

theorem checkFactRow_sound (n : Nat) (d : Int) (q l : IntMat) (i m : Nat)
    (h : checkFactRow n d q l i m = true) :
    ∀ j, j < m → d * getEntry q i j = lltEntry n l i j := by
  induction m with
  | zero => intro j hj; omega
  | succ k ih =>
    simp only [checkFactRow, Bool.and_eq_true, beq_iff_eq] at h
    intro j hj
    by_cases hjk : j = k
    · rw [hjk]; exact h.1
    · exact ih h.2 j (by omega)

theorem checkFact_sound (n : Nat) (d : Int) (q l : IntMat) (m : Nat)
    (h : checkFact n d q l m = true) :
    ∀ i j, i < m → j < n → d * getEntry q i j = lltEntry n l i j := by
  induction m with
  | zero => intro i _ hi; omega
  | succ k ih =>
    simp only [checkFact, Bool.and_eq_true] at h
    intro i j hi hj
    by_cases hik : i = k
    · rw [hik]; exact checkFactRow_sound n d q l k n h.1 j hj
    · exact ih h.2 i j (by omega) hj

/-- Full scaled integer Cholesky PSD certificate checker:
    verifies `d > 0`, `Q` symmetric, `L` lower-triangular, and `d * Q = L * L^T`. -/
def checkCholeskyPsd (n : Nat) (d : Int) (q l : IntMat) : Bool :=
  decide (0 < n) &&
  decide (0 < d) &&
  checkSym n q n &&
  checkLowerTri n l n &&
  checkFact n d q l n

/-- Soundness theorem for scaled integer Cholesky PSD certificates:
    `x^T Q x ≥ 0` for every vector `x : List Int`. -/
theorem checkCholeskyPsd_nonneg (n : Nat) (d : Int) (q l : IntMat) (x : List Int)
    (hCheck : checkCholeskyPsd n d q l = true) :
    0 ≤ quadForm n q x := by
  unfold checkCholeskyPsd at hCheck
  simp only [Bool.and_eq_true, decide_eq_true_eq] at hCheck
  rcases hCheck with ⟨⟨⟨⟨_, hd⟩, _⟩, _⟩, hFactB⟩
  have hFact := checkFact_sound n d q l n hFactB
  have hScaled : d * quadForm n q x = sumSqFin n (fun k => colDot n l k x) := by
    rw [← quadForm_llt_eq_sumSq n l x]
    unfold quadForm
    rw [← finSum_mul_left n d]
    apply finSum_congr; intro i hi
    rw [← finSum_mul_left n d]
    apply finSum_congr; intro j hj
    have hEnt := hFact i j hi hj
    rw [← hEnt]
    exact int_scale_quad_rearr d (getVec x i) (getEntry q i j) (getVec x j)
  have hSqNN : 0 ≤ d * quadForm n q x := by
    rw [hScaled]
    exact sumSqFin_nonneg n (fun k => colDot n l k x)
  exact Int.nonneg_of_mul_nonneg_right hSqNN hd

/-- Corollary: any polynomial represented in Gram form `p(v) = v^T Q v` with a verified
    Cholesky certificate is globally non-negative (`p(v) ≥ 0`). -/
theorem sos_barrier_nonneg (n : Nat) (d : Int) (q l : IntMat) (basis : List Int)
    (hCheck : checkCholeskyPsd n d q l = true) :
    0 ≤ quadForm n q basis :=
  checkCholeskyPsd_nonneg n d q l basis hCheck

end ModelScriptProofs.SosCheck
