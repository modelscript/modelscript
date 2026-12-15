// SPDX-License-Identifier: AGPL-3.0-or-later
// C++20-style Non-Owning Contiguous Span Views (zero-allocation subspan & bounds-checked access)
import { stdAlloc } from "../alloc/arena";

export struct SpanF64 {
  dataPtr: usize;
  len: i32;
}

export struct SpanI32 {
  dataPtr: usize;
  len: i32;
}

export struct SpanF32 {
  dataPtr: usize;
  len: i32;
}

export fn spanF64New(dataPtr: usize, len: i32): usize {
  let sp: usize = stdAlloc(sizeof(SpanF64));
  let s: SpanF64 = changetype<SpanF64>(sp);
  s.dataPtr = dataPtr;
  s.len = len > 0 ? len : 0;
  return sp;
}

export fn spanF64Subspan(sp: usize, offset: i32, count: i32): usize {
  if (sp == 0 || offset < 0 || count < 0) return 0;
  let s: SpanF64 = changetype<SpanF64>(sp);
  if (offset + count > s.len) return 0;
  return spanF64New(s.dataPtr + ((offset * 8) as usize), count);
}

export fn spanF64Get(sp: usize, idx: i32, fallback: f64): f64 {
  if (sp == 0 || idx < 0) return fallback;
  let s: SpanF64 = changetype<SpanF64>(sp);
  if (idx >= s.len) return fallback;
  return load<f64>(s.dataPtr + ((idx * 8) as usize));
}

export fn spanF64Set(sp: usize, idx: i32, val: f64): bool {
  if (sp == 0 || idx < 0) return false;
  let s: SpanF64 = changetype<SpanF64>(sp);
  if (idx >= s.len) return false;
  store<f64>(s.dataPtr + ((idx * 8) as usize), val);
  return true;
}

export fn spanI32New(dataPtr: usize, len: i32): usize {
  let sp: usize = stdAlloc(sizeof(SpanI32));
  let s: SpanI32 = changetype<SpanI32>(sp);
  s.dataPtr = dataPtr;
  s.len = len > 0 ? len : 0;
  return sp;
}

export fn spanI32Subspan(sp: usize, offset: i32, count: i32): usize {
  if (sp == 0 || offset < 0 || count < 0) return 0;
  let s: SpanI32 = changetype<SpanI32>(sp);
  if (offset + count > s.len) return 0;
  return spanI32New(s.dataPtr + ((offset * 4) as usize), count);
}

export fn spanI32Get(sp: usize, idx: i32, fallback: i32): i32 {
  if (sp == 0 || idx < 0) return fallback;
  let s: SpanI32 = changetype<SpanI32>(sp);
  if (idx >= s.len) return fallback;
  return load<i32>(s.dataPtr + ((idx * 4) as usize));
}

export fn spanI32Set(sp: usize, idx: i32, val: i32): bool {
  if (sp == 0 || idx < 0) return false;
  let s: SpanI32 = changetype<SpanI32>(sp);
  if (idx >= s.len) return false;
  store<i32>(s.dataPtr + ((idx * 4) as usize), val);
  return true;
}

export fn spanF32New(dataPtr: usize, len: i32): usize {
  let sp: usize = stdAlloc(sizeof(SpanF32));
  let s: SpanF32 = changetype<SpanF32>(sp);
  s.dataPtr = dataPtr;
  s.len = len > 0 ? len : 0;
  return sp;
}

export fn spanF32Get(sp: usize, idx: i32, fallback: f32): f32 {
  if (sp == 0 || idx < 0) return fallback;
  let s: SpanF32 = changetype<SpanF32>(sp);
  if (idx >= s.len) return fallback;
  return load<f32>(s.dataPtr + ((idx * 4) as usize));
}

export fn spanF32Set(sp: usize, idx: i32, val: f32): bool {
  if (sp == 0 || idx < 0) return false;
  let s: SpanF32 = changetype<SpanF32>(sp);
  if (idx >= s.len) return false;
  store<f32>(s.dataPtr + ((idx * 4) as usize), val);
  return true;
}
