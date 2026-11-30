// SPDX-License-Identifier: AGPL-3.0-or-later

import { computeAmdOrdering, sparseLuAnalyze, sparseLuSolve, SparseTripletBuilder } from "@modelscript/runtime";
import type { BranchRecord, BusRecord, LoadRecord, PsseCase } from "../types.js";
import { extractPowerFlowNetlist } from "./powerflow-netlist.js";

export interface WardEquivalentResult {
  reducedCase: PsseCase;
  retainedBusCount: number;
  eliminatedBusCount: number;
  equivalentBranchCount: number;
}

/**
 * Performs Ward (Kron) static network equivalencing on a `PsseCase`,
 * eliminating all buses not in `retainedBuses` while preserving boundary
 * nodal admittance couplings and equivalent power injections.
 */
export function reduceNetworkEquivalent(psseCase: PsseCase, retainedBuses: number[]): WardEquivalentResult {
  const retainedSet = new Set(retainedBuses);
  const netlist = extractPowerFlowNetlist(psseCase);
  const N = netlist.nBuses;

  const rIndices: number[] = [];
  const eIndices: number[] = [];
  for (let idx = 0; idx < N; idx++) {
    const bNum = netlist.busNumbers[idx]!;
    if (retainedSet.has(bNum)) rIndices.push(idx);
    else eIndices.push(idx);
  }

  const nR = rIndices.length;
  const nE = eIndices.length;

  // Build dense complex Ybus sub-blocks (for moderate external subsystems)
  const getY = (row: number, col: number): [number, number] => [
    netlist.ybus.g.get(row)?.get(col) ?? 0,
    netlist.ybus.b.get(row)?.get(col) ?? 0,
  ];

  // Start with reduced case containing retained buses and existing retained equipment
  const buses = new Map<number, BusRecord>();
  for (const bNum of retainedBuses) {
    const b = psseCase.buses.get(bNum);
    if (b) buses.set(bNum, { ...b });
  }

  const loads: LoadRecord[] = psseCase.loads.filter((l) => retainedSet.has(l.i)).map((l) => ({ ...l }));

  const branches: BranchRecord[] = psseCase.branches
    .filter((br) => retainedSet.has(br.i) && retainedSet.has(Math.abs(br.j)))
    .map((br) => ({ ...br }));

  const fixedShunts = psseCase.fixedShunts.filter((s) => retainedSet.has(s.i)).map((s) => ({ ...s }));
  const retainedTransformers = psseCase.transformers
    .filter((t) => retainedSet.has(t.i) && retainedSet.has(t.j) && (!t.k || retainedSet.has(t.k)))
    .map((t) => ({ ...t }));
  const retainedSwitchedShunts = psseCase.switchedShunts.filter((s) => retainedSet.has(s.i)).map((s) => ({ ...s }));
  const retainedGenerators = psseCase.generators.filter((g) => retainedSet.has(g.i)).map((g) => ({ ...g }));
  const sbaseMva = psseCase.header.sbase > 0 ? psseCase.header.sbase : 100.0;

  let equivalentBranchCount = 0;

  if (nE > 0 && nR > 0) {
    // Extract retained-only equipment Ybus so we subtract both retained branches, 2W/3W transformers, and shunts
    const retainedOnlyCase: PsseCase = {
      ...psseCase,
      buses,
      loads: [],
      fixedShunts: fixedShunts.map((s) => ({ ...s })),
      generators: retainedGenerators,
      branches: branches.map((b) => ({ ...b })),
      transformers: retainedTransformers.map((t) => ({ ...t })),
      switchedShunts: retainedSwitchedShunts.map((s) => ({ ...s })),
    };
    const retainedNetlist = extractPowerFlowNetlist(retainedOnlyCase);
    const getRetY = (row: number, col: number): [number, number] => [
      retainedNetlist.ybus.g.get(row)?.get(col) ?? 0.0,
      retainedNetlist.ybus.b.get(row)?.get(col) ?? 0.0,
    ];
    const retIdxByR = new Int32Array(nR);
    for (let i = 0; i < nR; i++) {
      const busNum = netlist.busNumbers[rIndices[i]!]!;
      retIdxByR[i] = retainedNetlist.busIndices.get(busNum) ?? -1;
    }

    // Build sparse 2*nE x 2*nE system for Y_EE and factorize once via AMD + sparse LU
    const dimE = 2 * nE;
    const eLocalMap = new Map<number, number>();
    for (let a = 0; a < nE; a++) eLocalMap.set(eIndices[a]!, a);

    const builder = new SparseTripletBuilder(dimE, dimE);
    const diagMagEE = new Float64Array(nE);
    for (let a = 0; a < nE; a++) {
      const origRow = eIndices[a]!;
      const gRow = netlist.ybus.g.get(origRow);
      const bRow = netlist.ybus.b.get(origRow);
      if (gRow) {
        for (const [origCol, g] of gRow) {
          const b = eLocalMap.get(origCol);
          if (b !== undefined && g !== 0) {
            builder.add(2 * a, 2 * b, g);
            builder.add(2 * a + 1, 2 * b + 1, g);
            if (a === b) diagMagEE[a] = diagMagEE[a]! + Math.abs(g);
          }
        }
      }
      if (bRow) {
        for (const [origCol, bVal] of bRow) {
          const b = eLocalMap.get(origCol);
          if (b !== undefined && bVal !== 0) {
            builder.add(2 * a, 2 * b + 1, -bVal);
            builder.add(2 * a + 1, 2 * b, bVal);
            if (a === b) diagMagEE[a] = diagMagEE[a]! + Math.abs(bVal);
          }
        }
      }
      if (diagMagEE[a]! < 1e-12) {
        builder.add(2 * a, 2 * a, 1e-9);
        builder.add(2 * a + 1, 2 * a + 1, 1e-9);
      }
    }

    const ccsEE = builder.toCCS();
    const permEE = computeAmdOrdering(ccsEE);
    const luEE = sparseLuAnalyze(ccsEE, { colPerm: permEE, allowPerturbation: true });

    const deltaDiagG = new Float64Array(nR);
    const deltaDiagB = new Float64Array(nR);
    const stampedOffDiagSumG = new Float64Array(nR);
    const stampedOffDiagSumB = new Float64Array(nR);

    if (luEE) {
      // Solve Y_EE * X_j = Y_ER[:, j] for each retained column j
      for (let j = 0; j < nR; j++) {
        const rhsR = new Float64Array(dimE);
        for (let a = 0; a < nE; a++) {
          const [g, bVal] = getY(eIndices[a]!, rIndices[j]!);
          rhsR[2 * a] = g;
          rhsR[2 * a + 1] = bVal;
        }

        const xCol = sparseLuSolve(luEE, rhsR);

        // Diagonal deltaY_jj = (Y_RR - Y_RE * Y_EE^-1 * Y_ER)_jj - Y_retainedOnly_jj
        let redGjj = 0.0;
        let redBjj = 0.0;
        for (let a = 0; a < nE; a++) {
          const [gRe, bRe] = getY(rIndices[j]!, eIndices[a]!);
          if (gRe === 0 && bRe === 0) continue;
          const xr = xCol[2 * a]!;
          const xi = xCol[2 * a + 1]!;
          redGjj += gRe * xr - bRe * xi;
          redBjj += gRe * xi + bRe * xr;
        }
        const [yRrGjj, yRrBjj] = getY(rIndices[j]!, rIndices[j]!);
        const rjRet = retIdxByR[j]!;
        const [yRetGjj, yRetBjj] = rjRet >= 0 ? getRetY(rjRet, rjRet) : [0.0, 0.0];
        deltaDiagG[j] = yRrGjj - redGjj - yRetGjj;
        deltaDiagB[j] = yRrBjj - redBjj - yRetBjj;

        // Off-diagonal deltaY_ij = (Y_RR - Y_RE * Y_EE^-1 * Y_ER)_ij - Y_retainedOnly_ij
        for (let i = j + 1; i < nR; i++) {
          let redGij = 0.0;
          let redBij = 0.0;
          for (let a = 0; a < nE; a++) {
            const [gRe, bRe] = getY(rIndices[i]!, eIndices[a]!);
            if (gRe === 0 && bRe === 0) continue;
            const xr = xCol[2 * a]!;
            const xi = xCol[2 * a + 1]!;
            redGij += gRe * xr - bRe * xi;
            redBij += gRe * xi + bRe * xr;
          }
          const [yRrGij, yRrBij] = getY(rIndices[i]!, rIndices[j]!);
          const riRet = retIdxByR[i]!;
          const [yRetGij, yRetBij] = riRet >= 0 && rjRet >= 0 ? getRetY(riRet, rjRet) : [0.0, 0.0];
          const deltaG = yRrGij - redGij - yRetGij;
          const deltaB = yRrBij - redBij - yRetBij;

          if (Math.hypot(deltaG, deltaB) > 1e-8) {
            const busI = netlist.busNumbers[rIndices[i]!]!;
            const busJ = netlist.busNumbers[rIndices[j]!]!;
            const denom = deltaG * deltaG + deltaB * deltaB;
            if (denom > 1e-14) {
              // Off-diagonal stamp of pi branch is -y_ser = deltaY_ij => y_ser = -deltaY_ij
              const rEq = -deltaG / denom;
              const xEq = deltaB / denom;
              branches.push({
                i: busI,
                j: busJ,
                ckt: "EQ",
                r: rEq,
                x: xEq,
                b: 0,
                rateA: 9999,
                rateB: 9999,
                rateC: 9999,
                gi: 0,
                bi: 0,
                gj: 0,
                bj: 0,
                st: 1,
                met: 1,
                len: 0,
              });
              equivalentBranchCount++;
              stampedOffDiagSumG[i] = stampedOffDiagSumG[i]! + deltaG;
              stampedOffDiagSumB[i] = stampedOffDiagSumB[i]! + deltaB;
              stampedOffDiagSumG[j] = stampedOffDiagSumG[j]! + deltaG;
              stampedOffDiagSumB[j] = stampedOffDiagSumB[j]! + deltaB;
            }
          }
        }
      }

      // Exact Kron-to-pi boundary shunt: deltaY_{ii,shunt} = deltaY_ii + sum_{j != i} deltaY_ij
      for (let i = 0; i < nR; i++) {
        const shuntG = deltaDiagG[i]! + stampedOffDiagSumG[i]!;
        const shuntB = deltaDiagB[i]! + stampedOffDiagSumB[i]!;
        if (Math.hypot(shuntG, shuntB) > 1e-8) {
          const busI = netlist.busNumbers[rIndices[i]!]!;
          fixedShunts.push({
            i: busI,
            id: "EQ",
            status: 1,
            gl: shuntG * sbaseMva,
            bl: shuntB * sbaseMva,
          });
        }
      }

      // Redistribute eliminated external bus injections: I_eq_R = -Y_RE * Y_EE^-1 * I_E
      const rhsI = new Float64Array(dimE);
      for (let a = 0; a < nE; a++) {
        const eIdx = eIndices[a]!;
        const vm = Math.max(0.1, netlist.vMagPu[eIdx] ?? 1.0);
        const va = netlist.vAngRad[eIdx] ?? 0.0;
        const vr = vm * Math.cos(va);
        const vi = vm * Math.sin(va);
        const v2 = vr * vr + vi * vi;
        const pPu = (netlist.pNetMw[eIdx] ?? 0) / sbaseMva;
        const qPu = (netlist.qNetMvar[eIdx] ?? 0) / sbaseMva;
        rhsI[2 * a] = (pPu * vr + qPu * vi) / v2;
        rhsI[2 * a + 1] = (pPu * vi - qPu * vr) / v2;
      }
      const xI = sparseLuSolve(luEE, rhsI);
      for (let i = 0; i < nR; i++) {
        const rIdx = rIndices[i]!;
        let irEq = 0;
        let iiEq = 0;
        for (let a = 0; a < nE; a++) {
          const [gRe, bRe] = getY(rIdx, eIndices[a]!);
          if (gRe === 0 && bRe === 0) continue;
          const xr = xI[2 * a]!;
          const xi = xI[2 * a + 1]!;
          irEq -= gRe * xr - bRe * xi;
          iiEq -= gRe * xi + bRe * xr;
        }
        if (Math.hypot(irEq, iiEq) > 1e-6) {
          const vm = Math.max(0.1, netlist.vMagPu[rIdx] ?? 1.0);
          const va = netlist.vAngRad[rIdx] ?? 0.0;
          const vr = vm * Math.cos(va);
          const vi = vm * Math.sin(va);
          const pEqMw = (vr * irEq + vi * iiEq) * sbaseMva;
          const qEqMvar = (vi * irEq - vr * iiEq) * sbaseMva;
          loads.push({
            i: netlist.busNumbers[rIdx]!,
            id: "EQ",
            status: 1,
            area: 1,
            zone: 1,
            pl: -pEqMw,
            ql: -qEqMvar,
            ip: 0,
            iq: 0,
            yp: 0,
            yq: 0,
            owner: 1,
            scale: 0,
            intrct: 0,
          });
        }
      }
    }
  }

  const reducedCase: PsseCase = {
    ...psseCase,
    title1: `${psseCase.title1 || "PSS/E CASE"} (WARD EQUIV ${nR} BUSES)`,
    buses,
    loads,
    fixedShunts,
    generators: retainedGenerators,
    branches,
    transformers: retainedTransformers,
    switchedShunts: retainedSwitchedShunts,
  };

  return {
    reducedCase,
    retainedBusCount: nR,
    eliminatedBusCount: nE,
    equivalentBranchCount,
  };
}

/**
 * Computes the Kron-reduced multi-port boundary admittance matrix Y_eq = Y_RR - Y_RE * Y_EE^-1 * Y_ER
 * for the specified boundary buses, including generator subtransient admittances and optional
 * active fault shunt admittance, returning a `MultiPortBoundaryEquivalent` for hybrid TS-EMT coupling.
 */
export function computeMultiPortThevenin(
  psseCase: PsseCase,
  boundaryBuses: number[],
  options?: {
    topologyVersion?: number | undefined;
    extraBusShuntsPu?: Map<number, { g: number; b: number }> | undefined;
    includeGenSubtransient?: boolean | undefined;
    zeroSeqScale?: number | undefined;
  },
): import("@modelscript/exchange").MultiPortBoundaryEquivalent {
  const netlist = extractPowerFlowNetlist(psseCase);
  const N = netlist.nBuses;
  const sbaseMva = psseCase.header.sbase > 0 ? psseCase.header.sbase : 100.0;
  const includeGen = options?.includeGenSubtransient ?? true;
  const zeroSeqScale = options?.zeroSeqScale ?? 1.0 / 3.0; // Z0 ≈ 3 * Z1 => Y0 ≈ Y1 / 3

  // Map requested boundary buses to internal netlist indices (preserving order)
  const rIndices: number[] = [];
  const validBusIds: string[] = [];
  const baseKvLL: number[] = [];
  const retainedSet = new Set<number>();
  for (const bNum of boundaryBuses) {
    const idx = netlist.busIndices.get(bNum);
    if (idx !== undefined && !retainedSet.has(idx)) {
      retainedSet.add(idx);
      rIndices.push(idx);
      validBusIds.push(String(bNum));
      const bus = psseCase.buses.get(bNum);
      baseKvLL.push(bus && bus.baseKv > 0 ? bus.baseKv : 230.0);
    }
  }

  const eIndices: number[] = [];
  for (let idx = 0; idx < N; idx++) {
    if (!retainedSet.has(idx)) eIndices.push(idx);
  }

  const nR = rIndices.length;
  const nE = eIndices.length;

  // Precompute generator subtransient diagonal admittances (Y_gen = 1 / (r + j x''))
  const genShuntG = new Float64Array(N);
  const genShuntB = new Float64Array(N);
  if (includeGen) {
    for (const gen of psseCase.generators) {
      if (gen.stat === 0) continue;
      const bIdx = netlist.busIndices.get(gen.i);
      if (bIdx === undefined) continue;
      const mbase = gen.mbase > 0 ? gen.mbase : sbaseMva;
      const rPu = (gen.zr > 0 ? gen.zr : 0.003) * (sbaseMva / mbase);
      const xPu = (gen.zx > 0 ? gen.zx : 0.2) * (sbaseMva / mbase);
      const denom = rPu * rPu + xPu * xPu;
      if (denom > 1e-12) {
        genShuntG[bIdx] = genShuntG[bIdx]! + rPu / denom;
        genShuntB[bIdx] = genShuntB[bIdx]! - xPu / denom;
      }
    }
  }

  const getY = (row: number, col: number): [number, number] => {
    let g = netlist.ybus.g.get(row)?.get(col) ?? 0.0;
    let b = netlist.ybus.b.get(row)?.get(col) ?? 0.0;
    if (row === col) {
      g += genShuntG[row]!;
      b += genShuntB[row]!;
      const bNum = netlist.busNumbers[row]!;
      const extra = options?.extraBusShuntsPu?.get(bNum);
      if (extra) {
        g += extra.g;
        b += extra.b;
      }
    }
    return [g, b];
  };

  // Initialize Y_eq = Y_RR
  const yEqPos: Array<{ re: number; im: number }> = new Array(nR * nR);
  for (let i = 0; i < nR; i++) {
    for (let j = 0; j < nR; j++) {
      const [g, b] = getY(rIndices[i]!, rIndices[j]!);
      yEqPos[i * nR + j] = { re: g, im: b };
    }
  }

  // Apply Sparse Kron reduction: Y_eq = Y_RR - Y_RE * Y_EE^-1 * Y_ER (O(nnz) memory for 2k-70k bus grids)
  if (nE > 0 && nR > 0) {
    const dimE = 2 * nE;
    const busToEIdx = new Map<number, number>();
    for (let a = 0; a < nE; a++) busToEIdx.set(eIndices[a]!, a);

    const builder = new SparseTripletBuilder(dimE, dimE);
    for (let a = 0; a < nE; a++) {
      const origRow = eIndices[a]!;
      const gRow = netlist.ybus.g.get(origRow);
      const bRow = netlist.ybus.b.get(origRow);
      const cols = new Set<number>();
      if (gRow) for (const col of gRow.keys()) cols.add(col);
      if (bRow) for (const col of bRow.keys()) cols.add(col);
      cols.add(origRow);

      let diagG = 0.0;
      let diagB = 0.0;
      for (const origCol of cols) {
        const c = busToEIdx.get(origCol);
        if (c === undefined) continue;
        const [g, b] = getY(origRow, origCol);
        if (origRow === origCol) {
          diagG = g;
          diagB = b;
        }
        if (g !== 0) {
          builder.add(2 * a, 2 * c, g);
          builder.add(2 * a + 1, 2 * c + 1, g);
        }
        if (b !== 0) {
          builder.add(2 * a, 2 * c + 1, -b);
          builder.add(2 * a + 1, 2 * c, b);
        }
      }
      if (Math.abs(diagG) < 1e-12 && Math.abs(diagB) < 1e-12) {
        builder.add(2 * a, 2 * a, 1e-6);
        builder.add(2 * a + 1, 2 * a + 1, 1e-6);
      }
    }

    const ccs = builder.toCCS();
    const perm = computeAmdOrdering(ccs);
    const factors = sparseLuAnalyze(ccs, { colPerm: perm, allowPerturbation: true });
    if (factors) {
      for (let j = 0; j < nR; j++) {
        const rhsCol = new Float64Array(dimE);
        const origCol = rIndices[j]!;
        const gRow = netlist.ybus.g.get(origCol);
        const bRow = netlist.ybus.b.get(origCol);
        const neigh = new Set<number>();
        if (gRow) for (const nb of gRow.keys()) neigh.add(nb);
        if (bRow) for (const nb of bRow.keys()) neigh.add(nb);
        for (const nb of neigh) {
          const a = busToEIdx.get(nb);
          if (a === undefined) continue;
          const [gEr, bEr] = getY(nb, origCol);
          rhsCol[2 * a] = gEr;
          rhsCol[2 * a + 1] = bEr;
        }
        const sol = sparseLuSolve(factors, rhsCol);
        for (let i = 0; i < nR; i++) {
          const origRowI = rIndices[i]!;
          const gRowI = netlist.ybus.g.get(origRowI);
          const bRowI = netlist.ybus.b.get(origRowI);
          const neighI = new Set<number>();
          if (gRowI) for (const nb of gRowI.keys()) neighI.add(nb);
          if (bRowI) for (const nb of bRowI.keys()) neighI.add(nb);
          let deltaG = 0.0;
          let deltaB = 0.0;
          for (const nb of neighI) {
            const a = busToEIdx.get(nb);
            if (a === undefined) continue;
            const [gRe, bRe] = getY(origRowI, nb);
            const xr = sol[2 * a]!;
            const xi = sol[2 * a + 1]!;
            deltaG += gRe * xr - bRe * xi;
            deltaB += gRe * xi + bRe * xr;
          }
          const cell = yEqPos[i * nR + j]!;
          cell.re -= deltaG;
          cell.im -= deltaB;
        }
      }
    }
  }

  const yEqNeg = yEqPos.map((c) => ({ re: c.re, im: c.im }));
  const yEqZero = yEqPos.map((c) => ({ re: c.re * zeroSeqScale, im: c.im * zeroSeqScale }));

  return {
    busIds: validBusIds,
    yEqPos,
    yEqNeg,
    yEqZero,
    baseKvLL,
    baseMva: sbaseMva,
    topologyVersion: options?.topologyVersion ?? 0,
  };
}

/**
 * Performs a sparse multi-frequency Kron-reduced driving-point admittance scan Y_eq(j * 2 * pi * f)
 * in Siemens at `boundaryBusNumber` over `freqGridHz`, scaling inductive reactances and
 * capacitive susceptances linearly with frequency (w / w_0) to capture external grid
 * harmonic resonances for FDNE Vector Fitting (O(nnz) memory for large grids).
 */
export function scanExternalNetworkAdmittance(
  psseCase: PsseCase,
  boundaryBusNumber: number,
  freqGridHz: number[],
  options?: {
    extraBusShuntsPu?: Map<number, { g: number; b: number }> | undefined;
    includeGenSubtransient?: boolean | undefined;
  },
): Array<{ freqHz: number; ySiemens: { re: number; im: number } }> {
  const netlist = extractPowerFlowNetlist(psseCase);
  const bIdx = netlist.busIndices.get(boundaryBusNumber);
  if (bIdx === undefined || freqGridHz.length === 0) return [];

  const N = netlist.nBuses;
  const f0 = psseCase.header.basfrq > 0 ? psseCase.header.basfrq : 60.0;
  const sbaseMva = psseCase.header.sbase > 0 ? psseCase.header.sbase : 100.0;
  const busRec = psseCase.buses.get(boundaryBusNumber);
  const baseKv = busRec && busRec.baseKv > 0 ? busRec.baseKv : 230.0;
  const yBaseS = sbaseMva / (baseKv * baseKv);
  const includeGen = options?.includeGenSubtransient ?? true;

  const busToEIdx = new Map<number, number>();
  let nE = 0;
  for (let i = 0; i < N; i++) {
    if (i !== bIdx) busToEIdx.set(i, nE++);
  }
  const dimE = 2 * nE;

  // Pre-index active elements to avoid Map lookups inside frequency loop
  const activeBranches: Array<{ i: number; j: number; r: number; x: number; b: number }> = [];
  for (const br of psseCase.branches) {
    if (br.st === 0) continue;
    const i = netlist.busIndices.get(br.i);
    const j = netlist.busIndices.get(Math.abs(br.j));
    if (i !== undefined && j !== undefined) {
      activeBranches.push({ i, j, r: br.r, x: br.x, b: br.b });
    }
  }
  const activeTfs: Array<{
    i: number;
    j: number;
    k?: number;
    r12: number;
    x12: number;
    r23: number;
    x23: number;
    r31: number;
    x31: number;
    t1: number;
    t2: number;
    t3: number;
    ang1Rad: number;
  }> = [];
  const normTap = (busNum: number, cw: number, windv: number, nomv: number): number => {
    const baseKv = psseCase.buses.get(busNum)?.baseKv ?? 1.0;
    if (cw === 2) return baseKv > 0 ? (windv || baseKv) / baseKv : 1.0;
    if (cw === 3 && nomv > 0 && baseKv > 0) return (windv || 1.0) * (nomv / baseKv);
    return windv || 1.0;
  };
  for (const tf of psseCase.transformers) {
    if (tf.stat === 0) continue;
    const i = netlist.busIndices.get(tf.i);
    const j = netlist.busIndices.get(tf.j);
    if (i === undefined || j === undefined) continue;
    const cw = tf.cw || 1;
    const cz = tf.cz ?? 1;
    const sb12 = tf.sbase12 > 0 ? tf.sbase12 : sbaseMva;
    const zScale12 = cz === 2 ? sbaseMva / sb12 : 1.0;
    const t1 = normTap(tf.i, cw, tf.windv1, tf.nomv1);
    const t2 = normTap(tf.j, cw, tf.windv2, tf.nomv2);
    const ang1Rad = ((tf.ang1 || 0) * Math.PI) / 180.0;
    if (tf.k > 0) {
      const k = netlist.busIndices.get(tf.k);
      if (k !== undefined) {
        const sb23 = (tf.sbase23 ?? sb12) > 0 ? (tf.sbase23 ?? sb12) : sbaseMva;
        const sb31 = (tf.sbase31 ?? sb12) > 0 ? (tf.sbase31 ?? sb12) : sbaseMva;
        const zScale23 = cz === 2 ? sbaseMva / sb23 : 1.0;
        const zScale31 = cz === 2 ? sbaseMva / sb31 : 1.0;
        const t3 = normTap(tf.k, cw, tf.windv3 ?? 1.0, tf.nomv3 ?? 0.0);
        activeTfs.push({
          i,
          j,
          k,
          r12: tf.r12 * zScale12,
          x12: tf.x12 * zScale12,
          r23: (tf.r23 ?? 0) * zScale23,
          x23: (tf.x23 ?? 0.05) * zScale23,
          r31: (tf.r31 ?? 0) * zScale31,
          x31: (tf.x31 ?? 0.05) * zScale31,
          t1,
          t2,
          t3,
          ang1Rad,
        });
        continue;
      }
    }
    activeTfs.push({
      i,
      j,
      r12: tf.r12 * zScale12,
      x12: tf.x12 * zScale12,
      r23: 0,
      x23: 0,
      r31: 0,
      x31: 0,
      t1,
      t2,
      t3: 1.0,
      ang1Rad,
    });
  }
  const activeGens: Array<{ i: number; rPu: number; xPu: number }> = [];
  if (includeGen) {
    for (const gen of psseCase.generators) {
      if (gen.stat === 0) continue;
      const i = netlist.busIndices.get(gen.i);
      if (i === undefined) continue;
      const mbase = gen.mbase > 0 ? gen.mbase : sbaseMva;
      activeGens.push({
        i,
        rPu: (gen.zr > 0 ? gen.zr : 0.003) * (sbaseMva / mbase),
        xPu: (gen.zx > 0 ? gen.zx : 0.2) * (sbaseMva / mbase),
      });
    }
  }

  let cachedPerm: Int32Array | null = null;
  const results: Array<{ freqHz: number; ySiemens: { re: number; im: number } }> = [];

  for (const freqHz of freqGridHz) {
    const h = Math.max(0.05, freqHz / f0);
    let yPortG = 0.0;
    let yPortB = 0.0;
    const rhsRe = new Float64Array(nE);
    const rhsIm = new Float64Array(nE);
    const diagMag = new Float64Array(nE);
    const builder = nE > 0 ? new SparseTripletBuilder(dimE, dimE) : null;

    const stampEE = (a: number, c: number, g: number, b: number) => {
      if (!builder) return;
      if (g !== 0) {
        builder.add(2 * a, 2 * c, g);
        builder.add(2 * a + 1, 2 * c + 1, g);
      }
      if (b !== 0) {
        builder.add(2 * a, 2 * c + 1, -b);
        builder.add(2 * a + 1, 2 * c, b);
      }
      if (a === c) diagMag[a] = diagMag[a]! + Math.abs(g) + Math.abs(b);
    };

    const stampTerminal = (busIdx: number, g: number, b: number) => {
      if (busIdx === bIdx) {
        yPortG += g;
        yPortB += b;
      } else {
        const eb = busToEIdx.get(busIdx);
        if (eb !== undefined) stampEE(eb, eb, g, b);
      }
    };

    const stampTwoTerminal = (i: number, j: number, g: number, b: number, bShuntHalf: number) => {
      const ei = busToEIdx.get(i);
      const ej = busToEIdx.get(j);
      stampTerminal(i, g, b + bShuntHalf);
      stampTerminal(j, g, b + bShuntHalf);
      if (ei !== undefined && ej !== undefined) {
        stampEE(ei, ej, -g, -b);
        stampEE(ej, ei, -g, -b);
      } else if (ei !== undefined && j === bIdx) {
        rhsRe[ei] = rhsRe[ei]! - g;
        rhsIm[ei] = rhsIm[ei]! - b;
      } else if (ej !== undefined && i === bIdx) {
        rhsRe[ej] = rhsRe[ej]! - g;
        rhsIm[ej] = rhsIm[ej]! - b;
      }
    };

    const stampTwoPort = (
      i: number,
      j: number,
      g11: number,
      b11: number,
      g22: number,
      b22: number,
      g12: number,
      b12: number,
      g21: number,
      b21: number,
    ) => {
      stampTerminal(i, g11, b11);
      stampTerminal(j, g22, b22);
      const ei = busToEIdx.get(i);
      const ej = busToEIdx.get(j);
      if (ei !== undefined && ej !== undefined) {
        stampEE(ei, ej, g12, b12);
        stampEE(ej, ei, g21, b21);
      } else if (ei !== undefined && j === bIdx) {
        rhsRe[ei] = rhsRe[ei]! + g12;
        rhsIm[ei] = rhsIm[ei]! + b12;
      } else if (ej !== undefined && i === bIdx) {
        rhsRe[ej] = rhsRe[ej]! + g21;
        rhsIm[ej] = rhsIm[ej]! + b21;
      }
    };

    for (const br of activeBranches) {
      const r = br.r;
      const x = br.x * h;
      const denom = r * r + x * x;
      if (denom > 1e-12) {
        stampTwoTerminal(br.i, br.j, r / denom, -x / denom, 0.5 * br.b * h);
      }
    }
    for (const tf of activeTfs) {
      if (tf.k !== undefined) {
        const z1r = 0.5 * (tf.r12 + tf.r31 - tf.r23);
        const z1x = 0.5 * (tf.x12 + tf.x31 - tf.x23) * h;
        const z2r = 0.5 * (tf.r12 + tf.r23 - tf.r31);
        const z2x = 0.5 * (tf.x12 + tf.x23 - tf.x31) * h;
        const z3r = 0.5 * (tf.r23 + tf.r31 - tf.r12);
        const z3x = 0.5 * (tf.x23 + tf.x31 - tf.x12) * h;
        const invZ = (zr: number, zx: number): [number, number] => {
          const d = zr * zr + zx * zx;
          return d > 1e-12 ? [zr / d, -zx / d] : [0.0, -1e4];
        };
        const [g1, b1] = invZ(z1r, z1x);
        const [g2, b2] = invZ(z2r, z2x);
        const [g3, b3] = invZ(z3r, z3x);
        const g1n = g1 / (tf.t1 * tf.t1);
        const b1n = b1 / (tf.t1 * tf.t1);
        const g2n = g2 / (tf.t2 * tf.t2);
        const b2n = b2 / (tf.t2 * tf.t2);
        const g3n = g3 / (tf.t3 * tf.t3);
        const b3n = b3 / (tf.t3 * tf.t3);
        const gs = g1n + g2n + g3n;
        const bs = b1n + b2n + b3n;
        const ds = gs * gs + bs * bs;
        if (ds > 1e-12) {
          const pairY = (ga: number, ba: number, gb: number, bb: number): [number, number] => {
            const nr = ga * gb - ba * bb;
            const ni = ga * bb + ba * gb;
            return [(nr * gs + ni * bs) / ds, (ni * gs - nr * bs) / ds];
          };
          const [g12, b12] = pairY(g1n, b1n, g2n, b2n);
          const [g23, b23] = pairY(g2n, b2n, g3n, b3n);
          const [g31, b31] = pairY(g3n, b3n, g1n, b1n);
          stampTwoTerminal(tf.i, tf.j, g12, b12, 0.0);
          stampTwoTerminal(tf.j, tf.k, g23, b23, 0.0);
          stampTwoTerminal(tf.k, tf.i, g31, b31, 0.0);
        }
        continue;
      }
      const r = tf.r12;
      const x = tf.x12 * h;
      const denom = r * r + x * x;
      if (denom > 1e-12) {
        const g = r / denom;
        const b = -x / denom;
        const invT1Sq = 1.0 / (tf.t1 * tf.t1);
        const invT2Sq = 1.0 / (tf.t2 * tf.t2);
        const invT1T2 = 1.0 / (tf.t1 * tf.t2);
        const cA = Math.cos(tf.ang1Rad);
        const sA = Math.sin(tf.ang1Rad);
        // -y / (a1^* * t2) where a1 = t1 * e^(j*ang1) => -(g + jb) * (cA + j*sA) / (t1*t2)
        const g12 = -(g * cA - b * sA) * invT1T2;
        const b12 = -(b * cA + g * sA) * invT1T2;
        const g21 = -(g * cA + b * sA) * invT1T2;
        const b21 = -(b * cA - g * sA) * invT1T2;
        stampTwoPort(tf.i, tf.j, g * invT1Sq, b * invT1Sq, g * invT2Sq, b * invT2Sq, g12, b12, g21, b21);
      }
    }
    for (const gen of activeGens) {
      const r = gen.rPu;
      const x = gen.xPu * h;
      const denom = r * r + x * x;
      if (denom > 1e-12) {
        const g = r / denom;
        const b = -x / denom;
        if (gen.i === bIdx) {
          yPortG += g;
          yPortB += b;
        } else {
          const ei = busToEIdx.get(gen.i);
          if (ei !== undefined) stampEE(ei, ei, g, b);
        }
      }
    }
    if (options?.extraBusShuntsPu) {
      for (const [bNum, sh] of options.extraBusShuntsPu) {
        const i = netlist.busIndices.get(bNum);
        if (i === undefined) continue;
        const g = sh.g;
        const b = sh.b / h;
        if (i === bIdx) {
          yPortG += g;
          yPortB += b;
        } else {
          const ei = busToEIdx.get(i);
          if (ei !== undefined) stampEE(ei, ei, g, b);
        }
      }
    }

    if (builder && nE > 0) {
      for (let a = 0; a < nE; a++) {
        if (diagMag[a]! < 1e-12) {
          builder.add(2 * a, 2 * a, 1e-6);
          builder.add(2 * a + 1, 2 * a + 1, 1e-6);
        }
      }
      const ccs = builder.toCCS();
      if (!cachedPerm) cachedPerm = computeAmdOrdering(ccs);
      const factors = sparseLuAnalyze(ccs, { colPerm: cachedPerm, allowPerturbation: true });
      if (factors) {
        const rhs = new Float64Array(dimE);
        for (let a = 0; a < nE; a++) {
          rhs[2 * a] = rhsRe[a]!;
          rhs[2 * a + 1] = rhsIm[a]!;
        }
        const sol = sparseLuSolve(factors, rhs);
        for (let a = 0; a < nE; a++) {
          const gRe = rhsRe[a]!;
          const bRe = rhsIm[a]!;
          if (gRe === 0 && bRe === 0) continue;
          const xr = sol[2 * a]!;
          const xi = sol[2 * a + 1]!;
          yPortG -= gRe * xr - bRe * xi;
          yPortB -= gRe * xi + bRe * xr;
        }
      }
    }

    results.push({
      freqHz,
      ySiemens: { re: yPortG * yBaseS, im: yPortB * yBaseS },
    });
  }

  return results;
}
