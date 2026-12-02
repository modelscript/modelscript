// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Pure TypeScript Little-Endian ROS 2 CDR Encoder / Decoder + JSON Fallback.
 *
 * Supports OMG CDR encapsulation header (`0x00 0x01 0x00 0x00`) and standard ROS 2 types:
 * - `std_msgs/msg/Float64`
 * - `geometry_msgs/msg/Twist`
 * - `geometry_msgs/msg/PoseStamped`
 * - `nav_msgs/msg/Odometry`
 */

import type { McapDecodedPose } from "../types.js";

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder("utf-8");

export interface RosTime {
  sec: number;
  nanosec: number;
}

export interface RosHeader {
  stamp: RosTime;
  frameId: string;
}

export interface RosVector3 {
  x: number;
  y: number;
  z: number;
}

export interface RosQuaternion {
  x: number;
  y: number;
  z: number;
  w: number;
}

export interface RosFloat64Msg {
  data: number;
}

export interface RosTwistMsg {
  linear: RosVector3;
  angular: RosVector3;
}

export interface RosPose {
  position: RosVector3;
  orientation: RosQuaternion;
}

export interface RosPoseStampedMsg {
  header: RosHeader;
  pose: RosPose;
}

export interface RosPoseWithCovariance {
  pose: RosPose;
  covariance: number[];
}

export interface RosTwistWithCovariance {
  twist: RosTwistMsg;
  covariance: number[];
}

export interface RosOdometryMsg {
  header: RosHeader;
  childFrameId: string;
  pose: RosPoseWithCovariance;
  twist: RosTwistWithCovariance;
}

export interface RosOdometryInput {
  header?:
    { stamp?: Partial<RosTime> | undefined; frameId?: string | undefined; frame_id?: string | undefined } | undefined;
  childFrameId?: string | undefined;
  child_frame_id?: string | undefined;
  pose:
    | RosPoseWithCovariance
    | {
        pose?: Partial<RosPose> | undefined;
        position?: Partial<RosVector3> | undefined;
        orientation?: Partial<RosQuaternion> | undefined;
        covariance?: readonly number[] | undefined;
      };
  twist:
    | RosTwistWithCovariance
    | {
        twist?: Partial<RosTwistMsg> | undefined;
        linear?: Partial<RosVector3> | undefined;
        angular?: Partial<RosVector3> | undefined;
        covariance?: readonly number[] | undefined;
      };
}

class CdrWriter {
  private buf: Uint8Array;
  private view: DataView;
  private pos = 4; // relative to buffer start; alignment is relative to offset 4

  constructor(initialCapacity = 256) {
    this.buf = new Uint8Array(initialCapacity);
    this.view = new DataView(this.buf.buffer);
    // OMG CDR Little-Endian encapsulation header: 0x00 0x01 0x00 0x00
    this.buf[0] = 0x00;
    this.buf[1] = 0x01;
    this.buf[2] = 0x00;
    this.buf[3] = 0x00;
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

  private align(n: number): void {
    const payloadPos = this.pos - 4;
    const rem = payloadPos % n;
    if (rem !== 0) {
      const pad = n - rem;
      this.ensure(pad);
      this.pos += pad;
    }
  }

  writeInt32(val: number): void {
    this.align(4);
    this.ensure(4);
    this.view.setInt32(this.pos, val | 0, true);
    this.pos += 4;
  }

  writeUint32(val: number): void {
    this.align(4);
    this.ensure(4);
    this.view.setUint32(this.pos, val >>> 0, true);
    this.pos += 4;
  }

  writeFloat64(val: number): void {
    this.align(8);
    this.ensure(8);
    this.view.setFloat64(this.pos, val, true);
    this.pos += 8;
  }

  writeString(str: string): void {
    const bytes = UTF8_ENCODER.encode(str);
    this.writeUint32(bytes.length + 1);
    this.ensure(bytes.length + 1);
    this.buf.set(bytes, this.pos);
    this.buf[this.pos + bytes.length] = 0;
    this.pos += bytes.length + 1;
  }

  writeFloat64Array(arr: readonly number[] | undefined, fixedLen: number): void {
    for (let i = 0; i < fixedLen; i++) {
      this.writeFloat64(arr && i < arr.length ? arr[i]! : 0);
    }
  }

  finish(): Uint8Array {
    return this.buf.slice(0, this.pos);
  }
}

class CdrReader {
  private readonly view: DataView;
  private pos: number;

  constructor(private readonly buf: Uint8Array) {
    if (buf.length < 4) {
      throw new Error("CDR buffer shorter than 4-byte encapsulation header");
    }
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    this.pos = 4;
  }

  private align(n: number): void {
    const payloadPos = this.pos - 4;
    const rem = payloadPos % n;
    if (rem !== 0) {
      this.pos += n - rem;
    }
  }

  private require(bytes: number): void {
    if (this.pos + bytes > this.buf.length) {
      throw new Error(`CDR read out of bounds at offset ${this.pos} (need ${bytes}, length ${this.buf.length})`);
    }
  }

  readInt32(): number {
    this.align(4);
    this.require(4);
    const val = this.view.getInt32(this.pos, true);
    this.pos += 4;
    return val;
  }

  readUint32(): number {
    this.align(4);
    this.require(4);
    const val = this.view.getUint32(this.pos, true);
    this.pos += 4;
    return val;
  }

  readFloat64(): number {
    this.align(8);
    this.require(8);
    const val = this.view.getFloat64(this.pos, true);
    this.pos += 8;
    return val;
  }

  readString(): string {
    const len = this.readUint32();
    if (len === 0) return "";
    this.require(len);
    const slice = this.buf.subarray(this.pos, this.pos + len);
    this.pos += len;
    const end = slice[slice.length - 1] === 0 ? slice.length - 1 : slice.length;
    return UTF8_DECODER.decode(slice.subarray(0, end));
  }

  readFloat64Array(fixedLen: number): number[] {
    const out: number[] = new Array<number>(fixedLen);
    for (let i = 0; i < fixedLen; i++) {
      out[i] = this.readFloat64();
    }
    return out;
  }
}

function writeHeader(
  w: CdrWriter,
  header?: { stamp?: Partial<RosTime> | undefined; frameId?: string | undefined; frame_id?: string | undefined },
): void {
  w.writeInt32(header?.stamp?.sec ?? 0);
  w.writeUint32(header?.stamp?.nanosec ?? 0);
  w.writeString(header?.frameId ?? header?.frame_id ?? "");
}

function readHeader(r: CdrReader): RosHeader {
  const sec = r.readInt32();
  const nanosec = r.readUint32();
  const frameId = r.readString();
  return { stamp: { sec, nanosec }, frameId };
}

function writeVector3(w: CdrWriter, v?: Partial<RosVector3>): void {
  w.writeFloat64(v?.x ?? 0);
  w.writeFloat64(v?.y ?? 0);
  w.writeFloat64(v?.z ?? 0);
}

function readVector3(r: CdrReader): RosVector3 {
  return { x: r.readFloat64(), y: r.readFloat64(), z: r.readFloat64() };
}

function writeQuaternion(w: CdrWriter, q?: Partial<RosQuaternion>): void {
  w.writeFloat64(q?.x ?? 0);
  w.writeFloat64(q?.y ?? 0);
  w.writeFloat64(q?.z ?? 0);
  w.writeFloat64(q?.w ?? 1);
}

function readQuaternion(r: CdrReader): RosQuaternion {
  return { x: r.readFloat64(), y: r.readFloat64(), z: r.readFloat64(), w: r.readFloat64() };
}

export function quaternionToYaw(q: Partial<RosQuaternion>): number {
  const x = q.x ?? 0;
  const y = q.y ?? 0;
  const z = q.z ?? 0;
  const w = q.w ?? 1;
  const sinyCosp = 2 * (w * z + x * y);
  const cosyCosp = 1 - 2 * (y * y + z * z);
  return Math.atan2(sinyCosp, cosyCosp);
}

export function yawToQuaternion(yaw: number): RosQuaternion {
  const half = yaw * 0.5;
  return { x: 0, y: 0, z: Math.sin(half), w: Math.cos(half) };
}

export function encodeCdrFloat64(msg: RosFloat64Msg | number): Uint8Array {
  const w = new CdrWriter(16);
  w.writeFloat64(typeof msg === "number" ? msg : msg.data);
  return w.finish();
}

export function decodeCdrFloat64(buf: Uint8Array): RosFloat64Msg {
  const r = new CdrReader(buf);
  return { data: r.readFloat64() };
}

export function encodeCdrTwist(msg: {
  linear?: Partial<RosVector3> | undefined;
  angular?: Partial<RosVector3> | undefined;
}): Uint8Array {
  const w = new CdrWriter(64);
  writeVector3(w, msg.linear);
  writeVector3(w, msg.angular);
  return w.finish();
}

export function decodeCdrTwist(buf: Uint8Array): RosTwistMsg {
  const r = new CdrReader(buf);
  return {
    linear: readVector3(r),
    angular: readVector3(r),
  };
}

export function encodeCdrPoseStamped(msg: {
  header?:
    { stamp?: Partial<RosTime> | undefined; frameId?: string | undefined; frame_id?: string | undefined } | undefined;
  pose: { position?: Partial<RosVector3> | undefined; orientation?: Partial<RosQuaternion> | undefined };
}): Uint8Array {
  const w = new CdrWriter(128);
  writeHeader(w, msg.header);
  writeVector3(w, msg.pose.position);
  writeQuaternion(w, msg.pose.orientation);
  return w.finish();
}

export function decodeCdrPoseStamped(buf: Uint8Array): RosPoseStampedMsg {
  const r = new CdrReader(buf);
  const header = readHeader(r);
  const position = readVector3(r);
  const orientation = readQuaternion(r);
  return { header, pose: { position, orientation } };
}

export function encodeCdrOdometry(msg: RosOdometryInput): Uint8Array {
  const w = new CdrWriter(768);
  writeHeader(w, msg.header);
  w.writeString(msg.childFrameId ?? msg.child_frame_id ?? "");

  const poseInner = "pose" in msg.pose && msg.pose.pose ? msg.pose.pose : msg.pose;
  const poseObj = poseInner as {
    position?: Partial<RosVector3> | undefined;
    orientation?: Partial<RosQuaternion> | undefined;
  };
  writeVector3(w, poseObj.position);
  writeQuaternion(w, poseObj.orientation);
  w.writeFloat64Array(msg.pose.covariance, 36);

  const twistInner = "twist" in msg.twist && msg.twist.twist ? msg.twist.twist : msg.twist;
  const twistObj = twistInner as {
    linear?: Partial<RosVector3> | undefined;
    angular?: Partial<RosVector3> | undefined;
  };
  writeVector3(w, twistObj.linear);
  writeVector3(w, twistObj.angular);
  w.writeFloat64Array(msg.twist.covariance, 36);

  return w.finish();
}

export function decodeCdrOdometry(buf: Uint8Array): RosOdometryMsg {
  const r = new CdrReader(buf);
  const header = readHeader(r);
  const childFrameId = r.readString();
  const position = readVector3(r);
  const orientation = readQuaternion(r);
  const poseCov = r.readFloat64Array(36);
  const linear = readVector3(r);
  const angular = readVector3(r);
  const twistCov = r.readFloat64Array(36);
  return {
    header,
    childFrameId,
    pose: { pose: { position, orientation }, covariance: poseCov },
    twist: { twist: { linear, angular }, covariance: twistCov },
  };
}

export function normalizeSchemaName(schemaName: string): string {
  return schemaName.trim().replace(/^\/+/, "");
}

export function decodeMcapMessagePayload(schemaName: string, messageEncoding: string, data: Uint8Array): unknown {
  const enc = messageEncoding.trim().toLowerCase();
  if (enc === "json" || enc === "application/json") {
    return JSON.parse(UTF8_DECODER.decode(data)) as unknown;
  }

  if (enc !== "cdr" && enc !== "ros2msg" && enc !== "") {
    return null;
  }

  const normalized = normalizeSchemaName(schemaName);
  switch (normalized) {
    case "std_msgs/msg/Float64":
    case "std_msgs/Float64":
      return decodeCdrFloat64(data);
    case "geometry_msgs/msg/Twist":
    case "geometry_msgs/Twist":
      return decodeCdrTwist(data);
    case "geometry_msgs/msg/PoseStamped":
    case "geometry_msgs/PoseStamped":
      return decodeCdrPoseStamped(data);
    case "nav_msgs/msg/Odometry":
    case "nav_msgs/Odometry":
      return decodeCdrOdometry(data);
    default:
      return null;
  }
}

export function encodeMcapMessagePayload(schemaName: string, messageEncoding: string, payload: unknown): Uint8Array {
  const enc = messageEncoding.trim().toLowerCase();
  if (enc === "json" || enc === "application/json") {
    return UTF8_ENCODER.encode(JSON.stringify(payload));
  }

  const normalized = normalizeSchemaName(schemaName);
  switch (normalized) {
    case "std_msgs/msg/Float64":
    case "std_msgs/Float64":
      return encodeCdrFloat64(payload as RosFloat64Msg | number);
    case "geometry_msgs/msg/Twist":
    case "geometry_msgs/Twist":
      return encodeCdrTwist(payload as RosTwistMsg);
    case "geometry_msgs/msg/PoseStamped":
    case "geometry_msgs/PoseStamped":
      return encodeCdrPoseStamped(payload as RosPoseStampedMsg);
    case "nav_msgs/msg/Odometry":
    case "nav_msgs/Odometry":
      return encodeCdrOdometry(payload as RosOdometryInput);
    default:
      throw new Error(`Unsupported CDR schema '${schemaName}'`);
  }
}

export function extractPoseFromDecoded(decoded: unknown): McapDecodedPose | null {
  if (!decoded || typeof decoded !== "object") return null;
  const obj = decoded as Record<string, unknown>;

  // nav_msgs/msg/Odometry
  if (obj["pose"] && typeof obj["pose"] === "object" && obj["twist"] && typeof obj["twist"] === "object") {
    const poseOuter = obj["pose"] as Record<string, unknown>;
    const poseInner = (poseOuter["pose"] ?? poseOuter) as Record<string, unknown>;
    const pos = (poseInner["position"] ?? {}) as Partial<RosVector3>;
    const ori = (poseInner["orientation"] ?? {}) as Partial<RosQuaternion>;

    const twistOuter = obj["twist"] as Record<string, unknown>;
    const twistInner = (twistOuter["twist"] ?? twistOuter) as Record<string, unknown>;
    const lin = (twistInner["linear"] ?? {}) as Partial<RosVector3>;

    const vx = lin.x ?? 0;
    const vy = lin.y ?? 0;
    return {
      x: pos.x ?? 0,
      y: pos.y ?? 0,
      z: pos.z ?? 0,
      yaw: quaternionToYaw(ori),
      vx,
      vy,
      speed: Math.hypot(vx, vy),
    };
  }

  // geometry_msgs/msg/PoseStamped
  if (obj["pose"] && typeof obj["pose"] === "object") {
    const poseInner = obj["pose"] as Record<string, unknown>;
    const pos = (poseInner["position"] ?? {}) as Partial<RosVector3>;
    const ori = (poseInner["orientation"] ?? {}) as Partial<RosQuaternion>;
    return {
      x: pos.x ?? 0,
      y: pos.y ?? 0,
      z: pos.z ?? 0,
      yaw: quaternionToYaw(ori),
      vx: 0,
      vy: 0,
      speed: 0,
    };
  }

  // geometry_msgs/msg/Twist
  if (obj["linear"] && typeof obj["linear"] === "object") {
    const lin = obj["linear"] as Partial<RosVector3>;
    const vx = lin.x ?? 0;
    const vy = lin.y ?? 0;
    return {
      x: 0,
      y: 0,
      z: 0,
      yaw: 0,
      vx,
      vy,
      speed: Math.hypot(vx, vy),
    };
  }

  // Flat JSON pose/kinematic object
  if (
    typeof obj["x"] === "number" ||
    typeof obj["y"] === "number" ||
    typeof obj["speed"] === "number" ||
    typeof obj["vx"] === "number"
  ) {
    const vx = typeof obj["vx"] === "number" ? obj["vx"] : 0;
    const vy = typeof obj["vy"] === "number" ? obj["vy"] : 0;
    const speed = typeof obj["speed"] === "number" ? obj["speed"] : Math.hypot(vx, vy);
    return {
      x: typeof obj["x"] === "number" ? obj["x"] : 0,
      y: typeof obj["y"] === "number" ? obj["y"] : 0,
      z: typeof obj["z"] === "number" ? obj["z"] : 0,
      yaw: typeof obj["yaw"] === "number" ? obj["yaw"] : 0,
      vx,
      vy,
      speed,
    };
  }

  return null;
}

export function collectNonFiniteFields(
  value: unknown,
  prefix = "",
  out: Array<{ path: string; value: number }> = [],
): Array<{ path: string; value: number }> {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      out.push({ path: prefix || "value", value });
    }
    return out;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      collectNonFiniteFields(value[i], `${prefix}[${i}]`, out);
    }
    return out;
  }
  if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const nextPath = prefix ? `${prefix}.${k}` : k;
      collectNonFiniteFields(v, nextPath, out);
    }
  }
  return out;
}
