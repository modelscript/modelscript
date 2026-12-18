// SPDX-License-Identifier: AGPL-3.0-or-later
// Stateless read-only helpers over the single spliced Modelica GLR CstArena.
// Zero second CST copy, zero permanent wrapper allocations.

import { scratchAlloc } from "../../stage0/arena";
import { stdAlloc } from "../../std/alloc/arena";
import { hashMapU64Get, hashMapU64New, hashMapU64Set } from "../../std/collections/hashmap-u64";
import { LEX_IDENT } from "../../dsl/automata";
import { CstArena, CstNode } from "../../dsl/linear-cst";
import { kvAdd, KvMap } from "../../dsl/kv-extractor";
import {
  aotGlrLastArena,
  CST_F_NAME,
  CST_R_ADD_OP,
  CST_R_ALGORITHM_SECTION,
  CST_R_ANNOTATION_CLAUSE,
  CST_R_ARG_OR_INH,
  CST_R_ARGUMENT,
  CST_R_ARITHMETIC_EXPR,
  CST_R_ARRAY_ARGUMENTS,
  CST_R_ARRAY_SUBSCRIPTS,
  CST_R_CLASS_DEFINITION,
  CST_R_CLASS_IDENT,
  CST_R_CLASS_KIND,
  CST_R_CLASS_MODIFICATION,
  CST_R_CLASS_OR_INH_MODIFICATION,
  CST_R_CLASS_PREFIXES,
  CST_R_CLASS_SPECIFIER,
  CST_R_COMP_SECTION,
  CST_R_COMPONENT_CLAUSE,
  CST_R_COMPONENT_CLAUSE1,
  CST_R_COMPONENT_DECLARATION,
  CST_R_COMPONENT_REFERENCE,
  CST_R_COMPOSITION,
  CST_R_CONDITION_ATTRIBUTE,
  CST_R_CONSTRAINING_CLAUSE,
  CST_R_DECLARATION,
  CST_R_DER_CLASS_SPECIFIER,
  CST_R_DESCRIPTION,
  CST_R_ELEM_PREFIX,
  CST_R_ELEMENT,
  CST_R_ELEMENT_LIST,
  CST_R_ELEMENT_MOD_OR_REPL,
  CST_R_ELEMENT_MODIFICATION,
  CST_R_ELEMENT_REDECLARATION,
  CST_R_ELEMENT_REPLACEABLE,
  CST_R_EQUATION_SECTION,
  CST_R_EXPRESSION,
  CST_R_EXPRESSION_LIST,
  CST_R_EXTERNAL_CLAUSE,
  CST_R_EXTERNAL_TAIL,
  CST_R_FACTOR,
  CST_R_FUNCTION_ARGUMENT,
  CST_R_FUNCTION_ARGUMENTS,
  CST_R_FUNCTION_CALL,
  CST_R_FUNCTION_CALL_ARGS,
  CST_R_FUNCTION_PARTIAL_APPLICATION,
  CST_R_INHERITANCE_MODIFICATION,
  CST_R_LOGICAL_EXPR,
  CST_R_LOGICAL_FACTOR,
  CST_R_LOGICAL_TERM,
  CST_R_LONG_CLASS_SPECIFIER,
  CST_R_MODIFICATION,
  CST_R_MODIFICATION_EXPRESSION,
  CST_R_NAME,
  CST_R_NAMED_ARGUMENT,
  CST_R_NAMED_ARGUMENTS,
  CST_R_OPT_EXPR,
  CST_R_OUTPUT_EXPRESSION_LIST,
  CST_R_POSTFIX_EXPR,
  CST_R_PRIMARY,
  CST_R_RELATION,
  CST_R_SHORT_CLASS_SPECIFIER,
  CST_R_SIMPLE_EXPRESSION,
  CST_R_STATEMENT,
  CST_R_SUBSCRIPT,
  CST_R_TERM,
  CST_R_TYPE_PREFIX,
  CST_R_TYPE_SPECIFIER,
  cstField_cond,
  cstField_name,
  cstField_type,
  cstField_value,
  parseWithAotGlr,
  TOK_KW_BLOCK,
  TOK_KW_BREAK,
  TOK_KW_CLASS,
  TOK_KW_CONNECTOR,
  TOK_KW_CONSTANT,
  TOK_KW_DER,
  TOK_KW_DISCRETE,
  TOK_KW_EACH,
  TOK_KW_ENCAPSULATED,
  TOK_KW_ENUMERATION,
  TOK_KW_EXPANDABLE,
  TOK_KW_FINAL,
  TOK_KW_FLOW,
  TOK_KW_FUNCTION,
  TOK_KW_INITIAL,
  TOK_KW_INNER,
  TOK_KW_INPUT,
  TOK_KW_MODEL,
  TOK_KW_OPERATOR,
  TOK_KW_OUTER,
  TOK_KW_OUTPUT,
  TOK_KW_PACKAGE,
  TOK_KW_PARAMETER,
  TOK_KW_PARTIAL,
  TOK_KW_PROTECTED,
  TOK_KW_PURE,
  TOK_KW_RECORD,
  TOK_KW_REDECLARE,
  TOK_KW_REPLACEABLE,
  TOK_KW_STREAM,
  TOK_KW_TYPE,
} from "./glr-tables";
import {
  CallInfo,
  ClassFlags,
  ClassSections,
  CompFlags,
  CST_NONE,
  CstId,
  cstNode,
  ModFlags,
  RuleKind,
  TokKind,
  UnpackedArg,
} from "./types";

// Class kinds & modifier flags
export const MO_CLS_MODEL: ClassFlags = 1;
export const MO_CLS_CLASS: ClassFlags = 2;
export const MO_CLS_BLOCK: ClassFlags = 3;
export const MO_CLS_CONNECTOR: ClassFlags = 4;
export const MO_CLS_RECORD: ClassFlags = 5;
export const MO_CLS_PACKAGE: ClassFlags = 6;
export const MO_CLS_FUNCTION: ClassFlags = 7;
export const MO_CLS_TYPE: ClassFlags = 8;
export const MO_CLS_PARTIAL_FLAG: ClassFlags = 256;
export const MO_CLS_EXPANDABLE_FLAG: ClassFlags = 512;
export const MO_CLS_ENCAPSULATED_FLAG: ClassFlags = 1024;
export const MO_CLS_OPERATOR_FLAG: ClassFlags = 2048;
export const MO_CLS_REPLACEABLE_FLAG: ClassFlags = 4096;
export const MO_CLS_REDECLARE_FLAG: ClassFlags = 8192;
export const MO_CLS_FINAL_FLAG: ClassFlags = 16384;
export const MO_CLS_INNER_FLAG: ClassFlags = 32768;
export const MO_CLS_OUTER_FLAG: ClassFlags = 65536;

// Component declaration prefix flags
export const MO_PFX_FLOW: CompFlags = 1;
export const MO_PFX_STREAM: CompFlags = 2;
export const MO_PFX_PARAM: CompFlags = 4;
export const MO_PFX_CONST: CompFlags = 8;
export const MO_PFX_DISCRETE: CompFlags = 16;
export const MO_PFX_INPUT: CompFlags = 32;
export const MO_PFX_OUTPUT: CompFlags = 64;
export const MO_PFX_PROTECTED: CompFlags = 128;
export const MO_PFX_FINAL: CompFlags = 256;
export const MO_PFX_INNER: CompFlags = 512;
export const MO_PFX_OUTER: CompFlags = 1024;
export const MO_PFX_REPLACEABLE: CompFlags = 2048;
export const MO_PFX_REDECLARE: CompFlags = 4096;

// Modification argument flags
export const MO_MOD_FINAL: ModFlags = 1;
export const MO_MOD_EACH: ModFlags = 2;
export const MO_MOD_REDECLARE: ModFlags = 4;
export const MO_MOD_REPLACEABLE: ModFlags = 8;

// Punctuation token kinds (1000 + ASCII byte)
export const TOK_SQUOTE: TokKind = 1039;  // '\''
export const TOK_LPAREN: TokKind = 1040;  // '('
export const TOK_RPAREN: TokKind = 1041;  // ')'
export const TOK_DOT: TokKind = 1046;     // '.'
export const TOK_COLON: TokKind = 1058;   // ':'
export const TOK_SEMI: TokKind = 1059;    // ';'
export const TOK_EQ: TokKind = 1061;      // '='
export const TOK_LBRACK: TokKind = 1091;  // '['
export const TOK_LBRACE: TokKind = 1123;  // '{'

const SEC_CACHE_MAGIC: u64 = 0x5345434341434845 as u64;
let gSecCacheMap: usize = 0;
let gSecCacheMagicPtr: ptr<u64> = 0 as ptr<u64>;
let gSecArenaNodesPtr: usize = 0;
let gSecArenaSrcPtr: usize = 0;
let gSecArenaNodeCount: i32 = -1;
let gEmptySections: ClassSections = 0 as ClassSections;

@inline
function moNormIsIdentChar(ch: i32): bool {
  return (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch == 95 || (ch >= 48 && ch <= 57);
}

function moNormMatchEnumKw(src: usize, pos: i32, len: i32): bool {
  if (pos + 11 > len) return false;
  if (pos > 0 && moNormIsIdentChar(load<u8>(src + ((pos - 1) as usize)) as i32)) return false;
  if (pos + 11 < len && moNormIsIdentChar(load<u8>(src + ((pos + 11) as usize)) as i32)) return false;
  let kw: ptr<u8> = "enumeration" as ptr<u8>;
  for (let i: i32 = 0; i < 11; i += 1) {
    if (load<u8>(src + ((pos + i) as usize)) != load<u8>((kw as usize) + (i as usize))) return false;
  }
  return true;
}

function normalizeEnumerationDescIfPresent(src: usize, len: i32, outLenBox: ptr<i32>): usize {
  let dst: usize = stdAlloc(len);
  let dstLen: i32 = 0;
  let copyFrom: i32 = 0;
  let changed: bool = false;
  let pos: i32 = 0;
  while (pos < len) {
    let ch: i32 = load<u8>(src + (pos as usize)) as i32;
    if (ch == 34) {
      pos += 1;
      while (pos < len) {
        let sc: i32 = load<u8>(src + (pos as usize)) as i32;
        if (sc == 92 && pos + 1 < len) { pos += 2; continue; }
        pos += 1;
        if (sc == 34) break;
      }
      continue;
    }
    if (ch == 39) {
      let qPos: i32 = pos + 1;
      let closed: bool = false;
      while (qPos < len) {
        let sc: i32 = load<u8>(src + (qPos as usize)) as i32;
        if (sc == 10 || sc == 13) break;
        if (sc == 92 && qPos + 1 < len) { qPos += 2; continue; }
        qPos += 1;
        if (sc == 39) { closed = true; break; }
      }
      pos = qPos if closed else pos + 1;
      continue;
    }
    if (ch == 47 && pos + 1 < len) {
      let nx: i32 = load<u8>(src + ((pos + 1) as usize)) as i32;
      if (nx == 47) {
        pos += 2;
        while (pos < len && (load<u8>(src + (pos as usize)) as i32) != 10) pos += 1;
        continue;
      }
      if (nx == 42) {
        pos += 2;
        while (pos + 1 < len) {
          if ((load<u8>(src + (pos as usize)) as i32) == 42 && (load<u8>(src + ((pos + 1) as usize)) as i32) == 47) {
            pos += 2;
            break;
          }
          pos += 1;
        }
        continue;
      }
    }
    if (ch == 101 && moNormMatchEnumKw(src, pos, len)) {
      let np: i32 = pos + 11;
      while (np < len) {
        let wc: i32 = load<u8>(src + (np as usize)) as i32;
        if (wc == 32 || wc == 9 || wc == 10 || wc == 13) { np += 1; continue; }
        break;
      }
      if (np < len && (load<u8>(src + (np as usize)) as i32) == 40) {
        let p: i32 = np + 1;
        let depth: i32 = 1;
        while (p < len && depth > 0) {
          let pc: i32 = load<u8>(src + (p as usize)) as i32;
          if (pc == 39) {
            p += 1;
            while (p < len) {
              let sc: i32 = load<u8>(src + (p as usize)) as i32;
              if (sc == 10 || sc == 13) break;
              if (sc == 92 && p + 1 < len) { p += 2; continue; }
              p += 1;
              if (sc == 39) break;
            }
            continue;
          }
          if (pc == 34) {
            if (p > copyFrom) {
              memory.copy(dst + (dstLen as usize), src + (copyFrom as usize), p - copyFrom);
              dstLen += p - copyFrom;
            }
            p += 1;
            while (p < len) {
              let sc: i32 = load<u8>(src + (p as usize)) as i32;
              if (sc == 92 && p + 1 < len) { p += 2; continue; }
              p += 1;
              if (sc == 34) break;
            }
            copyFrom = p;
            changed = true;
            continue;
          }
          if (pc == 40) depth += 1;
          else if (pc == 41) depth -= 1;
          p += 1;
        }
        pos = p;
        continue;
      }
    }
    pos += 1;
  }
  if (!changed) return 0;
  if (len > copyFrom) {
    memory.copy(dst + (dstLen as usize), src + (copyFrom as usize), len - copyFrom);
    dstLen += len - copyFrom;
  }
  outLenBox[0] = dstLen;
  return dst;
}

export function moParseProgram(srcPtr: usize, srcLen: i32, outRootPtr: ptr<CstId>): CstArena {
  gSecCacheMap = 0;
  gSecCacheMagicPtr = 0 as ptr<u64>;
  gSecArenaNodesPtr = 0;
  gSecArenaSrcPtr = 0;
  gSecArenaNodeCount = -1;
  gEmptySections = 0 as ClassSections;
  let rootId: CstId = parseWithAotGlr(srcPtr, srcLen);
  if (rootId < 0 && srcLen > 0) {
    let normLenBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
    let normPtr: usize = normalizeEnumerationDescIfPresent(srcPtr, srcLen, normLenBox);
    if (normPtr != 0 && normLenBox[0] > 0) {
      rootId = parseWithAotGlr(normPtr, normLenBox[0]);
    }
  }
  outRootPtr[0] = rootId;
  return aotGlrLastArena() as CstArena;
}

@inline
export function moIsRealLeaf(arena: CstArena, id: CstId): bool {
  if (id < 0) return false;
  let n: CstNode = cstNode(arena, id);
  return n.firstChild < 0 && n.end > n.start;
}

@inline
export function moIsRule(arena: CstArena, id: CstId, ruleKind: RuleKind): bool {
  if (id < 0) return false;
  let n: CstNode = cstNode(arena, id);
  return n.firstChild >= 0 && n.kind == ruleKind;
}

@inline
export function moIsTok(arena: CstArena, id: CstId, tokKind: TokKind): bool {
  if (id < 0) return false;
  let n: CstNode = cstNode(arena, id);
  return n.firstChild < 0 && n.end > n.start && n.kind == tokKind;
}

export function moFindChildRule(arena: CstArena, parentId: CstId, ruleKind: RuleKind): CstId {
  if (parentId < 0) return CST_NONE;
  let ch: CstId = cstNode(arena, parentId).firstChild;
  while (ch >= 0) {
    let n: CstNode = cstNode(arena, ch);
    if (n.firstChild >= 0 && n.kind == ruleKind) return ch;
    ch = n.nextSibling;
  }
  return CST_NONE;
}

export function moFindChildTok(arena: CstArena, parentId: CstId, tokKind: TokKind): CstId {
  if (parentId < 0) return CST_NONE;
  let ch: CstId = cstNode(arena, parentId).firstChild;
  while (ch >= 0) {
    let n: CstNode = cstNode(arena, ch);
    if (n.firstChild < 0 && n.end > n.start && n.kind == tokKind) return ch;
    ch = n.nextSibling;
  }
  return CST_NONE;
}

@inline
export function moHasChildTok(arena: CstArena, parentId: CstId, tokKind: TokKind): bool {
  return moFindChildTok(arena, parentId, tokKind) >= 0;
}

export function moFirstLeafKind(arena: CstArena, id: CstId): TokKind {
  if (id < 0) return -1;
  let n: CstNode = cstNode(arena, id);
  if (n.firstChild < 0) return n.kind if n.end > n.start else -1;
  let ch: CstId = n.firstChild;
  while (ch >= 0) {
    let k: TokKind = moFirstLeafKind(arena, ch);
    if (k >= 0) return k;
    ch = cstNode(arena, ch).nextSibling;
  }
  return -1;
}

export function moHasTokRec(arena: CstArena, id: CstId, tokKind: TokKind): bool {
  if (id < 0) return false;
  let n: CstNode = cstNode(arena, id);
  if (n.firstChild < 0) return n.end > n.start && n.kind == tokKind;
  let ch: CstId = n.firstChild;
  while (ch >= 0) {
    if (moHasTokRec(arena, ch, tokKind)) return true;
    ch = cstNode(arena, ch).nextSibling;
  }
  return false;
}

export function moFindTokRec(arena: CstArena, id: CstId, tokKind: TokKind): CstId {
  if (id < 0) return CST_NONE;
  let n: CstNode = cstNode(arena, id);
  if (n.firstChild < 0) return id if (n.end > n.start && n.kind == tokKind) else CST_NONE;
  let ch: CstId = n.firstChild;
  while (ch >= 0) {
    let r: CstId = moFindTokRec(arena, ch, tokKind);
    if (r >= 0) return r;
    ch = cstNode(arena, ch).nextSibling;
  }
  return CST_NONE;
}

export function moClassSpec(arena: CstArena, clsDefId: CstId): CstId {
  let specWrap: CstId = moFindChildRule(arena, clsDefId, CST_R_CLASS_SPECIFIER);
  if (specWrap < 0) return CST_NONE;
  let ch: CstId = cstNode(arena, specWrap).firstChild;
  while (ch >= 0) {
    let n: CstNode = cstNode(arena, ch);
    if (n.firstChild >= 0) {
      if (
        n.kind == CST_R_LONG_CLASS_SPECIFIER ||
        n.kind == CST_R_SHORT_CLASS_SPECIFIER ||
        n.kind == CST_R_DER_CLASS_SPECIFIER
      ) {
        return ch;
      }
    }
    ch = n.nextSibling;
  }
  return CST_NONE;
}

export function moClassNameNode(arena: CstArena, clsDefId: CstId): CstId {
  let arenaPtr: usize = arena as usize;
  let spec: CstId = moClassSpec(arena, clsDefId);
  if (spec >= 0) {
    let byField: CstId = cstField_name(arenaPtr, spec);
    if (byField >= 0) return byField;
    return moFindChildRule(arena, spec, CST_R_CLASS_IDENT);
  }
  let byDirectField: CstId = cstField_name(arenaPtr, clsDefId);
  if (byDirectField >= 0) return byDirectField;
  return moFindChildRule(arena, clsDefId, CST_R_CLASS_IDENT);
}

export function moClassEndIdentNode(arena: CstArena, clsDefId: CstId): CstId {
  let spec: CstId = moClassSpec(arena, clsDefId);
  if (spec < 0 || !moIsRule(arena, spec, CST_R_LONG_CLASS_SPECIFIER)) return CST_NONE;
  let ch: CstId = cstNode(arena, spec).firstChild;
  while (ch >= 0) {
    let n: CstNode = cstNode(arena, ch);
    if (n.firstChild >= 0 && n.kind == CST_R_CLASS_IDENT && n.fieldId != CST_F_NAME) {
      return ch;
    }
    ch = n.nextSibling;
  }
  return CST_NONE;
}

export function moClassComposition(arena: CstArena, clsDefId: CstId): CstId {
  let spec: CstId = moClassSpec(arena, clsDefId);
  if (spec < 0 || !moIsRule(arena, spec, CST_R_LONG_CLASS_SPECIFIER)) return CST_NONE;
  return moFindChildRule(arena, spec, CST_R_COMPOSITION);
}

export function moClassKindFlags(arena: CstArena, clsDefId: CstId, parentHolderId: CstId): ClassFlags {
  if (clsDefId < 0) return MO_CLS_CLASS;
  let clsN: CstNode = cstNode(arena, clsDefId);
  if (clsN.fieldId > 0) return clsN.fieldId;

  let flags: ClassFlags = 0;
  if (moHasChildTok(arena, clsDefId, TOK_KW_ENCAPSULATED)) flags |= MO_CLS_ENCAPSULATED_FLAG;

  if (parentHolderId >= 0) {
    if (moHasChildTok(arena, parentHolderId, TOK_KW_FINAL)) flags |= MO_CLS_FINAL_FLAG;
    if (moHasChildTok(arena, parentHolderId, TOK_KW_REPLACEABLE)) flags |= MO_CLS_REPLACEABLE_FLAG;
    let pCh: CstId = cstNode(arena, parentHolderId).firstChild;
    while (pCh >= 0) {
      let pn: CstNode = cstNode(arena, pCh);
      if (pn.firstChild >= 0 && pn.kind == CST_R_ELEM_PREFIX) {
        let pk: TokKind = moFirstLeafKind(arena, pCh);
        if (pk == TOK_KW_REDECLARE) flags |= MO_CLS_REDECLARE_FLAG;
        else if (pk == TOK_KW_FINAL) flags |= MO_CLS_FINAL_FLAG;
        else if (pk == TOK_KW_INNER) flags |= MO_CLS_INNER_FLAG;
        else if (pk == TOK_KW_OUTER) flags |= MO_CLS_OUTER_FLAG;
      }
      pCh = pn.nextSibling;
    }
  }

  let cp: CstId = moFindChildRule(arena, clsDefId, CST_R_CLASS_PREFIXES);
  let baseKind: ClassFlags = MO_CLS_CLASS;
  if (cp >= 0) {
    if (moHasChildTok(arena, cp, TOK_KW_PARTIAL)) flags |= MO_CLS_PARTIAL_FLAG;
    let ck: CstId = moFindChildRule(arena, cp, CST_R_CLASS_KIND);
    if (ck >= 0) {
      if (moHasChildTok(arena, ck, TOK_KW_EXPANDABLE)) flags |= MO_CLS_EXPANDABLE_FLAG;
      if (moHasChildTok(arena, ck, TOK_KW_OPERATOR)) flags |= MO_CLS_OPERATOR_FLAG;
      if (moHasChildTok(arena, ck, TOK_KW_MODEL)) baseKind = MO_CLS_MODEL;
      else if (moHasChildTok(arena, ck, TOK_KW_CLASS)) baseKind = MO_CLS_CLASS;
      else if (moHasChildTok(arena, ck, TOK_KW_BLOCK)) baseKind = MO_CLS_BLOCK;
      else if (moHasChildTok(arena, ck, TOK_KW_CONNECTOR)) baseKind = MO_CLS_CONNECTOR;
      else if (moHasChildTok(arena, ck, TOK_KW_RECORD)) baseKind = MO_CLS_RECORD;
      else if (moHasChildTok(arena, ck, TOK_KW_PACKAGE)) baseKind = MO_CLS_PACKAGE;
      else if (moHasChildTok(arena, ck, TOK_KW_FUNCTION)) baseKind = MO_CLS_FUNCTION;
      else if (moHasChildTok(arena, ck, TOK_KW_TYPE)) baseKind = MO_CLS_TYPE;
      else if (moHasChildTok(arena, ck, TOK_KW_OPERATOR)) baseKind = MO_CLS_FUNCTION;
    }
  }
  return baseKind | flags;
}

export function moElemPrefixFlags(arena: CstArena, elemId: CstId, isProtected: CompFlags): CompFlags {
  let f: CompFlags = isProtected;
  if (elemId < 0) return f;
  if (moHasChildTok(arena, elemId, TOK_KW_REPLACEABLE)) f |= MO_PFX_REPLACEABLE;
  let ch: CstId = cstNode(arena, elemId).firstChild;
  while (ch >= 0) {
    let n: CstNode = cstNode(arena, ch);
    if (n.firstChild >= 0 && n.kind == CST_R_ELEM_PREFIX) {
      let pk: TokKind = moFirstLeafKind(arena, ch);
      if (pk == TOK_KW_REDECLARE) f |= MO_PFX_REDECLARE;
      else if (pk == TOK_KW_FINAL) f |= MO_PFX_FINAL;
      else if (pk == TOK_KW_INNER) f |= MO_PFX_INNER;
      else if (pk == TOK_KW_OUTER) f |= MO_PFX_OUTER;
    }
    ch = n.nextSibling;
  }
  return f;
}

export function moTypePrefixFlags(arena: CstArena, tpId: CstId): CompFlags {
  if (tpId < 0) return 0;
  let f: CompFlags = 0;
  if (moHasTokRec(arena, tpId, TOK_KW_FLOW)) f |= MO_PFX_FLOW;
  if (moHasTokRec(arena, tpId, TOK_KW_STREAM)) f |= MO_PFX_STREAM;
  if (moHasTokRec(arena, tpId, TOK_KW_PARAMETER)) f |= MO_PFX_PARAM;
  if (moHasTokRec(arena, tpId, TOK_KW_CONSTANT)) f |= MO_PFX_CONST;
  if (moHasTokRec(arena, tpId, TOK_KW_DISCRETE)) f |= MO_PFX_DISCRETE;
  if (moHasTokRec(arena, tpId, TOK_KW_INPUT)) f |= MO_PFX_INPUT;
  if (moHasTokRec(arena, tpId, TOK_KW_OUTPUT)) f |= MO_PFX_OUTPUT;
  return f;
}

export function moCompClauseFlags(arena: CstArena, clauseId: CstId, elemId: CstId, isProtected: CompFlags): CompFlags {
  let f: CompFlags = moElemPrefixFlags(arena, elemId, isProtected);
  let tp: CstId = moFindChildRule(arena, clauseId, CST_R_TYPE_PREFIX);
  return f | moTypePrefixFlags(arena, tp);
}

@inline
export function moCompClauseType(arena: CstArena, clauseId: CstId): CstId {
  let byField: CstId = cstField_type(arena as usize, clauseId);
  return byField if byField >= 0 else moFindChildRule(arena, clauseId, CST_R_TYPE_SPECIFIER);
}

@inline
export function moDeclNameNode(arena: CstArena, cdId: CstId): CstId {
  let decl: CstId = moFindChildRule(arena, cdId, CST_R_DECLARATION);
  if (decl < 0) return CST_NONE;
  let n: CstId = cstField_name(arena as usize, decl);
  return n if n >= 0 else moFindChildTok(arena, decl, LEX_IDENT);
}

@inline
export function moDeclDims(arena: CstArena, cdId: CstId): CstId {
  let decl: CstId = moFindChildRule(arena, cdId, CST_R_DECLARATION);
  return moFindChildRule(arena, decl, CST_R_ARRAY_SUBSCRIPTS) if decl >= 0 else CST_NONE;
}

@inline
export function moDeclMod(arena: CstArena, cdId: CstId): CstId {
  let decl: CstId = moFindChildRule(arena, cdId, CST_R_DECLARATION);
  return moFindChildRule(arena, decl, CST_R_MODIFICATION) if decl >= 0 else CST_NONE;
}

@inline
export function moDeclCondExpr(arena: CstArena, cdId: CstId): CstId {
  let ca: CstId = moFindChildRule(arena, cdId, CST_R_CONDITION_ATTRIBUTE);
  if (ca < 0) return CST_NONE;
  let c: CstId = cstField_cond(arena as usize, ca);
  return c if c >= 0 else moFindChildRule(arena, ca, CST_R_EXPRESSION);
}

export function moDeclAnn(arena: CstArena, cdId: CstId): CstId {
  let d: CstId = moFindChildRule(arena, cdId, CST_R_DESCRIPTION);
  return moFindChildRule(arena, d, CST_R_ANNOTATION_CLAUSE) if d >= 0 else CST_NONE;
}

export function moClassHasBody(arena: CstArena, clsDefId: CstId): bool {
  let spec: CstId = moClassSpec(arena, clsDefId);
  if (spec < 0) return false;
  let sk: RuleKind = cstNode(arena, spec).kind;
  if (sk == CST_R_SHORT_CLASS_SPECIFIER) {
    return moHasChildTok(arena, spec, TOK_KW_ENUMERATION) || moFindChildRule(arena, spec, CST_R_TYPE_SPECIFIER) >= 0;
  }
  if (sk == CST_R_DER_CLASS_SPECIFIER) return true;
  let comp: CstId = moFindChildRule(arena, spec, CST_R_COMPOSITION);
  if (comp < 0) return false;
  let ch: CstId = cstNode(arena, comp).firstChild;
  while (ch >= 0) {
    let n: CstNode = cstNode(arena, ch);
    if (n.firstChild >= 0) {
      if (n.kind == CST_R_ELEMENT_LIST) {
        if (moFindChildRule(arena, ch, CST_R_ELEMENT) >= 0) return true;
      } else if (n.kind == CST_R_COMP_SECTION) {
        if (moFindChildRule(arena, ch, CST_R_EQUATION_SECTION) >= 0) return true;
        if (moFindChildRule(arena, ch, CST_R_ALGORITHM_SECTION) >= 0) return true;
        let subElList: CstId = moFindChildRule(arena, ch, CST_R_ELEMENT_LIST);
        if (subElList >= 0 && moFindChildRule(arena, subElList, CST_R_ELEMENT) >= 0) return true;
      }
    }
    ch = n.nextSibling;
  }
  return false;
}

export function moUnwrapExpr(arena: CstArena, id: CstId): CstId {
  let cur: CstId = id;
  let guard: i32 = 0;
  while (cur >= 0 && guard < 32) {
    guard += 1;
    let n: CstNode = cstNode(arena, cur);
    if (n.firstChild < 0) break;
    let k: RuleKind = n.kind;
    if (n.firstChild == n.lastChild) {
      if (
        k == CST_R_EXPRESSION ||
        k == CST_R_SIMPLE_EXPRESSION ||
        k == CST_R_LOGICAL_EXPR ||
        k == CST_R_LOGICAL_TERM ||
        k == CST_R_LOGICAL_FACTOR ||
        k == CST_R_RELATION ||
        k == CST_R_ARITHMETIC_EXPR ||
        k == CST_R_TERM ||
        k == CST_R_FACTOR ||
        k == CST_R_POSTFIX_EXPR ||
        k == CST_R_PRIMARY ||
        k == CST_R_MODIFICATION_EXPRESSION ||
        k == CST_R_FUNCTION_ARGUMENT ||
        k == CST_R_OPT_EXPR ||
        k == CST_R_ARRAY_ARGUMENTS ||
        k == CST_R_CLASS_IDENT
      ) {
        cur = n.firstChild;
        continue;
      }
      if (k == CST_R_SUBSCRIPT && !moIsTok(arena, n.firstChild, TOK_COLON)) {
        cur = n.firstChild;
        continue;
      }
    }
    if (k == CST_R_PRIMARY && moIsTok(arena, n.firstChild, TOK_LPAREN)) {
      let c1: CstId = cstNode(arena, n.firstChild).nextSibling;
      if (c1 >= 0 && moIsRule(arena, c1, CST_R_OUTPUT_EXPRESSION_LIST)) {
        let c2: CstId = cstNode(arena, c1).nextSibling;
        if (c2 == n.lastChild && moIsTok(arena, c2, TOK_RPAREN)) {
          let oel: CstNode = cstNode(arena, c1);
          if (oel.firstChild >= 0 && oel.firstChild == oel.lastChild && moIsRule(arena, oel.firstChild, CST_R_OPT_EXPR)) {
            let optE: CstId = moFindChildRule(arena, oel.firstChild, CST_R_EXPRESSION);
            if (optE >= 0) {
              cur = optE;
              continue;
            }
          }
        }
      }
    }
    break;
  }
  return cur;
}

export function moModClassMod(arena: CstArena, modId: CstId): CstId {
  if (modId < 0) return CST_NONE;
  let k: RuleKind = cstNode(arena, modId).kind;
  if (k == CST_R_CLASS_MODIFICATION || k == CST_R_CLASS_OR_INH_MODIFICATION) return modId;
  return moFindChildRule(arena, modId, CST_R_CLASS_MODIFICATION);
}

export function moModBindingExpr(arena: CstArena, modId: CstId): CstId {
  if (modId < 0) return CST_NONE;
  let k: RuleKind = cstNode(arena, modId).kind;
  if (k == CST_R_MODIFICATION_EXPRESSION) {
    let e: CstId = moFindChildRule(arena, modId, CST_R_EXPRESSION);
    return e if e >= 0 else moFindChildTok(arena, modId, TOK_KW_BREAK);
  }
  if (k == CST_R_MODIFICATION) {
    let me: CstId = moFindChildRule(arena, modId, CST_R_MODIFICATION_EXPRESSION);
    if (me >= 0) {
      let e: CstId = moFindChildRule(arena, me, CST_R_EXPRESSION);
      return e if e >= 0 else moFindChildTok(arena, me, TOK_KW_BREAK);
    }
  }
  return CST_NONE;
}

function unpackRedeclContainer(arena: CstArena, containerId: CstId, out: UnpackedArg): void {
  let arenaPtr: usize = arena as usize;
  let cc1: CstId = moFindChildRule(arena, containerId, CST_R_COMPONENT_CLAUSE1);
  let clsDef: CstId = moFindChildRule(arena, containerId, CST_R_CLASS_DEFINITION);
  if (cc1 >= 0) {
    let ts: CstId = cstField_type(arenaPtr, cc1);
    if (ts < 0) ts = moFindChildRule(arena, cc1, CST_R_TYPE_SPECIFIER);
    out.redeclType = ts;
    let decl: CstId = moFindChildRule(arena, cc1, CST_R_DECLARATION);
    if (decl >= 0) {
      let nm: CstId = cstField_name(arenaPtr, decl);
      if (nm < 0) nm = moFindChildTok(arena, decl, LEX_IDENT);
      out.targetName = nm;
      let m: CstId = moFindChildRule(arena, decl, CST_R_MODIFICATION);
      if (m >= 0) {
        out.subMod = moModClassMod(arena, m);
        out.valCst = moModBindingExpr(arena, m);
      }
    }
  } else if (clsDef >= 0) {
    let spec: CstId = moClassSpec(arena, clsDef);
    if (spec >= 0) {
      let nm: CstId = cstField_name(arenaPtr, spec);
      if (nm < 0) nm = moFindChildRule(arena, spec, CST_R_CLASS_IDENT);
      out.targetName = nm;
      out.subMod = moFindChildRule(arena, spec, CST_R_CLASS_MODIFICATION);
      out.valCst = moFindChildRule(arena, spec, CST_R_TYPE_SPECIFIER);
    }
  }
  out.constrainingClause = moFindChildRule(arena, containerId, CST_R_CONSTRAINING_CLAUSE);
}

// Unpack CST_R_ARGUMENT (or CST_R_ARG_OR_INH) into normalized UnpackedArg allocated in scratch space.
export function moUnpackArgument(arena: CstArena, argOrInhId: CstId): UnpackedArg {
  let out: UnpackedArg = scratchAlloc(sizeof(UnpackedArg)) as UnpackedArg;
  out.valid = false;
  out.modFlags = 0;
  out.redeclType = CST_NONE;
  out.targetName = CST_NONE;
  out.subMod = CST_NONE;
  out.valCst = CST_NONE;
  out.constrainingClause = CST_NONE;
  out.isBreak = false;
  if (argOrInhId < 0) return out;

  let cur: CstId = argOrInhId;
  if (moIsRule(arena, cur, CST_R_ARG_OR_INH)) {
    let inh: CstId = moFindChildRule(arena, cur, CST_R_INHERITANCE_MODIFICATION);
    if (inh >= 0) {
      let idTok: CstId = moFindChildTok(arena, inh, LEX_IDENT);
      if (idTok >= 0) {
        out.targetName = idTok;
        out.isBreak = true;
        out.valid = true;
      }
      return out;
    }
    cur = moFindChildRule(arena, cur, CST_R_ARGUMENT);
    if (cur < 0) return out;
  }

  let flags: ModFlags = 0;
  let emr: CstId = moFindChildRule(arena, cur, CST_R_ELEMENT_MOD_OR_REPL);
  let erd: CstId = moFindChildRule(arena, cur, CST_R_ELEMENT_REDECLARATION);

  if (emr >= 0) {
    if (moHasChildTok(arena, emr, TOK_KW_EACH)) flags |= MO_MOD_EACH;
    if (moHasChildTok(arena, emr, TOK_KW_FINAL)) flags |= MO_MOD_FINAL;
    let em: CstId = moFindChildRule(arena, emr, CST_R_ELEMENT_MODIFICATION);
    if (em >= 0) {
      out.modFlags = flags;
      out.targetName = moFindChildRule(arena, em, CST_R_NAME);
      let m: CstId = moFindChildRule(arena, em, CST_R_MODIFICATION);
      if (m >= 0) {
        out.subMod = moModClassMod(arena, m);
        out.valCst = moModBindingExpr(arena, m);
      }
      out.valid = out.targetName >= 0;
      return out;
    }
    let erpl: CstId = moFindChildRule(arena, emr, CST_R_ELEMENT_REPLACEABLE);
    if (erpl >= 0) {
      flags |= MO_MOD_REPLACEABLE;
      out.modFlags = flags;
      unpackRedeclContainer(arena, erpl, out);
      out.valid = out.targetName >= 0;
      return out;
    }
  } else if (erd >= 0) {
    flags |= MO_MOD_REDECLARE;
    if (moHasChildTok(arena, erd, TOK_KW_EACH)) flags |= MO_MOD_EACH;
    if (moHasChildTok(arena, erd, TOK_KW_FINAL)) flags |= MO_MOD_FINAL;
    let erpl: CstId = moFindChildRule(arena, erd, CST_R_ELEMENT_REPLACEABLE);
    if (erpl >= 0) {
      flags |= MO_MOD_REPLACEABLE;
      out.modFlags = flags;
      unpackRedeclContainer(arena, erpl, out);
      out.valid = out.targetName >= 0;
      return out;
    }
    out.modFlags = flags;
    unpackRedeclContainer(arena, erd, out);
    out.valid = out.targetName >= 0;
    return out;
  }
  return out;
}

function trimStart(srcPtr: usize, startOff: i32, endOff: i32): i32 {
  let s: i32 = startOff;
  while (s < endOff) {
    let c: i32 = load<u8>(srcPtr + (s as usize)) as i32;
    if (c == 32 || c == 9 || c == 10 || c == 13) s += 1;
    else break;
  }
  return s;
}

function trimEnd(srcPtr: usize, startOff: i32, endOff: i32): i32 {
  let e: i32 = endOff;
  while (e > startOff) {
    let c: i32 = load<u8>(srcPtr + ((e - 1) as usize)) as i32;
    if (c == 32 || c == 9 || c == 10 || c == 13) e -= 1;
    else break;
  }
  return e;
}

// Extract Modelica annotation key-value entries into KvMap cleanly.
export function moExtractAnnotationKv(kv: KvMap, nodeId: CstId): i32 {
  if ((kv as usize) == 0 || nodeId < 0) return 0;
  let arena: CstArena = kv.arenaPtr as CstArena;
  let n: CstNode = cstNode(arena, nodeId);
  let added: i32 = 0;

  if (n.firstChild >= 0 && n.kind == CST_R_ELEMENT_MODIFICATION) {
    let nameNId: CstId = moFindChildRule(arena, nodeId, CST_R_NAME);
    let modNId: CstId = moFindChildRule(arena, nodeId, CST_R_MODIFICATION);
    if (nameNId >= 0 && modNId >= 0) {
      let valNode: CstId = moModBindingExpr(arena, modNId);
      if (valNode < 0) valNode = moModClassMod(arena, modNId);
      if (valNode >= 0) {
        let kn: CstNode = cstNode(arena, nameNId);
        let vn: CstNode = cstNode(arena, valNode);
        let ks: i32 = trimStart(arena.srcPtr, kn.start, kn.end);
        let kl: i32 = trimEnd(arena.srcPtr, ks, kn.end) - ks;
        let vs: i32 = trimStart(arena.srcPtr, vn.start, vn.end);
        let vl: i32 = trimEnd(arena.srcPtr, vs, vn.end) - vs;
        if (kl > 0) {
          kvAdd(kv, ks, kl, vs, vl, valNode, 0);
          added += 1;
        }
        return added;
      }
    }
  }

  if (n.firstChild >= 0 && n.kind == CST_R_FUNCTION_CALL) {
    let fc: CstNode = cstNode(arena, n.firstChild);
    let ks: i32 = trimStart(arena.srcPtr, fc.start, fc.end);
    let kl: i32 = trimEnd(arena.srcPtr, ks, fc.end) - ks;
    if (kl > 0) {
      kvAdd(kv, ks, kl, n.start, n.end - n.start, nodeId, 1);
      added += 1;
    }
  }

  let ch: CstId = n.firstChild;
  while (ch >= 0) {
    added += moExtractAnnotationKv(kv, ch);
    ch = cstNode(arena, ch).nextSibling;
  }
  return added;
}

// Extract call target & argument container into a scratch-allocated CallInfo struct.
export function moCallExtract(arena: CstArena, nodeId: CstId): CallInfo {
  let info: CallInfo = scratchAlloc(sizeof(CallInfo)) as CallInfo;
  info.callee = CST_NONE;
  info.argCont = CST_NONE;
  info.isCall = false;
  if (nodeId < 0) return info;
  let n: CstNode = cstNode(arena, nodeId);
  if (n.firstChild < 0) return info;

  if (n.kind == CST_R_FUNCTION_CALL) {
    info.callee = moFindChildRule(arena, nodeId, CST_R_COMPONENT_REFERENCE);
    let fca: CstId = moFindChildRule(arena, nodeId, CST_R_FUNCTION_CALL_ARGS);
    info.argCont = moFindChildRule(arena, fca, CST_R_FUNCTION_ARGUMENTS) if fca >= 0 else CST_NONE;
    info.isCall = info.callee >= 0;
    return info;
  }

  if (n.kind == CST_R_FUNCTION_PARTIAL_APPLICATION) {
    info.callee = moFindChildRule(arena, nodeId, CST_R_TYPE_SPECIFIER);
    info.argCont = moFindChildRule(arena, nodeId, CST_R_NAMED_ARGUMENTS);
    info.isCall = info.callee >= 0;
    return info;
  }

  if (n.kind == CST_R_PRIMARY) {
    let fc: CstId = n.firstChild;
    if (moIsTok(arena, fc, TOK_KW_DER)) {
      info.callee = fc;
      info.argCont = moFindChildRule(arena, nodeId, CST_R_EXPRESSION_LIST);
      info.isCall = true;
      return info;
    }
    if (moIsTok(arena, fc, TOK_KW_INITIAL) || moIsTok(arena, fc, TOK_KW_PURE)) {
      info.callee = fc;
      info.argCont = moFindChildRule(arena, nodeId, CST_R_FUNCTION_ARGUMENTS);
      info.isCall = true;
      return info;
    }
    if (moIsRule(arena, fc, CST_R_COMPONENT_REFERENCE)) {
      let fca: CstId = moFindChildRule(arena, nodeId, CST_R_FUNCTION_CALL_ARGS);
      if (fca >= 0) {
        info.callee = fc;
        info.argCont = moFindChildRule(arena, fca, CST_R_FUNCTION_ARGUMENTS);
        info.isCall = true;
      }
    }
    return info;
  }

  if (n.kind == CST_R_STATEMENT) {
    let cr: CstId = moFindChildRule(arena, nodeId, CST_R_COMPONENT_REFERENCE);
    let fca: CstId = moFindChildRule(arena, nodeId, CST_R_FUNCTION_CALL_ARGS);
    if (cr >= 0 && fca >= 0) {
      info.callee = cr;
      info.argCont = moFindChildRule(arena, fca, CST_R_FUNCTION_ARGUMENTS);
      info.isCall = true;
    }
  }
  return info;
}

// Collect positional and named arguments from an argument container (`CST_R_FUNCTION_ARGUMENTS`, `CST_R_EXPRESSION_LIST`, `CST_R_NAMED_ARGUMENTS`).
export function moCollectCallArgs(
  arena: CstArena,
  argContainerId: CstId,
  outVals: ptr<CstId>,
  outNames: ptr<CstId>,
  maxArgs: i32
): i32 {
  if (argContainerId < 0 || maxArgs <= 0) return 0;
  let arenaPtr: usize = arena as usize;
  let cnt: i32 = 0;
  let cn: CstNode = cstNode(arena, argContainerId);
  let ch: CstId = cn.firstChild;
  while (ch >= 0 && cnt < maxArgs) {
    let c: CstNode = cstNode(arena, ch);
    if (c.firstChild >= 0) {
      if (c.kind == CST_R_FUNCTION_ARGUMENT || c.kind == CST_R_EXPRESSION) {
        outNames[cnt] = CST_NONE;
        outVals[cnt] = ch;
        cnt += 1;
      } else if (c.kind == CST_R_NAMED_ARGUMENT) {
        let nm: CstId = cstField_name(arenaPtr, ch);
        if (nm < 0) nm = moFindChildTok(arena, ch, LEX_IDENT);
        let val: CstId = cstField_value(arenaPtr, ch);
        if (val < 0) val = moFindChildRule(arena, ch, CST_R_FUNCTION_ARGUMENT);
        outNames[cnt] = nm;
        outVals[cnt] = val;
        cnt += 1;
      } else if (c.kind == CST_R_NAMED_ARGUMENTS) {
        let nc: CstId = c.firstChild;
        while (nc >= 0 && cnt < maxArgs) {
          if (moIsRule(arena, nc, CST_R_NAMED_ARGUMENT)) {
            let nm: CstId = cstField_name(arenaPtr, nc);
            if (nm < 0) nm = moFindChildTok(arena, nc, LEX_IDENT);
            let val: CstId = cstField_value(arenaPtr, nc);
            if (val < 0) val = moFindChildRule(arena, nc, CST_R_FUNCTION_ARGUMENT);
            outNames[cnt] = nm;
            outVals[cnt] = val;
            cnt += 1;
          }
          nc = cstNode(arena, nc).nextSibling;
        }
      }
    }
    ch = c.nextSibling;
  }
  return cnt;
}

function ensureSecCache(arena: CstArena): void {
  if (
    gSecCacheMap != 0 &&
    (gSecCacheMagicPtr as usize) != 0 &&
    gSecCacheMagicPtr[0] == SEC_CACHE_MAGIC &&
    gSecArenaNodesPtr == arena.nodesPtr &&
    gSecArenaSrcPtr == arena.srcPtr &&
    gSecArenaNodeCount == arena.nodeCount
  ) {
    return;
  }
  gSecCacheMagicPtr = stdAlloc(8) as ptr<u64>;
  gSecCacheMagicPtr[0] = SEC_CACHE_MAGIC;
  gSecCacheMap = hashMapU64New(0, 256);
  gSecArenaNodesPtr = arena.nodesPtr;
  gSecArenaSrcPtr = arena.srcPtr;
  gSecArenaNodeCount = arena.nodeCount;
  gEmptySections = stdAlloc(sizeof(ClassSections)) as ClassSections;
  gEmptySections.elCount = 0;
  gEmptySections.eqCount = 0;
  gEmptySections.algCount = 0;
  gEmptySections.extCount = 0;
}

// Collect class body sections with per-class memoization (zero scratch allocation, exact sizing).
export function moCollectClassSections(arena: CstArena, clsDefId: CstId, maxCap: i32): ClassSections {
  ensureSecCache(arena);
  if (clsDefId < 0) return gEmptySections;
  let cached: usize = hashMapU64Get(gSecCacheMap, clsDefId as u64, 0i64) as usize;
  if (cached != 0) return cached as ClassSections;

  let comp: CstId = moClassComposition(arena, clsDefId);
  if (comp < 0) {
    hashMapU64Set(gSecCacheMap, clsDefId as u64, (gEmptySections as usize) as i64);
    return gEmptySections;
  }

  let elCnt: i32 = 0;
  let eqCnt: i32 = 0;
  let algCnt: i32 = 0;
  let extCnt: i32 = 0;
  let ch: CstId = cstNode(arena, comp).firstChild;
  while (ch >= 0) {
    let n: CstNode = cstNode(arena, ch);
    if (n.firstChild >= 0) {
      if (n.kind == CST_R_ELEMENT_LIST) {
        elCnt += 1;
      } else if (n.kind == CST_R_COMP_SECTION) {
        if (moFindChildRule(arena, ch, CST_R_EQUATION_SECTION) >= 0) eqCnt += 1;
        else if (moFindChildRule(arena, ch, CST_R_ALGORITHM_SECTION) >= 0) algCnt += 1;
        else if (moFindChildRule(arena, ch, CST_R_ELEMENT_LIST) >= 0) elCnt += 1;
      } else if (n.kind == CST_R_EXTERNAL_TAIL) {
        if (moFindChildRule(arena, ch, CST_R_EXTERNAL_CLAUSE) >= 0) extCnt += 1;
      }
    }
    ch = n.nextSibling;
  }

  if (elCnt == 0 && eqCnt == 0 && algCnt == 0 && extCnt == 0) {
    hashMapU64Set(gSecCacheMap, clsDefId as u64, (gEmptySections as usize) as i64);
    return gEmptySections;
  }

  let sec: ClassSections = stdAlloc(sizeof(ClassSections)) as ClassSections;
  sec.elLists = (stdAlloc(elCnt * 4) as ptr<CstId>) if elCnt > 0 else (0 as ptr<CstId>);
  sec.elProt = (stdAlloc(elCnt * 4) as ptr<CompFlags>) if elCnt > 0 else (0 as ptr<CompFlags>);
  sec.elCount = 0;
  sec.eqSecs = (stdAlloc(eqCnt * 4) as ptr<CstId>) if eqCnt > 0 else (0 as ptr<CstId>);
  sec.eqInit = (stdAlloc(eqCnt * 4) as ptr<i32>) if eqCnt > 0 else (0 as ptr<i32>);
  sec.eqCount = 0;
  sec.algSecs = (stdAlloc(algCnt * 4) as ptr<CstId>) if algCnt > 0 else (0 as ptr<CstId>);
  sec.algInit = (stdAlloc(algCnt * 4) as ptr<i32>) if algCnt > 0 else (0 as ptr<i32>);
  sec.algCount = 0;
  sec.extClauses = (stdAlloc(extCnt * 4) as ptr<CstId>) if extCnt > 0 else (0 as ptr<CstId>);
  sec.extCount = 0;

  ch = cstNode(arena, comp).firstChild;
  while (ch >= 0) {
    let n: CstNode = cstNode(arena, ch);
    if (n.firstChild >= 0) {
      if (n.kind == CST_R_ELEMENT_LIST) {
        sec.elLists[sec.elCount] = ch;
        sec.elProt[sec.elCount] = 0;
        sec.elCount += 1;
      } else if (n.kind == CST_R_COMP_SECTION) {
        let eqSec: CstId = moFindChildRule(arena, ch, CST_R_EQUATION_SECTION);
        let algSec: CstId = moFindChildRule(arena, ch, CST_R_ALGORITHM_SECTION);
        if (eqSec >= 0) {
          sec.eqSecs[sec.eqCount] = eqSec;
          sec.eqInit[sec.eqCount] = 1 if moHasChildTok(arena, eqSec, TOK_KW_INITIAL) else 0;
          sec.eqCount += 1;
        } else if (algSec >= 0) {
          sec.algSecs[sec.algCount] = algSec;
          sec.algInit[sec.algCount] = 1 if moHasChildTok(arena, algSec, TOK_KW_INITIAL) else 0;
          sec.algCount += 1;
        } else {
          let elL: CstId = moFindChildRule(arena, ch, CST_R_ELEMENT_LIST);
          if (elL >= 0) {
            sec.elLists[sec.elCount] = elL;
            sec.elProt[sec.elCount] = MO_PFX_PROTECTED if moHasChildTok(arena, ch, TOK_KW_PROTECTED) else 0;
            sec.elCount += 1;
          }
        }
      } else if (n.kind == CST_R_EXTERNAL_TAIL) {
        let ec: CstId = moFindChildRule(arena, ch, CST_R_EXTERNAL_CLAUSE);
        if (ec >= 0) {
          sec.extClauses[sec.extCount] = ec;
          sec.extCount += 1;
        }
      }
    }
    ch = n.nextSibling;
  }

  hashMapU64Set(gSecCacheMap, clsDefId as u64, (sec as usize) as i64);
  return sec;
}
