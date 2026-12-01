// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — Layout-Aware Trace RLGC, Impedance & IPC-2221 Extractor.
 *
 * Computes physical parasitics (DC resistance, lumped inductance/capacitance,
 * microstrip/stripline characteristic impedance Z0, and IPC-2221 current
 * capacity) directly from `.kicad_pcb` copper geometry and dielectric stackup.
 */

import type { KiCadBoard } from "./types.js";

const COPPER_RESISTIVITY_OHM_M = 1.68e-8; // 20 deg C annealed copper
const SPEED_OF_LIGHT_M_S = 2.99792458e8;
const MM_TO_MIL = 1 / 0.0254;

export interface TraceParasitic {
  net: string;
  layer: string;
  lengthMm: number;
  widthMm: number;
  resistanceOhm: number;
  acResistanceOhmAt1GHz?: number;
  inductanceNH: number;
  capacitancePF: number;
  impedanceOhm: number;
  propagationDelayPs: number;
  maxCurrentA: number;
  lossTangent?: number;
  attenuationDbPerMmAt1GHz?: number;
}

export interface ViaParasitic {
  net: string;
  at: [number, number];
  drillMm: number;
  sizeMm: number;
  heightMm: number;
  resistanceOhm: number;
  inductanceNH: number;
  capacitancePF: number;
}

export interface NetParasiticSummary {
  net: string;
  totalLengthMm: number;
  totalResistanceOhm: number;
  totalInductanceNH: number;
  totalCapacitancePF: number;
  minImpedanceOhm: number;
  maxImpedanceOhm: number;
  minMaxCurrentA: number;
  segmentCount: number;
}

export interface BoardParasiticsReport {
  traces: TraceParasitic[];
  vias?: ViaParasitic[];
  nets: Record<string, NetParasiticSummary>;
  stackupDefaultsUsed: boolean;
}

export interface ParasiticOptions {
  /** Allowed temperature rise above ambient in deg C for IPC-2221 (default: 10). */
  tempRiseC?: number;
  /** Default copper thickness in mm if not specified in stackup (default: 0.035 = 1 oz). */
  defaultCopperThicknessMm?: number;
  /** Default dielectric height to reference plane in mm (default: 0.2 for 4L / 1.53 for 2L). */
  defaultDielectricHeightMm?: number;
  /** Default relative permittivity Er (default: 4.3 for FR4). */
  defaultEr?: number;
}

export interface StackupSubstrate {
  dielectricHeightMm: number;
  er: number;
  copperThicknessMm: number;
  lossTangent: number;
}

export interface TraceCouplingEntry {
  netA: string;
  netB: string;
  layer: string;
  parallelLengthMm: number;
  spacingMm: number;
  mutualInductanceNH: number;
  mutualCapacitancePF: number;
  couplingCoeff: number;
  nextCoeff: number;
  fextCoeffPerNs: number;
}

const GROUND_NET_NAMES = new Set(["GND", "0", "VSS", "AGND", "DGND", "GNDD", "GNDA", "PGND", "SGND", "EARTH"]);

export function stripKiCadNetDecorators(name: string): string {
  return name
    .replace(/^\/+/, "")
    .replace(/~\{([^}]+)\}/g, "$1")
    .trim();
}

export function isGroundNet(name: string): boolean {
  const upper = stripKiCadNetDecorators(name).toUpperCase();
  if (GROUND_NET_NAMES.has(upper)) return true;
  if (upper.endsWith("_GND") || upper.startsWith("GND_") || upper.includes("/GND")) return true;
  return false;
}

function isDielectricStackupLayer(layer: { type: string }): boolean {
  const t = layer.type.toLowerCase();
  return t.includes("core") || t.includes("prepreg") || t.includes("dielectric");
}

function resolveLayerStackupParams(
  board: KiCadBoard,
  layer: string,
  opts?: ParasiticOptions,
): {
  copperMm: number;
  dielectricMm: number;
  dielectricMm2?: number;
  er: number;
  lossTangent: number;
  isExternal: boolean;
  usedDefaults: boolean;
} {
  const isExternal = layer === "F.Cu" || layer === "B.Cu" || layer === "TopCopper" || layer === "BottomCopper";
  let copperMm = opts?.defaultCopperThicknessMm ?? 0.035;
  let dielectricMm = opts?.defaultDielectricHeightMm ?? 1.53;
  let dielectricMm2: number | undefined;
  let er = opts?.defaultEr ?? 4.3;
  let lossTangent = 0.02;
  let usedDefaults = true;

  if (board.stackup.length > 0) {
    const cuIdx = board.stackup.findIndex((s) => s.name === layer);
    const cuLayer = cuIdx >= 0 ? board.stackup[cuIdx] : undefined;
    if (cuLayer?.thicknessMm && cuLayer.thicknessMm > 0) {
      copperMm = cuLayer.thicknessMm;
      usedDefaults = false;
    }

    let dielectric = undefined;
    if (cuIdx >= 0) {
      let belowDiel = undefined;
      for (let i = cuIdx + 1; i < board.stackup.length; i++) {
        if (isDielectricStackupLayer(board.stackup[i]!)) {
          belowDiel = board.stackup[i];
          break;
        }
      }
      let aboveDiel = undefined;
      for (let i = cuIdx - 1; i >= 0; i--) {
        if (isDielectricStackupLayer(board.stackup[i]!)) {
          aboveDiel = board.stackup[i];
          break;
        }
      }
      if (aboveDiel && belowDiel) {
        const hAbove = aboveDiel.thicknessMm ?? Infinity;
        const hBelow = belowDiel.thicknessMm ?? Infinity;
        if (hAbove <= hBelow) {
          dielectric = aboveDiel;
          if (!isExternal && belowDiel.thicknessMm && belowDiel.thicknessMm > 0) {
            dielectricMm2 = belowDiel.thicknessMm;
          }
        } else {
          dielectric = belowDiel;
          if (!isExternal && aboveDiel.thicknessMm && aboveDiel.thicknessMm > 0) {
            dielectricMm2 = aboveDiel.thicknessMm;
          }
        }
      } else {
        dielectric = belowDiel ?? aboveDiel;
      }
    } else {
      dielectric = board.stackup.find(isDielectricStackupLayer);
    }

    if (dielectric) {
      if (dielectric.thicknessMm && dielectric.thicknessMm > 0) {
        dielectricMm = dielectric.thicknessMm;
        usedDefaults = false;
      }
      if (dielectric.dielectricConstant && dielectric.dielectricConstant > 1) {
        er = dielectric.dielectricConstant;
        usedDefaults = false;
      }
      if (dielectric.lossTangent && dielectric.lossTangent > 0) {
        lossTangent = dielectric.lossTangent;
      }
    }
  }

  return {
    copperMm,
    dielectricMm,
    ...(dielectricMm2 !== undefined ? { dielectricMm2 } : {}),
    er,
    lossTangent,
    isExternal,
    usedDefaults,
  };
}

/**
 * Hammerstad-Jensen microstrip characteristic impedance (external layers)
 * or symmetric/asymmetric stripline approximation (internal layers).
 */
export function computeTraceImpedance(
  widthMm: number,
  heightMm: number,
  copperThicknessMm: number,
  er: number,
  isExternal: boolean,
  height2Mm?: number,
): { z0Ohm: number; erEff: number } {
  const w = Math.max(widthMm, 1e-4);
  const h = Math.max(heightMm, 1e-4);
  const t = Math.max(copperThicknessMm, 1e-5);

  if (isExternal) {
    // Microstrip with finite conductor thickness correction
    const wEff = w + (t / Math.PI) * (1 + Math.log((2 * h) / t));
    const u = wEff / h;
    const erEff = (er + 1) / 2 + ((er - 1) / 2) * (1 / Math.sqrt(1 + 12 / u));
    const z0 =
      u <= 1
        ? (60 / Math.sqrt(erEff)) * Math.log(8 / u + 0.25 * u)
        : (120 * Math.PI) / (Math.sqrt(erEff) * (u + 1.393 + 0.667 * Math.log(u + 1.444)));
    return { z0Ohm: z0, erEff };
  }

  // Symmetric or asymmetric offset stripline
  const h2 = height2Mm !== undefined && height2Mm > 0 ? Math.max(height2Mm, 1e-4) : h;
  const b = h + h2 + t;
  const hEff = (2 * h * h2) / (h + h2);
  const bEff = h === h2 ? b : 2 * hEff + t;
  const z0 = (60 / Math.sqrt(er)) * Math.log((4 * bEff) / (0.67 * Math.PI * (0.8 * w + t)));
  return { z0Ohm: Math.max(5, z0), erEff: er };
}

/**
 * Computes coupled differential-pair impedances (Z0, Zodd, Zeven, Zdiff, and coupling coefficient kb)
 * for edge-coupled microstrip or stripline geometries.
 */
export function computeDiffPairImpedance(
  widthMm: number,
  spacingMm: number,
  heightMm: number,
  copperThicknessMm: number,
  er: number,
  isExternal: boolean,
): { z0Ohm: number; zOddOhm: number; zEvenOhm: number; zDiffOhm: number; couplingCoeff: number } {
  const { z0Ohm } = computeTraceImpedance(widthMm, heightMm, copperThicknessMm, er, isExternal);
  const rawKb = Math.exp((-Math.PI * Math.max(spacingMm, 0)) / (2 * Math.max(heightMm, 1e-4))) * 0.45;
  const couplingCoeff = Math.min(0.6999, Math.max(0, rawKb));
  const zOddOhm = z0Ohm * Math.sqrt((1 - couplingCoeff) / (1 + couplingCoeff));
  const zEvenOhm = z0Ohm * Math.sqrt((1 + couplingCoeff) / (1 - couplingCoeff));
  const zDiffOhm = 2 * zOddOhm;
  return { z0Ohm, zOddOhm, zEvenOhm, zDiffOhm, couplingCoeff };
}

/**
 * IPC-2221 ampacity estimate: I = k * (dT^0.44) * (A_mil2^0.725).
 */
export function computeIpc2221Ampacity(
  widthMm: number,
  copperThicknessMm: number,
  isExternal: boolean,
  tempRiseC = 10,
): number {
  const k = isExternal ? 0.048 : 0.024;
  const areaMil2 = widthMm * MM_TO_MIL * (copperThicknessMm * MM_TO_MIL);
  return k * Math.pow(Math.max(1, tempRiseC), 0.44) * Math.pow(Math.max(1e-6, areaMil2), 0.725);
}

function arcLengthMm(a: [number, number], m: [number, number], b: [number, number]): number {
  const [ax, ay] = a;
  const [bx, by] = m;
  const [cx, cy] = b;
  const d = 2 * (ax * (by - cy) + bx * (cy - ay) + cx * (ay - by));
  if (Math.abs(d) < 1e-8) {
    return Math.hypot(bx - ax, by - ay) + Math.hypot(cx - bx, cy - by);
  }
  const a2 = ax * ax + ay * ay;
  const b2 = bx * bx + by * by;
  const c2 = cx * cx + cy * cy;
  const ux = (a2 * (by - cy) + b2 * (cy - ay) + c2 * (ay - by)) / d;
  const uy = (a2 * (cx - bx) + b2 * (ax - cx) + c2 * (bx - ax)) / d;
  const r = Math.hypot(ax - ux, ay - uy);
  const ang0 = Math.atan2(ay - uy, ax - ux);
  const angM = Math.atan2(by - uy, bx - ux);
  const ang1 = Math.atan2(cy - uy, cx - ux);
  const normPos = (ang: number) => ((ang % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
  const sweepCcw = normPos(ang1 - ang0);
  const midCcw = normPos(angM - ang0);
  const totalSweep = midCcw <= sweepCcw ? sweepCcw : sweepCcw - Math.PI * 2;
  return r * Math.abs(totalSweep);
}

/**
 * Extracts per-trace and per-net RLGC parasitics, characteristic impedance,
 * propagation delay, and IPC-2221 current capacity from a `KiCadBoard`.
 */
export function extractBoardParasitics(board: KiCadBoard, options?: ParasiticOptions): BoardParasiticsReport {
  const traces: TraceParasitic[] = [];
  const vias: ViaParasitic[] = [];
  const nets: Record<string, NetParasiticSummary> = {};
  const tempRiseC = options?.tempRiseC ?? 10;
  let stackupDefaultsUsed = false;

  const processTrace = (net: string, layer: string, lengthMm: number, widthMm: number) => {
    const params = resolveLayerStackupParams(board, layer, options);
    if (params.usedDefaults) stackupDefaultsUsed = true;

    const lengthM = lengthMm * 1e-3;
    const areaM2 = Math.max(widthMm * 1e-3 * (params.copperMm * 1e-3), 1e-15);
    const resistanceOhm = (COPPER_RESISTIVITY_OHM_M * lengthM) / areaM2;
    const delta = Math.sqrt(COPPER_RESISTIVITY_OHM_M / (Math.PI * 1e9 * 4 * Math.PI * 1e-7));
    const acResistanceOhmAt1GHz = resistanceOhm * Math.max(1, (params.copperMm * 1e-3) / (2 * delta));

    const { z0Ohm, erEff } = computeTraceImpedance(
      widthMm,
      params.dielectricMm,
      params.copperMm,
      params.er,
      params.isExternal,
      params.dielectricMm2,
    );

    const vProp = SPEED_OF_LIGHT_M_S / Math.sqrt(erEff);
    const delayS = lengthM / vProp;
    const inductanceH = delayS * z0Ohm;
    const capacitanceF = delayS / z0Ohm;
    const maxCurrentA = computeIpc2221Ampacity(widthMm, params.copperMm, params.isExternal, tempRiseC);
    const lambda0Mm = (SPEED_OF_LIGHT_M_S / 1e9) * 1e3;
    const attenuationDbPerMmAt1GHz =
      params.er > 1 && erEff > 1
        ? (27.3 * (params.er / Math.sqrt(erEff)) * ((erEff - 1) / (params.er - 1)) * params.lossTangent) / lambda0Mm
        : 0;

    const entry: TraceParasitic = {
      net,
      layer,
      lengthMm,
      widthMm,
      resistanceOhm,
      acResistanceOhmAt1GHz,
      inductanceNH: inductanceH * 1e9,
      capacitancePF: capacitanceF * 1e12,
      impedanceOhm: z0Ohm,
      propagationDelayPs: delayS * 1e12,
      maxCurrentA,
      lossTangent: params.lossTangent,
      attenuationDbPerMmAt1GHz,
    };
    traces.push(entry);

    const key = net || "__UNASSIGNED__";
    const agg = nets[key];
    if (!agg) {
      nets[key] = {
        net: key,
        totalLengthMm: lengthMm,
        totalResistanceOhm: resistanceOhm,
        totalInductanceNH: entry.inductanceNH,
        totalCapacitancePF: entry.capacitancePF,
        minImpedanceOhm: z0Ohm,
        maxImpedanceOhm: z0Ohm,
        minMaxCurrentA: maxCurrentA,
        segmentCount: 1,
      };
    } else {
      agg.totalLengthMm += lengthMm;
      agg.totalResistanceOhm += resistanceOhm;
      agg.totalInductanceNH += entry.inductanceNH;
      agg.totalCapacitancePF += entry.capacitancePF;
      agg.minImpedanceOhm = Math.min(agg.minImpedanceOhm, z0Ohm);
      agg.maxImpedanceOhm = Math.max(agg.maxImpedanceOhm, z0Ohm);
      agg.minMaxCurrentA = Math.min(agg.minMaxCurrentA, maxCurrentA);
      agg.segmentCount++;
    }
  };

  for (const seg of board.segments) {
    const len = Math.hypot(seg.end[0] - seg.start[0], seg.end[1] - seg.start[1]);
    processTrace(seg.netName, seg.layer, len, seg.width);
  }
  for (const arc of board.arcs) {
    const len = arcLengthMm(arc.start, arc.mid, arc.end);
    processTrace(arc.netName, arc.layer, len, arc.width);
  }

  // Extract via barrel RLGC parasitics (Goldfarb-Pucel inductance + Howard Johnson capacitance)
  const totalStackDielMm = board.stackup
    .filter(isDielectricStackupLayer)
    .reduce((sum, s) => sum + (s.thicknessMm ?? 0), 0);
  const defaultViaHeightMm = totalStackDielMm > 0 ? totalStackDielMm : (options?.defaultDielectricHeightMm ?? 1.6);
  const avgEr =
    board.stackup.find((s) => isDielectricStackupLayer(s) && s.dielectricConstant && s.dielectricConstant > 1)
      ?.dielectricConstant ??
    options?.defaultEr ??
    4.3;

  for (const via of board.vias) {
    let heightMm = defaultViaHeightMm;
    if (via.layers.length >= 2 && board.stackup.length > 0) {
      const i0 = board.stackup.findIndex((s) => s.name === via.layers[0]);
      const i1 = board.stackup.findIndex((s) => s.name === via.layers[1]);
      if (i0 >= 0 && i1 >= 0 && i0 !== i1) {
        const lo = Math.min(i0, i1);
        const hi = Math.max(i0, i1);
        let spanDiel = 0;
        for (let k = lo + 1; k < hi; k++) {
          if (isDielectricStackupLayer(board.stackup[k]!)) spanDiel += board.stackup[k]!.thicknessMm ?? 0;
        }
        if (spanDiel > 0) heightMm = spanDiel;
      }
    }
    const drillMm = Math.max(via.drill, 0.05);
    const sizeMm = Math.max(via.size, drillMm + 0.05);
    const hM = heightMm * 1e-3;
    const dM = drillMm * 1e-3;
    const platingM = 25e-6;
    const resistanceOhm = (COPPER_RESISTIVITY_OHM_M * hM) / (Math.PI * dM * platingM);
    const inductanceNH = Math.max(0.01, 0.2 * heightMm * (Math.log((4 * heightMm) / drillMm) + 1));
    const capacitancePF = 1.41 * avgEr * (heightMm / 25.4) * (sizeMm / 0.5);

    vias.push({
      net: via.netName,
      at: via.at,
      drillMm,
      sizeMm,
      heightMm,
      resistanceOhm,
      inductanceNH,
      capacitancePF,
    });

    if (via.netName) {
      const agg = nets[via.netName];
      if (agg) {
        agg.totalResistanceOhm += resistanceOhm;
        agg.totalInductanceNH += inductanceNH;
        agg.totalCapacitancePF += capacitancePF;
      }
    }
  }

  return {
    traces,
    ...(vias.length > 0 ? { vias } : {}),
    nets,
    stackupDefaultsUsed,
  };
}

/**
 * Extracts pairwise inductive & capacitive crosstalk coupling between adjacent
 * parallel or nearly-parallel routed copper segments on the same PCB layer.
 */
export function extractAdjacentTraceCoupling(
  board: KiCadBoard,
  options?: {
    maxSpacingMm?: number;
    minParallelLengthMm?: number;
    substrate?: Partial<StackupSubstrate>;
  },
): TraceCouplingEntry[] {
  const maxSpacingMm = options?.maxSpacingMm ?? 2.0;
  const minParallelLengthMm = options?.minParallelLengthMm ?? 0.5;
  const sub = options?.substrate;
  const parasiticOpts: ParasiticOptions = {
    ...(sub?.copperThicknessMm !== undefined ? { defaultCopperThicknessMm: sub.copperThicknessMm } : {}),
    ...(sub?.dielectricHeightMm !== undefined ? { defaultDielectricHeightMm: sub.dielectricHeightMm } : {}),
    ...(sub?.er !== undefined ? { defaultEr: sub.er } : {}),
  };

  interface SegGeom {
    net: string;
    sx: number;
    sy: number;
    ex: number;
    ey: number;
    ux: number;
    uy: number;
    len: number;
    width: number;
  }

  const byLayer = new Map<string, SegGeom[]>();
  for (const seg of board.segments) {
    const net = seg.netName.trim();
    if (!net || isGroundNet(net)) continue;
    const dx = seg.end[0] - seg.start[0];
    const dy = seg.end[1] - seg.start[1];
    const len = Math.hypot(dx, dy);
    if (len <= 1e-6) continue;
    let arr = byLayer.get(seg.layer);
    if (!arr) {
      arr = [];
      byLayer.set(seg.layer, arr);
    }
    arr.push({
      net,
      sx: seg.start[0],
      sy: seg.start[1],
      ex: seg.end[0],
      ey: seg.end[1],
      ux: dx / len,
      uy: dy / len,
      len,
      width: seg.width,
    });
  }

  interface CouplingAccum {
    netA: string;
    netB: string;
    layer: string;
    parallelLengthMm: number;
    spacingWeightedSum: number;
    kLWeightedSum: number;
    nextWeightedSum: number;
    mutualInductanceNH: number;
    mutualCapacitancePF: number;
    fextCoeffPerNs: number;
  }

  const aggMap = new Map<string, CouplingAccum>();

  for (const [layer, segs] of byLayer) {
    if (segs.length < 2) continue;
    const params = resolveLayerStackupParams(board, layer, parasiticOpts);
    const h = Math.max(params.dielectricMm, 1e-4);

    for (let i = 0; i < segs.length; i++) {
      const a = segs[i]!;
      for (let j = i + 1; j < segs.length; j++) {
        const b = segs[j]!;
        if (a.net === b.net) continue;

        const cosTheta = a.ux * b.ux + a.uy * b.uy;
        if (Math.abs(cosTheta) < 0.98) continue;

        // Project onto the longer segment (tie-break by canonical net order) for symmetry
        const aIsRef = a.len > b.len || (a.len === b.len && a.net <= b.net);
        const ref = aIsRef ? a : b;
        const other = aIsRef ? b : a;

        const rx0 = other.sx - ref.sx;
        const ry0 = other.sy - ref.sy;
        const rx1 = other.ex - ref.sx;
        const ry1 = other.ey - ref.sy;

        const t0 = rx0 * ref.ux + ry0 * ref.uy;
        const t1 = rx1 * ref.ux + ry1 * ref.uy;
        const ovStart = Math.max(0, Math.min(t0, t1));
        const ovEnd = Math.min(ref.len, Math.max(t0, t1));
        const parallelLengthMm = Math.max(0, ovEnd - ovStart);
        if (parallelLengthMm < minParallelLengthMm) continue;

        const nx = -ref.uy;
        const ny = ref.ux;
        const d0 = rx0 * nx + ry0 * ny;
        const d1 = rx1 * nx + ry1 * ny;
        const tMid = 0.5 * (ovStart + ovEnd);
        const frac = Math.abs(t1 - t0) > 1e-9 ? (tMid - t0) / (t1 - t0) : 0.5;
        const centerDist = Math.abs(d0 + frac * (d1 - d0));
        const spacingMm = Math.max(0.01, centerDist - (a.width + b.width) * 0.5);
        if (spacingMm > maxSpacingMm) continue;

        const kL = Math.min(0.9499, 1 / (1 + (spacingMm / h) ** 2));
        const impA = computeTraceImpedance(
          a.width,
          params.dielectricMm,
          params.copperMm,
          params.er,
          params.isExternal,
          params.dielectricMm2,
        );
        const impB = computeTraceImpedance(
          b.width,
          params.dielectricMm,
          params.copperMm,
          params.er,
          params.isExternal,
          params.dielectricMm2,
        );
        const erEffAvg = 0.5 * (impA.erEff + impB.erEff);
        const kC = params.isExternal ? kL * ((erEffAvg + 1) / (2 * Math.max(1, erEffAvg))) : kL;

        const lenM = parallelLengthMm * 1e-3;
        const delayA = lenM / (SPEED_OF_LIGHT_M_S / Math.sqrt(impA.erEff));
        const delayB = lenM / (SPEED_OF_LIGHT_M_S / Math.sqrt(impB.erEff));
        const lANH = delayA * impA.z0Ohm * 1e9;
        const lBNH = delayB * impB.z0Ohm * 1e9;
        const cAPF = (delayA / impA.z0Ohm) * 1e12;
        const cBPF = (delayB / impB.z0Ohm) * 1e12;

        const mutualInductanceNH = kL * Math.sqrt(lANH * lBNH);
        const mutualCapacitancePF = kC * Math.sqrt(cAPF * cBPF);
        const nextCoeff = 0.25 * (kL + kC);
        const delayAvgNs = 0.5 * (delayA + delayB) * 1e9;
        const fextCoeffPerNs = 0.5 * delayAvgNs * Math.max(0, kL - kC);

        const netA = a.net < b.net ? a.net : b.net;
        const netB = a.net < b.net ? b.net : a.net;
        const key = `${netA}\0${netB}\0${layer}`;
        let acc = aggMap.get(key);
        if (!acc) {
          acc = {
            netA,
            netB,
            layer,
            parallelLengthMm: 0,
            spacingWeightedSum: 0,
            kLWeightedSum: 0,
            nextWeightedSum: 0,
            mutualInductanceNH: 0,
            mutualCapacitancePF: 0,
            fextCoeffPerNs: 0,
          };
          aggMap.set(key, acc);
        }
        acc.parallelLengthMm += parallelLengthMm;
        acc.spacingWeightedSum += spacingMm * parallelLengthMm;
        acc.kLWeightedSum += kL * parallelLengthMm;
        acc.nextWeightedSum += nextCoeff * parallelLengthMm;
        acc.mutualInductanceNH += mutualInductanceNH;
        acc.mutualCapacitancePF += mutualCapacitancePF;
        acc.fextCoeffPerNs += fextCoeffPerNs;
      }
    }
  }

  const results: TraceCouplingEntry[] = [];
  for (const acc of aggMap.values()) {
    const len = Math.max(acc.parallelLengthMm, 1e-9);
    results.push({
      netA: acc.netA,
      netB: acc.netB,
      layer: acc.layer,
      parallelLengthMm: acc.parallelLengthMm,
      spacingMm: acc.spacingWeightedSum / len,
      mutualInductanceNH: acc.mutualInductanceNH,
      mutualCapacitancePF: acc.mutualCapacitancePF,
      couplingCoeff: acc.kLWeightedSum / len,
      nextCoeff: acc.nextWeightedSum / len,
      fextCoeffPerNs: acc.fextCoeffPerNs,
    });
  }

  results.sort((x, y) => {
    if (x.netA !== y.netA) return x.netA < y.netA ? -1 : 1;
    if (x.netB !== y.netB) return x.netB < y.netB ? -1 : 1;
    if (x.layer !== y.layer) return x.layer < y.layer ? -1 : 1;
    return 0;
  });

  return results;
}
