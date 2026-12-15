// SPDX-License-Identifier: AGPL-3.0-or-later
// Grammar Composition: override or extend rules across base and extension Grammar tables.
import { alloc } from "../stage0/arena";
import { Grammar, rAlt } from "./grammar";

export const COMPOSE_OVERRIDE: i32 = 0;
export const COMPOSE_EXTEND_ALT: i32 = 1;

function ensureGrammarCap(g: Grammar, needed: i32): void {
  if (needed <= g.ruleCap) return;
  let newCap: i32 = needed * 2;
  let newArr: usize = alloc(newCap * 4);
  let oldP: ptr<usize> = g.rulesPtr as ptr<usize>;
  let newP: ptr<usize> = newArr as ptr<usize>;
  for (let i: i32 = 0; i < g.ruleCap; i++) {
    newP[i] = oldP[i];
  }
  g.rulesPtr = newArr;
  g.ruleCap = newCap;
}

// Merge non-null rules from `extGramPtr` into `baseGramPtr`.
// mode == COMPOSE_OVERRIDE (0): replace base rule when extension defines one.
// mode == COMPOSE_EXTEND_ALT (1): combine base rule | ext rule via rAlt when both exist.
// Returns count of rules composed.
export function grammarCompose(baseGramPtr: usize, extGramPtr: usize, mode: i32): i32 {
  if (baseGramPtr == 0 || extGramPtr == 0) return 0;
  let baseG: Grammar = changetype<Grammar>(baseGramPtr);
  let extG: Grammar = changetype<Grammar>(extGramPtr);
  ensureGrammarCap(baseG, extG.ruleCap);

  let baseRules: ptr<usize> = baseG.rulesPtr as ptr<usize>;
  let extRules: ptr<usize> = extG.rulesPtr as ptr<usize>;
  let limit: i32 = extG.ruleCount;
  if (extG.ruleCap < limit) limit = extG.ruleCap;

  let applied: i32 = 0;
  for (let i: i32 = 0; i < limit; i++) {
    let er: usize = extRules[i];
    if (er != 0) {
      let br: usize = baseRules[i];
      if (mode == COMPOSE_EXTEND_ALT && br != 0) {
        baseRules[i] = rAlt(br, er);
      } else {
        baseRules[i] = er;
      }
      if (i + 1 > baseG.ruleCount) baseG.ruleCount = i + 1;
      applied += 1;
    }
  }
  return applied;
}

// Extend a single rule ID in `gramPtr` with an alternative branch using rAlt.
export function grammarExtendAlt(gramPtr: usize, ruleId: i32, altRulePtr: usize): bool {
  if (gramPtr == 0 || ruleId < 0 || altRulePtr == 0) return false;
  let g: Grammar = changetype<Grammar>(gramPtr);
  ensureGrammarCap(g, ruleId + 1);
  let rPtr: ptr<usize> = g.rulesPtr as ptr<usize>;
  let cur: usize = rPtr[ruleId];
  if (cur != 0) {
    rPtr[ruleId] = rAlt(cur, altRulePtr);
  } else {
    rPtr[ruleId] = altRulePtr;
  }
  if (ruleId + 1 > g.ruleCount) g.ruleCount = ruleId + 1;
  return true;
}
