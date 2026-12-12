// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/epanet — EPANET-MSX Multi-Species Water Quality Reaction Engine.
 *
 * Coupled multi-species reaction kinetics (e.g. chlorine + organic matter + DBP,
 * chloramine + ammonia + nitrite nitrification, or arsenite oxidation) integrated
 * via 4th-order Runge-Kutta (RK4) along EPS advective trajectories.
 */

import { defineSections, opaqueSection, positionalRow, sectionField, TableArena } from "@modelscript/dsl";
import type { EpanetNetwork } from "../types.js";
import { solveExtendedPeriod } from "./extended-period-solver.js";

const MSX_SECTIONS = defineSections({
  SPECIES: positionalRow([
    sectionField("type", "enum", { enumValues: ["BULK", "WALL"] }),
    sectionField("id", "identifier"),
    sectionField("units", "enum", { optional: true, default: "MG", enumValues: ["MG", "UG", "MOL"] }),
    sectionField("initialConcentration", "f64", { optional: true, default: 0 }),
  ]),
  COEFFICIENTS: positionalRow([
    sectionField("kind", "enum", { enumValues: ["CONSTANT", "PARAMETER"] }),
    sectionField("id", "identifier"),
    sectionField("value", "f64"),
  ]),
  PARAMETERS: positionalRow([
    sectionField("kind", "identifier"),
    sectionField("id", "identifier"),
    sectionField("value", "f64"),
  ]),
  PIPES: opaqueSection({ affectsTopology: false }),
  TANKS: opaqueSection({ affectsTopology: false }),
  SOURCES: positionalRow([
    sectionField("type", "identifier"),
    sectionField("nodeId", "identifier"),
    sectionField("speciesId", "identifier"),
    sectionField("strength", "f64"),
  ]),
});

/** Safe recursive-descent arithmetic evaluator for `.msx` reaction rate expressions. */
function evalMsxExpr(expr: string, env: Record<string, number>): number {
  let pos = 0;
  const s = expr.trim();
  const skipWs = () => {
    while (pos < s.length && s.charCodeAt(pos) <= 32) pos++;
  };
  const parseExpr = (): number => {
    let left = parseTerm();
    while (true) {
      skipWs();
      if (s[pos] === "+") {
        pos++;
        left += parseTerm();
      } else if (s[pos] === "-") {
        pos++;
        left -= parseTerm();
      } else break;
    }
    return left;
  };
  const parseTerm = (): number => {
    let left = parsePower();
    while (true) {
      skipWs();
      if (s[pos] === "*") {
        pos++;
        left *= parsePower();
      } else if (s[pos] === "/") {
        pos++;
        const r = parsePower();
        left = r !== 0 ? left / r : 0;
      } else break;
    }
    return left;
  };
  const parsePower = (): number => {
    let base = parseUnary();
    skipWs();
    if (s[pos] === "^") {
      pos++;
      base = Math.pow(base, parsePower());
    }
    return base;
  };
  const parseUnary = (): number => {
    skipWs();
    if (s[pos] === "-") {
      pos++;
      return -parseUnary();
    }
    if (s[pos] === "+") {
      pos++;
      return parseUnary();
    }
    return parsePrimary();
  };
  const parsePrimary = (): number => {
    skipWs();
    if (s[pos] === "(") {
      pos++;
      const v = parseExpr();
      skipWs();
      if (s[pos] === ")") pos++;
      return v;
    }
    const start = pos;
    const ch = s[pos] ?? "";
    if ((ch >= "0" && ch <= "9") || ch === ".") {
      while (pos < s.length && /[0-9.eE+-]/.test(s[pos]!)) {
        if ((s[pos] === "+" || s[pos] === "-") && s[pos - 1] !== "e" && s[pos - 1] !== "E") break;
        pos++;
      }
      return Number(s.slice(start, pos)) || 0;
    }
    while (pos < s.length && /[A-Za-z0-9_]/.test(s[pos]!)) pos++;
    const ident = s.slice(start, pos);
    skipWs();
    if (s[pos] === "(") {
      pos++;
      const arg = parseExpr();
      skipWs();
      if (s[pos] === ")") pos++;
      const fn = ident.toLowerCase();
      if (fn === "exp") return Math.exp(arg);
      if (fn === "log" || fn === "ln") return arg > 0 ? Math.log(arg) : 0;
      if (fn === "sqrt") return arg >= 0 ? Math.sqrt(arg) : 0;
      return arg;
    }
    return env[ident] ?? env[ident.toUpperCase()] ?? 0;
  };
  return parseExpr();
}

/**
 * Parses an EPANET-MSX `.msx` text deck using `@modelscript/dsl` `TableArena`
 * into an executable `MsxModelSpec`.
 */
export function parseMsxDeck(source: string): MsxModelSpec {
  const arena = TableArena.fromSource(source, MSX_SECTIONS);
  const species: MsxSpeciesDef[] = [];
  const coefficients: Record<string, number> = {};
  const pipeRates: Record<string, string> = {};
  const tankRates: Record<string, string> = {};

  const spSlab = arena.slabs.get("SPECIES");
  if (spSlab) {
    const types = spSlab.strCols.get("type")!;
    const ids = spSlab.strCols.get("id")!;
    const units = spSlab.strCols.get("units")!;
    const initC = spSlab.f64Cols.get("initialConcentration")!;
    for (let i = 0; i < spSlab.rowCount; i++) {
      if (!ids[i]) continue;
      species.push({
        id: ids[i]!,
        type: types[i] === "WALL" ? "WALL" : "BULK",
        units: (units[i] as "MG" | "UG" | "MOL") || "MG",
        initialConcentration: initC[i]!,
      });
    }
  }

  const coeffSlab = arena.slabs.get("COEFFICIENTS");
  if (coeffSlab) {
    const ids = coeffSlab.strCols.get("id")!;
    const vals = coeffSlab.f64Cols.get("value")!;
    for (let i = 0; i < coeffSlab.rowCount; i++) {
      if (ids[i]) coefficients[ids[i]!] = vals[i]!;
    }
  }

  const srcSlab = arena.slabs.get("SOURCES");
  if (srcSlab) {
    const spIds = srcSlab.strCols.get("speciesId")!;
    const strengths = srcSlab.f64Cols.get("strength")!;
    for (let i = 0; i < srcSlab.rowCount; i++) {
      const sp = species.find((s) => s.id.toLowerCase() === spIds[i]?.toLowerCase());
      if (sp) sp.sourceConcentration = strengths[i]!;
    }
  }

  const parseRateSlab = (slabName: string, target: Record<string, string>) => {
    const slab = arena.slabs.get(slabName);
    if (!slab) return;
    for (let i = 0; i < slab.rowCount; i++) {
      const raw = arena.source.slice(slab.rowStartOffsets[i]!, slab.rowEndOffsets[i]!).split(";")[0]!.trim();
      const parts = raw.split(/\s+/);
      if (parts[0]?.toUpperCase() === "RATE" && parts[1] && parts.length >= 3) {
        target[parts[1]!] = parts.slice(2).join(" ");
      }
    }
  };
  parseRateSlab("PIPES", pipeRates);
  parseRateSlab("TANKS", tankRates);

  return {
    species,
    coefficients,
    rateFn: (conc, coeffs, ctx) => {
      const env: Record<string, number> = { ...coeffs, ...conc, D: ctx.pipeDiameterM };
      const rates = ctx.isTank && Object.keys(tankRates).length > 0 ? tankRates : pipeRates;
      const out: Record<string, number> = {};
      for (const sp of species) {
        const expr = rates[sp.id];
        out[sp.id] = expr ? evalMsxExpr(expr, env) : 0;
      }
      return out;
    },
  };
}

export interface MsxSpeciesDef {
  id: string;
  type: "BULK" | "WALL";
  units: "MG" | "UG" | "MOL";
  initialConcentration: number;
  sourceConcentration?: number | undefined;
}

export interface MsxModelSpec {
  species: MsxSpeciesDef[];
  coefficients: Record<string, number>;
  /**
   * Computes dC/dt [conc/s] for each species given current concentrations and coefficients.
   */
  rateFn: (
    conc: Record<string, number>,
    coeffs: Record<string, number>,
    context: { pipeDiameterM: number; isTank: boolean },
  ) => Record<string, number>;
}

export interface MsxSimulationOptions {
  durationHours?: number | undefined;
  timeStepMinutes?: number | undefined;
}

export interface MsxSimulationResult {
  timeHours: number[];
  speciesIds: string[];
  /** nodeId -> speciesId -> concentration time series */
  nodeSeries: Map<string, Record<string, number[]>>;
}

export function solveMsxWaterQuality(
  net: EpanetNetwork,
  spec: MsxModelSpec,
  options?: MsxSimulationOptions,
): MsxSimulationResult {
  const durationH = options?.durationHours ?? net.options.durationHours ?? 24;
  const dtMin = options?.timeStepMinutes ?? 15;
  const dtSec = dtMin * 60.0;
  const totalSteps = Math.max(1, Math.ceil((durationH * 60.0) / dtMin));

  const eps = solveExtendedPeriod(net, { durationHours: durationH });
  const speciesIds = spec.species.map((s) => s.id);
  const allNodes = [
    ...net.reservoirs.map((r) => ({ id: r.id, isReservoir: true, isTank: false })),
    ...net.tanks.map((t) => ({ id: t.id, isReservoir: false, isTank: true })),
    ...net.junctions.map((j) => ({ id: j.id, isReservoir: false, isTank: false })),
  ];

  let curState = new Map<string, Record<string, number>>();
  const nodeSeries = new Map<string, Record<string, number[]>>();

  for (const n of allNodes) {
    const init: Record<string, number> = {};
    const series: Record<string, number[]> = {};
    for (const sp of spec.species) {
      const c0 = n.isReservoir ? (sp.sourceConcentration ?? sp.initialConcentration) : sp.initialConcentration;
      init[sp.id] = c0;
      series[sp.id] = [c0];
    }
    curState.set(n.id, init);
    nodeSeries.set(n.id, series);
  }

  const rk4Step = (c0: Record<string, number>, pipeDiameterM: number, isTank: boolean): Record<string, number> => {
    const ctx = { pipeDiameterM, isTank };
    const k1 = spec.rateFn(c0, spec.coefficients, ctx);
    const s2: Record<string, number> = {};
    for (const id of speciesIds) s2[id] = Math.max(0, (c0[id] ?? 0) + 0.5 * dtSec * (k1[id] ?? 0));
    const k2 = spec.rateFn(s2, spec.coefficients, ctx);
    const s3: Record<string, number> = {};
    for (const id of speciesIds) s3[id] = Math.max(0, (c0[id] ?? 0) + 0.5 * dtSec * (k2[id] ?? 0));
    const k3 = spec.rateFn(s3, spec.coefficients, ctx);
    const s4: Record<string, number> = {};
    for (const id of speciesIds) s4[id] = Math.max(0, (c0[id] ?? 0) + dtSec * (k3[id] ?? 0));
    const k4 = spec.rateFn(s4, spec.coefficients, ctx);

    const out: Record<string, number> = {};
    for (const id of speciesIds) {
      const next =
        (c0[id] ?? 0) + (dtSec / 6.0) * ((k1[id] ?? 0) + 2 * (k2[id] ?? 0) + 2 * (k3[id] ?? 0) + (k4[id] ?? 0));
      out[id] = Math.max(0, next);
    }
    return out;
  };

  const timeHours: number[] = [0.0];
  let epsIdx = 0;

  for (let step = 1; step <= totalSteps; step++) {
    const tH = (step * dtMin) / 60.0;
    timeHours.push(tH);
    while (epsIdx + 1 < eps.steps.length && eps.steps[epsIdx + 1]!.timeHours <= tH) {
      epsIdx++;
    }
    const linkFlows = eps.steps[epsIdx]?.linkFlows ?? new Map<string, number>();

    const nextState = new Map<string, Record<string, number>>();
    for (const n of allNodes) {
      if (n.isReservoir) {
        const resC = curState.get(n.id)!;
        nextState.set(n.id, { ...resC });
        for (const id of speciesIds) nodeSeries.get(n.id)![id]!.push(resC[id]!);
        continue;
      }

      // Flow-weighted incoming advection
      const acc: Record<string, number> = {};
      for (const id of speciesIds) acc[id] = 0;
      let totalW = 0;
      let avgDiam = 0.2;

      for (const p of net.pipes) {
        const q = linkFlows.get(p.id) ?? 0;
        const toNode = q >= 0 ? p.node2 : p.node1;
        if (toNode !== n.id) continue;
        const fromNode = q >= 0 ? p.node1 : p.node2;
        const w = Math.max(0.01, Math.abs(q));
        const diamM = p.diameter > 5 ? p.diameter / 1000 : p.diameter;
        const reacted = rk4Step(curState.get(fromNode) ?? curState.get(n.id)!, diamM, false);
        for (const id of speciesIds) acc[id] = (acc[id] ?? 0) + (reacted[id] ?? 0) * w;
        totalW += w;
        avgDiam = diamM;
      }

      const mixed: Record<string, number> = {};
      if (totalW > 0) {
        for (const id of speciesIds) mixed[id] = (acc[id] ?? 0) / totalW;
      } else {
        const selfReacted = rk4Step(curState.get(n.id)!, avgDiam, n.isTank);
        for (const id of speciesIds) mixed[id] = selfReacted[id] ?? 0;
      }

      nextState.set(n.id, mixed);
      for (const id of speciesIds) nodeSeries.get(n.id)![id]!.push(mixed[id]!);
    }
    curState = nextState;
  }

  return { timeHours, speciesIds, nodeSeries };
}
