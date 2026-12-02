// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * MAVLink v2 / PX4 Co-Simulation Participant.
 *
 * Implements binary MAVLink v2 frame encoding/decoding with CRC-16/MCRF4XX (X.25)
 * and per-message CRC_EXTRA seed validation, a geofence/kinematic safety guard
 * (`MavlinkSafetyGuard`), and a `CoSimParticipant` adapter for autopilot HIL/SIL.
 */

import type { CosimValue } from "../coupling.js";
import type { ParticipantMetadata, ParticipantVariable } from "../mqtt/protocol.js";
import type { CoSimParticipant } from "../participant.js";

export const MAVLINK_STX_V2 = 0xfd;
export const MAVLINK_V2_HEADER_LEN = 10;

export const MAVLINK_MSG_ID = {
  HEARTBEAT: 0,
  ATTITUDE: 30,
  GLOBAL_POSITION_INT: 33,
  COMMAND_LONG: 76,
  SET_POSITION_TARGET_LOCAL_NED: 84,
} as const;

export const MAVLINK_CRC_EXTRA: Record<number, number> = {
  [MAVLINK_MSG_ID.HEARTBEAT]: 50,
  [MAVLINK_MSG_ID.ATTITUDE]: 39,
  [MAVLINK_MSG_ID.GLOBAL_POSITION_INT]: 104,
  [MAVLINK_MSG_ID.COMMAND_LONG]: 152,
  [MAVLINK_MSG_ID.SET_POSITION_TARGET_LOCAL_NED]: 143,
};

const MAVLINK_PAYLOAD_FULL_LEN: Record<number, number> = {
  [MAVLINK_MSG_ID.HEARTBEAT]: 9,
  [MAVLINK_MSG_ID.ATTITUDE]: 28,
  [MAVLINK_MSG_ID.GLOBAL_POSITION_INT]: 28,
  [MAVLINK_MSG_ID.COMMAND_LONG]: 33,
  [MAVLINK_MSG_ID.SET_POSITION_TARGET_LOCAL_NED]: 53,
};

export interface MavlinkV2Frame {
  readonly incompatFlags?: number | undefined;
  readonly compatFlags?: number | undefined;
  readonly seq: number;
  readonly sysId: number;
  readonly compId: number;
  readonly msgId: number;
  readonly payload: Uint8Array;
  readonly crcExtra?: number | undefined;
  readonly checksum?: number | undefined;
  readonly truncateZeroTrailing?: boolean | undefined;
}

export interface MavlinkHeartbeat {
  readonly customMode: number;
  readonly type: number;
  readonly autopilot: number;
  readonly baseMode: number;
  readonly systemStatus: number;
  readonly mavlinkVersion: number;
}

export interface MavlinkAttitude {
  readonly timeBootMs: number;
  readonly roll: number;
  readonly pitch: number;
  readonly yaw: number;
  readonly rollspeed: number;
  readonly pitchspeed: number;
  readonly yawspeed: number;
}

export interface MavlinkGlobalPositionInt {
  readonly timeBootMs: number;
  readonly lat: number;
  readonly lon: number;
  readonly alt: number;
  readonly relativeAlt: number;
  readonly vx: number;
  readonly vy: number;
  readonly vz: number;
  readonly hdg: number;
}

export interface MavlinkCommandLong {
  readonly param1: number;
  readonly param2: number;
  readonly param3: number;
  readonly param4: number;
  readonly param5: number;
  readonly param6: number;
  readonly param7: number;
  readonly command: number;
  readonly targetSystem: number;
  readonly targetComponent: number;
  readonly confirmation: number;
}

export interface MavlinkSetPositionTargetLocalNed {
  readonly timeBootMs: number;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly vx: number;
  readonly vy: number;
  readonly vz: number;
  readonly afx: number;
  readonly afy: number;
  readonly afz: number;
  readonly yaw: number;
  readonly yawRate: number;
  readonly typeMask: number;
  readonly targetSystem: number;
  readonly targetComponent: number;
  readonly coordinateFrame: number;
}

/**
 * Compute MAVLink CRC-16/MCRF4XX (X.25) over `data`, optionally seeding/appending `crcExtra`.
 */
export function computeMavlinkCrc16(data: Uint8Array, crcExtra?: number): number {
  let crc = 0xffff;
  const accumulate = (byte: number): void => {
    let tmp = (byte ^ (crc & 0xff)) & 0xff;
    tmp = (tmp ^ ((tmp << 4) & 0xff)) & 0xff;
    crc = ((crc >> 8) ^ (tmp << 8) ^ (tmp << 3) ^ (tmp >> 4)) & 0xffff;
  };
  for (let i = 0; i < data.byteLength; i++) {
    accumulate(data[i]!);
  }
  if (crcExtra !== undefined) {
    accumulate(crcExtra & 0xff);
  }
  return crc;
}

function getCrcExtra(msgId: number, explicit?: number): number {
  if (explicit !== undefined) return explicit & 0xff;
  const extra = MAVLINK_CRC_EXTRA[msgId];
  if (extra === undefined) {
    throw new Error(`Unknown MAVLink msgId ${msgId}: provide explicit crcExtra`);
  }
  return extra;
}

/**
 * Encode a MAVLink v2 frame (`0xFD` STX + 10-byte header + payload + 2-byte LE CRC-16).
 */
export function encodeMavlinkV2Frame(frame: MavlinkV2Frame): Uint8Array {
  let payload = frame.payload;
  if (frame.truncateZeroTrailing) {
    let len = payload.byteLength;
    while (len > 1 && payload[len - 1] === 0) {
      len--;
    }
    payload = payload.subarray(0, len);
  }
  if (payload.byteLength > 255) {
    throw new Error(`MAVLink v2 payload exceeds 255 bytes: ${payload.byteLength}`);
  }

  const totalLen = MAVLINK_V2_HEADER_LEN + payload.byteLength + 2;
  const out = new Uint8Array(totalLen);
  out[0] = MAVLINK_STX_V2;
  out[1] = payload.byteLength;
  out[2] = (frame.incompatFlags ?? 0) & 0xff;
  out[3] = (frame.compatFlags ?? 0) & 0xff;
  out[4] = frame.seq & 0xff;
  out[5] = frame.sysId & 0xff;
  out[6] = frame.compId & 0xff;
  out[7] = frame.msgId & 0xff;
  out[8] = (frame.msgId >> 8) & 0xff;
  out[9] = (frame.msgId >> 16) & 0xff;
  out.set(payload, MAVLINK_V2_HEADER_LEN);

  const crcExtra = getCrcExtra(frame.msgId, frame.crcExtra);
  const crc = computeMavlinkCrc16(out.subarray(1, MAVLINK_V2_HEADER_LEN + payload.byteLength), crcExtra);
  out[MAVLINK_V2_HEADER_LEN + payload.byteLength] = crc & 0xff;
  out[MAVLINK_V2_HEADER_LEN + payload.byteLength + 1] = (crc >> 8) & 0xff;
  return out;
}

/**
 * Decode and CRC-verify a MAVLink v2 frame.
 */
export function decodeMavlinkV2Frame(buffer: Uint8Array, explicitCrcExtra?: number): MavlinkV2Frame {
  if (buffer.byteLength < MAVLINK_V2_HEADER_LEN + 2) {
    throw new Error(`MAVLink v2 frame too short: ${buffer.byteLength} bytes`);
  }
  if (buffer[0] !== MAVLINK_STX_V2) {
    throw new Error(`Invalid MAVLink v2 STX: expected 0xFD, got 0x${(buffer[0] ?? 0).toString(16)}`);
  }

  const payloadLen = buffer[1]!;
  const incompatFlags = buffer[2]!;
  const compatFlags = buffer[3]!;
  const seq = buffer[4]!;
  const sysId = buffer[5]!;
  const compId = buffer[6]!;
  const msgId = buffer[7]! | (buffer[8]! << 8) | (buffer[9]! << 16);

  const expectedFrameLen = MAVLINK_V2_HEADER_LEN + payloadLen + 2;
  if (buffer.byteLength < expectedFrameLen) {
    throw new Error(`Truncated MAVLink v2 frame: expected ${expectedFrameLen} bytes, got ${buffer.byteLength}`);
  }

  const crcExtra = getCrcExtra(msgId, explicitCrcExtra);
  const expectedCrc = computeMavlinkCrc16(buffer.subarray(1, MAVLINK_V2_HEADER_LEN + payloadLen), crcExtra);
  const actualCrc =
    buffer[MAVLINK_V2_HEADER_LEN + payloadLen]! | (buffer[MAVLINK_V2_HEADER_LEN + payloadLen + 1]! << 8);

  if (actualCrc !== expectedCrc) {
    throw new Error(
      `MAVLink v2 CRC mismatch for msgId=${msgId}: expected 0x${expectedCrc.toString(16)}, got 0x${actualCrc.toString(16)}`,
    );
  }

  // Zero-pad truncated MAVLink v2 payloads back to full message size if known.
  const fullLen = MAVLINK_PAYLOAD_FULL_LEN[msgId];
  let payload: Uint8Array;
  if (fullLen !== undefined && payloadLen < fullLen) {
    payload = new Uint8Array(fullLen);
    payload.set(buffer.subarray(MAVLINK_V2_HEADER_LEN, MAVLINK_V2_HEADER_LEN + payloadLen));
  } else {
    payload = buffer.slice(MAVLINK_V2_HEADER_LEN, MAVLINK_V2_HEADER_LEN + payloadLen);
  }

  return {
    incompatFlags,
    compatFlags,
    seq,
    sysId,
    compId,
    msgId,
    payload,
    crcExtra,
    checksum: actualCrc,
  };
}

export function encodeHeartbeatPayload(msg: MavlinkHeartbeat): Uint8Array {
  const buf = new Uint8Array(9);
  const v = new DataView(buf.buffer);
  v.setUint32(0, msg.customMode >>> 0, true);
  v.setUint8(4, msg.type & 0xff);
  v.setUint8(5, msg.autopilot & 0xff);
  v.setUint8(6, msg.baseMode & 0xff);
  v.setUint8(7, msg.systemStatus & 0xff);
  v.setUint8(8, msg.mavlinkVersion & 0xff);
  return buf;
}

export function decodeHeartbeatPayload(payload: Uint8Array): MavlinkHeartbeat {
  const padded = new Uint8Array(9);
  padded.set(payload.subarray(0, 9));
  const v = new DataView(padded.buffer);
  return {
    customMode: v.getUint32(0, true),
    type: v.getUint8(4),
    autopilot: v.getUint8(5),
    baseMode: v.getUint8(6),
    systemStatus: v.getUint8(7),
    mavlinkVersion: v.getUint8(8),
  };
}

export function encodeAttitudePayload(msg: MavlinkAttitude): Uint8Array {
  const buf = new Uint8Array(28);
  const v = new DataView(buf.buffer);
  v.setUint32(0, msg.timeBootMs >>> 0, true);
  v.setFloat32(4, msg.roll, true);
  v.setFloat32(8, msg.pitch, true);
  v.setFloat32(12, msg.yaw, true);
  v.setFloat32(16, msg.rollspeed, true);
  v.setFloat32(20, msg.pitchspeed, true);
  v.setFloat32(24, msg.yawspeed, true);
  return buf;
}

export function decodeAttitudePayload(payload: Uint8Array): MavlinkAttitude {
  const padded = new Uint8Array(28);
  padded.set(payload.subarray(0, 28));
  const v = new DataView(padded.buffer);
  return {
    timeBootMs: v.getUint32(0, true),
    roll: v.getFloat32(4, true),
    pitch: v.getFloat32(8, true),
    yaw: v.getFloat32(12, true),
    rollspeed: v.getFloat32(16, true),
    pitchspeed: v.getFloat32(20, true),
    yawspeed: v.getFloat32(24, true),
  };
}

export function encodeGlobalPositionIntPayload(msg: MavlinkGlobalPositionInt): Uint8Array {
  const buf = new Uint8Array(28);
  const v = new DataView(buf.buffer);
  v.setUint32(0, msg.timeBootMs >>> 0, true);
  v.setInt32(4, Math.trunc(msg.lat), true);
  v.setInt32(8, Math.trunc(msg.lon), true);
  v.setInt32(12, Math.trunc(msg.alt), true);
  v.setInt32(16, Math.trunc(msg.relativeAlt), true);
  v.setInt16(20, Math.trunc(msg.vx), true);
  v.setInt16(22, Math.trunc(msg.vy), true);
  v.setInt16(24, Math.trunc(msg.vz), true);
  v.setUint16(26, Math.trunc(msg.hdg) & 0xffff, true);
  return buf;
}

export function decodeGlobalPositionIntPayload(payload: Uint8Array): MavlinkGlobalPositionInt {
  const padded = new Uint8Array(28);
  padded.set(payload.subarray(0, 28));
  const v = new DataView(padded.buffer);
  return {
    timeBootMs: v.getUint32(0, true),
    lat: v.getInt32(4, true),
    lon: v.getInt32(8, true),
    alt: v.getInt32(12, true),
    relativeAlt: v.getInt32(16, true),
    vx: v.getInt16(20, true),
    vy: v.getInt16(22, true),
    vz: v.getInt16(24, true),
    hdg: v.getUint16(26, true),
  };
}

export function encodeCommandLongPayload(msg: MavlinkCommandLong): Uint8Array {
  const buf = new Uint8Array(33);
  const v = new DataView(buf.buffer);
  v.setFloat32(0, msg.param1, true);
  v.setFloat32(4, msg.param2, true);
  v.setFloat32(8, msg.param3, true);
  v.setFloat32(12, msg.param4, true);
  v.setFloat32(16, msg.param5, true);
  v.setFloat32(20, msg.param6, true);
  v.setFloat32(24, msg.param7, true);
  v.setUint16(28, msg.command & 0xffff, true);
  v.setUint8(30, msg.targetSystem & 0xff);
  v.setUint8(31, msg.targetComponent & 0xff);
  v.setUint8(32, msg.confirmation & 0xff);
  return buf;
}

export function decodeCommandLongPayload(payload: Uint8Array): MavlinkCommandLong {
  const padded = new Uint8Array(33);
  padded.set(payload.subarray(0, 33));
  const v = new DataView(padded.buffer);
  return {
    param1: v.getFloat32(0, true),
    param2: v.getFloat32(4, true),
    param3: v.getFloat32(8, true),
    param4: v.getFloat32(12, true),
    param5: v.getFloat32(16, true),
    param6: v.getFloat32(20, true),
    param7: v.getFloat32(24, true),
    command: v.getUint16(28, true),
    targetSystem: v.getUint8(30),
    targetComponent: v.getUint8(31),
    confirmation: v.getUint8(32),
  };
}

export function encodeSetPositionTargetLocalNedPayload(msg: MavlinkSetPositionTargetLocalNed): Uint8Array {
  const buf = new Uint8Array(53);
  const v = new DataView(buf.buffer);
  v.setUint32(0, msg.timeBootMs >>> 0, true);
  v.setFloat32(4, msg.x, true);
  v.setFloat32(8, msg.y, true);
  v.setFloat32(12, msg.z, true);
  v.setFloat32(16, msg.vx, true);
  v.setFloat32(20, msg.vy, true);
  v.setFloat32(24, msg.vz, true);
  v.setFloat32(28, msg.afx, true);
  v.setFloat32(32, msg.afy, true);
  v.setFloat32(36, msg.afz, true);
  v.setFloat32(40, msg.yaw, true);
  v.setFloat32(44, msg.yawRate, true);
  v.setUint16(48, msg.typeMask & 0xffff, true);
  v.setUint8(50, msg.targetSystem & 0xff);
  v.setUint8(51, msg.targetComponent & 0xff);
  v.setUint8(52, msg.coordinateFrame & 0xff);
  return buf;
}

export function decodeSetPositionTargetLocalNedPayload(payload: Uint8Array): MavlinkSetPositionTargetLocalNed {
  const padded = new Uint8Array(53);
  padded.set(payload.subarray(0, 53));
  const v = new DataView(padded.buffer);
  return {
    timeBootMs: v.getUint32(0, true),
    x: v.getFloat32(4, true),
    y: v.getFloat32(8, true),
    z: v.getFloat32(12, true),
    vx: v.getFloat32(16, true),
    vy: v.getFloat32(20, true),
    vz: v.getFloat32(24, true),
    afx: v.getFloat32(28, true),
    afy: v.getFloat32(32, true),
    afz: v.getFloat32(36, true),
    yaw: v.getFloat32(40, true),
    yawRate: v.getFloat32(44, true),
    typeMask: v.getUint16(48, true),
    targetSystem: v.getUint8(50),
    targetComponent: v.getUint8(51),
    coordinateFrame: v.getUint8(52),
  };
}

export interface MavlinkSafetyPolicy {
  readonly minAltM?: number | undefined;
  readonly maxAltM?: number | undefined;
  readonly maxRadiusM?: number | undefined;
  readonly maxGroundSpeedMs?: number | undefined;
  readonly maxAttitudeRad?: number | undefined;
}

export interface MavlinkSafetyViolation {
  readonly code: "ALTITUDE_MIN" | "ALTITUDE_MAX" | "GEOFENCE_RADIUS" | "GROUND_SPEED" | "ATTITUDE" | "NON_FINITE";
  readonly field: string;
  readonly value: number;
  readonly limit: number;
  readonly message: string;
}

export interface MavlinkSafetyVerdict {
  readonly allowed: boolean;
  readonly violations: MavlinkSafetyViolation[];
}

export interface MavlinkCommandCheckInput {
  readonly x?: number | undefined;
  readonly y?: number | undefined;
  readonly altM?: number | undefined;
  readonly vx?: number | undefined;
  readonly vy?: number | undefined;
  readonly roll?: number | undefined;
  readonly pitch?: number | undefined;
}

/**
 * Enforces UAV geofence, ground speed, and attitude bounds before dispatching MAVLink commands.
 */
export class MavlinkSafetyGuard {
  private readonly policy: MavlinkSafetyPolicy;

  constructor(policy: MavlinkSafetyPolicy = {}) {
    this.policy = policy;
  }

  public getPolicy(): MavlinkSafetyPolicy {
    return this.policy;
  }

  public verifyState(input: MavlinkCommandCheckInput): MavlinkSafetyVerdict {
    const violations: MavlinkSafetyViolation[] = [];

    const checkFinite = (field: string, val: number | undefined): boolean => {
      if (val !== undefined && !Number.isFinite(val)) {
        violations.push({
          code: "NON_FINITE",
          field,
          value: val,
          limit: 0,
          message: `Field '${field}' must be finite, got ${val}.`,
        });
        return false;
      }
      return true;
    };

    const okX = checkFinite("x", input.x);
    const okY = checkFinite("y", input.y);
    const okAlt = checkFinite("altM", input.altM);
    const okVx = checkFinite("vx", input.vx);
    const okVy = checkFinite("vy", input.vy);
    const okRoll = checkFinite("roll", input.roll);
    const okPitch = checkFinite("pitch", input.pitch);

    if (okAlt && input.altM !== undefined) {
      if (this.policy.minAltM !== undefined && input.altM < this.policy.minAltM) {
        violations.push({
          code: "ALTITUDE_MIN",
          field: "altM",
          value: input.altM,
          limit: this.policy.minAltM,
          message: `Altitude ${input.altM} m is below minAltM (${this.policy.minAltM} m).`,
        });
      }
      if (this.policy.maxAltM !== undefined && input.altM > this.policy.maxAltM) {
        violations.push({
          code: "ALTITUDE_MAX",
          field: "altM",
          value: input.altM,
          limit: this.policy.maxAltM,
          message: `Altitude ${input.altM} m exceeds maxAltM (${this.policy.maxAltM} m).`,
        });
      }
    }

    if (okX && okY && this.policy.maxRadiusM !== undefined && (input.x !== undefined || input.y !== undefined)) {
      const radius = Math.hypot(input.x ?? 0, input.y ?? 0);
      if (radius > this.policy.maxRadiusM) {
        violations.push({
          code: "GEOFENCE_RADIUS",
          field: "radius",
          value: radius,
          limit: this.policy.maxRadiusM,
          message: `Horizontal distance ${radius.toFixed(2)} m exceeds maxRadiusM (${this.policy.maxRadiusM} m).`,
        });
      }
    }

    if (
      okVx &&
      okVy &&
      this.policy.maxGroundSpeedMs !== undefined &&
      (input.vx !== undefined || input.vy !== undefined)
    ) {
      const speed = Math.hypot(input.vx ?? 0, input.vy ?? 0);
      if (speed > this.policy.maxGroundSpeedMs) {
        violations.push({
          code: "GROUND_SPEED",
          field: "groundSpeed",
          value: speed,
          limit: this.policy.maxGroundSpeedMs,
          message: `Ground speed ${speed.toFixed(2)} m/s exceeds maxGroundSpeedMs (${this.policy.maxGroundSpeedMs} m/s).`,
        });
      }
    }

    if (this.policy.maxAttitudeRad !== undefined) {
      if (okRoll && input.roll !== undefined && Math.abs(input.roll) > this.policy.maxAttitudeRad) {
        violations.push({
          code: "ATTITUDE",
          field: "roll",
          value: input.roll,
          limit: this.policy.maxAttitudeRad,
          message: `Roll angle ${input.roll} rad exceeds maxAttitudeRad (${this.policy.maxAttitudeRad} rad).`,
        });
      }
      if (okPitch && input.pitch !== undefined && Math.abs(input.pitch) > this.policy.maxAttitudeRad) {
        violations.push({
          code: "ATTITUDE",
          field: "pitch",
          value: input.pitch,
          limit: this.policy.maxAttitudeRad,
          message: `Pitch angle ${input.pitch} rad exceeds maxAttitudeRad (${this.policy.maxAttitudeRad} rad).`,
        });
      }
    }

    return { allowed: violations.length === 0, violations };
  }

  public verifySetpointLocalNed(setpoint: MavlinkSetPositionTargetLocalNed): MavlinkSafetyVerdict {
    // In NED (North-East-Down), z points downward, so altitude is -z.
    return this.verifyState({
      x: setpoint.x,
      y: setpoint.y,
      altM: -setpoint.z,
      vx: setpoint.vx,
      vy: setpoint.vy,
    });
  }
}

export interface MavlinkCosimParticipantOptions {
  readonly id: string;
  readonly modelName?: string | undefined;
  readonly sysId?: number | undefined;
  readonly compId?: number | undefined;
  readonly targetSystem?: number | undefined;
  readonly targetComponent?: number | undefined;
  readonly safetyPolicy?: MavlinkSafetyPolicy | undefined;
  readonly onSendFrame?: ((frame: Uint8Array) => void | Promise<void>) | undefined;
}

/**
 * MAVLink v2 / PX4 Co-Simulation Participant with built-in `MavlinkSafetyGuard`.
 */
export class MavlinkCosimParticipant implements CoSimParticipant {
  public readonly id: string;
  public readonly modelName: string;
  public readonly metadata: ParticipantMetadata;

  private readonly sysId: number;
  private readonly compId: number;
  private readonly targetSystem: number;
  private readonly targetComponent: number;
  private readonly guard: MavlinkSafetyGuard;
  private readonly onSendFrame: ((frame: Uint8Array) => void | Promise<void>) | undefined;

  private seq = 0;
  private readonly inputs = new Map<string, number>();
  private readonly outputs = new Map<string, number>();

  constructor(options: MavlinkCosimParticipantOptions) {
    this.id = options.id;
    this.modelName = options.modelName ?? `MAVLink_${options.id}`;
    this.sysId = options.sysId ?? 255;
    this.compId = options.compId ?? 190;
    this.targetSystem = options.targetSystem ?? 1;
    this.targetComponent = options.targetComponent ?? 1;
    this.guard = new MavlinkSafetyGuard(options.safetyPolicy);
    this.onSendFrame = options.onSendFrame;

    const inputVars: ParticipantVariable[] = [
      { name: "target_x", causality: "input", type: "Real", unit: "m", description: "NED target North position" },
      { name: "target_y", causality: "input", type: "Real", unit: "m", description: "NED target East position" },
      { name: "target_z", causality: "input", type: "Real", unit: "m", description: "NED target Down position" },
      { name: "target_vx", causality: "input", type: "Real", unit: "m/s", description: "NED target North velocity" },
      { name: "target_vy", causality: "input", type: "Real", unit: "m/s", description: "NED target East velocity" },
      { name: "target_vz", causality: "input", type: "Real", unit: "m/s", description: "NED target Down velocity" },
      { name: "target_yaw", causality: "input", type: "Real", unit: "rad", description: "Target yaw angle" },
    ];

    const outputVars: ParticipantVariable[] = [
      { name: "lat", causality: "output", type: "Real", unit: "deg", description: "WGS84 latitude" },
      { name: "lon", causality: "output", type: "Real", unit: "deg", description: "WGS84 longitude" },
      { name: "alt_m", causality: "output", type: "Real", unit: "m", description: "MSL altitude" },
      { name: "rel_alt_m", causality: "output", type: "Real", unit: "m", description: "Relative altitude" },
      { name: "vx", causality: "output", type: "Real", unit: "m/s", description: "Ground North velocity" },
      { name: "vy", causality: "output", type: "Real", unit: "m/s", description: "Ground East velocity" },
      { name: "vz", causality: "output", type: "Real", unit: "m/s", description: "Down velocity" },
      { name: "roll", causality: "output", type: "Real", unit: "rad", description: "Roll angle" },
      { name: "pitch", causality: "output", type: "Real", unit: "rad", description: "Pitch angle" },
      { name: "yaw", causality: "output", type: "Real", unit: "rad", description: "Yaw angle" },
      { name: "heartbeat_mode", causality: "output", type: "Integer", description: "MAVLink HEARTBEAT base_mode" },
    ];

    for (const v of outputVars) {
      this.outputs.set(v.name, 0);
    }

    this.metadata = {
      participantId: this.id,
      modelName: this.modelName,
      type: "external",
      classKind: "block",
      description: `MAVLink v2 / PX4 autopilot participant (sysId=${this.sysId})`,
      variables: [...inputVars, ...outputVars],
      timestamp: new Date().toISOString(),
    };
  }

  public getGuard(): MavlinkSafetyGuard {
    return this.guard;
  }

  /**
   * Decode and ingest an incoming MAVLink v2 frame into FMI outputs.
   */
  public receiveFrame(buffer: Uint8Array): MavlinkV2Frame {
    const frame = decodeMavlinkV2Frame(buffer);
    if (frame.msgId === MAVLINK_MSG_ID.HEARTBEAT) {
      const hb = decodeHeartbeatPayload(frame.payload);
      this.outputs.set("heartbeat_mode", hb.baseMode);
    } else if (frame.msgId === MAVLINK_MSG_ID.ATTITUDE) {
      const att = decodeAttitudePayload(frame.payload);
      this.outputs.set("roll", att.roll);
      this.outputs.set("pitch", att.pitch);
      this.outputs.set("yaw", att.yaw);
    } else if (frame.msgId === MAVLINK_MSG_ID.GLOBAL_POSITION_INT) {
      const pos = decodeGlobalPositionIntPayload(frame.payload);
      this.outputs.set("lat", pos.lat * 1e-7);
      this.outputs.set("lon", pos.lon * 1e-7);
      this.outputs.set("alt_m", pos.alt * 1e-3);
      this.outputs.set("rel_alt_m", pos.relativeAlt * 1e-3);
      this.outputs.set("vx", pos.vx * 1e-2);
      this.outputs.set("vy", pos.vy * 1e-2);
      this.outputs.set("vz", pos.vz * 1e-2);
    }
    return frame;
  }

  /**
   * Dispatch a MAVLink `COMMAND_LONG` frame after validating current safety envelope.
   */
  public async sendCommandLong(cmd: MavlinkCommandLong): Promise<void> {
    const verdict = this.guard.verifyState({
      roll: this.outputs.get("roll"),
      pitch: this.outputs.get("pitch"),
      altM: this.outputs.get("rel_alt_m"),
    });
    if (!verdict.allowed) {
      const msg = verdict.violations.map((v) => v.message).join("; ");
      throw new Error(`MavlinkCosimParticipant '${this.id}' blocked COMMAND_LONG (${cmd.command}): ${msg}`);
    }
    const frame = encodeMavlinkV2Frame({
      seq: this.nextSeq(),
      sysId: this.sysId,
      compId: this.compId,
      msgId: MAVLINK_MSG_ID.COMMAND_LONG,
      payload: encodeCommandLongPayload(cmd),
    });
    if (this.onSendFrame) {
      await this.onSendFrame(frame);
    }
  }

  private nextSeq(): number {
    const s = this.seq & 0xff;
    this.seq = (this.seq + 1) & 0xff;
    return s;
  }

  public async initialize(_startTime: number, _stopTime: number, _stepSize: number): Promise<void> {
    this.seq = 0;
  }

  public async setInputs(values: Map<string, CosimValue>): Promise<void> {
    for (const [k, v] of values.entries()) {
      if (typeof v === "number") {
        this.inputs.set(k, v);
      }
    }
  }

  public async doStep(currentTime: number, stepSize: number): Promise<void> {
    const hasSetpoint =
      this.inputs.has("target_x") ||
      this.inputs.has("target_y") ||
      this.inputs.has("target_z") ||
      this.inputs.has("target_vx") ||
      this.inputs.has("target_vy") ||
      this.inputs.has("target_vz") ||
      this.inputs.has("target_yaw");

    if (!hasSetpoint) return;

    const setpoint: MavlinkSetPositionTargetLocalNed = {
      timeBootMs: Math.max(0, Math.round((currentTime + stepSize) * 1000)) >>> 0,
      x: this.inputs.get("target_x") ?? 0,
      y: this.inputs.get("target_y") ?? 0,
      z: this.inputs.get("target_z") ?? 0,
      vx: this.inputs.get("target_vx") ?? 0,
      vy: this.inputs.get("target_vy") ?? 0,
      vz: this.inputs.get("target_vz") ?? 0,
      afx: 0,
      afy: 0,
      afz: 0,
      yaw: this.inputs.get("target_yaw") ?? 0,
      yawRate: 0,
      typeMask: 0,
      targetSystem: this.targetSystem,
      targetComponent: this.targetComponent,
      coordinateFrame: 1, // MAV_FRAME_LOCAL_NED
    };

    const verdict = this.guard.verifySetpointLocalNed(setpoint);
    const attVerdict = this.guard.verifyState({
      roll: this.outputs.get("roll"),
      pitch: this.outputs.get("pitch"),
    });
    const allViolations = [...verdict.violations, ...attVerdict.violations];
    if (allViolations.length > 0) {
      const msg = allViolations.map((v) => v.message).join("; ");
      throw new Error(`MavlinkCosimParticipant '${this.id}' blocked unsafe setpoint: ${msg}`);
    }

    const frame = encodeMavlinkV2Frame({
      seq: this.nextSeq(),
      sysId: this.sysId,
      compId: this.compId,
      msgId: MAVLINK_MSG_ID.SET_POSITION_TARGET_LOCAL_NED,
      payload: encodeSetPositionTargetLocalNedPayload(setpoint),
    });

    if (this.onSendFrame) {
      await this.onSendFrame(frame);
    }
  }

  public async getOutputs(): Promise<Map<string, CosimValue>> {
    const out = new Map<string, CosimValue>();
    for (const [k, v] of this.outputs.entries()) {
      out.set(k, v);
    }
    return out;
  }

  public async terminate(): Promise<void> {
    this.inputs.clear();
  }
}
