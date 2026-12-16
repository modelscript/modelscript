// SPDX-License-Identifier: AGPL-3.0-or-later
// FMI 2.0 modelDescription.xml Generator from DaeBuilder.

import { stdAlloc } from "../alloc/arena";
import { stdBufI32, stdBufNew, stdBufSlice, stdBufStr } from "../text/buf";
import { DAE_TYPE_BOOL, DAE_TYPE_INT, DAE_VAR_CONST, DAE_VAR_DISCRETE, DAE_VAR_PARAM } from "./dae-model";
import {
  DAE_CAUS_INPUT,
  DAE_CAUS_OUTPUT,
  dbStrLen,
  dbStrPtr,
  dbVarPtr,
  DaeBuilder,
  DaeVarRec,
} from "./dae-builder";

export fn daeEmitFmuXml(bp: usize, guidPtr: usize, guidLen: i32): usize {
  let b: DaeBuilder = changetype<DaeBuilder>(bp);
  let buf: usize = stdBufNew(4096);
  stdBufStr(buf, "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n" as ptr<u8>);
  stdBufStr(buf, "<fmiModelDescription fmiVersion=\"2.0\" modelName=\"" as ptr<u8>);
  stdBufSlice(buf, dbStrPtr(bp, b.nameId), dbStrLen(bp, b.nameId));
  stdBufStr(buf, "\" guid=\"" as ptr<u8>);
  stdBufSlice(buf, guidPtr, guidLen);
  stdBufStr(buf, "\">\n" as ptr<u8>);
  stdBufStr(buf, "  <ModelExchange modelIdentifier=\"" as ptr<u8>);
  stdBufSlice(buf, dbStrPtr(bp, b.nameId), dbStrLen(bp, b.nameId));
  stdBufStr(buf, "\"/>\n" as ptr<u8>);
  stdBufStr(buf, "  <CoSimulation modelIdentifier=\"" as ptr<u8>);
  stdBufSlice(buf, dbStrPtr(bp, b.nameId), dbStrLen(bp, b.nameId));
  stdBufStr(buf, "\" canHandleVariableCommunicationStepSize=\"true\"/>\n" as ptr<u8>);
  stdBufStr(buf, "  <ModelVariables>\n" as ptr<u8>);

  let vr: i32 = 0;
  for (let i: i32 = 0; i < b.varCount; i += 1) {
    let v: DaeVarRec = changetype<DaeVarRec>(dbVarPtr(bp, i));
    if (v.removed != 0) continue;
    stdBufStr(buf, "    <ScalarVariable name=\"" as ptr<u8>);
    stdBufSlice(buf, dbStrPtr(bp, v.nameId), dbStrLen(bp, v.nameId));
    stdBufStr(buf, "\" valueReference=\"" as ptr<u8>);
    stdBufI32(buf, vr);
    stdBufStr(buf, "\" causality=\"" as ptr<u8>);
    if (v.causality == DAE_CAUS_INPUT) stdBufStr(buf, "input" as ptr<u8>);
    else if (v.causality == DAE_CAUS_OUTPUT) stdBufStr(buf, "output" as ptr<u8>);
    else if (v.variability == DAE_VAR_PARAM) stdBufStr(buf, "parameter" as ptr<u8>);
    else stdBufStr(buf, "local" as ptr<u8>);
    stdBufStr(buf, "\" variability=\"" as ptr<u8>);
    if (v.variability == DAE_VAR_PARAM) stdBufStr(buf, "fixed" as ptr<u8>);
    else if (v.variability == DAE_VAR_CONST) stdBufStr(buf, "constant" as ptr<u8>);
    else if (v.variability == DAE_VAR_DISCRETE) stdBufStr(buf, "discrete" as ptr<u8>);
    else stdBufStr(buf, "continuous" as ptr<u8>);
    stdBufStr(buf, "\">" as ptr<u8>);
    if (v.varType == DAE_TYPE_INT) stdBufStr(buf, "<Integer/>" as ptr<u8>);
    else if (v.varType == DAE_TYPE_BOOL) stdBufStr(buf, "<Boolean/>" as ptr<u8>);
    else stdBufStr(buf, "<Real/>" as ptr<u8>);
    stdBufStr(buf, "</ScalarVariable>\n" as ptr<u8>);
    vr += 1;
  }

  stdBufStr(buf, "  </ModelVariables>\n" as ptr<u8>);
  stdBufStr(buf, "  <ModelStructure/>\n" as ptr<u8>);
  stdBufStr(buf, "</fmiModelDescription>\n" as ptr<u8>);
  return buf;
}

export enum FmiVersion {
  Fmi2_0 = 2,
}

export enum FmiKind {
  ModelExchange = 0,
  CoSimulation = 1,
  Both = 2,
}

export struct FmuEmitter {
  daePtr: usize;
  version: i32;
  kind: i32;

  fn create(daePtr: usize): ptr<FmuEmitter> {
    let p: usize = stdAlloc(sizeof(FmuEmitter));
    let e: ptr<FmuEmitter> = p as ptr<FmuEmitter>;
    e.daePtr = daePtr;
    e.version = FmiVersion.Fmi2_0 as i32;
    e.kind = FmiKind.Both as i32;
    return e;
  }

  fn fromBuilder(b: ptr<DaeBuilder>): ptr<FmuEmitter> {
    return FmuEmitter.create(b as usize);
  }

  fn emitXml(self: ptr<FmuEmitter>, guidPtr: usize, guidLen: i32): usize {
    return daeEmitFmuXml(self.daePtr, guidPtr, guidLen);
  }
}
