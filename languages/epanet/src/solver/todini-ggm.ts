// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/epanet — Todini Global Gradient Method (GGM) Hydraulic Solver.
 *
 * Implements the standard Todini & Pilati (1988) Global Gradient Algorithm
 * for steady-state pressure and flow convergence in municipal water networks.
 */

import type { TableArena } from "@modelscript/dsl";
import { getDefaultWasmExports } from "@modelscript/runtime";
import { arenaToEpanetNetwork, getTableArenaForNetwork } from "../parser/epanet-schema.js";
import type { EpanetNetwork } from "../types.js";
import { createSparseLdltPlan, factorizeAndSolveSparseLdlt, type SparseLdltPlan } from "./sparse-ldlt.js";
import { WasmSparseLdltSession } from "./wasm-ldlt-bridge.js";

export interface EpanetPddOptions {
  enabled: boolean;
  pMin?: number | undefined; // Minimum pressure for zero flow, default 0 m
  pReq?: number | undefined; // Required service pressure, default 20 m
  exponent?: number | undefined; // Pressure exponent alpha, default 0.5
}

export interface EpanetTrialTraceEntry {
  trial: number;
  relFlowChange: number;
  maxFlowChange: number;
  maxFlowLinkId: string;
  maxHeadError: number;
  maxHeadLinkId: string;
}

export interface EpanetHydraulicResult {
  converged: boolean;
  iterations: number;
  maxFlowChange: number;
  nodeHeads: Map<string, number>; // Total head H [m]
  nodePressures: Map<string, number>; // Pressure head P = H - Elev [m]
  linkFlows: Map<string, number>; // Flow rate Q [L/s or SI unit]
  linkVelocities: Map<string, number>; // Velocity v [m/s]
  linkHeadLosses: Map<string, number>; // Head loss delta H [m]
  nodeActualDemands?: Map<string, number> | undefined; // Actual delivered demand under PDD [L/s]
  trialTrace?: EpanetTrialTraceEntry[] | undefined;
}

export interface EpanetSolverOptions {
  maxIterations?: number | undefined;
  tolerance?: number | undefined;
  /** Whether to execute Cholesky linear solves via native WebAssembly kernel. Default: false. */
  useWasm?: boolean | undefined;
  demandOverrides?: Map<string, number> | undefined;
  tankLevels?: Map<string, number> | undefined;
  reservoirHeadOverrides?: Map<string, number> | undefined;
  linkStatusOverrides?: Map<string, "OPEN" | "CLOSED"> | undefined;
  pumpSpeedOverrides?: Map<string, number> | undefined;
  valveSettingOverrides?: Map<string, number> | undefined;
  initialHeads?: Map<string, number> | undefined;
  initialFlows?: Map<string, number> | undefined;
  pdd?: EpanetPddOptions | undefined;
}

interface WasmCholeskyExports {
  memory?: WebAssembly.Memory | undefined;
  ukf_cholesky?: ((n: number, mPtr: number, lPtr: number) => number) | undefined;
  atomicChunkAlloc?: ((bytes: number) => number) | undefined;
  atomicChunkFree?: ((ptr: number) => void) | undefined;
}

interface HydraulicLink {
  id: string;
  kind: "PIPE" | "PUMP" | "VALVE";
  node1: string;
  node2: string;
  length: number;
  diameterM: number;
  roughness: number;
  minorLoss: number;
  // Precomputed Hazen-Williams coefficient r_p in (m / (L/s)^1.852)
  rHw: number;
  // Precomputed Chezy-Manning coefficient r_cm in (m / (L/s)^2)
  rCm: number;
  // Minor loss coefficient r_m in (m / (L/s)^2)
  rMinor: number;
  isCv: boolean;
  // Pump curve parameters: h_gain(Q) = h0 - rPump * Q^nu (head loss = -h_gain) or >=4-pt piecewise-linear
  pumpH0: number;
  pumpR: number;
  pumpNu: number;
  pumpPowerKw: number;
  pumpCurvePts?: Array<{ x: number; y: number }> | undefined;
  // Valve parameters
  valveType: string;
  valveSetting: number;
  valveCurveId?: string | undefined;
  valveState: "OPEN" | "ACTIVE" | "CLOSED";
}

const FT_TO_M = 0.3048;
const IN_TO_M = 0.0254;
const PSI_TO_M = 0.70306957964;
const HP_TO_KW = 0.745699872;
const CFS_TO_LPS = 28.316846592;
const GPM_TO_LPS = 0.0630901964;
const MGD_TO_LPS = (1e6 * 3.785411784) / 86400.0;
const IMGD_TO_LPS = (1e6 * 4.54609) / 86400.0;
const AFD_TO_LPS = (43560.0 * CFS_TO_LPS) / 86400.0;

interface EpanetUnitFactors {
  isUsCustomary: boolean;
  flowToLps: number;
  lengthToM: number;
  pressureToM: number;
  powerToKw: number;
  diameterToM: (d: number) => number;
  dwRoughnessToM: (eps: number) => number;
}

function getUnitFactors(units: string | undefined, specificGravity: number): EpanetUnitFactors {
  const u = (units ?? "LPS").toUpperCase();
  const sg = specificGravity > 0 ? specificGravity : 1.0;

  let flowToLps = 1.0;
  let isUsCustomary = false;

  switch (u) {
    case "LPS":
      flowToLps = 1.0;
      break;
    case "LPM":
      flowToLps = 1.0 / 60.0;
      break;
    case "MLD":
      flowToLps = 1000.0 / 86.4;
      break;
    case "CMH":
      flowToLps = 1000.0 / 3600.0;
      break;
    case "CMD":
      flowToLps = 1000.0 / 86400.0;
      break;
    case "CFS":
      flowToLps = CFS_TO_LPS;
      isUsCustomary = true;
      break;
    case "GPM":
      flowToLps = GPM_TO_LPS;
      isUsCustomary = true;
      break;
    case "MGD":
      flowToLps = MGD_TO_LPS;
      isUsCustomary = true;
      break;
    case "IMGD":
      flowToLps = IMGD_TO_LPS;
      isUsCustomary = true;
      break;
    case "AFD":
      flowToLps = AFD_TO_LPS;
      isUsCustomary = true;
      break;
    default:
      flowToLps = 1.0;
      break;
  }

  if (isUsCustomary) {
    return {
      isUsCustomary: true,
      flowToLps,
      lengthToM: FT_TO_M,
      pressureToM: PSI_TO_M / sg,
      powerToKw: HP_TO_KW,
      diameterToM: (d: number) => Math.max(0.001, d * IN_TO_M),
      // In EPANET US Customary Darcy-Weisbach, roughness is in millifeet (10^-3 ft)
      dwRoughnessToM: (eps: number) => Math.max(1e-7, eps * 0.001 * FT_TO_M),
    };
  }

  return {
    isUsCustomary: false,
    flowToLps,
    lengthToM: 1.0,
    pressureToM: 1.0 / sg,
    powerToKw: 1.0,
    diameterToM: (d: number) => (d > 5.0 ? d / 1000.0 : Math.max(0.01, d)),
    // In EPANET SI Darcy-Weisbach, roughness is in mm (when > 0.05) or m
    dwRoughnessToM: (eps: number) => (eps > 0.05 ? eps / 1000.0 : eps),
  };
}

interface CachedArenaSolverState {
  topologyGeneration: number;
  sparsePlan: SparseLdltPlan | null;
  wasmSession: WasmSparseLdltSession | null;
  useWasm: boolean;
}

const arenaSolverCache = new WeakMap<TableArena, CachedArenaSolverState>();

/**
 * Solves steady-state hydraulics directly from a columnar `TableArena`,
 * caching the Minimum-Degree Sparse LDL^T symbolic plan and WASM session
 * across `topologyGeneration`-preserving incremental `patchEdit()` calls.
 */
export function solveHydraulicsFromArena(arena: TableArena, options?: EpanetSolverOptions): EpanetHydraulicResult {
  const net = arenaToEpanetNetwork(arena);
  const useWasm = options?.useWasm ?? false;
  const cached = arenaSolverCache.get(arena);

  if (
    cached &&
    cached.topologyGeneration === arena.topologyGeneration &&
    cached.useWasm === useWasm &&
    cached.sparsePlan
  ) {
    return solveHydraulicsWithCachedPlan(net, options, cached.sparsePlan, cached.wasmSession);
  }

  let capturedPlan: SparseLdltPlan | null = null;
  let capturedWasm: WasmSparseLdltSession | null = null;
  const res = solveHydraulics(net, options, undefined, (plan, wasmSess) => {
    capturedPlan = plan;
    capturedWasm = wasmSess;
  });

  if (capturedPlan) {
    arenaSolverCache.set(arena, {
      topologyGeneration: arena.topologyGeneration,
      sparsePlan: capturedPlan,
      wasmSession: capturedWasm,
      useWasm,
    });
  }
  return res;
}

function solveHydraulicsWithCachedPlan(
  net: EpanetNetwork,
  options: EpanetSolverOptions | undefined,
  cachedPlan: SparseLdltPlan,
  cachedWasm: WasmSparseLdltSession | null,
): EpanetHydraulicResult {
  return solveHydraulics(net, options, undefined, undefined, cachedPlan, cachedWasm);
}

export function solveHydraulics(
  net: EpanetNetwork,
  options?: EpanetSolverOptions | number,
  tolParam?: number,
  onPlanCreated?: (plan: SparseLdltPlan | null, wasmSess: WasmSparseLdltSession | null) => void,
  precomputedPlan?: SparseLdltPlan | null,
  precomputedWasm?: WasmSparseLdltSession | null,
): EpanetHydraulicResult {
  let maxIterations = net.options?.trials ?? 50;
  let tolerance = net.options?.accuracy ?? 1e-4;
  let useWasm = false;

  if (typeof options === "number") {
    maxIterations = options;
    if (typeof tolParam === "number") tolerance = tolParam;
  } else if (options && typeof options === "object") {
    if (options.maxIterations !== undefined) maxIterations = options.maxIterations;
    if (options.tolerance !== undefined) tolerance = options.tolerance;
    if (options.useWasm !== undefined) useWasm = options.useWasm;
  }
  const wasmExports: WasmCholeskyExports | null = useWasm
    ? (getDefaultWasmExports() as WasmCholeskyExports | null)
    : null;

  const linkStatusOverrides = typeof options === "object" ? options?.linkStatusOverrides : undefined;
  const pumpSpeedOverrides = typeof options === "object" ? options?.pumpSpeedOverrides : undefined;
  const valveSettingOverrides = typeof options === "object" ? options?.valveSettingOverrides : undefined;
  const demandOverrides = typeof options === "object" ? options?.demandOverrides : undefined;
  const tankLevels = typeof options === "object" ? options?.tankLevels : undefined;
  const reservoirHeadOverrides = typeof options === "object" ? options?.reservoirHeadOverrides : undefined;
  const initialHeads = typeof options === "object" ? options?.initialHeads : undefined;
  const initialFlows = typeof options === "object" ? options?.initialFlows : undefined;
  const uConv = getUnitFactors(net.options?.units, net.options?.specificGravity ?? 1.0);
  const pddOpts = typeof options === "object" ? options?.pdd : undefined;
  const isPdd = pddOpts?.enabled ?? net.options?.demandModel === "PDD";
  const pddMinP =
    pddOpts?.pMin ?? (net.options?.pddMinPressure !== undefined ? net.options.pddMinPressure * uConv.pressureToM : 0.0);
  const pddReqP =
    pddOpts?.pReq ??
    (net.options?.pddReqPressure !== undefined ? net.options.pddReqPressure * uConv.pressureToM : 20.0);
  const pddExp = pddOpts?.exponent ?? net.options?.pddPressureExponent ?? 0.5;

  const getPipeStatus = (p: { id: string; status: string }) =>
    linkStatusOverrides?.get(p.id.toLowerCase()) ?? linkStatusOverrides?.get(p.id) ?? p.status;
  const getPumpStatus = (p: { id: string; status: string }) =>
    linkStatusOverrides?.get(p.id.toLowerCase()) ?? linkStatusOverrides?.get(p.id) ?? p.status;
  const getValveStatus = (v: { id: string; status?: "OPEN" | "CLOSED" | undefined }) =>
    linkStatusOverrides?.get(v.id.toLowerCase()) ?? linkStatusOverrides?.get(v.id) ?? v.status ?? "OPEN";

  const junctions = net.junctions;
  const reservoirs = net.reservoirs;
  const openPipes = net.pipes.filter((p) => getPipeStatus(p) !== "CLOSED");
  const openPumps = (net.pumps ?? []).filter((p) => getPumpStatus(p) !== "CLOSED");
  const openValves = (net.valves ?? []).filter((v) => getValveStatus(v) !== "CLOSED");

  const numJunctions = junctions.length;
  if (numJunctions === 0) {
    return {
      converged: true,
      iterations: 0,
      maxFlowChange: 0,
      nodeHeads: new Map(),
      nodePressures: new Map(),
      linkFlows: new Map(),
      linkVelocities: new Map(),
      linkHeadLosses: new Map(),
    };
  }

  const headlossFormula = net.options?.headloss ?? "H-W";
  const viscosity = (net.options?.viscosity ?? 1.0) * 1.004e-6; // m^2/s
  const G_ACCEL = 9.80665;
  const nExp = 1.852;

  const curveMap = new Map<string, { x: number; y: number }[]>();
  for (const c of net.curves ?? []) {
    curveMap.set(c.id.toLowerCase(), c.points);
  }

  const links: HydraulicLink[] = [];

  for (const pipe of openPipes) {
    const L = Math.max(1.0, pipe.length * uConv.lengthToM);
    const D = uConv.diameterToM(pipe.diameter);
    const C = Math.max(10.0, pipe.roughness);
    const rSI = (10.67 * L) / (Math.pow(C, 1.852) * Math.pow(D, 4.87));
    const rHw = rSI / Math.pow(1000.0, nExp);
    const manningN = Math.max(1e-4, pipe.roughness);
    const rCm = (10.29 * manningN * manningN * L) / (Math.pow(D, 16.0 / 3.0) * 1e6);
    const kMin = Math.max(0.0, pipe.minorLoss ?? 0.0);
    const rMinor = kMin > 0 ? (8.0 * kMin) / (Math.PI * Math.PI * G_ACCEL * Math.pow(D, 4.0) * 1e6) : 0.0;

    links.push({
      id: pipe.id,
      kind: "PIPE",
      node1: pipe.node1,
      node2: pipe.node2,
      length: L,
      diameterM: D,
      roughness: pipe.roughness,
      minorLoss: kMin,
      rHw,
      rCm,
      rMinor,
      isCv: getPipeStatus(pipe) === "CV",
      pumpH0: 0,
      pumpR: 0,
      pumpNu: 2.0,
      pumpPowerKw: 0,
      valveType: "",
      valveSetting: 0,
      valveState: "OPEN",
    });
  }

  for (const pump of openPumps) {
    const customSpeed =
      pumpSpeedOverrides?.get(pump.id.toLowerCase()) ?? pumpSpeedOverrides?.get(pump.id) ?? pump.speed;
    const speed = Math.max(0.1, customSpeed ?? 1.0);
    let h0 = 50.0;
    let rPump = 0.005;
    let nu = 2.0;
    let pumpCurvePts: Array<{ x: number; y: number }> | undefined;

    if (pump.headCurveId) {
      const pts = curveMap.get(pump.headCurveId.toLowerCase());
      if (pts && pts.length >= 4) {
        pumpCurvePts = pts
          .map((pt) => ({ x: pt.x * uConv.flowToLps, y: pt.y * uConv.lengthToM }))
          .sort((a, b) => a.x - b.x);
      } else if (pts && pts.length === 1) {
        const qDes = Math.max(1e-6, pts[0]!.x * uConv.flowToLps);
        const hDes = Math.max(1e-6, pts[0]!.y * uConv.lengthToM);
        h0 = (4.0 / 3.0) * hDes;
        rPump = hDes / (3.0 * qDes * qDes);
      } else if (pts && pts.length >= 2) {
        const siPts = pts.map((pt) => ({
          x: pt.x * uConv.flowToLps,
          y: pt.y * uConv.lengthToM,
        }));
        const p0 = siPts[0]!;
        const pLast = siPts[siPts.length - 1]!;
        if (
          siPts.length === 3 &&
          p0.x === 0 &&
          siPts[1]!.x > 0 &&
          pLast.x > siPts[1]!.x &&
          p0.y > siPts[1]!.y &&
          siPts[1]!.y > pLast.y
        ) {
          h0 = Math.max(1e-6, p0.y);
          const q1 = siPts[1]!.x;
          const h1 = siPts[1]!.y;
          const q2 = pLast.x;
          const h2 = pLast.y;
          const nuFit = Math.log((h0 - h1) / (h0 - h2)) / Math.log(q1 / q2);
          if (Number.isFinite(nuFit) && nuFit > 0.1 && nuFit < 10.0) {
            nu = nuFit;
            rPump = Math.max(1e-9, (h0 - h1) / Math.pow(q1, nu));
          } else {
            rPump = Math.max(1e-9, (h0 - pLast.y) / Math.pow(pLast.x, 2.0));
          }
        } else if (p0.x === 0 && pLast.x > 0) {
          h0 = Math.max(1e-6, p0.y);
          rPump = Math.max(1e-9, (h0 - pLast.y) / Math.pow(pLast.x, 2.0));
        } else if (siPts.length === 2 && pLast.x > p0.x && p0.y > pLast.y) {
          rPump = Math.max(1e-9, (p0.y - pLast.y) / (pLast.x * pLast.x - p0.x * p0.x));
          h0 = Math.max(1e-6, p0.y + rPump * p0.x * p0.x);
        } else {
          const qMid = Math.max(1e-6, p0.x);
          const hMid = Math.max(1e-6, p0.y);
          h0 = (4.0 / 3.0) * hMid;
          rPump = hMid / (3.0 * qMid * qMid);
        }
      }
    }

    h0 = h0 * speed * speed;
    rPump = rPump * Math.pow(speed, 2.0 - nu);

    links.push({
      id: pump.id,
      kind: "PUMP",
      node1: pump.node1,
      node2: pump.node2,
      length: 1.0,
      diameterM: 0.2,
      roughness: 100.0,
      minorLoss: 0.0,
      rHw: 0.0,
      rCm: 0.0,
      rMinor: 0.0,
      isCv: true, // Pumps prevent reverse flow
      pumpH0: h0,
      pumpR: rPump,
      pumpNu: nu,
      pumpPowerKw: (pump.power ?? 0.0) * uConv.powerToKw,
      pumpCurvePts,
      valveType: "",
      valveSetting: 0,
      valveState: "OPEN",
    });
  }

  for (const valve of openValves) {
    const D = uConv.diameterToM(valve.diameter);
    const kMin = Math.max(0.0, valve.minorLoss ?? 0.0);
    const rMinor = kMin > 0 ? (8.0 * kMin) / (Math.PI * Math.PI * G_ACCEL * Math.pow(D, 4.0) * 1e6) : 0.0;
    const vType = valve.type.toUpperCase();
    const rawSetting =
      valveSettingOverrides?.get(valve.id.toLowerCase()) ?? valveSettingOverrides?.get(valve.id) ?? valve.setting;
    let vSetting = rawSetting;
    if (vType === "PRV" || vType === "PSV" || vType === "PBV") {
      vSetting = rawSetting * uConv.pressureToM;
    } else if (vType === "FCV") {
      vSetting = rawSetting * uConv.flowToLps;
    }

    links.push({
      id: valve.id,
      kind: "VALVE",
      node1: valve.node1,
      node2: valve.node2,
      length: Math.max(1.0, 2.0 * D),
      diameterM: D,
      roughness: 130.0,
      minorLoss: kMin,
      rHw: 1e-6,
      rCm: 1e-6,
      rMinor,
      isCv: false,
      pumpH0: 0,
      pumpR: 0,
      pumpNu: 2.0,
      pumpPowerKw: 0,
      valveType: vType,
      valveSetting: vSetting,
      valveCurveId: valve.headlossCurveId,
      valveState: "OPEN",
    });
  }

  const numLinks = links.length;

  // Node Index Mapping
  const juncIndex = new Map<string, number>();
  junctions.forEach((j, idx) => juncIndex.set(j.id.toLowerCase(), idx));

  const juncElevM = new Float64Array(numJunctions);
  const juncElevMap = new Map<string, number>();
  junctions.forEach((j, idx) => {
    const elevM = j.elevation * uConv.lengthToM;
    juncElevM[idx] = elevM;
    juncElevMap.set(j.id.toLowerCase(), elevM);
  });

  const resMap = new Map<string, number>();
  reservoirs.forEach((r) => {
    const customHead = reservoirHeadOverrides?.get(r.id.toLowerCase()) ?? reservoirHeadOverrides?.get(r.id);
    const headVal = customHead !== undefined ? customHead : r.totalHead;
    resMap.set(r.id.toLowerCase(), headVal * uConv.lengthToM);
  });
  net.tanks.forEach((t) => {
    const customLvl = tankLevels?.get(t.id.toLowerCase()) ?? tankLevels?.get(t.id) ?? t.initLevel;
    resMap.set(t.id.toLowerCase(), (t.elevation + customLvl) * uConv.lengthToM);
  });

  // Determine nominal head for initialization
  let refHead = 100.0;
  if (reservoirs.length > 0) {
    refHead = reservoirs[0]!.totalHead * uConv.lengthToM;
  } else if (net.tanks.length > 0) {
    const t0 = net.tanks[0]!;
    const customLvl0 = tankLevels?.get(t0.id.toLowerCase()) ?? tankLevels?.get(t0.id) ?? t0.initLevel;
    refHead = (t0.elevation + customLvl0) * uConv.lengthToM;
  }

  // Unknown heads vector H (dimension numJunctions)
  const H = new Float64Array(numJunctions);
  for (let i = 0; i < numJunctions; i++) {
    const jId = junctions[i]!.id;
    H[i] = initialHeads?.get(jId) ?? refHead;
  }

  // Unknown link flows vector Q (dimension numLinks)
  const Q = new Float64Array(numLinks);
  for (let p = 0; p < numLinks; p++) {
    const lnk = links[p]!;
    const warmQ = initialFlows?.get(lnk.id);
    if (warmQ !== undefined) {
      Q[p] = warmQ;
    } else if (lnk.kind === "VALVE" && lnk.valveType === "FCV" && lnk.valveSetting > 0) {
      Q[p] = lnk.valveSetting;
    } else {
      Q[p] = 10.0; // initial seed flow 10 L/s
    }
  }

  // Multi-category [DEMANDS] aggregation (overrides junction base demand if present)
  const multiDemandMap = new Map<string, number>();
  for (const d of net.demands ?? []) {
    const k = d.nodeId.toLowerCase();
    multiDemandMap.set(k, (multiDemandMap.get(k) ?? 0.0) + d.baseDemand);
  }

  // Demands vector q_demand (L/s)
  const qDemand = new Float64Array(numJunctions);
  for (let j = 0; j < numJunctions; j++) {
    const junc = junctions[j]!;
    const jKey = junc.id.toLowerCase();
    const baseDem = multiDemandMap.has(jKey) ? multiDemandMap.get(jKey)! : junc.demand;
    const customDem = demandOverrides?.get(jKey) ?? demandOverrides?.get(junc.id) ?? baseDem;
    qDemand[j] = customDem * uConv.flowToLps;
  }

  // EPANET 2.3 FAVAD pipe leakage map (pipeId -> { c1, c2 })
  const pipeLeakageMap = new Map<string, { c1: number; c2: number }>();
  for (const lk of net.leakage ?? []) {
    if (lk.c1 > 0) pipeLeakageMap.set(lk.pipeId.toLowerCase(), { c1: lk.c1, c2: lk.c2 });
  }

  // Junction [EMITTERS]: Q_e = C_e * max(0, P)^gamma
  const emitterExp = net.options?.emitterExponent ?? 0.5;
  const emitterCoeffLpsPerMPow = new Float64Array(numJunctions);
  const emitterScale = uConv.flowToLps / Math.pow(uConv.pressureToM, emitterExp);
  for (const em of net.emitters ?? []) {
    const jIdx = juncIndex.get(em.nodeId.toLowerCase());
    if (jIdx !== undefined && em.flowCoeff > 0) {
      emitterCoeffLpsPerMPow[jIdx] = em.flowCoeff * emitterScale;
    }
  }

  let converged = false;
  let iter = 0;
  let maxDeltaQ = 0.0;
  const trialTrace: EpanetTrialTraceEntry[] = [];

  // Use sparse LDL^T for large networks (> 32 junctions), with optional WASM Sparse LDL^T kernel
  const backingArena = getTableArenaForNetwork(net);
  const hasDynamicLinkOverrides = Boolean(linkStatusOverrides && linkStatusOverrides.size > 0);
  let sparsePlan: SparseLdltPlan | null =
    precomputedPlan && precomputedPlan.edgeToAValIdx.length === numLinks ? precomputedPlan : null;
  let wasmSparseSession: WasmSparseLdltSession | null = sparsePlan ? (precomputedWasm ?? null) : null;
  if (!sparsePlan && backingArena && !hasDynamicLinkOverrides) {
    const cached = arenaSolverCache.get(backingArena);
    if (
      cached &&
      cached.topologyGeneration === backingArena.topologyGeneration &&
      cached.useWasm === useWasm &&
      cached.sparsePlan &&
      cached.sparsePlan.edgeToAValIdx.length === numLinks
    ) {
      sparsePlan = cached.sparsePlan;
      wasmSparseSession = cached.wasmSession;
    }
  }
  const useSparse = numJunctions > 32;
  if (useSparse && !sparsePlan) {
    const edges: Array<[number, number]> = [];
    for (let p = 0; p < numLinks; p++) {
      const lnk = links[p]!;
      const j1 = juncIndex.get(lnk.node1.toLowerCase());
      const j2 = juncIndex.get(lnk.node2.toLowerCase());
      if (j1 !== undefined && j2 !== undefined) {
        edges.push([j1, j2]);
      } else {
        edges.push([-1, -1]);
      }
    }
    sparsePlan = createSparseLdltPlan(numJunctions, edges);
    if (useWasm) {
      wasmSparseSession = WasmSparseLdltSession.create(sparsePlan);
    }
    if (backingArena && !hasDynamicLinkOverrides) {
      arenaSolverCache.set(backingArena, {
        topologyGeneration: backingArena.topologyGeneration,
        sparsePlan,
        wasmSession: wasmSparseSession,
        useWasm,
      });
    }
  }
  if (onPlanCreated) {
    onPlanCreated(sparsePlan, wasmSparseSession);
  }

  // Pre-allocated flat buffers for zero-GC Newton iterations
  const A11_inv = new Float64Array(numLinks);
  const pipeHeadLoss = new Float64Array(numLinks);
  const RHS = new Float64Array(numJunctions);
  const H_new = new Float64Array(numJunctions);
  const M_flat = useSparse ? new Float64Array(0) : new Float64Array(numJunctions * numJunctions);
  const LScratch = useSparse ? new Float64Array(0) : new Float64Array(numJunctions * numJunctions);
  const yScratch = useSparse ? new Float64Array(0) : new Float64Array(numJunctions);
  const nodeActualDemandArr = new Float64Array(numJunctions);

  const customSpeedForPump = (pumpId: string) =>
    pumpSpeedOverrides?.get(pumpId.toLowerCase()) ??
    pumpSpeedOverrides?.get(pumpId) ??
    net.pumps.find((pu) => pu.id.toLowerCase() === pumpId.toLowerCase())?.speed ??
    1.0;

  const checkFreq = Math.max(1, net.options?.checkFreq ?? 2);
  const maxCheck = Math.max(checkFreq, net.options?.maxCheck ?? 10);
  const dampLimit = net.options?.dampLimit ?? 0.0;
  const allowUnbalancedContinue = net.options?.unbalanced === "CONTINUE";
  const effectiveMaxIter = allowUnbalancedContinue ? maxIterations + 25 : maxIterations;

  const computeLinkHydraulics = (
    lnk: HydraulicLink,
    qVal: number,
    h1Curr: number,
    h2Curr: number,
    allowStatusSwitch = true,
  ): { hLoss: number; gTerm: number } => {
    const qAbs = Math.max(1e-4, Math.abs(qVal));
    const qSign = qVal >= 0 ? 1.0 : -1.0;

    if (lnk.kind === "PUMP") {
      if (lnk.pumpCurvePts && lnk.pumpCurvePts.length >= 4) {
        const pts = lnk.pumpCurvePts;
        const spd = Math.max(0.1, customSpeedForPump(lnk.id));
        const qRef = qAbs / spd;
        let hRef = pts[0]!.y;
        let slope = 0;
        if (qRef <= pts[0]!.x) {
          const dx = Math.max(1e-6, pts[1]!.x - pts[0]!.x);
          slope = (pts[1]!.y - pts[0]!.y) / dx;
          hRef = pts[0]!.y + slope * (qRef - pts[0]!.x);
        } else if (qRef >= pts[pts.length - 1]!.x) {
          const a = pts[pts.length - 2]!;
          const b = pts[pts.length - 1]!;
          const dx = Math.max(1e-6, b.x - a.x);
          slope = Math.min(-1e-3, (b.y - a.y) / dx);
          hRef = b.y + slope * (qRef - b.x);
        } else {
          for (let ci = 0; ci < pts.length - 1; ci++) {
            const a = pts[ci]!;
            const b = pts[ci + 1]!;
            if (qRef >= a.x && qRef <= b.x) {
              const dx = Math.max(1e-6, b.x - a.x);
              slope = (b.y - a.y) / dx;
              hRef = a.y + slope * (qRef - a.x);
              break;
            }
          }
        }
        const hGain = spd * spd * Math.max(1e-3, hRef);
        const gTerm = Math.max(1e-4, spd * Math.abs(slope));
        return { hLoss: -hGain, gTerm };
      }
      if (lnk.pumpPowerKw > 0 && !lnk.pumpH0) {
        // Constant power pump: h_gain = (1000 * P_kW) / (rho * g * Q_m3s) = (1000 * P_kW) / (9.80665 * Q_Lps)
        const qSafe = Math.max(0.5, qAbs);
        const hGain = (1000.0 * lnk.pumpPowerKw) / (G_ACCEL * qSafe);
        const gTerm = (1000.0 * lnk.pumpPowerKw) / (G_ACCEL * qSafe * qSafe);
        return { hLoss: -hGain, gTerm: Math.max(1e-4, gTerm) };
      }
      // Pump curve: h_gain = h0 - r * |Q|^nu => head loss H1 - H2 = -h0 + r * |Q|^nu
      const hLoss = -lnk.pumpH0 + qSign * lnk.pumpR * Math.pow(qAbs, lnk.pumpNu);
      const gTerm = lnk.pumpNu * lnk.pumpR * Math.pow(qAbs, lnk.pumpNu - 1.0);
      return { hLoss, gTerm: Math.max(1e-4, gTerm) };
    }

    if (lnk.kind === "VALVE") {
      const D = lnk.diameterM;
      if (lnk.valveType === "TCV") {
        const kTot = Math.max(0.1, lnk.valveSetting + lnk.minorLoss);
        const rTcv = (8.0 * kTot) / (Math.PI * Math.PI * G_ACCEL * Math.pow(D, 4.0) * 1e6);
        const hLoss = qSign * rTcv * qAbs * qAbs;
        const gTerm = 2.0 * rTcv * qAbs;
        return { hLoss, gTerm: Math.max(1e-5, gTerm) };
      }
      if (lnk.valveType === "PBV") {
        // Pressure breaker valve: fixed head drop = setting (m)
        const rOpen = Math.max(1e-5, lnk.rMinor + 1e-4);
        const hLoss = lnk.valveSetting + qSign * rOpen * qAbs;
        return { hLoss, gTerm: rOpen };
      }
      if (lnk.valveType === "FCV") {
        // Flow control valve: limits flow to valveSetting (L/s)
        const qSet = Math.max(0.001, lnk.valveSetting);
        if (qVal > qSet) {
          const rHigh = 1e4;
          const hLoss = h1Curr - h2Curr + rHigh * (qVal - qSet);
          return { hLoss, gTerm: rHigh };
        }
        const rOpen = Math.max(1e-5, lnk.rMinor + 1e-4);
        return { hLoss: qSign * rOpen * qAbs * qAbs, gTerm: Math.max(1e-5, 2.0 * rOpen * qAbs) };
      }
      if (lnk.valveType === "GPV") {
        // General Purpose Valve: piecewise-linear headloss vs flow curve
        const pts = lnk.valveCurveId ? curveMap.get(lnk.valveCurveId.toLowerCase()) : undefined;
        if (pts && pts.length >= 2) {
          const qUser = qAbs / uConv.flowToLps;
          let slope = 1e-4;
          let hUser = 0;
          if (qUser <= pts[0]!.x) {
            const dx = Math.max(1e-6, pts[1]!.x - pts[0]!.x);
            slope = (pts[1]!.y - pts[0]!.y) / dx;
            hUser = pts[0]!.y + slope * (qUser - pts[0]!.x);
          } else if (qUser >= pts[pts.length - 1]!.x) {
            const pA = pts[pts.length - 2]!;
            const pB = pts[pts.length - 1]!;
            const dx = Math.max(1e-6, pB.x - pA.x);
            slope = (pB.y - pA.y) / dx;
            hUser = pB.y + slope * (qUser - pB.x);
          } else {
            for (let ci = 0; ci < pts.length - 1; ci++) {
              const pA = pts[ci]!;
              const pB = pts[ci + 1]!;
              if (qUser >= pA.x && qUser <= pB.x) {
                const dx = Math.max(1e-6, pB.x - pA.x);
                slope = (pB.y - pA.y) / dx;
                hUser = pA.y + slope * (qUser - pA.x);
                break;
              }
            }
          }
          const hLossM = qSign * Math.max(0.0, hUser * uConv.lengthToM);
          const gTerm = Math.max(1e-5, (Math.abs(slope) * uConv.lengthToM) / uConv.flowToLps);
          return { hLoss: hLossM, gTerm };
        }
      }
      if (lnk.valveType === "PSV") {
        // Pressure Sustaining Valve (3-state: OPEN / ACTIVE / CLOSED)
        const elev1 = juncElevMap.get(lnk.node1.toLowerCase()) ?? 0.0;
        const hSet = elev1 + lnk.valveSetting;
        if (lnk.valveState === "CLOSED" || (allowStatusSwitch && (h1Curr < h2Curr - 1e-4 || qVal < -1e-4))) {
          if (allowStatusSwitch) lnk.valveState = "CLOSED";
          const rClosed = 1e6;
          return { hLoss: qSign * rClosed * qAbs, gTerm: rClosed };
        }
        if (lnk.valveState === "ACTIVE" || (allowStatusSwitch && h2Curr < hSet && h1Curr < hSet + 50.0)) {
          if (allowStatusSwitch) lnk.valveState = "ACTIVE";
          const deficit = Math.max(0.0, hSet - h2Curr);
          const rOpen = Math.max(1e-4, lnk.rMinor + 1e-3);
          const hLoss = deficit + rOpen * (qVal - 10.0) * 0.01;
          return { hLoss, gTerm: Math.max(0.05, deficit / Math.max(1.0, qAbs)) };
        }
        if (allowStatusSwitch) lnk.valveState = "OPEN";
      }
      if (lnk.valveType === "PRV") {
        // Pressure Reducing Valve (3-state: OPEN / ACTIVE / CLOSED)
        const elev2 = juncElevMap.get(lnk.node2.toLowerCase()) ?? 0.0;
        const hSet = elev2 + lnk.valveSetting;
        if (lnk.valveState === "CLOSED" || (allowStatusSwitch && (h1Curr < h2Curr - 1e-4 || qVal < -1e-4))) {
          if (allowStatusSwitch) lnk.valveState = "CLOSED";
          const rClosed = 1e6;
          return { hLoss: qSign * rClosed * qAbs, gTerm: rClosed };
        }
        if (lnk.valveState === "ACTIVE" || (allowStatusSwitch && h1Curr > hSet)) {
          if (allowStatusSwitch) lnk.valveState = "ACTIVE";
          const targetDrop = Math.max(0.0, h1Curr - hSet);
          const rOpen = Math.max(1e-4, lnk.rMinor + 1e-3);
          const hLoss = targetDrop + rOpen * (qVal - 10.0) * 0.01;
          return { hLoss, gTerm: Math.max(0.05, targetDrop / Math.max(1.0, qAbs)) };
        }
        if (allowStatusSwitch) lnk.valveState = "OPEN";
      }
      const rVal = Math.max(1e-5, lnk.rMinor + 1e-5);
      return { hLoss: qSign * rVal * qAbs * qAbs, gTerm: Math.max(1e-5, 2.0 * rVal * qAbs) };
    }

    // PIPE: Check valve reverse-flow blocking
    if (lnk.isCv && (qVal < -1e-4 || h1Curr < h2Curr - 1e-4)) {
      const rClosed = 1e6;
      return { hLoss: qSign * rClosed * qAbs, gTerm: rClosed };
    }

    // PIPE: Hazen-Williams, Darcy-Weisbach, or Chezy-Manning + Minor Loss
    let hFric = 0.0;
    let gFric = 0.0;

    if (headlossFormula === "D-W") {
      const D = lnk.diameterM;
      const area = (Math.PI * D * D) / 4.0;
      const v = qAbs / 1000.0 / Math.max(1e-6, area);
      const Re = (v * D) / Math.max(1e-9, viscosity);
      const epsM = uConv.dwRoughnessToM(lnk.roughness);
      let fDarcy: number;
      if (Re < 2000.0) {
        fDarcy = 64.0 / Math.max(10.0, Re);
      } else {
        // Swamee-Jain seed + 3 Newton-Raphson iterations of exact Colebrook-White
        const relRough = epsM / (3.7 * D);
        const term = relRough + 5.74 / Math.pow(Re, 0.9);
        const logTerm = Math.log10(Math.max(1e-12, term));
        fDarcy = 0.25 / (logTerm * logTerm);
        let x = 1.0 / Math.sqrt(Math.max(1e-6, fDarcy)); // x = 1/sqrt(f)
        const cRe = 2.51 / Re;
        const ln10 = Math.LN10;
        for (let cw = 0; cw < 3; cw++) {
          const arg = Math.max(1e-12, relRough + cRe * x);
          const gVal = x + 2.0 * Math.log10(arg);
          const dg = 1.0 + (2.0 * cRe) / (ln10 * arg);
          x -= gVal / dg;
        }
        fDarcy = 1.0 / Math.max(1e-6, x * x);
      }
      const rDw = (8.0 * fDarcy * lnk.length) / (Math.PI * Math.PI * G_ACCEL * Math.pow(D, 5.0) * 1e6);
      hFric = qSign * rDw * qAbs * qAbs;
      gFric = 2.0 * rDw * qAbs;
    } else if (headlossFormula === "C-M") {
      hFric = qSign * lnk.rCm * qAbs * qAbs;
      gFric = 2.0 * lnk.rCm * qAbs;
    } else {
      hFric = qSign * lnk.rHw * Math.pow(qAbs, nExp);
      gFric = nExp * lnk.rHw * Math.pow(qAbs, nExp - 1.0);
    }

    const hMin = qSign * lnk.rMinor * qAbs * qAbs;
    const gMin = 2.0 * lnk.rMinor * qAbs;

    return {
      hLoss: hFric + hMin,
      gTerm: Math.max(1e-7, gFric + gMin),
    };
  };

  // Fast-path: execute entire GGM Newton loop in WASM linear memory when no JS-only features are active
  const canRunFullWasmLoop =
    useWasm &&
    sparsePlan !== null &&
    !isPdd &&
    pipeLeakageMap.size === 0 &&
    (net.emitters?.length ?? 0) === 0 &&
    !links.some((l) => l.pumpCurvePts || l.valveType === "GPV" || l.valveType === "PRV" || l.valveType === "PSV");

  if (canRunFullWasmLoop && sparsePlan) {
    const linkJ1 = new Int32Array(numLinks);
    const linkJ2 = new Int32Array(numLinks);
    const linkH1Fixed = new Float64Array(numLinks);
    const linkH2Fixed = new Float64Array(numLinks);
    const linkKind = new Int32Array(numLinks);
    const linkLength = new Float64Array(numLinks);
    const linkDiam = new Float64Array(numLinks);
    const linkEpsM = new Float64Array(numLinks);
    const linkRHw = new Float64Array(numLinks);
    const linkRCm = new Float64Array(numLinks);
    const linkRMinor = new Float64Array(numLinks);
    const linkIsCv = new Int32Array(numLinks);
    const linkPumpH0 = new Float64Array(numLinks);
    const linkPumpR = new Float64Array(numLinks);
    const linkPumpNu = new Float64Array(numLinks);
    const linkPumpKw = new Float64Array(numLinks);
    const linkValveType = new Int32Array(numLinks);
    const linkValveSet = new Float64Array(numLinks);

    for (let p = 0; p < numLinks; p++) {
      const lnk = links[p]!;
      const n1 = lnk.node1.toLowerCase();
      const n2 = lnk.node2.toLowerCase();
      const j1 = juncIndex.get(n1);
      const j2 = juncIndex.get(n2);
      linkJ1[p] = j1 !== undefined ? j1 : -1;
      linkJ2[p] = j2 !== undefined ? j2 : -1;
      linkH1Fixed[p] = resMap.get(n1) ?? refHead;
      linkH2Fixed[p] = resMap.get(n2) ?? refHead;
      linkKind[p] = lnk.kind === "PUMP" ? 1 : lnk.kind === "VALVE" ? 2 : 0;
      linkLength[p] = lnk.length;
      linkDiam[p] = lnk.diameterM;
      linkEpsM[p] = uConv.dwRoughnessToM(lnk.roughness);
      linkRHw[p] = lnk.rHw;
      linkRCm[p] = lnk.rCm;
      linkRMinor[p] = lnk.rMinor;
      linkIsCv[p] = lnk.isCv ? 1 : 0;
      linkPumpH0[p] = lnk.pumpH0;
      linkPumpR[p] = lnk.pumpR;
      linkPumpNu[p] = lnk.pumpNu;
      linkPumpKw[p] = lnk.pumpPowerKw;
      linkValveType[p] = lnk.valveType === "TCV" ? 0 : lnk.valveType === "PBV" ? 1 : lnk.valveType === "FCV" ? 2 : 0;
      linkValveSet[p] = lnk.valveSetting;
    }

    const fullRes = WasmSparseLdltSession.runFullGgmLoop(sparsePlan, {
      numLinks,
      maxIter: effectiveMaxIter,
      tolerance,
      headlossMode: headlossFormula === "D-W" ? 1 : headlossFormula === "C-M" ? 2 : 0,
      viscosity,
      refHead,
      H,
      qDemand,
      juncElev: juncElevM,
      Q,
      linkJ1,
      linkJ2,
      linkH1Fixed,
      linkH2Fixed,
      linkKind,
      linkLength,
      linkDiam,
      linkEpsM,
      linkRHw,
      linkRCm,
      linkRMinor,
      linkIsCv,
      linkPumpH0,
      linkPumpR,
      linkPumpNu,
      linkPumpKw,
      linkValveType,
      linkValveSet,
    });
    if (fullRes) {
      converged = fullRes.converged;
      iter = fullRes.iterations;
      for (let j = 0; j < numJunctions; j++) nodeActualDemandArr[j] = qDemand[j]!;
    }
  }

  // Newton-Raphson / Global Gradient Method Iterations
  while (!converged && iter < effectiveMaxIter) {
    iter++;
    const allowStatusSwitch = iter <= maxCheck && iter % checkFreq === 0;
    const isDamped = iter > maxIterations || (dampLimit > 0 && iter > 2 && maxDeltaQ < dampLimit);
    const relax = isDamped ? 0.75 : 1.0;

    // 1. Build Diagonal matrix A11_inv and gradient flow elements
    for (let p = 0; p < numLinks; p++) {
      const lnk = links[p]!;
      const n1 = lnk.node1.toLowerCase();
      const n2 = lnk.node2.toLowerCase();
      const h1Curr = juncIndex.has(n1) ? H[juncIndex.get(n1)!]! : (resMap.get(n1) ?? refHead);
      const h2Curr = juncIndex.has(n2) ? H[juncIndex.get(n2)!]! : (resMap.get(n2) ?? refHead);

      const { hLoss, gTerm } = computeLinkHydraulics(lnk, Q[p] ?? 0, h1Curr, h2Curr, allowStatusSwitch);
      A11_inv[p] = 1.0 / gTerm;
      pipeHeadLoss[p] = hLoss;
    }

    // 2. Build Junction Matrix M = A12^T * A11_inv * A12 (sparse or dense)
    if (sparsePlan) {
      sparsePlan.aDiag.fill(0);
      sparsePlan.aVals.fill(0);
    } else {
      M_flat.fill(0);
    }

    const addDiag = (j: number, val: number) => {
      if (sparsePlan) {
        const pk = sparsePlan.invPerm[j]!;
        sparsePlan.aDiag[pk] = (sparsePlan.aDiag[pk] ?? 0) + val;
      } else {
        const idx = j * numJunctions + j;
        M_flat[idx] = (M_flat[idx] ?? 0) + val;
      }
    };

    // Initial RHS and diagonal of M: demand contribution (DDA or PDD) + Emitters
    for (let j = 0; j < numJunctions; j++) {
      const baseDem = qDemand[j]!;
      const hCurr = H[j]!;
      const pCurr = hCurr - juncElevM[j]!;

      if (!isPdd || baseDem <= 0) {
        RHS[j] = -baseDem;
        nodeActualDemandArr[j] = baseDem;
      } else {
        if (pCurr >= pddReqP) {
          RHS[j] = -baseDem;
          nodeActualDemandArr[j] = baseDem;
        } else if (pCurr <= pddMinP) {
          RHS[j] = 0.0;
          nodeActualDemandArr[j] = 0.0;
        } else {
          const ratio = (pCurr - pddMinP) / (pddReqP - pddMinP);
          const actDem = baseDem * Math.pow(ratio, pddExp);
          const dq_dh = ((baseDem * pddExp) / (pddReqP - pddMinP)) * Math.pow(Math.max(1e-6, ratio), pddExp - 1.0);
          nodeActualDemandArr[j] = actDem;
          addDiag(j, dq_dh);
          RHS[j] = -actDem + dq_dh * hCurr;
        }
      }

      // Junction Emitter contribution: q_e = K_e * max(0, P)^gamma
      const ke = emitterCoeffLpsPerMPow[j]!;
      if (ke > 0 && pCurr > 0) {
        const qe = ke * Math.pow(pCurr, emitterExp);
        const dqe_dh = ke * emitterExp * Math.pow(Math.max(1e-6, pCurr), emitterExp - 1.0);
        nodeActualDemandArr[j] = (nodeActualDemandArr[j] ?? 0) + qe;
        addDiag(j, dqe_dh);
        RHS[j] = (RHS[j] ?? 0) - qe + dqe_dh * hCurr;
      }
    }

    for (let p = 0; p < numLinks; p++) {
      const lnk = links[p]!;
      const dVal = A11_inv[p]!;
      const n1 = lnk.node1.toLowerCase();
      const n2 = lnk.node2.toLowerCase();

      const j1 = juncIndex.get(n1);
      const j2 = juncIndex.get(n2);
      const h1Fixed = resMap.get(n1);
      const h2Fixed = resMap.get(n2);

      const hLoss = pipeHeadLoss[p]!;
      const qFlow = Q[p]!;

      // Contribution to M and RHS
      if (j1 !== undefined && j2 !== undefined) {
        addDiag(j1, dVal);
        addDiag(j2, dVal);
        if (sparsePlan) {
          const aPos = sparsePlan.edgeToAValIdx[p]!;
          if (aPos >= 0) {
            sparsePlan.aVals[aPos] = (sparsePlan.aVals[aPos] ?? 0) - dVal;
          }
        } else {
          const idx12 = j1 * numJunctions + j2;
          const idx21 = j2 * numJunctions + j1;
          M_flat[idx12] = (M_flat[idx12] ?? 0) - dVal;
          M_flat[idx21] = (M_flat[idx21] ?? 0) - dVal;
        }

        const term = qFlow - dVal * hLoss;
        RHS[j1] = (RHS[j1] ?? 0) - term;
        RHS[j2] = (RHS[j2] ?? 0) + term;

        // EPANET 2.3 FAVAD background pipe leakage: qL = c1 * (L/1000) * max(0, P_avg)^c2
        const lk = pipeLeakageMap.get(lnk.id.toLowerCase());
        if (lk) {
          const pAvg = 0.5 * (H[j1]! - juncElevM[j1]! + (H[j2]! - juncElevM[j2]!));
          if (pAvg > 0) {
            const qLeak = lk.c1 * (lnk.length / 1000.0) * Math.pow(pAvg, lk.c2);
            const dqLeak = 0.5 * lk.c1 * (lnk.length / 1000.0) * lk.c2 * Math.pow(Math.max(1e-6, pAvg), lk.c2 - 1.0);
            const halfQ = 0.5 * qLeak;
            addDiag(j1, dqLeak);
            addDiag(j2, dqLeak);
            RHS[j1] = (RHS[j1] ?? 0) - halfQ + dqLeak * H[j1]!;
            RHS[j2] = (RHS[j2] ?? 0) - halfQ + dqLeak * H[j2]!;
            nodeActualDemandArr[j1] = (nodeActualDemandArr[j1] ?? 0) + halfQ;
            nodeActualDemandArr[j2] = (nodeActualDemandArr[j2] ?? 0) + halfQ;
          }
        }
      } else if (j1 !== undefined && h2Fixed !== undefined) {
        addDiag(j1, dVal);
        RHS[j1] = (RHS[j1] ?? 0) - (qFlow - dVal * (hLoss + h2Fixed));
      } else if (j2 !== undefined && h1Fixed !== undefined) {
        addDiag(j2, dVal);
        RHS[j2] = (RHS[j2] ?? 0) + (qFlow - dVal * (hLoss - h1Fixed));
      }
    }

    // 3. Solve SPD linear system M * H_new = RHS via Sparse LDL^T (WASM or TS) or Dense Cholesky
    if (sparsePlan) {
      if (wasmSparseSession) {
        wasmSparseSession.solve(sparsePlan, RHS, H_new);
      } else {
        factorizeAndSolveSparseLdlt(sparsePlan, RHS, H_new);
      }
    } else {
      let solved = false;
      if (wasmExports) {
        solved = solveCholeskyWasm(wasmExports, M_flat, RHS, H_new, numJunctions, yScratch);
      }
      if (!solved) {
        solveCholeskyFlat(M_flat, RHS, H_new, numJunctions, LScratch, yScratch);
      }
    }

    // Enforce active PRV/PSV head caps
    for (let p = 0; p < numLinks; p++) {
      const lnk = links[p]!;
      if (lnk.kind === "VALVE" && lnk.valveType === "PRV") {
        const n1 = lnk.node1.toLowerCase();
        const n2 = lnk.node2.toLowerCase();
        const h1 = juncIndex.has(n1) ? H_new[juncIndex.get(n1)!]! : (resMap.get(n1) ?? refHead);
        const j2 = juncIndex.get(n2);
        const elev2 = juncElevMap.get(n2) ?? 0.0;
        const hSet = elev2 + lnk.valveSetting;
        if (j2 !== undefined && h1 > hSet && H_new[j2]! > hSet) {
          H_new[j2] = hSet;
        }
      } else if (lnk.kind === "VALVE" && lnk.valveType === "PSV") {
        const n1 = lnk.node1.toLowerCase();
        const n2 = lnk.node2.toLowerCase();
        const h2 = juncIndex.has(n2) ? H_new[juncIndex.get(n2)!]! : (resMap.get(n2) ?? refHead);
        const j1 = juncIndex.get(n1);
        const elev1 = juncElevMap.get(n1) ?? 0.0;
        const hSet = elev1 + lnk.valveSetting;
        if (j1 !== undefined && h2 < hSet && H_new[j1]! < hSet) {
          H_new[j1] = hSet;
        }
      }
    }

    // 4. Update link flows Q and check convergence
    maxDeltaQ = 0.0;
    let maxFlowLinkId = "";
    let maxHeadErr = 0.0;
    let maxHeadLinkId = "";
    let sumAbsQ = 0.0;
    let sumAbsDeltaQ = 0.0;
    for (let p = 0; p < numLinks; p++) {
      const lnk = links[p]!;
      const n1 = lnk.node1.toLowerCase();
      const n2 = lnk.node2.toLowerCase();

      const h1 = juncIndex.has(n1) ? H_new[juncIndex.get(n1)!]! : (resMap.get(n1) ?? refHead);
      const h2 = juncIndex.has(n2) ? H_new[juncIndex.get(n2)!]! : (resMap.get(n2) ?? refHead);

      const deltaH = h1 - h2;
      const dVal = A11_inv[p]!;
      const hLoss = pipeHeadLoss[p]!;
      let newQ = Q[p]! - relax * dVal * (hLoss - deltaH);

      if (lnk.kind === "VALVE" && lnk.valveType === "FCV" && lnk.valveSetting > 0 && newQ > lnk.valveSetting) {
        newQ = lnk.valveSetting;
      }
      if (lnk.isCv && newQ < 0.0) {
        newQ = 0.0;
      }

      const diff = Math.abs(newQ - Q[p]!);
      sumAbsQ += Math.abs(newQ);
      sumAbsDeltaQ += diff;
      if (diff > maxDeltaQ) {
        maxDeltaQ = diff;
        maxFlowLinkId = lnk.id;
      }
      const hErr = Math.abs(hLoss - deltaH);
      if (hErr > maxHeadErr) {
        maxHeadErr = hErr;
        maxHeadLinkId = lnk.id;
      }
      Q[p] = newQ;
    }

    trialTrace.push({
      trial: iter,
      relFlowChange: sumAbsQ > 1e-9 ? sumAbsDeltaQ / sumAbsQ : 0.0,
      maxFlowChange: maxDeltaQ,
      maxFlowLinkId,
      maxHeadError: maxHeadErr,
      maxHeadLinkId,
    });

    // Update heads
    for (let j = 0; j < numJunctions; j++) {
      H[j] = H_new[j]!;
    }

    if (maxDeltaQ < tolerance) {
      converged = true;
      break;
    }
  }

  // Construct Results Map
  const nodeHeads = new Map<string, number>();
  const nodePressures = new Map<string, number>();
  const linkFlows = new Map<string, number>();
  const linkVelocities = new Map<string, number>();
  const linkHeadLosses = new Map<string, number>();

  for (let j = 0; j < numJunctions; j++) {
    const junc = junctions[j]!;
    const head = H[j]!;
    const press = head - juncElevM[j]!;
    nodeHeads.set(junc.id, head);
    nodePressures.set(junc.id, press);
  }

  for (const r of reservoirs) {
    nodeHeads.set(r.id, r.totalHead * uConv.lengthToM);
    nodePressures.set(r.id, 0.0);
  }
  for (const t of net.tanks) {
    const customLvl = tankLevels?.get(t.id.toLowerCase()) ?? tankLevels?.get(t.id) ?? t.initLevel;
    const levelM = customLvl * uConv.lengthToM;
    const head = t.elevation * uConv.lengthToM + levelM;
    nodeHeads.set(t.id, head);
    nodePressures.set(t.id, levelM);
  }

  for (let p = 0; p < numLinks; p++) {
    const lnk = links[p]!;
    const flow = Q[p]!;
    const D = lnk.diameterM;
    const area = (Math.PI * D * D) / 4.0;
    const flowSI = flow / 1000.0; // m^3/s
    const velocity = area > 0 ? flowSI / area : 0.0;
    const n1 = lnk.node1.toLowerCase();
    const n2 = lnk.node2.toLowerCase();
    const h1 = juncIndex.has(n1) ? H[juncIndex.get(n1)!]! : (resMap.get(n1) ?? refHead);
    const h2 = juncIndex.has(n2) ? H[juncIndex.get(n2)!]! : (resMap.get(n2) ?? refHead);
    const { hLoss } = computeLinkHydraulics(lnk, flow, h1, h2);

    linkFlows.set(lnk.id, flow);
    linkVelocities.set(lnk.id, velocity);
    linkHeadLosses.set(lnk.id, hLoss);
  }

  for (const p of net.pipes) {
    if (!linkFlows.has(p.id)) {
      linkFlows.set(p.id, 0.0);
      linkVelocities.set(p.id, 0.0);
      linkHeadLosses.set(p.id, 0.0);
    }
  }
  for (const p of net.pumps ?? []) {
    if (!linkFlows.has(p.id)) {
      linkFlows.set(p.id, 0.0);
      linkVelocities.set(p.id, 0.0);
      linkHeadLosses.set(p.id, 0.0);
    }
  }
  for (const v of net.valves ?? []) {
    if (!linkFlows.has(v.id)) {
      linkFlows.set(v.id, 0.0);
      linkVelocities.set(v.id, 0.0);
      linkHeadLosses.set(v.id, 0.0);
    }
  }

  const nodeActualDemands = new Map<string, number>();
  for (let j = 0; j < numJunctions; j++) {
    nodeActualDemands.set(junctions[j]!.id, nodeActualDemandArr[j] ?? qDemand[j]!);
  }

  return {
    converged,
    iterations: iter,
    maxFlowChange: maxDeltaQ,
    nodeHeads,
    nodePressures,
    linkFlows,
    linkVelocities,
    linkHeadLosses,
    nodeActualDemands,
    trialTrace,
  };
}

/**
 * In-place Cholesky decomposition LL^T = M and solve LL^T x = b
 * for symmetric positive-definite hydraulic matrix M in flat row-major order.
 * L and y are scratch buffers to eliminate heap allocations.
 */
function solveCholeskyFlat(
  M: Float64Array,
  b: Float64Array,
  x: Float64Array,
  n: number,
  L: Float64Array,
  y: Float64Array,
): void {
  L.fill(0);
  // Factorization: compute L row by row
  for (let i = 0; i < n; i++) {
    const rowOffset = i * n;
    for (let j = 0; j <= i; j++) {
      let sum = 0.0;
      const jRowOffset = j * n;
      for (let k = 0; k < j; k++) {
        sum += L[rowOffset + k]! * L[jRowOffset + k]!;
      }

      if (i === j) {
        const val = M[rowOffset + i]! - sum;
        // Protect against numerical zero / near singular isolated nodes
        L[rowOffset + j] = Math.sqrt(Math.max(1e-12, val));
      } else {
        const diag = L[jRowOffset + j]!;
        L[rowOffset + j] = diag > 1e-12 ? (M[rowOffset + j]! - sum) / diag : 0.0;
      }
    }
  }

  // Forward substitution: L * y = b
  for (let i = 0; i < n; i++) {
    let sum = b[i]!;
    const rowOffset = i * n;
    for (let j = 0; j < i; j++) {
      sum -= L[rowOffset + j]! * y[j]!;
    }
    const diag = L[rowOffset + i]!;
    y[i] = diag > 1e-12 ? sum / diag : 0.0;
  }

  // Back substitution: L^T * x = y
  for (let i = n - 1; i >= 0; i--) {
    let sum = y[i]!;
    for (let j = i + 1; j < n; j++) {
      sum -= L[j * n + i]! * x[j]!;
    }
    const diag = L[i * n + i]!;
    x[i] = diag > 1e-12 ? sum / diag : 0.0;
  }
}

/**
 * Solves SPD linear system M * x = b using WebAssembly Cholesky factorization in linear memory.
 */
function solveCholeskyWasm(
  wasm: WasmCholeskyExports | null,
  M: Float64Array,
  b: Float64Array,
  x: Float64Array,
  n: number,
  yScratch: Float64Array,
): boolean {
  if (!wasm || typeof wasm.ukf_cholesky !== "function" || !wasm.memory) {
    return false;
  }

  const matBytes = (n * n * 8 + 7) & ~7;
  const lBytes = (n * n * 8 + 7) & ~7;
  const totalBytes = matBytes + lBytes;

  const hasAlloc = typeof wasm.atomicChunkAlloc === "function";
  const basePtr = typeof wasm.atomicChunkAlloc === "function" ? wasm.atomicChunkAlloc(totalBytes) : 1024;
  if (!basePtr) return false;

  const mPtr = basePtr;
  const lPtr = mPtr + matBytes;

  try {
    const memory: WebAssembly.Memory = wasm.memory;
    const memF64 = new Float64Array(memory.buffer);
    memF64.set(M, mPtr >>> 3);

    const status = wasm.ukf_cholesky(n, mPtr, lPtr);
    if (status !== 1) return false;

    // Read computed lower-triangular L factor directly from WebAssembly linear memory
    const L = new Float64Array(memory.buffer, lPtr, n * n);

    // Forward substitution: L * y = b
    for (let i = 0; i < n; i++) {
      let sum = b[i]!;
      const rowOffset = i * n;
      for (let j = 0; j < i; j++) {
        sum -= L[rowOffset + j]! * yScratch[j]!;
      }
      const diag = L[rowOffset + i]!;
      yScratch[i] = diag > 1e-12 ? sum / diag : 0.0;
    }

    // Back substitution: L^T * x = y
    for (let i = n - 1; i >= 0; i--) {
      let sum = yScratch[i]!;
      for (let j = i + 1; j < n; j++) {
        sum -= L[j * n + i]! * x[j]!;
      }
      const diag = L[i * n + i]!;
      x[i] = diag > 1e-12 ? sum / diag : 0.0;
    }
    return true;
  } catch {
    return false;
  } finally {
    if (hasAlloc && typeof wasm.atomicChunkFree === "function") {
      wasm.atomicChunkFree(basePtr);
    }
  }
}
