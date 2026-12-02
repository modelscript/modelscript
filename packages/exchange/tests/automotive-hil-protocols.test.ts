// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  InMemoryXcpEcuTransport,
  XCP_CMD,
  XCP_PID,
  XcpHilParticipant,
  decodeXcpResponse,
  encodeXcpCommand,
  parseA2l,
  physToRaw,
  rawToPhys,
} from "../src/hil/a2l-xcp.js";
import {
  AutomotiveBusHilParticipant,
  CANFD_BRS,
  SOCKETCAN_FD_FRAME_SIZE,
  SOCKETCAN_FRAME_SIZE,
  SOMEIP_HEADER_SIZE,
  SOMEIP_MSG_TYPE,
  decodeSocketCanFdFrame,
  decodeSocketCanFrame,
  decodeSomeIpMessage,
  encodeSocketCanFdFrame,
  encodeSocketCanFrame,
  encodeSomeIpMessage,
} from "../src/hil/someip-socketcan.js";

const SAMPLE_A2L = `
// Sample ASAM MCD-2 MC A2L file for Traction Inverter HIL
/begin PROJECT EV_Inverter "Traction Inverter Control Unit"
  /begin MODULE InverterMCU "Main Control Unit"
    /begin COMPU_METHOD CM_RPM "Engine/Motor RPM"
      RAT_FUNC "%6.1" "rpm"
      COEFFS 0 2 0 0 0 1
    /end COMPU_METHOD

    /begin COMPU_METHOD CM_TORQUE "Torque Nm"
      LINEAR "%6.2" "Nm"
      COEFFS_LINEAR 0.25 -500
    /end COMPU_METHOD

    /begin MEASUREMENT MotorSpeed
      "Measured rotor speed"
      UWORD
      CM_RPM
      1
      0
      0
      16000
      ECU_ADDRESS 0x20001000
    /end MEASUREMENT

    /begin CHARACTERISTIC TorqueCmd
      "Requested torque setpoint"
      VALUE
      0x20002000
      Scalar_UWORD
      0
      CM_TORQUE
      -500
      500
    /end CHARACTERISTIC
  /end MODULE
/end PROJECT
`;

describe("Real-Time Automotive HIL Protocols (A2L/XCP & SOME/IP/SocketCAN)", () => {
  it("should parse A2L documents, convert physical<->raw units, and run XCP upload/download via XcpHilParticipant", async () => {
    const doc = parseA2l(SAMPLE_A2L);
    assert.equal(doc.projectName, "EV_Inverter");
    assert.equal(doc.modules.length, 1);
    assert.equal(doc.measurements.length, 1);
    assert.equal(doc.characteristics.length, 1);
    assert.equal(doc.compuMethods.length, 2);

    const cmRpm = doc.compuMethods.find((c) => c.name === "CM_RPM")!;
    const cmTorque = doc.compuMethods.find((c) => c.name === "CM_TORQUE")!;
    // RAT_FUNC (0*X^2 + 2*X + 0)/(0*X^2 + 0*X + 1) => INT = 2 * PHYS
    assert.equal(physToRaw(cmRpm, 1500), 3000);
    assert.equal(rawToPhys(cmRpm, 3000), 1500);
    // LINEAR: PHYS = 0.25 * INT - 500
    assert.equal(physToRaw(cmTorque, 125), 2500);
    assert.equal(rawToPhys(cmTorque, 2500), 125);

    // XCP codec roundtrip
    const setMtaCto = encodeXcpCommand({ cmd: XCP_CMD.SET_MTA, address: 0x20001000 });
    assert.equal(setMtaCto.byteLength, 8);
    assert.equal(setMtaCto[0], XCP_CMD.SET_MTA);
    const errResp = decodeXcpResponse(new Uint8Array([XCP_PID.ERR, 0x22]));
    assert.equal(errResp.ok, false);
    assert.equal(errResp.errorCode, 0x22);

    const ecu = new InMemoryXcpEcuTransport();
    // Seed MotorSpeed (0x20001000) with raw 4000 => 2000 rpm (UWORD LE)
    const speedRaw = new Uint8Array(2);
    new DataView(speedRaw.buffer).setUint16(0, 4000, true);
    ecu.writeMemory(0x20001000, speedRaw);

    const xcp = new XcpHilParticipant({
      id: "xcp_ecu",
      a2l: doc,
      transport: ecu,
    });

    await xcp.initialize(0, 1, 0.01);
    assert.equal(ecu.isConnected(), true);

    await xcp.setInputs(new Map([["TorqueCmd", 125]]));
    await xcp.doStep(0, 0.01);

    const outputs = await xcp.getOutputs();
    assert.equal(outputs.get("MotorSpeed"), 2000);

    // Verify ECU calibration memory at 0x20002000 received raw 2500
    const writtenTorqueBytes = ecu.readMemory(0x20002000, 2);
    const writtenTorqueRaw = new DataView(writtenTorqueBytes.buffer).getUint16(0, true);
    assert.equal(writtenTorqueRaw, 2500);

    // Also test direct UPLOAD command via transport
    const uploadResp = decodeXcpResponse(
      await ecu.sendCommand(encodeXcpCommand({ cmd: XCP_CMD.SHORT_UPLOAD, size: 2, address: 0x20002000 })),
    );
    assert.equal(uploadResp.ok, true);
    assert.equal(new DataView(uploadResp.payload.buffer, uploadResp.payload.byteOffset).getUint16(0, true), 2500);

    await xcp.terminate();
    assert.equal(ecu.isConnected(), false);
  });

  it("should encode/decode SOME/IP, SocketCAN can_frame (16B) and canfd_frame (72B), and step AutomotiveBusHilParticipant", async () => {
    // 1. SOME/IP 16-byte header + payload
    const someIpPayload = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
    const someIpWire = encodeSomeIpMessage({
      serviceId: 0x1234,
      methodId: 0x0042,
      clientId: 0x0007,
      sessionId: 0x0009,
      messageType: SOMEIP_MSG_TYPE.REQUEST,
      payload: someIpPayload,
    });
    assert.equal(someIpWire.byteLength, SOMEIP_HEADER_SIZE + 4);
    const someIpDecoded = decodeSomeIpMessage(someIpWire);
    assert.equal(someIpDecoded.serviceId, 0x1234);
    assert.equal(someIpDecoded.methodId, 0x0042);
    assert.equal(someIpDecoded.clientId, 0x0007);
    assert.equal(someIpDecoded.sessionId, 0x0009);
    assert.equal(someIpDecoded.messageType, SOMEIP_MSG_TYPE.REQUEST);
    assert.deepEqual(someIpDecoded.payload, someIpPayload);

    // 2. Classic SocketCAN 16-byte frame
    const canWire = encodeSocketCanFrame({
      id: 0x123,
      data: new Uint8Array([1, 2, 3, 4, 5]),
    });
    assert.equal(canWire.byteLength, SOCKETCAN_FRAME_SIZE);
    const canDecoded = decodeSocketCanFrame(canWire);
    assert.equal(canDecoded.id, 0x123);
    assert.equal(canDecoded.isExtended, false);
    assert.equal(canDecoded.dlc, 5);
    assert.deepEqual(canDecoded.data, new Uint8Array([1, 2, 3, 4, 5]));

    // 3. SocketCAN FD 72-byte extended frame
    const fdData = new Uint8Array(24);
    fdData.fill(0xaa);
    const canFdWire = encodeSocketCanFdFrame({
      id: 0x18ff_1234,
      isExtended: true,
      flags: CANFD_BRS,
      data: fdData,
    });
    assert.equal(canFdWire.byteLength, SOCKETCAN_FD_FRAME_SIZE);
    const canFdDecoded = decodeSocketCanFdFrame(canFdWire);
    assert.equal(canFdDecoded.id, 0x18ff_1234);
    assert.equal(canFdDecoded.isExtended, true);
    assert.equal(canFdDecoded.flags, CANFD_BRS);
    assert.equal(canFdDecoded.len, 24);
    assert.deepEqual(canFdDecoded.data, fdData);

    // 4. AutomotiveBusHilParticipant roundtrip
    const sentCan: Array<{ frame: Uint8Array; isFd: boolean }> = [];
    const sentSomeIp: Uint8Array[] = [];

    const busHil = new AutomotiveBusHilParticipant({
      id: "adas_gateway",
      bindings: [
        { kind: "canfd", variableName: "steer_cmd", causality: "input", canId: 0x201, scale: 0.1, offset: 0 },
        { kind: "can", variableName: "wheel_speed", causality: "output", canId: 0x301, scale: 1, offset: 0 },
        { kind: "someip", variableName: "aeb_request", causality: "input", serviceId: 0x5500, methodId: 0x0001 },
        { kind: "someip", variableName: "radar_ttc", causality: "output", serviceId: 0x5500, methodId: 0x8002 },
      ],
      onSendCanFrame: (frame, isFd) => {
        sentCan.push({ frame, isFd });
      },
      onSendSomeIp: (packet) => {
        sentSomeIp.push(packet);
      },
    });

    await busHil.initialize(0, 1, 0.01);

    // Feed incoming wheel_speed CAN frame and radar_ttc SOME/IP notification
    const wheelBuf = new Uint8Array(8);
    new DataView(wheelBuf.buffer).setFloat32(0, 88.5, true);
    busHil.receiveCanFrame(encodeSocketCanFrame({ id: 0x301, data: wheelBuf }));

    const ttcBuf = new Uint8Array(8);
    new DataView(ttcBuf.buffer).setFloat64(0, 2.35, false);
    busHil.receiveSomeIp(
      encodeSomeIpMessage({
        serviceId: 0x5500,
        methodId: 0x8002,
        clientId: 1,
        sessionId: 1,
        messageType: SOMEIP_MSG_TYPE.NOTIFICATION,
        payload: ttcBuf,
      }),
    );

    await busHil.setInputs(
      new Map([
        ["steer_cmd", 12.5],
        ["aeb_request", 0.85],
      ]),
    );
    await busHil.doStep(0, 0.01);

    assert.equal(sentCan.length, 1);
    assert.equal(sentCan[0]!.isFd, true);
    const decodedSteer = decodeSocketCanFdFrame(sentCan[0]!.frame);
    assert.equal(decodedSteer.id, 0x201);
    assert.equal(new DataView(decodedSteer.data.buffer, decodedSteer.data.byteOffset).getFloat32(0, true), 125);

    assert.equal(sentSomeIp.length, 1);
    const decodedAeb = decodeSomeIpMessage(sentSomeIp[0]!);
    assert.equal(decodedAeb.serviceId, 0x5500);
    assert.equal(new DataView(decodedAeb.payload.buffer, decodedAeb.payload.byteOffset).getFloat64(0, false), 0.85);

    const out = await busHil.getOutputs();
    assert.equal(out.get("wheel_speed"), 88.5);
    assert.equal(out.get("radar_ttc"), 2.35);

    await busHil.terminate();
  });
});
