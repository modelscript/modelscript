// SPDX-License-Identifier: AGPL-3.0-or-later

import type { TextDocument } from "vscode-languageserver-textdocument";
import type { LspContext } from "../../lsp-context.js";
import type {
  PcbAvailableNetInfo,
  SimParameterInfo,
  SimulateRequestParams,
  SimulateResponse,
  VariableMeta,
} from "./types.js";

interface SpiceComponentLike {
  name: string;
  kind: string;
  value?: number | undefined;
  sourceSpec?: { dc?: number | undefined } | undefined;
}

interface SpiceCircuitLike {
  components: SpiceComponentLike[];
}

interface SpiceTranResultLike {
  time: number[];
  nodeVoltages: Map<string, number[]>;
  branchCurrents: Map<string, number[]>;
}

const SPICE_KIND_UNITS: Record<string, string> = {
  R: "Ohm",
  C: "F",
  L: "H",
  V: "V",
  I: "A",
};

function applySpiceParameterOverrides(circuit: SpiceCircuitLike, overrides: Record<string, number> | undefined): void {
  if (!overrides || Object.keys(overrides).length === 0) return;
  for (const comp of circuit.components) {
    const overrideVal = overrides[comp.name];
    if (typeof overrideVal === "number" && Number.isFinite(overrideVal)) {
      comp.value = overrideVal;
      if (comp.sourceSpec && comp.sourceSpec.dc !== undefined) {
        comp.sourceSpec.dc = overrideVal;
      }
    }
  }
}

function buildSpiceComponentParams(
  circuit: SpiceCircuitLike,
  descriptionNoun: "component" | "parameter",
  excludeNameRe?: RegExp,
): SimParameterInfo[] {
  return circuit.components
    .filter((c) => {
      if (typeof c.value !== "number" || !Number.isFinite(c.value)) return false;
      if (excludeNameRe && excludeNameRe.test(c.name)) return false;
      return true;
    })
    .map((c) => {
      const unit = SPICE_KIND_UNITS[c.kind];
      const val = c.value!;
      return {
        name: c.name,
        type: "real" as const,
        defaultValue: val,
        step: Math.abs(val) > 0 ? Math.abs(val) * 0.1 : 0.1,
        ...(unit ? { unit } : {}),
        description: `${c.kind} ${descriptionNoun} ${c.name}`,
      };
    });
}

function collectSpiceTransientSignals(
  tran: SpiceTranResultLike,
  variableMetadata: Record<string, VariableMeta>,
  options?: {
    probeNodeSet?: Set<string> | null;
    probeBranchSet?: Set<string> | null;
    skipTrMidWhenUnprobed?: boolean;
  },
): { tArr: number[]; yArr: number[][]; states: string[] } {
  const states: string[] = [];
  const seriesList: number[][] = [];
  const metaByLower = new Map<string, VariableMeta>();
  for (const [k, v] of Object.entries(variableMetadata)) {
    metaByLower.set(k.toLowerCase(), v);
  }

  const probeNodeSet = options?.probeNodeSet ?? null;
  const probeBranchSet = options?.probeBranchSet ?? null;

  for (const [nodeName, values] of tran.nodeVoltages.entries()) {
    const lowerNode = nodeName.toLowerCase();
    if (probeNodeSet && !probeNodeSet.has(lowerNode)) continue;
    if (options?.skipTrMidWhenUnprobed && !probeNodeSet && lowerNode.endsWith("_tr_mid")) continue;
    const label = `V(${nodeName})`;
    states.push(label);
    seriesList.push(values);
    if (!variableMetadata[label]) {
      variableMetadata[label] = metaByLower.get(label.toLowerCase()) ?? {
        unit: "V",
        description: `Node '${nodeName}' voltage`,
      };
    }
  }

  for (const [branchName, values] of tran.branchCurrents.entries()) {
    const lowerBranch = branchName.toLowerCase();
    if (probeBranchSet && !probeBranchSet.has(lowerBranch)) continue;
    const label = `I(${branchName})`;
    states.push(label);
    seriesList.push(values);
    if (!variableMetadata[label]) {
      variableMetadata[label] = metaByLower.get(label.toLowerCase()) ?? {
        unit: "A",
        description: `Branch '${branchName}' current`,
      };
    }
  }

  const tArr = tran.time;
  const yArr: number[][] = new Array(tArr.length);
  for (let ti = 0; ti < tArr.length; ti++) {
    const row = new Array<number>(states.length);
    for (let si = 0; si < states.length; si++) {
      row[si] = seriesList[si]?.[ti] ?? 0;
    }
    yArr[ti] = row;
  }

  return { tArr, yArr, states };
}

/**
 * Attempts SPICE netlist simulation (direct `.sp`/`.cir`/`.spice`/`.net` or companion SPICE for SysML v2).
 */
export async function tryRunSpiceSimulation(
  context: LspContext,
  params: SimulateRequestParams,
  doc: TextDocument | undefined,
): Promise<SimulateResponse | null> {
  const isSpiceTarget = /\.(sp|cir|spice|net)($|\?|#)/i.test(params.uri) || doc?.languageId === "spice";
  let companionSpiceDoc: { uri: string; text: string } | null = null;
  if (!isSpiceTarget && (/\.(sysml|kerml|sysml2)($|\?|#)/i.test(params.uri) || doc?.languageId === "sysml2")) {
    const openDocs = context.documents?.all?.() ?? [];
    const hasCompanionMo = openDocs.some((d) => /\.mo($|\?|#)/i.test(d.uri));
    if (!hasCompanionMo) {
      const spDoc = openDocs.find((d) => /\.(sp|cir|spice|net)($|\?|#)/i.test(d.uri) || d.languageId === "spice");
      if (spDoc) {
        companionSpiceDoc = { uri: spDoc.uri, text: spDoc.getText() };
      }
    }
  }

  if (!isSpiceTarget && !companionSpiceDoc) return null;

  const text = companionSpiceDoc
    ? companionSpiceDoc.text
    : (doc?.getText() ?? context.state.sharedContext?.fs?.read?.(params.uri) ?? "");
  if (!text) {
    return { t: [], y: [], states: [], error: `Could not read SPICE source for ${params.uri}` };
  }

  const t0 = Date.now();
  const { parseSpice, solveTran } = await import("@modelscript/spice");
  const circuit = parseSpice(text);
  applySpiceParameterOverrides(circuit, params.parameterOverrides);

  const hasTranDir = circuit.directives.some((d) => d.kind === ".TRAN");
  const startTime = params.startTime ?? 0;
  const stopTime = params.stopTime ?? (hasTranDir ? undefined : 1e-3);
  const tstep = params.interval ?? (stopTime !== undefined ? Math.max((stopTime - startTime) / 100, 1e-6) : undefined);
  const tran = solveTran(circuit, {
    tstart: startTime,
    ...(stopTime !== undefined ? { tstop: stopTime } : {}),
    ...(tstep !== undefined ? { tstep } : {}),
  });

  const variableMetadata: Record<string, VariableMeta> = {};
  const { tArr, yArr, states } = collectSpiceTransientSignals(tran, variableMetadata);
  const spiceParams = buildSpiceComponentParams(circuit, "component");
  const executionTimeMs = Date.now() - t0;
  const effectiveStop = tArr.length > 0 ? tArr[tArr.length - 1]! : (stopTime ?? 1e-3);
  const effectiveStep = tArr.length > 1 ? tArr[1]! - tArr[0]! : (tstep ?? 1e-5);

  return {
    t: tArr,
    y: yArr,
    states,
    parameters: spiceParams,
    variableMetadata,
    experiment: { startTime, stopTime: effectiveStop, interval: effectiveStep, tolerance: 1e-4 },
    telemetry: { executionTimeMs, stepCount: tArr.length },
  };
}

function findCompanionDoc(
  openDocs: readonly TextDocument[],
  activeUri: string,
  targetExtRe: RegExp,
): TextDocument | undefined {
  const candidates = openDocs.filter((d) => targetExtRe.test(d.uri));
  if (candidates.length === 0) return undefined;
  const stripQuery = (u: string) => u.replace(/[?#].*$/, "");
  const cleanActive = stripQuery(activeUri);
  const activeSlash = cleanActive.lastIndexOf("/");
  const activeDir = activeSlash >= 0 ? cleanActive.slice(0, activeSlash) : "";
  const activeFile = activeSlash >= 0 ? cleanActive.slice(activeSlash + 1) : cleanActive;
  const activeStem = activeFile.replace(/\.[^.]+$/, "");

  let sameDirMatch: TextDocument | undefined;
  for (const d of candidates) {
    const clean = stripQuery(d.uri);
    const slash = clean.lastIndexOf("/");
    const dir = slash >= 0 ? clean.slice(0, slash) : "";
    const file = slash >= 0 ? clean.slice(slash + 1) : clean;
    const stem = file.replace(/\.[^.]+$/, "");
    if (dir === activeDir && stem === activeStem) return d;
    if (!sameDirMatch && dir === activeDir) sameDirMatch = d;
  }
  return sameDirMatch ?? candidates[0];
}

/**
 * Attempts KiCad PCB or schematic simulation (AC PDN sweep or transient SI/PI).
 */
export async function tryRunKicadSimulation(
  context: LspContext,
  params: SimulateRequestParams,
  doc: TextDocument | undefined,
): Promise<SimulateResponse | null> {
  const isKicadTarget = /\.(kicad_pcb|kicad_sch)($|\?|#)/i.test(params.uri) || doc?.languageId === "kicad";
  if (!isKicadTarget) return null;

  const text = doc?.getText() ?? context.state.sharedContext?.fs?.read?.(params.uri) ?? "";
  if (!text) {
    return { t: [], y: [], states: [], error: `Could not read KiCad source for ${params.uri}` };
  }
  const t0 = Date.now();
  const [
    {
      parseKiCadBoard,
      parseKiCadSchematic,
      exportKiCadSchematicToSpice,
      buildKiCadBoardSiPiSpice,
      buildKiCadBoardAcSweep,
      listKiCadSimulatableNets,
    },
    { parseSpice, solveTran },
  ] = await Promise.all([import("@modelscript/kicad"), import("@modelscript/spice")]);

  const trimmed = text.trimStart();
  const isSchematic = /\.kicad_sch($|\?|#)/i.test(params.uri) || trimmed.startsWith("(kicad_sch");
  const openDocs = context.documents?.all?.() ?? [];

  let spiceNetlist = "";
  let defaultStopTime = 1e-3;
  let defaultTstep = 5e-6;
  let probeNodeSet: Set<string> | null = null;
  let probeBranchSet: Set<string> | null = null;
  let pcbAvailableNets: PcbAvailableNetInfo[] | undefined;
  const variableMetadata: Record<string, VariableMeta> = {};

  if (isSchematic) {
    const sch = parseKiCadSchematic(text);
    const companionPcbDoc = findCompanionDoc(openDocs, params.uri, /\.kicad_pcb($|\?|#)/i);
    const pairedBoard = companionPcbDoc ? parseKiCadBoard(companionPcbDoc.getText()) : undefined;
    const stopT = params.stopTime ?? 1e-3;
    const stepT = params.interval ?? Math.max(stopT / 200, 1e-9);
    spiceNetlist = exportKiCadSchematicToSpice(sch, "KiCad Schematic", {
      board: pairedBoard,
      transient: true,
      stepSources: true,
      stopTime: stopT,
      tstep: stepT,
    });
    defaultStopTime = stopT;
    defaultTstep = stepT;
  } else {
    const board = parseKiCadBoard(text);
    pcbAvailableNets = listKiCadSimulatableNets(board).map((n) => ({
      net: n.net,
      role: n.role,
      totalLengthMm: n.totalLengthMm,
      nominalZ0Ohm: n.nominalZ0Ohm,
    }));

    // Frequency-domain AC / PDN impedance sweep mode
    if (params.pcbAnalysisMode === "ac") {
      const ac = buildKiCadBoardAcSweep(board, {
        targetNets: params.targetNets,
      });
      const acStates = Object.keys(ac.series);
      const acY: number[][] = new Array(ac.frequenciesHz.length);
      for (let fi = 0; fi < ac.frequenciesHz.length; fi++) {
        const row = new Array<number>(acStates.length);
        for (let si = 0; si < acStates.length; si++) {
          row[si] = ac.series[acStates[si]!]?.[fi] ?? 0;
        }
        acY[fi] = row;
      }
      const executionTimeMs = Date.now() - t0;
      return {
        t: ac.frequenciesHz,
        y: acY,
        states: acStates,
        parameters: [],
        variableMetadata: ac.variableMetadata,
        pcbAvailableNets,
        experiment: {
          startTime: ac.frequenciesHz[0] ?? 1e6,
          stopTime: ac.frequenciesHz[ac.frequenciesHz.length - 1] ?? 1e9,
          interval: 1e6,
          tolerance: 1e-4,
        },
        telemetry: { executionTimeMs, stepCount: ac.frequenciesHz.length },
      };
    }

    const companionSchDoc = findCompanionDoc(openDocs, params.uri, /\.kicad_sch($|\?|#)/i);
    let usedCoupledSchematic = false;

    if (companionSchDoc && (!params.targetNets || params.targetNets.length === 0)) {
      const sch = parseKiCadSchematic(companionSchDoc.getText());
      if (sch.symbols.length > 0) {
        const stopT = params.stopTime ?? 1e-3;
        const stepT = params.interval ?? Math.max(stopT / 200, 1e-9);
        const candidate = exportKiCadSchematicToSpice(sch, "KiCad Coupled Post-Layout", {
          board,
          transient: true,
          stepSources: true,
          stopTime: stopT,
          tstep: stepT,
        });
        const candidateCircuit = parseSpice(candidate);
        if (candidateCircuit.components.length > 0) {
          spiceNetlist = candidate;
          defaultStopTime = stopT;
          defaultTstep = stepT;
          usedCoupledSchematic = true;
        }
      }
    }

    if (!usedCoupledSchematic) {
      const siPi = buildKiCadBoardSiPiSpice(board, {
        targetNets: params.targetNets,
        stopTime: params.stopTime,
        tstep: params.interval,
      });
      spiceNetlist = siPi.spiceNetlist;
      defaultStopTime = siPi.stopTime;
      defaultTstep = siPi.tstep;
      probeNodeSet = new Set(siPi.probeNodes.map((n) => n.toLowerCase()));
      probeBranchSet = new Set(siPi.probeBranches.map((b) => b.toLowerCase()));
      Object.assign(variableMetadata, siPi.variableMetadata);
    }
  }

  const circuit = parseSpice(spiceNetlist);
  applySpiceParameterOverrides(circuit, params.parameterOverrides);

  const startTime = params.startTime ?? 0;
  const stopTime = params.stopTime ?? defaultStopTime;
  const tstep = params.interval ?? defaultTstep;
  const tran = solveTran(circuit, {
    tstart: startTime,
    tstop: stopTime,
    tstep,
  });

  const { tArr, yArr, states } = collectSpiceTransientSignals(tran, variableMetadata, {
    probeNodeSet,
    probeBranchSet,
    skipTrMidWhenUnprobed: true,
  });
  // Hide internal multi-section pi-ladder duplicates from parameter sliders
  const kicadParams = buildSpiceComponentParams(circuit, "parameter", /^(C_pi[AB]_|R_tr_|L_tr_)/i);

  const executionTimeMs = Date.now() - t0;
  const effectiveStop = tArr.length > 0 ? tArr[tArr.length - 1]! : stopTime;
  const effectiveStep = tArr.length > 1 ? tArr[1]! - tArr[0]! : tstep;
  return {
    t: tArr,
    y: yArr,
    states,
    parameters: kicadParams,
    variableMetadata,
    ...(pcbAvailableNets ? { pcbAvailableNets } : {}),
    experiment: { startTime, stopTime: effectiveStop, interval: effectiveStep, tolerance: 1e-4 },
    telemetry: { executionTimeMs, stepCount: tArr.length },
  };
}

/**
 * Attempts Atopile (`.ato`) circuit simulation via SPICE lowering.
 */
export async function tryRunAtopileSimulation(
  context: LspContext,
  params: SimulateRequestParams,
  doc: TextDocument | undefined,
): Promise<SimulateResponse | null> {
  const isAtopileTarget = /\.ato($|\?|#)/i.test(params.uri) || doc?.languageId === "atopile";
  if (!isAtopileTarget) return null;

  const text = doc?.getText() ?? context.state.sharedContext?.fs?.read?.(params.uri) ?? "";
  if (!text) {
    return { t: [], y: [], states: [], error: `Could not read atopile source for ${params.uri}` };
  }
  const t0 = Date.now();
  const [{ buildAtopileSimSpice }, { parseSpice, solveTran }] = await Promise.all([
    import("@modelscript/atopile"),
    import("@modelscript/spice"),
  ]);

  const openDocs = context.documents?.all?.() ?? [];
  const projectFiles: Record<string, string> = {};
  for (const d of openDocs) {
    if (/\.ato($|\?|#)/i.test(d.uri) && d.uri !== params.uri) {
      projectFiles[d.uri] = d.getText();
    }
  }

  const simSpec = buildAtopileSimSpice(text, {
    projectFiles,
    activeFileName: params.uri,
    stopTime: params.stopTime,
    tstep: params.interval,
  });

  const circuit = parseSpice(simSpec.spiceNetlist);
  applySpiceParameterOverrides(circuit, params.parameterOverrides);

  const startTime = params.startTime ?? 0;
  const stopTime = params.stopTime ?? simSpec.stopTime;
  const tstep = params.interval ?? simSpec.tstep;
  const tran = solveTran(circuit, {
    tstart: startTime,
    tstop: stopTime,
    tstep,
  });

  const probeNodeSet = simSpec.probeNodes.length > 0 ? new Set(simSpec.probeNodes.map((n) => n.toLowerCase())) : null;
  const probeBranchSet =
    simSpec.probeBranches.length > 0 ? new Set(simSpec.probeBranches.map((b) => b.toLowerCase())) : null;
  const variableMetadata: Record<string, VariableMeta> = {
    ...simSpec.variableMetadata,
  };

  const { tArr, yArr, states } = collectSpiceTransientSignals(tran, variableMetadata, {
    probeNodeSet,
    probeBranchSet,
  });
  const atopileParams = buildSpiceComponentParams(circuit, "parameter", /^(C_pi[AB]_|R_tr_|L_tr_|R_gmin_)/i);

  const executionTimeMs = Date.now() - t0;
  const effectiveStop = tArr.length > 0 ? tArr[tArr.length - 1]! : stopTime;
  const effectiveStep = tArr.length > 1 ? tArr[1]! - tArr[0]! : tstep;
  return {
    t: tArr,
    y: yArr,
    states,
    parameters: atopileParams,
    variableMetadata,
    experiment: { startTime, stopTime: effectiveStop, interval: effectiveStep, tolerance: 1e-4 },
    telemetry: { executionTimeMs, stepCount: tArr.length },
  };
}
