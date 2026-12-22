// SPDX-License-Identifier: AGPL-3.0-or-later
// Unified registry for the four flagship native engineering languages:
// Modelica (.mo), SysML v2 (.sysml/.kerml), PSCAD (.pscx), and PSS/E (.raw/.dyr).
// Stage-0 compatible (zero generics, zero closures, strict unsafe).
import { alloc } from "@modelscript/std/mem/arena";
import {
  LANG_MODELICA,
  LANG_PSCAD,
  LANG_PSSE,
  LANG_SYSML2,
} from "@modelscript/std/interop/polyglot-types";

export const FLAGSHIP_LANGUAGE_COUNT: i32 = 4;

export class LanguageDescriptor {
  langId: i32;
  name: u8*;
  primaryExt: u8*;
  secondaryExt: u8*;
  domainTag: u8*;
  hasParser: bool;
  hasSolver: bool;
  hasDigitalThread: bool;

  constructor(
    langId: i32,
    name: u8*,
    primaryExt: u8*,
    secondaryExt: u8*,
    domainTag: u8*,
    hasParser: bool,
    hasSolver: bool,
    hasDigitalThread: bool
  ) {
    this.langId = langId;
    this.name = name;
    this.primaryExt = primaryExt;
    this.secondaryExt = secondaryExt;
    this.domainTag = domainTag;
    this.hasParser = hasParser;
    this.hasSolver = hasSolver;
    this.hasDigitalThread = hasDigitalThread;
  }
}

export class LanguageRegistry {
  count: i32;
  cap: i32;
  entries: LanguageDescriptor*;

  constructor() {
    this.count = 0;
    this.cap = 16;
    unsafe {
      this.entries = alloc((this.cap as usize) * 8) as LanguageDescriptor*;
    }
  }

  register(desc: LanguageDescriptor): void {
    unsafe {
      if (this.count >= this.cap) {
        let nc: i32 = this.cap * 2;
        let arr = alloc((nc as usize) * 8) as LanguageDescriptor*;
        for (let i: i32 = 0; i < this.count; i += 1) arr[i] = this.entries[i];
        this.entries = arr;
        this.cap = nc;
      }
      this.entries[this.count] = desc;
      this.count += 1;
    }
  }

  findById(langId: i32): i32 {
    unsafe {
      for (let i: i32 = 0; i < this.count; i += 1) {
        if (this.entries[i].langId == langId) return i;
      }
    }
    return -1;
  }

  get(index: i32): LanguageDescriptor {
    unsafe {
      return this.entries[index];
    }
  }
}

export function createFlagshipLanguageRegistry(): LanguageRegistry {
  let reg = new LanguageRegistry();
  unsafe {
    reg.register(new LanguageDescriptor(
      LANG_MODELICA,
      "modelica" as u8*,
      ".mo" as u8*,
      "" as u8*,
      "acausal-dae" as u8*,
      true,
      false,
      true
    ));
    reg.register(new LanguageDescriptor(
      LANG_SYSML2,
      "sysml2" as u8*,
      ".sysml" as u8*,
      ".kerml" as u8*,
      "mbse-requirements" as u8*,
      true,
      false,
      true
    ));
    reg.register(new LanguageDescriptor(
      LANG_PSCAD,
      "pscad" as u8*,
      ".pscx" as u8*,
      "" as u8*,
      "power-emt" as u8*,
      true,
      true,
      true
    ));
    reg.register(new LanguageDescriptor(
      LANG_PSSE,
      "psse" as u8*,
      ".raw" as u8*,
      ".dyr" as u8*,
      "power-rms" as u8*,
      true,
      true,
      true
    ));
  }
  return reg;
}

export {
  MO_CODE_CLASS_NOT_FOUND,
  MO_CODE_CONNECT_MISMATCH,
  MO_CODE_PARSE_ERROR,
  MO_CODE_UNBALANCED,
  MO_CODE_UNIT_MISMATCH,
  MO_CODE_VAR_NOT_FOUND,
  MoCausality,
  MoClassDef,
  MoClassKind,
  MoComponent,
  MoDiagSeverity,
  MoDiagnostic,
  MoEquation,
  MoExpr,
  MoExprKind,
  MoFlatSystem,
  MoFlatVar,
  MoMod,
  MoProgram,
  MoStringPool,
  MoUnitDim,
  MoVariability,
  moFlattenModel,
  moFlatToDaeModel,
  moLookupUnitDim,
  moParseProgram,
  moSourceToFmu3Xml,
} from "./modelica/index";

export {
  SysmlEdge,
  SysmlEdgeKind,
  SysmlElemKind,
  SysmlModel,
  SysmlNode,
  SysmlStringPool,
  SysmlTraceReport,
  sysmlBuildTraceability,
  sysmlEmitDigitalThread,
  sysmlIsRequirementSatisfiedBy,
  sysmlIsRequirementVerifiedBy,
  sysmlParse,
} from "./sysml2/index";

export {
  PscadBranchKind,
  PscadCircuit,
  PscadEmtSolver,
  PscadSourceKind,
  pscadParsePscx,
} from "./pscad/index";

export {
  PSSE_BUS_ISOLATED,
  PSSE_BUS_PQ,
  PSSE_BUS_PV,
  PSSE_BUS_SLACK,
  PsseCase,
  PssePowerFlowResult,
  PsseYBus,
  psseBuildYBus,
  psseParseRaw,
  psseSolvePowerFlow,
} from "./psse/index";
