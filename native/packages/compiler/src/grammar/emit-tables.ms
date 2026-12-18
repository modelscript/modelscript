// SPDX-License-Identifier: AGPL-3.0-or-later
// Binary TBLB table and `cst-kinds.ms` emitter from compiled LALR(1)/GLR parse tables.
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { NodeKind } from "../ir/ast";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import {
  dslLangTagToMask,
  LEX_KW_BASE,
  LEX_OP_BASE,
} from "../parse/lexer";
import {
  reloc,
  relocNode,
  relocNodePtr,
  SymbolicBlockHeader,
  symLitEq,
  SymbolicNode,
  symStrEq,
} from "./sym";
import { glrSerializeTablesBlob } from "../parse/table-codec";

const MAX_SYMS: i32 = 2048;
const MAX_PRODS: i32 = 4096;
const MAX_RHS: i32 = 32;
const MAX_STATES: i32 = 8192;
const MAX_ITEMS: i32 = 1024;
const MAX_FIELDS: i32 = 256;
const RK_ANON_BIT: i32 = 0x40000000;

import {
  buildGlrFromRulesEx,
  GlrBuildResult,
  GlrCompiler,
  GrammarProduction,
  GrammarSymbol,
} from "./lr-build";

function findTermTokKind(gc: GlrCompiler, ptr: usize, len: i32): i32 {
  for (let i: i32 = 0; i < gc.symCount; i++) {
    let s: GrammarSymbol = (gc.symsPtr + ((i * sizeof(GrammarSymbol)) as usize)) as GrammarSymbol;
    if (s.isTerm != 0 && s.tokKind > 0 && symStrEq(s.namePtr, s.nameLen, ptr, len)) {
      return s.tokKind;
    }
  }
  return -1;
}

function emitLexiconAliases(
  gc: GlrCompiler,
  symPtr: usize,
  symCount: i32,
  baseDelta: usize,
  outBlobDir: ByteBuffer
): i32 {
  let emitted: i32 = 0;
  let relSymPtr: usize = symPtr + baseDelta;
  for (let i: i32 = 0; i < symCount; i++) {
    let hdr: SymbolicBlockHeader = (relSymPtr + ((i * sizeof(SymbolicBlockHeader)) as usize)) as SymbolicBlockHeader;
    let blkName: usize = reloc(hdr.blkPtr, baseDelta);
    if (!symLitEq(blkName, hdr.blkLen, "lexicon")) continue;
    let cur = relocNodePtr(hdr.firstExpr, 0);
    while (cur != null) {
      let rawStmt = relocNode(cur, baseDelta);
      if (rawStmt == null) break;
      let sn = unwrapLexerStmt(cur, baseDelta);
      if (sn != null && sn.kind == NodeKind.Call && sn.leftPtr != 0) {
        let cnm: usize = reloc(sn.namePtr, baseDelta);
        if (symLitEq(cnm, sn.nameLen, "alias")) {
          let a1: SymbolicNode = reloc(sn.leftPtr, baseDelta) as SymbolicNode;
          let a2 = relocNode(a1.next, baseDelta);
          if (a2 != null) {
            let locNode: SymbolicNode = a2;
            let langMask: i32 = -1;
            let a3 = relocNode(a2.next, baseDelta);
            if (a3 != null) {
              // 3-arg form: alias("canonical", "lang", "localized")
              locNode = a3;
              if (a2.nameLen > 0) {
                langMask = dslLangTagToMask(reloc(a2.namePtr, baseDelta), a2.nameLen);
              }
            }
            if (a1.nameLen > 0 && locNode.nameLen > 0) {
              let canonPtr: usize = reloc(a1.namePtr, baseDelta);
              let locPtr: usize = reloc(locNode.namePtr, baseDelta);
              let tk: i32 = findTermTokKind(gc, canonPtr, a1.nameLen);
              if (tk > 0) {
                if (tk < LEX_OP_BASE && langMask != -1) {
                  if (locNode.nameLen <= 251) {
                    outBlobDir.writeByte(9);
                    outBlobDir.writeByte(locNode.nameLen & 255);
                    outBlobDir.writeByte(tk & 255);
                    outBlobDir.writeByte((tk >> 8) & 255);
                    outBlobDir.writeU32(langMask);
                    outBlobDir.writeBytes(locPtr as u8*, locNode.nameLen);
                  }
                } else {
                  emitLextRec(outBlobDir, 1 if tk < LEX_OP_BASE else 2, tk, locPtr, locNode.nameLen, 0, 0);
                }
                emitted += 1;
              }
            }
          }
        }
      }
      cur = rawStmt.next;
    }
  }
  return emitted;
}

function bufUpperIdent(b: ByteBuffer, p: usize, len: i32): void {
  let bytes: u8* = p as u8*;
  for (let i: i32 = 0; i < len; i++) {
    let c: i32 = bytes[i] as i32;
    if (c >= 'a' && c <= 'z') c -= ('a' - 'A');
    b.writeByte(c);
  }
}

export function emitLanguageCstKindsMs(
  symPtr: usize,
  symCount: i32,
  outBufPtr: usize,
  outCap: i32,
  baseDelta: usize
): i32 {
  arenaInit(32);

  let rulesFirstExpr: usize = 0;
  let formatsFirstExpr: usize = 0;
  let relSymPtr: usize = symPtr + baseDelta;
  for (let i: i32 = 0; i < symCount; i++) {
    let hdr: SymbolicBlockHeader = (relSymPtr + ((i * sizeof(SymbolicBlockHeader)) as usize)) as SymbolicBlockHeader;
    let blkName: usize = reloc(hdr.blkPtr, baseDelta);
    if (symLitEq(blkName, hdr.blkLen, "rules") && rulesFirstExpr == 0) {
      rulesFirstExpr = hdr.firstExpr;
    } else if (symLitEq(blkName, hdr.blkLen, "formats") && formatsFirstExpr == 0) {
      formatsFirstExpr = hdr.firstExpr;
    }
  }
  if (rulesFirstExpr == 0) return -2;

  let resPtr: usize = buildGlrFromRulesEx(rulesFirstExpr, formatsFirstExpr, 0, 0, baseDelta);
  if (resPtr == 0) return -3;
  let res: GlrBuildResult = resPtr as GlrBuildResult;
  let gc: GlrCompiler = res.gcPtr as GlrCompiler;

  let out: ByteBuffer = new ByteBuffer(32768);
  out.writeString("// SPDX-License-Identifier: AGPL-3.0-or-later\n" as u8*);
  for (let i: i32 = 0; i < gc.symCount; i++) {
    let s: GrammarSymbol = (gc.symsPtr + ((i * sizeof(GrammarSymbol)) as usize)) as GrammarSymbol;
    if (s.isTerm == 0 && s.nameLen > 0 && ((s.namePtr as u8*)[0] as i32) != '_' && ((s.namePtr as u8*)[0] as i32) != '$') {
      out.writeString("export const CST_R_" as u8*);
      bufUpperIdent(out, s.namePtr, s.nameLen);
      out.writeString(": i32 = " as u8*);
      out.writeDecimalI32(100 + i);
      out.writeString(";\n" as u8*);
    } else if (s.isTerm != 0 && s.tokKind >= LEX_KW_BASE && s.tokKind < LEX_OP_BASE && s.nameLen > 0) {
      out.writeString("export const TOK_KW_" as u8*);
      bufUpperIdent(out, s.namePtr, s.nameLen);
      out.writeString(": i32 = " as u8*);
      out.writeDecimalI32(s.tokKind);
      out.writeString(";\n" as u8*);
    }
  }
  out.writeString("\nexport function cstIsNamedRule(kind: i32): bool {\n" as u8*);
  for (let i: i32 = 0; i < gc.symCount; i++) {
    let s: GrammarSymbol = (gc.symsPtr + ((i * sizeof(GrammarSymbol)) as usize)) as GrammarSymbol;
    if (s.isTerm == 0 && s.nameLen > 0 && ((s.namePtr as u8*)[0] as i32) != '_' && ((s.namePtr as u8*)[0] as i32) != '$') {
      out.writeString("  if (kind == CST_R_" as u8*);
      bufUpperIdent(out, s.namePtr, s.nameLen);
      out.writeString(") return true;\n" as u8*);
    }
  }
  out.writeString("  return false;\n}\n" as u8*);

  let totalLen: i32 = out.len;
  if (totalLen > outCap) return -totalLen;
  let outP: u8* = outBufPtr as u8*;
  for (let i: i32 = 0; i < totalLen; i++) {
    outP[i] = out.data[i];
  }
  return totalLen;
}

function unwrapLexerStmt(rawNode: SymbolicNode?, baseDelta: usize): SymbolicNode? {
  let sn = relocNode(rawNode, baseDelta);
  if (sn == null) return null;
  if (sn.kind == NodeKind.ExprStmt && sn.leftPtr != 0) {
    return relocNodePtr(sn.leftPtr, baseDelta);
  }
  return sn;
}

function readSymBoolOrInt(node: SymbolicNode?, baseDelta: usize): i32 {
  let n = relocNode(node, baseDelta);
  if (n == null) return 0;
  if (n.kind == NodeKind.Int) return n.intVal;
  let nm: usize = reloc(n.namePtr, baseDelta);
  if (symLitEq(nm, n.nameLen, "true")) return 1;
  if (symLitEq(nm, n.nameLen, "false")) return 0;
  return n.intVal;
}

function emitLextRec(out: ByteBuffer, recKind: i32, tokId: i32, p1: usize, l1: i32, p2: usize, l2: i32): void {
  let totLen: i32 = (l1 if l1 > 0 else 0) + (l2 if l2 > 0 else 0);
  if (totLen > 255) return;
  out.writeByte(recKind);
  out.writeByte(totLen & 255);
  out.writeByte(tokId & 255);
  out.writeByte((tokId >> 8) & 255);
  if (p1 != 0 && l1 > 0) out.writeBytes(p1 as u8*, l1);
  if (p2 != 0 && l2 > 0) out.writeBytes(p2 as u8*, l2);
}

export function emitLanguageTablesBlob(
  symPtr: usize,
  symCount: i32,
  outBufPtr: usize,
  outCap: i32,
  baseDelta: usize
): i32 {
  arenaInit(32);

  let rulesFirstExpr: usize = 0;
  let lexerFirstExpr: usize = 0;
  let formatsFirstExpr: usize = 0;
  let relSymPtr: usize = symPtr + baseDelta;
  for (let i: i32 = 0; i < symCount; i++) {
    let hdr: SymbolicBlockHeader = (relSymPtr + ((i * sizeof(SymbolicBlockHeader)) as usize)) as SymbolicBlockHeader;
    let blkName: usize = reloc(hdr.blkPtr, baseDelta);
    if (symLitEq(blkName, hdr.blkLen, "rules") && rulesFirstExpr == 0) {
      rulesFirstExpr = hdr.firstExpr;
    } else if ((symLitEq(blkName, hdr.blkLen, "lexer") || symLitEq(blkName, hdr.blkLen, "extras")) && lexerFirstExpr == 0) {
      lexerFirstExpr = hdr.firstExpr;
    } else if (symLitEq(blkName, hdr.blkLen, "formats") && formatsFirstExpr == 0) {
      formatsFirstExpr = hdr.firstExpr;
    }
  }
  if (rulesFirstExpr == 0) return -2;

  let resPtr: usize = buildGlrFromRulesEx(rulesFirstExpr, formatsFirstExpr, 0, 0, baseDelta);
  if (resPtr == 0) return -3;
  let res: GlrBuildResult = resPtr as GlrBuildResult;
  let gc: GlrCompiler = res.gcPtr as GlrCompiler;

  let out: ByteBuffer = new ByteBuffer(262144);
  let coreLen: i32 = glrSerializeTablesBlob(res.tblPtr, gc.prodCount, res.conflictTop, res.termMapPtr, out);
  if (coreLen <= 0) return -4;

  // Append LEXT keyword/operator/directive table so TBLB loaders need zero hardcoded lexer setup
  let lexCount: i32 = 0;
  for (let i: i32 = 0; i < gc.symCount; i++) {
    let s: GrammarSymbol = (gc.symsPtr + ((i * sizeof(GrammarSymbol)) as usize)) as GrammarSymbol;
    if (s.isTerm != 0 && s.tokKind >= LEX_KW_BASE && s.tokKind < 1000) {
      lexCount += 1;
    }
  }

  let dirBuf: ByteBuffer = new ByteBuffer(4096);
  let dirCount: i32 = 0;
  let lCur = relocNodePtr(lexerFirstExpr, 0);
  while (lCur != null) {
    let rawStmt = relocNode(lCur, baseDelta);
    if (rawStmt == null) break;
    let sn = unwrapLexerStmt(lCur, baseDelta);
    if (sn == null) {
      lCur = rawStmt.next;
      continue;
    }
    if (sn.kind == NodeKind.Assign && sn.leftPtr != 0 && sn.rightPtr != 0) {
      let lhs: SymbolicNode = reloc(sn.leftPtr, baseDelta) as SymbolicNode;
      let rhs: SymbolicNode = reloc(sn.rightPtr, baseDelta) as SymbolicNode;
      let lnm: usize = reloc(lhs.namePtr, baseDelta);
      let val: i32 = readSymBoolOrInt(relocNodePtr(sn.rightPtr, 0), baseDelta);
      if (symLitEq(lnm, lhs.nameLen, "caseInsensitive")) {
        emitLextRec(dirBuf, 3, val, 0, 0, 0, 0); dirCount += 1;
      } else if (symLitEq(lnm, lhs.nameLen, "defaultComments")) {
        emitLextRec(dirBuf, 4, val, 0, 0, 0, 0); dirCount += 1;
      } else if (symLitEq(lnm, lhs.nameLen, "indent")) {
        emitLextRec(dirBuf, 5, val, 0, 0, 0, 0); dirCount += 1;
      } else if (symLitEq(lnm, lhs.nameLen, "singleQuoteIdent")) {
        emitLextRec(dirBuf, 10, val, 0, 0, 0, 0); dirCount += 1;
      } else if (symLitEq(lnm, lhs.nameLen, "lineComment")) {
        if (rhs.kind == NodeKind.Str && rhs.nameLen > 0) {
          emitLextRec(dirBuf, 6, 0, reloc(rhs.namePtr, baseDelta), rhs.nameLen, 0, 0);
          dirCount += 1;
        } else if (rhs.kind == NodeKind.Call && rhs.leftPtr != 0) {
          let a1: SymbolicNode = reloc(rhs.leftPtr, baseDelta) as SymbolicNode;
          let col0: i32 = readSymBoolOrInt(a1.next, baseDelta) if a1.next != null else 1;
          if (a1.nameLen > 0) {
            emitLextRec(dirBuf, 6, col0, reloc(a1.namePtr, baseDelta), a1.nameLen, 0, 0);
            dirCount += 1;
          }
        }
      } else if (symLitEq(lnm, lhs.nameLen, "blockComment") && rhs.kind == NodeKind.Call && rhs.leftPtr != 0) {
        let a1: SymbolicNode = reloc(rhs.leftPtr, baseDelta) as SymbolicNode;
        let a2 = relocNode(a1.next, baseDelta);
        if (a2 != null) {
          if (a1.nameLen > 0 && a2.nameLen > 0) {
            emitLextRec(dirBuf, 7, a1.nameLen, reloc(a1.namePtr, baseDelta), a1.nameLen, reloc(a2.namePtr, baseDelta), a2.nameLen);
            dirCount += 1;
          }
        }
      } else if ((symLitEq(lnm, lhs.nameLen, "regex") || symLitEq(lnm, lhs.nameLen, "regexToken")) && rhs.kind == NodeKind.Call && rhs.leftPtr != 0) {
        let a1: SymbolicNode = reloc(rhs.leftPtr, baseDelta) as SymbolicNode;
        let tid: i32 = readSymBoolOrInt(a1.next, baseDelta) if a1.next != null else 600;
        if (a1.nameLen > 0) {
          emitLextRec(dirBuf, 8, tid, reloc(a1.namePtr, baseDelta), a1.nameLen, 0, 0);
          dirCount += 1;
        }
      }
    } else if (sn.kind == NodeKind.Call) {
      let cnm: usize = reloc(sn.namePtr, baseDelta);
      if (symLitEq(cnm, sn.nameLen, "lineComment") && sn.leftPtr != 0) {
        let a1: SymbolicNode = reloc(sn.leftPtr, baseDelta) as SymbolicNode;
        let col0: i32 = readSymBoolOrInt(a1.next, baseDelta) if a1.next != null else 0;
        if (a1.nameLen > 0) {
          emitLextRec(dirBuf, 6, col0, reloc(a1.namePtr, baseDelta), a1.nameLen, 0, 0);
          dirCount += 1;
        }
      } else if (symLitEq(cnm, sn.nameLen, "blockComment") && sn.leftPtr != 0) {
        let a1: SymbolicNode = reloc(sn.leftPtr, baseDelta) as SymbolicNode;
        let a2 = relocNode(a1.next, baseDelta);
        if (a2 != null) {
          if (a1.nameLen > 0 && a2.nameLen > 0) {
            emitLextRec(
              dirBuf,
              7,
              a1.nameLen,
              reloc(a1.namePtr, baseDelta),
              a1.nameLen,
              reloc(a2.namePtr, baseDelta),
              a2.nameLen
            );
            dirCount += 1;
          }
        }
      } else if (symLitEq(cnm, sn.nameLen, "regexToken") && sn.leftPtr != 0) {
        let a1: SymbolicNode = reloc(sn.leftPtr, baseDelta) as SymbolicNode;
        let tid: i32 = readSymBoolOrInt(a1.next, baseDelta) if a1.next != null else 600;
        if (a1.nameLen > 0) {
          emitLextRec(dirBuf, 8, tid, reloc(a1.namePtr, baseDelta), a1.nameLen, 0, 0);
          dirCount += 1;
        }
      } else if (symLitEq(cnm, sn.nameLen, "caseInsensitive") && sn.leftPtr != 0) {
        emitLextRec(dirBuf, 3, readSymBoolOrInt(relocNodePtr(sn.leftPtr, 0), baseDelta), 0, 0, 0, 0);
        dirCount += 1;
      } else if (symLitEq(cnm, sn.nameLen, "defaultComments") && sn.leftPtr != 0) {
        emitLextRec(dirBuf, 4, readSymBoolOrInt(relocNodePtr(sn.leftPtr, 0), baseDelta), 0, 0, 0, 0);
        dirCount += 1;
      } else if (symLitEq(cnm, sn.nameLen, "indent") && sn.leftPtr != 0) {
        emitLextRec(dirBuf, 5, readSymBoolOrInt(relocNodePtr(sn.leftPtr, 0), baseDelta), 0, 0, 0, 0);
        dirCount += 1;
      } else if (symLitEq(cnm, sn.nameLen, "singleQuoteIdent") && sn.leftPtr != 0) {
        emitLextRec(dirBuf, 10, readSymBoolOrInt(relocNodePtr(sn.leftPtr, 0), baseDelta), 0, 0, 0, 0);
        dirCount += 1;
      }
    }
    lCur = rawStmt.next;
  }
  dirCount += emitLexiconAliases(gc, symPtr, symCount, baseDelta, dirBuf);

  out.writeU32(0x5458454C); // "LEXT"
  out.writeU32(lexCount + dirCount);
  for (let i: i32 = 0; i < gc.symCount; i++) {
    let s: GrammarSymbol = (gc.symsPtr + ((i * sizeof(GrammarSymbol)) as usize)) as GrammarSymbol;
    if (s.isTerm != 0 && s.tokKind >= LEX_KW_BASE && s.tokKind < 1000) {
      let recKind: i32 = 2;
      if (s.tokKind < LEX_OP_BASE) {
        recKind = 11 if s.isContextual != 0 else 1;
      }
      out.writeByte(recKind);
      out.writeByte(s.nameLen & 255);
      out.writeByte(s.tokKind & 255);
      out.writeByte((s.tokKind >> 8) & 255);
      out.writeBytes(s.namePtr as u8*, s.nameLen);
    }
  }
  if (dirCount > 0) {
    out.writeBytes(dirBuf.data, dirBuf.len);
  }

  // Append optional PREC precedence table for runtime GLR disambiguation & pass-through collapsing.
  let precCount: i32 = 0;
  let precRuleIds: i32* = alloc(MAX_SYMS * 4) as i32*;
  let precVals: i32* = alloc(MAX_SYMS * 4) as i32*;
  let precAssocs: i32* = alloc(MAX_SYMS * 4) as i32*;
  for (let p: i32 = 0; p < gc.prodCount; p++) {
    let pr: GrammarProduction = (gc.prodsPtr + ((p * sizeof(GrammarProduction)) as usize)) as GrammarProduction;
    if (pr.prec <= 0 || (pr.cstKind & RK_ANON_BIT) != 0) continue;
    let rkind: i32 = pr.cstKind & 0xffff;
    let foundIdx: i32 = -1;
    for (let k: i32 = 0; k < precCount; k++) {
      if (precRuleIds[k] == rkind) { foundIdx = k; break; }
    }
    let assocVal: i32 = 2 if pr.assoc == 1 else (0 if pr.assoc == 2 else 1);
    if (foundIdx < 0 && precCount < MAX_SYMS) {
      precRuleIds[precCount] = rkind;
      precVals[precCount] = pr.prec;
      precAssocs[precCount] = assocVal;
      precCount += 1;
    } else if (foundIdx >= 0 && pr.prec > precVals[foundIdx]) {
      precVals[foundIdx] = pr.prec;
      precAssocs[foundIdx] = assocVal;
    }
  }
  if (precCount > 0) {
    out.writeU32(0x43455250); // "PREC"
    out.writeU32(precCount);
    for (let k: i32 = 0; k < precCount; k++) {
      out.writeU32(precRuleIds[k]);
      out.writeU32(precVals[k]);
      out.writeU32(precAssocs[k]);
      out.writeU32(0); // isFragile
    }
  }

  let totalLen: i32 = out.len;
  if (totalLen > outCap) return -2;

  let outP: u8* = outBufPtr as u8*;
  for (let j: i32 = 0; j < totalLen; j++) {
    outP[j] = out.data[j];
  }
  return totalLen;
}
