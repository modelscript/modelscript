// SPDX-License-Identifier: AGPL-3.0-or-later
// Binary TBLB table and `cst-kinds.ms` emitter from compiled LALR(1)/GLR parse tables.
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { NodeKind } from "../ir/ast";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import {
  LEX_EOF,
  LEX_FLOAT,
  LEX_IDENT,
  LEX_INT,
  LEX_KW_BASE,
  LEX_OP_BASE,
  LEX_PUNCT_BASE,
  LEX_STR,
  LEX_TEMPLATE,
  dslLangTagToMask,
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
import {
  DfaTable,
  compileRegexToDfa,
  encodeLextDfa,
} from "../parse/regex";
import {
  TOK_TMPL_NO_SUB,
  TOK_TMPL_HEAD,
  TOK_TMPL_MID,
  TOK_TMPL_TAIL,
} from "../parse/tokens";
import {
  glrSerializeCoreComb,
  glrWriteTblbV2Container,
  TBLB_TAG_CORE,
  TBLB_TAG_FLDS,
  TBLB_TAG_LEXT,
  TBLB_TAG_LSPT,
  TBLB_TAG_PREC,
  TBLB_TAG_RECV,
  TBLB_TAG_SEMT,
  TBLB_TAG_SYMN,
  TblbCombStats,
} from "../parse/table-codec";

const MAX_SYMS: i32 = 2048;
const MAX_PRODS: i32 = 4096;
const MAX_RHS: i32 = 32;
const MAX_STATES: i32 = 8192;
const MAX_ITEMS: i32 = 1024;
const MAX_FIELDS: i32 = 256;
const RK_ANON_BIT: i32 = 0x40000000;

import {
  buildGlrFromRulesEx,
  buildGlrFromRulesWithConflicts,
  GlrBuildResult,
  GlrCompiler,
  GrammarProduction,
  GrammarSymbol,
} from "./lr-build";

export struct TblbEmitStats {
  numStates: i32;
  numTerms: i32;
  numNonTerms: i32;
  numProds: i32;
  conflictLen: i32;
  fieldCount: i32;
  fieldMapCount: i32;
  symCount: i32;
  shiftReduceCount: i32;
  reduceReduceCount: i32;
  declaredConflictCount: i32;
  undeclaredConflictCount: i32;
  hasConflictBudget: i32;
  conflictBudgetExceeded: i32;
  actNzRaw: i32;
  actKept: i32;
  actCombLen: i32;
  actMaskRowCount: i32;
  actDedupRows: i32;
  gotoNzRaw: i32;
  gotoKept: i32;
  gotoCombLen: i32;
  gotoDedupRows: i32;
  denseTableBytes: i32;
  combCoreBytes: i32;
  symnBytes: i32;
  recvBytes: i32;
  semtBytes: i32;
  lsptBytes: i32;
  totalBlobBytes: i32;
  conflictReportPtr: usize;
}

function findNonTermCstKind(gc: GlrCompiler, ptr: usize, len: i32): i32 {
  for (let i: i32 = 0; i < gc.symCount; i++) {
    let s: GrammarSymbol = (gc.symsPtr + ((i * sizeof(GrammarSymbol)) as usize)) as GrammarSymbol;
    if (s.isTerm == 0 && symStrEq(s.namePtr, s.nameLen, ptr, len)) {
      return 100 + i;
    }
  }
  return -1;
}

function findFieldIdByName(gc: GlrCompiler, ptr: usize, len: i32): i32 {
  for (let i: i32 = 0; i < gc.fieldCount; i++) {
    let fPtr = (gc.fieldPtrs as usize*)[i * 2];
    let fLen = gc.fieldLens[i];
    if (symStrEq(fPtr, fLen, ptr, len)) return i + 1;
  }
  return 0;
}

function mapSemKindName(ptr: usize, len: i32): i32 {
  if (symLitEq(ptr, len, "namespace")) return 0;
  if (symLitEq(ptr, len, "type")) return 1;
  if (symLitEq(ptr, len, "class")) return 2;
  if (symLitEq(ptr, len, "enum")) return 3;
  if (symLitEq(ptr, len, "struct")) return 4;
  if (symLitEq(ptr, len, "interface")) return 5;
  if (symLitEq(ptr, len, "function")) return 6;
  if (symLitEq(ptr, len, "method")) return 7;
  if (symLitEq(ptr, len, "parameter")) return 8;
  if (symLitEq(ptr, len, "variable")) return 9;
  if (symLitEq(ptr, len, "property")) return 10;
  if (symLitEq(ptr, len, "enumMember")) return 11;
  if (symLitEq(ptr, len, "keyword")) return 12;
  if (symLitEq(ptr, len, "string")) return 13;
  if (symLitEq(ptr, len, "number")) return 14;
  if (symLitEq(ptr, len, "comment")) return 15;
  if (symLitEq(ptr, len, "operator")) return 16;
  return -1;
}

function isSingleCharOpPunct(tokKind: i32): bool {
  if (tokKind < LEX_PUNCT_BASE) return false;
  let c = tokKind - LEX_PUNCT_BASE;
  return c == '+' || c == '-' || c == '*' || c == '/' || c == '%' ||
    c == '=' || c == '!' || c == '<' || c == '>' || c == '&' ||
    c == '|' || c == '^' || c == '~' || c == '?';
}

function recordSemtEntry(
  tokIds: i32*,
  kinds: i32*,
  flags: i32*,
  countPtr: i32*,
  cap: i32,
  tokId: i32,
  semKind: i32,
  flag: i32
): void {
  if (tokId <= 0 || tokId > 65535 || semKind < 0) return;
  let cnt = countPtr[0];
  for (let i: i32 = 0; i < cnt; i++) {
    let tid = (((tokIds as usize) + (i as usize) * 4) as i32*)[0];
    if (tid == tokId) {
      let fp = ((flags as usize) + (i as usize) * 4) as i32*;
      let kp = ((kinds as usize) + (i as usize) * 4) as i32*;
      if ((flag & 1) != 0 || (fp[0] & 1) == 0) {
        kp[0] = semKind;
      }
      fp[0] = fp[0] | flag;
      return;
    }
  }
  if (cnt >= cap) return;
  (((tokIds as usize) + (cnt as usize) * 4) as i32*)[0] = tokId;
  (((kinds as usize) + (cnt as usize) * 4) as i32*)[0] = semKind;
  (((flags as usize) + (cnt as usize) * 4) as i32*)[0] = flag;
  countPtr[0] = cnt + 1;
}

function collectSemtFromSymNode(
  gc: GlrCompiler,
  rawNode: SymbolicNode?,
  baseDelta: usize,
  activeSemKind: i32,
  tokIds: i32*,
  kinds: i32*,
  flags: i32*,
  countPtr: i32*,
  cap: i32
): void {
  let n = relocNode(rawNode, baseDelta);
  if (n == null) return;
  if (n.kind == NodeKind.Str && activeSemKind >= 0 && n.nameLen > 0) {
    let tk = findTermTokKind(gc, reloc(n.namePtr, baseDelta), n.nameLen);
    if (tk > 0) recordSemtEntry(tokIds, kinds, flags, countPtr, cap, tk, activeSemKind, 1);
    return;
  }
  if (n.kind == NodeKind.Call && n.leftPtr != 0) {
    let cnm = reloc(n.namePtr, baseDelta);
    if (symLitEq(cnm, n.nameLen, "semanticToken")) {
      let a1 = relocNodePtr(n.leftPtr, baseDelta);
      if (a1 != null && a1.next != null) {
        let sk = mapSemKindName(reloc(a1.namePtr, baseDelta), a1.nameLen);
        collectSemtFromSymNode(gc, a1.next, baseDelta, sk if sk >= 0 else activeSemKind, tokIds, kinds, flags, countPtr, cap);
      }
      return;
    }
    let arg = relocNodePtr(n.leftPtr, 0);
    while (arg != null) {
      let argR = relocNode(arg, baseDelta);
      if (argR == null) break;
      collectSemtFromSymNode(gc, arg, baseDelta, activeSemKind, tokIds, kinds, flags, countPtr, cap);
      arg = argR.next;
    }
    return;
  }
  if (n.kind == NodeKind.Assign && n.rightPtr != 0) {
    collectSemtFromSymNode(gc, relocNodePtr(n.rightPtr, 0), baseDelta, activeSemKind, tokIds, kinds, flags, countPtr, cap);
    return;
  }
}

function buildSemtSection(
  gc: GlrCompiler,
  rulesFirstExpr: usize,
  baseDelta: usize,
  out: ByteBuffer
): void {
  let cap: i32 = 512;
  let tokIds = alloc((cap as usize) * 4) as i32*;
  let kinds = alloc((cap as usize) * 4) as i32*;
  let flags = alloc((cap as usize) * 4) as i32*;
  let cntBox = alloc(4) as i32*;
  cntBox[0] = 0;

  // 1. Explicit semanticToken("kind", ...) annotations from rules block
  let cur = relocNodePtr(rulesFirstExpr, 0);
  while (cur != null) {
    let stmt = relocNode(cur, baseDelta);
    if (stmt == null) break;
    collectSemtFromSymNode(gc, cur, baseDelta, -1, tokIds, kinds, flags, cntBox, cap);
    cur = stmt.next;
  }

  // 2. Grammar terminal defaults (literals, operators, keywords, contextual flags)
  for (let i: i32 = 0; i < gc.symCount; i++) {
    let s: GrammarSymbol = (gc.symsPtr + ((i * sizeof(GrammarSymbol)) as usize)) as GrammarSymbol;
    if (s.isTerm == 0 || s.tokKind <= 0) continue;
    let tk = s.tokKind;
    if (tk == LEX_STR || tk == LEX_TEMPLATE || tk == TOK_TMPL_NO_SUB || tk == TOK_TMPL_HEAD || tk == TOK_TMPL_MID || tk == TOK_TMPL_TAIL) {
      recordSemtEntry(tokIds, kinds, flags, cntBox, cap, tk, 13, 2); // ST_STRING
    } else if (tk == LEX_INT || tk == LEX_FLOAT) {
      recordSemtEntry(tokIds, kinds, flags, cntBox, cap, tk, 14, 2); // ST_NUMBER
    } else if (tk >= LEX_OP_BASE && tk < LEX_PUNCT_BASE) {
      recordSemtEntry(tokIds, kinds, flags, cntBox, cap, tk, 16, 2); // ST_OPERATOR
    } else if (isSingleCharOpPunct(tk)) {
      recordSemtEntry(tokIds, kinds, flags, cntBox, cap, tk, 16, 2); // ST_OPERATOR
    } else if (tk >= LEX_KW_BASE && tk < LEX_OP_BASE) {
      let f = 6 if s.isContextual != 0 else 2; // bit 2 = contextual
      recordSemtEntry(tokIds, kinds, flags, cntBox, cap, tk, 12, f); // ST_KEYWORD
    }
  }

  let cnt = cntBox[0];
  out.writeU32(cnt);
  for (let i: i32 = 0; i < cnt; i++) {
    let tid = (((tokIds as usize) + (i as usize) * 4) as i32*)[0];
    let sk = (((kinds as usize) + (i as usize) * 4) as i32*)[0];
    let fl = (((flags as usize) + (i as usize) * 4) as i32*)[0];
    out.writeByte(tid & 255);
    out.writeByte((tid >> 8) & 255);
    out.writeByte(sk & 255);
    out.writeByte(fl & 255);
  }
}

function buildRecvSection(
  gc: GlrCompiler,
  recoveryFirstExpr: usize,
  baseDelta: usize,
  out: ByteBuffer
): void {
  let costIdentInsert: i32 = 95;
  let costBaseInsert: i32 = 110;
  let costOpenerInsert: i32 = 260;
  let costBaseDelete: i32 = 110;
  let costSubstituteBase: i32 = 180;
  let penaltyNewlineCross: i32 = 40;
  let eofMaxCompletions: i32 = 4;

  let maxPairs: i32 = 32;
  let pairOpen = alloc((maxPairs as usize) * 4) as i32*;
  let pairClose = alloc((maxPairs as usize) * 4) as i32*;
  let pairCost = alloc((maxPairs as usize) * 4) as i32*;
  let pairPen = alloc((maxPairs as usize) * 4) as i32*;
  let pairCount: i32 = 0;

  let maxSyncs: i32 = 64;
  let syncTok = alloc((maxSyncs as usize) * 4) as i32*;
  let syncCost = alloc((maxSyncs as usize) * 4) as i32*;
  let syncEofPrio = alloc((maxSyncs as usize) * 4) as i32*;
  let syncFlags = alloc((maxSyncs as usize) * 4) as i32*;
  let syncCount: i32 = 0;

  if (recoveryFirstExpr != 0) {
    let cur = relocNodePtr(recoveryFirstExpr, 0);
    while (cur != null) {
      let rawStmt = relocNode(cur, baseDelta);
      if (rawStmt == null) break;
      let sn = unwrapLexerStmt(cur, baseDelta);
      if (sn != null && sn.kind == NodeKind.Assign && sn.leftPtr != 0 && sn.rightPtr != 0) {
        let lhs = reloc(sn.leftPtr, baseDelta) as SymbolicNode;
        let lnm = reloc(lhs.namePtr, baseDelta);
        let val = readSymBoolOrInt(relocNodePtr(sn.rightPtr, 0), baseDelta);
        if (symLitEq(lnm, lhs.nameLen, "costIdentInsert")) costIdentInsert = val;
        else if (symLitEq(lnm, lhs.nameLen, "costBaseInsert")) costBaseInsert = val;
        else if (symLitEq(lnm, lhs.nameLen, "costOpenerInsert")) costOpenerInsert = val;
        else if (symLitEq(lnm, lhs.nameLen, "costBaseDelete")) costBaseDelete = val;
        else if (symLitEq(lnm, lhs.nameLen, "costSubstituteBase")) costSubstituteBase = val;
        else if (symLitEq(lnm, lhs.nameLen, "penaltyNewlineCross")) penaltyNewlineCross = val;
        else if (symLitEq(lnm, lhs.nameLen, "eofMaxCompletions")) eofMaxCompletions = val;
      } else if (sn != null && sn.kind == NodeKind.Call && sn.leftPtr != 0) {
        let cnm = reloc(sn.namePtr, baseDelta);
        if (symLitEq(cnm, sn.nameLen, "pair") && pairCount < maxPairs) {
          let a1 = relocNodePtr(sn.leftPtr, baseDelta);
          let a2 = relocNode(a1.next, baseDelta) if a1 != null else null;
          if (a1 != null && a2 != null) {
            let tkOpen = findTermTokKind(gc, reloc(a1.namePtr, baseDelta), a1.nameLen);
            let tkClose = findTermTokKind(gc, reloc(a2.namePtr, baseDelta), a2.nameLen);
            let a3 = relocNode(a2.next, baseDelta);
            let a4 = relocNode(a3.next, baseDelta) if a3 != null else null;
            let cCost = readSymBoolOrInt(a3, baseDelta) if a3 != null else 80;
            let dPen = readSymBoolOrInt(a4, baseDelta) if a4 != null else 80;
            if (tkOpen > 0 && tkClose > 0) {
              (((pairOpen as usize) + (pairCount as usize) * 4) as i32*)[0] = tkOpen;
              (((pairClose as usize) + (pairCount as usize) * 4) as i32*)[0] = tkClose;
              (((pairCost as usize) + (pairCount as usize) * 4) as i32*)[0] = cCost;
              (((pairPen as usize) + (pairCount as usize) * 4) as i32*)[0] = dPen;
              pairCount += 1;
            }
          }
        } else if (symLitEq(cnm, sn.nameLen, "sync") && syncCount < maxSyncs) {
          let a1 = relocNodePtr(sn.leftPtr, baseDelta);
          if (a1 != null) {
            let tk = findTermTokKind(gc, reloc(a1.namePtr, baseDelta), a1.nameLen);
            let a2 = relocNode(a1.next, baseDelta);
            let a3 = relocNode(a2.next, baseDelta) if a2 != null else null;
            let a4 = relocNode(a3.next, baseDelta) if a3 != null else null;
            let sCost = readSymBoolOrInt(a2, baseDelta) if a2 != null else 110;
            let ePrio = readSymBoolOrInt(a3, baseDelta) if a3 != null else 50;
            let sFlag = readSymBoolOrInt(a4, baseDelta) if a4 != null else 1;
            if (tk > 0) {
              (((syncTok as usize) + (syncCount as usize) * 4) as i32*)[0] = tk;
              (((syncCost as usize) + (syncCount as usize) * 4) as i32*)[0] = sCost;
              (((syncEofPrio as usize) + (syncCount as usize) * 4) as i32*)[0] = ePrio;
              (((syncFlags as usize) + (syncCount as usize) * 4) as i32*)[0] = sFlag;
              syncCount += 1;
            }
          }
        }
      }
      cur = rawStmt.next;
    }
  }

  // Fallback inference from grammar terminals if no explicit `recovery { ... }` entries exist.
  if (pairCount == 0) {
    let lb = findTermTokKind(gc, "{" as usize, 1);
    let rb = findTermTokKind(gc, "}" as usize, 1);
    if (lb > 0 && rb > 0 && pairCount < maxPairs) {
      (((pairOpen as usize) + (pairCount as usize) * 4) as i32*)[0] = lb;
      (((pairClose as usize) + (pairCount as usize) * 4) as i32*)[0] = rb;
      (((pairCost as usize) + (pairCount as usize) * 4) as i32*)[0] = 80;
      (((pairPen as usize) + (pairCount as usize) * 4) as i32*)[0] = 80;
      pairCount += 1;
    }
    let lp = findTermTokKind(gc, "(" as usize, 1);
    let rp = findTermTokKind(gc, ")" as usize, 1);
    if (lp > 0 && rp > 0 && pairCount < maxPairs) {
      (((pairOpen as usize) + (pairCount as usize) * 4) as i32*)[0] = lp;
      (((pairClose as usize) + (pairCount as usize) * 4) as i32*)[0] = rp;
      (((pairCost as usize) + (pairCount as usize) * 4) as i32*)[0] = 80;
      (((pairPen as usize) + (pairCount as usize) * 4) as i32*)[0] = 80;
      pairCount += 1;
    }
    let lk = findTermTokKind(gc, "[" as usize, 1);
    let rk = findTermTokKind(gc, "]" as usize, 1);
    if (lk > 0 && rk > 0 && pairCount < maxPairs) {
      (((pairOpen as usize) + (pairCount as usize) * 4) as i32*)[0] = lk;
      (((pairClose as usize) + (pairCount as usize) * 4) as i32*)[0] = rk;
      (((pairCost as usize) + (pairCount as usize) * 4) as i32*)[0] = 80;
      (((pairPen as usize) + (pairCount as usize) * 4) as i32*)[0] = 80;
      pairCount += 1;
    }
  }
  if (syncCount == 0) {
    let rb = findTermTokKind(gc, "}" as usize, 1);
    let rp = findTermTokKind(gc, ")" as usize, 1);
    let sm = findTermTokKind(gc, ";" as usize, 1);
    let rk = findTermTokKind(gc, "]" as usize, 1);
    if (rb > 0) {
      syncTok[syncCount] = rb; syncCost[syncCount] = 80; syncEofPrio[syncCount] = 10; syncFlags[syncCount] = 3; syncCount += 1;
    }
    if (rp > 0) {
      syncTok[syncCount] = rp; syncCost[syncCount] = 80; syncEofPrio[syncCount] = 20; syncFlags[syncCount] = 2; syncCount += 1;
    }
    if (sm > 0) {
      syncTok[syncCount] = sm; syncCost[syncCount] = 140; syncEofPrio[syncCount] = 30; syncFlags[syncCount] = 3; syncCount += 1;
    }
    if (rk > 0) {
      syncTok[syncCount] = rk; syncCost[syncCount] = 80; syncEofPrio[syncCount] = 40; syncFlags[syncCount] = 2; syncCount += 1;
    }
  }

  out.writeU32(1); // RECV version
  out.writeU32(costIdentInsert);
  out.writeU32(costBaseInsert);
  out.writeU32(costOpenerInsert);
  out.writeU32(costBaseDelete);
  out.writeU32(costSubstituteBase);
  out.writeU32(penaltyNewlineCross);
  out.writeU32(eofMaxCompletions);
  out.writeU32(pairCount);
  for (let i: i32 = 0; i < pairCount; i++) {
    let o = (((pairOpen as usize) + (i as usize) * 4) as i32*)[0];
    let c = (((pairClose as usize) + (i as usize) * 4) as i32*)[0];
    let ic = (((pairCost as usize) + (i as usize) * 4) as i32*)[0];
    let dp = (((pairPen as usize) + (i as usize) * 4) as i32*)[0];
    out.writeByte(o & 255); out.writeByte((o >> 8) & 255);
    out.writeByte(c & 255); out.writeByte((c >> 8) & 255);
    out.writeByte(ic & 255); out.writeByte((ic >> 8) & 255);
    out.writeByte(dp & 255); out.writeByte((dp >> 8) & 255);
  }
  out.writeU32(syncCount);
  for (let i: i32 = 0; i < syncCount; i++) {
    let t = (((syncTok as usize) + (i as usize) * 4) as i32*)[0];
    let ic = (((syncCost as usize) + (i as usize) * 4) as i32*)[0];
    let ep = (((syncEofPrio as usize) + (i as usize) * 4) as i32*)[0];
    let fl = (((syncFlags as usize) + (i as usize) * 4) as i32*)[0];
    out.writeByte(t & 255); out.writeByte((t >> 8) & 255);
    out.writeByte(ic & 255); out.writeByte((ic >> 8) & 255);
    out.writeByte(ep & 255); out.writeByte((ep >> 8) & 255);
    out.writeByte(fl & 255); out.writeByte((fl >> 8) & 255);
  }
}

function buildLsptSection(
  gc: GlrCompiler,
  lspFirstExpr: usize,
  baseDelta: usize,
  out: ByteBuffer
): void {
  let maxFolds: i32 = 128;
  let foldKinds = alloc((maxFolds as usize) * 4) as i32*;
  let foldFlags = alloc((maxFolds as usize) * 4) as i32*;
  let foldCount: i32 = 0;

  let maxSyms: i32 = 64;
  let symCstKinds = alloc((maxSyms as usize) * 4) as i32*;
  let symLspKinds = alloc((maxSyms as usize) * 4) as i32*;
  let symNameFids = alloc((maxSyms as usize) * 4) as i32*;
  let symRuleCount: i32 = 0;

  let maxTypes: i32 = 64;
  let typePtrs = alloc((maxTypes as usize) * (sizeof(usize) as usize)) as usize*;
  let typeLens = alloc((maxTypes as usize) * 4) as i32*;
  let typeCount: i32 = 0;

  if (lspFirstExpr != 0) {
    let cur = relocNodePtr(lspFirstExpr, 0);
    while (cur != null) {
      let rawStmt = relocNode(cur, baseDelta);
      if (rawStmt == null) break;
      let sn = unwrapLexerStmt(cur, baseDelta);
      if (sn != null && sn.kind == NodeKind.Call && sn.leftPtr != 0) {
        let cnm = reloc(sn.namePtr, baseDelta);
        if (symLitEq(cnm, sn.nameLen, "fold") && foldCount < maxFolds) {
          let a1 = relocNodePtr(sn.leftPtr, baseDelta);
          if (a1 != null && a1.nameLen > 0) {
            let ck = findNonTermCstKind(gc, reloc(a1.namePtr, baseDelta), a1.nameLen);
            if (ck > 0) {
              let dup = false;
              for (let k: i32 = 0; k < foldCount; k++) {
                if ((((foldKinds as usize) + (k as usize) * 4) as i32*)[0] == ck) { dup = true; break; }
              }
              if (!dup) {
                (((foldKinds as usize) + (foldCount as usize) * 4) as i32*)[0] = ck;
                (((foldFlags as usize) + (foldCount as usize) * 4) as i32*)[0] = 1;
                foldCount += 1;
              }
            }
          }
        } else if (symLitEq(cnm, sn.nameLen, "symbol") && symRuleCount < maxSyms) {
          let a1 = relocNodePtr(sn.leftPtr, baseDelta);
          let a2 = relocNode(a1.next, baseDelta) if a1 != null else null;
          let a3 = relocNode(a2.next, baseDelta) if a2 != null else null;
          if (a1 != null && a2 != null && a1.nameLen > 0) {
            let ck = findNonTermCstKind(gc, reloc(a1.namePtr, baseDelta), a1.nameLen);
            let lsk = readSymBoolOrInt(a2, baseDelta);
            let fid = findFieldIdByName(gc, reloc(a3.namePtr, baseDelta), a3.nameLen) if (a3 != null && a3.nameLen > 0) else 0;
            if (ck > 0 && lsk > 0) {
              (((symCstKinds as usize) + (symRuleCount as usize) * 4) as i32*)[0] = ck;
              (((symLspKinds as usize) + (symRuleCount as usize) * 4) as i32*)[0] = lsk;
              (((symNameFids as usize) + (symRuleCount as usize) * 4) as i32*)[0] = fid;
              symRuleCount += 1;
            }
          }
        } else if ((symLitEq(cnm, sn.nameLen, "primitiveType") || symLitEq(cnm, sn.nameLen, "type")) && typeCount < maxTypes) {
          let a1 = relocNodePtr(sn.leftPtr, baseDelta);
          if (a1 != null && a1.nameLen > 0) {
            (((typePtrs as usize) + (typeCount as usize) * (sizeof(usize) as usize)) as usize*)[0] = reloc(a1.namePtr, baseDelta);
            (((typeLens as usize) + (typeCount as usize) * 4) as i32*)[0] = a1.nameLen;
            typeCount += 1;
          }
        }
      }
      cur = rawStmt.next;
    }
  }

  // Fallback fold inference: any named rule with `{` and `}` in its RHS production
  if (foldCount == 0) {
    let lb = findTermTokKind(gc, "{" as usize, 1);
    let rb = findTermTokKind(gc, "}" as usize, 1);
    if (lb > 0 && rb > 0) {
      for (let p: i32 = 0; p < gc.prodCount && foldCount < maxFolds; p++) {
        let pr: GrammarProduction = (gc.prodsPtr + ((p * sizeof(GrammarProduction)) as usize)) as GrammarProduction;
        if ((pr.cstKind & RK_ANON_BIT) != 0) continue;
        let hasL = false;
        let hasR = false;
        for (let k: i32 = 0; k < pr.rhsLen; k++) {
          let rsym = (((pr.rhs as usize) + (k as usize) * 4) as i32*)[0];
          if (rsym >= 0 && rsym < gc.symCount) {
            let s: GrammarSymbol = (gc.symsPtr + ((rsym * sizeof(GrammarSymbol)) as usize)) as GrammarSymbol;
            if (s.isTerm != 0 && s.tokKind == lb) hasL = true;
            if (s.isTerm != 0 && s.tokKind == rb) hasR = true;
          }
        }
        if (hasL && hasR) {
          let ck = pr.cstKind & 0xffff;
          let dup = false;
          for (let j: i32 = 0; j < foldCount; j++) {
            if ((((foldKinds as usize) + (j as usize) * 4) as i32*)[0] == ck) { dup = true; break; }
          }
          if (!dup) {
            (((foldKinds as usize) + (foldCount as usize) * 4) as i32*)[0] = ck;
            (((foldFlags as usize) + (foldCount as usize) * 4) as i32*)[0] = 1;
            foldCount += 1;
          }
        }
      }
    }
  }

  // Count completion keywords from grammar + primitive types from lsp { type(...) }
  let compKwCount: i32 = typeCount;
  for (let i: i32 = 0; i < gc.symCount; i++) {
    let s: GrammarSymbol = (gc.symsPtr + ((i * sizeof(GrammarSymbol)) as usize)) as GrammarSymbol;
    if (s.isTerm != 0 && s.tokKind >= LEX_KW_BASE && s.tokKind < LEX_OP_BASE && s.nameLen > 0 && s.nameLen <= 255) {
      compKwCount += 1;
    }
  }

  out.writeU32(1); // LSPT version
  out.writeU32(foldCount);
  for (let i: i32 = 0; i < foldCount; i++) {
    let ck = (((foldKinds as usize) + (i as usize) * 4) as i32*)[0];
    let fl = (((foldFlags as usize) + (i as usize) * 4) as i32*)[0];
    out.writeByte(ck & 255); out.writeByte((ck >> 8) & 255);
    out.writeByte(fl & 255); out.writeByte((fl >> 8) & 255);
  }
  out.writeU32(symRuleCount);
  for (let i: i32 = 0; i < symRuleCount; i++) {
    let ck = (((symCstKinds as usize) + (i as usize) * 4) as i32*)[0];
    let lsk = (((symLspKinds as usize) + (i as usize) * 4) as i32*)[0];
    let fid = (((symNameFids as usize) + (i as usize) * 4) as i32*)[0];
    out.writeByte(ck & 255); out.writeByte((ck >> 8) & 255);
    out.writeByte(lsk & 255); out.writeByte((lsk >> 8) & 255);
    out.writeByte(fid & 255); out.writeByte((fid >> 8) & 255);
    out.writeByte(0); out.writeByte(0);
  }
  out.writeU32(compKwCount);
  for (let i: i32 = 0; i < gc.symCount; i++) {
    let s: GrammarSymbol = (gc.symsPtr + ((i * sizeof(GrammarSymbol)) as usize)) as GrammarSymbol;
    if (s.isTerm != 0 && s.tokKind >= LEX_KW_BASE && s.tokKind < LEX_OP_BASE && s.nameLen > 0 && s.nameLen <= 255) {
      let tk = s.tokKind;
      out.writeByte(tk & 255); out.writeByte((tk >> 8) & 255);
      out.writeByte(14); // COMP_KEYWORD
      out.writeByte(s.nameLen & 255);
      out.writeBytes(s.namePtr as u8*, s.nameLen);
    }
  }
  for (let i: i32 = 0; i < typeCount; i++) {
    let tp = (((typePtrs as usize) + (i as usize) * (sizeof(usize) as usize)) as usize*)[0];
    let tl = (((typeLens as usize) + (i as usize) * 4) as i32*)[0];
    if (tl > 255) tl = 255;
    out.writeByte(0); out.writeByte(0);
    out.writeByte(25); // COMP_TYPE_PARAM
    out.writeByte(tl & 255);
    out.writeBytes(tp as u8*, tl);
  }
}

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
                    emitted += 1;
                  }
                } else {
                  emitted += emitLextRec(outBlobDir, 1 if tk < LEX_OP_BASE else 2, tk, locPtr, locNode.nameLen, 0, 0);
                }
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

function bufOpConstName(b: ByteBuffer, p: usize, len: i32): void {
  let bytes: u8* = p as u8*;
  for (let i: i32 = 0; i < len; i++) {
    let c: i32 = bytes[i] as i32;
    if (c == '.') b.writeString("DOT" as u8*);
    else if (c == '*') b.writeString("STAR" as u8*);
    else if (c == ':') b.writeString("COLON" as u8*);
    else if (c == '=') b.writeString("EQ" as u8*);
    else if (c == '>') b.writeString("GT" as u8*);
    else if (c == '<') b.writeString("LT" as u8*);
    else if (c == '+') b.writeString("PLUS" as u8*);
    else if (c == '-') b.writeString("MINUS" as u8*);
    else if (c == '/') b.writeString("SLASH" as u8*);
    else if (c == '%') b.writeString("PERCENT" as u8*);
    else if (c == '&') b.writeString("AMP" as u8*);
    else if (c == '|') b.writeString("PIPE" as u8*);
    else if (c == '^') b.writeString("CARET" as u8*);
    else if (c == '?') b.writeString("QM" as u8*);
    else if (c == '!') b.writeString("BANG" as u8*);
    else if (c == '(') b.writeString("LPAREN" as u8*);
    else if (c == ')') b.writeString("RPAREN" as u8*);
    else if (c == '~') b.writeString("TILDE" as u8*);
    else if (c == '@') b.writeString("AT" as u8*);
    else if (c == '#') b.writeString("HASH" as u8*);
    else if (c == '[') b.writeString("LBRACK" as u8*);
    else if (c == ']') b.writeString("RBRACK" as u8*);
    else if (c == '{') b.writeString("LBRACE" as u8*);
    else if (c == '}') b.writeString("RBRACE" as u8*);
    else if (c >= 'a' && c <= 'z') b.writeByte(c - ('a' - 'A'));
    else if ((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_') b.writeByte(c);
    else b.writeByte('_');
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
  out.writeString("\n// Field IDs (1-based, matching TBLB FLDS section)\n" as u8*);
  for (let i: i32 = 0; i < gc.fieldCount; i++) {
    let fPtr = (gc.fieldPtrs as usize*)[i * 2];
    let fLen = gc.fieldLens[i];
    if (fLen > 0) {
      out.writeString("export const CST_F_" as u8*);
      bufUpperIdent(out, fPtr, fLen);
      out.writeString(": i32 = " as u8*);
      out.writeDecimalI32(i + 1);
      out.writeString(";\n" as u8*);
    }
  }
  out.writeString("\n// Multi-character operator token IDs\n" as u8*);
  for (let i: i32 = 0; i < gc.symCount; i++) {
    let s: GrammarSymbol = (gc.symsPtr + ((i * sizeof(GrammarSymbol)) as usize)) as GrammarSymbol;
    if (s.isTerm != 0 && s.tokKind >= LEX_OP_BASE && s.tokKind < LEX_PUNCT_BASE && s.nameLen > 0) {
      out.writeString("export const TOK_OP_" as u8*);
      bufOpConstName(out, s.namePtr, s.nameLen);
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

function emitLextRec(out: ByteBuffer, recKind: i32, tokId: i32, p1: usize, l1: i32, p2: usize, l2: i32): i32 {
  let totLen: i32 = (l1 if l1 > 0 else 0) + (l2 if l2 > 0 else 0);
  if (totLen > 255) return 0;
  out.writeByte(recKind);
  out.writeByte(totLen & 255);
  out.writeByte(tokId & 255);
  out.writeByte((tokId >> 8) & 255);
  if (p1 != 0 && l1 > 0) out.writeBytes(p1 as u8*, l1);
  if (p2 != 0 && l2 > 0) out.writeBytes(p2 as u8*, l2);
  return 1;
}

function classifySymCategory(s: GrammarSymbol): i32 {
  if (s.isTerm == 0) return 0; // nonterminal
  let tk = s.tokKind;
  if (tk == LEX_EOF) return 7; // eof
  if (tk == LEX_IDENT) return 6; // ident
  if (tk == LEX_INT || tk == LEX_FLOAT || tk == LEX_STR || tk == LEX_TEMPLATE) return 5; // literal
  if (tk >= LEX_PUNCT_BASE) return 4; // punct
  if (tk >= LEX_OP_BASE) return 3; // operator
  if (tk >= LEX_KW_BASE) return 2 if s.isContextual != 0 else 1; // contextual / keyword
  return 5;
}

export function emitLanguageTablesBlob(
  symPtr: usize,
  symCount: i32,
  outBufPtr: usize,
  outCap: i32,
  baseDelta: usize
): i32 {
  return emitLanguageTablesBlobEx(symPtr, symCount, outBufPtr, outCap, baseDelta, 0);
}

export function emitLanguageTablesBlobEx(
  symPtr: usize,
  symCount: i32,
  outBufPtr: usize,
  outCap: i32,
  baseDelta: usize,
  statsOut: usize
): i32 {
  arenaInit(32);

  let rulesFirstExpr: usize = 0;
  let lexerFirstExpr: usize = 0;
  let formatsFirstExpr: usize = 0;
  let conflictsFirstExpr: usize = 0;
  let recoveryFirstExpr: usize = 0;
  let lspFirstExpr: usize = 0;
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
    } else if (symLitEq(blkName, hdr.blkLen, "conflicts") && conflictsFirstExpr == 0) {
      conflictsFirstExpr = hdr.firstExpr;
    } else if (symLitEq(blkName, hdr.blkLen, "recovery") && recoveryFirstExpr == 0) {
      recoveryFirstExpr = hdr.firstExpr;
    } else if (symLitEq(blkName, hdr.blkLen, "lsp") && lspFirstExpr == 0) {
      lspFirstExpr = hdr.firstExpr;
    }
  }
  if (rulesFirstExpr == 0) return -2;

  let resPtr: usize = buildGlrFromRulesWithConflicts(rulesFirstExpr, formatsFirstExpr, conflictsFirstExpr, 0, 0, baseDelta);
  if (resPtr == 0) return -3;
  let res: GlrBuildResult = resPtr as GlrBuildResult;
  let gc: GlrCompiler = res.gcPtr as GlrCompiler;

  // 1. CORE section (comb-compressed ACTION/GOTO + def-reduce masks + productions + conflicts + termMap)
  let coreBuf: ByteBuffer = new ByteBuffer(131072);
  let combStatsPtr: usize = alloc(sizeof(TblbCombStats) as usize);
  let coreLen: i32 = glrSerializeCoreComb(res.tblPtr, gc.prodCount, res.conflictTop, res.termMapPtr, coreBuf, combStatsPtr);
  if (coreLen <= 0) return -4;
  let combStats: TblbCombStats = combStatsPtr as TblbCombStats;

  // 2. LEXT section (keyword/operator/directive table)
  let lexCount: i32 = 0;
  for (let i: i32 = 0; i < gc.symCount; i++) {
    let s: GrammarSymbol = (gc.symsPtr + ((i * sizeof(GrammarSymbol)) as usize)) as GrammarSymbol;
    if (s.isTerm != 0 && s.tokKind >= LEX_KW_BASE && s.tokKind < 1000 && s.nameLen <= 255) {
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
        dirCount += emitLextRec(dirBuf, 3, val, 0, 0, 0, 0);
      } else if (symLitEq(lnm, lhs.nameLen, "defaultComments")) {
        dirCount += emitLextRec(dirBuf, 4, val, 0, 0, 0, 0);
      } else if (symLitEq(lnm, lhs.nameLen, "indent")) {
        dirCount += emitLextRec(dirBuf, 5, val, 0, 0, 0, 0);
      } else if (symLitEq(lnm, lhs.nameLen, "singleQuoteIdent")) {
        dirCount += emitLextRec(dirBuf, 10, val, 0, 0, 0, 0);
      } else if (symLitEq(lnm, lhs.nameLen, "lineComment")) {
        if (rhs.kind == NodeKind.Str && rhs.nameLen > 0) {
          dirCount += emitLextRec(dirBuf, 6, 0, reloc(rhs.namePtr, baseDelta), rhs.nameLen, 0, 0);
        } else if (rhs.kind == NodeKind.Call && rhs.leftPtr != 0) {
          let a1: SymbolicNode = reloc(rhs.leftPtr, baseDelta) as SymbolicNode;
          let col0: i32 = readSymBoolOrInt(a1.next, baseDelta) if a1.next != null else 1;
          if (a1.nameLen > 0) {
            dirCount += emitLextRec(dirBuf, 6, col0, reloc(a1.namePtr, baseDelta), a1.nameLen, 0, 0);
          }
        }
      } else if (symLitEq(lnm, lhs.nameLen, "blockComment") && rhs.kind == NodeKind.Call && rhs.leftPtr != 0) {
        let a1: SymbolicNode = reloc(rhs.leftPtr, baseDelta) as SymbolicNode;
        let a2 = relocNode(a1.next, baseDelta);
        if (a2 != null) {
          if (a1.nameLen > 0 && a2.nameLen > 0) {
            dirCount += emitLextRec(dirBuf, 7, a1.nameLen, reloc(a1.namePtr, baseDelta), a1.nameLen, reloc(a2.namePtr, baseDelta), a2.nameLen);
          }
        }
      } else if ((symLitEq(lnm, lhs.nameLen, "regex") || symLitEq(lnm, lhs.nameLen, "regexToken")) && rhs.kind == NodeKind.Call && rhs.leftPtr != 0) {
        let a1: SymbolicNode = reloc(rhs.leftPtr, baseDelta) as SymbolicNode;
        let tid: i32 = readSymBoolOrInt(a1.next, baseDelta) if a1.next != null else 600;
        if (a1.nameLen > 0) {
          dirCount += emitLextRec(dirBuf, 8, tid, reloc(a1.namePtr, baseDelta), a1.nameLen, 0, 0);
        }
      }
    } else if (sn.kind == NodeKind.Call) {
      let cnm: usize = reloc(sn.namePtr, baseDelta);
      if (symLitEq(cnm, sn.nameLen, "lineComment") && sn.leftPtr != 0) {
        let a1: SymbolicNode = reloc(sn.leftPtr, baseDelta) as SymbolicNode;
        let col0: i32 = readSymBoolOrInt(a1.next, baseDelta) if a1.next != null else 0;
        if (a1.nameLen > 0) {
          dirCount += emitLextRec(dirBuf, 6, col0, reloc(a1.namePtr, baseDelta), a1.nameLen, 0, 0);
        }
      } else if (symLitEq(cnm, sn.nameLen, "blockComment") && sn.leftPtr != 0) {
        let a1: SymbolicNode = reloc(sn.leftPtr, baseDelta) as SymbolicNode;
        let a2 = relocNode(a1.next, baseDelta);
        if (a2 != null) {
          if (a1.nameLen > 0 && a2.nameLen > 0) {
            dirCount += emitLextRec(
              dirBuf,
              7,
              a1.nameLen,
              reloc(a1.namePtr, baseDelta),
              a1.nameLen,
              reloc(a2.namePtr, baseDelta),
              a2.nameLen
            );
          }
        }
      } else if (symLitEq(cnm, sn.nameLen, "regexToken") && sn.leftPtr != 0) {
        let a1: SymbolicNode = reloc(sn.leftPtr, baseDelta) as SymbolicNode;
        let tid: i32 = readSymBoolOrInt(a1.next, baseDelta) if a1.next != null else 600;
        if (a1.nameLen > 0) {
          let patView = String.new(reloc(a1.namePtr, baseDelta), a1.nameLen as isize);
          let dfa: DfaTable = compileRegexToDfa(patView, tid);
          if ((dfa as usize) != 0) {
            let dfaBuf = new ByteBuffer(256);
            let dfaLen = encodeLextDfa(dfa, tid, dfaBuf);
            if (dfaLen > 0) {
              dirBuf.writeByte(12);
              dirBuf.writeByte(0);
              dirBuf.writeByte(tid & 255);
              dirBuf.writeByte((tid >> 8) & 255);
              dirBuf.writeU32(dfaLen);
              dirBuf.writeBytes(dfaBuf.data, dfaLen);
              dirCount += 1;
            } else {
              dirCount += emitLextRec(dirBuf, 8, tid, reloc(a1.namePtr, baseDelta), a1.nameLen, 0, 0);
            }
          } else {
            dirCount += emitLextRec(dirBuf, 8, tid, reloc(a1.namePtr, baseDelta), a1.nameLen, 0, 0);
          }
        }
      } else if (symLitEq(cnm, sn.nameLen, "caseInsensitive") && sn.leftPtr != 0) {
        dirCount += emitLextRec(dirBuf, 3, readSymBoolOrInt(relocNodePtr(sn.leftPtr, 0), baseDelta), 0, 0, 0, 0);
      } else if (symLitEq(cnm, sn.nameLen, "defaultComments") && sn.leftPtr != 0) {
        dirCount += emitLextRec(dirBuf, 4, readSymBoolOrInt(relocNodePtr(sn.leftPtr, 0), baseDelta), 0, 0, 0, 0);
      } else if (symLitEq(cnm, sn.nameLen, "indent") && sn.leftPtr != 0) {
        dirCount += emitLextRec(dirBuf, 5, readSymBoolOrInt(relocNodePtr(sn.leftPtr, 0), baseDelta), 0, 0, 0, 0);
      } else if (symLitEq(cnm, sn.nameLen, "singleQuoteIdent") && sn.leftPtr != 0) {
        dirCount += emitLextRec(dirBuf, 10, readSymBoolOrInt(relocNodePtr(sn.leftPtr, 0), baseDelta), 0, 0, 0, 0);
      } else if (symLitEq(cnm, sn.nameLen, "modalTemplates") && sn.leftPtr != 0) {
        dirCount += emitLextRec(dirBuf, 13, readSymBoolOrInt(relocNodePtr(sn.leftPtr, 0), baseDelta), 0, 0, 0, 0);
      }
    }
    lCur = rawStmt.next;
  }
  dirCount += emitLexiconAliases(gc, symPtr, symCount, baseDelta, dirBuf);

  let lextBuf: ByteBuffer = new ByteBuffer(8192);
  lextBuf.writeU32(lexCount + dirCount);
  for (let i: i32 = 0; i < gc.symCount; i++) {
    let s: GrammarSymbol = (gc.symsPtr + ((i * sizeof(GrammarSymbol)) as usize)) as GrammarSymbol;
    if (s.isTerm != 0 && s.tokKind >= LEX_KW_BASE && s.tokKind < 1000 && s.nameLen <= 255) {
      let recKind: i32 = 2;
      if (s.tokKind < LEX_OP_BASE) {
        recKind = 11 if s.isContextual != 0 else 1;
      }
      lextBuf.writeByte(recKind);
      lextBuf.writeByte(s.nameLen & 255);
      lextBuf.writeByte(s.tokKind & 255);
      lextBuf.writeByte((s.tokKind >> 8) & 255);
      lextBuf.writeBytes(s.namePtr as u8*, s.nameLen);
    }
  }
  if (dirCount > 0) {
    lextBuf.writeBytes(dirBuf.data, dirBuf.len);
  }

  // 3. PREC section (precedence table for runtime GLR disambiguation & pass-through collapsing)
  let precCount: i32 = 0;
  let precRuleIds: i32* = alloc(MAX_SYMS * 4) as i32*;
  let precVals: i32* = alloc(MAX_SYMS * 4) as i32*;
  let precAssocs: i32* = alloc(MAX_SYMS * 4) as i32*;
  let precFlags: i32* = alloc(MAX_SYMS * 4) as i32*;
  for (let p: i32 = 0; p < gc.prodCount; p++) {
    let pr: GrammarProduction = (gc.prodsPtr + ((p * sizeof(GrammarProduction)) as usize)) as GrammarProduction;
    if (pr.prec <= 0 || (pr.cstKind & RK_ANON_BIT) != 0) continue;
    let rkind: i32 = pr.cstKind & 0xffff;
    let foundIdx: i32 = -1;
    for (let k: i32 = 0; k < precCount; k++) {
      if (precRuleIds[k] == rkind) { foundIdx = k; break; }
    }
    let assocVal: i32 = 2 if pr.assoc == 1 else (0 if pr.assoc == 2 else (3 if pr.assoc == 3 else 1));
    if (foundIdx < 0 && precCount < MAX_SYMS) {
      precRuleIds[precCount] = rkind;
      precVals[precCount] = pr.prec;
      precAssocs[precCount] = assocVal;
      precFlags[precCount] = pr.flags;
      precCount += 1;
    } else if (foundIdx >= 0) {
      precFlags[foundIdx] = precFlags[foundIdx] | pr.flags;
      if (pr.prec > precVals[foundIdx]) {
        precVals[foundIdx] = pr.prec;
        precAssocs[foundIdx] = assocVal;
      }
    }
  }
  let precBuf: ByteBuffer = new ByteBuffer(2048);
  precBuf.writeU32(precCount);
  for (let k: i32 = 0; k < precCount; k++) {
    precBuf.writeU32(precRuleIds[k]);
    precBuf.writeU32(precVals[k]);
    precBuf.writeU32(precAssocs[k]);
    precBuf.writeU32(precFlags[k]); // bit 0 = fragile, bit 1 = @passthrough
  }

  // 4. FLDS section (interned field names 1-based, plus (prodId, childIndex) -> fieldId map tail)
  let fldsBuf: ByteBuffer = new ByteBuffer(4096);
  fldsBuf.writeU32(gc.fieldCount);
  for (let i: i32 = 0; i < gc.fieldCount; i++) {
    let fPtr = (gc.fieldPtrs as usize*)[i * 2];
    let fLen = gc.fieldLens[i];
    if (fLen < 0) fLen = 0;
    if (fLen > 65535) fLen = 65535;
    fldsBuf.writeByte(fLen & 255);
    fldsBuf.writeByte((fLen >> 8) & 255);
    if (fLen > 0) fldsBuf.writeBytes(fPtr as u8*, fLen);
  }
  let symFieldIds: i32* = alloc(((gc.symCount + 1) as usize) * 4) as i32*;
  for (let i: i32 = 0; i < gc.symCount; i++) {
    (((symFieldIds as usize) + (i as usize) * 4) as i32*)[0] = 0;
  }
  for (let p: i32 = 0; p < gc.prodCount; p++) {
    let pr: GrammarProduction = (gc.prodsPtr + ((p * sizeof(GrammarProduction)) as usize)) as GrammarProduction;
    let fid = (pr.cstKind >> 16) & 0x3fff;
    if ((pr.cstKind & RK_ANON_BIT) != 0 && fid > 0 && pr.lhs >= 0 && pr.lhs < gc.symCount) {
      (((symFieldIds as usize) + (pr.lhs as usize) * 4) as i32*)[0] = fid;
    }
  }
  let fieldMapCount: i32 = 0;
  for (let p: i32 = 0; p < gc.prodCount; p++) {
    let pr: GrammarProduction = (gc.prodsPtr + ((p * sizeof(GrammarProduction)) as usize)) as GrammarProduction;
    for (let k: i32 = 0; k < pr.rhsLen; k++) {
      let rsym = (((pr.rhs as usize) + (k as usize) * 4) as i32*)[0];
      if (rsym >= 0 && rsym < gc.symCount) {
        let fid = (((symFieldIds as usize) + (rsym as usize) * 4) as i32*)[0];
        if (fid > 0) fieldMapCount += 1;
      }
    }
  }
  fldsBuf.writeU32(fieldMapCount);
  for (let p: i32 = 0; p < gc.prodCount; p++) {
    let pr: GrammarProduction = (gc.prodsPtr + ((p * sizeof(GrammarProduction)) as usize)) as GrammarProduction;
    for (let k: i32 = 0; k < pr.rhsLen; k++) {
      let rsym = (((pr.rhs as usize) + (k as usize) * 4) as i32*)[0];
      if (rsym >= 0 && rsym < gc.symCount) {
        let fid = (((symFieldIds as usize) + (rsym as usize) * 4) as i32*)[0];
        if (fid > 0) {
          fldsBuf.writeByte(p & 255);
          fldsBuf.writeByte((p >> 8) & 255);
          fldsBuf.writeByte(k & 255);
          fldsBuf.writeByte((k >> 8) & 255);
          fldsBuf.writeByte(fid & 255);
          fldsBuf.writeByte((fid >> 8) & 255);
          fldsBuf.writeByte(0);
          fldsBuf.writeByte(0);
        }
      }
    }
  }

  // 5. SYMN section (symbol display names & categories)
  let symnBuf: ByteBuffer = new ByteBuffer(8192);
  symnBuf.writeU32(gc.symCount);
  for (let i: i32 = 0; i < gc.symCount; i++) {
    let s: GrammarSymbol = (gc.symsPtr + ((i * sizeof(GrammarSymbol)) as usize)) as GrammarSymbol;
    let cat = classifySymCategory(s);
    let nLen = s.nameLen;
    if (nLen < 0) nLen = 0;
    if (nLen > 255) nLen = 255;
    let tk = s.tokKind if s.tokKind >= 0 && s.tokKind <= 65535 else 0;
    symnBuf.writeByte(cat & 255);
    symnBuf.writeByte(nLen & 255);
    symnBuf.writeByte(tk & 255);
    symnBuf.writeByte((tk >> 8) & 255);
    if (nLen > 0) symnBuf.writeBytes(s.namePtr as u8*, nLen);
  }

  // 6. SEMT section (semantic token classes from semanticToken() + grammar terminals)
  let semtBuf: ByteBuffer = new ByteBuffer(2048);
  buildSemtSection(gc, rulesFirstExpr, baseDelta, semtBuf);

  // 7. LSPT section (folding ranges, @symbol outline rules, completion keywords/types)
  let lsptBuf: ByteBuffer = new ByteBuffer(4096);
  buildLsptSection(gc, lspFirstExpr, baseDelta, lsptBuf);

  // 8. RECV section (paired delimiters, sync tokens, recovery & EOF closer costs)
  let recvBuf: ByteBuffer = new ByteBuffer(512);
  buildRecvSection(gc, recoveryFirstExpr, baseDelta, recvBuf);

  let secCount = 8;
  let tags = alloc((secCount as usize) * 4) as i32*;
  let ptrs = alloc((secCount as usize) * (sizeof(usize) as usize)) as usize*;
  let lens = alloc((secCount as usize) * 4) as i32*;

  tags[0] = TBLB_TAG_CORE; ptrs[0] = coreBuf.data as usize; lens[0] = coreBuf.len as i32;
  tags[1] = TBLB_TAG_LEXT; ptrs[1] = lextBuf.data as usize; lens[1] = lextBuf.len as i32;
  tags[2] = TBLB_TAG_PREC; ptrs[2] = precBuf.data as usize; lens[2] = precBuf.len as i32;
  tags[3] = TBLB_TAG_FLDS; ptrs[3] = fldsBuf.data as usize; lens[3] = fldsBuf.len as i32;
  tags[4] = TBLB_TAG_SYMN; ptrs[4] = symnBuf.data as usize; lens[4] = symnBuf.len as i32;
  tags[5] = TBLB_TAG_SEMT; ptrs[5] = semtBuf.data as usize; lens[5] = semtBuf.len as i32;
  tags[6] = TBLB_TAG_LSPT; ptrs[6] = lsptBuf.data as usize; lens[6] = lsptBuf.len as i32;
  tags[7] = TBLB_TAG_RECV; ptrs[7] = recvBuf.data as usize; lens[7] = recvBuf.len as i32;

  let out: ByteBuffer = new ByteBuffer(131072);
  let totalLen: i32 = glrWriteTblbV2Container(out, tags, ptrs, lens, secCount);
  if (totalLen <= 0) return -5;
  if (totalLen > outCap) return -totalLen;

  let outP: u8* = outBufPtr as u8*;
  for (let j: i32 = 0; j < totalLen; j++) {
    outP[j] = out.data[j];
  }

  if (statsOut != 0) {
    let st = statsOut as TblbEmitStats;
    st.numStates = res.stateCount;
    st.numTerms = res.numTerms;
    st.numNonTerms = res.numNonTerms;
    st.numProds = gc.prodCount;
    st.conflictLen = res.conflictTop;
    st.fieldCount = gc.fieldCount;
    st.fieldMapCount = fieldMapCount;
    st.symCount = gc.symCount;
    st.shiftReduceCount = res.shiftReduceCount;
    st.reduceReduceCount = res.reduceReduceCount;
    st.declaredConflictCount = res.declaredConflictCount;
    st.undeclaredConflictCount = res.undeclaredConflictCount;
    st.hasConflictBudget = res.hasConflictBudget;
    st.conflictBudgetExceeded = res.conflictBudgetExceeded;
    st.actNzRaw = combStats.actNzRaw;
    st.actKept = combStats.actKept;
    st.actCombLen = combStats.actCombLen;
    st.actMaskRowCount = combStats.actMaskRowCount;
    st.actDedupRows = combStats.actDedupRows;
    st.gotoNzRaw = combStats.gotoNzRaw;
    st.gotoKept = combStats.gotoKept;
    st.gotoCombLen = combStats.gotoCombLen;
    st.gotoDedupRows = combStats.gotoDedupRows;
    st.denseTableBytes = combStats.denseTableBytes;
    st.combCoreBytes = combStats.combCoreBytes;
    st.symnBytes = symnBuf.len as i32;
    st.recvBytes = recvBuf.len as i32;
    st.semtBytes = semtBuf.len as i32;
    st.lsptBytes = lsptBuf.len as i32;
    st.totalBlobBytes = totalLen;
    st.conflictReportPtr = res.conflictReportPtr;
  }
  return totalLen;
}

// Base64 encoder emitting Stage-0-safe chunked `modelscript-tblb.ms` (no giant Array<u8> literals or globals).
export function emitEmbeddedTblbMs(
  blobPtr: usize,
  blobLen: i32,
  outBufPtr: usize,
  outCap: i32
): i32 {
  if (blobLen <= 0) return -1;
  let b64Chars: u8* = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/" as u8*;
  let src: u8* = blobPtr as u8*;
  let rawBytesPerChunk: i32 = 96; // 96 bytes -> 128 base64 ASCII chars per line
  let chunksPerPart: i32 = 48;    // 48 chunks -> ~4.5 KB binary per helper function

  let out: ByteBuffer = new ByteBuffer(262144);
  out.writeString("// SPDX-License-Identifier: AGPL-3.0-or-later\n" as u8*);
  out.writeString("// AUTO-GENERATED by regen.ms — embedded TBLB v2 binary blob (base64 chunks).\n" as u8*);
  out.writeString("// Do not edit by hand.\n" as u8*);
  out.writeString("import { alloc } from \"@modelscript/std/mem/arena\";\n\n" as u8*);
  out.writeString("export const MODELSCRIPT_TBLB_EMBEDDED_LEN: i32 = " as u8*);
  out.writeDecimalI32(blobLen);
  out.writeString(";\n\n" as u8*);

  out.writeString("function b64Val(c: i32): i32 {\n" as u8*);
  out.writeString("  if (c >= 65 && c <= 90) return c - 65;\n" as u8*);
  out.writeString("  if (c >= 97 && c <= 122) return c - 71;\n" as u8*);
  out.writeString("  if (c >= 48 && c <= 57) return c + 4;\n" as u8*);
  out.writeString("  if (c == 43) return 62;\n" as u8*);
  out.writeString("  if (c == 47) return 63;\n" as u8*);
  out.writeString("  return -1;\n" as u8*);
  out.writeString("}\n\n" as u8*);

  out.writeString("function decodeB64Chunk(dst: u8*, pos: i32, src: u8*, len: i32): i32 {\n" as u8*);
  out.writeString("  let out = pos;\n" as u8*);
  out.writeString("  let i = 0;\n" as u8*);
  out.writeString("  while (i + 3 < len) {\n" as u8*);
  out.writeString("    let a = b64Val(src[i] as i32);\n" as u8*);
  out.writeString("    let b = b64Val(src[i + 1] as i32);\n" as u8*);
  out.writeString("    let c = b64Val(src[i + 2] as i32);\n" as u8*);
  out.writeString("    let d = b64Val(src[i + 3] as i32);\n" as u8*);
  out.writeString("    if (a < 0 || b < 0) break;\n" as u8*);
  out.writeString("    dst[out] = ((a << 2) | (b >> 4)) as u8;\n" as u8*);
  out.writeString("    out += 1;\n" as u8*);
  out.writeString("    if (c >= 0) {\n" as u8*);
  out.writeString("      dst[out] = (((b & 15) << 4) | (c >> 2)) as u8;\n" as u8*);
  out.writeString("      out += 1;\n" as u8*);
  out.writeString("      if (d >= 0) {\n" as u8*);
  out.writeString("        dst[out] = (((c & 3) << 6) | d) as u8;\n" as u8*);
  out.writeString("        out += 1;\n" as u8*);
  out.writeString("      }\n" as u8*);
  out.writeString("    }\n" as u8*);
  out.writeString("    i += 4;\n" as u8*);
  out.writeString("  }\n" as u8*);
  out.writeString("  return out;\n" as u8*);
  out.writeString("}\n\n" as u8*);

  let partIdx = 0;
  let off = 0;
  while (off < blobLen) {
    out.writeString("function decodePart" as u8*);
    out.writeDecimalI32(partIdx);
    out.writeString("(dst: u8*, pos: i32): i32 {\n" as u8*);
    out.writeString("  let p = pos;\n" as u8*);
    let cCount = 0;
    while (off < blobLen && cCount < chunksPerPart) {
      let cLen = blobLen - off;
      if (cLen > rawBytesPerChunk) cLen = rawBytesPerChunk;
      let b64Len = ((cLen + 2) / 3) * 4;
      out.writeString("  p = decodeB64Chunk(dst, p, \"" as u8*);
      let k = 0;
      while (k < cLen) {
        let b0 = src[off + k] as i32;
        let has1 = k + 1 < cLen;
        let has2 = k + 2 < cLen;
        let b1 = (src[off + k + 1] as i32) if has1 else 0;
        let b2 = (src[off + k + 2] as i32) if has2 else 0;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.writeByte(b64Chars[(n >> 18) & 63] as i32);
        out.writeByte(b64Chars[(n >> 12) & 63] as i32);
        out.writeByte((b64Chars[(n >> 6) & 63] as i32) if has1 else '=');
        out.writeByte((b64Chars[n & 63] as i32) if has2 else '=');
        k += 3;
      }
      out.writeString("\" as u8*, " as u8*);
      out.writeDecimalI32(b64Len);
      out.writeString(");\n" as u8*);
      off += cLen;
      cCount += 1;
    }
    out.writeString("  return p;\n}\n\n" as u8*);
    partIdx += 1;
  }

  out.writeString("export function loadEmbeddedModelscriptTblb(outLen: i32*): usize {\n" as u8*);
  out.writeString("  let buf = alloc(MODELSCRIPT_TBLB_EMBEDDED_LEN as usize);\n" as u8*);
  out.writeString("  let dst = buf as u8*;\n" as u8*);
  out.writeString("  let p = 0;\n" as u8*);
  for (let pi = 0; pi < partIdx; pi++) {
    out.writeString("  p = decodePart" as u8*);
    out.writeDecimalI32(pi);
    out.writeString("(dst, p);\n" as u8*);
  }
  out.writeString("  if ((outLen as usize) != 0) outLen[0] = p;\n" as u8*);
  out.writeString("  return buf;\n" as u8*);
  out.writeString("}\n" as u8*);

  let totalLen: i32 = out.len as i32;
  if (totalLen > outCap) return -totalLen;
  let outP: u8* = outBufPtr as u8*;
  for (let j: i32 = 0; j < totalLen; j++) {
    outP[j] = out.data[j];
  }
  return totalLen;
}
