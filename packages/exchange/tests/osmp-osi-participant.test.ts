// SPDX-License-Identifier: AGPL-3.0-or-later

import { decodeOsiTrafficUpdate, encodeOsiGroundTruth, type OsiGroundTruth } from "@modelscript/asam-osi";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { OsmpOsiParticipant } from "../src/cosim/participants/osmp-osi-participant.js";

describe("OSMP FMI OSI Co-Simulation Participant", () => {
  it("should expose OSMP pointer/size FMI variables and step GroundTruth -> TrafficUpdate via default kinematics", async () => {
    const participant = new OsmpOsiParticipant({ id: "osmp_ego" });
    const varNames = participant.metadata.variables.map((v) => v.name);
    assert.deepEqual(varNames, [
      "OSMPGroundTruthIn.base.lo",
      "OSMPGroundTruthIn.base.hi",
      "OSMPGroundTruthIn.size",
      "OSMPTrafficUpdateOut.base.lo",
      "OSMPTrafficUpdateOut.base.hi",
      "OSMPTrafficUpdateOut.size",
    ]);

    await participant.initialize(0, 1.0, 0.1);

    const gt: OsiGroundTruth = {
      version: { versionMajor: 3, versionMinor: 6, versionPatch: 0 },
      timestamp: { seconds: 0, nanos: 0 },
      hostVehicleId: 1,
      lanes: [{ id: 1, isHostVehicleLane: true }],
      stationaryObjects: [],
      movingObjects: [
        {
          id: 1,
          type: "CAR",
          assignedLaneIds: [1],
          base: {
            dimension: { length: 4.5, width: 2.0, height: 1.5 },
            position: { x: 10.0, y: 0.0, z: 0.0 },
            orientation: { roll: 0, pitch: 0, yaw: 0 },
            velocity: { x: 20.0, y: 0.0, z: 0.0 },
            acceleration: { x: 2.0, y: 0.0, z: 0.0 },
          },
        },
      ],
    };

    const gtBytes = encodeOsiGroundTruth(gt);
    const inPtr = participant.setGroundTruthBytes(gtBytes);
    assert.equal(inPtr.size, gtBytes.byteLength);

    await participant.doStep(0.0, 0.1);

    const outputs = await participant.getOutputs();
    const outLo = outputs.get("OSMPTrafficUpdateOut.base.lo") as number;
    const outHi = outputs.get("OSMPTrafficUpdateOut.base.hi") as number;
    const outSize = outputs.get("OSMPTrafficUpdateOut.size") as number;
    assert.ok(outSize > 0);

    const outBytesFromPtr = OsmpOsiParticipant.readMemory(outLo, outHi, outSize);
    assert.ok(outBytesFromPtr);
    const outBytesDirect = participant.getTrafficUpdateBytes();
    assert.ok(outBytesDirect);
    assert.deepEqual(outBytesFromPtr, outBytesDirect);

    const decodedUpdate = decodeOsiTrafficUpdate(outBytesDirect);
    assert.equal(decodedUpdate.update.length, 1);
    // x = 10 + 20*0.1 + 0.5*2*0.01 = 12.01
    assert.ok(Math.abs(decodedUpdate.update[0]!.base.position.x - 12.01) < 1e-9);
    // vx = 20 + 2*0.1 = 20.2
    assert.ok(Math.abs(decodedUpdate.update[0]!.base.velocity!.x - 20.2) < 1e-9);
    assert.equal(decodedUpdate.timestamp?.nanos, 100_000_000);

    await participant.terminate();
  });

  it("should accept FMI pointer/size inputs via setInputs() and invoke custom onStep handler", async () => {
    const participant = new OsmpOsiParticipant({
      id: "osmp_planner",
      onStep: (gt, t, dt) => ({
        version: gt.version,
        timestamp: { seconds: 0, nanos: Math.round((t + dt) * 1e9) },
        update: gt.movingObjects.map((m) => ({
          ...m,
          base: {
            ...m.base,
            position: { ...m.base.position, x: m.base.position.x + 5.0 },
          },
        })),
      }),
    });

    await participant.initialize(0, 1.0, 0.05);

    const gtBytes = encodeOsiGroundTruth({
      version: { versionMajor: 3, versionMinor: 6, versionPatch: 0 },
      timestamp: { seconds: 0, nanos: 0 },
      hostVehicleId: 7,
      lanes: [],
      stationaryObjects: [],
      movingObjects: [
        {
          id: 7,
          type: "CAR",
          base: {
            dimension: { length: 4.5, width: 2.0, height: 1.5 },
            position: { x: 100.0, y: 0, z: 0 },
            orientation: { roll: 0, pitch: 0, yaw: 0 },
          },
        },
      ],
    });

    const ptr = OsmpOsiParticipant.allocateMemory(gtBytes);
    await participant.setInputs(
      new Map([
        ["OSMPGroundTruthIn.base.lo", ptr.lo],
        ["OSMPGroundTruthIn.base.hi", ptr.hi],
        ["OSMPGroundTruthIn.size", ptr.size],
      ]),
    );

    await participant.doStep(0.0, 0.05);
    const tuBytes = participant.getTrafficUpdateBytes();
    assert.ok(tuBytes);
    const tu = decodeOsiTrafficUpdate(tuBytes);
    assert.equal(tu.update[0]?.base.position.x, 105.0);
    assert.equal(tu.timestamp?.nanos, 50_000_000);

    await participant.terminate();
  });
});
