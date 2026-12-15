// SPDX-License-Identifier: AGPL-3.0-or-later
// Pure ModelScript JSON Parser & Serializer over MsValue.
import { stdAlloc } from "../alloc/arena";
import {
  MsValue,
  VAL_ARRAY,
  VAL_BOOL,
  VAL_FLOAT,
  VAL_INT,
  VAL_NULL,
  VAL_OBJECT,
  VAL_STR,
  valArray,
  valArrGet,
  valArrLen,
  valArrPush,
  valBool,
  valFloat,
  valInt,
  valNull,
  valObject,
  valObjGet,
  valObjKeys,
  valObjSet,
  valStr
} from "./value";

// --- Growable Byte Buffer ---

struct JsonBuf {
  data: usize;
  len: i32;
  cap: i32;
}

function bufNew(cap: i32): JsonBuf {
  let c: i32 = cap > 16 ? cap : 64;
  let bp: usize = stdAlloc(sizeof(JsonBuf));
  let b: JsonBuf = changetype<JsonBuf>(bp);
  b.data = stdAlloc(c);
  b.len = 0;
  b.cap = c;
  return b;
}

function bufEnsure(b: JsonBuf, extra: i32): void {
  let need: i32 = b.len + extra;
  if (need <= b.cap) return;
  let nc: i32 = b.cap * 2;
  while (nc < need) nc = nc * 2;
  let nb: usize = stdAlloc(nc);
  let sp: ptr<u8> = b.data as ptr<u8>;
  let dp: ptr<u8> = nb as ptr<u8>;
  for (let i: i32 = 0; i < b.len; i++) {
    dp[i] = sp[i];
  }
  b.data = nb;
  b.cap = nc;
}

function bufPushByte(b: JsonBuf, ch: i32): void {
  bufEnsure(b, 1);
  store<u8>(b.data + (b.len as usize), (ch & 255) as u8);
  b.len += 1;
}

function bufPushBytes(b: JsonBuf, src: usize, len: i32): void {
  if (src == 0 || len <= 0) return;
  bufEnsure(b, len);
  let sp: ptr<u8> = src as ptr<u8>;
  let dp: ptr<u8> = (b.data + (b.len as usize)) as ptr<u8>;
  for (let i: i32 = 0; i < len; i++) {
    dp[i] = sp[i];
  }
  b.len += len;
}

function bufPushUtf8(b: JsonBuf, cp: i32): void {
  if (cp < 0x80) {
    bufPushByte(b, cp);
  } else if (cp < 0x800) {
    bufPushByte(b, 0xc0 | (cp >> 6));
    bufPushByte(b, 0x80 | (cp & 0x3f));
  } else if (cp < 0x10000) {
    bufPushByte(b, 0xe0 | (cp >> 12));
    bufPushByte(b, 0x80 | ((cp >> 6) & 0x3f));
    bufPushByte(b, 0x80 | (cp & 0x3f));
  } else {
    bufPushByte(b, 0xf0 | (cp >> 18));
    bufPushByte(b, 0x80 | ((cp >> 12) & 0x3f));
    bufPushByte(b, 0x80 | ((cp >> 6) & 0x3f));
    bufPushByte(b, 0x80 | (cp & 0x3f));
  }
}

// --- JSON Parser ---

struct JsonParser {
  src: usize;
  len: i32;
  pos: i32;
  err: i32;
}

function jpPeek(p: JsonParser): i32 {
  if (p.pos >= p.len) return -1;
  return load<u8>(p.src + (p.pos as usize)) as i32;
}

function jpSkipWs(p: JsonParser): void {
  while (p.pos < p.len) {
    let c: i32 = load<u8>(p.src + (p.pos as usize)) as i32;
    if (c == 32 || c == 9 || c == 10 || c == 13) {
      p.pos += 1;
    } else {
      break;
    }
  }
}

function hexVal(c: i32): i32 {
  if (c >= 48 && c <= 57) return c - 48;
  if (c >= 65 && c <= 70) return c - 55;
  if (c >= 97 && c <= 102) return c - 87;
  return -1;
}

function jpParseHex4(p: JsonParser): i32 {
  if (p.pos + 4 > p.len) {
    p.err = 1;
    return 0;
  }
  let acc: i32 = 0;
  for (let i: i32 = 0; i < 4; i++) {
    let d: i32 = hexVal(load<u8>(p.src + ((p.pos + i) as usize)) as i32);
    if (d < 0) {
      p.err = 1;
      return 0;
    }
    acc = (acc << 4) | d;
  }
  p.pos += 4;
  return acc;
}

function jpParseString(p: JsonParser): MsValue {
  if (jpPeek(p) != 34) {
    p.err = 1;
    return valNull();
  }
  p.pos += 1;
  let b: JsonBuf = bufNew(32);
  while (p.pos < p.len) {
    let c: i32 = load<u8>(p.src + (p.pos as usize)) as i32;
    p.pos += 1;
    if (c == 34) {
      bufEnsure(b, 1);
      store<u8>(b.data + (b.len as usize), 0);
      return valStr(b.data, b.len);
    }
    if (c == 92) {
      if (p.pos >= p.len) {
        p.err = 1;
        return valNull();
      }
      let esc: i32 = load<u8>(p.src + (p.pos as usize)) as i32;
      p.pos += 1;
      if (esc == 34 || esc == 92 || esc == 47) {
        bufPushByte(b, esc);
      } else if (esc == 98) {
        bufPushByte(b, 8);
      } else if (esc == 102) {
        bufPushByte(b, 12);
      } else if (esc == 110) {
        bufPushByte(b, 10);
      } else if (esc == 114) {
        bufPushByte(b, 13);
      } else if (esc == 116) {
        bufPushByte(b, 9);
      } else if (esc == 117) {
        let cp: i32 = jpParseHex4(p);
        if (p.err != 0) return valNull();
        if (cp >= 0xd800 && cp <= 0xdbff) {
          if (
            p.pos + 6 <= p.len &&
            (load<u8>(p.src + (p.pos as usize)) as i32) == 92 &&
            (load<u8>(p.src + ((p.pos + 1) as usize)) as i32) == 117
          ) {
            p.pos += 2;
            let lo: i32 = jpParseHex4(p);
            if (p.err != 0) return valNull();
            if (lo >= 0xdc00 && lo <= 0xdfff) {
              cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
            }
          }
        }
        bufPushUtf8(b, cp);
      } else {
        p.err = 1;
        return valNull();
      }
    } else {
      bufPushByte(b, c);
    }
  }
  p.err = 1;
  return valNull();
}

function pow10F64(exp: i32): f64 {
  let res: f64 = 1.0;
  let base: f64 = 10.0;
  let e: i32 = exp < 0 ? -exp : exp;
  while (e > 0) {
    if ((e & 1) != 0) res = res * base;
    base = base * base;
    e = e >> 1;
  }
  return res;
}

function jpParseNumber(p: JsonParser): MsValue {
  let neg: bool = false;
  if (jpPeek(p) == 45) {
    neg = true;
    p.pos += 1;
  }
  let c0: i32 = jpPeek(p);
  if (c0 < 48 || c0 > 57) {
    p.err = 1;
    return valNull();
  }

  let intNeg: i64 = 0;
  let fVal: f64 = 0.0;
  let intOverflow: bool = false;
  let minDiv10: i64 = ((0 as i64) - (922337203 as i64)) * (1000000000 as i64) - (685477580 as i64);

  while (p.pos < p.len) {
    let c: i32 = load<u8>(p.src + (p.pos as usize)) as i32;
    if (c < 48 || c > 57) break;
    let d: i32 = c - 48;
    fVal = fVal * 10.0 + (d as f64);
    if (!intOverflow) {
      if (intNeg < minDiv10 || (intNeg == minDiv10 && d > (neg ? 8 : 7))) {
        intOverflow = true;
      } else {
        intNeg = intNeg * 10 - (d as i64);
      }
    }
    p.pos += 1;
  }

  let isFloat: bool = false;
  if (jpPeek(p) == 46) {
    isFloat = true;
    p.pos += 1;
    let fd: i32 = jpPeek(p);
    if (fd < 48 || fd > 57) {
      p.err = 1;
      return valNull();
    }
    let scale: f64 = 0.1;
    while (p.pos < p.len) {
      let c: i32 = load<u8>(p.src + (p.pos as usize)) as i32;
      if (c < 48 || c > 57) break;
      fVal = fVal + ((c - 48) as f64) * scale;
      scale = scale * 0.1;
      p.pos += 1;
    }
  }

  let ec: i32 = jpPeek(p);
  if (ec == 101 || ec == 69) {
    isFloat = true;
    p.pos += 1;
    let expNeg: bool = false;
    let sc: i32 = jpPeek(p);
    if (sc == 45) {
      expNeg = true;
      p.pos += 1;
    } else if (sc == 43) {
      p.pos += 1;
    }
    let ed0: i32 = jpPeek(p);
    if (ed0 < 48 || ed0 > 57) {
      p.err = 1;
      return valNull();
    }
    let expVal: i32 = 0;
    while (p.pos < p.len) {
      let c: i32 = load<u8>(p.src + (p.pos as usize)) as i32;
      if (c < 48 || c > 57) break;
      if (expVal < 10000) expVal = expVal * 10 + (c - 48);
      p.pos += 1;
    }
    let factor: f64 = pow10F64(expVal);
    if (expNeg) fVal = fVal / factor;
    else fVal = fVal * factor;
  }

  if (isFloat || intOverflow) {
    return valFloat(neg ? -fVal : fVal);
  }
  return valInt(neg ? intNeg : -intNeg);
}

function jpMatchLiteral(p: JsonParser, b0: i32, b1: i32, b2: i32, b3: i32): bool {
  if (p.pos + 4 > p.len) return false;
  if ((load<u8>(p.src + (p.pos as usize)) as i32) != b0) return false;
  if ((load<u8>(p.src + ((p.pos + 1) as usize)) as i32) != b1) return false;
  if ((load<u8>(p.src + ((p.pos + 2) as usize)) as i32) != b2) return false;
  if ((load<u8>(p.src + ((p.pos + 3) as usize)) as i32) != b3) return false;
  p.pos += 4;
  return true;
}

function jpParseArray(p: JsonParser): MsValue {
  p.pos += 1; // '['
  let arr: MsValue = valArray();
  jpSkipWs(p);
  if (jpPeek(p) == 93) {
    p.pos += 1;
    return arr;
  }
  while (p.pos < p.len) {
    let elem: MsValue = jpParseValue(p);
    if (p.err != 0) return arr;
    valArrPush(arr, elem);
    jpSkipWs(p);
    let c: i32 = jpPeek(p);
    if (c == 44) {
      p.pos += 1;
      continue;
    }
    if (c == 93) {
      p.pos += 1;
      return arr;
    }
    p.err = 1;
    return arr;
  }
  p.err = 1;
  return arr;
}

function jpParseObject(p: JsonParser): MsValue {
  p.pos += 1; // '{'
  let obj: MsValue = valObject();
  jpSkipWs(p);
  if (jpPeek(p) == 125) {
    p.pos += 1;
    return obj;
  }
  while (p.pos < p.len) {
    jpSkipWs(p);
    if (jpPeek(p) != 34) {
      p.err = 1;
      return obj;
    }
    let key: MsValue = jpParseString(p);
    if (p.err != 0) return obj;
    jpSkipWs(p);
    if (jpPeek(p) != 58) {
      p.err = 1;
      return obj;
    }
    p.pos += 1;
    let val: MsValue = jpParseValue(p);
    if (p.err != 0) return obj;
    valObjSet(obj, key.ptrVal, key.len, val);
    jpSkipWs(p);
    let c: i32 = jpPeek(p);
    if (c == 44) {
      p.pos += 1;
      continue;
    }
    if (c == 125) {
      p.pos += 1;
      return obj;
    }
    p.err = 1;
    return obj;
  }
  p.err = 1;
  return obj;
}

function jpParseValue(p: JsonParser): MsValue {
  jpSkipWs(p);
  let c: i32 = jpPeek(p);
  if (c < 0) {
    p.err = 1;
    return valNull();
  }
  if (c == 110) {
    if (jpMatchLiteral(p, 110, 117, 108, 108)) return valNull();
    p.err = 1;
    return valNull();
  }
  if (c == 116) {
    if (jpMatchLiteral(p, 116, 114, 117, 101)) return valBool(true);
    p.err = 1;
    return valNull();
  }
  if (c == 102) {
    if (
      p.pos + 5 <= p.len &&
      (load<u8>(p.src + (p.pos as usize)) as i32) == 102 &&
      (load<u8>(p.src + ((p.pos + 1) as usize)) as i32) == 97 &&
      (load<u8>(p.src + ((p.pos + 2) as usize)) as i32) == 108 &&
      (load<u8>(p.src + ((p.pos + 3) as usize)) as i32) == 115 &&
      (load<u8>(p.src + ((p.pos + 4) as usize)) as i32) == 101
    ) {
      p.pos += 5;
      return valBool(false);
    }
    p.err = 1;
    return valNull();
  }
  if (c == 34) return jpParseString(p);
  if (c == 91) return jpParseArray(p);
  if (c == 123) return jpParseObject(p);
  if (c == 45 || (c >= 48 && c <= 57)) return jpParseNumber(p);
  p.err = 1;
  return valNull();
}

export function parseJson(srcPtr: usize, srcLen: i32): MsValue {
  if (srcPtr == 0 || srcLen <= 0) return valNull();
  let pp: usize = stdAlloc(sizeof(JsonParser));
  let p: JsonParser = changetype<JsonParser>(pp);
  p.src = srcPtr;
  p.len = srcLen;
  p.pos = 0;
  p.err = 0;
  let v: MsValue = jpParseValue(p);
  if (p.err != 0) return valNull();
  return v;
}

// --- JSON Stringifier ---

function bufPushLiteralNull(b: JsonBuf): void {
  bufPushByte(b, 110);
  bufPushByte(b, 117);
  bufPushByte(b, 108);
  bufPushByte(b, 108);
}

function bufPushLiteralTrue(b: JsonBuf): void {
  bufPushByte(b, 116);
  bufPushByte(b, 114);
  bufPushByte(b, 117);
  bufPushByte(b, 101);
}

function bufPushLiteralFalse(b: JsonBuf): void {
  bufPushByte(b, 102);
  bufPushByte(b, 97);
  bufPushByte(b, 108);
  bufPushByte(b, 115);
  bufPushByte(b, 101);
}

function bufPushI64(b: JsonBuf, val: i64): void {
  if (val == 0) {
    bufPushByte(b, 48);
    return;
  }
  let tmp: usize = stdAlloc(24);
  let n: i32 = 0;
  let neg: bool = val < 0;
  let v: i64 = neg ? val : -val; // accumulate as negative to handle i64.MIN safely
  while (v < 0) {
    let q: i64 = v / 10;
    let rem: i32 = (q * 10 - v) as i32;
    store<u8>(tmp + (n as usize), (48 + rem) as u8);
    n += 1;
    v = q;
  }
  if (neg) bufPushByte(b, 45);
  for (let i: i32 = n - 1; i >= 0; i--) {
    bufPushByte(b, load<u8>(tmp + (i as usize)) as i32);
  }
}

function bufPushF64(b: JsonBuf, val: f64): void {
  // NaN or Inf -> null
  if (val != val || val > 1e308 || val < -1e308) {
    bufPushLiteralNull(b);
    return;
  }
  if (val == 0.0) {
    bufPushByte(b, 48);
    return;
  }
  let v: f64 = val;
  if (v < 0.0) {
    bufPushByte(b, 45);
    v = -v;
  }
  let exp10: i32 = 0;
  let useExp: bool = v >= 1e15 || v < 1e-4;
  if (useExp) {
    while (v >= 10.0) {
      v = v / 10.0;
      exp10 += 1;
    }
    while (v < 1.0) {
      v = v * 10.0;
      exp10 -= 1;
    }
  }

  let intPart: i64 = v as i64;
  let frac: f64 = v - (intPart as f64);
  bufPushI64(b, intPart);

  let digits: ptr<u8> = stdAlloc(16) as ptr<u8>;
  let dLen: i32 = 0;
  let lastNonZero: i32 = -1;
  for (let i: i32 = 0; i < 12; i++) {
    frac = frac * 10.0;
    let d: i32 = frac as i32;
    if (d < 0) d = 0;
    if (d > 9) d = 9;
    frac = frac - (d as f64);
    digits[i] = (48 + d) as u8;
    dLen += 1;
    if (d != 0) lastNonZero = i;
  }

  if (lastNonZero >= 0) {
    bufPushByte(b, 46); // '.'
    for (let i: i32 = 0; i <= lastNonZero; i++) {
      bufPushByte(b, digits[i] as i32);
    }
  }

  if (useExp) {
    bufPushByte(b, 101); // 'e'
    if (exp10 >= 0) bufPushByte(b, 43); // '+'
    bufPushI64(b, exp10 as i64);
  }
}

function hexDigit(n: i32): i32 {
  let d: i32 = n & 15;
  return d < 10 ? 48 + d : 87 + d;
}

function bufPushJsonString(b: JsonBuf, ptr: usize, len: i32): void {
  bufPushByte(b, 34); // '"'
  if (ptr != 0 && len > 0) {
    let sp: ptr<u8> = ptr as ptr<u8>;
    for (let i: i32 = 0; i < len; i++) {
      let c: i32 = sp[i] as i32;
      if (c == 34) {
        bufPushByte(b, 92);
        bufPushByte(b, 34);
      } else if (c == 92) {
        bufPushByte(b, 92);
        bufPushByte(b, 92);
      } else if (c == 8) {
        bufPushByte(b, 92);
        bufPushByte(b, 98);
      } else if (c == 12) {
        bufPushByte(b, 92);
        bufPushByte(b, 102);
      } else if (c == 10) {
        bufPushByte(b, 92);
        bufPushByte(b, 110);
      } else if (c == 13) {
        bufPushByte(b, 92);
        bufPushByte(b, 114);
      } else if (c == 9) {
        bufPushByte(b, 92);
        bufPushByte(b, 116);
      } else if (c < 32) {
        bufPushByte(b, 92);
        bufPushByte(b, 117);
        bufPushByte(b, 48);
        bufPushByte(b, 48);
        bufPushByte(b, hexDigit(c >> 4));
        bufPushByte(b, hexDigit(c));
      } else {
        bufPushByte(b, c);
      }
    }
  }
  bufPushByte(b, 34); // '"'
}

function stringifyValue(b: JsonBuf, v: MsValue): void {
  if ((v as usize) == 0 || v.tag == VAL_NULL) {
    bufPushLiteralNull(b);
    return;
  }
  if (v.tag == VAL_BOOL) {
    if (v.iVal != 0) bufPushLiteralTrue(b);
    else bufPushLiteralFalse(b);
    return;
  }
  if (v.tag == VAL_INT) {
    bufPushI64(b, v.iVal);
    return;
  }
  if (v.tag == VAL_FLOAT) {
    bufPushF64(b, v.fVal);
    return;
  }
  if (v.tag == VAL_STR) {
    bufPushJsonString(b, v.ptrVal, v.len);
    return;
  }
  if (v.tag == VAL_ARRAY) {
    bufPushByte(b, 91); // '['
    let n: i32 = valArrLen(v);
    for (let i: i32 = 0; i < n; i++) {
      if (i > 0) bufPushByte(b, 44); // ','
      stringifyValue(b, valArrGet(v, i));
    }
    bufPushByte(b, 93); // ']'
    return;
  }
  if (v.tag == VAL_OBJECT) {
    bufPushByte(b, 123); // '{'
    let keys: MsValue = valObjKeys(v);
    let n: i32 = valArrLen(keys);
    for (let i: i32 = 0; i < n; i++) {
      if (i > 0) bufPushByte(b, 44); // ','
      let k: MsValue = valArrGet(keys, i);
      bufPushJsonString(b, k.ptrVal, k.len);
      bufPushByte(b, 58); // ':'
      stringifyValue(b, valObjGet(v, k.ptrVal, k.len));
    }
    bufPushByte(b, 125); // '}'
    return;
  }
  bufPushLiteralNull(b);
}

export function stringifyJson(v: MsValue, outLenPtr: usize): usize {
  let b: JsonBuf = bufNew(128);
  stringifyValue(b, v);
  bufEnsure(b, 1);
  store<u8>(b.data + (b.len as usize), 0);
  if (outLenPtr != 0) {
    store<i32>(outLenPtr, b.len);
  }
  return b.data;
}
