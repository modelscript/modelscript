// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  decodeOsiGroundTruth,
  encodeOsiTrafficUpdate,
  type OsiGroundTruth,
  type OsiMovingObject,
  type OsiTrafficUpdate,
} from "@modelscript/asam-osi";
import type { CosimValue } from "../coupling.js";
import type { ParticipantMetadata, ParticipantVariable } from "../mqtt/protocol.js";
import type { CoSimParticipant } from "../participant.js";

export type OsmpStepHandler = (
  groundTruth: OsiGroundTruth,
  currentTime: number,
  stepSize: number,
) => OsiTrafficUpdate | Promise<OsiTrafficUpdate>;

export interface OsmpOsiParticipantOptions {
  readonly id: string;
  readonly modelName?: string | undefined;
  readonly onStep?: OsmpStepHandler | undefined;
}

export interface OsmpMemoryPointer {
  readonly lo: number;
  readonly hi: number;
  readonly size: number;
}

function splitPointer64(addr: bigint): { lo: number; hi: number } {
  const lo = Number(addr & 0xffff_ffffn) | 0;
  const hi = Number((addr >> 32n) & 0xffff_ffffn) | 0;
  return { lo, hi };
}

function combinePointer64(lo: number, hi: number): bigint {
  return (BigInt(hi >>> 0) << 32n) | BigInt(lo >>> 0);
}

function defaultEgoKinematicsStep(gt: OsiGroundTruth, currentTime: number, stepSize: number): OsiTrafficUpdate {
  const nextTime = currentTime + stepSize;
  const seconds = Math.floor(nextTime);
  const nanos = Math.min(999_999_999, Math.max(0, Math.round((nextTime - seconds) * 1e9)));

  const host =
    (gt.hostVehicleId !== undefined ? gt.movingObjects.find((m) => m.id === gt.hostVehicleId) : undefined) ??
    gt.movingObjects[0];

  const updated: OsiMovingObject[] = [];
  if (host) {
    const vx = host.base.velocity?.x ?? 0;
    const vy = host.base.velocity?.y ?? 0;
    const vz = host.base.velocity?.z ?? 0;
    const ax = host.base.acceleration?.x ?? 0;
    const ay = host.base.acceleration?.y ?? 0;
    const az = host.base.acceleration?.z ?? 0;

    updated.push({
      ...host,
      base: {
        ...host.base,
        position: {
          x: host.base.position.x + vx * stepSize + 0.5 * ax * stepSize * stepSize,
          y: host.base.position.y + vy * stepSize + 0.5 * ay * stepSize * stepSize,
          z: host.base.position.z + vz * stepSize + 0.5 * az * stepSize * stepSize,
        },
        velocity: {
          x: vx + ax * stepSize,
          y: vy + ay * stepSize,
          z: vz + az * stepSize,
        },
      },
    });
  }

  return {
    version: gt.version ?? { versionMajor: 3, versionMinor: 6, versionPatch: 0 },
    timestamp: { seconds, nanos },
    update: updated,
  };
}

/**
 * OSMP (Open Simulation Interface Sensor Model Packaging) FMI Co-Simulation Participant.
 *
 * Exposes the standard OSMP 64-bit pointer/size FMI integer variables:
 * - `OSMPGroundTruthIn.base.lo`, `OSMPGroundTruthIn.base.hi`, `OSMPGroundTruthIn.size`
 * - `OSMPTrafficUpdateOut.base.lo`, `OSMPTrafficUpdateOut.base.hi`, `OSMPTrafficUpdateOut.size`
 *
 * Also provides direct binary helpers `setGroundTruthBytes(bytes)` and `getTrafficUpdateBytes()`,
 * plus a shared virtual memory table so pure-FMI pointer/size couplings round-trip transparently.
 */
export class OsmpOsiParticipant implements CoSimParticipant {
  private static nextAllocAddr = 0x0001_0000_0000_0000n;
  private static readonly virtualMemory = new Map<bigint, Uint8Array>();

  public static allocateMemory(bytes: Uint8Array): OsmpMemoryPointer {
    const addr = OsmpOsiParticipant.nextAllocAddr;
    OsmpOsiParticipant.nextAllocAddr += 0x1000n;
    const copy = bytes.slice();
    OsmpOsiParticipant.virtualMemory.set(addr, copy);
    const { lo, hi } = splitPointer64(addr);
    return { lo, hi, size: copy.byteLength };
  }

  public static readMemory(lo: number, hi: number, size: number): Uint8Array | null {
    if (size <= 0) return null;
    const addr = combinePointer64(lo, hi);
    const buf = OsmpOsiParticipant.virtualMemory.get(addr);
    if (!buf) return null;
    return buf.subarray(0, Math.min(size, buf.byteLength));
  }

  public readonly id: string;
  public readonly modelName: string;
  public readonly metadata: ParticipantMetadata;

  private readonly onStep: OsmpStepHandler;
  private groundTruthBytes: Uint8Array | null = null;
  private trafficUpdateBytes: Uint8Array | null = null;

  private inPtr: OsmpMemoryPointer = { lo: 0, hi: 0, size: 0 };
  private outPtr: OsmpMemoryPointer = { lo: 0, hi: 0, size: 0 };

  constructor(options: OsmpOsiParticipantOptions) {
    this.id = options.id;
    this.modelName = options.modelName ?? `OSMP_${options.id}`;
    this.onStep = options.onStep ?? defaultEgoKinematicsStep;

    const variables: ParticipantVariable[] = [
      {
        name: "OSMPGroundTruthIn.base.lo",
        causality: "input",
        type: "Integer",
        description: "Lower 32 bits of OSMP GroundTruth protobuf buffer pointer",
      },
      {
        name: "OSMPGroundTruthIn.base.hi",
        causality: "input",
        type: "Integer",
        description: "Upper 32 bits of OSMP GroundTruth protobuf buffer pointer",
      },
      {
        name: "OSMPGroundTruthIn.size",
        causality: "input",
        type: "Integer",
        description: "Byte length of OSMP GroundTruth protobuf buffer",
      },
      {
        name: "OSMPTrafficUpdateOut.base.lo",
        causality: "output",
        type: "Integer",
        description: "Lower 32 bits of OSMP TrafficUpdate protobuf buffer pointer",
      },
      {
        name: "OSMPTrafficUpdateOut.base.hi",
        causality: "output",
        type: "Integer",
        description: "Upper 32 bits of OSMP TrafficUpdate protobuf buffer pointer",
      },
      {
        name: "OSMPTrafficUpdateOut.size",
        causality: "output",
        type: "Integer",
        description: "Byte length of OSMP TrafficUpdate protobuf buffer",
      },
    ];

    this.metadata = {
      participantId: this.id,
      modelName: this.modelName,
      type: "fmu-native",
      classKind: "block",
      description: "ASAM OSMP FMI participant exchanging OSI 3.x GroundTruth -> TrafficUpdate",
      variables,
      timestamp: new Date().toISOString(),
    };
  }

  public setGroundTruthBytes(bytes: Uint8Array): OsmpMemoryPointer {
    this.groundTruthBytes = bytes.slice();
    this.inPtr = OsmpOsiParticipant.allocateMemory(this.groundTruthBytes);
    return this.inPtr;
  }

  public getTrafficUpdateBytes(): Uint8Array | null {
    return this.trafficUpdateBytes ? this.trafficUpdateBytes.slice() : null;
  }

  public async initialize(_startTime: number, _stopTime: number, _stepSize: number): Promise<void> {
    this.trafficUpdateBytes = null;
    this.outPtr = { lo: 0, hi: 0, size: 0 };
  }

  public async setInputs(values: Map<string, CosimValue>): Promise<void> {
    const lo = values.get("OSMPGroundTruthIn.base.lo");
    const hi = values.get("OSMPGroundTruthIn.base.hi");
    const size = values.get("OSMPGroundTruthIn.size");

    if (typeof lo === "number" || typeof hi === "number" || typeof size === "number") {
      const nextLo = typeof lo === "number" ? lo : this.inPtr.lo;
      const nextHi = typeof hi === "number" ? hi : this.inPtr.hi;
      const nextSize = typeof size === "number" ? size : this.inPtr.size;
      this.inPtr = { lo: nextLo, hi: nextHi, size: nextSize };
      const resolved = OsmpOsiParticipant.readMemory(nextLo, nextHi, nextSize);
      if (resolved) {
        this.groundTruthBytes = resolved.slice();
      }
    }
  }

  public async doStep(currentTime: number, stepSize: number): Promise<void> {
    const gt: OsiGroundTruth =
      this.groundTruthBytes && this.groundTruthBytes.length > 0
        ? decodeOsiGroundTruth(this.groundTruthBytes)
        : { movingObjects: [], stationaryObjects: [], lanes: [] };

    const update = await this.onStep(gt, currentTime, stepSize);
    const encoded = encodeOsiTrafficUpdate(update);
    this.trafficUpdateBytes = encoded;
    this.outPtr = OsmpOsiParticipant.allocateMemory(encoded);
  }

  public async getOutputs(): Promise<Map<string, CosimValue>> {
    return new Map<string, CosimValue>([
      ["OSMPTrafficUpdateOut.base.lo", this.outPtr.lo],
      ["OSMPTrafficUpdateOut.base.hi", this.outPtr.hi],
      ["OSMPTrafficUpdateOut.size", this.outPtr.size],
    ]);
  }

  public async terminate(): Promise<void> {
    this.groundTruthBytes = null;
    this.trafficUpdateBytes = null;
    this.inPtr = { lo: 0, hi: 0, size: 0 };
    this.outPtr = { lo: 0, hi: 0, size: 0 };
  }
}
