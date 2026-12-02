// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Pure TypeScript ASAM MDF 4.x (.mf4, .mdf) Binary Parser,
 * TrajectoryTrace Extractor, and CAN-in-MDF4 Bus Decoder.
 */

import { decodeCanFrame, decodeDbcCanId, type DbcDocument } from "@modelscript/can-dbc";
import type { TrajectoryTrace } from "@modelscript/runtime";
import { inflateSync } from "node:zlib";
import type {
  Mdf4Channel,
  Mdf4ChannelGroup,
  Mdf4ChannelType,
  Mdf4Conversion,
  Mdf4DataGroup,
  Mdf4DataType,
  Mdf4Document,
  Mdf4Header,
  Mdf4ParseError,
} from "../types.js";

interface RawBlock {
  offset: number;
  id: string;
  length: number;
  linkCount: number;
  links: number[];
  dataOffset: number;
  dataLength: number;
}

const ASCII_DECODER = new TextDecoder("ascii");
const UTF8_DECODER = new TextDecoder("utf-8");
const LATIN1_DECODER = new TextDecoder("latin1");

function readAscii(buf: Uint8Array, start: number, len: number): string {
  return ASCII_DECODER.decode(buf.subarray(start, start + len));
}

function mapCnType(code: number): Mdf4ChannelType {
  switch (code) {
    case 2:
      return "master";
    case 3:
      return "virtual_master";
    case 4:
      return "sync";
    default:
      return "value";
  }
}

function mapCnDataType(code: number): Mdf4DataType {
  switch (code) {
    case 0:
      return "uint_le";
    case 1:
      return "uint_be";
    case 2:
      return "int_le";
    case 3:
      return "int_be";
    case 4:
      return "float_le";
    case 5:
      return "float_be";
    case 6:
      return "string_latin1";
    case 7:
      return "string_utf8";
    case 10:
      return "byte_array";
    default:
      return "uint_le";
  }
}

function readU64Number(view: DataView, offset: number): number {
  const big = view.getBigUint64(offset, true);
  return Number(big);
}

function applyConversion(rawVal: number, conv: Mdf4Conversion): number {
  switch (conv.kind) {
    case "identity":
      return rawVal;
    case "linear": {
      const p1 = conv.coefficients[0] ?? 0;
      const p2 = conv.coefficients[1] ?? 1;
      return p1 + p2 * rawVal;
    }
    case "rational": {
      const [p1 = 0, p2 = 0, p3 = 0, p4 = 0, p5 = 0, p6 = 1] = conv.coefficients;
      const num = p1 * rawVal * rawVal + p2 * rawVal + p3;
      const den = p4 * rawVal * rawVal + p5 * rawVal + p6;
      return den === 0 ? NaN : num / den;
    }
    case "table": {
      const c = conv.coefficients;
      if (c.length < 2) return rawVal;
      for (let i = 0; i + 1 < c.length; i += 2) {
        if (c[i] === rawVal) return c[i + 1]!;
      }
      // Linear interpolation between adjacent keys
      for (let i = 0; i + 3 < c.length; i += 2) {
        const k0 = c[i]!;
        const v0 = c[i + 1]!;
        const k1 = c[i + 2]!;
        const v1 = c[i + 3]!;
        if ((rawVal >= k0 && rawVal <= k1) || (rawVal <= k0 && rawVal >= k1)) {
          if (k1 === k0) return v0;
          return v0 + ((rawVal - k0) / (k1 - k0)) * (v1 - v0);
        }
      }
      return rawVal <= c[0]! ? c[1]! : c[c.length - 1]!;
    }
  }
}

function extractNumericSample(buf: Uint8Array, view: DataView, recordOffset: number, ch: Mdf4Channel): number {
  const byteOff = recordOffset + (ch.byteOffset ?? 0);
  const bits = ch.bitCount;
  const bitOff = ch.bitOffset;
  if (bits === 0) return 0;

  if (ch.dataType === "float_le") {
    if (bits === 64 && bitOff === 0 && byteOff + 8 <= buf.length) {
      return view.getFloat64(byteOff, true);
    }
    if (bits === 32 && bitOff === 0 && byteOff + 4 <= buf.length) {
      return view.getFloat32(byteOff, true);
    }
  } else if (ch.dataType === "float_be") {
    if (bits === 64 && bitOff === 0 && byteOff + 8 <= buf.length) {
      return view.getFloat64(byteOff, false);
    }
    if (bits === 32 && bitOff === 0 && byteOff + 4 <= buf.length) {
      return view.getFloat32(byteOff, false);
    }
  }

  // Fast byte-aligned integer paths
  if (bitOff === 0) {
    if (ch.dataType === "uint_le") {
      if (bits === 8 && byteOff + 1 <= buf.length) return buf[byteOff]!;
      if (bits === 16 && byteOff + 2 <= buf.length) return view.getUint16(byteOff, true);
      if (bits === 32 && byteOff + 4 <= buf.length) return view.getUint32(byteOff, true);
      if (bits === 64 && byteOff + 8 <= buf.length) return Number(view.getBigUint64(byteOff, true));
    } else if (ch.dataType === "uint_be") {
      if (bits === 8 && byteOff + 1 <= buf.length) return buf[byteOff]!;
      if (bits === 16 && byteOff + 2 <= buf.length) return view.getUint16(byteOff, false);
      if (bits === 32 && byteOff + 4 <= buf.length) return view.getUint32(byteOff, false);
      if (bits === 64 && byteOff + 8 <= buf.length) return Number(view.getBigUint64(byteOff, false));
    } else if (ch.dataType === "int_le") {
      if (bits === 8 && byteOff + 1 <= buf.length) return view.getInt8(byteOff);
      if (bits === 16 && byteOff + 2 <= buf.length) return view.getInt16(byteOff, true);
      if (bits === 32 && byteOff + 4 <= buf.length) return view.getInt32(byteOff, true);
      if (bits === 64 && byteOff + 8 <= buf.length) return Number(view.getBigInt64(byteOff, true));
    } else if (ch.dataType === "int_be") {
      if (bits === 8 && byteOff + 1 <= buf.length) return view.getInt8(byteOff);
      if (bits === 16 && byteOff + 2 <= buf.length) return view.getInt16(byteOff, false);
      if (bits === 32 && byteOff + 4 <= buf.length) return view.getInt32(byteOff, false);
      if (bits === 64 && byteOff + 8 <= buf.length) return Number(view.getBigInt64(byteOff, false));
    }
  }

  // Generic bit-level extraction (supports 1..64 bits)
  const isBigEndian = ch.dataType === "uint_be" || ch.dataType === "int_be";
  const isSigned = ch.dataType === "int_le" || ch.dataType === "int_be";
  const totalBytes = Math.ceil((bitOff + bits) / 8);
  if (byteOff + totalBytes > buf.length) return 0;

  let raw = 0n;
  if (!isBigEndian) {
    for (let b = totalBytes - 1; b >= 0; b--) {
      raw = (raw << 8n) | BigInt(buf[byteOff + b] ?? 0);
    }
    raw >>= BigInt(bitOff);
  } else {
    for (let b = 0; b < totalBytes; b++) {
      raw = (raw << 8n) | BigInt(buf[byteOff + b] ?? 0);
    }
    const shiftRight = totalBytes * 8 - bitOff - bits;
    if (shiftRight > 0) raw >>= BigInt(shiftRight);
  }

  const mask = (1n << BigInt(bits)) - 1n;
  raw &= mask;
  if (isSigned && bits > 0) {
    const signBit = 1n << BigInt(bits - 1);
    if ((raw & signBit) !== 0n) {
      raw -= 1n << BigInt(bits);
    }
  }
  return Number(raw);
}

/**
 * Parses an ASAM MDF 4.x (`.mf4`, `.mdf`) binary buffer into an `Mdf4Document`.
 * Structural errors (`M9651`, `M9652`, `M9657`) are recorded in `doc.parseErrors`
 * rather than throwing so diagnostics can inspect corrupted files.
 */
export function parseMdf4(buffer: Uint8Array): Mdf4Document {
  const parseErrors: Mdf4ParseError[] = [];

  if (buffer.length < 64) {
    parseErrors.push({
      code: "M9651",
      message: `Buffer length (${buffer.length} bytes) is smaller than 64-byte MDF4 ##ID header.`,
      offset: 0,
    });
    return {
      header: {
        idFile: "",
        idVers: "",
        idProg: "",
        versionNumber: 0,
        startTimeNs: 0n,
        tzOffsetMin: 0,
        dstOffsetMin: 0,
        timeFlags: 0,
        timeClass: 0,
      },
      dataGroups: [],
      parseErrors,
    };
  }

  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const idFile = readAscii(buffer, 0, 8);
  const idVers = readAscii(buffer, 8, 8);
  const idProg = readAscii(buffer, 16, 8).replace(/\0+$/, "").trim();
  const versionNumber = view.getUint16(28, true);

  if (idFile !== "MDF     ") {
    parseErrors.push({
      code: "M9651",
      message: `Invalid MDF4 magic header '${idFile}' (expected 'MDF     ').`,
      offset: 0,
    });
  }
  if (versionNumber < 400) {
    parseErrors.push({
      code: "M9651",
      message: `Unsupported MDF version ${versionNumber} (expected >= 400 for MDF 4.x).`,
      offset: 28,
    });
  }

  const header: Mdf4Header = {
    idFile,
    idVers,
    idProg,
    versionNumber,
    startTimeNs: 0n,
    tzOffsetMin: 0,
    dstOffsetMin: 0,
    timeFlags: 0,
    timeClass: 0,
  };

  if (parseErrors.length > 0) {
    return { header, dataGroups: [], parseErrors };
  }

  const visitedBlocks = new Set<number>();

  const readBlock = (offset: number, expectedId?: string): RawBlock | null => {
    if (offset === 0) return null;
    if (offset < 64 || offset + 24 > buffer.length) {
      parseErrors.push({
        code: "M9652",
        message: `Block offset 0x${offset.toString(16)} is out of bounds (file size ${buffer.length} bytes).`,
        offset,
      });
      return null;
    }

    const id = readAscii(buffer, offset, 4);
    const length = readU64Number(view, offset + 8);
    const linkCount = readU64Number(view, offset + 16);
    const minLen = 24 + linkCount * 8;

    if (!Number.isFinite(length) || length < minLen || offset + length > buffer.length) {
      parseErrors.push({
        code: "M9652",
        message: `Block '${id}' at 0x${offset.toString(16)} has invalid length ${length} (file size ${buffer.length}).`,
        offset,
      });
      return null;
    }

    if (expectedId && id !== expectedId) {
      parseErrors.push({
        code: "M9652",
        message: `Expected block '${expectedId}' at 0x${offset.toString(16)}, found '${id}'.`,
        offset,
      });
      return null;
    }

    const links: number[] = [];
    for (let i = 0; i < linkCount; i++) {
      links.push(readU64Number(view, offset + 24 + i * 8));
    }

    return {
      offset,
      id,
      length,
      linkCount,
      links,
      dataOffset: offset + minLen,
      dataLength: length - minLen,
    };
  };

  const readTextBlock = (offset: number): string | undefined => {
    const blk = readBlock(offset);
    if (!blk) return undefined;
    const raw = buffer.subarray(blk.dataOffset, blk.dataOffset + blk.dataLength);
    let text = UTF8_DECODER.decode(raw);
    const nullIdx = text.indexOf("\0");
    if (nullIdx !== -1) text = text.slice(0, nullIdx);
    return text;
  };

  const readConversionBlock = (
    offset: number,
  ): { conversion: Mdf4Conversion; invalid?: boolean; errorDetail?: string } => {
    if (offset === 0) {
      return { conversion: { kind: "identity", coefficients: [] } };
    }
    const blk = readBlock(offset, "##CC");
    if (!blk) {
      return {
        conversion: { kind: "identity", coefficients: [] },
        invalid: true,
        errorDetail: `Corrupted or out-of-bounds ##CC block at offset 0x${offset.toString(16)}`,
      };
    }

    if (blk.dataLength < 24) {
      const detail = `Truncated ##CC data payload (${blk.dataLength} bytes < 24 bytes)`;
      parseErrors.push({ code: "M9657", message: detail, offset });
      return { conversion: { kind: "identity", coefficients: [] }, invalid: true, errorDetail: detail };
    }

    const ccType = buffer[blk.dataOffset]!;
    const ccValCount = view.getUint16(blk.dataOffset + 6, true);
    const expectedMinBytes = 24 + ccValCount * 8;
    if (blk.dataLength < expectedMinBytes) {
      const detail = `##CC cc_val_count=${ccValCount} exceeds block payload (${blk.dataLength} bytes)`;
      parseErrors.push({ code: "M9657", message: detail, offset });
      return { conversion: { kind: "identity", coefficients: [] }, invalid: true, errorDetail: detail };
    }

    const coeffs: number[] = [];
    for (let i = 0; i < ccValCount; i++) {
      coeffs.push(view.getFloat64(blk.dataOffset + 24 + i * 8, true));
    }

    const ccUnit = blk.links[1] ? readTextBlock(blk.links[1]) : undefined;

    if (ccType === 0) {
      return {
        conversion: { kind: "identity", coefficients: coeffs, rawType: ccType, ...(ccUnit ? { unit: ccUnit } : {}) },
      };
    }
    if (ccType === 1) {
      if (coeffs.length < 2) {
        const detail = `Linear ##CC block requires 2 coefficients (P1, P2), got ${coeffs.length}`;
        parseErrors.push({ code: "M9657", message: detail, offset });
        return {
          conversion: { kind: "linear", coefficients: coeffs, rawType: ccType },
          invalid: true,
          errorDetail: detail,
        };
      }
      return {
        conversion: { kind: "linear", coefficients: coeffs, rawType: ccType, ...(ccUnit ? { unit: ccUnit } : {}) },
      };
    }
    if (ccType === 2) {
      if (coeffs.length < 6) {
        const detail = `Rational ##CC block requires 6 coefficients (P1..P6), got ${coeffs.length}`;
        parseErrors.push({ code: "M9657", message: detail, offset });
        return {
          conversion: { kind: "rational", coefficients: coeffs, rawType: ccType },
          invalid: true,
          errorDetail: detail,
        };
      }
      return {
        conversion: { kind: "rational", coefficients: coeffs, rawType: ccType, ...(ccUnit ? { unit: ccUnit } : {}) },
      };
    }
    if (ccType === 4 || ccType === 5) {
      return {
        conversion: { kind: "table", coefficients: coeffs, rawType: ccType, ...(ccUnit ? { unit: ccUnit } : {}) },
      };
    }

    const detail = `Unsupported ##CC conversion type cc_type=${ccType}`;
    parseErrors.push({ code: "M9657", message: detail, offset });
    return {
      conversion: { kind: "identity", coefficients: coeffs, rawType: ccType },
      invalid: true,
      errorDetail: detail,
    };
  };

  const readDataBytes = (offset: number): Uint8Array => {
    if (offset === 0) return new Uint8Array(0);
    const blk = readBlock(offset);
    if (!blk) return new Uint8Array(0);

    if (blk.id === "##DT") {
      return buffer.subarray(blk.dataOffset, blk.dataOffset + blk.dataLength);
    }

    if (blk.id === "##DZ") {
      if (blk.dataLength < 24) {
        parseErrors.push({
          code: "M9652",
          message: `Truncated ##DZ block header at 0x${offset.toString(16)}.`,
          offset,
        });
        return new Uint8Array(0);
      }
      const zipType = buffer[blk.dataOffset + 2]!;
      const zipParam = view.getUint32(blk.dataOffset + 4, true);
      const orgLen = readU64Number(view, blk.dataOffset + 8);
      const compLen = readU64Number(view, blk.dataOffset + 16);
      if (24 + compLen > blk.dataLength) {
        parseErrors.push({
          code: "M9652",
          message: `Truncated ##DZ compressed payload at 0x${offset.toString(16)}.`,
          offset,
        });
        return new Uint8Array(0);
      }
      const compressed = buffer.subarray(blk.dataOffset + 24, blk.dataOffset + 24 + compLen);
      const inflated = new Uint8Array(inflateSync(compressed));
      if (zipType === 1 && zipParam > 1) {
        const cols = zipParam;
        const rows = Math.floor(orgLen / cols);
        const out = new Uint8Array(inflated.length);
        for (let r = 0; r < rows; r++) {
          for (let c = 0; c < cols; c++) {
            out[r * cols + c] = inflated[c * rows + r] ?? 0;
          }
        }
        const remStart = rows * cols;
        for (let k = remStart; k < orgLen && k < inflated.length; k++) {
          out[k] = inflated[k]!;
        }
        return out;
      }
      return inflated;
    }

    if (blk.id === "##HL") {
      const dlOffset = blk.links[0] ?? 0;
      return dlOffset ? readDataBytes(dlOffset) : new Uint8Array(0);
    }

    if (blk.id === "##DL") {
      const chunks: Uint8Array[] = [];
      for (let i = 1; i < blk.links.length; i++) {
        const childOff = blk.links[i] ?? 0;
        if (childOff) chunks.push(readDataBytes(childOff));
      }
      const nextDl = blk.links[0] ?? 0;
      if (nextDl && !visitedBlocks.has(nextDl)) {
        visitedBlocks.add(nextDl);
        chunks.push(readDataBytes(nextDl));
      }
      const total = chunks.reduce((s, c) => s + c.length, 0);
      const merged = new Uint8Array(total);
      let pos = 0;
      for (const c of chunks) {
        merged.set(c, pos);
        pos += c.length;
      }
      return merged;
    }

    return new Uint8Array(0);
  };

  // Read ##HD at offset 64
  const hd = readBlock(64, "##HD");
  if (!hd) {
    return { header, dataGroups: [], parseErrors };
  }

  if (hd.dataLength >= 14) {
    header.startTimeNs = view.getBigUint64(hd.dataOffset, true);
    header.tzOffsetMin = view.getInt16(hd.dataOffset + 8, true);
    header.dstOffsetMin = view.getInt16(hd.dataOffset + 10, true);
    header.timeFlags = buffer[hd.dataOffset + 12]!;
    header.timeClass = buffer[hd.dataOffset + 13]!;
  }
  if ((hd.links[5] ?? 0) !== 0) {
    header.comment = readTextBlock(hd.links[5]!);
  }

  const dataGroups: Mdf4DataGroup[] = [];
  let dgOffset = hd.links[0] ?? 0;
  const seenDg = new Set<number>();

  while (dgOffset !== 0) {
    if (seenDg.has(dgOffset)) break;
    seenDg.add(dgOffset);

    const dgBlk = readBlock(dgOffset, "##DG");
    if (!dgBlk) break;

    const recordIdSize = dgBlk.dataLength >= 1 ? buffer[dgBlk.dataOffset]! : 0;
    const channelGroups: Mdf4ChannelGroup[] = [];
    let cgOffset = dgBlk.links[1] ?? 0;
    const seenCg = new Set<number>();

    while (cgOffset !== 0) {
      if (seenCg.has(cgOffset)) break;
      seenCg.add(cgOffset);

      const cgBlk = readBlock(cgOffset, "##CG");
      if (!cgBlk) break;

      const recordId = cgBlk.dataLength >= 8 ? readU64Number(view, cgBlk.dataOffset) : 0;
      const cycleCount = cgBlk.dataLength >= 16 ? readU64Number(view, cgBlk.dataOffset + 8) : 0;
      const dataBytes = cgBlk.dataLength >= 28 ? view.getUint32(cgBlk.dataOffset + 24, true) : 0;
      const invalBytes = cgBlk.dataLength >= 32 ? view.getUint32(cgBlk.dataOffset + 28, true) : 0;
      const cgName = cgBlk.links[2] ? readTextBlock(cgBlk.links[2]) : undefined;

      const channels: Mdf4Channel[] = [];
      let cnOffset = cgBlk.links[1] ?? 0;
      const seenCn = new Set<number>();

      while (cnOffset !== 0) {
        if (seenCn.has(cnOffset)) break;
        seenCn.add(cnOffset);

        const cnBlk = readBlock(cnOffset, "##CN");
        if (!cnBlk) break;

        if (cnBlk.dataLength < 24) {
          parseErrors.push({
            code: "M9652",
            message: `Truncated ##CN block at 0x${cnOffset.toString(16)}.`,
            offset: cnOffset,
          });
          break;
        }

        const cnType = buffer[cnBlk.dataOffset]!;
        const cnSyncType = buffer[cnBlk.dataOffset + 1]!;
        const cnDataType = buffer[cnBlk.dataOffset + 2]!;
        const cnBitOffset = buffer[cnBlk.dataOffset + 3]!;
        const cnByteOffset = view.getUint32(cnBlk.dataOffset + 4, true);
        const cnBitCount = view.getUint32(cnBlk.dataOffset + 8, true);
        const cnFlags = view.getUint32(cnBlk.dataOffset + 12, true);

        const chName = (cnBlk.links[2] ? readTextBlock(cnBlk.links[2]) : undefined) ?? `channel_${channels.length}`;
        const ccResult = readConversionBlock(cnBlk.links[4] ?? 0);
        const chUnit = (cnBlk.links[6] ? readTextBlock(cnBlk.links[6]) : undefined) ?? ccResult.conversion.unit ?? "";

        channels.push({
          name: chName,
          unit: chUnit,
          dataType: mapCnDataType(cnDataType),
          bitOffset: cnBitOffset,
          bitCount: cnBitCount,
          byteOffset: cnByteOffset,
          channelType: mapCnType(cnType),
          syncType: cnSyncType,
          flags: cnFlags,
          conversion: ccResult.conversion,
          ...(ccResult.invalid ? { conversionInvalid: true, conversionErrorDetail: ccResult.errorDetail } : {}),
        });

        cnOffset = cnBlk.links[0] ?? 0;
      }

      channelGroups.push({
        ...(cgName !== undefined ? { name: cgName } : {}),
        recordId,
        cycleCount,
        dataBytes,
        invalBytes,
        channels,
      });

      cgOffset = cgBlk.links[0] ?? 0;
    }

    // Decode raw sample data for this DataGroup
    const rawData = dgBlk.links[2] ? readDataBytes(dgBlk.links[2]) : new Uint8Array(0);
    const rawView = new DataView(rawData.buffer, rawData.byteOffset, rawData.byteLength);

    if (channelGroups.length === 1) {
      const cg = channelGroups[0]!;
      const stride = recordIdSize + cg.dataBytes + (cg.invalBytes ?? 0);
      const availCycles = stride > 0 ? Math.min(cg.cycleCount, Math.floor(rawData.length / stride)) : cg.cycleCount;

      // First pass: decode master time channel if present
      const masterCh = cg.channels.find((c) => c.channelType === "master" || c.channelType === "virtual_master");
      let masterTimes = new Float64Array(availCycles);

      if (masterCh) {
        if (masterCh.channelType === "virtual_master") {
          for (let i = 0; i < availCycles; i++) {
            masterTimes[i] = applyConversion(i, masterCh.conversion);
          }
        } else {
          for (let i = 0; i < availCycles; i++) {
            const recOff = i * stride + recordIdSize;
            const rawVal = extractNumericSample(rawData, rawView, recOff, masterCh);
            masterTimes[i] = applyConversion(rawVal, masterCh.conversion);
          }
        }
      } else {
        for (let i = 0; i < availCycles; i++) {
          masterTimes[i] = i;
        }
      }

      // Second pass: decode every channel
      for (const ch of cg.channels) {
        if (ch === masterCh) {
          ch.data = { times: masterTimes, values: masterTimes };
          continue;
        }

        const values = new Float64Array(availCycles);
        if (ch.dataType === "byte_array") {
          const byteLen = Math.ceil(ch.bitCount / 8);
          const rawBytes: Uint8Array[] = new Array(availCycles);
          for (let i = 0; i < availCycles; i++) {
            const recOff = i * stride + recordIdSize + (ch.byteOffset ?? 0);
            rawBytes[i] = rawData.slice(recOff, recOff + byteLen);
            values[i] = rawBytes[i]![0] ?? 0;
          }
          ch.data = { times: masterTimes, values, rawBytes };
        } else if (ch.dataType === "string_latin1" || ch.dataType === "string_utf8") {
          const decoder = ch.dataType === "string_latin1" ? LATIN1_DECODER : UTF8_DECODER;
          const byteLen = Math.ceil(ch.bitCount / 8);
          for (let i = 0; i < availCycles; i++) {
            const recOff = i * stride + recordIdSize + (ch.byteOffset ?? 0);
            const str = decoder.decode(rawData.subarray(recOff, recOff + byteLen)).replace(/\0+$/, "");
            values[i] = Number.isFinite(Number(str)) && str !== "" ? Number(str) : 0;
          }
          ch.data = { times: masterTimes, values };
        } else if (ch.channelType === "virtual_master") {
          for (let i = 0; i < availCycles; i++) {
            values[i] = applyConversion(i, ch.conversion);
          }
          ch.data = { times: masterTimes, values };
        } else {
          for (let i = 0; i < availCycles; i++) {
            const recOff = i * stride + recordIdSize;
            const rawVal = extractNumericSample(rawData, rawView, recOff, ch);
            values[i] = applyConversion(rawVal, ch.conversion);
          }
          ch.data = { times: masterTimes, values };
        }
      }
    } else if (channelGroups.length > 1 && recordIdSize > 0) {
      // Unsorted multi-CG DG: scan by recordId
      const cgById = new Map<number, Mdf4ChannelGroup>();
      const recordOffsetsByCg = new Map<Mdf4ChannelGroup, number[]>();
      for (const cg of channelGroups) {
        cgById.set(cg.recordId ?? 0, cg);
        recordOffsetsByCg.set(cg, []);
      }

      let cursor = 0;
      while (cursor + recordIdSize <= rawData.length) {
        let recId = 0;
        if (recordIdSize === 1) recId = rawData[cursor]!;
        else if (recordIdSize === 2) recId = rawView.getUint16(cursor, true);
        else if (recordIdSize === 4) recId = rawView.getUint32(cursor, true);
        else if (recordIdSize === 8) recId = Number(rawView.getBigUint64(cursor, true));

        const cg = cgById.get(recId);
        if (!cg) break;
        const payloadOff = cursor + recordIdSize;
        const recSize = cg.dataBytes + (cg.invalBytes ?? 0);
        if (payloadOff + recSize > rawData.length) break;
        recordOffsetsByCg.get(cg)!.push(payloadOff);
        cursor = payloadOff + recSize;
      }

      for (const cg of channelGroups) {
        const offsets = recordOffsetsByCg.get(cg)!;
        const n = offsets.length;
        const masterCh = cg.channels.find((c) => c.channelType === "master" || c.channelType === "virtual_master");
        const masterTimes = new Float64Array(n);
        if (masterCh) {
          for (let i = 0; i < n; i++) {
            if (masterCh.channelType === "virtual_master") {
              masterTimes[i] = applyConversion(i, masterCh.conversion);
            } else {
              const rawVal = extractNumericSample(rawData, rawView, offsets[i]!, masterCh);
              masterTimes[i] = applyConversion(rawVal, masterCh.conversion);
            }
          }
        } else {
          for (let i = 0; i < n; i++) masterTimes[i] = i;
        }

        for (const ch of cg.channels) {
          if (ch === masterCh) {
            ch.data = { times: masterTimes, values: masterTimes };
            continue;
          }
          const values = new Float64Array(n);
          if (ch.dataType === "byte_array") {
            const byteLen = Math.ceil(ch.bitCount / 8);
            const rawBytes: Uint8Array[] = new Array(n);
            for (let i = 0; i < n; i++) {
              const off = offsets[i]! + (ch.byteOffset ?? 0);
              rawBytes[i] = rawData.slice(off, off + byteLen);
              values[i] = rawBytes[i]![0] ?? 0;
            }
            ch.data = { times: masterTimes, values, rawBytes };
          } else {
            for (let i = 0; i < n; i++) {
              const rawVal = extractNumericSample(rawData, rawView, offsets[i]!, ch);
              values[i] = applyConversion(rawVal, ch.conversion);
            }
            ch.data = { times: masterTimes, values };
          }
        }
      }
    }

    dataGroups.push({ recordIdSize, channelGroups });
    dgOffset = dgBlk.links[0] ?? 0;
  }

  return { header, dataGroups, parseErrors };
}

/**
 * Extracts MDF4 value channels into `@modelscript/runtime`'s `TrajectoryTrace`
 * (`{ time: Float64Array, signals: Record<string, Float64Array> }`) for `StlMonitor`.
 */
export function extractTrajectoryTrace(doc: Mdf4Document, channelNames?: readonly string[]): TrajectoryTrace {
  const filterSet = channelNames && channelNames.length > 0 ? new Set(channelNames) : null;
  let time: Float64Array = new Float64Array(0);
  const signals: Record<string, Float64Array> = {};

  for (const dg of doc.dataGroups) {
    for (const cg of dg.channelGroups) {
      if (cg.channels.length === 0) continue;
      const master = cg.channels.find((c) => c.channelType === "master" || c.channelType === "virtual_master");
      if (time.length === 0 && master?.data?.values && master.data.values.length > 0) {
        time = master.data.values;
      }

      for (const ch of cg.channels) {
        if (ch.channelType === "master" || ch.channelType === "virtual_master") continue;
        if (filterSet && !filterSet.has(ch.name)) continue;
        if (ch.data?.values) {
          if (time.length === 0 && ch.data.times.length > 0) {
            time = ch.data.times;
          }
          signals[ch.name] = ch.data.values;
        }
      }
    }
  }

  return { time, signals };
}

/**
 * Decodes raw CAN bus logging channels (`CAN_DataFrame.ID` + `CAN_DataFrame.DataBytes`)
 * inside an `.mf4` document using `@modelscript/can-dbc`'s `decodeCanFrame`, returning
 * a `TrajectoryTrace` with zero-order-held signal trajectories ready for `StlMonitor`.
 */
export function decodeCanBusFromMdf4(doc: Mdf4Document, dbcDoc: DbcDocument): TrajectoryTrace {
  let time: Float64Array = new Float64Array(0);
  const signalSeries = new Map<string, number[]>();
  const lastValues = new Map<string, number>();

  for (const dg of doc.dataGroups) {
    for (const cg of dg.channelGroups) {
      const idCh = cg.channels.find(
        (c) =>
          c.name === "CAN_DataFrame.ID" ||
          c.name.toLowerCase() === "can_dataframe.id" ||
          c.name.toLowerCase() === "can_id" ||
          c.name.toLowerCase() === "id",
      );
      const dataCh = cg.channels.find(
        (c) =>
          c.name === "CAN_DataFrame.DataBytes" ||
          c.name.toLowerCase() === "can_dataframe.databytes" ||
          c.name.toLowerCase() === "databytes" ||
          c.name.toLowerCase() === "data_bytes" ||
          c.dataType === "byte_array",
      );
      const ideCh = cg.channels.find(
        (c) => c.name === "CAN_DataFrame.IDE" || c.name.toLowerCase() === "can_dataframe.ide" || c.name === "IDE",
      );

      if (!idCh?.data || !dataCh?.data?.rawBytes) continue;

      const sampleCount = Math.min(idCh.data.values.length, dataCh.data.rawBytes.length);
      if (sampleCount === 0) continue;

      const cgTimes =
        idCh.data.times.length >= sampleCount
          ? idCh.data.times.subarray(0, sampleCount)
          : new Float64Array(sampleCount);
      time = cgTimes;

      for (let i = 0; i < sampleCount; i++) {
        const rawId = idCh.data.values[i]!;
        const payload = dataCh.data.rawBytes[i]!;
        const decodedId = decodeDbcCanId(rawId);
        const explicitExt = ideCh?.data ? (ideCh.data.values[i] ?? 0) !== 0 : undefined;
        const isExt = explicitExt !== undefined ? explicitExt : decodedId.isExtended ? true : undefined;
        const updatedThisStep = new Set<string>();

        try {
          const decoded = decodeCanFrame(dbcDoc, decodedId.id, payload, isExt);
          for (const [sigName, physVal] of Object.entries(decoded)) {
            let arr = signalSeries.get(sigName);
            if (!arr) {
              arr = new Array<number>(sampleCount).fill(physVal);
              signalSeries.set(sigName, arr);
            }
            arr[i] = physVal;
            lastValues.set(sigName, physVal);
            updatedThisStep.add(sigName);
          }
        } catch {
          // Unknown CAN ID not present in DBC: skip frame gracefully
        }

        for (const [sigName, arr] of signalSeries) {
          if (!updatedThisStep.has(sigName)) {
            arr[i] = lastValues.get(sigName) ?? 0;
          }
        }
      }
      break;
    }
    if (time.length > 0) break;
  }

  const signals: Record<string, Float64Array> = {};
  for (const [name, arr] of signalSeries) {
    signals[name] = Float64Array.from(arr);
  }
  return { time, signals };
}
