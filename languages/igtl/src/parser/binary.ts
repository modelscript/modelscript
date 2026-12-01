// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/igtl — OpenIGTLink Binary Wire-Protocol Decoder (v1 / v2+).
 *
 * Implements:
 * - Standard 58-byte big-endian OpenIGTLink header parsing
 * - ECMA-182 CRC-64 (poly 0x42F0E1EBA9EA3693) verification over body bytes
 * - OpenIGTLink v2+ optional 12-byte extended header handling
 * - Multi-frame binary stream decoding
 * - Body decoding for TRANSFORM, POSITION, IMAGE, STATUS, STRING, and TDATA
 */

import type {
  IgtlDocument,
  IgtlImageMetadata,
  IgtlMessageRecord,
  IgtlSourceRange,
  IgtlTransformDefinition,
  Matrix4x4,
} from "../types.js";

export const IGTL_HEADER_SIZE = 58;
export const IGTL_CRC64_ECMA182_POLY = 0x42f0e1eba9ea3693n;

const CRC64_MASK = 0xffffffffffffffffn;
const CRC64_MSB = 0x8000000000000000n;

const CRC64_TABLE: BigUint64Array = (() => {
  const table = new BigUint64Array(256);
  for (let i = 0; i < 256; i++) {
    let crc = BigInt(i) << 56n;
    for (let j = 0; j < 8; j++) {
      if ((crc & CRC64_MSB) !== 0n) {
        crc = ((crc << 1n) ^ IGTL_CRC64_ECMA182_POLY) & CRC64_MASK;
      } else {
        crc = (crc << 1n) & CRC64_MASK;
      }
    }
    table[i] = crc;
  }
  return table;
})();

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: false });

/**
 * Computes the ECMA-182 64-bit CRC used by OpenIGTLink (`igtl_crc64`).
 */
export function computeIgtlCrc64(data: Uint8Array): bigint {
  let crc = 0n;
  for (let i = 0; i < data.length; i++) {
    const idx = Number((crc >> 56n) ^ BigInt(data[i]!));
    crc = ((crc << 8n) ^ CRC64_TABLE[idx]!) & CRC64_MASK;
  }
  return crc;
}

function decodeAsciiNullPadded(bytes: Uint8Array, start: number, end: number): string {
  let actualEnd = start;
  while (actualEnd < end && bytes[actualEnd] !== 0) {
    actualEnd++;
  }
  let out = "";
  for (let i = start; i < actualEnd; i++) {
    out += String.fromCharCode(bytes[i]!);
  }
  return out;
}

function decodeUtf8NullPadded(bytes: Uint8Array, start: number, end: number): string {
  let actualEnd = start;
  while (actualEnd < end && bytes[actualEnd] !== 0) {
    actualEnd++;
  }
  return UTF8_DECODER.decode(bytes.subarray(start, actualEnd));
}

function splitTransformDeviceName(rawName: string): { from: string; to: string; rawName: string } {
  const idx = rawName.indexOf("To");
  if (idx > 0 && idx < rawName.length - 2) {
    return {
      from: rawName.slice(0, idx),
      to: rawName.slice(idx + 2),
      rawName,
    };
  }
  return { from: rawName || "Unknown", to: "Reference", rawName };
}

function decodeTransformMatrix(dv: DataView, byteOffset: number): Matrix4x4 {
  const f = (idx: number): number => dv.getFloat32(byteOffset + idx * 4, false);
  // OpenIGTLink float32[12]: [tx, ty, tz, sx, sy, sz, nx, ny, nz, px, py, pz]
  return [f(0), f(3), f(6), f(9), f(1), f(4), f(7), f(10), f(2), f(5), f(8), f(11), 0, 0, 0, 1];
}

function quaternionPositionToMatrix(
  pos: [number, number, number],
  quat: [number, number, number, number],
): Matrix4x4 | undefined {
  const [qx, qy, qz, qw] = quat;
  const norm = Math.hypot(qx, qy, qz, qw);
  if (!(norm > 1e-9) || !Number.isFinite(norm)) return undefined;
  const x = qx / norm;
  const y = qy / norm;
  const z = qz / norm;
  const w = qw / norm;
  const xx = x * x;
  const yy = y * y;
  const zz = z * z;
  const xy = x * y;
  const xz = x * z;
  const yz = y * z;
  const wx = w * x;
  const wy = w * y;
  const wz = w * z;

  return [
    1 - 2 * (yy + zz),
    2 * (xy - wz),
    2 * (xz + wy),
    pos[0],
    2 * (xy + wz),
    1 - 2 * (xx + zz),
    2 * (yz - wx),
    pos[1],
    2 * (xz - wy),
    2 * (yz + wx),
    1 - 2 * (xx + yy),
    pos[2],
    0,
    0,
    0,
    1,
  ];
}

function makeBinaryRange(startOffset: number, endOffset: number): IgtlSourceRange {
  return {
    startOffset,
    endOffset,
    startLine: 1,
    startColumn: startOffset + 1,
    endLine: 1,
    endColumn: endOffset + 1,
  };
}

/**
 * Returns true if `bytes` appear to start with UTF-8 XML or JSON text rather than a binary OpenIGTLink frame.
 */
export function isLikelyIgtlTextBytes(bytes: Uint8Array): boolean {
  let i = 0;
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    i = 3;
  }
  while (i < bytes.length) {
    const b = bytes[i]!;
    if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) {
      i++;
      continue;
    }
    return b === 0x3c /* '<' */ || b === 0x7b; /* '{' */
  }
  return false;
}

/**
 * Detects whether a `string` (such as a `latin1`-decoded binary buffer) contains an OpenIGTLink binary header.
 */
export function isLikelyIgtlBinaryString(text: string): boolean {
  if (text.length < IGTL_HEADER_SIZE) return false;

  // Reject XML or JSON text immediately
  const trimmedStart = text.trimStart();
  if (trimmedStart.startsWith("<") || trimmedStart.startsWith("{")) return false;

  for (let i = 0; i < IGTL_HEADER_SIZE; i++) {
    if (text.charCodeAt(i) > 0xff) return false;
  }

  const version = ((text.charCodeAt(0) & 0xff) << 8) | (text.charCodeAt(1) & 0xff);
  if (version < 1 || version > 10) return false;

  // Bytes 2..14 must be a valid non-empty ASCII message type with trailing null padding
  let sawNull = false;
  let typeLen = 0;
  for (let i = 2; i < 14; i++) {
    const ch = text.charCodeAt(i) & 0xff;
    if (ch === 0) {
      sawNull = true;
    } else if (sawNull) {
      return false;
    } else if ((ch >= 0x41 && ch <= 0x5a) || (ch >= 0x30 && ch <= 0x39) || ch === 0x5f || (ch >= 0x61 && ch <= 0x7a)) {
      typeLen++;
    } else {
      return false;
    }
  }
  return typeLen > 0;
}

export function latin1StringToBytes(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) {
    bytes[i] = text.charCodeAt(i) & 0xff;
  }
  return bytes;
}

export interface ParseIgtlBinaryOptions {
  sourceUri?: string | undefined;
  verifyCrc?: boolean | undefined;
}

/**
 * Decodes one or more concatenated OpenIGTLink binary wire-protocol frames (v1 / v2+).
 */
export function parseIgtlBinary(bytes: Uint8Array, options?: ParseIgtlBinaryOptions): IgtlDocument {
  if (bytes.length < IGTL_HEADER_SIZE) {
    throw new Error(`OpenIGTLink binary stream too short (${bytes.length} < ${IGTL_HEADER_SIZE} bytes).`);
  }

  const verifyCrc = options?.verifyCrc ?? true;
  const messages: IgtlMessageRecord[] = [];
  const transforms: IgtlTransformDefinition[] = [];
  const transformIndexByEdge = new Map<string, number>();

  let firstVersion = 1;
  let offset = 0;
  let frameIndex = 0;

  while (offset < bytes.length) {
    const remaining = bytes.length - offset;
    if (remaining < IGTL_HEADER_SIZE) {
      throw new Error(
        `Truncated OpenIGTLink header at byte offset ${offset} (${remaining} < ${IGTL_HEADER_SIZE} bytes).`,
      );
    }

    const dv = new DataView(bytes.buffer, bytes.byteOffset + offset, remaining);
    const headerVersion = dv.getUint16(0, false);
    if (frameIndex === 0) {
      firstVersion = headerVersion;
    }
    if (headerVersion < 1) {
      throw new Error(`Invalid OpenIGTLink header version '${headerVersion}' at byte offset ${offset}.`);
    }

    const messageType = decodeAsciiNullPadded(bytes, offset + 2, offset + 14);
    if (!messageType) {
      throw new Error(`Empty OpenIGTLink message type in header at byte offset ${offset}.`);
    }
    const deviceName = decodeAsciiNullPadded(bytes, offset + 14, offset + 34);
    const timestampRaw = dv.getBigUint64(34, false);
    const bodySizeBig = dv.getBigUint64(42, false);
    const crc64 = dv.getBigUint64(50, false);

    if (bodySizeBig > BigInt(remaining - IGTL_HEADER_SIZE)) {
      throw new Error(
        `Truncated OpenIGTLink '${messageType}' body at byte offset ${offset}: expected ${bodySizeBig} bytes, remaining ${remaining - IGTL_HEADER_SIZE} bytes.`,
      );
    }

    const bodySize = Number(bodySizeBig);
    const bodyStart = offset + IGTL_HEADER_SIZE;
    const frameEnd = bodyStart + bodySize;
    const bodyBytes = bytes.subarray(bodyStart, frameEnd);

    const computedCrc = computeIgtlCrc64(bodyBytes);
    const crcValid = computedCrc === crc64;
    if (verifyCrc && !crcValid) {
      throw new Error(
        `OpenIGTLink CRC-64 mismatch for frame #${frameIndex} ('${messageType}', device '${deviceName}') at byte offset ${offset}: expected 0x${crc64.toString(16).padStart(16, "0")}, got 0x${computedCrc.toString(16).padStart(16, "0")}.`,
      );
    }

    const sec = Number(timestampRaw >> 32n);
    const frac = Number(timestampRaw & 0xffffffffn) / 4294967296;
    const timestampSec = sec + frac;
    const frameRange = makeBinaryRange(offset, frameEnd);

    // Handle optional OpenIGTLink v2+ 12-byte extended header + metadata trailer
    let contentOffsetInBody = 0;
    let contentLength = bodySize;
    if (headerVersion >= 2 && bodySize >= 12) {
      const extHeaderSize = dv.getUint16(IGTL_HEADER_SIZE, false);
      const metaDataHeaderSize = dv.getUint16(IGTL_HEADER_SIZE + 2, false);
      const metaDataSize = dv.getUint32(IGTL_HEADER_SIZE + 4, false);
      const upperType = messageType.toUpperCase();
      const totalExtAndMeta = extHeaderSize + metaDataHeaderSize + metaDataSize;
      const isPlainV1Payload =
        (upperType === "TRANSFORM" && bodySize === 48) ||
        (upperType === "POSITION" && (bodySize === 28 || bodySize === 12)) ||
        (upperType === "IMAGE" && bodySize === 72);

      if (!isPlainV1Payload && extHeaderSize >= 12 && totalExtAndMeta <= bodySize) {
        contentOffsetInBody = extHeaderSize;
        contentLength = bodySize - totalExtAndMeta;
      }
    }

    const contentAbsStart = bodyStart + contentOffsetInBody;
    const contentDv = new DataView(bytes.buffer, bytes.byteOffset + contentAbsStart, contentLength);
    const upperType = messageType.toUpperCase();
    const parsedName = splitTransformDeviceName(deviceName);

    const rec: IgtlMessageRecord = {
      deviceName,
      messageType: upperType,
      headerVersion,
      timestampSec,
      bodySize,
      crc64: `0x${crc64.toString(16).padStart(16, "0")}`,
      crcValid,
      fromFrame: parsedName.from,
      toFrame: parsedName.to,
      range: frameRange,
    };

    const upsertTransform = (from: string, to: string, matrix: Matrix4x4): void => {
      const edgeKey = `${from}->${to}`;
      const existingIdx = transformIndexByEdge.get(edgeKey);
      const tfDef: IgtlTransformDefinition = {
        from,
        to,
        matrix,
        range: frameRange,
      };
      if (existingIdx !== undefined) {
        transforms[existingIdx] = tfDef;
      } else {
        transformIndexByEdge.set(edgeKey, transforms.length);
        transforms.push(tfDef);
      }
    };

    if (upperType === "TRANSFORM" && contentLength >= 48) {
      const matrix = decodeTransformMatrix(contentDv, 0);
      rec.matrix = matrix;
      upsertTransform(parsedName.from, parsedName.to, matrix);
    } else if (upperType === "POSITION" && contentLength >= 12) {
      const position: [number, number, number] = [
        contentDv.getFloat32(0, false),
        contentDv.getFloat32(4, false),
        contentDv.getFloat32(8, false),
      ];
      rec.position = position;
      if (contentLength >= 28) {
        const quaternion: [number, number, number, number] = [
          contentDv.getFloat32(12, false),
          contentDv.getFloat32(16, false),
          contentDv.getFloat32(20, false),
          contentDv.getFloat32(24, false),
        ];
        rec.quaternion = quaternion;
        const mat = quaternionPositionToMatrix(position, quaternion);
        if (mat) {
          rec.matrix = mat;
        }
      }
    } else if (upperType === "STATUS" && contentLength >= 30) {
      rec.statusCode = contentDv.getUint16(0, false);
      rec.statusSubCode = Number(contentDv.getBigInt64(2, false));
      rec.statusErrorName = decodeAsciiNullPadded(bytes, contentAbsStart + 10, contentAbsStart + 30);
      if (contentLength > 30) {
        rec.statusMessage = decodeUtf8NullPadded(bytes, contentAbsStart + 30, contentAbsStart + contentLength);
      }
    } else if (upperType === "STRING" && contentLength >= 4) {
      const encoding = contentDv.getUint16(0, false);
      const strLen = contentDv.getUint16(2, false);
      const actualLen = Math.min(strLen, contentLength - 4);
      rec.stringEncoding = encoding;
      rec.stringValue = decodeUtf8NullPadded(bytes, contentAbsStart + 4, contentAbsStart + 4 + actualLen);
    } else if (upperType === "IMAGE" && contentLength >= 72) {
      const imgVersion = contentDv.getUint16(0, false);
      const numComponents = contentDv.getUint8(2);
      const scalarType = contentDv.getUint8(3);
      const endian = contentDv.getUint8(4);
      const coordCode = contentDv.getUint8(5);
      const coordinateSystem: IgtlImageMetadata["coordinateSystem"] =
        coordCode === 1 ? "RAS" : coordCode === 2 ? "LPS" : coordCode;
      const size: [number, number, number] = [
        contentDv.getUint16(6, false),
        contentDv.getUint16(8, false),
        contentDv.getUint16(10, false),
      ];
      const matrix = decodeTransformMatrix(contentDv, 12);
      const subvolOffset: [number, number, number] = [
        contentDv.getUint16(60, false),
        contentDv.getUint16(62, false),
        contentDv.getUint16(64, false),
      ];
      const subvolSize: [number, number, number] = [
        contentDv.getUint16(66, false),
        contentDv.getUint16(68, false),
        contentDv.getUint16(70, false),
      ];
      rec.image = {
        version: imgVersion,
        numComponents,
        scalarType,
        endian,
        coordinateSystem,
        size,
        subvolOffset,
        subvolSize,
        matrix,
        originMm: [matrix[3], matrix[7], matrix[11]],
        dataByteLength: Math.max(0, contentLength - 72),
      };
    } else if (upperType === "TDATA" && contentLength >= 70) {
      const elementCount = Math.floor(contentLength / 70);
      for (let idx = 0; idx < elementCount; idx++) {
        const elemOff = idx * 70;
        const elemName = decodeAsciiNullPadded(bytes, contentAbsStart + elemOff, contentAbsStart + elemOff + 20);
        const elemMat = decodeTransformMatrix(contentDv, elemOff + 22);
        const elemParsed = splitTransformDeviceName(elemName || deviceName);
        if (idx === 0) {
          rec.matrix = elemMat;
        }
        upsertTransform(elemParsed.from, elemParsed.to, elemMat);
      }
    }

    messages.push(rec);
    offset = frameEnd;
    frameIndex++;
  }

  const doc: IgtlDocument = {
    version: String(firstVersion),
    devices: [],
    transforms,
    servers: [],
    pivotPoses: [],
    messages,
    range: makeBinaryRange(0, bytes.length),
  };
  if (options?.sourceUri !== undefined) {
    doc.sourceUri = options.sourceUri;
  }
  return doc;
}
