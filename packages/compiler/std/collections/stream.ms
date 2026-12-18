// SPDX-License-Identifier: AGPL-3.0-or-later
// @no_gc-compatible zero-allocation stream and iterator operations.
import { stdAlloc } from "../alloc/arena";

export struct RangeStream {
  cur: i32;
  end: i32;
  step: i32;
}

export struct SliceStreamI32 {
  ptr: ptr<i32>;
  idx: i32;
  len: i32;
}

export struct SliceStreamF64 {
  ptr: ptr<f64>;
  idx: i32;
  len: i32;
}

@no_gc
export function streamRangeNew(lo: i32, hi: i32, step: i32): RangeStream {
  let s: i32 = 1 if step == 0 else step;
  return RangeStream { cur: lo, end: hi, step: s };
}

@no_gc
export function streamRangeNext(s: RangeStream, outVal: ptr<i32>): bool {
  if (s.step > 0) {
    if (s.cur >= s.end) return false;
  } else if (s.step < 0) {
    if (s.cur <= s.end) return false;
  } else {
    return false;
  }
  if ((outVal as usize) != 0) {
    outVal[0] = s.cur;
  }
  s.cur = s.cur + s.step;
  return true;
}

@no_gc
export function streamRangeSum(lo: i32, hi: i32): i32 {
  if (lo >= hi) return 0;
  let acc: i32 = 0;
  let i: i32 = lo;
  while (i < hi) {
    acc += i;
    i += 1;
  }
  return acc;
}

@no_gc
export function streamRangeCount(lo: i32, hi: i32): i32 {
  return hi - lo if hi > lo else 0;
}

@no_gc
export function streamSliceI32New(p: ptr<i32>, len: i32): SliceStreamI32 {
  let n: i32 = len if (p as usize) != 0 && len > 0 else 0;
  return SliceStreamI32 { ptr: p, idx: 0, len: n };
}

@no_gc
export function streamSliceI32Next(s: SliceStreamI32, outVal: ptr<i32>): bool {
  if ((s.ptr as usize) == 0 || s.idx >= s.len) return false;
  if ((outVal as usize) != 0) {
    outVal[0] = s.ptr[s.idx];
  }
  s.idx = s.idx + 1;
  return true;
}

@no_gc
export function streamI32Sum(p: ptr<i32>, len: i32): i32 {
  if ((p as usize) == 0 || len <= 0) return 0;
  let acc: i32 = 0;
  for (let i: i32 = 0; i < len; i++) {
    acc += p[i];
  }
  return acc;
}

@no_gc
export function streamI32Min(p: ptr<i32>, len: i32): i32 {
  if ((p as usize) == 0 || len <= 0) return 0;
  let m: i32 = p[0];
  for (let i: i32 = 1; i < len; i++) {
    let v: i32 = p[i];
    if (v < m) m = v;
  }
  return m;
}

@no_gc
export function streamI32Max(p: ptr<i32>, len: i32): i32 {
  if ((p as usize) == 0 || len <= 0) return 0;
  let m: i32 = p[0];
  for (let i: i32 = 1; i < len; i++) {
    let v: i32 = p[i];
    if (v > m) m = v;
  }
  return m;
}

@no_gc
export function streamI32Contains(p: ptr<i32>, len: i32, target: i32): bool {
  if ((p as usize) == 0 || len <= 0) return false;
  for (let i: i32 = 0; i < len; i++) {
    if (p[i] == target) return true;
  }
  return false;
}

@no_gc
export function streamI32Slice(p: ptr<i32>, len: i32, lo: i32, hi: i32, outLen: ptr<i32>): ptr<i32> {
  if ((p as usize) == 0 || len <= 0) {
    if ((outLen as usize) != 0) outLen[0] = 0;
    return 0 as ptr<i32>;
  }
  let s: i32 = len + lo if lo < 0 else lo;
  if (s < 0) s = 0;
  if (s > len) s = len;
  let e: i32 = len + hi if hi < 0 else hi;
  if (e < 0) e = 0;
  if (e > len) e = len;
  let n: i32 = e - s if e > s else 0;
  if ((outLen as usize) != 0) outLen[0] = n;
  return ((p as usize) + ((s * 4) as usize)) as ptr<i32>;
}

@no_gc
export function streamSliceF64New(p: ptr<f64>, len: i32): SliceStreamF64 {
  let n: i32 = len if (p as usize) != 0 && len > 0 else 0;
  return SliceStreamF64 { ptr: p, idx: 0, len: n };
}

@no_gc
export function streamSliceF64Next(s: SliceStreamF64, outVal: ptr<f64>): bool {
  if ((s.ptr as usize) == 0 || s.idx >= s.len) return false;
  if ((outVal as usize) != 0) {
    outVal[0] = s.ptr[s.idx];
  }
  s.idx = s.idx + 1;
  return true;
}

@no_gc
export function streamF64Sum(p: ptr<f64>, len: i32): f64 {
  if ((p as usize) == 0 || len <= 0) return 0.0;
  let acc: f64 = 0.0;
  for (let i: i32 = 0; i < len; i++) {
    acc += p[i];
  }
  return acc;
}

@no_gc
export function streamF64Min(p: ptr<f64>, len: i32): f64 {
  if ((p as usize) == 0 || len <= 0) return 0.0;
  let m: f64 = p[0];
  for (let i: i32 = 1; i < len; i++) {
    let v: f64 = p[i];
    if (v < m) m = v;
  }
  return m;
}

@no_gc
export function streamF64Max(p: ptr<f64>, len: i32): f64 {
  if ((p as usize) == 0 || len <= 0) return 0.0;
  let m: f64 = p[0];
  for (let i: i32 = 1; i < len; i++) {
    let v: f64 = p[i];
    if (v > m) m = v;
  }
  return m;
}

@no_gc
export function streamF64Slice(p: ptr<f64>, len: i32, lo: i32, hi: i32, outLen: ptr<i32>): ptr<f64> {
  if ((p as usize) == 0 || len <= 0) {
    if ((outLen as usize) != 0) outLen[0] = 0;
    return 0 as ptr<f64>;
  }
  let s: i32 = len + lo if lo < 0 else lo;
  if (s < 0) s = 0;
  if (s > len) s = len;
  let e: i32 = len + hi if hi < 0 else hi;
  if (e < 0) e = 0;
  if (e > len) e = len;
  let n: i32 = e - s if e > s else 0;
  if ((outLen as usize) != 0) outLen[0] = n;
  return ((p as usize) + ((s * 8) as usize)) as ptr<f64>;
}

@no_gc
export function streamRangeToVec(lo: i32, hi: i32, step: i32, outLen: ptr<i32>): ptr<i32> {
  let st: i32 = 1 if step == 0 else step;
  let count: i32 = 0;
  if (st > 0 && lo < hi) {
    count = ((hi - lo - 1) / st) + 1;
  } else if (st < 0 && lo > hi) {
    count = ((lo - hi - 1) / (-st)) + 1;
  }
  if ((outLen as usize) != 0) outLen[0] = count;
  if (count <= 0) return 0 as ptr<i32>;
  let buf: ptr<i32> = stdAlloc(count * 4) as ptr<i32>;
  let cur: i32 = lo;
  for (let i: i32 = 0; i < count; i++) {
    buf[i] = cur;
    cur += st;
  }
  return buf;
}

@no_gc
export function streamI32ToVec(p: ptr<i32>, len: i32): ptr<i32> {
  if ((p as usize) == 0 || len <= 0) return 0 as ptr<i32>;
  let buf: ptr<i32> = stdAlloc(len * 4) as ptr<i32>;
  for (let i: i32 = 0; i < len; i++) {
    buf[i] = p[i];
  }
  return buf;
}

@no_gc
export function streamF64ToVec(p: ptr<f64>, len: i32): ptr<f64> {
  if ((p as usize) == 0 || len <= 0) return 0 as ptr<f64>;
  let buf: ptr<f64> = stdAlloc(len * 8) as ptr<f64>;
  for (let i: i32 = 0; i < len; i++) {
    buf[i] = p[i];
  }
  return buf;
}
