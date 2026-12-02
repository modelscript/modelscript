// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Zero-Dependency Protobuf Wire Encoder / Decoder for ASAM OSI 3.x Messages:
 * - `osi3.GroundTruth`
 * - `osi3.TrafficUpdate`
 * - 4-byte little-endian length-prefixed `.osi` binary trace streams
 */

import { AsamOsiErrorCode } from "../errors.js";
import type {
  OsiBaseMoving,
  OsiBaseStationary,
  OsiDimension3d,
  OsiGroundTruth,
  OsiInterfaceVersion,
  OsiLane,
  OsiMovingObject,
  OsiMovingObjectType,
  OsiOrientation3d,
  OsiParseError,
  OsiStationaryObject,
  OsiTimestamp,
  OsiTrafficUpdate,
  OsiVector3d,
} from "../types.js";

const MOVING_OBJECT_TYPE_TO_INT: Record<OsiMovingObjectType, number> = {
  UNKNOWN: 0,
  OTHER: 1,
  CAR: 2,
  PEDESTRIAN: 3,
  ANIMAL: 4,
  TRUCK: 5,
  TRAILER: 6,
  MOTORBIKE: 7,
  BICYCLE: 8,
  BUS: 9,
  TRAM: 10,
  TRAIN: 11,
  WHEELCHAIR: 12,
};

const INT_TO_MOVING_OBJECT_TYPE: Record<number, OsiMovingObjectType> = {
  0: "UNKNOWN",
  1: "OTHER",
  2: "CAR",
  3: "PEDESTRIAN",
  4: "ANIMAL",
  5: "TRUCK",
  6: "TRAILER",
  7: "MOTORBIKE",
  8: "BICYCLE",
  9: "BUS",
  10: "TRAM",
  11: "TRAIN",
  12: "WHEELCHAIR",
};

class ProtoWriter {
  private buf: Uint8Array;
  private view: DataView;
  private pos = 0;

  constructor(initialCapacity = 256) {
    this.buf = new Uint8Array(initialCapacity);
    this.view = new DataView(this.buf.buffer);
  }

  private ensure(extra: number): void {
    if (this.pos + extra <= this.buf.length) return;
    let nextLen = this.buf.length * 2;
    while (nextLen < this.pos + extra) nextLen *= 2;
    const next = new Uint8Array(nextLen);
    next.set(this.buf);
    this.buf = next;
    this.view = new DataView(this.buf.buffer);
  }

  writeVarint(value: number | bigint): void {
    let v = typeof value === "bigint" ? BigInt.asUintN(64, value) : BigInt.asUintN(64, BigInt(Math.trunc(value)));
    while (v >= 0x80n) {
      this.ensure(1);
      this.buf[this.pos++] = Number(v & 0x7fn) | 0x80;
      v >>= 7n;
    }
    this.ensure(1);
    this.buf[this.pos++] = Number(v);
  }

  writeTag(fieldNumber: number, wireType: number): void {
    this.writeVarint((fieldNumber << 3) | wireType);
  }

  writeDouble(fieldNumber: number, value: number): void {
    this.writeTag(fieldNumber, 1);
    this.ensure(8);
    this.view.setFloat64(this.pos, value, true);
    this.pos += 8;
  }

  writeUint32Field(fieldNumber: number, value: number): void {
    this.writeTag(fieldNumber, 0);
    this.writeVarint(value >>> 0);
  }

  writeInt32Field(fieldNumber: number, value: number): void {
    this.writeTag(fieldNumber, 0);
    this.writeVarint(value | 0);
  }

  writeInt64Field(fieldNumber: number, value: number): void {
    this.writeTag(fieldNumber, 0);
    this.writeVarint(BigInt(Math.trunc(value)));
  }

  writeUint64Field(fieldNumber: number, value: number): void {
    this.writeTag(fieldNumber, 0);
    this.writeVarint(BigInt.asUintN(64, BigInt(Math.trunc(value))));
  }

  writeBoolField(fieldNumber: number, value: boolean): void {
    this.writeTag(fieldNumber, 0);
    this.writeVarint(value ? 1 : 0);
  }

  writeBytesField(fieldNumber: number, bytes: Uint8Array): void {
    this.writeTag(fieldNumber, 2);
    this.writeVarint(bytes.length);
    this.ensure(bytes.length);
    this.buf.set(bytes, this.pos);
    this.pos += bytes.length;
  }

  finish(): Uint8Array {
    return this.buf.slice(0, this.pos);
  }
}

class ProtoReader {
  private readonly view: DataView;
  public pos = 0;

  constructor(
    private readonly buf: Uint8Array,
    start = 0,
    public readonly end = buf.length,
  ) {
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    this.pos = start;
  }

  get hasMore(): boolean {
    return this.pos < this.end;
  }

  readVarintBig(): bigint {
    let result = 0n;
    let shift = 0n;
    while (this.pos < this.end) {
      const byte = this.buf[this.pos++]!;
      result |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return result;
      shift += 7n;
      if (shift > 63n) {
        throw new Error("Protobuf varint overflow");
      }
    }
    throw new Error("Truncated protobuf varint");
  }

  readVarintNumber(): number {
    return Number(this.readVarintBig());
  }

  readSignedInt64Number(): number {
    return Number(BigInt.asIntN(64, this.readVarintBig()));
  }

  readDouble(): number {
    if (this.pos + 8 > this.end) {
      throw new Error("Truncated protobuf 64-bit double");
    }
    const v = this.view.getFloat64(this.pos, true);
    this.pos += 8;
    return v;
  }

  readBytes(): Uint8Array {
    const len = this.readVarintNumber();
    if (len < 0 || this.pos + len > this.end) {
      throw new Error(`Protobuf length-delimited field (${len}) exceeds message bounds`);
    }
    const slice = this.buf.subarray(this.pos, this.pos + len);
    this.pos += len;
    return slice;
  }

  skipField(wireType: number): void {
    switch (wireType) {
      case 0:
        this.readVarintBig();
        break;
      case 1:
        if (this.pos + 8 > this.end) throw new Error("Truncated fixed64 field");
        this.pos += 8;
        break;
      case 2:
        this.readBytes();
        break;
      case 5:
        if (this.pos + 4 > this.end) throw new Error("Truncated fixed32 field");
        this.pos += 4;
        break;
      default:
        throw new Error(`Unsupported protobuf wire type ${wireType}`);
    }
  }
}

function encodeIdentifier(id: number): Uint8Array {
  const w = new ProtoWriter(16);
  w.writeUint64Field(1, id);
  return w.finish();
}

function decodeIdentifier(bytes: Uint8Array): number {
  const r = new ProtoReader(bytes);
  let value = 0;
  while (r.hasMore) {
    const tag = r.readVarintNumber();
    const field = tag >>> 3;
    const wire = tag & 0x07;
    if (field === 1 && wire === 0) {
      value = r.readVarintNumber();
    } else {
      r.skipField(wire);
    }
  }
  return value;
}

function encodeVersion(v: OsiInterfaceVersion): Uint8Array {
  const w = new ProtoWriter(24);
  w.writeUint32Field(1, v.versionMajor);
  w.writeUint32Field(2, v.versionMinor);
  w.writeUint32Field(3, v.versionPatch);
  return w.finish();
}

function decodeVersion(bytes: Uint8Array): OsiInterfaceVersion {
  const r = new ProtoReader(bytes);
  const out: OsiInterfaceVersion = { versionMajor: 0, versionMinor: 0, versionPatch: 0 };
  while (r.hasMore) {
    const tag = r.readVarintNumber();
    const field = tag >>> 3;
    const wire = tag & 0x07;
    if (wire === 0) {
      const val = r.readVarintNumber();
      if (field === 1) out.versionMajor = val;
      else if (field === 2) out.versionMinor = val;
      else if (field === 3) out.versionPatch = val;
    } else {
      r.skipField(wire);
    }
  }
  return out;
}

function encodeTimestamp(ts: OsiTimestamp): Uint8Array {
  const w = new ProtoWriter(24);
  w.writeInt64Field(1, ts.seconds);
  w.writeUint32Field(2, ts.nanos);
  return w.finish();
}

function decodeTimestamp(bytes: Uint8Array): OsiTimestamp {
  const r = new ProtoReader(bytes);
  const out: OsiTimestamp = { seconds: 0, nanos: 0 };
  while (r.hasMore) {
    const tag = r.readVarintNumber();
    const field = tag >>> 3;
    const wire = tag & 0x07;
    if (wire === 0) {
      if (field === 1) out.seconds = r.readSignedInt64Number();
      else if (field === 2) out.nanos = r.readVarintNumber();
      else r.readVarintBig();
    } else {
      r.skipField(wire);
    }
  }
  return out;
}

function encodeVector3d(v: OsiVector3d): Uint8Array {
  const w = new ProtoWriter(32);
  w.writeDouble(1, v.x);
  w.writeDouble(2, v.y);
  w.writeDouble(3, v.z);
  return w.finish();
}

function decodeVector3d(bytes: Uint8Array): OsiVector3d {
  const r = new ProtoReader(bytes);
  const out: OsiVector3d = { x: 0, y: 0, z: 0 };
  while (r.hasMore) {
    const tag = r.readVarintNumber();
    const field = tag >>> 3;
    const wire = tag & 0x07;
    if (wire === 1) {
      const d = r.readDouble();
      if (field === 1) out.x = d;
      else if (field === 2) out.y = d;
      else if (field === 3) out.z = d;
    } else {
      r.skipField(wire);
    }
  }
  return out;
}

function encodeDimension3d(d: OsiDimension3d): Uint8Array {
  const w = new ProtoWriter(32);
  w.writeDouble(1, d.length);
  w.writeDouble(2, d.width);
  w.writeDouble(3, d.height);
  return w.finish();
}

function decodeDimension3d(bytes: Uint8Array): OsiDimension3d {
  const r = new ProtoReader(bytes);
  const out: OsiDimension3d = { length: 0, width: 0, height: 0 };
  while (r.hasMore) {
    const tag = r.readVarintNumber();
    const field = tag >>> 3;
    const wire = tag & 0x07;
    if (wire === 1) {
      const d = r.readDouble();
      if (field === 1) out.length = d;
      else if (field === 2) out.width = d;
      else if (field === 3) out.height = d;
    } else {
      r.skipField(wire);
    }
  }
  return out;
}

function encodeOrientation3d(o: OsiOrientation3d): Uint8Array {
  const w = new ProtoWriter(32);
  w.writeDouble(1, o.roll);
  w.writeDouble(2, o.pitch);
  w.writeDouble(3, o.yaw);
  return w.finish();
}

function decodeOrientation3d(bytes: Uint8Array): OsiOrientation3d {
  const r = new ProtoReader(bytes);
  const out: OsiOrientation3d = { roll: 0, pitch: 0, yaw: 0 };
  while (r.hasMore) {
    const tag = r.readVarintNumber();
    const field = tag >>> 3;
    const wire = tag & 0x07;
    if (wire === 1) {
      const d = r.readDouble();
      if (field === 1) out.roll = d;
      else if (field === 2) out.pitch = d;
      else if (field === 3) out.yaw = d;
    } else {
      r.skipField(wire);
    }
  }
  return out;
}

function encodeBaseMoving(b: OsiBaseMoving): Uint8Array {
  const w = new ProtoWriter(192);
  if (b.dimension) w.writeBytesField(1, encodeDimension3d(b.dimension));
  w.writeBytesField(2, encodeVector3d(b.position));
  w.writeBytesField(3, encodeOrientation3d(b.orientation));
  if (b.velocity) w.writeBytesField(4, encodeVector3d(b.velocity));
  if (b.acceleration) w.writeBytesField(5, encodeVector3d(b.acceleration));
  if (b.orientationRate) w.writeBytesField(6, encodeOrientation3d(b.orientationRate));
  if (b.orientationAcceleration) w.writeBytesField(7, encodeOrientation3d(b.orientationAcceleration));
  return w.finish();
}

function decodeBaseMoving(bytes: Uint8Array): OsiBaseMoving {
  const r = new ProtoReader(bytes);
  const out: OsiBaseMoving = {
    position: { x: 0, y: 0, z: 0 },
    orientation: { roll: 0, pitch: 0, yaw: 0 },
  };
  while (r.hasMore) {
    const tag = r.readVarintNumber();
    const field = tag >>> 3;
    const wire = tag & 0x07;
    if (wire === 2) {
      const sub = r.readBytes();
      if (field === 1) out.dimension = decodeDimension3d(sub);
      else if (field === 2) out.position = decodeVector3d(sub);
      else if (field === 3) out.orientation = decodeOrientation3d(sub);
      else if (field === 4) out.velocity = decodeVector3d(sub);
      else if (field === 5) out.acceleration = decodeVector3d(sub);
      else if (field === 6) out.orientationRate = decodeOrientation3d(sub);
      else if (field === 7) out.orientationAcceleration = decodeOrientation3d(sub);
    } else {
      r.skipField(wire);
    }
  }
  return out;
}

function encodeBaseStationary(b: OsiBaseStationary): Uint8Array {
  const w = new ProtoWriter(128);
  if (b.dimension) w.writeBytesField(1, encodeDimension3d(b.dimension));
  w.writeBytesField(2, encodeVector3d(b.position));
  if (b.orientation) w.writeBytesField(3, encodeOrientation3d(b.orientation));
  return w.finish();
}

function decodeBaseStationary(bytes: Uint8Array): OsiBaseStationary {
  const r = new ProtoReader(bytes);
  const out: OsiBaseStationary = { position: { x: 0, y: 0, z: 0 } };
  while (r.hasMore) {
    const tag = r.readVarintNumber();
    const field = tag >>> 3;
    const wire = tag & 0x07;
    if (wire === 2) {
      const sub = r.readBytes();
      if (field === 1) out.dimension = decodeDimension3d(sub);
      else if (field === 2) out.position = decodeVector3d(sub);
      else if (field === 3) out.orientation = decodeOrientation3d(sub);
    } else {
      r.skipField(wire);
    }
  }
  return out;
}

function encodeMovingObject(obj: OsiMovingObject): Uint8Array {
  const w = new ProtoWriter(256);
  w.writeBytesField(1, encodeIdentifier(obj.id));
  w.writeBytesField(2, encodeBaseMoving(obj.base));
  w.writeInt32Field(3, MOVING_OBJECT_TYPE_TO_INT[obj.type] ?? 0);
  if (obj.assignedLaneIds) {
    for (const laneId of obj.assignedLaneIds) {
      w.writeBytesField(6, encodeIdentifier(laneId));
    }
  }
  return w.finish();
}

function decodeMovingObject(bytes: Uint8Array): OsiMovingObject {
  const r = new ProtoReader(bytes);
  const out: OsiMovingObject = {
    id: 0,
    type: "UNKNOWN",
    base: { position: { x: 0, y: 0, z: 0 }, orientation: { roll: 0, pitch: 0, yaw: 0 } },
  };
  const laneIds: number[] = [];
  while (r.hasMore) {
    const tag = r.readVarintNumber();
    const field = tag >>> 3;
    const wire = tag & 0x07;
    if (field === 1 && wire === 2) {
      out.id = decodeIdentifier(r.readBytes());
    } else if (field === 2 && wire === 2) {
      out.base = decodeBaseMoving(r.readBytes());
    } else if (field === 3 && wire === 0) {
      out.type = INT_TO_MOVING_OBJECT_TYPE[r.readVarintNumber()] ?? "UNKNOWN";
    } else if (field === 6 && wire === 2) {
      laneIds.push(decodeIdentifier(r.readBytes()));
    } else {
      r.skipField(wire);
    }
  }
  if (laneIds.length > 0) out.assignedLaneIds = laneIds;
  return out;
}

function encodeStationaryObject(obj: OsiStationaryObject): Uint8Array {
  const w = new ProtoWriter(160);
  w.writeBytesField(1, encodeIdentifier(obj.id));
  w.writeBytesField(2, encodeBaseStationary(obj.base));
  return w.finish();
}

function decodeStationaryObject(bytes: Uint8Array): OsiStationaryObject {
  const r = new ProtoReader(bytes);
  const out: OsiStationaryObject = { id: 0, base: { position: { x: 0, y: 0, z: 0 } } };
  while (r.hasMore) {
    const tag = r.readVarintNumber();
    const field = tag >>> 3;
    const wire = tag & 0x07;
    if (field === 1 && wire === 2) {
      out.id = decodeIdentifier(r.readBytes());
    } else if (field === 2 && wire === 2) {
      out.base = decodeBaseStationary(r.readBytes());
    } else {
      r.skipField(wire);
    }
  }
  return out;
}

function encodeLane(lane: OsiLane): Uint8Array {
  const w = new ProtoWriter(160);
  w.writeBytesField(1, encodeIdentifier(lane.id));

  const cls = new ProtoWriter(128);
  if (lane.isHostVehicleLane !== undefined) {
    cls.writeBoolField(2, lane.isHostVehicleLane);
  }
  if (lane.centerline) {
    for (const pt of lane.centerline) {
      cls.writeBytesField(3, encodeVector3d(pt));
    }
  }
  if (lane.leftAdjacentLaneIds) {
    for (const id of lane.leftAdjacentLaneIds) {
      cls.writeBytesField(5, encodeIdentifier(id));
    }
  }
  if (lane.rightAdjacentLaneIds) {
    for (const id of lane.rightAdjacentLaneIds) {
      cls.writeBytesField(6, encodeIdentifier(id));
    }
  }
  const clsBytes = cls.finish();
  if (clsBytes.length > 0) {
    w.writeBytesField(2, clsBytes);
  }
  return w.finish();
}

function decodeLane(bytes: Uint8Array): OsiLane {
  const r = new ProtoReader(bytes);
  const out: OsiLane = { id: 0 };
  while (r.hasMore) {
    const tag = r.readVarintNumber();
    const field = tag >>> 3;
    const wire = tag & 0x07;
    if (field === 1 && wire === 2) {
      out.id = decodeIdentifier(r.readBytes());
    } else if (field === 2 && wire === 2) {
      const cr = new ProtoReader(r.readBytes());
      const centerline: OsiVector3d[] = [];
      const leftIds: number[] = [];
      const rightIds: number[] = [];
      while (cr.hasMore) {
        const cTag = cr.readVarintNumber();
        const cField = cTag >>> 3;
        const cWire = cTag & 0x07;
        if (cField === 2 && cWire === 0) {
          out.isHostVehicleLane = cr.readVarintNumber() !== 0;
        } else if (cField === 3 && cWire === 2) {
          centerline.push(decodeVector3d(cr.readBytes()));
        } else if (cField === 5 && cWire === 2) {
          leftIds.push(decodeIdentifier(cr.readBytes()));
        } else if (cField === 6 && cWire === 2) {
          rightIds.push(decodeIdentifier(cr.readBytes()));
        } else {
          cr.skipField(cWire);
        }
      }
      if (centerline.length > 0) out.centerline = centerline;
      if (leftIds.length > 0) out.leftAdjacentLaneIds = leftIds;
      if (rightIds.length > 0) out.rightAdjacentLaneIds = rightIds;
    } else {
      r.skipField(wire);
    }
  }
  return out;
}

/**
 * Encodes an `OsiGroundTruth` message to ASAM OSI 3.x protobuf wire bytes.
 * Field tags: 1=version, 2=timestamp, 3=host_vehicle_id, 4=stationary_object, 5=moving_object, 8=lane.
 */
export function encodeOsiGroundTruth(gt: OsiGroundTruth): Uint8Array {
  const w = new ProtoWriter(512);
  if (gt.version) w.writeBytesField(1, encodeVersion(gt.version));
  if (gt.timestamp) w.writeBytesField(2, encodeTimestamp(gt.timestamp));
  if (gt.hostVehicleId !== undefined) w.writeBytesField(3, encodeIdentifier(gt.hostVehicleId));
  for (const so of gt.stationaryObjects) {
    w.writeBytesField(4, encodeStationaryObject(so));
  }
  for (const mo of gt.movingObjects) {
    w.writeBytesField(5, encodeMovingObject(mo));
  }
  for (const lane of gt.lanes) {
    w.writeBytesField(8, encodeLane(lane));
  }
  return w.finish();
}

/**
 * Decodes ASAM OSI 3.x protobuf wire bytes into an `OsiGroundTruth` message.
 */
export function decodeOsiGroundTruth(bytes: Uint8Array): OsiGroundTruth {
  const r = new ProtoReader(bytes);
  const gt: OsiGroundTruth = {
    movingObjects: [],
    stationaryObjects: [],
    lanes: [],
  };
  while (r.hasMore) {
    const tag = r.readVarintNumber();
    const field = tag >>> 3;
    const wire = tag & 0x07;
    if (wire === 2) {
      const sub = r.readBytes();
      if (field === 1) gt.version = decodeVersion(sub);
      else if (field === 2) gt.timestamp = decodeTimestamp(sub);
      else if (field === 3) gt.hostVehicleId = decodeIdentifier(sub);
      else if (field === 4) gt.stationaryObjects.push(decodeStationaryObject(sub));
      else if (field === 5) gt.movingObjects.push(decodeMovingObject(sub));
      else if (field === 8) gt.lanes.push(decodeLane(sub));
    } else {
      r.skipField(wire);
    }
  }
  return gt;
}

/**
 * Encodes an `OsiTrafficUpdate` message to ASAM OSI 3.x protobuf wire bytes.
 * Field tags: 1=version, 2=timestamp, 3=update (repeated MovingObject).
 */
export function encodeOsiTrafficUpdate(tu: OsiTrafficUpdate): Uint8Array {
  const w = new ProtoWriter(512);
  if (tu.version) w.writeBytesField(1, encodeVersion(tu.version));
  if (tu.timestamp) w.writeBytesField(2, encodeTimestamp(tu.timestamp));
  for (const mo of tu.update) {
    w.writeBytesField(3, encodeMovingObject(mo));
  }
  return w.finish();
}

/**
 * Decodes ASAM OSI 3.x protobuf wire bytes into an `OsiTrafficUpdate` message.
 */
export function decodeOsiTrafficUpdate(bytes: Uint8Array): OsiTrafficUpdate {
  const r = new ProtoReader(bytes);
  const tu: OsiTrafficUpdate = { update: [] };
  while (r.hasMore) {
    const tag = r.readVarintNumber();
    const field = tag >>> 3;
    const wire = tag & 0x07;
    if (wire === 2) {
      const sub = r.readBytes();
      if (field === 1) tu.version = decodeVersion(sub);
      else if (field === 2) tu.timestamp = decodeTimestamp(sub);
      else if (field === 3) tu.update.push(decodeMovingObject(sub));
    } else {
      r.skipField(wire);
    }
  }
  return tu;
}

/**
 * Encodes an array of `OsiGroundTruth` frames into a standard 4-byte little-endian
 * length-prefixed `.osi` binary trace buffer.
 */
export function encodeOsiTrace(frames: readonly OsiGroundTruth[]): Uint8Array {
  const encodedFrames = frames.map((f) => encodeOsiGroundTruth(f));
  let totalBytes = 0;
  for (const f of encodedFrames) totalBytes += 4 + f.length;

  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer);
  let pos = 0;
  for (const f of encodedFrames) {
    view.setUint32(pos, f.length, true);
    pos += 4;
    out.set(f, pos);
    pos += f.length;
  }
  return out;
}

/**
 * Decodes a 4-byte little-endian length-prefixed `.osi` binary trace buffer.
 */
export function decodeOsiTrace(buf: Uint8Array): { frames: OsiGroundTruth[]; parseErrors: OsiParseError[] } {
  const frames: OsiGroundTruth[] = [];
  const parseErrors: OsiParseError[] = [];
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let pos = 0;
  let frameIndex = 0;

  while (pos < buf.length) {
    if (pos + 4 > buf.length) {
      parseErrors.push({
        code: AsamOsiErrorCode.MALFORMED_WIRE_OR_JSON.code,
        message: AsamOsiErrorCode.MALFORMED_WIRE_OR_JSON.message(
          `truncated 4-byte frame length header at offset ${pos}`,
        ),
        frameIndex,
        offset: pos,
      });
      break;
    }

    const frameLen = view.getUint32(pos, true);
    pos += 4;
    if (frameLen === 0 || pos + frameLen > buf.length) {
      parseErrors.push({
        code: AsamOsiErrorCode.MALFORMED_WIRE_OR_JSON.code,
        message: AsamOsiErrorCode.MALFORMED_WIRE_OR_JSON.message(
          `invalid frame length ${frameLen} at offset ${pos - 4} (remaining ${buf.length - pos})`,
        ),
        frameIndex,
        offset: pos - 4,
      });
      break;
    }

    const slice = buf.subarray(pos, pos + frameLen);
    pos += frameLen;

    try {
      frames.push(decodeOsiGroundTruth(slice));
    } catch (err) {
      parseErrors.push({
        code: AsamOsiErrorCode.MALFORMED_WIRE_OR_JSON.code,
        message: AsamOsiErrorCode.MALFORMED_WIRE_OR_JSON.message(err instanceof Error ? err.message : String(err)),
        frameIndex,
        offset: pos - frameLen,
      });
    }
    frameIndex++;
  }

  return { frames, parseErrors };
}
