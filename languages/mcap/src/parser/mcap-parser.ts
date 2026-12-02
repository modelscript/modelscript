// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Pure TypeScript MCAP v0 Binary Reader, TrajectoryTrace Extractor,
 * and ASAM OpenSCENARIO (.xosc) Scenario Miner.
 */

import { parseOpenScenario } from "@modelscript/openscenario";
import type { TrajectoryTrace } from "@modelscript/runtime";
import { gunzipSync, inflateSync } from "node:zlib";
import { McapErrorCode } from "../errors.js";
import type {
  McapChannel,
  McapChunk,
  McapDocument,
  McapExtractedScenario,
  McapHeader,
  McapMessage,
  McapParseError,
  McapScenarioExtractionOptions,
  McapSchema,
  McapStatistics,
  McapTopicMap,
} from "../types.js";
import { decodeMcapMessagePayload, extractPoseFromDecoded } from "./cdr-codec.js";

export const MCAP_MAGIC = new Uint8Array([0x89, 0x4d, 0x43, 0x41, 0x50, 0x30, 0x0d, 0x0a]);

export const McapOpcode = {
  HEADER: 0x01,
  FOOTER: 0x02,
  SCHEMA: 0x03,
  CHANNEL: 0x04,
  MESSAGE: 0x05,
  CHUNK: 0x06,
  MESSAGE_INDEX: 0x07,
  CHUNK_INDEX: 0x08,
  ATTACHMENT: 0x09,
  ATTACHMENT_INDEX: 0x0a,
  STATISTICS: 0x0b,
  METADATA: 0x0c,
  METADATA_INDEX: 0x0d,
  SUMMARY_OFFSET: 0x0e,
  DATA_END: 0x0f,
} as const;

const UTF8_DECODER = new TextDecoder("utf-8");

function hasMagicAt(buf: Uint8Array, offset: number): boolean {
  if (offset < 0 || offset + MCAP_MAGIC.length > buf.length) return false;
  for (let i = 0; i < MCAP_MAGIC.length; i++) {
    if (buf[offset + i] !== MCAP_MAGIC[i]) return false;
  }
  return true;
}

class BinaryReader {
  private readonly view: DataView;
  public pos: number;

  constructor(
    public readonly buf: Uint8Array,
    start = 0,
    public readonly end = buf.length,
  ) {
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    this.pos = start;
  }

  get remaining(): number {
    return this.end - this.pos;
  }

  readUint8(): number {
    if (this.pos + 1 > this.end) throw new Error("Unexpected EOF reading uint8");
    return this.buf[this.pos++]!;
  }

  readUint16(): number {
    if (this.pos + 2 > this.end) throw new Error("Unexpected EOF reading uint16");
    const v = this.view.getUint16(this.pos, true);
    this.pos += 2;
    return v;
  }

  readUint32(): number {
    if (this.pos + 4 > this.end) throw new Error("Unexpected EOF reading uint32");
    const v = this.view.getUint32(this.pos, true);
    this.pos += 4;
    return v;
  }

  readUint64(): bigint {
    if (this.pos + 8 > this.end) throw new Error("Unexpected EOF reading uint64");
    const v = this.view.getBigUint64(this.pos, true);
    this.pos += 8;
    return v;
  }

  readBytes(length: number): Uint8Array {
    if (length < 0 || this.pos + length > this.end) {
      throw new Error(`Unexpected EOF reading ${length} bytes`);
    }
    const slice = this.buf.slice(this.pos, this.pos + length);
    this.pos += length;
    return slice;
  }

  readString(): string {
    const len = this.readUint32();
    if (len > this.remaining) {
      throw new Error(`String length ${len} exceeds remaining record bytes (${this.remaining})`);
    }
    const str = UTF8_DECODER.decode(this.buf.subarray(this.pos, this.pos + len));
    this.pos += len;
    return str;
  }

  readStringMap(): Record<string, string> {
    const mapBytes = this.readUint32();
    if (mapBytes > this.remaining) {
      throw new Error(`Map byte length ${mapBytes} exceeds remaining record bytes (${this.remaining})`);
    }
    const endPos = this.pos + mapBytes;
    const out: Record<string, string> = {};
    while (this.pos < endPos) {
      const k = this.readString();
      const v = this.readString();
      out[k] = v;
    }
    return out;
  }
}

interface ParseContext {
  header: McapHeader;
  headerSeen: boolean;
  footerSeen: boolean;
  schemas: Map<number, McapSchema>;
  channels: Map<number, McapChannel>;
  messages: McapMessage[];
  chunks: McapChunk[];
  statistics: McapStatistics | undefined;
  parseErrors: McapParseError[];
}

function parseRecordStream(
  buf: Uint8Array,
  startOffset: number,
  endOffset: number,
  ctx: ParseContext,
  allowFooter: boolean,
): void {
  const reader = new BinaryReader(buf, startOffset, endOffset);
  while (reader.remaining > 0) {
    const recordOffset = reader.pos;
    if (reader.remaining < 9) {
      ctx.parseErrors.push({
        code: McapErrorCode.TRUNCATED_RECORD.code,
        message: McapErrorCode.TRUNCATED_RECORD.message(
          `only ${reader.remaining} bytes remaining at offset ${recordOffset} before record header`,
        ),
        offset: recordOffset,
      });
      break;
    }

    const opcode = reader.readUint8();
    const recordLenBig = reader.readUint64();
    if (recordLenBig > BigInt(reader.remaining)) {
      ctx.parseErrors.push({
        code: McapErrorCode.TRUNCATED_RECORD.code,
        message: McapErrorCode.TRUNCATED_RECORD.message(
          `record opcode 0x${opcode.toString(16)} at offset ${recordOffset} declares length ${recordLenBig} > remaining ${reader.remaining}`,
        ),
        offset: recordOffset,
      });
      break;
    }

    const recordLen = Number(recordLenBig);
    const contentStart = reader.pos;
    const contentEnd = contentStart + recordLen;
    const rec = new BinaryReader(buf, contentStart, contentEnd);

    try {
      switch (opcode) {
        case McapOpcode.HEADER: {
          const profile = rec.readString();
          const library = rec.readString();
          ctx.header = { profile, library };
          ctx.headerSeen = true;
          break;
        }
        case McapOpcode.FOOTER: {
          rec.readUint64(); // summaryStart
          rec.readUint64(); // summaryOffsetStart
          rec.readUint32(); // summaryCrc
          ctx.footerSeen = true;
          break;
        }
        case McapOpcode.SCHEMA: {
          const id = rec.readUint16();
          const name = rec.readString();
          const encoding = rec.readString();
          const dataLen = rec.readUint32();
          const data = rec.readBytes(dataLen);
          ctx.schemas.set(id, { id, name, encoding, data });
          break;
        }
        case McapOpcode.CHANNEL: {
          const id = rec.readUint16();
          const schemaId = rec.readUint16();
          const topic = rec.readString();
          const messageEncoding = rec.readString();
          const metadata = rec.readStringMap();
          ctx.channels.set(id, { id, schemaId, topic, messageEncoding, metadata });
          break;
        }
        case McapOpcode.MESSAGE: {
          const channelId = rec.readUint16();
          const sequence = rec.readUint32();
          const logTime = rec.readUint64();
          const publishTime = rec.readUint64();
          const data = rec.readBytes(rec.remaining);
          ctx.messages.push({ channelId, sequence, logTime, publishTime, data });
          break;
        }
        case McapOpcode.CHUNK: {
          const messageStartTime = rec.readUint64();
          const messageEndTime = rec.readUint64();
          const uncompressedSize = rec.readUint64();
          const uncompressedCrc = rec.readUint32();
          const compression = rec.readString();
          const recordsLenBig = rec.readUint64();
          if (recordsLenBig > BigInt(rec.remaining)) {
            throw new Error(`Chunk records length ${recordsLenBig} exceeds chunk record payload`);
          }
          const compressedBytes = rec.readBytes(Number(recordsLenBig));
          ctx.chunks.push({
            messageStartTime,
            messageEndTime,
            compression,
            uncompressedSize,
            uncompressedCrc,
          });

          const compNorm = compression.trim().toLowerCase();
          if (compNorm === "") {
            parseRecordStream(compressedBytes, 0, compressedBytes.length, ctx, false);
          } else if (compNorm === "zlib") {
            const decompressed = new Uint8Array(inflateSync(compressedBytes));
            parseRecordStream(decompressed, 0, decompressed.length, ctx, false);
          } else if (compNorm === "gzip") {
            const decompressed = new Uint8Array(gunzipSync(compressedBytes));
            parseRecordStream(decompressed, 0, decompressed.length, ctx, false);
          } else {
            ctx.parseErrors.push({
              code: McapErrorCode.UNSUPPORTED_COMPRESSION.code,
              message: McapErrorCode.UNSUPPORTED_COMPRESSION.message(compression),
              offset: recordOffset,
            });
          }
          break;
        }
        case McapOpcode.STATISTICS: {
          const messageCount = rec.readUint64();
          const schemaCount = rec.readUint16();
          const channelCount = rec.readUint32();
          const attachmentCount = rec.readUint32();
          const metadataCount = rec.readUint32();
          const chunkCount = rec.readUint32();
          const messageStartTime = rec.readUint64();
          const messageEndTime = rec.readUint64();
          const mapByteLen = rec.readUint32();
          const mapEnd = rec.pos + mapByteLen;
          const channelMessageCounts: Record<number, bigint> = {};
          while (rec.pos < mapEnd && rec.remaining >= 10) {
            const chId = rec.readUint16();
            const count = rec.readUint64();
            channelMessageCounts[chId] = count;
          }
          ctx.statistics = {
            messageCount,
            schemaCount,
            channelCount,
            attachmentCount,
            metadataCount,
            chunkCount,
            messageStartTime,
            messageEndTime,
            channelMessageCounts,
          };
          break;
        }
        case McapOpcode.DATA_END:
        case McapOpcode.MESSAGE_INDEX:
        case McapOpcode.CHUNK_INDEX:
        case McapOpcode.ATTACHMENT:
        case McapOpcode.ATTACHMENT_INDEX:
        case McapOpcode.METADATA:
        case McapOpcode.METADATA_INDEX:
        case McapOpcode.SUMMARY_OFFSET:
          break;
        default:
          break;
      }
    } catch (err) {
      ctx.parseErrors.push({
        code: McapErrorCode.TRUNCATED_RECORD.code,
        message: McapErrorCode.TRUNCATED_RECORD.message(err instanceof Error ? err.message : String(err)),
        offset: recordOffset,
      });
    }

    reader.pos = contentEnd;
    if (allowFooter && opcode === McapOpcode.FOOTER) {
      break;
    }
  }
}

/**
 * Parses an MCAP v0 binary recording into an `McapDocument`.
 */
export function parseMcap(buffer: Uint8Array): McapDocument {
  const ctx: ParseContext = {
    header: { profile: "", library: "" },
    headerSeen: false,
    footerSeen: false,
    schemas: new Map(),
    channels: new Map(),
    messages: [],
    chunks: [],
    statistics: undefined,
    parseErrors: [],
  };

  if (buffer.length < MCAP_MAGIC.length * 2) {
    ctx.parseErrors.push({
      code: McapErrorCode.INVALID_MAGIC.code,
      message: McapErrorCode.INVALID_MAGIC.message(`buffer too short (${buffer.length} bytes)`),
      offset: 0,
    });
    return {
      header: ctx.header,
      schemas: ctx.schemas,
      channels: ctx.channels,
      messages: ctx.messages,
      chunks: ctx.chunks,
      statistics: ctx.statistics,
      parseErrors: ctx.parseErrors,
    };
  }

  if (!hasMagicAt(buffer, 0)) {
    ctx.parseErrors.push({
      code: McapErrorCode.INVALID_MAGIC.code,
      message: McapErrorCode.INVALID_MAGIC.message("missing leading \\x89MCAP0\\r\\n magic bytes"),
      offset: 0,
    });
    return {
      header: ctx.header,
      schemas: ctx.schemas,
      channels: ctx.channels,
      messages: ctx.messages,
      chunks: ctx.chunks,
      statistics: ctx.statistics,
      parseErrors: ctx.parseErrors,
    };
  }

  const hasFooterMagic = hasMagicAt(buffer, buffer.length - MCAP_MAGIC.length);
  if (!hasFooterMagic) {
    ctx.parseErrors.push({
      code: McapErrorCode.INVALID_MAGIC.code,
      message: McapErrorCode.INVALID_MAGIC.message("missing trailing \\x89MCAP0\\r\\n footer magic bytes"),
      offset: buffer.length - MCAP_MAGIC.length,
    });
  }

  const streamEnd = hasFooterMagic ? buffer.length - MCAP_MAGIC.length : buffer.length;
  parseRecordStream(buffer, MCAP_MAGIC.length, streamEnd, ctx, true);

  return {
    header: ctx.header,
    schemas: ctx.schemas,
    channels: ctx.channels,
    messages: ctx.messages,
    chunks: ctx.chunks,
    statistics: ctx.statistics,
    parseErrors: ctx.parseErrors,
  };
}

/**
 * Decodes a single `McapMessage` payload using its channel encoding and schema.
 */
export function decodeMcapMessage(doc: McapDocument, msg: McapMessage): unknown {
  const ch = doc.channels.get(msg.channelId);
  if (!ch) return null;
  const schema = ch.schemaId !== 0 ? doc.schemas.get(ch.schemaId) : undefined;
  return decodeMcapMessagePayload(schema?.name ?? "", ch.messageEncoding, msg.data);
}

function interpolateSeries(samples: Array<{ t: number; v: number }>, grid: Float64Array): Float64Array {
  const out = new Float64Array(grid.length);
  if (samples.length === 0) return out;
  if (samples.length === 1) {
    out.fill(samples[0]!.v);
    return out;
  }

  let idx = 0;
  for (let i = 0; i < grid.length; i++) {
    const t = grid[i]!;
    if (t <= samples[0]!.t) {
      out[i] = samples[0]!.v;
      continue;
    }
    if (t >= samples[samples.length - 1]!.t) {
      out[i] = samples[samples.length - 1]!.v;
      continue;
    }
    while (idx + 1 < samples.length && samples[idx + 1]!.t < t) {
      idx++;
    }
    const a = samples[idx]!;
    const b = samples[idx + 1]!;
    const dt = b.t - a.t;
    if (dt <= 1e-12) {
      out[i] = a.v;
    } else {
      out[i] = a.v + ((t - a.t) / dt) * (b.v - a.v);
    }
  }
  return out;
}

function flattenNumericSignals(decoded: unknown, prefix: string, out: Array<{ name: string; value: number }>): void {
  if (decoded === null || decoded === undefined) return;
  if (typeof decoded === "number") {
    if (Number.isFinite(decoded)) out.push({ name: prefix, value: decoded });
    return;
  }
  if (typeof decoded !== "object" || Array.isArray(decoded)) return;

  const obj = decoded as Record<string, unknown>;
  // std_msgs/msg/Float64
  if (typeof obj["data"] === "number" && Object.keys(obj).length === 1) {
    if (Number.isFinite(obj["data"])) out.push({ name: prefix, value: obj["data"] });
    return;
  }

  const pose = extractPoseFromDecoded(decoded);
  if (pose) {
    if ("pose" in obj || "linear" in obj) {
      if ("pose" in obj) {
        out.push(
          { name: `${prefix}.x`, value: pose.x },
          { name: `${prefix}.y`, value: pose.y },
          { name: `${prefix}.z`, value: pose.z },
          { name: `${prefix}.yaw`, value: pose.yaw },
        );
      }
      if ("twist" in obj || "linear" in obj) {
        out.push(
          { name: `${prefix}.vx`, value: pose.vx },
          { name: `${prefix}.vy`, value: pose.vy },
          { name: `${prefix}.speed`, value: pose.speed },
        );
      }
      return;
    }
  }

  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === "number" && Number.isFinite(v)) {
      out.push({ name: `${prefix}.${k}`, value: v });
    } else if (v !== null && typeof v === "object" && !Array.isArray(v)) {
      flattenNumericSignals(v, `${prefix}.${k}`, out);
    }
  }
}

/**
 * Converts numeric / odometry / twist MCAP topics into `@modelscript/runtime` `TrajectoryTrace`
 * (`Float64Array` time in seconds + named signal arrays) for `StlMonitor` and `computeSimToRealDiff`.
 */
export function extractTrajectoryTrace(doc: McapDocument, topicMap?: McapTopicMap): TrajectoryTrace {
  let allowedTopics: Set<string> | null = null;
  let renameMap: Record<string, string> = {};
  let relativeTime = true;

  if (topicMap !== undefined) {
    if (Array.isArray(topicMap)) {
      allowedTopics = new Set(topicMap);
    } else if (typeof topicMap === "object") {
      const maybeOpts = topicMap as {
        topics?: Record<string, string> | readonly string[] | undefined;
        relativeTime?: boolean | undefined;
      };
      if ("topics" in maybeOpts || "relativeTime" in maybeOpts) {
        if (maybeOpts.relativeTime !== undefined) relativeTime = maybeOpts.relativeTime;
        if (Array.isArray(maybeOpts.topics)) {
          allowedTopics = new Set(maybeOpts.topics);
        } else if (maybeOpts.topics && typeof maybeOpts.topics === "object") {
          renameMap = maybeOpts.topics as Record<string, string>;
          allowedTopics = new Set(Object.keys(renameMap));
        }
      } else {
        renameMap = topicMap as Record<string, string>;
        allowedTopics = new Set(Object.keys(renameMap));
      }
    }
  }

  const relevantMessages = doc.messages.filter((m) => {
    const ch = doc.channels.get(m.channelId);
    if (!ch) return false;
    if (allowedTopics !== null && !allowedTopics.has(ch.topic)) return false;
    return true;
  });

  if (relevantMessages.length === 0) {
    return { time: new Float64Array(0), signals: {} };
  }

  let t0 = relevantMessages[0]!.logTime;
  for (const m of relevantMessages) {
    if (m.logTime < t0) t0 = m.logTime;
  }
  const baseNs = relativeTime ? t0 : 0n;

  const seriesBySignal = new Map<string, Array<{ t: number; v: number }>>();
  const uniqueTimes = new Set<number>();

  for (const m of relevantMessages) {
    const ch = doc.channels.get(m.channelId);
    if (!ch) continue;
    let decoded: unknown;
    try {
      decoded = decodeMcapMessage(doc, m);
    } catch {
      continue;
    }
    if (decoded === null || decoded === undefined) continue;

    const prefix = renameMap[ch.topic] ?? ch.topic;
    const pairs: Array<{ name: string; value: number }> = [];
    flattenNumericSignals(decoded, prefix, pairs);
    if (pairs.length === 0) continue;

    const tSec = Number(m.logTime - baseNs) / 1e9;
    uniqueTimes.add(tSec);

    for (const pair of pairs) {
      let arr = seriesBySignal.get(pair.name);
      if (!arr) {
        arr = [];
        seriesBySignal.set(pair.name, arr);
      }
      arr.push({ t: tSec, v: pair.value });
    }
  }

  if (uniqueTimes.size === 0 || seriesBySignal.size === 0) {
    return { time: new Float64Array(0), signals: {} };
  }

  const sortedTimes = Array.from(uniqueTimes).sort((a, b) => a - b);
  const time = Float64Array.from(sortedTimes);
  const signals: Record<string, Float64Array> = {};

  for (const [name, samples] of seriesBySignal.entries()) {
    samples.sort((a, b) => a.t - b.t);
    signals[name] = interpolateSeries(samples, time);
  }

  return { time, signals };
}

interface ActorSample {
  t: number;
  x: number;
  y: number;
  z: number;
  yaw: number;
  vx: number;
  vy: number;
  speed: number;
  hasExplicitSpeed: boolean;
}

function escapeXml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function sanitizeActorName(raw: string, fallback: string): string {
  const cleaned = raw.replace(/^\/+/, "").replace(/[^a-zA-Z0-9_]/g, "_");
  if (!cleaned) return fallback;
  return /^[0-9]/.test(cleaned) ? `_${cleaned}` : cleaned;
}

function collectActorTracksFromMcap(
  doc: McapDocument,
  options?: McapScenarioExtractionOptions,
): { actors: Map<string, ActorSample[]>; egoName: string; minT: number; maxT: number } {
  const egoName = options?.egoName ?? "Ego";
  const egoTopicOpt = options?.egoTopic;
  const actorTopicsOpt = options?.actorTopics ?? {};

  let t0: bigint | null = null;
  for (const m of doc.messages) {
    if (t0 === null || m.logTime < t0) t0 = m.logTime;
  }
  const baseNs = t0 ?? 0n;

  const rawActors = new Map<string, ActorSample[]>();

  const pushSample = (name: string, sample: ActorSample): void => {
    let arr = rawActors.get(name);
    if (!arr) {
      arr = [];
      rawActors.set(name, arr);
    }
    arr.push(sample);
  };

  for (const m of doc.messages) {
    const ch = doc.channels.get(m.channelId);
    if (!ch) continue;
    let decoded: unknown;
    try {
      decoded = decodeMcapMessage(doc, m);
    } catch {
      continue;
    }
    if (!decoded || typeof decoded !== "object") continue;

    const tSec = Number(m.logTime - baseNs) / 1e9;
    const obj = decoded as Record<string, unknown>;

    // JSON array of tracked actors, e.g. { objects: [...] } or { tracks: [...] } or { actors: [...] }
    const trackList = (obj["objects"] ?? obj["tracks"] ?? obj["actors"]) as unknown;
    if (Array.isArray(trackList)) {
      for (let i = 0; i < trackList.length; i++) {
        const item = trackList[i];
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        const pose = extractPoseFromDecoded(rec);
        if (!pose) continue;
        const itemName = sanitizeActorName(String(rec["name"] ?? rec["id"] ?? `Actor_${i + 1}`), `Actor_${i + 1}`);
        const hasVel = typeof rec["vx"] === "number" || typeof rec["speed"] === "number";
        pushSample(itemName, { t: tSec, ...pose, hasExplicitSpeed: hasVel });
      }
      continue;
    }

    const pose = extractPoseFromDecoded(decoded);
    if (!pose) continue;

    let actorName: string;
    if (egoTopicOpt && ch.topic === egoTopicOpt) {
      actorName = egoName;
    } else if (actorTopicsOpt[ch.topic]) {
      actorName = actorTopicsOpt[ch.topic]!;
    } else if (!egoTopicOpt && /(^|\/)(ego|host)(\/|$)/i.test(ch.topic)) {
      actorName = egoName;
    } else if (!egoTopicOpt && (ch.topic === "/odom" || ch.topic === "/pose")) {
      actorName = egoName;
    } else {
      const stripped = ch.topic.replace(/\/(odom|odometry|pose|state|twist)$/i, "");
      actorName = sanitizeActorName(stripped || ch.topic, "Actor");
    }

    const hasVel =
      "twist" in obj || "linear" in obj || typeof obj["vx"] === "number" || typeof obj["speed"] === "number";
    pushSample(actorName, { t: tSec, ...pose, hasExplicitSpeed: hasVel });
  }

  // If no explicit Ego matched, promote the first actor to egoName
  if (!rawActors.has(egoName) && rawActors.size > 0) {
    const firstKey = rawActors.keys().next().value;
    if (firstKey !== undefined) {
      const firstSamples = rawActors.get(firstKey)!;
      rawActors.delete(firstKey);
      rawActors.set(egoName, firstSamples);
    }
  }

  let globalMinT = Infinity;
  let globalMaxT = -Infinity;

  const startOpt = options?.startTimeSec;
  const endOpt = options?.endTimeSec;
  const filteredActors = new Map<string, ActorSample[]>();

  for (const [name, samples] of rawActors.entries()) {
    samples.sort((a, b) => a.t - b.t);
    // Derive speed from finite differences if missing explicit velocity
    for (let i = 0; i < samples.length; i++) {
      const cur = samples[i]!;
      if (!cur.hasExplicitSpeed) {
        if (i + 1 < samples.length) {
          const nxt = samples[i + 1]!;
          const dt = nxt.t - cur.t;
          if (dt > 1e-6) {
            cur.vx = (nxt.x - cur.x) / dt;
            cur.vy = (nxt.y - cur.y) / dt;
            cur.speed = Math.hypot(cur.vx, cur.vy);
          }
        } else if (i > 0) {
          const prev = samples[i - 1]!;
          const dt = cur.t - prev.t;
          if (dt > 1e-6) {
            cur.vx = (cur.x - prev.x) / dt;
            cur.vy = (cur.y - prev.y) / dt;
            cur.speed = Math.hypot(cur.vx, cur.vy);
          }
        }
      }
    }

    const windowed = samples.filter((s) => {
      if (startOpt !== undefined && s.t < startOpt - 1e-9) return false;
      if (endOpt !== undefined && s.t > endOpt + 1e-9) return false;
      return true;
    });

    if (windowed.length > 0) {
      filteredActors.set(name, windowed);
      for (const s of windowed) {
        if (s.t < globalMinT) globalMinT = s.t;
        if (s.t > globalMaxT) globalMaxT = s.t;
      }
    }
  }

  return {
    actors: filteredActors,
    egoName,
    minT: Number.isFinite(globalMinT) ? globalMinT : 0,
    maxT: Number.isFinite(globalMaxT) ? globalMaxT : 0,
  };
}

function buildSpeedEventsForActor(
  actorName: string,
  samples: ActorSample[],
  tOffset: number,
): Array<{ name: string; triggerTime: number; targetSpeed: number; rate: number }> {
  const events: Array<{ name: string; triggerTime: number; targetSpeed: number; rate: number }> = [];
  if (samples.length < 2) return events;

  let lastTargetSpeed = samples[0]!.speed;
  let lastTriggerTime = samples[0]!.t - tOffset;
  let eventIdx = 1;

  for (let i = 1; i < samples.length; i++) {
    const s = samples[i]!;
    const tRel = Math.max(0, s.t - tOffset);
    const dv = s.speed - lastTargetSpeed;
    const dtSinceLast = tRel - lastTriggerTime;
    if (Math.abs(dv) >= 0.5 && dtSinceLast >= 0.05) {
      const rate = Math.max(0.1, Math.min(10.0, Math.abs(dv) / Math.max(0.1, dtSinceLast)));
      events.push({
        name: `${actorName}_SpeedEvent_${eventIdx++}`,
        triggerTime: Number(tRel.toFixed(4)),
        targetSpeed: Number(s.speed.toFixed(4)),
        rate: Number(rate.toFixed(4)),
      });
      lastTargetSpeed = s.speed;
      lastTriggerTime = tRel;
    }
  }

  return events;
}

/**
 * Mines ego + surrounding actor trajectories from an `McapDocument` over `[startTimeSec, endTimeSec]`
 * and synthesizes a valid ASAM OpenSCENARIO `.xosc` string + parsed `OpenScenarioDocument`.
 */
export function extractScenarioFromMcap(
  doc: McapDocument,
  options?: McapScenarioExtractionOptions,
): McapExtractedScenario {
  const { actors, egoName, minT, maxT } = collectActorTracksFromMcap(doc, options);
  const startTimeSec = options?.startTimeSec ?? minT;
  const endTimeSec = options?.endTimeSec ?? maxT;

  const actorNames = Array.from(actors.keys());
  // Ensure Ego appears first
  actorNames.sort((a, b) => (a === egoName ? -1 : b === egoName ? 1 : a.localeCompare(b)));

  const description = escapeXml(options?.scenarioDescription ?? "Scenario mined from MCAP recording");
  const author = escapeXml(options?.author ?? "ModelScript MCAP Extractor");
  const dateIso = new Date().toISOString();

  const lines: string[] = [];
  lines.push(`<?xml version="1.0" encoding="UTF-8"?>`);
  lines.push(`<OpenSCENARIO>`);
  lines.push(
    `  <FileHeader revMajor="1" revMinor="2" date="${dateIso}" description="${description}" author="${author}"/>`,
  );
  lines.push(`  <Entities>`);
  for (const name of actorNames) {
    const esc = escapeXml(name);
    lines.push(`    <ScenarioObject name="${esc}">`);
    lines.push(`      <Vehicle name="${esc}" vehicleCategory="car">`);
    lines.push(`        <BoundingBox>`);
    lines.push(`          <Center x="1.5" y="0.0" z="0.75"/>`);
    lines.push(`          <Dimensions width="2.0" length="4.5" height="1.5"/>`);
    lines.push(`        </BoundingBox>`);
    lines.push(`        <Performance maxSpeed="60.0" maxAcceleration="5.0" maxDeceleration="8.0"/>`);
    lines.push(`      </Vehicle>`);
    lines.push(`    </ScenarioObject>`);
  }
  lines.push(`  </Entities>`);
  lines.push(`  <Storyboard>`);
  lines.push(`    <Init>`);
  lines.push(`      <Actions>`);
  for (const name of actorNames) {
    const samples = actors.get(name)!;
    const s0 = samples[0]!;
    const esc = escapeXml(name);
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
  lines.push(`    <Story name="MinedMcapStory">`);
  lines.push(`      <Act name="MinedMcapAct">`);

  let hasAnyManeuverGroup = false;
  for (const name of actorNames) {
    const samples = actors.get(name)!;
    const events = buildSpeedEventsForActor(name, samples, startTimeSec);
    if (events.length === 0) continue;
    hasAnyManeuverGroup = true;
    const esc = escapeXml(name);
    lines.push(`        <ManeuverGroup maximumExecutionCount="1" name="MG_${esc}">`);
    lines.push(`          <Actors selectTriggeringEntities="false"><EntityRef entityRef="${esc}"/></Actors>`);
    lines.push(`          <Maneuver name="Maneuver_${esc}">`);
    for (const ev of events) {
      lines.push(`            <Event name="${escapeXml(ev.name)}" priority="overwrite" maximumExecutionCount="1">`);
      lines.push(`              <Action name="SetSpeed_${escapeXml(ev.name)}">`);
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
      lines.push(
        `                  <Condition name="TimeTrigger_${escapeXml(ev.name)}" delay="0.0" conditionEdge="rising">`,
      );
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

  if (!hasAnyManeuverGroup && actorNames.length > 0) {
    const esc = escapeXml(actorNames[0]!);
    lines.push(`        <ManeuverGroup maximumExecutionCount="1" name="MG_Cruise">`);
    lines.push(`          <Actors selectTriggeringEntities="false"><EntityRef entityRef="${esc}"/></Actors>`);
    lines.push(`          <Maneuver name="Maneuver_Cruise"/>`);
    lines.push(`        </ManeuverGroup>`);
  }

  lines.push(`      </Act>`);
  lines.push(`    </Story>`);
  lines.push(`  </Storyboard>`);
  lines.push(`</OpenSCENARIO>`);

  const xosc = lines.join("\n");
  const document = parseOpenScenario(xosc, "mined-from-mcap.xosc");
  return {
    xosc,
    document,
    egoName,
    actorNames,
    startTimeSec,
    endTimeSec,
  };
}
