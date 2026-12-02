// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Clean-room Altium Designer Binary (.PcbDoc / .SchDoc OLE/CFB) Importer.
 *
 * Unpacks Microsoft OLE/CFB streams (`FileHeader`, `Board6/Data`, `Nets6/Data`,
 * `Components6/Data`, `Pads6/Data`, `Tracks6/Data`, `Vias6/Data`, `Arcs6/Data`,
 * `Polygons6/Data`, `Regions6/Data`) into ModelScript's canonical `PCBLayout`,
 * `NetlistGraph`, and schematic summaries compatible with `runDRC` and
 * `generateManufacturingFiles`.
 */

import type {
  BoardOutline,
  BomEntry,
  CopperZone,
  KeepoutRegion,
  PCBLayout,
  PadDefinition,
  PcbGraphicLine,
  TraceArc,
  TraceSegment,
  ViaDefinition,
} from "../gerber.js";
import type { Net, NetlistComponent, NetlistGraph, NetlistPin } from "../netlist.js";
import type { AltiumImportResult, AltiumSchematicImportResult } from "./altium-ascii.js";
import { getOleStream, parseOleCfb, type OleCfbArchive } from "./ole-cfb.js";

// ── Minimal Pure-TS RFC 1950 / RFC 1951 Inflate (Browser + Node Safe) ──

const LENGTH_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
];
const LENGTH_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145,
  8193, 12289, 16385, 24577,
];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

interface HuffmanTable {
  counts: Int32Array;
  symbols: Int32Array;
  maxBits: number;
}

function buildHuffmanTable(lengths: number[]): HuffmanTable {
  let maxBits = 0;
  for (const l of lengths) {
    if (l > maxBits) maxBits = l;
  }
  const counts = new Int32Array(maxBits + 1);
  for (const l of lengths) {
    if (l > 0) counts[l] = (counts[l] ?? 0) + 1;
  }
  const offsets = new Int32Array(maxBits + 1);
  let total = 0;
  for (let b = 1; b <= maxBits; b++) {
    offsets[b] = total;
    total += counts[b] ?? 0;
  }
  const symbols = new Int32Array(total);
  for (let sym = 0; sym < lengths.length; sym++) {
    const l = lengths[sym]!;
    if (l > 0) {
      const idx = offsets[l]!;
      offsets[l] = idx + 1;
      symbols[idx] = sym;
    }
  }
  return { counts, symbols, maxBits };
}

class BitStream {
  private bitPos = 0;
  constructor(
    private readonly data: Uint8Array,
    byteOffset: number,
  ) {
    this.bitPos = byteOffset * 8;
  }

  readBits(n: number): number {
    let val = 0;
    for (let i = 0; i < n; i++) {
      const byteIdx = this.bitPos >>> 3;
      if (byteIdx >= this.data.length) {
        throw new Error("Unexpected end of deflate stream.");
      }
      const bit = (this.data[byteIdx]! >>> (this.bitPos & 7)) & 1;
      val |= bit << i;
      this.bitPos++;
    }
    return val;
  }

  alignToByte(): void {
    const rem = this.bitPos & 7;
    if (rem !== 0) this.bitPos += 8 - rem;
  }

  readAlignedU16(): number {
    this.alignToByte();
    const byteIdx = this.bitPos >>> 3;
    if (byteIdx + 2 > this.data.length) {
      throw new Error("Unexpected end of stored deflate block.");
    }
    this.bitPos += 16;
    return this.data[byteIdx]! | (this.data[byteIdx + 1]! << 8);
  }

  readAlignedBytes(len: number): Uint8Array {
    this.alignToByte();
    const byteIdx = this.bitPos >>> 3;
    if (byteIdx + len > this.data.length) {
      throw new Error("Unexpected end of stored deflate payload.");
    }
    this.bitPos += len * 8;
    return this.data.subarray(byteIdx, byteIdx + len);
  }

  decodeSymbol(table: HuffmanTable): number {
    let code = 0;
    let first = 0;
    let index = 0;
    for (let len = 1; len <= table.maxBits; len++) {
      code |= this.readBits(1);
      const count = table.counts[len] ?? 0;
      if (code - count < first) {
        return table.symbols[index + (code - first)]!;
      }
      index += count;
      first = (first + count) << 1;
      code <<= 1;
    }
    throw new Error("Invalid Huffman code in deflate stream.");
  }
}

const FIXED_LIT_TABLE = (() => {
  const lens = new Array<number>(288);
  for (let i = 0; i <= 143; i++) lens[i] = 8;
  for (let i = 144; i <= 255; i++) lens[i] = 9;
  for (let i = 256; i <= 279; i++) lens[i] = 7;
  for (let i = 280; i <= 287; i++) lens[i] = 8;
  return buildHuffmanTable(lens);
})();

const FIXED_DIST_TABLE = buildHuffmanTable(new Array<number>(32).fill(5));

function inflateZlib(bytes: Uint8Array): Uint8Array {
  if (bytes.length < 6) throw new Error("Zlib stream too short.");
  const cmf = bytes[0]!;
  const flg = bytes[1]!;
  if ((cmf & 0x0f) !== 8 || ((cmf << 8) | flg) % 31 !== 0) {
    throw new Error("Invalid zlib header.");
  }
  const hasDict = (flg & 0x20) !== 0;
  const startByte = hasDict ? 6 : 2;
  const reader = new BitStream(bytes, startByte);
  const out: number[] = [];

  let bfinal = 0;
  while (bfinal === 0) {
    bfinal = reader.readBits(1);
    const btype = reader.readBits(2);
    if (btype === 0) {
      const len = reader.readAlignedU16();
      const nlen = reader.readAlignedU16();
      if ((len ^ 0xffff) !== nlen) throw new Error("Corrupt stored deflate block.");
      const raw = reader.readAlignedBytes(len);
      for (let i = 0; i < raw.length; i++) out.push(raw[i]!);
    } else if (btype === 1 || btype === 2) {
      let litTable = FIXED_LIT_TABLE;
      let distTable = FIXED_DIST_TABLE;
      if (btype === 2) {
        const hlit = reader.readBits(5) + 257;
        const hdist = reader.readBits(5) + 1;
        const hclen = reader.readBits(4) + 4;
        const clLengths = new Array<number>(19).fill(0);
        for (let i = 0; i < hclen; i++) {
          clLengths[CL_ORDER[i]!] = reader.readBits(3);
        }
        const clTable = buildHuffmanTable(clLengths);
        const allLengths: number[] = [];
        while (allLengths.length < hlit + hdist) {
          const sym = reader.decodeSymbol(clTable);
          if (sym < 16) {
            allLengths.push(sym);
          } else if (sym === 16) {
            const prev = allLengths[allLengths.length - 1] ?? 0;
            const rep = 3 + reader.readBits(2);
            for (let r = 0; r < rep; r++) allLengths.push(prev);
          } else if (sym === 17) {
            const rep = 3 + reader.readBits(3);
            for (let r = 0; r < rep; r++) allLengths.push(0);
          } else if (sym === 18) {
            const rep = 11 + reader.readBits(7);
            for (let r = 0; r < rep; r++) allLengths.push(0);
          }
        }
        litTable = buildHuffmanTable(allLengths.slice(0, hlit));
        distTable = buildHuffmanTable(allLengths.slice(hlit, hlit + hdist));
      }

      while (true) {
        const sym = reader.decodeSymbol(litTable);
        if (sym < 256) {
          out.push(sym);
        } else if (sym === 256) {
          break;
        } else {
          const lenIdx = sym - 257;
          if (lenIdx < 0 || lenIdx >= LENGTH_BASE.length) {
            throw new Error("Invalid deflate length symbol.");
          }
          const length = LENGTH_BASE[lenIdx]! + reader.readBits(LENGTH_EXTRA[lenIdx]!);
          const distSym = reader.decodeSymbol(distTable);
          if (distSym < 0 || distSym >= DIST_BASE.length) {
            throw new Error("Invalid deflate distance symbol.");
          }
          const dist = DIST_BASE[distSym]! + reader.readBits(DIST_EXTRA[distSym]!);
          if (dist > out.length) throw new Error("Invalid deflate lookback distance.");
          for (let k = 0; k < length; k++) {
            out.push(out[out.length - dist]!);
          }
        }
      }
    } else {
      throw new Error(`Unsupported deflate block type ${btype}.`);
    }
  }

  return new Uint8Array(out);
}

function maybeInflateZlib(bytes: Uint8Array): Uint8Array {
  if (bytes.length < 6) return bytes;
  const cmf = bytes[0]!;
  const flg = bytes[1]!;
  if ((cmf & 0x0f) === 8 && cmf >>> 4 <= 7 && ((cmf << 8) | flg) % 31 === 0) {
    try {
      return inflateZlib(bytes);
    } catch {
      return bytes;
    }
  }
  return bytes;
}

// ── Binary Primitive & Parameter Helpers ──

type AltiumParamRecord = Record<string, string>;

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: false });

function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

/** Convert Altium internal units (1 / 10000 mil) to millimeters. */
function altiumInternalToMm(val: number): number {
  return round6((val * 25.4) / 10_000_000);
}

function parseAltiumLengthString(raw: string | undefined, fallbackMm = 0): number {
  if (raw === undefined || raw.trim() === "") return fallbackMm;
  const trimmed = raw.trim().toLowerCase();
  const match = /^(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)(mm|mil|in|inch)?$/.exec(trimmed);
  if (!match) return fallbackMm;
  const num = Number.parseFloat(match[1]!);
  if (!Number.isFinite(num)) return fallbackMm;
  const unit = match[2];
  if (unit === "mm") return round6(num);
  if (unit === "mil") return round6(num * 0.0254);
  if (unit === "in" || unit === "inch") return round6(num * 25.4);
  return round6(num * 0.0254);
}

function parseNum(raw: string | undefined, fallback = 0): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number.parseFloat(raw.trim());
  return Number.isFinite(n) ? n : fallback;
}

function parsePipeParams(text: string): AltiumParamRecord {
  const rec: AltiumParamRecord = {};
  const parts = text.split("|");
  for (const part of parts) {
    if (!part) continue;
    const eqIdx = part.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim().toUpperCase();
    let val = part
      .slice(eqIdx + 1)
      .replace(/\0+$/, "")
      .trim();
    if (val.startsWith("%UTF8%")) val = val.slice(6);
    rec[key] = val;
  }
  return rec;
}

function mapAltiumLayerId(layerId: number): { canonical: string; isMultilayer: boolean } {
  if (layerId === 1) return { canonical: "TopCopper", isMultilayer: false };
  if (layerId >= 2 && layerId <= 31) {
    return { canonical: `InnerCopper${layerId - 1}`, isMultilayer: false };
  }
  if (layerId === 32) return { canonical: "BottomCopper", isMultilayer: false };
  if (layerId === 33) return { canonical: "TopSilkscreen", isMultilayer: false };
  if (layerId === 34) return { canonical: "BottomSilkscreen", isMultilayer: false };
  if (layerId === 35) return { canonical: "TopPaste", isMultilayer: false };
  if (layerId === 36) return { canonical: "BottomPaste", isMultilayer: false };
  if (layerId === 37) return { canonical: "TopSolderMask", isMultilayer: false };
  if (layerId === 38) return { canonical: "BottomSolderMask", isMultilayer: false };
  if (layerId >= 39 && layerId <= 54) {
    return { canonical: `InnerCopperPlane${layerId - 38}`, isMultilayer: false };
  }
  if (layerId === 56) return { canonical: "Keepout", isMultilayer: false };
  if (layerId === 74) return { canonical: "TopCopper", isMultilayer: true };
  return { canonical: "TopCopper", isMultilayer: false };
}

function mapAltiumLayerName(rawLayer: string | undefined): { canonical: string; isMultilayer: boolean } {
  if (!rawLayer) return { canonical: "TopCopper", isMultilayer: false };
  const trimmed = rawLayer.trim();
  if (/^\d+$/.test(trimmed)) {
    return mapAltiumLayerId(Number.parseInt(trimmed, 10));
  }
  const norm = trimmed.toUpperCase().replace(/[\s_-]+/g, "");
  if (norm === "TOP" || norm === "TOPLAYER" || norm === "L1") {
    return { canonical: "TopCopper", isMultilayer: false };
  }
  if (norm === "BOTTOM" || norm === "BOTTOMLAYER" || norm === "BOT") {
    return { canonical: "BottomCopper", isMultilayer: false };
  }
  const midMatch = /^(?:MID|MIDLAYER|INNER|INNERLAYER|INNERCOPPER)(\d+)$/.exec(norm);
  if (midMatch) {
    return { canonical: `InnerCopper${midMatch[1]!}`, isMultilayer: false };
  }
  if (norm === "TOPOVERLAY" || norm === "TOPSILKSCREEN" || norm === "TOPSILK") {
    return { canonical: "TopSilkscreen", isMultilayer: false };
  }
  if (norm === "BOTTOMOVERLAY" || norm === "BOTTOMSILKSCREEN" || norm === "BOTTOMSILK") {
    return { canonical: "BottomSilkscreen", isMultilayer: false };
  }
  if (norm === "MULTILAYER" || norm === "MULTI") {
    return { canonical: "TopCopper", isMultilayer: true };
  }
  if (norm === "KEEPOUT" || norm === "KEEPOUTLAYER") {
    return { canonical: "Keepout", isMultilayer: false };
  }
  if (norm === "BOARD" || norm === "BOARDOUTLINE") {
    return { canonical: "BoardOutline", isMultilayer: false };
  }
  return { canonical: trimmed, isMultilayer: false };
}

function isCopperLayer(layer: string): boolean {
  return layer === "TopCopper" || layer === "BottomCopper" || layer.startsWith("InnerCopper");
}

function mapPadShapeCode(code: number): PadDefinition["shape"] {
  if (code === 2 || code === 3) return "rect";
  if (code === 9) return "roundrect";
  if (code === 4 || code === 10) return "oval";
  return "circle";
}

function mapPadShapeName(raw: string | undefined): PadDefinition["shape"] {
  const s = (raw ?? "ROUND")
    .trim()
    .toUpperCase()
    .replace(/[\s_-]+/g, "");
  if (s === "RECTANGLE" || s === "RECT" || s === "RECTANGULAR") return "rect";
  if (s === "ROUNDEDRECTANGLE" || s === "ROUNDRECT") return "roundrect";
  if (s === "OVAL" || s === "SLOT") return "oval";
  return "circle";
}

function applyPadOrientation(
  width: number,
  height: number,
  rotDeg: number,
  shape: PadDefinition["shape"],
): { width: number; height: number; rotation?: number } {
  const norm = ((rotDeg % 360) + 360) % 360;
  if (Math.abs((norm % 180) - 90) < 1e-3) {
    return { width: height, height: width };
  }
  if (Math.abs(norm) < 1e-3 || Math.abs(norm - 180) < 1e-3 || shape === "circle") {
    return { width, height };
  }
  return { width, height, rotation: norm };
}

function computeCircleArcPoints(
  cx: number,
  cy: number,
  radius: number,
  startDeg: number,
  endDeg: number,
): { start: [number, number]; mid: [number, number]; end: [number, number] } {
  let sweep = endDeg - startDeg;
  if (sweep <= 0) sweep += 360;
  const sRad = (startDeg * Math.PI) / 180;
  const mRad = ((startDeg + sweep * 0.5) * Math.PI) / 180;
  const eRad = (endDeg * Math.PI) / 180;
  return {
    start: [round6(cx + radius * Math.cos(sRad)), round6(cy + radius * Math.sin(sRad))],
    mid: [round6(cx + radius * Math.cos(mRad)), round6(cy + radius * Math.sin(mRad))],
    end: [round6(cx + radius * Math.cos(eRad)), round6(cy + radius * Math.sin(eRad))],
  };
}

function looksLikePipeText(bytes: Uint8Array): boolean {
  if (bytes.length === 0) return false;
  let hasPipe = false;
  let hasEq = false;
  const limit = Math.min(bytes.length, 256);
  for (let i = 0; i < limit; i++) {
    const b = bytes[i]!;
    if (b === 0x7c) hasPipe = true;
    else if (b === 0x3d) hasEq = true;
    else if (b !== 0 && b < 0x09) return false;
  }
  return hasPipe && hasEq;
}

/**
 * Read length-prefixed parameter string blocks (`[u32 len][text]` or
 * `[u8 type][u32 len][text]` or raw pipe-delimited lines).
 */
function readParamStreamRecords(rawBytes: Uint8Array): AltiumParamRecord[] {
  const bytes = maybeInflateZlib(rawBytes);
  if (bytes.length === 0) return [];

  // Check for raw text stream without binary length headers
  if (bytes[0] === 0x7c) {
    const text = UTF8_DECODER.decode(bytes);
    const recs: AltiumParamRecord[] = [];
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.includes("=")) continue;
      const rec = parsePipeParams(trimmed);
      if (Object.keys(rec).length > 0) recs.push(rec);
    }
    if (recs.length > 0) return recs;
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const records: AltiumParamRecord[] = [];
  let pos = 0;

  while (pos + 4 <= bytes.length) {
    // Variant 1: [u32 len][payload]
    const len32 = view.getUint32(pos, true);
    if (len32 > 0 && pos + 4 + len32 <= bytes.length) {
      const slice = bytes.subarray(pos + 4, pos + 4 + len32);
      if (looksLikePipeText(slice)) {
        const rec = parsePipeParams(UTF8_DECODER.decode(slice));
        if (Object.keys(rec).length > 0) records.push(rec);
        pos += 4 + len32;
        continue;
      }
    }

    // Variant 2: [u8 recordType][u32 len][payload]
    if (pos + 5 <= bytes.length) {
      const lenAfterType = view.getUint32(pos + 1, true);
      if (lenAfterType > 0 && pos + 5 + lenAfterType <= bytes.length) {
        const slice = bytes.subarray(pos + 5, pos + 5 + lenAfterType);
        if (looksLikePipeText(slice)) {
          const rec = parsePipeParams(UTF8_DECODER.decode(slice));
          if (Object.keys(rec).length > 0) records.push(rec);
          pos += 5 + lenAfterType;
          continue;
        }
      }
    }

    break;
  }

  return records;
}

function readPascalString(bytes: Uint8Array, offset: number, maxLen: number): string {
  if (offset >= bytes.length || maxLen <= 0) return "";
  const strLen = Math.min(bytes[offset]!, maxLen - 1, bytes.length - offset - 1);
  if (strLen <= 0) return "";
  return UTF8_DECODER.decode(bytes.subarray(offset + 1, offset + 1 + strLen));
}

function isPrintableAscii(bytes: Uint8Array, start: number, len: number): boolean {
  if (start + len > bytes.length) return false;
  for (let i = 0; i < len; i++) {
    const b = bytes[start + i]!;
    if (b < 0x20 || b > 0x7e) return false;
  }
  return true;
}

interface BinaryRecordBlock {
  recordType: number;
  payload: Uint8Array;
  pascalName?: string;
}

/**
 * Iterate standard Altium PCB6 binary primitive blocks (`[u8 type][u32 len][payload]`
 * or `[u32 len][payload]`), as well as multi-subrecord Pad records.
 */
function readBinaryPrimitiveStream(
  rawBytes: Uint8Array,
  expectedType: number,
): { blocks: BinaryRecordBlock[]; paramRecords: AltiumParamRecord[] } {
  const bytes = maybeInflateZlib(rawBytes);
  const blocks: BinaryRecordBlock[] = [];
  const paramRecords: AltiumParamRecord[] = [];
  if (bytes.length === 0) return { blocks, paramRecords };

  if (bytes[0] === 0x7c) {
    return { blocks, paramRecords: readParamStreamRecords(bytes) };
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 0;

  while (pos < bytes.length) {
    // Check for multi-subrecord Pad (type 2 + sub0 pascal name + sub1..sub3 + sub4 main geometry + optional sub5)
    if (expectedType === 2 && bytes[pos] === 2 && pos + 5 <= bytes.length) {
      const len0 = view.getUint32(pos + 1, true);
      const isPascalSub0 =
        len0 >= 1 &&
        len0 <= 64 &&
        pos + 5 + len0 <= bytes.length &&
        bytes[pos + 5] === len0 - 1 &&
        isPrintableAscii(bytes, pos + 6, len0 - 1);

      if (isPascalSub0 && pos + 5 + len0 + 16 <= bytes.length) {
        const sub0Name = readPascalString(bytes, pos + 5, len0);
        let cur = pos + 5 + len0;
        let subOk = true;
        for (let s = 1; s <= 3; s++) {
          if (cur + 4 > bytes.length) {
            subOk = false;
            break;
          }
          const slen = view.getUint32(cur, true);
          if (slen > 1024 || cur + 4 + slen > bytes.length) {
            subOk = false;
            break;
          }
          cur += 4 + slen;
        }
        if (subOk && cur + 4 <= bytes.length) {
          const mainLen = view.getUint32(cur, true);
          if (mainLen >= 34 && cur + 4 + mainLen <= bytes.length) {
            const payload = bytes.subarray(cur + 4, cur + 4 + mainLen);
            cur += 4 + mainLen;
            // Optional subrecord 5 (corner radius / stack data)
            if (cur + 4 <= bytes.length && bytes[cur] !== 2) {
              const s5 = view.getUint32(cur, true);
              if (s5 <= 256 && cur + 4 + s5 <= bytes.length) {
                cur += 4 + s5;
              }
            }
            blocks.push({ recordType: 2, payload, pascalName: sub0Name });
            pos = cur;
            continue;
          }
        }
      }
    }

    // Standard [u8 type][u32 len][payload]
    if (pos + 5 <= bytes.length) {
      const recType = bytes[pos]!;
      const len = view.getUint32(pos + 1, true);
      if (recType === expectedType && len > 0 && pos + 5 + len <= bytes.length) {
        const payload = bytes.subarray(pos + 5, pos + 5 + len);
        if (looksLikePipeText(payload)) {
          const rec = parsePipeParams(UTF8_DECODER.decode(payload));
          if (Object.keys(rec).length > 0) paramRecords.push(rec);
        } else {
          blocks.push({ recordType: recType, payload });
        }
        pos += 5 + len;
        continue;
      }
    }

    // Fallback [u32 len][payload] without type prefix
    if (pos + 4 <= bytes.length) {
      const len = view.getUint32(pos, true);
      if (len > 0 && pos + 4 + len <= bytes.length) {
        const payload = bytes.subarray(pos + 4, pos + 4 + len);
        if (looksLikePipeText(payload)) {
          const rec = parsePipeParams(UTF8_DECODER.decode(payload));
          if (Object.keys(rec).length > 0) paramRecords.push(rec);
        } else {
          blocks.push({ recordType: expectedType, payload });
        }
        pos += 4 + len;
        continue;
      }
    }

    break;
  }

  return { blocks, paramRecords };
}

function extractParamPolygonVertices(rec: AltiumParamRecord): [number, number][] {
  const indexed = new Map<number, { x?: string; y?: string }>();
  for (const [key, val] of Object.entries(rec)) {
    const vxMatch = /^(?:VX|SA|VERTEX_?X?)(\d+)$/.exec(key);
    if (vxMatch) {
      const idx = Number.parseInt(vxMatch[1]!, 10);
      const entry = indexed.get(idx) ?? {};
      entry.x = val;
      indexed.set(idx, entry);
      continue;
    }
    const vyMatch = /^(?:VY|SB|VERTEX_?Y?)(\d+)$/.exec(key);
    if (vyMatch) {
      const idx = Number.parseInt(vyMatch[1]!, 10);
      const entry = indexed.get(idx) ?? {};
      entry.y = val;
      indexed.set(idx, entry);
    }
  }
  const keys = [...indexed.keys()].sort((a, b) => a - b);
  const verts: [number, number][] = [];
  for (const k of keys) {
    const entry = indexed.get(k)!;
    if (entry.x !== undefined && entry.y !== undefined) {
      verts.push([parseAltiumLengthString(entry.x, 0), parseAltiumLengthString(entry.y, 0)]);
    }
  }
  return verts;
}

function chainSegmentsToOutline(
  segments: Array<{ start: [number, number]; end: [number, number] }>,
): BoardOutline | null {
  if (segments.length < 3) return null;
  const remaining = segments.map((s) => ({ ...s }));
  const first = remaining.shift()!;
  const vertices: [number, number][] = [first.start, first.end];
  const eps = 1e-3;
  const distSq = (a: [number, number], b: [number, number]): number => {
    const dx = a[0] - b[0];
    const dy = a[1] - b[1];
    return dx * dx + dy * dy;
  };

  while (remaining.length > 0) {
    const tail = vertices[vertices.length - 1]!;
    let matchedIdx = -1;
    let reverse = false;
    for (let i = 0; i < remaining.length; i++) {
      const seg = remaining[i]!;
      if (distSq(tail, seg.start) <= eps * eps) {
        matchedIdx = i;
        reverse = false;
        break;
      }
      if (distSq(tail, seg.end) <= eps * eps) {
        matchedIdx = i;
        reverse = true;
        break;
      }
    }
    if (matchedIdx < 0) break;
    const [seg] = remaining.splice(matchedIdx, 1);
    const nextPt = reverse ? seg!.start : seg!.end;
    if (distSq(nextPt, vertices[0]!) <= eps * eps) break;
    vertices.push(nextPt);
  }

  return vertices.length >= 3 ? { vertices } : null;
}

// ── Binary .PcbDoc Importer ──

function getStreamDecompressed(archive: OleCfbArchive, path: string): Uint8Array | undefined {
  const raw = getOleStream(archive, path);
  return raw ? maybeInflateZlib(raw) : undefined;
}

/**
 * Import a binary Altium Designer `.PcbDoc` (OLE/CFB container) into a
 * canonical `PCBLayout`, `NetlistGraph`, and summary statistics.
 */
export function importAltiumBinaryPcb(bytes: Uint8Array): AltiumImportResult {
  const warnings: string[] = [];
  let archive: OleCfbArchive;
  try {
    archive = parseOleCfb(bytes);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    warnings.push(`Invalid OLE/CFB container: ${msg}`);
    return {
      layout: {
        traces: [],
        pads: [],
        vias: [],
        outline: null,
        netlist: { nets: [], components: [], totalPins: 0, totalConnections: 0 },
      },
      warnings,
      stats: { components: 0, pads: 0, tracks: 0, vias: 0, nets: 0 },
    };
  }

  // 1. Parse Nets6/Data
  const netByIndex = new Map<string, string>();
  const netPinsMap = new Map<string, NetlistPin[]>();
  const netSeenPins = new Map<string, Set<string>>();

  const ensureNet = (netName: string): void => {
    if (!netName) return;
    if (!netPinsMap.has(netName)) {
      netPinsMap.set(netName, []);
      netSeenPins.set(netName, new Set());
    }
  };

  const netsBytes = getStreamDecompressed(archive, "Nets6/Data");
  if (netsBytes) {
    const netRecs = readParamStreamRecords(netsBytes);
    for (let idx = 0; idx < netRecs.length; idx++) {
      const rec = netRecs[idx]!;
      const name = rec["NAME"] ?? rec["NETNAME"] ?? "";
      if (name) {
        netByIndex.set(String(idx), name);
        if (rec["ID"]) netByIndex.set(rec["ID"], name);
        ensureNet(name);
      }
    }
  }

  const resolveNetByIndex = (netIdx: number): string => {
    if (netIdx === 0xffff || netIdx < 0) return "";
    return netByIndex.get(String(netIdx)) ?? "";
  };

  const resolveNetRef = (rawNet: string | undefined): string => {
    if (rawNet === undefined || rawNet === "" || rawNet === "-1" || rawNet === "65535") return "";
    const mapped = netByIndex.get(rawNet);
    if (mapped !== undefined) return mapped;
    ensureNet(rawNet);
    return rawNet;
  };

  // 2. Parse Components6/Data
  const compByIndex = new Map<string, string>();
  const compMap = new Map<string, NetlistComponent>();
  const compPinSets = new Map<string, Set<string>>();
  const bom: Record<string, BomEntry> = {};
  let compCount = 0;

  const compsBytes = getStreamDecompressed(archive, "Components6/Data");
  if (compsBytes) {
    const compRecs = readParamStreamRecords(compsBytes);
    for (let idx = 0; idx < compRecs.length; idx++) {
      const rec = compRecs[idx]!;
      const refDes = rec["SOURCEDESIGNATOR"] ?? rec["DESIGNATOR"] ?? rec["NAME"] ?? `U${idx + 1}`;
      compByIndex.set(String(idx), refDes);
      if (rec["ID"]) compByIndex.set(rec["ID"], refDes);
      compCount++;

      const footprint = rec["PATTERN"] ?? rec["FOOTPRINT"] ?? "";
      const value = rec["COMMENT"] ?? rec["VALUE"] ?? "";
      const layerInfo = mapAltiumLayerName(rec["LAYER"] ?? "TOP");
      const x = parseAltiumLengthString(rec["X"], 0);
      const y = parseAltiumLengthString(rec["Y"], 0);
      const angle = parseNum(rec["ROTATION"], 0);

      compMap.set(refDes, {
        name: refDes,
        pins: [],
        placement: {
          footprint: footprint || null,
          layer: layerInfo.canonical,
          x,
          y,
          angle,
        },
      });
      compPinSets.set(refDes, new Set());

      const bomEntry: BomEntry = { refDes };
      if (footprint) bomEntry.footprint = footprint;
      if (value) bomEntry.value = value;
      bom[refDes] = bomEntry;
    }
  }

  const resolveCompByIndex = (compIdx: number): string => {
    if (compIdx === 0xffff || compIdx < 0) return "BOARD";
    const mapped = compByIndex.get(String(compIdx));
    if (mapped !== undefined) return mapped;
    const fallback = `U${compIdx + 1}`;
    if (!compMap.has(fallback)) {
      compMap.set(fallback, { name: fallback, pins: [], placement: null });
      compPinSets.set(fallback, new Set());
    }
    return fallback;
  };

  const resolveCompRef = (rawComp: string | undefined): string => {
    if (rawComp === undefined || rawComp === "" || rawComp === "-1" || rawComp === "65535") {
      return "BOARD";
    }
    const mapped = compByIndex.get(rawComp);
    if (mapped !== undefined) return mapped;
    if (!compMap.has(rawComp)) {
      compMap.set(rawComp, { name: rawComp, pins: [], placement: null });
      compPinSets.set(rawComp, new Set());
    }
    return rawComp;
  };

  // 3. Parse Board6/Data for board outline or sheet dimensions
  let outline: BoardOutline | null = null;
  const boardBytes = getStreamDecompressed(archive, "Board6/Data");
  if (boardBytes) {
    const boardRecs = readParamStreamRecords(boardBytes);
    for (const rec of boardRecs) {
      const verts = extractParamPolygonVertices(rec);
      if (verts.length >= 3) {
        outline = { vertices: verts };
        break;
      }
      if (!outline && rec["SHEETWIDTH"] && rec["SHEETHEIGHT"]) {
        const w = parseAltiumLengthString(rec["SHEETWIDTH"], 0);
        const h = parseAltiumLengthString(rec["SHEETHEIGHT"], 0);
        const ox = parseAltiumLengthString(rec["ORIGINX"], 0);
        const oy = parseAltiumLengthString(rec["ORIGINY"], 0);
        if (w > 0 && h > 0) {
          outline = {
            vertices: [
              [ox, oy],
              [round6(ox + w), oy],
              [round6(ox + w), round6(oy + h)],
              [ox, round6(oy + h)],
            ],
          };
        }
      }
    }
  }

  // 4. Parse Pads6/Data
  const pads: PadDefinition[] = [];
  const padsBytes = getStreamDecompressed(archive, "Pads6/Data");
  if (padsBytes) {
    const { blocks, paramRecords } = readBinaryPrimitiveStream(padsBytes, 2);
    for (const blk of blocks) {
      const p = blk.payload;
      let offset = 0;
      let pinName = blk.pascalName ?? "";

      // Check for inline pascal name prefix before 13-byte common header
      if (!pinName && p.length >= 36) {
        const nameLen = p[0]!;
        if (nameLen >= 1 && nameLen <= 32 && 1 + nameLen + 34 <= p.length && isPrintableAscii(p, 1, nameLen)) {
          pinName = UTF8_DECODER.decode(p.subarray(1, 1 + nameLen));
          offset = 1 + nameLen;
        }
      }
      if (!pinName) pinName = String(pads.length + 1);
      if (offset + 34 > p.length) continue;

      const pv = new DataView(p.buffer, p.byteOffset + offset, p.byteLength - offset);
      const layerId = pv.getUint8(0);
      const netIdx = pv.getUint16(3, true);
      const compIdx = pv.getUint16(7, true);
      const x = altiumInternalToMm(pv.getInt32(13, true));
      const y = altiumInternalToMm(pv.getInt32(17, true));
      const xSize = altiumInternalToMm(pv.getInt32(21, true));
      const ySize = altiumInternalToMm(pv.getInt32(25, true));

      const remLen = pv.byteLength;
      const isFullLayout = remLen >= 50;
      const holeSize = altiumInternalToMm(pv.getInt32(isFullLayout ? 45 : 29, true));
      const shapeCode = pv.getUint8(isFullLayout ? 49 : 33);
      const rotation =
        isFullLayout && remLen >= 60
          ? pv.getFloat64(52, true)
          : !isFullLayout && remLen >= 42
            ? pv.getFloat64(34, true)
            : 0;
      const plated =
        isFullLayout && remLen >= 61
          ? pv.getUint8(60) !== 0
          : !isFullLayout && remLen >= 43
            ? pv.getUint8(42) !== 0
            : true;

      const shape = mapPadShapeCode(shapeCode);
      const safeRot = Number.isFinite(rotation) ? rotation : 0;
      const oriented = applyPadOrientation(xSize || 1.0, ySize || xSize || 1.0, safeRot, shape);
      const layerInfo = mapAltiumLayerId(layerId || (holeSize > 0 ? 74 : 1));
      const isPth = layerInfo.isMultilayer || holeSize > 0;
      const compName = resolveCompByIndex(compIdx);
      const netName = resolveNetByIndex(netIdx);

      const padDef: PadDefinition = {
        center: [x, y],
        shape,
        width: oriented.width,
        height: oriented.height,
        drill: holeSize,
        layer: layerInfo.canonical,
        net: netName,
        component: compName,
      };
      if (oriented.rotation !== undefined) padDef.rotation = oriented.rotation;
      if (isPth) {
        padDef.layers = ["TopCopper", "BottomCopper"];
        padDef.plated = plated;
      }
      pads.push(padDef);

      compPinSets.get(compName)?.add(pinName);
      if (netName) {
        const fullPin = `${compName}.${pinName}`;
        const seen = netSeenPins.get(netName);
        if (seen && !seen.has(fullPin)) {
          seen.add(fullPin);
          netPinsMap.get(netName)!.push({ name: fullPin, component: compName, localName: pinName });
        }
      }
    }

    for (const rec of paramRecords) {
      const compName = resolveCompRef(rec["COMPONENT"]);
      const pinName = rec["NAME"] ?? String(pads.length + 1);
      const netName = resolveNetRef(rec["NET"]);
      const x = parseAltiumLengthString(rec["X"], 0);
      const y = parseAltiumLengthString(rec["Y"], 0);
      const width = parseAltiumLengthString(rec["XSIZE"] ?? rec["TOPXSIZE"] ?? rec["SIZE"], 1.0);
      const height = parseAltiumLengthString(rec["YSIZE"] ?? rec["TOPYSIZE"] ?? rec["SIZE"], width);
      const drill = parseAltiumLengthString(rec["HOLESIZE"], 0);
      const shape = mapPadShapeName(rec["SHAPE"] ?? rec["TOPSHAPE"]);
      const rot = parseNum(rec["ROTATION"], 0);
      const oriented = applyPadOrientation(width, height, rot, shape);
      const layerInfo = mapAltiumLayerName(rec["LAYER"] ?? (drill > 0 ? "MULTILAYER" : "TOP"));
      const isPth = layerInfo.isMultilayer || drill > 0;
      const plated = rec["PLATED"]?.toUpperCase() === "FALSE" ? false : true;

      const padDef: PadDefinition = {
        center: [x, y],
        shape,
        width: oriented.width,
        height: oriented.height,
        drill,
        layer: layerInfo.canonical,
        net: netName,
        component: compName,
      };
      if (oriented.rotation !== undefined) padDef.rotation = oriented.rotation;
      if (isPth) {
        padDef.layers = ["TopCopper", "BottomCopper"];
        padDef.plated = plated;
      }
      pads.push(padDef);

      compPinSets.get(compName)?.add(pinName);
      if (netName) {
        const fullPin = `${compName}.${pinName}`;
        const seen = netSeenPins.get(netName);
        if (seen && !seen.has(fullPin)) {
          seen.add(fullPin);
          netPinsMap.get(netName)!.push({ name: fullPin, component: compName, localName: pinName });
        }
      }
    }
  }

  // 5. Parse Tracks6/Data
  const traces: TraceSegment[] = [];
  const graphicLines: PcbGraphicLine[] = [];
  const outlineSegments: Array<{ start: [number, number]; end: [number, number] }> = [];
  let trackCount = 0;

  const tracksBytes = getStreamDecompressed(archive, "Tracks6/Data");
  if (tracksBytes) {
    const { blocks, paramRecords } = readBinaryPrimitiveStream(tracksBytes, 4);
    for (const blk of blocks) {
      const p = blk.payload;
      if (p.length < 33) continue;
      const pv = new DataView(p.buffer, p.byteOffset, p.byteLength);
      const layerId = pv.getUint8(0);
      const netIdx = pv.getUint16(3, true);
      const x1 = altiumInternalToMm(pv.getInt32(13, true));
      const y1 = altiumInternalToMm(pv.getInt32(17, true));
      const x2 = altiumInternalToMm(pv.getInt32(21, true));
      const y2 = altiumInternalToMm(pv.getInt32(25, true));
      const width = altiumInternalToMm(pv.getInt32(29, true)) || 0.25;
      const layerInfo = mapAltiumLayerId(layerId);

      if (layerInfo.canonical === "TopSilkscreen" || layerInfo.canonical === "BottomSilkscreen") {
        graphicLines.push({ start: [x1, y1], end: [x2, y2], width, layer: layerInfo.canonical });
      } else if (layerInfo.canonical === "Keepout") {
        outlineSegments.push({ start: [x1, y1], end: [x2, y2] });
      } else if (isCopperLayer(layerInfo.canonical)) {
        trackCount++;
        traces.push({
          start: [x1, y1],
          end: [x2, y2],
          width,
          layer: layerInfo.canonical,
          net: resolveNetByIndex(netIdx),
        });
      }
    }

    for (const rec of paramRecords) {
      const layerInfo = mapAltiumLayerName(rec["LAYER"] ?? "TOP");
      const x1 = parseAltiumLengthString(rec["X1"], 0);
      const y1 = parseAltiumLengthString(rec["Y1"], 0);
      const x2 = parseAltiumLengthString(rec["X2"], 0);
      const y2 = parseAltiumLengthString(rec["Y2"], 0);
      const width = parseAltiumLengthString(rec["WIDTH"], 0.25);

      if (layerInfo.canonical === "TopSilkscreen" || layerInfo.canonical === "BottomSilkscreen") {
        graphicLines.push({ start: [x1, y1], end: [x2, y2], width, layer: layerInfo.canonical });
      } else if (layerInfo.canonical === "BoardOutline" || layerInfo.canonical === "Keepout") {
        outlineSegments.push({ start: [x1, y1], end: [x2, y2] });
      } else if (isCopperLayer(layerInfo.canonical)) {
        trackCount++;
        traces.push({
          start: [x1, y1],
          end: [x2, y2],
          width,
          layer: layerInfo.canonical,
          net: resolveNetRef(rec["NET"]),
        });
      }
    }
  }

  // 6. Parse Vias6/Data
  const vias: ViaDefinition[] = [];
  const viasBytes = getStreamDecompressed(archive, "Vias6/Data");
  if (viasBytes) {
    const { blocks, paramRecords } = readBinaryPrimitiveStream(viasBytes, 3);
    for (const blk of blocks) {
      const p = blk.payload;
      if (p.length < 29) continue;
      const pv = new DataView(p.buffer, p.byteOffset, p.byteLength);
      const netIdx = pv.getUint16(3, true);
      const x = altiumInternalToMm(pv.getInt32(13, true));
      const y = altiumInternalToMm(pv.getInt32(17, true));
      const diameter = altiumInternalToMm(pv.getInt32(21, true));
      const drill = altiumInternalToMm(pv.getInt32(25, true)) || 0.3;
      const annularRing = diameter > drill ? round6((diameter - drill) * 0.5) : 0.15;

      const viaDef: ViaDefinition = {
        center: [x, y],
        drill,
        annularRing,
        net: resolveNetByIndex(netIdx),
      };
      if (p.length >= 31) {
        const fromL = pv.getUint8(29);
        const toL = pv.getUint8(30);
        if (fromL > 0 && toL > 0) {
          viaDef.layers = [mapAltiumLayerId(fromL).canonical, mapAltiumLayerId(toL).canonical];
        }
      }
      vias.push(viaDef);
    }

    for (const rec of paramRecords) {
      const x = parseAltiumLengthString(rec["X"], 0);
      const y = parseAltiumLengthString(rec["Y"], 0);
      const drill = parseAltiumLengthString(rec["HOLESIZE"], 0.3);
      const diameter = parseAltiumLengthString(rec["DIAMETER"], drill + 0.3);
      const annularRing = diameter > drill ? round6((diameter - drill) * 0.5) : 0.15;
      const viaDef: ViaDefinition = {
        center: [x, y],
        drill,
        annularRing,
        net: resolveNetRef(rec["NET"]),
      };
      if (rec["STARTLAYER"] && rec["ENDLAYER"]) {
        viaDef.layers = [
          mapAltiumLayerName(rec["STARTLAYER"]).canonical,
          mapAltiumLayerName(rec["ENDLAYER"]).canonical,
        ];
      }
      vias.push(viaDef);
    }
  }

  // 7. Parse Arcs6/Data
  const arcs: TraceArc[] = [];
  const arcsBytes = getStreamDecompressed(archive, "Arcs6/Data");
  if (arcsBytes) {
    const { blocks, paramRecords } = readBinaryPrimitiveStream(arcsBytes, 1);
    for (const blk of blocks) {
      const p = blk.payload;
      if (p.length < 45) continue;
      const pv = new DataView(p.buffer, p.byteOffset, p.byteLength);
      const layerId = pv.getUint8(0);
      const netIdx = pv.getUint16(3, true);
      const cx = altiumInternalToMm(pv.getInt32(13, true));
      const cy = altiumInternalToMm(pv.getInt32(17, true));
      const radius = altiumInternalToMm(pv.getInt32(21, true));
      const startAngle = pv.getFloat64(25, true);
      const endAngle = pv.getFloat64(33, true);
      const width = altiumInternalToMm(pv.getInt32(41, true)) || 0.25;
      const layerInfo = mapAltiumLayerId(layerId);
      const pts = computeCircleArcPoints(
        cx,
        cy,
        radius,
        Number.isFinite(startAngle) ? startAngle : 0,
        Number.isFinite(endAngle) ? endAngle : 90,
      );

      if (isCopperLayer(layerInfo.canonical)) {
        arcs.push({
          start: pts.start,
          mid: pts.mid,
          end: pts.end,
          width,
          layer: layerInfo.canonical,
          net: resolveNetByIndex(netIdx),
        });
      } else if (layerInfo.canonical === "TopSilkscreen" || layerInfo.canonical === "BottomSilkscreen") {
        graphicLines.push(
          { start: pts.start, end: pts.mid, width, layer: layerInfo.canonical },
          { start: pts.mid, end: pts.end, width, layer: layerInfo.canonical },
        );
      }
    }

    for (const rec of paramRecords) {
      const cx = parseAltiumLengthString(rec["LOCATION.X"] ?? rec["X"], 0);
      const cy = parseAltiumLengthString(rec["LOCATION.Y"] ?? rec["Y"], 0);
      const radius = parseAltiumLengthString(rec["RADIUS"], 1.0);
      const startAngle = parseNum(rec["STARTANGLE"], 0);
      const endAngle = parseNum(rec["ENDANGLE"], 90);
      const width = parseAltiumLengthString(rec["WIDTH"], 0.25);
      const layerInfo = mapAltiumLayerName(rec["LAYER"] ?? "TOP");
      const pts = computeCircleArcPoints(cx, cy, radius, startAngle, endAngle);

      if (isCopperLayer(layerInfo.canonical)) {
        arcs.push({
          start: pts.start,
          mid: pts.mid,
          end: pts.end,
          width,
          layer: layerInfo.canonical,
          net: resolveNetRef(rec["NET"]),
        });
      } else if (layerInfo.canonical === "TopSilkscreen" || layerInfo.canonical === "BottomSilkscreen") {
        graphicLines.push(
          { start: pts.start, end: pts.mid, width, layer: layerInfo.canonical },
          { start: pts.mid, end: pts.end, width, layer: layerInfo.canonical },
        );
      }
    }
  }

  // 8. Parse Polygons6/Data and Regions6/Data
  const zones: CopperZone[] = [];
  const keepouts: KeepoutRegion[] = [];

  for (const streamPath of ["Polygons6/Data", "Regions6/Data"]) {
    const polyBytes = getStreamDecompressed(archive, streamPath);
    if (!polyBytes) continue;
    const polyRecs = readParamStreamRecords(polyBytes);
    for (const rec of polyRecs) {
      const vertices = extractParamPolygonVertices(rec);
      if (vertices.length < 3) continue;
      const isOutline =
        rec["ISBOARDOUTLINE"]?.toUpperCase() === "TRUE" ||
        rec["KIND"]?.toUpperCase() === "BOARDOUTLINE" ||
        rec["LAYER"]?.toUpperCase() === "BOARD" ||
        rec["LAYER"]?.toUpperCase() === "BOARDOUTLINE";
      const isKeepout =
        rec["ISKEEPOUT"]?.toUpperCase() === "TRUE" || Boolean(rec["LAYER"]?.toUpperCase().includes("KEEPOUT"));

      if (isOutline) {
        outline = { vertices };
      } else if (isKeepout) {
        const layerInfo = mapAltiumLayerName(rec["LAYER"] ?? "ALL");
        keepouts.push({
          layer: layerInfo.canonical === "Keepout" ? "ALL" : layerInfo.canonical,
          vertices,
          noTracks: true,
          noVias: true,
        });
      } else {
        const layerInfo = mapAltiumLayerName(rec["LAYER"] ?? "TOP");
        if (isCopperLayer(layerInfo.canonical)) {
          zones.push({
            net: resolveNetRef(rec["NET"]),
            layer: layerInfo.canonical,
            vertices,
          });
        }
      }
    }
  }

  if (!outline && outlineSegments.length >= 3) {
    outline = chainSegmentsToOutline(outlineSegments);
  }

  // Finalize NetlistGraph
  const components: NetlistComponent[] = [];
  let totalUniquePins = 0;
  for (const [name, comp] of compMap.entries()) {
    const pins = [...(compPinSets.get(name) ?? [])];
    comp.pins = pins;
    totalUniquePins += pins.length;
    components.push(comp);
  }

  const nets: Net[] = [...netPinsMap.entries()].map(([id, pins]) => ({ id, pins }));
  const netlist: NetlistGraph = {
    nets,
    components,
    totalPins: totalUniquePins,
    totalConnections: nets.reduce((acc, n) => acc + Math.max(0, n.pins.length - 1), 0),
  };

  const layout: PCBLayout = {
    traces,
    pads,
    vias,
    outline,
    netlist,
  };
  if (arcs.length > 0) layout.arcs = arcs;
  if (zones.length > 0) layout.zones = zones;
  if (keepouts.length > 0) layout.keepouts = keepouts;
  if (graphicLines.length > 0) layout.graphicLines = graphicLines;
  if (Object.keys(bom).length > 0) layout.bom = bom;

  if (components.length === 0 && pads.length === 0 && traces.length === 0 && vias.length === 0 && nets.length === 0) {
    warnings.push("No Altium PCB6 records decoded from OLE/CFB container.");
  }

  return {
    layout,
    warnings,
    stats: {
      components: compCount > 0 ? compCount : components.length,
      pads: pads.length,
      tracks: trackCount,
      vias: vias.length,
      nets: nets.length,
    },
  };
}

// ── Binary .SchDoc Importer ──

interface SchCompBuilder {
  refDes: string;
  value: string;
  footprint: string;
  hasExplicitValueParam: boolean;
}

function parseSchFileHeaderBlocks(rawBytes: Uint8Array): AltiumParamRecord[] {
  const bytes = maybeInflateZlib(rawBytes);
  if (bytes.length === 0) return [];

  if (bytes[0] === 0x7c) {
    return readParamStreamRecords(bytes);
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const records: AltiumParamRecord[] = [];
  let pos = 0;

  while (pos + 4 <= bytes.length) {
    const header = view.getUint32(pos, true);
    const payloadLen = header & 0x00ffffff;
    const flags = (header >>> 24) & 0xff;
    pos += 4;
    if (payloadLen === 0 || pos + payloadLen > bytes.length) break;

    const payload = bytes.subarray(pos, pos + payloadLen);
    pos += payloadLen;

    if (flags === 0) {
      const text = UTF8_DECODER.decode(payload);
      const rec = parsePipeParams(text);
      if (rec["RECORD"] !== undefined) {
        records.push(rec);
      }
    }
  }

  return records;
}

/**
 * Import a binary Altium Designer `.SchDoc` (OLE/CFB container) into
 * component and net summaries matching `AltiumSchematicImportResult`.
 */
export function importAltiumBinarySchematic(bytes: Uint8Array): AltiumSchematicImportResult {
  const warnings: string[] = [];
  let archive: OleCfbArchive;
  try {
    archive = parseOleCfb(bytes);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    warnings.push(`Invalid OLE/CFB container: ${msg}`);
    return { components: [], nets: [], warnings };
  }

  const headerBytes = getOleStream(archive, "FileHeader");
  if (!headerBytes) {
    warnings.push("Missing 'FileHeader' stream in Altium binary SchDoc.");
    return { components: [], nets: [], warnings };
  }

  const records = parseSchFileHeaderBlocks(headerBytes);
  const additionalBytes = getOleStream(archive, "Additional");
  if (additionalBytes) {
    records.push(...parseSchFileHeaderBlocks(additionalBytes));
  }

  if (records.length === 0) {
    warnings.push("No Altium schematic records found in 'FileHeader' stream.");
    return { components: [], nets: [], warnings };
  }

  const compByRecordIdx = new Map<number, SchCompBuilder>();
  const components: SchCompBuilder[] = [];
  const netSet = new Set<string>();

  for (let idx = 0; idx < records.length; idx++) {
    const rec = records[idx]!;
    const recType = (rec["RECORD"] ?? "").toUpperCase();

    if (recType === "1" || recType === "COMPONENT") {
      const refDes = rec["DESIGNATOR"] ?? rec["NAME"] ?? "";
      const value = rec["COMMENT"] ?? rec["VALUE"] ?? rec["LIBREFERENCE"] ?? "";
      const footprint = rec["FOOTPRINT"] ?? rec["PACKAGEREFERENCE"] ?? rec["PATTERN"] ?? "";
      const builder: SchCompBuilder = {
        refDes,
        value,
        footprint,
        hasExplicitValueParam: false,
      };
      compByRecordIdx.set(idx, builder);
      const sheetIdx = rec["INDEXINSHEET"];
      if (sheetIdx !== undefined) {
        const parsedIdx = Number.parseInt(sheetIdx, 10);
        if (Number.isInteger(parsedIdx) && !compByRecordIdx.has(parsedIdx)) {
          compByRecordIdx.set(parsedIdx, builder);
        }
      }
      components.push(builder);
    } else if (recType === "34") {
      const ownerIdx = Number.parseInt(rec["OWNERINDEX"] ?? "-1", 10);
      const owner = compByRecordIdx.get(ownerIdx);
      const text = rec["TEXT"] ?? "";
      if (owner && text) {
        owner.refDes = text;
      }
    } else if (recType === "41") {
      const ownerIdx = Number.parseInt(rec["OWNERINDEX"] ?? "-1", 10);
      const owner = compByRecordIdx.get(ownerIdx);
      if (!owner) continue;
      const paramName = (rec["NAME"] ?? "").trim().toUpperCase();
      const paramVal = rec["TEXT"] ?? "";
      if (!paramVal) continue;

      if (paramName === "VALUE") {
        owner.value = paramVal;
        owner.hasExplicitValueParam = true;
      } else if (paramName === "COMMENT" && !owner.hasExplicitValueParam) {
        owner.value = paramVal;
      } else if (paramName === "FOOTPRINT" || paramName === "PCBFOOTPRINT" || paramName === "PACKAGE") {
        owner.footprint = paramVal;
      } else if (paramName === "DESIGNATOR" && !owner.refDes) {
        owner.refDes = paramVal;
      }
    } else if (recType === "45") {
      const ownerIdx = Number.parseInt(rec["OWNERINDEX"] ?? "-1", 10);
      const owner = compByRecordIdx.get(ownerIdx);
      const modelType = (rec["MODELTYPE"] ?? "").toUpperCase();
      const modelName = rec["MODELNAME"] ?? "";
      if (owner && modelName && (modelType === "PCBLIB" || modelType === "") && !owner.footprint) {
        owner.footprint = modelName;
      }
    } else if (recType === "17" || recType === "18" || recType === "25" || recType === "27") {
      // 17: Power Object, 18: Port, 25/27: Net Label (ignore unnamed wires lacking TEXT/NAME)
      const netName = (rec["TEXT"] ?? rec["NAME"] ?? rec["NETNAME"] ?? "").trim();
      if (netName) {
        netSet.add(netName);
      }
    }
  }

  return {
    components: components
      .filter((c) => c.refDes.length > 0 || c.value.length > 0 || c.footprint.length > 0)
      .map(({ refDes, value, footprint }) => ({ refDes, value, footprint })),
    nets: [...netSet],
    warnings,
  };
}
