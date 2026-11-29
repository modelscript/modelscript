// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/usd — Zero-dependency `.usdz` Archive Extractor & Binary `.usdc` Crate Reader.
 *
 * - Extracts uncompressed (STORED) `.usdz` ZIP archives using Central Directory and Local
 *   File Headers, returning the root `.usda`/`.usdc` layer and embedded assets/textures.
 * - Parses Pixar Binary Crate (`PXR-USDC`) headers, Table of Contents, `TOKENS`, `STRINGS`,
 *   `PATHS`, `FIELDS`, `FIELDSETS`, and `SPECS` sections into a `UsdStage`, falling back
 *   gracefully with structured metadata when compressed Crate tables cannot be decoded.
 */

import type { UsdAttribute, UsdPrim, UsdSpecifier, UsdStage, UsdStageMetadata, UsdValue } from "../types.js";
import { parseUsd } from "./usd-parser.js";

// ── Format Detection ─────────────────────────────────────────────────────────

const USDZ_LFH_SIG = 0x04034b50;
const USDZ_CD_SIG = 0x02014b50;
const USDZ_EOCD_SIG = 0x06054b50;
const CRATE_MAGIC = "PXR-USDC";

const utf8Decoder = new TextDecoder("utf-8");

export function isUsdzBuffer(bytes: Uint8Array): boolean {
  if (bytes.length < 4) return false;
  return (
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    ((bytes[2] === 0x03 && bytes[3] === 0x04) || (bytes[2] === 0x05 && bytes[3] === 0x06))
  );
}

export function isCrateBuffer(bytes: Uint8Array): boolean {
  if (bytes.length < 8) return false;
  for (let i = 0; i < CRATE_MAGIC.length; i++) {
    if (bytes[i] !== CRATE_MAGIC.charCodeAt(i)) return false;
  }
  return true;
}

// ── USDZ ZIP Archive Extractor ───────────────────────────────────────────────

export interface UsdzEntry {
  name: string;
  data: Uint8Array;
  offset: number;
  dataOffset: number;
  compressedSize: number;
  uncompressedSize: number;
  compressionMethod: number;
  crc32: number;
}

export interface UsdzArchive {
  entries: Map<string, Uint8Array>;
  entryList: UsdzEntry[];
  rootLayerName: string | null;
  rootLayerFormat: "usda" | "usdc" | null;
  assets: Map<string, Uint8Array>;
}

function findEocdOffset(buffer: Uint8Array, view: DataView): number {
  if (buffer.length < 22) return -1;
  const minOffset = Math.max(0, buffer.length - 65557);
  for (let pos = buffer.length - 22; pos >= minOffset; pos--) {
    if (view.getUint32(pos, true) === USDZ_EOCD_SIG) {
      const commentLen = view.getUint16(pos + 20, true);
      if (pos + 22 + commentLen <= buffer.length) {
        return pos;
      }
    }
  }
  return -1;
}

function isUsdLayerFileName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.endsWith(".usda") || lower.endsWith(".usdc") || lower.endsWith(".usd");
}

function normalizeAssetKey(path: string): string {
  return path
    .trim()
    .replace(/^@|@$/g, "")
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/^\/+/, "");
}

/**
 * Extracts all entries from a `.usdz` ZIP container using Central Directory headers
 * (falling back to sequential Local File Header scanning if EOCD is absent).
 */
export function extractUsdzArchive(buffer: Uint8Array): UsdzArchive {
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const entryList: UsdzEntry[] = [];
  const entries = new Map<string, Uint8Array>();

  const eocdPos = findEocdOffset(buffer, view);
  if (eocdPos >= 0) {
    const totalEntries = view.getUint16(eocdPos + 10, true);
    const cdSize = view.getUint32(eocdPos + 12, true);
    const cdOffset = view.getUint32(eocdPos + 16, true);

    if (cdOffset + cdSize <= buffer.length) {
      let cdPos = cdOffset;
      for (let i = 0; i < totalEntries && cdPos + 46 <= buffer.length; i++) {
        if (view.getUint32(cdPos, true) !== USDZ_CD_SIG) break;
        const compressionMethod = view.getUint16(cdPos + 10, true);
        const crc32 = view.getUint32(cdPos + 16, true);
        const compressedSize = view.getUint32(cdPos + 20, true);
        const uncompressedSize = view.getUint32(cdPos + 24, true);
        const fileNameLen = view.getUint16(cdPos + 28, true);
        const extraLen = view.getUint16(cdPos + 30, true);
        const commentLen = view.getUint16(cdPos + 32, true);
        const localHeaderOffset = view.getUint32(cdPos + 42, true);

        const nameEnd = cdPos + 46 + fileNameLen;
        if (nameEnd > buffer.length) break;
        const name = utf8Decoder.decode(buffer.subarray(cdPos + 46, nameEnd));
        cdPos = nameEnd + extraLen + commentLen;

        if (localHeaderOffset + 30 > buffer.length) continue;
        if (view.getUint32(localHeaderOffset, true) !== USDZ_LFH_SIG) continue;
        const lfhNameLen = view.getUint16(localHeaderOffset + 26, true);
        const lfhExtraLen = view.getUint16(localHeaderOffset + 28, true);
        const dataOffset = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
        const payloadLen = compressionMethod === 0 ? uncompressedSize : compressedSize;
        if (dataOffset + payloadLen > buffer.length) continue;

        const data =
          compressionMethod === 0 ? buffer.subarray(dataOffset, dataOffset + uncompressedSize) : new Uint8Array(0);

        entryList.push({
          name,
          data,
          offset: localHeaderOffset,
          dataOffset,
          compressedSize,
          uncompressedSize,
          compressionMethod,
          crc32,
        });
        if (!name.endsWith("/")) {
          entries.set(name, data);
        }
      }
    }
  }

  // Fallback: scan Local File Headers sequentially if Central Directory yielded nothing
  if (entryList.length === 0) {
    let pos = 0;
    while (pos + 30 <= buffer.length && view.getUint32(pos, true) === USDZ_LFH_SIG) {
      const compressionMethod = view.getUint16(pos + 8, true);
      const crc32 = view.getUint32(pos + 14, true);
      const compressedSize = view.getUint32(pos + 18, true);
      const uncompressedSize = view.getUint32(pos + 22, true);
      const fileNameLen = view.getUint16(pos + 26, true);
      const extraLen = view.getUint16(pos + 28, true);
      const nameStart = pos + 30;
      const nameEnd = nameStart + fileNameLen;
      const dataOffset = nameEnd + extraLen;
      const payloadLen = compressionMethod === 0 ? uncompressedSize : compressedSize;
      if (dataOffset + payloadLen > buffer.length) break;

      const name = utf8Decoder.decode(buffer.subarray(nameStart, nameEnd));
      const data =
        compressionMethod === 0 ? buffer.subarray(dataOffset, dataOffset + uncompressedSize) : new Uint8Array(0);

      entryList.push({
        name,
        data,
        offset: pos,
        dataOffset,
        compressedSize,
        uncompressedSize,
        compressionMethod,
        crc32,
      });
      if (!name.endsWith("/")) {
        entries.set(name, data);
      }
      pos = dataOffset + payloadLen;
    }
  }

  // Per Pixar USDZ specification, the first file in the package is the root layer.
  let rootLayerName: string | null = null;
  for (const entry of entryList) {
    if (!entry.name.endsWith("/") && isUsdLayerFileName(entry.name)) {
      rootLayerName = entry.name;
      break;
    }
  }

  let rootLayerFormat: "usda" | "usdc" | null = null;
  if (rootLayerName) {
    const rootBytes = entries.get(rootLayerName);
    if (rootBytes && isCrateBuffer(rootBytes)) {
      rootLayerFormat = "usdc";
    } else if (rootLayerName.toLowerCase().endsWith(".usdc")) {
      rootLayerFormat = "usdc";
    } else {
      rootLayerFormat = "usda";
    }
  }

  const assets = new Map<string, Uint8Array>();
  for (const [name, data] of entries.entries()) {
    if (name !== rootLayerName) {
      assets.set(name, data);
    }
  }

  return {
    entries,
    entryList,
    rootLayerName,
    rootLayerFormat,
    assets,
  };
}

/**
 * Resolves an `@asset@` path against an extracted {@link UsdzArchive}.
 */
export function resolveUsdzAsset(archive: UsdzArchive, assetPath: string): Uint8Array | undefined {
  const direct = archive.entries.get(assetPath);
  if (direct) return direct;
  const cleaned = normalizeAssetKey(assetPath);
  const byClean = archive.entries.get(cleaned);
  if (byClean) return byClean;
  for (const [name, data] of archive.entries.entries()) {
    if (normalizeAssetKey(name) === cleaned) return data;
  }
  return undefined;
}

// ── Pure-TS LZ4 / TfFastCompression & Crate Integer Decoder ──────────────────

function decompressLz4Block(src: Uint8Array, expectedSize: number): Uint8Array | null {
  if (expectedSize < 0) return null;
  const out = new Uint8Array(expectedSize);
  let inPos = 0;
  let outPos = 0;

  while (inPos < src.length) {
    const token = src[inPos++]!;
    let literalLen = token >>> 4;
    if (literalLen === 15) {
      let ext = 255;
      while (ext === 255) {
        if (inPos >= src.length) return null;
        ext = src[inPos++]!;
        literalLen += ext;
      }
    }

    if (inPos + literalLen > src.length || outPos + literalLen > expectedSize) return null;
    for (let i = 0; i < literalLen; i++) {
      out[outPos++] = src[inPos++]!;
    }

    if (inPos >= src.length) break;

    if (inPos + 2 > src.length) return null;
    const matchOffset = src[inPos]! | (src[inPos + 1]! << 8);
    inPos += 2;
    if (matchOffset === 0 || matchOffset > outPos) return null;

    let matchLen = token & 0x0f;
    if (matchLen === 15) {
      let ext = 255;
      while (ext === 255) {
        if (inPos >= src.length) return null;
        ext = src[inPos++]!;
        matchLen += ext;
      }
    }
    matchLen += 4;

    if (outPos + matchLen > expectedSize) return null;
    for (let i = 0; i < matchLen; i++) {
      out[outPos] = out[outPos - matchOffset]!;
      outPos++;
    }
  }

  return outPos === expectedSize ? out : null;
}

function decompressTfFast(src: Uint8Array, expectedSize: number): Uint8Array | null {
  if (src.length === 0) return null;
  const chunkCount = src[0]!;
  if (chunkCount === 0) {
    const single = decompressLz4Block(src.subarray(1), expectedSize);
    if (single) return single;
  }
  return decompressLz4Block(src, expectedSize);
}

function readCompressedInts(
  buffer: Uint8Array,
  view: DataView,
  offset: number,
  count: number,
): { values: number[]; nextOffset: number } | null {
  if (count === 0) return { values: [], nextOffset: offset };
  if (offset + 8 > buffer.length) return null;
  const compressedSize = Number(view.getBigUint64(offset, true));
  const dataStart = offset + 8;
  if (compressedSize <= 0 || dataStart + compressedSize > buffer.length) return null;

  const numCodesBytes = Math.ceil(count / 4);
  const maxWorkSize = 4 + numCodesBytes + count * 4;
  const compressedSlice = buffer.subarray(dataStart, dataStart + compressedSize);

  // OpenUSD Usd_IntegerCompression compresses into a variable-length working buffer
  // up to maxWorkSize; since exact uncompressed byte count isn't stored separately,
  // try decoding without strict expectedSize match only if single-chunk LZ4 completes cleanly.
  const out = new Uint8Array(maxWorkSize);
  let inPos = compressedSlice[0] === 0 ? 1 : 0;
  let outPos = 0;
  let ok = inPos < compressedSlice.length;

  while (ok && inPos < compressedSlice.length) {
    const token = compressedSlice[inPos++]!;
    let literalLen = token >>> 4;
    if (literalLen === 15) {
      let ext = 255;
      while (ext === 255) {
        if (inPos >= compressedSlice.length) {
          ok = false;
          break;
        }
        ext = compressedSlice[inPos++]!;
        literalLen += ext;
      }
    }
    if (!ok || inPos + literalLen > compressedSlice.length || outPos + literalLen > maxWorkSize) {
      ok = false;
      break;
    }
    for (let i = 0; i < literalLen; i++) out[outPos++] = compressedSlice[inPos++]!;
    if (inPos >= compressedSlice.length) break;
    if (inPos + 2 > compressedSlice.length) {
      ok = false;
      break;
    }
    const matchOffset = compressedSlice[inPos]! | (compressedSlice[inPos + 1]! << 8);
    inPos += 2;
    if (matchOffset === 0 || matchOffset > outPos) {
      ok = false;
      break;
    }
    let matchLen = token & 0x0f;
    if (matchLen === 15) {
      let ext = 255;
      while (ext === 255) {
        if (inPos >= compressedSlice.length) {
          ok = false;
          break;
        }
        ext = compressedSlice[inPos++]!;
        matchLen += ext;
      }
    }
    matchLen += 4;
    if (!ok || outPos + matchLen > maxWorkSize) {
      ok = false;
      break;
    }
    for (let i = 0; i < matchLen; i++) {
      out[outPos] = out[outPos - matchOffset]!;
      outPos++;
    }
  }

  if (!ok || outPos < 4 + numCodesBytes) return null;
  const workView = new DataView(out.buffer, 0, outPos);
  const commonValue = workView.getInt32(0, true);
  let valPos = 4 + numCodesBytes;
  const values: number[] = new Array(count);
  let prev = 0;

  for (let i = 0; i < count; i++) {
    const codeByte = out[4 + (i >>> 2)]!;
    const code = (codeByte >>> ((i & 3) * 2)) & 0x03;
    let delta = commonValue;
    if (code === 1) {
      if (valPos + 1 > outPos) return null;
      delta = workView.getInt8(valPos);
      valPos += 1;
    } else if (code === 2) {
      if (valPos + 2 > outPos) return null;
      delta = workView.getInt16(valPos, true);
      valPos += 2;
    } else if (code === 3) {
      if (valPos + 4 > outPos) return null;
      delta = workView.getInt32(valPos, true);
      valPos += 4;
    }
    prev = (prev + delta) | 0;
    values[i] = prev;
  }

  return { values, nextOffset: dataStart + compressedSize };
}

// ── Pixar Crate (`PXR-USDC`) Header & Section Parser ─────────────────────────

export interface UsdcSection {
  name: string;
  start: number;
  size: number;
}

export interface UsdcHeader {
  magic: string;
  version: [number, number, number];
  versionString: string;
  tocOffset: number;
  sections: UsdcSection[];
}

export interface UsdcCrateParseResult {
  header: UsdcHeader;
  tokens: string[];
  strings: number[];
  paths: string[];
  compressedTokens: boolean;
  stage: UsdStage;
}

const enum CrateValueType {
  Bool = 1,
  UChar = 2,
  Int = 3,
  UInt = 4,
  Int64 = 5,
  UInt64 = 6,
  Half = 7,
  Float = 8,
  Double = 9,
  String = 10,
  Token = 11,
  AssetPath = 12,
  Matrix2d = 13,
  Matrix3d = 14,
  Matrix4d = 15,
  Quatd = 16,
  Quatf = 17,
  Quath = 18,
  Vec2d = 19,
  Vec2f = 20,
  Vec2h = 21,
  Vec2i = 22,
  Vec3d = 23,
  Vec3f = 24,
  Vec3h = 25,
  Vec3i = 26,
  Vec4d = 27,
  Vec4f = 28,
  Vec4h = 29,
  Vec4i = 30,
  TokenListOp = 32,
  StringListOp = 33,
  PathListOp = 34,
  ReferenceListOp = 35,
  TokenVector = 41,
  Specifier = 42,
  PayloadListOp = 55,
}

const enum CrateSpecType {
  Unknown = 0,
  Attribute = 1,
  Connection = 2,
  Prim = 6,
  PseudoRoot = 7,
  Relationship = 8,
}

interface RawCrateField {
  tokenIndex: number;
  rep: bigint;
}

interface RawCrateSpec {
  pathIndex: number;
  fieldsetIndex: number;
  specType: number;
}

const SPECIFIER_MAP: Record<number, UsdSpecifier> = {
  0: "def",
  1: "over",
  2: "class",
};

const CRATE_TYPE_NAMES: Record<number, string> = {
  [CrateValueType.Bool]: "bool",
  [CrateValueType.UChar]: "uchar",
  [CrateValueType.Int]: "int",
  [CrateValueType.UInt]: "uint",
  [CrateValueType.Int64]: "int64",
  [CrateValueType.UInt64]: "uint64",
  [CrateValueType.Half]: "half",
  [CrateValueType.Float]: "float",
  [CrateValueType.Double]: "double",
  [CrateValueType.String]: "string",
  [CrateValueType.Token]: "token",
  [CrateValueType.AssetPath]: "asset",
  [CrateValueType.Matrix2d]: "matrix2d",
  [CrateValueType.Matrix3d]: "matrix3d",
  [CrateValueType.Matrix4d]: "matrix4d",
  [CrateValueType.Quatd]: "quatd",
  [CrateValueType.Quatf]: "quatf",
  [CrateValueType.Quath]: "quath",
  [CrateValueType.Vec2d]: "double2",
  [CrateValueType.Vec2f]: "float2",
  [CrateValueType.Vec2i]: "int2",
  [CrateValueType.Vec3d]: "double3",
  [CrateValueType.Vec3f]: "float3",
  [CrateValueType.Vec3i]: "int3",
  [CrateValueType.Vec4d]: "double4",
  [CrateValueType.Vec4f]: "float4",
  [CrateValueType.Vec4i]: "int4",
};

function readNullTerminatedStrings(bytes: Uint8Array, expectedCount: number): string[] {
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < bytes.length && out.length < expectedCount; i++) {
    if (bytes[i] === 0) {
      out.push(utf8Decoder.decode(bytes.subarray(start, i)));
      start = i + 1;
    }
  }
  return out;
}

function float32FromBits(bits: number): number {
  const buf = new ArrayBuffer(4);
  const dv = new DataView(buf);
  dv.setUint32(0, bits >>> 0, true);
  return dv.getFloat32(0, true);
}

/**
 * Parses only the `PXR-USDC` 88-byte bootstrap header and Table of Contents sections.
 */
export function parseUsdcHeader(buffer: Uint8Array): UsdcHeader {
  if (!isCrateBuffer(buffer) || buffer.length < 88) {
    throw new Error("Invalid PXR-USDC Crate header: missing magic or truncated bootstrap (< 88 bytes).");
  }

  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const major = buffer[8]!;
  const minor = buffer[9]!;
  const patch = buffer[10]!;
  const tocOffset = Number(view.getBigUint64(16, true));
  const sections: UsdcSection[] = [];

  if (tocOffset >= 88 && tocOffset + 8 <= buffer.length) {
    const numSections = Number(view.getBigUint64(tocOffset, true));
    let pos = tocOffset + 8;
    for (let i = 0; i < numSections && pos + 32 <= buffer.length; i++) {
      let nameEnd = pos;
      while (nameEnd < pos + 16 && buffer[nameEnd] !== 0) nameEnd++;
      const name = utf8Decoder.decode(buffer.subarray(pos, nameEnd));
      const start = Number(view.getBigUint64(pos + 16, true));
      const size = Number(view.getBigUint64(pos + 24, true));
      sections.push({ name, start, size });
      pos += 32;
    }
  }

  return {
    magic: CRATE_MAGIC,
    version: [major, minor, patch],
    versionString: `${major}.${minor}.${patch}`,
    tocOffset,
    sections,
  };
}

function reconstructCratePaths(
  pathIndexes: number[],
  elementTokenIndexes: number[],
  jumps: number[],
  tokens: string[],
): Map<number, string> {
  const byIndex = new Map<number, string>();
  const count = Math.min(pathIndexes.length, elementTokenIndexes.length, jumps.length);
  if (count === 0) return byIndex;

  const stack: Array<{ idx: number; parentPath: string }> = [{ idx: 0, parentPath: "" }];
  const visited = new Set<number>();

  while (stack.length > 0) {
    const { idx, parentPath } = stack.pop()!;
    if (idx < 0 || idx >= count || visited.has(idx)) continue;
    visited.add(idx);

    const pathIndex = pathIndexes[idx]!;
    const elemTok = elementTokenIndexes[idx]!;
    const jump = jumps[idx]!;

    let fullPath: string;
    if (elemTok === 0 && parentPath === "") {
      fullPath = "/";
    } else if (elemTok < 0) {
      const propName = tokens[-elemTok] ?? `prop_${-elemTok}`;
      fullPath = parentPath === "/" ? `/.${propName}` : `${parentPath}.${propName}`;
    } else {
      const elemName = tokens[elemTok] ?? `prim_${elemTok}`;
      fullPath = parentPath === "/" || parentPath === "" ? `/${elemName}` : `${parentPath}/${elemName}`;
    }

    byIndex.set(pathIndex, fullPath);

    const hasChild = jump === -1 || jump > 0;
    const hasSibling = jump === -2 || jump > 0;
    if (hasSibling) {
      const sibIdx = jump === -2 ? idx + 1 : idx + jump;
      if (sibIdx > idx && sibIdx < count) {
        stack.push({ idx: sibIdx, parentPath });
      }
    }
    if (hasChild && idx + 1 < count) {
      stack.push({ idx: idx + 1, parentPath: fullPath });
    }
  }

  return byIndex;
}

function decodeCrateValue(
  rep: bigint,
  buffer: Uint8Array,
  view: DataView,
  tokens: string[],
  strings: number[],
  pathsByIndex: Map<number, string>,
): UsdValue {
  const isArray = ((rep >> 63n) & 1n) !== 0n;
  const isInlined = ((rep >> 62n) & 1n) !== 0n;
  const isCompressed = ((rep >> 61n) & 1n) !== 0n;
  const typeId = Number((rep >> 48n) & 0xffn);
  const payload = Number(rep & 0xffffffffffffn);

  if (isInlined) {
    switch (typeId) {
      case CrateValueType.Bool:
        return (payload & 1) !== 0;
      case CrateValueType.UChar:
        return payload & 0xff;
      case CrateValueType.Int:
        return payload | 0;
      case CrateValueType.UInt:
        return payload >>> 0;
      case CrateValueType.Float:
        return float32FromBits(payload);
      case CrateValueType.Double:
        return payload | 0;
      case CrateValueType.Token:
      case CrateValueType.AssetPath:
        return tokens[payload] ?? "";
      case CrateValueType.String: {
        const tokIdx = strings[payload];
        return tokIdx !== undefined ? (tokens[tokIdx] ?? "") : (tokens[payload] ?? "");
      }
      case CrateValueType.Specifier:
        return SPECIFIER_MAP[payload] ?? "def";
      default:
        return payload;
    }
  }

  const offset = payload;
  if (offset < 88 || offset >= buffer.length) return undefined;

  if (isArray) {
    if (offset + 8 > buffer.length) return undefined;
    const count = Number(view.getBigUint64(offset, true));
    if (count < 0 || count > 10_000_000) return undefined;
    const elemOffset = offset + 8;

    if (isCompressed && (typeId === CrateValueType.Int || typeId === CrateValueType.UInt)) {
      const dec = readCompressedInts(buffer, view, elemOffset, count);
      return dec ? dec.values : undefined;
    }

    const out: UsdValue[] = [];
    if (typeId === CrateValueType.Int) {
      if (elemOffset + count * 4 > buffer.length) return undefined;
      for (let i = 0; i < count; i++) out.push(view.getInt32(elemOffset + i * 4, true));
      return out;
    }
    if (typeId === CrateValueType.Float) {
      if (elemOffset + count * 4 > buffer.length) return undefined;
      for (let i = 0; i < count; i++) out.push(view.getFloat32(elemOffset + i * 4, true));
      return out;
    }
    if (typeId === CrateValueType.Double) {
      if (elemOffset + count * 8 > buffer.length) return undefined;
      for (let i = 0; i < count; i++) out.push(view.getFloat64(elemOffset + i * 8, true));
      return out;
    }
    if (typeId === CrateValueType.Vec2f) {
      if (elemOffset + count * 8 > buffer.length) return undefined;
      for (let i = 0; i < count; i++) {
        out.push([view.getFloat32(elemOffset + i * 8, true), view.getFloat32(elemOffset + i * 8 + 4, true)]);
      }
      return out;
    }
    if (typeId === CrateValueType.Vec2d) {
      if (elemOffset + count * 16 > buffer.length) return undefined;
      for (let i = 0; i < count; i++) {
        out.push([view.getFloat64(elemOffset + i * 16, true), view.getFloat64(elemOffset + i * 16 + 8, true)]);
      }
      return out;
    }
    if (typeId === CrateValueType.Vec3f) {
      if (elemOffset + count * 12 > buffer.length) return undefined;
      for (let i = 0; i < count; i++) {
        out.push([
          view.getFloat32(elemOffset + i * 12, true),
          view.getFloat32(elemOffset + i * 12 + 4, true),
          view.getFloat32(elemOffset + i * 12 + 8, true),
        ]);
      }
      return out;
    }
    if (typeId === CrateValueType.Vec3d) {
      if (elemOffset + count * 24 > buffer.length) return undefined;
      for (let i = 0; i < count; i++) {
        out.push([
          view.getFloat64(elemOffset + i * 24, true),
          view.getFloat64(elemOffset + i * 24 + 8, true),
          view.getFloat64(elemOffset + i * 24 + 16, true),
        ]);
      }
      return out;
    }
    if (typeId === CrateValueType.Token || typeId === CrateValueType.AssetPath) {
      if (elemOffset + count * 4 > buffer.length) return undefined;
      for (let i = 0; i < count; i++) {
        const tokIdx = view.getUint32(elemOffset + i * 4, true);
        out.push(tokens[tokIdx] ?? "");
      }
      return out;
    }
    if (typeId === CrateValueType.String) {
      if (elemOffset + count * 4 > buffer.length) return undefined;
      for (let i = 0; i < count; i++) {
        const strIdx = view.getUint32(elemOffset + i * 4, true);
        const tokIdx = strings[strIdx];
        out.push(tokIdx !== undefined ? (tokens[tokIdx] ?? "") : (tokens[strIdx] ?? ""));
      }
      return out;
    }
    return undefined;
  }

  switch (typeId) {
    case CrateValueType.Double:
      return offset + 8 <= buffer.length ? view.getFloat64(offset, true) : undefined;
    case CrateValueType.Int64:
      return offset + 8 <= buffer.length ? Number(view.getBigInt64(offset, true)) : undefined;
    case CrateValueType.UInt64:
      return offset + 8 <= buffer.length ? Number(view.getBigUint64(offset, true)) : undefined;
    case CrateValueType.Vec2f:
      return offset + 8 <= buffer.length
        ? [view.getFloat32(offset, true), view.getFloat32(offset + 4, true)]
        : undefined;
    case CrateValueType.Vec2d:
      return offset + 16 <= buffer.length
        ? [view.getFloat64(offset, true), view.getFloat64(offset + 8, true)]
        : undefined;
    case CrateValueType.Vec3f:
      return offset + 12 <= buffer.length
        ? [view.getFloat32(offset, true), view.getFloat32(offset + 4, true), view.getFloat32(offset + 8, true)]
        : undefined;
    case CrateValueType.Vec3d:
      return offset + 24 <= buffer.length
        ? [view.getFloat64(offset, true), view.getFloat64(offset + 8, true), view.getFloat64(offset + 16, true)]
        : undefined;
    case CrateValueType.Vec4f:
    case CrateValueType.Quatf:
      return offset + 16 <= buffer.length
        ? [
            view.getFloat32(offset, true),
            view.getFloat32(offset + 4, true),
            view.getFloat32(offset + 8, true),
            view.getFloat32(offset + 12, true),
          ]
        : undefined;
    case CrateValueType.Vec4d:
    case CrateValueType.Quatd:
      return offset + 32 <= buffer.length
        ? [
            view.getFloat64(offset, true),
            view.getFloat64(offset + 8, true),
            view.getFloat64(offset + 16, true),
            view.getFloat64(offset + 24, true),
          ]
        : undefined;
    case CrateValueType.Matrix4d: {
      if (offset + 128 > buffer.length) return undefined;
      const rows: number[][] = [];
      for (let r = 0; r < 4; r++) {
        rows.push([
          view.getFloat64(offset + r * 32, true),
          view.getFloat64(offset + r * 32 + 8, true),
          view.getFloat64(offset + r * 32 + 16, true),
          view.getFloat64(offset + r * 32 + 24, true),
        ]);
      }
      return rows;
    }
    case CrateValueType.TokenVector: {
      if (offset + 8 > buffer.length) return undefined;
      const count = Number(view.getBigUint64(offset, true));
      if (offset + 8 + count * 4 > buffer.length) return undefined;
      const items: string[] = [];
      for (let i = 0; i < count; i++) {
        items.push(tokens[view.getUint32(offset + 8 + i * 4, true)] ?? "");
      }
      return items;
    }
    case CrateValueType.TokenListOp:
    case CrateValueType.StringListOp: {
      // Compact listOp encoding: [uint8 flags][uint64 count][uint32[] indices] (when simple prepended/explicit list)
      if (offset + 9 <= buffer.length) {
        const count = Number(view.getBigUint64(offset + 1, true));
        if (count >= 0 && count < 10_000 && offset + 9 + count * 4 <= buffer.length) {
          const items: string[] = [];
          for (let i = 0; i < count; i++) {
            const idx = view.getUint32(offset + 9 + i * 4, true);
            if (typeId === CrateValueType.StringListOp) {
              const tokIdx = strings[idx];
              items.push(tokIdx !== undefined ? (tokens[tokIdx] ?? "") : (tokens[idx] ?? ""));
            } else {
              items.push(tokens[idx] ?? "");
            }
          }
          return items;
        }
      }
      return undefined;
    }
    case CrateValueType.PathListOp: {
      if (offset + 9 <= buffer.length) {
        const count = Number(view.getBigUint64(offset + 1, true));
        if (count >= 0 && count < 10_000 && offset + 9 + count * 4 <= buffer.length) {
          const items: string[] = [];
          for (let i = 0; i < count; i++) {
            const pIdx = view.getUint32(offset + 9 + i * 4, true);
            const resolved = pathsByIndex.get(pIdx);
            if (resolved) items.push(resolved);
          }
          return items;
        }
      }
      return undefined;
    }
    default:
      return undefined;
  }
}

function ensurePrimAtPath(primPath: string, prims: Map<string, UsdPrim>, rootPrims: UsdPrim[]): UsdPrim {
  const existing = prims.get(primPath);
  if (existing) return existing;

  const segments = primPath.split("/").filter(Boolean);
  let currentPath = "";
  let parentPrim: UsdPrim | null = null;

  for (let i = 0; i < segments.length; i++) {
    const name = segments[i]!;
    currentPath = `${currentPath}/${name}`;
    let node = prims.get(currentPath);
    if (!node) {
      node = {
        specifier: "def",
        typeName: "Xform",
        name,
        path: currentPath,
        apiSchemas: [],
        attributes: new Map(),
        relationships: new Map(),
        children: new Map(),
        parentPath: parentPrim ? parentPrim.path : null,
      };
      prims.set(currentPath, node);
      if (parentPrim) {
        parentPrim.children.set(name, node);
      } else {
        rootPrims.push(node);
      }
    }
    parentPrim = node;
  }

  return parentPrim!;
}

/**
 * Decodes a Pixar Crate (`PXR-USDC`) buffer into header, token/path tables, and a `UsdStage`.
 * Falls back gracefully with structured metadata if compressed Crate sections cannot be decoded.
 */
export function readUsdcCrate(buffer: Uint8Array): UsdcCrateParseResult {
  const header = parseUsdcHeader(buffer);
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const sectionByName = new Map(header.sections.map((s) => [s.name, s]));

  // 1. TOKENS
  let tokens: string[] = [];
  let compressedTokens = false;
  let declaredTokenCount = 0;
  const tokSec = sectionByName.get("TOKENS");
  if (tokSec && tokSec.start + 8 <= buffer.length && tokSec.start + tokSec.size <= buffer.length) {
    declaredTokenCount = Number(view.getBigUint64(tokSec.start, true));
    const isModernFormat =
      header.version[0] > 0 ||
      header.version[1] >= 4 ||
      (tokSec.size >= 24 && Number(view.getBigUint64(tokSec.start + 16, true)) + 24 === tokSec.size);

    if (isModernFormat && tokSec.size >= 24) {
      const uncompressedSize = Number(view.getBigUint64(tokSec.start + 8, true));
      const compressedSize = Number(view.getBigUint64(tokSec.start + 16, true));
      if (compressedSize === 0 || compressedSize === uncompressedSize) {
        const end = Math.min(buffer.length, tokSec.start + 24 + uncompressedSize);
        tokens = readNullTerminatedStrings(buffer.subarray(tokSec.start + 24, end), declaredTokenCount);
      } else if (tokSec.start + 24 + compressedSize <= tokSec.start + tokSec.size) {
        compressedTokens = true;
        const payload = buffer.subarray(tokSec.start + 24, tokSec.start + 24 + compressedSize);
        const decompressed = decompressTfFast(payload, uncompressedSize);
        if (decompressed) {
          tokens = readNullTerminatedStrings(decompressed, declaredTokenCount);
          compressedTokens = tokens.length === 0 && declaredTokenCount > 0;
        }
      }
    } else {
      const end = tokSec.start + tokSec.size;
      tokens = readNullTerminatedStrings(buffer.subarray(tokSec.start + 8, end), declaredTokenCount);
    }
  }

  // 2. STRINGS
  const strings: number[] = [];
  const strSec = sectionByName.get("STRINGS");
  if (strSec && strSec.start + 8 <= buffer.length) {
    const numStrings = Number(view.getBigUint64(strSec.start, true));
    let pos = strSec.start + 8;
    for (let i = 0; i < numStrings && pos + 4 <= strSec.start + strSec.size; i++) {
      strings.push(view.getUint32(pos, true));
      pos += 4;
    }
  }

  // 3. PATHS
  let pathsByIndex = new Map<number, string>();
  let declaredPathCount = 0;
  const pathSec = sectionByName.get("PATHS");
  if (pathSec && pathSec.start + 8 <= buffer.length && pathSec.start + pathSec.size <= buffer.length) {
    declaredPathCount = Number(view.getBigUint64(pathSec.start, true));
    if (declaredPathCount > 0 && pathSec.size === 8 + declaredPathCount * 12) {
      const pathIndexes: number[] = [];
      const elemTokens: number[] = [];
      const jumps: number[] = [];
      let pos = pathSec.start + 8;
      for (let i = 0; i < declaredPathCount; i++) {
        pathIndexes.push(view.getUint32(pos, true));
        elemTokens.push(view.getInt32(pos + 4, true));
        jumps.push(view.getInt32(pos + 8, true));
        pos += 12;
      }
      pathsByIndex = reconstructCratePaths(pathIndexes, elemTokens, jumps, tokens);
    } else if (declaredPathCount > 0 && tokens.length > 0) {
      const dec1 = readCompressedInts(buffer, view, pathSec.start + 8, declaredPathCount);
      const dec2 = dec1 ? readCompressedInts(buffer, view, dec1.nextOffset, declaredPathCount) : null;
      const dec3 = dec2 ? readCompressedInts(buffer, view, dec2.nextOffset, declaredPathCount) : null;
      if (dec1 && dec2 && dec3) {
        pathsByIndex = reconstructCratePaths(dec1.values, dec2.values, dec3.values, tokens);
      }
    }
  }

  // 4. FIELDS, FIELDSETS, SPECS (only if tokens & paths decoded)
  const fields: RawCrateField[] = [];
  const fieldSec = sectionByName.get("FIELDS");
  if (fieldSec && fieldSec.start + 8 <= buffer.length && fieldSec.start + fieldSec.size <= buffer.length) {
    const numFields = Number(view.getBigUint64(fieldSec.start, true));
    if (numFields > 0 && fieldSec.size === 8 + numFields * 12) {
      let pos = fieldSec.start + 8;
      for (let i = 0; i < numFields; i++) {
        fields.push({
          tokenIndex: view.getUint32(pos, true),
          rep: view.getBigUint64(pos + 4, true),
        });
        pos += 12;
      }
    } else if (numFields > 0) {
      const tokDec = readCompressedInts(buffer, view, fieldSec.start + 8, numFields);
      if (tokDec && tokDec.nextOffset + 8 <= fieldSec.start + fieldSec.size) {
        const repCompSize = Number(view.getBigUint64(tokDec.nextOffset, true));
        const repStart = tokDec.nextOffset + 8;
        if (repStart + repCompSize <= fieldSec.start + fieldSec.size) {
          const repBytes = decompressTfFast(buffer.subarray(repStart, repStart + repCompSize), numFields * 8);
          if (repBytes) {
            const repView = new DataView(repBytes.buffer, repBytes.byteOffset, repBytes.byteLength);
            for (let i = 0; i < numFields; i++) {
              fields.push({
                tokenIndex: tokDec.values[i]!,
                rep: repView.getBigUint64(i * 8, true),
              });
            }
          }
        }
      }
    }
  }

  const fieldsets: number[] = [];
  const fsSec = sectionByName.get("FIELDSETS");
  if (fsSec && fsSec.start + 8 <= buffer.length && fsSec.start + fsSec.size <= buffer.length) {
    const numFieldsets = Number(view.getBigUint64(fsSec.start, true));
    if (numFieldsets > 0 && fsSec.size === 8 + numFieldsets * 4) {
      let pos = fsSec.start + 8;
      for (let i = 0; i < numFieldsets; i++) {
        fieldsets.push(view.getInt32(pos, true));
        pos += 4;
      }
    } else if (numFieldsets > 0) {
      const fsDec = readCompressedInts(buffer, view, fsSec.start + 8, numFieldsets);
      if (fsDec) {
        for (const v of fsDec.values) fieldsets.push(v);
      }
    }
  }

  const specs: RawCrateSpec[] = [];
  const specSec = sectionByName.get("SPECS");
  if (specSec && specSec.start + 8 <= buffer.length && specSec.start + specSec.size <= buffer.length) {
    const numSpecs = Number(view.getBigUint64(specSec.start, true));
    if (numSpecs > 0 && specSec.size === 8 + numSpecs * 12) {
      let pos = specSec.start + 8;
      for (let i = 0; i < numSpecs; i++) {
        specs.push({
          pathIndex: view.getUint32(pos, true),
          fieldsetIndex: view.getUint32(pos + 4, true),
          specType: view.getUint32(pos + 8, true),
        });
        pos += 12;
      }
    } else if (numSpecs > 0) {
      const s1 = readCompressedInts(buffer, view, specSec.start + 8, numSpecs);
      const s2 = s1 ? readCompressedInts(buffer, view, s1.nextOffset, numSpecs) : null;
      const s3 = s2 ? readCompressedInts(buffer, view, s2.nextOffset, numSpecs) : null;
      if (s1 && s2 && s3) {
        for (let i = 0; i < numSpecs; i++) {
          specs.push({
            pathIndex: s1.values[i]!,
            fieldsetIndex: s2.values[i]!,
            specType: s3.values[i]!,
          });
        }
      }
    }
  }

  // 5. Build UsdStage from decoded specs & paths
  const metadata: UsdStageMetadata = {
    customLayerData: {
      format: "usdc",
      crateVersion: header.versionString,
      tocOffset: header.tocOffset,
      sections: header.sections.map((s) => s.name),
      compressedTokens,
      tokenCount: tokens.length > 0 ? tokens.length : declaredTokenCount,
      pathCount: pathsByIndex.size > 0 ? pathsByIndex.size : declaredPathCount,
    },
  };
  const prims = new Map<string, UsdPrim>();
  const rootPrims: UsdPrim[] = [];
  const overrides: UsdPrim[] = [];

  const getSpecFields = (
    fieldsetIndex: number,
  ): Array<{ name: string; typeId: number; isArray: boolean; value: UsdValue }> => {
    const out: Array<{ name: string; typeId: number; isArray: boolean; value: UsdValue }> = [];
    for (let i = fieldsetIndex; i >= 0 && i < fieldsets.length; i++) {
      const fIdx = fieldsets[i]!;
      if (fIdx < 0) break;
      const field = fields[fIdx];
      if (!field) continue;
      const name = tokens[field.tokenIndex] ?? "";
      const typeId = Number((field.rep >> 48n) & 0xffn);
      const isArray = ((field.rep >> 63n) & 1n) !== 0n;
      const value = decodeCrateValue(field.rep, buffer, view, tokens, strings, pathsByIndex);
      out.push({ name, typeId, isArray, value });
    }
    return out;
  };

  if (specs.length > 0 && pathsByIndex.size > 0) {
    for (const spec of specs) {
      const fullPath = pathsByIndex.get(spec.pathIndex);
      if (!fullPath) continue;
      const specFields = getSpecFields(spec.fieldsetIndex);

      if (spec.specType === CrateSpecType.PseudoRoot || fullPath === "/") {
        for (const f of specFields) {
          if (f.name === "defaultPrim" && typeof f.value === "string") metadata.defaultPrim = f.value;
          else if (f.name === "upAxis" && (f.value === "Y" || f.value === "Z")) metadata.upAxis = f.value;
          else if (f.name === "metersPerUnit" && typeof f.value === "number") metadata.metersPerUnit = f.value;
          else if (f.name === "timeCodesPerSecond" && typeof f.value === "number")
            metadata.timeCodesPerSecond = f.value;
          else if (f.name === "startTimeCode" && typeof f.value === "number") metadata.startTimeCode = f.value;
          else if (f.name === "endTimeCode" && typeof f.value === "number") metadata.endTimeCode = f.value;
          else if (f.name === "subLayers" && Array.isArray(f.value)) {
            metadata.subLayers = f.value.map((v) => String(v));
          }
        }
        continue;
      }

      if (spec.specType === CrateSpecType.Prim && !fullPath.includes(".")) {
        const prim = ensurePrimAtPath(fullPath, prims, rootPrims);
        for (const f of specFields) {
          if (f.name === "specifier" && (f.value === "def" || f.value === "over" || f.value === "class")) {
            prim.specifier = f.value;
            if (f.value === "over") overrides.push(prim);
          } else if (f.name === "typeName" && typeof f.value === "string") {
            prim.typeName = f.value;
          } else if (f.name === "kind" && typeof f.value === "string") {
            prim.kind = f.value;
          } else if (f.name === "apiSchemas" && Array.isArray(f.value)) {
            prim.apiSchemas = f.value.map((s) => String(s));
          } else if (f.name === "inherits" && Array.isArray(f.value)) {
            prim.inherits = f.value.map((s) => String(s));
          } else if (f.name === "specializes" && Array.isArray(f.value)) {
            prim.specializes = f.value.map((s) => String(s));
          } else if (f.name === "references" && Array.isArray(f.value)) {
            prim.references = f.value.map((s) => String(s));
          } else if (f.name === "payload" && Array.isArray(f.value)) {
            prim.payload = f.value.map((s) => String(s));
          }
        }
        continue;
      }

      if (spec.specType === CrateSpecType.Attribute && fullPath.includes(".")) {
        const dotIdx = fullPath.lastIndexOf(".");
        const primPath = fullPath.slice(0, dotIdx);
        const attrName = fullPath.slice(dotIdx + 1);
        if (!primPath || !attrName) continue;
        const prim = ensurePrimAtPath(primPath, prims, rootPrims);

        let attrType = "auto";
        let attrValue: UsdValue = null;
        for (const f of specFields) {
          if (f.name === "typeName" && typeof f.value === "string") {
            attrType = f.value;
          } else if (f.name === "default") {
            attrValue = f.value;
            if (attrType === "auto") {
              const base = CRATE_TYPE_NAMES[f.typeId];
              if (base) attrType = f.isArray ? `${base}[]` : base;
            }
          }
        }
        const attr: UsdAttribute = { name: attrName, type: attrType, value: attrValue };
        prim.attributes.set(attrName, attr);
        continue;
      }

      if (spec.specType === CrateSpecType.Relationship && fullPath.includes(".")) {
        const dotIdx = fullPath.lastIndexOf(".");
        const primPath = fullPath.slice(0, dotIdx);
        const relName = fullPath.slice(dotIdx + 1);
        if (!primPath || !relName) continue;
        const prim = ensurePrimAtPath(primPath, prims, rootPrims);
        let targets: string[] = [];
        for (const f of specFields) {
          if (f.name === "targetPaths" && Array.isArray(f.value)) {
            targets = f.value.map((v) => String(v));
          }
        }
        prim.relationships.set(relName, { name: relName, targets });
      }
    }
  } else if (pathsByIndex.size > 0) {
    // Graceful partial fallback: populate prim skeleton from decoded PATHS when SPECS/FIELDS are compressed
    for (const fullPath of pathsByIndex.values()) {
      if (fullPath !== "/" && !fullPath.includes(".")) {
        ensurePrimAtPath(fullPath, prims, rootPrims);
      }
    }
  }

  const paths = Array.from(pathsByIndex.values());
  if (metadata.customLayerData) {
    metadata.customLayerData["decodedPathCount"] = paths.length;
  }

  return {
    header,
    tokens,
    strings,
    paths,
    compressedTokens,
    stage: {
      metadata,
      prims,
      rootPrims,
      ...(overrides.length > 0 ? { overrides } : {}),
    },
  };
}

/**
 * Parses a binary Pixar Crate (`PXR-USDC`) buffer into a `UsdStage`.
 */
export function parseUsdcCrate(buffer: Uint8Array): UsdStage {
  return readUsdcCrate(buffer).stage;
}

/**
 * Parses a binary `.usdz` archive buffer into a `UsdStage`, attaching archive manifest
 * metadata under `stage.metadata.customLayerData`.
 */
export function parseUsdzBuffer(buffer: Uint8Array): UsdStage {
  const archive = extractUsdzArchive(buffer);
  if (!archive.rootLayerName) {
    return {
      metadata: {
        customLayerData: {
          format: "usdz",
          usdzEntries: Array.from(archive.entries.keys()),
          usdzAssets: Array.from(archive.assets.keys()),
        },
      },
      prims: new Map(),
      rootPrims: [],
    };
  }

  const rootBytes = archive.entries.get(archive.rootLayerName);
  if (!rootBytes) {
    return {
      metadata: {
        customLayerData: {
          format: "usdz",
          usdzRootLayer: archive.rootLayerName,
          usdzEntries: Array.from(archive.entries.keys()),
          usdzAssets: Array.from(archive.assets.keys()),
        },
      },
      prims: new Map(),
      rootPrims: [],
    };
  }

  const stage =
    archive.rootLayerFormat === "usdc" || isCrateBuffer(rootBytes)
      ? parseUsdcCrate(rootBytes)
      : parseUsd(utf8Decoder.decode(rootBytes));

  stage.metadata.customLayerData = {
    ...(stage.metadata.customLayerData ?? {}),
    format: "usdz",
    usdzRootLayer: archive.rootLayerName,
    usdzRootFormat: archive.rootLayerFormat,
    usdzEntries: Array.from(archive.entries.keys()),
    usdzAssets: Array.from(archive.assets.keys()),
  };

  return stage;
}
