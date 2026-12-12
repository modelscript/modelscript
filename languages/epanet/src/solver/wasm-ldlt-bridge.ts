// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/epanet — WebAssembly Bridge for Sparse LDL^T GGM Kernel.
 *
 * Uploads symbolic Minimum-Degree CSC structure once per solve and executes
 * zero-GC Sparse LDL^T factorization + triangular solves in WASM linear memory.
 */

import type { SparseLdltPlan } from "./sparse-ldlt.js";
import { getEpanetGgmWasmBinary } from "./wasm-binary.js";

interface EpanetGgmWasmExports {
  memory: WebAssembly.Memory;
  epanet_ensure_workspace(requiredBytes: number): number;
  epanet_factorize_and_solve_ldlt(
    n: number,
    permPtr: number,
    aDiagPtr: number,
    aColPtrPtr: number,
    aRowIdxPtr: number,
    aValsPtr: number,
    lColPtrPtr: number,
    lRowIdxPtr: number,
    lValsPtr: number,
    dValsPtr: number,
    bPtr: number,
    xOutPtr: number,
    wPtr: number,
    bPermPtr: number,
    xPermPtr: number,
    rowHeadPtr: number,
    colNextPtr: number,
    colPosPtr: number,
  ): void;
  epanet_moc_step_interior(
    nReaches: number,
    B: number,
    R: number,
    vaporHead: number,
    hPrevPtr: number,
    qPrevPtr: number,
    hNextPtr: number,
    qNextPtr: number,
  ): number;
  epanet_wq_decay_step(count: number, concPtr: number, kTotalPtr: number, dtSec: number): void;
  epanet_run_ggm_loop(...args: number[]): number;
}

export class WasmSparseLdltSession {
  private static wasmExports: EpanetGgmWasmExports | null | undefined = undefined;
  private static nextSessionId = 1;
  private static activeOwnerId = 0;

  private readonly sessionId: number;
  private readonly totalBytes: number;
  private readonly exports: EpanetGgmWasmExports;
  private readonly n: number;
  private readonly aNnz: number;
  private readonly permPtr: number;
  private readonly aDiagPtr: number;
  private readonly aColPtrPtr: number;
  private readonly aRowIdxPtr: number;
  private readonly aValsPtr: number;
  private readonly lColPtrPtr: number;
  private readonly lRowIdxPtr: number;
  private readonly lValsPtr: number;
  private readonly dValsPtr: number;
  private readonly bPtr: number;
  private readonly xOutPtr: number;
  private readonly wPtr: number;
  private readonly bPermPtr: number;
  private readonly xPermPtr: number;
  private readonly rowHeadPtr: number;
  private readonly colNextPtr: number;
  private readonly colPosPtr: number;

  private static getExports(): EpanetGgmWasmExports | null {
    if (WasmSparseLdltSession.wasmExports !== undefined) {
      return WasmSparseLdltSession.wasmExports;
    }
    try {
      const bytes = getEpanetGgmWasmBinary();
      const mod = new WebAssembly.Module(bytes as unknown as BufferSource);
      const inst = new WebAssembly.Instance(mod, {
        env: { abort: () => {} },
      });
      WasmSparseLdltSession.wasmExports = inst.exports as unknown as EpanetGgmWasmExports;
      return WasmSparseLdltSession.wasmExports;
    } catch {
      WasmSparseLdltSession.wasmExports = null;
      return null;
    }
  }

  public static create(plan: SparseLdltPlan): WasmSparseLdltSession | null {
    const exports = WasmSparseLdltSession.getExports();
    if (!exports) return null;

    const { n, aNnz, lNnz } = plan;
    const align8 = (x: number) => (x + 7) & ~7;

    let offset = 0;
    const alloc = (bytes: number) => {
      const ptr = offset;
      offset = align8(offset + bytes);
      return ptr;
    };

    const permOff = alloc(n * 4);
    const aColPtrOff = alloc((n + 1) * 4);
    const aRowIdxOff = alloc(aNnz * 4);
    const lColPtrOff = alloc((n + 1) * 4);
    const lRowIdxOff = alloc(lNnz * 4);
    const rowHeadOff = alloc(n * 4);
    const colNextOff = alloc(n * 4);
    const colPosOff = alloc(n * 4);

    const aDiagOff = alloc(n * 8);
    const aValsOff = alloc(aNnz * 8);
    const lValsOff = alloc(lNnz * 8);
    const dValsOff = alloc(n * 8);
    const bOff = alloc(n * 8);
    const xOutOff = alloc(n * 8);
    const wOff = alloc(n * 8);
    const bPermOff = alloc(n * 8);
    const xPermOff = alloc(n * 8);

    const base = exports.epanet_ensure_workspace(offset);
    if (base === 0) return null;

    // Upload static symbolic structure once
    const i32 = new Int32Array(exports.memory.buffer);
    i32.set(plan.perm, (base + permOff) >> 2);
    i32.set(plan.aColPtr, (base + aColPtrOff) >> 2);
    i32.set(plan.aRowIdx, (base + aRowIdxOff) >> 2);
    i32.set(plan.lColPtr, (base + lColPtrOff) >> 2);
    i32.set(plan.lRowIdx, (base + lRowIdxOff) >> 2);

    const sessionId = WasmSparseLdltSession.nextSessionId++;
    WasmSparseLdltSession.activeOwnerId = sessionId;

    return new WasmSparseLdltSession(
      sessionId,
      offset,
      exports,
      n,
      aNnz,
      base + permOff,
      base + aDiagOff,
      base + aColPtrOff,
      base + aRowIdxOff,
      base + aValsOff,
      base + lColPtrOff,
      base + lRowIdxOff,
      base + lValsOff,
      base + dValsOff,
      base + bOff,
      base + xOutOff,
      base + wOff,
      base + bPermOff,
      base + xPermOff,
      base + rowHeadOff,
      base + colNextOff,
      base + colPosOff,
    );
  }

  private constructor(
    sessionId: number,
    totalBytes: number,
    exports: EpanetGgmWasmExports,
    n: number,
    aNnz: number,
    permPtr: number,
    aDiagPtr: number,
    aColPtrPtr: number,
    aRowIdxPtr: number,
    aValsPtr: number,
    lColPtrPtr: number,
    lRowIdxPtr: number,
    lValsPtr: number,
    dValsPtr: number,
    bPtr: number,
    xOutPtr: number,
    wPtr: number,
    bPermPtr: number,
    xPermPtr: number,
    rowHeadPtr: number,
    colNextPtr: number,
    colPosPtr: number,
  ) {
    this.sessionId = sessionId;
    this.totalBytes = totalBytes;
    this.exports = exports;
    this.n = n;
    this.aNnz = aNnz;
    this.permPtr = permPtr;
    this.aDiagPtr = aDiagPtr;
    this.aColPtrPtr = aColPtrPtr;
    this.aRowIdxPtr = aRowIdxPtr;
    this.aValsPtr = aValsPtr;
    this.lColPtrPtr = lColPtrPtr;
    this.lRowIdxPtr = lRowIdxPtr;
    this.lValsPtr = lValsPtr;
    this.dValsPtr = dValsPtr;
    this.bPtr = bPtr;
    this.xOutPtr = xOutPtr;
    this.wPtr = wPtr;
    this.bPermPtr = bPermPtr;
    this.xPermPtr = xPermPtr;
    this.rowHeadPtr = rowHeadPtr;
    this.colNextPtr = colNextPtr;
    this.colPosPtr = colPosPtr;
  }

  public solve(plan: SparseLdltPlan, b: Float64Array, xOut: Float64Array): void {
    if (WasmSparseLdltSession.activeOwnerId !== this.sessionId) {
      this.exports.epanet_ensure_workspace(this.totalBytes);
      const i32 = new Int32Array(this.exports.memory.buffer);
      i32.set(plan.perm, this.permPtr >> 2);
      i32.set(plan.aColPtr, this.aColPtrPtr >> 2);
      i32.set(plan.aRowIdx, this.aRowIdxPtr >> 2);
      i32.set(plan.lColPtr, this.lColPtrPtr >> 2);
      i32.set(plan.lRowIdx, this.lRowIdxPtr >> 2);
      WasmSparseLdltSession.activeOwnerId = this.sessionId;
    }

    const f64 = new Float64Array(this.exports.memory.buffer);
    f64.set(plan.aDiag.subarray(0, this.n), this.aDiagPtr >> 3);
    f64.set(plan.aVals.subarray(0, this.aNnz), this.aValsPtr >> 3);
    f64.set(b.subarray(0, this.n), this.bPtr >> 3);

    this.exports.epanet_factorize_and_solve_ldlt(
      this.n,
      this.permPtr,
      this.aDiagPtr,
      this.aColPtrPtr,
      this.aRowIdxPtr,
      this.aValsPtr,
      this.lColPtrPtr,
      this.lRowIdxPtr,
      this.lValsPtr,
      this.dValsPtr,
      this.bPtr,
      this.xOutPtr,
      this.wPtr,
      this.bPermPtr,
      this.xPermPtr,
      this.rowHeadPtr,
      this.colNextPtr,
      this.colPosPtr,
    );

    const outSlice = new Float64Array(this.exports.memory.buffer, this.xOutPtr, this.n);
    xOut.set(outSlice);
  }

  public static runFullGgmLoop(
    plan: SparseLdltPlan,
    params: {
      numLinks: number;
      maxIter: number;
      tolerance: number;
      headlossMode: number;
      viscosity: number;
      refHead: number;
      H: Float64Array;
      qDemand: Float64Array;
      juncElev: Float64Array;
      Q: Float64Array;
      linkJ1: Int32Array;
      linkJ2: Int32Array;
      linkH1Fixed: Float64Array;
      linkH2Fixed: Float64Array;
      linkKind: Int32Array;
      linkLength: Float64Array;
      linkDiam: Float64Array;
      linkEpsM: Float64Array;
      linkRHw: Float64Array;
      linkRCm: Float64Array;
      linkRMinor: Float64Array;
      linkIsCv: Int32Array;
      linkPumpH0: Float64Array;
      linkPumpR: Float64Array;
      linkPumpNu: Float64Array;
      linkPumpKw: Float64Array;
      linkValveType: Int32Array;
      linkValveSet: Float64Array;
    },
  ): { converged: boolean; iterations: number } | null {
    const exports = WasmSparseLdltSession.getExports();
    if (!exports || typeof exports.epanet_run_ggm_loop !== "function") return null;

    const { n, aNnz, lNnz } = plan;
    const m = params.numLinks;
    const align8 = (x: number) => (x + 7) & ~7;
    let off = 0;
    const alloc = (bytes: number) => {
      const p = off;
      off = align8(off + bytes);
      return p;
    };

    const permOff = alloc(n * 4);
    const invPermOff = alloc(n * 4);
    const aColPtrOff = alloc((n + 1) * 4);
    const aRowIdxOff = alloc(aNnz * 4);
    const lColPtrOff = alloc((n + 1) * 4);
    const lRowIdxOff = alloc(lNnz * 4);
    const edgeToAOff = alloc(m * 4);
    const rowHeadOff = alloc(n * 4);
    const colNextOff = alloc(n * 4);
    const colPosOff = alloc(n * 4);

    const aDiagOff = alloc(n * 8);
    const aValsOff = alloc(aNnz * 8);
    const lValsOff = alloc(lNnz * 8);
    const dValsOff = alloc(n * 8);
    const wOff = alloc(n * 8);
    const bPermOff = alloc(n * 8);
    const xPermOff = alloc(n * 8);
    const hOff = alloc(n * 8);
    const hNewOff = alloc(n * 8);
    const rhsOff = alloc(n * 8);
    const qDemOff = alloc(n * 8);
    const jElevOff = alloc(n * 8);

    const qOff = alloc(m * 8);
    const lJ1Off = alloc(m * 4);
    const lJ2Off = alloc(m * 4);
    const lH1FixOff = alloc(m * 8);
    const lH2FixOff = alloc(m * 8);
    const lKindOff = alloc(m * 4);
    const lLenOff = alloc(m * 8);
    const lDiamOff = alloc(m * 8);
    const lEpsOff = alloc(m * 8);
    const lRHwOff = alloc(m * 8);
    const lRCmOff = alloc(m * 8);
    const lRMinOff = alloc(m * 8);
    const lCvOff = alloc(m * 4);
    const lPH0Off = alloc(m * 8);
    const lPROff = alloc(m * 8);
    const lPNuOff = alloc(m * 8);
    const lPKwOff = alloc(m * 8);
    const lVTypeOff = alloc(m * 4);
    const lVSetOff = alloc(m * 8);
    const a11InvOff = alloc(m * 8);
    const pHLossOff = alloc(m * 8);

    const base = exports.epanet_ensure_workspace(off);
    if (base === 0) return null;
    WasmSparseLdltSession.activeOwnerId = 0;

    const i32 = new Int32Array(exports.memory.buffer);
    i32.set(plan.perm, (base + permOff) >> 2);
    i32.set(plan.invPerm, (base + invPermOff) >> 2);
    i32.set(plan.aColPtr, (base + aColPtrOff) >> 2);
    i32.set(plan.aRowIdx, (base + aRowIdxOff) >> 2);
    i32.set(plan.lColPtr, (base + lColPtrOff) >> 2);
    i32.set(plan.lRowIdx, (base + lRowIdxOff) >> 2);
    i32.set(plan.edgeToAValIdx, (base + edgeToAOff) >> 2);
    i32.set(params.linkJ1, (base + lJ1Off) >> 2);
    i32.set(params.linkJ2, (base + lJ2Off) >> 2);
    i32.set(params.linkKind, (base + lKindOff) >> 2);
    i32.set(params.linkIsCv, (base + lCvOff) >> 2);
    i32.set(params.linkValveType, (base + lVTypeOff) >> 2);

    const f64 = new Float64Array(exports.memory.buffer);
    f64.set(params.H, (base + hOff) >> 3);
    f64.set(params.qDemand, (base + qDemOff) >> 3);
    f64.set(params.juncElev, (base + jElevOff) >> 3);
    f64.set(params.Q, (base + qOff) >> 3);
    f64.set(params.linkH1Fixed, (base + lH1FixOff) >> 3);
    f64.set(params.linkH2Fixed, (base + lH2FixOff) >> 3);
    f64.set(params.linkLength, (base + lLenOff) >> 3);
    f64.set(params.linkDiam, (base + lDiamOff) >> 3);
    f64.set(params.linkEpsM, (base + lEpsOff) >> 3);
    f64.set(params.linkRHw, (base + lRHwOff) >> 3);
    f64.set(params.linkRCm, (base + lRCmOff) >> 3);
    f64.set(params.linkRMinor, (base + lRMinOff) >> 3);
    f64.set(params.linkPumpH0, (base + lPH0Off) >> 3);
    f64.set(params.linkPumpR, (base + lPROff) >> 3);
    f64.set(params.linkPumpNu, (base + lPNuOff) >> 3);
    f64.set(params.linkPumpKw, (base + lPKwOff) >> 3);
    f64.set(params.linkValveSet, (base + lVSetOff) >> 3);

    const resCode = exports.epanet_run_ggm_loop(
      n,
      m,
      params.maxIter,
      params.tolerance,
      params.headlossMode,
      params.viscosity,
      params.refHead,
      base + permOff,
      base + aDiagOff,
      base + aColPtrOff,
      base + aRowIdxOff,
      base + aValsOff,
      base + lColPtrOff,
      base + lRowIdxOff,
      base + lValsOff,
      base + dValsOff,
      base + wOff,
      base + bPermOff,
      base + xPermOff,
      base + rowHeadOff,
      base + colNextOff,
      base + colPosOff,
      base + invPermOff,
      base + edgeToAOff,
      base + hOff,
      base + hNewOff,
      base + rhsOff,
      base + qDemOff,
      base + jElevOff,
      base + qOff,
      base + lJ1Off,
      base + lJ2Off,
      base + lH1FixOff,
      base + lH2FixOff,
      base + lKindOff,
      base + lLenOff,
      base + lDiamOff,
      base + lEpsOff,
      base + lRHwOff,
      base + lRCmOff,
      base + lRMinOff,
      base + lCvOff,
      base + lPH0Off,
      base + lPROff,
      base + lPNuOff,
      base + lPKwOff,
      base + lVTypeOff,
      base + lVSetOff,
      base + a11InvOff,
      base + pHLossOff,
    );

    const outF64 = new Float64Array(exports.memory.buffer);
    params.H.set(outF64.subarray((base + hOff) >> 3, ((base + hOff) >> 3) + n));
    params.Q.set(outF64.subarray((base + qOff) >> 3, ((base + qOff) >> 3) + m));
    return { converged: resCode > 0, iterations: Math.abs(resCode) };
  }

  public static runMocInterior(
    nReaches: number,
    B: number,
    R: number,
    vaporHead: number,
    hPrev: Float64Array,
    qPrev: Float64Array,
    hNext: Float64Array,
    qNext: Float64Array,
  ): boolean {
    const exports = WasmSparseLdltSession.getExports();
    if (!exports || typeof exports.epanet_moc_step_interior !== "function") return false;
    const len = nReaches + 1;
    const bytes = len * 8 * 4;
    const base = exports.epanet_ensure_workspace(bytes);
    if (base === 0) return false;
    WasmSparseLdltSession.activeOwnerId = 0;

    const hPrevPtr = base;
    const qPrevPtr = base + len * 8;
    const hNextPtr = base + len * 16;
    const qNextPtr = base + len * 24;

    const f64 = new Float64Array(exports.memory.buffer);
    f64.set(hPrev.subarray(0, len), hPrevPtr >> 3);
    f64.set(qPrev.subarray(0, len), qPrevPtr >> 3);

    const cav = exports.epanet_moc_step_interior(nReaches, B, R, vaporHead, hPrevPtr, qPrevPtr, hNextPtr, qNextPtr);
    const outView = new Float64Array(exports.memory.buffer);
    hNext.set(outView.subarray((hNextPtr >> 3) + 1, (hNextPtr >> 3) + nReaches), 1);
    qNext.set(outView.subarray((qNextPtr >> 3) + 1, (qNextPtr >> 3) + nReaches), 1);
    return cav !== 0;
  }

  public static runWqDecay(conc: Float64Array, kTotal: Float64Array, dtSec: number): boolean {
    const exports = WasmSparseLdltSession.getExports();
    if (!exports || typeof exports.epanet_wq_decay_step !== "function") return false;
    const count = conc.length;
    const base = exports.epanet_ensure_workspace(count * 16);
    if (base === 0) return false;
    WasmSparseLdltSession.activeOwnerId = 0;
    const cPtr = base;
    const kPtr = base + count * 8;
    const f64 = new Float64Array(exports.memory.buffer);
    f64.set(conc, cPtr >> 3);
    f64.set(kTotal, kPtr >> 3);
    exports.epanet_wq_decay_step(count, cPtr, kPtr, dtSec);
    conc.set(new Float64Array(exports.memory.buffer, cPtr, count));
    return true;
  }
}
