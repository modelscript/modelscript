// SPDX-License-Identifier: AGPL-3.0-or-later

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const BASE58_RADIX = 58n;

const BASE58_INDEXES = new Uint8Array(128);
BASE58_INDEXES.fill(255);
for (let i = 0; i < BASE58_ALPHABET.length; i++) {
  BASE58_INDEXES[BASE58_ALPHABET.charCodeAt(i)] = i;
}

/**
 * Canonicalizes a JSON value according to RFC 8785 (JSON Canonicalization Scheme).
 * Guarantees deterministic, byte-for-byte identical serialization across platforms.
 */
export function canonicalizeJcs(data: unknown): string {
  if (data === null) {
    return "null";
  }

  const type = typeof data;

  if (type === "boolean") {
    return data ? "true" : "false";
  }

  if (type === "number") {
    const num = data as number;
    if (!Number.isFinite(num)) {
      throw new TypeError("NaN or Infinity cannot be canonicalized to JSON");
    }
    // RFC 8785 Section 3.2.2.3: serialize -0 as "0"
    if (Object.is(num, -0)) {
      return "0";
    }
    return JSON.stringify(num);
  }

  if (type === "string") {
    return JSON.stringify(data);
  }

  if (Array.isArray(data)) {
    const elements = data.map((elem) => (elem === undefined ? "null" : canonicalizeJcs(elem)));
    return `[${elements.join(",")}]`;
  }

  if (type === "object") {
    const obj = data as Record<string, unknown>;
    // Sort keys strictly by UTF-16 code units (standard Array.prototype.sort order)
    const keys = Object.keys(obj).sort();
    const pairs: string[] = [];

    for (const key of keys) {
      const val = obj[key];
      // Skip undefined, function, or symbol properties per JSON specification
      if (val === undefined || typeof val === "function" || typeof val === "symbol") {
        continue;
      }
      pairs.push(`${JSON.stringify(key)}:${canonicalizeJcs(val)}`);
    }

    return `{${pairs.join(",")}}`;
  }

  throw new TypeError(`Unsupported type for JCS: ${type}`);
}

/**
 * Encodes a byte buffer into a Base58btc string.
 */
export function base58Encode(source: Uint8Array): string {
  if (source.length === 0) return "";

  let zeroes = 0;
  while (zeroes < source.length && source[zeroes] === 0) {
    zeroes++;
  }

  let num = 0n;
  for (let i = zeroes; i < source.length; i++) {
    num = (num << 8n) + BigInt(source[i]!);
  }

  let str = "";
  while (num > 0n) {
    const rem = Number(num % BASE58_RADIX);
    num = num / BASE58_RADIX;
    str = BASE58_ALPHABET[rem]! + str;
  }

  return "1".repeat(zeroes) + str;
}

/**
 * Decodes a Base58btc string into a byte buffer.
 */
export function base58Decode(source: string): Uint8Array {
  if (source.length === 0) return new Uint8Array(0);

  let zeroes = 0;
  while (zeroes < source.length && source[zeroes] === "1") {
    zeroes++;
  }

  let num = 0n;
  for (let i = zeroes; i < source.length; i++) {
    const code = source.charCodeAt(i);
    if (code >= 128 || BASE58_INDEXES[code] === 255) {
      throw new Error(`Invalid Base58 character: ${source[i]}`);
    }
    num = num * BASE58_RADIX + BigInt(BASE58_INDEXES[code]!);
  }

  const bytes: number[] = [];
  while (num > 0n) {
    bytes.push(Number(num & 0xffn));
    num = num >> 8n;
  }
  bytes.reverse();

  const result = new Uint8Array(zeroes + bytes.length);
  result.set(bytes, zeroes);
  return result;
}

/**
 * Multibase Base58btc encoder (prefix `'z'`).
 */
export function encodeMultibase(source: Uint8Array): string {
  return `z${base58Encode(source)}`;
}

/**
 * Multibase Base58btc decoder (checks and strips prefix `'z'`).
 */
export function decodeMultibase(source: string): Uint8Array {
  if (!source.startsWith("z")) {
    throw new Error(`Unsupported multibase prefix: '${source[0]}' (expected 'z' for base58btc)`);
  }
  return base58Decode(source.slice(1));
}
