// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/epanet — Extended Period Simulation (EPS) Dynamic Engine.
 *
 * Simulates extended-duration hydraulic behavior (24h to 168h) in municipal water distribution networks:
 * - Time-marching integration of storage tank level and volume dynamics (dV/dt = Qin - Qout).
 * - Multi-pattern diurnal demand curves for residential, commercial, and industrial loads.
 * - Dynamic operational control rule evaluation (tank level triggers, timer switching).
 * - Pumping energy consumption tracking (kW and cumulative kWh).
 */

import type { EpanetCurvePoint, EpanetNetwork, EpanetParsedRule, EpanetRuleCondition, EpanetTank } from "../types.js";
import type { SparseLdltPlan } from "./sparse-ldlt.js";
import {
  solveHydraulics,
  type EpanetHydraulicResult,
  type EpanetPddOptions,
  type EpanetSolverOptions,
  type EpanetTrialTraceEntry,
} from "./todini-ggm.js";
import type { WasmSparseLdltSession } from "./wasm-ldlt-bridge.js";

function interpolateCurve(pts: EpanetCurvePoint[], xVal: number): number {
  if (pts.length === 0) return 0;
  if (pts.length === 1 || xVal <= pts[0]!.x) return pts[0]!.y;
  const last = pts[pts.length - 1]!;
  if (xVal >= last.x) return last.y;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i]!;
    const b = pts[i + 1]!;
    if (xVal >= a.x && xVal <= b.x) {
      const dx = b.x - a.x;
      if (Math.abs(dx) < 1e-12) return a.y;
      return a.y + ((xVal - a.x) / dx) * (b.y - a.y);
    }
  }
  return last.y;
}

function invertCurve(pts: EpanetCurvePoint[], yVal: number): number {
  if (pts.length === 0) return 0;
  if (pts.length === 1 || yVal <= pts[0]!.y) return pts[0]!.x;
  const last = pts[pts.length - 1]!;
  if (yVal >= last.y) return last.x;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i]!;
    const b = pts[i + 1]!;
    if (yVal >= a.y && yVal <= b.y) {
      const dy = b.y - a.y;
      if (Math.abs(dy) < 1e-12) return a.x;
      return a.x + ((yVal - a.y) / dy) * (b.x - a.x);
    }
  }
  return last.x;
}

function tankLevelToVolume(t: EpanetTank, level: number, curveMap: Map<string, EpanetCurvePoint[]>): number {
  if (t.volCurveId) {
    const pts = curveMap.get(t.volCurveId.toLowerCase());
    if (pts && pts.length >= 2) {
      return interpolateCurve(pts, level);
    }
  }
  const diam = Math.max(0.5, t.diameter);
  const area = (Math.PI * diam * diam) / 4.0;
  return t.minVol + area * Math.max(0.0, level - t.minLevel);
}

function tankVolumeToLevel(t: EpanetTank, volume: number, curveMap: Map<string, EpanetCurvePoint[]>): number {
  if (t.volCurveId) {
    const pts = curveMap.get(t.volCurveId.toLowerCase());
    if (pts && pts.length >= 2) {
      return Math.max(t.minLevel, Math.min(t.maxLevel, invertCurve(pts, volume)));
    }
  }
  const diam = Math.max(0.5, t.diameter);
  const area = (Math.PI * diam * diam) / 4.0;
  const level = t.minLevel + Math.max(0.0, volume - t.minVol) / area;
  return Math.max(t.minLevel, Math.min(t.maxLevel, level));
}

function compareRuleOp(lhs: string | number, op: EpanetRuleCondition["operator"], rhs: string | number): boolean {
  if (typeof lhs === "string" || typeof rhs === "string") {
    const lStr = String(lhs).toUpperCase();
    const rStr = String(rhs).toUpperCase();
    if (op === "IS" || op === "=") return lStr === rStr;
    if (op === "NOT" || op === "<>") return lStr !== rStr;
    return false;
  }
  switch (op) {
    case "IS":
    case "=":
      return Math.abs(lhs - rhs) < 1e-6;
    case "NOT":
    case "<>":
      return Math.abs(lhs - rhs) >= 1e-6;
    case "ABOVE":
    case ">":
      return lhs > rhs;
    case "BELOW":
    case "<":
      return lhs < rhs;
    case ">=":
      return lhs >= rhs;
    case "<=":
      return lhs <= rhs;
    default:
      return false;
  }
}

function evaluateRuleCondition(
  cond: EpanetRuleCondition,
  tHours: number,
  startClockTimeHours: number,
  currentTankLevels: Map<string, number>,
  currentLinkStatuses: Map<string, "OPEN" | "CLOSED">,
  prevStep: EpanetEpsStep | undefined,
): boolean {
  let lhs: string | number = 0;
  if (cond.objectType === "SYSTEM") {
    lhs = cond.attribute === "CLOCKTIME" ? (tHours + startClockTimeHours) % 24.0 : tHours;
  } else if (cond.objectId) {
    const idLower = cond.objectId.toLowerCase();
    if (cond.attribute === "LEVEL" && currentTankLevels.has(idLower)) {
      lhs = currentTankLevels.get(idLower)!;
    } else if (cond.attribute === "STATUS") {
      lhs = currentLinkStatuses.get(idLower) ?? "OPEN";
    } else if (prevStep) {
      if (cond.attribute === "PRESSURE") {
        lhs = prevStep.nodePressures.get(cond.objectId) ?? 0;
      } else if (cond.attribute === "HEAD" || cond.attribute === "GRADE") {
        lhs = prevStep.nodeHeads.get(cond.objectId) ?? 0;
      } else if (cond.attribute === "DEMAND") {
        lhs = prevStep.nodeDemands.get(cond.objectId) ?? 0;
      } else if (cond.attribute === "FLOW") {
        lhs = prevStep.linkFlows.get(cond.objectId) ?? 0;
      }
    }
  }
  return compareRuleOp(lhs, cond.operator, cond.value);
}

function evaluateParsedRules(
  rules: EpanetParsedRule[],
  tHours: number,
  startClockTimeHours: number,
  currentTankLevels: Map<string, number>,
  currentLinkStatuses: Map<string, "OPEN" | "CLOSED">,
  currentPumpSpeeds: Map<string, number>,
  currentValveSettings: Map<string, number>,
  pumpIds: Set<string>,
  prevStep: EpanetEpsStep | undefined,
): void {
  if (rules.length === 0) return;
  const sorted = [...rules].sort((a, b) => a.priority - b.priority);
  for (const rule of sorted) {
    if (rule.conditions.length === 0) continue;
    let result = evaluateRuleCondition(
      rule.conditions[0]!,
      tHours,
      startClockTimeHours,
      currentTankLevels,
      currentLinkStatuses,
      prevStep,
    );
    for (let i = 1; i < rule.conditions.length; i++) {
      const c = rule.conditions[i]!;
      const cRes = evaluateRuleCondition(
        c,
        tHours,
        startClockTimeHours,
        currentTankLevels,
        currentLinkStatuses,
        prevStep,
      );
      result = c.conjunction === "OR" ? result || cRes : result && cRes;
    }
    const actions = result ? rule.thenActions : rule.elseActions;
    for (const act of actions) {
      const linkKey = act.objectId.toLowerCase();
      if (act.attribute === "STATUS") {
        const st = String(act.value).toUpperCase() === "CLOSED" ? "CLOSED" : "OPEN";
        currentLinkStatuses.set(linkKey, st);
      } else if (act.attribute === "SETTING" && typeof act.value === "number") {
        if (pumpIds.has(linkKey) || act.objectType === "PUMP") {
          currentPumpSpeeds.set(linkKey, act.value);
        } else {
          currentValveSettings.set(linkKey, act.value);
        }
      }
    }
  }
}

export interface EpanetEpsStep {
  timeSeconds: number;
  timeHours: number;
  converged: boolean;
  iterations: number;
  nodeHeads: Map<string, number>;
  nodePressures: Map<string, number>;
  nodeDemands: Map<string, number>;
  linkFlows: Map<string, number>;
  linkVelocities: Map<string, number>;
  tankLevels: Map<string, number>;
  tankVolumes: Map<string, number>;
  pumpPowersKw: Map<string, number>;
  trialTrace?: EpanetTrialTraceEntry[] | undefined;
  statusEvents?: string[] | undefined;
}

export interface EpanetEpsOptions {
  durationHours?: number | undefined; // default 24h
  stepHours?: number | undefined; // default 1h
  patternStepHours?: number | undefined; // default 1h
  eventSubstepping?: boolean | undefined; // emit extra sub-step snapshots when tanks hit min/max mid-step
  pdd?: EpanetPddOptions | undefined;
  maxIterations?: number | undefined;
  tolerance?: number | undefined;
  useWasm?: boolean | undefined;
}

export interface EpanetEpsResult {
  steps: EpanetEpsStep[];
  totalEnergyKwh: number;
  minSystemPressure: number;
  maxSystemPressure: number;
  criticalJunctions: string[];
}

/**
 * Executes a full Extended Period Simulation (EPS) over the configured time horizon.
 */
export function solveExtendedPeriod(net: EpanetNetwork, options?: EpanetEpsOptions): EpanetEpsResult {
  const durationHours = options?.durationHours ?? net.options?.durationHours ?? 24;
  const stepHours = options?.stepHours ?? net.options?.hydraulicStepHours ?? 1;
  const patternStepHours = options?.patternStepHours ?? net.options?.patternStepHours ?? 1;
  const patternStartHours = net.options?.patternStartHours ?? 0;
  const stepSeconds = stepHours * 3600;

  // Current dynamic state
  const currentTankLevels = new Map<string, number>();
  for (const t of net.tanks) {
    currentTankLevels.set(t.id.toLowerCase(), t.initLevel);
  }

  const currentLinkStatuses = new Map<string, "OPEN" | "CLOSED">();
  for (const p of net.pipes) {
    currentLinkStatuses.set(p.id.toLowerCase(), p.status === "CLOSED" ? "CLOSED" : "OPEN");
  }
  for (const pump of net.pumps ?? []) {
    currentLinkStatuses.set(pump.id.toLowerCase(), pump.status === "CLOSED" ? "CLOSED" : "OPEN");
  }
  for (const v of net.valves ?? []) {
    currentLinkStatuses.set(v.id.toLowerCase(), "OPEN");
  }

  // Pre-index patterns and curves (case-insensitive)
  const patternMap = new Map<string, number[]>();
  for (const pat of net.patterns ?? []) {
    patternMap.set(pat.id.toLowerCase(), pat.multipliers);
  }
  const curveMap = new Map<string, EpanetCurvePoint[]>();
  for (const c of net.curves ?? []) {
    curveMap.set(c.id.toLowerCase(), c.points);
  }

  const pumpIds = new Set<string>((net.pumps ?? []).map((p) => p.id.toLowerCase()));
  const currentPumpSpeeds = new Map<string, number>();
  const currentValveSettings = new Map<string, number>();

  const steps: EpanetEpsStep[] = [];
  let totalEnergyKwh = 0.0;
  let minSystemPressure = Number.POSITIVE_INFINITY;
  let maxSystemPressure = Number.NEGATIVE_INFINITY;
  const criticalJuncSet = new Set<string>();

  // G_ACCEL and water density rho for power calculation: P = rho * g * Q * H / 1000 (kW)
  const G_ACCEL = 9.80665;
  const globalEff = net.energy?.globalEfficiency ? net.energy.globalEfficiency / 100.0 : 0.75;

  let tHours = 0.0;
  const maxSteps = Math.max(1, Math.ceil(durationHours / Math.max(1e-3, stepHours)) * 4);
  let stepCounter = 0;
  let epsCachedPlan: SparseLdltPlan | null = null;
  let epsCachedWasm: WasmSparseLdltSession | null = null;
  let prevClosedSig = "";

  while (tHours < durationHours - 1e-6 && stepCounter < maxSteps) {
    stepCounter++;
    const tSeconds = tHours * 3600;

    const statusEvents: string[] = [];
    const prevLinkStatuses = new Map(currentLinkStatuses);

    // 1. Evaluate operational controls based on current time and previous state
    for (const ctrl of net.controls ?? []) {
      const linkKey = ctrl.linkId.toLowerCase();
      if (ctrl.conditionType === "TIME" || ctrl.conditionType === "CLOCKTIME") {
        if (tHours >= ctrl.value) {
          currentLinkStatuses.set(linkKey, ctrl.status);
        }
      } else if (ctrl.nodeId) {
        const nodeKey = ctrl.nodeId.toLowerCase();
        let measuredVal = 0.0;
        if (ctrl.conditionType === "TANK_LEVEL" && currentTankLevels.has(nodeKey)) {
          measuredVal = currentTankLevels.get(nodeKey)!;
        } else if (steps.length > 0) {
          const prev = steps[steps.length - 1]!;
          if (ctrl.conditionType === "NODE_PRESSURE") {
            measuredVal = prev.nodePressures.get(ctrl.nodeId) ?? 0.0;
          } else if (ctrl.conditionType === "NODE_HEAD") {
            measuredVal = prev.nodeHeads.get(ctrl.nodeId) ?? 0.0;
          }
        }

        if (ctrl.operator === "BELOW" && measuredVal < ctrl.value) {
          currentLinkStatuses.set(linkKey, ctrl.status);
        } else if (ctrl.operator === "ABOVE" && measuredVal > ctrl.value) {
          currentLinkStatuses.set(linkKey, ctrl.status);
        }
      }
    }

    // 1b. Evaluate rule-based controls ([RULES])
    if (net.parsedRules && net.parsedRules.length > 0) {
      evaluateParsedRules(
        net.parsedRules,
        tHours,
        net.options?.startClockTimeHours ?? 0,
        currentTankLevels,
        currentLinkStatuses,
        currentPumpSpeeds,
        currentValveSettings,
        pumpIds,
        steps[steps.length - 1],
      );
    }

    // 2. Compute dynamic junction demands, reservoir heads, and pump speeds according to patterns
    const currentDemands = new Map<string, number>();
    const multiDemandSums = new Map<string, number>();
    for (const d of net.demands ?? []) {
      const k = d.nodeId.toLowerCase();
      let mult = 1.0;
      if (d.patternId) {
        const patMults = patternMap.get(d.patternId.toLowerCase());
        if (patMults && patMults.length > 0) {
          const patIdx = Math.floor((tHours + patternStartHours) / patternStepHours) % patMults.length;
          mult = patMults[patIdx] ?? 1.0;
        }
      }
      multiDemandSums.set(k, (multiDemandSums.get(k) ?? 0.0) + d.baseDemand * mult);
    }
    for (const junc of net.junctions) {
      const jKey = junc.id.toLowerCase();
      if (multiDemandSums.has(jKey)) {
        currentDemands.set(jKey, multiDemandSums.get(jKey)!);
        continue;
      }
      let mult = 1.0;
      if (junc.patternId) {
        const patMults = patternMap.get(junc.patternId.toLowerCase());
        if (patMults && patMults.length > 0) {
          const patIdx = Math.floor((tHours + patternStartHours) / patternStepHours) % patMults.length;
          mult = patMults[patIdx] ?? 1.0;
        }
      }
      currentDemands.set(jKey, junc.demand * mult);
    }

    const currentReservoirHeads = new Map<string, number>();
    for (const r of net.reservoirs) {
      let mult = 1.0;
      if (r.patternId) {
        const patMults = patternMap.get(r.patternId.toLowerCase());
        if (patMults && patMults.length > 0) {
          const patIdx = Math.floor((tHours + patternStartHours) / patternStepHours) % patMults.length;
          mult = patMults[patIdx] ?? 1.0;
        }
      }
      currentReservoirHeads.set(r.id.toLowerCase(), r.totalHead * mult);
    }

    const stepPumpSpeeds = new Map<string, number>(currentPumpSpeeds);
    for (const pump of net.pumps ?? []) {
      const pKey = pump.id.toLowerCase();
      if (!stepPumpSpeeds.has(pKey) && pump.patternId) {
        const patMults = patternMap.get(pump.patternId.toLowerCase());
        if (patMults && patMults.length > 0) {
          const patIdx = Math.floor((tHours + patternStartHours) / patternStepHours) % patMults.length;
          stepPumpSpeeds.set(pKey, (pump.speed ?? 1.0) * (patMults[patIdx] ?? 1.0));
        }
      }
    }

    for (const [k, st] of currentLinkStatuses.entries()) {
      const prevSt = prevLinkStatuses.get(k);
      if (prevSt && prevSt !== st) {
        statusEvents.push(`Link ${k.toUpperCase()} changed from ${prevSt.toLowerCase()} to ${st.toLowerCase()}`);
      }
    }

    // 3. Solve hydraulics for current time slice (reusing Sparse LDL^T plan across steps with identical link statuses)
    let closedSig = "";
    for (const [k, st] of currentLinkStatuses.entries()) {
      if (st === "CLOSED") closedSig += `${k};`;
    }
    if (closedSig !== prevClosedSig) {
      epsCachedPlan = null;
      epsCachedWasm = null;
      prevClosedSig = closedSig;
    }

    const solverOpts: EpanetSolverOptions = {
      maxIterations: options?.maxIterations ?? 40,
      tolerance: options?.tolerance ?? 0.001,
      useWasm: options?.useWasm ?? true,
      demandOverrides: currentDemands,
      tankLevels: currentTankLevels,
      reservoirHeadOverrides: currentReservoirHeads,
      linkStatusOverrides: currentLinkStatuses,
      pumpSpeedOverrides: stepPumpSpeeds,
      valveSettingOverrides: currentValveSettings,
      initialHeads: steps.length > 0 ? steps[steps.length - 1]!.nodeHeads : undefined,
      initialFlows: steps.length > 0 ? steps[steps.length - 1]!.linkFlows : undefined,
      pdd: options?.pdd,
    };

    const hydResult: EpanetHydraulicResult = solveHydraulics(
      net,
      solverOpts,
      undefined,
      (plan, wasmSess) => {
        if (!epsCachedPlan && plan) {
          epsCachedPlan = plan;
          epsCachedWasm = wasmSess;
        }
      },
      epsCachedPlan,
      epsCachedWasm,
    );

    // 4. Track pressures across demand junctions and identify critical junctions (e.g. pressure < 14m / 20 psi)
    for (const junc of net.junctions) {
      const press = hydResult.nodePressures.get(junc.id) ?? 0.0;
      if (press < minSystemPressure) minSystemPressure = press;
      if (press > maxSystemPressure) maxSystemPressure = press;
      if (press < 14.0) {
        criticalJuncSet.add(junc.id);
      }
    }

    // 5. Compute pumping power and energy for this step
    const pumpPowers = new Map<string, number>();
    for (const pump of net.pumps ?? []) {
      const qFlow = hydResult.linkFlows.get(pump.id) ?? 0.0;
      const status = currentLinkStatuses.get(pump.id.toLowerCase()) ?? pump.status;
      if (status !== "CLOSED" && qFlow > 0.01) {
        const h1 = hydResult.nodeHeads.get(pump.node1) ?? 0.0;
        const h2 = hydResult.nodeHeads.get(pump.node2) ?? 0.0;
        const hGain = Math.max(0.0, h2 - h1);
        const qSI = qFlow / 1000.0; // m^3/s
        const powerKw = (qSI * G_ACCEL * hGain) / globalEff;
        pumpPowers.set(pump.id, powerKw);
      } else {
        pumpPowers.set(pump.id, 0.0);
      }
    }

    // 6. Record step snapshot
    const stepTankLevels = new Map<string, number>();
    const stepTankVolumes = new Map<string, number>();
    for (const t of net.tanks) {
      const lvl = currentTankLevels.get(t.id.toLowerCase()) ?? t.initLevel;
      const vol = tankLevelToVolume(t, lvl, curveMap);
      stepTankLevels.set(t.id, lvl);
      stepTankVolumes.set(t.id, vol);
    }

    steps.push({
      timeSeconds: tSeconds,
      timeHours: tHours,
      converged: hydResult.converged,
      iterations: hydResult.iterations,
      nodeHeads: new Map(hydResult.nodeHeads),
      nodePressures: new Map(hydResult.nodePressures),
      nodeDemands: new Map(hydResult.nodeActualDemands ?? currentDemands),
      linkFlows: new Map(hydResult.linkFlows),
      linkVelocities: new Map(hydResult.linkVelocities),
      tankLevels: stepTankLevels,
      tankVolumes: stepTankVolumes,
      pumpPowersKw: pumpPowers,
      trialTrace: hydResult.trialTrace,
      statusEvents,
    });

    // 7. Compute tank net inflows and event-driven sub-stepping (if a tank hits minLevel/maxLevel mid-step)
    const tankNetInflows = new Map<string, number>();
    let dtSec = Math.min(stepSeconds, (durationHours - tHours) * 3600);
    if (dtSec < 1e-3) dtSec = stepSeconds;

    for (const t of net.tanks) {
      const tIdLower = t.id.toLowerCase();
      let netInflowLps = 0.0;

      for (const p of net.pipes) {
        const flow = hydResult.linkFlows.get(p.id) ?? 0.0;
        if (p.node2.toLowerCase() === tIdLower) netInflowLps += flow;
        else if (p.node1.toLowerCase() === tIdLower) netInflowLps -= flow;
      }
      for (const pump of net.pumps ?? []) {
        const flow = hydResult.linkFlows.get(pump.id) ?? 0.0;
        if (pump.node2.toLowerCase() === tIdLower) netInflowLps += flow;
        else if (pump.node1.toLowerCase() === tIdLower) netInflowLps -= flow;
      }
      for (const v of net.valves ?? []) {
        const flow = hydResult.linkFlows.get(v.id) ?? 0.0;
        if (v.node2.toLowerCase() === tIdLower) netInflowLps += flow;
        else if (v.node1.toLowerCase() === tIdLower) netInflowLps -= flow;
      }
      tankNetInflows.set(tIdLower, netInflowLps);

      const currLvl = currentTankLevels.get(tIdLower) ?? t.initLevel;
      const currVol = tankLevelToVolume(t, currLvl, curveMap);
      const minVol = tankLevelToVolume(t, t.minLevel, curveMap);
      const maxVol = tankLevelToVolume(t, t.maxLevel, curveMap);
      const flowM3s = netInflowLps / 1000.0;

      if (options?.eventSubstepping) {
        if (flowM3s < -1e-9 && currLvl > t.minLevel + 1e-4) {
          const tEmpty = (currVol - minVol) / -flowM3s;
          if (tEmpty > 1.0 && tEmpty < dtSec) dtSec = tEmpty;
        } else if (flowM3s > 1e-9 && currLvl < t.maxLevel - 1e-4) {
          const tFull = (maxVol - currVol) / flowM3s;
          if (tFull > 1.0 && tFull < dtSec) dtSec = tFull;
        }
      }
    }

    const dtHours = dtSec / 3600.0;
    for (const kw of pumpPowers.values()) {
      totalEnergyKwh += kw * dtHours;
    }

    for (const t of net.tanks) {
      const tIdLower = t.id.toLowerCase();
      const netInflowLps = tankNetInflows.get(tIdLower) ?? 0.0;
      const deltaVolM3 = (netInflowLps / 1000.0) * dtSec;
      const currLvl = currentTankLevels.get(tIdLower) ?? t.initLevel;
      const currVol = tankLevelToVolume(t, currLvl, curveMap);
      let newLvl = tankVolumeToLevel(t, currVol + deltaVolM3, curveMap);
      if (t.overflow && newLvl > t.maxLevel) {
        newLvl = t.maxLevel; // Spill excess inflow while keeping tank open
      }
      currentTankLevels.set(tIdLower, newLvl);
    }

    tHours += dtHours;
  }

  return {
    steps,
    totalEnergyKwh,
    minSystemPressure: Number.isFinite(minSystemPressure) ? minSystemPressure : 0.0,
    maxSystemPressure: Number.isFinite(maxSystemPressure) ? maxSystemPressure : 0.0,
    criticalJunctions: Array.from(criticalJuncSet),
  };
}
