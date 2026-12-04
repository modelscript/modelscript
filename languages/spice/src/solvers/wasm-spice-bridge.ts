// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/spice — WebAssembly Bridge for the MNA + .OP/.AC/.TRAN Solver Kernel.
 *
 * Loads `dist/spice-solver.wasm` (zero host imports) synchronously with automatic
 * fallback to the pure TypeScript solvers when WASM is unavailable or disabled.
 *
 * IMPORTANT: Never caches JS TypedArray views across WASM `alloc()` or solver calls,
 * because `memory.grow()` detaches existing `ArrayBuffer` views.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseSpiceNumber } from "../parser/spice-parser.js";
import type {
  AcOptions,
  AcResult,
  AcSignal,
  OperatingPoint,
  SpiceCircuit,
  SpiceComponent,
  TransientOptions,
  TransientResult,
} from "../types.js";
import { buildMnaIndexing, flattenSpiceCircuit, type MnaIndexing } from "./mna.js";
import { getSpiceSolverWasmBinary } from "./spice-solver-wasm-binary.js";

const THERMAL_VOLTAGE_VT = 0.02585;
const DEFAULT_DIODE_IS = 1e-14;
const DEFAULT_DIODE_N = 1.0;

export const SPICE_KIND = {
  UNKNOWN: 0,
  R: 1,
  C: 2,
  L: 3,
  K: 4,
  D: 5,
  Q: 6,
  M: 7,
  V: 8,
  I: 9,
  E: 10,
  F: 11,
  G: 12,
  H: 13,
} as const;

export const SPICE_WAVE = {
  PULSE: 1,
  SINE: 2,
  PWL: 3,
  EXP: 4,
  SFFM: 5,
} as const;

export interface SpiceSolverWasmExports {
  memory: WebAssembly.Memory;
  alloc(bytes: number): number;
  free(ptr: number): void;
  solve_op_wasm(
    netlistPtr: number,
    maxIters: number,
    tol: number,
    damping: number,
    outSolPtr: number,
    outMetaPtr: number,
  ): number;
  solve_ac_wasm(
    netlistPtr: number,
    freqsPtr: number,
    numFreqs: number,
    outRealPtr: number,
    outImagPtr: number,
    outSolvedPtr: number,
  ): number;
  solve_tran_wasm(
    netlistPtr: number,
    tstep: number,
    tstop: number,
    tstart: number,
    uic: number,
    method: number,
    outHandlePtr: number,
  ): number;
  rlvr_eval_spice_batch(
    netlistPtr: number,
    cornersPtr: number,
    numCorners: number,
    specPtr: number,
    outVerdictsPtr: number,
  ): number;
}

let cachedInstance: SpiceSolverWasmExports | null | undefined;
let wasmDisabled = false;

export function setSpiceWasmDisabled(disabled: boolean): void {
  wasmDisabled = disabled;
}

export function isSpiceWasmDisabled(): boolean {
  return wasmDisabled;
}

function tryLoadWasmBytesFromDisk(): Uint8Array | null {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const candidates = [
      path.resolve(here, "../../dist/spice-solver.wasm"),
      path.resolve(here, "../../../dist/spice-solver.wasm"),
      path.resolve(here, "../../spice-solver.wasm"),
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        return new Uint8Array(fs.readFileSync(candidate));
      }
    }
  } catch {
    // Ignore filesystem errors in browser/worker contexts
  }
  return null;
}

export function getSpiceWasmExports(): SpiceSolverWasmExports | null {
  if (wasmDisabled) return null;
  if (cachedInstance !== undefined) return cachedInstance;

  try {
    const g = globalThis as Record<string, unknown>;
    let shared = g["__msKernelCoreExports"] as Record<string, unknown> | undefined;
    if (!shared) {
      const here = path.dirname(fileURLToPath(import.meta.url));
      const coreCandidates = [
        path.resolve(here, "../../../../packages/dsl/dist/modelscript-core.wasm"),
        path.resolve(here, "../../../../../packages/dsl/dist/modelscript-core.wasm"),
        path.resolve(process.cwd(), "packages/dsl/dist/modelscript-core.wasm"),
      ];
      const coreFound = coreCandidates.find((p) => fs.existsSync(p));
      if (coreFound) {
        const mod = new WebAssembly.Module(fs.readFileSync(coreFound));
        const inst = new WebAssembly.Instance(mod, {
          env: { abort: () => {}, trace: () => {}, seed: () => 0.5 },
          engine: { debugLog: () => {} },
        });
        shared = inst.exports as unknown as Record<string, unknown>;
        g["__msKernelCoreExports"] = shared;
      }
    }
    if (shared && typeof shared["spice_alloc"] === "function" && typeof shared["solve_op_wasm"] === "function") {
      cachedInstance = {
        memory: shared["memory"],
        alloc: shared["spice_alloc"],
        free: shared["spice_free"],
        solve_op_wasm: shared["solve_op_wasm"],
        solve_ac_wasm: shared["solve_ac_wasm"],
        solve_tran_wasm: shared["solve_tran_wasm"],
        rlvr_eval_spice_batch: shared["rlvr_eval_spice_batch"],
      } as unknown as SpiceSolverWasmExports;
      return cachedInstance;
    }

    const bytes = tryLoadWasmBytesFromDisk() ?? getSpiceSolverWasmBinary();
    if (!bytes || bytes.byteLength === 0) {
      cachedInstance = null;
      return null;
    }
    const mod = new WebAssembly.Module(bytes as unknown as BufferSource);
    const inst = new WebAssembly.Instance(mod, {});
    const exp = inst.exports as unknown as SpiceSolverWasmExports;
    if (
      !exp.memory ||
      typeof exp.alloc !== "function" ||
      typeof exp.free !== "function" ||
      typeof exp.solve_op_wasm !== "function" ||
      typeof exp.solve_ac_wasm !== "function" ||
      typeof exp.solve_tran_wasm !== "function" ||
      typeof exp.rlvr_eval_spice_batch !== "function"
    ) {
      cachedInstance = null;
      return null;
    }
    cachedInstance = exp;
    return cachedInstance;
  } catch {
    cachedInstance = null;
    return null;
  }
}

export function isSpiceWasmAvailable(): boolean {
  return getSpiceWasmExports() !== null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

function align8(n: number): number {
  return (n + 7) & ~7;
}

function findBranchIndexLocal(branchToIdx: Map<string, number>, name: string): number | undefined {
  const direct = branchToIdx.get(name);
  if (direct !== undefined) return direct;
  const upper = name.toUpperCase();
  for (const [k, v] of branchToIdx) {
    if (k.toUpperCase() === upper) return v;
  }
  return undefined;
}

export interface PackedSoaNetlist {
  netPtr: number;
  indexing: MnaIndexing;
  components: SpiceComponent[];
  compNameToIdx: Map<string, number>;
}

/**
 * Packs a flattened `SpiceCircuit` into a single contiguous SoA buffer in WASM linear memory.
 * Caller must call `wasm.free(packed.netPtr)` in a `finally` block.
 */
export function packCircuitToSoa(wasm: SpiceSolverWasmExports, circuit: SpiceCircuit): PackedSoaNetlist {
  const components = flattenSpiceCircuit(circuit);
  const indexing = buildMnaIndexing(components);
  const numComps = components.length;
  const totalSize = indexing.totalSize;

  const compNameToIdx = new Map<string, number>();
  const indCompIdxMap = new Map<string, number>();
  for (let i = 0; i < numComps; i++) {
    const c = components[i];
    if (!c) continue;
    const upper = c.name.toUpperCase();
    compNameToIdx.set(upper, i);
    if (c.kind === "L") {
      indCompIdxMap.set(upper, i);
    }
  }

  const getNodeIdx = (node: string | undefined): number => {
    if (!node) return -1;
    return indexing.nodeToIdx.get(node.toUpperCase()) ?? -1;
  };

  const kinds = new Uint8Array(numComps);
  const nA = new Int32Array(numComps);
  const nB = new Int32Array(numComps);
  const nC = new Int32Array(numComps);
  const nD = new Int32Array(numComps);
  const branchIdx = new Int32Array(numComps);
  const values = new Float64Array(numComps);
  const modelParamOff = new Int32Array(numComps);
  const waveOff = new Int32Array(numComps);

  const modelParams: number[] = [];
  const waveParams: number[] = [];

  for (let i = 0; i < numComps; i++) {
    const comp = components[i];
    if (!comp) continue;
    nA[i] = -1;
    nB[i] = -1;
    nC[i] = -1;
    nD[i] = -1;
    branchIdx[i] = -1;
    modelParamOff[i] = -1;
    waveOff[i] = -1;

    switch (comp.kind) {
      case "R": {
        kinds[i] = SPICE_KIND.R;
        nA[i] = getNodeIdx(comp.nodes[0]);
        nB[i] = getNodeIdx(comp.nodes[1]);
        values[i] = comp.value ?? 1e3;
        break;
      }
      case "C": {
        kinds[i] = SPICE_KIND.C;
        nA[i] = getNodeIdx(comp.nodes[0]);
        nB[i] = getNodeIdx(comp.nodes[1]);
        values[i] = comp.value ?? 1e-9;
        break;
      }
      case "L": {
        kinds[i] = SPICE_KIND.L;
        nA[i] = getNodeIdx(comp.nodes[0]);
        nB[i] = getNodeIdx(comp.nodes[1]);
        values[i] = comp.value ?? 1e-6;
        break;
      }
      case "K": {
        kinds[i] = SPICE_KIND.K;
        const l1Name = (comp.inductor1 ?? comp.nodes[0] ?? "").toUpperCase();
        const l2Name = (comp.inductor2 ?? comp.nodes[1] ?? "").toUpperCase();
        nA[i] = indCompIdxMap.get(l1Name) ?? -1;
        nB[i] = indCompIdxMap.get(l2Name) ?? -1;
        values[i] = comp.couplingFactor ?? comp.value ?? 0.999;
        break;
      }
      case "D": {
        kinds[i] = SPICE_KIND.D;
        nA[i] = getNodeIdx(comp.nodes[0]);
        nB[i] = getNodeIdx(comp.nodes[1]);
        const model = circuit.models.get((comp.model ?? "").toUpperCase());
        const Is = model?.params.get("IS") ?? DEFAULT_DIODE_IS;
        const N = model?.params.get("N") ?? DEFAULT_DIODE_N;
        modelParamOff[i] = modelParams.length;
        modelParams.push(Is, N * THERMAL_VOLTAGE_VT);
        break;
      }
      case "Q": {
        kinds[i] = SPICE_KIND.Q;
        nA[i] = getNodeIdx(comp.nodes[0]);
        nB[i] = getNodeIdx(comp.nodes[1]);
        nC[i] = getNodeIdx(comp.nodes[2]);
        const model = circuit.models.get((comp.model ?? "").toUpperCase());
        const isPnp = model?.type === "PNP" ? 1.0 : 0.0;
        const betaF = model?.params.get("BF") ?? 100.0;
        const betaR = model?.params.get("BR") ?? 1.0;
        const Is = model?.params.get("IS") ?? 1e-14;
        modelParamOff[i] = modelParams.length;
        modelParams.push(isPnp, betaF, betaR, Is);
        break;
      }
      case "M": {
        kinds[i] = SPICE_KIND.M;
        nA[i] = getNodeIdx(comp.nodes[0]);
        nB[i] = getNodeIdx(comp.nodes[1]);
        nC[i] = getNodeIdx(comp.nodes[2]);
        const model = circuit.models.get((comp.model ?? "").toUpperCase());
        const isPmos = model?.type === "PMOS";
        const Vth = model?.params.get("VTO") ?? (isPmos ? -0.7 : 0.7);
        const Kp = model?.params.get("KP") ?? 1e-4;
        const W = Number(comp.params.get("W") ?? 10e-6);
        const L = Number(comp.params.get("L") ?? 1e-6);
        modelParamOff[i] = modelParams.length;
        modelParams.push(isPmos ? 1.0 : 0.0, Math.abs(Vth), Kp * (W / L));
        break;
      }
      case "V":
      case "I": {
        const isV = comp.kind === "V";
        kinds[i] = isV ? SPICE_KIND.V : SPICE_KIND.I;
        nA[i] = getNodeIdx(comp.nodes[0]);
        nB[i] = getNodeIdx(comp.nodes[1]);
        if (isV) {
          branchIdx[i] = indexing.branchToIdx.get(comp.name) ?? -1;
        }
        values[i] = comp.sourceSpec?.dc ?? comp.value ?? 0;

        const acMag = isV
          ? (comp.sourceSpec?.acMag ?? (comp.sourceSpec?.dc !== undefined ? 0 : (comp.value ?? 0)))
          : (comp.sourceSpec?.acMag ?? 0);
        const phaseRad = ((comp.sourceSpec?.acPhase ?? 0) * Math.PI) / 180.0;
        modelParamOff[i] = modelParams.length;
        modelParams.push(acMag * Math.cos(phaseRad), acMag * Math.sin(phaseRad));

        const w = comp.sourceSpec?.waveform;
        if (w) {
          waveOff[i] = waveParams.length;
          if (w.kind === "PULSE") {
            waveParams.push(SPICE_WAVE.PULSE, w.v1, w.v2, w.td, w.tr, w.tf, w.pw, w.per);
          } else if (w.kind === "SINE") {
            waveParams.push(SPICE_WAVE.SINE, w.vo, w.va, w.freq, w.td ?? 0, w.theta ?? 0, w.phi ?? 0);
          } else if (w.kind === "PWL") {
            waveParams.push(SPICE_WAVE.PWL, w.points.length);
            for (const [ptT, ptV] of w.points) {
              waveParams.push(ptT, ptV);
            }
          } else if (w.kind === "EXP") {
            waveParams.push(SPICE_WAVE.EXP, w.v1, w.v2, w.td1, w.tau1, w.td2, w.tau2);
          } else if (w.kind === "SFFM") {
            waveParams.push(SPICE_WAVE.SFFM, w.vo, w.va, w.fc, w.modIndex, w.fs);
          } else {
            waveOff[i] = -1;
          }
        }
        break;
      }
      case "E": {
        kinds[i] = SPICE_KIND.E;
        nA[i] = getNodeIdx(comp.nodes[0]);
        nB[i] = getNodeIdx(comp.nodes[1]);
        branchIdx[i] = indexing.branchToIdx.get(comp.name) ?? -1;
        if (comp.controlNodes) {
          nC[i] = getNodeIdx(comp.controlNodes[0]);
          nD[i] = getNodeIdx(comp.controlNodes[1]);
        } else {
          nC[i] = -2;
          nD[i] = -2;
        }
        values[i] = comp.gain ?? comp.value ?? 1.0;
        break;
      }
      case "G": {
        kinds[i] = SPICE_KIND.G;
        nA[i] = getNodeIdx(comp.nodes[0]);
        nB[i] = getNodeIdx(comp.nodes[1]);
        if (comp.controlNodes) {
          nC[i] = getNodeIdx(comp.controlNodes[0]);
          nD[i] = getNodeIdx(comp.controlNodes[1]);
        } else {
          nC[i] = -2;
          nD[i] = -2;
        }
        values[i] = comp.gain ?? comp.value ?? 1e-3;
        break;
      }
      case "F": {
        kinds[i] = SPICE_KIND.F;
        nA[i] = getNodeIdx(comp.nodes[0]);
        nB[i] = getNodeIdx(comp.nodes[1]);
        nC[i] = comp.controlSource ? (findBranchIndexLocal(indexing.branchToIdx, comp.controlSource) ?? -1) : -1;
        values[i] = comp.gain ?? comp.value ?? 1.0;
        break;
      }
      case "H": {
        kinds[i] = SPICE_KIND.H;
        nA[i] = getNodeIdx(comp.nodes[0]);
        nB[i] = getNodeIdx(comp.nodes[1]);
        branchIdx[i] = indexing.branchToIdx.get(comp.name) ?? -1;
        nC[i] = comp.controlSource ? (findBranchIndexLocal(indexing.branchToIdx, comp.controlSource) ?? -1) : -1;
        values[i] = comp.gain ?? comp.value ?? 1.0;
        break;
      }
      default: {
        kinds[i] = SPICE_KIND.UNKNOWN;
        break;
      }
    }
  }

  // Initial conditions (.IC / .NODESET)
  const ic = new Float64Array(totalSize);
  let hasIc = 0;
  for (const dir of circuit.directives) {
    if (dir.kind === ".IC" || dir.kind === ".NODESET") {
      for (const [k, v] of dir.params) {
        if (typeof v === "number") {
          let nodeKey = k.toUpperCase().trim();
          if (nodeKey.startsWith("V(") && nodeKey.endsWith(")")) {
            nodeKey = nodeKey.slice(2, -1).trim();
          }
          const idx = indexing.nodeToIdx.get(nodeKey);
          if (idx !== undefined) {
            ic[idx] = v;
            hasIc = 1;
          }
        }
      }
    }
  }

  // Compute contiguous layout offsets
  const headerSize = 80;
  let off = headerSize;
  const kindOff = off;
  off += align8(Math.max(1, numComps));
  const nAOff = off;
  off += align8(Math.max(1, numComps) * 4);
  const nBOff = off;
  off += align8(Math.max(1, numComps) * 4);
  const nCOff = off;
  off += align8(Math.max(1, numComps) * 4);
  const nDOff = off;
  off += align8(Math.max(1, numComps) * 4);
  const bIdxOff = off;
  off += align8(Math.max(1, numComps) * 4);
  const valOff = off;
  off += align8(Math.max(1, numComps) * 8);
  const mpOffOff = off;
  off += align8(Math.max(1, numComps) * 4);
  const wOffOff = off;
  off += align8(Math.max(1, numComps) * 4);
  const mpArrOff = off;
  off += align8(Math.max(1, modelParams.length) * 8);
  const wArrOff = off;
  off += align8(Math.max(1, waveParams.length) * 8);
  const icArrOff = off;
  off += align8(Math.max(1, totalSize) * 8);
  const totalBytes = off;

  const netPtr = wasm.alloc(totalBytes);
  // Obtain fresh buffer AFTER alloc()
  const buf = wasm.memory.buffer;
  const dv = new DataView(buf);

  dv.setInt32(netPtr + 0, numComps, true);
  dv.setInt32(netPtr + 4, indexing.numNodes, true);
  dv.setInt32(netPtr + 8, indexing.numBranches, true);
  dv.setInt32(netPtr + 12, totalSize, true);
  dv.setUint32(netPtr + 16, netPtr + kindOff, true);
  dv.setUint32(netPtr + 20, netPtr + nAOff, true);
  dv.setUint32(netPtr + 24, netPtr + nBOff, true);
  dv.setUint32(netPtr + 28, netPtr + nCOff, true);
  dv.setUint32(netPtr + 32, netPtr + nDOff, true);
  dv.setUint32(netPtr + 36, netPtr + bIdxOff, true);
  dv.setUint32(netPtr + 40, netPtr + valOff, true);
  dv.setUint32(netPtr + 44, netPtr + mpOffOff, true);
  dv.setUint32(netPtr + 48, netPtr + wOffOff, true);
  dv.setUint32(netPtr + 52, netPtr + mpArrOff, true);
  dv.setUint32(netPtr + 56, netPtr + wArrOff, true);
  dv.setUint32(netPtr + 60, netPtr + icArrOff, true);
  dv.setInt32(netPtr + 64, hasIc, true);
  dv.setInt32(netPtr + 68, modelParams.length, true);
  dv.setInt32(netPtr + 72, waveParams.length, true);
  dv.setInt32(netPtr + 76, 0, true);

  if (numComps > 0) {
    new Uint8Array(buf, netPtr + kindOff, numComps).set(kinds);
    new Int32Array(buf, netPtr + nAOff, numComps).set(nA);
    new Int32Array(buf, netPtr + nBOff, numComps).set(nB);
    new Int32Array(buf, netPtr + nCOff, numComps).set(nC);
    new Int32Array(buf, netPtr + nDOff, numComps).set(nD);
    new Int32Array(buf, netPtr + bIdxOff, numComps).set(branchIdx);
    new Float64Array(buf, netPtr + valOff, numComps).set(values);
    new Int32Array(buf, netPtr + mpOffOff, numComps).set(modelParamOff);
    new Int32Array(buf, netPtr + wOffOff, numComps).set(waveOff);
  }
  if (modelParams.length > 0) {
    new Float64Array(buf, netPtr + mpArrOff, modelParams.length).set(modelParams);
  }
  if (waveParams.length > 0) {
    new Float64Array(buf, netPtr + wArrOff, waveParams.length).set(waveParams);
  }
  if (totalSize > 0 && hasIc !== 0) {
    new Float64Array(buf, netPtr + icArrOff, totalSize).set(ic);
  }

  return { netPtr, indexing, components, compNameToIdx };
}

// ─────────────────────────────────────────────────────────────────────────────
// WASM Solver Delegators (.OP, .AC, .TRAN)
// ─────────────────────────────────────────────────────────────────────────────

export function solveOpWasm(
  circuit: SpiceCircuit,
  options?: { maxIterations?: number | undefined; tolerance?: number | undefined; dampingFactor?: number | undefined },
): OperatingPoint | null {
  const wasm = getSpiceWasmExports();
  if (!wasm) return null;

  const maxIters = options?.maxIterations ?? 100;
  const tol = options?.tolerance ?? 1e-6;
  const damping = options?.dampingFactor ?? 0.8;

  let packed: PackedSoaNetlist | null = null;
  let outSolPtr = 0;
  let outMetaPtr = 0;

  try {
    packed = packCircuitToSoa(wasm, circuit);
    const n = packed.indexing.totalSize;
    outSolPtr = wasm.alloc(Math.max(1, n) * 8);
    outMetaPtr = wasm.alloc(8);

    wasm.solve_op_wasm(packed.netPtr, maxIters, tol, damping, outSolPtr, outMetaPtr);

    // Fresh views AFTER WASM call
    const buf = wasm.memory.buffer;
    const meta = new Int32Array(buf, outMetaPtr, 2);
    const converged = meta[0] === 1;
    const iterations = meta[1] ?? 0;
    const sol = n > 0 ? new Float64Array(buf, outSolPtr, n) : new Float64Array(0);

    const nodeVoltages = new Map<string, number>();
    nodeVoltages.set("0", 0.0);
    for (let i = 0; i < packed.indexing.idxToNode.length; i++) {
      const node = packed.indexing.idxToNode[i];
      if (node !== undefined) {
        nodeVoltages.set(node, sol[i] ?? 0);
      }
    }

    const branchCurrents = new Map<string, number>();
    for (const [branchName, bIdx] of packed.indexing.branchToIdx) {
      branchCurrents.set(branchName, sol[bIdx] ?? 0);
    }

    return {
      nodeVoltages,
      branchCurrents,
      converged,
      iterations,
    };
  } finally {
    if (outMetaPtr !== 0) wasm.free(outMetaPtr);
    if (outSolPtr !== 0) wasm.free(outSolPtr);
    if (packed !== null) wasm.free(packed.netPtr);
  }
}

function generateFrequencyPoints(
  variation: "DEC" | "OCT" | "LIN",
  nPoints: number,
  fStart: number,
  fStop: number,
): number[] {
  const pts: number[] = [];
  if (variation === "DEC") {
    const decades = Math.log10(fStop / fStart);
    const totalPoints = Math.round(decades * nPoints) + 1;
    for (let i = 0; i < totalPoints; i++) {
      const f = fStart * Math.pow(10, i / nPoints);
      if (f <= fStop * 1.0001) pts.push(f);
    }
  } else if (variation === "OCT") {
    const octaves = Math.log2(fStop / fStart);
    const totalPoints = Math.round(octaves * nPoints) + 1;
    for (let i = 0; i < totalPoints; i++) {
      const f = fStart * Math.pow(2, i / nPoints);
      if (f <= fStop * 1.0001) pts.push(f);
    }
  } else {
    const step = (fStop - fStart) / Math.max(1, nPoints - 1);
    for (let i = 0; i < nPoints; i++) {
      pts.push(fStart + i * step);
    }
  }
  return pts;
}

function createEmptyAcSignal(len: number): AcSignal {
  return {
    magnitude: new Array(len).fill(0),
    magnitudeDb: new Array(len).fill(0),
    phaseDeg: new Array(len).fill(0),
    real: new Array(len).fill(0),
    imag: new Array(len).fill(0),
  };
}

export function solveAcWasm(circuit: SpiceCircuit, options?: Partial<AcOptions>): AcResult | null {
  const wasm = getSpiceWasmExports();
  if (!wasm) return null;

  let variation: "DEC" | "OCT" | "LIN" = options?.variation ?? "DEC";
  let points = options?.points;
  let fstart = options?.fstart;
  let fstop = options?.fstop;

  if (points === undefined || fstart === undefined || fstop === undefined) {
    for (const dir of circuit.directives) {
      if (dir.kind === ".AC" && dir.args.length >= 4) {
        const v = dir.args[0]?.toUpperCase();
        if (v === "DEC" || v === "OCT" || v === "LIN") variation = v;
        if (points === undefined && dir.args[1] !== undefined) points = parseInt(dir.args[1], 10);
        if (fstart === undefined && dir.args[2] !== undefined) fstart = parseSpiceNumber(dir.args[2]);
        if (fstop === undefined && dir.args[3] !== undefined) fstop = parseSpiceNumber(dir.args[3]);
        break;
      }
    }
  }

  const nPoints = points ?? 10;
  const fStart = fstart ?? 10;
  const fStop = fstop ?? 1e6;
  const frequencies = generateFrequencyPoints(variation, nPoints, fStart, fStop);
  const numFreqs = frequencies.length;

  let packed: PackedSoaNetlist | null = null;
  let freqsPtr = 0;
  let outRealPtr = 0;
  let outImagPtr = 0;
  let outSolvedPtr = 0;

  try {
    packed = packCircuitToSoa(wasm, circuit);
    const n = packed.indexing.totalSize;

    const nodeVoltages = new Map<string, AcSignal>();
    nodeVoltages.set("0", createEmptyAcSignal(numFreqs));
    for (const node of packed.indexing.idxToNode) {
      nodeVoltages.set(node, createEmptyAcSignal(numFreqs));
    }

    const branchCurrents = new Map<string, AcSignal>();
    for (const branch of packed.indexing.branchToIdx.keys()) {
      branchCurrents.set(branch, createEmptyAcSignal(numFreqs));
    }

    if (numFreqs > 0 && n > 0) {
      freqsPtr = wasm.alloc(numFreqs * 8);
      outRealPtr = wasm.alloc(numFreqs * n * 8);
      outImagPtr = wasm.alloc(numFreqs * n * 8);
      outSolvedPtr = wasm.alloc(numFreqs);

      // Fresh view AFTER all alloc() calls
      new Float64Array(wasm.memory.buffer, freqsPtr, numFreqs).set(frequencies);

      wasm.solve_ac_wasm(packed.netPtr, freqsPtr, numFreqs, outRealPtr, outImagPtr, outSolvedPtr);

      // Fresh views AFTER solve_ac_wasm
      const buf = wasm.memory.buffer;
      const outReal = new Float64Array(buf, outRealPtr, numFreqs * n);
      const outImag = new Float64Array(buf, outImagPtr, numFreqs * n);
      const solvedFlags = new Uint8Array(buf, outSolvedPtr, numFreqs);

      for (let fIdx = 0; fIdx < numFreqs; fIdx++) {
        if (solvedFlags[fIdx] === 0) continue;
        const rowOff = fIdx * n;

        for (let i = 0; i < packed.indexing.idxToNode.length; i++) {
          const node = packed.indexing.idxToNode[i];
          if (node === undefined) continue;
          const r = outReal[rowOff + i] ?? 0;
          const im = outImag[rowOff + i] ?? 0;
          const mag = Math.sqrt(r * r + im * im);
          const magDb = mag > 1e-20 ? 20.0 * Math.log10(mag) : -400.0;
          const ph = (Math.atan2(im, r) * 180.0) / Math.PI;
          const sig = nodeVoltages.get(node);
          if (sig) {
            sig.real[fIdx] = r;
            sig.imag[fIdx] = im;
            sig.magnitude[fIdx] = mag;
            sig.magnitudeDb[fIdx] = magDb;
            sig.phaseDeg[fIdx] = ph;
          }
        }

        for (const [branch, bIdx] of packed.indexing.branchToIdx) {
          const r = outReal[rowOff + bIdx] ?? 0;
          const im = outImag[rowOff + bIdx] ?? 0;
          const mag = Math.sqrt(r * r + im * im);
          const magDb = mag > 1e-20 ? 20.0 * Math.log10(mag) : -400.0;
          const ph = (Math.atan2(im, r) * 180.0) / Math.PI;
          const sig = branchCurrents.get(branch);
          if (sig) {
            sig.real[fIdx] = r;
            sig.imag[fIdx] = im;
            sig.magnitude[fIdx] = mag;
            sig.magnitudeDb[fIdx] = magDb;
            sig.phaseDeg[fIdx] = ph;
          }
        }
      }
    }

    return {
      frequency: frequencies,
      nodeVoltages,
      branchCurrents,
    };
  } finally {
    if (outSolvedPtr !== 0) wasm.free(outSolvedPtr);
    if (outImagPtr !== 0) wasm.free(outImagPtr);
    if (outRealPtr !== 0) wasm.free(outRealPtr);
    if (freqsPtr !== 0) wasm.free(freqsPtr);
    if (packed !== null) wasm.free(packed.netPtr);
  }
}

export function solveTranWasm(circuit: SpiceCircuit, options?: Partial<TransientOptions>): TransientResult | null {
  const wasm = getSpiceWasmExports();
  if (!wasm) return null;

  let tstep = options?.tstep;
  let tstop = options?.tstop;
  let tstart = options?.tstart ?? 0;
  const uic = options?.uic ?? false;
  const method = options?.method ?? "trapezoidal";

  if (tstep === undefined || tstop === undefined) {
    for (const dir of circuit.directives) {
      if (dir.kind === ".TRAN" && dir.args.length >= 2) {
        if (tstep === undefined && dir.args[0] !== undefined) tstep = parseSpiceNumber(dir.args[0]);
        if (tstop === undefined && dir.args[1] !== undefined) tstop = parseSpiceNumber(dir.args[1]);
        if (dir.args.length >= 3 && options?.tstart === undefined && dir.args[2] !== undefined) {
          tstart = parseSpiceNumber(dir.args[2]);
        }
        break;
      }
    }
  }

  const h = tstep ?? 1e-6;
  const stopTime = tstop ?? 1e-3;
  if (!(h > 0) || !Number.isFinite(h) || !Number.isFinite(stopTime) || !Number.isFinite(tstart)) {
    return null;
  }

  let packed: PackedSoaNetlist | null = null;
  let handlePtr = 0;
  let timePtr = 0;
  let solsPtr = 0;

  try {
    packed = packCircuitToSoa(wasm, circuit);
    const n = packed.indexing.totalSize;

    handlePtr = wasm.alloc(16);
    const numSteps = wasm.solve_tran_wasm(
      packed.netPtr,
      h,
      stopTime,
      tstart,
      uic ? 1 : 0,
      method === "euler" ? 1 : 0,
      handlePtr,
    );

    // Fresh views AFTER solve_tran_wasm
    const buf = wasm.memory.buffer;
    const handleDv = new DataView(buf, handlePtr, 16);
    timePtr = handleDv.getUint32(0, true);
    solsPtr = handleDv.getUint32(4, true);

    const timePoints: number[] = new Array(numSteps);
    const nodeTrajectories = new Map<string, number[]>();
    const zeroArr: number[] = new Array(numSteps).fill(0.0);
    nodeTrajectories.set("0", zeroArr);

    const nodeIdxPairs: Array<[number, number[]]> = [];
    for (let i = 0; i < packed.indexing.idxToNode.length; i++) {
      const node = packed.indexing.idxToNode[i];
      if (node !== undefined) {
        const arr = new Array<number>(numSteps);
        nodeTrajectories.set(node, arr);
        nodeIdxPairs.push([i, arr]);
      }
    }

    const branchTrajectories = new Map<string, number[]>();
    const branchIdxPairs: Array<[number, number[]]> = [];
    for (const [branch, bIdx] of packed.indexing.branchToIdx) {
      const arr = new Array<number>(numSteps);
      branchTrajectories.set(branch, arr);
      branchIdxPairs.push([bIdx, arr]);
    }

    if (numSteps > 0 && timePtr !== 0) {
      const tView = new Float64Array(buf, timePtr, numSteps);
      const sView = n > 0 && solsPtr !== 0 ? new Float64Array(buf, solsPtr, numSteps * n) : null;

      for (let s = 0; s < numSteps; s++) {
        timePoints[s] = tView[s] ?? 0;
        const rowOff = s * n;
        if (sView) {
          for (let k = 0; k < nodeIdxPairs.length; k++) {
            const pair = nodeIdxPairs[k];
            if (pair) pair[1][s] = sView[rowOff + pair[0]] ?? 0;
          }
          for (let k = 0; k < branchIdxPairs.length; k++) {
            const pair = branchIdxPairs[k];
            if (pair) pair[1][s] = sView[rowOff + pair[0]] ?? 0;
          }
        }
      }
    }

    return {
      time: timePoints,
      nodeVoltages: nodeTrajectories,
      branchCurrents: branchTrajectories,
    };
  } finally {
    if (solsPtr !== 0) wasm.free(solsPtr);
    if (timePtr !== 0) wasm.free(timePtr);
    if (handlePtr !== 0) wasm.free(handlePtr);
    if (packed !== null) wasm.free(packed.netPtr);
  }
}
