// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: output index 'z' does not appear in any input
import { tensor2D } from "@modelscript/std/tensor";

export function test_einsum_invalid_output_index(): i32 {
  let a = tensor2D(2, 2);
  let b = tensor2D(2, 2);
  let c = @einsum("ij,jk->iz", a, b);
  return c.s0;
}
