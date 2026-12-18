// SPDX-License-Identifier: AGPL-3.0-or-later
import { arenaInit } from "../stage0/arena";
import { compileRegexToDfa, dfaMatch } from "../dsl/dfa-gen";

export function main(): i32 {
  arenaInit(32);
  let idDfa: usize = compileRegexToDfa("[a-z]+", 6, 1);
  let intDfa: usize = compileRegexToDfa("[0-9]+", 6, 2);
  let txt: usize = "abc123";
  let idEnd: i32 = dfaMatch(idDfa, txt, 0, 6);
  if (idEnd != 3) return 1;
  let intEnd: i32 = dfaMatch(intDfa, txt, 3, 6);
  if (intEnd != 6) return 2;
  let bad: i32 = dfaMatch(idDfa, txt, 3, 6);
  if (bad != -1) return 3;
  return 0;
}
