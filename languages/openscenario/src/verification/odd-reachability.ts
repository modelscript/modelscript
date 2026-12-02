// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/openscenario — Sound Zonotope / Interval ODD Reachability & Proof Manifest Generator.
 *
 * Performs branch-and-bound reachability verification over Operational Design Domain (ODD)
 * parameter boxes, coupling longitudinal kinematics, RSS safety bounds, and OpenDRIVE
 * clothoid/arc lateral friction envelopes, and emits cryptographically verifiable
 * Digital Thread Proof Manifests via `@modelscript/runtime`.
 */

import { evaluateGeometry, type OpenDriveDocument } from "@modelscript/opendrive";
import {
  type DigitalThreadProofManifest,
  type ManifestSigningOptions,
  ProofManifestGenerator,
} from "@modelscript/runtime";
import { simulateScenario } from "../solvers/scenario-orchestrator.js";
import type { OpenScenarioDocument, ScenarioObject } from "../types.js";

export interface OddVerificationOptions {
  egoSpeedRange: [number, number];
  initialGapRange: [number, number];
  leadSpeedRange?: [number, number] | undefined;
  reactionTimeRange?: [number, number] | undefined;
  egoBrakingDecelRange?: [number, number] | undefined;
  leadBrakingDecelRange?: [number, number] | undefined;
  frictionMuRange?: [number, number] | undefined;
  roadNetwork?: OpenDriveDocument | undefined;
  duration?: number | undefined;
  stepSize?: number | undefined;
  minCollisionGap?: number | undefined;
  maxRefinementDepth?: number | undefined;
  signing?: ManifestSigningOptions | undefined;
  gitCommitSha?: string | undefined;
}

export interface ReachabilityTubeStep {
  time: number;
  egoX: [number, number];
  leadX: [number, number];
  egoSpeed: [number, number];
  gap: [number, number];
  rssMargin: [number, number];
  latFrictionMargin: [number, number];
}

export interface OddProofResult {
  verdict: "PROVEN_SAFE" | "FALSIFIED" | "UNKNOWN_NEEDS_REFINEMENT";
  tube: ReachabilityTubeStep[];
  minGapLowerBound: number;
  minRssMarginLowerBound: number;
  minFrictionMarginLowerBound: number;
  counterexampleParams?: Record<string, number> | undefined;
  proofManifest: DigitalThreadProofManifest;
  refinementBoxesChecked: number;
}

interface OddBox {
  egoSpeed: [number, number];
  initialGap: [number, number];
  leadSpeed: [number, number];
  reactionTime: [number, number];
  egoBrakingDecel: [number, number];
  leadBrakingDecel: [number, number];
  frictionMu: [number, number];
  depth: number;
}

interface Zonotope1D {
  center: number;
  gens: number[]; // 7 generators: [vE0, g0, vL0, rho, aE, aL, mu]
  remLo: number;
  remHi: number;
}

interface EgoSpeedActionSpec {
  triggerKind: "simulationTime" | "timeToCollision" | "immediate";
  triggerValue: number;
  targetSpeed: number;
  rate: number;
}

interface LeadSpeedActionSpec {
  triggerKind: "simulationTime" | "immediate";
  triggerValue: number;
  targetSpeed: number;
  rate: number;
}

interface TubeEvaluation {
  tube: ReachabilityTubeStep[];
  minGapLowerBound: number;
  minRssMarginLowerBound: number;
  minFrictionMarginLowerBound: number;
  isProvenSafe: boolean;
}

const GRAVITY = 9.81;
const RSS_LEAD_ACCEL_MAX = 3.0;
const NUM_GENS = 7;

function normalizeRange(r: [number, number]): [number, number] {
  return r[0] <= r[1] ? [r[0], r[1]] : [r[1], r[0]];
}

function zonoConst(c: number): Zonotope1D {
  return { center: c, gens: new Array<number>(NUM_GENS).fill(0), remLo: 0, remHi: 0 };
}

function zonoFromRange(range: [number, number], genIdx: number): Zonotope1D {
  const gens = new Array<number>(NUM_GENS).fill(0);
  const mid = 0.5 * (range[0] + range[1]);
  const rad = 0.5 * (range[1] - range[0]);
  if (genIdx >= 0 && genIdx < NUM_GENS) {
    gens[genIdx] = rad;
  }
  return { center: mid, gens, remLo: 0, remHi: 0 };
}

function zonoFromInterval(lo: number, hi: number): Zonotope1D {
  const mid = 0.5 * (lo + hi);
  const rad = 0.5 * (hi - lo);
  return { center: mid, gens: new Array<number>(NUM_GENS).fill(0), remLo: -rad, remHi: rad };
}

function zonoBounds(z: Zonotope1D): [number, number] {
  let rad = 0;
  for (let i = 0; i < NUM_GENS; i++) {
    rad += Math.abs(z.gens[i] ?? 0);
  }
  return [z.center - rad + z.remLo, z.center + rad + z.remHi];
}

function zonoAdd(a: Zonotope1D, b: Zonotope1D): Zonotope1D {
  const gens = new Array<number>(NUM_GENS);
  for (let i = 0; i < NUM_GENS; i++) {
    gens[i] = (a.gens[i] ?? 0) + (b.gens[i] ?? 0);
  }
  return {
    center: a.center + b.center,
    gens,
    remLo: a.remLo + b.remLo,
    remHi: a.remHi + b.remHi,
  };
}

function zonoSub(a: Zonotope1D, b: Zonotope1D): Zonotope1D {
  const gens = new Array<number>(NUM_GENS);
  for (let i = 0; i < NUM_GENS; i++) {
    gens[i] = (a.gens[i] ?? 0) - (b.gens[i] ?? 0);
  }
  return {
    center: a.center - b.center,
    gens,
    remLo: a.remLo - b.remHi,
    remHi: a.remHi - b.remLo,
  };
}

function zonoScale(a: Zonotope1D, scalar: number): Zonotope1D {
  const gens = new Array<number>(NUM_GENS);
  for (let i = 0; i < NUM_GENS; i++) {
    gens[i] = (a.gens[i] ?? 0) * scalar;
  }
  if (scalar >= 0) {
    return {
      center: a.center * scalar,
      gens,
      remLo: a.remLo * scalar,
      remHi: a.remHi * scalar,
    };
  }
  return {
    center: a.center * scalar,
    gens,
    remLo: a.remHi * scalar,
    remHi: a.remLo * scalar,
  };
}

function computeRoadCurvatureBounds(roadNetwork: OpenDriveDocument | undefined): {
  minCurvature: number;
  maxCurvature: number;
} {
  if (!roadNetwork || roadNetwork.roads.length === 0) {
    return { minCurvature: 0, maxCurvature: 0 };
  }

  let minCurv = Infinity;
  let maxCurv = 0;

  for (const road of roadNetwork.roads) {
    if (road.planView.length === 0) {
      minCurv = Math.min(minCurv, 0);
      continue;
    }
    for (const geom of road.planView) {
      switch (geom.type) {
        case "line": {
          minCurv = Math.min(minCurv, 0);
          break;
        }
        case "arc": {
          const absK = Math.abs(geom.curvature);
          minCurv = Math.min(minCurv, absK);
          maxCurv = Math.max(maxCurv, absK);
          break;
        }
        case "spiral": {
          const kStart = Math.abs(geom.curvStart);
          const kEnd = Math.abs(geom.curvEnd);
          const crossesZero = (geom.curvStart < 0 && geom.curvEnd > 0) || (geom.curvStart > 0 && geom.curvEnd < 0);
          minCurv = Math.min(minCurv, crossesZero ? 0 : Math.min(kStart, kEnd));
          maxCurv = Math.max(maxCurv, kStart, kEnd);
          break;
        }
        case "poly3":
        case "paramPoly3": {
          const samples = Math.max(8, Math.ceil(geom.length / 2.0));
          for (let i = 0; i <= samples; i++) {
            const ds = (i / samples) * geom.length;
            const { curvature } = evaluateGeometry(geom, ds);
            const absK = Math.abs(curvature);
            minCurv = Math.min(minCurv, absK);
            maxCurv = Math.max(maxCurv, absK);
          }
          break;
        }
      }
    }
  }

  return {
    minCurvature: Number.isFinite(minCurv) ? minCurv : 0,
    maxCurvature: maxCurv,
  };
}

function identifyEgoAndLead(doc: OpenScenarioDocument): {
  egoEntity: ScenarioObject | undefined;
  leadEntity: ScenarioObject | undefined;
  egoInitX: number;
  leadInitSpeed: number;
} {
  const entities = Array.from(doc.entities.values());
  const egoEntity =
    entities.find((e) => e.isEgo || e.name.toLowerCase().includes("ego") || e.name.toLowerCase() === "host") ??
    entities[0];

  const egoInitX =
    egoEntity?.initialPosition?.kind === "lane" && egoEntity.initialPosition.lane
      ? egoEntity.initialPosition.lane.s
      : egoEntity?.initialPosition?.kind === "world" && egoEntity.initialPosition.world
        ? egoEntity.initialPosition.world.x
        : 0;

  let leadEntity: ScenarioObject | undefined;
  let bestDx = Infinity;
  for (const ent of entities) {
    if (ent === egoEntity) continue;
    const x =
      ent.initialPosition?.kind === "lane" && ent.initialPosition.lane
        ? ent.initialPosition.lane.s
        : ent.initialPosition?.kind === "world" && ent.initialPosition.world
          ? ent.initialPosition.world.x
          : egoInitX + 40;
    const dx = x - egoInitX;
    if (dx > 0 && dx < bestDx) {
      bestDx = dx;
      leadEntity = ent;
    }
  }
  if (!leadEntity) {
    leadEntity = entities.find((e) => e !== egoEntity);
  }

  return {
    egoEntity,
    leadEntity,
    egoInitX,
    leadInitSpeed: leadEntity?.initialSpeed ?? 20.0,
  };
}

function extractSpeedActionSpecs(
  doc: OpenScenarioDocument,
  egoName: string | undefined,
  leadName: string | undefined,
): { egoActions: EgoSpeedActionSpec[]; leadActions: LeadSpeedActionSpec[] } {
  const egoActions: EgoSpeedActionSpec[] = [];
  const leadActions: LeadSpeedActionSpec[] = [];

  for (const story of doc.stories) {
    for (const act of story.acts) {
      for (const mg of act.maneuverGroups) {
        for (const m of mg.maneuvers) {
          for (const ev of m.events) {
            for (const a of ev.actions) {
              if (a.kind !== "speed" || a.targetSpeed === undefined) continue;
              const rate = a.speedDynamics?.rate ?? 3.0;
              const simCond = ev.triggerConditions.find((c) => c.kind === "simulationTime");
              const ttcCond = ev.triggerConditions.find((c) => c.kind === "timeToCollision");

              if (egoName && a.entityRef === egoName) {
                if (ttcCond) {
                  egoActions.push({
                    triggerKind: "timeToCollision",
                    triggerValue: Number(ttcCond.value),
                    targetSpeed: a.targetSpeed,
                    rate,
                  });
                } else if (simCond) {
                  egoActions.push({
                    triggerKind: "simulationTime",
                    triggerValue: Number(simCond.value) + (simCond.delay ?? 0),
                    targetSpeed: a.targetSpeed,
                    rate,
                  });
                } else if (ev.triggerConditions.length === 0) {
                  egoActions.push({
                    triggerKind: "immediate",
                    triggerValue: 0,
                    targetSpeed: a.targetSpeed,
                    rate,
                  });
                }
              } else if (leadName && a.entityRef === leadName) {
                if (simCond) {
                  leadActions.push({
                    triggerKind: "simulationTime",
                    triggerValue: Number(simCond.value) + (simCond.delay ?? 0),
                    targetSpeed: a.targetSpeed,
                    rate,
                  });
                } else if (ev.triggerConditions.length === 0) {
                  leadActions.push({
                    triggerKind: "immediate",
                    triggerValue: 0,
                    targetSpeed: a.targetSpeed,
                    rate,
                  });
                }
              }
            }
          }
        }
      }
    }
  }

  return { egoActions, leadActions };
}

function evaluateBoxTube(
  box: OddBox,
  egoInitX: number,
  egoActions: readonly EgoSpeedActionSpec[],
  leadActions: readonly LeadSpeedActionSpec[],
  minCurvature: number,
  maxCurvature: number,
  duration: number,
  dt: number,
  minCollisionGap: number,
): TubeEvaluation {
  const totalSteps = Math.ceil(duration / dt);
  const tube: ReachabilityTubeStep[] = [];

  let egoX = zonoConst(egoInitX);
  let leadX = zonoAdd(zonoConst(egoInitX), zonoFromRange(box.initialGap, 1));
  let egoSpeed = zonoFromRange(box.egoSpeed, 0);
  let leadSpeed = zonoFromRange(box.leadSpeed, 2);
  const aLRangeZono = zonoFromRange(box.leadBrakingDecel, 5);

  // Track whether each Ego action could have triggered / must have triggered
  const egoMayTriggered = new Array<boolean>(egoActions.length).fill(false);
  const egoMustTriggered = new Array<boolean>(egoActions.length).fill(false);

  let minGapLowerBound = Infinity;
  let minRssMarginLowerBound = Infinity;
  let minFrictionMarginLowerBound = Infinity;

  for (let step = 0; step <= totalSteps; step++) {
    const t = Math.round(step * dt * 1e9) / 1e9;
    const egoXBounds = zonoBounds(egoX);
    const leadXBounds = zonoBounds(leadX);
    const egoVBounds = zonoBounds(egoSpeed);
    const leadVBounds = zonoBounds(leadSpeed);

    // Correlated gap via zonotope subtraction intersected with independent bounds
    const rawGapBounds = zonoBounds(zonoSub(leadX, egoX));
    const gapLo = Math.max(rawGapBounds[0], leadXBounds[0] - egoXBounds[1]);
    const gapHi = Math.min(rawGapBounds[1], leadXBounds[1] - egoXBounds[0]);
    const gapBounds: [number, number] = [gapLo, Math.max(gapLo, gapHi)];

    // Sound RSS lower and upper bounds over the box:
    // rssMin(vE, vL, rho, aE) = max(2.0, vE * rho + vE^2 / (2 * aE) - vL^2 / (2 * 3.0))
    const vELoPos = Math.max(0, egoVBounds[0]);
    const vEHiPos = Math.max(0, egoVBounds[1]);
    const vLLoPos = Math.max(0, leadVBounds[0]);
    const vLHiPos = Math.max(0, leadVBounds[1]);

    const egoTermLo = vELoPos * box.reactionTime[0] + (vELoPos * vELoPos) / (2 * box.egoBrakingDecel[1]);
    const egoTermHi = vEHiPos * box.reactionTime[1] + (vEHiPos * vEHiPos) / (2 * box.egoBrakingDecel[0]);
    const leadTermLo = (vLLoPos * vLLoPos) / (2 * RSS_LEAD_ACCEL_MAX);
    const leadTermHi = (vLHiPos * vLHiPos) / (2 * RSS_LEAD_ACCEL_MAX);

    const rssMinLo = Math.max(2.0, egoTermLo - leadTermHi);
    const rssMinHi = Math.max(2.0, egoTermHi - leadTermLo);
    const rssMargin: [number, number] = [gapBounds[0] - rssMinHi, gapBounds[1] - rssMinLo];

    const latAccelHi = vEHiPos * vEHiPos * maxCurvature;
    const latAccelLo = vELoPos * vELoPos * minCurvature;
    const latFrictionMargin: [number, number] = [
      box.frictionMu[0] * GRAVITY - latAccelHi,
      box.frictionMu[1] * GRAVITY - latAccelLo,
    ];

    if (gapBounds[0] < minGapLowerBound) minGapLowerBound = gapBounds[0];
    if (rssMargin[0] < minRssMarginLowerBound) minRssMarginLowerBound = rssMargin[0];
    if (latFrictionMargin[0] < minFrictionMarginLowerBound) minFrictionMarginLowerBound = latFrictionMargin[0];

    tube.push({
      time: t,
      egoX: egoXBounds,
      leadX: leadXBounds,
      egoSpeed: egoVBounds,
      gap: gapBounds,
      rssMargin,
      latFrictionMargin,
    });

    if (step === totalSteps) break;

    // Advance state over [t, t + dt]
    // 1. Ego action triggers and speed update
    let egoAccelLo = 0;
    let egoAccelHi = 0;
    let hasActiveEgoDecel = false;
    let egoTargetSpeedMin = 0;
    let egoTargetSpeedMax = Infinity;

    for (let idx = 0; idx < egoActions.length; idx++) {
      const act = egoActions[idx];
      if (!act) continue;
      if (act.triggerKind === "immediate" || (act.triggerKind === "simulationTime" && t >= act.triggerValue)) {
        egoMayTriggered[idx] = true;
        egoMustTriggered[idx] = true;
      } else if (act.triggerKind === "timeToCollision") {
        if (egoVBounds[1] > leadVBounds[0]) {
          const ttcLo = Math.max(0, gapBounds[0]) / (egoVBounds[1] - leadVBounds[0]);
          if (ttcLo <= act.triggerValue) egoMayTriggered[idx] = true;
        }
        if (egoVBounds[0] > leadVBounds[1]) {
          const ttcHi = Math.max(0, gapBounds[1]) / (egoVBounds[0] - leadVBounds[1]);
          if (ttcHi <= act.triggerValue) egoMustTriggered[idx] = true;
        }
      }

      if (egoMayTriggered[idx]) {
        if (act.targetSpeed < egoVBounds[1]) {
          hasActiveEgoDecel = true;
          egoAccelLo = Math.min(egoAccelLo, -act.rate);
          if (!egoMustTriggered[idx] || act.targetSpeed >= egoVBounds[0]) {
            egoAccelHi = Math.max(egoAccelHi, 0);
          } else {
            egoAccelHi = Math.min(egoAccelHi === 0 ? -act.rate : egoAccelHi, -act.rate);
          }
          egoTargetSpeedMin = Math.max(egoTargetSpeedMin, act.targetSpeed);
        } else if (act.targetSpeed > egoVBounds[0]) {
          egoAccelHi = Math.max(egoAccelHi, act.rate);
          if (!egoMustTriggered[idx]) {
            egoAccelLo = Math.min(egoAccelLo, 0);
          } else {
            egoAccelLo = Math.max(egoAccelLo, act.rate);
          }
          egoTargetSpeedMax = Math.min(egoTargetSpeedMax, act.targetSpeed);
        }
      }
    }

    if (egoAccelLo === 0 && egoAccelHi === 0) {
      // Exact linear zonotope propagation for constant-speed Ego
      egoX = zonoAdd(egoX, zonoScale(egoSpeed, dt));
    } else {
      const nextVLoRaw = egoVBounds[0] + egoAccelLo * dt;
      const nextVHiRaw = egoVBounds[1] + egoAccelHi * dt;
      const nextVLo = hasActiveEgoDecel ? Math.max(egoTargetSpeedMin, nextVLoRaw) : Math.max(0, nextVLoRaw);
      const nextVHi = Math.min(egoTargetSpeedMax, Math.max(nextVLo, nextVHiRaw));
      const dxLo = Math.max(0, egoVBounds[0] * dt + 0.5 * egoAccelLo * dt * dt);
      const dxHi = Math.max(dxLo, egoVBounds[1] * dt + 0.5 * egoAccelHi * dt * dt);
      egoX = zonoAdd(egoX, zonoFromInterval(dxLo, dxHi));
      egoSpeed = zonoFromInterval(nextVLo, nextVHi);
    }

    // 2. Lead speed & position update under ODD lead braking uncertainty + doc actions
    let docLeadRate = 0;
    let docLeadTarget = Infinity;
    for (const act of leadActions) {
      if (act.triggerKind === "immediate" || (act.triggerKind === "simulationTime" && t >= act.triggerValue)) {
        if (act.targetSpeed < leadVBounds[1]) {
          docLeadRate = Math.max(docLeadRate, act.rate);
          docLeadTarget = Math.min(docLeadTarget, act.targetSpeed);
        }
      }
    }

    const effALo = Math.max(
      box.leadBrakingDecel[0],
      docLeadRate > 0 && leadVBounds[0] > docLeadTarget ? docLeadRate : 0,
    );
    const effAHi = Math.max(box.leadBrakingDecel[1], docLeadRate);

    if (leadVBounds[1] <= 0) {
      leadSpeed = zonoConst(0);
    } else if (leadVBounds[0] - effAHi * dt >= 0 && docLeadRate === 0) {
      // Linear zonotope propagation (lead speed remains strictly non-negative across the entire box)
      const dxLead = zonoSub(zonoScale(leadSpeed, dt), zonoScale(aLRangeZono, 0.5 * dt * dt));
      leadX = zonoAdd(leadX, dxLead);
      leadSpeed = zonoSub(leadSpeed, zonoScale(aLRangeZono, dt));
    } else {
      // Clamped interval propagation when stopping at v = 0 or doc targetSpeed
      const minNextV = Math.max(0, leadVBounds[0] - effAHi * dt);
      const maxNextV = Math.max(minNextV, leadVBounds[1] - effALo * dt);
      const dxLo =
        leadVBounds[0] - effAHi * dt >= 0
          ? leadVBounds[0] * dt - 0.5 * effAHi * dt * dt
          : effAHi > 0
            ? (leadVBounds[0] * leadVBounds[0]) / (2 * effAHi)
            : 0;
      const dxHi =
        leadVBounds[1] - effALo * dt >= 0
          ? leadVBounds[1] * dt - 0.5 * effALo * dt * dt
          : effALo > 0
            ? (leadVBounds[1] * leadVBounds[1]) / (2 * effALo)
            : leadVBounds[1] * dt;
      leadX = zonoAdd(leadX, zonoFromInterval(Math.max(0, dxLo), Math.max(Math.max(0, dxLo), dxHi)));
      leadSpeed = zonoFromInterval(minNextV, maxNextV);
    }
  }

  const isProvenSafe =
    minGapLowerBound > minCollisionGap && minRssMarginLowerBound >= 0 && minFrictionMarginLowerBound >= 0;

  return {
    tube,
    minGapLowerBound,
    minRssMarginLowerBound,
    minFrictionMarginLowerBound,
    isProvenSafe,
  };
}

function instantiateDocAtPoint(
  doc: OpenScenarioDocument,
  egoName: string | undefined,
  leadName: string | undefined,
  egoInitX: number,
  egoSpeed: number,
  initialGap: number,
  leadSpeed: number,
): OpenScenarioDocument {
  const entities = new Map<string, ScenarioObject>();
  for (const [k, ent] of doc.entities.entries()) {
    const copy: ScenarioObject = { ...ent };
    if (k === egoName) {
      copy.initialSpeed = egoSpeed;
    } else if (k === leadName) {
      copy.initialSpeed = leadSpeed;
      if (copy.initialPosition?.kind === "lane" && copy.initialPosition.lane) {
        copy.initialPosition = {
          kind: "lane",
          lane: { ...copy.initialPosition.lane, s: egoInitX + initialGap },
        };
      } else if (copy.initialPosition?.kind === "world" && copy.initialPosition.world) {
        copy.initialPosition = {
          kind: "world",
          world: { ...copy.initialPosition.world, x: egoInitX + initialGap },
        };
      } else {
        copy.initialPosition = {
          kind: "world",
          world: { x: egoInitX + initialGap, y: 0, z: 0 },
        };
      }
    }
    entities.set(k, copy);
  }

  return {
    ...doc,
    entities,
    // Omit rawXml so simulateScenario uses our patched entities rather than re-parsing static XML
    rawXml: undefined,
  };
}

function checkBoxFalsification(
  doc: OpenScenarioDocument,
  box: OddBox,
  egoName: string | undefined,
  leadName: string | undefined,
  egoInitX: number,
  egoActions: readonly EgoSpeedActionSpec[],
  leadActions: readonly LeadSpeedActionSpec[],
  minCurvature: number,
  maxCurvature: number,
  duration: number,
  dt: number,
  minCollisionGap: number,
  roadNetwork: OpenDriveDocument | undefined,
): { falsified: boolean; params?: Record<string, number>; tube?: ReachabilityTubeStep[] } {
  const midPoint = {
    egoSpeed: 0.5 * (box.egoSpeed[0] + box.egoSpeed[1]),
    initialGap: 0.5 * (box.initialGap[0] + box.initialGap[1]),
    leadSpeed: 0.5 * (box.leadSpeed[0] + box.leadSpeed[1]),
    reactionTime: 0.5 * (box.reactionTime[0] + box.reactionTime[1]),
    egoBrakingDecel: 0.5 * (box.egoBrakingDecel[0] + box.egoBrakingDecel[1]),
    leadBrakingDecel: 0.5 * (box.leadBrakingDecel[0] + box.leadBrakingDecel[1]),
    frictionMu: 0.5 * (box.frictionMu[0] + box.frictionMu[1]),
  };

  const worstCorner = {
    egoSpeed: box.egoSpeed[1],
    initialGap: box.initialGap[0],
    leadSpeed: box.leadSpeed[0],
    reactionTime: box.reactionTime[1],
    egoBrakingDecel: box.egoBrakingDecel[0],
    leadBrakingDecel: box.leadBrakingDecel[1],
    frictionMu: box.frictionMu[0],
  };

  const candidates = [worstCorner, midPoint];

  for (const pt of candidates) {
    // 1. Concrete simulator check on patched OpenSCENARIO document
    const patchedDoc = instantiateDocAtPoint(
      doc,
      egoName,
      leadName,
      egoInitX,
      pt.egoSpeed,
      pt.initialGap,
      pt.leadSpeed,
    );
    const simRes = simulateScenario(patchedDoc, {
      duration,
      stepSize: dt,
      roadNetwork,
      frictionMu: pt.frictionMu,
      gravity: GRAVITY,
      reactionTime: pt.reactionTime,
      maxBrakingDecel: pt.egoBrakingDecel,
    });
    const simViolated =
      simRes.hasCollision ||
      simRes.minDistance <= minCollisionGap ||
      simRes.violations.some(
        (v) => v.kind === "COLLISION" || v.kind === "RSS_VIOLATION" || v.kind === "LATERAL_FRICTION_EXCEEDED",
      );
    if (simViolated) {
      const pointEval = evaluateBoxTube(
        {
          egoSpeed: [pt.egoSpeed, pt.egoSpeed],
          initialGap: [pt.initialGap, pt.initialGap],
          leadSpeed: [pt.leadSpeed, pt.leadSpeed],
          reactionTime: [pt.reactionTime, pt.reactionTime],
          egoBrakingDecel: [pt.egoBrakingDecel, pt.egoBrakingDecel],
          leadBrakingDecel: [pt.leadBrakingDecel, pt.leadBrakingDecel],
          frictionMu: [pt.frictionMu, pt.frictionMu],
          depth: box.depth,
        },
        egoInitX,
        egoActions,
        leadActions,
        minCurvature,
        maxCurvature,
        duration,
        dt,
        minCollisionGap,
      );
      return { falsified: true, params: pt, tube: pointEval.tube };
    }

    // 2. Concrete analytical worst-case point evaluation (including leadBrakingDecel & maxCurvature)
    const ptEval = evaluateBoxTube(
      {
        egoSpeed: [pt.egoSpeed, pt.egoSpeed],
        initialGap: [pt.initialGap, pt.initialGap],
        leadSpeed: [pt.leadSpeed, pt.leadSpeed],
        reactionTime: [pt.reactionTime, pt.reactionTime],
        egoBrakingDecel: [pt.egoBrakingDecel, pt.egoBrakingDecel],
        leadBrakingDecel: [pt.leadBrakingDecel, pt.leadBrakingDecel],
        frictionMu: [pt.frictionMu, pt.frictionMu],
        depth: box.depth,
      },
      egoInitX,
      egoActions,
      leadActions,
      minCurvature,
      maxCurvature,
      duration,
      dt,
      minCollisionGap,
    );
    if (!ptEval.isProvenSafe) {
      return { falsified: true, params: pt, tube: ptEval.tube };
    }
  }

  return { falsified: false };
}

function splitWidestDimension(box: OddBox): [OddBox, OddBox] | null {
  const dims: { key: keyof Omit<OddBox, "depth">; range: [number, number]; scale: number }[] = [
    { key: "egoSpeed", range: box.egoSpeed, scale: 20.0 },
    { key: "initialGap", range: box.initialGap, scale: 50.0 },
    { key: "leadSpeed", range: box.leadSpeed, scale: 20.0 },
    { key: "reactionTime", range: box.reactionTime, scale: 1.0 },
    { key: "egoBrakingDecel", range: box.egoBrakingDecel, scale: 6.0 },
    { key: "leadBrakingDecel", range: box.leadBrakingDecel, scale: 3.0 },
    { key: "frictionMu", range: box.frictionMu, scale: 1.0 },
  ];

  let bestDim: (typeof dims)[number] | undefined;
  let bestNormWidth = 0;

  for (const d of dims) {
    const w = d.range[1] - d.range[0];
    if (w <= 1e-6) continue;
    const norm = w / d.scale;
    if (norm > bestNormWidth) {
      bestNormWidth = norm;
      bestDim = d;
    }
  }

  if (!bestDim) return null;

  const mid = 0.5 * (bestDim.range[0] + bestDim.range[1]);
  const left: OddBox = { ...box, depth: box.depth + 1 };
  const right: OddBox = { ...box, depth: box.depth + 1 };
  left[bestDim.key] = [bestDim.range[0], mid];
  right[bestDim.key] = [mid, bestDim.range[1]];
  return [left, right];
}

function mergeTubes(base: ReachabilityTubeStep[], next: ReachabilityTubeStep[]): ReachabilityTubeStep[] {
  if (base.length === 0) return next;
  const len = Math.min(base.length, next.length);
  const merged: ReachabilityTubeStep[] = [];
  for (let i = 0; i < len; i++) {
    const a = base[i];
    const b = next[i];
    if (!a || !b) continue;
    merged.push({
      time: a.time,
      egoX: [Math.min(a.egoX[0], b.egoX[0]), Math.max(a.egoX[1], b.egoX[1])],
      leadX: [Math.min(a.leadX[0], b.leadX[0]), Math.max(a.leadX[1], b.leadX[1])],
      egoSpeed: [Math.min(a.egoSpeed[0], b.egoSpeed[0]), Math.max(a.egoSpeed[1], b.egoSpeed[1])],
      gap: [Math.min(a.gap[0], b.gap[0]), Math.max(a.gap[1], b.gap[1])],
      rssMargin: [Math.min(a.rssMargin[0], b.rssMargin[0]), Math.max(a.rssMargin[1], b.rssMargin[1])],
      latFrictionMargin: [
        Math.min(a.latFrictionMargin[0], b.latFrictionMargin[0]),
        Math.max(a.latFrictionMargin[1], b.latFrictionMargin[1]),
      ],
    });
  }
  return merged;
}

/**
 * Performs sound interval/zonotope ODD reachability verification with branch-and-bound
 * refinement and generates a cryptographically verifiable `DigitalThreadProofManifest`.
 */
export function verifyOddReachability(doc: OpenScenarioDocument, options: OddVerificationOptions): OddProofResult {
  const duration = options.duration ?? 5.0;
  const dt = options.stepSize ?? 0.1;
  const minCollisionGap = options.minCollisionGap ?? 4.0;
  const maxRefinementDepth = options.maxRefinementDepth ?? 4;

  const { egoEntity, leadEntity, egoInitX, leadInitSpeed } = identifyEgoAndLead(doc);
  const { egoActions, leadActions } = extractSpeedActionSpecs(doc, egoEntity?.name, leadEntity?.name);
  const { minCurvature, maxCurvature } = computeRoadCurvatureBounds(options.roadNetwork);

  const rootBox: OddBox = {
    egoSpeed: normalizeRange(options.egoSpeedRange),
    initialGap: normalizeRange(options.initialGapRange),
    leadSpeed: normalizeRange(options.leadSpeedRange ?? [leadInitSpeed, leadInitSpeed]),
    reactionTime: normalizeRange(options.reactionTimeRange ?? [0.5, 0.5]),
    egoBrakingDecel: normalizeRange(options.egoBrakingDecelRange ?? [6.0, 6.0]),
    leadBrakingDecel: normalizeRange(options.leadBrakingDecelRange ?? [0.0, 3.0]),
    frictionMu: normalizeRange(options.frictionMuRange ?? [0.85, 0.85]),
    depth: 0,
  };

  const queue: OddBox[] = [rootBox];
  let refinementBoxesChecked = 0;
  let hasUnresolvedBox = false;
  let falsifiedParams: Record<string, number> | undefined;
  let falsifiedTube: ReachabilityTubeStep[] | undefined;

  let leafTube: ReachabilityTubeStep[] = [];
  let leafMinGap = Infinity;
  let leafMinRss = Infinity;
  let leafMinFriction = Infinity;

  while (queue.length > 0) {
    const box = queue.shift();
    if (!box) break;
    refinementBoxesChecked++;

    const evalRes = evaluateBoxTube(
      box,
      egoInitX,
      egoActions,
      leadActions,
      minCurvature,
      maxCurvature,
      duration,
      dt,
      minCollisionGap,
    );

    if (evalRes.isProvenSafe) {
      leafTube = mergeTubes(leafTube, evalRes.tube);
      leafMinGap = Math.min(leafMinGap, evalRes.minGapLowerBound);
      leafMinRss = Math.min(leafMinRss, evalRes.minRssMarginLowerBound);
      leafMinFriction = Math.min(leafMinFriction, evalRes.minFrictionMarginLowerBound);
      continue;
    }

    // Cannot immediately prove safe: check concrete corners & midpoint
    const falsifyCheck = checkBoxFalsification(
      doc,
      box,
      egoEntity?.name,
      leadEntity?.name,
      egoInitX,
      egoActions,
      leadActions,
      minCurvature,
      maxCurvature,
      duration,
      dt,
      minCollisionGap,
      options.roadNetwork,
    );

    if (falsifyCheck.falsified) {
      falsifiedParams = falsifyCheck.params;
      falsifiedTube = falsifyCheck.tube ?? evalRes.tube;
      leafMinGap = Math.min(leafMinGap, evalRes.minGapLowerBound);
      leafMinRss = Math.min(leafMinRss, evalRes.minRssMarginLowerBound);
      leafMinFriction = Math.min(leafMinFriction, evalRes.minFrictionMarginLowerBound);
      break;
    }

    if (box.depth < maxRefinementDepth) {
      const split = splitWidestDimension(box);
      if (split) {
        queue.push(split[0], split[1]);
        continue;
      }
    }

    hasUnresolvedBox = true;
    leafTube = mergeTubes(leafTube, evalRes.tube);
    leafMinGap = Math.min(leafMinGap, evalRes.minGapLowerBound);
    leafMinRss = Math.min(leafMinRss, evalRes.minRssMarginLowerBound);
    leafMinFriction = Math.min(leafMinFriction, evalRes.minFrictionMarginLowerBound);
  }

  let verdict: OddProofResult["verdict"];
  let finalTube: ReachabilityTubeStep[];
  if (falsifiedParams !== undefined) {
    verdict = "FALSIFIED";
    finalTube = falsifiedTube ?? leafTube;
  } else if (!hasUnresolvedBox) {
    verdict = "PROVEN_SAFE";
    finalTube = leafTube;
  } else {
    verdict = "UNKNOWN_NEEDS_REFINEMENT";
    finalTube = leafTube;
  }

  const minGapLowerBound = Number.isFinite(leafMinGap) ? leafMinGap : 0;
  const minRssMarginLowerBound = Number.isFinite(leafMinRss) ? leafMinRss : 0;
  const minFrictionMarginLowerBound = Number.isFinite(leafMinFriction) ? leafMinFriction : 0;

  const verificationStatus =
    verdict === "PROVEN_SAFE" ? "CERTIFIED_SAFE" : verdict === "FALSIFIED" ? "FALSIFIED" : "UNCHECKED";

  const digestPayload = JSON.stringify({
    scenario: doc.sourceFile ?? doc.header.description ?? "OpenSCENARIO",
    roadNetworkFile: doc.roadNetworkFile ?? null,
    odd: {
      egoSpeedRange: rootBox.egoSpeed,
      initialGapRange: rootBox.initialGap,
      leadSpeedRange: rootBox.leadSpeed,
      reactionTimeRange: rootBox.reactionTime,
      egoBrakingDecelRange: rootBox.egoBrakingDecel,
      leadBrakingDecelRange: rootBox.leadBrakingDecel,
      frictionMuRange: rootBox.frictionMu,
      duration,
      stepSize: dt,
      minCollisionGap,
    },
    verdict,
    minGapLowerBound,
    minRssMarginLowerBound,
    minFrictionMarginLowerBound,
  });

  const proofManifest = ProofManifestGenerator.generateManifest(
    [
      {
        domain: "formal_proof",
        identifier: `OpenSCENARIO::${doc.sourceFile ?? doc.header.description ?? "Scenario"}::ODD_Reachability`,
        sha256: ProofManifestGenerator.hashContent(digestPayload),
        verificationStatus,
        engine: "odd_interval_zonotope",
        rigor: "float-sound",
        timestamp: new Date().toISOString(),
      },
    ],
    options.gitCommitSha ?? "HEAD",
    options.signing,
  );

  if (falsifiedParams !== undefined) {
    return {
      verdict,
      tube: finalTube,
      minGapLowerBound,
      minRssMarginLowerBound,
      minFrictionMarginLowerBound,
      counterexampleParams: falsifiedParams,
      proofManifest,
      refinementBoxesChecked,
    };
  }

  return {
    verdict,
    tube: finalTube,
    minGapLowerBound,
    minRssMarginLowerBound,
    minFrictionMarginLowerBound,
    proofManifest,
    refinementBoxesChecked,
  };
}
