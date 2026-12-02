// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Bidirectional projection between ASAM OSI 3.x traces and ASAM OpenSCENARIO (.xosc).
 */

import type { ScenarioSimulationResult } from "@modelscript/openscenario";
import type {
  OsiGroundTruth,
  OsiInterfaceVersion,
  OsiMovingObject,
  OsiMovingObjectType,
  OsiTraceDocument,
} from "../types.js";

export interface OsiToOpenScenarioOptions {
  description?: string | undefined;
  author?: string | undefined;
  egoName?: string | undefined;
}

export interface OpenScenarioToOsiOptions {
  version?: OsiInterfaceVersion | undefined;
  baseTimestampSec?: number | undefined;
  egoName?: string | undefined;
}

function escapeXml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function toTimestampSec(frame: OsiGroundTruth, fallbackIndex: number): number {
  if (!frame.timestamp) return fallbackIndex * 0.1;
  return frame.timestamp.seconds + frame.timestamp.nanos * 1e-9;
}

function mapObjectTypeToXoscCategory(type: OsiMovingObjectType): { kind: "vehicle" | "pedestrian"; category: string } {
  switch (type) {
    case "PEDESTRIAN":
      return { kind: "pedestrian", category: "pedestrian" };
    case "TRUCK":
    case "TRAILER":
      return { kind: "vehicle", category: "truck" };
    case "BUS":
      return { kind: "vehicle", category: "bus" };
    case "MOTORBIKE":
      return { kind: "vehicle", category: "motorbike" };
    case "BICYCLE":
      return { kind: "vehicle", category: "bicycle" };
    default:
      return { kind: "vehicle", category: "car" };
  }
}

/**
 * Projects an `OsiTraceDocument` into an ASAM OpenSCENARIO v1.2 `.xosc` XML string.
 */
export function osiTraceToOpenScenario(trace: OsiTraceDocument, options?: OsiToOpenScenarioOptions): string {
  const description = escapeXml(options?.description ?? "Scenario projected from ASAM OSI 3.x trace");
  const author = escapeXml(options?.author ?? "ModelScript ASAM OSI Bridge");
  const egoEntityName = options?.egoName ?? "Ego";

  if (trace.frames.length === 0) {
    return `<?xml version="1.0" encoding="UTF-8"?>
<OpenSCENARIO>
  <FileHeader revMajor="1" revMinor="2" date="${new Date().toISOString()}" description="${description}" author="${author}"/>
  <Entities/>
  <Storyboard><Init><Actions/></Init><Story name="EmptyStory"><Act name="EmptyAct"><ManeuverGroup maximumExecutionCount="1" name="MG_Empty"><Actors selectTriggeringEntities="false"/><Maneuver name="M_Empty"/></ManeuverGroup></Act></Story></Storyboard>
</OpenSCENARIO>`;
  }

  const firstFrame = trace.frames[0]!;
  const t0 = toTimestampSec(firstFrame, 0);

  const actorSeries = new Map<
    number,
    {
      name: string;
      type: OsiMovingObjectType;
      samples: Array<{
        t: number;
        x: number;
        y: number;
        z: number;
        yaw: number;
        speed: number;
        length: number;
        width: number;
        height: number;
      }>;
    }
  >();

  for (let fi = 0; fi < trace.frames.length; fi++) {
    const frame = trace.frames[fi]!;
    const tRel = Math.max(0, toTimestampSec(frame, fi) - t0);
    for (const mo of frame.movingObjects) {
      let entry = actorSeries.get(mo.id);
      if (!entry) {
        const isHost =
          frame.hostVehicleId !== undefined ? mo.id === frame.hostVehicleId : fi === 0 && actorSeries.size === 0;
        const name = isHost ? egoEntityName : `Object_${mo.id}`;
        entry = { name, type: mo.type, samples: [] };
        actorSeries.set(mo.id, entry);
      }
      const vx = mo.base.velocity?.x ?? 0;
      const vy = mo.base.velocity?.y ?? 0;
      entry.samples.push({
        t: tRel,
        x: mo.base.position.x,
        y: mo.base.position.y,
        z: mo.base.position.z,
        yaw: mo.base.orientation.yaw,
        speed: Math.hypot(vx, vy),
        length: mo.base.dimension?.length ?? 4.5,
        width: mo.base.dimension?.width ?? 2.0,
        height: mo.base.dimension?.height ?? 1.5,
      });
    }
  }

  const actors = Array.from(actorSeries.values());
  actors.sort((a, b) => (a.name === egoEntityName ? -1 : b.name === egoEntityName ? 1 : a.name.localeCompare(b.name)));

  const lines: string[] = [];
  lines.push(`<?xml version="1.0" encoding="UTF-8"?>`);
  lines.push(`<OpenSCENARIO>`);
  lines.push(
    `  <FileHeader revMajor="1" revMinor="2" date="${new Date().toISOString()}" description="${description}" author="${author}"/>`,
  );
  lines.push(`  <Entities>`);
  for (const actor of actors) {
    const s0 = actor.samples[0]!;
    const xoscCat = mapObjectTypeToXoscCategory(actor.type);
    const esc = escapeXml(actor.name);
    lines.push(`    <ScenarioObject name="${esc}">`);
    if (xoscCat.kind === "pedestrian") {
      lines.push(
        `      <Pedestrian name="${esc}" pedestrianCategory="${xoscCat.category}" mass="75.0" model="pedestrian">`,
      );
    } else {
      lines.push(`      <Vehicle name="${esc}" vehicleCategory="${xoscCat.category}">`);
    }
    lines.push(`        <BoundingBox>`);
    lines.push(`          <Center x="1.5" y="0.0" z="${(s0.height * 0.5).toFixed(3)}"/>`);
    lines.push(
      `          <Dimensions width="${s0.width.toFixed(3)}" length="${s0.length.toFixed(3)}" height="${s0.height.toFixed(3)}"/>`,
    );
    lines.push(`        </BoundingBox>`);
    if (xoscCat.kind === "vehicle") {
      lines.push(`        <Performance maxSpeed="60.0" maxAcceleration="5.0" maxDeceleration="8.0"/>`);
      lines.push(`      </Vehicle>`);
    } else {
      lines.push(`      </Pedestrian>`);
    }
    lines.push(`    </ScenarioObject>`);
  }
  lines.push(`  </Entities>`);
  lines.push(`  <Storyboard>`);
  lines.push(`    <Init>`);
  lines.push(`      <Actions>`);
  for (const actor of actors) {
    const s0 = actor.samples[0]!;
    const esc = escapeXml(actor.name);
    lines.push(`        <Private entityRef="${esc}">`);
    lines.push(`          <PrivateAction>`);
    lines.push(`            <TeleportAction>`);
    lines.push(
      `              <Position><WorldPosition x="${s0.x.toFixed(4)}" y="${s0.y.toFixed(4)}" z="${s0.z.toFixed(4)}" h="${s0.yaw.toFixed(4)}"/></Position>`,
    );
    lines.push(`            </TeleportAction>`);
    lines.push(`          </PrivateAction>`);
    lines.push(`          <PrivateAction>`);
    lines.push(`            <LongitudinalAction>`);
    lines.push(`              <SpeedAction>`);
    lines.push(`                <SpeedActionDynamics dynamicsShape="step" value="0.0" dynamicsDimension="time"/>`);
    lines.push(
      `                <SpeedActionTarget><AbsoluteTargetSpeed value="${s0.speed.toFixed(4)}"/></SpeedActionTarget>`,
    );
    lines.push(`              </SpeedAction>`);
    lines.push(`            </LongitudinalAction>`);
    lines.push(`          </PrivateAction>`);
    lines.push(`        </Private>`);
  }
  lines.push(`      </Actions>`);
  lines.push(`    </Init>`);
  lines.push(`    <Story name="OsiProjectedStory">`);
  lines.push(`      <Act name="OsiProjectedAct">`);

  let hasAnyManeuver = false;
  for (const actor of actors) {
    const events: Array<{ name: string; triggerTime: number; targetSpeed: number; rate: number }> = [];
    if (actor.samples.length >= 2) {
      let lastSpeed = actor.samples[0]!.speed;
      let lastT = actor.samples[0]!.t;
      let evIdx = 1;
      for (let i = 1; i < actor.samples.length; i++) {
        const cur = actor.samples[i]!;
        const dv = cur.speed - lastSpeed;
        const dt = cur.t - lastT;
        if (Math.abs(dv) >= 0.5 && dt >= 0.05) {
          const rate = Math.max(0.1, Math.min(10.0, Math.abs(dv) / Math.max(0.1, dt)));
          events.push({
            name: `${actor.name}_Speed_${evIdx++}`,
            triggerTime: Number(cur.t.toFixed(4)),
            targetSpeed: Number(cur.speed.toFixed(4)),
            rate: Number(rate.toFixed(4)),
          });
          lastSpeed = cur.speed;
          lastT = cur.t;
        }
      }
    }
    if (events.length === 0) continue;
    hasAnyManeuver = true;
    const esc = escapeXml(actor.name);
    lines.push(`        <ManeuverGroup maximumExecutionCount="1" name="MG_${esc}">`);
    lines.push(`          <Actors selectTriggeringEntities="false"><EntityRef entityRef="${esc}"/></Actors>`);
    lines.push(`          <Maneuver name="Maneuver_${esc}">`);
    for (const ev of events) {
      lines.push(`            <Event name="${escapeXml(ev.name)}" priority="overwrite" maximumExecutionCount="1">`);
      lines.push(`              <Action name="Act_${escapeXml(ev.name)}">`);
      lines.push(`                <PrivateAction>`);
      lines.push(`                  <LongitudinalAction>`);
      lines.push(`                    <SpeedAction>`);
      lines.push(
        `                      <SpeedActionDynamics dynamicsShape="linear" value="${ev.rate}" dynamicsDimension="rate"/>`,
      );
      lines.push(
        `                      <SpeedActionTarget><AbsoluteTargetSpeed value="${ev.targetSpeed}"/></SpeedActionTarget>`,
      );
      lines.push(`                    </SpeedAction>`);
      lines.push(`                  </LongitudinalAction>`);
      lines.push(`                </PrivateAction>`);
      lines.push(`              </Action>`);
      lines.push(`              <StartTrigger>`);
      lines.push(`                <ConditionGroup>`);
      lines.push(`                  <Condition name="Cond_${escapeXml(ev.name)}" delay="0.0" conditionEdge="rising">`);
      lines.push(`                    <ByValueCondition>`);
      lines.push(`                      <SimulationTimeCondition value="${ev.triggerTime}" rule="greaterOrEqual"/>`);
      lines.push(`                    </ByValueCondition>`);
      lines.push(`                  </Condition>`);
      lines.push(`                </ConditionGroup>`);
      lines.push(`              </StartTrigger>`);
      lines.push(`            </Event>`);
    }
    lines.push(`          </Maneuver>`);
    lines.push(`        </ManeuverGroup>`);
  }

  if (!hasAnyManeuver && actors.length > 0) {
    const esc = escapeXml(actors[0]!.name);
    lines.push(`        <ManeuverGroup maximumExecutionCount="1" name="MG_Cruise">`);
    lines.push(`          <Actors selectTriggeringEntities="false"><EntityRef entityRef="${esc}"/></Actors>`);
    lines.push(`          <Maneuver name="Maneuver_Cruise"/>`);
    lines.push(`        </ManeuverGroup>`);
  }

  lines.push(`      </Act>`);
  lines.push(`    </Story>`);
  lines.push(`  </Storyboard>`);
  lines.push(`</OpenSCENARIO>`);

  return lines.join("\n");
}

function normalizeYawIso8855(rad: number): number {
  let a = rad;
  while (a > Math.PI) a -= 2 * Math.PI;
  while (a < -Math.PI) a += 2 * Math.PI;
  return a;
}

/**
 * Projects a `@modelscript/openscenario` `ScenarioSimulationResult` into an `OsiTraceDocument`.
 */
export function openScenarioResultToOsiTrace(
  simResult: ScenarioSimulationResult,
  options?: OpenScenarioToOsiOptions,
): OsiTraceDocument {
  const version: OsiInterfaceVersion = options?.version ?? {
    versionMajor: 3,
    versionMinor: 6,
    versionPatch: 0,
  };
  const baseSec = options?.baseTimestampSec ?? 0;
  const actorIdMap = new Map<string, number>();
  let nextId = 1;

  const getActorId = (name: string): number => {
    let id = actorIdMap.get(name);
    if (id === undefined) {
      id = nextId++;
      actorIdMap.set(name, id);
    }
    return id;
  };

  const frames: OsiGroundTruth[] = [];

  for (const step of simResult.trajectory) {
    const absTime = baseSec + step.time;
    const seconds = Math.floor(absTime);
    const nanos = Math.min(999_999_999, Math.max(0, Math.round((absTime - seconds) * 1e9)));

    const targetEgo = options?.egoName ?? step.egoName;
    const hostVehicleId = getActorId(targetEgo);
    const movingObjects: OsiMovingObject[] = [];

    for (const actor of Object.values(step.actors)) {
      const id = getActorId(actor.name);
      const yaw = normalizeYawIso8855(actor.heading ?? 0);
      const vx = actor.speed * Math.cos(yaw);
      const vy = actor.speed * Math.sin(yaw);
      const ax = actor.acceleration * Math.cos(yaw);
      const ay = actor.acceleration * Math.sin(yaw);

      movingObjects.push({
        id,
        type: "CAR",
        assignedLaneIds: [actor.lane],
        base: {
          dimension: { length: 4.5, width: 2.0, height: 1.5 },
          position: { x: actor.x, y: actor.y, z: 0.0 },
          orientation: { roll: 0.0, pitch: 0.0, yaw },
          velocity: { x: vx, y: vy, z: 0.0 },
          acceleration: { x: ax, y: ay, z: 0.0 },
        },
      });
    }

    const laneIds = new Set<number>();
    for (const mo of movingObjects) {
      for (const lid of mo.assignedLaneIds ?? []) laneIds.add(lid);
    }

    frames.push({
      version,
      timestamp: { seconds, nanos },
      hostVehicleId,
      movingObjects,
      stationaryObjects: [],
      lanes: Array.from(laneIds).map((lid) => ({
        id: lid,
        isHostVehicleLane: movingObjects.some((m) => m.id === hostVehicleId && m.assignedLaneIds?.includes(lid)),
      })),
    });
  }

  return {
    format: "json",
    frames,
    parseErrors: [],
  };
}
