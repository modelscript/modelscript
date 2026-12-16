// SPDX-License-Identifier: AGPL-3.0-or-later
// Unified ModelScript Native Modeling API (`MsModel`) over `DaeBuilder` & `ConnectGraph`,
// with polyglot composition of compiled Modelica (.mo) submodels via `dbComposeInto`.

import { stdAlloc } from "../alloc/arena";
import {
  DAE_TYPE_REAL,
  DAE_VAR_CONTINUOUS,
  DAE_VAR_DISCRETE,
  DAE_VAR_PARAM,
  daeActiveVarCount,
  daeSolve,
  daeStructuralSimplify,
} from "./dae-model";
import {
  DAE_CAUS_LOCAL,
  DAE_VFLAG_FLOW,
  DAE_VFLAG_NONE,
  DAE_VFLAG_STREAM,
  DB_EQ_ASSERT,
  DB_EQ_FOR,
  DB_EQ_INITIAL,
  DB_EQ_SIMPLE,
  DB_EQ_WHEN,
  DB_FN_CHANGE,
  DB_FN_CLOCK,
  DB_FN_EDGE,
  DB_FN_HOLD,
  DB_FN_PRE,
  DB_FN_PREVIOUS,
  DB_FN_REINIT,
  DB_FN_SAMPLE,
  DB_FN_TERMINATE,
  DB_OP_EQ,
  daeBuilderNew,
  daeBuilderToModel,
  daeFormatCsv,
  dbAddEq,
  dbAddVar,
  dbComposeInto,
  dbExprBin,
  dbExprCall,
  dbExprReal,
  dbExprVar,
  dbFindVar,
  dbSetVarShape,
} from "./dae-builder";
import { cgAddPortVar, cgConnect, cgEmitEquations, cgNewPort, connectGraphNew } from "./connect";
import { daeEmitFmuXml } from "./fmu";
import { daeEmitC99Hil } from "./hil-codegen";
import { shapeNew1 } from "./shape";
import { dbSimplify } from "./simplify";
import { moFlattenClass } from "../../languages/modelica/flattener/flattener";
import { MO_ARRAY_SCALARIZE } from "../../languages/modelica/flattener/state";
import { msImportFile, msImportSource } from "../interop/lang-import";
import { PolyglotImportResult } from "../interop/polyglot-types";

export struct MsModel {
  daePtr: usize;
  cgPtr: usize;
  finalized: i32;
}

export fn msModelNew(namePtr: usize, nameLen: i32): usize {
  let daePtr: usize = daeBuilderNew(namePtr, nameLen);
  let cgPtr: usize = connectGraphNew(daePtr);
  let mp: usize = stdAlloc(sizeof(MsModel));
  let m: MsModel = changetype<MsModel>(mp);
  m.daePtr = daePtr;
  m.cgPtr = cgPtr;
  m.finalized = 0;
  return mp;
}

@inline
export fn msModelDae(mPtr: usize): usize {
  return changetype<MsModel>(mPtr).daePtr;
}

export fn msVar(mPtr: usize, namePtr: usize, nameLen: i32, startVal: f64): i32 {
  let m: MsModel = changetype<MsModel>(mPtr);
  return dbAddVar(m.daePtr, namePtr, nameLen, DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DAE_CAUS_LOCAL, DAE_VFLAG_NONE, startVal);
}

export fn msFlowVar(mPtr: usize, namePtr: usize, nameLen: i32, startVal: f64): i32 {
  let m: MsModel = changetype<MsModel>(mPtr);
  return dbAddVar(m.daePtr, namePtr, nameLen, DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DAE_CAUS_LOCAL, DAE_VFLAG_FLOW, startVal);
}

export fn msStreamVar(mPtr: usize, namePtr: usize, nameLen: i32, startVal: f64): i32 {
  let m: MsModel = changetype<MsModel>(mPtr);
  return dbAddVar(m.daePtr, namePtr, nameLen, DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DAE_CAUS_LOCAL, DAE_VFLAG_STREAM, startVal);
}

export fn msDiscreteVar(mPtr: usize, namePtr: usize, nameLen: i32, startVal: f64): i32 {
  let m: MsModel = changetype<MsModel>(mPtr);
  return dbAddVar(m.daePtr, namePtr, nameLen, DAE_TYPE_REAL, DAE_VAR_DISCRETE, DAE_CAUS_LOCAL, DAE_VFLAG_NONE, startVal);
}

export fn msParam(mPtr: usize, namePtr: usize, nameLen: i32, val: f64): i32 {
  let m: MsModel = changetype<MsModel>(mPtr);
  return dbAddVar(m.daePtr, namePtr, nameLen, DAE_TYPE_REAL, DAE_VAR_PARAM, DAE_CAUS_LOCAL, DAE_VFLAG_NONE, val);
}

export fn msArrayVar(mPtr: usize, namePtr: usize, nameLen: i32, len: i32, startVal: f64): i32 {
  let m: MsModel = changetype<MsModel>(mPtr);
  let vid: i32 = dbAddVar(m.daePtr, namePtr, nameLen, DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DAE_CAUS_LOCAL, DAE_VFLAG_NONE, startVal);
  dbSetVarShape(m.daePtr, vid, shapeNew1(len));
  return vid;
}

export fn msPort(mPtr: usize): i32 {
  return cgNewPort(changetype<MsModel>(mPtr).cgPtr);
}

export fn msPortPin(mPtr: usize, portId: i32, slotIdx: i32, varId: i32): void {
  cgAddPortVar(changetype<MsModel>(mPtr).cgPtr, portId, slotIdx, varId);
}

export fn msConnect(mPtr: usize, portA: i32, portB: i32): void {
  cgConnect(changetype<MsModel>(mPtr).cgPtr, portA, portB);
}

export fn msEq(mPtr: usize, lhsExpr: i32, rhsExpr: i32): i32 {
  return dbAddEq(changetype<MsModel>(mPtr).daePtr, DB_EQ_SIMPLE, lhsExpr, rhsExpr, 0);
}

export fn msForEq(mPtr: usize, lhsExpr: i32, rhsExpr: i32): i32 {
  return dbAddEq(changetype<MsModel>(mPtr).daePtr, DB_EQ_FOR, lhsExpr, rhsExpr, 0);
}

export fn msInitialEq(mPtr: usize, lhsExpr: i32, rhsExpr: i32): i32 {
  return dbAddEq(changetype<MsModel>(mPtr).daePtr, DB_EQ_INITIAL, lhsExpr, rhsExpr, 1);
}

export fn msPre(mPtr: usize, varId: i32): i32 {
  let bp: usize = changetype<MsModel>(mPtr).daePtr;
  return dbExprCall(bp, DB_FN_PRE, dbExprVar(bp, varId), -1);
}

export fn msEdge(mPtr: usize, condExpr: i32): i32 {
  return dbExprCall(changetype<MsModel>(mPtr).daePtr, DB_FN_EDGE, condExpr, -1);
}

export fn msChange(mPtr: usize, varId: i32): i32 {
  let bp: usize = changetype<MsModel>(mPtr).daePtr;
  return dbExprCall(bp, DB_FN_CHANGE, dbExprVar(bp, varId), -1);
}

export fn msSample(mPtr: usize, startExpr: i32, intervalExpr: i32): i32 {
  return dbExprCall(changetype<MsModel>(mPtr).daePtr, DB_FN_SAMPLE, startExpr, intervalExpr);
}

export fn msClock(mPtr: usize, startExpr: i32, periodExpr: i32): i32 {
  return dbExprCall(changetype<MsModel>(mPtr).daePtr, DB_FN_CLOCK, startExpr, periodExpr);
}

export fn msHold(mPtr: usize, exprId: i32): i32 {
  return dbExprCall(changetype<MsModel>(mPtr).daePtr, DB_FN_HOLD, exprId, -1);
}

export fn msPrevious(mPtr: usize, varId: i32): i32 {
  let bp: usize = changetype<MsModel>(mPtr).daePtr;
  return dbExprCall(bp, DB_FN_PREVIOUS, dbExprVar(bp, varId), -1);
}

export fn msWhen(mPtr: usize, condExpr: i32, targetVarId: i32, rhsExpr: i32): i32 {
  let bp: usize = changetype<MsModel>(mPtr).daePtr;
  let act: i32 = dbExprBin(bp, DB_OP_EQ, dbExprVar(bp, targetVarId), rhsExpr);
  return dbAddEq(bp, DB_EQ_WHEN, condExpr, act, 0);
}

export fn msReinit(mPtr: usize, condExpr: i32, stateVarId: i32, newExpr: i32): i32 {
  let bp: usize = changetype<MsModel>(mPtr).daePtr;
  let act: i32 = dbExprCall(bp, DB_FN_REINIT, dbExprVar(bp, stateVarId), newExpr);
  return dbAddEq(bp, DB_EQ_WHEN, condExpr, act, 0);
}

export fn msAssert(mPtr: usize, condExpr: i32): i32 {
  let bp: usize = changetype<MsModel>(mPtr).daePtr;
  return dbAddEq(bp, DB_EQ_ASSERT, condExpr, dbExprReal(bp, 0.0), 0);
}

export fn msTerminate(mPtr: usize, condExpr: i32): i32 {
  let bp: usize = changetype<MsModel>(mPtr).daePtr;
  let act: i32 = dbExprCall(bp, DB_FN_TERMINATE, -1, -1);
  if (condExpr < 0) {
    return dbAddEq(bp, DB_EQ_ASSERT, act, dbExprReal(bp, 0.0), 0);
  }
  return dbAddEq(bp, DB_EQ_WHEN, condExpr, act, 0);
}

export fn msFindVar(mPtr: usize, namePtr: usize, nameLen: i32): i32 {
  return dbFindVar(changetype<MsModel>(mPtr).daePtr, namePtr, nameLen);
}

export fn msComposeDae(mPtr: usize, subDaePtr: usize, prefixPtr: usize, prefixLen: i32): i32 {
  return dbComposeInto(changetype<MsModel>(mPtr).daePtr, subDaePtr, prefixPtr, prefixLen);
}

export fn msComposeModelica(
  mPtr: usize,
  moSrcPtr: usize,
  moSrcLen: i32,
  clsNamePtr: usize,
  clsNameLen: i32,
  instPrefixPtr: usize,
  instPrefixLen: i32
): i32 {
  let subDae: usize = moFlattenClass(moSrcPtr, moSrcLen, clsNamePtr, clsNameLen, MO_ARRAY_SCALARIZE);
  return dbComposeInto(changetype<MsModel>(mPtr).daePtr, subDae, instPrefixPtr, instPrefixLen);
}

export fn msComposeFromSource(
  mPtr: usize,
  langKind: i32,
  srcPtr: usize,
  srcLen: i32,
  targetPtr: usize,
  targetLen: i32,
  instPrefixPtr: usize,
  instPrefixLen: i32
): i32 {
  if (mPtr == 0) return -1;
  let resPtr: usize = msImportSource(langKind, srcPtr, srcLen, targetPtr, targetLen);
  if (resPtr == 0) return -1;
  let r: PolyglotImportResult = changetype<PolyglotImportResult>(resPtr);
  if (r.errCount > 0 || r.daePtr == 0) return -1;
  return dbComposeInto(changetype<MsModel>(mPtr).daePtr, r.daePtr, instPrefixPtr, instPrefixLen);
}

export fn msComposeFromFile(
  mPtr: usize,
  pathPtr: usize,
  pathLen: i32,
  targetPtr: usize,
  targetLen: i32,
  instPrefixPtr: usize,
  instPrefixLen: i32
): i32 {
  if (mPtr == 0) return -1;
  let resPtr: usize = msImportFile(pathPtr, pathLen, targetPtr, targetLen);
  if (resPtr == 0) return -1;
  let r: PolyglotImportResult = changetype<PolyglotImportResult>(resPtr);
  if (r.errCount > 0 || r.daePtr == 0) return -1;
  return dbComposeInto(changetype<MsModel>(mPtr).daePtr, r.daePtr, instPrefixPtr, instPrefixLen);
}

export fn msFinalize(mPtr: usize): usize {
  let m: MsModel = changetype<MsModel>(mPtr);
  if (m.finalized == 0) {
    cgEmitEquations(m.cgPtr);
    dbSimplify(m.daePtr);
    m.finalized = 1;
  }
  return m.daePtr;
}

export fn msSolveCsv(mPtr: usize, tEnd: f64, steps: i32): usize {
  if (mPtr == 0 || steps <= 0 || tEnd <= 0.0) return 0;
  let bp: usize = msFinalize(mPtr);
  let dm: usize = daeBuilderToModel(bp);
  daeStructuralSimplify(dm);
  let n: i32 = daeActiveVarCount(dm);
  let outStates: ptr<f64> = stdAlloc(steps * (n > 0 ? n : 1) * 8) as ptr<f64>;
  let rc: i32 = daeSolve(dm, tEnd, steps, outStates);
  if (rc < 0) return 0;
  return daeFormatCsv(bp, dm, outStates, steps, tEnd / (steps as f64));
}

export fn msEmitFmu(mPtr: usize, guidPtr: usize, guidLen: i32): usize {
  let bp: usize = msFinalize(mPtr);
  let gp: usize = (guidPtr != 0 && guidLen > 0) ? guidPtr : ("{ms-fmu-guid}" as usize);
  let gl: i32 = (guidPtr != 0 && guidLen > 0) ? guidLen : 13;
  return daeEmitFmuXml(bp, gp, gl);
}

export fn msEmitHil(mPtr: usize): usize {
  let bp: usize = msFinalize(mPtr);
  return daeEmitC99Hil(bp);
}
