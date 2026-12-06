// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @fileoverview IFC Building-Code Verifier.
 *
 * Verifies an `IfcDocumentIndex` against four building-code rule packs
 * (`egress`, `fire`, `envelope`, `clearance`) by exporting `QF_LRA` SMT-LIB 2
 * negation queries and running Z3 (when available) or the deterministic
 * analytical linear solver fallback.
 */

import type { IfcDocumentIndex, IfcVerificationWitness } from "../types.js";
import {
  emitSmtLibForRulePack,
  extractCodeFactsFromIndex,
  resolveCodeThresholds,
  type CodeRulePack,
  type CodeThresholds,
  type IfcCodeVerificationFacts,
  type ResolvedCodeThresholds,
} from "./smtlib-exporter.js";
import { evaluateLinearAssertionsFallback, runSmtVerification, type Z3QueryResult } from "./z3-driver.js";

export interface VerifyBuildingCodesOptions {
  rules?: CodeRulePack[] | undefined;
  thresholds?: CodeThresholds | undefined;
  useZ3?: boolean | undefined;
  z3Path?: string | undefined;
  timeoutMs?: number | undefined;
}

const ALL_RULE_PACKS: readonly CodeRulePack[] = ["egress", "fire", "envelope", "clearance"];

const RULE_IDS: Record<CodeRulePack, string> = {
  egress: "IFC-CODE-EGRESS-001",
  fire: "IFC-CODE-FIRE-001",
  envelope: "IFC-CODE-ENVELOPE-001",
  clearance: "IFC-CODE-CLEARANCE-001",
};

function addEntityRef(
  entityIds: number[],
  globalIds: string[],
  seenIds: Set<number>,
  entityId: number,
  globalId: string,
): void {
  if (seenIds.has(entityId)) return;
  seenIds.add(entityId);
  entityIds.push(entityId);
  if (globalId.length > 0 && !globalIds.includes(globalId)) {
    globalIds.push(globalId);
  }
}

function copySmtValues(res: Z3QueryResult, target: Record<string, number | string | boolean>): void {
  if (res.status !== "sat") return;
  for (const [k, v] of res.values) {
    target[k] = v;
  }
}

function buildPackWitness(
  pack: CodeRulePack,
  facts: IfcCodeVerificationFacts,
  thresholds: ResolvedCodeThresholds,
  smtLib: string,
  solverResult: Z3QueryResult & { solver: "z3" | "analytical-fallback" },
): IfcVerificationWitness {
  const ruleId = RULE_IDS[pack];
  const entityIds: number[] = [];
  const globalIds: string[] = [];
  const seenIds = new Set<number>();
  const values: Record<string, number | string | boolean> = {
    solver: solverResult.solver,
  };
  copySmtValues(solverResult, values);

  if (solverResult.status === "unknown" || solverResult.status === "error") {
    return {
      ruleId,
      category: pack,
      status: "unknown",
      passed: false,
      message: `${pack} verification inconclusive: ${solverResult.reason}`,
      entityIds,
      globalIds,
      values,
      smtLib,
    };
  }

  const passed = solverResult.status === "unsat";
  const violations: string[] = [];

  if (pack === "egress") {
    let minDoor = Infinity;
    for (const d of facts.doors) {
      if (d.widthM < minDoor) minDoor = d.widthM;
      if (d.widthM < thresholds.minDoorWidthM) {
        addEntityRef(entityIds, globalIds, seenIds, d.entityId, d.globalId);
        violations.push(
          `Door #${d.entityId} ('${d.name}') clear width ${d.widthM.toFixed(3)} m < ADA minimum ${thresholds.minDoorWidthM.toFixed(3)} m`,
        );
      }
    }
    let minCor = Infinity;
    for (const c of facts.corridors) {
      if (c.widthM < minCor) minCor = c.widthM;
      if (c.widthM < thresholds.minCorridorWidthM) {
        addEntityRef(entityIds, globalIds, seenIds, c.entityId, c.globalId);
        violations.push(
          `Corridor #${c.entityId} ('${c.name}') width ${c.widthM.toFixed(3)} m < minimum ${thresholds.minCorridorWidthM.toFixed(3)} m`,
        );
      }
    }
    for (const sp of facts.spaceEgress) {
      if (!sp.hasEgressContext) continue;
      if (!sp.reachableToExit) {
        addEntityRef(entityIds, globalIds, seenIds, sp.entityId, sp.globalId);
        violations.push(`Space #${sp.entityId} ('${sp.name}') has no reachable path to an exit route`);
      } else if (sp.travelDistanceM > thresholds.maxEgressDistanceM) {
        addEntityRef(entityIds, globalIds, seenIds, sp.entityId, sp.globalId);
        violations.push(
          `Space #${sp.entityId} ('${sp.name}') egress travel distance ${sp.travelDistanceM.toFixed(2)} m > max ${thresholds.maxEgressDistanceM.toFixed(2)} m`,
        );
      }
    }
    values["checkedDoors"] = facts.doors.length;
    values["checkedCorridors"] = facts.corridors.length;
    if (Number.isFinite(minDoor)) values["minObservedDoorWidthM"] = minDoor;
    if (Number.isFinite(minCor)) values["minObservedCorridorWidthM"] = minCor;

    return {
      ruleId,
      category: "egress",
      status: solverResult.status,
      passed,
      message: passed
        ? `Egress compliant (${facts.doors.length} door(s), ${facts.corridors.length} corridor(s) verified).`
        : `Egress violation: ${violations.join("; ") || "counterexample found by SMT solver"}.`,
      entityIds,
      globalIds,
      values,
      smtLib,
    };
  }

  if (pack === "fire") {
    for (const fb of facts.fireBoundaries) {
      if (fb.fireRatingHours < thresholds.minFireRatingHours) {
        addEntityRef(entityIds, globalIds, seenIds, fb.elementId, fb.elementGlobalId);
        const ratingLabel = fb.fireRatingRaw
          ? `'${fb.fireRatingRaw}' (${fb.fireRatingHours.toFixed(2)} hr)`
          : "missing (0.00 hr)";
        violations.push(
          `Element #${fb.elementId} ('${fb.elementName}') separating '${fb.compartmentA}' and '${fb.compartmentB}' has fire rating ${ratingLabel} < required ${thresholds.minFireRatingHours.toFixed(2)} hr`,
        );
      }
      for (const doorId of fb.doorIds) {
        const door = facts.doors.find((d) => d.entityId === doorId);
        if (door && (door.fireRatingHours ?? 0) < thresholds.minFireRatingHours) {
          addEntityRef(entityIds, globalIds, seenIds, door.entityId, door.globalId);
          violations.push(
            `Fire door #${door.entityId} ('${door.name}') in compartment boundary #${fb.elementId} has fire rating ${(door.fireRatingHours ?? 0).toFixed(2)} hr < required ${thresholds.minFireRatingHours.toFixed(2)} hr`,
          );
        }
      }
    }
    values["checkedFireBoundaries"] = facts.fireBoundaries.length;

    return {
      ruleId,
      category: "fire",
      status: solverResult.status,
      passed,
      message: passed
        ? `Fire compartmentation compliant (${facts.fireBoundaries.length} compartment boundary element(s) verified).`
        : `Fire separation violation: ${violations.join("; ") || "counterexample found by SMT solver"}.`,
      entityIds,
      globalIds,
      values,
      smtLib,
    };
  }

  if (pack === "envelope") {
    const wwr = facts.totalExternalWallAreaM2 > 0 ? facts.totalExternalWindowAreaM2 / facts.totalExternalWallAreaM2 : 0;
    values["wwr"] = Math.round(wwr * 10_000) / 10_000;
    values["totalExternalWallAreaM2"] = facts.totalExternalWallAreaM2;
    values["totalExternalWindowAreaM2"] = facts.totalExternalWindowAreaM2;

    if (facts.totalExternalWallAreaM2 > 0 && wwr > thresholds.maxWwr) {
      for (const win of facts.externalWindows) {
        addEntityRef(entityIds, globalIds, seenIds, win.entityId, win.globalId);
      }
      violations.push(
        `Window-to-Wall Ratio ${wwr.toFixed(3)} (${facts.totalExternalWindowAreaM2.toFixed(2)}/${facts.totalExternalWallAreaM2.toFixed(2)} m²) > max ${thresholds.maxWwr.toFixed(3)}`,
      );
    }
    for (const win of facts.externalWindows) {
      if (win.uValue !== undefined && win.uValue > thresholds.maxWindowU) {
        addEntityRef(entityIds, globalIds, seenIds, win.entityId, win.globalId);
        violations.push(
          `Window #${win.entityId} ('${win.name}') U-value ${win.uValue.toFixed(2)} W/m²K > max ${thresholds.maxWindowU.toFixed(2)} W/m²K`,
        );
      }
    }
    for (const wall of facts.externalWalls) {
      if (wall.uValue !== undefined && wall.uValue > thresholds.maxWallU) {
        addEntityRef(entityIds, globalIds, seenIds, wall.entityId, wall.globalId);
        violations.push(
          `External wall #${wall.entityId} ('${wall.name}') U-value ${wall.uValue.toFixed(2)} W/m²K > max ${thresholds.maxWallU.toFixed(2)} W/m²K`,
        );
      }
    }

    return {
      ruleId,
      category: "envelope",
      status: solverResult.status,
      passed,
      message: passed
        ? `Thermal envelope compliant (WWR=${wwr.toFixed(3)} <= ${thresholds.maxWwr.toFixed(2)}).`
        : `Thermal envelope violation: ${violations.join("; ") || "counterexample found by SMT solver"}.`,
      entityIds,
      globalIds,
      values,
      smtLib,
    };
  }

  // pack === "clearance"
  let minClear = Infinity;
  for (const cl of facts.clearances) {
    if (cl.clearHeightM < minClear) minClear = cl.clearHeightM;
    if (cl.clearHeightM < thresholds.minClearHeightM) {
      addEntityRef(entityIds, globalIds, seenIds, cl.entityId, cl.globalId);
      violations.push(
        `${cl.ifcType} #${cl.entityId} ('${cl.name}') clear height ${cl.clearHeightM.toFixed(2)} m < minimum ${thresholds.minClearHeightM.toFixed(2)} m`,
      );
    }
  }
  values["checkedClearanceElements"] = facts.clearances.length;
  if (Number.isFinite(minClear)) values["minObservedClearHeightM"] = minClear;

  return {
    ruleId,
    category: "clearance",
    status: solverResult.status,
    passed,
    message: passed
      ? `Clear headroom compliant (${facts.clearances.length} element(s) >= ${thresholds.minClearHeightM.toFixed(2)} m).`
      : `Clearance violation: ${violations.join("; ") || "counterexample found by SMT solver"}.`,
    entityIds,
    globalIds,
    values,
    smtLib,
  };
}

/**
 * Verifies an `IfcDocumentIndex` against the selected building-code rule packs,
 * invoking Z3 when available (unless `useZ3: false`) and falling back cleanly to
 * the analytical linear SMT-LIB evaluator.
 */
export async function verifyIfcBuildingCodes(
  index: IfcDocumentIndex,
  options: VerifyBuildingCodesOptions = {},
): Promise<IfcVerificationWitness[]> {
  const packs = options.rules && options.rules.length > 0 ? options.rules : ALL_RULE_PACKS;
  const thresholds = resolveCodeThresholds(options.thresholds);
  const facts = extractCodeFactsFromIndex(index);

  const witnesses: IfcVerificationWitness[] = [];
  for (const pack of packs) {
    const smtLib = emitSmtLibForRulePack(facts, pack, thresholds);
    const res = await runSmtVerification(smtLib, {
      useZ3: options.useZ3,
      z3Path: options.z3Path,
      timeoutMs: options.timeoutMs,
    });
    witnesses.push(buildPackWitness(pack, facts, thresholds, smtLib, res));
  }
  return witnesses;
}

/**
 * Synchronous deterministic building-code verification using SMT-LIB 2 emission
 * and the analytical linear evaluator fallback.
 */
export function verifyIfcBuildingCodesSync(
  index: IfcDocumentIndex,
  options: Omit<VerifyBuildingCodesOptions, "useZ3" | "z3Path" | "timeoutMs"> = {},
): IfcVerificationWitness[] {
  const packs = options.rules && options.rules.length > 0 ? options.rules : ALL_RULE_PACKS;
  const thresholds = resolveCodeThresholds(options.thresholds);
  const facts = extractCodeFactsFromIndex(index);

  return packs.map((pack) => {
    const smtLib = emitSmtLibForRulePack(facts, pack, thresholds);
    const res = evaluateLinearAssertionsFallback(smtLib);
    return buildPackWitness(pack, facts, thresholds, smtLib, {
      ...res,
      solver: "analytical-fallback",
    });
  });
}
