// SPDX-License-Identifier: AGPL-3.0-or-later

import type { PsseSoaTables } from "../parser/raw-soa.js";
import type { PsseCase } from "../types.js";
import { reduceNodeBreakerToBuses } from "./node-breaker.js";

/**
 * Complex number representation for nodal admittance calculations.
 */
export interface Complex {
  re: number;
  im: number;
}

/**
 * Normalizes PSS/E transformer winding impedance `(r, x)` to system MVA base (`sbase`).
 * - `cz === 1` (default): already in p.u. on system MVA base
 * - `cz === 2`: p.u. on winding MVA base (`windingSbase`) -> scaled by `sbase / windingSbase`
 * - `cz === 3`: `r` is copper loss in Watts, `x` is `|Z|` p.u. on `windingSbase`
 */
export function normalizeXfmrImpedance(
  r: number,
  x: number,
  cz: number | undefined,
  sbase: number,
  windingSbase: number,
): [number, number] {
  if (cz === 2) {
    const base = windingSbase > 0 ? windingSbase : sbase;
    const scale = sbase / base;
    return [r * scale, x * scale];
  }
  if (cz === 3) {
    const base = windingSbase > 0 ? windingSbase : sbase;
    const rPu = (r / (base * 1e6)) * (sbase / base);
    const zPu = x * (sbase / base);
    const xPu = Math.sqrt(Math.max(1e-12, zPu * zPu - rPu * rPu));
    return [rPu, xPu];
  }
  return [r, x];
}

/**
 * Normalizes PSS/E transformer off-nominal winding tap `windv` to per-unit turns ratio.
 * - `cw === 2`: `windv` is expressed in kV -> normalized by `busBaseKv`
 * - `cw === 1` (default): `windv` is already in p.u. on bus base kV
 */
export function normalizeXfmrTap(windv: number, cw: number | undefined, busBaseKv: number): number {
  if (cw === 2 && windv > 0 && busBaseKv > 0) {
    return windv / busBaseKv;
  }
  return windv > 0 ? windv : 1.0;
}

/**
 * Normalizes PSS/E transformer magnetizing admittance `(mag1, mag2)` to system MVA base.
 * - `cm === 1` (default): `(mag1, mag2)` in p.u. `(G, B)` on system MVA base
 * - `cm === 2`: `mag1` is core loss in Watts, `mag2` is exciting current `|Y|` p.u. on `windingSbase`
 */
export function normalizeXfmrMag(
  mag1: number,
  mag2: number,
  cm: number | undefined,
  sbase: number,
  windingSbase: number,
): [number, number] {
  if (cm === 2) {
    const sSys = sbase > 0 ? sbase : 100.0;
    const sWind = windingSbase > 0 ? windingSbase : sSys;
    const gPu = mag1 / (sSys * 1e6);
    const yMagPu = Math.abs(mag2) * (sWind / sSys);
    const bMag = Math.sqrt(Math.max(0.0, yMagPu * yMagPu - gPu * gPu));
    return [gPu, mag2 === 0 ? 0.0 : -bMag];
  }
  return [mag1, mag2];
}

/**
 * Power flow netlist graph and admittance representation.
 */
export interface PowerFlowNetlist {
  nBuses: number;
  busIndices: Map<number, number>; // Bus number -> 0-based matrix index
  busNumbers: number[]; // 0-based matrix index -> Bus number
  pNetMw: Float64Array; // Net active power injection per bus (P_gen - P_load)
  qNetMvar: Float64Array; // Net reactive power injection per bus (Q_gen - Q_load)
  ipNetMw?: Float64Array; // Constant-current active load coefficient per bus (MW at 1.0 pu)
  iqNetMvar?: Float64Array; // Constant-current reactive load coefficient per bus (MVAr at 1.0 pu)
  vNominalKv: Float64Array; // Nominal base kV per bus
  vMagPu: Float64Array; // Initial/specified voltage magnitude (p.u.)
  vAngRad: Float64Array; // Initial/specified voltage angle (radians)
  busTypes: Uint8Array; // 1: PQ, 2: PV, 3: Swing, 4: Isolated
  // Sparse Admittance Matrix Ybus (G + j*B)
  ybus: {
    g: Map<number, Map<number, number>>; // Row -> Col -> Conductance
    b: Map<number, Map<number, number>>; // Row -> Col -> Susceptance
  };
  metrics: {
    totalGenMw: number;
    totalGenMvar: number;
    totalLoadMw: number;
    totalLoadMvar: number;
    totalShuntMvar: number;
  };
}

/**
 * Extracts a structured PowerFlowNetlist and computes the complex nodal admittance matrix (Ybus).
 */
export function extractPowerFlowNetlist(c: PsseCase): PowerFlowNetlist {
  if (c.substations && c.substations.length > 0) {
    c = reduceNodeBreakerToBuses(c).reducedCase;
  }
  const busNumbers: number[] = [];
  const busIndices = new Map<number, number>();

  let idx = 0;
  for (const b of c.buses.values()) {
    busNumbers.push(b.i);
    busIndices.set(b.i, idx++);
  }

  const n = busNumbers.length;
  const pNetMw = new Float64Array(n);
  const qNetMvar = new Float64Array(n);
  const ipNetMw = new Float64Array(n);
  const iqNetMvar = new Float64Array(n);
  const vNominalKv = new Float64Array(n);
  const vMagPu = new Float64Array(n);
  const vAngRad = new Float64Array(n);
  const busTypes = new Uint8Array(n);

  let totalGenMw = 0;
  let totalGenMvar = 0;
  let totalLoadMw = 0;
  let totalLoadMvar = 0;
  let totalShuntMvar = 0;

  for (let i = 0; i < n; i++) {
    const busNum = busNumbers[i]!;
    const b = c.buses.get(busNum)!;
    vNominalKv[i] = b.baseKv;
    vMagPu[i] = b.vm;
    vAngRad[i] = (b.va * Math.PI) / 180.0;
    busTypes[i] = b.ide;
  }

  // Sum Generators
  for (const g of c.generators) {
    if (g.stat !== 1) continue;
    const bIdx = busIndices.get(g.i);
    if (bIdx !== undefined && bIdx < n) {
      pNetMw[bIdx] = (pNetMw[bIdx] ?? 0) + g.pg;
      qNetMvar[bIdx] = (qNetMvar[bIdx] ?? 0) + g.qg;
      totalGenMw += g.pg;
      totalGenMvar += g.qg;
      if (c.buses.get(g.i)?.ide === 2) {
        vMagPu[bIdx] = g.vs;
      }
    }
  }

  // Subtract Loads (ZIP: constant-MVA pl/ql + constant-current ip/iq + constant-admittance yp/yq)
  const sbaseMva = c.header.sbase > 0 ? c.header.sbase : 100.0;
  const zipShunts: Array<{ bIdx: number; gPu: number; bPu: number }> = [];
  for (const l of c.loads) {
    if (l.status !== 1) continue;
    const bIdx = busIndices.get(l.i);
    if (bIdx !== undefined && bIdx < n) {
      const v0 = vMagPu[bIdx] ?? 1.0;
      const pConstAndCurr = l.pl + l.ip * v0;
      const qConstAndCurr = l.ql + l.iq * v0;
      pNetMw[bIdx] = (pNetMw[bIdx] ?? 0) - pConstAndCurr;
      qNetMvar[bIdx] = (qNetMvar[bIdx] ?? 0) - qConstAndCurr;
      ipNetMw[bIdx] = (ipNetMw[bIdx] ?? 0) + l.ip;
      iqNetMvar[bIdx] = (iqNetMvar[bIdx] ?? 0) + l.iq;
      totalLoadMw += pConstAndCurr + l.yp * v0 * v0;
      totalLoadMvar += qConstAndCurr + l.yq * v0 * v0;
      if (l.yp !== 0 || l.yq !== 0) {
        zipShunts.push({ bIdx, gPu: l.yp / sbaseMva, bPu: -l.yq / sbaseMva });
      }
    }
  }

  // Sparse Ybus Maps
  const gMap = new Map<number, Map<number, number>>();
  const bMap = new Map<number, Map<number, number>>();

  for (let i = 0; i < n; i++) {
    gMap.set(i, new Map());
    bMap.set(i, new Map());
  }

  function addY(row: number, col: number, gVal: number, bVal: number) {
    const rowG = gMap.get(row)!;
    const rowB = bMap.get(row)!;
    rowG.set(col, (rowG.get(col) ?? 0.0) + gVal);
    rowB.set(col, (rowB.get(col) ?? 0.0) + bVal);
  }

  for (const zs of zipShunts) {
    addY(zs.bIdx, zs.bIdx, zs.gPu, zs.bPu);
  }

  // 1. Add Transmission Branches (pi-model)
  for (const br of c.branches) {
    if (br.st !== 1) continue;
    const from = busIndices.get(br.i);
    const to = busIndices.get(Math.abs(br.j));
    if (from === undefined || to === undefined) continue;

    const denom = br.r * br.r + br.x * br.x;
    if (denom <= 0) continue;

    const gSeries = br.r / denom;
    const bSeries = -br.x / denom;
    const bShunt = br.b / 2.0;

    // Off-diagonal: Y_ij = -y_series
    addY(from, to, -gSeries, -bSeries);
    addY(to, from, -gSeries, -bSeries);

    // Diagonal: Y_ii += y_series + j*b_shunt + shunt_inj
    addY(from, from, gSeries + br.gi, bSeries + bShunt + br.bi);
    addY(to, to, gSeries + br.gj, bSeries + bShunt + br.bj);
  }

  // 2. Add Transformers (2-winding and 3-winding)
  function stampTwoWindingAdmittance(
    from: number,
    to: number,
    r: number,
    x: number,
    windv1: number,
    ang1Deg: number,
    mag1: number,
    mag2: number,
  ) {
    const denom = r * r + x * x;
    if (denom <= 0) return;

    const gSeries = r / denom;
    const bSeries = -x / denom;

    const tap = windv1 > 0 ? windv1 : 1.0;
    const phiRad = (ang1Deg * Math.PI) / 180.0;
    const tapSq = tap * tap;

    const aRe = tap * Math.cos(phiRad);
    const aIm = tap * Math.sin(phiRad);
    const denomA = aRe * aRe + aIm * aIm;

    const yOverAStarRe = (gSeries * aRe - bSeries * aIm) / denomA;
    const yOverAStarIm = (bSeries * aRe + gSeries * aIm) / denomA;

    const yOverARe = (gSeries * aRe + bSeries * aIm) / denomA;
    const yOverAIm = (bSeries * aRe - gSeries * aIm) / denomA;

    addY(from, to, -yOverAStarRe, -yOverAStarIm);
    addY(to, from, -yOverARe, -yOverAIm);

    addY(from, from, (gSeries + mag1) / tapSq, (bSeries + mag2) / tapSq);
    addY(to, to, gSeries, bSeries);
  }

  for (const t of c.transformers) {
    if (t.stat === 0) continue;
    const iIdx = busIndices.get(t.i);
    const jIdx = busIndices.get(t.j);
    if (iIdx === undefined || jIdx === undefined) continue;

    const busI = c.buses.get(t.i);
    const busJ = c.buses.get(t.j);
    const sbase12 = t.sbase12 > 0 ? t.sbase12 : sbaseMva;
    const [gMag, bMag] = normalizeXfmrMag(t.mag1, t.mag2, t.cm, sbaseMva, sbase12);

    if (t.k !== 0) {
      const kIdx = busIndices.get(t.k);
      if (kIdx !== undefined) {
        const busK = c.buses.get(t.k);
        const sbase23 = (t.sbase23 ?? 0) > 0 ? t.sbase23! : sbase12;
        const sbase31 = (t.sbase31 ?? 0) > 0 ? t.sbase31! : sbase12;

        const [r12, x12] = normalizeXfmrImpedance(t.r12, t.x12, t.cz, sbaseMva, sbase12);
        const [r23, x23] = normalizeXfmrImpedance(t.r23 ?? 0.0, t.x23 ?? t.x12, t.cz, sbaseMva, sbase23);
        const [r31, x31] = normalizeXfmrImpedance(t.r31 ?? 0.0, t.x31 ?? t.x12, t.cz, sbaseMva, sbase31);

        const r1 = 0.5 * (r12 + r31 - r23);
        const x1 = 0.5 * (x12 + x31 - x23);
        const r2 = 0.5 * (r12 + r23 - r31);
        const x2 = 0.5 * (x12 + x23 - x31);
        const r3 = 0.5 * (r23 + r31 - r12);
        const x3 = 0.5 * (x23 + x31 - x12);

        const invZ = (r: number, x: number): Complex => {
          const d = r * r + x * x;
          if (d <= 1e-12) {
            // Near-zero star leg impedance: model as very small reactance (1e-6 pu) rather than open circuit
            return { re: 0.0, im: -1e6 };
          }
          return { re: r / d, im: -x / d };
        };

        // PSS/E 3-winding STAT: 2=winding 2 open, 3=winding 3 open, 4=winding 1 open
        const y1 = t.stat === 4 ? { re: 0.0, im: 0.0 } : invZ(r1, x1);
        const y2 = t.stat === 2 ? { re: 0.0, im: 0.0 } : invZ(r2, x2);
        const y3 = t.stat === 3 ? { re: 0.0, im: 0.0 } : invZ(r3, x3);
        const yMag: Complex = { re: gMag, im: bMag };

        const ySum: Complex = {
          re: y1.re + y2.re + y3.re + yMag.re,
          im: y1.im + y2.im + y3.im + yMag.im,
        };
        if (ySum.re * ySum.re + ySum.im * ySum.im <= 1e-18) continue;

        const t1 = normalizeXfmrTap(t.windv1, t.cw, busI?.baseKv ?? 0);
        const t2 = normalizeXfmrTap(t.windv2, t.cw, busJ?.baseKv ?? 0);
        const t3 = normalizeXfmrTap(t.windv3 ?? 1.0, t.cw, busK?.baseKv ?? 0);

        const phi1 = (t.ang1 * Math.PI) / 180.0;
        const phi2 = ((t.ang2 ?? 0.0) * Math.PI) / 180.0;
        const phi3 = ((t.ang3 ?? 0.0) * Math.PI) / 180.0;

        const a1: Complex = { re: t1 * Math.cos(phi1), im: t1 * Math.sin(phi1) };
        const a2: Complex = { re: t2 * Math.cos(phi2), im: t2 * Math.sin(phi2) };
        const a3: Complex = { re: t3 * Math.cos(phi3), im: t3 * Math.sin(phi3) };

        const busIndices3 = [iIdx, jIdx, kIdx] as const;
        const ys = [y1, y2, y3] as const;
        const as = [a1, a2, a3] as const;

        const cMul = (u: Complex, v: Complex): Complex => ({
          re: u.re * v.re - u.im * v.im,
          im: u.re * v.im + u.im * v.re,
        });
        const cConj = (u: Complex): Complex => ({ re: u.re, im: -u.im });
        const cDiv = (num: Complex, den: Complex): Complex => {
          const d = den.re * den.re + den.im * den.im;
          if (d <= 1e-24) return { re: 0.0, im: 0.0 };
          return {
            re: (num.re * den.re + num.im * den.im) / d,
            im: (num.im * den.re - num.re * den.im) / d,
          };
        };

        // Exact star-node Kron elimination with per-winding complex taps
        for (let m = 0; m < 3; m++) {
          const bm = busIndices3[m]!;
          const ym = ys[m]!;
          const am = as[m]!;
          if (ym.re === 0 && ym.im === 0) continue;

          const amSq = am.re * am.re + am.im * am.im;
          const diagTerm2 = cDiv(cMul(ym, ym), { re: amSq * ySum.re, im: amSq * ySum.im });
          addY(bm, bm, ym.re / amSq - diagTerm2.re, ym.im / amSq - diagTerm2.im);

          for (let nIdx = 0; nIdx < 3; nIdx++) {
            if (nIdx === m) continue;
            const bn = busIndices3[nIdx]!;
            const yn = ys[nIdx]!;
            if (yn.re === 0 && yn.im === 0) continue;
            const an = as[nIdx]!;
            const off = cDiv(cMul(ym, yn), cMul(cMul(cConj(am), an), ySum));
            addY(bm, bn, -off.re, -off.im);
          }
        }
        continue;
      }
    }

    const [r12, x12] = normalizeXfmrImpedance(t.r12, t.x12, t.cz, sbaseMva, sbase12);
    const t1 = normalizeXfmrTap(t.windv1, t.cw, busI?.baseKv ?? 0);
    const t2 = normalizeXfmrTap(t.windv2, t.cw, busJ?.baseKv ?? 0);
    const effTap12 = t1 / t2;
    stampTwoWindingAdmittance(iIdx, jIdx, r12, x12, effTap12, t.ang1, gMag, bMag);
  }

  // 3. Add Fixed Shunts
  for (const s of c.fixedShunts) {
    if (s.status !== 1) continue;
    const bIdx = busIndices.get(s.i);
    if (bIdx !== undefined) {
      // In PSS/E, gl is in MW, bl is in MVAR at 1.0 p.u. voltage on sbase
      const gPu = s.gl / c.header.sbase;
      const bPu = s.bl / c.header.sbase;
      addY(bIdx, bIdx, gPu, bPu);
      totalShuntMvar += s.bl;
    }
  }

  // 4. Add Switched Shunts
  for (const sw of c.switchedShunts) {
    if (sw.stat !== 1) continue;
    const bIdx = busIndices.get(sw.i);
    if (bIdx !== undefined) {
      const bPu = (sw.binit + sw.n1 * sw.b1) / c.header.sbase;
      addY(bIdx, bIdx, 0.0, bPu);
      totalShuntMvar += sw.binit + sw.n1 * sw.b1;
    }
  }

  return {
    nBuses: n,
    busIndices,
    busNumbers,
    pNetMw,
    qNetMvar,
    ipNetMw,
    iqNetMvar,
    vNominalKv,
    vMagPu,
    vAngRad,
    busTypes,
    ybus: {
      g: gMap,
      b: bMap,
    },
    metrics: {
      totalGenMw,
      totalGenMvar,
      totalLoadMw,
      totalLoadMvar,
      totalShuntMvar,
    },
  };
}

/**
 * Extracts a zero-GC flat numerical PowerFlowNetlist + Sparse Ybus directly from `PsseSoaTables`.
 * Avoids intermediate per-record JS object allocations on large (70k–100k+ bus) `.raw` cases.
 */
export function extractPowerFlowNetlistFromSoa(soa: PsseSoaTables): PowerFlowNetlist {
  const n = soa.nBuses;
  const sbase = soa.header.sbase > 0 ? soa.header.sbase : 100.0;
  const busNumbers = Array.from(soa.busId);
  const busIndices = new Map<number, number>(soa.busIndexById);

  const pNetMw = new Float64Array(n);
  const qNetMvar = new Float64Array(n);
  const vNominalKv = new Float64Array(n);
  const vMagPu = new Float64Array(n);
  const vAngRad = new Float64Array(n);
  const busTypes = new Uint8Array(n);

  for (let i = 0; i < n; i++) {
    vNominalKv[i] = soa.busBaseKv[i]!;
    vMagPu[i] = soa.busVm[i]! > 0 ? soa.busVm[i]! : 1.0;
    vAngRad[i] = (soa.busVaDeg[i]! * Math.PI) / 180.0;
    busTypes[i] = soa.busIde[i]!;
  }

  let totalLoadMw = 0;
  let totalLoadMvar = 0;
  let totalGenMw = 0;
  let totalGenMvar = 0;
  let totalShuntMvar = 0;

  for (let idxL = 0; idxL < soa.nLoads; idxL++) {
    if (soa.loadStatus[idxL] !== 1) continue;
    const bIdx = busIndices.get(soa.loadBus[idxL]!);
    if (bIdx !== undefined) {
      const pl = soa.loadPl[idxL]!;
      const ql = soa.loadQl[idxL]!;
      pNetMw[bIdx] = (pNetMw[bIdx] ?? 0) - pl;
      qNetMvar[bIdx] = (qNetMvar[bIdx] ?? 0) - ql;
      totalLoadMw += pl;
      totalLoadMvar += ql;
    }
  }

  for (let idxG = 0; idxG < soa.nGenerators; idxG++) {
    if (soa.genStat[idxG] !== 1) continue;
    const bIdx = busIndices.get(soa.genBus[idxG]!);
    if (bIdx !== undefined) {
      const pg = soa.genPg[idxG]!;
      const qg = soa.genQg[idxG]!;
      const vs = soa.genVs[idxG]!;
      pNetMw[bIdx] = (pNetMw[bIdx] ?? 0) + pg;
      qNetMvar[bIdx] = (qNetMvar[bIdx] ?? 0) + qg;
      totalGenMw += pg;
      totalGenMvar += qg;
      if (busTypes[bIdx] !== 3 && vs > 0) {
        vMagPu[bIdx] = vs;
      }
    }
  }

  const gMap = new Map<number, Map<number, number>>();
  const bMap = new Map<number, Map<number, number>>();

  const addY = (row: number, col: number, gVal: number, bVal: number) => {
    let rowG = gMap.get(row);
    if (!rowG) {
      rowG = new Map();
      gMap.set(row, rowG);
    }
    rowG.set(col, (rowG.get(col) ?? 0) + gVal);

    let rowB = bMap.get(row);
    if (!rowB) {
      rowB = new Map();
      bMap.set(row, rowB);
    }
    rowB.set(col, (rowB.get(col) ?? 0) + bVal);
  };

  for (let idxB = 0; idxB < soa.nBranches; idxB++) {
    if (soa.brSt[idxB] === 0) continue;
    const from = busIndices.get(soa.brFrom[idxB]!);
    const to = busIndices.get(Math.abs(soa.brTo[idxB]!));
    if (from === undefined || to === undefined) continue;

    const r = soa.brR[idxB]!;
    const xRaw = soa.brX[idxB]!;
    const x = xRaw === 0 && r === 0 ? 1e-4 : xRaw;
    const magSq = r * r + x * x;
    if (magSq < 1e-12) continue;

    const gSeries = r / magSq;
    const bSeries = -x / magSq;
    const bHalf = soa.brB[idxB]! / 2.0;

    addY(from, to, -gSeries, -bSeries);
    addY(to, from, -gSeries, -bSeries);
    addY(from, from, gSeries + soa.brGi[idxB]!, bSeries + bHalf + soa.brBi[idxB]!);
    addY(to, to, gSeries + soa.brGj[idxB]!, bSeries + bHalf + soa.brBj[idxB]!);
  }

  for (let idxS = 0; idxS < soa.nFixedShunts; idxS++) {
    if (soa.shuntStatus[idxS] !== 1) continue;
    const bIdx = busIndices.get(soa.shuntBus[idxS]!);
    if (bIdx !== undefined) {
      const gl = soa.shuntGl[idxS]!;
      const bl = soa.shuntBl[idxS]!;
      addY(bIdx, bIdx, gl / sbase, bl / sbase);
      totalShuntMvar += bl;
    }
  }

  return {
    nBuses: n,
    busIndices,
    busNumbers,
    pNetMw,
    qNetMvar,
    vNominalKv,
    vMagPu,
    vAngRad,
    busTypes,
    ybus: {
      g: gMap,
      b: bMap,
    },
    metrics: {
      totalGenMw,
      totalGenMvar,
      totalLoadMw,
      totalLoadMvar,
      totalShuntMvar,
    },
  };
}

export interface SerializedYbusEntry {
  fromBus: number;
  toBus: number;
  row: number;
  col: number;
  gPu: number;
  bPu: number;
}

/**
 * Formats a PowerFlowNetlist and its sparse Ybus admittance matrix into a readable engineering report.
 */
export function formatNetlistReport(netlist: PowerFlowNetlist, caseTitle = "PSS/E BASE CASE"): string {
  const lines: string[] = [];
  lines.push(`================================================================================`);
  lines.push(`  PSS/E POWER FLOW NETLIST & NODAL ADMITTANCE (YBUS) REPORT — ${caseTitle}`);
  lines.push(`================================================================================`);
  lines.push(`  Total Buses       : ${netlist.nBuses}`);
  lines.push(
    `  Total Generation  : ${netlist.metrics.totalGenMw.toFixed(2)} MW / ${netlist.metrics.totalGenMvar.toFixed(2)} Mvar`,
  );
  lines.push(
    `  Total Load        : ${netlist.metrics.totalLoadMw.toFixed(2)} MW / ${netlist.metrics.totalLoadMvar.toFixed(2)} Mvar`,
  );
  lines.push(`  Total Shunt       : ${netlist.metrics.totalShuntMvar.toFixed(2)} Mvar`);
  lines.push(`--------------------------------------------------------------------------------`);
  lines.push(`  NODAL SCHEDULED INJECTIONS`);
  lines.push(`  Idx   Bus #   Base kV   Type     Vm (pu)   Va (deg)    P_net (MW)   Q_net (Mvar)`);
  lines.push(`  ---  ------  --------  ------  ---------  ---------  ------------  -------------`);
  const typeNames: Record<number, string> = { 1: "PQ", 2: "PV", 3: "Slack", 4: "Isol" };
  for (let i = 0; i < netlist.nBuses; i++) {
    const bNum = netlist.busNumbers[i]!;
    const kv = netlist.vNominalKv[i] ?? 0;
    const tName = typeNames[netlist.busTypes[i] ?? 1] ?? "PQ";
    const vm = netlist.vMagPu[i] ?? 1.0;
    const vaDeg = ((netlist.vAngRad[i] ?? 0) * 180.0) / Math.PI;
    const pNet = netlist.pNetMw[i] ?? 0;
    const qNet = netlist.qNetMvar[i] ?? 0;
    lines.push(
      `  ${String(i).padStart(3)}  ${String(bNum).padStart(6)}  ${kv.toFixed(2).padStart(8)}  ${tName.padEnd(6)}  ${vm.toFixed(4).padStart(9)}  ${vaDeg.toFixed(3).padStart(9)}  ${pNet.toFixed(2).padStart(12)}  ${qNet.toFixed(2).padStart(13)}`,
    );
  }
  lines.push(`--------------------------------------------------------------------------------`);
  lines.push(`  SPARSE NODAL ADMITTANCE MATRIX Y_BUS (G_ik + j B_ik in p.u.)`);
  lines.push(`  Row Bus   Col Bus      G_ik (p.u.)      B_ik (p.u.)     |Y_ik| (p.u.)`);
  lines.push(`  -------   -------   --------------   --------------   ---------------`);
  let nnz = 0;
  for (let i = 0; i < netlist.nBuses; i++) {
    const rowG = netlist.ybus.g.get(i);
    const rowB = netlist.ybus.b.get(i);
    if (!rowG || !rowB) continue;
    const cols = Array.from(new Set([...rowG.keys(), ...rowB.keys()])).sort((a, b) => a - b);
    for (const k of cols) {
      const g = rowG.get(k) ?? 0;
      const b = rowB.get(k) ?? 0;
      if (Math.abs(g) < 1e-9 && Math.abs(b) < 1e-9) continue;
      nnz++;
      const yMag = Math.sqrt(g * g + b * b);
      const busI = netlist.busNumbers[i]!;
      const busK = netlist.busNumbers[k]!;
      lines.push(
        `  ${String(busI).padStart(7)}   ${String(busK).padStart(7)}   ${g.toFixed(5).padStart(14)}   ${b.toFixed(5).padStart(14)}   ${yMag.toFixed(5).padStart(15)}`,
      );
    }
  }
  lines.push(`--------------------------------------------------------------------------------`);
  lines.push(`  Non-Zero Y_bus Entries: ${nnz}`);
  lines.push(`================================================================================`);
  return lines.join("\n");
}

/**
 * Converts a PowerFlowNetlist into a plain JSON-serializable object for LSP / IDE transport.
 */
export function serializePowerFlowNetlist(netlist: PowerFlowNetlist, caseTitle = "PSS/E BASE CASE") {
  const ybusEntries: SerializedYbusEntry[] = [];
  for (let i = 0; i < netlist.nBuses; i++) {
    const rowG = netlist.ybus.g.get(i);
    const rowB = netlist.ybus.b.get(i);
    if (!rowG || !rowB) continue;
    const cols = Array.from(new Set([...rowG.keys(), ...rowB.keys()])).sort((a, b) => a - b);
    for (const k of cols) {
      const g = rowG.get(k) ?? 0;
      const b = rowB.get(k) ?? 0;
      if (Math.abs(g) < 1e-9 && Math.abs(b) < 1e-9) continue;
      ybusEntries.push({
        fromBus: netlist.busNumbers[i]!,
        toBus: netlist.busNumbers[k]!,
        row: i,
        col: k,
        gPu: Number(g.toFixed(6)),
        bPu: Number(b.toFixed(6)),
      });
    }
  }

  return {
    nBuses: netlist.nBuses,
    busNumbers: netlist.busNumbers,
    pNetMw: Array.from(netlist.pNetMw),
    qNetMvar: Array.from(netlist.qNetMvar),
    vNominalKv: Array.from(netlist.vNominalKv),
    vMagPu: Array.from(netlist.vMagPu),
    vAngRad: Array.from(netlist.vAngRad),
    busTypes: Array.from(netlist.busTypes),
    ybusNonZeros: ybusEntries.length,
    ybusEntries,
    metrics: netlist.metrics,
    reportText: formatNetlistReport(netlist, caseTitle),
  };
}
