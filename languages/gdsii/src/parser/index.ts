// SPDX-License-Identifier: AGPL-3.0-or-later

import type { GdsiiLibrary } from "../types.js";
import {
  GdsiiRecordType,
  decodeGdsiiBinary,
  decodeIbmReal64,
  encodeGdsiiBinary,
  encodeIbmReal64,
  readGdsiiRecords,
  type RawGdsiiRecord,
} from "./binary-stream.js";
import { formatGdsiiAscii, parseGdsiiAscii } from "./gdt-parser.js";

export {
  GdsiiRecordType,
  decodeGdsiiBinary,
  decodeIbmReal64,
  encodeGdsiiBinary,
  encodeIbmReal64,
  formatGdsiiAscii,
  parseGdsiiAscii,
  readGdsiiRecords,
  type RawGdsiiRecord,
};

export const GDSII_BINARY_ENVELOPE_PREFIX = "# GDSII_BINARY_BASE64";

const BASE64_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_LOOKUP = (() => {
  const table = new Int16Array(256).fill(-1);
  for (let i = 0; i < BASE64_CHARS.length; i++) {
    table[BASE64_CHARS.charCodeAt(i)] = i;
  }
  return table;
})();

function encodeBase64(bytes: Uint8Array): string {
  const chunks: string[] = [];
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const has1 = i + 1 < bytes.length;
    const has2 = i + 2 < bytes.length;
    const b1 = has1 ? bytes[i + 1]! : 0;
    const b2 = has2 ? bytes[i + 2]! : 0;
    const triplet = (b0 << 16) | (b1 << 8) | b2;
    chunks.push(
      BASE64_CHARS[(triplet >>> 18) & 0x3f]! +
        BASE64_CHARS[(triplet >>> 12) & 0x3f]! +
        (has1 ? BASE64_CHARS[(triplet >>> 6) & 0x3f]! : "=") +
        (has2 ? BASE64_CHARS[triplet & 0x3f]! : "="),
    );
  }
  return chunks.join("");
}

function decodeBase64(b64: string): Uint8Array {
  const clean = b64.replace(/\s+/g, "");
  if (clean.length === 0) return new Uint8Array(0);
  let pad = 0;
  if (clean.endsWith("==")) pad = 2;
  else if (clean.endsWith("=")) pad = 1;
  const outLen = Math.floor((clean.length * 3) / 4) - pad;
  const out = new Uint8Array(Math.max(0, outLen));
  let outPos = 0;
  for (let i = 0; i + 3 < clean.length; i += 4) {
    const v0 = BASE64_LOOKUP[clean.charCodeAt(i)] ?? -1;
    const v1 = BASE64_LOOKUP[clean.charCodeAt(i + 1)] ?? -1;
    const c2 = clean.charCodeAt(i + 2);
    const c3 = clean.charCodeAt(i + 3);
    const v2 = c2 === 61 ? 0 : (BASE64_LOOKUP[c2] ?? -1);
    const v3 = c3 === 61 ? 0 : (BASE64_LOOKUP[c3] ?? -1);
    if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) continue;
    const triplet = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    if (outPos < out.length) out[outPos++] = (triplet >>> 16) & 0xff;
    if (c2 !== 61 && outPos < out.length) out[outPos++] = (triplet >>> 8) & 0xff;
    if (c3 !== 61 && outPos < out.length) out[outPos++] = triplet & 0xff;
  }
  return out;
}

/**
 * Wraps binary GDSII `.gds`/`.gds2` stream bytes in a human-readable editor text envelope
 * so binary chips can be loaded into Monaco and parsed seamlessly by `parseGdsii`.
 */
export function encodeGdsiiBinaryEnvelope(bytes: Uint8Array, filename?: string): string {
  const label = filename ? ` (${filename})` : "";
  const b64 = encodeBase64(bytes);
  return [
    `${GDSII_BINARY_ENVELOPE_PREFIX}${label}`,
    `# Binary GDSII Stream: ${bytes.length} bytes`,
    `GDSII_BASE64 ${b64}`,
  ].join("\n");
}

/**
 * Unified GDSII parser accepting GDT/ASCII text, binary GDSII stream bytes,
 * or a `# GDSII_BINARY_BASE64` text envelope.
 */
export function parseGdsii(input: string | Uint8Array): GdsiiLibrary {
  if (typeof input === "string") {
    const trimmed = input.trimStart();
    if (trimmed.startsWith(GDSII_BINARY_ENVELOPE_PREFIX) || trimmed.startsWith("GDSII_BASE64 ")) {
      const match = /(?:^|\n)GDSII_BASE64\s+([A-Za-z0-9+/=\s]+)/.exec(trimmed);
      if (match?.[1]) {
        return decodeGdsiiBinary(decodeBase64(match[1]));
      }
    }
    return parseGdsiiAscii(input);
  }
  return decodeGdsiiBinary(input);
}
