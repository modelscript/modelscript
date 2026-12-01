// SPDX-License-Identifier: AGPL-3.0-or-later
/* eslint-disable */
// @ts-nocheck
import { ChunkedUint8Array, SourceTextView } from "../array";
import { ArenaStringPool } from "../string_pool";
import { isActiveUtf16 } from "./state";

export function parseIntBytes(src: usize, len: u32): i32 {
  if (len == 0 || src == 0) return 0;
  let text = SourceTextView.at(src, len, isActiveUtf16());
  let charCount = text.charCount;
  let res: i32 = 0;
  let hasDigit = false;
  let i: u32 = 0;
  while (i < charCount && text.charAt(i) == 32) i++;
  let isNeg = false;
  if (i < charCount) {
    let c = text.charAt(i);
    if (c == 45) { isNeg = true; i++; }
    else if (c == 43) { i++; }
  }
  while (i < charCount) {
    let b = text.charAt(i);
    if (b >= 48 && b <= 57) {
      res = res * 10 + ((b - 48) as i32);
      hasDigit = true;
    } else if (b == 32) {
      while (i < charCount && text.charAt(i) == 32) i++;
      if (i < charCount) return 0;
      break;
    } else {
      return 0;
    }
    i++;
  }
  if (!hasDigit) return 0;
  return isNeg ? -res : res;
}

export function parseRealBytes(src: usize, len: u32): f64 {
  if (len == 0 || src == 0) return 0.0;
  let text = SourceTextView.at(src, len, isActiveUtf16());
  let charCount = text.charCount;
  let i: u32 = 0;
  let sign: f64 = 1.0;
  let firstChar = text.charAt(0);
  if (firstChar == 45) { // '-'
    sign = -1.0;
    i++;
  } else if (firstChar == 43) { // '+'
    i++;
  }
  let mantissa: u64 = 0;
  let sigDigits: u32 = 0;
  let expAdjust: i32 = 0;
  let intPart: f64 = 0.0;
  while (i < charCount) {
    let b = text.charAt(i);
    if (b >= 48 && b <= 57) {
      let d = b - 48;
      intPart = intPart * 10.0 + (d as f64);
      if (d != 0 || sigDigits > 0) {
        if (sigDigits < 15) {
          mantissa = mantissa * 10 + (d as u64);
          sigDigits++;
        } else {
          if (d != 0) sigDigits++;
          expAdjust++;
        }
      }
      i++;
    } else {
      break;
    }
  }
  let fracPart: f64 = 0.0;
  let fracDiv: f64 = 1.0;
  if (i < charCount) {
    let b = text.charAt(i);
    if (b == 46) { // '.'
      i++;
      while (i < charCount) {
        let fb = text.charAt(i);
        if (fb >= 48 && fb <= 57) {
          let d = fb - 48;
          fracPart = fracPart * 10.0 + (d as f64);
          fracDiv *= 10.0;
          if (sigDigits < 15) {
            if (d != 0 || sigDigits > 0) {
              mantissa = mantissa * 10 + (d as u64);
              sigDigits++;
            }
            expAdjust--;
          } else if (d != 0) {
            sigDigits++;
          }
          i++;
        } else {
          break;
        }
      }
    }
  }
  let expSign: i32 = 1;
  let expVal: i32 = 0;
  if (i < charCount) {
    let b = text.charAt(i);
    if (b == 101 || b == 69) { // 'e' | 'E'
      i++;
      if (i < charCount) {
        let eb = text.charAt(i);
        if (eb == 45) {
          expSign = -1;
          i++;
        } else if (eb == 43) {
          i++;
        }
      }
      while (i < charCount) {
        let eb = text.charAt(i);
        if (eb >= 48 && eb <= 57) {
          expVal = expVal * 10 + ((eb - 48) as i32);
          i++;
        } else {
          break;
        }
      }
    }
  }
  if (mantissa == 0) return sign < 0.0 ? -0.0 : 0.0;
  let totalExp: i32 = expSign * expVal + expAdjust;
  if (sigDigits <= 15 && totalExp >= -22 && totalExp <= 22) {
    let m = (mantissa as f64) * sign;
    if (totalExp == 0) return m;
    if (totalExp > 0) return m * Math.pow(10.0, totalExp as f64);
    return m / Math.pow(10.0, (-totalExp) as f64);
  }
  if (sigDigits <= 15 && totalExp > 22 && totalExp <= 308) {
    let slop: i32 = 15 - (sigDigits as i32);
    if (totalExp - slop <= 22) {
      let shift = totalExp - 22;
      let m = (mantissa as f64) * Math.pow(10.0, shift as f64) * sign;
      return m * 1e22;
    }
  }
  if (i > 0) {
    let exactStr = isActiveUtf16()
      ? String.UTF16.decodeUnsafe(src, i << 1)
      : String.UTF8.decodeUnsafe(src, i);
    let parsed = F64.parseFloat(exactStr);
    if (!isNaN(parsed)) return parsed;
  }
  let val = sign * (intPart + (fracDiv > 1.0 ? fracPart / fracDiv : 0.0));
  if (expVal != 0) {
    val *= Math.pow(10.0, (expSign * expVal) as f64);
  }
  return val;
}

export function bytesHaveDotOrExp(src: usize, len: u32): boolean {
  if (len == 0 || src == 0) return false;
  let text = SourceTextView.at(src, len, isActiveUtf16());
  let charCount = text.charCount;
  for (let i: u32 = 0; i < charCount; i++) {
    let b = text.charAt(i);
    if (b == 46 || b == 101 || b == 69) return true;
  }
  return false;
}


/**
 * Helper functions for StringPool chunk slicing and path decomposition.
 */
@inline
export function hashBytes64Chunked(buf: ChunkedUint8Array, start: u32, len: u32): u64 {
  let h: u64 = 0xcbf29ce484222325;
  for (let i: u32 = 0; i < len; i++) {
    h ^= buf.get(start + i) as u64;
    h = h * 0x100000001b3;
  }
  return h == 0 ? 1 : h;
}

@inline
export function chunkSliceEquals(pool: ArenaStringPool, id: u32, startB: u32, len: u32): boolean {
  if (id >= pool.stringCount) return false;
  if (pool.stringLengths.get(id) != len) return false;
  let startA = pool.stringOffsets.get(id);
  for (let i: u32 = 0; i < len; i++) {
    if (pool.charBuffer.get(startA + i) != pool.charBuffer.get(startB + i)) return false;
  }
  return true;
}

@inline
export function internPoolSlice(pool: ArenaStringPool, start: u32, len: u32): u32 {
  if (len == 0) return 0;
  let h = hashBytes64Chunked(pool.charBuffer, start, len);
  let map = pool.getStringMap();
  let existingId = map.get(h);
  if (existingId != 0 && chunkSliceEquals(pool, existingId, start, len)) {
    return existingId;
  }
  let tempStart = pool.charOffset;
  for (let i: u32 = 0; i < len; i++) {
    pool.charBuffer.set(tempStart + i, pool.charBuffer.get(start + i));
  }
  pool.charOffset += len;
  let id = pool.stringCount++;
  pool.stringOffsets.set(id, tempStart);
  pool.stringLengths.set(id, len);
  map.set(h, id);
  return id;
}

@inline
export function internStaticString(pool: ArenaStringPool, s: string): u32 {
  return pool.internUtf16(changetype<usize>(s), (s.length << 1) as u32);
}

@inline
export function findDotInStringPool(pool: ArenaStringPool, strId: u32): i32 {
  if (strId >= pool.stringCount) return -1;
  let len = pool.stringLengths.get(strId);
  let off = pool.stringOffsets.get(strId);
  for (let i: u32 = 0; i < len; i++) {
    if (pool.charBuffer.get(off + i) == 46) { // '.' = ASCII 46
      return i as i32;
    }
  }
  return -1;
}

@inline
export function findLastDotInStringPool(pool: ArenaStringPool, strId: u32): i32 {
  if (strId >= pool.stringCount) return -1;
  let len = pool.stringLengths.get(strId);
  let off = pool.stringOffsets.get(strId);
  if (len == 0) return -1;
  for (let i: i32 = (len as i32) - 1; i >= 0; i--) {
    if (pool.charBuffer.get(off + (i as u32)) == 46) {
      return i;
    }
  }
  return -1;
}

@inline
export function bytesMatch(ptr: usize, len: u32, str: string): boolean {
  if (ptr == 0) return false;
  let strLen = str.length as u32;
  if (isActiveUtf16()) {
    if (len != strLen * 2) return false;
    for (let i = 0; i < str.length; i++) {
      if (load<u16>(ptr + (i as usize) * 2) != str.charCodeAt(i)) return false;
    }
    return true;
  }
  if (len == strLen) {
    for (let i = 0; i < str.length; i++) {
      if (load<u8>(ptr + (i as usize)) != (str.charCodeAt(i) as u8)) return false;
    }
    return true;
  }
  return false;
}

@inline
export function bytesStartsWith(ptr: usize, len: u32, str: string): boolean {
  if (ptr == 0) return false;
  let strLen = str.length as u32;
  let isUtf16 = (isActiveUtf16());
  if (isUtf16) {
    let charCount = len >> 1;
    let i: u32 = 0;
    while (i < charCount) {
      let ch = load<u16>(ptr + (i as usize) * 2);
      if (ch != 32 && ch != 9 && ch != 10 && ch != 13) break;
      i++;
    }
    if (charCount - i < strLen) return false;
    for (let j = 0; j < str.length; j++) {
      if (load<u16>(ptr + ((i + (j as u32)) as usize) * 2) != str.charCodeAt(j)) return false;
    }
    return true;
  }
  let i: u32 = 0;
  while (i < len) {
    let ch = load<u8>(ptr + (i as usize));
    if (ch != 32 && ch != 9 && ch != 10 && ch != 13) break;
    i++;
  }
  if (len - i < strLen) return false;
  for (let j = 0; j < str.length; j++) {
    if (load<u8>(ptr + ((i + (j as u32)) as usize)) != (str.charCodeAt(j) as u8)) return false;
  }
  return true;
}

@inline
export function formatUintDigits(buf: ChunkedUint8Array, offset: u32, val: u32): u32 {
  if (val == 0) {
    buf.set(offset, 48); // '0'
    return 1;
  }
  let temp: u32 = val;
  let len: u32 = 0;
  while (temp > 0) {
    len++;
    temp /= 10;
  }
  let pos = offset + len - 1;
  temp = val;
  while (temp > 0) {
    buf.set(pos, 48 + (temp % 10 as u8));
    temp /= 10;
    pos--;
  }
  return len;
}

export function concatArrayIndex1D(pool: ArenaStringPool, baseNameId: u32, idx1: u32): u32 {
  let baseLen = baseNameId < pool.stringCount ? pool.stringLengths.get(baseNameId) : 0;
  let baseStart = baseNameId < pool.stringCount ? pool.stringOffsets.get(baseNameId) : 0;
  let hasTrailingBracket = baseLen > 1 && pool.charBuffer.get(baseStart + baseLen - 1) == 93;
  let copyLen = hasTrailingBracket ? baseLen - 1 : baseLen;
  let tempStart = pool.charOffset;
  for (let i: u32 = 0; i < copyLen; i++) {
    pool.charBuffer.set(tempStart + i, pool.charBuffer.get(baseStart + i));
  }
  let curr = tempStart + copyLen;
  if (hasTrailingBracket) {
    pool.charBuffer.set(curr++, 44); // ','
  } else {
    pool.charBuffer.set(curr++, 91); // '['
  }
  curr += formatUintDigits(pool.charBuffer, curr, idx1);
  pool.charBuffer.set(curr++, 93); // ']'
  let totalLen = curr - tempStart;

  let h = hashBytes64Chunked(pool.charBuffer, tempStart, totalLen);
  let existingId = pool.getStringMap().get(h);
  if (existingId != 0 && chunkSliceEquals(pool, existingId, tempStart, totalLen)) {
    return existingId;
  }
  let id = pool.stringCount++;
  pool.stringOffsets.set(id, tempStart);
  pool.stringLengths.set(id, totalLen);
  pool.charOffset += totalLen;
  pool.getStringMap().set(h, id);
  return id;
}

export function concatArrayIndex2D(pool: ArenaStringPool, baseNameId: u32, idx1: u32, idx2: u32): u32 {
  let baseLen = baseNameId < pool.stringCount ? pool.stringLengths.get(baseNameId) : 0;
  let baseStart = baseNameId < pool.stringCount ? pool.stringOffsets.get(baseNameId) : 0;
  let hasTrailingBracket = baseLen > 1 && pool.charBuffer.get(baseStart + baseLen - 1) == 93;
  let copyLen = hasTrailingBracket ? baseLen - 1 : baseLen;
  let tempStart = pool.charOffset;
  for (let i: u32 = 0; i < copyLen; i++) {
    pool.charBuffer.set(tempStart + i, pool.charBuffer.get(baseStart + i));
  }
  let curr = tempStart + copyLen;
  if (hasTrailingBracket) {
    pool.charBuffer.set(curr++, 44); // ','
  } else {
    pool.charBuffer.set(curr++, 91); // '['
  }
  curr += formatUintDigits(pool.charBuffer, curr, idx1);
  pool.charBuffer.set(curr++, 44); // ','
  curr += formatUintDigits(pool.charBuffer, curr, idx2);
  pool.charBuffer.set(curr++, 93); // ']'
  let totalLen = curr - tempStart;

  let h = hashBytes64Chunked(pool.charBuffer, tempStart, totalLen);
  let existingId = pool.getStringMap().get(h);
  if (existingId != 0 && chunkSliceEquals(pool, existingId, tempStart, totalLen)) {
    return existingId;
  }
  let id = pool.stringCount++;
  pool.stringOffsets.set(id, tempStart);
  pool.stringLengths.set(id, totalLen);
  pool.charOffset += totalLen;
  pool.getStringMap().set(h, id);
  return id;
}

export function concatArrayIndex3D(pool: ArenaStringPool, baseNameId: u32, idx1: u32, idx2: u32, idx3: u32): u32 {
  let baseLen = baseNameId < pool.stringCount ? pool.stringLengths.get(baseNameId) : 0;
  let baseStart = baseNameId < pool.stringCount ? pool.stringOffsets.get(baseNameId) : 0;
  let hasTrailingBracket = baseLen > 1 && pool.charBuffer.get(baseStart + baseLen - 1) == 93;
  let copyLen = hasTrailingBracket ? baseLen - 1 : baseLen;
  let tempStart = pool.charOffset;
  for (let i: u32 = 0; i < copyLen; i++) {
    pool.charBuffer.set(tempStart + i, pool.charBuffer.get(baseStart + i));
  }
  let curr = tempStart + copyLen;
  if (hasTrailingBracket) {
    pool.charBuffer.set(curr++, 44); // ','
  } else {
    pool.charBuffer.set(curr++, 91); // '['
  }
  curr += formatUintDigits(pool.charBuffer, curr, idx1);
  pool.charBuffer.set(curr++, 44); // ','
  curr += formatUintDigits(pool.charBuffer, curr, idx2);
  pool.charBuffer.set(curr++, 44); // ','
  curr += formatUintDigits(pool.charBuffer, curr, idx3);
  pool.charBuffer.set(curr++, 93); // ']'
  let totalLen = curr - tempStart;

  let h = hashBytes64Chunked(pool.charBuffer, tempStart, totalLen);
  let existingId = pool.getStringMap().get(h);
  if (existingId != 0 && chunkSliceEquals(pool, existingId, tempStart, totalLen)) {
    return existingId;
  }
  let id = pool.stringCount++;
  pool.stringOffsets.set(id, tempStart);
  pool.stringLengths.set(id, totalLen);
  pool.charOffset += totalLen;
  pool.getStringMap().set(h, id);
  return id;
}



export function poolMatchesSimple(pool: ArenaStringPool, id: u32, str: string): boolean {
  if (id >= pool.stringCount) return false;
  let len: u32 = str.length;
  let storedLen = pool.getLength(id);
  let off = pool.getOffset(id);
  let dotIdx = findLastDotInStringPool(pool, id);
  let checkStart = off;
  let checkLen = storedLen;
  if (dotIdx >= 0) {
    checkStart = off + (dotIdx as u32) + 1;
    checkLen = storedLen - (dotIdx as u32) - 1;
  }
  if (checkLen != len) return false;
  for (let i: u32 = 0; i < len; i++) {
    if (pool.charBuffer.get(checkStart + i) != (str.charCodeAt(i) as u8)) return false;
  }
  return true;
}


export function getPathLastPart(pool: ArenaStringPool, id: u32): u32 {
  if (id == 0 || id >= pool.stringCount) return 0;
  let len = pool.stringLengths.get(id);
  let off = pool.stringOffsets.get(id);
  let lastDot: i32 = -1;
  for (let i: i32 = (len as i32) - 1; i >= 0; i--) {
    if (pool.charBuffer.get(off + i) == 46) {
      lastDot = i;
      break;
    }
  }
  if (lastDot < 0) return id;
  return pool.internChunk(off + lastDot + 1, (len as i32) - lastDot - 1);
}


export function stripPathPrefix(pool: ArenaStringPool, fullId: u32, prefixId: u32): u32 {
  if (fullId == 0 || prefixId == 0) return 0;
  let fullLen = pool.stringLengths.get(fullId);
  let pfxLen = pool.stringLengths.get(prefixId);
  if (fullLen <= pfxLen + 1) return 0;
  if (!pool.hasPrefix(fullId, prefixId)) return 0;
  let fullOff = pool.stringOffsets.get(fullId);
  if (pool.charBuffer.get(fullOff + pfxLen) != 46) return 0;
  return internPoolSlice(pool, fullOff + pfxLen + 1, fullLen - pfxLen - 1);
}



/**
 * Strips trailing array bracket subscripts (e.g. `c1.o[1]` -> `c1.o`) from an interned name ID.
 */
export function stripTrailingSubscriptsId(pool: ArenaStringPool, nameId: u32): u32 {
  if (nameId == 0) return 0;
  let len = pool.getLength(nameId);
  let off = pool.getOffset(nameId);
  while (len > 0 && pool.charBuffer.get(off + len - 1) == 93) { // ']'
    let openIdx: i32 = -1;
    for (let i: i32 = (len as i32) - 2; i >= 0; i--) {
      if (pool.charBuffer.get(off + (i as u32)) == 91) { // '['
        openIdx = i;
        break;
      }
    }
    if (openIdx >= 0) {
      let allDigits = true;
      for (let j: i32 = openIdx + 1; j < (len as i32) - 1; j++) {
        let ch = pool.charBuffer.get(off + (j as u32));
        if ((ch < 48 || ch > 57) && ch != 44 && ch != 32) {
          allDigits = false;
          break;
        }
      }
      if (allDigits) {
        len = openIdx as u32;
        nameId = pool.internChunk(off, len);
      } else {
        break;
      }
    } else {
      break;
    }
  }
  return nameId;
}

/**
 * Extracts a single 1D trailing integer subscript (e.g. `c1[2]` -> 2).
 * Returns -1 if no trailing 1D subscript is found.
 */
export function extractTrailingSubscript1D(pool: ArenaStringPool, nameId: u32): i32 {
  if (nameId == 0) return -1;
  let len = pool.getLength(nameId);
  let off = pool.getOffset(nameId);
  if (len < 3 || pool.charBuffer.get(off + len - 1) != 93) return -1; // ']'
  let openIdx: i32 = -1;
  for (let i: i32 = (len as i32) - 2; i >= 0; i--) {
    let ch = pool.charBuffer.get(off + (i as u32));
    if (ch == 91) { // '['
      openIdx = i;
      break;
    }
    if (ch < 48 || ch > 57) return -1;
  }
  if (openIdx < 0 || openIdx + 1 >= (len as i32) - 1) return -1;
  let val: i32 = 0;
  for (let i: i32 = openIdx + 1; i < (len as i32) - 1; i++) {
    val = val * 10 + ((pool.charBuffer.get(off + (i as u32)) - 48) as i32);
  }
  return val;
}



export function connectNameMatches(pool: ArenaStringPool, connNameId: u32, targetNameId: u32): boolean {
  if (connNameId == targetNameId) return true;
  if (connNameId >= pool.stringCount || targetNameId >= pool.stringCount) return false;
  let cLen = pool.getLength(connNameId);
  let tLen = pool.getLength(targetNameId);
  let cOff = pool.getOffset(connNameId);
  let tOff = pool.getOffset(targetNameId);
  let ci: u32 = 0;
  let ti: u32 = 0;
  while (ci < cLen && ti < tLen) {
    let cb = pool.charBuffer.get(cOff + ci);
    let tb = pool.charBuffer.get(tOff + ti);
    if (cb == tb) {
      ci++;
      ti++;
    } else if (tb == 91 /* '[' */ && cb == 46 /* '.' */) {
      while (ti < tLen && pool.charBuffer.get(tOff + ti) != 93 /* ']' */) {
        ti++;
      }
      if (ti < tLen) ti++;
    } else {
      return false;
    }
  }
  while (ci == cLen && ti < tLen && pool.charBuffer.get(tOff + ti) == 91 /* '[' */) {
    while (ti < tLen && pool.charBuffer.get(tOff + ti) != 93 /* ']' */) {
      ti++;
    }
    if (ti < tLen) ti++;
  }
  return ci == cLen && ti == tLen;
}

