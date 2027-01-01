// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: duplicate index
import { tensor2D } from "@modelscript/std/tensor";

export function test_einsum_duplicate_output_index(): i32 {
  let a = tensor2D(2, 2);
  let b = tensor2D(2, 2);
  let c = @einsum("ij,jk->ii", a, b);
  return c.s0;
}
