// SPDX-License-Identifier: AGPL-3.0-or-later
// Track D tests: built-in `@einsum(...)` tiled macro expansion, `@einsum_kernel(...)`,
// and `@modelscript/std/tensor/einsum` runtime contraction helpers.
import { arenaInit } from "@modelscript/std/mem/arena";
import { abs } from "@modelscript/std/core/math";
import {
  Tensor,
  tensor1D,
  tensor2D,
  tensorGet1,
  tensorGet2,
  tensorIsValid,
  tensorScalarVal,
  tensorSet1,
  tensorSet2,
  tensorZeros,
} from "@modelscript/std/tensor";
import {
  einsum2d,
  einsumContract,
  einsumContract1,
  einsumDot,
  einsumMatmul,
  einsumOuter,
  einsumTrace,
  einsumTranspose,
  einsumValidateSpec2,
} from "@modelscript/std/tensor/einsum";

function approxEq(a: f64, b: f64): bool {
  return abs(a - b) < 1e-9;
}

export function test_einsum_macro_and_std(): i32 {
  arenaInit(16);

  // Build A (2x3) = [[1, 2, 3], [4, 5, 6]]
  let a = tensor2D(2, 3);
  tensorSet2(a, 0, 0, 1.0); tensorSet2(a, 0, 1, 2.0); tensorSet2(a, 0, 2, 3.0);
  tensorSet2(a, 1, 0, 4.0); tensorSet2(a, 1, 1, 5.0); tensorSet2(a, 1, 2, 6.0);

  // Build B (3x2) = [[7, 8], [9, 10], [11, 12]]
  let b = tensor2D(3, 2);
  tensorSet2(b, 0, 0, 7.0);  tensorSet2(b, 0, 1, 8.0);
  tensorSet2(b, 1, 0, 9.0);  tensorSet2(b, 1, 1, 10.0);
  tensorSet2(b, 2, 0, 11.0); tensorSet2(b, 2, 1, 12.0);

  // 1. Built-in @einsum matmul (tiled CPU loop form): C = A * B = [[58, 64], [139, 154]]
  let c = @einsum("ij,jk->ik", a, b);
  if (c.rank != 2 || c.s0 != 2 || c.s1 != 2) return 1;
  if (!approxEq(tensorGet2(c, 0, 0), 58.0)) return 2;
  if (!approxEq(tensorGet2(c, 0, 1), 64.0)) return 3;
  if (!approxEq(tensorGet2(c, 1, 0), 139.0)) return 4;
  if (!approxEq(tensorGet2(c, 1, 1), 154.0)) return 5;

  // 2. Built-in @einsum_kernel (flat GPU/kernel-compatible loop form)
  let ck = @einsum_kernel("ij,jk->ik", a, b);
  if (!approxEq(tensorGet2(ck, 0, 0), 58.0) || !approxEq(tensorGet2(ck, 1, 1), 154.0)) return 6;

  // 3. Built-in @einsum transpose-mul: A * B2^T where B2 (2x3) = [[1,0,2],[0,1,1]]
  let b2 = tensor2D(2, 3);
  tensorSet2(b2, 0, 0, 1.0); tensorSet2(b2, 0, 1, 0.0); tensorSet2(b2, 0, 2, 2.0);
  tensorSet2(b2, 1, 0, 0.0); tensorSet2(b2, 1, 1, 1.0); tensorSet2(b2, 1, 2, 1.0);
  let ct = @einsum("ij,kj->ik", a, b2);
  // Row 0: [1+0+6, 0+2+3] = [7, 5]; Row 1: [4+0+12, 0+5+6] = [16, 11]
  if (!approxEq(tensorGet2(ct, 0, 0), 7.0) || !approxEq(tensorGet2(ct, 0, 1), 5.0)) return 7;
  if (!approxEq(tensorGet2(ct, 1, 0), 16.0) || !approxEq(tensorGet2(ct, 1, 1), 11.0)) return 8;

  // 4. Built-in @einsum trace: ii-> on C = [[58, 64], [139, 154]] => 212
  let tr: f64 = @einsum("ii->", c);
  if (!approxEq(tr, 212.0)) return 9;

  // 5. Built-in @einsum outer product: i,j->ij
  let u = tensor1D(3);
  tensorSet1(u, 0, 2.0); tensorSet1(u, 1, 3.0); tensorSet1(u, 2, 4.0);
  let v = tensor1D(2);
  tensorSet1(v, 0, 5.0); tensorSet1(v, 1, 7.0);
  let o = @einsum("i,j->ij", u, v);
  if (o.rank != 2 || o.s0 != 3 || o.s1 != 2) return 10;
  if (!approxEq(tensorGet2(o, 0, 0), 10.0) || !approxEq(tensorGet2(o, 2, 1), 28.0)) return 11;

  // 6. Built-in @einsum dot product: i,i->
  let w = tensor1D(3);
  tensorSet1(w, 0, 1.0); tensorSet1(w, 1, 2.0); tensorSet1(w, 2, 3.0);
  let dotVal: f64 = @einsum("i,i->", u, w);
  if (!approxEq(dotVal, 20.0)) return 12;

  // 7. Built-in @einsum transpose: ij->ji
  let at = @einsum("ij->ji", a);
  if (at.rank != 2 || at.s0 != 3 || at.s1 != 2) return 13;
  if (!approxEq(tensorGet2(at, 2, 1), 6.0) || !approxEq(tensorGet2(at, 1, 0), 2.0)) return 14;

  // 8. Implicit mode @einsum("ij,jk", a, b) -> "ik"
  let ci = @einsum("ij,jk", a, b);
  if (!approxEq(tensorGet2(ci, 0, 0), 58.0) || !approxEq(tensorGet2(ci, 1, 1), 154.0)) return 15;

  // 9. std/tensor/einsum runtime helpers
  let cm = einsumMatmul(a, b);
  if (!approxEq(tensorGet2(cm, 0, 1), 64.0) || !approxEq(tensorGet2(cm, 1, 0), 139.0)) return 16;
  let c2d = einsum2d("ij,kj->ik", a, b2);
  if (!approxEq(tensorGet2(c2d, 1, 0), 16.0)) return 17;
  let co = einsumOuter(u, v);
  if (!approxEq(tensorGet2(co, 1, 1), 21.0)) return 18;
  if (!approxEq(einsumTrace(c), 212.0)) return 19;
  if (!approxEq(einsumDot(u, w), 20.0)) return 20;
  let ct1 = einsumContract1("ii->", c);
  if (!approxEq(tensorScalarVal(ct1), 212.0)) return 21;
  let trT = einsumTranspose(a);
  if (!approxEq(tensorGet2(trT, 2, 0), 3.0)) return 22;

  // 10. Runtime validation: mismatched contracted dimension rejected cleanly
  if (einsumValidateSpec2("ij,jk->ik", a, b) != true) return 23;
  if (einsumValidateSpec2("ij,jk->ik", a, b2) != false) return 24;
  let bad = einsumContract("ij,jk->ik", a, b2);
  if (tensorIsValid(bad)) return 25;

  return 0;
}
