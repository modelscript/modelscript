// SPDX-License-Identifier: AGPL-3.0-or-later
// Conflict-Free Multi-Grammar Rule, Token, & Precedence Composition with Namespace Prefixing.
// Supports override, alternative extension, and collision-free prefix-merged composition for DSLs.
import { alloc, scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { bytesSliceEqual, copyBytes } from "@modelscript/std/mem/bytes";
import { String } from "@modelscript/std/text/string";
import { DslLexer, LEX_KW_BASE, LEX_OP_BASE } from "../parse/lexer";

// Rule combinator kinds
export const WB_RK_TOK: i32 = 1;
export const WB_RK_SEQ: i32 = 2;
export const WB_RK_ALT: i32 = 3;
export const WB_RK_MANY: i32 = 4;
export const WB_RK_OPT: i32 = 5;
export const WB_RK_NODE: i32 = 6;
export const WB_RK_REF: i32 = 7;
export const WB_RK_REPEAT1: i32 = 8;
export const WB_RK_FIELD: i32 = 9;
export const WB_RK_BLANK: i32 = 10;
export const WB_RK_PREC: i32 = 11;

// Precedence associativity
export const WB_ASSOC_NONE: i32 = 0;
export const WB_ASSOC_LEFT: i32 = 1;
export const WB_ASSOC_RIGHT: i32 = 2;

// Token spec kinds
export const WB_TOK_KEYWORD: i32 = 1;
export const WB_TOK_OP: i32 = 2;
export const WB_TOK_LINE_COMMENT: i32 = 3;
export const WB_TOK_BLOCK_COMMENT: i32 = 4;
export const WB_TOK_CONTEXTUAL_KW: i32 = 5;

// Composition modes
export const WB_COMPOSE_OVERRIDE: i32 = 0;
export const WB_COMPOSE_EXTEND_ALT: i32 = 1;
export const WB_COMPOSE_PREFIX_MERGE: i32 = 2;

export class WbRuleExpr {
  kind: i32;
  arg0: i32;
  arg1: i32;
  leftPtr: usize;
  rightPtr: usize;
}

export class WbRuleEntry {
  active: i32;
  namePtr: usize;
  nameLen: i32;
  exprPtr: usize;
  cstKind: i32;
  prec: i32;
  assoc: i32;
}

export class WbTokenSpec {
  kind: i32;
  tokId: i32;
  textPtr: usize;
  textLen: i32;
  aux: i32; // lineComment col0Only, or blockComment openLen
}

export class WbPrecSpec {
  ruleId: i32;
  prec: i32;
  assoc: i32;
  fragile: i32;
}

class WbTokRemap {
  oldId: i32;
  newId: i32;
}

export class WbGrammarDef {
  namePtr: usize;
  nameLen: i32;
  rulesPtr: usize;
  ruleCount: i32;
  ruleCap: i32;
  tokensPtr: usize;
  tokCount: i32;
  tokCap: i32;
  precsPtr: usize;
  precCount: i32;
  precCap: i32;
  maxCstKind: i32;
  nextKwId: i32;
  nextOpId: i32;
  caseInsensitive: i32;
  defaultComments: i32;
  indentEnabled: i32;

  constructor(name: String, cap: i32) {
    let rc = cap if cap > 16 else 32;
    this.namePtr = wbInternBytes(name.data as usize, name.len as i32);
    this.nameLen = name.len as i32;
    let rBytes = (rc as usize) * (sizeof(WbRuleEntry) as usize);
    this.rulesPtr = alloc(rBytes);
    this.ruleCap = rc;
    this.ruleCount = 0;
    wbZeroRuleEntries(this.rulesPtr, rc);

    this.tokCap = 32;
    this.tokensPtr = alloc((this.tokCap as usize) * (sizeof(WbTokenSpec) as usize));
    this.tokCount = 0;

    this.precCap = 16;
    this.precsPtr = alloc((this.precCap as usize) * (sizeof(WbPrecSpec) as usize));
    this.precCount = 0;

    this.maxCstKind = 0;
    this.nextKwId = LEX_KW_BASE;
    this.nextOpId = LEX_OP_BASE;
    this.caseInsensitive = 0;
    this.defaultComments = 1;
    this.indentEnabled = 0;
  }
}

export class WbComposeResult {
  grammar: WbGrammarDef;
  rulesAdded: i32;
  rulesOverridden: i32;
  rulesExtended: i32;
  tokensMerged: i32;
  precsMerged: i32;
  conflictsResolved: i32;
  ruleIdOffset: i32;
  cstKindOffset: i32;

  constructor(g: WbGrammarDef) {
    this.grammar = g;
    this.rulesAdded = 0;
    this.rulesOverridden = 0;
    this.rulesExtended = 0;
    this.tokensMerged = 0;
    this.precsMerged = 0;
    this.conflictsResolved = 0;
    this.ruleIdOffset = 0;
    this.cstKindOffset = 0;
  }
}

function wbInternBytes(srcPtr: usize, len: i32): usize {
  if (srcPtr == 0 || len <= 0) return 0;
  let dst = alloc((len + 1) as usize);
  copyBytes(dst, srcPtr, len as usize);
  unsafe { (dst as u8*)[len] = 0u8; }
  return dst;
}

function wbInternPrefixName(prefixPtr: usize, prefixLen: i32, namePtr: usize, nameLen: i32): usize {
  if (prefixLen <= 0) return wbInternBytes(namePtr, nameLen);
  let total = prefixLen + 1 + nameLen;
  let dst = alloc((total + 1) as usize);
  copyBytes(dst, prefixPtr, prefixLen as usize);
  unsafe { (dst as u8*)[prefixLen] = 95u8; } // '_'
  if (nameLen > 0 && namePtr != 0) {
    copyBytes(dst + ((prefixLen + 1) as usize), namePtr, nameLen as usize);
  }
  unsafe { (dst as u8*)[total] = 0u8; }
  return dst;
}

function wbZeroRuleEntries(ptr: usize, count: i32): void {
  let eSz = sizeof(WbRuleEntry) as usize;
  for (let i = 0; i < count; i += 1) {
    unsafe {
      let e = (ptr + (i as usize) * eSz) as WbRuleEntry;
      e.active = 0;
      e.namePtr = 0;
      e.nameLen = 0;
      e.exprPtr = 0;
      e.cstKind = 0;
      e.prec = 0;
      e.assoc = 0;
    }
  }
}

function wbEnsureRuleCap(g: WbGrammarDef, needed: i32): void {
  if (needed <= g.ruleCap) return;
  let newCap = g.ruleCap * 2;
  while (newCap < needed) newCap = newCap * 2;
  let eSz = sizeof(WbRuleEntry) as usize;
  let newBuf = alloc((newCap as usize) * eSz);
  copyBytes(newBuf, g.rulesPtr, (g.ruleCap as usize) * eSz);
  for (let i = g.ruleCap; i < newCap; i += 1) {
    unsafe {
      let e = (newBuf + (i as usize) * eSz) as WbRuleEntry;
      e.active = 0;
      e.namePtr = 0;
      e.nameLen = 0;
      e.exprPtr = 0;
      e.cstKind = 0;
      e.prec = 0;
      e.assoc = 0;
    }
  }
  g.rulesPtr = newBuf;
  g.ruleCap = newCap;
}

function wbRuleAt(g: WbGrammarDef, ruleId: i32): WbRuleEntry {
  unsafe {
    return (g.rulesPtr + (ruleId as usize) * (sizeof(WbRuleEntry) as usize)) as WbRuleEntry;
  }
}

function wbTokAt(g: WbGrammarDef, idx: i32): WbTokenSpec {
  unsafe {
    return (g.tokensPtr + (idx as usize) * (sizeof(WbTokenSpec) as usize)) as WbTokenSpec;
  }
}

function wbPrecAt(g: WbGrammarDef, idx: i32): WbPrecSpec {
  unsafe {
    return (g.precsPtr + (idx as usize) * (sizeof(WbPrecSpec) as usize)) as WbPrecSpec;
  }
}

export function wbNewGrammar(name: String, cap: i32): WbGrammarDef {
  return new WbGrammarDef(name, cap);
}

// ============================================================================
// Grammar Rule Combinators
// ============================================================================

function wbMkRuleExpr(kind: i32, arg0: i32, arg1: i32, leftPtr: usize, rightPtr: usize): usize {
  let p = alloc(sizeof(WbRuleExpr) as usize);
  unsafe {
    let r = p as WbRuleExpr;
    r.kind = kind;
    r.arg0 = arg0;
    r.arg1 = arg1;
    r.leftPtr = leftPtr;
    r.rightPtr = rightPtr;
  }
  return p;
}

export function wbTok(tokKind: i32): usize { return wbMkRuleExpr(WB_RK_TOK, tokKind, 0, 0, 0); }
export function wbSeq(a: usize, b: usize): usize { return wbMkRuleExpr(WB_RK_SEQ, 0, 0, a, b); }
export function wbAlt(a: usize, b: usize): usize { return wbMkRuleExpr(WB_RK_ALT, 0, 0, a, b); }
export function wbMany(a: usize): usize { return wbMkRuleExpr(WB_RK_MANY, 0, 0, a, 0); }
export function wbOpt(a: usize): usize { return wbMkRuleExpr(WB_RK_OPT, 0, 0, a, 0); }
export function wbNode(cstKind: i32, inner: usize): usize { return wbMkRuleExpr(WB_RK_NODE, cstKind, 0, inner, 0); }
export function wbRef(ruleId: i32): usize { return wbMkRuleExpr(WB_RK_REF, ruleId, 0, 0, 0); }
export function wbRepeat1(a: usize): usize { return wbMkRuleExpr(WB_RK_REPEAT1, 0, 0, a, 0); }
export function wbField(fieldId: i32, inner: usize): usize { return wbMkRuleExpr(WB_RK_FIELD, fieldId, 0, inner, 0); }
export function wbBlank(): usize { return wbMkRuleExpr(WB_RK_BLANK, 0, 0, 0, 0); }
export function wbPrec(prec: i32, assoc: i32, inner: usize): usize { return wbMkRuleExpr(WB_RK_PREC, prec, assoc, inner, 0); }

function wbTrackMaxCstKind(g: WbGrammarDef, exprPtr: usize): void {
  if (exprPtr == 0) return;
  let k = 0;
  let a0 = 0;
  let lp: usize = 0;
  let rp: usize = 0;
  unsafe {
    let r = exprPtr as WbRuleExpr;
    k = r.kind;
    a0 = r.arg0;
    lp = r.leftPtr;
    rp = r.rightPtr;
  }
  if (k == WB_RK_NODE && a0 > g.maxCstKind) g.maxCstKind = a0;
  wbTrackMaxCstKind(g, lp);
  wbTrackMaxCstKind(g, rp);
}

export function wbDefRule(g: WbGrammarDef, ruleId: i32, exprPtr: usize): void {
  if ((g as usize) == 0 || ruleId < 0) return;
  wbEnsureRuleCap(g, ruleId + 1);
  let e = wbRuleAt(g, ruleId);
  e.active = 1;
  e.exprPtr = exprPtr;
  if (ruleId + 1 > g.ruleCount) g.ruleCount = ruleId + 1;
  wbTrackMaxCstKind(g, exprPtr);
}

export function wbDefNamedRule(
  g: WbGrammarDef,
  ruleId: i32,
  name: String,
  exprPtr: usize,
  cstKind: i32
): void {
  if ((g as usize) == 0 || ruleId < 0) return;
  wbEnsureRuleCap(g, ruleId + 1);
  let e = wbRuleAt(g, ruleId);
  e.active = 1;
  e.namePtr = wbInternBytes(name.data as usize, name.len as i32);
  e.nameLen = name.len as i32;
  e.exprPtr = exprPtr;
  e.cstKind = cstKind;
  if (cstKind > g.maxCstKind) g.maxCstKind = cstKind;
  if (ruleId + 1 > g.ruleCount) g.ruleCount = ruleId + 1;
  wbTrackMaxCstKind(g, exprPtr);
}

// ============================================================================
// Token & Precedence Registration
// ============================================================================

function wbEnsureTokCap(g: WbGrammarDef): void {
  if (g.tokCount < g.tokCap) return;
  let newCap = g.tokCap * 2;
  let sz = sizeof(WbTokenSpec) as usize;
  let newBuf = alloc((newCap as usize) * sz);
  copyBytes(newBuf, g.tokensPtr, (g.tokCount as usize) * sz);
  g.tokensPtr = newBuf;
  g.tokCap = newCap;
}

function wbPushTokenRaw(
  g: WbGrammarDef,
  kind: i32,
  tokId: i32,
  textPtr: usize,
  textLen: i32,
  aux: i32
): void {
  wbEnsureTokCap(g);
  let t = wbTokAt(g, g.tokCount);
  g.tokCount += 1;
  t.kind = kind;
  t.tokId = tokId;
  t.textPtr = wbInternBytes(textPtr, textLen);
  t.textLen = textLen;
  t.aux = aux;
  if ((kind == WB_TOK_KEYWORD || kind == WB_TOK_CONTEXTUAL_KW) && tokId >= g.nextKwId) {
    g.nextKwId = tokId + 1;
  }
  if (kind == WB_TOK_OP && tokId >= g.nextOpId) {
    g.nextOpId = tokId + 1;
  }
}

export function wbAddKeyword(g: WbGrammarDef, kw: String, tokId: i32): void {
  if ((g as usize) == 0 || kw.len <= 0) return;
  wbPushTokenRaw(g, WB_TOK_KEYWORD, tokId, kw.data as usize, kw.len as i32, 0);
}

export function wbAddContextualKeyword(g: WbGrammarDef, kw: String, tokId: i32): void {
  if ((g as usize) == 0 || kw.len <= 0) return;
  wbPushTokenRaw(g, WB_TOK_CONTEXTUAL_KW, tokId, kw.data as usize, kw.len as i32, 0);
}

export function wbAddOp(g: WbGrammarDef, op: String, tokId: i32): void {
  if ((g as usize) == 0 || op.len <= 0) return;
  wbPushTokenRaw(g, WB_TOK_OP, tokId, op.data as usize, op.len as i32, 0);
}

export function wbAddLineComment(g: WbGrammarDef, prefix: String, col0Only: i32): void {
  if ((g as usize) == 0 || prefix.len <= 0) return;
  wbPushTokenRaw(g, WB_TOK_LINE_COMMENT, 0, prefix.data as usize, prefix.len as i32, 1 if col0Only != 0 else 0);
}

export function wbAddBlockComment(g: WbGrammarDef, open: String, close: String): void {
  if ((g as usize) == 0 || open.len <= 0 || close.len <= 0) return;
  let total = (open.len as i32) + (close.len as i32);
  let buf = alloc((total + 1) as usize);
  copyBytes(buf, open.data as usize, open.len);
  copyBytes(buf + open.len, close.data as usize, close.len);
  unsafe { (buf as u8*)[total] = 0u8; }
  wbEnsureTokCap(g);
  let t = wbTokAt(g, g.tokCount);
  g.tokCount += 1;
  t.kind = WB_TOK_BLOCK_COMMENT;
  t.tokId = 0;
  t.textPtr = buf;
  t.textLen = total;
  t.aux = open.len as i32;
}

export function wbAddPrec(g: WbGrammarDef, ruleId: i32, prec: i32, assoc: i32, fragile: i32): void {
  if ((g as usize) == 0) return;
  if (g.precCount >= g.precCap) {
    let newCap = g.precCap * 2;
    let sz = sizeof(WbPrecSpec) as usize;
    let newBuf = alloc((newCap as usize) * sz);
    copyBytes(newBuf, g.precsPtr, (g.precCount as usize) * sz);
    g.precsPtr = newBuf;
    g.precCap = newCap;
  }
  let p = wbPrecAt(g, g.precCount);
  g.precCount += 1;
  p.ruleId = ruleId;
  p.prec = prec;
  p.assoc = assoc;
  p.fragile = fragile;
}

export function wbApplyTokensToLexer(g: WbGrammarDef, lex: DslLexer): i32 {
  if ((g as usize) == 0 || (lex as usize) == 0) return 0;
  lex.setCaseInsensitive(g.caseInsensitive);
  lex.setDefaultComments(g.defaultComments);
  lex.enableIndentScanner(g.indentEnabled);
  for (let i = 0; i < g.tokCount; i += 1) {
    let t = wbTokAt(g, i);
    if (t.kind == WB_TOK_KEYWORD) {
      lex.addKeyword(t.textPtr, t.textLen, t.tokId);
    } else if (t.kind == WB_TOK_CONTEXTUAL_KW) {
      lex.addContextualKeywordView(String.new(t.textPtr, t.textLen as isize), t.tokId);
    } else if (t.kind == WB_TOK_OP) {
      lex.addOp(t.textPtr, t.textLen, t.tokId);
    } else if (t.kind == WB_TOK_LINE_COMMENT) {
      lex.addLineComment(t.textPtr, t.textLen, t.aux);
    } else if (t.kind == WB_TOK_BLOCK_COMMENT) {
      let openLen = t.aux;
      let closeLen = t.textLen - openLen;
      if (openLen > 0 && closeLen > 0) {
        lex.addBlockComment(t.textPtr, openLen, t.textPtr + (openLen as usize), closeLen);
      }
    }
  }
  return g.tokCount;
}

// ============================================================================
// Inspection & Conflict-Free Composition
// ============================================================================

export function wbGrammarRuleCount(g: WbGrammarDef): i32 {
  if ((g as usize) == 0) return 0;
  let active = 0;
  for (let i = 0; i < g.ruleCount; i += 1) {
    if (wbRuleAt(g, i).active != 0) active += 1;
  }
  return active;
}

export function wbGrammarFindRuleByName(g: WbGrammarDef, name: String): i32 {
  if ((g as usize) == 0 || name.len <= 0) return -1;
  for (let i = 0; i < g.ruleCount; i += 1) {
    let e = wbRuleAt(g, i);
    if (e.active != 0 && e.nameLen == (name.len as i32)) {
      if (bytesSliceEqual(e.namePtr, e.nameLen as usize, name.data as usize, name.len)) {
        return i;
      }
    }
  }
  return -1;
}

export function wbGrammarConflictCount(base: WbGrammarDef, ext: WbGrammarDef): i32 {
  if ((base as usize) == 0 || (ext as usize) == 0) return 0;
  let conflicts = 0;
  let lim = ext.ruleCount if ext.ruleCount < base.ruleCount else base.ruleCount;
  for (let i = 0; i < lim; i += 1) {
    if (wbRuleAt(base, i).active != 0 && wbRuleAt(ext, i).active != 0) {
      conflicts += 1;
    }
  }
  for (let i = 0; i < ext.tokCount; i += 1) {
    let et = wbTokAt(ext, i);
    if (et.kind != WB_TOK_KEYWORD && et.kind != WB_TOK_OP) continue;
    for (let j = 0; j < base.tokCount; j += 1) {
      let bt = wbTokAt(base, j);
      if (bt.kind == et.kind && bt.tokId == et.tokId) {
        if (!bytesSliceEqual(bt.textPtr, bt.textLen as usize, et.textPtr, et.textLen as usize)) {
          conflicts += 1;
        }
      }
    }
  }
  return conflicts;
}

function wbLookupTokRemap(tokMapPtr: usize, tokMapCount: i32, tokId: i32): i32 {
  if (tokMapPtr == 0 || tokMapCount <= 0) return tokId;
  let sz = sizeof(WbTokRemap) as usize;
  for (let i = 0; i < tokMapCount; i += 1) {
    unsafe {
      let m = (tokMapPtr + (i as usize) * sz) as WbTokRemap;
      if (m.oldId == tokId) return m.newId;
    }
  }
  return tokId;
}

export function wbCloneRuleExprWithOffset(
  exprPtr: usize,
  ruleIdOffset: i32,
  cstKindOffset: i32,
  tokMapPtr: usize,
  tokMapCount: i32
): usize {
  if (exprPtr == 0) return 0;
  let kind = 0;
  let arg0 = 0;
  let arg1 = 0;
  let lp: usize = 0;
  let rp: usize = 0;
  unsafe {
    let r = exprPtr as WbRuleExpr;
    kind = r.kind;
    arg0 = r.arg0;
    arg1 = r.arg1;
    lp = r.leftPtr;
    rp = r.rightPtr;
  }
  if (kind == WB_RK_REF) arg0 = arg0 + ruleIdOffset;
  else if (kind == WB_RK_NODE && arg0 > 0) arg0 = arg0 + cstKindOffset;
  else if (kind == WB_RK_TOK) arg0 = wbLookupTokRemap(tokMapPtr, tokMapCount, arg0);

  let newL = wbCloneRuleExprWithOffset(lp, ruleIdOffset, cstKindOffset, tokMapPtr, tokMapCount);
  let newR = wbCloneRuleExprWithOffset(rp, ruleIdOffset, cstKindOffset, tokMapPtr, tokMapCount);
  return wbMkRuleExpr(kind, arg0, arg1, newL, newR);
}

// Merge `ext` tokens into `base`, deduplicating identical entries and remapping colliding token IDs.
function wbMergeTokens(
  base: WbGrammarDef,
  ext: WbGrammarDef,
  remapBuf: usize,
  outRemapCount: i32*,
  outConflicts: i32*
): i32 {
  let merged = 0;
  let remapCnt = 0;
  let conflicts = 0;
  let rmSz = sizeof(WbTokRemap) as usize;

  for (let i = 0; i < ext.tokCount; i += 1) {
    let et = wbTokAt(ext, i);
    let foundSameText = -1;
    let idCollides = false;
    for (let j = 0; j < base.tokCount; j += 1) {
      let bt = wbTokAt(base, j);
      if (bt.kind == et.kind && bytesSliceEqual(bt.textPtr, bt.textLen as usize, et.textPtr, et.textLen as usize)) {
        foundSameText = bt.tokId;
        break;
      }
      if ((bt.kind == WB_TOK_KEYWORD || bt.kind == WB_TOK_CONTEXTUAL_KW || bt.kind == WB_TOK_OP) &&
          bt.kind == et.kind && bt.tokId == et.tokId) {
        idCollides = true;
      }
    }

    if (foundSameText >= 0) {
      // Identical token text already registered -> reuse base's tokId
      if (foundSameText != et.tokId && remapBuf != 0) {
        unsafe {
          let rm = (remapBuf + (remapCnt as usize) * rmSz) as WbTokRemap;
          rm.oldId = et.tokId;
          rm.newId = foundSameText;
        }
        remapCnt += 1;
        conflicts += 1;
      }
      continue;
    }

    let effId = et.tokId;
    if (idCollides) {
      if (et.kind == WB_TOK_KEYWORD || et.kind == WB_TOK_CONTEXTUAL_KW) {
        effId = base.nextKwId;
        base.nextKwId += 1;
      } else if (et.kind == WB_TOK_OP) {
        effId = base.nextOpId;
        base.nextOpId += 1;
      }
      if (remapBuf != 0) {
        unsafe {
          let rm = (remapBuf + (remapCnt as usize) * rmSz) as WbTokRemap;
          rm.oldId = et.tokId;
          rm.newId = effId;
        }
        remapCnt += 1;
      }
      conflicts += 1;
    }

    wbPushTokenRaw(base, et.kind, effId, et.textPtr, et.textLen, et.aux);
    merged += 1;
  }

  unsafe {
    if ((outRemapCount as usize) != 0) outRemapCount[0] = remapCnt;
    if ((outConflicts as usize) != 0) outConflicts[0] = conflicts;
  }
  return merged;
}

// Compose `ext` into `base` in-place according to `mode`:
//   WB_COMPOSE_OVERRIDE (0): replace colliding rule IDs with extension rules
//   WB_COMPOSE_EXTEND_ALT (1): combine colliding rule IDs with `wbAlt(base, ext)`
//   WB_COMPOSE_PREFIX_MERGE (2): conflict-free merge offsetting rule IDs, CST kinds,
//     namespace-prefixing rule names as `<nsPrefix>_<name>`, and remapping token/prec IDs.
@alloc(ManualScratch)
export function wbComposeGrammars(
  base: WbGrammarDef,
  ext: WbGrammarDef,
  mode: i32,
  nsPrefix: String
): WbComposeResult {
  let res = new WbComposeResult(base);
  if ((base as usize) == 0 || (ext as usize) == 0) return res;

  let scMk = scratchMark();
  let rmCap = ext.tokCount if ext.tokCount > 8 else 8;
  let remapBuf = scratchAlloc((rmCap as usize) * (sizeof(WbTokRemap) as usize));
  let remapCntOut: i32*;
  let tokConfOut: i32*;
  unsafe {
    remapCntOut = scratchAlloc(4) as i32*;
    tokConfOut = scratchAlloc(4) as i32*;
    remapCntOut[0] = 0;
    tokConfOut[0] = 0;
  }

  res.tokensMerged = wbMergeTokens(base, ext, remapBuf, remapCntOut, tokConfOut);
  let remapCnt = 0;
  unsafe {
    remapCnt = remapCntOut[0];
    res.conflictsResolved += tokConfOut[0];
  }

  let ruleIdOffset = 0;
  let cstKindOffset = 0;
  if (mode == WB_COMPOSE_PREFIX_MERGE) {
    ruleIdOffset = base.ruleCount;
    cstKindOffset = (base.maxCstKind + 1) if base.maxCstKind > 0 else 0;
    res.ruleIdOffset = ruleIdOffset;
    res.cstKindOffset = cstKindOffset;
  }

  let effPrefixPtr = nsPrefix.data as usize if nsPrefix.len > 0 else ext.namePtr;
  let effPrefixLen = nsPrefix.len as i32 if nsPrefix.len > 0 else ext.nameLen;

  wbEnsureRuleCap(base, ruleIdOffset + ext.ruleCount + 1);
  let extLimit = ext.ruleCount;
  for (let i = 0; i < extLimit; i += 1) {
    let er = wbRuleAt(ext, i);
    if (er.active == 0) continue;

    let targetId = i + ruleIdOffset;
    let clonedExpr = wbCloneRuleExprWithOffset(er.exprPtr, ruleIdOffset, cstKindOffset, remapBuf, remapCnt);
    let br = wbRuleAt(base, targetId);

    if (mode == WB_COMPOSE_PREFIX_MERGE) {
      br.active = 1;
      br.exprPtr = clonedExpr;
      br.namePtr = wbInternPrefixName(effPrefixPtr, effPrefixLen, er.namePtr, er.nameLen);
      br.nameLen = (effPrefixLen + 1 + er.nameLen) if effPrefixLen > 0 else er.nameLen;
      br.cstKind = (er.cstKind + cstKindOffset) if er.cstKind > 0 else 0;
      br.prec = er.prec;
      br.assoc = er.assoc;
      res.rulesAdded += 1;
      res.conflictsResolved += 1;
    } else if (br.active != 0) {
      if (mode == WB_COMPOSE_EXTEND_ALT) {
        br.exprPtr = wbAlt(br.exprPtr, clonedExpr);
        res.rulesExtended += 1;
      } else {
        br.exprPtr = clonedExpr;
        if (er.nameLen > 0) {
          br.namePtr = wbInternBytes(er.namePtr, er.nameLen);
          br.nameLen = er.nameLen;
        }
        if (er.cstKind > 0) br.cstKind = er.cstKind;
        res.rulesOverridden += 1;
      }
      res.conflictsResolved += 1;
    } else {
      br.active = 1;
      br.exprPtr = clonedExpr;
      br.namePtr = wbInternBytes(er.namePtr, er.nameLen);
      br.nameLen = er.nameLen;
      br.cstKind = er.cstKind;
      br.prec = er.prec;
      br.assoc = er.assoc;
      res.rulesAdded += 1;
    }

    if (targetId + 1 > base.ruleCount) base.ruleCount = targetId + 1;
    wbTrackMaxCstKind(base, clonedExpr);
    if (br.cstKind > base.maxCstKind) base.maxCstKind = br.cstKind;
  }

  // Merge precedence declarations with shifted rule IDs
  for (let i = 0; i < ext.precCount; i += 1) {
    let ep = wbPrecAt(ext, i);
    let targetRule = ep.ruleId + ruleIdOffset;
    let dup = false;
    for (let j = 0; j < base.precCount; j += 1) {
      let bp = wbPrecAt(base, j);
      if (bp.ruleId == targetRule) {
        dup = true;
        if (mode == WB_COMPOSE_OVERRIDE) {
          bp.prec = ep.prec;
          bp.assoc = ep.assoc;
          bp.fragile = ep.fragile;
          res.conflictsResolved += 1;
        }
        break;
      }
    }
    if (!dup) {
      wbAddPrec(base, targetRule, ep.prec, ep.assoc, ep.fragile);
      res.precsMerged += 1;
    }
  }

  scratchReset(scMk);
  return res;
}

// Extend a single rule ID in `g` with an alternative branch via `wbAlt`.
export function wbComposeExtendAlt(g: WbGrammarDef, ruleId: i32, altExprPtr: usize): bool {
  if ((g as usize) == 0 || ruleId < 0 || altExprPtr == 0) return false;
  wbEnsureRuleCap(g, ruleId + 1);
  let r = wbRuleAt(g, ruleId);
  if (r.active != 0 && r.exprPtr != 0) {
    r.exprPtr = wbAlt(r.exprPtr, altExprPtr);
  } else {
    r.active = 1;
    r.exprPtr = altExprPtr;
  }
  if (ruleId + 1 > g.ruleCount) g.ruleCount = ruleId + 1;
  wbTrackMaxCstKind(g, altExprPtr);
  return true;
}
