// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc, arenaInit } from "../stage0/arena";
import { dslNewLexer, dslTokenize, LEX_EOF, LEX_IDENT } from "../dsl/automata";
import { cstChildCount, cstNewArena } from "../dsl/linear-cst";
import {
  ACT_ACCEPT,
  ACT_REDUCE,
  ACT_SHIFT,
  ACT_SPLIT,
  glrAct,
  glrParse,
  GlrTable,
} from "../dsl/glr-runtime";

export fn main(): i32 {
  arenaInit(32);
  let tblPtr: usize = alloc(sizeof(GlrTable));
  let t: GlrTable = changetype<GlrTable>(tblPtr);
  t.numStates = 5;
  t.numTerms = 3;
  t.numNonTerms = 1;
  t.actionPtr = alloc(5 * 3 * 4);
  t.gotoPtr = alloc(5 * 1 * 4);
  t.ruleLhsPtr = alloc(8);
  t.ruleLenPtr = alloc(8);
  t.ruleKindPtr = alloc(8);
  t.conflictPtr = alloc(16);

  store<i32>(t.ruleLhsPtr + 0, 0);
  store<i32>(t.ruleLenPtr + 0, 3);
  store<i32>(t.ruleKindPtr + 0, 200);
  store<i32>(t.ruleLhsPtr + 4, 0);
  store<i32>(t.ruleLenPtr + 4, 1);
  store<i32>(t.ruleKindPtr + 4, 201);

  store<i32>(t.conflictPtr + 0, 2);
  store<i32>(t.conflictPtr + 4, glrAct(ACT_SHIFT, 3));
  store<i32>(t.conflictPtr + 8, glrAct(ACT_REDUCE, 0));

  store<i32>(t.actionPtr + 0, glrAct(ACT_SHIFT, 2));
  store<i32>(t.gotoPtr + 0, 1);
  store<i32>(t.actionPtr + ((1 * 3 + 1) * 4), glrAct(ACT_SHIFT, 3));
  store<i32>(t.actionPtr + ((1 * 3 + 2) * 4), glrAct(ACT_ACCEPT, 0));
  store<i32>(t.actionPtr + ((2 * 3 + 1) * 4), glrAct(ACT_REDUCE, 1));
  store<i32>(t.actionPtr + ((2 * 3 + 2) * 4), glrAct(ACT_REDUCE, 1));
  store<i32>(t.actionPtr + ((3 * 3 + 0) * 4), glrAct(ACT_SHIFT, 2));
  store<i32>(t.gotoPtr + ((3 * 1 + 0) * 4), 4);
  store<i32>(t.actionPtr + ((4 * 3 + 1) * 4), glrAct(ACT_SPLIT, 0));
  store<i32>(t.actionPtr + ((4 * 3 + 2) * 4), glrAct(ACT_REDUCE, 0));

  let termMap: usize = alloc(12);
  store<i32>(termMap + 0, LEX_IDENT);
  store<i32>(termMap + 4, 1043); // '+'
  store<i32>(termMap + 8, LEX_EOF);

  let src: usize = "a + b + c";
  let lex: usize = dslNewLexer(src, 9);
  dslTokenize(lex);
  let arena: usize = cstNewArena(src, 9, 64);

  let rootId: i32 = glrParse(tblPtr, lex, arena, termMap, 3);
  if (rootId < 0) return 1;
  if (cstChildCount(arena, rootId) != 3) return 2;
  return 0;
}
