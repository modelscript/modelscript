// SPDX-License-Identifier: AGPL-3.0-or-later

import type { PsseSoaTables } from "../parser/raw-soa.js";
import type { ImpedanceCorrectionRecord, PsseCase, TransformerRecord } from "../types.js";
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
 * - `cw === 3`: `windv` is p.u. on winding nominal voltage `nomv` -> `windv * nomv / busBaseKv`
 * - `cw === 1` (default): `windv` is already in p.u. on bus base kV
 */
export function normalizeXfmrTap(windv: number, cw: number | undefined, busBaseKv: number, nomv?: number): number {
  if (cw === 2 && windv > 0 && busBaseKv > 0) {
    return windv / busBaseKv;
  }
  if (cw === 3 && windv > 0 && busBaseKv > 0) {
    const nom = nomv !== undefined && nomv > 0 ? nomv : busBaseKv;
    return (windv * nom) / busBaseKv;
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
 * Evaluates piecewise-linear interpolation (with endpoint clamping) on a PSS/E Section 9
 * `ImpedanceCorrectionRecord` at tap ratio or phase-shift angle `tVal`.
 */
export function interpolateImpedanceCorrection(
  table: ImpedanceCorrectionRecord | undefined,
  tVal: number,
): { re: number; im: number } {
  if (!table || table.points.length === 0 || !Number.isFinite(tVal)) {
    return { re: 1.0, im: 0.0 };
  }
  const pts = table.points.length <= 1 ? table.points : [...table.points].sort((a, b) => a.t - b.t);
  if (pts.length === 1) {
    return { re: pts[0]!.f, im: pts[0]!.fImag ?? 0.0 };
  }
  if (tVal <= pts[0]!.t) {
    return { re: pts[0]!.f, im: pts[0]!.fImag ?? 0.0 };
  }
  const last = pts[pts.length - 1]!;
  if (tVal >= last.t) {
    return { re: last.f, im: last.fImag ?? 0.0 };
  }
  for (let k = 0; k < pts.length - 1; k++) {
    const p0 = pts[k]!;
    const p1 = pts[k + 1]!;
    if (tVal >= p0.t && tVal <= p1.t) {
      const dt = p1.t - p0.t;
      if (Math.abs(dt) <= 1e-15) {
        return { re: p0.f, im: p0.fImag ?? 0.0 };
      }
      const alpha = (tVal - p0.t) / dt;
      return {
        re: p0.f + alpha * (p1.f - p0.f),
        im: (p0.fImag ?? 0.0) + alpha * ((p1.fImag ?? 0.0) - (p0.fImag ?? 0.0)),
      };
    }
  }
  return { re: 1.0, im: 0.0 };
}

/**
 * Scales winding impedance `(r, x)` by complex impedance correction factor `(re + j*im)`.
 */
export function applyImpedanceCorrectionFactor(
  r: number,
  x: number,
  factor: { re: number; im: number },
): [number, number] {
  return [factor.re * r - factor.im * x, factor.re * x + factor.im * r];
}

function buildImpedanceCorrectionMap(c: PsseCase): Map<number, ImpedanceCorrectionRecord> {
  const map = new Map<number, ImpedanceCorrectionRecord>();
  if (c.impedanceCorrections) {
    for (const rec of c.impedanceCorrections) {
      map.set(rec.i, rec);
    }
  }
  return map;
}

function selectImpedanceCorrectionArg(
  table: ImpedanceCorrectionRecord | undefined,
  cod: number,
  tapRatio: number,
  angDeg: number,
): number {
  if (Math.abs(cod) === 3) {
    return angDeg;
  }
  if (table && table.points.length > 0 && Math.abs(angDeg) > 1e-9) {
    let minT = Infinity;
    let maxT = -Infinity;
    for (const p of table.points) {
      if (p.t < minT) minT = p.t;
      if (p.t > maxT) maxT = p.t;
    }
    if (minT < 0 || maxT > 2.5) {
      return angDeg;
    }
  }
  return tapRatio;
}

function resolveCorrected2WImpedance(
  t: TransformerRecord,
  t1: number,
  t2: number,
  sbaseMva: number,
  sbase12: number,
  impTables: Map<number, ImpedanceCorrectionRecord>,
): [number, number] {
  let [r12, x12] = normalizeXfmrImpedance(t.r12, t.x12, t.cz, sbaseMva, sbase12);
  if (t.tab1 > 0) {
    const table1 = impTables.get(t.tab1);
    if (table1) {
      const arg = selectImpedanceCorrectionArg(table1, t.cod1, t1 / t2, t.ang1 - (t.ang2 ?? 0.0));
      const factor = interpolateImpedanceCorrection(table1, arg);
      [r12, x12] = applyImpedanceCorrectionFactor(r12, x12, factor);
    }
  }
  return [r12, x12];
}

function resolveCorrected3WStarImpedances(
  t: TransformerRecord,
  t1: number,
  t2: number,
  t3: number,
  sbaseMva: number,
  sbase12: number,
  impTables: Map<number, ImpedanceCorrectionRecord>,
): { r1: number; x1: number; r2: number; x2: number; r3: number; x3: number } {
  const sbase23 = (t.sbase23 ?? 0) > 0 ? t.sbase23! : sbase12;
  const sbase31 = (t.sbase31 ?? 0) > 0 ? t.sbase31! : sbase12;

  const [r12, x12] = normalizeXfmrImpedance(t.r12, t.x12, t.cz, sbaseMva, sbase12);
  const [r23, x23] = normalizeXfmrImpedance(t.r23 ?? 0.0, t.x23 ?? t.x12, t.cz, sbaseMva, sbase23);
  const [r31, x31] = normalizeXfmrImpedance(t.r31 ?? 0.0, t.x31 ?? t.x12, t.cz, sbaseMva, sbase31);

  let r1 = 0.5 * (r12 + r31 - r23);
  let x1 = 0.5 * (x12 + x31 - x23);
  let r2 = 0.5 * (r12 + r23 - r31);
  let x2 = 0.5 * (x12 + x23 - x31);
  let r3 = 0.5 * (r23 + r31 - r12);
  let x3 = 0.5 * (x23 + x31 - x12);

  if (t.tab1 > 0) {
    const table1 = impTables.get(t.tab1);
    if (table1) {
      const f1 = interpolateImpedanceCorrection(table1, selectImpedanceCorrectionArg(table1, t.cod1, t1, t.ang1));
      [r1, x1] = applyImpedanceCorrectionFactor(r1, x1, f1);
    }
  }
  if ((t.tab2 ?? 0) > 0) {
    const table2 = impTables.get(t.tab2!);
    if (table2) {
      const f2 = interpolateImpedanceCorrection(
        table2,
        selectImpedanceCorrectionArg(table2, t.cod2 ?? 0, t2, t.ang2 ?? 0.0),
      );
      [r2, x2] = applyImpedanceCorrectionFactor(r2, x2, f2);
    }
  }
  if ((t.tab3 ?? 0) > 0) {
    const table3 = impTables.get(t.tab3!);
    if (table3) {
      const f3 = interpolateImpedanceCorrection(
        table3,
        selectImpedanceCorrectionArg(table3, t.cod3 ?? 0, t3, t.ang3 ?? 0.0),
      );
      [r3, x3] = applyImpedanceCorrectionFactor(r3, x3, f3);
    }
  }

  return { r1, x1, r2, x2, r3, x3 };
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

export interface ExtractNetlistOptions {
  /** Include constant-admittance ZIP load terms `(yp, yq)` in `ybus` (default: `false`; power flow evaluates ZIP dynamically). */
  includeZipInYbus?: boolean | undefined;
}

/**
 * Extracts a structured PowerFlowNetlist and computes the complex nodal admittance matrix (Ybus).
 */
export function extractPowerFlowNetlist(c: PsseCase, options: ExtractNetlistOptions = {}): PowerFlowNetlist {
  const includeZipInYbus = options.includeZipInYbus ?? false;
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
      totalLoadMw += pConstAndCurr + (l.yp ?? 0) * v0 * v0;
      totalLoadMvar += qConstAndCurr - (l.yq ?? 0) * v0 * v0;
      if (includeZipInYbus && (l.yp !== 0 || l.yq !== 0)) {
        // PSS/E ZIP convention: P = yp*V^2 (G = +yp/sbase), Q_absorbed = -yq*V^2 (B = +yq/sbase)
        zipShunts.push({ bIdx, gPu: l.yp / sbaseMva, bPu: l.yq / sbaseMva });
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
    t1: number,
    t2: number,
    ang1Deg: number,
    ang2Deg: number,
    mag1: number,
    mag2: number,
  ) {
    const denom = r * r + x * x;
    if (denom <= 0) return;

    const gSeries = r / denom;
    const bSeries = -x / denom;

    const tap1 = t1 > 0 ? t1 : 1.0;
    const tap2 = t2 > 0 ? t2 : 1.0;
    const phi1Rad = (ang1Deg * Math.PI) / 180.0;
    const phi2Rad = (ang2Deg * Math.PI) / 180.0;

    // Exact two-sided off-nominal complex tap stamping:
    // Y_11 = (y + y_mag) / t1^2, Y_22 = y / t2^2
    // Y_12 = -y / (a1* a2), Y_21 = -y / (a1 a2*)
    const a1Re = tap1 * Math.cos(phi1Rad);
    const a1Im = tap1 * Math.sin(phi1Rad);
    const a2Re = tap2 * Math.cos(phi2Rad);
    const a2Im = tap2 * Math.sin(phi2Rad);

    // c12 = conj(a1) * a2
    const c12Re = a1Re * a2Re + a1Im * a2Im;
    const c12Im = a1Re * a2Im - a1Im * a2Re;
    const d12 = c12Re * c12Re + c12Im * c12Im;
    const y12Re = -(gSeries * c12Re + bSeries * c12Im) / d12;
    const y12Im = -(bSeries * c12Re - gSeries * c12Im) / d12;

    // c21 = a1 * conj(a2) = conj(c12)
    const c21Re = c12Re;
    const c21Im = -c12Im;
    const y21Re = -(gSeries * c21Re + bSeries * c21Im) / d12;
    const y21Im = -(bSeries * c21Re - gSeries * c21Im) / d12;

    addY(from, to, y12Re, y12Im);
    addY(to, from, y21Re, y21Im);

    const t1Sq = tap1 * tap1;
    const t2Sq = tap2 * tap2;
    addY(from, from, (gSeries + mag1) / t1Sq, (bSeries + mag2) / t1Sq);
    addY(to, to, gSeries / t2Sq, bSeries / t2Sq);
  }

  const impTables = buildImpedanceCorrectionMap(c);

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
        const t1 = normalizeXfmrTap(t.windv1, t.cw, busI?.baseKv ?? 0, t.nomv1);
        const t2 = normalizeXfmrTap(t.windv2, t.cw, busJ?.baseKv ?? 0, t.nomv2);
        const t3 = normalizeXfmrTap(t.windv3 ?? 1.0, t.cw, busK?.baseKv ?? 0, t.nomv3);

        const { r1, x1, r2, x2, r3, x3 } = resolveCorrected3WStarImpedances(
          t,
          t1,
          t2,
          t3,
          sbaseMva,
          sbase12,
          impTables,
        );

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

    const t1 = normalizeXfmrTap(t.windv1, t.cw, busI?.baseKv ?? 0, t.nomv1);
    const t2 = normalizeXfmrTap(t.windv2, t.cw, busJ?.baseKv ?? 0, t.nomv2);
    const [r12, x12] = resolveCorrected2WImpedance(t, t1, t2, sbaseMva, sbase12, impTables);
    stampTwoWindingAdmittance(iIdx, jIdx, r12, x12, t1, t2, t.ang1, t.ang2 ?? 0.0, gMag, bMag);
  }

  // 3. Add Fixed Shunts
  for (const s of c.fixedShunts) {
    if (s.status !== 1) continue;
    const bIdx = busIndices.get(s.i);
    if (bIdx !== undefined) {
      // In PSS/E, gl is in MW, bl is in MVAR at 1.0 p.u. voltage on sbase
      const gPu = s.gl / sbaseMva;
      const bPu = s.bl / sbaseMva;
      addY(bIdx, bIdx, gPu, bPu);
      totalShuntMvar += s.bl;
    }
  }

  // 4. Add Switched Shunts
  for (const sw of c.switchedShunts) {
    if (sw.stat !== 1) continue;
    const bIdx = busIndices.get(sw.i);
    if (bIdx !== undefined) {
      const bPu = sw.binit / sbaseMva;
      addY(bIdx, bIdx, 0.0, bPu);
      totalShuntMvar += sw.binit;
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
  const ipNetMw = new Float64Array(n);
  const iqNetMvar = new Float64Array(n);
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
      const v0 = vMagPu[bIdx] ?? 1.0;
      const pl = soa.loadPl[idxL]!;
      const ql = soa.loadQl[idxL]!;
      const ip = soa.loadIp[idxL] ?? 0;
      const iq = soa.loadIq[idxL] ?? 0;
      const yp = soa.loadYp[idxL] ?? 0;
      const yq = soa.loadYq[idxL] ?? 0;
      const pConstAndCurr = pl + ip * v0;
      const qConstAndCurr = ql + iq * v0;
      pNetMw[bIdx] = (pNetMw[bIdx] ?? 0) - pConstAndCurr;
      qNetMvar[bIdx] = (qNetMvar[bIdx] ?? 0) - qConstAndCurr;
      ipNetMw[bIdx] = (ipNetMw[bIdx] ?? 0) + ip;
      iqNetMvar[bIdx] = (iqNetMvar[bIdx] ?? 0) + iq;
      totalLoadMw += pConstAndCurr + yp * v0 * v0;
      totalLoadMvar += qConstAndCurr - yq * v0 * v0;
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
      if (busTypes[bIdx] === 2 && vs > 0) {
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

export interface ComputedXfmrBranchFlow {
  fromBus: number;
  toBus: number;
  ckt: string;
  pFromMw: number;
  qFromMvar: number;
  pToMw: number;
  qToMvar: number;
  lossMw: number;
  lossMvar: number;
  mvaFlow: number;
  rateMva?: number | undefined;
  loadingPercent?: number | undefined;
}

/**
 * Computes exact branch flows and losses for all in-service 2-winding and 3-winding transformers
 * (including `CW=1/2/3`, `CZ`, `CM`, two-sided taps `t1, t2`, `mag1/mag2`, and 3W star-point `V_star`).
 */
export function computeTransformerBranchFlows(
  psseCase: PsseCase,
  busIndices: Map<number, number>,
  Vm: Float64Array,
  Va: Float64Array,
  sbase: number,
): ComputedXfmrBranchFlow[] {
  const results: ComputedXfmrBranchFlow[] = [];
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

  const impTables = buildImpedanceCorrectionMap(psseCase);

  for (const xf of psseCase.transformers) {
    if (xf.stat === 0) continue;
    const fIdx = busIndices.get(xf.i);
    const tIdx = busIndices.get(xf.j);
    if (fIdx === undefined || tIdx === undefined) continue;

    const busI = psseCase.buses.get(xf.i);
    const busJ = psseCase.buses.get(xf.j);
    const sbase12 = xf.sbase12 > 0 ? xf.sbase12 : sbase;
    const [gMag, bMag] = normalizeXfmrMag(xf.mag1, xf.mag2, xf.cm, sbase, sbase12);
    const baseCkt = xf.ckt.trim() || "T1";

    if (xf.k !== 0) {
      const kIdx = busIndices.get(xf.k);
      if (kIdx !== undefined) {
        const busK = psseCase.buses.get(xf.k);
        const t1 = normalizeXfmrTap(xf.windv1, xf.cw, busI?.baseKv ?? 0, xf.nomv1);
        const t2 = normalizeXfmrTap(xf.windv2, xf.cw, busJ?.baseKv ?? 0, xf.nomv2);
        const t3 = normalizeXfmrTap(xf.windv3 ?? 1.0, xf.cw, busK?.baseKv ?? 0, xf.nomv3);
        const { r1, x1, r2, x2, r3, x3 } = resolveCorrected3WStarImpedances(xf, t1, t2, t3, sbase, sbase12, impTables);

        const invZ = (r: number, x: number): Complex => {
          const d = r * r + x * x;
          if (d <= 1e-12) return { re: 0.0, im: -1e6 };
          return { re: r / d, im: -x / d };
        };

        const y1 = xf.stat === 4 ? { re: 0.0, im: 0.0 } : invZ(r1, x1);
        const y2 = xf.stat === 2 ? { re: 0.0, im: 0.0 } : invZ(r2, x2);
        const y3 = xf.stat === 3 ? { re: 0.0, im: 0.0 } : invZ(r3, x3);
        const yMag: Complex = { re: gMag, im: bMag };
        const ySum: Complex = {
          re: y1.re + y2.re + y3.re + yMag.re,
          im: y1.im + y2.im + y3.im + yMag.im,
        };
        if (ySum.re * ySum.re + ySum.im * ySum.im <= 1e-18) continue;

        const phi1 = (xf.ang1 * Math.PI) / 180.0;
        const phi2 = ((xf.ang2 ?? 0.0) * Math.PI) / 180.0;
        const phi3 = ((xf.ang3 ?? 0.0) * Math.PI) / 180.0;

        const a1: Complex = { re: t1 * Math.cos(phi1), im: t1 * Math.sin(phi1) };
        const a2: Complex = { re: t2 * Math.cos(phi2), im: t2 * Math.sin(phi2) };
        const a3: Complex = { re: t3 * Math.cos(phi3), im: t3 * Math.sin(phi3) };

        const v1: Complex = { re: Vm[fIdx]! * Math.cos(Va[fIdx]!), im: Vm[fIdx]! * Math.sin(Va[fIdx]!) };
        const v2: Complex = { re: Vm[tIdx]! * Math.cos(Va[tIdx]!), im: Vm[tIdx]! * Math.sin(Va[tIdx]!) };
        const v3: Complex = { re: Vm[kIdx]! * Math.cos(Va[kIdx]!), im: Vm[kIdx]! * Math.sin(Va[kIdx]!) };

        const v1p = cDiv(v1, a1);
        const v2p = cDiv(v2, a2);
        const v3p = cDiv(v3, a3);

        const y1v1 = cMul(y1, v1p);
        const y2v2 = cMul(y2, v2p);
        const y3v3 = cMul(y3, v3p);
        const vStar = cDiv({ re: y1v1.re + y2v2.re + y3v3.re, im: y1v1.im + y2v2.im + y3v3.im }, ySum);

        const vStarSq = vStar.re * vStar.re + vStar.im * vStar.im;
        const pMagMw = vStarSq * gMag * sbase;
        const qMagMvar = -vStarSq * bMag * sbase;

        const windings = [
          { busNum: xf.i, v: v1, vp: v1p, a: a1, y: y1, rate: xf.rata1, tag: "W1", addMag: true },
          { busNum: xf.j, v: v2, vp: v2p, a: a2, y: y2, rate: xf.rata2 ?? xf.rata1, tag: "W2", addMag: false },
          { busNum: xf.k, v: v3, vp: v3p, a: a3, y: y3, rate: xf.rata3 ?? xf.rata1, tag: "W3", addMag: false },
        ] as const;

        for (const w of windings) {
          const dv: Complex = { re: w.vp.re - vStar.re, im: w.vp.im - vStar.im };
          const iPrime = cMul(w.y, dv);
          const iBus = cDiv(iPrime, cConj(w.a));
          const sFrom = cMul(w.v, cConj(iBus));
          const sStar = cMul(vStar, cConj(iPrime));

          const pFromMw = sFrom.re * sbase;
          const qFromMvar = sFrom.im * sbase;
          const pToMw = -sStar.re * sbase + (w.addMag ? pMagMw : 0.0);
          const qToMvar = -sStar.im * sbase + (w.addMag ? qMagMvar : 0.0);
          const lossMw = pFromMw + pToMw;
          const lossMvar = qFromMvar + qToMvar;
          const mvaFlow = Math.hypot(pFromMw, qFromMvar);
          const rateMva = w.rate && w.rate > 0 ? w.rate : undefined;
          const loadingPercent = rateMva ? (mvaFlow / rateMva) * 100.0 : undefined;

          results.push({
            fromBus: w.busNum,
            toBus: 0,
            ckt: `${baseCkt}:${w.tag}`,
            pFromMw,
            qFromMvar,
            pToMw,
            qToMvar,
            lossMw,
            lossMvar,
            mvaFlow,
            rateMva,
            loadingPercent,
          });
        }
        continue;
      }
    }

    const vi = Vm[fIdx]!;
    const vj = Vm[tIdx]!;
    const thetaI = Va[fIdx]!;
    const thetaJ = Va[tIdx]!;

    const t1 = normalizeXfmrTap(xf.windv1, xf.cw, busI?.baseKv ?? 0, xf.nomv1);
    const t2 = normalizeXfmrTap(xf.windv2, xf.cw, busJ?.baseKv ?? 0, xf.nomv2);
    const [rNorm, xNorm] = resolveCorrected2WImpedance(xf, t1, t2, sbase, sbase12, impTables);
    const r = rNorm;
    const x = xNorm === 0 && rNorm === 0 ? 1e-5 : xNorm;
    const zMagSq = r * r + x * x;
    const g = r / zMagSq;
    const b = -x / zMagSq;
    const alpha = (((xf.ang1 || 0) - (xf.ang2 ?? 0)) * Math.PI) / 180.0;
    const delta = thetaI - thetaJ - alpha;

    const pFrom =
      (vi * vi * (g + gMag)) / (t1 * t1) - ((vi * vj) / (t1 * t2)) * (g * Math.cos(delta) + b * Math.sin(delta));
    const qFrom =
      (-vi * vi * (b + bMag)) / (t1 * t1) - ((vi * vj) / (t1 * t2)) * (g * Math.sin(delta) - b * Math.cos(delta));

    const pTo = (vj * vj * g) / (t2 * t2) - ((vi * vj) / (t1 * t2)) * (g * Math.cos(-delta) + b * Math.sin(-delta));
    const qTo = (-vj * vj * b) / (t2 * t2) - ((vi * vj) / (t1 * t2)) * (g * Math.sin(-delta) - b * Math.cos(-delta));

    const pFromMw = pFrom * sbase;
    const qFromMvar = qFrom * sbase;
    const pToMw = pTo * sbase;
    const qToMvar = qTo * sbase;
    const lossMw = pFromMw + pToMw;
    const lossMvar = qFromMvar + qToMvar;
    const mvaFlow = Math.hypot(pFromMw, qFromMvar);
    const rateMva = xf.rata1 && xf.rata1 > 0 ? xf.rata1 : undefined;
    const loadingPercent = rateMva ? (mvaFlow / rateMva) * 100.0 : undefined;

    results.push({
      fromBus: xf.i,
      toBus: xf.j,
      ckt: baseCkt,
      pFromMw,
      qFromMvar,
      pToMw,
      qToMvar,
      lossMw,
      lossMvar,
      mvaFlow,
      rateMva,
      loadingPercent,
    });
  }

  return results;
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
