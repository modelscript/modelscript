// SPDX-License-Identifier: AGPL-3.0-or-later
// Modelica Hierarchical Flattener:
// - Extends & ModEnv inheritance (final, each, redeclare, replaceable)
// - Array-preserving (Shape + DB_EQ_FOR) & scalarizing modes
// - Generic KvMap annotation extraction (Evaluate=true)
// - ConnectGraph conservation & incremental sub-DAE composition (dbComposeInto)

import { LEX_IDENT } from "../../../dsl/automata";
import { KvEntry, kvLookup, KvMap, kvValLen, kvValPtr } from "../../../dsl/kv-extractor";
import { CstArena } from "../../../dsl/linear-cst";
import { scratchAlloc, scratchMark, scratchReset } from "../../../stage0/arena";
import { stdAlloc, stdSliceEq } from "../../../std/alloc/arena";
import { hashMapU64Get, hashMapU64New, hashMapU64Set } from "../../../std/collections/hashmap-u64";
import {
  cgAddPortVar,
  cgBranch,
  cgBuildActualStreamExpr,
  cgBuildInStreamExpr,
  cgConnectScoped,
  cgEmitEquations,
  cgFindVarSlot,
  cgIsRoot,
  cgMarkRoot,
  cgNewPort,
  cgPortDegree,
  ConnectGraph,
} from "../../../std/dae/connect";
import { dbEvalAndPropagateParams } from "../../../std/dae/const-eval";
import {
  DAE_CAUS_INPUT,
  DAE_CAUS_LOCAL,
  DAE_CAUS_OUTPUT,
  DAE_VFLAG_EVALUATE,
  DAE_VFLAG_FINAL,
  DAE_VFLAG_FLOW,
  DAE_VFLAG_INNER,
  DAE_VFLAG_NONE,
  DAE_VFLAG_OUTER,
  DAE_VFLAG_PROTECTED,
  DAE_VFLAG_STREAM,
  DB_EQ_ASSERT,
  DB_EQ_FOR,
  DB_EQ_INITIAL,
  DB_EQ_SIMPLE,
  DB_EQ_WHEN,
  DB_EXPR_BIN,
  DB_EXPR_CALL,
  DB_EXPR_IF,
  DB_EXPR_INT,
  DB_EXPR_NEG,
  DB_EXPR_VAR,
  DB_FN_ASSERT,
  DB_FN_DEF_ACTSTREAM,
  DB_FN_DEF_CARD,
  DB_FN_DEF_INSTREAM,
  DB_FN_DEF_ISROOT,
  DB_FN_REINIT,
  DB_FN_TERMINATE,
  DB_OP_EQ,
  DaeBuilder,
  daeBuilderNew,
  DaeExprRec,
  DaeVarRec,
  dbAddEq,
  dbAddVar,
  dbComposeInto,
  dbExprBin,
  dbExprCall,
  dbExprDer,
  dbExprIf,
  dbExprInt,
  dbExprPtr,
  dbExprReal,
  dbExprVar,
  dbFindVar,
  dbSetVarBind,
  dbSetVarShape,
  dbStrLen,
  dbStrPtr,
  dbVarPtr,
} from "../../../std/dae/dae-builder";
import {
  DAE_TYPE_BOOL,
  DAE_TYPE_INT,
  DAE_TYPE_REAL,
  DAE_TYPE_STRING,
  DAE_VAR_CONST,
  DAE_VAR_CONTINUOUS,
  DAE_VAR_DISCRETE,
  DAE_VAR_PARAM,
} from "../../../std/dae/dae-model";
import {
  MOD_FLAG_EACH,
  MOD_FLAG_FINAL,
  MOD_FLAG_REDECLARE,
  MOD_FLAG_REPLACEABLE,
  ModEntry,
  ModEnv,
  modEnvHash,
  modEnvLookup,
  modEnvNew,
  modEnvSet,
  pathIntern,
  PathNode,
  PathPool,
} from "../../../std/dae/mod-env";
import { dbAddArrayVar } from "../../../std/dae/scalarize";
import { shapeNew1, shapeNew2, shapeNew3 } from "../../../std/dae/shape";
import {
  diagBufEmit,
  StdBuf,
  stdBufByte,
  stdBufDataPtr,
  stdBufI32,
  stdBufLen,
  stdBufNew,
  stdBufSlice,
  stdBufStr,
} from "../../../std/text/buf";
import {
  MO_CLS_PACKAGE,
  MO_CLS_REDECLARE_FLAG,
  MO_CLS_TYPE,
  MO_MOD_EACH,
  MO_MOD_FINAL,
  MO_MOD_REDECLARE,
  MO_MOD_REPLACEABLE,
  MO_PFX_CONST,
  MO_PFX_DISCRETE,
  MO_PFX_FINAL,
  MO_PFX_FLOW,
  MO_PFX_INNER,
  MO_PFX_INPUT,
  MO_PFX_OUTER,
  MO_PFX_OUTPUT,
  MO_PFX_PARAM,
  MO_PFX_PROTECTED,
  MO_PFX_REDECLARE,
  MO_PFX_STREAM,
  moCallExtract,
  moClassKindFlags,
  moClassNameNode,
  moClassSpec,
  moCollectCallArgs,
  moCollectClassSections,
  moCompClauseFlags,
  moCompClauseType,
  moDeclAnn,
  moDeclCondExpr,
  moDeclDims,
  moDeclMod,
  moDeclNameNode,
  moElemPrefixFlags,
  moExtractAnnotationKv,
  moFindChildRule,
  moFindChildTok,
  moHasChildTok,
  moIsRule,
  moIsTok,
  moModBindingExpr,
  moModClassMod,
  moTypePrefixFlags,
  moUnpackArgument,
  moUnwrapExpr,
  TOK_COLON,
  TOK_LPAREN,
} from "../cst-helpers";
import {
  CST_R_ARG_OR_INH,
  CST_R_ARG_OR_INH_LIST,
  CST_R_ARGUMENT,
  CST_R_ARGUMENT_LIST,
  CST_R_ARRAY_SUBSCRIPTS,
  CST_R_CLASS_DEFINITION,
  CST_R_CLASS_MODIFICATION,
  CST_R_CLASS_OR_INH_MODIFICATION,
  CST_R_COMPONENT_CLAUSE,
  CST_R_COMPONENT_DECLARATION,
  CST_R_COMPONENT_LIST,
  CST_R_COMPONENT_REFERENCE,
  CST_R_CONNECT_EQUATION,
  CST_R_ELEMENT,
  CST_R_ELSEIF_EQ_BRANCH,
  CST_R_ELSEWHEN_EQ_BRANCH,
  CST_R_EXPRESSION,
  CST_R_EXTENDS_CLAUSE,
  CST_R_FOR_EQUATION,
  CST_R_FOR_INDEX,
  CST_R_FOR_INDICES,
  CST_R_IF_EQUATION,
  CST_R_LOGICAL_EXPR,
  CST_R_LONG_CLASS_SPECIFIER,
  CST_R_OPT_EXPR,
  CST_R_OUTPUT_EXPRESSION_LIST,
  CST_R_PRIMARY,
  CST_R_SHORT_CLASS_SPECIFIER,
  CST_R_SIMPLE_EXPRESSION,
  CST_R_SOME_EQUATION,
  CST_R_SUBSCRIPT,
  CST_R_TYPE_PREFIX,
  CST_R_TYPE_SPECIFIER,
  CST_R_WHEN_EQUATION,
  cstField_name,
  cstField_type,
  TOK_KW_BREAK,
  TOK_KW_ELSE,
  TOK_KW_ENUMERATION,
} from "../glr-tables";
import {
  MoClassEntry,
  moClassEntry,
  MoClassTable,
  moIsConnectorClass,
  moIsExpandableConnector,
  moIsFunctionClass,
  moIsRecordClass,
  moLookupClass,
  moResolveClassAlias,
} from "../indexer";
import { moClassBodyHash, moClassInterfaceHash, moLintClass } from "../queries";
import {
  CallInfo,
  CLASS_NONE,
  ClassId,
  ClassSections,
  CompFlags,
  CST_NONE,
  cstEnd,
  cstFirstChild,
  CstId,
  cstNextSibling,
  cstStart,
  cstTextLen,
  cstTextPtr,
  EXPR_NONE,
  ExprId,
  ModFlags,
  NAME_NONE,
  NameId,
  PATH_NONE,
  PathId,
  PORT_NONE,
  PortId,
  UnpackedArg,
  VAR_NONE,
  VarId,
} from "../types";
import {
  moBuildRefBuf,
  moCollectRecordFields,
  moEnumLiteralCount,
  moEvalArrayExpr,
  moEvalExpr,
  moEvalRecordExpr,
  moEvalUserFunctionMulti,
  moExecModelAlgSection,
  moExpandSliceVars,
  moInferExprRecordClass,
  moLowerExpr,
  moLookupClassWithRedecl,
  moProbeScalarizedShapeVars,
} from "./expr";
import {
  MO_ARRAY_AUTO,
  MO_ARRAY_PRESERVE,
  MO_ARRAY_SCALARIZE,
  moBuildQualifiedScratch,
  moFindPathChild,
  moFindVarFast,
  MoFlattenerState,
  moFlattenerStateNew,
  moIntern,
  moPairKey,
  moPathIntern,
  moResolvePortAndSign,
  moResolvePortId,
  moResolveVarId,
  moScratchBufNew,
  moSetLoopVar,
} from "./state";

const MO_MOD_FLAG_BREAK: ModFlags = 16;

struct ShortBuiltinCache {
  bTy: i32;
  modEnvPtr: usize;
  pfx: CompFlags;
  aliasDimCnt: i32;
  d0: CstId;
  d1: CstId;
  d2: CstId;
  d3: CstId;
}

function writeI32Mem(dst: usize, v: i32): i32 {
  if (v == 0) {
    store<u8>(dst, 48u8);
    return 1;
  }
  let n: i64 = v as i64;
  let pos: i32 = 0;
  if (n < 0) {
    store<u8>(dst, 45u8);
    pos = 1;
    n = -n;
  }
  let start: i32 = pos;
  while (n > 0) {
    store<u8>(dst + (pos as usize), (48 + ((n % 10) as i32)) as u8);
    pos += 1;
    n = n / 10;
  }
  let lo: i32 = start;
  let hi: i32 = pos - 1;
  while (lo < hi) {
    let a: u8 = load<u8>(dst + (lo as usize));
    let b: u8 = load<u8>(dst + (hi as usize));
    store<u8>(dst + (lo as usize), b);
    store<u8>(dst + (hi as usize), a);
    lo += 1;
    hi -= 1;
  }
  return pos;
}

function buildModEnv(
  st: MoFlattenerState,
  scopeClassId: ClassId,
  pathId: PathId,
  attachParentEnv: ModEnv,
  evalScopeEnv: ModEnv,
  modCstId: CstId
): ModEnv {
  if (modCstId < 0) return attachParentEnv;
  let arena: CstArena = st.arena;
  let cmId: CstId = moModClassMod(arena, modCstId);
  if (cmId < 0) return attachParentEnv;
  let argList: CstId = moFindChildRule(arena, cmId, CST_R_ARGUMENT_LIST);
  if (argList < 0) argList = moFindChildRule(arena, cmId, CST_R_ARG_OR_INH_LIST);
  let ch: CstId = cstFirstChild(arena, argList) if argList >= 0 else CST_NONE;
  if (ch < 0) return attachParentEnv;
  let env: ModEnv = modEnvNew(attachParentEnv as usize) as ModEnv;
  let mark: usize = scratchMark();
  while (ch >= 0) {
    if (moIsRule(arena, ch, CST_R_ARGUMENT) || moIsRule(arena, ch, CST_R_ARG_OR_INH)) {
      let ua: UnpackedArg = moUnpackArgument(arena, ch);
      if (!ua.valid) {
        ch = cstNextSibling(arena, ch);
        continue;
      }
      if (ua.isBreak && ua.targetName >= 0) {
        let bNameId: NameId = moIntern(st, cstTextPtr(arena, ua.targetName), cstTextLen(arena, ua.targetName));
        modEnvSet(env as usize, bNameId, MO_MOD_FLAG_BREAK, 0, 0.0, EXPR_NONE, CLASS_NONE, 0);
        ch = cstNextSibling(arena, ch);
        continue;
      }
      let mf: ModFlags = ua.modFlags;
      let modFlags: i32 = 0;
      if ((mf & MO_MOD_FINAL) != 0) modFlags |= MOD_FLAG_FINAL;
      if ((mf & MO_MOD_EACH) != 0) modFlags |= MOD_FLAG_EACH;
      if ((mf & MO_MOD_REDECLARE) != 0) modFlags |= MOD_FLAG_REDECLARE;
      if ((mf & MO_MOD_REPLACEABLE) != 0) modFlags |= MOD_FLAG_REPLACEABLE;

      let redeclTypeN: CstId = ua.redeclType;
      let targetN: CstId = ua.targetName;
      let subModId: CstId = ua.subMod;
      let rawValN: CstId = ua.valCst;
      let redeclClsId: ClassId = CLASS_NONE;
      let redeclCallSubEnv: ModEnv = 0 as ModEnv;

      if ((mf & MO_MOD_REDECLARE) != 0) {
        if (redeclTypeN >= 0) {
          redeclClsId = moLookupClass(st.tbl, scopeClassId, cstTextPtr(arena, redeclTypeN), cstTextLen(arena, redeclTypeN));
        } else if (rawValN >= 0) {
          let unwrappedRhs: CstId = moUnwrapExpr(arena, rawValN);
          let ci: CallInfo = moCallExtract(arena, unwrappedRhs);
          if (ci.isCall) {
            redeclClsId = moLookupClass(st.tbl, scopeClassId, cstTextPtr(arena, ci.callee), cstTextLen(arena, ci.callee));
            if (ci.hasArgs()) {
              let aVals: ptr<CstId> = scratchAlloc(32 * 4) as ptr<CstId>;
              let aNames: ptr<CstId> = scratchAlloc(32 * 4) as ptr<CstId>;
              let ac: i32 = moCollectCallArgs(arena, ci.argCont, aVals, aNames, 32);
              if (ac > 0) {
                redeclCallSubEnv = modEnvNew(0) as ModEnv;
                for (let ai: i32 = 0; ai < ac; ai += 1) {
                  if (aNames[ai] >= 0 && aVals[ai] >= 0) {
                    let ae: ExprId = moLowerExpr(st, pathId, evalScopeEnv, aVals[ai]);
                    let av: f64 = moEvalExpr(st.dae, ae, st.evalOkBox);
                    modEnvSet(redeclCallSubEnv as usize, moIntern(st, cstTextPtr(arena, aNames[ai]), cstTextLen(arena, aNames[ai])), 0, st.evalOkBox[0], av, ae, CLASS_NONE, 0);
                  }
                }
              }
            }
          } else {
            redeclClsId = moLookupClass(st.tbl, scopeClassId, cstTextPtr(arena, rawValN), cstTextLen(arena, rawValN));
          }
        }
      }

      if (targetN >= 0) {
        let tPtr: usize = cstTextPtr(arena, targetN);
        let tLen: i32 = cstTextLen(arena, targetN);
        let nameId: NameId = moIntern(st, tPtr, tLen);
        let subEnv: ModEnv = redeclCallSubEnv;
        if (subModId >= 0) {
          subEnv = buildModEnv(st, scopeClassId, pathId, redeclCallSubEnv, evalScopeEnv, subModId);
        }
        let valExpr: ExprId = EXPR_NONE;
        let hasVal: i32 = 0;
        let valF: f64 = 0.0;
        let valCstId: CstId = CST_NONE;
        if (rawValN >= 0 && redeclClsId < 0) {
          if (moIsTok(arena, rawValN, TOK_KW_BREAK)) {
            modEnvSet(env as usize, nameId, MO_MOD_FLAG_BREAK, 0, 0.0, EXPR_NONE, CLASS_NONE, 0);
            ch = cstNextSibling(arena, ch);
            continue;
          }
          valCstId = moUnwrapExpr(arena, rawValN);
          valExpr = moLowerExpr(st, pathId, evalScopeEnv, valCstId);
          valF = moEvalExpr(st.dae, valExpr, st.evalOkBox);
          hasVal = st.evalOkBox[0];
        }
        modEnvSet(env as usize, nameId, modFlags, hasVal, valF, valExpr, redeclClsId, subEnv as usize);
        if (valCstId >= 0) {
          let newMePtr: usize = env.headPtr;
          hashMapU64Set(st.arrayModCstMap, newMePtr as u64, valCstId as i64);
        }
      }
    }
    ch = cstNextSibling(arena, ch);
  }
  scratchReset(mark);
  return env;
}

function findModBindingExpr(st: MoFlattenerState, pathId: PathId, parentEnv: ModEnv, modCstId: CstId): ExprId {
  if (modCstId < 0) return EXPR_NONE;
  let rhs: CstId = moModBindingExpr(st.arena, modCstId);
  if (rhs >= 0 && !moIsTok(st.arena, rhs, TOK_KW_BREAK)) {
    return moLowerExpr(st, pathId, parentEnv, rhs);
  }
  return EXPR_NONE;
}

function compAnnotationHasEvaluate(st: MoFlattenerState, compCstId: CstId): bool {
  let annId: CstId = moDeclAnn(st.arena, compCstId);
  if (annId < 0) return false;
  let annPtr: usize = cstTextPtr(st.arena, annId);
  let annLen: i32 = cstTextLen(st.arena, annId);
  let maybeEval: bool = false;
  for (let i: i32 = 0; i <= annLen - 8; i += 1) {
    if (load<u8>(annPtr + (i as usize)) == (69u8) && stdSliceEq(annPtr + (i as usize), 8, "Evaluate" as usize, 8)) {
      maybeEval = true;
      break;
    }
  }
  if (!maybeEval) return false;
  let mark: usize = scratchMark();
  let kv: KvMap = scratchAlloc(sizeof(KvMap)) as KvMap;
  kv.arenaPtr = st.arena as usize;
  kv.count = 0;
  kv.cap = 16;
  kv.entriesPtr = scratchAlloc(16 * sizeof(KvEntry)) as ptr<KvEntry>;
  moExtractAnnotationKv(kv, annId);
  let idx: i32 = kvLookup(kv as usize, "Evaluate" as usize, 8);
  let ok: bool = idx >= 0 && stdSliceEq(kvValPtr(kv as usize, idx), kvValLen(kv as usize, idx), "true" as usize, 4);
  scratchReset(mark);
  return ok;
}

function builtinTypeCode(p: usize, len: i32): i32 {
  if (stdSliceEq(p, len, "Real" as usize, 4)) return DAE_TYPE_REAL;
  if (stdSliceEq(p, len, "Integer" as usize, 7)) return DAE_TYPE_INT;
  if (stdSliceEq(p, len, "Boolean" as usize, 7)) return DAE_TYPE_BOOL;
  if (stdSliceEq(p, len, "String" as usize, 6)) return DAE_TYPE_STRING;
  if (stdSliceEq(p, len, "Clock" as usize, 5)) return DAE_TYPE_REAL;
  return -1;
}

function prefixToVarFlags(pfx: CompFlags, hasEvalAnn: bool): i32 {
  let vf: i32 = DAE_VFLAG_NONE;
  if ((pfx & MO_PFX_FLOW) != 0) vf |= DAE_VFLAG_FLOW;
  if ((pfx & MO_PFX_STREAM) != 0) vf |= DAE_VFLAG_STREAM;
  if ((pfx & MO_PFX_PROTECTED) != 0) vf |= DAE_VFLAG_PROTECTED;
  if ((pfx & MO_PFX_FINAL) != 0) vf |= DAE_VFLAG_FINAL;
  if ((pfx & MO_PFX_INNER) != 0) vf |= DAE_VFLAG_INNER;
  if ((pfx & MO_PFX_OUTER) != 0) vf |= DAE_VFLAG_OUTER;
  if (hasEvalAnn) vf |= DAE_VFLAG_EVALUATE;
  return vf;
}

function prefixToVariability(pfx: CompFlags): i32 {
  if ((pfx & MO_PFX_CONST) != 0) return DAE_VAR_CONST;
  if ((pfx & MO_PFX_PARAM) != 0) return DAE_VAR_PARAM;
  if ((pfx & MO_PFX_DISCRETE) != 0) return DAE_VAR_DISCRETE;
  return DAE_VAR_CONTINUOUS;
}

function prefixToCausality(pfx: CompFlags): i32 {
  if ((pfx & MO_PFX_INPUT) != 0) return DAE_CAUS_INPUT;
  if ((pfx & MO_PFX_OUTPUT) != 0) return DAE_CAUS_OUTPUT;
  return DAE_CAUS_LOCAL;
}

function resolveOrSynthExpandable(st: MoFlattenerState, pathId: PathId, p: usize, len: i32): VarId {
  let vid: VarId = moResolveVarId(st, pathId, p, len);
  if (vid >= 0) return vid;
  let dot: i32 = -1;
  for (let i: i32 = 0; i < len; i += 1) {
    if (load<u8>(p + (i as usize)) == (46u8)) { dot = i; break; }
  }
  if (dot <= 0 || dot + 1 >= len) return VAR_NONE;
  let busNameId: NameId = moIntern(st, p, dot);
  let busPathId: PathId = moFindPathChild(st, pathId, busNameId);
  if (busPathId < 0 || hashMapU64Get(st.expandableMap, busPathId as u64, 0i64) == 0) return VAR_NONE;
  let mark: usize = scratchMark();
  let lenBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
  let qbPtr: usize = moBuildQualifiedScratch(st, pathId, p, len, lenBox);
  let qbLen: i32 = lenBox[0];
  let existing: VarId = moFindVarFast(st, qbPtr, qbLen);
  let res: VarId = existing if existing >= 0 else dbAddVar(st.dae as usize, qbPtr, qbLen, DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DAE_CAUS_LOCAL, DAE_VFLAG_NONE, 0.0);
  scratchReset(mark);
  return res;
}

function findRecordCallArgForField(
  arena: CstArena,
  callCstId: CstId,
  fp: usize,
  fl: i32,
  posIdx: i32
): CstId {
  let mark: usize = scratchMark();
  let ci: CallInfo = moCallExtract(arena, callCstId);
  if (!ci.hasArgs()) {
    scratchReset(mark);
    return CST_NONE;
  }
  let aVals: ptr<CstId> = scratchAlloc(32 * 4) as ptr<CstId>;
  let aNames: ptr<CstId> = scratchAlloc(32 * 4) as ptr<CstId>;
  let ac: i32 = moCollectCallArgs(arena, ci.argCont, aVals, aNames, 32);
  let res: CstId = CST_NONE;
  for (let i: i32 = 0; i < ac; i += 1) {
    if (aNames[i] >= 0 && stdSliceEq(cstTextPtr(arena, aNames[i]), cstTextLen(arena, aNames[i]), fp, fl)) {
      res = aVals[i];
      break;
    }
  }
  if (res < 0) {
    let curPos: i32 = 0;
    for (let i: i32 = 0; i < ac; i += 1) {
      if (aNames[i] < 0) {
        if (curPos == posIdx) {
          res = aVals[i];
          break;
        }
        curPos += 1;
      }
    }
  }
  scratchReset(mark);
  return res;
}

function applyRecordCallToEnv(
  st: MoFlattenerState,
  pathId: PathId,
  parentEnv: ModEnv,
  recClsId: ClassId,
  callCstId: CstId,
  childEnv: ModEnv
): void {
  let rce: MoClassEntry = moClassEntry(st.tbl, recClsId);
  if ((rce as usize) == 0) return;
  let mark: usize = scratchMark();
  let arena: CstArena = st.arena;
  let sec: ClassSections = moCollectClassSections(arena, rce.cstNodeId, 16);
  let posIdx: i32 = 0;
  for (let li: i32 = 0; li < sec.elCount; li += 1) {
    let ch: CstId = cstFirstChild(arena, sec.elLists[li]);
    while (ch >= 0) {
      if (moIsRule(arena, ch, CST_R_ELEMENT)) {
        let cc: CstId = moFindChildRule(arena, ch, CST_R_COMPONENT_CLAUSE);
        if (cc >= 0) {
          let cList: CstId = moFindChildRule(arena, cc, CST_R_COMPONENT_LIST);
          let cd: CstId = cstFirstChild(arena, cList) if cList >= 0 else CST_NONE;
          while (cd >= 0) {
            if (moIsRule(arena, cd, CST_R_COMPONENT_DECLARATION)) {
              let fnN: CstId = moDeclNameNode(arena, cd);
              if (fnN >= 0) {
                let fp: usize = cstTextPtr(arena, fnN);
                let fl: i32 = cstTextLen(arena, fnN);
                let argN: CstId = findRecordCallArgForField(arena, callCstId, fp, fl, posIdx);
                posIdx += 1;
                if (argN >= 0) {
                  let ve: ExprId = moLowerExpr(st, pathId, parentEnv, argN);
                  let vf: f64 = moEvalExpr(st.dae, ve, st.evalOkBox);
                  modEnvSet(childEnv as usize, moIntern(st, fp, fl), 0, st.evalOkBox[0], vf, ve, CLASS_NONE, 0);
                }
              }
            }
            cd = cstNextSibling(arena, cd);
          }
        }
      }
      ch = cstNextSibling(arena, ch);
    }
  }
  scratchReset(mark);
}

function emitRecordAssignEqs(
  st: MoFlattenerState,
  pathId: PathId,
  env: ModEnv,
  lhsBuf: StdBuf,
  recClsId: ClassId,
  callCstId: CstId,
  isInitial: i32
): void {
  let rce: MoClassEntry = moClassEntry(st.tbl, recClsId);
  if ((rce as usize) == 0) return;
  let mark: usize = scratchMark();
  let arena: CstArena = st.arena;
  let daePtr: usize = st.dae as usize;
  let sec: ClassSections = moCollectClassSections(arena, rce.cstNodeId, 16);
  let posIdx: i32 = 0;
  let lhsLen: i32 = stdBufLen(lhsBuf as usize);
  let lhsPtr: usize = stdBufDataPtr(lhsBuf as usize);
  for (let li: i32 = 0; li < sec.elCount; li += 1) {
    let ch: CstId = cstFirstChild(arena, sec.elLists[li]);
    while (ch >= 0) {
      if (moIsRule(arena, ch, CST_R_ELEMENT)) {
        let cc: CstId = moFindChildRule(arena, ch, CST_R_COMPONENT_CLAUSE);
        if (cc >= 0) {
          let cList: CstId = moFindChildRule(arena, cc, CST_R_COMPONENT_LIST);
          let cd: CstId = cstFirstChild(arena, cList) if cList >= 0 else CST_NONE;
          while (cd >= 0) {
            if (moIsRule(arena, cd, CST_R_COMPONENT_DECLARATION)) {
              let fnN: CstId = moDeclNameNode(arena, cd);
              if (fnN >= 0) {
                let fp: usize = cstTextPtr(arena, fnN);
                let fl: i32 = cstTextLen(arena, fnN);
                let argN: CstId = findRecordCallArgForField(arena, callCstId, fp, fl, posIdx);
                posIdx += 1;
                if (argN >= 0) {
                  let fb: usize = scratchAlloc(lhsLen + 1 + fl);
                  memory.copy(fb, lhsPtr, lhsLen);
                  store<u8>(fb + (lhsLen as usize), 46u8);
                  memory.copy(fb + ((lhsLen + 1) as usize), fp, fl);
                  let fvid: VarId = moResolveVarId(st, pathId, fb, lhsLen + 1 + fl);
                  if (fvid >= 0) {
                    let ve: ExprId = moLowerExpr(st, pathId, env, argN);
                    dbAddEq(daePtr, DB_EQ_INITIAL if isInitial != 0 else DB_EQ_SIMPLE, dbExprVar(daePtr, fvid), ve, isInitial);
                  }
                }
              }
            }
            cd = cstNextSibling(arena, cd);
          }
        }
      }
      ch = cstNextSibling(arena, ch);
    }
  }
  scratchReset(mark);
}

function lowerWhenEqItem(st: MoFlattenerState, pathId: PathId, env: ModEnv, condExpr: ExprId, someEqId: CstId): void {
  let mark: usize = scratchMark();
  let arena: CstArena = st.arena;
  let daePtr: usize = st.dae as usize;
  let e0: CstId = CST_NONE;
  let e1: CstId = CST_NONE;
  let ch: CstId = cstFirstChild(arena, someEqId);
  while (ch >= 0) {
    if (moIsRule(arena, ch, CST_R_EXPRESSION)) {
      if (e0 < 0) e0 = ch;
      else if (e1 < 0) e1 = ch;
    }
    ch = cstNextSibling(arena, ch);
  }
  if (e0 >= 0 && e1 >= 0) {
    let actE: ExprId = dbExprBin(daePtr, DB_OP_EQ, moLowerExpr(st, pathId, env, e0), moLowerExpr(st, pathId, env, e1));
    dbAddEq(daePtr, DB_EQ_WHEN, condExpr, actE, 0);
    scratchReset(mark);
    return;
  }
  if (e0 >= 0) {
    let u0: CstId = moUnwrapExpr(arena, e0);
    let ci: CallInfo = moCallExtract(arena, u0);
    if (ci.isCall) {
      let cp: usize = cstTextPtr(arena, ci.callee);
      let cl: i32 = cstTextLen(arena, ci.callee);
      let aVals: ptr<CstId> = scratchAlloc(8 * 4) as ptr<CstId>;
      let aNames: ptr<CstId> = scratchAlloc(8 * 4) as ptr<CstId>;
      let ac: i32 = moCollectCallArgs(arena, ci.argCont, aVals, aNames, 8) if ci.hasArgs() else 0;
      if (stdSliceEq(cp, cl, "reinit" as usize, 6) && ac >= 2) {
        let actE: ExprId = dbExprCall(daePtr, DB_FN_REINIT, moLowerExpr(st, pathId, env, aVals[0]), moLowerExpr(st, pathId, env, aVals[1]));
        dbAddEq(daePtr, DB_EQ_WHEN, condExpr, actE, 0);
      } else if (stdSliceEq(cp, cl, "terminate" as usize, 9)) {
        let actE: ExprId = dbExprCall(daePtr, DB_FN_TERMINATE, -1, -1);
        dbAddEq(daePtr, DB_EQ_WHEN, condExpr, actE, 0);
      } else if (stdSliceEq(cp, cl, "assert" as usize, 6) && ac >= 1) {
        let actE: ExprId = dbExprCall(daePtr, DB_FN_ASSERT, moLowerExpr(st, pathId, env, aVals[0]), -1);
        dbAddEq(daePtr, DB_EQ_WHEN, condExpr, actE, 0);
      }
    }
  }
  scratchReset(mark);
}

function lowerSimpleExprPairEq(st: MoFlattenerState, pathId: PathId, env: ModEnv, e0: CstId, e1: CstId, isInitial: i32): void {
  let mark: usize = scratchMark();
  let arena: CstArena = st.arena;
  let daePtr: usize = st.dae as usize;
  let c0: CstId = moUnwrapExpr(arena, e0);
  let c1: CstId = moUnwrapExpr(arena, e1);
  let eqK: i32 = DB_EQ_INITIAL if isInitial != 0 else DB_EQ_SIMPLE;

  // Multi-output tuple equation: (a, b) = f(x)
  let ci: CallInfo = moCallExtract(arena, c1);
  if (ci.isCall && moIsRule(arena, c0, CST_R_PRIMARY) && moIsTok(arena, cstFirstChild(arena, c0), TOK_LPAREN)) {
    let oel: CstId = moFindChildRule(arena, c0, CST_R_OUTPUT_EXPRESSION_LIST);
    if (oel >= 0) {
      let fnClsId: ClassId = moLookupClassWithRedecl(st, st.curScopeClassId, env, cstTextPtr(arena, ci.callee), cstTextLen(arena, ci.callee));
      if (fnClsId >= 0 && moIsFunctionClass(st.tbl, fnClsId)) {
        let outExprs: ptr<ExprId> = scratchAlloc(16 * 4) as ptr<ExprId>;
        let nOut: i32 = moEvalUserFunctionMulti(st, pathId, env, fnClsId, ci.argCont, outExprs, 16);
        let lhsCh: CstId = cstFirstChild(arena, oel);
        let idx: i32 = 0;
        while (lhsCh >= 0 && idx < nOut) {
          if (moIsRule(arena, lhsCh, CST_R_OPT_EXPR)) {
            let le: CstId = moFindChildRule(arena, lhsCh, CST_R_EXPRESSION);
            if (le >= 0) dbAddEq(daePtr, eqK, moLowerExpr(st, pathId, env, le), outExprs[idx], isInitial);
            idx += 1;
          }
          lhsCh = cstNextSibling(arena, lhsCh);
        }
        scratchReset(mark);
        return;
      }
    }
  }

  // Record equations: `p = Point(a, b)`, `a = b`, `a = if c then b else d`, `c = a + b`, `pin_p.i + pin_n.i = Complex(0)`
  let recCls: ClassId = moInferExprRecordClass(st, pathId, env, c0);
  if (recCls < 0) recCls = moInferExprRecordClass(st, pathId, env, c1);
  if (recCls >= 0) {
    let lhsB: StdBuf = moScratchBufNew(128) as StdBuf;
    let fNames: ptr<NameId> = scratchAlloc(64 * 4) as ptr<NameId>;
    let fExprs: ptr<ExprId> = scratchAlloc(64 * 4) as ptr<ExprId>;
    let fc: i32 = moEvalRecordExpr(st, pathId, env, c1, recCls, fNames, fExprs, 64);
    if (fc > 0) {
      if (moBuildRefBuf(st, pathId, env, c0, lhsB)) {
        let lhsLen: i32 = stdBufLen(lhsB as usize);
        let lhsPtr: usize = stdBufDataPtr(lhsB as usize);
        let matchedAny: bool = false;
        for (let i: i32 = 0; i < fc; i += 1) {
          let fnId: NameId = fNames[i];
          let fnLen: i32 = dbStrLen(daePtr, fnId);
          let fb: usize = scratchAlloc(lhsLen + 1 + fnLen);
          memory.copy(fb, lhsPtr, lhsLen);
          store<u8>(fb + (lhsLen as usize), 46u8);
          memory.copy(fb + ((lhsLen + 1) as usize), dbStrPtr(daePtr, fnId), fnLen);
          let fvid: VarId = moResolveVarId(st, pathId, fb, lhsLen + 1 + fnLen);
          if (fvid >= 0) {
            dbAddEq(daePtr, eqK, dbExprVar(daePtr, fvid), fExprs[i], isInitial);
            matchedAny = true;
          }
        }
        if (matchedAny) {
          scratchReset(mark);
          return;
        }
      }
      let lNames: ptr<NameId> = scratchAlloc(64 * 4) as ptr<NameId>;
      let lExprs: ptr<ExprId> = scratchAlloc(64 * 4) as ptr<ExprId>;
      let lc: i32 = moEvalRecordExpr(st, pathId, env, c0, recCls, lNames, lExprs, 64);
      if (lc > 0) {
        for (let i: i32 = 0; i < lc; i += 1) {
          for (let j: i32 = 0; j < fc; j += 1) {
            if (lNames[i] == fNames[j]) {
              dbAddEq(daePtr, eqK, lExprs[i], fExprs[j], isInitial);
              break;
            }
          }
        }
        scratchReset(mark);
        return;
      }
    }
  }

  // Scalarized array/slice/comprehension/algebra RHS (only when LHS is an array/slice reference)
  if (st.arrayMode != MO_ARRAY_PRESERVE) {
    let isScalarLhs: bool = false;
    let lb: StdBuf = moScratchBufNew(128) as StdBuf;
    let builtRef: bool = moBuildRefBuf(st, pathId, env, c0, lb);
    if (builtRef) {
      if (moResolveVarId(st, pathId, stdBufDataPtr(lb as usize), stdBufLen(lb as usize)) >= 0) isScalarLhs = true;
    }
    if (!isScalarLhs) {
      let maybeArrLhs: bool = builtRef || moIsRule(arena, c0, CST_R_COMPONENT_REFERENCE) || moIsRule(arena, c0, CST_R_PRIMARY);
      if (maybeArrLhs) {
        let lhsVars: ptr<VarId> = scratchAlloc(1024 * 4) as ptr<VarId>;
        let lCnt: i32 = moExpandSliceVars(st, pathId, env, c0, lhsVars, 1024);
        if (lCnt <= 0 && stdBufLen(lb as usize) > 0) {
          lCnt = moProbeScalarizedShapeVars(st, pathId, stdBufDataPtr(lb as usize), stdBufLen(lb as usize), lhsVars, 1024, 0 as ptr<i32>, 0 as ptr<i32>);
        }
        if (lCnt > 0) {
          let rhsExprs: ptr<ExprId> = scratchAlloc(1024 * 4) as ptr<ExprId>;
          let rCnt: i32 = moEvalArrayExpr(st, pathId, env, c1, rhsExprs, 1024, 0 as ptr<i32>, 0 as ptr<i32>);
          if (rCnt <= 0) {
            let ciDer: CallInfo = moCallExtract(arena, c1);
            if (ciDer.isCall && stdSliceEq(cstTextPtr(arena, ciDer.callee), cstTextLen(arena, ciDer.callee), "der" as usize, 3) && ciDer.hasArgs()) {
              let dVals: ptr<CstId> = scratchAlloc(4 * 4) as ptr<CstId>;
              let dNames: ptr<CstId> = scratchAlloc(4 * 4) as ptr<CstId>;
              let dc: i32 = moCollectCallArgs(arena, ciDer.argCont, dVals, dNames, 4);
              if (dc == 1) {
                let innerN: CstId = moUnwrapExpr(arena, dVals[0]);
                rCnt = moEvalArrayExpr(st, pathId, env, innerN, rhsExprs, 1024, 0 as ptr<i32>, 0 as ptr<i32>);
                if (rCnt <= 0) {
                  let rVars: ptr<VarId> = scratchAlloc(1024 * 4) as ptr<VarId>;
                  let rvCnt: i32 = moExpandSliceVars(st, pathId, env, innerN, rVars, 1024);
                  for (let k: i32 = 0; k < rvCnt; k += 1) {
                    rhsExprs[k] = dbExprVar(daePtr, rVars[k]);
                  }
                  rCnt = rvCnt;
                }
                for (let k: i32 = 0; k < rCnt; k += 1) {
                  rhsExprs[k] = dbExprDer(daePtr, rhsExprs[k]);
                }
              }
            }
          }
          if (rCnt > 0) {
            let nPairs: i32 = lCnt if lCnt < rCnt else rCnt;
            for (let i: i32 = 0; i < nPairs; i += 1) {
              dbAddEq(daePtr, eqK, dbExprVar(daePtr, lhsVars[i]), rhsExprs[i], isInitial);
            }
            scratchReset(mark);
            return;
          }
        }
      }
    }
  }

  let l: ExprId = moLowerExpr(st, pathId, env, c0);
  let r: ExprId = moLowerExpr(st, pathId, env, c1);
  dbAddEq(daePtr, eqK, l, r, isInitial);
  scratchReset(mark);
}

function lowerForLoopAt(
  st: MoFlattenerState,
  pathId: PathId,
  env: ModEnv,
  indicesPtr: ptr<CstId>,
  idxCount: i32,
  depth: i32,
  forEq: CstId,
  isInitial: i32
): void {
  let mark: usize = scratchMark();
  let arena: CstArena = st.arena;
  let idxN: CstId = indicesPtr[depth];
  let loopIdentN: CstId = cstField_name(arena as usize, idxN);
  if (loopIdentN < 0) loopIdentN = moFindChildTok(arena, idxN, LEX_IDENT);
  if (loopIdentN < 0) {
    scratchReset(mark);
    return;
  }
  let rangeRaw: CstId = moFindChildRule(arena, idxN, CST_R_EXPRESSION);
  let loopNameId: NameId = moIntern(st, cstTextPtr(arena, loopIdentN), cstTextLen(arena, loopIdentN));

  let startV: i32 = 1;
  let stepV: i32 = 1;
  let stopV: i32 = 1;
  let arrVals: ptr<ExprId> = 0 as ptr<ExprId>;
  let arrCnt: i32 = 0;

  if (rangeRaw >= 0) {
    let se: CstId = moUnwrapExpr(arena, rangeRaw);
    if (moIsRule(arena, se, CST_R_SIMPLE_EXPRESSION)) {
      let r0: CstId = CST_NONE;
      let r1: CstId = CST_NONE;
      let r2: CstId = CST_NONE;
      let rc: CstId = cstFirstChild(arena, se);
      while (rc >= 0) {
        if (moIsRule(arena, rc, CST_R_LOGICAL_EXPR)) {
          if (r0 < 0) r0 = rc;
          else if (r1 < 0) r1 = rc;
          else if (r2 < 0) r2 = rc;
        }
        rc = cstNextSibling(arena, rc);
      }
      startV = moEvalExpr(st.dae, moLowerExpr(st, pathId, env, r0), st.evalOkBox) as i32;
      if (r2 >= 0) {
        stepV = moEvalExpr(st.dae, moLowerExpr(st, pathId, env, r1), st.evalOkBox) as i32;
        stopV = moEvalExpr(st.dae, moLowerExpr(st, pathId, env, r2), st.evalOkBox) as i32;
      } else if (r1 >= 0) {
        stopV = moEvalExpr(st.dae, moLowerExpr(st, pathId, env, r1), st.evalOkBox) as i32;
      }
    } else {
      let tmpArr: ptr<ExprId> = scratchAlloc(256 * 4) as ptr<ExprId>;
      let ac: i32 = moEvalArrayExpr(st, pathId, env, se, tmpArr, 256, 0 as ptr<i32>, 0 as ptr<i32>);
      if (ac > 0) {
        arrVals = tmpArr;
        arrCnt = ac;
      } else {
        let eCnt: i32 = moEnumLiteralCount(st, env, se);
        if (eCnt > 0) {
          startV = 1;
          stepV = 1;
          stopV = eCnt;
        }
      }
    }
  }

  if (arrCnt > 0) {
    for (let ai: i32 = 0; ai < arrCnt; ai += 1) {
      let av: i32 = moEvalExpr(st.dae, arrVals[ai], st.evalOkBox) as i32;
      moSetLoopVar(st, loopNameId, av, true);
      if (depth + 1 < idxCount) {
        lowerForLoopAt(st, pathId, env, indicesPtr, idxCount, depth + 1, forEq, isInitial);
      } else {
        let bodyCst: CstId = cstFirstChild(arena, forEq);
        while (bodyCst >= 0) {
          if (moIsRule(arena, bodyCst, CST_R_SOME_EQUATION)) {
            lowerEquationNode(st, pathId, env, bodyCst, isInitial);
          }
          bodyCst = cstNextSibling(arena, bodyCst);
        }
      }
    }
  } else {
    let cur: i32 = startV;
    while ((stepV > 0 && cur <= stopV) || (stepV < 0 && cur >= stopV)) {
      moSetLoopVar(st, loopNameId, cur, true);
      if (depth + 1 < idxCount) {
        lowerForLoopAt(st, pathId, env, indicesPtr, idxCount, depth + 1, forEq, isInitial);
      } else {
        let bodyCst: CstId = cstFirstChild(arena, forEq);
        while (bodyCst >= 0) {
          if (moIsRule(arena, bodyCst, CST_R_SOME_EQUATION)) {
            lowerEquationNode(st, pathId, env, bodyCst, isInitial);
          }
          bodyCst = cstNextSibling(arena, bodyCst);
        }
      }
      cur += stepV;
    }
  }
  moSetLoopVar(st, loopNameId, 0, false);
  scratchReset(mark);
}

function lowerEquationNode(st: MoFlattenerState, pathId: PathId, env: ModEnv, eqCstId: CstId, isInitial: i32): void {
  let arena: CstArena = st.arena;
  if (eqCstId < 0 || !moIsRule(arena, eqCstId, CST_R_SOME_EQUATION)) return;
  let mark: usize = scratchMark();
  let daePtr: usize = st.dae as usize;

  let connEq: CstId = moFindChildRule(arena, eqCstId, CST_R_CONNECT_EQUATION);
  if (connEq >= 0) {
    let c0: CstId = CST_NONE;
    let c1: CstId = CST_NONE;
    let scan: CstId = cstFirstChild(arena, connEq);
    while (scan >= 0) {
      if (moIsRule(arena, scan, CST_R_COMPONENT_REFERENCE)) {
        if (c0 < 0) c0 = scan;
        else if (c1 < 0) c1 = scan;
      }
      scan = cstNextSibling(arena, scan);
    }
    if (c0 < 0 || c1 < 0) {
      scratchReset(mark);
      return;
    }
    let b0: StdBuf = moScratchBufNew(128) as StdBuf;
    let b1: StdBuf = moScratchBufNew(128) as StdBuf;
    if (!moBuildRefBuf(st, pathId, env, c0, b0)) {
      stdBufSlice(b0 as usize, cstTextPtr(arena, c0), cstTextLen(arena, c0));
    }
    if (!moBuildRefBuf(st, pathId, env, c1, b1)) {
      stdBufSlice(b1 as usize, cstTextPtr(arena, c1), cstTextLen(arena, c1));
    }
    let c0p: usize = stdBufDataPtr(b0 as usize);
    let c0l: i32 = stdBufLen(b0 as usize);
    let c1p: usize = stdBufDataPtr(b1 as usize);
    let c1l: i32 = stdBufLen(b1 as usize);
    let inA: ptr<i32> = scratchAlloc(4) as ptr<i32>;
    let inB: ptr<i32> = scratchAlloc(4) as ptr<i32>;
    let pA: PortId = moResolvePortAndSign(st, pathId, c0p, c0l, inA);
    let pB: PortId = moResolvePortAndSign(st, pathId, c1p, c1l, inB);
    if (pA >= 0 && pB >= 0) {
      if (inA[0] == inB[0] && pathId < 0) {
        let g: ConnectGraph = st.cgPtr as ConnectGraph;
        let curA: i32 = g.varListHeadPtr[pA];
        while (curA >= 0) {
          let slotA: i32 = g.pvSlotPtr[curA];
          let vA: DaeVarRec = dbVarPtr(daePtr, g.pvVarIdPtr[curA]) as DaeVarRec;
          let curB: i32 = g.varListHeadPtr[pB];
          while (curB >= 0) {
            if (g.pvSlotPtr[curB] == slotA) {
              let vB: DaeVarRec = dbVarPtr(daePtr, g.pvVarIdPtr[curB]) as DaeVarRec;
              if ((vA as usize) != 0 && (vB as usize) != 0) {
                let bothOut: bool = vA.causality == DAE_CAUS_OUTPUT && vB.causality == DAE_CAUS_OUTPUT;
                let bothStructIn: bool = false;
                if (vA.causality == DAE_CAUS_INPUT && vB.causality == DAE_CAUS_INPUT) {
                  let nlA: i32 = dbStrLen(daePtr, vA.nameId);
                  if (nlA > c0l) bothStructIn = true;
                }
                if (bothOut || bothStructIn) {
                  diagBufEmit(st.dae.diagBufPtr, 3003, cstStart(arena, connEq), cstEnd(arena, connEq), "Incompatible connector causalities in connect equation." as usize, 53);
                  break;
                }
              }
            }
            curB = g.pvNextPtr[curB];
          }
          curA = g.pvNextPtr[curA];
        }
      }
      cgConnectScoped(st.cgPtr, pathId, pA, -1 if inA[0] != 0 else 1, pB, -1 if inB[0] != 0 else 1);
    } else {
      let vA: VarId = resolveOrSynthExpandable(st, pathId, c0p, c0l);
      let vB: VarId = resolveOrSynthExpandable(st, pathId, c1p, c1l);
      if (vA >= 0 && vB >= 0) {
        dbAddEq(daePtr, DB_EQ_SIMPLE, dbExprVar(daePtr, vA), dbExprVar(daePtr, vB), 0);
      }
    }
    scratchReset(mark);
    return;
  }

  let forEq: CstId = moFindChildRule(arena, eqCstId, CST_R_FOR_EQUATION);
  if (forEq >= 0) {
    let fis: CstId = moFindChildRule(arena, forEq, CST_R_FOR_INDICES);
    let indicesArr: ptr<CstId> = scratchAlloc(8 * 4) as ptr<CstId>;
    let idxCnt: i32 = 0;
    if (fis >= 0) {
      let fc: CstId = cstFirstChild(arena, fis);
      while (fc >= 0 && idxCnt < 8) {
        if (moIsRule(arena, fc, CST_R_FOR_INDEX)) {
          indicesArr[idxCnt] = fc;
          idxCnt += 1;
        }
        fc = cstNextSibling(arena, fc);
      }
    }
    if (idxCnt <= 0) { scratchReset(mark); return; }

    if (st.arrayMode == MO_ARRAY_PRESERVE && idxCnt == 1) {
      let idxN: CstId = indicesArr[0];
      let loopIdentN: CstId = cstField_name(arena as usize, idxN);
      if (loopIdentN < 0) loopIdentN = moFindChildTok(arena, idxN, LEX_IDENT);
      if (loopIdentN >= 0) {
        let bodyCst: CstId = cstFirstChild(arena, forEq);
        while (bodyCst >= 0) {
          if (moIsRule(arena, bodyCst, CST_R_SOME_EQUATION)) {
            let b0: CstId = CST_NONE;
            let b1: CstId = CST_NONE;
            let bc: CstId = cstFirstChild(arena, bodyCst);
            while (bc >= 0) {
              if (moIsRule(arena, bc, CST_R_EXPRESSION)) {
                if (b0 < 0) b0 = bc;
                else if (b1 < 0) b1 = bc;
              }
              bc = cstNextSibling(arena, bc);
            }
            if (b0 >= 0 && b1 >= 0) {
              dbAddEq(daePtr, DB_EQ_FOR, moLowerExpr(st, pathId, env, b0), moLowerExpr(st, pathId, env, b1), isInitial);
            }
          }
          bodyCst = cstNextSibling(arena, bodyCst);
        }
        scratchReset(mark);
        return;
      }
    }

    lowerForLoopAt(st, pathId, env, indicesArr, idxCnt, 0, forEq, isInitial);
    scratchReset(mark);
    return;
  }

  let ifEq: CstId = moFindChildRule(arena, eqCstId, CST_R_IF_EQUATION);
  if (ifEq >= 0) {
    let conds: ptr<CstId> = scratchAlloc(32 * 4) as ptr<CstId>;
    let brItems: ptr<CstId> = scratchAlloc(32 * 64 * 4) as ptr<CstId>;
    let brCnts: ptr<i32> = scratchAlloc(32 * 4) as ptr<i32>;
    let elseItems: ptr<CstId> = scratchAlloc(64 * 4) as ptr<CstId>;
    let elseCnt: i32 = 0;
    let nB: i32 = 0;

    let cond0: CstId = moFindChildRule(arena, ifEq, CST_R_EXPRESSION);
    if (cond0 >= 0) {
      conds[0] = cond0;
      brCnts[0] = 0;
      nB = 1;
      let inElse: bool = false;
      let ch: CstId = cstFirstChild(arena, ifEq);
      while (ch >= 0) {
        if (moIsTok(arena, ch, TOK_KW_ELSE)) {
          inElse = true;
        } else if (moIsRule(arena, ch, CST_R_SOME_EQUATION)) {
          if (inElse) {
            if (elseCnt < 64) { elseItems[elseCnt] = ch; elseCnt += 1; }
          } else {
            if (brCnts[0] < 64) { brItems[brCnts[0]] = ch; brCnts[0] += 1; }
          }
        } else if (moIsRule(arena, ch, CST_R_ELSEIF_EQ_BRANCH) && nB < 32) {
          let eCond: CstId = moFindChildRule(arena, ch, CST_R_EXPRESSION);
          if (eCond >= 0) {
            let bIdx: i32 = nB;
            nB += 1;
            conds[bIdx] = eCond;
            let ec: i32 = 0;
            let sub: CstId = cstFirstChild(arena, ch);
            while (sub >= 0 && ec < 64) {
              if (moIsRule(arena, sub, CST_R_SOME_EQUATION)) {
                brItems[bIdx * 64 + ec] = sub;
                ec += 1;
              }
              sub = cstNextSibling(arena, sub);
            }
            brCnts[bIdx] = ec;
          }
        }
        ch = cstNextSibling(arena, ch);
      }
    }

    for (let bi: i32 = 0; bi < nB; bi += 1) {
      let condE: ExprId = moLowerExpr(st, pathId, env, conds[bi]);
      let condVal: f64 = moEvalExpr(st.dae, condE, st.evalOkBox);
      if (st.evalOkBox[0] == 0) {
        if (bi == 0 && nB == 1 && brCnts[0] == 1 && elseCnt == 1) {
          let tEq: CstId = brItems[0];
          let eEq: CstId = elseItems[0];
          let tlN: CstId = CST_NONE;
          let trN: CstId = CST_NONE;
          let tc: CstId = cstFirstChild(arena, tEq);
          while (tc >= 0) {
            if (moIsRule(arena, tc, CST_R_EXPRESSION)) {
              if (tlN < 0) tlN = tc;
              else if (trN < 0) trN = tc;
            }
            tc = cstNextSibling(arena, tc);
          }
          let elN: CstId = CST_NONE;
          let erN: CstId = CST_NONE;
          let ec: CstId = cstFirstChild(arena, eEq);
          while (ec >= 0) {
            if (moIsRule(arena, ec, CST_R_EXPRESSION)) {
              if (elN < 0) elN = ec;
              else if (erN < 0) erN = ec;
            }
            ec = cstNextSibling(arena, ec);
          }
          if (tlN >= 0 && trN >= 0 && elN >= 0 && erN >= 0) {
            let tl: ExprId = moLowerExpr(st, pathId, env, tlN);
            let tr: ExprId = moLowerExpr(st, pathId, env, trN);
            let er: ExprId = moLowerExpr(st, pathId, env, erN);
            dbAddEq(daePtr, DB_EQ_INITIAL if isInitial != 0 else DB_EQ_SIMPLE, tl, dbExprIf(daePtr, condE, tr, er), isInitial);
            scratchReset(mark);
            return;
          }
        }
        for (let k: i32 = 0; k < brCnts[bi]; k += 1) lowerEquationNode(st, pathId, env, brItems[bi * 64 + k], isInitial);
        scratchReset(mark);
        return;
      }
      if (condVal != 0.0) {
        for (let k: i32 = 0; k < brCnts[bi]; k += 1) lowerEquationNode(st, pathId, env, brItems[bi * 64 + k], isInitial);
        scratchReset(mark);
        return;
      }
    }
    for (let k: i32 = 0; k < elseCnt; k += 1) lowerEquationNode(st, pathId, env, elseItems[k], isInitial);
    scratchReset(mark);
    return;
  }

  let whenEq: CstId = moFindChildRule(arena, eqCstId, CST_R_WHEN_EQUATION);
  if (whenEq >= 0) {
    let c0: CstId = moFindChildRule(arena, whenEq, CST_R_EXPRESSION);
    if (c0 >= 0) {
      let c0E: ExprId = moLowerExpr(st, pathId, env, c0);
      let ch: CstId = cstFirstChild(arena, whenEq);
      while (ch >= 0) {
        if (moIsRule(arena, ch, CST_R_SOME_EQUATION)) {
          lowerWhenEqItem(st, pathId, env, c0E, ch);
        } else if (moIsRule(arena, ch, CST_R_ELSEWHEN_EQ_BRANCH)) {
          let cb: CstId = moFindChildRule(arena, ch, CST_R_EXPRESSION);
          if (cb >= 0) {
            let cbE: ExprId = moLowerExpr(st, pathId, env, cb);
            let sub: CstId = cstFirstChild(arena, ch);
            while (sub >= 0) {
              if (moIsRule(arena, sub, CST_R_SOME_EQUATION)) lowerWhenEqItem(st, pathId, env, cbE, sub);
              sub = cstNextSibling(arena, sub);
            }
          }
        }
        ch = cstNextSibling(arena, ch);
      }
    }
    scratchReset(mark);
    return;
  }

  let e0: CstId = CST_NONE;
  let e1: CstId = CST_NONE;
  let scan: CstId = cstFirstChild(arena, eqCstId);
  while (scan >= 0) {
    if (moIsRule(arena, scan, CST_R_EXPRESSION)) {
      if (e0 < 0) e0 = scan;
      else if (e1 < 0) e1 = scan;
    }
    scan = cstNextSibling(arena, scan);
  }
  if (e0 >= 0 && e1 >= 0) {
    lowerSimpleExprPairEq(st, pathId, env, e0, e1, isInitial);
    scratchReset(mark);
    return;
  }
  if (e0 >= 0) {
    let u0: CstId = moUnwrapExpr(arena, e0);
    let ci: CallInfo = moCallExtract(arena, u0);
    if (ci.isCall) {
      let cp: usize = cstTextPtr(arena, ci.callee);
      let cl: i32 = cstTextLen(arena, ci.callee);
      let aVals: ptr<CstId> = scratchAlloc(8 * 4) as ptr<CstId>;
      let aNames: ptr<CstId> = scratchAlloc(8 * 4) as ptr<CstId>;
      let ac: i32 = moCollectCallArgs(arena, ci.argCont, aVals, aNames, 8) if ci.hasArgs() else 0;
      if ((stdSliceEq(cp, cl, "Connections.root" as usize, 16) || stdSliceEq(cp, cl, "Connections.potentialRoot" as usize, 25)) && ac >= 1) {
        let rb: StdBuf = moScratchBufNew(128) as StdBuf;
        if (moBuildRefBuf(st, pathId, env, aVals[0], rb)) {
          let p: PortId = moResolvePortId(st, pathId, stdBufDataPtr(rb as usize), stdBufLen(rb as usize));
          if (p >= 0) cgMarkRoot(st.cgPtr, p);
        }
        scratchReset(mark);
        return;
      }
      if (stdSliceEq(cp, cl, "Connections.branch" as usize, 18) && ac >= 2) {
        let b0: StdBuf = moScratchBufNew(128) as StdBuf;
        let b1: StdBuf = moScratchBufNew(128) as StdBuf;
        if (moBuildRefBuf(st, pathId, env, aVals[0], b0) && moBuildRefBuf(st, pathId, env, aVals[1], b1)) {
          let pA: PortId = moResolvePortId(st, pathId, stdBufDataPtr(b0 as usize), stdBufLen(b0 as usize));
          let pB: PortId = moResolvePortId(st, pathId, stdBufDataPtr(b1 as usize), stdBufLen(b1 as usize));
          if (pA >= 0 && pB >= 0) cgBranch(st.cgPtr, pA, pB);
        }
        scratchReset(mark);
        return;
      }
      if (stdSliceEq(cp, cl, "assert" as usize, 6) && ac >= 1) {
        dbAddEq(daePtr, DB_EQ_ASSERT, moLowerExpr(st, pathId, env, aVals[0]), dbExprReal(daePtr, 0.0), isInitial);
        scratchReset(mark);
        return;
      }
      if (stdSliceEq(cp, cl, "terminate" as usize, 9)) {
        dbAddEq(daePtr, DB_EQ_ASSERT, dbExprReal(daePtr, 0.0), dbExprReal(daePtr, 0.0), isInitial);
        scratchReset(mark);
        return;
      }
    }
  }
  scratchReset(mark);
}

function eqHasConnect(arena: CstArena, nodeId: CstId): bool {
  if (nodeId < 0) return false;
  if (moIsRule(arena, nodeId, CST_R_CONNECT_EQUATION)) return true;
  let c: CstId = cstFirstChild(arena, nodeId);
  while (c >= 0) {
    if (cstFirstChild(arena, c) >= 0 && eqHasConnect(arena, c)) return true;
    c = cstNextSibling(arena, c);
  }
  return false;
}

function classIsPureArchetype(st: MoFlattenerState, classId: ClassId, depth: i32): bool {
  if (depth > 8 || classId < 0) return false;
  let cached: i64 = hashMapU64Get(st.pureArchCache, classId as u64, 0i64);
  if (cached != 0) return cached == 2;
  let tbl: MoClassTable = st.tbl;
  let arena: CstArena = tbl.arena;
  let ce: MoClassEntry = moClassEntry(tbl, classId);
  if ((ce as usize) == 0) {
    hashMapU64Set(st.pureArchCache, classId as u64, 1i64);
    return false;
  }
  let sec: ClassSections = moCollectClassSections(arena, ce.cstNodeId, 16);

  for (let ei: i32 = 0; ei < sec.eqCount; ei += 1) {
    if (eqHasConnect(arena, sec.eqSecs[ei])) {
      hashMapU64Set(st.pureArchCache, classId as u64, 1i64);
      return false;
    }
  }
  for (let li: i32 = 0; li < sec.elCount; li += 1) {
    let ch: CstId = cstFirstChild(arena, sec.elLists[li]);
    while (ch >= 0) {
      if (moIsRule(arena, ch, CST_R_ELEMENT)) {
        if (moFindChildRule(arena, ch, CST_R_EXTENDS_CLAUSE) >= 0) {
          hashMapU64Set(st.pureArchCache, classId as u64, 1i64);
          return false;
        }
        let cc: CstId = moFindChildRule(arena, ch, CST_R_COMPONENT_CLAUSE);
        if (cc >= 0) {
          let pfx: CompFlags = moCompClauseFlags(arena, cc, ch, sec.elProt[li]);
          if ((pfx & (MO_PFX_INNER | MO_PFX_OUTER)) != 0) {
            hashMapU64Set(st.pureArchCache, classId as u64, 1i64);
            return false;
          }
          let typeN: CstId = moCompClauseType(arena, cc);
          if (typeN >= 0) {
            let bTy: i32 = builtinTypeCode(cstTextPtr(arena, typeN), cstTextLen(arena, typeN));
            if (bTy < 0) {
              let subClsId: ClassId = moLookupClass(tbl, classId, cstTextPtr(arena, typeN), cstTextLen(arena, typeN));
              if (subClsId < 0 || moIsConnectorClass(tbl, subClsId) || !classIsPureArchetype(st, subClsId, depth + 1)) {
                hashMapU64Set(st.pureArchCache, classId as u64, 1i64);
                return false;
              }
            }
          }
        }
      }
      ch = cstNextSibling(arena, ch);
    }
  }
  hashMapU64Set(st.pureArchCache, classId as u64, 2i64);
  return true;
}

function resolveShortBuiltinClassUncached(
  st: MoFlattenerState,
  classId: ClassId,
  modEnvOutBox: ptr<usize>,
  pfxOutBox: ptr<CompFlags>,
  aliasDimsOut: ptr<CstId>,
  aliasDimCntBox: ptr<i32>,
  depth: i32
): i32 {
  if (depth > 8 || classId < 0) return -1;
  let arena: CstArena = st.arena;
  let ce: MoClassEntry = moClassEntry(st.tbl, classId);
  if ((ce as usize) == 0) return -1;
  let spec: CstId = moClassSpec(arena, ce.cstNodeId);
  if (spec < 0) return -1;

  let baseRef: CstId = CST_NONE;
  let modNodeId: CstId = CST_NONE;
  let specDims: CstId = CST_NONE;

  if (moIsRule(arena, spec, CST_R_SHORT_CLASS_SPECIFIER)) {
    if (moHasChildTok(arena, spec, TOK_KW_ENUMERATION)) {
      modEnvOutBox[0] = 0;
      return DAE_TYPE_INT;
    }
    baseRef = moFindChildRule(arena, spec, CST_R_TYPE_SPECIFIER);
    if (baseRef < 0) return -1;
    let tp: CstId = moFindChildRule(arena, spec, CST_R_TYPE_PREFIX);
    let refPfx: CompFlags = moTypePrefixFlags(arena, tp);
    if (refPfx > 0 && (pfxOutBox as usize) != 0) pfxOutBox[0] |= refPfx;
    modNodeId = moFindChildRule(arena, spec, CST_R_CLASS_MODIFICATION);
    specDims = moFindChildRule(arena, spec, CST_R_ARRAY_SUBSCRIPTS);
  } else if (moIsRule(arena, spec, CST_R_LONG_CLASS_SPECIFIER) && (ce.kindFlags & 255) == MO_CLS_TYPE) {
    let sec: ClassSections = moCollectClassSections(arena, ce.cstNodeId, 16);
    let badLong: bool = sec.eqCount > 0 || sec.algCount > 0;
    for (let li: i32 = 0; li < sec.elCount && !badLong; li += 1) {
      let ech: CstId = cstFirstChild(arena, sec.elLists[li]);
      while (ech >= 0) {
        if (moIsRule(arena, ech, CST_R_ELEMENT)) {
          if (moFindChildRule(arena, ech, CST_R_COMPONENT_CLAUSE) >= 0) { badLong = true; break; }
          let ext: CstId = moFindChildRule(arena, ech, CST_R_EXTENDS_CLAUSE);
          if (ext >= 0) {
            let ts: CstId = cstField_type(arena as usize, ext);
            if (ts < 0) ts = moFindChildRule(arena, ext, CST_R_TYPE_SPECIFIER);
            if (ts >= 0) {
              baseRef = ts;
              modNodeId = moFindChildRule(arena, ext, CST_R_CLASS_OR_INH_MODIFICATION);
            }
          }
        }
        ech = cstNextSibling(arena, ech);
      }
    }
    if (badLong) return -1;
  } else {
    return -1;
  }

  if (baseRef < 0) return -1;
  let bTy: i32 = builtinTypeCode(cstTextPtr(arena, baseRef), cstTextLen(arena, baseRef));
  if (bTy >= 0) {
    if (specDims >= 0 && (aliasDimsOut as usize) != 0 && (aliasDimCntBox as usize) != 0 && aliasDimCntBox[0] < 4) {
      aliasDimsOut[aliasDimCntBox[0]] = specDims;
      aliasDimCntBox[0] += 1;
    }
    if (modNodeId >= 0) {
      modEnvOutBox[0] = buildModEnv(st, classId, PATH_NONE, 0 as ModEnv, 0 as ModEnv, modNodeId) as usize;
    } else {
      modEnvOutBox[0] = 0;
    }
    return bTy;
  }

  let baseClsId: ClassId = moLookupClass(st.tbl, classId, cstTextPtr(arena, baseRef), cstTextLen(arena, baseRef));
  if (baseClsId < 0 || baseClsId == classId) return -1;
  let nestedBTy: i32 = resolveShortBuiltinClassUncached(st, baseClsId, modEnvOutBox, pfxOutBox, aliasDimsOut, aliasDimCntBox, depth + 1);
  if (nestedBTy >= 0) {
    if (specDims >= 0 && (aliasDimsOut as usize) != 0 && (aliasDimCntBox as usize) != 0 && aliasDimCntBox[0] < 4) {
      aliasDimsOut[aliasDimCntBox[0]] = specDims;
      aliasDimCntBox[0] += 1;
    }
    if (modNodeId >= 0) {
      let ownEnv: ModEnv = buildModEnv(st, classId, PATH_NONE, 0 as ModEnv, 0 as ModEnv, modNodeId);
      modEnvOutBox[0] = layerOuterEnvOnBase(st, modEnvOutBox[0] as ModEnv, ownEnv) as usize;
    }
  }
  return nestedBTy;
}

function resolveShortBuiltinClass(
  st: MoFlattenerState,
  classId: ClassId,
  modEnvOutBox: ptr<usize>,
  pfxOutBox: ptr<CompFlags>,
  aliasDimsOut: ptr<CstId>,
  aliasDimCntBox: ptr<i32>,
  depth: i32
): i32 {
  if (depth != 0 || classId < 0 || (st.dae as usize) != st.mainDaePtr) {
    return resolveShortBuiltinClassUncached(st, classId, modEnvOutBox, pfxOutBox, aliasDimsOut, aliasDimCntBox, depth);
  }
  let cPtr: usize = hashMapU64Get(st.shortBuiltinCache, classId as u64, 0i64) as usize;
  if (cPtr != 0) {
    let sc: ShortBuiltinCache = cPtr as ShortBuiltinCache;
    if ((modEnvOutBox as usize) != 0) modEnvOutBox[0] = sc.modEnvPtr;
    if ((pfxOutBox as usize) != 0) pfxOutBox[0] |= sc.pfx;
    if ((aliasDimsOut as usize) != 0 && (aliasDimCntBox as usize) != 0) {
      let cnt: i32 = sc.aliasDimCnt;
      if (cnt > 0 && aliasDimCntBox[0] < 4) { aliasDimsOut[aliasDimCntBox[0]] = sc.d0; aliasDimCntBox[0] += 1; }
      if (cnt > 1 && aliasDimCntBox[0] < 4) { aliasDimsOut[aliasDimCntBox[0]] = sc.d1; aliasDimCntBox[0] += 1; }
      if (cnt > 2 && aliasDimCntBox[0] < 4) { aliasDimsOut[aliasDimCntBox[0]] = sc.d2; aliasDimCntBox[0] += 1; }
      if (cnt > 3 && aliasDimCntBox[0] < 4) { aliasDimsOut[aliasDimCntBox[0]] = sc.d3; aliasDimCntBox[0] += 1; }
    }
    return sc.bTy;
  }

  let mark: usize = scratchMark();
  let cEnvBox: ptr<usize> = scratchAlloc(8) as ptr<usize>;
  let cPfxBox: ptr<CompFlags> = scratchAlloc(4) as ptr<CompFlags>;
  let cDims: ptr<CstId> = scratchAlloc(16) as ptr<CstId>;
  let cDimCntBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
  let bTy: i32 = resolveShortBuiltinClassUncached(st, classId, cEnvBox, cPfxBox, cDims, cDimCntBox, 0);

  let sc: ShortBuiltinCache = stdAlloc(sizeof(ShortBuiltinCache)) as ShortBuiltinCache;
  sc.bTy = bTy;
  sc.modEnvPtr = cEnvBox[0];
  sc.pfx = cPfxBox[0];
  sc.aliasDimCnt = cDimCntBox[0];
  sc.d0 = cDims[0] if sc.aliasDimCnt > 0 else CST_NONE;
  sc.d1 = cDims[1] if sc.aliasDimCnt > 1 else CST_NONE;
  sc.d2 = cDims[2] if sc.aliasDimCnt > 2 else CST_NONE;
  sc.d3 = cDims[3] if sc.aliasDimCnt > 3 else CST_NONE;
  hashMapU64Set(st.shortBuiltinCache, classId as u64, (sc as usize) as i64);
  scratchReset(mark);

  if ((modEnvOutBox as usize) != 0) modEnvOutBox[0] = sc.modEnvPtr;
  if ((pfxOutBox as usize) != 0) pfxOutBox[0] |= sc.pfx;
  if ((aliasDimsOut as usize) != 0 && (aliasDimCntBox as usize) != 0) {
    let cnt: i32 = sc.aliasDimCnt;
    if (cnt > 0 && aliasDimCntBox[0] < 4) { aliasDimsOut[aliasDimCntBox[0]] = sc.d0; aliasDimCntBox[0] += 1; }
    if (cnt > 1 && aliasDimCntBox[0] < 4) { aliasDimsOut[aliasDimCntBox[0]] = sc.d1; aliasDimCntBox[0] += 1; }
    if (cnt > 2 && aliasDimCntBox[0] < 4) { aliasDimsOut[aliasDimCntBox[0]] = sc.d2; aliasDimCntBox[0] += 1; }
    if (cnt > 3 && aliasDimCntBox[0] < 4) { aliasDimsOut[aliasDimCntBox[0]] = sc.d3; aliasDimCntBox[0] += 1; }
  }
  return bTy;
}

function findModBindingCstNode(arena: CstArena, modCstId: CstId): CstId {
  if (modCstId < 0) return CST_NONE;
  let rhs: CstId = moModBindingExpr(arena, modCstId);
  return moUnwrapExpr(arena, rhs) if rhs >= 0 else CST_NONE;
}

function exprUsesUnboundVar(dae: DaeBuilder, exprId: ExprId, depth: i32): bool {
  if (exprId < 0 || depth > 16) return false;
  let e: DaeExprRec = dbExprPtr(dae as usize, exprId) as DaeExprRec;
  if ((e as usize) == 0) return false;
  if (e.kind == DB_EXPR_VAR) {
    let v: DaeVarRec = dbVarPtr(dae as usize, e.data1) as DaeVarRec;
    if ((v as usize) == 0) return true;
    if (v.bindExpr >= 0) return exprUsesUnboundVar(dae, v.bindExpr, depth + 1);
    return true;
  }
  if (e.kind == DB_EXPR_NEG) return exprUsesUnboundVar(dae, e.left, depth + 1);
  if (e.kind == DB_EXPR_BIN) {
    return exprUsesUnboundVar(dae, e.left, depth + 1) || exprUsesUnboundVar(dae, e.right, depth + 1);
  }
  if (e.kind == DB_EXPR_IF) {
    return exprUsesUnboundVar(dae, e.data1, depth + 1) ||
      exprUsesUnboundVar(dae, e.left, depth + 1) ||
      exprUsesUnboundVar(dae, e.right, depth + 1);
  }
  return false;
}

function appendDimsFromNode(
  st: MoFlattenerState,
  pathId: PathId,
  env: ModEnv,
  dimsN: CstId,
  arrBindCst: CstId,
  dimsArr: ptr<i32>,
  ndimBox: ptr<i32>,
  totalLenBox: ptr<i32>,
  emitUnknownErr: bool
): bool {
  if (dimsN < 0) return true;
  let arena: CstArena = st.arena;
  let dCh: CstId = cstFirstChild(arena, dimsN);
  while (dCh >= 0 && ndimBox[0] < 3) {
    if (moIsRule(arena, dCh, CST_R_SUBSCRIPT)) {
      let dv: i32 = 0;
      let sub0: CstId = cstFirstChild(arena, dCh);
      if (moIsTok(arena, sub0, TOK_COLON)) {
        if (arrBindCst >= 0) {
          let tmpArr: ptr<ExprId> = scratchAlloc(1024 * 4) as ptr<ExprId>;
          let tmpR: ptr<i32> = scratchAlloc(4) as ptr<i32>;
          let cnt: i32 = moEvalArrayExpr(st, pathId, env, arrBindCst, tmpArr, 1024, tmpR, 0 as ptr<i32>);
          if (cnt > 0) dv = tmpR[0] if ndimBox[0] == 0 && tmpR[0] > 0 else cnt;
        } else if (emitUnknownErr) {
          diagBufEmit(st.dae.diagBufPtr, 4003, cstStart(arena, dCh), cstEnd(arena, dCh), "Array dimension must be known at compile time." as usize, 46);
        }
      } else {
        let dimE: ExprId = moLowerExpr(st, pathId, env, dCh);
        dv = moEvalExpr(st.dae, dimE, st.evalOkBox) as i32;
        if (st.evalOkBox[0] == 0 || dv <= 0) {
          let eCnt: i32 = moEnumLiteralCount(st, env, dCh);
          if (eCnt > 0) dv = eCnt;
          else if ((st.evalOkBox[0] == 0 || exprUsesUnboundVar(st.dae, dimE, 0)) && emitUnknownErr) {
            diagBufEmit(st.dae.diagBufPtr, 4003, cstStart(arena, dCh), cstEnd(arena, dCh), "Array dimension must be known at compile time." as usize, 46);
          }
        }
      }
      if (dv <= 0) return false;
      dimsArr[ndimBox[0]] = dv;
      totalLenBox[0] *= dv;
      ndimBox[0] += 1;
    }
    dCh = cstNextSibling(arena, dCh);
  }
  return true;
}

function emitBuiltinComponent(
  st: MoFlattenerState,
  compCstId: CstId,
  pathId: PathId,
  env: ModEnv,
  childModEnv: ModEnv,
  modN: CstId,
  declDimsN: CstId,
  clauseDimsN: CstId,
  aliasDimsPtr: ptr<CstId>,
  aliasDimCnt: i32,
  compNamePtr: usize,
  compNameLen: i32,
  compNameId: NameId,
  pfx: CompFlags,
  compModEntry: ModEntry,
  bTy: i32,
  connectorPortId: PortId,
  slotCounterBox: ptr<i32>,
  isSelfConn: bool
): void {
  let mark: usize = scratchMark();
  let arena: CstArena = st.arena;
  let daePtr: usize = st.dae as usize;
  let hasEval: bool = compAnnotationHasEvaluate(st, compCstId);
  let vFlags: i32 = prefixToVarFlags(pfx, hasEval);
  let variability: i32 = prefixToVariability(pfx);
  let causality: i32 = prefixToCausality(pfx);
  let qbLenBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
  let qbPtr: usize = moBuildQualifiedScratch(st, pathId, compNamePtr, compNameLen, qbLenBox);
  let qbLen: i32 = qbLenBox[0];

  let bindExpr: ExprId = findModBindingExpr(st, pathId, env, modN);
  let startVal: f64 = 0.0;
  let isFinalDecl: bool = (pfx & MO_PFX_FINAL) != 0;
  let arrBindCst: CstId = findModBindingCstNode(arena, modN);
  if ((compModEntry as usize) != 0 && !(isFinalDecl && bindExpr >= 0)) {
    if (compModEntry.valExprId >= 0) bindExpr = compModEntry.valExprId;
    if (compModEntry.hasVal != 0) startVal = compModEntry.valF64;
    let outerArrCst: CstId = hashMapU64Get(st.arrayModCstMap, (compModEntry as usize) as u64, -1i64) as CstId;
    if (outerArrCst >= 0) arrBindCst = outerArrCst;
  }
  if (bindExpr >= 0) {
    let ev: f64 = moEvalExpr(st.dae, bindExpr, st.evalOkBox);
    if (st.evalOkBox[0] != 0) startVal = ev;
    if (isFinalDecl && (env as usize) != 0) {
      modEnvSet(env as usize, compNameId, MOD_FLAG_FINAL, st.evalOkBox[0], startVal, bindExpr, CLASS_NONE, 0);
    }
  }
  if ((childModEnv as usize) != 0) {
    let startId: NameId = moIntern(st, "start" as usize, 5);
    let sm: ModEntry = modEnvLookup(childModEnv as usize, startId) as ModEntry;
    if ((sm as usize) != 0 && sm.hasVal != 0) {
      startVal = sm.valF64;
    }
  }

  let dimsArr: ptr<i32> = scratchAlloc(16) as ptr<i32>;
  let ndimBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
  let totalLenBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
  ndimBox[0] = 0;
  totalLenBox[0] = 0;
  if (declDimsN >= 0 || clauseDimsN >= 0 || aliasDimCnt > 0) {
    let emitUnknownErr: bool = (pfx & (MO_PFX_INPUT | MO_PFX_OUTPUT)) == 0 && !moIsRecordClass(st.tbl, st.curScopeClassId);
    totalLenBox[0] = 1;
    let dimsOk: bool = appendDimsFromNode(st, pathId, env, declDimsN, arrBindCst, dimsArr, ndimBox, totalLenBox, emitUnknownErr);
    if (dimsOk) dimsOk = appendDimsFromNode(st, pathId, env, clauseDimsN, arrBindCst, dimsArr, ndimBox, totalLenBox, emitUnknownErr);
    for (let ai: i32 = aliasDimCnt - 1; ai >= 0 && dimsOk; ai -= 1) {
      dimsOk = appendDimsFromNode(st, pathId, env, aliasDimsPtr[ai], arrBindCst, dimsArr, ndimBox, totalLenBox, emitUnknownErr);
    }
    if (!dimsOk || ndimBox[0] == 0) totalLenBox[0] = 0;
  }
  let ndim: i32 = ndimBox[0];
  let totalLen: i32 = totalLenBox[0];

  if (totalLen > 0) {
    let doScalarize: bool = st.arrayMode == MO_ARRAY_SCALARIZE || (st.arrayMode == MO_ARRAY_AUTO && totalLen <= 32);
    if (doScalarize) {
      let firstVid: VarId = VAR_NONE;
      if (ndim == 1) {
        firstVid = dbAddArrayVar(daePtr, qbPtr, qbLen, dimsArr[0], bTy, variability, causality, vFlags, startVal);
      } else if (ndim == 2) {
        let eb: usize = scratchAlloc(qbLen + 32);
        memory.copy(eb, qbPtr, qbLen);
        store<u8>(eb + (qbLen as usize), 91u8);
        for (let r: i32 = 1; r <= dimsArr[0]; r += 1) {
          let p1: i32 = qbLen + 1 + writeI32Mem(eb + ((qbLen + 1) as usize), r);
          store<u8>(eb + (p1 as usize), 44u8);
          p1 += 1;
          for (let c: i32 = 1; c <= dimsArr[1]; c += 1) {
            let p2: i32 = p1 + writeI32Mem(eb + (p1 as usize), c);
            store<u8>(eb + (p2 as usize), 93u8);
            let v: VarId = dbAddVar(daePtr, eb, p2 + 1, bTy, variability, causality, vFlags, startVal);
            if (firstVid < 0) firstVid = v;
          }
        }
      } else {
        let eb: usize = scratchAlloc(qbLen + 48);
        memory.copy(eb, qbPtr, qbLen);
        store<u8>(eb + (qbLen as usize), 91u8);
        for (let i0: i32 = 1; i0 <= dimsArr[0]; i0 += 1) {
          let p1: i32 = qbLen + 1 + writeI32Mem(eb + ((qbLen + 1) as usize), i0);
          store<u8>(eb + (p1 as usize), 44u8);
          p1 += 1;
          for (let i1: i32 = 1; i1 <= dimsArr[1]; i1 += 1) {
            let p2: i32 = p1 + writeI32Mem(eb + (p1 as usize), i1);
            store<u8>(eb + (p2 as usize), 44u8);
            p2 += 1;
            for (let i2: i32 = 1; i2 <= dimsArr[2]; i2 += 1) {
              let p3: i32 = p2 + writeI32Mem(eb + (p2 as usize), i2);
              store<u8>(eb + (p3 as usize), 93u8);
              let v: VarId = dbAddVar(daePtr, eb, p3 + 1, bTy, variability, causality, vFlags, startVal);
              if (firstVid < 0) firstVid = v;
            }
          }
        }
      }
      if (isSelfConn && connectorPortId < 0 && firstVid >= 0 && ndim == 1) {
        let eb: usize = scratchAlloc(compNameLen + 16);
        memory.copy(eb, compNamePtr, compNameLen);
        store<u8>(eb + (compNameLen as usize), 91u8);
        for (let idx: i32 = 1; idx <= totalLen; idx += 1) {
          let p1: i32 = compNameLen + 1 + writeI32Mem(eb + ((compNameLen + 1) as usize), idx);
          store<u8>(eb + (p1 as usize), 93u8);
          let elemId: NameId = moIntern(st, eb, p1 + 1);
          let ePath: PathId = moPathIntern(st, pathId, elemId);
          let ep: PortId = cgNewPort(st.cgPtr);
          hashMapU64Set(st.portMap, ePath as u64, ep as i64);
          cgAddPortVar(st.cgPtr, ep, 0, firstVid + idx - 1);
        }
      } else if (connectorPortId >= 0 && firstVid >= 0) {
        for (let k: i32 = 0; k < totalLen; k += 1) {
          cgAddPortVar(st.cgPtr, connectorPortId, slotCounterBox[0], firstVid + k);
          slotCounterBox[0] += 1;
        }
      }
      if ((pfx & MO_PFX_INNER) != 0 && firstVid >= 0) {
        hashMapU64Set(st.innerArrayMap, compNameId as u64, firstVid as i64);
        hashMapU64Set(st.innerMap, compNameId as u64, firstVid as i64);
      }
      if ((pfx & MO_PFX_OUTER) != 0 && firstVid >= 0) {
        let innerFirst: VarId = hashMapU64Get(st.innerArrayMap, compNameId as u64, -1i64) as VarId;
        if (innerFirst >= 0) {
          for (let k: i32 = 0; k < totalLen; k += 1) {
            if (variability == DAE_VAR_PARAM || variability == DAE_VAR_CONST) {
              dbSetVarBind(daePtr, firstVid + k, dbExprVar(daePtr, innerFirst + k));
            } else {
              dbAddEq(daePtr, DB_EQ_SIMPLE, dbExprVar(daePtr, firstVid + k), dbExprVar(daePtr, innerFirst + k), 0);
            }
          }
        }
      }
      if (arrBindCst >= 0 && firstVid >= 0) {
        let maxBind: i32 = totalLen if totalLen < 4096 else 4096;
        let bExprs: ptr<ExprId> = scratchAlloc(maxBind * 4) as ptr<ExprId>;
        let bCnt: i32 = moEvalArrayExpr(st, pathId, env, arrBindCst, bExprs, maxBind, 0 as ptr<i32>, 0 as ptr<i32>);
        if (bCnt > 0) {
          for (let idx: i32 = 0; idx < bCnt && idx < totalLen; idx += 1) {
            let evId: VarId = firstVid + idx;
            dbSetVarBind(daePtr, evId, bExprs[idx]);
            if (variability == DAE_VAR_CONTINUOUS || variability == DAE_VAR_DISCRETE) {
              dbAddEq(daePtr, DB_EQ_SIMPLE, dbExprVar(daePtr, evId), bExprs[idx], 0);
            }
          }
        }
      }
    } else {
      let vid: VarId = dbAddVar(daePtr, qbPtr, qbLen, bTy, variability, causality, vFlags, startVal);
      let sh: usize = shapeNew1(dimsArr[0]) if ndim == 1 else (shapeNew2(dimsArr[0], dimsArr[1]) if ndim == 2 else shapeNew3(dimsArr[0], dimsArr[1], dimsArr[2]));
      dbSetVarShape(daePtr, vid, sh);
    }
  } else {
    let vid: VarId = dbAddVar(daePtr, qbPtr, qbLen, bTy, variability, causality, vFlags, startVal);
    if (bindExpr >= 0) {
      dbSetVarBind(daePtr, vid, bindExpr);
      if (variability == DAE_VAR_CONTINUOUS || variability == DAE_VAR_DISCRETE) {
        dbAddEq(daePtr, DB_EQ_SIMPLE, dbExprVar(daePtr, vid), bindExpr, 0);
      }
    }
    if ((pfx & MO_PFX_INNER) != 0) hashMapU64Set(st.innerMap, compNameId as u64, vid as i64);
    if ((pfx & MO_PFX_OUTER) != 0) {
      let innerVid: VarId = hashMapU64Get(st.innerMap, compNameId as u64, -1i64) as VarId;
      if (innerVid >= 0) {
        if (variability == DAE_VAR_PARAM || variability == DAE_VAR_CONST) {
          dbSetVarBind(daePtr, vid, dbExprVar(daePtr, innerVid));
        } else {
          dbAddEq(daePtr, DB_EQ_SIMPLE, dbExprVar(daePtr, vid), dbExprVar(daePtr, innerVid), 0);
        }
      }
    }
    if (isSelfConn && connectorPortId < 0) {
      let childPathId: PathId = moPathIntern(st, pathId, compNameId);
      let subPortId: PortId = cgNewPort(st.cgPtr);
      hashMapU64Set(st.portMap, childPathId as u64, subPortId as i64);
      cgAddPortVar(st.cgPtr, subPortId, 0, vid);
    } else if (connectorPortId >= 0) {
      cgAddPortVar(st.cgPtr, connectorPortId, slotCounterBox[0], vid);
      slotCounterBox[0] += 1;
    }
  }
  scratchReset(mark);
}

function layerOuterEnvOnBase(st: MoFlattenerState, baseEnv: ModEnv, outerEnv: ModEnv): ModEnv {
  if ((outerEnv as usize) == 0) return baseEnv;
  if ((baseEnv as usize) == 0) return outerEnv;
  let mark: usize = scratchMark();
  let res: ModEnv = modEnvNew(baseEnv as usize) as ModEnv;
  let frames: ptr<usize> = scratchAlloc(32 * 8) as ptr<usize>;
  let fc: i32 = 0;
  let cur: ModEnv = outerEnv;
  while ((cur as usize) != 0 && fc < 32) {
    frames[fc] = cur as usize;
    fc += 1;
    cur = cur.parentPtr as ModEnv;
  }
  let entries: ptr<usize> = scratchAlloc(128 * 8) as ptr<usize>;
  let fi: i32 = fc - 1;
  while (fi >= 0) {
    let ec: i32 = 0;
    let curEnv: ModEnv = frames[fi] as ModEnv;
    let e: ModEntry = curEnv.headPtr as ModEntry;
    while ((e as usize) != 0 && ec < 128) {
      entries[ec] = e as usize;
      ec += 1;
      e = e.nextPtr as ModEntry;
    }
    let ei: i32 = ec - 1;
    while (ei >= 0) {
      let ent: ModEntry = entries[ei] as ModEntry;
      let baseEnt: ModEntry = modEnvLookup(res as usize, ent.nameId) as ModEntry;
      let effRedecl: ClassId = ent.redeclareClassId if ent.redeclareClassId >= 0 else (baseEnt.redeclareClassId if (baseEnt as usize) != 0 else CLASS_NONE);
      let effNested: usize = ent.nestedEnvPtr;
      if ((baseEnt as usize) != 0 && baseEnt.nestedEnvPtr != 0 && ent.nestedEnvPtr != 0) {
        effNested = layerOuterEnvOnBase(st, baseEnt.nestedEnvPtr as ModEnv, ent.nestedEnvPtr as ModEnv) as usize;
      } else if (effNested == 0 && (baseEnt as usize) != 0) {
        effNested = baseEnt.nestedEnvPtr;
      }
      let effHasVal: i32 = ent.hasVal if ent.hasVal != 0 else (baseEnt.hasVal if (baseEnt as usize) != 0 else 0);
      let effValF64: f64 = ent.valF64 if ent.hasVal != 0 else (baseEnt.valF64 if (baseEnt as usize) != 0 else 0.0);
      let effValExpr: ExprId = ent.valExprId if ent.valExprId >= 0 else (baseEnt.valExprId if (baseEnt as usize) != 0 else EXPR_NONE);
      modEnvSet(res as usize, ent.nameId, ent.flags, effHasVal, effValF64, effValExpr, effRedecl, effNested);
      let arrCst: i64 = hashMapU64Get(st.arrayModCstMap, entries[ei] as u64, -1i64);
      if (arrCst >= 0) {
        let newMe: usize = res.headPtr;
        hashMapU64Set(st.arrayModCstMap, newMe as u64, arrCst);
      }
      ei -= 1;
    }
    fi -= 1;
  }
  scratchReset(mark);
  return res;
}

function buildArrayElemModEnv(
  st: MoFlattenerState,
  pathId: PathId,
  parentModEnv: ModEnv,
  modN: CstId,
  baseChildEnv: ModEnv,
  elemIdx1: i32
): ModEnv {
  if (modN < 0) return baseChildEnv;
  let arena: CstArena = st.arena;
  let cmId: CstId = moModClassMod(arena, modN);
  if (cmId < 0) return baseChildEnv;
  let mark: usize = scratchMark();
  let customEnv: ModEnv = 0 as ModEnv;
  let argList: CstId = moFindChildRule(arena, cmId, CST_R_ARGUMENT_LIST);
  let ch: CstId = cstFirstChild(arena, argList) if argList >= 0 else CST_NONE;
  let arr: ptr<ExprId> = scratchAlloc(256 * 4) as ptr<ExprId>;
  while (ch >= 0) {
    if (moIsRule(arena, ch, CST_R_ARGUMENT)) {
      let ua: UnpackedArg = moUnpackArgument(arena, ch);
      if (ua.valid && (ua.modFlags & MO_MOD_EACH) == 0 && ua.targetName >= 0 && ua.valCst >= 0) {
        let nextN: CstId = moUnwrapExpr(arena, ua.valCst);
        let cnt: i32 = moEvalArrayExpr(st, pathId, parentModEnv, nextN, arr, 256, 0 as ptr<i32>, 0 as ptr<i32>);
        if (cnt > 0 && elemIdx1 - 1 < cnt) {
          if ((customEnv as usize) == 0) customEnv = modEnvNew(baseChildEnv as usize) as ModEnv;
          let ve: ExprId = arr[elemIdx1 - 1];
          let vf: f64 = moEvalExpr(st.dae, ve, st.evalOkBox);
          modEnvSet(customEnv as usize, moIntern(st, cstTextPtr(arena, ua.targetName), cstTextLen(arena, ua.targetName)), 0, st.evalOkBox[0], vf, ve, CLASS_NONE, 0);
        }
      }
    }
    ch = cstNextSibling(arena, ch);
  }
  scratchReset(mark);
  return customEnv if (customEnv as usize) != 0 else baseChildEnv;
}

function flattenClassBody(
  st: MoFlattenerState,
  classId: ClassId,
  pathId: PathId,
  env: ModEnv,
  connectorPortId: PortId,
  slotCounterBox: ptr<i32>
): void {
  if (st.bodyDepth >= 16) return;
  for (let bi: i32 = 0; bi < st.bodyDepth; bi += 1) {
    if (st.bodyStackPtr[bi] == classId) return;
  }
  let ce: MoClassEntry = moClassEntry(st.tbl, classId);
  if ((ce as usize) == 0) return;
  st.bodyStackPtr[st.bodyDepth] = classId;
  st.bodyDepth += 1;
  let mark: usize = scratchMark();
  let arena: CstArena = st.arena;
  let daePtr: usize = st.dae as usize;
  let clsCst: CstId = ce.cstNodeId;
  let prevScopeCls: ClassId = st.curScopeClassId;
  st.curScopeClassId = classId;

  let shortSpec: CstId = moClassSpec(arena, clsCst);
  if (shortSpec >= 0 && moIsRule(arena, shortSpec, CST_R_SHORT_CLASS_SPECIFIER)) {
    if (!moHasChildTok(arena, shortSpec, TOK_KW_ENUMERATION)) {
      let ts: CstId = moFindChildRule(arena, shortSpec, CST_R_TYPE_SPECIFIER);
      if (ts >= 0) {
        let baseClsId: ClassId = moLookupClassWithRedecl(st, classId, env, cstTextPtr(arena, ts), cstTextLen(arena, ts));
        if (baseClsId >= 0) {
          let modN: CstId = moFindChildRule(arena, shortSpec, CST_R_CLASS_MODIFICATION);
          let ownEnv: ModEnv = buildModEnv(st, classId, pathId, 0 as ModEnv, env, modN) if modN >= 0 else (0 as ModEnv);
          let baseEnv: ModEnv = layerOuterEnvOnBase(st, ownEnv, env);
          let shortPfxN: CstId = moFindChildRule(arena, shortSpec, CST_R_TYPE_PREFIX);
          let shortPfx: CompFlags = moTypePrefixFlags(arena, shortPfxN) if shortPfxN >= 0 else 0;
          let savedInhPfx: i32 = st.inheritedPfx;
          st.inheritedPfx = (savedInhPfx | (shortPfx as i32)) & (MO_PFX_FLOW | MO_PFX_INPUT | MO_PFX_OUTPUT | MO_PFX_PARAM | MO_PFX_CONST | MO_PFX_DISCRETE);
          flattenClassBody(st, baseClsId, pathId, baseEnv, connectorPortId, slotCounterBox);
          st.inheritedPfx = savedInhPfx;
        }
      }
    }
    scratchReset(mark);
    st.curScopeClassId = prevScopeCls;
    st.bodyDepth -= 1;
    return;
  }

  let savedInnerIds: ptr<NameId> = scratchAlloc(32 * 4) as ptr<NameId>;
  let savedInnerPaths: ptr<i64> = scratchAlloc(32 * 8) as ptr<i64>;
  let savedInnerVars: ptr<i64> = scratchAlloc(32 * 8) as ptr<i64>;
  let savedInnerArrs: ptr<i64> = scratchAlloc(32 * 8) as ptr<i64>;
  let savedInnerCnt: i32 = 0;

  let sec: ClassSections = moCollectClassSections(arena, clsCst, 32);

  let effectiveModEnv: ModEnv = env;
  for (let li: i32 = 0; li < sec.elCount; li += 1) {
    let scanCh: CstId = cstFirstChild(arena, sec.elLists[li]);
    while (scanCh >= 0) {
      if (moIsRule(arena, scanCh, CST_R_ELEMENT)) {
        let subCls: CstId = moFindChildRule(arena, scanCh, CST_R_CLASS_DEFINITION);
        if (subCls >= 0 && (moClassKindFlags(arena, subCls, scanCh) & MO_CLS_REDECLARE_FLAG) != 0) {
          let cNameN: CstId = moClassNameNode(arena, subCls);
          let cSpec: CstId = moClassSpec(arena, subCls);
          let tgtRef: CstId = moFindChildRule(arena, cSpec, CST_R_TYPE_SPECIFIER) if (cSpec >= 0 && moIsRule(arena, cSpec, CST_R_SHORT_CLASS_SPECIFIER)) else CST_NONE;
          if (cNameN >= 0 && tgtRef >= 0) {
            let tgtClsId: ClassId = moLookupClass(st.tbl, classId, cstTextPtr(arena, tgtRef), cstTextLen(arena, tgtRef));
            if (tgtClsId >= 0) {
              if ((effectiveModEnv as usize) == (env as usize)) effectiveModEnv = modEnvNew(env as usize) as ModEnv;
              let cModN: CstId = moFindChildRule(arena, cSpec, CST_R_CLASS_MODIFICATION);
              let subEnv: ModEnv = buildModEnv(st, classId, pathId, 0 as ModEnv, effectiveModEnv, cModN) if cModN >= 0 else (0 as ModEnv);
              let cnId: NameId = moIntern(st, cstTextPtr(arena, cNameN), cstTextLen(arena, cNameN));
              modEnvSet(effectiveModEnv as usize, cnId, MOD_FLAG_REDECLARE, 0, 0.0, EXPR_NONE, tgtClsId, subEnv as usize);
            }
          }
        } else {
          let cc: CstId = moFindChildRule(arena, scanCh, CST_R_COMPONENT_CLAUSE);
          if (cc >= 0 && (moElemPrefixFlags(arena, scanCh, sec.elProt[li]) & MO_PFX_REDECLARE) != 0) {
            let rTypeN: CstId = moCompClauseType(arena, cc);
            let cList: CstId = moFindChildRule(arena, cc, CST_R_COMPONENT_LIST);
            let cd: CstId = cstFirstChild(arena, cList) if cList >= 0 else CST_NONE;
            while (cd >= 0) {
              if (moIsRule(arena, cd, CST_R_COMPONENT_DECLARATION)) {
                let rNameN: CstId = moDeclNameNode(arena, cd);
                if (rTypeN >= 0 && rNameN >= 0) {
                  let rClsId: ClassId = moLookupClassWithRedecl(st, classId, effectiveModEnv, cstTextPtr(arena, rTypeN), cstTextLen(arena, rTypeN));
                  if (rClsId >= 0) {
                    if ((effectiveModEnv as usize) == (env as usize)) effectiveModEnv = modEnvNew(env as usize) as ModEnv;
                    let rModN: CstId = moDeclMod(arena, cd);
                    let subEnv: ModEnv = buildModEnv(st, classId, pathId, 0 as ModEnv, effectiveModEnv, rModN) if rModN >= 0 else (0 as ModEnv);
                    let rnId: NameId = moIntern(st, cstTextPtr(arena, rNameN), cstTextLen(arena, rNameN));
                    modEnvSet(effectiveModEnv as usize, rnId, MOD_FLAG_REDECLARE, 0, 0.0, EXPR_NONE, rClsId, subEnv as usize);
                  }
                }
              }
              cd = cstNextSibling(arena, cd);
            }
          }
        }
      }
      scanCh = cstNextSibling(arena, scanCh);
    }
  }

  // 1. Extends clauses
  for (let li: i32 = 0; li < sec.elCount; li += 1) {
    let ch: CstId = cstFirstChild(arena, sec.elLists[li]);
    while (ch >= 0) {
      if (moIsRule(arena, ch, CST_R_ELEMENT)) {
        let ext: CstId = moFindChildRule(arena, ch, CST_R_EXTENDS_CLAUSE);
        if (ext >= 0) {
          let baseRef: CstId = cstField_type(arena as usize, ext);
          if (baseRef < 0) baseRef = moFindChildRule(arena, ext, CST_R_TYPE_SPECIFIER);
          let modN: CstId = moFindChildRule(arena, ext, CST_R_CLASS_OR_INH_MODIFICATION);
          if (baseRef >= 0) {
            let baseClsId: ClassId = moLookupClassWithRedecl(st, classId, effectiveModEnv, cstTextPtr(arena, baseRef), cstTextLen(arena, baseRef));
            if (baseClsId >= 0) {
              let extOwnEnv: ModEnv = buildModEnv(st, classId, pathId, 0 as ModEnv, effectiveModEnv, modN) if modN >= 0 else (0 as ModEnv);
              let baseEnv: ModEnv = layerOuterEnvOnBase(st, extOwnEnv, effectiveModEnv);
              flattenClassBody(st, baseClsId, pathId, baseEnv, connectorPortId, slotCounterBox);
            }
          }
        }
      }
      ch = cstNextSibling(arena, ch);
    }
  }

  // 2. Components (Pass 0: params/consts & unbound builtins; Pass 1: remaining components)
  let doneArr: ptr<CstId> = scratchAlloc(64 * 4) as ptr<CstId>;
  let doneCnt: i32 = 0;
  let doneOverflowMap: usize = 0;
  let shortEnvBoxPre: ptr<usize> = scratchAlloc(8) as ptr<usize>;
  let shortPfxBoxPre: ptr<CompFlags> = scratchAlloc(4) as ptr<CompFlags>;
  let aliasDimsPre: ptr<CstId> = scratchAlloc(16) as ptr<CstId>;
  let aliasDimCntBoxPre: ptr<i32> = scratchAlloc(4) as ptr<i32>;
  let subSlotBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
  let tmpLenBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
  for (let compPass: i32 = 0; compPass < 2; compPass += 1) {
    for (let li: i32 = 0; li < sec.elCount; li += 1) {
      let elCh: CstId = cstFirstChild(arena, sec.elLists[li]);
      while (elCh >= 0) {
        if (moIsRule(arena, elCh, CST_R_ELEMENT)) {
          let cc: CstId = moFindChildRule(arena, elCh, CST_R_COMPONENT_CLAUSE);
          if (cc >= 0) {
            let pfx: CompFlags = moCompClauseFlags(arena, cc, elCh, sec.elProt[li]) | (st.inheritedPfx as CompFlags);
            let typeN: CstId = moCompClauseType(arena, cc);
            let clauseDimsN: CstId = moFindChildRule(arena, cc, CST_R_ARRAY_SUBSCRIPTS);
            let cList: CstId = moFindChildRule(arena, cc, CST_R_COMPONENT_LIST);
            let ch: CstId = cstFirstChild(arena, cList) if cList >= 0 else CST_NONE;
            while (ch >= 0) {
              if (moIsRule(arena, ch, CST_R_COMPONENT_DECLARATION) && typeN >= 0) {
                let isDone: bool = false;
                if (compPass == 1) {
                  let lim: i32 = doneCnt if doneCnt < 64 else 64;
                  for (let di: i32 = 0; di < lim; di += 1) {
                    if (doneArr[di] == ch) { isDone = true; break; }
                  }
                  if (!isDone && doneOverflowMap != 0) {
                    isDone = hashMapU64Get(doneOverflowMap, ch as u64, 0i64) != 0;
                  }
                }
                if (isDone) { ch = cstNextSibling(arena, ch); continue; }

                let nameN: CstId = moDeclNameNode(arena, ch);
                if (nameN < 0) { ch = cstNextSibling(arena, ch); continue; }
                let compNamePtr: usize = cstTextPtr(arena, nameN);
                let compNameLen: i32 = cstTextLen(arena, nameN);
                let compNameId: NameId = moIntern(st, compNamePtr, compNameLen);

                if ((pfx & MO_PFX_REDECLARE) != 0) {
                  let qbPtr: usize = moBuildQualifiedScratch(st, pathId, compNamePtr, compNameLen, tmpLenBox);
                  let alreadyVar: VarId = moFindVarFast(st, qbPtr, tmpLenBox[0]);
                  let alreadyPath: bool = moFindPathChild(st, pathId, compNameId) >= 0;
                  if (alreadyVar >= 0 || alreadyPath) {
                    if (doneCnt < 64) { doneArr[doneCnt] = ch; doneCnt += 1; }
                    else {
                      if (doneOverflowMap == 0) doneOverflowMap = hashMapU64New(0, 64);
                      hashMapU64Set(doneOverflowMap, ch as u64, 1i64);
                    }
                    ch = cstNextSibling(arena, ch);
                    continue;
                  }
                }

                let declDimsN: CstId = moDeclDims(arena, ch);
                let dimsN: CstId = declDimsN if declDimsN >= 0 else clauseDimsN;
                let modN: CstId = moDeclMod(arena, ch);
                let condExprN: CstId = moDeclCondExpr(arena, ch);

                let typePtr: usize = cstTextPtr(arena, typeN);
                let typeLen: i32 = cstTextLen(arena, typeN);
                let compModEntry: ModEntry = (modEnvLookup(effectiveModEnv as usize, compNameId) as ModEntry) if (effectiveModEnv as usize) != 0 else (0 as ModEntry);

                if (compPass == 0 && (pfx & (MO_PFX_PARAM | MO_PFX_CONST)) == 0 && findModBindingCstNode(arena, modN) >= 0 && ((compModEntry as usize) == 0 || (compModEntry.flags & MO_MOD_FLAG_BREAK) == 0)) {
                  ch = cstNextSibling(arena, ch);
                  continue;
                }

                let redeclClsId: ClassId = CLASS_NONE;
                if ((compModEntry as usize) != 0 && compModEntry.redeclareClassId >= 0) {
                  redeclClsId = compModEntry.redeclareClassId;
                }
                let bTyPre: i32 = -1 if redeclClsId >= 0 else builtinTypeCode(typePtr, typeLen);
                let compClsIdPre: ClassId = CLASS_NONE if bTyPre >= 0 else (redeclClsId if redeclClsId >= 0 else moLookupClassWithRedecl(st, classId, effectiveModEnv, typePtr, typeLen));
                shortEnvBoxPre[0] = 0;
                shortPfxBoxPre[0] = 0;
                aliasDimCntBoxPre[0] = 0;
                let shortBTyPre: i32 = resolveShortBuiltinClass(st, compClsIdPre, shortEnvBoxPre, shortPfxBoxPre, aliasDimsPre, aliasDimCntBoxPre, 0) if (bTyPre < 0 && compClsIdPre >= 0) else -1;

                if ((compModEntry as usize) != 0 && (compModEntry.flags & MO_MOD_FLAG_BREAK) != 0) {
                  if (doneCnt < 64) { doneArr[doneCnt] = ch; doneCnt += 1; }
                  else {
                    if (doneOverflowMap == 0) doneOverflowMap = hashMapU64New(0, 64);
                    hashMapU64Set(doneOverflowMap, ch as u64, 1i64);
                  }
                  let invalidBreak: bool = bTyPre >= 0 || shortBTyPre >= 0 || (compClsIdPre >= 0 && (moIsRecordClass(st.tbl, compClsIdPre) || moIsFunctionClass(st.tbl, compClsIdPre)));
                  if (invalidBreak) {
                    let mb: usize = moScratchBufNew(compNameLen + 80);
                    stdBufStr(mb, "Invalid use of break on component '" as ptr<u8>);
                    stdBufSlice(mb, compNamePtr, compNameLen);
                    stdBufStr(mb, "', component must be a model, block, or connector." as ptr<u8>);
                    diagBufEmit(st.dae.diagBufPtr, 2004, cstStart(arena, ch), cstEnd(arena, ch), stdBufDataPtr(mb), stdBufLen(mb));
                  }
                  ch = cstNextSibling(arena, ch);
                  continue;
                }

                if (compPass == 0) {
                  let isAnyBuiltin: bool = bTyPre >= 0 || shortBTyPre >= 0;
                  let isEarlyEligible: bool = isAnyBuiltin && ((pfx & (MO_PFX_PARAM | MO_PFX_CONST)) != 0 || findModBindingCstNode(arena, modN) < 0);
                  if (!isEarlyEligible) {
                    ch = cstNextSibling(arena, ch);
                    continue;
                  }
                  if (doneCnt < 64) { doneArr[doneCnt] = ch; doneCnt += 1; }
                  else {
                    if (doneOverflowMap == 0) doneOverflowMap = hashMapU64New(0, 64);
                    hashMapU64Set(doneOverflowMap, ch as u64, 1i64);
                  }
                }

                if (condExprN >= 0) {
                  let ceCond: ExprId = moLowerExpr(st, pathId, effectiveModEnv, condExprN);
                  let condVal: f64 = moEvalExpr(st.dae, ceCond, st.evalOkBox);
                  if (st.evalOkBox[0] != 0 && condVal == 0.0) {
                    ch = cstNextSibling(arena, ch);
                    continue;
                  }
                }

                if ((pfx & MO_PFX_INNER) != 0 && savedInnerCnt < 32) {
                  savedInnerIds[savedInnerCnt] = compNameId;
                  savedInnerPaths[savedInnerCnt] = hashMapU64Get(st.innerCompMap, compNameId as u64, -2i64);
                  savedInnerVars[savedInnerCnt] = hashMapU64Get(st.innerMap, compNameId as u64, -1i64);
                  savedInnerArrs[savedInnerCnt] = hashMapU64Get(st.innerArrayMap, compNameId as u64, -1i64);
                  savedInnerCnt += 1;
                }

                let childModEnv: ModEnv = buildModEnv(st, classId, pathId, 0 as ModEnv, effectiveModEnv, modN);

                if ((compModEntry as usize) != 0 && compModEntry.nestedEnvPtr != 0) {
                  childModEnv = layerOuterEnvOnBase(st, childModEnv, compModEntry.nestedEnvPtr as ModEnv);
                }

                let bTy: i32 = bTyPre;
                if (bTy >= 0) {
                  emitBuiltinComponent(
                    st, ch, pathId, effectiveModEnv, childModEnv, modN, declDimsN, clauseDimsN,
                    0 as ptr<CstId>, 0, compNamePtr, compNameLen, compNameId, pfx, compModEntry, bTy,
                    connectorPortId, slotCounterBox, false
                  );
                } else {
                  let compClsId: ClassId = compClsIdPre;
                  if (compClsId >= 0 && (effectiveModEnv as usize) != 0) {
                    let pe: ModEntry = effectiveModEnv.headPtr as ModEntry;
                    let propEnv: ModEnv = 0 as ModEnv;
                    while ((pe as usize) != 0) {
                      if (pe.redeclareClassId >= 0) {
                        if ((propEnv as usize) == 0) propEnv = modEnvNew(childModEnv as usize) as ModEnv;
                        if (modEnvLookup(propEnv as usize, pe.nameId) == 0) {
                          modEnvSet(propEnv as usize, pe.nameId, pe.flags, pe.hasVal, pe.valF64, pe.valExprId, pe.redeclareClassId, pe.nestedEnvPtr);
                        }
                      }
                      pe = pe.nextPtr as ModEntry;
                    }
                    if ((propEnv as usize) != 0) childModEnv = propEnv;
                  }
                  if (compClsId >= 0) {
                    let shortBTy: i32 = shortBTyPre;
                    if (shortBTy >= 0) {
                      let shortEnv: ModEnv = shortEnvBoxPre[0] as ModEnv;
                      let mergedShortEnv: ModEnv = layerOuterEnvOnBase(st, shortEnv, childModEnv);
                      let selfConn: bool = moIsConnectorClass(st.tbl, compClsId);
                      emitBuiltinComponent(
                        st, ch, pathId, effectiveModEnv, mergedShortEnv, modN, declDimsN, clauseDimsN,
                        aliasDimsPre, aliasDimCntBoxPre[0], compNamePtr, compNameLen, compNameId, pfx | shortPfxBoxPre[0], compModEntry, shortBTy,
                        connectorPortId, slotCounterBox, selfConn
                      );
                    } else {
                      compClsId = moResolveClassAlias(st.tbl, compClsId);

                      if ((pfx & MO_PFX_OUTER) != 0 && (pfx & MO_PFX_INNER) == 0) {
                        let innerPath: i64 = hashMapU64Get(st.innerCompMap, compNameId as u64, -2i64);
                        if (innerPath != (-2i64)) {
                          hashMapU64Set(st.outerAliasMap, moPairKey(pathId, compNameId), innerPath);
                          ch = cstNextSibling(arena, ch);
                          continue;
                        }
                      }

                      if (moIsRecordClass(st.tbl, compClsId) && modN >= 0) {
                        let recBindRhs: CstId = findModBindingCstNode(arena, modN);
                        if (recBindRhs >= 0) {
                          let fNames: ptr<NameId> = scratchAlloc(64 * 4) as ptr<NameId>;
                          let fExprs: ptr<ExprId> = scratchAlloc(64 * 4) as ptr<ExprId>;
                          let fc: i32 = moEvalRecordExpr(st, pathId, effectiveModEnv, recBindRhs, compClsId, fNames, fExprs, 64);
                          if (fc > 0) {
                            if ((childModEnv as usize) == 0) childModEnv = modEnvNew(0) as ModEnv;
                            for (let fi: i32 = 0; fi < fc; fi += 1) {
                              let ve: ExprId = fExprs[fi];
                              let vf: f64 = moEvalExpr(st.dae, ve, st.evalOkBox);
                              modEnvSet(childModEnv as usize, fNames[fi], 0, st.evalOkBox[0], vf, ve, CLASS_NONE, 0);
                            }
                          }
                        }
                      }
                      let compArrLen: i32 = 0;
                      if (dimsN >= 0) {
                        let cd0: CstId = moFindChildRule(arena, dimsN, CST_R_SUBSCRIPT);
                        if (cd0 >= 0) {
                          let cdE: ExprId = moLowerExpr(st, pathId, effectiveModEnv, cd0);
                          compArrLen = moEvalExpr(st.dae, cdE, st.evalOkBox) as i32;
                          if (st.evalOkBox[0] == 0 || compArrLen <= 0) {
                            let eCnt: i32 = moEnumLiteralCount(st, effectiveModEnv, cd0);
                            if (eCnt > 0) compArrLen = eCnt;
                            else if ((st.evalOkBox[0] == 0 || exprUsesUnboundVar(st.dae, cdE, 0)) &&
                                     (pfx & (MO_PFX_INPUT | MO_PFX_OUTPUT)) == 0 &&
                                     !moIsTok(arena, cstFirstChild(arena, cd0), TOK_COLON) &&
                                     (moClassEntry(st.tbl, classId).kindFlags & 256) == 0) {
                              diagBufEmit(st.dae.diagBufPtr, 4003, cstStart(arena, cd0), cstEnd(arena, cd0), "Array dimension must be known at compile time." as usize, 46);
                            }
                          }
                        }
                      }
                      let isConn: bool = moIsConnectorClass(st.tbl, compClsId);
                      let isExp: bool = moIsExpandableConnector(st.tbl, compClsId);
                      if (compArrLen > 0) {
                        let eb: usize = scratchAlloc(compNameLen + 16);
                        memory.copy(eb, compNamePtr, compNameLen);
                        store<u8>(eb + (compNameLen as usize), 91u8);
                        for (let idx: i32 = 1; idx <= compArrLen; idx += 1) {
                          let p1: i32 = compNameLen + 1 + writeI32Mem(eb + ((compNameLen + 1) as usize), idx);
                          store<u8>(eb + (p1 as usize), 93u8);
                          let elemNameId: NameId = moIntern(st, eb, p1 + 1);
                          let childPathId: PathId = moPathIntern(st, pathId, elemNameId);
                          hashMapU64Set(st.pathClassMap, childPathId as u64, compClsId as i64);
                          let subPortId: PortId = cgNewPort(st.cgPtr) if (isConn && !isExp) else PORT_NONE;
                          if (isExp) hashMapU64Set(st.expandableMap, childPathId as u64, 1i64);
                          else if (isConn) hashMapU64Set(st.portMap, childPathId as u64, subPortId as i64);
                          let elemModEnv: ModEnv = buildArrayElemModEnv(st, pathId, effectiveModEnv, modN, childModEnv, idx);
                          subSlotBox[0] = 0;
                          flattenClassBody(st, compClsId, childPathId, elemModEnv, subPortId, subSlotBox);
                        }
                      } else {
                        let childPathId: PathId = moPathIntern(st, pathId, compNameId);
                        hashMapU64Set(st.pathClassMap, childPathId as u64, compClsId as i64);
                        if ((pfx & MO_PFX_INNER) != 0) {
                          hashMapU64Set(st.innerCompMap, compNameId as u64, childPathId as i64);
                        }
                        let subPortId: PortId = cgNewPort(st.cgPtr) if (isConn && !isExp) else PORT_NONE;
                        if (isExp) hashMapU64Set(st.expandableMap, childPathId as u64, 1i64);
                        else if (isConn) hashMapU64Set(st.portMap, childPathId as u64, subPortId as i64);

                        let modH: i32 = modEnvHash(childModEnv as usize);
                        let pfxMask: i32 = MO_PFX_FLOW | MO_PFX_INPUT | MO_PFX_OUTPUT | MO_PFX_PARAM | MO_PFX_CONST | MO_PFX_DISCRETE;
                        let childInhPfx: i32 = ((pfx & pfxMask) if !isConn else (pfx & (MO_PFX_INPUT | MO_PFX_OUTPUT))) as i32;
                        let passPortId: PortId = subPortId if isConn else connectorPortId;
                        let passSlotBox: ptr<i32> = subSlotBox if isConn else slotCounterBox;
                        let isPureArch: bool = !isConn && (pfx & MO_PFX_INNER) == 0 && childInhPfx == 0 && connectorPortId < 0 && modH == 0 && classIsPureArchetype(st, compClsId, 0);
                        let cacheKey: u64 = moPairKey(compClsId, modH);
                        let cachedSub: usize = (hashMapU64Get(st.subDaeCache, cacheKey, 0i64) as usize) if isPureArch else 0;
                        if (cachedSub != 0) {
                          let qbPtr: usize = moBuildQualifiedScratch(st, pathId, compNamePtr, compNameLen, tmpLenBox);
                          dbComposeInto(daePtr, cachedSub, qbPtr, tmpLenBox[0]);
                        } else if (isPureArch) {
                          let savedDae: DaeBuilder = st.dae;
                          let savedInhPfx: i32 = st.inheritedPfx;
                          st.inheritedPfx = 0;
                          let subDae: DaeBuilder = daeBuilderNew(compNamePtr, compNameLen) as DaeBuilder;
                          st.dae = subDae;
                          subSlotBox[0] = 0;
                          flattenClassBody(st, compClsId, PATH_NONE, modEnvNew(0) as ModEnv, PORT_NONE, subSlotBox);
                          st.dae = savedDae;
                          st.inheritedPfx = savedInhPfx;
                          hashMapU64Set(st.subDaeCache, cacheKey, (subDae as usize) as i64);
                          let qbPtr: usize = moBuildQualifiedScratch(st, pathId, compNamePtr, compNameLen, tmpLenBox);
                          dbComposeInto(daePtr, subDae as usize, qbPtr, tmpLenBox[0]);
                        } else {
                          let savedInhPfx: i32 = st.inheritedPfx;
                          st.inheritedPfx = childInhPfx;
                          if (isConn) subSlotBox[0] = 0;
                          flattenClassBody(st, compClsId, childPathId, childModEnv, passPortId, passSlotBox);
                          st.inheritedPfx = savedInhPfx;
                        }
                      }
                    }
                  }
                }
              }
              ch = cstNextSibling(arena, ch);
            }
          }
        }
        elCh = cstNextSibling(arena, elCh);
      }
    }
  }

  // 3. Equations & Algorithms
  for (let ei: i32 = 0; ei < sec.eqCount; ei += 1) {
    let eqN: CstId = cstFirstChild(arena, sec.eqSecs[ei]);
    while (eqN >= 0) {
      if (moIsRule(arena, eqN, CST_R_SOME_EQUATION)) {
        lowerEquationNode(st, pathId, effectiveModEnv, eqN, sec.eqInit[ei]);
      }
      eqN = cstNextSibling(arena, eqN);
    }
  }
  for (let ai: i32 = 0; ai < sec.algCount; ai += 1) {
    moExecModelAlgSection(st, pathId, effectiveModEnv, sec.algSecs[ai], sec.algInit[ai]);
  }

  for (let si: i32 = savedInnerCnt - 1; si >= 0; si -= 1) {
    hashMapU64Set(st.innerCompMap, savedInnerIds[si] as u64, savedInnerPaths[si]);
    hashMapU64Set(st.innerMap, savedInnerIds[si] as u64, savedInnerVars[si]);
    hashMapU64Set(st.innerArrayMap, savedInnerIds[si] as u64, savedInnerArrs[si]);
  }
  st.curScopeClassId = prevScopeCls;
  st.bodyDepth -= 1;
  scratchReset(mark);
}

function resolvePostConnectExprs(st: MoFlattenerState): void {
  let b: DaeBuilder = st.dae;
  let daePtr: usize = b as usize;
  for (let i: i32 = 0; i < b.exprCount; i += 1) {
    let e: DaeExprRec = dbExprPtr(daePtr, i) as DaeExprRec;
    if ((e as usize) == 0 || e.kind != DB_EXPR_CALL) continue;
    let fk: i32 = e.data1;
    if (fk == DB_FN_DEF_CARD || fk == DB_FN_DEF_ISROOT) {
      let argL: DaeExprRec = dbExprPtr(daePtr, e.left) as DaeExprRec;
      let portId: PortId = argL.data1;
      let val: i32 = cgPortDegree(st.cgPtr, portId) if fk == DB_FN_DEF_CARD else (1 if cgIsRoot(st.cgPtr, portId) else 0);
      e.kind = DB_EXPR_INT;
      e.data1 = val;
      e.left = -1;
      e.right = -1;
    } else if (fk == DB_FN_DEF_INSTREAM || fk == DB_FN_DEF_ACTSTREAM) {
      let argL: DaeExprRec = dbExprPtr(daePtr, e.left) as DaeExprRec;
      let argR: DaeExprRec = dbExprPtr(daePtr, e.right) as DaeExprRec;
      let portId: PortId = argL.data1;
      let selfVar: VarId = argR.data1;
      let slotIdx: i32 = cgFindVarSlot(st.cgPtr, portId, selfVar);
      let repId: ExprId = cgBuildInStreamExpr(st.cgPtr, portId, slotIdx) if fk == DB_FN_DEF_INSTREAM else cgBuildActualStreamExpr(st.cgPtr, portId, slotIdx);
      if (repId < 0) repId = dbExprVar(daePtr, selfVar);
      let r: DaeExprRec = dbExprPtr(daePtr, repId) as DaeExprRec;
      if ((r as usize) != 0) {
        e.kind = r.kind;
        e.op = r.op;
        e.data1 = r.data1;
        e.left = r.left;
        e.right = r.right;
        e.extra = r.extra;
        e.realVal = r.realVal;
      }
    }
  }
}

function emitUnconnectedFlowZeros(st: MoFlattenerState): void {
  let g: ConnectGraph = st.cgPtr as ConnectGraph;
  if ((g as usize) == 0) return;
  let daePtr: usize = st.dae as usize;
  for (let p: i32 = 0; p < g.portCount; p += 1) {
    if (g.portDegreePtr[p] != 0 || ((g.portFlowHeadPtr as usize) != 0 && g.portFlowHeadPtr[p] >= 0)) continue;
    let cur: i32 = g.varListHeadPtr[p];
    while (cur >= 0) {
      if (g.pvIsFlowPtr[cur] != 0) {
        let vid: VarId = g.pvVarIdPtr[cur];
        if (vid >= 0) {
          let v: DaeVarRec = dbVarPtr(daePtr, vid) as DaeVarRec;
          if ((v as usize) != 0 && v.bindExpr < 0) {
            let np: usize = dbStrPtr(daePtr, v.nameId);
            let nl: i32 = dbStrLen(daePtr, v.nameId);
            let dots: i32 = 0;
            for (let k: i32 = 0; k < nl; k += 1) {
              if (load<u8>(np + (k as usize)) == (46u8)) dots += 1;
            }
            if (dots >= 2) {
              dbAddEq(daePtr, DB_EQ_SIMPLE, dbExprVar(daePtr, vid), dbExprReal(daePtr, 0.0), 0);
            }
          }
        }
      }
      cur = g.pvNextPtr[cur];
    }
  }
}

export function moFlattenClass(
  srcPtr: usize,
  srcLen: i32,
  classNamePtr: usize,
  classNameLen: i32,
  arrayMode: i32
): usize {
  let st: MoFlattenerState = moFlattenerStateNew(srcPtr, srcLen, classNamePtr, classNameLen, arrayMode);
  let rootClsId: ClassId = moLookupClass(st.tbl, CLASS_NONE, classNamePtr, classNameLen);
  if (rootClsId < 0) {
    let lastDot: i32 = -1;
    for (let i: i32 = 0; i < classNameLen; i += 1) {
      if (load<u8>(classNamePtr + (i as usize)) == (46u8)) lastDot = i;
    }
    if (lastDot >= 0 && lastDot + 1 < classNameLen) {
      rootClsId = moLookupClass(
        st.tbl,
        CLASS_NONE,
        classNamePtr + ((lastDot + 1) as usize),
        classNameLen - lastDot - 1
      );
    }
  }
  if (rootClsId < 0) {
    let msgB: StdBuf = stdBufNew(64) as StdBuf;
    stdBufStr(msgB as usize, "Class not found in scope." as ptr<u8>);
    diagBufEmit(st.dae.diagBufPtr, 2003, 0, 0, stdBufDataPtr(msgB as usize), stdBufLen(msgB as usize));
    return st.dae as usize;
  }
  let rootCe: MoClassEntry = moClassEntry(st.tbl, rootClsId);
  if ((rootCe as usize) != 0 && (rootCe.kindFlags & 255) == MO_CLS_PACKAGE) {
    let msgB: StdBuf = stdBufNew(classNameLen + 64) as StdBuf;
    stdBufStr(msgB as usize, "Cannot instantiate " as ptr<u8>);
    stdBufSlice(msgB as usize, classNamePtr, classNameLen);
    stdBufStr(msgB as usize, " due to class specialization package." as ptr<u8>);
    diagBufEmit(st.dae.diagBufPtr, 4017, cstStart(st.arena, rootCe.cstNodeId), cstEnd(st.arena, rootCe.cstNodeId), stdBufDataPtr(msgB as usize), stdBufLen(msgB as usize));
    return st.dae as usize;
  }

  let lintMark: usize = scratchMark();
  moClassInterfaceHash(st.mq, rootClsId);
  moClassBodyHash(st.mq, rootClsId);
  moLintClass(st.tbl, rootClsId, st.dae.diagBufPtr);
  scratchReset(lintMark);

  let mark: usize = scratchMark();
  let slotBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
  flattenClassBody(st, rootClsId, PATH_NONE, modEnvNew(0) as ModEnv, PORT_NONE, slotBox);
  cgEmitEquations(st.cgPtr);
  emitUnconnectedFlowZeros(st);
  resolvePostConnectExprs(st);
  dbEvalAndPropagateParams(st.dae as usize);
  scratchReset(mark);
  return st.dae as usize;
}
