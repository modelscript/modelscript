// SPDX-License-Identifier: AGPL-3.0-or-later
// Linear-Memory Binary Index & Compact ULEB128 Codec Emitter
// Ported from packages/dsl/src/codegen/emitters/{binary-indexes,codec-emitter}.ts
import { alloc } from "../stage0/arena";
import { Buf, bufByte, bufBytes, bufU32 } from "../src/buf";

export struct BinIndex {
  keysPtr: usize;
  offsetsPtr: usize;
  lensPtr: usize;
  count: i32;
  cap: i32;
  finalized: i32;
}

@unsafe
export function binIdxNew(initCap: i32): usize {
  let c: i32 = initCap > 16 ? initCap : 32;
  let p: usize = alloc(sizeof(BinIndex));
  let idx: BinIndex = changetype<BinIndex>(p);
  idx.keysPtr = alloc(c * 4);
  idx.offsetsPtr = alloc(c * 4);
  idx.lensPtr = alloc(c * 4);
  idx.count = 0;
  idx.cap = c;
  idx.finalized = 1;
  return p;
}

@unsafe
export function binIdxAddEntry(idxPtr: usize, key: i32, offset: i32, len: i32): void {
  if (idxPtr == 0) return;
  let idx: BinIndex = changetype<BinIndex>(idxPtr);
  if (idx.count >= idx.cap) {
    let nc: i32 = idx.cap * 2;
    let nk: usize = alloc(nc * 4);
    let no: usize = alloc(nc * 4);
    let nl: usize = alloc(nc * 4);
    for (let i: i32 = 0; i < idx.count; i++) {
      let off: usize = (i * 4) as usize;
      store<i32>(nk + off, load<i32>(idx.keysPtr + off));
      store<i32>(no + off, load<i32>(idx.offsetsPtr + off));
      store<i32>(nl + off, load<i32>(idx.lensPtr + off));
    }
    idx.keysPtr = nk;
    idx.offsetsPtr = no;
    idx.lensPtr = nl;
    idx.cap = nc;
  }
  let off: usize = (idx.count * 4) as usize;
  store<i32>(idx.keysPtr + off, key);
  store<i32>(idx.offsetsPtr + off, offset);
  store<i32>(idx.lensPtr + off, len);
  idx.count += 1;
  idx.finalized = 0;
}

@unsafe
export function binIdxFinalize(idxPtr: usize): void {
  if (idxPtr == 0) return;
  let idx: BinIndex = changetype<BinIndex>(idxPtr);
  if (idx.finalized != 0 || idx.count <= 1) {
    idx.finalized = 1;
    return;
  }

  let keys: ptr<i32> = idx.keysPtr as ptr<i32>;
  let offs: ptr<i32> = idx.offsetsPtr as ptr<i32>;
  let lens: ptr<i32> = idx.lensPtr as ptr<i32>;
  let n: i32 = idx.count;

  // Shellsort by key ascending (in-place, zero recursion).
  let gap: i32 = n >> 1;
  while (gap > 0) {
    for (let i: i32 = gap; i < n; i++) {
      let k: i32 = keys[i];
      let o: i32 = offs[i];
      let l: i32 = lens[i];
      let j: i32 = i;
      while (j >= gap && keys[j - gap] > k) {
        keys[j] = keys[j - gap];
        offs[j] = offs[j - gap];
        lens[j] = lens[j - gap];
        j -= gap;
      }
      keys[j] = k;
      offs[j] = o;
      lens[j] = l;
    }
    gap = gap >> 1;
  }
  idx.finalized = 1;
}

@unsafe
export function binIdxLookup(idxPtr: usize, key: i32, outLenPtr: usize): i32 {
  if (idxPtr == 0) {
    if (outLenPtr != 0) store<i32>(outLenPtr, 0);
    return -1;
  }
  let idx: BinIndex = changetype<BinIndex>(idxPtr);
  if (idx.finalized == 0) binIdxFinalize(idxPtr);

  let keys: ptr<i32> = idx.keysPtr as ptr<i32>;
  let offs: ptr<i32> = idx.offsetsPtr as ptr<i32>;
  let lens: ptr<i32> = idx.lensPtr as ptr<i32>;
  let lo: i32 = 0;
  let hi: i32 = idx.count - 1;
  while (lo <= hi) {
    let mid: i32 = lo + ((hi - lo) >> 1);
    let mk: i32 = keys[mid];
    if (mk == key) {
      if (outLenPtr != 0) store<i32>(outLenPtr, lens[mid]);
      return offs[mid];
    }
    if (mk < key) lo = mid + 1;
    else hi = mid - 1;
  }
  if (outLenPtr != 0) store<i32>(outLenPtr, 0);
  return -1;
}

@unsafe
export function codecEncodeUleb128(bufPtr: usize, val: i32): void {
  if (bufPtr == 0) return;
  let v: u32 = val as u32;
  while (true) {
    let b: u32 = v & 0x7f;
    v = v >> 7;
    if (v != 0) {
      bufByte(bufPtr, (b | 0x80) as i32);
    } else {
      bufByte(bufPtr, b as i32);
      break;
    }
  }
}

@unsafe
export function codecDecodeUleb128(dataPtr: usize, offset: i32, outValPtr: usize): i32 {
  if (dataPtr == 0) {
    if (outValPtr != 0) store<i32>(outValPtr, 0);
    return offset;
  }
  let pos: i32 = offset;
  let result: u32 = 0;
  let shift: u32 = 0;
  while (shift < 35) {
    let b: u32 = load<u8>(dataPtr + (pos as usize)) as u32;
    pos += 1;
    result = result | ((b & 0x7f) << shift);
    if ((b & 0x80) == 0) break;
    shift += 7;
  }
  if (outValPtr != 0) store<i32>(outValPtr, result as i32);
  return pos;
}

@unsafe
export function codecComputeSum32(dataPtr: usize, len: i32): i32 {
  let sum: u32 = 0;
  for (let i: i32 = 0; i < len; i++) {
    sum = sum + (load<u8>(dataPtr + (i as usize)) as u32);
  }
  return sum as i32;
}

@unsafe
export function codecEmitSection(
  idxPtr: usize,
  sectionId: i32,
  payloadBufPtr: usize,
  outBufPtr: usize
): void {
  if (outBufPtr == 0) return;
  codecEncodeUleb128(outBufPtr, sectionId);

  if (idxPtr != 0) {
    let idx: BinIndex = changetype<BinIndex>(idxPtr);
    if (idx.finalized == 0) binIdxFinalize(idxPtr);
    codecEncodeUleb128(outBufPtr, idx.count);
    let keys: ptr<i32> = idx.keysPtr as ptr<i32>;
    let offs: ptr<i32> = idx.offsetsPtr as ptr<i32>;
    let lens: ptr<i32> = idx.lensPtr as ptr<i32>;
    for (let i: i32 = 0; i < idx.count; i++) {
      codecEncodeUleb128(outBufPtr, keys[i]);
      codecEncodeUleb128(outBufPtr, offs[i]);
      codecEncodeUleb128(outBufPtr, lens[i]);
    }
  } else {
    codecEncodeUleb128(outBufPtr, 0);
  }

  if (payloadBufPtr != 0) {
    let p: Buf = changetype<Buf>(payloadBufPtr);
    codecEncodeUleb128(outBufPtr, p.len);
    bufBytes(outBufPtr, p.data, p.len);
    bufU32(outBufPtr, codecComputeSum32(p.data as usize, p.len));
  } else {
    codecEncodeUleb128(outBufPtr, 0);
    bufU32(outBufPtr, 0);
  }
}
