// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Deterministic ASAM MDF 4.10 (.mf4) Binary Writer supporting both
 * uncompressed (##DT) and zlib-compressed (##DZ) data blocks.
 */

import { deflateSync } from "node:zlib";
import type { Mdf4ChannelType, Mdf4Conversion, Mdf4DataType } from "../types.js";

export interface Mdf4WriteChannelInput {
  name: string;
  unit?: string | undefined;
  dataType?: Mdf4DataType | undefined;
  channelType?: Mdf4ChannelType | undefined;
  syncType?: number | undefined;
  bitCount?: number | undefined;
  conversion?: Mdf4Conversion | undefined;
  values?: ArrayLike<number> | undefined;
  rawValues?: ArrayLike<number> | undefined;
  rawBytes?: Uint8Array[] | undefined;
}

export interface Mdf4WriteGroupInput {
  name?: string | undefined;
  times?: ArrayLike<number> | undefined;
  channels: Mdf4WriteChannelInput[];
}

export interface Mdf4WriteOptions {
  compress?: boolean | undefined;
  startTimeNs?: bigint | undefined;
  tzOffsetMin?: number | undefined;
  dstOffsetMin?: number | undefined;
  programId?: string | undefined;
  comment?: string | undefined;
}

const UTF8_ENCODER = new TextEncoder();

function align8(n: number): number {
  return (n + 7) & ~7;
}

function mapChannelTypeCode(t: Mdf4ChannelType): number {
  switch (t) {
    case "master":
      return 2;
    case "virtual_master":
      return 3;
    case "sync":
      return 4;
    default:
      return 0;
  }
}

function mapDataTypeCode(dt: Mdf4DataType): number {
  switch (dt) {
    case "uint_le":
      return 0;
    case "uint_be":
      return 1;
    case "int_le":
      return 2;
    case "int_be":
      return 3;
    case "float_le":
      return 4;
    case "float_be":
      return 5;
    case "string_latin1":
      return 6;
    case "string_utf8":
      return 7;
    case "byte_array":
      return 10;
  }
}

function defaultBitCountForDataType(dt: Mdf4DataType, rawBytes?: Uint8Array[]): number {
  if (dt === "byte_array") {
    const maxLen = rawBytes && rawBytes.length > 0 ? Math.max(...rawBytes.map((b) => b.length)) : 8;
    return Math.max(8, maxLen * 8);
  }
  if (dt === "string_latin1" || dt === "string_utf8") return 64;
  return 64;
}

function invertConversionToRaw(physVal: number, conv?: Mdf4Conversion): number {
  if (!conv || conv.kind === "identity") return physVal;
  if (conv.kind === "linear") {
    const p1 = conv.coefficients[0] ?? 0;
    const p2 = conv.coefficients[1] ?? 1;
    return p2 === 0 ? physVal : (physVal - p1) / p2;
  }
  return physVal;
}

function writeSampleValue(
  buf: Uint8Array,
  view: DataView,
  byteOffset: number,
  bitCount: number,
  dataType: Mdf4DataType,
  rawVal: number,
  rawByteEntry?: Uint8Array,
): void {
  if (dataType === "byte_array") {
    const maxBytes = Math.ceil(bitCount / 8);
    if (rawByteEntry) {
      buf.set(rawByteEntry.subarray(0, maxBytes), byteOffset);
    }
    return;
  }

  if (dataType === "float_le") {
    if (bitCount === 32) view.setFloat32(byteOffset, rawVal, true);
    else view.setFloat64(byteOffset, rawVal, true);
    return;
  }
  if (dataType === "float_be") {
    if (bitCount === 32) view.setFloat32(byteOffset, rawVal, false);
    else view.setFloat64(byteOffset, rawVal, false);
    return;
  }

  const intVal = Math.round(rawVal);
  if (dataType === "uint_le") {
    if (bitCount === 8) buf[byteOffset] = intVal & 0xff;
    else if (bitCount === 16) view.setUint16(byteOffset, intVal & 0xffff, true);
    else if (bitCount === 32) view.setUint32(byteOffset, intVal >>> 0, true);
    else if (bitCount === 64) view.setBigUint64(byteOffset, BigInt(Math.trunc(rawVal)), true);
    return;
  }
  if (dataType === "uint_be") {
    if (bitCount === 8) buf[byteOffset] = intVal & 0xff;
    else if (bitCount === 16) view.setUint16(byteOffset, intVal & 0xffff, false);
    else if (bitCount === 32) view.setUint32(byteOffset, intVal >>> 0, false);
    else if (bitCount === 64) view.setBigUint64(byteOffset, BigInt(Math.trunc(rawVal)), false);
    return;
  }
  if (dataType === "int_le") {
    if (bitCount === 8) view.setInt8(byteOffset, intVal);
    else if (bitCount === 16) view.setInt16(byteOffset, intVal, true);
    else if (bitCount === 32) view.setInt32(byteOffset, intVal, true);
    else if (bitCount === 64) view.setBigInt64(byteOffset, BigInt(Math.trunc(rawVal)), true);
    return;
  }
  if (dataType === "int_be") {
    if (bitCount === 8) view.setInt8(byteOffset, intVal);
    else if (bitCount === 16) view.setInt16(byteOffset, intVal, false);
    else if (bitCount === 32) view.setInt32(byteOffset, intVal, false);
    else if (bitCount === 64) view.setBigInt64(byteOffset, BigInt(Math.trunc(rawVal)), false);
  }
}

class BinaryBlockArena {
  private blocks: { offset: number; data: Uint8Array }[] = [];
  private cursor = 64; // Reserve 0..63 for ##ID

  allocateBlock(id: string, links: number[], payload: Uint8Array): number {
    const offset = this.cursor;
    const headerAndLinks = 24 + links.length * 8;
    const totalLen = align8(headerAndLinks + payload.length);
    const blk = new Uint8Array(totalLen);
    const view = new DataView(blk.buffer);

    for (let i = 0; i < 4; i++) {
      blk[i] = id.charCodeAt(i);
    }
    view.setBigUint64(8, BigInt(totalLen), true);
    view.setBigUint64(16, BigInt(links.length), true);
    for (let i = 0; i < links.length; i++) {
      view.setBigUint64(24 + i * 8, BigInt(links[i]!), true);
    }
    blk.set(payload, headerAndLinks);

    this.blocks.push({ offset, data: blk });
    this.cursor += totalLen;
    return offset;
  }

  allocateText(text: string): number {
    const encoded = UTF8_ENCODER.encode(text);
    const payload = new Uint8Array(encoded.length + 1); // null-terminated
    payload.set(encoded, 0);
    return this.allocateBlock("##TX", [], payload);
  }

  patchLink(blockOffset: number, linkIndex: number, targetOffset: number): void {
    const found = this.blocks.find((b) => b.offset === blockOffset);
    if (!found) return;
    const view = new DataView(found.data.buffer);
    view.setBigUint64(24 + linkIndex * 8, BigInt(targetOffset), true);
  }

  finalize(idBlock: Uint8Array): Uint8Array {
    const out = new Uint8Array(this.cursor);
    out.set(idBlock.subarray(0, 64), 0);
    for (const b of this.blocks) {
      out.set(b.data, b.offset);
    }
    return out;
  }
}

function buildConversionBlock(arena: BinaryBlockArena, conv?: Mdf4Conversion): number {
  if (!conv || conv.kind === "identity") return 0;

  let ccType = 0;
  if (conv.kind === "linear") ccType = 1;
  else if (conv.kind === "rational") ccType = 2;
  else if (conv.kind === "table") ccType = 4;

  const coeffs = conv.coefficients;
  const payload = new Uint8Array(24 + coeffs.length * 8);
  const view = new DataView(payload.buffer);
  payload[0] = ccType;
  view.setUint16(6, coeffs.length, true);
  for (let i = 0; i < coeffs.length; i++) {
    view.setFloat64(24 + i * 8, coeffs[i]!, true);
  }
  const unitLink = conv.unit ? arena.allocateText(conv.unit) : 0;
  return arena.allocateBlock("##CC", [0, unitLink, 0, 0], payload);
}

/**
 * Serializes one or more channel groups into an ASAM MDF 4.10 binary buffer (`Uint8Array`).
 */
export function writeMdf4(groups: readonly Mdf4WriteGroupInput[], options?: Mdf4WriteOptions): Uint8Array {
  const arena = new BinaryBlockArena();

  // Build 64-byte ##ID block
  const idBlock = new Uint8Array(64);
  const idView = new DataView(idBlock.buffer);
  const idFile = "MDF     ";
  const idVers = "4.10    ";
  const idProg = (options?.programId ?? "MSX_MDF4").padEnd(8, " ").slice(0, 8);
  for (let i = 0; i < 8; i++) {
    idBlock[i] = idFile.charCodeAt(i);
    idBlock[8 + i] = idVers.charCodeAt(i);
    idBlock[16 + i] = idProg.charCodeAt(i);
  }
  idView.setUint16(28, 410, true);

  // Allocate ##HD at offset 64
  const hdCommentOff = options?.comment ? arena.allocateText(options.comment) : 0;
  const hdPayload = new Uint8Array(32);
  const hdView = new DataView(hdPayload.buffer);
  hdView.setBigUint64(0, options?.startTimeNs ?? 0n, true);
  hdView.setInt16(8, options?.tzOffsetMin ?? 0, true);
  hdView.setInt16(10, options?.dstOffsetMin ?? 0, true);
  // Note: allocate ##HD FIRST at offset 64 so standard MDF4 offset 64 invariant holds!
  // We allocate hdComment after? Wait: if hdCommentOff was allocated first, ##HD wouldn't be at 64!
  // Let's allocate ##HD first at offset 64, then patch its links!
  const arenaOrdered = new BinaryBlockArena();
  const hdOff = arenaOrdered.allocateBlock("##HD", [0, 0, 0, 0, 0, 0], hdPayload);
  if (hdCommentOff !== 0) {
    const commentOff = arenaOrdered.allocateText(options!.comment!);
    arenaOrdered.patchLink(hdOff, 5, commentOff);
  }
  void arena;

  let prevDgOff = 0;
  for (let gIdx = 0; gIdx < groups.length; gIdx++) {
    const group = groups[gIdx]!;
    const channels: Mdf4WriteChannelInput[] = [...group.channels];
    const hasExplicitMaster = channels.some((c) => c.channelType === "master" || c.channelType === "virtual_master");
    if (group.times && !hasExplicitMaster) {
      channels.unshift({
        name: "time",
        unit: "s",
        dataType: "float_le",
        channelType: "master",
        syncType: 1,
        bitCount: 64,
        values: group.times,
      });
    }

    // Determine cycle count
    let cycleCount = group.times ? group.times.length : 0;
    for (const ch of channels) {
      const len = ch.rawBytes ? ch.rawBytes.length : ch.rawValues ? ch.rawValues.length : (ch.values?.length ?? 0);
      if (len > cycleCount) cycleCount = len;
    }

    // Compute channel byte offsets sequentially
    let recordByteOffset = 0;
    const channelLayouts = channels.map((ch) => {
      const dt: Mdf4DataType = ch.dataType ?? (ch.rawBytes ? "byte_array" : "float_le");
      const bitCount = ch.bitCount ?? defaultBitCountForDataType(dt, ch.rawBytes);
      const byteSize = ch.channelType === "virtual_master" ? 0 : Math.ceil(bitCount / 8);
      const byteOffset = recordByteOffset;
      recordByteOffset += byteSize;
      return { ch, dt, bitCount, byteOffset };
    });

    const dataBytes = recordByteOffset;

    // Build ##CN blocks
    let firstCnOff = 0;
    let prevCnOff = 0;
    for (const layout of channelLayouts) {
      const { ch, dt, bitCount, byteOffset } = layout;
      const txNameOff = arenaOrdered.allocateText(ch.name);
      const txUnitOff = ch.unit ? arenaOrdered.allocateText(ch.unit) : 0;
      const ccOff = buildConversionBlock(arenaOrdered, ch.conversion);

      const cnPayload = new Uint8Array(72);
      const cnView = new DataView(cnPayload.buffer);
      const chType: Mdf4ChannelType = ch.channelType ?? "value";
      cnPayload[0] = mapChannelTypeCode(chType);
      cnPayload[1] = ch.syncType ?? (chType === "master" || chType === "virtual_master" ? 1 : 0);
      cnPayload[2] = mapDataTypeCode(dt);
      cnPayload[3] = 0; // bitOffset
      cnView.setUint32(4, byteOffset, true);
      cnView.setUint32(8, bitCount, true);

      const cnOff = arenaOrdered.allocateBlock("##CN", [0, 0, txNameOff, 0, ccOff, 0, txUnitOff, 0], cnPayload);
      if (firstCnOff === 0) firstCnOff = cnOff;
      if (prevCnOff !== 0) arenaOrdered.patchLink(prevCnOff, 0, cnOff);
      prevCnOff = cnOff;
    }

    // Build sample record buffer
    const rawRecords = new Uint8Array(cycleCount * dataBytes);
    const rawView = new DataView(rawRecords.buffer);

    for (let i = 0; i < cycleCount; i++) {
      const recBase = i * dataBytes;
      for (const layout of channelLayouts) {
        const { ch, dt, bitCount, byteOffset } = layout;
        if (ch.channelType === "virtual_master") continue;
        if (dt === "byte_array") {
          const entry = ch.rawBytes?.[i];
          writeSampleValue(rawRecords, rawView, recBase + byteOffset, bitCount, dt, 0, entry);
        } else {
          let rawVal = 0;
          if (ch.rawValues && i < ch.rawValues.length) {
            rawVal = ch.rawValues[i]!;
          } else if (ch.values && i < ch.values.length) {
            rawVal = invertConversionToRaw(ch.values[i]!, ch.conversion);
          }
          writeSampleValue(rawRecords, rawView, recBase + byteOffset, bitCount, dt, rawVal);
        }
      }
    }

    // Build ##DT or ##DZ data block
    let dataBlkOff = 0;
    if (cycleCount > 0 && dataBytes > 0) {
      if (options?.compress) {
        const deflated = new Uint8Array(deflateSync(rawRecords));
        const dzPayload = new Uint8Array(24 + deflated.length);
        const dzView = new DataView(dzPayload.buffer);
        dzPayload[0] = "D".charCodeAt(0);
        dzPayload[1] = "T".charCodeAt(0);
        dzPayload[2] = 0; // zlib deflate
        dzPayload[3] = 0;
        dzView.setUint32(4, 0, true);
        dzView.setBigUint64(8, BigInt(rawRecords.length), true);
        dzView.setBigUint64(16, BigInt(deflated.length), true);
        dzPayload.set(deflated, 24);
        dataBlkOff = arenaOrdered.allocateBlock("##DZ", [], dzPayload);
      } else {
        dataBlkOff = arenaOrdered.allocateBlock("##DT", [], rawRecords);
      }
    }

    // Build ##CG block
    const cgTxNameOff = group.name ? arenaOrdered.allocateText(group.name) : 0;
    const cgPayload = new Uint8Array(32);
    const cgView = new DataView(cgPayload.buffer);
    cgView.setBigUint64(0, 0n, true); // recordId
    cgView.setBigUint64(8, BigInt(cycleCount), true);
    cgView.setUint32(24, dataBytes, true);
    cgView.setUint32(28, 0, true); // invalBytes
    const cgOff = arenaOrdered.allocateBlock("##CG", [0, firstCnOff, cgTxNameOff, 0, 0, 0], cgPayload);

    // Build ##DG block
    const dgPayload = new Uint8Array(8);
    dgPayload[0] = 0; // dg_rec_id_size = 0 (sorted single CG per DG)
    const dgOff = arenaOrdered.allocateBlock("##DG", [0, cgOff, dataBlkOff, 0], dgPayload);

    if (prevDgOff === 0) {
      arenaOrdered.patchLink(hdOff, 0, dgOff);
    } else {
      arenaOrdered.patchLink(prevDgOff, 0, dgOff);
    }
    prevDgOff = dgOff;
  }

  return arenaOrdered.finalize(idBlock);
}
