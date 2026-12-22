// SPDX-License-Identifier: AGPL-3.0-or-later
// FMI 2.0 & FMI 3.0 modelDescription.xml and C wrapper descriptor emission from DaeModel.
import { String } from "../text/string";
import { StringBuffer } from "../text/string-buffer";
import {
  DAE_CAUS_INPUT,
  DAE_CAUS_OUTPUT,
  DAE_TYPE_BOOL,
  DAE_TYPE_INT,
  DAE_VAR_CONST,
  DAE_VAR_DISCRETE,
  DAE_VAR_PARAM,
  DAE_VFLAG_REMOVED,
  DAE_VFLAG_STATE,
  DaeModel,
  daeModelName,
  daeVarName,
} from "./dae-model";

export const FMI_VERSION_2_0: i32 = 2;
export const FMI_VERSION_3_0: i32 = 3;

export function daeEmitFmu2Xml(m: DaeModel, guid: String): String {
  let sb: StringBuffer = new StringBuffer(2048);
  let mn: String = daeModelName(m);
  let s0: String = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<fmiModelDescription fmiVersion=\"2.0\" modelName=\"";
  let s1: String = "\" guid=\"";
  let s2: String = "\">\n  <ModelExchange modelIdentifier=\"";
  let s3: String = "\"/>\n  <CoSimulation modelIdentifier=\"";
  let s4: String = "\" canHandleVariableCommunicationStepSize=\"true\"/>\n  <ModelVariables>\n";
  sb.append(s0);
  sb.append(mn);
  sb.append(s1);
  sb.append(guid);
  sb.append(s2);
  sb.append(mn);
  sb.append(s3);
  sb.append(mn);
  sb.append(s4);

  let pName: String = "    <ScalarVariable name=\"";
  let pVr: String = "\" valueReference=\"";
  let pCaus: String = "\" causality=\"";
  let pVar: String = "\" variability=\"";
  let pClose: String = "\">";
  let pEnd: String = "</ScalarVariable>\n";
  let cIn: String = "input";
  let cOut: String = "output";
  let cParam: String = "parameter";
  let cLoc: String = "local";
  let vFixed: String = "fixed";
  let vConst: String = "constant";
  let vDisc: String = "discrete";
  let vCont: String = "continuous";
  let tInt: String = "<Integer/>";
  let tBool: String = "<Boolean/>";
  let tReal: String = "<Real/>";

  let vr: i32 = 0;
  for (let i: i32 = 0; i < m.varCount; i += 1) {
    let fl: i32 = 0;
    let vt: i32 = 0;
    let vb: i32 = 0;
    let cs: i32 = 0;
    unsafe {
      fl = m.varFlags[i];
      vt = m.varType[i];
      vb = m.varVariability[i];
      cs = m.varCausality[i];
    }
    if ((fl & DAE_VFLAG_REMOVED) != 0) continue;
    sb.append(pName);
    sb.append(daeVarName(m, i));
    sb.append(pVr);
    sb.appendI32(vr);
    sb.append(pCaus);
    if (cs == DAE_CAUS_INPUT) sb.append(cIn);
    else if (cs == DAE_CAUS_OUTPUT) sb.append(cOut);
    else if (vb == DAE_VAR_PARAM) sb.append(cParam);
    else sb.append(cLoc);
    sb.append(pVar);
    if (vb == DAE_VAR_PARAM) sb.append(vFixed);
    else if (vb == DAE_VAR_CONST) sb.append(vConst);
    else if (vb == DAE_VAR_DISCRETE) sb.append(vDisc);
    else sb.append(vCont);
    sb.append(pClose);
    if (vt == DAE_TYPE_INT) sb.append(tInt);
    else if (vt == DAE_TYPE_BOOL) sb.append(tBool);
    else sb.append(tReal);
    sb.append(pEnd);
    vr += 1;
  }

  let sFoot: String = "  </ModelVariables>\n  <ModelStructure/>\n</fmiModelDescription>\n";
  sb.append(sFoot);
  return sb.toString();
}

export function daeEmitFmu3Xml(m: DaeModel, instantiationToken: String): String {
  let sb: StringBuffer = new StringBuffer(4096);
  let mn: String = daeModelName(m);
  let s0: String = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<fmiModelDescription fmiVersion=\"3.0\" modelName=\"";
  let s1: String = "\" instantiationToken=\"";
  let s2: String = "\" generationTool=\"ModelScript\">\n  <ModelExchange modelIdentifier=\"";
  let s3: String = "\"/>\n  <CoSimulation modelIdentifier=\"";
  let s4: String = "\" canHandleVariableCommunicationStepSize=\"true\" hasEventMode=\"true\"/>\n  <DefaultExperiment startTime=\"0.0\" stopTime=\"1.0\" stepSize=\"0.001\"/>\n  <ModelVariables>\n";
  sb.append(s0);
  sb.append(mn);
  sb.append(s1);
  sb.append(instantiationToken);
  sb.append(s2);
  sb.append(mn);
  sb.append(s3);
  sb.append(mn);
  sb.append(s4);

  let sF64: String = "    <Float64 name=\"";
  let sI32: String = "    <Int32 name=\"";
  let sBool: String = "    <Boolean name=\"";
  let pVr: String = "\" valueReference=\"";
  let pCaus: String = "\" causality=\"";
  let pVar: String = "\" variability=\"";
  let pStart: String = "\" start=\"";
  let pEnd: String = "\"/>\n";
  let cIn: String = "input";
  let cOut: String = "output";
  let cParam: String = "parameter";
  let cLoc: String = "local";
  let vFixed: String = "fixed";
  let vConst: String = "constant";
  let vDisc: String = "discrete";
  let vCont: String = "continuous";

  let vr: i32 = 0;
  for (let i: i32 = 0; i < m.varCount; i += 1) {
    let fl: i32 = 0;
    let vt: i32 = 0;
    let vb: i32 = 0;
    let cs: i32 = 0;
    let sv: f64 = 0.0;
    unsafe {
      fl = m.varFlags[i];
      vt = m.varType[i];
      vb = m.varVariability[i];
      cs = m.varCausality[i];
      sv = m.varStart[i];
    }
    if ((fl & DAE_VFLAG_REMOVED) != 0) continue;
    if (vt == DAE_TYPE_INT) sb.append(sI32);
    else if (vt == DAE_TYPE_BOOL) sb.append(sBool);
    else sb.append(sF64);
    sb.append(daeVarName(m, i));
    sb.append(pVr);
    sb.appendI32(vr);
    sb.append(pCaus);
    if (cs == DAE_CAUS_INPUT) sb.append(cIn);
    else if (cs == DAE_CAUS_OUTPUT) sb.append(cOut);
    else if (vb == DAE_VAR_PARAM) sb.append(cParam);
    else sb.append(cLoc);
    sb.append(pVar);
    if (vb == DAE_VAR_PARAM) sb.append(vFixed);
    else if (vb == DAE_VAR_CONST) sb.append(vConst);
    else if (vb == DAE_VAR_DISCRETE) sb.append(vDisc);
    else sb.append(vCont);
    if (vb == DAE_VAR_PARAM || vb == DAE_VAR_CONST || cs == DAE_CAUS_INPUT || (fl & DAE_VFLAG_STATE) != 0) {
      sb.append(pStart);
      if (vt == DAE_TYPE_INT) sb.appendI32(sv as i32);
      else if (vt == DAE_TYPE_BOOL) sb.appendBool(sv != 0.0);
      else sb.appendF64(sv, 6);
    }
    sb.append(pEnd);
    vr += 1;
  }

  let sMsOpen: String = "  </ModelVariables>\n  <ModelStructure>\n";
  sb.append(sMsOpen);
  let sOut0: String = "    <Output valueReference=\"";
  let sInit0: String = "    <InitialUnknown valueReference=\"";
  let sState0: String = "    <ContinuousStateDerivative valueReference=\"";
  let sTagEnd: String = "\"/>\n";
  vr = 0;
  for (let i: i32 = 0; i < m.varCount; i += 1) {
    let fl: i32 = 0;
    let cs: i32 = 0;
    unsafe { fl = m.varFlags[i]; cs = m.varCausality[i]; }
    if ((fl & DAE_VFLAG_REMOVED) != 0) continue;
    if (cs == DAE_CAUS_OUTPUT) {
      sb.append(sOut0);
      sb.appendI32(vr);
      sb.append(sTagEnd);
    }
    if ((fl & DAE_VFLAG_STATE) != 0) {
      sb.append(sState0);
      sb.appendI32(vr);
      sb.append(sTagEnd);
      sb.append(sInit0);
      sb.appendI32(vr);
      sb.append(sTagEnd);
    }
    vr += 1;
  }
  let sFoot: String = "  </ModelStructure>\n</fmiModelDescription>\n";
  sb.append(sFoot);
  return sb.toString();
}

// Emits a C wrapper descriptor skeleton matching FMI 3.0 (or 2.0) symbols.
export function daeEmitFmuCWrapper(m: DaeModel, modelPrefix: String, version: i32): String {
  let sb: StringBuffer = new StringBuffer(2048);
  let sHdr: String = "/* Generated by ModelScript FMU Wrapper Emitter */\n#include <stdint.h>\n#include <stddef.h>\n\n";
  sb.append(sHdr);
  let sStruct0: String = "typedef struct {\n  double time;\n";
  let sStructEnd: String = "} ";
  let sInstSuffix: String = "_FmuInstance;\n\n";
  sb.append(sStruct0);

  let sField: String = "  double v";
  let sSemiNl: String = "; /* ";
  let sCmtEnd: String = " */\n";
  let vr: i32 = 0;
  for (let i: i32 = 0; i < m.varCount; i += 1) {
    let fl: i32 = 0;
    unsafe { fl = m.varFlags[i]; }
    if ((fl & DAE_VFLAG_REMOVED) != 0) continue;
    sb.append(sField);
    sb.appendI32(vr);
    sb.append(sSemiNl);
    sb.append(daeVarName(m, i));
    sb.append(sCmtEnd);
    vr += 1;
  }
  sb.append(sStructEnd);
  sb.append(modelPrefix);
  sb.append(sInstSuffix);

  let sCountDef0: String = "#define ";
  let sCountDef1: String = "_VAR_COUNT ";
  let sNl2: String = "\n\n";
  sb.append(sCountDef0);
  sb.append(modelPrefix);
  sb.append(sCountDef1);
  sb.appendI32(vr);
  sb.append(sNl2);

  if (version == FMI_VERSION_3_0) {
    let f3: String = "int fmi3GetFloat64(void* inst, const uint32_t vrs[], size_t nvr, double vals[], size_t nvals);\nint fmi3SetFloat64(void* inst, const uint32_t vrs[], size_t nvr, const double vals[], size_t nvals);\nint fmi3DoStep(void* inst, double curTime, double stepSize, int noSetPrior);\nint fmi3Terminate(void* inst);\n";
    sb.append(f3);
  } else {
    let f2: String = "int fmi2GetReal(void* inst, const uint32_t vrs[], size_t nvr, double vals[]);\nint fmi2SetReal(void* inst, const uint32_t vrs[], size_t nvr, const double vals[]);\nint fmi2DoStep(void* inst, double curTime, double stepSize, int noSetPrior);\nint fmi2Terminate(void* inst);\n";
    sb.append(f2);
  }
  return sb.toString();
}
