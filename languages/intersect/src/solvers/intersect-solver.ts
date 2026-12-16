// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/intersect — 3D TPFA Multiphase Reservoir & IxPy Field-Management Solver.
 *
 * Extends @modelscript/eclipse's 3D Two-Point Flux Approximation (TPFA) IMPES solver
 * (`solveReservoirDepletion` physics) with per-step IxPy / IXF `WELL_CONSTRAINT` and
 * `FM_ACTION` field-management clamping (`MIN_BHP`, `MAX_OIL_RATE`, `MAX_WATER_CUT`,
 * `MAX_GAS_RATE`, `SHUT` triggers).
 */

import type {
  ReservoirSimulationResult,
  ReservoirSolverOptions,
  ReservoirStepRecord,
  WellProductionSample,
} from "@modelscript/eclipse/solvers";
import type { IntersectDeck, IxfBlock } from "../types.js";

export interface IntersectSolverOptions extends ReservoirSolverOptions {
  /** Enable IxPy / IXF field-management clamping during time stepping (default: true). */
  enableFieldManagement?: boolean | undefined;
}

export interface IntersectSimulationResult extends ReservoirSimulationResult {
  /** Unique list of triggered field-management constraints/actions (e.g. `"PROD1:MIN_BHP"`). */
  activeConstraintsTriggered: string[];
}

interface WellFmRule {
  minBhp?: number | undefined;
  maxOilRate?: number | undefined;
  maxWaterCut?: number | undefined;
  maxGasRate?: number | undefined;
  maxWaterRate?: number | undefined;
  maxLiquidRate?: number | undefined;
  unconditionalShut: boolean;
  conditionalShuts: Array<{
    metric: "WATER_CUT" | "BHP" | "PRESSURE" | "TIME";
    op: ">" | ">=" | "<" | "<=";
    threshold: number;
  }>;
  shutLatched: boolean;
}

function getOrCreateRule(map: Map<string, WellFmRule>, target: string): WellFmRule {
  let rule = map.get(target);
  if (!rule) {
    rule = { unconditionalShut: false, conditionalShuts: [], shutLatched: false };
    map.set(target, rule);
  }
  return rule;
}

function parseConditionExpr(
  expr: string,
): { metric: "WATER_CUT" | "BHP" | "PRESSURE" | "TIME"; op: ">" | ">=" | "<" | "<="; threshold: number } | undefined {
  const m =
    /\b(water_cut|wcut|bhp|pressure|p_avg|time|days)\b\s*(>=|<=|>|<)\s*([-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)/i.exec(
      expr,
    );
  if (!m?.[1] || !m[2] || !m[3]) return undefined;
  const threshold = Number(m[3]);
  if (!Number.isFinite(threshold)) return undefined;
  const rawMetric = m[1].toUpperCase();
  const metric =
    rawMetric === "WATER_CUT" || rawMetric === "WCUT"
      ? "WATER_CUT"
      : rawMetric === "BHP"
        ? "BHP"
        : rawMetric === "TIME" || rawMetric === "DAYS"
          ? "TIME"
          : "PRESSURE";
  const op = m[2] as ">" | ">=" | "<" | "<=";
  return { metric, op, threshold };
}

function evaluateCondition(
  cond: { metric: "WATER_CUT" | "BHP" | "PRESSURE" | "TIME"; op: ">" | ">=" | "<" | "<="; threshold: number },
  values: { waterCut: number; bhp: number; pressure: number; timeDays: number },
): boolean {
  const lhs =
    cond.metric === "WATER_CUT"
      ? values.waterCut
      : cond.metric === "BHP"
        ? values.bhp
        : cond.metric === "TIME"
          ? values.timeDays
          : values.pressure;
  switch (cond.op) {
    case ">":
      return lhs > cond.threshold;
    case ">=":
      return lhs >= cond.threshold;
    case "<":
      return lhs < cond.threshold;
    case "<=":
      return lhs <= cond.threshold;
  }
}

function walkIxfBlocks(blocks: IxfBlock[], fn: (block: IxfBlock) => void): void {
  for (const b of blocks) {
    fn(b);
    if (b.children.length > 0) walkIxfBlocks(b.children, fn);
  }
}

function extractFieldManagementRules(deck: IntersectDeck): {
  wellRules: Map<string, WellFmRule>;
  groupRules: Map<string, WellFmRule>;
} {
  const wellRules = new Map<string, WellFmRule>();
  const groupRules = new Map<string, WellFmRule>();

  for (const script of deck.ixpyScripts) {
    for (const c of script.constraints) {
      if (!Number.isFinite(c.value) || c.value < 0) continue;
      const targetMap = c.targetKind === "group" || c.targetKind === "field" ? groupRules : wellRules;
      const rule = getOrCreateRule(targetMap, c.target);
      switch (c.constraintType) {
        case "BHP":
          rule.minBhp = rule.minBhp !== undefined ? Math.max(rule.minBhp, c.value) : c.value;
          break;
        case "ORAT":
        case "RATE":
          rule.maxOilRate = rule.maxOilRate !== undefined ? Math.min(rule.maxOilRate, c.value) : c.value;
          break;
        case "WATER_CUT":
          rule.maxWaterCut = rule.maxWaterCut !== undefined ? Math.min(rule.maxWaterCut, c.value) : c.value;
          break;
        case "GRAT":
          rule.maxGasRate = rule.maxGasRate !== undefined ? Math.min(rule.maxGasRate, c.value) : c.value;
          break;
        case "WRAT":
          rule.maxWaterRate = rule.maxWaterRate !== undefined ? Math.min(rule.maxWaterRate, c.value) : c.value;
          break;
        case "LRAT":
          rule.maxLiquidRate = rule.maxLiquidRate !== undefined ? Math.min(rule.maxLiquidRate, c.value) : c.value;
          break;
        default:
          break;
      }
    }

    // Check if an action in an IxPy script sits inside an `if ...:` guard
    const sourceLines = script.source.split(/\r?\n/);
    for (const act of script.actions) {
      if (act.actionType !== "SHUT") continue;
      const rule = getOrCreateRule(wellRules, act.target);
      if (act.condition) {
        const parsed = parseConditionExpr(act.condition);
        if (parsed) {
          rule.conditionalShuts.push(parsed);
          continue;
        }
      }
      // Inspect surrounding lines in script.source for `if <cond>:` guarding this shut call
      const shutLineIdx = sourceLines.findIndex(
        (line) =>
          (line.includes("shut") || line.includes("SHUT") || line.includes("close")) && line.includes(act.target),
      );
      if (shutLineIdx > 0) {
        const curLine = sourceLines[shutLineIdx] ?? "";
        const curIndent = curLine.search(/\S/);
        let guarded = false;
        for (let k = shutLineIdx - 1; k >= 0; k--) {
          const prev = sourceLines[k] ?? "";
          const trimmedPrev = prev.trim();
          if (!trimmedPrev || trimmedPrev.startsWith("#")) continue;
          const prevIndent = prev.search(/\S/);
          if (prevIndent < curIndent && /^if\b/i.test(trimmedPrev)) {
            const parsed = parseConditionExpr(trimmedPrev);
            if (parsed) {
              rule.conditionalShuts.push(parsed);
              guarded = true;
            }
            break;
          }
          if (prevIndent <= curIndent) break;
        }
        if (guarded) continue;
      }
      rule.unconditionalShut = true;
    }
  }

  walkIxfBlocks(deck.ixfBlocks, (b) => {
    if (b.kind === "WELL_CONSTRAINT") {
      const targetProp = b.properties["WELL"] ?? b.properties["TARGET"];
      const target = typeof targetProp === "string" ? targetProp : b.name;
      if (!target) return;
      const shutProp = b.properties["SHUT"] ?? b.properties["STATUS"] ?? b.properties["ACTION"];
      if (shutProp === true || (typeof shutProp === "string" && shutProp.toUpperCase() === "SHUT")) {
        getOrCreateRule(wellRules, target).unconditionalShut = true;
      }
    } else if (b.kind === "FM_ACTION") {
      const targetProp = b.properties["TARGET"] ?? b.properties["WELL"];
      const target = typeof targetProp === "string" ? targetProp : b.name;
      const actProp = b.properties["ACTION"] ?? b.properties["STATUS"] ?? b.properties["TYPE"];
      const condProp = b.properties["CONDITION"] ?? b.properties["TRIGGER"];
      if (target && typeof actProp === "string" && actProp.toUpperCase() === "SHUT") {
        const rule = getOrCreateRule(wellRules, target);
        if (typeof condProp === "string") {
          const parsed = parseConditionExpr(condProp);
          if (parsed) {
            rule.conditionalShuts.push(parsed);
            return;
          }
        }
        // Only mark unconditional if not already registered with a conditional guard
        if (rule.conditionalShuts.length === 0) {
          rule.unconditionalShut = true;
        }
      }
    }
  });

  return { wellRules, groupRules };
}

function interpolatePvdo(
  pvdo: { pressure: number; fvf: number; viscosity?: number | undefined }[],
  p: number,
): { bo: number; muO: number } {
  const first = pvdo?.[0];
  if (!first) return { bo: 1.25, muO: 1.0 };
  if (p <= first.pressure) return { bo: first.fvf, muO: first.viscosity ?? 1.0 };
  for (let i = 0; i < pvdo.length - 1; i++) {
    const p1 = pvdo[i];
    const p2 = pvdo[i + 1];
    if (!p1 || !p2) continue;
    if (p >= p1.pressure && p <= p2.pressure) {
      const frac = (p - p1.pressure) / (p2.pressure - p1.pressure || 1e-6);
      const bo = p1.fvf + frac * (p2.fvf - p1.fvf);
      const mu1 = p1.viscosity ?? 1.0;
      const mu2 = p2.viscosity ?? 1.0;
      const muO = mu1 + frac * (mu2 - mu1);
      return { bo, muO };
    }
  }
  const last = pvdo[pvdo.length - 1] ?? first;
  return { bo: last.fvf, muO: last.viscosity ?? 1.0 };
}

function interpolateSwof(
  swof: { saturation: number; krPhase: number; krowPhase: number }[],
  sw: number,
): { krw: number; kro: number } {
  const first = swof?.[0];
  if (!first) {
    const swNorm = Math.max(0, Math.min(1, sw));
    return { krw: Math.pow(swNorm, 2), kro: Math.pow(1 - swNorm, 2) };
  }
  if (sw <= first.saturation) return { krw: first.krPhase, kro: first.krowPhase };
  for (let i = 0; i < swof.length - 1; i++) {
    const pt1 = swof[i];
    const pt2 = swof[i + 1];
    if (!pt1 || !pt2) continue;
    if (sw >= pt1.saturation && sw <= pt2.saturation) {
      const frac = (sw - pt1.saturation) / (pt2.saturation - pt1.saturation || 1e-6);
      return {
        krw: pt1.krPhase + frac * (pt2.krPhase - pt1.krPhase),
        kro: pt1.krowPhase + frac * (pt2.krowPhase - pt1.krowPhase),
      };
    }
  }
  const last = swof[swof.length - 1] ?? first;
  return { krw: last.krPhase, kro: last.krowPhase };
}

/**
 * Solves a 3D TPFA multiphase reservoir depletion problem for an INTERSECT deck
 * with per-step IxPy / IXF `WELL_CONSTRAINT` and `FM_ACTION` field-management clamping.
 */
export function solveIntersectReservoir(
  deck: IntersectDeck,
  options?: IntersectSolverOptions,
): IntersectSimulationResult {
  const eclipse = deck.eclipse;
  const isField = eclipse.units === "FIELD";
  const bblPerFt3 = 1.0 / 5.614583;
  const enableFm = options?.enableFieldManagement !== false;

  const { wellRules, groupRules } = enableFm
    ? extractFieldManagementRules(deck)
    : { wellRules: new Map<string, WellFmRule>(), groupRules: new Map<string, WellFmRule>() };
  const triggeredSet = new Set<string>();
  const recordTrigger = (label: string): void => {
    triggeredSet.add(label);
  };

  // 1. Volumetric calculations
  const nx = Math.max(1, eclipse.dimensions.nx);
  const ny = Math.max(1, eclipse.dimensions.ny);
  const nz = Math.max(1, eclipse.dimensions.nz);
  const totalCells = nx * ny * nz;

  const dx = eclipse.grid.dx;
  const dy = eclipse.grid.dy;
  const dz = eclipse.grid.dz;
  const vBulkCell = dx * dy * dz;
  const vBulkTotal = vBulkCell * totalCells;

  const phi = eclipse.grid.poro;
  const vPoreTotal = vBulkTotal * phi;
  const vPore = isField ? vPoreTotal * bblPerFt3 : vPoreTotal;
  const vPoreCellDefault = vPore / totalCells;

  const swc = eclipse.solution.initialSwat ?? eclipse.props.swof[0]?.saturation ?? 0.2;
  const maxSw = eclipse.props.swof[eclipse.props.swof.length - 1]?.saturation ?? 0.85;
  const boi = eclipse.props.pvdo[0]?.fvf ?? 1.25;
  const bgi = eclipse.props.pvdg[0]?.fvf ?? 0.001;

  const stoiip = (vPore * (1.0 - swc)) / boi;
  const sgi = Math.max(0, 1.0 - swc - 0.7);
  const giip = isField ? (vPore * sgi) / (bgi * 1000.0) : (vPore * sgi) / bgi;

  // 2. Initial Reservoir State & 3D TPFA Grid Initialization
  let pres = eclipse.solution.initialPressure ?? 4000.0;
  const initPres = pres;
  const ct = options?.totalCompressibility ?? (isField ? 1.2e-5 : 1.7e-4);

  const cellP = new Float64Array(totalCells);
  const cellSw = new Float64Array(totalCells);
  const cellVp = new Float64Array(totalCells);
  const cellTx = new Float64Array(totalCells);
  const cellTy = new Float64Array(totalCells);
  const cellTz = new Float64Array(totalCells);

  const cDarcy = isField ? 0.001127 : 0.008527;

  for (let idx = 0; idx < totalCells; idx++) {
    cellP[idx] = initPres;
    cellSw[idx] = swc;
    const poroCell = eclipse.grid.poroArray?.[idx] ?? phi;
    cellVp[idx] = Math.max(1e-3, isField ? vBulkCell * poroCell * bblPerFt3 : vBulkCell * poroCell);

    const kx = Math.max(1e-4, eclipse.grid.permXArray?.[idx] ?? eclipse.grid.permX);
    const ky = Math.max(1e-4, eclipse.grid.permYArray?.[idx] ?? eclipse.grid.permY);
    const kz = Math.max(1e-4, eclipse.grid.permZArray?.[idx] ?? eclipse.grid.permZ);

    cellTx[idx] = (cDarcy * kx * dy * dz) / Math.max(1e-3, dx);
    cellTy[idx] = (cDarcy * ky * dx * dz) / Math.max(1e-3, dy);
    cellTz[idx] = (cDarcy * kz * dx * dy) / Math.max(1e-3, dz);
  }

  const faceCellA: number[] = [];
  const faceCellB: number[] = [];
  const faceGeomT: number[] = [];
  const cellIndex = (i: number, j: number, k: number): number => i + j * nx + k * nx * ny;

  for (let k = 0; k < nz; k++) {
    for (let j = 0; j < ny; j++) {
      for (let i = 0; i < nx; i++) {
        const cA = cellIndex(i, j, k);
        if (i + 1 < nx) {
          const cB = cellIndex(i + 1, j, k);
          const tA = cellTx[cA] ?? 0.0;
          const tB = cellTx[cB] ?? 0.0;
          faceCellA.push(cA);
          faceCellB.push(cB);
          faceGeomT.push((2.0 * tA * tB) / Math.max(1e-12, tA + tB));
        }
        if (j + 1 < ny) {
          const cB = cellIndex(i, j + 1, k);
          const tA = cellTy[cA] ?? 0.0;
          const tB = cellTy[cB] ?? 0.0;
          faceCellA.push(cA);
          faceCellB.push(cB);
          faceGeomT.push((2.0 * tA * tB) / Math.max(1e-12, tA + tB));
        }
        if (k + 1 < nz) {
          const cB = cellIndex(i, j, k + 1);
          const tA = cellTz[cA] ?? 0.0;
          const tB = cellTz[cB] ?? 0.0;
          faceCellA.push(cA);
          faceCellB.push(cB);
          faceGeomT.push((2.0 * tA * tB) / Math.max(1e-12, tA + tB));
        }
      }
    }
  }
  const nFaces = faceCellA.length;

  let cumOil = 0.0;
  let cumWater = 0.0;
  let cumGas = 0.0;

  const wellList = Array.from(eclipse.wells.values());
  const wellCellIndices = new Map<string, { cellIdx: number; wi: number }[]>();

  for (const w of wellList) {
    const perfCells: { cellIdx: number; wi: number }[] = [];
    for (const c of w.completions) {
      let wi = c.wellIndex;
      if (wi <= 0) {
        const ro = 0.28 * Math.sqrt(dx * dx + dy * dy) * 0.5;
        const rw = (c.diameter || 0.5) / 2.0;
        const kAvg = Math.sqrt(eclipse.grid.permX * eclipse.grid.permY);
        const factor = isField ? 0.00708 : 0.00852;
        wi = (factor * kAvg * dz) / Math.log(Math.max(1.1, ro / rw));
      }
      if (c.status === "OPEN") {
        const ci = Math.max(0, Math.min(nx - 1, (c.i || w.i || 1) - 1));
        const cj = Math.max(0, Math.min(ny - 1, (c.j || w.j || 1) - 1));
        const kStart = Math.max(0, Math.min(nz - 1, (c.k1 || 1) - 1));
        const kEnd = Math.max(kStart, Math.min(nz - 1, (c.k2 || c.k1 || 1) - 1));
        const nLayers = kEnd - kStart + 1;
        const wiPerLayer = wi / nLayers;
        for (let ck = kStart; ck <= kEnd; ck++) {
          perfCells.push({ cellIdx: cellIndex(ci, cj, ck), wi: wiPerLayer });
        }
      }
    }
    if (perfCells.length === 0) {
      const ci = Math.max(0, Math.min(nx - 1, (w.i || 1) - 1));
      const cj = Math.max(0, Math.min(ny - 1, (w.j || 1) - 1));
      const kAvg = Math.sqrt(eclipse.grid.permX * eclipse.grid.permY);
      const defaultWi = (isField ? 0.00708 : 0.00852) * kAvg * dz;
      perfCells.push({ cellIdx: cellIndex(ci, cj, 0), wi: defaultWi });
    }
    wellCellIndices.set(w.name, perfCells);
  }

  // 3. Time Stepping
  let timeSteps: number[] = [];
  if (options?.totalDays && options?.stepDays && options.stepDays > 0) {
    for (let d = options.stepDays; d <= options.totalDays; d += options.stepDays) {
      timeSteps.push(d);
    }
    const lastStep = timeSteps[timeSteps.length - 1];
    if (lastStep === undefined || lastStep < options.totalDays) {
      timeSteps.push(options.totalDays);
    }
  } else if (eclipse.timeSteps.length > 0) {
    timeSteps = eclipse.timeSteps;
  } else {
    timeSteps = [30, 60, 90, 120, 150, 180, 210, 240, 270, 300, 330, 365];
  }
  const trajectory: ReservoirStepRecord[] = [];
  let currentDay = 0;

  for (let sIdx = 0; sIdx < timeSteps.length; sIdx++) {
    const targetDay = timeSteps[sIdx] ?? currentDay;
    const dtDays = targetDay - currentDay;
    currentDay = targetDay;

    const nSub = Math.max(1, Math.ceil(dtDays / 2.0));
    const subDt = dtDays / nSub;

    let stepOil = 0.0;
    let stepWaterProd = 0.0;
    let stepGasProd = 0.0;
    let latestWellSamples: WellProductionSample[] = [];
    const bg = eclipse.props.pvdg?.[0]?.fvf ?? (isField ? 0.001 : 0.005);

    for (let sub = 0; sub < nSub; sub++) {
      const { bo, muO } = interpolatePvdo(eclipse.props.pvdo, pres);
      const bw = eclipse.props.pvtw?.bw ?? 1.02;
      const muW = eclipse.props.pvtw?.muw ?? 0.5;

      const recoveryFrac = stoiip > 0 ? (cumOil + stepOil) / stoiip : 0.0;
      const displaceableMobileFraction = Math.max(0.1, 1.0 - swc - 0.2);
      const avgSw = Math.min(maxSw, swc + (maxSw - swc) * Math.min(1.0, recoveryFrac / displaceableMobileFraction));
      const { krw, kro } = interpolateSwof(eclipse.props.swof, avgSw);

      const mobW = krw / Math.max(1e-4, muW);
      const mobO = kro / Math.max(1e-4, muO);
      const waterCut = mobW + mobO > 0 ? mobW / (mobW + mobO) : 0.0;

      let subOil = 0.0;
      let subWaterProd = 0.0;
      let subGasProd = 0.0;
      let subWaterInj = 0.0;
      let subGasInj = 0.0;

      const subWellSamples: WellProductionSample[] = [];
      const cellWellResSource = new Float64Array(totalCells);
      const cellWaterSource = new Float64Array(totalCells);
      const subTimeDays = currentDay - dtDays + (sub + 1) * subDt;

      // Track group oil totals for group-level MAX_OIL_RATE clamping
      const producerRates: Array<{
        wellName: string;
        group: string;
        perfs: { cellIdx: number; wi: number }[];
        totalWi: number;
        qOil: number;
        qWater: number;
        qGas: number;
        effWaterCut: number;
        actualBhp: number;
        avgPerfP: number;
        wellMobility: number;
      }> = [];

      for (const w of wellList) {
        const perfs = wellCellIndices.get(w.name) ?? [];
        const totalWi = perfs.reduce((acc, p) => acc + p.wi, 0);
        const wRule = wellRules.get(w.name);
        const gRule = groupRules.get(w.group);
        const fRule = groupRules.get("FIELD");

        if (w.productionControl && w.productionControl.status === "OPEN") {
          const pc = w.productionControl;
          const fmMinBhp = Math.max(wRule?.minBhp ?? -Infinity, gRule?.minBhp ?? -Infinity, fRule?.minBhp ?? -Infinity);
          const bhpLimit = Number.isFinite(fmMinBhp) ? Math.max(pc.bhpLimit, fmMinBhp) : pc.bhpLimit;

          const avgPerfP =
            perfs.length > 0
              ? 0.5 * pres + 0.5 * (perfs.reduce((acc, p) => acc + (cellP[p.cellIdx] ?? 0), 0) / perfs.length)
              : pres;
          const dP = Math.max(0, avgPerfP - bhpLimit);

          const wellMobility = kro / Math.max(0.1, muO * bo);
          const maxRate = totalWi * dP * wellMobility;
          let qOil = Math.min(pc.oilRate > 0 ? pc.oilRate : maxRate, maxRate);

          const avgPerfSw =
            perfs.length > 0 ? perfs.reduce((acc, p) => acc + (cellSw[p.cellIdx] ?? 0), 0) / perfs.length : avgSw;
          const perfRelPerm = interpolateSwof(eclipse.props.swof, Math.max(avgSw, avgPerfSw));
          const perfMobW = perfRelPerm.krw / Math.max(1e-4, muW);
          const perfMobO = perfRelPerm.kro / Math.max(1e-4, muO);
          const effWaterCut = perfMobW + perfMobO > 0 ? Math.max(waterCut, perfMobW / (perfMobW + perfMobO)) : waterCut;

          // 1. Check SHUT triggers (unconditional or conditional) & MAX_WATER_CUT
          let isShut = wRule?.unconditionalShut === true || wRule?.shutLatched === true;
          if (isShut && wRule?.unconditionalShut) {
            recordTrigger(`${w.name}:SHUT`);
          }

          const fmMaxWcut = Math.min(
            wRule?.maxWaterCut ?? Infinity,
            gRule?.maxWaterCut ?? Infinity,
            fRule?.maxWaterCut ?? Infinity,
          );
          if (Number.isFinite(fmMaxWcut) && effWaterCut > fmMaxWcut) {
            isShut = true;
            if (wRule) wRule.shutLatched = true;
            recordTrigger(`${w.name}:MAX_WATER_CUT`);
          }

          let actualBhp =
            pc.oilRate > 0 && qOil < maxRate && totalWi * wellMobility > 0
              ? avgPerfP - qOil / (totalWi * wellMobility)
              : bhpLimit;

          if (!isShut && wRule && wRule.conditionalShuts.length > 0) {
            for (const cond of wRule.conditionalShuts) {
              if (
                evaluateCondition(cond, {
                  waterCut: effWaterCut,
                  bhp: actualBhp,
                  pressure: avgPerfP,
                  timeDays: subTimeDays,
                })
              ) {
                isShut = true;
                wRule.shutLatched = true;
                recordTrigger(`${w.name}:SHUT`);
                break;
              }
            }
          }

          if (isShut) {
            qOil = 0.0;
            actualBhp = avgPerfP;
            producerRates.push({
              wellName: w.name,
              group: w.group,
              perfs,
              totalWi,
              qOil: 0.0,
              qWater: 0.0,
              qGas: 0.0,
              effWaterCut,
              actualBhp,
              avgPerfP,
              wellMobility,
            });
            continue;
          }

          // 2. Check MIN_BHP clamping
          if (Number.isFinite(fmMinBhp) && actualBhp <= fmMinBhp + 1e-6) {
            recordTrigger(`${w.name}:MIN_BHP`);
          }

          // 3. Apply MAX_OIL_RATE clamping
          const fmMaxOil = wRule?.maxOilRate;
          if (fmMaxOil !== undefined && qOil > fmMaxOil) {
            qOil = fmMaxOil;
            actualBhp =
              totalWi * wellMobility > 0 ? Math.max(bhpLimit, avgPerfP - qOil / (totalWi * wellMobility)) : bhpLimit;
            recordTrigger(`${w.name}:MAX_OIL_RATE`);
          }

          let qWater = effWaterCut > 0.001 ? (qOil * effWaterCut) / Math.max(1e-4, 1.0 - effWaterCut) : 0.0;
          const pRatio = Math.max(0.1, Math.min(1.5, pres / initPres));
          const baseGor = isField ? 500.0 : 90.0;
          const solutionGor = baseGor * Math.pow(pRatio, 0.8);
          const producingGor =
            pres < 0.85 * initPres ? solutionGor * (1.0 + 1.2 * (0.85 - pres / initPres)) : solutionGor;
          let qGas = isField ? (qOil * producingGor) / 1000.0 : qOil * producingGor;

          // 4. Apply MAX_GAS_RATE clamping
          const fmMaxGas = Math.min(
            wRule?.maxGasRate ?? Infinity,
            gRule?.maxGasRate ?? Infinity,
            fRule?.maxGasRate ?? Infinity,
          );
          if (Number.isFinite(fmMaxGas) && qGas > fmMaxGas && qGas > 0) {
            const scale = fmMaxGas / qGas;
            qOil *= scale;
            qWater *= scale;
            qGas = fmMaxGas;
            actualBhp =
              totalWi * wellMobility > 0 ? Math.max(bhpLimit, avgPerfP - qOil / (totalWi * wellMobility)) : bhpLimit;
            recordTrigger(`${w.name}:MAX_GAS_RATE`);
          }

          // 5. Apply MAX_WATER_RATE / MAX_LIQUID_RATE if present
          if (wRule?.maxWaterRate !== undefined && qWater > wRule.maxWaterRate && qWater > 0) {
            const scale = wRule.maxWaterRate / qWater;
            qOil *= scale;
            qGas *= scale;
            qWater = wRule.maxWaterRate;
            actualBhp =
              totalWi * wellMobility > 0 ? Math.max(bhpLimit, avgPerfP - qOil / (totalWi * wellMobility)) : bhpLimit;
          }
          if (wRule?.maxLiquidRate !== undefined && qOil + qWater > wRule.maxLiquidRate && qOil + qWater > 0) {
            const scale = wRule.maxLiquidRate / (qOil + qWater);
            qOil *= scale;
            qWater *= scale;
            qGas *= scale;
            actualBhp =
              totalWi * wellMobility > 0 ? Math.max(bhpLimit, avgPerfP - qOil / (totalWi * wellMobility)) : bhpLimit;
          }

          producerRates.push({
            wellName: w.name,
            group: w.group,
            perfs,
            totalWi,
            qOil,
            qWater,
            qGas,
            effWaterCut,
            actualBhp,
            avgPerfP,
            wellMobility,
          });
        } else if (w.injectionControl && w.injectionControl.status === "OPEN") {
          const ic = w.injectionControl;
          const isShut = wRule?.unconditionalShut === true || wRule?.shutLatched === true;
          if (isShut) {
            recordTrigger(`${w.name}:SHUT`);
            subWellSamples.push({
              wellName: w.name,
              oilRate: 0.0,
              waterRate: 0.0,
              gasRate: 0.0,
              waterCut: 0.0,
              bhp: pres,
            });
            continue;
          }

          let qInj = ic.rate;
          if (wRule?.maxWaterRate !== undefined && ic.fluidType === "WATER" && qInj > wRule.maxWaterRate) {
            qInj = wRule.maxWaterRate;
          }
          if (wRule?.maxGasRate !== undefined && ic.fluidType === "GAS" && qInj > wRule.maxGasRate) {
            qInj = wRule.maxGasRate;
            recordTrigger(`${w.name}:MAX_GAS_RATE`);
          }
          const effBhp = wRule?.minBhp !== undefined ? Math.min(ic.bhpLimit, wRule.minBhp) : ic.bhpLimit;

          if (ic.fluidType === "WATER") {
            subWaterInj += qInj * subDt;
            for (const perf of perfs) {
              const wFrac = totalWi > 0 ? perf.wi / totalWi : 1.0 / perfs.length;
              cellWellResSource[perf.cellIdx] = (cellWellResSource[perf.cellIdx] ?? 0) + bw * qInj * wFrac;
              cellWaterSource[perf.cellIdx] = (cellWaterSource[perf.cellIdx] ?? 0) + qInj * wFrac;
            }
          } else {
            subGasInj += qInj * subDt;
            for (const perf of perfs) {
              const wFrac = totalWi > 0 ? perf.wi / totalWi : 1.0 / perfs.length;
              cellWellResSource[perf.cellIdx] = (cellWellResSource[perf.cellIdx] ?? 0) + bg * qInj * wFrac;
            }
          }
          subWellSamples.push({
            wellName: w.name,
            oilRate: 0.0,
            waterRate: ic.fluidType === "WATER" ? -qInj : 0.0,
            gasRate: ic.fluidType === "GAS" ? -qInj : 0.0,
            waterCut: 0.0,
            bhp: effBhp,
          });
        }
      }

      // Apply group-level & field-level MAX_OIL_RATE proportional scaling if exceeded
      for (const [grpName, gRule] of groupRules.entries()) {
        if (gRule.maxOilRate === undefined) continue;
        const members = grpName === "FIELD" ? producerRates : producerRates.filter((p) => p.group === grpName);
        const totalGrpOil = members.reduce((acc, m) => acc + m.qOil, 0);
        if (totalGrpOil > gRule.maxOilRate && totalGrpOil > 0) {
          const scale = gRule.maxOilRate / totalGrpOil;
          for (const m of members) {
            m.qOil *= scale;
            m.qWater *= scale;
            m.qGas *= scale;
            if (m.totalWi * m.wellMobility > 0) {
              m.actualBhp = Math.max(m.actualBhp, m.avgPerfP - m.qOil / (m.totalWi * m.wellMobility));
            }
          }
          recordTrigger(`${grpName}:MAX_OIL_RATE`);
        }
      }

      // Accumulate producer fluxes and cell sources
      for (const p of producerRates) {
        subOil += p.qOil * subDt;
        subWaterProd += p.qWater * subDt;
        subGasProd += p.qGas * subDt;

        const qResTotalRate = bo * p.qOil + bw * p.qWater + bg * p.qGas;
        for (const perf of p.perfs) {
          const wFrac = p.totalWi > 0 ? perf.wi / p.totalWi : 1.0 / p.perfs.length;
          cellWellResSource[perf.cellIdx] = (cellWellResSource[perf.cellIdx] ?? 0) - qResTotalRate * wFrac;
          cellWaterSource[perf.cellIdx] = (cellWaterSource[perf.cellIdx] ?? 0) - p.qWater * wFrac;
        }

        subWellSamples.push({
          wellName: p.wellName,
          oilRate: p.qOil,
          waterRate: p.qWater,
          gasRate: p.qGas,
          waterCut: p.effWaterCut,
          bhp: p.actualBhp,
        });
      }

      stepOil += subOil;
      stepWaterProd += subWaterProd;
      stepGasProd += subGasProd;
      latestWellSamples = subWellSamples;

      // Global Material Balance
      const vProdRes = bo * subOil + bw * subWaterProd + bg * subGasProd;
      const vInjRes = bw * subWaterInj + bg * subGasInj;
      const netDeltaVp = vProdRes - vInjRes;
      const deltaP = netDeltaVp / (vPore * ct);
      pres = Math.max(100.0, pres - deltaP);

      // 3D TPFA IMPES Pressure & Saturation Solve
      if (totalCells > 0 && nFaces > 0) {
        const faceTotalT = new Float64Array(nFaces);
        const faceWaterT = new Float64Array(nFaces);

        for (let f = 0; f < nFaces; f++) {
          const cA = faceCellA[f] ?? 0;
          const cB = faceCellB[f] ?? 0;
          const geomT = faceGeomT[f] ?? 0.0;
          const upCell = (cellP[cA] ?? 0.0) >= (cellP[cB] ?? 0.0) ? cA : cB;
          const swUp = cellSw[upCell] ?? 0.0;
          const pUp = cellP[upCell] ?? 0.0;

          const pvtUp = interpolatePvdo(eclipse.props.pvdo, pUp);
          const relUp = interpolateSwof(eclipse.props.swof, swUp);

          const tOil = geomT * (relUp.kro / Math.max(1e-4, pvtUp.muO * pvtUp.bo));
          const tWat = geomT * (relUp.krw / Math.max(1e-4, muW * bw));

          faceWaterT[f] = tWat;
          faceTotalT[f] = pvtUp.bo * tOil + bw * tWat;
        }

        const diag = new Float64Array(totalCells);
        const rhs = new Float64Array(totalCells);
        for (let i = 0; i < totalCells; i++) {
          const accum = ((cellVp[i] ?? 0.0) * ct) / Math.max(1e-4, subDt);
          diag[i] = accum;
          rhs[i] = accum * (cellP[i] ?? 0.0) + (cellWellResSource[i] ?? 0.0);
        }
        for (let f = 0; f < nFaces; f++) {
          const cA = faceCellA[f] ?? 0;
          const cB = faceCellB[f] ?? 0;
          const tTot = faceTotalT[f] ?? 0.0;
          diag[cA] = (diag[cA] ?? 0) + tTot;
          diag[cB] = (diag[cB] ?? 0) + tTot;
        }

        const nIter = 12;
        for (let iter = 0; iter < nIter; iter++) {
          const offDiagSum = new Float64Array(totalCells);
          for (let f = 0; f < nFaces; f++) {
            const cA = faceCellA[f] ?? 0;
            const cB = faceCellB[f] ?? 0;
            const tTot = faceTotalT[f] ?? 0.0;
            offDiagSum[cA] = (offDiagSum[cA] ?? 0) + tTot * (cellP[cB] ?? 0.0);
            offDiagSum[cB] = (offDiagSum[cB] ?? 0) + tTot * (cellP[cA] ?? 0.0);
          }
          for (let i = 0; i < totalCells; i++) {
            const pNew = ((rhs[i] ?? 0.0) + (offDiagSum[i] ?? 0.0)) / Math.max(1e-9, diag[i] ?? 0.0);
            cellP[i] = Math.max(100.0, 0.25 * (cellP[i] ?? 0.0) + 0.75 * pNew);
          }
        }

        let sumCellP = 0.0;
        for (let i = 0; i < totalCells; i++) {
          sumCellP += cellP[i] ?? 0.0;
        }
        const meanCellP = sumCellP / totalCells;
        const shiftP = pres - meanCellP;
        for (let i = 0; i < totalCells; i++) {
          cellP[i] = Math.max(100.0, (cellP[i] ?? 0.0) + shiftP);
        }

        const netWaterFlux = new Float64Array(totalCells);
        for (let f = 0; f < nFaces; f++) {
          const cA = faceCellA[f] ?? 0;
          const cB = faceCellB[f] ?? 0;
          const qWatAB = (faceWaterT[f] ?? 0.0) * ((cellP[cA] ?? 0.0) - (cellP[cB] ?? 0.0));
          netWaterFlux[cA] = (netWaterFlux[cA] ?? 0) - qWatAB;
          netWaterFlux[cB] = (netWaterFlux[cB] ?? 0) + qWatAB;
        }

        for (let i = 0; i < totalCells; i++) {
          const vpCell = cellVp[i] ?? vPoreCellDefault;
          const dSw = (((netWaterFlux[i] ?? 0.0) + (cellWaterSource[i] ?? 0.0)) * bw * subDt) / Math.max(1e-3, vpCell);
          cellSw[i] = Math.max(swc, Math.min(maxSw, (cellSw[i] ?? 0.0) + dSw));
        }
      }
    }

    cumOil += stepOil;
    cumWater += stepWaterProd;
    cumGas += stepGasProd;

    const overallWc = cumOil + cumWater > 0 ? cumWater / (cumOil + cumWater) : 0.0;

    trajectory.push({
      timeDays: currentDay,
      averagePressure: pres,
      cumulativeOil: cumOil,
      cumulativeWater: cumWater,
      cumulativeGas: cumGas,
      waterCut: overallWc,
      wells: latestWellSamples,
      cellPressures: Array.from(cellP),
      cellWaterSaturations: Array.from(cellSw),
    });
  }

  const recoveryFactor = stoiip > 0 ? cumOil / stoiip : 0.0;

  return {
    title: eclipse.title,
    units: eclipse.units,
    poreVolume: vPore,
    stoiip,
    giip,
    initialPressure: initPres,
    finalPressure: pres,
    recoveryFactor,
    cumulativeOilProduced: cumOil,
    stepsCount: trajectory.length,
    trajectory,
    cellPressures: Array.from(cellP),
    cellWaterSaturations: Array.from(cellSw),
    activeConstraintsTriggered: Array.from(triggeredSet),
  };
}
