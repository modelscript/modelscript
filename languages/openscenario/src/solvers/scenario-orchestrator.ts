// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/openscenario — Scenario Orchestrator & Safety Verification Solver.
 *
 * Implements autonomous driving scenario state machine execution, Time-To-Collision (TTC)
 * monitoring, Mobileye Responsibility-Sensitive Safety (RSS) formal verification, and
 * OpenDRIVE Frenet-to-Cartesian clothoid road coupling.
 */

import {
  evaluateElevation,
  evaluateGeometry,
  evaluateSuperelevation,
  type OpenDriveDocument,
  type OpenDriveGeometry,
  type OpenDriveLane,
  type OpenDriveRoad,
  type TrackPoint3D,
} from "@modelscript/opendrive";
import { parseOpenScenario } from "../parser/openscenario-parser.js";
import type { OpenScenarioDocument, ScenarioCondition } from "../types.js";

export interface ActorKinematicState {
  name: string;
  x: number;
  y: number;
  speed: number; // m/s
  acceleration: number; // m/s^2
  lane: number;
  curvature?: number | undefined;
  heading?: number | undefined;
  lateralAccel?: number | undefined;
  s?: number | undefined;
  t?: number | undefined;
}

export interface ScenarioStepRecord {
  time: number;
  actors: Record<string, ActorKinematicState>;
  egoName: string;
  egoState?: ActorKinematicState | undefined;
  leadState?: ActorKinematicState | undefined;
  distance?: number | undefined; // meters between ego and lead
  ttc?: number | undefined; // seconds
  rssMinDistance?: number | undefined; // RSS longitudinal safety distance
  activeEvents: string[];
  safetyViolations: string[];
}

export interface SafetyViolation {
  time: number;
  kind: "COLLISION" | "TTC_CRITICAL" | "RSS_VIOLATION" | "EXCESSIVE_DECELERATION" | "LATERAL_FRICTION_EXCEEDED";
  description: string;
}

export interface ScenarioSimulationResult {
  totalDuration: number;
  stepsCount: number;
  minTtc: number;
  minDistance: number;
  hasCollision: boolean;
  violations: SafetyViolation[];
  finalStates: Record<string, ActorKinematicState>;
  trajectory: ScenarioStepRecord[];
}

export interface OrchestratorOptions {
  duration?: number | undefined; // default 10.0 s
  stepSize?: number | undefined; // default 0.1 s
  reactionTime?: number | undefined; // rho for RSS, default 0.5 s
  maxBrakingDecel?: number | undefined; // default 6.0 m/s^2
  roadNetwork?: OpenDriveDocument | undefined;
  frictionMu?: number | undefined; // default 0.85
  gravity?: number | undefined; // default 9.81
  parameterOverrides?: Record<string, number> | undefined;
}

interface ActiveActionRuntime {
  kind: "speed" | "laneChange";
  entityRef: string;
  eventName: string;
  targetSpeed: number;
  rate: number; // acceleration/deceleration rate (m/s^2)
  startY?: number;
  targetY?: number;
  targetLane?: number;
  progress: number;
  duration: number;
}

const LANE_WIDTH_M = 3.5;

function findGeometryAt(geometries: OpenDriveGeometry[], s: number): OpenDriveGeometry | undefined {
  if (geometries.length === 0) return undefined;
  for (let i = geometries.length - 1; i >= 0; i--) {
    const geom = geometries[i];
    if (geom && s >= geom.s - 1e-9) {
      return geom;
    }
  }
  return geometries[0];
}

/**
 * Evaluates 3D road pose (x, y, z, hdg, curvature, roll, pitch) at longitudinal station `s`
 * and lateral offset `t` along an OpenDRIVE road using `@modelscript/opendrive` geometry kernels.
 */
export function sampleRoadPose(road: OpenDriveRoad, s: number, t = 0.0): TrackPoint3D {
  const sClamped = Math.max(0.0, Math.min(road.length, s));
  const geom = findGeometryAt(road.planView, sClamped);
  if (!geom) {
    return { s: sClamped, x: 0, y: 0, z: 0, hdg: 0, curvature: 0, roll: 0, pitch: 0 };
  }
  const ds = sClamped - geom.s;
  const { x: xRef, y: yRef, hdg, curvature } = evaluateGeometry(geom, ds);
  const { z: zRef, pitch } = evaluateElevation(road.elevationProfile, sClamped);
  const roll = evaluateSuperelevation(road.lateralProfile, sClamped);

  if (t === 0.0) {
    return { s: sClamped, x: xRef, y: yRef, z: zRef, hdg, curvature, roll, pitch };
  }

  const cosRoll = Math.cos(roll);
  const sinRoll = Math.sin(roll);
  const x = xRef - t * cosRoll * Math.sin(hdg);
  const y = yRef + t * cosRoll * Math.cos(hdg);
  const z = zRef + t * sinRoll;

  return { s: sClamped, x, y, z, hdg, curvature, roll, pitch };
}

function findRoadById(roadNetwork: OpenDriveDocument, roadId: string | undefined): OpenDriveRoad | undefined {
  if (roadNetwork.roads.length === 0) return undefined;
  if (roadId !== undefined && roadId.length > 0) {
    const exact = roadNetwork.roads.find((r) => r.id === roadId);
    if (exact) return exact;
  }
  return roadNetwork.roads[0];
}

function evalLaneWidth(lane: OpenDriveLane, dsSection: number): number {
  const firstWidth = lane.widthRecords[0];
  if (!firstWidth) return LANE_WIDTH_M;

  let rec = firstWidth;
  for (let i = 1; i < lane.widthRecords.length; i++) {
    const candidate = lane.widthRecords[i];
    if (candidate && candidate.sOffset <= dsSection) {
      rec = candidate;
    } else {
      break;
    }
  }
  const du = Math.max(0, dsSection - rec.sOffset);
  return Math.max(0, rec.a + rec.b * du + rec.c * du * du + rec.d * du * du * du);
}

/**
 * Computes the lateral offset `t` (positive to the left of the reference line) of a lane center
 * from OpenDRIVE lane sections, falling back to `laneId * LANE_WIDTH_M` when lane sections are absent.
 */
export function computeLaneCenterLateralOffset(road: OpenDriveRoad | undefined, s: number, laneId: number): number {
  const sections = road?.lanes.laneSections;
  const firstSection = sections?.[0];
  if (!road || !sections || sections.length === 0 || !firstSection) {
    return laneId * LANE_WIDTH_M;
  }
  if (laneId === 0) return 0;

  let section = firstSection;
  for (let i = 1; i < sections.length; i++) {
    const cand = sections[i];
    if (cand && cand.s <= s) {
      section = cand;
    } else {
      break;
    }
  }

  const dsSection = Math.max(0, s - section.s);
  if (laneId > 0) {
    const leftSorted = [...section.leftLanes].sort((a, b) => a.id - b.id);
    let accum = 0;
    for (const lane of leftSorted) {
      const w = evalLaneWidth(lane, dsSection);
      if (lane.id === laneId) {
        return accum + 0.5 * w;
      }
      if (lane.id < laneId) {
        accum += w;
      }
    }
    return laneId * LANE_WIDTH_M;
  } else {
    const rightSorted = [...section.rightLanes].sort((a, b) => b.id - a.id);
    let accum = 0;
    for (const lane of rightSorted) {
      const w = evalLaneWidth(lane, dsSection);
      if (lane.id === laneId) {
        return -(accum + 0.5 * w);
      }
      if (lane.id > laneId) {
        accum += w;
      }
    }
    return laneId * LANE_WIDTH_M;
  }
}

export function simulateScenario(doc: OpenScenarioDocument, options?: OrchestratorOptions): ScenarioSimulationResult {
  const activeDoc =
    options?.parameterOverrides && Object.keys(options.parameterOverrides).length > 0 && doc.rawXml
      ? parseOpenScenario(doc.rawXml, doc.sourceFile, { parameterOverrides: options.parameterOverrides })
      : doc;

  const duration = options?.duration ?? 10.0;
  const dt = options?.stepSize ?? 0.1;
  const reactionTime = options?.reactionTime ?? 0.5;
  const maxBrakingDecel = options?.maxBrakingDecel ?? 6.0;
  const roadNetwork = options?.roadNetwork;
  const frictionMu = options?.frictionMu ?? 0.85;
  const gravity = options?.gravity ?? 9.81;
  const maxLatAccel = frictionMu * gravity;

  // Find ego entity
  const egoEntity =
    Array.from(activeDoc.entities.values()).find(
      (e) => e.isEgo || e.name.toLowerCase().includes("ego") || e.name.toLowerCase() === "host",
    ) ?? Array.from(activeDoc.entities.values())[0];
  const egoName = egoEntity ? egoEntity.name : "ego";

  // Initialize actor states
  const actorStates = new Map<string, ActorKinematicState>();
  const actorRoadIds = new Map<string, string>();

  for (const ent of activeDoc.entities.values()) {
    let x = 0;
    let y = 0;
    const speed = ent.initialSpeed ?? 20; // default 20 m/s
    let lane = 1;

    if (roadNetwork) {
      let roadId = roadNetwork.roads[0]?.id ?? "1";
      let s = 0;
      let lateralT = 0;

      if (ent.initialPosition?.kind === "lane" && ent.initialPosition.lane) {
        roadId = ent.initialPosition.lane.roadId;
        s = ent.initialPosition.lane.s;
        lane = ent.initialPosition.lane.laneId;
        const road = findRoadById(roadNetwork, roadId);
        lateralT = computeLaneCenterLateralOffset(road, s, lane) + (ent.initialPosition.lane.offset ?? 0);
      } else if (ent.initialPosition?.kind === "world" && ent.initialPosition.world) {
        s = ent.initialPosition.world.x;
        lateralT = ent.initialPosition.world.y;
        if (Math.abs(lateralT) >= LANE_WIDTH_M * 0.5) {
          lane = Math.round(lateralT / LANE_WIDTH_M);
        }
      } else {
        const road = findRoadById(roadNetwork, roadId);
        lateralT = computeLaneCenterLateralOffset(road, s, lane);
      }

      const road = findRoadById(roadNetwork, roadId);
      actorRoadIds.set(ent.name, road?.id ?? roadId);

      if (road) {
        const pose = sampleRoadPose(road, Math.min(Math.max(0, s), road.length), lateralT);
        actorStates.set(ent.name, {
          name: ent.name,
          x: pose.x,
          y: pose.y,
          speed,
          acceleration: 0,
          lane,
          curvature: pose.curvature,
          heading: pose.hdg,
          lateralAccel: speed * speed * Math.abs(pose.curvature),
          s,
          t: lateralT,
        });
      } else {
        actorStates.set(ent.name, {
          name: ent.name,
          x: s,
          y: lateralT,
          speed,
          acceleration: 0,
          lane,
          curvature: 0,
          heading: 0,
          lateralAccel: 0,
          s,
          t: lateralT,
        });
      }
      continue;
    }

    if (ent.initialPosition?.kind === "world" && ent.initialPosition.world) {
      x = ent.initialPosition.world.x;
      y = ent.initialPosition.world.y;
      if (Math.abs(y) >= LANE_WIDTH_M * 0.5) {
        lane = Math.round(y / LANE_WIDTH_M);
      }
    } else if (ent.initialPosition?.kind === "lane" && ent.initialPosition.lane) {
      x = ent.initialPosition.lane.s;
      lane = ent.initialPosition.lane.laneId;
      y = lane * LANE_WIDTH_M + (ent.initialPosition.lane.offset ?? 0);
    } else {
      y = lane * LANE_WIDTH_M;
    }

    actorStates.set(ent.name, {
      name: ent.name,
      x,
      y,
      speed,
      acceleration: 0,
      lane,
    });
  }

  // Event runtime states: eventName -> "standby" | "running" | "completed"
  const eventStates = new Map<string, "standby" | "running" | "completed">();
  const runningActions: ActiveActionRuntime[] = [];

  for (const story of activeDoc.stories) {
    for (const act of story.acts) {
      for (const mg of act.maneuverGroups) {
        for (const m of mg.maneuvers) {
          for (const ev of m.events) {
            eventStates.set(ev.name, "standby");
          }
        }
      }
    }
  }

  const trajectory: ScenarioStepRecord[] = [];
  const violations: SafetyViolation[] = [];
  let minTtc = Infinity;
  let minDistance = Infinity;
  let hasCollision = false;

  const totalSteps = Math.ceil(duration / dt);

  for (let step = 0; step <= totalSteps; step++) {
    const t = step * dt;

    // 1. Evaluate triggers for standby events
    for (const story of activeDoc.stories) {
      for (const act of story.acts) {
        for (const mg of act.maneuverGroups) {
          for (const m of mg.maneuvers) {
            for (const ev of m.events) {
              if (eventStates.get(ev.name) === "standby") {
                const triggered = evaluateEventTriggers(ev, t, actorStates, egoName, actorRoadIds);
                if (triggered) {
                  eventStates.set(ev.name, "running");
                  // Spawn actions
                  for (const a of ev.actions) {
                    if (a.kind === "speed" && a.targetSpeed !== undefined) {
                      const currentSpeed = actorStates.get(a.entityRef)?.speed ?? 0;
                      const diff = Math.abs(a.targetSpeed - currentSpeed);
                      const rate =
                        a.speedDynamics?.rate ?? (a.speedDynamics?.duration ? diff / a.speedDynamics.duration : 3.0);
                      const actionDur = rate > 0 ? diff / rate : 0;
                      runningActions.push({
                        kind: "speed",
                        entityRef: a.entityRef,
                        eventName: ev.name,
                        targetSpeed: a.targetSpeed,
                        rate: a.targetSpeed < currentSpeed ? -rate : rate,
                        duration: actionDur,
                        progress: 0,
                      });
                    } else if (a.kind === "laneChange" && a.targetLane !== undefined) {
                      const state = actorStates.get(a.entityRef);
                      if (state) {
                        const lcDur = a.dynamicsDuration ?? 3.0;
                        const startY = roadNetwork ? (state.t ?? state.y) : state.y;
                        const targetY = roadNetwork
                          ? computeLaneCenterLateralOffset(
                              findRoadById(roadNetwork, actorRoadIds.get(a.entityRef)),
                              state.s ?? state.x,
                              a.targetLane,
                            )
                          : a.targetLane * LANE_WIDTH_M;
                        runningActions.push({
                          kind: "laneChange",
                          entityRef: a.entityRef,
                          eventName: ev.name,
                          targetSpeed: state.speed,
                          rate: 0,
                          startY,
                          targetY,
                          targetLane: a.targetLane,
                          duration: lcDur,
                          progress: 0,
                        });
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }

    // 2. Advance running actions
    for (let i = runningActions.length - 1; i >= 0; i--) {
      const act = runningActions[i];
      if (!act) continue;
      const state = actorStates.get(act.entityRef);
      if (state) {
        if (act.kind === "laneChange") {
          act.progress += dt;
          const u = act.duration > 0 ? Math.min(1.0, act.progress / act.duration) : 1.0;
          // Smooth sinusoidal lateral trajectory y(u) = startY + (targetY - startY) * 0.5 * (1 - cos(pi * u))
          const sFactor = 0.5 * (1.0 - Math.cos(Math.PI * u));
          const startY = act.startY ?? (roadNetwork ? (state.t ?? state.y) : state.y);
          const targetY = act.targetY ?? (roadNetwork ? (state.t ?? state.y) : state.y);
          const nextLat = startY + (targetY - startY) * sFactor;
          if (roadNetwork) {
            state.t = nextLat;
          } else {
            state.y = nextLat;
          }
          if (u >= 0.5 && act.targetLane !== undefined) {
            state.lane = act.targetLane;
          }
          if (u >= 1.0) {
            if (roadNetwork) {
              state.t = targetY;
            } else {
              state.y = targetY;
            }
            if (act.targetLane !== undefined) state.lane = act.targetLane;
            runningActions.splice(i, 1);
            eventStates.set(act.eventName, "completed");
          }
        } else {
          state.acceleration = act.rate;
          state.speed = Math.max(0, state.speed + act.rate * dt);
          act.progress += dt;
          if (
            act.progress >= act.duration ||
            (act.rate > 0 && state.speed >= act.targetSpeed) ||
            (act.rate < 0 && state.speed <= act.targetSpeed)
          ) {
            state.speed = act.targetSpeed;
            state.acceleration = 0;
            runningActions.splice(i, 1);
            eventStates.set(act.eventName, "completed");
          }
        }
      }
    }

    // 3. Advance vehicle kinematics: x (or s) += v * dt + 0.5 * a * dt^2
    const stepViolations: string[] = [];
    for (const state of actorStates.values()) {
      const ds = state.speed * dt + 0.5 * state.acceleration * dt * dt;
      if (roadNetwork) {
        const nextS = (state.s ?? state.x) + ds;
        const lateralT = state.t ?? state.y;
        state.s = nextS;
        state.t = lateralT;
        const road = findRoadById(roadNetwork, actorRoadIds.get(state.name));
        if (road) {
          const pose = sampleRoadPose(road, Math.min(Math.max(0, nextS), road.length), lateralT);
          state.x = pose.x;
          state.y = pose.y;
          state.heading = pose.hdg;
          state.curvature = pose.curvature;
          state.lateralAccel = state.speed * state.speed * Math.abs(pose.curvature);
          if (state.lateralAccel > maxLatAccel) {
            const msg = `Lateral friction exceeded at t = ${t.toFixed(1)} s for '${state.name}' (a_lat = ${state.lateralAccel.toFixed(2)} m/s^2 > mu*g = ${maxLatAccel.toFixed(2)} m/s^2).`;
            stepViolations.push(msg);
            violations.push({ time: t, kind: "LATERAL_FRICTION_EXCEEDED", description: msg });
          }
        } else {
          state.x = nextS;
          state.lateralAccel = 0;
        }
      } else {
        state.x += ds;
      }
    }

    // 4. Compute Metrics: TTC and RSS safety distance between Ego and other vehicles in the same lane
    const egoState = actorStates.get(egoName);
    let leadState: ActorKinematicState | undefined;
    let distance: number | undefined;
    let ttc: number | undefined;
    let rssMinDistance: number | undefined;

    if (egoState) {
      const egoRoadId = actorRoadIds.get(egoName);
      // Find closest lead vehicle in the same lane (or within lateral collision corridor) ahead of ego
      let closestAheadDist = Infinity;
      for (const [name, state] of actorStates.entries()) {
        if (name === egoName) continue;
        const latDist = roadNetwork
          ? Math.abs((state.t ?? state.y) - (egoState.t ?? egoState.y))
          : Math.abs(state.y - egoState.y);
        const sameLaneOrCorridor = state.lane === egoState.lane && latDist < 2.2;
        if (!sameLaneOrCorridor) continue;

        let dx: number;
        const sameRoad = roadNetwork !== undefined && egoRoadId !== undefined && actorRoadIds.get(name) === egoRoadId;
        if (sameRoad && state.s !== undefined && egoState.s !== undefined) {
          dx = state.s - egoState.s;
        } else if (roadNetwork && egoState.heading !== undefined) {
          const dX = state.x - egoState.x;
          const dY = state.y - egoState.y;
          const proj = dX * Math.cos(egoState.heading) + dY * Math.sin(egoState.heading);
          dx = proj > 0 ? Math.hypot(dX, dY) : proj;
        } else {
          dx = state.x - egoState.x;
        }

        if (dx > 0 && dx < closestAheadDist) {
          closestAheadDist = dx;
          leadState = state;
        }
      }

      if (leadState) {
        distance = closestAheadDist;
        if (distance < minDistance) minDistance = distance;

        // Collision check (distance <= 4.0 meters front-to-back margin)
        if (distance <= 4.0) {
          hasCollision = true;
          const msg = `Collision detected at t = ${t.toFixed(1)} s between '${egoName}' and '${leadState.name}' (d = ${distance.toFixed(2)} m).`;
          stepViolations.push(msg);
          violations.push({ time: t, kind: "COLLISION", description: msg });
        }

        // Time to Collision (TTC)
        const relSpeed = egoState.speed - leadState.speed;
        if (relSpeed > 0) {
          ttc = distance / relSpeed;
          if (ttc < minTtc) minTtc = ttc;

          if (ttc < 1.5 && distance > 4.0) {
            const msg = `Critical TTC warning at t = ${t.toFixed(1)} s (TTC = ${ttc.toFixed(2)} s < 1.5 s).`;
            stepViolations.push(msg);
            violations.push({ time: t, kind: "TTC_CRITICAL", description: msg });
          }
        }

        // Responsibility-Sensitive Safety (RSS) longitudinal safe distance:
        // d_min = v_ego * rho + (v_ego^2 / (2 * a_brake_max)) - (v_lead^2 / (2 * a_accel_max))
        const aAccelMax = 3.0;
        const egoTerm = egoState.speed * reactionTime + (egoState.speed * egoState.speed) / (2 * maxBrakingDecel);
        const leadTerm = (leadState.speed * leadState.speed) / (2 * aAccelMax);
        rssMinDistance = Math.max(2.0, egoTerm - leadTerm);

        if (distance < rssMinDistance && distance > 4.0) {
          const msg = `RSS safe distance violated at t = ${t.toFixed(1)} s (d = ${distance.toFixed(1)} m < d_safe = ${rssMinDistance.toFixed(1)} m).`;
          stepViolations.push(msg);
          violations.push({ time: t, kind: "RSS_VIOLATION", description: msg });
        }
      }
    }

    const activeEventsList = Array.from(eventStates.entries())
      .filter(([_, st]) => st === "running")
      .map(([name]) => name);

    // Deep clone actor states for record
    const snapshotActors: Record<string, ActorKinematicState> = {};
    for (const [k, v] of actorStates.entries()) {
      snapshotActors[k] = { ...v };
    }

    trajectory.push({
      time: t,
      actors: snapshotActors,
      egoName,
      egoState: egoState ? { ...egoState } : undefined,
      leadState: leadState ? { ...leadState } : undefined,
      distance,
      ttc,
      rssMinDistance,
      activeEvents: activeEventsList,
      safetyViolations: stepViolations,
    });
  }

  const finalStates: Record<string, ActorKinematicState> = {};
  for (const [k, v] of actorStates.entries()) {
    finalStates[k] = { ...v };
  }

  return {
    totalDuration: duration,
    stepsCount: trajectory.length,
    minTtc: isFinite(minTtc) ? minTtc : 999.0,
    minDistance: isFinite(minDistance) ? minDistance : 999.0,
    hasCollision,
    violations,
    finalStates,
    trajectory,
  };
}

function evaluateEventTriggers(
  ev: { triggerConditions: ScenarioCondition[] },
  t: number,
  actorStates: Map<string, ActorKinematicState>,
  egoName: string,
  actorRoadIds: Map<string, string>,
): boolean {
  if (ev.triggerConditions.length === 0) return true;

  for (const cond of ev.triggerConditions) {
    if (cond.kind === "simulationTime") {
      const targetTime = Number(cond.value) + (cond.delay ?? 0);
      if (cond.rule === "greaterOrEqual" && t >= targetTime) return true;
      if (cond.rule === "greaterThan" && t > targetTime) return true;
      if (cond.rule === "equalTo" && Math.abs(t - targetTime) < 0.05) return true;
    } else if (cond.kind === "timeToCollision") {
      const egoKey = cond.entityRef ?? egoName;
      const targetKey = cond.targetEntityRef ?? "";
      const ego = actorStates.get(egoKey);
      const target = actorStates.get(targetKey);
      if (ego && target) {
        const egoS = ego.s;
        const targetS = target.s;
        const sameRoad =
          egoS !== undefined &&
          targetS !== undefined &&
          actorRoadIds.get(egoKey) !== undefined &&
          actorRoadIds.get(egoKey) === actorRoadIds.get(targetKey);
        const dx = sameRoad ? targetS - egoS : target.x - ego.x;
        const relSpeed = ego.speed - target.speed;
        if (dx > 0 && relSpeed > 0) {
          const currentTtc = dx / relSpeed;
          if (cond.rule === "lessThan" && currentTtc <= Number(cond.value)) return true;
          if (cond.rule === "lessOrEqual" && currentTtc <= Number(cond.value)) return true;
        }
      }
    } else if (cond.kind === "distance") {
      const ego = actorStates.get(cond.entityRef ?? egoName);
      let targetX = 0;
      if (cond.targetPosition?.kind === "world" && cond.targetPosition.world) {
        targetX = cond.targetPosition.world.x;
      } else if (cond.targetPosition?.kind === "lane" && cond.targetPosition.lane) {
        targetX = cond.targetPosition.lane.s;
      }
      if (ego) {
        const egoPos = ego.s !== undefined ? ego.s : ego.x;
        const dist = Math.abs(targetX - egoPos);
        if (cond.rule === "lessThan" && dist <= Number(cond.value)) return true;
      }
    }
  }

  return false;
}
