// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/epanet — SysML v2 Requirements Compliance & Variant Trade-Study Bridge.
 *
 * Links SysML v2 requirement definitions and variation points against EPANET
 * `TableArena` models via ModelScript's polyglot semantic coordinator.
 */

import type { TableArena } from "@modelscript/dsl";
import { arenaToEpanetNetwork } from "../parser/epanet-schema.js";
import { solveExtendedPeriod } from "../solver/extended-period-solver.js";
import { solveFireFlowAnalysis } from "../solver/fire-flow.js";
import type { EpanetNetwork } from "../types.js";

export interface SysmlWaterRequirement {
  id: string;
  name: string;
  minPressureM?: number | undefined;
  maxVelocityMps?: number | undefined;
  minFireFlowLps?: number | undefined;
}

export interface SysmlComplianceVerdict {
  requirementId: string;
  name: string;
  satisfied: boolean;
  measuredValue: number;
  threshold: number;
}

export interface SysmlVariantSpec {
  variantId: string;
  demandMultiplier?: number | undefined;
  pddRequiredPressureM?: number | undefined;
}

export interface SysmlVariantTradeResult {
  variantId: string;
  totalEnergyKwh: number;
  minPressureM: number;
  maxPressureM: number;
  satisfactionRatioPct: number;
}

export function verifySysmlRequirements(
  net: EpanetNetwork,
  requirements: SysmlWaterRequirement[],
): SysmlComplianceVerdict[] {
  const eps = solveExtendedPeriod(net, { useWasm: true });
  let maxVel = 0;
  for (const step of eps.steps) {
    for (const v of step.linkVelocities.values()) {
      if (Math.abs(v) > maxVel) maxVel = Math.abs(v);
    }
  }

  const verdicts: SysmlComplianceVerdict[] = [];
  for (const req of requirements) {
    if (req.minPressureM !== undefined) {
      verdicts.push({
        requirementId: req.id,
        name: req.name,
        satisfied: eps.minSystemPressure >= req.minPressureM,
        measuredValue: eps.minSystemPressure,
        threshold: req.minPressureM,
      });
    } else if (req.maxVelocityMps !== undefined) {
      verdicts.push({
        requirementId: req.id,
        name: req.name,
        satisfied: maxVel <= req.maxVelocityMps,
        measuredValue: maxVel,
        threshold: req.maxVelocityMps,
      });
    } else if (req.minFireFlowLps !== undefined) {
      const ff = solveFireFlowAnalysis(net, {
        nodeIds: net.junctions.slice(0, 3).map((j) => j.id),
        neededFireFlowLps: req.minFireFlowLps,
      });
      verdicts.push({
        requirementId: req.id,
        name: req.name,
        satisfied: ff.minAvailableFireFlowLps >= req.minFireFlowLps,
        measuredValue: ff.minAvailableFireFlowLps,
        threshold: req.minFireFlowLps,
      });
    }
  }
  return verdicts;
}

export function evaluateSysmlVariants(baseArena: TableArena, variants: SysmlVariantSpec[]): SysmlVariantTradeResult[] {
  const results: SysmlVariantTradeResult[] = [];
  for (const v of variants) {
    let arena = baseArena;
    const mult = v.demandMultiplier ?? 1.0;
    if (mult !== 1.0) {
      const dems = baseArena.slabs.get("JUNCTIONS")?.f64Cols.get("demand");
      if (dems) {
        const f64 = Array.from({ length: dems.length }, (_, i) => ({
          section: "JUNCTIONS",
          column: "demand",
          rowIndex: i,
          value: dems[i]! * mult,
        }));
        arena = baseArena.fork({ f64 });
      }
    }
    const net = arenaToEpanetNetwork(arena);
    const eps = solveExtendedPeriod(net, {
      useWasm: true,
      pdd: v.pddRequiredPressureM !== undefined ? { enabled: true, pMin: 0, pReq: v.pddRequiredPressureM } : undefined,
    });
    let reqTotal = 0;
    let delivTotal = 0;
    for (const step of eps.steps) {
      for (const j of net.junctions) {
        reqTotal += j.demand * mult;
        delivTotal += step.nodeDemands.get(j.id) ?? 0;
      }
    }
    results.push({
      variantId: v.variantId,
      totalEnergyKwh: eps.totalEnergyKwh,
      minPressureM: eps.minSystemPressure,
      maxPressureM: eps.maxSystemPressure,
      satisfactionRatioPct: reqTotal > 0 ? Math.min(100, (delivTotal / reqTotal) * 100) : 100,
    });
  }
  return results;
}
