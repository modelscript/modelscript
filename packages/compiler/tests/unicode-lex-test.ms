// Quick test for multi-script Unicode identifiers and keywords in dsl/automata.ms
import { dslNewLexer, dslAddKeyword, dslTokenize, dslTokAt, DslTok, LEX_IDENT, LEX_KW_BASE, LEX_INT } from "../dsl/automata";

function cstrlen(p: usize): i32 {
  let n: i32 = 0;
  while (load<u8>(p + (n as usize)) != 0) n += 1;
  return n;
}

export fn main(): i32 {
  let src: usize = "متغير س١ = 42; функция αβγ = 7; 変数 名 = 1;";
  let lx: usize = dslNewLexer(src, cstrlen(src));
  let kwAr: usize = "متغير";
  let kwRu: usize = "функция";
  let kwJa: usize = "変数";
  dslAddKeyword(lx, kwAr, cstrlen(kwAr), LEX_KW_BASE + 1);
  dslAddKeyword(lx, kwRu, cstrlen(kwRu), LEX_KW_BASE + 2);
  dslAddKeyword(lx, kwJa, cstrlen(kwJa), LEX_KW_BASE + 3);
  let n: i32 = dslTokenize(lx);
  // Expect 16 tokens:
  // 0: KW(متغير), 1: IDENT(س١), 2: '=', 3: INT(42), 4: ';'
  // 5: KW(функция), 6: IDENT(αβγ), 7: '=', 8: INT(7), 9: ';'
  // 10: KW(変数), 11: IDENT(名), 12: '=', 13: INT(1), 14: ';', 15: EOF
  if (n != 16) return 100 + n;
  let t0: DslTok = changetype<DslTok>(dslTokAt(lx, 0));
  let t1: DslTok = changetype<DslTok>(dslTokAt(lx, 1));
  let t3: DslTok = changetype<DslTok>(dslTokAt(lx, 3));
  let t5: DslTok = changetype<DslTok>(dslTokAt(lx, 5));
  let t6: DslTok = changetype<DslTok>(dslTokAt(lx, 6));
  let t10: DslTok = changetype<DslTok>(dslTokAt(lx, 10));
  let t11: DslTok = changetype<DslTok>(dslTokAt(lx, 11));
  if (t0.kind != LEX_KW_BASE + 1) return 1;
  if (t1.kind != LEX_IDENT) return 2;
  if (t3.kind != LEX_INT) return 3;
  if (t5.kind != LEX_KW_BASE + 2) return 4;
  if (t6.kind != LEX_IDENT) return 5;
  if (t10.kind != LEX_KW_BASE + 3) return 6;
  if (t11.kind != LEX_IDENT) return 7;
  return 0;
}
