// SPDX-License-Identifier: AGPL-3.0-or-later
// ZATCA Phase 1 & Phase 2 TLV codec (with BER long-form lengths) and pure-ModelScript
// ISO/IEC 18004 QR Code matrix generator (Byte Mode, Versions 1-10, ECC L/M) (`@modelscript/std/data/zatca-qr`).
import { Vector } from "@modelscript/std/coll/vector";
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { base64Encode } from "@modelscript/std/encoding/base64";
import { alloc } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";

function zatcaErr(pos: isize, msg: u8*): Error {
  return Error.withMessage(ErrorKind.InvalidInput, pos as i32, String.fromCString(msg as usize));
}

function ptrByteAt(data: u8*, idx: isize): u8 {
  unsafe {
    return data[idx];
  }
}

// ---------------------------------------------------------------------------
// ZATCA Phase 1 & Phase 2 TLV Codec (BER short + long-form length encoding)
// ---------------------------------------------------------------------------

export struct ZatcaTlvField {
  tag: u8;
  value: String;

  new(tag: u8, value: String): ZatcaTlvField {
    return ZatcaTlvField { tag: tag, value: value };
  }
}

// Encodes ZATCA TLV fields supporting short (0..127) and BER long-form lengths
// (0x81 <len> for 128..255, 0x82 <hi> <lo> for 256..65535, 0x83 for larger values).
export function encodeZatcaTlvFields(fields: Vector<ZatcaTlvField>): ByteBuffer {
  let est: isize = 0;
  for (let i: isize = 0; i < fields.len; i += 1) {
    est += fields.get(i).value.len + 4;
  }
  let buf = new ByteBuffer(est if est > 16 else 16);
  for (let i: isize = 0; i < fields.len; i += 1) {
    let f = fields.get(i);
    let n = f.value.len;
    buf.writeByte(f.tag as i32);
    if (n <= 127) {
      buf.writeByte(n as i32);
    } else if (n <= 255) {
      buf.writeByte(0x81);
      buf.writeByte(n as i32);
    } else if (n <= 65535) {
      buf.writeByte(0x82);
      buf.writeByte(((n >> 8) & 0xFF) as i32);
      buf.writeByte((n & 0xFF) as i32);
    } else {
      buf.writeByte(0x83);
      buf.writeByte(((n >> 16) & 0xFF) as i32);
      buf.writeByte(((n >> 8) & 0xFF) as i32);
      buf.writeByte((n & 0xFF) as i32);
    }
    if (n > 0) {
      buf.writeView(f.value);
    }
  }
  return buf;
}

// Decodes ZATCA TLV bytes (both short <=127 and BER long-form lengths).
export function decodeZatcaTlv(data: u8*, len: isize): Vector<ZatcaTlvField> throws Error {
  if (len < 0) throw zatcaErr(0, "zatca: negative TLV buffer length" as u8*);
  if (len > 0 && (data as usize) == 0) throw zatcaErr(0, "zatca: null TLV buffer pointer" as u8*);
  let out = new Vector<ZatcaTlvField>(8);
  let pos: isize = 0;
  while (pos < len) {
    if (pos + 2 > len) throw zatcaErr(pos, "zatca: truncated TLV header" as u8*);
    let tag = ptrByteAt(data, pos);
    pos += 1;
    let firstLen = ptrByteAt(data, pos) as i32;
    pos += 1;
    let vlen: isize = 0;
    if (firstLen < 0x80) {
      vlen = firstLen as isize;
    } else if (firstLen == 0x80) {
      throw zatcaErr(pos - 1, "zatca: indefinite BER length not supported" as u8*);
    } else {
      let numBytes = (firstLen & 0x7F) as isize;
      if (numBytes <= 0 || numBytes > 4) {
        throw zatcaErr(pos - 1, "zatca: unsupported BER length octet count" as u8*);
      }
      if (pos + numBytes > len) {
        throw zatcaErr(pos, "zatca: truncated BER length field" as u8*);
      }
      for (let b: isize = 0; b < numBytes; b += 1) {
        vlen = (vlen << 8) | (ptrByteAt(data, pos + b) as isize);
      }
      pos += numBytes;
    }
    if (vlen < 0 || pos + vlen > len) {
      throw zatcaErr(pos, "zatca: truncated TLV value" as u8*);
    }
    let val = String.new(0, 0);
    if (vlen > 0) {
      let dst: u8* = 0 as u8*;
      unsafe {
        dst = alloc(vlen as usize) as u8*;
      }
      copyBytes(dst as usize, (data as usize) + (pos as usize), vlen as usize);
      val = String.fromBytes(dst, vlen);
    }
    out.push(ZatcaTlvField.new(tag, val));
    pos += vlen;
  }
  return out;
}

// Encodes ZATCA Phase 1 simplified e-invoice QR TLV (tags 1-5) as standard Base64.
export function encodeZatcaPhase1QrBase64(
  seller: String,
  vatNo: String,
  timestamp: String,
  total: String,
  vatTotal: String
): String {
  let fields = new Vector<ZatcaTlvField>(5);
  fields.push(ZatcaTlvField.new(1u8, seller));
  fields.push(ZatcaTlvField.new(2u8, vatNo));
  fields.push(ZatcaTlvField.new(3u8, timestamp));
  fields.push(ZatcaTlvField.new(4u8, total));
  fields.push(ZatcaTlvField.new(5u8, vatTotal));
  let buf = encodeZatcaTlvFields(fields);
  return base64Encode(buf.data, buf.len);
}

// Encodes ZATCA Phase 2 e-invoice QR TLV (tags 1-8) as standard Base64.
export function encodeZatcaPhase2QrBase64(
  seller: String,
  vatNo: String,
  timestamp: String,
  total: String,
  vatTotal: String,
  xmlHash: String,
  signature: String,
  pubKey: String
): String {
  let fields = new Vector<ZatcaTlvField>(8);
  fields.push(ZatcaTlvField.new(1u8, seller));
  fields.push(ZatcaTlvField.new(2u8, vatNo));
  fields.push(ZatcaTlvField.new(3u8, timestamp));
  fields.push(ZatcaTlvField.new(4u8, total));
  fields.push(ZatcaTlvField.new(5u8, vatTotal));
  fields.push(ZatcaTlvField.new(6u8, xmlHash));
  fields.push(ZatcaTlvField.new(7u8, signature));
  fields.push(ZatcaTlvField.new(8u8, pubKey));
  let buf = encodeZatcaTlvFields(fields);
  return base64Encode(buf.data, buf.len);
}

// ---------------------------------------------------------------------------
// Pure-ModelScript ISO/IEC 18004 QR Code Matrix Generator (Byte Mode, V1-V10)
// ---------------------------------------------------------------------------

export enum QrEccLevel {
  L = 0,
  M = 1,
}

export class QrMatrix {
  version: i32;
  size: i32;
  modules: Vector<u8>;

  constructor(version: i32, size: i32, modules: Vector<u8>) {
    this.version = version;
    this.size = size;
    this.modules = modules;
  }

  get(x: i32, y: i32): bool {
    if (x < 0 || y < 0 || x >= this.size || y >= this.size) return false;
    return this.modules.get((y * this.size + x) as isize) != 0u8;
  }

  // Renders the QR matrix as a self-contained SVG string with merged horizontal dark runs.
  toSvg(modulePx: i32, quietZone: i32): String {
    let px = modulePx if modulePx > 0 else 4;
    let qz = quietZone if quietZone >= 0 else 4;
    let totalModules = this.size + 2 * qz;
    let dim = totalModules * px;
    let buf = new ByteBuffer(256 + this.size * this.size * 4);
    buf.writeString("<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 " as u8*);
    buf.writeDecimalI32(dim);
    buf.writeByte(32);
    buf.writeDecimalI32(dim);
    buf.writeString("\" width=\"" as u8*);
    buf.writeDecimalI32(dim);
    buf.writeString("\" height=\"" as u8*);
    buf.writeDecimalI32(dim);
    buf.writeString("\"><rect width=\"" as u8*);
    buf.writeDecimalI32(dim);
    buf.writeString("\" height=\"" as u8*);
    buf.writeDecimalI32(dim);
    buf.writeString("\" fill=\"#ffffff\"/>" as u8*);

    for (let y = 0; y < this.size; y += 1) {
      let x = 0;
      while (x < this.size) {
        if (this.get(x, y)) {
          let runStart = x;
          while (x < this.size && this.get(x, y)) {
            x += 1;
          }
          let rx = (runStart + qz) * px;
          let ry = (y + qz) * px;
          let rw = (x - runStart) * px;
          buf.writeString("<rect x=\"" as u8*);
          buf.writeDecimalI32(rx);
          buf.writeString("\" y=\"" as u8*);
          buf.writeDecimalI32(ry);
          buf.writeString("\" width=\"" as u8*);
          buf.writeDecimalI32(rw);
          buf.writeString("\" height=\"" as u8*);
          buf.writeDecimalI32(px);
          buf.writeString("\" fill=\"#000000\"/>" as u8*);
        } else {
          x += 1;
        }
      }
    }

    buf.writeString("</svg>" as u8*);
    return buf.toView();
  }
}

struct QrVersionSpec {
  version: i32;
  dataCodewords: i32;
  ecPerBlock: i32;
  g1Blocks: i32;
  g1Data: i32;
  g2Blocks: i32;
  g2Data: i32;
  byteCapacity: i32;
}

function getVersionSpec(version: i32, ecc: QrEccLevel): QrVersionSpec {
  if (ecc == QrEccLevel.L) {
    switch (version) {
      case 1: return QrVersionSpec { version: 1, dataCodewords: 19, ecPerBlock: 7, g1Blocks: 1, g1Data: 19, g2Blocks: 0, g2Data: 0, byteCapacity: 17 };
      case 2: return QrVersionSpec { version: 2, dataCodewords: 34, ecPerBlock: 10, g1Blocks: 1, g1Data: 34, g2Blocks: 0, g2Data: 0, byteCapacity: 32 };
      case 3: return QrVersionSpec { version: 3, dataCodewords: 55, ecPerBlock: 15, g1Blocks: 1, g1Data: 55, g2Blocks: 0, g2Data: 0, byteCapacity: 53 };
      case 4: return QrVersionSpec { version: 4, dataCodewords: 80, ecPerBlock: 20, g1Blocks: 1, g1Data: 80, g2Blocks: 0, g2Data: 0, byteCapacity: 78 };
      case 5: return QrVersionSpec { version: 5, dataCodewords: 108, ecPerBlock: 26, g1Blocks: 1, g1Data: 108, g2Blocks: 0, g2Data: 0, byteCapacity: 106 };
      case 6: return QrVersionSpec { version: 6, dataCodewords: 136, ecPerBlock: 18, g1Blocks: 2, g1Data: 68, g2Blocks: 0, g2Data: 0, byteCapacity: 134 };
      case 7: return QrVersionSpec { version: 7, dataCodewords: 156, ecPerBlock: 20, g1Blocks: 2, g1Data: 78, g2Blocks: 0, g2Data: 0, byteCapacity: 154 };
      case 8: return QrVersionSpec { version: 8, dataCodewords: 194, ecPerBlock: 24, g1Blocks: 2, g1Data: 97, g2Blocks: 0, g2Data: 0, byteCapacity: 192 };
      case 9: return QrVersionSpec { version: 9, dataCodewords: 232, ecPerBlock: 30, g1Blocks: 2, g1Data: 116, g2Blocks: 0, g2Data: 0, byteCapacity: 230 };
      default: return QrVersionSpec { version: 10, dataCodewords: 274, ecPerBlock: 18, g1Blocks: 2, g1Data: 68, g2Blocks: 2, g2Data: 69, byteCapacity: 271 };
    }
  }
  switch (version) {
    case 1: return QrVersionSpec { version: 1, dataCodewords: 16, ecPerBlock: 10, g1Blocks: 1, g1Data: 16, g2Blocks: 0, g2Data: 0, byteCapacity: 14 };
    case 2: return QrVersionSpec { version: 2, dataCodewords: 28, ecPerBlock: 16, g1Blocks: 1, g1Data: 28, g2Blocks: 0, g2Data: 0, byteCapacity: 26 };
    case 3: return QrVersionSpec { version: 3, dataCodewords: 44, ecPerBlock: 26, g1Blocks: 1, g1Data: 44, g2Blocks: 0, g2Data: 0, byteCapacity: 42 };
    case 4: return QrVersionSpec { version: 4, dataCodewords: 64, ecPerBlock: 18, g1Blocks: 2, g1Data: 32, g2Blocks: 0, g2Data: 0, byteCapacity: 62 };
    case 5: return QrVersionSpec { version: 5, dataCodewords: 86, ecPerBlock: 24, g1Blocks: 2, g1Data: 43, g2Blocks: 0, g2Data: 0, byteCapacity: 84 };
    case 6: return QrVersionSpec { version: 6, dataCodewords: 108, ecPerBlock: 16, g1Blocks: 4, g1Data: 27, g2Blocks: 0, g2Data: 0, byteCapacity: 106 };
    case 7: return QrVersionSpec { version: 7, dataCodewords: 124, ecPerBlock: 18, g1Blocks: 4, g1Data: 31, g2Blocks: 0, g2Data: 0, byteCapacity: 122 };
    case 8: return QrVersionSpec { version: 8, dataCodewords: 154, ecPerBlock: 22, g1Blocks: 2, g1Data: 38, g2Blocks: 2, g2Data: 39, byteCapacity: 152 };
    case 9: return QrVersionSpec { version: 9, dataCodewords: 182, ecPerBlock: 22, g1Blocks: 3, g1Data: 36, g2Blocks: 2, g2Data: 37, byteCapacity: 180 };
    default: return QrVersionSpec { version: 10, dataCodewords: 216, ecPerBlock: 26, g1Blocks: 4, g1Data: 43, g2Blocks: 1, g2Data: 44, byteCapacity: 213 };
  }
}

function alignmentCenters(version: i32): Vector<i32> {
  let out = new Vector<i32>(4);
  if (version == 1) return out;
  out.push(6);
  if (version == 2) out.push(18);
  else if (version == 3) out.push(22);
  else if (version == 4) out.push(26);
  else if (version == 5) out.push(30);
  else if (version == 6) out.push(34);
  else if (version == 7) { out.push(22); out.push(38); }
  else if (version == 8) { out.push(24); out.push(42); }
  else if (version == 9) { out.push(26); out.push(46); }
  else { out.push(28); out.push(50); }
  return out;
}

// GF(256) multiplication with primitive polynomial 0x11d (x^8 + x^4 + x^3 + x^2 + 1).
function gfMul(a: i32, b: i32): i32 {
  let x = a & 0xFF;
  let y = b & 0xFF;
  let r = 0;
  for (let i = 0; i < 8; i += 1) {
    if ((y & 1) != 0) r = r ^ x;
    let hi = x & 0x80;
    x = (x << 1) & 0xFF;
    if (hi != 0) x = x ^ 0x1D;
    y = y >> 1;
  }
  return r;
}

// Builds the Reed-Solomon generator polynomial of degree `degree` (excluding leading 1 coefficient).
function rsComputeGenerator(degree: i32): Vector<u8> {
  let coeffs = new Vector<u8>(degree);
  for (let i = 0; i < degree; i += 1) coeffs.push(0u8);
  coeffs.set((degree - 1) as isize, 1u8);
  let root = 1;
  for (let i = 0; i < degree; i += 1) {
    for (let j = 0; j < degree; j += 1) {
      let cur = gfMul(coeffs.get(j as isize) as i32, root);
      if (j + 1 < degree) {
        cur = cur ^ (coeffs.get((j + 1) as isize) as i32);
      }
      coeffs.set(j as isize, cur as u8);
    }
    root = gfMul(root, 2);
  }
  return coeffs;
}

function rsComputeRemainder(data: Vector<u8>, gen: Vector<u8>): Vector<u8> {
  let degree = gen.len as i32;
  let rem = new Vector<u8>(degree);
  for (let i = 0; i < degree; i += 1) rem.push(0u8);
  for (let d: isize = 0; d < data.len; d += 1) {
    let factor = (data.get(d) as i32) ^ (rem.get(0) as i32);
    for (let i = 0; i < degree - 1; i += 1) {
      rem.set(i as isize, rem.get((i + 1) as isize));
    }
    rem.set((degree - 1) as isize, 0u8);
    for (let i = 0; i < degree; i += 1) {
      let updated = (rem.get(i as isize) as i32) ^ gfMul(gen.get(i as isize) as i32, factor);
      rem.set(i as isize, updated as u8);
    }
  }
  return rem;
}

struct BitWriter {
  bytes: Vector<u8>;
  bitCount: i32;
}

function newBitWriter(): BitWriter {
  return BitWriter {
    bytes: new Vector<u8>(64),
    bitCount: 0,
  };
}

function bwPushBits(bw: BitWriter, value: i32, numBits: i32): void {
  for (let i = numBits - 1; i >= 0; i -= 1) {
    let bit = (value >> i) & 1;
    let byteIdx = (bw.bitCount >> 3) as isize;
    if (byteIdx >= bw.bytes.len) {
      bw.bytes.push(0u8);
    }
    if (bit != 0) {
      let shift = 7 - (bw.bitCount & 7);
      let cur = bw.bytes.get(byteIdx) as i32;
      bw.bytes.set(byteIdx, (cur | (1 << shift)) as u8);
    }
    bw.bitCount += 1;
  }
}

function buildDataCodewords(payload: String, spec: QrVersionSpec): Vector<u8> {
  let bw = newBitWriter();
  // Mode indicator: Byte mode = 0b0100.
  bwPushBits(bw, 4, 4);
  // Character count indicator: 8 bits for V1-V9, 16 bits for V10+.
  let ccBits = 8 if spec.version <= 9 else 16;
  bwPushBits(bw, payload.len as i32, ccBits);
  for (let i: isize = 0; i < payload.len; i += 1) {
    bwPushBits(bw, ptrByteAt(payload.data, i) as i32, 8);
  }
  let capBits = spec.dataCodewords * 8;
  let termBits = capBits - bw.bitCount;
  if (termBits > 4) termBits = 4;
  bwPushBits(bw, 0, termBits);
  // Pad to byte boundary.
  let rem = bw.bitCount & 7;
  if (rem != 0) {
    bwPushBits(bw, 0, 8 - rem);
  }
  // Pad remaining codewords with alternating 0xEC / 0x11.
  let padByte = 0xEC;
  while (bw.bytes.len < (spec.dataCodewords as isize)) {
    bw.bytes.push(padByte as u8);
    padByte = 0x11 if padByte == 0xEC else 0xEC;
  }
  return bw.bytes;
}

struct RsBlock {
  data: Vector<u8>;
  ec: Vector<u8>;
}

function interleaveWithEcc(dataCw: Vector<u8>, spec: QrVersionSpec): Vector<u8> {
  let gen = rsComputeGenerator(spec.ecPerBlock);
  let totalBlocks = spec.g1Blocks + spec.g2Blocks;
  let blocks = new Vector<RsBlock>(totalBlocks as isize);
  let pos: isize = 0;

  for (let b = 0; b < totalBlocks; b += 1) {
    let bLen = spec.g1Data if b < spec.g1Blocks else spec.g2Data;
    let dVec = new Vector<u8>(bLen as isize);
    for (let i = 0; i < bLen; i += 1) {
      dVec.push(dataCw.get(pos));
      pos += 1;
    }
    let ecVec = rsComputeRemainder(dVec, gen);
    blocks.push(RsBlock { data: dVec, ec: ecVec });
  }

  let maxDataLen = spec.g2Data if spec.g2Blocks > 0 else spec.g1Data;
  let out = new Vector<u8>((spec.dataCodewords + totalBlocks * spec.ecPerBlock) as isize);

  for (let i = 0; i < maxDataLen; i += 1) {
    for (let b = 0; b < totalBlocks; b += 1) {
      let bd = blocks.get(b as isize).data;
      if ((i as isize) < bd.len) {
        out.push(bd.get(i as isize));
      }
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i += 1) {
    for (let b = 0; b < totalBlocks; b += 1) {
      out.push(blocks.get(b as isize).ec.get(i as isize));
    }
  }
  return out;
}

function setMod(mods: Vector<u8>, isFunc: Vector<u8>, size: i32, x: i32, y: i32, dark: bool): void {
  if (x < 0 || y < 0 || x >= size || y >= size) return;
  let idx = (y * size + x) as isize;
  mods.set(idx, 1u8 if dark else 0u8);
  isFunc.set(idx, 1u8);
}

function drawFinderPattern(mods: Vector<u8>, isFunc: Vector<u8>, size: i32, ox: i32, oy: i32): void {
  for (let dy = -1; dy <= 7; dy += 1) {
    for (let dx = -1; dx <= 7; dx += 1) {
      let x = ox + dx;
      let y = oy + dy;
      if (x < 0 || y < 0 || x >= size || y >= size) continue;
      let inBorder = dx == 0 || dx == 6 || dy == 0 || dy == 6;
      let inCenter = dx >= 2 && dx <= 4 && dy >= 2 && dy <= 4;
      let inSep = dx == -1 || dx == 7 || dy == -1 || dy == 7;
      let dark = (!inSep) && (inBorder || inCenter);
      setMod(mods, isFunc, size, x, y, dark);
    }
  }
}

function drawAlignmentPattern(mods: Vector<u8>, isFunc: Vector<u8>, size: i32, cx: i32, cy: i32): void {
  for (let dy = -2; dy <= 2; dy += 1) {
    for (let dx = -2; dx <= 2; dx += 1) {
      let dist = dx if dx >= 0 else -dx;
      let distY = dy if dy >= 0 else -dy;
      let d = dist if dist > distY else distY;
      setMod(mods, isFunc, size, cx + dx, cy + dy, d != 1);
    }
  }
}

function computeFormatBits(ecc: QrEccLevel, mask: i32): i32 {
  let eccBits = 1 if ecc == QrEccLevel.L else 0;
  let data = (eccBits << 3) | (mask & 7);
  let rem = data;
  for (let i = 0; i < 10; i += 1) {
    rem = (rem << 1) ^ (((rem >> 9) & 1) * 0x537);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function drawFormatInfo(mods: Vector<u8>, isFunc: Vector<u8>, size: i32, ecc: QrEccLevel, mask: i32): void {
  let bits = computeFormatBits(ecc, mask);

  // Copy 1: around top-left finder (bit 14 at (0, 8) .. bit 0 at (8, 0)).
  for (let i = 0; i < 6; i += 1) {
    setMod(mods, isFunc, size, i, 8, ((bits >> (14 - i)) & 1) != 0);
  }
  setMod(mods, isFunc, size, 7, 8, ((bits >> 8) & 1) != 0);
  setMod(mods, isFunc, size, 8, 8, ((bits >> 7) & 1) != 0);
  setMod(mods, isFunc, size, 8, 7, ((bits >> 6) & 1) != 0);
  for (let i = 0; i < 6; i += 1) {
    setMod(mods, isFunc, size, 8, 5 - i, ((bits >> (5 - i)) & 1) != 0);
  }

  // Copy 2: bottom-left (bits 14..8) and top-right (bits 7..0).
  for (let i = 0; i < 7; i += 1) {
    setMod(mods, isFunc, size, 8, size - 1 - i, ((bits >> (14 - i)) & 1) != 0);
  }
  for (let i = 0; i < 8; i += 1) {
    setMod(mods, isFunc, size, size - 8 + i, 8, ((bits >> (7 - i)) & 1) != 0);
  }

  // Fixed dark module at (8, 4 * version + 9) == (8, size - 8).
  setMod(mods, isFunc, size, 8, size - 8, true);
}

function drawVersionInfo(mods: Vector<u8>, isFunc: Vector<u8>, version: i32, size: i32): void {
  if (version < 7) return;
  let rem = version;
  for (let i = 0; i < 12; i += 1) {
    rem = (rem << 1) ^ (((rem >> 11) & 1) * 0x1F25);
  }
  let bits = (version << 12) | rem;
  for (let i = 0; i < 18; i += 1) {
    let dark = ((bits >> i) & 1) != 0;
    let a = size - 11 + (i % 3);
    let b = i / 3;
    setMod(mods, isFunc, size, a, b, dark);
    setMod(mods, isFunc, size, b, a, dark);
  }
}

function drawFunctionPatterns(mods: Vector<u8>, isFunc: Vector<u8>, version: i32, size: i32, ecc: QrEccLevel): void {
  // Timing patterns (row 6 and col 6).
  for (let i = 0; i < size; i += 1) {
    setMod(mods, isFunc, size, 6, i, (i & 1) == 0);
    setMod(mods, isFunc, size, i, 6, (i & 1) == 0);
  }

  // Three finder patterns + white separators.
  drawFinderPattern(mods, isFunc, size, 0, 0);
  drawFinderPattern(mods, isFunc, size, size - 7, 0);
  drawFinderPattern(mods, isFunc, size, 0, size - 7);

  // Alignment patterns (Versions 2-10).
  let centers = alignmentCenters(version);
  let lastIdx = centers.len - 1;
  for (let iy: isize = 0; iy < centers.len; iy += 1) {
    for (let ix: isize = 0; ix < centers.len; ix += 1) {
      let skipTopLeft = ix == 0 && iy == 0;
      let skipTopRight = ix == lastIdx && iy == 0;
      let skipBottomLeft = ix == 0 && iy == lastIdx;
      if (!skipTopLeft && !skipTopRight && !skipBottomLeft) {
        drawAlignmentPattern(mods, isFunc, size, centers.get(ix), centers.get(iy));
      }
    }
  }

  // Reserve format & version info regions so data placement skips them cleanly.
  drawFormatInfo(mods, isFunc, size, ecc, 0);
  drawVersionInfo(mods, isFunc, version, size);
}

function placeDataBits(mods: Vector<u8>, isFunc: Vector<u8>, size: i32, codewords: Vector<u8>): void {
  let totalBits = (codewords.len as i32) * 8;
  let bitIdx = 0;
  let right = size - 1;
  while (right >= 1) {
    if (right == 6) right = 5;
    for (let vert = 0; vert < size; vert += 1) {
      for (let j = 0; j < 2; j += 1) {
        let x = right - j;
        let upward = (((right + 1) & 2) == 0);
        let y = (size - 1 - vert) if upward else vert;
        let idx = (y * size + x) as isize;
        if (isFunc.get(idx) == 0u8) {
          let dark = false;
          if (bitIdx < totalBits) {
            let cw = codewords.get((bitIdx >> 3) as isize) as i32;
            dark = ((cw >> (7 - (bitIdx & 7))) & 1) != 0;
            bitIdx += 1;
          }
          mods.set(idx, 1u8 if dark else 0u8);
        }
      }
    }
    right -= 2;
  }
}

function maskBit(mask: i32, x: i32, y: i32): bool {
  switch (mask) {
    case 0: return ((x + y) & 1) == 0;
    case 1: return (y & 1) == 0;
    case 2: return (x % 3) == 0;
    case 3: return ((x + y) % 3) == 0;
    case 4: return (((y / 2) + (x / 3)) & 1) == 0;
    case 5: return (((x * y) % 2) + ((x * y) % 3)) == 0;
    case 6: return ((((x * y) % 2) + ((x * y) % 3)) & 1) == 0;
    default: return ((((x + y) & 1) + ((x * y) % 3)) & 1) == 0;
  }
}

function applyMask(mods: Vector<u8>, isFunc: Vector<u8>, size: i32, mask: i32): void {
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let idx = (y * size + x) as isize;
      if (isFunc.get(idx) == 0u8 && maskBit(mask, x, y)) {
        mods.set(idx, (mods.get(idx) ^ 1u8) as u8);
      }
    }
  }
}

function penaltyRun(runLen: i32): i32 {
  return (runLen - 2) if runLen >= 5 else 0;
}

function computePenalty(mods: Vector<u8>, size: i32): i32 {
  let score = 0;
  let darkCount = 0;

  // Rule 1: horizontal runs of >= 5 identical modules.
  for (let y = 0; y < size; y += 1) {
    let runColor = mods.get((y * size) as isize);
    let runLen = 1;
    if (runColor != 0u8) darkCount += 1;
    for (let x = 1; x < size; x += 1) {
      let c = mods.get((y * size + x) as isize);
      if (c != 0u8) darkCount += 1;
      if (c == runColor) {
        runLen += 1;
      } else {
        score += penaltyRun(runLen);
        runColor = c;
        runLen = 1;
      }
    }
    score += penaltyRun(runLen);
  }

  // Rule 1: vertical runs of >= 5 identical modules.
  for (let x = 0; x < size; x += 1) {
    let runColor = mods.get(x as isize);
    let runLen = 1;
    for (let y = 1; y < size; y += 1) {
      let c = mods.get((y * size + x) as isize);
      if (c == runColor) {
        runLen += 1;
      } else {
        score += penaltyRun(runLen);
        runColor = c;
        runLen = 1;
      }
    }
    score += penaltyRun(runLen);
  }

  // Rule 2: 2x2 blocks of identical color.
  for (let y = 0; y < size - 1; y += 1) {
    for (let x = 0; x < size - 1; x += 1) {
      let c = mods.get((y * size + x) as isize);
      if (
        c == mods.get((y * size + x + 1) as isize) &&
        c == mods.get(((y + 1) * size + x) as isize) &&
        c == mods.get(((y + 1) * size + x + 1) as isize)
      ) {
        score += 3;
      }
    }
  }

  // Rule 4: dark module ratio deviation from 50%.
  let total = size * size;
  let pct = (darkCount * 100) / total;
  let diff = pct - 50;
  if (diff < 0) diff = -diff;
  score += (diff / 5) * 10;

  return score;
}

// Encodes an arbitrary byte payload into an ISO/IEC 18004 QR code (Byte Mode, Versions 1-10 auto-selected).
export function encodeQrCode(payload: String, ecc: QrEccLevel): QrMatrix throws Error {
  let chosenVersion = -1;
  for (let v = 1; v <= 10; v += 1) {
    let spec = getVersionSpec(v, ecc);
    if (payload.len <= (spec.byteCapacity as isize)) {
      chosenVersion = v;
      break;
    }
  }
  if (chosenVersion < 0) {
    throw zatcaErr(payload.len, "qr: payload exceeds Version 10 capacity" as u8*);
  }

  let spec = getVersionSpec(chosenVersion, ecc);
  let size = 17 + 4 * chosenVersion;
  let area = (size * size) as isize;
  let mods = new Vector<u8>(area);
  let isFunc = new Vector<u8>(area);
  for (let i: isize = 0; i < area; i += 1) {
    mods.push(0u8);
    isFunc.push(0u8);
  }

  drawFunctionPatterns(mods, isFunc, chosenVersion, size, ecc);

  let dataCw = buildDataCodewords(payload, spec);
  let allCw = interleaveWithEcc(dataCw, spec);
  placeDataBits(mods, isFunc, size, allCw);

  // Select best mask pattern 0..7.
  let bestMask = 0;
  let bestPenalty = 2147483647;
  for (let m = 0; m < 8; m += 1) {
    applyMask(mods, isFunc, size, m);
    drawFormatInfo(mods, isFunc, size, ecc, m);
    let p = computePenalty(mods, size);
    if (p < bestPenalty) {
      bestPenalty = p;
      bestMask = m;
    }
    // Revert mask (XOR is self-inverse).
    applyMask(mods, isFunc, size, m);
  }

  applyMask(mods, isFunc, size, bestMask);
  drawFormatInfo(mods, isFunc, size, ecc, bestMask);

  return new QrMatrix(chosenVersion, size, mods);
}
