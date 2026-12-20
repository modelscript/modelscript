// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 1 Round 2: `ns.Type` qualified type annotation and Arabic identifier in default EN mode.
import * as sMod from "@modelscript/std/text/string";

export function test_ns_type_and_ar_ident(): i32 {
  // With Arabic keywords gated behind `@lang("ar")` / `--lang=ar`, Arabic words are valid identifiers in EN mode.
  let دالة = 42;
  if (دالة != 42) return 1;
  let s: sMod::String = "ok";
  if (s.len != 2) return 2;
  return 0;
}
