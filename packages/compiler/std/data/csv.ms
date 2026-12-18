// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-allocation streaming CSV parser for numeric datasets (f64 / f32).

function byteAt(buf: usize, idx: i32): i32 {
  return load<u8>(buf + (idx as usize)) as i32;
}

export function parseF64Slice(buf: ptr<u8>, start: i32, end: i32): f64 {
  let base: usize = buf as usize;
  let i: i32 = start;
  while (i < end && (byteAt(base, i) == 32 || byteAt(base, i) == 9)) i += 1;
  if (i >= end) return 0.0;

  let neg: bool = false;
  let ch: i32 = byteAt(base, i);
  if (ch == 45) {
    neg = true;
    i += 1;
  } else if (ch == 43) {
    i += 1;
  }

  let val: f64 = 0.0;
  while (i < end) {
    let d: i32 = byteAt(base, i);
    if (d < 48 || d > 57) break;
    val = val * 10.0 + ((d - 48) as f64);
    i += 1;
  }

  if (i < end && byteAt(base, i) == 46) {
    i += 1;
    let scale: f64 = 0.1;
    while (i < end) {
      let d: i32 = byteAt(base, i);
      if (d < 48 || d > 57) break;
      val += ((d - 48) as f64) * scale;
      scale *= 0.1;
      i += 1;
    }
  }

  if (i < end && (byteAt(base, i) == 101 || byteAt(base, i) == 69)) {
    i += 1;
    let expNeg: bool = false;
    if (i < end && byteAt(base, i) == 45) {
      expNeg = true;
      i += 1;
    } else if (i < end && byteAt(base, i) == 43) {
      i += 1;
    }
    let exp: i32 = 0;
    while (i < end) {
      let d: i32 = byteAt(base, i);
      if (d < 48 || d > 57) break;
      exp = exp * 10 + (d - 48);
      i += 1;
    }
    let pow10: f64 = 1.0;
    for (let e: i32 = 0; e < exp; e += 1) pow10 *= 10.0;
    val = (val / pow10) if expNeg else (val * pow10);
  }

  return -val if neg else val;
}

// Parse numeric CSV bytes into flat row-major `outF64` buffer (up to `maxVals`).
// Skips `skipHeaderRows` leading lines. Returns total number of parsed values.
export function csvParseF64(
  src: ptr<u8>,
  len: i32,
  skipHeaderRows: i32,
  outF64: ptr<f64>,
  maxVals: i32
): i32 {
  let base: usize = src as usize;
  let i: i32 = 0;
  let row: i32 = 0;
  let count: i32 = 0;

  while (i < len && count < maxVals) {
    let c0: i32 = byteAt(base, i);
    if (c0 == 10 || c0 == 13) {
      i += 1;
    } else if (row < skipHeaderRows) {
      while (i < len && byteAt(base, i) != 10) i += 1;
      if (i < len && byteAt(base, i) == 10) i += 1;
      row += 1;
    } else {
      let lineDone: bool = false;
      while (i < len && count < maxVals && !lineDone) {
        let fStart: i32 = i;
        while (i < len) {
          let ch: i32 = byteAt(base, i);
          if (ch == 44 || ch == 10 || ch == 13) break;
          i += 1;
        }
        outF64[count] = parseF64Slice(src, fStart, i);
        count += 1;
        if (i < len && byteAt(base, i) == 44) {
          i += 1;
        } else {
          lineDone = true;
        }
      }
      if (i < len && byteAt(base, i) == 13) i += 1;
      if (i < len && byteAt(base, i) == 10) i += 1;
      row += 1;
    }
  }
  return count;
}
