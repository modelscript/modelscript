// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Pure TypeScript Deterministic MCAP v0 Binary Writer.
 *
 * Emits standard MCAP v0 files with leading/trailing magic, Header, Schemas, Channels,
 * direct Message records or Chunk (`0x06`, uncompressed or zlib-compressed) records,
 * DataEnd, Statistics, and Footer.
 */

import { deflateSync } from "node:zlib";
import type { McapChannelInput, McapMessageInput, McapSchemaInput, McapWriteOptions, McapWriteSpec } from "../types.js";
import { MCAP_MAGIC, McapOpcode } from "./mcap-parser.js";

const UTF8_ENCODER = new TextEncoder();

// Standard IEEE 802.3 CRC-32 table
const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE[i] = c >>> 0;
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

class ByteBuilder {
  private buf: Uint8Array;
  private view: DataView;
  public pos = 0;

  constructor(initialCapacity = 1024) {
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

  writeUint8(v: number): void {
    this.ensure(1);
    this.buf[this.pos++] = v & 0xff;
  }

  writeUint16(v: number): void {
    this.ensure(2);
    this.view.setUint16(this.pos, v & 0xffff, true);
    this.pos += 2;
  }

  writeUint32(v: number): void {
    this.ensure(4);
    this.view.setUint32(this.pos, v >>> 0, true);
    this.pos += 4;
  }

  writeUint64(v: bigint): void {
    this.ensure(8);
    this.view.setBigUint64(this.pos, v, true);
    this.pos += 8;
  }

  writeBytes(bytes: Uint8Array): void {
    this.ensure(bytes.length);
    this.buf.set(bytes, this.pos);
    this.pos += bytes.length;
  }

  writeString(str: string): void {
    const bytes = UTF8_ENCODER.encode(str);
    this.writeUint32(bytes.length);
    this.writeBytes(bytes);
  }

  writeStringMap(map: Record<string, string>): void {
    const inner = new ByteBuilder(128);
    for (const [k, v] of Object.entries(map)) {
      inner.writeString(k);
      inner.writeString(v);
    }
    const bytes = inner.finish();
    this.writeUint32(bytes.length);
    this.writeBytes(bytes);
  }

  writeRecord(opcode: number, payload: Uint8Array): void {
    this.writeUint8(opcode);
    this.writeUint64(BigInt(payload.length));
    this.writeBytes(payload);
  }

  finish(): Uint8Array {
    return this.buf.slice(0, this.pos);
  }
}

function toBigIntNs(t: bigint | number): bigint {
  return typeof t === "bigint" ? t : BigInt(Math.round(t));
}

function encodeSchemaRecord(schema: McapSchemaInput): Uint8Array {
  const b = new ByteBuilder(128);
  b.writeUint16(schema.id);
  b.writeString(schema.name);
  b.writeString(schema.encoding ?? "ros2msg");
  const dataBytes =
    typeof schema.data === "string" ? UTF8_ENCODER.encode(schema.data) : (schema.data ?? new Uint8Array(0));
  b.writeUint32(dataBytes.length);
  b.writeBytes(dataBytes);
  return b.finish();
}

function encodeChannelRecord(ch: McapChannelInput): Uint8Array {
  const b = new ByteBuilder(128);
  b.writeUint16(ch.id);
  b.writeUint16(ch.schemaId);
  b.writeString(ch.topic);
  b.writeString(ch.messageEncoding ?? "cdr");
  b.writeStringMap(ch.metadata ?? {});
  return b.finish();
}

function encodeMessageRecord(msg: McapMessageInput): Uint8Array {
  const b = new ByteBuilder(32 + msg.data.length);
  const logTime = toBigIntNs(msg.logTime);
  const publishTime = msg.publishTime !== undefined ? toBigIntNs(msg.publishTime) : logTime;
  b.writeUint16(msg.channelId);
  b.writeUint32(msg.sequence ?? 0);
  b.writeUint64(logTime);
  b.writeUint64(publishTime);
  b.writeBytes(msg.data);
  return b.finish();
}

/**
 * Writes an MCAP v0 binary recording from schemas, channels, and messages.
 */
export function writeMcap(spec: McapWriteSpec, options?: McapWriteOptions): Uint8Array {
  const schemas = spec.schemas ?? [];
  const channels = spec.channels ?? [];
  const messages = spec.messages ?? [];
  const chunked = options?.chunked ?? false;
  const compression = options?.compression ?? "";

  const out = new ByteBuilder(4096);
  out.writeBytes(MCAP_MAGIC);

  // Header (0x01)
  {
    const hb = new ByteBuilder(64);
    hb.writeString(spec.header?.profile ?? "ros2");
    hb.writeString(spec.header?.library ?? "modelscript-mcap");
    out.writeRecord(McapOpcode.HEADER, hb.finish());
  }

  const dataSectionStart = out.pos;

  // Schemas & Channels
  for (const s of schemas) {
    out.writeRecord(McapOpcode.SCHEMA, encodeSchemaRecord(s));
  }
  for (const c of channels) {
    out.writeRecord(McapOpcode.CHANNEL, encodeChannelRecord(c));
  }

  let chunkCount = 0;

  if (chunked && messages.length > 0) {
    const batchSize =
      options?.maxChunkMessages && options.maxChunkMessages > 0 ? options.maxChunkMessages : messages.length;

    for (let i = 0; i < messages.length; i += batchSize) {
      const slice = messages.slice(i, i + batchSize);
      const inner = new ByteBuilder(1024);
      let minT = toBigIntNs(slice[0]!.logTime);
      let maxT = minT;

      for (const m of slice) {
        const lt = toBigIntNs(m.logTime);
        if (lt < minT) minT = lt;
        if (lt > maxT) maxT = lt;
        inner.writeRecord(McapOpcode.MESSAGE, encodeMessageRecord(m));
      }

      const rawRecords = inner.finish();
      const uncompressedCrc = crc32(rawRecords);
      const payloadRecords = compression === "zlib" ? new Uint8Array(deflateSync(rawRecords)) : rawRecords;

      const cb = new ByteBuilder(64 + payloadRecords.length);
      cb.writeUint64(minT);
      cb.writeUint64(maxT);
      cb.writeUint64(BigInt(rawRecords.length));
      cb.writeUint32(uncompressedCrc);
      cb.writeString(compression);
      cb.writeUint64(BigInt(payloadRecords.length));
      cb.writeBytes(payloadRecords);
      out.writeRecord(McapOpcode.CHUNK, cb.finish());
      chunkCount++;
    }
  } else {
    for (const m of messages) {
      out.writeRecord(McapOpcode.MESSAGE, encodeMessageRecord(m));
    }
  }

  const dataSectionCrc = crc32(out.finish().subarray(dataSectionStart));
  // DataEnd (0x0F)
  {
    const db = new ByteBuilder(4);
    db.writeUint32(dataSectionCrc);
    out.writeRecord(McapOpcode.DATA_END, db.finish());
  }

  const summaryStart = BigInt(out.pos);

  // Summary section: Schemas, Channels, Statistics
  for (const s of schemas) {
    out.writeRecord(McapOpcode.SCHEMA, encodeSchemaRecord(s));
  }
  for (const c of channels) {
    out.writeRecord(McapOpcode.CHANNEL, encodeChannelRecord(c));
  }

  let msgStart = 0n;
  let msgEnd = 0n;
  const chCounts = new Map<number, bigint>();
  if (messages.length > 0) {
    msgStart = toBigIntNs(messages[0]!.logTime);
    msgEnd = msgStart;
    for (const m of messages) {
      const lt = toBigIntNs(m.logTime);
      if (lt < msgStart) msgStart = lt;
      if (lt > msgEnd) msgEnd = lt;
      chCounts.set(m.channelId, (chCounts.get(m.channelId) ?? 0n) + 1n);
    }
  }

  // Statistics (0x0B)
  {
    const sb = new ByteBuilder(128);
    sb.writeUint64(BigInt(messages.length));
    sb.writeUint16(schemas.length);
    sb.writeUint32(channels.length);
    sb.writeUint32(0); // attachmentCount
    sb.writeUint32(0); // metadataCount
    sb.writeUint32(chunkCount);
    sb.writeUint64(msgStart);
    sb.writeUint64(msgEnd);

    const mapBuilder = new ByteBuilder(64);
    for (const [chId, cnt] of chCounts.entries()) {
      mapBuilder.writeUint16(chId);
      mapBuilder.writeUint64(cnt);
    }
    const mapBytes = mapBuilder.finish();
    sb.writeUint32(mapBytes.length);
    sb.writeBytes(mapBytes);

    out.writeRecord(McapOpcode.STATISTICS, sb.finish());
  }

  const summaryCrc = crc32(out.finish().subarray(Number(summaryStart)));

  // Footer (0x02)
  {
    const fb = new ByteBuilder(20);
    fb.writeUint64(summaryStart);
    fb.writeUint64(0n); // summaryOffsetStart
    fb.writeUint32(summaryCrc);
    out.writeRecord(McapOpcode.FOOTER, fb.finish());
  }

  out.writeBytes(MCAP_MAGIC);
  return out.finish();
}
