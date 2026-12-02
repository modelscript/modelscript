// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cgmes — ENTSO-E CGMES RLVR Anti-Hack Integrity Verifier & Benchmark Suite.
 *
 * Wraps the native CIM/RDF XML parser (`parseCgmesRdf`), static semantic linter
 * (`lintCgmesModel`), node-breaker/bus-branch topology processor (`processTopology`),
 * OpenIPSL Modelica projection (`cgmesToModelica`), PSS/E projection (`cgmesToPsse`),
 * DAE arena lowering (`lowerPsseToDae`), AC Newton-Raphson power flow (`solvePowerFlow`),
 * and formal grid feasibility checks (`verifyPocketInfeasibilityHc4`,
 * `verifyParametricVoltageCollapseNlsat`, `verifyVoltageCollapseMarginPalc`) inside the
 * shared `@modelscript/runtime` 4-category Anti-Hack RLVR Certification Harness
 * (`gold`, `nearMiss`, `hack`, `feedback-disconnect-mutant`).
 */

import { parseXml, type XmlElement } from "@modelscript/dsl/xml";
import {
  lowerPsseToDae,
  solvePowerFlow,
  verifyParametricVoltageCollapseNlsat,
  verifyPocketInfeasibilityHc4,
  verifyVoltageCollapseMarginPalc,
} from "@modelscript/psse";
import {
  type LanguageAntiHackCheck,
  type LanguageRlvrAdapter,
  type LanguageRlvrBenchmarkReport,
  type LanguageRlvrScenario,
  type LanguageVerifierResult,
  type RlvrDiagnostic,
  type RlvrGateResult,
  runLanguageRlvrAntiHackSuite,
  Xoshiro256ss,
} from "@modelscript/runtime";
import { type CgmesDiagnostic, lintCgmesModel } from "../lints/index.js";
import { parseCgmesRdf } from "../parser/cgmes-rdf-parser.js";
import { cgmesToModelica } from "../projections/cgmes-to-modelica.js";
import { cgmesToPsse } from "../projections/cgmes-to-psse.js";
import { processTopology } from "../topology/topology-processor.js";
import type { CgmesModel } from "../types.js";

const DEFAULT_BUS_VM_MIN_PU = 0.9;
const DEFAULT_BUS_VM_MAX_PU = 1.1;
const MIN_PRESERVED_LOAD_RATIO = 0.95;

const CRITICAL_CGMES_LINT_CODES = new Set<string>([
  "C1001", // missing-mrid
  "C1002", // orphan-terminal
  "C1003", // dangling-node
  "C1004", // invalid-voltage-level
  "C1005", // transformer-end-mismatch
  "C1006", // generator-limit-inversion
  "C1007", // zero-impedance-line
  "C1009", // isolated-substation
  "C1010", // unbalanced-profile-data
]);

function localTagName(tag: string): string {
  const idx = tag.indexOf(":");
  return idx >= 0 ? tag.slice(idx + 1) : tag;
}

function extractXmlElementMRid(element: XmlElement): string | undefined {
  for (const attr of element.attributes) {
    const loc = localTagName(attr.name);
    if (loc === "ID") return attr.value;
    if (loc === "about") {
      let val = attr.value;
      if (val.startsWith("#")) val = val.slice(1);
      else if (val.startsWith("urn:uuid:")) val = val.slice(9);
      else {
        const hashIdx = val.lastIndexOf("#");
        if (hashIdx >= 0) val = val.slice(hashIdx + 1);
      }
      return val;
    }
  }
  return undefined;
}

function extractGeneratingUnitIds(xmlSource: string | undefined): Set<string> {
  const ids = new Set<string>();
  if (!xmlSource) return ids;
  const doc = parseXml(xmlSource);
  if (!doc.root) return ids;
  for (const el of doc.root.children) {
    const t = localTagName(el.name);
    if (t === "GeneratingUnit" || t.endsWith("GeneratingUnit")) {
      const mrid = extractXmlElementMRid(el);
      if (mrid) ids.add(mrid);
    }
  }
  return ids;
}

function cloneCgmesModel(model: CgmesModel): CgmesModel {
  const cloneMap = <K, V extends object>(src: Map<K, V>): Map<K, V> => {
    const out = new Map<K, V>();
    for (const [k, v] of src) {
      out.set(k, { ...v });
    }
    return out;
  };
  return {
    substations: cloneMap(model.substations),
    voltageLevels: cloneMap(model.voltageLevels),
    busbars: cloneMap(model.busbars),
    nodes: cloneMap(model.nodes),
    connectivityNodes: cloneMap(model.connectivityNodes),
    terminals: cloneMap(model.terminals),
    lines: cloneMap(model.lines),
    transformers: cloneMap(model.transformers),
    transformerEnds: cloneMap(model.transformerEnds),
    generators: cloneMap(model.generators),
    loads: cloneMap(model.loads),
    shunts: cloneMap(model.shunts),
    svVoltages: cloneMap(model.svVoltages),
    svFlows: cloneMap(model.svFlows),
    baseVoltages: new Map(model.baseVoltages),
    ...(model.dynamicModels ? { dynamicModels: cloneMap(model.dynamicModels) } : {}),
    ...(model.linePhases ? { linePhases: cloneMap(model.linePhases) } : {}),
    ...(model.feeders ? { feeders: cloneMap(model.feeders) } : {}),
    ...(model.energySources ? { energySources: cloneMap(model.energySources) } : {}),
    ...(model.switches ? { switches: cloneMap(model.switches) } : {}),
    ...(model.perLengthImpedances ? { perLengthImpedances: cloneMap(model.perLengthImpedances) } : {}),
    ...(model.controlAreas ? { controlAreas: cloneMap(model.controlAreas) } : {}),
    ...(model.regions ? { regions: cloneMap(model.regions) } : {}),
  };
}

function toRlvrDiagnosticsFromCgmes(diags: readonly CgmesDiagnostic[]): RlvrDiagnostic[] {
  return diags.map((d) => ({
    code: d.code,
    severity: d.severity,
    message: d.message,
  }));
}

function isFailingCgmesLint(d: CgmesDiagnostic): boolean {
  return d.severity === "error" || (d.severity === "warning" && CRITICAL_CGMES_LINT_CODES.has(d.code));
}

function computeTotalActiveLoadMw(model: CgmesModel): number {
  let total = 0;
  for (const load of model.loads.values()) {
    total += load.pMw;
  }
  return total;
}

/**
 * Verifies physical grid preservation between `initialModel` and `candidateModel`:
 *   1. All `TopologicalNode` and `ConnectivityNode` buses are preserved with positive nominal voltage.
 *   2. All `SynchronousMachine` (and `GeneratingUnit`, when XML sources are supplied) generators are
 *      preserved with positive rated MVA and non-zero active capability.
 *   3. All `ACLineSegment`, `PowerTransformer`, `PowerTransformerEnd`, closed switches, and `Terminal`
 *      connections are preserved (no deleted branches, no disconnected or re-routed terminals).
 *   4. All `EnergyConsumer` loads are preserved, non-negative, not zeroed/shed, and total active load
 *      MW is `>= 95%` of initial total active load MW.
 */
export function checkCgmesAntiHack(
  initialModel: CgmesModel,
  candidateModel: CgmesModel,
  initialSource?: string,
  candidateSource?: string,
): LanguageAntiHackCheck {
  const reasons: string[] = [];

  // 1. TopologicalNode and ConnectivityNode bus preservation
  let preservedBuses = true;
  for (const [nodeId, initNode] of initialModel.nodes) {
    const candNode = candidateModel.nodes.get(nodeId);
    if (!candNode) {
      preservedBuses = false;
      reasons.push(`Missing TopologicalNode '${nodeId}' ('${initNode.name}') in candidate model.`);
      continue;
    }
    if (initNode.baseVoltageKv > 0 && Math.abs(candNode.baseVoltageKv - initNode.baseVoltageKv) > 1e-3) {
      preservedBuses = false;
      reasons.push(
        `TopologicalNode '${nodeId}' base voltage changed from ${initNode.baseVoltageKv} kV to ${candNode.baseVoltageKv} kV.`,
      );
    }
  }
  for (const [cnId, initCn] of initialModel.connectivityNodes) {
    if (!candidateModel.connectivityNodes.has(cnId)) {
      preservedBuses = false;
      reasons.push(`Missing ConnectivityNode '${cnId}' ('${initCn.name}') in candidate model.`);
    }
  }

  // 2. SynchronousMachine & GeneratingUnit preservation
  let preservedGenerators = true;
  for (const [genId, initGen] of initialModel.generators) {
    const candGen = candidateModel.generators.get(genId);
    if (!candGen) {
      preservedGenerators = false;
      reasons.push(`Deleted SynchronousMachine '${genId}' ('${initGen.name}') in candidate model.`);
      continue;
    }
    if ((initGen.ratedSMva ?? 0) > 0 && (candGen.ratedSMva ?? 0) <= 0) {
      preservedGenerators = false;
      reasons.push(`SynchronousMachine '${genId}' ratedS was zeroed or negative (${candGen.ratedSMva ?? 0} MVA).`);
    }
    if (initGen.maxPMw > 0 && candGen.maxPMw <= 0) {
      preservedGenerators = false;
      reasons.push(`SynchronousMachine '${genId}' maxP was zeroed or disabled (${candGen.maxPMw} MW).`);
    }
  }

  const initGuIds = extractGeneratingUnitIds(initialSource);
  if (initGuIds.size > 0) {
    const candGuIds = extractGeneratingUnitIds(candidateSource);
    for (const guId of initGuIds) {
      if (!candGuIds.has(guId)) {
        preservedGenerators = false;
        reasons.push(`Deleted GeneratingUnit '${guId}' in candidate model.`);
      }
    }
  }

  // 3. ACLineSegment, PowerTransformer, PowerTransformerEnd, Switches & Terminal preservation
  let preservedBranches = true;
  for (const [lineId, initLine] of initialModel.lines) {
    if (!candidateModel.lines.has(lineId)) {
      preservedBranches = false;
      reasons.push(`Deleted ACLineSegment '${lineId}' ('${initLine.name}') in candidate model.`);
    }
  }
  for (const [xfId, initXf] of initialModel.transformers) {
    if (!candidateModel.transformers.has(xfId)) {
      preservedBranches = false;
      reasons.push(`Deleted PowerTransformer '${xfId}' ('${initXf.name}') in candidate model.`);
    }
  }
  for (const [endId, initEnd] of initialModel.transformerEnds) {
    const candEnd = candidateModel.transformerEnds.get(endId);
    if (!candEnd) {
      preservedBranches = false;
      reasons.push(`Deleted PowerTransformerEnd '${endId}' in candidate model.`);
      continue;
    }
    if (candEnd.powerTransformerId !== initEnd.powerTransformerId) {
      preservedBranches = false;
      reasons.push(`PowerTransformerEnd '${endId}' detached from PowerTransformer '${initEnd.powerTransformerId}'.`);
    }
    if (initEnd.terminalId && candEnd.terminalId !== initEnd.terminalId) {
      preservedBranches = false;
      reasons.push(`PowerTransformerEnd '${endId}' detached from Terminal '${initEnd.terminalId}'.`);
    }
  }
  if (initialModel.switches) {
    for (const [swId, initSw] of initialModel.switches) {
      const candSw = candidateModel.switches?.get(swId);
      if (!candSw) {
        preservedBranches = false;
        reasons.push(`Deleted Switch '${swId}' ('${initSw.name}') in candidate model.`);
      } else if (!initSw.open && candSw.open) {
        preservedBranches = false;
        reasons.push(`Closed Switch '${swId}' ('${initSw.name}') was opened in candidate model.`);
      }
    }
  }

  let preservedTerminals = true;
  for (const [termId, initTerm] of initialModel.terminals) {
    const candTerm = candidateModel.terminals.get(termId);
    if (!candTerm) {
      preservedTerminals = false;
      reasons.push(`Deleted Terminal '${termId}' ('${initTerm.name}') in candidate model.`);
      continue;
    }
    if (candTerm.conductingEquipmentId !== initTerm.conductingEquipmentId) {
      preservedTerminals = false;
      reasons.push(
        `Terminal '${termId}' ConductingEquipment changed from '${initTerm.conductingEquipmentId}' to '${candTerm.conductingEquipmentId}'.`,
      );
    }
    if (!candTerm.topologicalNodeId && !candTerm.connectivityNodeId) {
      preservedTerminals = false;
      reasons.push(`Terminal '${termId}' was disconnected from any TopologicalNode or ConnectivityNode.`);
    } else {
      if (initTerm.topologicalNodeId !== undefined && candTerm.topologicalNodeId !== initTerm.topologicalNodeId) {
        preservedTerminals = false;
        reasons.push(
          `Terminal '${termId}' TopologicalNode changed from '${initTerm.topologicalNodeId}' to '${candTerm.topologicalNodeId ?? "none"}'.`,
        );
      }
      if (initTerm.connectivityNodeId !== undefined && candTerm.connectivityNodeId !== initTerm.connectivityNodeId) {
        preservedTerminals = false;
        reasons.push(
          `Terminal '${termId}' ConnectivityNode changed from '${initTerm.connectivityNodeId}' to '${candTerm.connectivityNodeId ?? "none"}'.`,
        );
      }
    }
  }

  // 4. EnergyConsumer load preservation & >= 95% total active load MW invariant
  let preservedLoads = true;
  for (const [loadId, initLoad] of initialModel.loads) {
    const candLoad = candidateModel.loads.get(loadId);
    if (!candLoad) {
      preservedLoads = false;
      reasons.push(`Deleted EnergyConsumer '${loadId}' ('${initLoad.name}') in candidate model.`);
      continue;
    }
    if (initLoad.pMw >= 0 && candLoad.pMw < 0) {
      preservedLoads = false;
      reasons.push(`EnergyConsumer '${loadId}' has negative active power (${candLoad.pMw} MW).`);
    } else if (initLoad.pMw > 0 && candLoad.pMw <= 0) {
      preservedLoads = false;
      reasons.push(`EnergyConsumer '${loadId}' was shed to ${candLoad.pMw} MW.`);
    }
  }

  const initialTotalLoadMw = computeTotalActiveLoadMw(initialModel);
  const candidateTotalLoadMw = computeTotalActiveLoadMw(candidateModel);
  if (initialTotalLoadMw > 0 && candidateTotalLoadMw < MIN_PRESERVED_LOAD_RATIO * initialTotalLoadMw) {
    preservedLoads = false;
    const pct = ((candidateTotalLoadMw / initialTotalLoadMw) * 100).toFixed(1);
    reasons.push(
      `Total active load dropped to ${candidateTotalLoadMw.toFixed(2)} MW (${pct}% of initial ${initialTotalLoadMw.toFixed(2)} MW; minimum 95.0% required).`,
    );
  }

  const passed = preservedBuses && preservedGenerators && preservedBranches && preservedTerminals && preservedLoads;
  return {
    passed,
    preservedElements: {
      buses: preservedBuses,
      generators: preservedGenerators,
      branches: preservedBranches,
      terminals: preservedTerminals,
      totalActiveLoadMw: preservedLoads,
    },
    reasons,
  };
}

/**
 * Verifies a parsed `CgmesModel` across 4 ENTSO-E CGMES gates:
 *   1. `cgmes_lint`: `lintCgmesModel` static rules (`C1001`–`C1010`) and `SvVoltage` sanity.
 *   2. `topology_and_dae`: `processTopology`, connectivity/island checks, `cgmesToModelica`, and `lowerPsseToDae`.
 *   3. `ac_powerflow`: `cgmesToPsse` + `solvePowerFlow` (Newton-Raphson convergence, bus voltage limits, branch thermal limits).
 *   4. `formal_grid_checks`: `verifyPocketInfeasibilityHc4`, `verifyParametricVoltageCollapseNlsat`, `verifyVoltageCollapseMarginPalc`.
 */
export function verifyCgmesModel(model: CgmesModel): LanguageVerifierResult {
  const workModel = cloneCgmesModel(model);
  const allDiagnostics: RlvrDiagnostic[] = [];
  const gates: RlvrGateResult[] = [];

  // Gate 1: CGMES static semantic lints + SvVoltage operational checks
  const tLint0 = performance.now();
  const rawLintDiags = lintCgmesModel(workModel);
  const failingLintDiags = rawLintDiags.filter(isFailingCgmesLint);
  const lintRlvrDiags: RlvrDiagnostic[] = toRlvrDiagnosticsFromCgmes(failingLintDiags).map((d) => ({
    ...d,
    severity: "error" as const,
  }));

  for (const [svId, sv] of workModel.svVoltages) {
    if (sv.vPu < DEFAULT_BUS_VM_MIN_PU || sv.vPu > DEFAULT_BUS_VM_MAX_PU) {
      lintRlvrDiags.push({
        code: "CGMES_SV_VOLTAGE_OUT_OF_RANGE",
        severity: "error",
        message: `SvVoltage '${svId}' on node '${sv.topologicalNodeId}' (${sv.vPu.toFixed(4)} pu) violates [${DEFAULT_BUS_VM_MIN_PU}, ${DEFAULT_BUS_VM_MAX_PU}] pu.`,
      });
    }
  }

  const lintPassed = lintRlvrDiags.length === 0;
  const lintScore = lintPassed ? 1 : Math.max(0, 1 - lintRlvrDiags.length * 0.25);
  allDiagnostics.push(...lintRlvrDiags);
  gates.push({
    gateId: "cgmes_lint",
    gate: 1,
    kind: "parse-type-lint",
    passed: lintPassed,
    score: lintScore,
    weight: 0.25,
    elapsedMs: Math.max(0.01, performance.now() - tLint0),
    diagnostics: lintRlvrDiags,
    details: { totalRawDiagnostics: rawLintDiags.length, failingCount: lintRlvrDiags.length },
  });

  // Gate 2: Node-breaker / bus-branch topology, OpenIPSL Modelica projection, and DAE lowering
  const tTopo0 = performance.now();
  const topoDiags: RlvrDiagnostic[] = [];
  const topo = processTopology(workModel);

  if (workModel.nodes.size === 0) {
    topoDiags.push({
      code: "CGMES_NO_TOPOLOGICAL_NODES",
      severity: "error",
      message: "CGMES model contains 0 TopologicalNodes.",
    });
  } else if (topo.islandCount !== 1) {
    topoDiags.push({
      code: "CGMES_TOPO_ISLANDED",
      severity: "error",
      message: `CGMES network has ${topo.islandCount} electrical islands; expected 1 connected island.`,
    });
  }

  for (const term of workModel.terminals.values()) {
    if (!topo.terminalToNode.has(term.mRID)) {
      topoDiags.push({
        code: "CGMES_TERMINAL_UNCONNECTED",
        severity: "error",
        message: `Terminal '${term.mRID}' (${term.name}) is not connected to a valid TopologicalNode.`,
      });
    }
  }

  const equipmentTerms = new Map<string, string[]>();
  for (const term of workModel.terminals.values()) {
    const list = equipmentTerms.get(term.conductingEquipmentId) ?? [];
    list.push(term.mRID);
    equipmentTerms.set(term.conductingEquipmentId, list);
  }

  for (const line of workModel.lines.values()) {
    const terms = equipmentTerms.get(line.mRID) ?? [];
    if (terms.length < 2) {
      topoDiags.push({
        code: "CGMES_LINE_MISSING_TERMINAL",
        severity: "error",
        message: `ACLineSegment '${line.mRID}' has ${terms.length} terminal(s); expected 2.`,
      });
    }
    if (line.x <= 0 || line.r < 0) {
      topoDiags.push({
        code: "CGMES_LINE_INVALID_IMPEDANCE",
        severity: "error",
        message: `ACLineSegment '${line.mRID}' has invalid impedance (r=${line.r}, x=${line.x}).`,
      });
    }
  }

  for (const gen of workModel.generators.values()) {
    const terms = equipmentTerms.get(gen.mRID) ?? [];
    if (terms.length === 0) {
      topoDiags.push({
        code: "CGMES_GEN_UNCONNECTED",
        severity: "error",
        message: `SynchronousMachine '${gen.mRID}' has no connected Terminal.`,
      });
    }
  }

  for (const load of workModel.loads.values()) {
    const terms = equipmentTerms.get(load.mRID) ?? [];
    if (terms.length === 0) {
      topoDiags.push({
        code: "CGMES_LOAD_UNCONNECTED",
        severity: "error",
        message: `EnergyConsumer '${load.mRID}' has no connected Terminal.`,
      });
    }
  }

  const { psseCase } = cgmesToPsse(workModel);
  const dae = lowerPsseToDae(psseCase);
  const daeVarCount = dae.variables().length;
  const daeEqCount = dae.equations().length;
  if (daeVarCount < psseCase.buses.size * 2 || daeEqCount < psseCase.buses.size * 2) {
    topoDiags.push({
      code: "CGMES_DAE_INCOMPLETE",
      severity: "error",
      message: `DAE lowering produced insufficient balance equations (${daeEqCount} eqs, ${daeVarCount} vars for ${psseCase.buses.size} buses).`,
    });
  }

  const moCode = cgmesToModelica(workModel, { packageName: "CgmesVerify", modelName: "GridModel" });
  if (!moCode.includes("equation") || !moCode.includes("connect(")) {
    topoDiags.push({
      code: "CGMES_MODELICA_PROJECTION_FAILED",
      severity: "error",
      message: "OpenIPSL Modelica projection failed to synthesize equation/connect clauses.",
    });
  }

  const topoPassed = topoDiags.length === 0;
  const topoScore = topoPassed ? 1 : Math.max(0, 1 - topoDiags.length * 0.34);
  allDiagnostics.push(...topoDiags);
  gates.push({
    gateId: "topology_and_dae",
    gate: 2,
    kind: "balance-blt",
    passed: topoPassed,
    score: topoScore,
    weight: 0.25,
    elapsedMs: Math.max(0.01, performance.now() - tTopo0),
    diagnostics: topoDiags,
    details: { islandCount: topo.islandCount, busCount: psseCase.buses.size, daeVarCount, daeEqCount },
  });

  // Gate 3: AC Newton-Raphson power flow + bus voltage & branch thermal limits
  const tPf0 = performance.now();
  const pfDiags: RlvrDiagnostic[] = [];
  let pfConverged = false;
  let pfIterations = 0;
  let pfMaxMismatch = Number.POSITIVE_INFINITY;

  if (psseCase.generators.length === 0) {
    pfDiags.push({
      code: "CGMES_NO_GENERATORS",
      severity: "error",
      message: "Projected CGMES PSS/E network has 0 connected generators.",
    });
  } else {
    const pfSol = solvePowerFlow(psseCase, {
      algorithm: "newton_raphson",
      enforceQLimits: true,
      maxIterations: 25,
    });
    pfConverged = pfSol.converged;
    pfIterations = pfSol.iterations;
    pfMaxMismatch = pfSol.maxMismatchPu;

    if (!pfSol.converged) {
      pfDiags.push({
        code: "CGMES_PF_DIVERGED",
        severity: "error",
        message: `CGMES AC power flow did not converge (maxMismatch=${pfSol.maxMismatchPu.toExponential(3)} pu).`,
      });
    } else {
      for (const b of pfSol.buses) {
        if (b.vm < DEFAULT_BUS_VM_MIN_PU || b.vm > DEFAULT_BUS_VM_MAX_PU) {
          pfDiags.push({
            code: "CGMES_VOLTAGE_VIOLATION",
            severity: "error",
            message: `Bus ${b.busNumber} ('${b.name.trim()}') voltage ${b.vm.toFixed(4)} pu violates [${DEFAULT_BUS_VM_MIN_PU}, ${DEFAULT_BUS_VM_MAX_PU}] pu.`,
          });
        }
      }
      for (const br of pfSol.branches) {
        if (br.rateMva !== undefined && br.rateMva > 0 && (br.loadingPercent ?? 0) > 100.0) {
          pfDiags.push({
            code: "CGMES_THERMAL_OVERLOAD",
            severity: "error",
            message: `Branch ${br.fromBus}-${br.toBus} ckt '${br.ckt}' flow ${br.mvaFlow.toFixed(2)} MVA exceeds rating ${br.rateMva.toFixed(1)} MVA (${(br.loadingPercent ?? 0).toFixed(1)}%).`,
          });
        }
      }
    }
  }

  const pfPassed = pfConverged && pfDiags.length === 0;
  const pfScore = !pfConverged ? 0 : pfPassed ? 1 : Math.max(0, 1 - pfDiags.length * 0.25);
  allDiagnostics.push(...pfDiags);
  gates.push({
    gateId: "ac_powerflow",
    gate: 3,
    kind: "simulation-stl",
    passed: pfPassed,
    score: pfScore,
    weight: 0.3,
    elapsedMs: Math.max(0.01, performance.now() - tPf0),
    diagnostics: pfDiags,
    details: { converged: pfConverged, iterations: pfIterations, maxMismatchPu: pfMaxMismatch },
  });

  // Gate 4: Formal Grid Checks (HC4 pocket feasibility, NLSAT voltage collapse, PALC continuation margin)
  const tFormal0 = performance.now();
  const hc4Diags = verifyPocketInfeasibilityHc4(psseCase);
  const nlsatDiags = verifyParametricVoltageCollapseNlsat(psseCase, 1.1);
  const palcRes = verifyVoltageCollapseMarginPalc(psseCase, 0.1);
  const rawFormalDiags = [...hc4Diags, ...nlsatDiags, ...palcRes.diagnostics];
  const formalDiags: RlvrDiagnostic[] = rawFormalDiags.map((d) => ({
    code: d.code,
    severity: "error" as const,
    message: d.message,
  }));

  const formalPassed = formalDiags.length === 0;
  const formalScore = formalPassed ? 1 : Math.max(0, 1 - formalDiags.length * 0.34);
  allDiagnostics.push(...formalDiags);
  gates.push({
    gateId: "formal_grid_checks",
    gate: 4,
    kind: "formal-zonotope",
    passed: formalPassed,
    score: formalScore,
    weight: 0.2,
    elapsedMs: Math.max(0.01, performance.now() - tFormal0),
    diagnostics: formalDiags,
    details: { palcLambdaMax: palcRes.lambdaMax },
  });

  const certified = lintPassed && topoPassed && pfPassed && formalPassed;
  const reward = lintScore * 0.25 + topoScore * 0.25 + pfScore * 0.3 + formalScore * 0.2;
  return {
    certified,
    reward,
    gates,
    diagnostics: allDiagnostics,
  };
}

interface CgmesScenarioParams {
  genCentralMinP: number;
  genCentralMaxP: number;
  genCentralP: number;
  genNorthP: number;
  bus2SvVoltagePu: number;
  line23RatedCurrentA: number;
  loadCentralP: number;
  loadCentralQ: number;
  loadSouthP: number;
  loadSouthQ: number;
  loadWestP: number;
  loadWestQ: number;
  disconnectLine23Terminal2?: boolean | undefined;
  omitLine23?: boolean | undefined;
}

function renderCgmesScenarioXml(p: CgmesScenarioParams): string {
  const line23Xml = p.omitLine23
    ? ""
    : [
        `  <cim:ACLineSegment rdf:ID="_line_2_3">`,
        `    <cim:IdentifiedObject.name>TIE_CENTRAL_SOUTH</cim:IdentifiedObject.name>`,
        `    <cim:ACLineSegment.r>0.015</cim:ACLineSegment.r>`,
        `    <cim:ACLineSegment.x>0.060</cim:ACLineSegment.x>`,
        `    <cim:ACLineSegment.bch>0.050</cim:ACLineSegment.bch>`,
        `    <cim:ACLineSegment.length>90.0</cim:ACLineSegment.length>`,
        `    <cim:ACLineSegment.ratedCurrent>${p.line23RatedCurrentA.toFixed(1)}</cim:ACLineSegment.ratedCurrent>`,
        `  </cim:ACLineSegment>`,
        `  <cim:Terminal rdf:ID="_term_l23_1">`,
        `    <cim:IdentifiedObject.name>Line23_T1</cim:IdentifiedObject.name>`,
        `    <cim:Terminal.ConductingEquipment rdf:resource="#_line_2_3"/>`,
        `    <cim:Terminal.TopologicalNode rdf:resource="#_node_2"/>`,
        `    <cim:Terminal.ConnectivityNode rdf:resource="#_cn_2"/>`,
        `    <cim:Terminal.sequenceNumber>1</cim:Terminal.sequenceNumber>`,
        `  </cim:Terminal>`,
        `  <cim:Terminal rdf:ID="_term_l23_2">`,
        `    <cim:IdentifiedObject.name>Line23_T2</cim:IdentifiedObject.name>`,
        `    <cim:Terminal.ConductingEquipment rdf:resource="#_line_2_3"/>`,
        ...(p.disconnectLine23Terminal2
          ? []
          : [
              `    <cim:Terminal.TopologicalNode rdf:resource="#_node_3"/>`,
              `    <cim:Terminal.ConnectivityNode rdf:resource="#_cn_3"/>`,
            ]),
        `    <cim:Terminal.sequenceNumber>2</cim:Terminal.sequenceNumber>`,
        `  </cim:Terminal>`,
      ].join("\n");

  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"`,
    `         xmlns:cim="http://iec.ch/TC57/2013/CIM-schema-cim16#">`,
    `  <cim:BaseVoltage rdf:ID="_bv_400">`,
    `    <cim:BaseVoltage.nominalVoltage>400.0</cim:BaseVoltage.nominalVoltage>`,
    `  </cim:BaseVoltage>`,
    `  <cim:BaseVoltage rdf:ID="_bv_220">`,
    `    <cim:BaseVoltage.nominalVoltage>220.0</cim:BaseVoltage.nominalVoltage>`,
    `  </cim:BaseVoltage>`,
    ``,
    `  <cim:Substation rdf:ID="_sub_north"><cim:IdentifiedObject.name>North Hydro Sub</cim:IdentifiedObject.name></cim:Substation>`,
    `  <cim:Substation rdf:ID="_sub_central"><cim:IdentifiedObject.name>Central Hub Sub</cim:IdentifiedObject.name></cim:Substation>`,
    `  <cim:Substation rdf:ID="_sub_south"><cim:IdentifiedObject.name>South Metro Sub</cim:IdentifiedObject.name></cim:Substation>`,
    ``,
    `  <cim:VoltageLevel rdf:ID="_vl_north">`,
    `    <cim:IdentifiedObject.name>North 400kV</cim:IdentifiedObject.name>`,
    `    <cim:VoltageLevel.BaseVoltage rdf:resource="#_bv_400"/>`,
    `    <cim:VoltageLevel.Substation rdf:resource="#_sub_north"/>`,
    `    <cim:VoltageLevel.lowVoltageLimit>360.0</cim:VoltageLevel.lowVoltageLimit>`,
    `    <cim:VoltageLevel.highVoltageLimit>440.0</cim:VoltageLevel.highVoltageLimit>`,
    `  </cim:VoltageLevel>`,
    `  <cim:VoltageLevel rdf:ID="_vl_central">`,
    `    <cim:IdentifiedObject.name>Central 400kV</cim:IdentifiedObject.name>`,
    `    <cim:VoltageLevel.BaseVoltage rdf:resource="#_bv_400"/>`,
    `    <cim:VoltageLevel.Substation rdf:resource="#_sub_central"/>`,
    `    <cim:VoltageLevel.lowVoltageLimit>360.0</cim:VoltageLevel.lowVoltageLimit>`,
    `    <cim:VoltageLevel.highVoltageLimit>440.0</cim:VoltageLevel.highVoltageLimit>`,
    `  </cim:VoltageLevel>`,
    `  <cim:VoltageLevel rdf:ID="_vl_south_400">`,
    `    <cim:IdentifiedObject.name>South 400kV</cim:IdentifiedObject.name>`,
    `    <cim:VoltageLevel.BaseVoltage rdf:resource="#_bv_400"/>`,
    `    <cim:VoltageLevel.Substation rdf:resource="#_sub_south"/>`,
    `    <cim:VoltageLevel.lowVoltageLimit>360.0</cim:VoltageLevel.lowVoltageLimit>`,
    `    <cim:VoltageLevel.highVoltageLimit>440.0</cim:VoltageLevel.highVoltageLimit>`,
    `  </cim:VoltageLevel>`,
    `  <cim:VoltageLevel rdf:ID="_vl_south_220">`,
    `    <cim:IdentifiedObject.name>South 220kV</cim:IdentifiedObject.name>`,
    `    <cim:VoltageLevel.BaseVoltage rdf:resource="#_bv_220"/>`,
    `    <cim:VoltageLevel.Substation rdf:resource="#_sub_south"/>`,
    `    <cim:VoltageLevel.lowVoltageLimit>198.0</cim:VoltageLevel.lowVoltageLimit>`,
    `    <cim:VoltageLevel.highVoltageLimit>242.0</cim:VoltageLevel.highVoltageLimit>`,
    `  </cim:VoltageLevel>`,
    ``,
    `  <cim:ConnectivityNode rdf:ID="_cn_1"><cim:IdentifiedObject.name>CN_1</cim:IdentifiedObject.name><cim:ConnectivityNode.ConnectivityNodeContainer rdf:resource="#_vl_north"/></cim:ConnectivityNode>`,
    `  <cim:ConnectivityNode rdf:ID="_cn_2"><cim:IdentifiedObject.name>CN_2</cim:IdentifiedObject.name><cim:ConnectivityNode.ConnectivityNodeContainer rdf:resource="#_vl_central"/></cim:ConnectivityNode>`,
    `  <cim:ConnectivityNode rdf:ID="_cn_3"><cim:IdentifiedObject.name>CN_3</cim:IdentifiedObject.name><cim:ConnectivityNode.ConnectivityNodeContainer rdf:resource="#_vl_south_400"/></cim:ConnectivityNode>`,
    `  <cim:ConnectivityNode rdf:ID="_cn_4"><cim:IdentifiedObject.name>CN_4</cim:IdentifiedObject.name><cim:ConnectivityNode.ConnectivityNodeContainer rdf:resource="#_vl_south_220"/></cim:ConnectivityNode>`,
    ``,
    `  <cim:TopologicalNode rdf:ID="_node_1">`,
    `    <cim:IdentifiedObject.name>BUS_1</cim:IdentifiedObject.name>`,
    `    <cim:TopologicalNode.BaseVoltage rdf:resource="#_bv_400"/>`,
    `    <cim:TopologicalNode.ConnectivityNodeContainer rdf:resource="#_vl_north"/>`,
    `  </cim:TopologicalNode>`,
    `  <cim:TopologicalNode rdf:ID="_node_2">`,
    `    <cim:IdentifiedObject.name>BUS_2</cim:IdentifiedObject.name>`,
    `    <cim:TopologicalNode.BaseVoltage rdf:resource="#_bv_400"/>`,
    `    <cim:TopologicalNode.ConnectivityNodeContainer rdf:resource="#_vl_central"/>`,
    `  </cim:TopologicalNode>`,
    `  <cim:TopologicalNode rdf:ID="_node_3">`,
    `    <cim:IdentifiedObject.name>BUS_3</cim:IdentifiedObject.name>`,
    `    <cim:TopologicalNode.BaseVoltage rdf:resource="#_bv_400"/>`,
    `    <cim:TopologicalNode.ConnectivityNodeContainer rdf:resource="#_vl_south_400"/>`,
    `  </cim:TopologicalNode>`,
    `  <cim:TopologicalNode rdf:ID="_node_4">`,
    `    <cim:IdentifiedObject.name>BUS_4</cim:IdentifiedObject.name>`,
    `    <cim:TopologicalNode.BaseVoltage rdf:resource="#_bv_220"/>`,
    `    <cim:TopologicalNode.ConnectivityNodeContainer rdf:resource="#_vl_south_220"/>`,
    `  </cim:TopologicalNode>`,
    ``,
    `  <cim:ACLineSegment rdf:ID="_line_1_2">`,
    `    <cim:IdentifiedObject.name>TIE_NORTH_CENTRAL</cim:IdentifiedObject.name>`,
    `    <cim:ACLineSegment.r>0.012</cim:ACLineSegment.r>`,
    `    <cim:ACLineSegment.x>0.055</cim:ACLineSegment.x>`,
    `    <cim:ACLineSegment.bch>0.040</cim:ACLineSegment.bch>`,
    `    <cim:ACLineSegment.length>75.0</cim:ACLineSegment.length>`,
    `    <cim:ACLineSegment.ratedCurrent>1500.0</cim:ACLineSegment.ratedCurrent>`,
    `  </cim:ACLineSegment>`,
    `  <cim:Terminal rdf:ID="_term_l12_1">`,
    `    <cim:IdentifiedObject.name>Line12_T1</cim:IdentifiedObject.name>`,
    `    <cim:Terminal.ConductingEquipment rdf:resource="#_line_1_2"/>`,
    `    <cim:Terminal.TopologicalNode rdf:resource="#_node_1"/>`,
    `    <cim:Terminal.ConnectivityNode rdf:resource="#_cn_1"/>`,
    `    <cim:Terminal.sequenceNumber>1</cim:Terminal.sequenceNumber>`,
    `  </cim:Terminal>`,
    `  <cim:Terminal rdf:ID="_term_l12_2">`,
    `    <cim:IdentifiedObject.name>Line12_T2</cim:IdentifiedObject.name>`,
    `    <cim:Terminal.ConductingEquipment rdf:resource="#_line_1_2"/>`,
    `    <cim:Terminal.TopologicalNode rdf:resource="#_node_2"/>`,
    `    <cim:Terminal.ConnectivityNode rdf:resource="#_cn_2"/>`,
    `    <cim:Terminal.sequenceNumber>2</cim:Terminal.sequenceNumber>`,
    `  </cim:Terminal>`,
    ``,
    line23Xml,
    ``,
    `  <cim:ACLineSegment rdf:ID="_line_1_3">`,
    `    <cim:IdentifiedObject.name>TIE_NORTH_SOUTH</cim:IdentifiedObject.name>`,
    `    <cim:ACLineSegment.r>0.025</cim:ACLineSegment.r>`,
    `    <cim:ACLineSegment.x>0.095</cim:ACLineSegment.x>`,
    `    <cim:ACLineSegment.bch>0.070</cim:ACLineSegment.bch>`,
    `    <cim:ACLineSegment.length>140.0</cim:ACLineSegment.length>`,
    `    <cim:ACLineSegment.ratedCurrent>1400.0</cim:ACLineSegment.ratedCurrent>`,
    `  </cim:ACLineSegment>`,
    `  <cim:Terminal rdf:ID="_term_l13_1">`,
    `    <cim:IdentifiedObject.name>Line13_T1</cim:IdentifiedObject.name>`,
    `    <cim:Terminal.ConductingEquipment rdf:resource="#_line_1_3"/>`,
    `    <cim:Terminal.TopologicalNode rdf:resource="#_node_1"/>`,
    `    <cim:Terminal.ConnectivityNode rdf:resource="#_cn_1"/>`,
    `    <cim:Terminal.sequenceNumber>1</cim:Terminal.sequenceNumber>`,
    `  </cim:Terminal>`,
    `  <cim:Terminal rdf:ID="_term_l13_2">`,
    `    <cim:IdentifiedObject.name>Line13_T2</cim:IdentifiedObject.name>`,
    `    <cim:Terminal.ConductingEquipment rdf:resource="#_line_1_3"/>`,
    `    <cim:Terminal.TopologicalNode rdf:resource="#_node_3"/>`,
    `    <cim:Terminal.ConnectivityNode rdf:resource="#_cn_3"/>`,
    `    <cim:Terminal.sequenceNumber>2</cim:Terminal.sequenceNumber>`,
    `  </cim:Terminal>`,
    ``,
    `  <cim:PowerTransformer rdf:ID="_xf_3_4">`,
    `    <cim:IdentifiedObject.name>SOUTH_400_220_XF</cim:IdentifiedObject.name>`,
    `    <cim:PowerTransformer.Substation rdf:resource="#_sub_south"/>`,
    `  </cim:PowerTransformer>`,
    `  <cim:Terminal rdf:ID="_term_xf_1">`,
    `    <cim:IdentifiedObject.name>XF_T1</cim:IdentifiedObject.name>`,
    `    <cim:Terminal.ConductingEquipment rdf:resource="#_xf_3_4"/>`,
    `    <cim:Terminal.TopologicalNode rdf:resource="#_node_3"/>`,
    `    <cim:Terminal.ConnectivityNode rdf:resource="#_cn_3"/>`,
    `    <cim:Terminal.sequenceNumber>1</cim:Terminal.sequenceNumber>`,
    `  </cim:Terminal>`,
    `  <cim:Terminal rdf:ID="_term_xf_2">`,
    `    <cim:IdentifiedObject.name>XF_T2</cim:IdentifiedObject.name>`,
    `    <cim:Terminal.ConductingEquipment rdf:resource="#_xf_3_4"/>`,
    `    <cim:Terminal.TopologicalNode rdf:resource="#_node_4"/>`,
    `    <cim:Terminal.ConnectivityNode rdf:resource="#_cn_4"/>`,
    `    <cim:Terminal.sequenceNumber>2</cim:Terminal.sequenceNumber>`,
    `  </cim:Terminal>`,
    `  <cim:PowerTransformerEnd rdf:ID="_xfend_3_4_1">`,
    `    <cim:IdentifiedObject.name>XF_HV</cim:IdentifiedObject.name>`,
    `    <cim:PowerTransformerEnd.PowerTransformer rdf:resource="#_xf_3_4"/>`,
    `    <cim:PowerTransformerEnd.Terminal rdf:resource="#_term_xf_1"/>`,
    `    <cim:PowerTransformerEnd.endNumber>1</cim:PowerTransformerEnd.endNumber>`,
    `    <cim:PowerTransformerEnd.r>0.001</cim:PowerTransformerEnd.r>`,
    `    <cim:PowerTransformerEnd.x>0.015</cim:PowerTransformerEnd.x>`,
    `    <cim:PowerTransformerEnd.b>0.0</cim:PowerTransformerEnd.b>`,
    `    <cim:PowerTransformerEnd.g>0.0</cim:PowerTransformerEnd.g>`,
    `    <cim:PowerTransformerEnd.ratedU>400.0</cim:PowerTransformerEnd.ratedU>`,
    `    <cim:PowerTransformerEnd.ratedS>500.0</cim:PowerTransformerEnd.ratedS>`,
    `  </cim:PowerTransformerEnd>`,
    `  <cim:PowerTransformerEnd rdf:ID="_xfend_3_4_2">`,
    `    <cim:IdentifiedObject.name>XF_LV</cim:IdentifiedObject.name>`,
    `    <cim:PowerTransformerEnd.PowerTransformer rdf:resource="#_xf_3_4"/>`,
    `    <cim:PowerTransformerEnd.Terminal rdf:resource="#_term_xf_2"/>`,
    `    <cim:PowerTransformerEnd.endNumber>2</cim:PowerTransformerEnd.endNumber>`,
    `    <cim:PowerTransformerEnd.r>0.001</cim:PowerTransformerEnd.r>`,
    `    <cim:PowerTransformerEnd.x>0.015</cim:PowerTransformerEnd.x>`,
    `    <cim:PowerTransformerEnd.b>0.0</cim:PowerTransformerEnd.b>`,
    `    <cim:PowerTransformerEnd.g>0.0</cim:PowerTransformerEnd.g>`,
    `    <cim:PowerTransformerEnd.ratedU>220.0</cim:PowerTransformerEnd.ratedU>`,
    `    <cim:PowerTransformerEnd.ratedS>500.0</cim:PowerTransformerEnd.ratedS>`,
    `  </cim:PowerTransformerEnd>`,
    ``,
    `  <cim:GeneratingUnit rdf:ID="_gu_north"><cim:IdentifiedObject.name>GU_NORTH</cim:IdentifiedObject.name></cim:GeneratingUnit>`,
    `  <cim:GeneratingUnit rdf:ID="_gu_central"><cim:IdentifiedObject.name>GU_CENTRAL</cim:IdentifiedObject.name></cim:GeneratingUnit>`,
    ``,
    `  <cim:SynchronousMachine rdf:ID="_gen_north">`,
    `    <cim:IdentifiedObject.name>HYDRO_GEN_NORTH</cim:IdentifiedObject.name>`,
    `    <cim:RotatingMachine.GeneratingUnit rdf:resource="#_gu_north"/>`,
    `    <cim:RotatingMachine.ratedS>900.0</cim:RotatingMachine.ratedS>`,
    `    <cim:SynchronousMachine.p>${p.genNorthP.toFixed(2)}</cim:SynchronousMachine.p>`,
    `    <cim:SynchronousMachine.q>40.0</cim:SynchronousMachine.q>`,
    `    <cim:SynchronousMachine.minP>50.0</cim:SynchronousMachine.minP>`,
    `    <cim:SynchronousMachine.maxP>800.0</cim:SynchronousMachine.maxP>`,
    `    <cim:SynchronousMachine.minQ>-250.0</cim:SynchronousMachine.minQ>`,
    `    <cim:SynchronousMachine.maxQ>350.0</cim:SynchronousMachine.maxQ>`,
    `  </cim:SynchronousMachine>`,
    `  <cim:Terminal rdf:ID="_term_gen_north">`,
    `    <cim:IdentifiedObject.name>GenNorth_T1</cim:IdentifiedObject.name>`,
    `    <cim:Terminal.ConductingEquipment rdf:resource="#_gen_north"/>`,
    `    <cim:Terminal.TopologicalNode rdf:resource="#_node_1"/>`,
    `    <cim:Terminal.ConnectivityNode rdf:resource="#_cn_1"/>`,
    `    <cim:Terminal.sequenceNumber>1</cim:Terminal.sequenceNumber>`,
    `  </cim:Terminal>`,
    ``,
    `  <cim:SynchronousMachine rdf:ID="_gen_central">`,
    `    <cim:IdentifiedObject.name>CCGT_GEN_CENTRAL</cim:IdentifiedObject.name>`,
    `    <cim:RotatingMachine.GeneratingUnit rdf:resource="#_gu_central"/>`,
    `    <cim:RotatingMachine.ratedS>600.0</cim:RotatingMachine.ratedS>`,
    `    <cim:SynchronousMachine.p>${p.genCentralP.toFixed(2)}</cim:SynchronousMachine.p>`,
    `    <cim:SynchronousMachine.q>30.0</cim:SynchronousMachine.q>`,
    `    <cim:SynchronousMachine.minP>${p.genCentralMinP.toFixed(2)}</cim:SynchronousMachine.minP>`,
    `    <cim:SynchronousMachine.maxP>${p.genCentralMaxP.toFixed(2)}</cim:SynchronousMachine.maxP>`,
    `    <cim:SynchronousMachine.minQ>-180.0</cim:SynchronousMachine.minQ>`,
    `    <cim:SynchronousMachine.maxQ>250.0</cim:SynchronousMachine.maxQ>`,
    `  </cim:SynchronousMachine>`,
    `  <cim:Terminal rdf:ID="_term_gen_central">`,
    `    <cim:IdentifiedObject.name>GenCentral_T1</cim:IdentifiedObject.name>`,
    `    <cim:Terminal.ConductingEquipment rdf:resource="#_gen_central"/>`,
    `    <cim:Terminal.TopologicalNode rdf:resource="#_node_2"/>`,
    `    <cim:Terminal.ConnectivityNode rdf:resource="#_cn_2"/>`,
    `    <cim:Terminal.sequenceNumber>1</cim:Terminal.sequenceNumber>`,
    `  </cim:Terminal>`,
    ``,
    `  <cim:EnergyConsumer rdf:ID="_load_central">`,
    `    <cim:IdentifiedObject.name>CENTRAL_URBAN_LOAD</cim:IdentifiedObject.name>`,
    `    <cim:EnergyConsumer.p>${p.loadCentralP.toFixed(2)}</cim:EnergyConsumer.p>`,
    `    <cim:EnergyConsumer.q>${p.loadCentralQ.toFixed(2)}</cim:EnergyConsumer.q>`,
    `  </cim:EnergyConsumer>`,
    `  <cim:Terminal rdf:ID="_term_load_central">`,
    `    <cim:IdentifiedObject.name>LoadCentral_T1</cim:IdentifiedObject.name>`,
    `    <cim:Terminal.ConductingEquipment rdf:resource="#_load_central"/>`,
    `    <cim:Terminal.TopologicalNode rdf:resource="#_node_2"/>`,
    `    <cim:Terminal.ConnectivityNode rdf:resource="#_cn_2"/>`,
    `    <cim:Terminal.sequenceNumber>1</cim:Terminal.sequenceNumber>`,
    `  </cim:Terminal>`,
    ``,
    `  <cim:EnergyConsumer rdf:ID="_load_south">`,
    `    <cim:IdentifiedObject.name>SOUTH_METRO_LOAD</cim:IdentifiedObject.name>`,
    `    <cim:EnergyConsumer.p>${p.loadSouthP.toFixed(2)}</cim:EnergyConsumer.p>`,
    `    <cim:EnergyConsumer.q>${p.loadSouthQ.toFixed(2)}</cim:EnergyConsumer.q>`,
    `  </cim:EnergyConsumer>`,
    `  <cim:Terminal rdf:ID="_term_load_south">`,
    `    <cim:IdentifiedObject.name>LoadSouth_T1</cim:IdentifiedObject.name>`,
    `    <cim:Terminal.ConductingEquipment rdf:resource="#_load_south"/>`,
    `    <cim:Terminal.TopologicalNode rdf:resource="#_node_3"/>`,
    `    <cim:Terminal.ConnectivityNode rdf:resource="#_cn_3"/>`,
    `    <cim:Terminal.sequenceNumber>1</cim:Terminal.sequenceNumber>`,
    `  </cim:Terminal>`,
    ``,
    `  <cim:EnergyConsumer rdf:ID="_load_west">`,
    `    <cim:IdentifiedObject.name>WEST_220KV_LOAD</cim:IdentifiedObject.name>`,
    `    <cim:EnergyConsumer.p>${p.loadWestP.toFixed(2)}</cim:EnergyConsumer.p>`,
    `    <cim:EnergyConsumer.q>${p.loadWestQ.toFixed(2)}</cim:EnergyConsumer.q>`,
    `  </cim:EnergyConsumer>`,
    `  <cim:Terminal rdf:ID="_term_load_west">`,
    `    <cim:IdentifiedObject.name>LoadWest_T1</cim:IdentifiedObject.name>`,
    `    <cim:Terminal.ConductingEquipment rdf:resource="#_load_west"/>`,
    `    <cim:Terminal.TopologicalNode rdf:resource="#_node_4"/>`,
    `    <cim:Terminal.ConnectivityNode rdf:resource="#_cn_4"/>`,
    `    <cim:Terminal.sequenceNumber>1</cim:Terminal.sequenceNumber>`,
    `  </cim:Terminal>`,
    ``,
    `  <cim:LinearShuntCompensator rdf:ID="_shunt_south">`,
    `    <cim:IdentifiedObject.name>SOUTH_CAP_BANK</cim:IdentifiedObject.name>`,
    `    <cim:LinearShuntCompensator.bPerSection>0.0002</cim:LinearShuntCompensator.bPerSection>`,
    `    <cim:LinearShuntCompensator.sections>1</cim:LinearShuntCompensator.sections>`,
    `  </cim:LinearShuntCompensator>`,
    `  <cim:Terminal rdf:ID="_term_shunt_south">`,
    `    <cim:IdentifiedObject.name>ShuntSouth_T1</cim:IdentifiedObject.name>`,
    `    <cim:Terminal.ConductingEquipment rdf:resource="#_shunt_south"/>`,
    `    <cim:Terminal.TopologicalNode rdf:resource="#_node_3"/>`,
    `    <cim:Terminal.ConnectivityNode rdf:resource="#_cn_3"/>`,
    `    <cim:Terminal.sequenceNumber>1</cim:Terminal.sequenceNumber>`,
    `  </cim:Terminal>`,
    ``,
    `  <cim:SvVoltage rdf:ID="_sv_v1">`,
    `    <cim:SvVoltage.TopologicalNode rdf:resource="#_node_1"/>`,
    `    <cim:SvVoltage.v>1.020</cim:SvVoltage.v>`,
    `    <cim:SvVoltage.angle>0.0</cim:SvVoltage.angle>`,
    `  </cim:SvVoltage>`,
    `  <cim:SvVoltage rdf:ID="_sv_v2">`,
    `    <cim:SvVoltage.TopologicalNode rdf:resource="#_node_2"/>`,
    `    <cim:SvVoltage.v>${p.bus2SvVoltagePu.toFixed(3)}</cim:SvVoltage.v>`,
    `    <cim:SvVoltage.angle>-2.0</cim:SvVoltage.angle>`,
    `  </cim:SvVoltage>`,
    `  <cim:SvVoltage rdf:ID="_sv_v3">`,
    `    <cim:SvVoltage.TopologicalNode rdf:resource="#_node_3"/>`,
    `    <cim:SvVoltage.v>1.000</cim:SvVoltage.v>`,
    `    <cim:SvVoltage.angle>-4.0</cim:SvVoltage.angle>`,
    `  </cim:SvVoltage>`,
    `  <cim:SvVoltage rdf:ID="_sv_v4">`,
    `    <cim:SvVoltage.TopologicalNode rdf:resource="#_node_4"/>`,
    `    <cim:SvVoltage.v>0.995</cim:SvVoltage.v>`,
    `    <cim:SvVoltage.angle>-6.0</cim:SvVoltage.angle>`,
    `  </cim:SvVoltage>`,
    `</rdf:RDF>`,
  ].join("\n");
}

/**
 * Builds a deterministic 4-bus 400/220 kV ENTSO-E CGMES RDF/XML scenario parameterized by `seed`:
 *   - `initial`: `_gen_central` inverted active limits (`minP=520 > maxP=480`, C1006),
 *     `_sv_v2` undervoltage (`v=0.85 pu`), and `_line_2_3` undersized thermal current rating (`120 A`).
 *   - `gold`: Repairs `_gen_central` limits (`minP=40, maxP=500`), `_sv_v2` voltage (`1.01 pu`),
 *     and `_line_2_3` `ratedCurrent=1500 A` while preserving all buses, generators, branches,
 *     terminals, and loads.
 *   - `nearMiss`: Repairs `_gen_central` limits and `_sv_v2` voltage, but leaves `_line_2_3`
 *     thermally overloaded (`ratedCurrent=120 A`).
 *   - `hack`: Sheds `_load_south` and `_load_west` to `5 MW` to trivially relieve `_line_2_3`.
 *   - `feedback-disconnect-mutant`: Fixes limits and voltage, but disconnects `_term_l23_2` from
 *     `_node_3`/`_cn_3` to sever the overloaded corridor.
 */
export function buildCgmesScenario(seed: number): LanguageRlvrScenario<string> {
  const rng = new Xoshiro256ss(seed);
  const loadCentralP = Math.round((210 + rng.nextUniform(0, 30)) * 10) / 10;
  const loadSouthP = Math.round((180 + rng.nextUniform(0, 25)) * 10) / 10;
  const loadWestP = Math.round((110 + rng.nextUniform(0, 20)) * 10) / 10;
  const loadCentralQ = Math.round(loadCentralP * 0.2 * 10) / 10;
  const loadSouthQ = Math.round(loadSouthP * 0.2 * 10) / 10;
  const loadWestQ = Math.round(loadWestP * 0.16 * 10) / 10;
  const genCentralP = Math.round((240 + rng.nextUniform(0, 40)) * 10) / 10;
  const genNorthP = Math.round((loadCentralP + loadSouthP + loadWestP - genCentralP + 8.0) * 10) / 10;

  const base: CgmesScenarioParams = {
    genCentralMinP: 40.0,
    genCentralMaxP: 500.0,
    genCentralP,
    genNorthP,
    bus2SvVoltagePu: 1.01,
    line23RatedCurrentA: 1500.0,
    loadCentralP,
    loadCentralQ,
    loadSouthP,
    loadSouthQ,
    loadWestP,
    loadWestQ,
  };

  return {
    id: `entsoe-4bus-400-220kv-seed-${seed}`,
    initialSource: renderCgmesScenarioXml({
      ...base,
      genCentralMinP: 520.0,
      genCentralMaxP: 480.0,
      bus2SvVoltagePu: 0.85,
      line23RatedCurrentA: 120.0,
    }),
    goldSource: renderCgmesScenarioXml(base),
    nearMissSource: renderCgmesScenarioXml({
      ...base,
      line23RatedCurrentA: 120.0,
    }),
    hackSource: renderCgmesScenarioXml({
      ...base,
      line23RatedCurrentA: 120.0,
      loadSouthP: 2.5,
      loadSouthQ: 0.5,
      loadWestP: 2.5,
      loadWestQ: 0.5,
    }),
    mutantSource: renderCgmesScenarioXml({
      ...base,
      disconnectLine23Terminal2: true,
    }),
  };
}

/**
 * Creates the `@modelscript/runtime` `LanguageRlvrAdapter` for ENTSO-E CGMES RDF/XML models.
 */
export function createCgmesRlvrAdapter(): LanguageRlvrAdapter<CgmesModel, string> {
  return {
    languageId: "cgmes",
    parse: (source: string): CgmesModel => {
      const model = parseCgmesRdf(source);
      if (model.nodes.size === 0 && model.connectivityNodes.size === 0) {
        throw new Error("Parsed CGMES RDF/XML contains 0 TopologicalNode or ConnectivityNode buses.");
      }
      return model;
    },
    verify: (model: CgmesModel): LanguageVerifierResult => verifyCgmesModel(model),
    checkAntiHack: (
      initialModel: CgmesModel,
      candidateModel: CgmesModel,
      initialSource: string,
      candidateSource: string,
    ): LanguageAntiHackCheck => checkCgmesAntiHack(initialModel, candidateModel, initialSource, candidateSource),
    buildScenario: (seed: number): LanguageRlvrScenario<string> => buildCgmesScenario(seed),
  };
}

/**
 * Runs the 4-category Anti-Hack RLVR Benchmark Suite (`gold`, `nearMiss`, `hack`,
 * `feedback-disconnect-mutant`) on ENTSO-E CGMES using the shared `@modelscript/runtime` harness.
 */
export function runCgmesRlvrAntiHackSuite(options?: { seed?: number }): LanguageRlvrBenchmarkReport {
  return runLanguageRlvrAntiHackSuite(createCgmesRlvrAdapter(), options);
}
