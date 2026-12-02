// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * AUTOSAR SOME/IP & Linux SocketCAN (Classic CAN + CAN-FD) Automotive HIL Codecs
 * and Co-Simulation Participant.
 */

import type { CosimValue } from "../cosim/coupling.js";
import type { ParticipantMetadata, ParticipantVariable } from "../cosim/mqtt/protocol.js";
import type { CoSimParticipant } from "../cosim/participant.js";

// ── AUTOSAR SOME/IP 16-Byte Header + Payload Codec ──

export const SOMEIP_HEADER_SIZE = 16;

export const SOMEIP_MSG_TYPE = {
  REQUEST: 0x00,
  REQUEST_NO_RETURN: 0x01,
  NOTIFICATION: 0x02,
  RESPONSE: 0x80,
  ERROR: 0x81,
} as const;

export const SOMEIP_RETURN_CODE = {
  E_OK: 0x00,
  E_NOT_OK: 0x01,
  E_UNKNOWN_SERVICE: 0x02,
  E_UNKNOWN_METHOD: 0x03,
  E_NOT_READY: 0x04,
  E_MALFORMED_MESSAGE: 0x09,
} as const;

export interface SomeIpMessage {
  readonly serviceId: number;
  readonly methodId: number;
  readonly clientId: number;
  readonly sessionId: number;
  readonly protocolVersion?: number | undefined;
  readonly interfaceVersion?: number | undefined;
  readonly messageType: number;
  readonly returnCode?: number | undefined;
  readonly payload: Uint8Array;
}

/**
 * Encode an AUTOSAR SOME/IP message (16-byte big-endian header + payload).
 */
export function encodeSomeIpMessage(msg: SomeIpMessage): Uint8Array {
  const payloadLen = msg.payload.byteLength;
  const totalLen = SOMEIP_HEADER_SIZE + payloadLen;
  const buf = new Uint8Array(totalLen);
  const view = new DataView(buf.buffer);

  view.setUint16(0, msg.serviceId & 0xffff, false);
  view.setUint16(2, msg.methodId & 0xffff, false);
  // SOME/IP length field = 8 bytes (requestId + proto/iface/type/rc) + payload length
  view.setUint32(4, (8 + payloadLen) >>> 0, false);
  view.setUint16(8, msg.clientId & 0xffff, false);
  view.setUint16(10, msg.sessionId & 0xffff, false);
  view.setUint8(12, (msg.protocolVersion ?? 0x01) & 0xff);
  view.setUint8(13, (msg.interfaceVersion ?? 0x01) & 0xff);
  view.setUint8(14, msg.messageType & 0xff);
  view.setUint8(15, (msg.returnCode ?? SOMEIP_RETURN_CODE.E_OK) & 0xff);

  if (payloadLen > 0) {
    buf.set(msg.payload, SOMEIP_HEADER_SIZE);
  }
  return buf;
}

/**
 * Decode an AUTOSAR SOME/IP binary packet (16-byte header + payload).
 */
export function decodeSomeIpMessage(buffer: Uint8Array): SomeIpMessage {
  if (buffer.byteLength < SOMEIP_HEADER_SIZE) {
    throw new Error(`SOME/IP packet too short: expected >= ${SOMEIP_HEADER_SIZE} bytes, got ${buffer.byteLength}`);
  }
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const serviceId = view.getUint16(0, false);
  const methodId = view.getUint16(2, false);
  const lengthField = view.getUint32(4, false);
  if (lengthField < 8) {
    throw new Error(`Invalid SOME/IP length field: ${lengthField} (must be >= 8)`);
  }
  const payloadLen = lengthField - 8;
  if (buffer.byteLength < SOMEIP_HEADER_SIZE + payloadLen) {
    throw new Error(
      `Truncated SOME/IP packet: header specifies ${SOMEIP_HEADER_SIZE + payloadLen} bytes, got ${buffer.byteLength}`,
    );
  }

  return {
    serviceId,
    methodId,
    clientId: view.getUint16(8, false),
    sessionId: view.getUint16(10, false),
    protocolVersion: view.getUint8(12),
    interfaceVersion: view.getUint8(13),
    messageType: view.getUint8(14),
    returnCode: view.getUint8(15),
    payload: buffer.slice(SOMEIP_HEADER_SIZE, SOMEIP_HEADER_SIZE + payloadLen),
  };
}

// ── Linux SocketCAN Classic (16B) & CAN-FD (72B) Codecs ──

export const SOCKETCAN_FRAME_SIZE = 16;
export const SOCKETCAN_FD_FRAME_SIZE = 72;

export const CAN_EFF_FLAG = 0x8000_0000;
export const CAN_RTR_FLAG = 0x4000_0000;
export const CAN_ERR_FLAG = 0x2000_0000;
export const CAN_SFF_MASK = 0x0000_07ff;
export const CAN_EFF_MASK = 0x1fff_ffff;

export const CANFD_BRS = 0x01;
export const CANFD_ESI = 0x02;

export interface SocketCanFrame {
  readonly id: number;
  readonly isExtended?: boolean | undefined;
  readonly isRtr?: boolean | undefined;
  readonly isError?: boolean | undefined;
  readonly dlc?: number | undefined;
  readonly data: Uint8Array;
}

export interface SocketCanFdFrame {
  readonly id: number;
  readonly isExtended?: boolean | undefined;
  readonly flags?: number | undefined;
  readonly len?: number | undefined;
  readonly data: Uint8Array;
}

/**
 * Encode a Linux `struct can_frame` (16 bytes: 4B LE can_id + 1B dlc + 3B pad + 8B data).
 */
export function encodeSocketCanFrame(frame: SocketCanFrame): Uint8Array {
  const dlc = frame.dlc ?? frame.data.byteLength;
  if (dlc < 0 || dlc > 8 || frame.data.byteLength > 8) {
    throw new Error(
      `Classic SocketCAN frame DLC/data must be <= 8 bytes, got dlc=${dlc}, data=${frame.data.byteLength}`,
    );
  }

  const isExt = frame.isExtended ?? frame.id > CAN_SFF_MASK;
  let rawId = (frame.id & (isExt ? CAN_EFF_MASK : CAN_SFF_MASK)) >>> 0;
  if (isExt) rawId = (rawId | CAN_EFF_FLAG) >>> 0;
  if (frame.isRtr) rawId = (rawId | CAN_RTR_FLAG) >>> 0;
  if (frame.isError) rawId = (rawId | CAN_ERR_FLAG) >>> 0;

  const buf = new Uint8Array(SOCKETCAN_FRAME_SIZE);
  const view = new DataView(buf.buffer);
  view.setUint32(0, rawId, true);
  view.setUint8(4, dlc & 0xff);
  // Bytes 5..7 are __pad, __res0, __res1 (zero)
  buf.set(frame.data.subarray(0, dlc), 8);
  return buf;
}

/**
 * Decode a 16-byte Linux `struct can_frame`.
 */
export function decodeSocketCanFrame(buffer: Uint8Array): SocketCanFrame {
  if (buffer.byteLength < SOCKETCAN_FRAME_SIZE) {
    throw new Error(`SocketCAN can_frame must be ${SOCKETCAN_FRAME_SIZE} bytes, got ${buffer.byteLength}`);
  }
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const rawId = view.getUint32(0, true);
  const isExtended = (rawId & CAN_EFF_FLAG) !== 0;
  const isRtr = (rawId & CAN_RTR_FLAG) !== 0;
  const isError = (rawId & CAN_ERR_FLAG) !== 0;
  const id = (rawId & (isExtended ? CAN_EFF_MASK : CAN_SFF_MASK)) >>> 0;
  const dlc = Math.min(8, view.getUint8(4));

  return {
    id,
    isExtended,
    isRtr,
    isError,
    dlc,
    data: buffer.slice(8, 8 + dlc),
  };
}

/**
 * Encode a Linux `struct canfd_frame` (72 bytes: 4B LE can_id + 1B len + 1B flags + 2B res + 64B data).
 */
export function encodeSocketCanFdFrame(frame: SocketCanFdFrame): Uint8Array {
  const len = frame.len ?? frame.data.byteLength;
  if (len < 0 || len > 64 || frame.data.byteLength > 64) {
    throw new Error(
      `SocketCAN canfd_frame len/data must be <= 64 bytes, got len=${len}, data=${frame.data.byteLength}`,
    );
  }

  const isExt = frame.isExtended ?? frame.id > CAN_SFF_MASK;
  let rawId = (frame.id & (isExt ? CAN_EFF_MASK : CAN_SFF_MASK)) >>> 0;
  if (isExt) rawId = (rawId | CAN_EFF_FLAG) >>> 0;

  const buf = new Uint8Array(SOCKETCAN_FD_FRAME_SIZE);
  const view = new DataView(buf.buffer);
  view.setUint32(0, rawId, true);
  view.setUint8(4, len & 0xff);
  view.setUint8(5, (frame.flags ?? 0) & 0xff);
  // Bytes 6..7 are __res0, __res1 (zero)
  buf.set(frame.data.subarray(0, len), 8);
  return buf;
}

/**
 * Decode a 72-byte Linux `struct canfd_frame`.
 */
export function decodeSocketCanFdFrame(buffer: Uint8Array): SocketCanFdFrame {
  if (buffer.byteLength < SOCKETCAN_FD_FRAME_SIZE) {
    throw new Error(`SocketCAN canfd_frame must be ${SOCKETCAN_FD_FRAME_SIZE} bytes, got ${buffer.byteLength}`);
  }
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const rawId = view.getUint32(0, true);
  const isExtended = (rawId & CAN_EFF_FLAG) !== 0;
  const id = (rawId & (isExtended ? CAN_EFF_MASK : CAN_SFF_MASK)) >>> 0;
  const len = Math.min(64, view.getUint8(4));
  const flags = view.getUint8(5);

  return {
    id,
    isExtended,
    flags,
    len,
    data: buffer.slice(8, 8 + len),
  };
}

// ── AutomotiveBusHilParticipant ──

export interface CanSignalBinding {
  readonly kind: "can" | "canfd";
  readonly variableName: string;
  readonly causality: "input" | "output";
  readonly canId: number;
  readonly isExtended?: boolean | undefined;
  readonly byteOffset?: number | undefined;
  readonly scale?: number | undefined;
  readonly offset?: number | undefined;
}

export interface SomeIpSignalBinding {
  readonly kind: "someip";
  readonly variableName: string;
  readonly causality: "input" | "output";
  readonly serviceId: number;
  readonly methodId: number;
  readonly clientId?: number | undefined;
  readonly messageType?: number | undefined;
}

export type AutomotiveBusBinding = CanSignalBinding | SomeIpSignalBinding;

export interface AutomotiveBusHilParticipantOptions {
  readonly id: string;
  readonly modelName?: string | undefined;
  readonly bindings: readonly AutomotiveBusBinding[];
  readonly onSendCanFrame?: ((frame: Uint8Array, isFd: boolean) => void | Promise<void>) | undefined;
  readonly onSendSomeIp?: ((packet: Uint8Array) => void | Promise<void>) | undefined;
}

/**
 * Real-time Automotive Bus HIL Co-Simulation Participant bridging SocketCAN / CAN-FD
 * and AUTOSAR SOME/IP frames to FMI scalar variables.
 */
export class AutomotiveBusHilParticipant implements CoSimParticipant {
  public readonly id: string;
  public readonly modelName: string;
  public readonly metadata: ParticipantMetadata;

  private readonly bindings: readonly AutomotiveBusBinding[];
  private readonly onSendCanFrame: ((frame: Uint8Array, isFd: boolean) => void | Promise<void>) | undefined;
  private readonly onSendSomeIp: ((packet: Uint8Array) => void | Promise<void>) | undefined;

  private readonly inputs = new Map<string, number>();
  private readonly outputs = new Map<string, number>();
  private sessionSeq = 1;

  constructor(options: AutomotiveBusHilParticipantOptions) {
    this.id = options.id;
    this.modelName = options.modelName ?? `AutoBus_${options.id}`;
    this.bindings = options.bindings;
    this.onSendCanFrame = options.onSendCanFrame;
    this.onSendSomeIp = options.onSendSomeIp;

    const variables: ParticipantVariable[] = this.bindings.map((b) => ({
      name: b.variableName,
      causality: b.causality,
      type: "Real" as const,
      description:
        b.kind === "someip"
          ? `SOME/IP 0x${b.serviceId.toString(16)}:0x${b.methodId.toString(16)}`
          : `${b.kind.toUpperCase()} ID 0x${b.canId.toString(16)}`,
    }));

    for (const b of this.bindings) {
      if (b.causality === "output") {
        this.outputs.set(b.variableName, 0);
      }
    }

    this.metadata = {
      participantId: this.id,
      modelName: this.modelName,
      type: "external",
      classKind: "block",
      description: "AUTOSAR SOME/IP & Linux SocketCAN/CAN-FD HIL participant",
      variables,
      timestamp: new Date().toISOString(),
    };
  }

  /**
   * Ingest an incoming raw 16B `can_frame` or 72B `canfd_frame` and update mapped FMI outputs.
   */
  public receiveCanFrame(buffer: Uint8Array): SocketCanFrame | SocketCanFdFrame {
    const isFd = buffer.byteLength >= SOCKETCAN_FD_FRAME_SIZE;
    const decoded = isFd ? decodeSocketCanFdFrame(buffer) : decodeSocketCanFrame(buffer);

    for (const b of this.bindings) {
      if (b.kind === "someip" || b.causality !== "output" || b.canId !== decoded.id) continue;
      const offset = b.byteOffset ?? 0;
      if (decoded.data.byteLength >= offset + 4) {
        const raw = new DataView(decoded.data.buffer, decoded.data.byteOffset, decoded.data.byteLength).getFloat32(
          offset,
          true,
        );
        const phys = raw * (b.scale ?? 1) + (b.offset ?? 0);
        this.outputs.set(b.variableName, phys);
      }
    }
    return decoded;
  }

  /**
   * Ingest an incoming SOME/IP binary message and update mapped FMI outputs.
   */
  public receiveSomeIp(buffer: Uint8Array): SomeIpMessage {
    const msg = decodeSomeIpMessage(buffer);
    for (const b of this.bindings) {
      if (b.kind !== "someip" || b.causality !== "output") continue;
      if (b.serviceId === msg.serviceId && b.methodId === msg.methodId && msg.payload.byteLength >= 8) {
        const val = new DataView(msg.payload.buffer, msg.payload.byteOffset, msg.payload.byteLength).getFloat64(
          0,
          false,
        );
        this.outputs.set(b.variableName, val);
      }
    }
    return msg;
  }

  public async initialize(_startTime: number, _stopTime: number, _stepSize: number): Promise<void> {
    this.sessionSeq = 1;
  }

  public async setInputs(values: Map<string, CosimValue>): Promise<void> {
    for (const [k, v] of values.entries()) {
      if (typeof v === "number" && Number.isFinite(v)) {
        this.inputs.set(k, v);
      }
    }
  }

  public async doStep(_currentTime: number, _stepSize: number): Promise<void> {
    for (const b of this.bindings) {
      if (b.causality !== "input") continue;
      const phys = this.inputs.get(b.variableName);
      if (phys === undefined) continue;

      if (b.kind === "someip") {
        const payload = new Uint8Array(8);
        new DataView(payload.buffer).setFloat64(0, phys, false);
        const packet = encodeSomeIpMessage({
          serviceId: b.serviceId,
          methodId: b.methodId,
          clientId: b.clientId ?? 0x0001,
          sessionId: this.sessionSeq++ & 0xffff,
          messageType: b.messageType ?? SOMEIP_MSG_TYPE.NOTIFICATION,
          payload,
        });
        if (this.onSendSomeIp) {
          await this.onSendSomeIp(packet);
        }
      } else {
        const isFd = b.kind === "canfd";
        const offset = b.byteOffset ?? 0;
        const payload = new Uint8Array(isFd ? Math.max(8, offset + 4) : 8);
        const raw = (phys - (b.offset ?? 0)) / (b.scale ?? 1);
        new DataView(payload.buffer).setFloat32(offset, raw, true);
        const encoded = isFd
          ? encodeSocketCanFdFrame({
              id: b.canId,
              isExtended: b.isExtended,
              flags: CANFD_BRS,
              data: payload,
            })
          : encodeSocketCanFrame({
              id: b.canId,
              isExtended: b.isExtended,
              data: payload,
            });
        if (this.onSendCanFrame) {
          await this.onSendCanFrame(encoded, isFd);
        }
      }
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
