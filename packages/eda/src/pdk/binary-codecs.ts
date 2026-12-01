// SPDX-License-Identifier: AGPL-3.0-or-later

import { encodeGdsiiBinary, parseGdsii, type GdsiiStructure } from "@modelscript/gdsii";
import type { LibertyCell, LibertyLibrary, LibertyPin, LibertyTimingArc, NldmTable2D } from "../formats/liberty.js";
import type { StdCellPin } from "../pnr/stdcells.js";
import type { PdkByteRange } from "./manifest.js";

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

export interface PdkFootprintCell {
  name: string;
  widthDb: number;
  heightDb: number;
  areaUm2: number;
  pins: Record<string, StdCellPin>;
}

export interface PdkTrackFootprints {
  siteWidthDb: number;
  rowHeightDb: number;
  dbUnitToUm: number;
  cells: Record<string, PdkFootprintCell>;
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
  0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
  0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
  0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
  0xc67178f2,
]);

/** Synchronous, zero-dependency SHA-256 hex digest that works identically in Node and browser Workers. */
export function sha256HexSync(data: Uint8Array): string {
  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const bitLen = data.length * 8;
  const paddedLen = Math.ceil((data.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(data);
  buf[data.length] = 0x80;
  const dv = new DataView(buf.buffer);
  dv.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  dv.setUint32(paddedLen - 4, bitLen >>> 0, false);

  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h[0]!,
      b = h[1]!,
      c = h[2]!,
      d = h[3]!,
      e = h[4]!,
      f = h[5]!,
      g = h[6]!,
      hh = h[7]!;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (hh + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h[0] = (h[0]! + a) >>> 0;
    h[1] = (h[1]! + b) >>> 0;
    h[2] = (h[2]! + c) >>> 0;
    h[3] = (h[3]! + d) >>> 0;
    h[4] = (h[4]! + e) >>> 0;
    h[5] = (h[5]! + f) >>> 0;
    h[6] = (h[6]! + g) >>> 0;
    h[7] = (h[7]! + hh) >>> 0;
  }

  let hex = "";
  for (let i = 0; i < 8; i++) hex += h[i]!.toString(16).padStart(8, "0");
  return hex;
}

class BinaryWriter {
  private buf = new Uint8Array(1024);
  private pos = 0;

  private ensure(extra: number): void {
    if (this.pos + extra <= this.buf.length) return;
    let nextLen = this.buf.length * 2;
    while (nextLen < this.pos + extra) nextLen *= 2;
    const next = new Uint8Array(nextLen);
    next.set(this.buf.subarray(0, this.pos));
    this.buf = next;
  }

  public writeBytes(bytes: Uint8Array): void {
    this.ensure(bytes.length);
    this.buf.set(bytes, this.pos);
    this.pos += bytes.length;
  }

  public writeU8(v: number): void {
    this.ensure(1);
    this.buf[this.pos++] = v & 0xff;
  }

  public writeU16(v: number): void {
    this.ensure(2);
    new DataView(this.buf.buffer, this.buf.byteOffset + this.pos, 2).setUint16(0, v, true);
    this.pos += 2;
  }

  public writeU32(v: number): void {
    this.ensure(4);
    new DataView(this.buf.buffer, this.buf.byteOffset + this.pos, 4).setUint32(0, v, true);
    this.pos += 4;
  }

  public writeF32(v: number): void {
    this.ensure(4);
    new DataView(this.buf.buffer, this.buf.byteOffset + this.pos, 4).setFloat32(0, v, true);
    this.pos += 4;
  }

  public writeStr(s: string): void {
    const enc = TEXT_ENCODER.encode(s);
    this.writeU16(enc.length);
    this.writeBytes(enc);
  }

  public finish(): Uint8Array {
    return this.buf.slice(0, this.pos);
  }
}

class BinaryReader {
  private readonly dv: DataView;
  public pos = 0;

  constructor(private readonly buf: Uint8Array) {
    this.dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  public readTag(): string {
    const tag = TEXT_DECODER.decode(this.buf.subarray(this.pos, this.pos + 4));
    this.pos += 4;
    return tag;
  }

  public readU8(): number {
    return this.buf[this.pos++]!;
  }

  public readU16(): number {
    const v = this.dv.getUint16(this.pos, true);
    this.pos += 2;
    return v;
  }

  public readU32(): number {
    const v = this.dv.getUint32(this.pos, true);
    this.pos += 4;
    return v;
  }

  public readF32(): number {
    const v = this.dv.getFloat32(this.pos, true);
    this.pos += 4;
    return v;
  }

  public readStr(): string {
    const len = this.readU16();
    const s = TEXT_DECODER.decode(this.buf.subarray(this.pos, this.pos + len));
    this.pos += len;
    return s;
  }
}

/** Encodes Tier-1 standard-cell footprints and site grid geometry into compact `.mslef` binary format. */
export function encodeMslef(footprints: PdkTrackFootprints): Uint8Array {
  const w = new BinaryWriter();
  w.writeBytes(TEXT_ENCODER.encode("MSLF"));
  w.writeU16(1);
  w.writeF32(footprints.siteWidthDb);
  w.writeF32(footprints.rowHeightDb);
  w.writeF32(footprints.dbUnitToUm);

  const cells = Object.values(footprints.cells);
  w.writeU32(cells.length);
  for (const c of cells) {
    w.writeStr(c.name);
    w.writeF32(c.widthDb);
    w.writeF32(c.heightDb);
    w.writeF32(c.areaUm2);
    const pinEntries = Object.entries(c.pins);
    w.writeU16(pinEntries.length);
    for (const [pName, pin] of pinEntries) {
      w.writeStr(pName);
      w.writeF32(pin.xDb);
      w.writeF32(pin.yDb);
      w.writeU16(pin.layer);
    }
  }
  return w.finish();
}

/** Decodes a binary `.mslef` buffer back into typed `PdkTrackFootprints`. */
export function decodeMslef(bytes: Uint8Array): PdkTrackFootprints {
  const r = new BinaryReader(bytes);
  const magic = r.readTag();
  if (magic !== "MSLF") throw new Error(`Invalid .mslef magic '${magic}'`);
  const version = r.readU16();
  if (version !== 1) throw new Error(`Unsupported .mslef version ${version}`);

  const siteWidthDb = r.readF32();
  const rowHeightDb = r.readF32();
  const dbUnitToUm = Number(r.readF32().toPrecision(6));
  const cellCount = r.readU32();
  const cells: Record<string, PdkFootprintCell> = {};

  for (let i = 0; i < cellCount; i++) {
    const name = r.readStr();
    const widthDb = r.readF32();
    const heightDb = r.readF32();
    const areaUm2 = r.readF32();
    const pinCount = r.readU16();
    const pins: Record<string, StdCellPin> = {};
    for (let p = 0; p < pinCount; p++) {
      const pName = r.readStr();
      pins[pName] = { xDb: r.readF32(), yDb: r.readF32(), layer: r.readU16() };
    }
    cells[name] = { name, widthDb, heightDb, areaUm2, pins };
  }

  return { siteWidthDb, rowHeightDb, dbUnitToUm, cells };
}

function writeNldmTable(w: BinaryWriter, tbl?: NldmTable2D): void {
  if (!tbl) {
    w.writeU8(0);
    return;
  }
  w.writeU8(1);
  w.writeU16(tbl.index1.length);
  w.writeU16(tbl.index2.length);
  for (const v of tbl.index1) w.writeF32(v);
  for (const v of tbl.index2) w.writeF32(v);
  for (let i = 0; i < tbl.index1.length; i++) {
    const row = tbl.values[i] ?? [];
    for (let j = 0; j < tbl.index2.length; j++) {
      w.writeF32(row[j] ?? 0);
    }
  }
}

function readNldmTable(r: BinaryReader): NldmTable2D | undefined {
  if (r.readU8() === 0) return undefined;
  const n1 = r.readU16();
  const n2 = r.readU16();
  const index1: number[] = [];
  const index2: number[] = [];
  for (let i = 0; i < n1; i++) index1.push(Number(r.readF32().toFixed(6)));
  for (let j = 0; j < n2; j++) index2.push(Number(r.readF32().toFixed(6)));
  const values: number[][] = [];
  for (let i = 0; i < n1; i++) {
    const row: number[] = [];
    for (let j = 0; j < n2; j++) row.push(Number(r.readF32().toFixed(6)));
    values.push(row);
  }
  return { index1, index2, values };
}

function encodeLibertyCellChunk(cell: LibertyCell): Uint8Array {
  const w = new BinaryWriter();
  w.writeBytes(TEXT_ENCODER.encode("MSLC"));
  w.writeStr(cell.name);
  w.writeF32(cell.areaUm2);
  w.writeF32(cell.leakagePowerNw);
  const pins = Object.values(cell.pins);
  w.writeU16(pins.length);

  for (const pin of pins) {
    w.writeStr(pin.name);
    w.writeU8(pin.direction === "output" ? 1 : pin.direction === "inout" ? 2 : 0);
    w.writeF32(pin.capacitanceFf);
    w.writeU8(pin.isClock ? 1 : 0);
    w.writeU16(pin.timings.length);
    for (const arc of pin.timings) {
      w.writeStr(arc.relatedPin);
      w.writeStr(arc.timingType ?? "");
      writeNldmTable(w, arc.cellRise);
      writeNldmTable(w, arc.cellFall);
      writeNldmTable(w, arc.riseTransition);
      writeNldmTable(w, arc.fallTransition);
      writeNldmTable(w, arc.setupRising);
      writeNldmTable(w, arc.holdRising);
    }
  }
  return w.finish();
}

/** Decodes a byte-range slice from a `.mslib` archive into a single `LibertyCell`. */
export function decodeMslibCellChunk(chunk: Uint8Array): LibertyCell {
  const r = new BinaryReader(chunk);
  const magic = r.readTag();
  if (magic !== "MSLC") throw new Error(`Invalid .mslib cell chunk magic '${magic}'`);
  const name = r.readStr();
  const areaUm2 = Number(r.readF32().toFixed(4));
  const leakagePowerNw = Number(r.readF32().toFixed(4));
  const pinCount = r.readU16();
  const pins: Record<string, LibertyPin> = {};

  for (let i = 0; i < pinCount; i++) {
    const pName = r.readStr();
    const dirCode = r.readU8();
    const direction: LibertyPin["direction"] = dirCode === 1 ? "output" : dirCode === 2 ? "inout" : "input";
    const capacitanceFf = Number(r.readF32().toFixed(4));
    const isClock = r.readU8() === 1 ? true : undefined;
    const timCount = r.readU16();
    const timings: LibertyTimingArc[] = [];
    for (let t = 0; t < timCount; t++) {
      const relatedPin = r.readStr();
      const rawType = r.readStr();
      timings.push({
        relatedPin,
        timingType: rawType || undefined,
        cellRise: readNldmTable(r),
        cellFall: readNldmTable(r),
        riseTransition: readNldmTable(r),
        fallTransition: readNldmTable(r),
        setupRising: readNldmTable(r),
        holdRising: readNldmTable(r),
      });
    }
    pins[pName] = { name: pName, direction, capacitanceFf, isClock, timings };
  }

  return { name, areaUm2, leakagePowerNw, pins };
}

/** Compiles a `LibertyLibrary` into a contiguous `.mslib` binary archive with per-cell HTTP byte ranges. */
export function encodeMslibArchive(lib: LibertyLibrary): {
  bytes: Uint8Array;
  sha256: string;
  cellRanges: Record<string, PdkByteRange>;
} {
  const header = TEXT_ENCODER.encode("MSLB\x01\x00\x00\x00");
  const chunks: Uint8Array[] = [header];
  const cellRanges: Record<string, PdkByteRange> = {};
  let offset = header.length;

  for (const cell of Object.values(lib.cells)) {
    const chunk = encodeLibertyCellChunk(cell);
    cellRanges[cell.name] = { offset, length: chunk.length, sha256: sha256HexSync(chunk) };
    chunks.push(chunk);
    offset += chunk.length;
  }

  const out = new Uint8Array(offset);
  let cursor = 0;
  for (const c of chunks) {
    out.set(c, cursor);
    cursor += c.length;
  }
  return { bytes: out, sha256: sha256HexSync(out), cellRanges };
}

/** Compiles standard-cell `GdsiiStructure[]` macros into a contiguous `.msgds` binary archive with per-cell byte ranges. */
export function encodeMsgdsArchive(
  structures: readonly GdsiiStructure[],
  dbUnitInMeters = 1e-9,
): {
  bytes: Uint8Array;
  sha256: string;
  cellRanges: Record<string, PdkByteRange>;
} {
  const header = TEXT_ENCODER.encode("MSGD\x01\x00\x00\x00");
  const chunks: Uint8Array[] = [header];
  const cellRanges: Record<string, PdkByteRange> = {};
  let offset = header.length;

  for (const s of structures) {
    const bin = encodeGdsiiBinary({
      version: 600,
      name: s.name.slice(0, 32),
      units: { dbUnitInUserUnits: dbUnitInMeters * 1e6, dbUnitInMeters },
      structures: [s],
    });
    cellRanges[s.name] = { offset, length: bin.length, sha256: sha256HexSync(bin) };
    chunks.push(bin);
    offset += bin.length;
  }

  const out = new Uint8Array(offset);
  let cursor = 0;
  for (const c of chunks) {
    out.set(c, cursor);
    cursor += c.length;
  }
  return { bytes: out, sha256: sha256HexSync(out), cellRanges };
}

/** Decodes a standalone GDSII byte-range slice from a `.msgds` archive back into its `GdsiiStructure`. */
export function decodeMsgdsCellChunk(chunk: Uint8Array): GdsiiStructure {
  const lib = parseGdsii(chunk);
  const struct = lib.structures[0];
  if (!struct) {
    throw new Error("Empty or corrupt .msgds cell chunk: no GDSII structure found.");
  }
  return struct;
}
