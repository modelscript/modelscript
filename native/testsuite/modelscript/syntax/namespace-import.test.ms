// SPDX-License-Identifier: AGPL-3.0-or-later
import * as num from "@modelscript/std/core/num";
import * as math from "@modelscript/std/core/math";

export function test_namespace_import(): i32 {
  if (num.max(3, 9) != 9) return 1;
  if (num.min(3, 9) != 3) return 2;
  if (math.floor(2.9) != 2.0) return 3;
  return 0;
}
