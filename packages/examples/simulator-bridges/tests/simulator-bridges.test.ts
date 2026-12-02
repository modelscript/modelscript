// SPDX-License-Identifier: AGPL-3.0-or-later

import type { RosbridgeTransport, RosbridgeTransportFactory } from "@modelscript/exchange";
import { decodeMcapMessage, extractTrajectoryTrace, parseMcap } from "@modelscript/mcap";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runCarlaClosedLoopBridge } from "../carla/carla-bridge.js";
import { runEsminiOsmpBridge } from "../esmini/esmini-bridge.js";
import { runIsaacSimBridge } from "../isaac-sim/isaac-bridge.js";

interface MockPlantOptions {
  readonly cmdTopic: string;
  readonly odomTopic: string;
  readonly stepSizeSec: number;
  readonly initialX?: number | undefined;
  readonly initialVx?: number | undefined;
  readonly velocityGain?: number | undefined;
}

function createMockRosbridgeFactory(plantOpts: MockPlantOptions): {
  factory: RosbridgeTransportFactory;
  publishedCmds: Array<{ topic: string; msg: Record<string, unknown> }>;
  allSentFrames: Array<Record<string, unknown>>;
} {
  const publishedCmds: Array<{ topic: string; msg: Record<string, unknown> }> = [];
  const allSentFrames: Array<Record<string, unknown>> = [];

  const factory: RosbridgeTransportFactory = () => {
    let msgCb: ((data: string) => void) | null = null;
    let openCb: (() => void) | null = null;
    let closeCb: ((code?: number, reason?: string) => void) | null = null;
    let readyState = 0;

    let posX = plantOpts.initialX ?? 0;
    let velX = plantOpts.initialVx ?? 0;
    const gain = plantOpts.velocityGain ?? 1.0;

    const pushIncoming = (payload: Record<string, unknown>): void => {
      msgCb?.(JSON.stringify(payload));
    };

    const transport: RosbridgeTransport = {
      get readyState(): number {
        return readyState;
      },
      send(data: string): void {
        const parsed = JSON.parse(data) as Record<string, unknown>;
        allSentFrames.push(parsed);

        if (parsed["op"] === "subscribe" && parsed["topic"] === plantOpts.odomTopic) {
          pushIncoming({
            op: "publish",
            topic: plantOpts.odomTopic,
            msg: {
              pose: { pose: { position: { x: posX, y: 0, z: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 } } },
              twist: { twist: { linear: { x: velX, y: 0, z: 0 }, angular: { x: 0, y: 0, z: 0 } } },
            },
          });
        } else if (parsed["op"] === "publish" && parsed["topic"] === plantOpts.cmdTopic) {
          const msgObj = (parsed["msg"] ?? {}) as Record<string, unknown>;
          publishedCmds.push({ topic: plantOpts.cmdTopic, msg: msgObj });
          const linear = msgObj["linear"] as Record<string, unknown> | undefined;
          const cmdVx = typeof linear?.["x"] === "number" ? linear["x"] : 0;
          velX = cmdVx * gain;
          pushIncoming({
            op: "publish",
            topic: plantOpts.odomTopic,
            msg: {
              pose: { pose: { position: { x: posX, y: 0, z: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 } } },
              twist: { twist: { linear: { x: velX, y: 0, z: 0 }, angular: { x: 0, y: 0, z: 0 } } },
            },
          });
          posX += velX * plantOpts.stepSizeSec;
        }
      },
      close(): void {
        readyState = 3;
        closeCb?.(1000, "closed");
      },
      onMessage(cb: (data: string) => void): void {
        msgCb = cb;
      },
      onOpen(cb: () => void): void {
        openCb = cb;
        queueMicrotask(() => {
          readyState = 1;
          openCb?.();
        });
      },
      onClose(cb: (code?: number, reason?: string) => void): void {
        closeCb = cb;
      },
      onError(): void {
        // no-op for deterministic in-memory mock
      },
    };

    return transport;
  };

  return { factory, publishedCmds, allSentFrames };
}

const SAFE_AEB_CUTIN_XOSC = `<?xml version="1.0" encoding="UTF-8"?>
<OpenSCENARIO>
  <FileHeader revMajor="1" revMinor="2" date="2026-12-01T00:00:00" description="esmini OSMP Safe Cut-In AEB" author="ModelScript"/>
  <Entities>
    <ScenarioObject name="Ego">
      <Vehicle name="Ego" vehicleCategory="car">
        <Performance maxSpeed="60.0" maxAcceleration="4.0" maxDeceleration="9.0"/>
        <BoundingBox>
          <Center x="1.4" y="0.0" z="0.72"/>
          <Dimensions width="1.85" length="4.65" height="1.45"/>
        </BoundingBox>
      </Vehicle>
    </ScenarioObject>
    <ScenarioObject name="Lead">
      <Vehicle name="Lead" vehicleCategory="car">
        <Performance maxSpeed="60.0" maxAcceleration="3.5" maxDeceleration="8.5"/>
        <BoundingBox>
          <Center x="1.4" y="0.0" z="0.72"/>
          <Dimensions width="1.85" length="4.55" height="1.42"/>
        </BoundingBox>
      </Vehicle>
    </ScenarioObject>
  </Entities>
  <Storyboard>
    <Init>
      <Actions>
        <Private entityRef="Ego">
          <PrivateAction>
            <TeleportAction>
              <Position><LanePosition roadId="1" laneId="-1" s="20.0"/></Position>
            </TeleportAction>
          </PrivateAction>
          <PrivateAction>
            <LongitudinalAction>
              <SpeedAction>
                <SpeedActionDynamics dynamicsShape="step" value="0.0" dynamicsDimension="time"/>
                <SpeedActionTarget><AbsoluteTargetSpeed value="25.0"/></SpeedActionTarget>
              </SpeedAction>
            </LongitudinalAction>
          </PrivateAction>
        </Private>
        <Private entityRef="Lead">
          <PrivateAction>
            <TeleportAction>
              <Position><LanePosition roadId="1" laneId="-2" s="75.0"/></Position>
            </TeleportAction>
          </PrivateAction>
          <PrivateAction>
            <LongitudinalAction>
              <SpeedAction>
                <SpeedActionDynamics dynamicsShape="step" value="0.0" dynamicsDimension="time"/>
                <SpeedActionTarget><AbsoluteTargetSpeed value="22.0"/></SpeedActionTarget>
              </SpeedAction>
            </LongitudinalAction>
          </PrivateAction>
        </Private>
      </Actions>
    </Init>
    <Story name="CutInAebStory">
      <Act name="CutInAebAct">
        <ManeuverGroup maximumExecutionCount="1" name="LeadCutInGroup">
          <Actors selectTriggeringEntities="false"><EntityRef entityRef="Lead"/></Actors>
          <Maneuver name="LeadCutInManeuver">
            <Event name="CutInEvent" priority="overwrite" maximumExecutionCount="1">
              <Action name="MergeIntoEgoLane">
                <PrivateAction>
                  <LateralAction>
                    <LaneChangeAction>
                      <LaneChangeActionDynamics dynamicsShape="sinusoidal" value="1.5" dynamicsDimension="time"/>
                      <LaneChangeTarget><AbsoluteTargetLane value="-1"/></LaneChangeTarget>
                    </LaneChangeAction>
                  </LateralAction>
                </PrivateAction>
              </Action>
              <StartTrigger>
                <ConditionGroup>
                  <Condition name="CutInStart" delay="0.0" conditionEdge="rising">
                    <ByValueCondition><SimulationTimeCondition value="0.5" rule="greaterOrEqual"/></ByValueCondition>
                  </Condition>
                </ConditionGroup>
              </StartTrigger>
            </Event>
          </Maneuver>
        </ManeuverGroup>
        <ManeuverGroup maximumExecutionCount="1" name="EgoAebGroup">
          <Actors selectTriggeringEntities="false"><EntityRef entityRef="Ego"/></Actors>
          <Maneuver name="AebManeuver">
            <Event name="AebBrake" priority="overwrite" maximumExecutionCount="1">
              <Action name="AebDecelerate">
                <PrivateAction>
                  <LongitudinalAction>
                    <SpeedAction>
                      <SpeedActionDynamics dynamicsShape="linear" value="6.5" dynamicsDimension="rate"/>
                      <SpeedActionTarget><AbsoluteTargetSpeed value="18.0"/></SpeedActionTarget>
                    </SpeedAction>
                  </LongitudinalAction>
                </PrivateAction>
              </Action>
              <StartTrigger>
                <ConditionGroup>
                  <Condition name="AebTtcTrigger" delay="0.0" conditionEdge="rising">
                    <ByEntityCondition>
                      <TriggeringEntities triggeringEntitiesRule="any"><EntityRef entityRef="Ego"/></TriggeringEntities>
                      <EntityCondition>
                        <TimeToCollisionCondition value="15.0" freespace="false" alongRoute="true" rule="lessThan">
                          <TimeToCollisionConditionTarget><EntityRef entityRef="Lead"/></TimeToCollisionConditionTarget>
                        </TimeToCollisionCondition>
                      </EntityCondition>
                    </ByEntityCondition>
                  </Condition>
                </ConditionGroup>
              </StartTrigger>
            </Event>
          </Maneuver>
        </ManeuverGroup>
      </Act>
    </Story>
  </Storyboard>
</OpenSCENARIO>`;

const UNSAFE_COLLISION_XOSC = `<?xml version="1.0" encoding="UTF-8"?>
<OpenSCENARIO>
  <FileHeader revMajor="1" revMinor="2" date="2026-12-01T00:00:00" description="esmini OSMP Unsafe Collision" author="ModelScript"/>
  <Entities>
    <ScenarioObject name="Ego">
      <Vehicle name="Ego" vehicleCategory="car">
        <Performance maxSpeed="60.0" maxAcceleration="4.0" maxDeceleration="9.0"/>
        <BoundingBox>
          <Center x="1.4" y="0.0" z="0.72"/>
          <Dimensions width="1.85" length="4.65" height="1.45"/>
        </BoundingBox>
      </Vehicle>
    </ScenarioObject>
    <ScenarioObject name="Lead">
      <Vehicle name="Lead" vehicleCategory="car">
        <Performance maxSpeed="60.0" maxAcceleration="3.5" maxDeceleration="8.5"/>
        <BoundingBox>
          <Center x="1.4" y="0.0" z="0.72"/>
          <Dimensions width="1.85" length="4.55" height="1.42"/>
        </BoundingBox>
      </Vehicle>
    </ScenarioObject>
  </Entities>
  <Storyboard>
    <Init>
      <Actions>
        <Private entityRef="Ego">
          <PrivateAction>
            <TeleportAction>
              <Position><LanePosition roadId="1" laneId="-1" s="0.0"/></Position>
            </TeleportAction>
          </PrivateAction>
          <PrivateAction>
            <LongitudinalAction>
              <SpeedAction>
                <SpeedActionDynamics dynamicsShape="step" value="0.0" dynamicsDimension="time"/>
                <SpeedActionTarget><AbsoluteTargetSpeed value="25.0"/></SpeedActionTarget>
              </SpeedAction>
            </LongitudinalAction>
          </PrivateAction>
        </Private>
        <Private entityRef="Lead">
          <PrivateAction>
            <TeleportAction>
              <Position><LanePosition roadId="1" laneId="-1" s="30.0"/></Position>
            </TeleportAction>
          </PrivateAction>
          <PrivateAction>
            <LongitudinalAction>
              <SpeedAction>
                <SpeedActionDynamics dynamicsShape="step" value="0.0" dynamicsDimension="time"/>
                <SpeedActionTarget><AbsoluteTargetSpeed value="5.0"/></SpeedActionTarget>
              </SpeedAction>
            </LongitudinalAction>
          </PrivateAction>
        </Private>
      </Actions>
    </Init>
    <Story name="NoBrakeStory">
      <Act name="NoBrakeAct">
        <ManeuverGroup maximumExecutionCount="1" name="CruiseGroup">
          <Actors selectTriggeringEntities="false"><EntityRef entityRef="Ego"/></Actors>
          <Maneuver name="CruiseManeuver"/>
        </ManeuverGroup>
      </Act>
    </Story>
  </Storyboard>
</OpenSCENARIO>`;

describe("Turnkey 3D Simulator Bridges (CARLA, esmini, NVIDIA Isaac Sim)", () => {
  it("CARLA bridge couples OsmpOsiParticipant + Ros2CosimParticipant + deterministic MCAP recording", async () => {
    const mock1 = createMockRosbridgeFactory({
      cmdTopic: "/carla/ego_vehicle/cmd_vel",
      odomTopic: "/carla/ego_vehicle/odom",
      stepSizeSec: 0.05,
      initialX: 0,
      initialVx: 15.0,
    });
    const mock2 = createMockRosbridgeFactory({
      cmdTopic: "/carla/ego_vehicle/cmd_vel",
      odomTopic: "/carla/ego_vehicle/odom",
      stepSizeSec: 0.05,
      initialX: 0,
      initialVx: 15.0,
    });

    const res1 = await runCarlaClosedLoopBridge({ transportFactory: mock1.factory });
    const res2 = await runCarlaClosedLoopBridge({ transportFactory: mock2.factory });

    // Closed-loop AEB & OSI stepping assertions
    assert.strictEqual(res1.steps.length, 40);
    assert.strictEqual(res1.aebTriggered, true);
    assert.ok(res1.minGapM > 4.0, `Expected collision-free minGapM > 4.0, got ${res1.minGapM}`);
    assert.ok(res1.steps[res1.steps.length - 1]!.egoVx < res1.steps[0]!.egoVx);
    assert.strictEqual(
      res1.verdicts.every((v) => v.allowed),
      true,
    );

    // OSI trace assertions
    assert.strictEqual(res1.osiTrace.format, "protobuf");
    assert.strictEqual(res1.osiTrace.frames.length, 40);
    assert.strictEqual(res1.osiTrace.trafficUpdates?.length, 40);
    assert.strictEqual(mock1.publishedCmds.length, 40);

    // Byte-for-byte deterministic MCAP output
    assert.deepStrictEqual(res1.mcapBytes, res2.mcapBytes);

    // Re-parse MCAP and verify CDR payloads & TrajectoryTrace
    const mcapDoc = parseMcap(res1.mcapBytes);
    assert.strictEqual(mcapDoc.parseErrors.length, 0);
    assert.strictEqual(mcapDoc.channels.size, 2);
    assert.strictEqual(mcapDoc.messages.length, 80);

    const firstCmd = decodeMcapMessage(mcapDoc, mcapDoc.messages[0]!) as { linear?: { x?: number } };
    assert.strictEqual(typeof firstCmd?.linear?.x, "number");

    const trace = extractTrajectoryTrace(mcapDoc, {
      topics: {
        "/carla/ego_vehicle/odom": "odom",
        "/carla/ego_vehicle/cmd_vel": "cmd",
      },
      relativeTime: true,
    });
    assert.strictEqual(trace.time.length, 40);
    const odomVx = trace.signals["odom.vx"];
    assert.ok(odomVx && odomVx.length === 40);
    assert.ok(odomVx[39]! < odomVx[0]!);
  });

  it("CARLA bridge enforces Ros2SafetyPolicy via Ros2CommandGuard (blocks unsafe or clamps when enabled)", async () => {
    const mockBlock = createMockRosbridgeFactory({
      cmdTopic: "/carla/ego_vehicle/cmd_vel",
      odomTopic: "/carla/ego_vehicle/odom",
      stepSizeSec: 0.05,
    });

    await assert.rejects(
      () =>
        runCarlaClosedLoopBridge({
          transportFactory: mockBlock.factory,
          durationSec: 0.2,
          safetyPolicy: {
            maxLinearSpeedMps: 20.0,
            allowedTopics: ["/carla/ego_vehicle/cmd_vel", "/carla/ego_vehicle/odom"],
          },
          overrideCommandVx: () => 28.0,
        }),
      /blocked unsafe command/i,
    );

    const mockClamp = createMockRosbridgeFactory({
      cmdTopic: "/carla/ego_vehicle/cmd_vel",
      odomTopic: "/carla/ego_vehicle/odom",
      stepSizeSec: 0.05,
    });

    const clampedRes = await runCarlaClosedLoopBridge({
      transportFactory: mockClamp.factory,
      durationSec: 0.2,
      safetyPolicy: {
        maxLinearSpeedMps: 20.0,
        allowedTopics: ["/carla/ego_vehicle/cmd_vel", "/carla/ego_vehicle/odom"],
      },
      clampUnsafeCommands: true,
      overrideCommandVx: () => 28.0,
    });

    assert.strictEqual(clampedRes.clampedCount, 4);
    assert.strictEqual(
      clampedRes.verdicts.every((v) => !v.allowed),
      true,
    );
    assert.strictEqual(
      clampedRes.steps.every((s) => s.commandedVx === 20.0 && s.clamped),
      true,
    );
  });

  it("esmini bridge parses OpenSCENARIO, steps OsmpOsiParticipant across all frames, and evaluates STL", async () => {
    const safeRes = await runEsminiOsmpBridge(SAFE_AEB_CUTIN_XOSC, {
      durationSec: 5.0,
      stepSizeSec: 0.1,
    });

    assert.strictEqual(safeRes.document.entities.size, 2);
    assert.ok(safeRes.simulation.stepsCount >= 50);
    assert.strictEqual(safeRes.osiTrace.frames.length, safeRes.simulation.stepsCount);
    assert.strictEqual(safeRes.trafficUpdates.length, safeRes.osiTrace.frames.length);

    assert.strictEqual(safeRes.stlReport.isSatisfied, true);
    assert.ok(safeRes.stlReport.minRobustness >= 0);
    assert.strictEqual(safeRes.osmpStlEvaluation.isSatisfied, true);
    assert.ok(safeRes.osmpStlEvaluation.robustness >= 0);

    const unsafeRes = await runEsminiOsmpBridge(UNSAFE_COLLISION_XOSC, {
      durationSec: 3.0,
      stepSizeSec: 0.1,
    });

    assert.strictEqual(unsafeRes.simulation.hasCollision, true);
    assert.strictEqual(unsafeRes.stlReport.isSatisfied, false);
    assert.ok(unsafeRes.stlReport.minRobustness < 0);
    assert.strictEqual(unsafeRes.osmpStlEvaluation.isSatisfied, false);
    assert.ok(unsafeRes.osmpStlEvaluation.robustness < 0);
  });

  it("NVIDIA Isaac Sim bridge couples ROS2 + MCAP + TrajectoryTrace + computeSimToRealDiff (pass & drift fail)", async () => {
    const mockNominal = createMockRosbridgeFactory({
      cmdTopic: "/cmd_vel",
      odomTopic: "/odom",
      stepSizeSec: 0.05,
      velocityGain: 1.0,
    });

    const passRes = await runIsaacSimBridge({
      transportFactory: mockNominal.factory,
      durationSec: 1.5,
      stepSizeSec: 0.05,
      rmseThreshold: 0.05,
    });

    assert.strictEqual(passRes.mcapDocument.parseErrors.length, 0);
    assert.ok(passRes.mcapDocument.chunks.length >= 1);
    assert.strictEqual(passRes.mcapDocument.chunks[0]?.compression, "zlib");
    assert.strictEqual(passRes.steps.length, 30);

    const odomX = passRes.trajectoryTrace.signals["odom.x"];
    const odomVx = passRes.trajectoryTrace.signals["odom.vx"];
    assert.ok(odomX && odomX.length === 30);
    assert.ok(odomVx && odomVx.length === 30);
    assert.strictEqual(passRes.simToRealDiff.passed, true);
    assert.ok(passRes.simToRealDiff.maxRmse <= 0.05);

    // Build an ideal reference trace from the nominal run and inject a 30% velocity gain mismatch
    const referenceTrace = {
      "odom.x": passRes.steps.map((s) => ({ t: s.timeSec, value: s.odomX })),
      "odom.vx": passRes.steps.map((s) => ({ t: s.timeSec, value: s.odomVx })),
    };

    const mockDrifted = createMockRosbridgeFactory({
      cmdTopic: "/cmd_vel",
      odomTopic: "/odom",
      stepSizeSec: 0.05,
      velocityGain: 0.7,
    });

    const driftRes = await runIsaacSimBridge({
      transportFactory: mockDrifted.factory,
      durationSec: 1.5,
      stepSizeSec: 0.05,
      rmseThreshold: 0.05,
      referenceTrace,
    });

    assert.strictEqual(driftRes.simToRealDiff.passed, false);
    assert.ok(driftRes.simToRealDiff.maxRmse > 0.1);
    assert.ok(driftRes.simToRealDiff.summaryHints.length > 0);
  });

  it("NVIDIA Isaac Sim bridge blocks or clamps unsafe /cmd_vel commands via Ros2CommandGuard", async () => {
    const mockReject = createMockRosbridgeFactory({
      cmdTopic: "/cmd_vel",
      odomTopic: "/odom",
      stepSizeSec: 0.05,
    });

    await assert.rejects(
      () =>
        runIsaacSimBridge({
          transportFactory: mockReject.factory,
          durationSec: 0.2,
          stepSizeSec: 0.05,
          safetyPolicy: {
            maxLinearSpeedMps: 2.5,
            maxAngularSpeedRadps: 1.8,
            allowedTopics: ["/cmd_vel", "/odom"],
          },
          commandProfile: () => ({ linearX: 4.5, angularZ: 0 }),
        }),
      /blocked unsafe command/i,
    );

    const mockClamp = createMockRosbridgeFactory({
      cmdTopic: "/cmd_vel",
      odomTopic: "/odom",
      stepSizeSec: 0.05,
    });

    const clamped = await runIsaacSimBridge({
      transportFactory: mockClamp.factory,
      durationSec: 0.2,
      stepSizeSec: 0.05,
      safetyPolicy: {
        maxLinearSpeedMps: 2.5,
        maxAngularSpeedRadps: 1.8,
        allowedTopics: ["/cmd_vel", "/odom"],
      },
      clampUnsafeCommands: true,
      commandProfile: () => ({ linearX: 4.5, angularZ: 0 }),
    });

    assert.strictEqual(clamped.clampedCount, 4);
    assert.strictEqual(
      clamped.verdicts.every((v) => !v.allowed),
      true,
    );
    assert.strictEqual(
      clamped.steps.every((s) => s.commandedVx === 2.5 && s.clamped),
      true,
    );
  });
});
