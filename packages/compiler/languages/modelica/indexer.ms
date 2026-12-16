// SPDX-License-Identifier: AGPL-3.0-or-later
// Modelica Linear-CST -> WorkspaceIndex & Fast O(1) MoClassTable Indexer.

import { scratchAlloc, scratchMark, scratchReset } from "../../stage0/arena";
import { stdAlloc, stdSliceEq } from "../../std/alloc/arena";
import { hashMapU64Get, hashMapU64New, hashMapU64Set } from "../../std/collections/hashmap-u64";
import { stringInternerIntern, stringInternerLen, stringInternerNew, stringInternerPtr } from "../../std/text/interner";
import { QUERY_DUR_LOW, queryNew } from "../../std/incremental/query";
import {
  WS_DOMAIN_MODELICA,
  wsBeginResourceUpdate,
  wsFinishResourceUpdate,
  wsNew,
  wsRegisterDocument,
  wsUpsertSymbol,
} from "../../std/incremental/workspace-index";
import { LEX_IDENT } from "../../dsl/automata";
import { cstAddChild, CstArena, cstNewNode, CstNode, cstSetField } from "../../dsl/linear-cst";
import {
  CLASS_NONE,
  ClassFlags,
  ClassId,
  CST_NONE,
  cstEnd,
  cstFirstChild,
  CstId,
  cstNextSibling,
  cstNode,
  cstStart,
  cstTextLen,
  cstTextPtr,
  NAME_NONE,
  NameId,
} from "./types";
import {
  MO_CLS_CONNECTOR,
  MO_CLS_ENCAPSULATED_FLAG,
  MO_CLS_EXPANDABLE_FLAG,
  MO_CLS_FUNCTION,
  MO_CLS_OPERATOR_FLAG,
  MO_CLS_PACKAGE,
  MO_CLS_RECORD,
  MO_PFX_PROTECTED,
  moClassComposition,
  moClassHasBody,
  moClassKindFlags,
  moClassNameNode,
  moClassSpec,
  moCompClauseFlags,
  moDeclNameNode,
  moFindChildRule,
  moFindChildTok,
  moHasChildTok,
  moIsRule,
  moIsTok,
} from "./cst-helpers";
import {
  CST_F_NAME,
  CST_R_CLASS_DEFINITION,
  CST_R_CLASS_IDENT,
  CST_R_COMP_SECTION,
  CST_R_COMPONENT_CLAUSE,
  CST_R_COMPONENT_DECLARATION,
  CST_R_COMPONENT_LIST,
  CST_R_ELEMENT,
  CST_R_ELEMENT_LIST,
  CST_R_EXTENDS_CLAUSE,
  CST_R_IMPORT_CLAUSE,
  CST_R_IMPORT_LIST,
  CST_R_IMPORT_SUFFIX,
  CST_R_NAME,
  CST_R_PROGRAM,
  CST_R_SHORT_CLASS_SPECIFIER,
  CST_R_TOP_CLASS,
  CST_R_TYPE_SPECIFIER,
  CST_R_WITHIN_CLAUSE,
  cstField_type,
  TOK_KW_ENUMERATION,
  TOK_KW_PROTECTED,
} from "./glr-tables";

export struct MoClassEntry {
  classId: ClassId;
  cstNodeId: CstId;
  nameId: NameId;
  qNameId: NameId;
  parentClassId: ClassId;
  kindFlags: ClassFlags;
}

export struct MoClassTable {
  arena: CstArena;
  qdbPtr: usize;
  wsPtr: usize;
  internerPtr: usize;
  classCount: i32;
  classCap: i32;
  classesPtr: ptr<MoClassEntry>;
  byNameMap: usize;
  byParentNameMap: usize;
  byQNameMap: usize;
  importMap: usize;
  wildScopePtr: ptr<ClassId>;
  wildPkgPtr: ptr<NameId>;
  wildNextPtr: ptr<i32>;
  wildHeadMap: usize;
  wildCount: i32;
  wildCap: i32;
  nextWsSymId: i32;
  synthMap: usize;
  lookupCache: usize;
  aliasCache: usize;
  extLookupCache: usize;
  hasExtendsMap: usize;
}

@inline
fn pairKey(a: i32, b: i32): u64 {
  return (((a as u64) & (0xFFFFFFFF as u64)) << (32 as u64)) | ((b as u64) & (0xFFFFFFFF as u64));
}

fn internJoinDot(internerPtr: usize, aPtr: usize, aLen: i32, bPtr: usize, bLen: i32): NameId {
  let mark: usize = scratchMark();
  let buf: usize = scratchAlloc(aLen + 1 + bLen);
  if (aLen > 0) memory.copy(buf, aPtr, aLen);
  store<u8>(buf + (aLen as usize), 46 as u8);
  if (bLen > 0) memory.copy(buf + ((aLen + 1) as usize), bPtr, bLen);
  let id: NameId = stringInternerIntern(internerPtr, buf, aLen + 1 + bLen);
  scratchReset(mark);
  return id;
}

export fn moClassTableNew(arena: CstArena): MoClassTable {
  let tbl: MoClassTable = stdAlloc(sizeof(MoClassTable)) as MoClassTable;
  tbl.arena = arena;
  tbl.qdbPtr = queryNew(65536);
  tbl.wsPtr = wsNew(tbl.qdbPtr, 8192);
  tbl.internerPtr = stringInternerNew(0, 256, 8192);
  tbl.classCount = 0;
  tbl.classCap = 128;
  tbl.classesPtr = stdAlloc(tbl.classCap * sizeof(MoClassEntry)) as ptr<MoClassEntry>;
  tbl.byNameMap = hashMapU64New(0, 256);
  tbl.byParentNameMap = hashMapU64New(0, 256);
  tbl.byQNameMap = hashMapU64New(0, 256);
  tbl.importMap = hashMapU64New(0, 128);
  tbl.wildCap = 64;
  tbl.wildScopePtr = stdAlloc(tbl.wildCap * 4) as ptr<ClassId>;
  tbl.wildPkgPtr = stdAlloc(tbl.wildCap * 4) as ptr<NameId>;
  tbl.wildNextPtr = stdAlloc(tbl.wildCap * 4) as ptr<i32>;
  tbl.wildHeadMap = hashMapU64New(0, 64);
  tbl.wildCount = 0;
  tbl.nextWsSymId = 1;
  tbl.synthMap = hashMapU64New(0, 64);
  tbl.lookupCache = hashMapU64New(0, 512);
  tbl.aliasCache = hashMapU64New(0, 256);
  tbl.extLookupCache = hashMapU64New(0, 256);
  tbl.hasExtendsMap = hashMapU64New(0, 256);
  return tbl;
}

fn addWildImport(tbl: MoClassTable, scopeClsId: ClassId, pkgQId: NameId): void {
  if (tbl.wildCount >= tbl.wildCap) {
    let nc: i32 = tbl.wildCap * 2;
    let ns: ptr<ClassId> = stdAlloc(nc * 4) as ptr<ClassId>;
    let np: ptr<NameId> = stdAlloc(nc * 4) as ptr<NameId>;
    let nn: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    memory.copy(ns as usize, tbl.wildScopePtr as usize, tbl.wildCount * 4);
    memory.copy(np as usize, tbl.wildPkgPtr as usize, tbl.wildCount * 4);
    memory.copy(nn as usize, tbl.wildNextPtr as usize, tbl.wildCount * 4);
    tbl.wildScopePtr = ns;
    tbl.wildPkgPtr = np;
    tbl.wildNextPtr = nn;
    tbl.wildCap = nc;
  }
  let wi: i32 = tbl.wildCount;
  let prevHead: i32 = hashMapU64Get(tbl.wildHeadMap, scopeClsId as u64, 0 as i64) as i32;
  tbl.wildScopePtr[wi] = scopeClsId;
  tbl.wildPkgPtr[wi] = pkgQId;
  tbl.wildNextPtr[wi] = prevHead - 1;
  hashMapU64Set(tbl.wildHeadMap, scopeClsId as u64, (wi + 1) as i64);
  tbl.wildCount = wi + 1;
}

export fn moClassEntry(tbl: MoClassTable, classId: ClassId): MoClassEntry {
  if ((tbl as usize) == 0 || classId < 0 || classId >= tbl.classCount) return 0 as MoClassEntry;
  return ((tbl.classesPtr as usize) + ((classId * sizeof(MoClassEntry)) as usize)) as MoClassEntry;
}

fn addClassEntry(
  tbl: MoClassTable,
  cstNodeId: CstId,
  nameId: NameId,
  qNameId: NameId,
  parentClassId: ClassId,
  kindFlags: ClassFlags
): ClassId {
  if (tbl.classCount >= tbl.classCap) {
    let nc: i32 = tbl.classCap * 2;
    let na: ptr<MoClassEntry> = stdAlloc(nc * sizeof(MoClassEntry)) as ptr<MoClassEntry>;
    memory.copy(na as usize, tbl.classesPtr as usize, tbl.classCount * sizeof(MoClassEntry));
    tbl.classesPtr = na;
    tbl.classCap = nc;
  }
  let id: ClassId = tbl.classCount;
  let e: MoClassEntry = ((tbl.classesPtr as usize) + ((id * sizeof(MoClassEntry)) as usize)) as MoClassEntry;
  e.classId = id;
  e.cstNodeId = cstNodeId;
  e.nameId = nameId;
  e.qNameId = qNameId;
  e.parentClassId = parentClassId;
  e.kindFlags = kindFlags;
  tbl.classCount = id + 1;

  if (hashMapU64Get(tbl.byNameMap, nameId as u64, -1 as i64) < 0) {
    hashMapU64Set(tbl.byNameMap, nameId as u64, id as i64);
  }
  hashMapU64Set(tbl.byParentNameMap, pairKey(parentClassId, nameId), id as i64);
  hashMapU64Set(tbl.byQNameMap, qNameId as u64, id as i64);
  return id;
}

fn ensureWithinPackageChain(
  tbl: MoClassTable,
  wp: usize,
  wl: i32,
  baseSrcOff: i32,
  resourceId: i32
): ClassId {
  let curClsId: ClassId = CLASS_NONE;
  let curQId: NameId = NAME_NONE;
  let arenaPtr: usize = tbl.arena as usize;
  let pos: i32 = 0;
  while (pos < wl) {
    let segStart: i32 = pos;
    while (pos < wl && load<u8>(wp + (pos as usize)) != (46 as u8)) pos += 1;
    let segLen: i32 = pos - segStart;
    if (segLen > 0) {
      let segPtr: usize = wp + (segStart as usize);
      let nameId: NameId = stringInternerIntern(tbl.internerPtr, segPtr, segLen);
      let qNameId: NameId = nameId;
      if (curQId >= 0) {
        qNameId = internJoinDot(
          tbl.internerPtr,
          stringInternerPtr(tbl.internerPtr, curQId),
          stringInternerLen(tbl.internerPtr, curQId),
          segPtr,
          segLen
        );
      }
      let existing: ClassId = hashMapU64Get(tbl.byParentNameMap, pairKey(curClsId, nameId), -1 as i64) as ClassId;
      if (existing >= 0) {
        curClsId = existing;
        let exCe: MoClassEntry = moClassEntry(tbl, existing);
        curQId = (exCe as usize) != 0 ? exCe.qNameId : NAME_NONE;
      } else {
        let sStart: i32 = baseSrcOff + segStart;
        let sEnd: i32 = baseSrcOff + pos;
        let synthClsN: CstId = cstNewNode(arenaPtr, CST_R_CLASS_DEFINITION, sStart, sEnd);
        cstSetField(arenaPtr, synthClsN, MO_CLS_PACKAGE);
        let synthIdN: CstId = cstNewNode(arenaPtr, CST_R_CLASS_IDENT, sStart, sEnd);
        cstSetField(arenaPtr, synthIdN, CST_F_NAME);
        cstAddChild(arenaPtr, synthClsN, synthIdN);
        let newClsId: ClassId = addClassEntry(tbl, synthClsN, nameId, qNameId, curClsId, MO_CLS_PACKAGE);
        hashMapU64Set(tbl.synthMap, newClsId as u64, 1 as i64);
        let wsSymId: i32 = tbl.nextWsSymId;
        tbl.nextWsSymId += 1;
        wsUpsertSymbol(
          tbl.wsPtr,
          wsSymId,
          curClsId + 1,
          WS_DOMAIN_MODELICA,
          resourceId,
          1,
          sStart,
          sEnd,
          segPtr,
          segLen,
          stringInternerPtr(tbl.internerPtr, qNameId),
          stringInternerLen(tbl.internerPtr, qNameId),
          MO_CLS_PACKAGE,
          QUERY_DUR_LOW
        );
        curClsId = newClsId;
        curQId = qNameId;
      }
    }
    if (pos < wl && load<u8>(wp + (pos as usize)) == (46 as u8)) pos += 1;
  }
  return curClsId;
}

fn indexElementList(
  tbl: MoClassTable,
  elListId: CstId,
  clsId: ClassId,
  qNameId: NameId,
  isProtected: i32,
  resourceId: i32
): void {
  if (elListId < 0) return;
  let arena: CstArena = tbl.arena;
  let ch: CstId = cstFirstChild(arena, elListId);
  while (ch >= 0) {
    if (moIsRule(arena, ch, CST_R_ELEMENT)) {
      let imp: CstId = moFindChildRule(arena, ch, CST_R_IMPORT_CLAUSE);
      if (imp >= 0) {
        indexWalk(tbl, imp, clsId, qNameId, CST_NONE, resourceId);
      } else {
        let subCls: CstId = moFindChildRule(arena, ch, CST_R_CLASS_DEFINITION);
        if (subCls >= 0) {
          indexWalk(tbl, subCls, clsId, qNameId, ch, resourceId);
        } else {
          let cc: CstId = moFindChildRule(arena, ch, CST_R_COMPONENT_CLAUSE);
          if (cc >= 0) {
            let flags: i32 = moCompClauseFlags(arena, cc, ch, isProtected);
            let cList: CstId = moFindChildRule(arena, cc, CST_R_COMPONENT_LIST);
            if (cList >= 0) {
              let cd: CstId = cstFirstChild(arena, cList);
              while (cd >= 0) {
                if (moIsRule(arena, cd, CST_R_COMPONENT_DECLARATION)) {
                  let nameNId: CstId = moDeclNameNode(arena, cd);
                  if (nameNId >= 0) {
                    let cdN: CstNode = cstNode(arena, cd);
                    let np: usize = cstTextPtr(arena, nameNId);
                    let nl: i32 = cstTextLen(arena, nameNId);
                    let wsSymId: i32 = tbl.nextWsSymId;
                    tbl.nextWsSymId += 1;
                    wsUpsertSymbol(
                      tbl.wsPtr,
                      wsSymId,
                      clsId + 1,
                      WS_DOMAIN_MODELICA,
                      resourceId,
                      2,
                      cdN.start,
                      cdN.end,
                      np,
                      nl,
                      np,
                      nl,
                      flags,
                      QUERY_DUR_LOW
                    );
                  }
                }
                cd = cstNextSibling(arena, cd);
              }
            }
          }
        }
      }
    }
    ch = cstNextSibling(arena, ch);
  }
}

fn indexWalk(
  tbl: MoClassTable,
  nodeId: CstId,
  parentClassId: ClassId,
  parentQNameId: NameId,
  parentHolderId: CstId,
  resourceId: i32
): void {
  if (nodeId < 0) return;
  let arena: CstArena = tbl.arena;
  let n: CstNode = cstNode(arena, nodeId);
  if (n.firstChild < 0) return;

  if (n.kind == CST_R_PROGRAM) {
    let curWithinClsId: ClassId = CLASS_NONE;
    let curWithinQNameId: NameId = NAME_NONE;
    let ch: CstId = n.firstChild;
    while (ch >= 0) {
      let cn: CstNode = cstNode(arena, ch);
      if (cn.firstChild >= 0 && cn.kind == CST_R_WITHIN_CLAUSE) {
        let wNameId: CstId = moFindChildRule(arena, ch, CST_R_NAME);
        if (wNameId < 0) {
          curWithinClsId = CLASS_NONE;
          curWithinQNameId = NAME_NONE;
        } else {
          let wp: usize = cstTextPtr(arena, wNameId);
          let wl: i32 = cstTextLen(arena, wNameId);
          if (wl > 1 && load<u8>(wp) == (46 as u8)) { wp += 1; wl -= 1; }
          if (wl <= 0) {
            curWithinClsId = CLASS_NONE;
            curWithinQNameId = NAME_NONE;
          } else {
            curWithinClsId = ensureWithinPackageChain(tbl, wp, wl, cstStart(arena, wNameId), resourceId);
            let wce: MoClassEntry = moClassEntry(tbl, curWithinClsId);
            curWithinQNameId = (wce as usize) != 0 ? wce.qNameId : NAME_NONE;
          }
        }
      } else if (cn.firstChild >= 0 && cn.kind == CST_R_TOP_CLASS) {
        let topCls: CstId = moFindChildRule(arena, ch, CST_R_CLASS_DEFINITION);
        if (topCls >= 0) indexWalk(tbl, topCls, curWithinClsId, curWithinQNameId, ch, resourceId);
      }
      ch = cn.nextSibling;
    }
    return;
  }

  if (n.kind == CST_R_CLASS_DEFINITION) {
    let idNodeId: CstId = moClassNameNode(arena, nodeId);
    if (idNodeId >= 0) {
      let kindFlags: ClassFlags = moClassKindFlags(arena, nodeId, parentHolderId);
      let namePtr: usize = cstTextPtr(arena, idNodeId);
      let nameLen: i32 = cstTextLen(arena, idNodeId);
      let nameId: NameId = stringInternerIntern(tbl.internerPtr, namePtr, nameLen);
      let qNameId: NameId = nameId;
      if (parentQNameId >= 0) {
        qNameId = internJoinDot(
          tbl.internerPtr,
          stringInternerPtr(tbl.internerPtr, parentQNameId),
          stringInternerLen(tbl.internerPtr, parentQNameId),
          namePtr,
          nameLen
        );
      }
      let existingCls: ClassId = hashMapU64Get(tbl.byParentNameMap, pairKey(parentClassId, nameId), -1 as i64) as ClassId;
      let clsId: ClassId = CLASS_NONE;
      let shouldUpsertSym: bool = true;
      if (existingCls >= 0) {
        let isSynth: bool = hashMapU64Get(tbl.synthMap, existingCls as u64, 0 as i64) != 0;
        let exCe: MoClassEntry = moClassEntry(tbl, existingCls);
        if ((exCe as usize) != 0) {
          let isPkgMerge: bool = (kindFlags & 255) == MO_CLS_PACKAGE || (exCe.kindFlags & 255) == MO_CLS_PACKAGE;
          if (isSynth || isPkgMerge) {
            clsId = existingCls;
            if (isSynth || (!moClassHasBody(arena, exCe.cstNodeId) && moClassHasBody(arena, nodeId))) {
              exCe.cstNodeId = nodeId;
              exCe.kindFlags = kindFlags;
              hashMapU64Set(tbl.synthMap, existingCls as u64, 0 as i64);
            } else {
              shouldUpsertSym = false;
            }
          }
        }
      }
      if (clsId < 0) {
        clsId = addClassEntry(tbl, nodeId, nameId, qNameId, parentClassId, kindFlags);
      }
      if (shouldUpsertSym) {
        let wsSymId: i32 = tbl.nextWsSymId;
        tbl.nextWsSymId += 1;
        wsUpsertSymbol(
          tbl.wsPtr,
          wsSymId,
          parentClassId + 1,
          WS_DOMAIN_MODELICA,
          resourceId,
          1,
          n.start,
          n.end,
          namePtr,
          nameLen,
          stringInternerPtr(tbl.internerPtr, qNameId),
          stringInternerLen(tbl.internerPtr, qNameId),
          kindFlags,
          QUERY_DUR_LOW
        );
      }

      let spec: CstId = moClassSpec(arena, nodeId);
      if (spec >= 0) {
        if (moIsRule(arena, spec, CST_R_SHORT_CLASS_SPECIFIER)) {
          let tgtId: CstId = moFindChildRule(arena, spec, CST_R_TYPE_SPECIFIER);
          if (tgtId >= 0) {
            let tPtr: usize = cstTextPtr(arena, tgtId);
            let tLen: i32 = cstTextLen(arena, tgtId);
            if (tLen > 1 && load<u8>(tPtr) == (46 as u8)) { tPtr += 1; tLen -= 1; }
            if (tLen > 0) {
              let tgtSymId: NameId = stringInternerIntern(tbl.internerPtr, tPtr, tLen);
              hashMapU64Set(tbl.importMap, pairKey(parentClassId, nameId), tgtSymId as i64);
            }
          }
        }
        let comp: CstId = moClassComposition(arena, nodeId);
        if (comp >= 0) {
          let cCh: CstId = cstFirstChild(arena, comp);
          while (cCh >= 0) {
            let cn: CstNode = cstNode(arena, cCh);
            if (cn.firstChild >= 0) {
              if (cn.kind == CST_R_ELEMENT_LIST) {
                indexElementList(tbl, cCh, clsId, qNameId, 0, resourceId);
              } else if (cn.kind == CST_R_COMP_SECTION) {
                let subEl: CstId = moFindChildRule(arena, cCh, CST_R_ELEMENT_LIST);
                if (subEl >= 0) {
                  let protFlag: i32 = moHasChildTok(arena, cCh, TOK_KW_PROTECTED) ? MO_PFX_PROTECTED : 0;
                  indexElementList(tbl, subEl, clsId, qNameId, protFlag, resourceId);
                }
              }
            }
            cCh = cn.nextSibling;
          }
        }
      }
    }
    return;
  }

  if (n.kind == CST_R_IMPORT_CLAUSE) {
    let sufId: CstId = moFindChildRule(arena, nodeId, CST_R_IMPORT_SUFFIX);
    let tgtNameId: CstId = moFindChildRule(arena, nodeId, CST_R_NAME);
    let aliasTokId: CstId = moFindChildTok(arena, nodeId, LEX_IDENT);

    if (tgtNameId >= 0) {
      let tPtr: usize = cstTextPtr(arena, tgtNameId);
      let tLen: i32 = cstTextLen(arena, tgtNameId);
      if (tLen > 1 && load<u8>(tPtr) == (46 as u8)) { tPtr += 1; tLen -= 1; }

      if (sufId >= 0) {
        let ilId: CstId = moFindChildRule(arena, sufId, CST_R_IMPORT_LIST);
        if (ilId >= 0) {
          let itemTok: CstId = cstFirstChild(arena, ilId);
          while (itemTok >= 0) {
            if (moIsTok(arena, itemTok, LEX_IDENT)) {
              let itP: usize = cstTextPtr(arena, itemTok);
              let itL: i32 = cstTextLen(arena, itemTok);
              if (tLen > 0 && itL > 0) {
                let aId: NameId = stringInternerIntern(tbl.internerPtr, itP, itL);
                let fullId: NameId = internJoinDot(tbl.internerPtr, tPtr, tLen, itP, itL);
                hashMapU64Set(tbl.importMap, pairKey(parentClassId, aId), fullId as i64);
              }
            }
            itemTok = cstNextSibling(arena, itemTok);
          }
          return;
        }
        if (tLen > 0) {
          let pkgQId: NameId = stringInternerIntern(tbl.internerPtr, tPtr, tLen);
          addWildImport(tbl, parentClassId, pkgQId);
        }
        return;
      }

      if (aliasTokId >= 0) {
        let aId: NameId = stringInternerIntern(tbl.internerPtr, cstTextPtr(arena, aliasTokId), cstTextLen(arena, aliasTokId));
        let fullId: NameId = stringInternerIntern(tbl.internerPtr, tPtr, tLen);
        hashMapU64Set(tbl.importMap, pairKey(parentClassId, aId), fullId as i64);
      } else if (tLen > 0) {
        let lastDot: i32 = -1;
        for (let k: i32 = 0; k < tLen; k += 1) {
          if (load<u8>(tPtr + (k as usize)) == (46 as u8)) lastDot = k;
        }
        let aliasPtr: usize = lastDot >= 0 ? tPtr + ((lastDot + 1) as usize) : tPtr;
        let aliasLen: i32 = lastDot >= 0 ? tLen - (lastDot + 1) : tLen;
        if (aliasLen > 0) {
          let aId: NameId = stringInternerIntern(tbl.internerPtr, aliasPtr, aliasLen);
          let fullId: NameId = stringInternerIntern(tbl.internerPtr, tPtr, tLen);
          hashMapU64Set(tbl.importMap, pairKey(parentClassId, aId), fullId as i64);
        }
      }
    }
    return;
  }
}

export fn moIndexProgram(arena: CstArena, rootId: CstId): MoClassTable {
  let tbl: MoClassTable = moClassTableNew(arena);
  let resId: i32 = 1;
  wsRegisterDocument(tbl.wsPtr, resId, arena.srcPtr, arena.srcLen, arena as usize, rootId);
  wsBeginResourceUpdate(tbl.wsPtr, resId);
  indexWalk(tbl, rootId, CLASS_NONE, NAME_NONE, CST_NONE, resId);
  wsFinishResourceUpdate(tbl.wsPtr, resId);
  return tbl;
}

export fn moLookupClass(tbl: MoClassTable, scopeClassId: ClassId, namePtr: usize, nameLen: i32): ClassId {
  return moLookupClassDepth(tbl, scopeClassId, namePtr, nameLen, 0);
}

fn lookupExtendsInElList(tbl: MoClassTable, curClsId: ClassId, elListId: CstId, qid: NameId, depth: i32, hasExtOut: ptr<i32>): ClassId {
  if (elListId < 0) return CLASS_NONE;
  let arena: CstArena = tbl.arena;
  let ch: CstId = cstFirstChild(arena, elListId);
  while (ch >= 0) {
    if (moIsRule(arena, ch, CST_R_ELEMENT)) {
      let ext: CstId = moFindChildRule(arena, ch, CST_R_EXTENDS_CLAUSE);
      if (ext >= 0) {
        hasExtOut[0] = 1;
        let ts: CstId = cstField_type(arena as usize, ext);
        if (ts < 0) ts = moFindChildRule(arena, ext, CST_R_TYPE_SPECIFIER);
        if (ts >= 0) {
          let bCls: ClassId = moLookupClassDepth(tbl, curClsId, cstTextPtr(arena, ts), cstTextLen(arena, ts), depth + 1);
          if (bCls >= 0) {
            let hit: i64 = hashMapU64Get(tbl.byParentNameMap, pairKey(bCls, qid), -1 as i64);
            if (hit >= 0) return hit as ClassId;
            let recHit: ClassId = lookupInBaseExtends(tbl, bCls, qid, depth + 1);
            if (recHit >= 0) return recHit;
          }
        }
      }
    }
    ch = cstNextSibling(arena, ch);
  }
  return CLASS_NONE;
}

fn lookupInBaseExtends(tbl: MoClassTable, curClsId: ClassId, qid: NameId, depth: i32): ClassId {
  if (depth > 8 || curClsId < 0) return CLASS_NONE;
  let hasExtFlag: i64 = hashMapU64Get(tbl.hasExtendsMap, curClsId as u64, 0 as i64);
  if (hasExtFlag == 1) return CLASS_NONE;
  let extKey: u64 = pairKey(curClsId, qid);
  let cached: i64 = hashMapU64Get(tbl.extLookupCache, extKey, 0 as i64);
  if (cached == -2) return CLASS_NONE;
  if (cached > 0) return (cached - 2) as ClassId;

  let ce: MoClassEntry = moClassEntry(tbl, curClsId);
  if ((ce as usize) == 0 || ce.cstNodeId < 0) {
    hashMapU64Set(tbl.hasExtendsMap, curClsId as u64, 1 as i64);
    return CLASS_NONE;
  }
  let arena: CstArena = tbl.arena;
  let comp: CstId = moClassComposition(arena, ce.cstNodeId);
  if (comp < 0) {
    hashMapU64Set(tbl.hasExtendsMap, curClsId as u64, 1 as i64);
    return CLASS_NONE;
  }
  hashMapU64Set(tbl.extLookupCache, extKey, -2 as i64);
  let mark: usize = scratchMark();
  let hasExtBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
  hasExtBox[0] = 0;
  let res: ClassId = CLASS_NONE;
  let ch: CstId = cstFirstChild(arena, comp);
  while (ch >= 0) {
    let cn: CstNode = cstNode(arena, ch);
    if (cn.firstChild >= 0) {
      if (cn.kind == CST_R_ELEMENT_LIST) {
        let hit: ClassId = lookupExtendsInElList(tbl, curClsId, ch, qid, depth, hasExtBox);
        if (hit >= 0) { res = hit; break; }
      } else if (cn.kind == CST_R_COMP_SECTION) {
        let subEl: CstId = moFindChildRule(arena, ch, CST_R_ELEMENT_LIST);
        let hit: ClassId = lookupExtendsInElList(tbl, curClsId, subEl, qid, depth, hasExtBox);
        if (hit >= 0) { res = hit; break; }
      }
    }
    ch = cn.nextSibling;
  }
  let foundExt: i32 = hasExtBox[0];
  scratchReset(mark);
  if (hasExtFlag == 0) {
    hashMapU64Set(tbl.hasExtendsMap, curClsId as u64, (foundExt != 0 ? 2 : 1) as i64);
  }
  if (foundExt != 0 && (res >= 0 || depth <= 1)) {
    hashMapU64Set(tbl.extLookupCache, extKey, (res + 2) as i64);
  } else {
    hashMapU64Set(tbl.extLookupCache, extKey, 0 as i64);
  }
  return res;
}

fn matchWildImportInScope(tbl: MoClassTable, scopeId: ClassId, np: usize, nl: i32, qid: NameId): ClassId {
  let wi: i32 = (hashMapU64Get(tbl.wildHeadMap, scopeId as u64, 0 as i64) as i32) - 1;
  while (wi >= 0) {
    let pkgQId: NameId = tbl.wildPkgPtr[wi];
    let fullId: NameId = internJoinDot(
      tbl.internerPtr,
      stringInternerPtr(tbl.internerPtr, pkgQId),
      stringInternerLen(tbl.internerPtr, pkgQId),
      np,
      nl
    );
    let wCls: i64 = hashMapU64Get(tbl.byQNameMap, fullId as u64, -1 as i64);
    if (wCls >= 0) return wCls as ClassId;
    let pkgCls: i64 = hashMapU64Get(tbl.byQNameMap, pkgQId as u64, -1 as i64);
    if (pkgCls >= 0) {
      let pkgMbr: i64 = hashMapU64Get(tbl.byParentNameMap, pairKey(pkgCls as i32, qid), -1 as i64);
      if (pkgMbr >= 0) return pkgMbr as ClassId;
    }
    wi = tbl.wildNextPtr[wi];
  }
  return CLASS_NONE;
}

fn matchWildPrefixInScope(tbl: MoClassTable, scopeId: ClassId, np: usize, dotIdx: i32): i64 {
  let wi: i32 = (hashMapU64Get(tbl.wildHeadMap, scopeId as u64, 0 as i64) as i32) - 1;
  while (wi >= 0) {
    let pkgQId: NameId = tbl.wildPkgPtr[wi];
    let fullPfxId: NameId = internJoinDot(
      tbl.internerPtr,
      stringInternerPtr(tbl.internerPtr, pkgQId),
      stringInternerLen(tbl.internerPtr, pkgQId),
      np,
      dotIdx
    );
    if (hashMapU64Get(tbl.byQNameMap, fullPfxId as u64, -1 as i64) >= 0) {
      return fullPfxId as i64;
    }
    wi = tbl.wildNextPtr[wi];
  }
  return -1 as i64;
}

fn lookupMemberInClassPath(tbl: MoClassTable, clsId: ClassId, restPtr: usize, restLen: i32, depth: i32): ClassId {
  if (depth > 8 || clsId < 0 || restLen <= 0) return CLASS_NONE;
  let rCls: ClassId = moResolveClassAliasDepth(tbl, clsId, depth + 1);
  let dotPos: i32 = -1;
  for (let i: i32 = 0; i < restLen; i += 1) {
    if (load<u8>(restPtr + (i as usize)) == (46 as u8)) { dotPos = i; break; }
  }
  let segLen: i32 = dotPos >= 0 ? dotPos : restLen;
  if (segLen <= 0) return CLASS_NONE;
  let segId: NameId = stringInternerIntern(tbl.internerPtr, restPtr, segLen);
  let nextCls: ClassId = CLASS_NONE;
  let hit: i64 = hashMapU64Get(tbl.byParentNameMap, pairKey(rCls, segId), -1 as i64);
  if (hit >= 0) {
    nextCls = hit as ClassId;
  } else {
    let extHit: ClassId = lookupInBaseExtends(tbl, rCls, segId, depth + 1);
    if (extHit >= 0) {
      nextCls = extHit;
    } else {
      let impQId: i64 = hashMapU64Get(tbl.importMap, pairKey(rCls, segId), -1 as i64);
      if (impQId >= 0) {
        let impCls: i64 = hashMapU64Get(tbl.byQNameMap, impQId as u64, -1 as i64);
        if (impCls >= 0) nextCls = impCls as ClassId;
        else nextCls = moLookupClassDepth(tbl, CLASS_NONE, stringInternerPtr(tbl.internerPtr, impQId as NameId), stringInternerLen(tbl.internerPtr, impQId as NameId), depth + 1);
      }
    }
  }
  if (nextCls < 0) return CLASS_NONE;
  if (dotPos < 0) return nextCls;
  return lookupMemberInClassPath(tbl, nextCls, restPtr + ((dotPos + 1) as usize), restLen - dotPos - 1, depth + 1);
}

fn moLookupClassDepth(tbl: MoClassTable, scopeClassId: ClassId, namePtr: usize, nameLen: i32, depth: i32): ClassId {
  if ((tbl as usize) == 0 || depth > 8 || nameLen <= 0) return CLASS_NONE;
  let np: usize = namePtr;
  let nl: i32 = nameLen;
  let hadLeadingDot: bool = false;
  if (nl > 1 && load<u8>(np) == (46 as u8)) {
    hadLeadingDot = true;
    np += 1;
    nl -= 1;
  }
  let qid: NameId = stringInternerIntern(tbl.internerPtr, np, nl);
  if (hadLeadingDot) {
    let qHit: i64 = hashMapU64Get(tbl.byQNameMap, qid as u64, -1 as i64);
    return qHit >= 0 ? (qHit as ClassId) : CLASS_NONE;
  }

  let cacheKey: u64 = pairKey(scopeClassId, qid);
  let cached: i64 = hashMapU64Get(tbl.lookupCache, cacheKey, 0 as i64);
  if (cached == -2) return CLASS_NONE;
  if (cached > 0) return (cached - 2) as ClassId;
  hashMapU64Set(tbl.lookupCache, cacheKey, -2 as i64);

  let res: ClassId = CLASS_NONE;
  let cur: ClassId = scopeClassId;
  let hitEncapsulated: bool = false;
  while (cur >= 0) {
    let hit: i64 = hashMapU64Get(tbl.byParentNameMap, pairKey(cur, qid), -1 as i64);
    if (hit >= 0) { res = hit as ClassId; break; }
    let impQId: i64 = hashMapU64Get(tbl.importMap, pairKey(cur, qid), -1 as i64);
    if (impQId >= 0) {
      let impCls: i64 = hashMapU64Get(tbl.byQNameMap, impQId as u64, -1 as i64);
      if (impCls >= 0) { res = impCls as ClassId; break; }
      let recImp: ClassId = moLookupClassDepth(
        tbl,
        CLASS_NONE,
        stringInternerPtr(tbl.internerPtr, impQId as NameId),
        stringInternerLen(tbl.internerPtr, impQId as NameId),
        depth + 1
      );
      if (recImp >= 0) { res = recImp; break; }
    }
    let wildHit: ClassId = matchWildImportInScope(tbl, cur, np, nl, qid);
    if (wildHit >= 0) { res = wildHit; break; }
    let extHit: ClassId = lookupInBaseExtends(tbl, cur, qid, depth + 1);
    if (extHit >= 0) { res = extHit; break; }

    let ce: MoClassEntry = moClassEntry(tbl, cur);
    if ((ce as usize) == 0 || (ce.kindFlags & MO_CLS_ENCAPSULATED_FLAG) != 0) {
      hitEncapsulated = true;
      break;
    }
    cur = ce.parentClassId;
  }

  if (res < 0 && !hitEncapsulated) {
    let topDirectHit: i64 = hashMapU64Get(tbl.byParentNameMap, pairKey(-1, qid), -1 as i64);
    if (topDirectHit >= 0) res = topDirectHit as ClassId;
  }

  if (res < 0 && !hitEncapsulated) {
    let topImpQId: i64 = hashMapU64Get(tbl.importMap, pairKey(-1, qid), -1 as i64);
    if (topImpQId >= 0) {
      let topImpCls: i64 = hashMapU64Get(tbl.byQNameMap, topImpQId as u64, -1 as i64);
      if (topImpCls >= 0) res = topImpCls as ClassId;
    }
  }

  // Resolve dotted alias prefix (`SI.Voltage` where `SI` maps to `Units.SI` -> lookup `Units.SI.Voltage`)
  if (res < 0) {
    let dotIdx: i32 = -1;
    for (let i: i32 = 0; i < nl; i += 1) {
      if (load<u8>(np + (i as usize)) == (46 as u8)) { dotIdx = i; break; }
    }
    if (dotIdx > 0 && dotIdx + 1 < nl) {
      let pfxId: NameId = stringInternerIntern(tbl.internerPtr, np, dotIdx);
      let mappedQId: i64 = -1 as i64;
      let mappedCls: ClassId = CLASS_NONE;
      let sc: ClassId = scopeClassId;
      while (sc >= 0 && mappedQId < 0) {
        mappedQId = hashMapU64Get(tbl.importMap, pairKey(sc, pfxId), -1 as i64);
        if (mappedQId < 0) {
          let pCls: i64 = hashMapU64Get(tbl.byParentNameMap, pairKey(sc, pfxId), -1 as i64);
          if (pCls >= 0) {
            let rPCls: ClassId = moResolveClassAliasDepth(tbl, pCls as ClassId, depth + 1);
            mappedCls = rPCls;
            let rCe: MoClassEntry = moClassEntry(tbl, rPCls);
            if ((rCe as usize) != 0) mappedQId = rCe.qNameId as i64;
          }
        }
        if (mappedQId < 0) {
          mappedQId = matchWildPrefixInScope(tbl, sc, np, dotIdx);
        }
        if (mappedQId < 0) {
          let extPfx: ClassId = lookupInBaseExtends(tbl, sc, pfxId, depth + 1);
          if (extPfx >= 0) {
            let rExt: ClassId = moResolveClassAliasDepth(tbl, extPfx, depth + 1);
            mappedCls = rExt;
            let rCe: MoClassEntry = moClassEntry(tbl, rExt);
            if ((rCe as usize) != 0) mappedQId = rCe.qNameId as i64;
          }
        }
        if (mappedQId >= 0) break;
        let sce: MoClassEntry = moClassEntry(tbl, sc);
        if ((sce as usize) == 0 || (sce.kindFlags & MO_CLS_ENCAPSULATED_FLAG) != 0) break;
        sc = sce.parentClassId;
      }
      if (mappedQId < 0 && !hitEncapsulated) mappedQId = hashMapU64Get(tbl.importMap, pairKey(-1, pfxId), -1 as i64);
      if (mappedQId < 0 && !hitEncapsulated) {
        let topPfxCls: i64 = hashMapU64Get(tbl.byParentNameMap, pairKey(-1, pfxId), -1 as i64);
        if (topPfxCls >= 0) {
          let rTop: ClassId = moResolveClassAliasDepth(tbl, topPfxCls as ClassId, depth + 1);
          mappedCls = rTop;
          let rCe: MoClassEntry = moClassEntry(tbl, rTop);
          if ((rCe as usize) != 0) mappedQId = rCe.qNameId as i64;
        }
      }
      if (mappedCls < 0 && mappedQId >= 0) {
        let qCls: i64 = hashMapU64Get(tbl.byQNameMap, mappedQId as u64, -1 as i64);
        if (qCls >= 0) mappedCls = qCls as ClassId;
        else mappedCls = moLookupClassDepth(tbl, scopeClassId, stringInternerPtr(tbl.internerPtr, mappedQId as NameId), stringInternerLen(tbl.internerPtr, mappedQId as NameId), depth + 1);
      }
      if (mappedCls >= 0) {
        let memHit: ClassId = lookupMemberInClassPath(tbl, mappedCls, np + ((dotIdx + 1) as usize), nl - dotIdx - 1, depth + 1);
        if (memHit >= 0) res = memHit;
      }
      if (res < 0 && mappedQId >= 0) {
        let mark: usize = scratchMark();
        let mPtr: usize = stringInternerPtr(tbl.internerPtr, mappedQId as NameId);
        let mLen: i32 = stringInternerLen(tbl.internerPtr, mappedQId as NameId);
        let sufLen: i32 = nl - dotIdx;
        let qb: usize = scratchAlloc(mLen + sufLen);
        if (mLen > 0) memory.copy(qb, mPtr, mLen);
        if (sufLen > 0) memory.copy(qb + (mLen as usize), np + (dotIdx as usize), sufLen);
        if (mLen + sufLen != nl || !stdSliceEq(qb, mLen + sufLen, np, nl)) {
          let resolved: ClassId = moLookupClassDepth(tbl, scopeClassId, qb, mLen + sufLen, depth + 1);
          if (resolved >= 0) res = resolved;
        }
        scratchReset(mark);
      }
      if (res < 0 && !hitEncapsulated) {
        let qHit: i64 = hashMapU64Get(tbl.byQNameMap, qid as u64, -1 as i64);
        if (qHit >= 0) res = qHit as ClassId;
      }
    }
  }

  if (res < 0 && !hitEncapsulated) {
    let topHit: i64 = hashMapU64Get(tbl.byParentNameMap, pairKey(-1, qid), -1 as i64);
    if (topHit >= 0) {
      res = topHit as ClassId;
    } else {
      res = hashMapU64Get(tbl.byNameMap, qid as u64, -1 as i64) as ClassId;
    }
  }

  if (res >= 0 || depth == 0) {
    hashMapU64Set(tbl.lookupCache, cacheKey, (res + 2) as i64);
  } else {
    hashMapU64Set(tbl.lookupCache, cacheKey, 0 as i64);
  }
  return res;
}

fn moResolveClassAliasDepth(tbl: MoClassTable, classId: ClassId, depth: i32): ClassId {
  if ((tbl as usize) == 0 || classId < 0 || depth > 8) return classId;
  let cached: i64 = hashMapU64Get(tbl.aliasCache, classId as u64, 0 as i64);
  if (cached == -2) return classId;
  if (cached > 0) return (cached - 1) as ClassId;

  hashMapU64Set(tbl.aliasCache, classId as u64, -2 as i64);
  let cur: ClassId = classId;
  let arena: CstArena = tbl.arena;
  for (let d: i32 = 0; d < 8 && cur >= 0; d += 1) {
    let ce: MoClassEntry = moClassEntry(tbl, cur);
    if ((ce as usize) == 0) break;
    let spec: CstId = moClassSpec(arena, ce.cstNodeId);
    if (spec < 0 || !moIsRule(arena, spec, CST_R_SHORT_CLASS_SPECIFIER)) break;
    if (moHasChildTok(arena, spec, TOK_KW_ENUMERATION)) break;
    let extTarget: CstId = moFindChildRule(arena, spec, CST_R_TYPE_SPECIFIER);
    if (extTarget < 0) break;
    let nextCls: ClassId = moLookupClassDepth(tbl, cur, cstTextPtr(arena, extTarget), cstTextLen(arena, extTarget), depth + 1);
    if (nextCls < 0 || nextCls == cur) break;
    if (hashMapU64Get(tbl.aliasCache, nextCls as u64, 0 as i64) == -2) break;
    cur = nextCls;
  }
  hashMapU64Set(tbl.aliasCache, classId as u64, (cur + 1) as i64);
  return cur;
}

export fn moResolveClassAlias(tbl: MoClassTable, classId: ClassId): ClassId {
  return moResolveClassAliasDepth(tbl, classId, 0);
}

export fn moClassIsEncapsulated(tbl: MoClassTable, classId: ClassId): bool {
  let ce: MoClassEntry = moClassEntry(tbl, classId);
  return (ce as usize) != 0 && (ce.kindFlags & MO_CLS_ENCAPSULATED_FLAG) != 0;
}

export fn moClassIsOperator(tbl: MoClassTable, classId: ClassId): bool {
  let ce: MoClassEntry = moClassEntry(tbl, classId);
  return (ce as usize) != 0 && (ce.kindFlags & MO_CLS_OPERATOR_FLAG) != 0;
}

export fn moIsEnumClass(tbl: MoClassTable, classId: ClassId): bool {
  let rc: ClassId = moResolveClassAlias(tbl, classId);
  let ce: MoClassEntry = moClassEntry(tbl, rc);
  if ((ce as usize) == 0) return false;
  let arena: CstArena = tbl.arena;
  let spec: CstId = moClassSpec(arena, ce.cstNodeId);
  return spec >= 0 && moIsRule(arena, spec, CST_R_SHORT_CLASS_SPECIFIER) && moHasChildTok(arena, spec, TOK_KW_ENUMERATION);
}

export fn moIsExpandableConnector(tbl: MoClassTable, classId: ClassId): bool {
  let rc: ClassId = moResolveClassAlias(tbl, classId);
  let ce: MoClassEntry = moClassEntry(tbl, rc);
  return (ce as usize) != 0 && (ce.kindFlags & MO_CLS_EXPANDABLE_FLAG) != 0;
}

export fn moIsConnectorClass(tbl: MoClassTable, classId: ClassId): bool {
  let rc: ClassId = moResolveClassAlias(tbl, classId);
  let ce: MoClassEntry = moClassEntry(tbl, rc);
  return (ce as usize) != 0 && (ce.kindFlags & 255) == MO_CLS_CONNECTOR;
}

export fn moIsRecordClass(tbl: MoClassTable, classId: ClassId): bool {
  let rc: ClassId = moResolveClassAlias(tbl, classId);
  let ce: MoClassEntry = moClassEntry(tbl, rc);
  return (ce as usize) != 0 && (ce.kindFlags & 255) == MO_CLS_RECORD;
}

export fn moResolveImportAliasSlice(
  tbl: MoClassTable,
  scopeClassId: ClassId,
  np: usize,
  nl: i32,
  outPtrBox: ptr<usize>,
  outLenBox: ptr<i32>
): bool {
  if ((tbl as usize) == 0 || nl <= 0) return false;
  let qid: NameId = stringInternerIntern(tbl.internerPtr, np, nl);
  let cur: ClassId = scopeClassId;
  let hitEnc: bool = false;
  while (cur >= 0) {
    let impQId: i64 = hashMapU64Get(tbl.importMap, pairKey(cur, qid), -1 as i64);
    if (impQId >= 0) {
      outPtrBox[0] = stringInternerPtr(tbl.internerPtr, impQId as NameId);
      outLenBox[0] = stringInternerLen(tbl.internerPtr, impQId as NameId);
      return true;
    }
    let ce: MoClassEntry = moClassEntry(tbl, cur);
    if ((ce as usize) == 0 || (ce.kindFlags & MO_CLS_ENCAPSULATED_FLAG) != 0) {
      hitEnc = true;
      break;
    }
    cur = ce.parentClassId;
  }
  if (!hitEnc) {
    let topImp: i64 = hashMapU64Get(tbl.importMap, pairKey(-1, qid), -1 as i64);
    if (topImp >= 0) {
      outPtrBox[0] = stringInternerPtr(tbl.internerPtr, topImp as NameId);
      outLenBox[0] = stringInternerLen(tbl.internerPtr, topImp as NameId);
      return true;
    }
  }
  return false;
}

export fn moIsFunctionClass(tbl: MoClassTable, classId: ClassId): bool {
  let rc: ClassId = moResolveClassAlias(tbl, classId);
  let ce: MoClassEntry = moClassEntry(tbl, rc);
  return (ce as usize) != 0 && (ce.kindFlags & 255) == MO_CLS_FUNCTION;
}
