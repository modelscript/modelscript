// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Pure-TypeScript, zero-dependency PNG encoder (RGBA8) and data-URL helper.
 * Works identically in Node.js and browser environments.
 */

const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) {
    c = CRC32_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  const MOD_ADLER = 65521;
  let s1 = 1;
  let s2 = 0;
  const len = bytes.length;
  let i = 0;
  while (i < len) {
    const chunkEnd = Math.min(i + 5552, len);
    for (; i < chunkEnd; i++) {
      s1 += bytes[i]!;
      s2 += s1;
    }
    s1 %= MOD_ADLER;
    s2 %= MOD_ADLER;
  }
  return ((s2 << 16) | s1) >>> 0;
}

function writeU32BE(buf: Uint8Array, offset: number, value: number): void {
  buf[offset] = (value >>> 24) & 0xff;
  buf[offset + 1] = (value >>> 16) & 0xff;
  buf[offset + 2] = (value >>> 8) & 0xff;
  buf[offset + 3] = value & 0xff;
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.length);
  writeU32BE(chunk, 0, data.length);
  chunk[4] = type.charCodeAt(0) & 0xff;
  chunk[5] = type.charCodeAt(1) & 0xff;
  chunk[6] = type.charCodeAt(2) & 0xff;
  chunk[7] = type.charCodeAt(3) & 0xff;
  chunk.set(data, 8);
  const crc = crc32(chunk, 4, 8 + data.length);
  writeU32BE(chunk, 8 + data.length, crc);
  return chunk;
}

function wrapZlibStored(raw: Uint8Array): Uint8Array {
  const MAX_BLOCK = 65535;
  const numBlocks = Math.max(1, Math.ceil(raw.length / MAX_BLOCK));
  const totalLen = 2 + raw.length + numBlocks * 5 + 4;
  const out = new Uint8Array(totalLen);

  // Zlib header: CMF=0x78 (Deflate, 32K window), FLG=0x01 (FCHECK makes 0x7801 % 31 == 0)
  out[0] = 0x78;
  out[1] = 0x01;

  let inPos = 0;
  let outPos = 2;
  for (let b = 0; b < numBlocks; b++) {
    const isFinal = b === numBlocks - 1 ? 1 : 0;
    const blockLen = Math.min(MAX_BLOCK, raw.length - inPos);
    const nlen = ~blockLen & 0xffff;

    out[outPos++] = isFinal;
    out[outPos++] = blockLen & 0xff;
    out[outPos++] = (blockLen >>> 8) & 0xff;
    out[outPos++] = nlen & 0xff;
    out[outPos++] = (nlen >>> 8) & 0xff;

    if (blockLen > 0) {
      out.set(raw.subarray(inPos, inPos + blockLen), outPos);
      inPos += blockLen;
      outPos += blockLen;
    }
  }

  writeU32BE(out, outPos, adler32(raw));
  return out;
}

/**
 * Encodes an RGBA8 pixel buffer (`width * height * 4` bytes) into a valid PNG binary.
 */
export function encodeRgbaToPng(rgba: Uint8ClampedArray | Uint8Array, width: number, height: number): Uint8Array {
  if (!Number.isInteger(width) || width <= 0) {
    throw new RangeError(`Invalid PNG width: ${width}`);
  }
  if (!Number.isInteger(height) || height <= 0) {
    throw new RangeError(`Invalid PNG height: ${height}`);
  }
  const expectedLen = width * height * 4;
  if (rgba.length !== expectedLen) {
    throw new RangeError(`RGBA buffer length ${rgba.length} does not match ${width}x${height}x4 (${expectedLen})`);
  }

  const ihdrData = new Uint8Array(13);
  writeU32BE(ihdrData, 0, width);
  writeU32BE(ihdrData, 4, height);
  ihdrData[8] = 8; // Bit depth
  ihdrData[9] = 6; // Color type: RGBA
  ihdrData[10] = 0; // Compression method
  ihdrData[11] = 0; // Filter method
  ihdrData[12] = 0; // Interlace method

  const rowStride = width * 4;
  const scanlines = new Uint8Array((rowStride + 1) * height);
  for (let y = 0; y < height; y++) {
    const dstStart = y * (rowStride + 1);
    const srcStart = y * rowStride;
    scanlines[dstStart] = 0; // Filter type 0 (None)
    scanlines.set(rgba.subarray(srcStart, srcStart + rowStride), dstStart + 1);
  }

  const idatPayload = wrapZlibStored(scanlines);
  const ihdrChunk = makePngChunk("IHDR", ihdrData);
  const idatChunk = makePngChunk("IDAT", idatPayload);
  const iendChunk = makePngChunk("IEND", new Uint8Array(0));

  const png = new Uint8Array(PNG_SIGNATURE.length + ihdrChunk.length + idatChunk.length + iendChunk.length);
  let pos = 0;
  png.set(PNG_SIGNATURE, pos);
  pos += PNG_SIGNATURE.length;
  png.set(ihdrChunk, pos);
  pos += ihdrChunk.length;
  png.set(idatChunk, pos);
  pos += idatChunk.length;
  png.set(iendChunk, pos);

  return png;
}

const BASE64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function uint8ArrayToBase64(bytes: Uint8Array): string {
  const chunks: string[] = [];
  const len = bytes.length;
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i]!;
    const has1 = i + 1 < len;
    const has2 = i + 2 < len;
    const b1 = has1 ? bytes[i + 1]! : 0;
    const b2 = has2 ? bytes[i + 2]! : 0;

    const triplet = (b0 << 16) | (b1 << 8) | b2;
    const c0 = BASE64_CHARS[(triplet >>> 18) & 0x3f]!;
    const c1 = BASE64_CHARS[(triplet >>> 12) & 0x3f]!;
    const c2 = has1 ? BASE64_CHARS[(triplet >>> 6) & 0x3f]! : "=";
    const c3 = has2 ? BASE64_CHARS[triplet & 0x3f]! : "=";
    chunks.push(c0 + c1 + c2 + c3);
  }
  return chunks.join("");
}

/**
 * Encodes an RGBA8 pixel buffer into a `data:image/png;base64,...` data URL.
 */
export function rgbaToPngDataUrl(rgba: Uint8ClampedArray | Uint8Array, width: number, height: number): string {
  const png = encodeRgbaToPng(rgba, width, height);
  return `data:image/png;base64,${uint8ArrayToBase64(png)}`;
}
