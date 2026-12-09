// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Polyglot Co-Simulation Runner for Modelica <-> PSCAD <-> PSS/E.
 *
 * Detects direct name-based cross-language references in UnifiedWorkspace and
 * coordinates Dommel EMT leaf/island solvers (`EmtSolver`, `WasmEmtBridge`,
 * `FmiLsEmtCompanionInstance`) with outer DAE/ODE (`DAEBuilder` + `simulateArena`)
 * and positive-sequence Transient Stability (`HybridEmtTsCoordinator`).
 */

import {
  type EmtNetworkParticipant,
  type EmtSubStepResult,
  type EmtTrajectoryResult,
  type FmiLsEmtCompanionInstance,
} from "@modelscript/exchange";
import { Context as ModelicaContext } from "@modelscript/modelica";
import type { PsseCase, PsseDyrCase, PsseSeqCase } from "@modelscript/psse";
import {
  getDefaultWasmExports,
  initBltWasm,
  UnifiedWorkspace,
  type DAEBuilder,
  type SymbolEntry,
  type SymbolIndex,
} from "@modelscript/runtime";
import type { ArenaSimulator, SlowSystemStepFn } from "@modelscript/simulate";
import { BrowserFileSystem } from "../vfs/browser-file-system.js";

export interface PolyglotSimResponse {
  t: number[];
  y: number[][];
  states: string[];
  experiment: { startTime: number; stopTime: number; interval: number; tolerance: number };
  telemetry: { executionTimeMs: number; stepCount: number; mode: string };
  error?: string | undefined;
}

export interface ModelicaEmtCompanionOptions {
  /** Number of electrical phases (1 or 3). Default: 3. */
  phases?: number | undefined;
  /** Norton equivalent conductance (S) per phase. Default: 1e-3 S. */
  conductanceSiemens?: number | undefined;
  /** Optional input variable names in the Modelica DAE receiving terminal voltages. */
  voltageInputVars?: string[] | undefined;
  /** Optional output variable names in the Modelica DAE providing current injections (A). */
  currentOutputVars?: string[] | undefined;
}

function buildKnownVarIdMap(dae: DAEBuilder, maxLen: number): Map<string, number> {
  const map = new Map<string, number>();
  for (let i = 0; i < dae.varCount; i++) {
    if (dae.isVarRemoved(i)) continue;
    const name = dae.getVarName(i);
    const id = dae.getVarNameId(i);
    if (id >= 0 && id < maxLen) {
      map.set(name, id);
    }
  }
  return map;
}

/**
 * Wraps a compiled Modelica `DAEBuilder` as an `fmi-ls-emt` Norton-companion leaf
 * (`FmiLsEmtCompanionInstance`) so `EmtSolver` can stamp it directly into the Dommel
 * nodal matrix at each microsecond sub-step without 1-step co-simulation delay.
 */
export async function createModelicaEmtCompanion(
  dae: DAEBuilder,
  options: ModelicaEmtCompanionOptions = {},
): Promise<FmiLsEmtCompanionInstance> {
  const { ArenaSimulator, initializeArenaEnvironment } = await import("@modelscript/simulate");
  const phases = Math.max(1, options.phases ?? 3);
  const gBase = options.conductanceSiemens ?? 1e-3;
  const vVars = options.voltageInputVars ?? ["v_a", "v_b", "v_c"].slice(0, phases);
  const iVars = options.currentOutputVars ?? ["i_a", "i_b", "i_c"].slice(0, phases);

  const gEq = new Float64Array(phases * phases);
  for (let p = 0; p < phases; p++) {
    gEq[p * phases + p] = gBase;
  }
  const iHist = new Float64Array(phases);

  let simState: {
    sim: ArenaSimulator;
    valuesByStringId: Float64Array;
    stateStringIds: number[];
    derivStringIds: number[];
    knownVarIds: Map<string, number>;
    timeId: number;
  } | null = null;

  return {
    stampCompanion(_tSec: number, _dtSec: number) {
      return { gEq, iHist };
    },
    doStep(tSec: number, dtSec: number, vNode: ArrayLike<number>) {
      if (!simState) {
        const sim = new ArenaSimulator(dae);
        sim.prepare();
        const init = initializeArenaEnvironment(dae, sim, { startTime: tSec });
        simState = {
          sim,
          valuesByStringId: init.valuesByStringId,
          stateStringIds: init.stateStringIds,
          derivStringIds: init.derivStringIds,
          knownVarIds: buildKnownVarIdMap(dae, init.valuesByStringId.length),
          timeId: dae.interner.intern("time"),
        };
      }

      simState.valuesByStringId[simState.timeId] = tSec;
      for (let p = 0; p < phases; p++) {
        const vName = vVars[p];
        if (vName) {
          const vId = simState.knownVarIds.get(vName);
          if (vId !== undefined) {
            simState.valuesByStringId[vId] = Number(vNode[p] ?? 0);
          }
        }
      }

      simState.sim.step(dtSec, simState.valuesByStringId, simState.stateStringIds, simState.derivStringIds, {
        solver: "rk4",
      });

      for (let p = 0; p < phases; p++) {
        const iName = iVars[p];
        const iId = iName ? simState.knownVarIds.get(iName) : undefined;
        const iVal = iId !== undefined ? (simState.valuesByStringId[iId] ?? 0) : 0;
        const vVal = Number(vNode[p] ?? 0);
        iHist[p] = iVal - gBase * vVal;
      }
    },
  };
}

/**
 * Wraps a compiled Modelica `DAEBuilder` as a `SlowSystemStepFn` for `MultiRateCosimOrchestrator`
 * (or macro-step supervisory control in `HybridPhasorEmt`).
 */
export async function createModelicaSlowStepFn(dae: DAEBuilder): Promise<SlowSystemStepFn> {
  const { ArenaSimulator, initializeArenaEnvironment } = await import("@modelscript/simulate");
  let simState: {
    sim: ArenaSimulator;
    valuesByStringId: Float64Array;
    stateStringIds: number[];
    derivStringIds: number[];
    stateNames: string[];
    knownVarIds: Map<string, number>;
    timeId: number;
  } | null = null;
  let prevTime = 0;

  return (timeSec, inputs) => {
    const dt = Math.max(1e-6, timeSec - prevTime);
    prevTime = timeSec;

    if (!simState) {
      const sim = new ArenaSimulator(dae);
      sim.prepare();
      const init = initializeArenaEnvironment(dae, sim, { startTime: Math.max(0, timeSec - dt) });
      simState = {
        sim,
        valuesByStringId: init.valuesByStringId,
        stateStringIds: init.stateStringIds,
        derivStringIds: init.derivStringIds,
        stateNames: init.stateNames,
        knownVarIds: buildKnownVarIdMap(dae, init.valuesByStringId.length),
        timeId: dae.interner.intern("time"),
      };
    }

    const inputMap: Record<string, number> = {
      vRms: inputs.vRms,
      V_rms: inputs.vRms,
      Vt_in: inputs.vRms,
      iRms: inputs.iRms,
      I_rms: inputs.iRms,
      pMw: inputs.pMw,
      P_mw: inputs.pMw,
      qMvar: inputs.qMvar,
      Q_mvar: inputs.qMvar,
    };
    for (const [key, val] of Object.entries(inputMap)) {
      const id = simState.knownVarIds.get(key);
      if (id !== undefined && Number.isFinite(val)) {
        simState.valuesByStringId[id] = val;
      }
    }

    simState.sim.step(dt, simState.valuesByStringId, simState.stateStringIds, simState.derivStringIds, {
      solver: "rk4",
    });

    const outputs: Record<string, number> = {};
    for (let si = 0; si < simState.stateNames.length; si++) {
      const name = simState.stateNames[si]!;
      const strId = simState.stateStringIds[si]!;
      const val = simState.valuesByStringId[strId];
      if (typeof val === "number" && Number.isFinite(val)) {
        outputs[name] = val;
      }
    }
    return outputs;
  };
}

export interface PolyglotPlan {
  kind: "modelica-pscad" | "psse-pscad" | "psse-pscad-modelica";
  referencedPscadSymbols: string[];
  referencedModelicaSymbols: string[];
  referencedPsseSymbols: string[];
  pscadUri?: string | undefined;
  psseUri?: string | undefined;
  modelicaUri?: string | undefined;
}

function inferSymbolLang(sym: SymbolEntry | undefined): string {
  const metaLang = typeof sym?.metadata?.["language"] === "string" ? sym.metadata["language"] : undefined;
  if (metaLang) return metaLang.toLowerCase();
  const res = (sym?.resourceId ?? "").toLowerCase();
  if (res.endsWith(".mo")) return "modelica";
  if (res.endsWith(".pscx") || res.endsWith(".pslx") || res.includes("pscad")) return "pscad";
  if (res.endsWith(".raw") || res.endsWith(".dyr") || res.includes("psse")) return "psse";
  const rule = (sym?.ruleName ?? "").toLowerCase();
  if (rule.startsWith("pscad")) return "pscad";
  if (rule.startsWith("psse")) return "psse";
  return "";
}

function findSymbolByQualifiedName(index: SymbolIndex, fqn: string): SymbolEntry | undefined {
  const parts = fqn.split(/[.:/]+/).filter(Boolean);
  const leaf = parts[parts.length - 1];
  if (!leaf) return undefined;
  const candidates = index.byName.get(leaf) ?? [];
  for (const id of candidates) {
    const entry = index.symbols.get(id);
    if (!entry) continue;
    if (parts.length === 1) return entry;
    // Verify parent chain suffix
    const chain: string[] = [entry.name];
    let cur = entry;
    while (cur.parentId != null) {
      const p = index.symbols.get(cur.parentId);
      if (!p) break;
      chain.unshift(p.name);
      cur = p;
    }
    if (chain.join(".").endsWith(parts.join("."))) {
      return entry;
    }
  }
  return undefined;
}

export interface PolyglotBoundaryBindings {
  boundaryBusNumber?: number | undefined;
  signalBindings: Array<{ modelicaVar: string; pscadSignal: string }>;
}

interface CstNodeLike {
  type?: string | undefined;
  text?: string | undefined;
  children?: CstNodeLike[] | undefined;
}

const BUILTIN_MODELICA_TYPES = new Set(["Real", "Integer", "Boolean", "String"]);
const COMPONENT_CLAUSE_TYPES = new Set(["component_clause", "ComponentClause"]);
const TYPE_SPECIFIER_TYPES = new Set(["type_specifier", "TypeSpecifier"]);
const COMPONENT_DECL_TYPES = new Set(["component_declaration", "ComponentDeclaration"]);
const IDENT_TYPES = new Set(["identifier", "IDENT"]);
const CONNECT_TYPES = new Set(["connect_equation", "connect_clause"]);
const COMPONENT_REF_TYPES = new Set(["component_reference"]);

function collectNodesByTypes(root: CstNodeLike, types: ReadonlySet<string>, stopAtMatch = false): CstNodeLike[] {
  const result: CstNodeLike[] = [];
  const stack: CstNodeLike[] = [root];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur) continue;
    if (cur.type && types.has(cur.type)) {
      result.push(cur);
      if (stopAtMatch) continue;
    }
    const children = cur.children;
    if (children) {
      for (let i = children.length - 1; i >= 0; i--) {
        const ch = children[i];
        if (ch) stack.push(ch);
      }
    }
  }
  return result;
}

function collectFirstNodeByTypes(root: CstNodeLike, types: ReadonlySet<string>): CstNodeLike | undefined {
  const stack: CstNodeLike[] = [root];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur) continue;
    if (cur.type && types.has(cur.type)) return cur;
    const children = cur.children;
    if (children) {
      for (let i = children.length - 1; i >= 0; i--) {
        const ch = children[i];
        if (ch) stack.push(ch);
      }
    }
  }
  return undefined;
}

function parseModelicaCst(
  text: string,
  unifiedWs?: UnifiedWorkspace | undefined,
  uri?: string | undefined,
): CstNodeLike | undefined {
  if (unifiedWs && uri) {
    const existingTree = unifiedWs.getDocumentTree(uri);
    if (existingTree?.rootNode) {
      return existingTree.rootNode as CstNodeLike;
    }
  }
  const parser = unifiedWs?.getParser(".mo") ?? UnifiedWorkspace.getGlobalParser(".mo");
  if (parser && typeof parser.parse === "function") {
    const tree = parser.parse(text);
    if (tree?.rootNode) {
      return tree.rootNode as CstNodeLike;
    }
  }
  return undefined;
}

function extractModelicaComponentsAndConnects(rootNode: CstNodeLike): {
  instanceTypes: Map<string, string>;
  typeRefs: string[];
  connects: Array<{ lhs: string; rhs: string }>;
} {
  const instanceTypes = new Map<string, string>();
  const typeRefs: string[] = [];
  const connects: Array<{ lhs: string; rhs: string }> = [];

  const stack: CstNodeLike[] = [rootNode];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;

    if (node.type && COMPONENT_CLAUSE_TYPES.has(node.type)) {
      const typeSpecNode = (node.children ?? []).find((c) => c.type && TYPE_SPECIFIER_TYPES.has(c.type));
      const typeName = typeSpecNode?.text?.trim() ?? "";
      if (typeName) {
        typeRefs.push(typeName);
        for (const declWrap of collectNodesByTypes(node, COMPONENT_DECL_TYPES, true)) {
          const declNode = (declWrap.children ?? []).find((c) => c.type === "declaration") ?? declWrap;
          const idNode = collectFirstNodeByTypes(declNode, IDENT_TYPES);
          const instanceName = idNode?.text?.trim() ?? "";
          if (instanceName) {
            instanceTypes.set(instanceName, typeName);
          }
        }
      }
      continue;
    }

    if (node.type && CONNECT_TYPES.has(node.type)) {
      const refs = collectNodesByTypes(node, COMPONENT_REF_TYPES, true);
      if (refs.length >= 2) {
        const lhs = refs[0]?.text?.trim() ?? "";
        const rhs = refs[1]?.text?.trim() ?? "";
        if (lhs && rhs) {
          connects.push({ lhs, rhs });
        }
      }
      continue;
    }

    const children = node.children;
    if (children) {
      for (let i = children.length - 1; i >= 0; i--) {
        const ch = children[i];
        if (ch) stack.push(ch);
      }
    }
  }

  return { instanceTypes, typeRefs, connects };
}

/**
 * Extracts explicit boundary bus numbers and signal bindings from Modelica `connect(a, b)`
 * equations and `.pscx` wire/component references using the Modelica WASM CST.
 */
export function extractPolyglotBoundaryBindings(
  modelicaText?: string | undefined,
  psseCase?: PsseCase | undefined,
  unifiedWs?: UnifiedWorkspace | undefined,
  rootNode?: CstNodeLike | undefined,
): PolyglotBoundaryBindings {
  const signalBindings: Array<{ modelicaVar: string; pscadSignal: string }> = [];
  let boundaryBusNumber: number | undefined;

  const cstRoot = rootNode ?? (modelicaText ? parseModelicaCst(modelicaText, unifiedWs) : undefined);
  if (cstRoot) {
    const { instanceTypes, connects } = extractModelicaComponentsAndConnects(cstRoot);

    for (const { lhs, rhs } of connects) {
      const lhsComp = lhs.split(".")[0]!;
      const rhsComp = rhs.split(".")[0]!;
      const lhsType = instanceTypes.get(lhsComp) ?? "";
      const rhsType = instanceTypes.get(rhsComp) ?? "";

      // Detect PSS/E bus number from Bus_<N> type or instance name
      const busMatch =
        /\bBus_(\d+)\b/.exec(lhsType) ??
        /\bBus_(\d+)\b/.exec(rhsType) ??
        /\bBus_(\d+)\b/.exec(lhsComp) ??
        /\bBus_(\d+)\b/.exec(rhsComp);
      if (busMatch && boundaryBusNumber === undefined) {
        const busNum = Number.parseInt(busMatch[1]!, 10);
        if (!psseCase || psseCase.buses.has(busNum)) {
          boundaryBusNumber = busNum;
        }
      }

      // Detect Modelica <-> PSCAD signal pair
      const lhsIsPscad = lhsType.startsWith("PSCAD.") || lhsComp.toLowerCase().includes("pscad");
      const rhsIsPscad = rhsType.startsWith("PSCAD.") || rhsComp.toLowerCase().includes("pscad");
      if (lhsIsPscad && !rhsIsPscad) {
        signalBindings.push({ modelicaVar: rhs, pscadSignal: lhs });
      } else if (rhsIsPscad && !lhsIsPscad) {
        signalBindings.push({ modelicaVar: lhs, pscadSignal: rhs });
      }
    }
  }

  return { boundaryBusNumber, signalBindings };
}

/**
 * Inspects the active document and `UnifiedWorkspace` for direct name-based cross-language
 * references between Modelica, PSCAD, and PSS/E (without any black-box / `@thread` annotations).
 */
export function detectPolyglotPlan(
  unifiedWs: UnifiedWorkspace | undefined,
  uri: string,
  text: string,
): PolyglotPlan | null {
  if (!unifiedWs) return null;
  const index = unifiedWs.getIndex();
  const isPscad = /\.(pscx|pslx|pswx|psmx)($|\?|#)/i.test(uri);
  const isPsse = /\.(raw|dyr|sav|psse)($|\?|#)/i.test(uri);
  const isModelica = /\.mo($|\?|#)/i.test(uri);

  const referencedPscadSymbols: string[] = [];
  const referencedModelicaSymbols: string[] = [];
  const referencedPsseSymbols: string[] = [];

  let pscadUri: string | undefined = isPscad ? uri : undefined;
  let psseUri: string | undefined = isPsse ? uri : undefined;
  let modelicaUri: string | undefined = isModelica ? uri : undefined;

  if (isModelica) {
    // Collect component type references from SymbolIndex for `uri` first, falling back to Modelica CST
    const typeCandidates: string[] = [];
    for (const entry of index.symbols.values()) {
      if (entry.resourceId !== uri) continue;
      if (entry.kind.toLowerCase() !== "component") continue;
      const meta = entry.metadata as Record<string, unknown> | undefined;
      const rawType = meta?.["typeSpecifier"] ?? meta?.["type_specifier"] ?? meta?.["typeName"] ?? meta?.["typeRef"];
      if (typeof rawType === "string" && rawType.trim().length > 0) {
        typeCandidates.push(rawType.trim());
      }
    }

    if (typeCandidates.length === 0) {
      const cstRoot = parseModelicaCst(text, unifiedWs, uri);
      if (cstRoot) {
        const { typeRefs } = extractModelicaComponentsAndConnects(cstRoot);
        typeCandidates.push(...typeRefs);
      }
    }

    for (const candidate of typeCandidates) {
      if (BUILTIN_MODELICA_TYPES.has(candidate)) {
        continue;
      }
      const sym = findSymbolByQualifiedName(index, candidate);
      const lang = inferSymbolLang(sym);
      if (lang === "pscad" || candidate.startsWith("PSCAD.")) {
        referencedPscadSymbols.push(candidate);
        if (sym?.resourceId && /\.(pscx|pslx)$/i.test(sym.resourceId)) {
          pscadUri = sym.resourceId;
        }
      } else if (lang === "psse" && !candidate.startsWith("PSSEDynamics.")) {
        referencedPsseSymbols.push(candidate);
        if (sym?.resourceId && /\.(raw|dyr)$/i.test(sym.resourceId)) {
          psseUri = sym.resourceId;
        }
      }
    }
  } else if (isPscad) {
    // Scan `<User ... defn="...">` attributes for direct foreign Modelica / PSS/E references
    const defnRe = /\bdefn="([^"]+)"/g;
    let m: RegExpExecArray | null;
    while ((m = defnRe.exec(text)) !== null) {
      const defn = m[1]!;
      if (defn.includes(":")) continue; // local or master:lib reference
      const sym = findSymbolByQualifiedName(index, defn);
      const lang = inferSymbolLang(sym);
      if (lang === "modelica") {
        referencedModelicaSymbols.push(defn);
        if (sym?.resourceId?.endsWith(".mo")) modelicaUri = sym.resourceId;
      } else if (lang === "psse") {
        referencedPsseSymbols.push(defn);
        if (sym?.resourceId && /\.(raw|dyr)$/i.test(sym.resourceId)) psseUri = sym.resourceId;
      }
    }
  }

  // Also check if workspace has companion `.raw` + `.pscx` when running from `.mo` or `.pscx`
  if (referencedPscadSymbols.length > 0 && (referencedPsseSymbols.length > 0 || psseUri)) {
    return {
      kind: "psse-pscad-modelica",
      referencedPscadSymbols,
      referencedModelicaSymbols,
      referencedPsseSymbols,
      pscadUri,
      psseUri,
      modelicaUri,
    };
  }
  if ((isModelica && referencedPscadSymbols.length > 0) || (isPscad && referencedModelicaSymbols.length > 0)) {
    return {
      kind: "modelica-pscad",
      referencedPscadSymbols,
      referencedModelicaSymbols,
      referencedPsseSymbols,
      pscadUri,
      psseUri,
      modelicaUri,
    };
  }
  if (isPscad && referencedPsseSymbols.length > 0) {
    return {
      kind: "psse-pscad",
      referencedPscadSymbols,
      referencedModelicaSymbols,
      referencedPsseSymbols,
      pscadUri,
      psseUri,
      modelicaUri,
    };
  }

  return null;
}

/**
 * Executes a coordinated Modelica + PSCAD multi-rate co-simulation using
 * `MultiRateCosimOrchestrator` and `EmtSolver` (`fmi-ls-emt`).
 */
export async function runModelicaPscadCosim(options: {
  modelicaDae: DAEBuilder;
  pscadText?: string | undefined;
  stopTime?: number | undefined;
  dtSlowSec?: number | undefined;
  dtFastSec?: number | undefined;
}): Promise<PolyglotSimResponse> {
  if (!options.pscadText || options.pscadText.trim().length === 0) {
    throw new Error(
      "runModelicaPscadCosim requires non-empty PSCAD (.pscx) source text; synthetic waveform fallbacks are disabled.",
    );
  }
  await initBltWasm();
  const t0 = Date.now();
  const stopTime = options.stopTime ?? 0.2;
  const dtSlow = options.dtSlowSec ?? 1e-3;
  const dtFast = options.dtFastSec ?? 50e-6;

  const { parsePscx, extractEmtNetlist, EmtSolver } = await import("@modelscript/pscad");
  const { MultiRateCosimOrchestrator } = await import("@modelscript/simulate");
  const project = parsePscx(options.pscadText);
  const netlist = extractEmtNetlist(project);
  if (netlist.buses.size === 0) {
    throw new Error("Extracted PSCAD EMT netlist has 0 buses; cannot execute coupled Modelica-PSCAD co-simulation.");
  }

  const freqHz = netlist.nominalFrequencyHz || 60;
  const orchestrator = new MultiRateCosimOrchestrator({
    dtFastSec: dtFast,
    dtSlowSec: dtSlow,
    gridFrequencyHz: freqHz,
  });

  const slowStep = await createModelicaSlowStepFn(options.modelicaDae);
  const emtBusIds = Array.from(netlist.buses.keys());
  const emtBusName = emtBusIds[0]!;
  const primaryBranch = netlist.branches[0];

  const batchVoltages: number[] = [];
  const batchCurrents: number[] = [];

  const solver = new EmtSolver(netlist, {
    durationSec: stopTime,
    timeStepSec: dtFast,
    nominalFrequencyHz: freqHz,
    initializeFromLoadFlow: true,
    onStep: (_t, _stepIdx, busVoltages) => {
      const vBus = busVoltages.get(emtBusName);
      const va = vBus?.a ?? 0;
      batchVoltages.push(va);

      let iSample = 0;
      if (primaryBranch) {
        const vFrom = busVoltages.get(primaryBranch.fromBus)?.a ?? 0;
        const vTo = primaryBranch.toBus ? (busVoltages.get(primaryBranch.toBus)?.a ?? 0) : 0;
        const r = Math.max(1e-4, primaryBranch.resistanceOhm || 0.1);
        iSample = (vFrom - vTo) / r;
      }
      batchCurrents.push(iSample);
    },
  });

  const session = solver.beginStepSession();
  const macroSteps = Math.max(1, Math.round(stopTime / dtSlow));
  const subSteps = orchestrator.subStepsPerMacro;

  const t: number[] = [];
  const y: number[][] = [];
  const slowStateNames = new Set<string>();
  const macroRecords: Array<{ time: number; vRms: number; iRms: number; pMw: number; slow: Record<string, number> }> =
    [];

  try {
    for (let m = 0; m < macroSteps; m++) {
      batchVoltages.length = 0;
      batchCurrents.length = 0;
      const executed = solver.stepSessionBatch(session, subSteps);
      let cursor = 0;
      const snap = orchestrator.stepMacro((_subTime, _interpolatedSlow) => {
        const idx = Math.min(cursor, Math.max(0, batchVoltages.length - 1));
        const v = batchVoltages.length > 0 ? (batchVoltages[idx] ?? 0) : 0;
        const i = batchCurrents.length > 0 ? (batchCurrents[idx] ?? 0) : 0;
        cursor++;
        return { v, i };
      }, slowStep);
      void executed;
      for (const k of Object.keys(snap.slowOutputs)) {
        slowStateNames.add(k);
      }
      macroRecords.push({
        time: snap.timeSec,
        vRms: snap.vRms,
        iRms: snap.iRms,
        pMw: snap.activePowerMw,
        slow: snap.slowOutputs,
      });
    }
  } finally {
    solver.endStepSession(session);
  }

  const slowKeys = Array.from(slowStateNames);
  const states = [`EMT.${emtBusName}.V_rms`, `EMT.${emtBusName}.I_rms`, `EMT.${emtBusName}.P_MW`, ...slowKeys];
  for (const rec of macroRecords) {
    t.push(rec.time);
    const row = [rec.vRms, rec.iRms, rec.pMw];
    for (const k of slowKeys) {
      row.push(rec.slow[k] ?? 0);
    }
    y.push(row);
  }

  return {
    t,
    y,
    states,
    experiment: { startTime: 0, stopTime, interval: dtSlow, tolerance: 1e-4 },
    telemetry: {
      executionTimeMs: Date.now() - t0,
      stepCount: t.length,
      mode: "polyglot-multi-rate-cosim(modelica+pscad)",
    },
  };
}

/**
 * Executes a 3-way PSS/E (TS) + PSCAD (EMT) (+ optional Modelica control) hybrid
 * co-simulation via lock-stepped `runHybridPhasorEmtCoSimulation` over the real
 * `PssePhasorParticipant` (retaining transformers, loads, shunts, and `.dyr`) and
 * `PscadEmtParticipant` (`EmtSolver`).
 */
export async function runHybridPssePscadModelicaCosim(options: {
  psseCase: PsseCase;
  pscadText?: string | undefined;
  dyrCase?: PsseDyrCase | undefined;
  seqCase?: PsseSeqCase | undefined;
  boundaryBusNumber?: number | undefined;
  emtBusId?: string | undefined;
  modelicaDae?: DAEBuilder | undefined;
  stopTime?: number | undefined;
  dtTsSec?: number | undefined;
  dtEmtSec?: number | undefined;
}): Promise<PolyglotSimResponse> {
  if (!options.pscadText || options.pscadText.trim().length === 0) {
    throw new Error(
      "runHybridPssePscadModelicaCosim requires non-empty PSCAD (.pscx) source text; dummy branch fallbacks are disabled.",
    );
  }
  if (options.modelicaDae && !getDefaultWasmExports()) {
    await initBltWasm();
  }
  const t0 = Date.now();
  const stopTime = options.stopTime ?? 0.2;
  const dtTsSec = options.dtTsSec ?? 1e-3;
  const dtEmtSec = options.dtEmtSec ?? 20e-6;
  const freq = options.psseCase.header.basfrq || 60;

  const [
    { extractEmtNetlist, parsePscx, PscadEmtParticipant },
    { PssePhasorParticipant },
    { runHybridPhasorEmtCoSimulation },
  ] = await Promise.all([import("@modelscript/pscad"), import("@modelscript/psse"), import("@modelscript/exchange")]);
  const project = parsePscx(options.pscadText);
  const netlist = extractEmtNetlist(project);
  if (netlist.buses.size === 0) {
    throw new Error("Extracted PSCAD EMT netlist has 0 buses; cannot execute hybrid co-simulation.");
  }

  const busEntries = Array.from(options.psseCase.buses.values());
  if (busEntries.length === 0) {
    throw new Error("PSS/E case has 0 buses; cannot run hybrid co-simulation.");
  }
  const targetBusNumber = options.boundaryBusNumber ?? busEntries[0]!.i;
  const targetBus = options.psseCase.buses.get(targetBusNumber) ?? busEntries[0]!;
  const emtBusId = options.emtBusId ?? Array.from(netlist.buses.keys())[0]!;
  const baseKvLL = targetBus.baseKv || 230;

  const phasorParticipant = new PssePhasorParticipant(options.psseCase, {
    id: "PSSE_TS",
    dyrCase: options.dyrCase,
    seqCase: options.seqCase,
  });

  const baseEmtParticipant = new PscadEmtParticipant(netlist, { id: "PSCAD_EMT" });
  const slowStep = options.modelicaDae ? await createModelicaSlowStepFn(options.modelicaDae) : undefined;
  const modelicaMacroRows: Array<Record<string, number>> = [];
  const modelicaKeys = new Set<string>();

  const coupledEmtParticipant: EmtNetworkParticipant = slowStep
    ? {
        id: baseEmtParticipant.id,
        language: baseEmtParticipant.language,
        initialize: (initOpts) => baseEmtParticipant.initialize(initOpts),
        stepSubSteps: (tStartSec, stepDtEmt, nSubSteps, feeds, _topoChanged): EmtSubStepResult => {
          const res = baseEmtParticipant.stepSubSteps(tStartSec, stepDtEmt, nSubSteps, feeds);
          const vRec = res.boundaryVoltages.get(emtBusId);
          const cRec = res.boundaryCurrents.get(emtBusId);
          let vSumSq = 0;
          let iSumSq = 0;
          let pSum = 0;
          const nSamp = vRec?.va.length ?? 0;
          for (let s = 0; s < nSamp; s++) {
            const va = vRec?.va[s] ?? 0;
            const ia = cRec?.ia[s] ?? 0;
            vSumSq += va * va;
            iSumSq += ia * ia;
            pSum += 3.0 * va * ia;
          }
          const vPhaseBase = (baseKvLL * 1e3) / Math.sqrt(3.0);
          const vRmsPu = nSamp > 0 && vPhaseBase > 0 ? Math.sqrt(vSumSq / nSamp) / vPhaseBase : 1.0;
          const iRms = nSamp > 0 ? Math.sqrt(iSumSq / nSamp) : 0.0;
          const pMw = nSamp > 0 ? (pSum / nSamp) * 1e-6 : 0.0;
          const out = slowStep(tStartSec + nSubSteps * stepDtEmt, {
            vRms: vRmsPu,
            iRms,
            pMw,
            qMvar: 0.0,
          });
          for (const k of Object.keys(out)) modelicaKeys.add(k);
          modelicaMacroRows.push(out);
          return res;
        },
        getState: () => baseEmtParticipant.getState(),
        setState: (snap) => baseEmtParticipant.setState(snap),
        finalize: (): EmtTrajectoryResult => baseEmtParticipant.finalize(),
      }
    : baseEmtParticipant;

  const boundaryId = `PCC_Bus_${targetBus.i}`;
  const hybridRes = await runHybridPhasorEmtCoSimulation(
    phasorParticipant,
    [
      {
        id: "PSCAD_EMT",
        participant: coupledEmtParticipant,
        boundaryPorts: [
          {
            phasorBusId: String(targetBus.i),
            emtBusId,
            baseKvLL,
            baseMva: options.psseCase.header.sbase || 100,
          },
        ],
      },
    ],
    {
      durationSec: stopTime,
      dtTsSec,
      dtEmtSec,
      frequencyHz: freq,
      mode: "direct",
      sequences: 1,
      useDynamicEquivalent: true,
      maxIterations: 1,
    },
  );

  const phasorStates = hybridRes.phasorTrajectory.states;
  const states = [
    `TS.${boundaryId}.V1_pu`,
    `TS.${boundaryId}.Angle_deg`,
    `EMT.${boundaryId}.V1_pu`,
    `EMT.${boundaryId}.V2_pu`,
    `EMT.${boundaryId}.P1_MW`,
    `EMT.${boundaryId}.Q1_Mvar`,
    ...phasorStates.map((s) => `PSSE.${s}`),
  ];
  const mKeys = Array.from(modelicaKeys);
  for (const k of mKeys) states.push(`Modelica.${k}`);

  const sBaseMva = options.psseCase.header.sbase || 100;
  const t: number[] = [];
  const y: number[][] = [];
  hybridRes.macroRecords.forEach((rec, idx) => {
    t.push(rec.timeSec);
    const angleRad = (rec.vTsAngleDeg * Math.PI) / 180.0;
    const vr = rec.vTsMagPu * Math.cos(angleRad);
    const vi = rec.vTsMagPu * Math.sin(angleRad);
    const pMw = (vr * rec.iTsInjPuRe + vi * rec.iTsInjPuIm) * sBaseMva;
    const qMvar = (vi * rec.iTsInjPuRe - vr * rec.iTsInjPuIm) * sBaseMva;
    const vEmtPu = rec.vEmtPeakKv > 0 ? rec.vEmtPeakKv / ((baseKvLL * Math.SQRT2) / Math.sqrt(3.0)) : rec.vTsMagPu;
    const row = [rec.vTsMagPu, rec.vTsAngleDeg, vEmtPu, rec.vNegMagPu, pMw, qMvar];
    const pRow = hybridRes.phasorTrajectory.y[idx];
    for (let si = 0; si < phasorStates.length; si++) {
      row.push(pRow?.[si] ?? 0);
    }
    const mOut = modelicaMacroRows[idx];
    for (const k of mKeys) {
      row.push(mOut?.[k] ?? 0);
    }
    y.push(row);
  });

  return {
    t,
    y,
    states,
    experiment: { startTime: 0, stopTime, interval: dtTsSec, tolerance: 1e-4 },
    telemetry: {
      executionTimeMs: Date.now() - t0,
      stepCount: t.length,
      mode: slowStep ? "polyglot-hybrid-emt-ts-modelica" : "polyglot-hybrid-emt-ts",
    },
  };
}

export function flattenModelicaForCosim(text: string, uri: string, className?: string): DAEBuilder | null {
  try {
    const ctx = new ModelicaContext(new BrowserFileSystem());
    ctx.load(text, uri);
    let target = className;
    if (!target) {
      type ModelicaCtxWithWorkspaceIndex = {
        workspaceIndex?: {
          getUnifiedIndex?: () => {
            symbols?: {
              values?: () => Iterable<{
                kind?: string | undefined;
                name?: string | undefined;
                metadata?: { classKind?: string | undefined } | undefined;
              }>;
            };
          };
        };
      };
      const syms = Array.from(
        (ctx as unknown as ModelicaCtxWithWorkspaceIndex).workspaceIndex?.getUnifiedIndex?.()?.symbols?.values?.() ??
          [],
      );
      const modelSym =
        syms.find((s) => (s.kind === "Class" || s.kind === "Def") && s.metadata?.classKind === "model") ??
        syms.find((s) => (s.kind === "Class" || s.kind === "Def") && s.name);
      target = modelSym?.name;
    }
    if (!target) return null;
    return ctx.flattenArena(target, undefined, uri);
  } catch {
    return null;
  }
}
