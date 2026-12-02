// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { HlaCosimParticipant, InMemoryHlaRtiAdapter } from "../src/cosim/participants/hla-participant.js";
import {
  MAVLINK_CRC_EXTRA,
  MAVLINK_MSG_ID,
  MAVLINK_STX_V2,
  MavlinkCosimParticipant,
  MavlinkSafetyGuard,
  computeMavlinkCrc16,
  decodeAttitudePayload,
  decodeGlobalPositionIntPayload,
  decodeHeartbeatPayload,
  decodeMavlinkV2Frame,
  decodeSetPositionTargetLocalNedPayload,
  encodeAttitudePayload,
  encodeGlobalPositionIntPayload,
  encodeHeartbeatPayload,
  encodeMavlinkV2Frame,
} from "../src/cosim/participants/mavlink-participant.js";

describe("Distributed & Robotics Co-Simulation Participants (HLA / MAVLink v2)", () => {
  it("should synchronize FOM attributes and TAR/TAG logical time across two HlaCosimParticipants", async () => {
    const rti = new InMemoryHlaRtiAdapter();

    const atcSensorFed = new HlaCosimParticipant({
      id: "atc_sensor_fed",
      federateName: "AtcSensorFederate",
      objectClassName: "HLAobjectRoot.BaseEntity.PhysicalEntity",
      objectInstanceName: "CivilAircraft_1",
      rti,
      mappings: [
        { attributeName: "RangeMeters", fmiVariableName: "range_out", causality: "input", dataType: "Real" },
        { attributeName: "TrackActive", fmiVariableName: "active_out", causality: "input", dataType: "Boolean" },
      ],
    });

    const airspaceTrackerFed = new HlaCosimParticipant({
      id: "airspace_tracker_fed",
      federateName: "AirspaceTrackerFederate",
      objectClassName: "HLAobjectRoot.BaseEntity.PhysicalEntity",
      rti,
      mappings: [
        { attributeName: "RangeMeters", fmiVariableName: "range_in", causality: "output", dataType: "Real" },
        { attributeName: "TrackActive", fmiVariableName: "active_in", causality: "output", dataType: "Boolean" },
      ],
    });

    await atcSensorFed.initialize(0, 1.0, 0.1);
    await airspaceTrackerFed.initialize(0, 1.0, 0.1);

    await atcSensorFed.setInputs(
      new Map([
        ["range_out", 4250.75],
        ["active_out", true],
      ]),
    );

    await atcSensorFed.doStep(0, 0.1);
    await airspaceTrackerFed.doStep(0, 0.1);

    assert.ok(Math.abs(rti.getFederateGrantedTime("AtcSensorFederate") - 0.1) < 1e-12);
    assert.ok(Math.abs(rti.getFederateGrantedTime("AirspaceTrackerFederate") - 0.1) < 1e-12);

    const trackerOut = await airspaceTrackerFed.getOutputs();
    assert.equal(trackerOut.get("range_in"), 4250.75);
    assert.equal(trackerOut.get("active_in"), true);

    await atcSensorFed.terminate();
    await airspaceTrackerFed.terminate();
  });

  it("should validate MAVLink v2 CRC-16/MCRF4XX frames, MavlinkSafetyGuard bounds, and MavlinkCosimParticipant", async () => {
    const hbBytes = encodeMavlinkV2Frame({
      seq: 1,
      sysId: 1,
      compId: 1,
      msgId: MAVLINK_MSG_ID.HEARTBEAT,
      payload: encodeHeartbeatPayload({
        customMode: 65536,
        type: 2, // MAV_TYPE_QUADROTOR
        autopilot: 12, // MAV_AUTOPILOT_PX4
        baseMode: 0x81,
        systemStatus: 4,
        mavlinkVersion: 3,
      }),
    });
    assert.equal(hbBytes[0], MAVLINK_STX_V2);
    const decodedHbFrame = decodeMavlinkV2Frame(hbBytes);
    assert.equal(decodedHbFrame.crcExtra, MAVLINK_CRC_EXTRA[MAVLINK_MSG_ID.HEARTBEAT]);
    const hb = decodeHeartbeatPayload(decodedHbFrame.payload);
    assert.equal(hb.autopilot, 12);
    assert.equal(hb.baseMode, 0x81);

    // Corrupt a byte and assert CRC rejection
    const corrupted = hbBytes.slice();
    corrupted[10] = (corrupted[10]! ^ 0xff) & 0xff;
    assert.throws(() => decodeMavlinkV2Frame(corrupted), /CRC mismatch/);

    // Verify computeMavlinkCrc16 directly
    const crc = computeMavlinkCrc16(hbBytes.subarray(1, 10 + 9), 50);
    assert.equal(crc, decodedHbFrame.checksum);

    // Safety guard checks
    const guard = new MavlinkSafetyGuard({
      minAltM: 5,
      maxAltM: 120,
      maxRadiusM: 500,
      maxGroundSpeedMs: 15,
      maxAttitudeRad: 0.6,
    });

    const okVerdict = guard.verifyState({ x: 100, y: 100, altM: 50, vx: 8, vy: 6, roll: 0.1, pitch: -0.2 });
    assert.equal(okVerdict.allowed, true);

    const badVerdict = guard.verifyState({ x: 600, y: 0, altM: 150, vx: 20, vy: 0, roll: 0.9, pitch: 0 });
    assert.equal(badVerdict.allowed, false);
    assert.equal(badVerdict.violations.length, 4);

    // End-to-end participant telemetry + safe setpoint + blocked unsafe setpoint
    const txFrames: Uint8Array[] = [];
    const mav = new MavlinkCosimParticipant({
      id: "px4_gcs",
      safetyPolicy: { minAltM: 2, maxAltM: 100, maxRadiusM: 300, maxGroundSpeedMs: 12, maxAttitudeRad: 0.5 },
      onSendFrame: (f) => {
        txFrames.push(f);
      },
    });
    await mav.initialize(0, 10, 0.05);

    const posFrame = encodeMavlinkV2Frame({
      seq: 2,
      sysId: 1,
      compId: 1,
      msgId: MAVLINK_MSG_ID.GLOBAL_POSITION_INT,
      payload: encodeGlobalPositionIntPayload({
        timeBootMs: 1234,
        lat: 374219999,
        lon: -1220840575,
        alt: 45500,
        relativeAlt: 25000,
        vx: 350,
        vy: -120,
        vz: 0,
        hdg: 9000,
      }),
    });
    const attFrame = encodeMavlinkV2Frame({
      seq: 3,
      sysId: 1,
      compId: 1,
      msgId: MAVLINK_MSG_ID.ATTITUDE,
      payload: encodeAttitudePayload({
        timeBootMs: 1240,
        roll: 0.05,
        pitch: -0.04,
        yaw: 1.2,
        rollspeed: 0,
        pitchspeed: 0,
        yawspeed: 0,
      }),
    });

    mav.receiveFrame(hbBytes);
    mav.receiveFrame(posFrame);
    mav.receiveFrame(attFrame);
    const out = await mav.getOutputs();
    assert.ok(Math.abs((out.get("lat") as number) - 37.4219999) < 1e-6);
    assert.equal(out.get("rel_alt_m"), 25);
    assert.ok(Math.abs((out.get("roll") as number) - 0.05) < 1e-5);
    assert.equal(out.get("heartbeat_mode"), 0x81);

    // Safe NED setpoint (z = -30 => alt = +30m)
    await mav.setInputs(
      new Map([
        ["target_x", 50],
        ["target_y", 40],
        ["target_z", -30],
        ["target_vx", 5],
        ["target_vy", 2],
        ["target_vz", 0],
        ["target_yaw", 0.5],
      ]),
    );
    await mav.doStep(0, 0.05);
    assert.equal(txFrames.length, 1);
    const spDecoded = decodeSetPositionTargetLocalNedPayload(decodeMavlinkV2Frame(txFrames[0]!).payload);
    assert.equal(spDecoded.x, 50);
    assert.equal(spDecoded.z, -30);

    // Unsafe setpoint exceeding maxAltM=100 (z = -200 => alt = 200m)
    await mav.setInputs(new Map([["target_z", -200]]));
    await assert.rejects(() => mav.doStep(0.05, 0.05), /blocked unsafe setpoint/);

    // Verify ATTITUDE payload roundtrip helper
    const attDecoded = decodeAttitudePayload(decodeMavlinkV2Frame(attFrame).payload);
    assert.ok(Math.abs(attDecoded.yaw - 1.2) < 1e-5);
    const posDecoded = decodeGlobalPositionIntPayload(decodeMavlinkV2Frame(posFrame).payload);
    assert.equal(posDecoded.vx, 350);

    await mav.terminate();
  });
});
