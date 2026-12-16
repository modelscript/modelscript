// SPDX-License-Identifier: AGPL-3.0-or-later
// Polyglot Modelica Import Adapter:
// - Extracts structural class/extends/component/connector ontology via GLR + MoClassTable
// - Flattens primary or target Modelica class to DAEBuilder + OntologyModel bundle

import { scratchAlloc, scratchMark, scratchReset } from "../../stage0/arena";
import { stdAlloc } from "../../std/alloc/arena";
import { diagBufCount } from "../../std/text/buf";
import { stringInternerLen, stringInternerPtr } from "../../std/text/interner";
import { DaeBuilder } from "../../std/dae/dae-builder";
import { ontoAddFact, ontoAddSubClass, ontoClassify, ontoDynamicNew, ontoFindSymbol, ontoIntern } from "../../std/formal/ontology";
import { LANG_MODELICA, PolyglotImportResult, polyglotResultNew } from "../../std/interop/polyglot-types";
import { CstArena } from "../../dsl/linear-cst";
import {
  CLASS_NONE,
  ClassFlags,
  ClassId,
  ClassSections,
  CompFlags,
  CST_NONE,
  cstFirstChild,
  CstId,
  cstNextSibling,
  cstTextLen,
  cstTextPtr,
} from "./types";
import {
  CST_R_COMPONENT_CLAUSE,
  CST_R_COMPONENT_DECLARATION,
  CST_R_COMPONENT_LIST,
  CST_R_ELEMENT,
  CST_R_EXTENDS_CLAUSE,
  CST_R_SHORT_CLASS_SPECIFIER,
  CST_R_TYPE_SPECIFIER,
  cstField_type,
  TOK_KW_ENUMERATION,
} from "./glr-tables";
import {
  MO_CLS_BLOCK,
  MO_CLS_CONNECTOR,
  MO_CLS_FUNCTION,
  MO_CLS_MODEL,
  MO_CLS_PACKAGE,
  MO_CLS_PARTIAL_FLAG,
  MO_CLS_RECORD,
  MO_PFX_FLOW,
  MO_PFX_STREAM,
  moClassSpec,
  moCollectClassSections,
  moCompClauseFlags,
  moCompClauseType,
  moDeclNameNode,
  moFindChildRule,
  moHasChildTok,
  moIsRule,
  moParseProgram,
} from "./cst-helpers";
import {
  MoClassEntry,
  moClassEntry,
  MoClassTable,
  moIndexProgram,
  moIsConnectorClass,
  moLookupClass,
} from "./indexer";
import { moFlattenClass } from "./flattener/flattener";
import { MO_ARRAY_SCALARIZE } from "./flattener/state";

function mapKindToBaseSym(
  kindFlags: ClassFlags,
  idModelicaClass: i32,
  idModel: i32,
  idBlock: i32,
  idConnector: i32,
  idRecord: i32,
  idPackage: i32,
  idFunction: i32
): i32 {
  let baseKind: ClassFlags = kindFlags & 255;
  if (baseKind == MO_CLS_MODEL) return idModel;
  if (baseKind == MO_CLS_BLOCK) return idBlock;
  if (baseKind == MO_CLS_CONNECTOR) return idConnector;
  if (baseKind == MO_CLS_RECORD) return idRecord;
  if (baseKind == MO_CLS_PACKAGE) return idPackage;
  if (baseKind == MO_CLS_FUNCTION) return idFunction;
  return idModelicaClass;
}

function findPrimaryClass(tbl: MoClassTable): ClassId {
  if ((tbl as usize) == 0 || tbl.classCount <= 0) return CLASS_NONE;
  // 1. Non-partial model or block
  for (let i: i32 = 0; i < tbl.classCount; i += 1) {
    let ce: MoClassEntry = moClassEntry(tbl, i);
    if ((ce as usize) == 0) continue;
    let baseKind: ClassFlags = ce.kindFlags & 255;
    if ((baseKind == MO_CLS_MODEL || baseKind == MO_CLS_BLOCK) && (ce.kindFlags & MO_CLS_PARTIAL_FLAG) == 0) {
      return i;
    }
  }
  // 2. Any model or block (including partial)
  for (let i: i32 = 0; i < tbl.classCount; i += 1) {
    let ce: MoClassEntry = moClassEntry(tbl, i);
    if ((ce as usize) == 0) continue;
    let baseKind: ClassFlags = ce.kindFlags & 255;
    if (baseKind == MO_CLS_MODEL || baseKind == MO_CLS_BLOCK) {
      return i;
    }
  }
  // 3. Any non-package class
  for (let i: i32 = 0; i < tbl.classCount; i += 1) {
    let ce: MoClassEntry = moClassEntry(tbl, i);
    if ((ce as usize) == 0) continue;
    if ((ce.kindFlags & 255) != MO_CLS_PACKAGE) {
      return i;
    }
  }
  // 4. Fallback to first indexed class
  return 0;
}

function linkSuperTypeRef(
  ontoPtr: usize,
  tbl: MoClassTable,
  scopeClsId: ClassId,
  clsSymId: i32,
  kindSymId: i32,
  clsSymIds: ptr<i32>,
  typeNodeId: CstId
): bool {
  if (typeNodeId < 0) return false;
  let arena: CstArena = tbl.arena;
  let bPtr: usize = cstTextPtr(arena, typeNodeId);
  let bLen: i32 = cstTextLen(arena, typeNodeId);
  if (bLen > 1 && load<u8>(bPtr) == (46 as u8)) {
    bPtr += 1;
    bLen -= 1;
  }
  if (bLen <= 0) return false;

  let baseClsId: ClassId = moLookupClass(tbl, scopeClsId, bPtr, bLen);
  let baseSymId: i32 = -1;
  if (baseClsId >= 0) {
    baseSymId = clsSymIds[baseClsId];
  } else {
    let alreadyKnown: bool = ontoFindSymbol(ontoPtr, bPtr, bLen) > 0;
    baseSymId = ontoIntern(ontoPtr, bPtr, bLen);
    if (baseSymId > 0 && !alreadyKnown) {
      ontoAddSubClass(ontoPtr, baseSymId, kindSymId);
    }
  }

  if (baseSymId > 0 && baseSymId != clsSymId) {
    ontoAddSubClass(ontoPtr, clsSymId, baseSymId);
    return true;
  }
  return false;
}

export fn moExtractOntology(srcPtr: usize, srcLen: i32): usize {
  let ontoPtr: usize = ontoDynamicNew();

  // Base Modelica taxonomy classes
  let idModelicaClass: i32 = ontoIntern(ontoPtr, "ModelicaClass" as usize, 13);
  let idModel: i32 = ontoIntern(ontoPtr, "Model" as usize, 5);
  let idBlock: i32 = ontoIntern(ontoPtr, "Block" as usize, 5);
  let idConnector: i32 = ontoIntern(ontoPtr, "Connector" as usize, 9);
  let idRecord: i32 = ontoIntern(ontoPtr, "Record" as usize, 6);
  let idPackage: i32 = ontoIntern(ontoPtr, "Package" as usize, 7);
  let idFunction: i32 = ontoIntern(ontoPtr, "Function" as usize, 8);
  let idVariable: i32 = ontoIntern(ontoPtr, "Variable" as usize, 8);
  let idFlowVar: i32 = ontoIntern(ontoPtr, "FlowVar" as usize, 7);
  let idStreamVar: i32 = ontoIntern(ontoPtr, "StreamVar" as usize, 9);

  ontoAddSubClass(ontoPtr, idModel, idModelicaClass);
  ontoAddSubClass(ontoPtr, idBlock, idModelicaClass);
  ontoAddSubClass(ontoPtr, idConnector, idModelicaClass);
  ontoAddSubClass(ontoPtr, idRecord, idModelicaClass);
  ontoAddSubClass(ontoPtr, idPackage, idModelicaClass);
  ontoAddSubClass(ontoPtr, idFunction, idModelicaClass);
  ontoAddSubClass(ontoPtr, idFlowVar, idVariable);
  ontoAddSubClass(ontoPtr, idStreamVar, idVariable);

  let idHasComponent: i32 = ontoIntern(ontoPtr, "hasComponent" as usize, 12);
  let idTypeOf: i32 = ontoIntern(ontoPtr, "typeOf" as usize, 6);
  let idIsA: i32 = ontoIntern(ontoPtr, "isA" as usize, 3);

  if (srcPtr == 0 || srcLen <= 0) {
    ontoClassify(ontoPtr);
    return ontoPtr;
  }

  let mark: usize = scratchMark();
  defer scratchReset(mark);
  let rootBox: ptr<CstId> = scratchAlloc(4) as ptr<CstId>;
  let arena: CstArena = moParseProgram(srcPtr, srcLen, rootBox);
  let rootId: CstId = rootBox[0];
  if (rootId < 0) {
    ontoClassify(ontoPtr);
    return ontoPtr;
  }

  let tbl: MoClassTable = moIndexProgram(arena, rootId);
  if (tbl.classCount <= 0) {
    ontoClassify(ontoPtr);
    return ontoPtr;
  }

  let clsSymIds: ptr<i32> = scratchAlloc(tbl.classCount * 4) as ptr<i32>;

  // Pass 1: Intern all indexed class names
  for (let i: i32 = 0; i < tbl.classCount; i += 1) {
    let ce: MoClassEntry = moClassEntry(tbl, i);
    if ((ce as usize) == 0 || ce.qNameId < 0) {
      clsSymIds[i] = -1;
      continue;
    }
    let qp: usize = stringInternerPtr(tbl.internerPtr, ce.qNameId);
    let ql: i32 = stringInternerLen(tbl.internerPtr, ce.qNameId);
    clsSymIds[i] = ql > 0 ? ontoIntern(ontoPtr, qp, ql) : -1;
  }

  // Pass 2: Link extends / short-class inheritance and base Modelica kind taxonomy
  for (let i: i32 = 0; i < tbl.classCount; i += 1) {
    let clsSymId: i32 = clsSymIds[i];
    if (clsSymId <= 0) continue;
    let ce: MoClassEntry = moClassEntry(tbl, i);
    let kindSymId: i32 = mapKindToBaseSym(
      ce.kindFlags,
      idModelicaClass,
      idModel,
      idBlock,
      idConnector,
      idRecord,
      idPackage,
      idFunction
    );
    let hasParent: bool = false;

    let spec: CstId = moClassSpec(arena, ce.cstNodeId);
    if (spec >= 0 && moIsRule(arena, spec, CST_R_SHORT_CLASS_SPECIFIER) && !moHasChildTok(arena, spec, TOK_KW_ENUMERATION)) {
      let shortTs: CstId = moFindChildRule(arena, spec, CST_R_TYPE_SPECIFIER);
      if (linkSuperTypeRef(ontoPtr, tbl, ce.classId, clsSymId, kindSymId, clsSymIds, shortTs)) {
        hasParent = true;
      }
    }

    let sec: ClassSections = moCollectClassSections(arena, ce.cstNodeId, 64);
    for (let li: i32 = 0; li < sec.elCount; li += 1) {
      let ch: CstId = cstFirstChild(arena, sec.elLists[li]);
      while (ch >= 0) {
        if (moIsRule(arena, ch, CST_R_ELEMENT)) {
          let ext: CstId = moFindChildRule(arena, ch, CST_R_EXTENDS_CLAUSE);
          if (ext >= 0) {
            let baseRef: CstId = cstField_type(arena as usize, ext);
            if (baseRef < 0) baseRef = moFindChildRule(arena, ext, CST_R_TYPE_SPECIFIER);
            if (linkSuperTypeRef(ontoPtr, tbl, ce.classId, clsSymId, kindSymId, clsSymIds, baseRef)) {
              hasParent = true;
            }
          }
        }
        ch = cstNextSibling(arena, ch);
      }
    }

    if (!hasParent) {
      ontoAddSubClass(ontoPtr, clsSymId, kindSymId);
    }
  }

  // Pass 3: Extract component / flow / stream / connector facts
  for (let i: i32 = 0; i < tbl.classCount; i += 1) {
    let clsSymId: i32 = clsSymIds[i];
    if (clsSymId <= 0) continue;
    let ce: MoClassEntry = moClassEntry(tbl, i);
    let sec: ClassSections = moCollectClassSections(arena, ce.cstNodeId, 64);
    for (let li: i32 = 0; li < sec.elCount; li += 1) {
      let elCh: CstId = cstFirstChild(arena, sec.elLists[li]);
      while (elCh >= 0) {
        if (moIsRule(arena, elCh, CST_R_ELEMENT)) {
          let cc: CstId = moFindChildRule(arena, elCh, CST_R_COMPONENT_CLAUSE);
          if (cc >= 0) {
            let pfx: CompFlags = moCompClauseFlags(arena, cc, elCh, sec.elProt[li]);
            let typeN: CstId = moCompClauseType(arena, cc);
            let typeSymId: i32 = -1;
            let isConnectorType: bool = false;
            if (typeN >= 0) {
              let tPtr: usize = cstTextPtr(arena, typeN);
              let tLen: i32 = cstTextLen(arena, typeN);
              if (tLen > 1 && load<u8>(tPtr) == (46 as u8)) {
                tPtr += 1;
                tLen -= 1;
              }
              if (tLen > 0) {
                let typeClsId: ClassId = moLookupClass(tbl, ce.classId, tPtr, tLen);
                if (typeClsId >= 0) {
                  typeSymId = clsSymIds[typeClsId];
                  isConnectorType = moIsConnectorClass(tbl, typeClsId);
                } else {
                  typeSymId = ontoIntern(ontoPtr, tPtr, tLen);
                }
              }
            }

            let cList: CstId = moFindChildRule(arena, cc, CST_R_COMPONENT_LIST);
            let cd: CstId = cList >= 0 ? cstFirstChild(arena, cList) : CST_NONE;
            while (cd >= 0) {
              if (moIsRule(arena, cd, CST_R_COMPONENT_DECLARATION)) {
                let nameN: CstId = moDeclNameNode(arena, cd);
                if (nameN >= 0) {
                  let np: usize = cstTextPtr(arena, nameN);
                  let nl: i32 = cstTextLen(arena, nameN);
                  if (nl > 0) {
                    let compSymId: i32 = ontoIntern(ontoPtr, np, nl);
                    if (compSymId > 0) {
                      ontoAddFact(ontoPtr, idHasComponent, clsSymId, compSymId, 0, 1);
                      if (typeSymId > 0) {
                        ontoAddFact(ontoPtr, idTypeOf, compSymId, typeSymId, 0, 1);
                      }
                      if ((pfx & MO_PFX_FLOW) != 0) {
                        ontoAddFact(ontoPtr, idIsA, compSymId, idFlowVar, 0, 1);
                      } else if ((pfx & MO_PFX_STREAM) != 0) {
                        ontoAddFact(ontoPtr, idIsA, compSymId, idStreamVar, 0, 1);
                      } else if (isConnectorType && typeSymId > 0) {
                        ontoAddFact(ontoPtr, idIsA, compSymId, typeSymId, 0, 1);
                      } else {
                        ontoAddFact(ontoPtr, idIsA, compSymId, idVariable, 0, 1);
                      }
                    }
                  }
                }
              }
              cd = cstNextSibling(arena, cd);
            }
          }
        }
        elCh = cstNextSibling(arena, elCh);
      }
    }
  }

  ontoClassify(ontoPtr);
  return ontoPtr;
}

export fn modelicaImportSource(srcPtr: usize, srcLen: i32, targetPtr: usize, targetLen: i32): usize {
  let resPtr: usize = polyglotResultNew(LANG_MODELICA);
  let r: PolyglotImportResult = changetype<PolyglotImportResult>(resPtr);

  let clsPtr: usize = targetPtr;
  let clsLen: i32 = targetLen;

  if ((clsPtr == 0 || clsLen <= 0) && srcPtr != 0 && srcLen > 0) {
    let mark: usize = scratchMark();
    let rootBox: ptr<CstId> = scratchAlloc(4) as ptr<CstId>;
    let arena: CstArena = moParseProgram(srcPtr, srcLen, rootBox);
    let rootId: CstId = rootBox[0];
    if (rootId >= 0) {
      let tbl: MoClassTable = moIndexProgram(arena, rootId);
      let pickedId: ClassId = findPrimaryClass(tbl);
      if (pickedId >= 0) {
        let ce: MoClassEntry = moClassEntry(tbl, pickedId);
        if ((ce as usize) != 0 && ce.qNameId >= 0) {
          let np: usize = stringInternerPtr(tbl.internerPtr, ce.qNameId);
          let nl: i32 = stringInternerLen(tbl.internerPtr, ce.qNameId);
          if (nl > 0) {
            let copy: usize = stdAlloc(nl + 1);
            memory.copy(copy, np, nl);
            store<u8>(copy + (nl as usize), 0 as u8);
            clsPtr = copy;
            clsLen = nl;
          }
        }
      }
    }
    scratchReset(mark);
  }

  if (srcPtr != 0 && srcLen > 0 && clsPtr != 0 && clsLen > 0) {
    r.daePtr = moFlattenClass(srcPtr, srcLen, clsPtr, clsLen, MO_ARRAY_SCALARIZE);
    if (r.daePtr != 0) {
      let db: DaeBuilder = changetype<DaeBuilder>(r.daePtr);
      if (db.diagBufPtr != 0) {
        r.errCount = diagBufCount(db.diagBufPtr);
      }
    }
  } else {
    r.errCount = 1;
  }

  r.ontoPtr = moExtractOntology(srcPtr, srcLen);
  return resPtr;
}
