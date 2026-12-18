// SPDX-License-Identifier: AGPL-3.0-or-later
// Portable Zero-Cost Containers: Slice, Vec{I32,F64,U8}, SmallVecI32, FlatMapI32, BitSet, SparseSet, RingBufU8.
import { nextPow2 } from "../core/num";
import { stdAlloc } from "../alloc/arena";
import { Allocator, allocBytes, allocFree } from "../alloc/allocator";

function memAlloc(a: Allocator, bytes: i32): usize {
  if ((a as usize) != 0) return allocBytes(a, bytes);
  return stdAlloc(bytes);
}

function memFree(a: Allocator, ptr: usize): void {
  if ((a as usize) != 0 && ptr != 0) {
    allocFree(a, ptr);
  }
}

function copyMem(dst: usize, src: usize, bytes: i32): void {
  for (i in 0..bytes) {
    store<u8>(dst + (i as usize), load<u8>(src + (i as usize)));
  }
}

// ---------------------------------------------------------------------------
// Slice (non-owning view: ptr + len)
// Note: Stage-0 checker treats `Slice` in type positions as `usize`, so
// fields are accessed via explicit offsets (0: ptr: usize, 4: len: i32).
// ---------------------------------------------------------------------------

export struct Slice {
  ptr: usize;
  len: i32;
}

export function sliceNew(ptr: usize, len: i32): usize {
  let sp: usize = stdAlloc(sizeof(Slice));
  store<usize>(sp, ptr);
  store<i32>(sp + 4, len if len > 0 else 0);
  return sp;
}

export function slicePtr(sPtr: usize): usize {
  return load<usize>(sPtr) if sPtr != 0 else 0;
}

export function sliceLen(sPtr: usize): i32 {
  return load<i32>(sPtr + 4) if sPtr != 0 else 0;
}

export function sliceGetI32(sPtr: usize, idx: i32): i32 {
  if (sPtr == 0) return 0;
  let p: usize = load<usize>(sPtr);
  let len: i32 = load<i32>(sPtr + 4);
  if (p == 0 || idx < 0 || idx >= len) return 0;
  return load<i32>(p + ((idx * 4) as usize));
}

export function sliceGetF64(sPtr: usize, idx: i32): f64 {
  if (sPtr == 0) return 0.0;
  let p: usize = load<usize>(sPtr);
  let len: i32 = load<i32>(sPtr + 4);
  if (p == 0 || idx < 0 || idx >= len) return 0.0;
  return load<f64>(p + ((idx * 8) as usize));
}

export function sliceGetU8(sPtr: usize, idx: i32): i32 {
  if (sPtr == 0) return 0;
  let p: usize = load<usize>(sPtr);
  let len: i32 = load<i32>(sPtr + 4);
  if (p == 0 || idx < 0 || idx >= len) return 0;
  return load<u8>(p + (idx as usize)) as i32;
}

export function sliceSubStride(sPtr: usize, start: i32, end: i32, elemSize: i32): usize {
  if (sPtr == 0) return sliceNew(0, 0);
  let p: usize = load<usize>(sPtr);
  let len: i32 = load<i32>(sPtr + 4);
  let s: i32 = 0 if start < 0 else start;
  if (s > len) s = len;
  let e: i32 = len if end > len else end;
  if (e < s) e = s;
  let stride: i32 = elemSize if elemSize > 0 else 1;
  let subPtr: usize = p + ((s * stride) as usize) if p != 0 else 0;
  return sliceNew(subPtr, e - s);
}

export function sliceSub(sPtr: usize, start: i32, end: i32): usize {
  return sliceSubStride(sPtr, start, end, 1);
}

// ---------------------------------------------------------------------------
// Growable Typed Vectors: VecI32, VecF64, VecU8
// ---------------------------------------------------------------------------

export struct VecI32 {
  data: ptr<i32>;
  len: i32;
  cap: i32;
  allocPtr: Allocator;
}

export struct VecF64 {
  data: ptr<f64>;
  len: i32;
  cap: i32;
  allocPtr: Allocator;
}

export struct VecF32 {
  data: ptr<f32>;
  len: i32;
  cap: i32;
  allocPtr: Allocator;
}

export struct VecU8 {
  data: ptr<u8>;
  len: i32;
  cap: i32;
  allocPtr: Allocator;
}

function vecAllocCommon(a: Allocator, initCap: i32, elemSize: i32): VecI32 {
  let c: i32 = initCap if initCap > 0 else 8;
  let v: VecI32 = memAlloc(a, sizeof(VecI32)) as VecI32;
  if ((v as usize) == 0) return 0 as VecI32;
  let data: usize = memAlloc(a, c * elemSize);
  if (data == 0) {
    memFree(a, v as usize);
    return 0 as VecI32;
  }
  v.data = data as ptr<i32>;
  v.len = 0;
  v.cap = c;
  v.allocPtr = a;
  return v;
}

function vecEnsureCap(v: VecI32, elemSize: i32): bool {
  if ((v as usize) == 0) return false;
  if (v.len < v.cap) return true;
  let newCap: i32 = v.cap * 2 if v.cap > 0 else 8;
  let newData: usize = memAlloc(v.allocPtr, newCap * elemSize);
  if (newData == 0) return false;
  if ((v.data as usize) != 0 && v.len > 0) {
    copyMem(newData, v.data as usize, v.len * elemSize);
    memFree(v.allocPtr, v.data as usize);
  }
  v.data = newData as ptr<i32>;
  v.cap = newCap;
  return true;
}

export function vecI32New(a: Allocator, initCap: i32): VecI32 {
  return vecAllocCommon(a, initCap, 4);
}

export function vecI32Push(v: VecI32, val: i32): bool {
  if (!vecEnsureCap(v, 4)) return false;
  v.data[v.len] = val;
  v.len += 1;
  return true;
}

export function vecI32Get(v: VecI32, idx: i32): i32 {
  if ((v as usize) == 0 || idx < 0 || idx >= v.len) return 0;
  return v.data[idx];
}

export function vecI32Set(v: VecI32, idx: i32, val: i32): void {
  if ((v as usize) == 0 || idx < 0 || idx >= v.len) return;
  v.data[idx] = val;
}

export function vecI32Len(v: VecI32): i32 {
  if ((v as usize) == 0) return 0;
  return v.len;
}

export function vecI32Pop(v: VecI32): i32 {
  if ((v as usize) == 0 || v.len <= 0) return 0;
  v.len -= 1;
  return v.data[v.len];
}

export function vecI32Clear(v: VecI32): void {
  if ((v as usize) == 0) return;
  v.len = 0;
}

// Generic Vec* aliases (defaulting to VecI32; vecLen/vecClear work for all Vec* types)
export function vecNew(a: Allocator, initCap: i32): VecI32 {
  return vecI32New(a, initCap);
}

export function vecPush(v: VecI32, val: i32): bool {
  return vecI32Push(v, val);
}

export function vecGet(v: VecI32, idx: i32): i32 {
  return vecI32Get(v, idx);
}

export function vecSet(v: VecI32, idx: i32, val: i32): void {
  vecI32Set(v, idx, val);
}

export function vecLen(v: VecI32): i32 {
  return vecI32Len(v);
}

export function vecPop(v: VecI32): i32 {
  return vecI32Pop(v);
}

export function vecClear(v: VecI32): void {
  vecI32Clear(v);
}

export function vecF64New(a: Allocator, initCap: i32): VecF64 {
  return vecAllocCommon(a, initCap, 8) as VecF64;
}

export function vecF64Push(v: VecF64, val: f64): bool {
  if (!vecEnsureCap(v as VecI32, 8)) return false;
  v.data[v.len] = val;
  v.len += 1;
  return true;
}

export function vecF64Get(v: VecF64, idx: i32): f64 {
  if ((v as usize) == 0 || idx < 0 || idx >= v.len) return 0.0;
  return v.data[idx];
}

export function vecF64Set(v: VecF64, idx: i32, val: f64): void {
  if ((v as usize) == 0 || idx < 0 || idx >= v.len) return;
  v.data[idx] = val;
}

export function vecF64Len(v: VecF64): i32 {
  if ((v as usize) == 0) return 0;
  return v.len;
}

export function vecF64Pop(v: VecF64): f64 {
  if ((v as usize) == 0 || v.len <= 0) return 0.0;
  v.len -= 1;
  return v.data[v.len];
}

export function vecF64Clear(v: VecF64): void {
  if ((v as usize) == 0) return;
  v.len = 0;
}

export function vecF32New(a: Allocator, initCap: i32): VecF32 {
  return vecAllocCommon(a, initCap, 4) as VecF32;
}

export function vecF32Push(v: VecF32, val: f32): bool {
  if (!vecEnsureCap(v as VecI32, 4)) return false;
  v.data[v.len] = val;
  v.len += 1;
  return true;
}

export function vecF32Get(v: VecF32, idx: i32): f32 {
  if ((v as usize) == 0 || idx < 0 || idx >= v.len) return 0.0f32;
  return v.data[idx];
}

export function vecF32Set(v: VecF32, idx: i32, val: f32): void {
  if ((v as usize) == 0 || idx < 0 || idx >= v.len) return;
  v.data[idx] = val;
}

export function vecF32Len(v: VecF32): i32 {
  if ((v as usize) == 0) return 0;
  return v.len;
}

export function vecF32Pop(v: VecF32): f32 {
  if ((v as usize) == 0 || v.len <= 0) return 0.0f32;
  v.len -= 1;
  return v.data[v.len];
}

export function vecF32Clear(v: VecF32): void {
  if ((v as usize) == 0) return;
  v.len = 0;
}

export function vecU8New(a: Allocator, initCap: i32): VecU8 {
  return vecAllocCommon(a, initCap, 1) as VecU8;
}

export function vecU8Push(v: VecU8, val: i32): bool {
  if (!vecEnsureCap(v as VecI32, 1)) return false;
  v.data[v.len] = (val & 255) as u8;
  v.len += 1;
  return true;
}

export function vecU8Get(v: VecU8, idx: i32): i32 {
  if ((v as usize) == 0 || idx < 0 || idx >= v.len) return 0;
  return v.data[idx] as i32;
}

export function vecU8Set(v: VecU8, idx: i32, val: i32): void {
  if ((v as usize) == 0 || idx < 0 || idx >= v.len) return;
  v.data[idx] = (val & 255) as u8;
}

export function vecU8Len(v: VecU8): i32 {
  if ((v as usize) == 0) return 0;
  return v.len;
}

export function vecU8Pop(v: VecU8): i32 {
  if ((v as usize) == 0 || v.len <= 0) return 0;
  v.len -= 1;
  return v.data[v.len] as i32;
}

export function vecU8Clear(v: VecU8): void {
  if ((v as usize) == 0) return;
  v.len = 0;
}

// ---------------------------------------------------------------------------
// SmallVecI32 (inline 8 x i32 storage + spill pointer to allocPtr)
// ---------------------------------------------------------------------------

export struct SmallVecI32 {
  len: i32;
  cap: i32;
  allocPtr: Allocator;
  spillPtr: ptr<i32>;
  e0: i32;
  e1: i32;
  e2: i32;
  e3: i32;
  e4: i32;
  e5: i32;
  e6: i32;
  e7: i32;
}

export function smallVecInit(sv: SmallVecI32, a: Allocator): void {
  if ((sv as usize) == 0) return;
  sv.len = 0;
  sv.cap = 8;
  sv.allocPtr = a;
  sv.spillPtr = 0 as ptr<i32>;
  sv.e0 = 0; sv.e1 = 0; sv.e2 = 0; sv.e3 = 0;
  sv.e4 = 0; sv.e5 = 0; sv.e6 = 0; sv.e7 = 0;
}

export function smallVecNew(a: Allocator): SmallVecI32 {
  let sv: SmallVecI32 = memAlloc(a, sizeof(SmallVecI32)) as SmallVecI32;
  if ((sv as usize) == 0) return 0 as SmallVecI32;
  smallVecInit(sv, a);
  return sv;
}

function smallVecBase(sv: SmallVecI32): ptr<i32> {
  return sv.spillPtr if (sv.spillPtr as usize) != 0 else (((sv as usize) + 16) as ptr<i32>);
}

export function smallVecPush(sv: SmallVecI32, val: i32): bool {
  if ((sv as usize) == 0) return false;
  let inlinePtr: ptr<i32> = ((sv as usize) + 16) as ptr<i32>;
  if ((sv.spillPtr as usize) == 0) {
    if (sv.len < 8) {
      inlinePtr[sv.len] = val;
      sv.len += 1;
      return true;
    }
    let newCap: i32 = 16;
    let buf: ptr<i32> = memAlloc(sv.allocPtr, newCap * 4) as ptr<i32>;
    if ((buf as usize) == 0) return false;
    copyMem(buf as usize, inlinePtr as usize, 32);
    sv.spillPtr = buf;
    sv.cap = newCap;
    buf[sv.len] = val;
    sv.len += 1;
    return true;
  }
  if (sv.len >= sv.cap) {
    let newCap: i32 = sv.cap * 2;
    let newBuf: ptr<i32> = memAlloc(sv.allocPtr, newCap * 4) as ptr<i32>;
    if ((newBuf as usize) == 0) return false;
    copyMem(newBuf as usize, sv.spillPtr as usize, sv.len * 4);
    memFree(sv.allocPtr, sv.spillPtr as usize);
    sv.spillPtr = newBuf;
    sv.cap = newCap;
  }
  sv.spillPtr[sv.len] = val;
  sv.len += 1;
  return true;
}

export function smallVecGet(sv: SmallVecI32, idx: i32): i32 {
  if ((sv as usize) == 0 || idx < 0 || idx >= sv.len) return 0;
  return smallVecBase(sv)[idx];
}

export function smallVecSet(sv: SmallVecI32, idx: i32, val: i32): void {
  if ((sv as usize) == 0 || idx < 0 || idx >= sv.len) return;
  smallVecBase(sv)[idx] = val;
}

export function smallVecLen(sv: SmallVecI32): i32 {
  if ((sv as usize) == 0) return 0;
  return sv.len;
}

export function smallVecPop(sv: SmallVecI32): i32 {
  if ((sv as usize) == 0 || sv.len <= 0) return 0;
  sv.len -= 1;
  return smallVecBase(sv)[sv.len];
}

export function smallVecClear(sv: SmallVecI32): void {
  if ((sv as usize) == 0) return;
  sv.len = 0;
}

export function smallVecIsSpilled(sv: SmallVecI32): bool {
  if ((sv as usize) == 0) return false;
  return (sv.spillPtr as usize) != 0;
}

// ---------------------------------------------------------------------------
// FlatMapI32 (open-addressed linear-probing hash table in linear memory)
// ---------------------------------------------------------------------------

export struct FlatMapI32 {
  keysPtr: ptr<i32>;
  valsPtr: ptr<i32>;
  statesPtr: ptr<u8>;
  len: i32;
  cap: i32;
  allocPtr: Allocator;
}

function hashI32(k: i32): i32 {
  let h: i32 = k * -1640531527;
  h = h ^ ((h >> 16) & 65535);
  return h;
}

export function flatMapNew(a: Allocator, initCap: i32): FlatMapI32 {
  let c: i32 = nextPow2(initCap);
  let m: FlatMapI32 = memAlloc(a, sizeof(FlatMapI32)) as FlatMapI32;
  if ((m as usize) == 0) return 0 as FlatMapI32;
  let keys: ptr<i32> = memAlloc(a, c * 4) as ptr<i32>;
  let vals: ptr<i32> = memAlloc(a, c * 4) as ptr<i32>;
  let states: ptr<u8> = memAlloc(a, c) as ptr<u8>;
  if ((keys as usize) == 0 || (vals as usize) == 0 || (states as usize) == 0) return 0 as FlatMapI32;
  m.keysPtr = keys;
  m.valsPtr = vals;
  m.statesPtr = states;
  m.len = 0;
  m.cap = c;
  m.allocPtr = a;
  return m;
}

function flatMapInsertDirect(keys: ptr<i32>, vals: ptr<i32>, states: ptr<u8>, cap: i32, key: i32, val: i32): i32 {
  let mask: i32 = cap - 1;
  let slot: i32 = hashI32(key) & mask;
  for (p in 0..cap) {
    let st: i32 = states[slot] as i32;
    if (st == 0) {
      keys[slot] = key;
      vals[slot] = val;
      states[slot] = 1;
      return 1;
    }
    if (st == 1 && keys[slot] == key) {
      vals[slot] = val;
      return 0;
    }
    slot = (slot + 1) & mask;
  }
  return -1;
}

function flatMapRehash(m: FlatMapI32, newCap: i32): bool {
  let nk: ptr<i32> = memAlloc(m.allocPtr, newCap * 4) as ptr<i32>;
  let nv: ptr<i32> = memAlloc(m.allocPtr, newCap * 4) as ptr<i32>;
  let ns: ptr<u8> = memAlloc(m.allocPtr, newCap) as ptr<u8>;
  if ((nk as usize) == 0 || (nv as usize) == 0 || (ns as usize) == 0) return false;

  for (i in 0..m.cap) {
    if ((m.statesPtr[i] as i32) == 1) {
      flatMapInsertDirect(nk, nv, ns, newCap, m.keysPtr[i], m.valsPtr[i]);
    }
  }
  memFree(m.allocPtr, m.keysPtr as usize);
  memFree(m.allocPtr, m.valsPtr as usize);
  memFree(m.allocPtr, m.statesPtr as usize);
  m.keysPtr = nk;
  m.valsPtr = nv;
  m.statesPtr = ns;
  m.cap = newCap;
  return true;
}

export function flatMapPut(m: FlatMapI32, key: i32, val: i32): bool {
  if ((m as usize) == 0) return false;
  if ((m.len + 1) * 10 > m.cap * 7) {
    if (!flatMapRehash(m, m.cap * 2)) return false;
  }
  let res: i32 = flatMapInsertDirect(m.keysPtr, m.valsPtr, m.statesPtr, m.cap, key, val);
  if (res < 0) return false;
  if (res > 0) m.len += 1;
  return true;
}

function flatMapFindSlot(m: FlatMapI32, key: i32): i32 {
  let mask: i32 = m.cap - 1;
  let slot: i32 = hashI32(key) & mask;
  for (p in 0..m.cap) {
    let st: i32 = m.statesPtr[slot] as i32;
    if (st == 0) return -1;
    if (st == 1 && m.keysPtr[slot] == key) return slot;
    slot = (slot + 1) & mask;
  }
  return -1;
}

export function flatMapGet(m: FlatMapI32, key: i32): i32 {
  if ((m as usize) == 0) return 0;
  let slot: i32 = flatMapFindSlot(m, key);
  if (slot < 0) return 0;
  return m.valsPtr[slot];
}

export function flatMapHas(m: FlatMapI32, key: i32): bool {
  if ((m as usize) == 0) return false;
  return flatMapFindSlot(m, key) >= 0;
}

export function flatMapLen(m: FlatMapI32): i32 {
  if ((m as usize) == 0) return 0;
  return m.len;
}

// ---------------------------------------------------------------------------
// BitSet (dense bit array)
// ---------------------------------------------------------------------------

export struct BitSet {
  wordsPtr: ptr<i32>;
  numBits: i32;
  numWords: i32;
  allocPtr: Allocator;
}

export function bitSetNew(a: Allocator, numBits: i32): BitSet {
  let nb: i32 = numBits if numBits > 0 else 64;
  let nw: i32 = (nb + 31) >> 5;
  let bs: BitSet = memAlloc(a, sizeof(BitSet)) as BitSet;
  if ((bs as usize) == 0) return 0 as BitSet;
  let words: ptr<i32> = memAlloc(a, nw * 4) as ptr<i32>;
  if ((words as usize) == 0) {
    memFree(a, bs as usize);
    return 0 as BitSet;
  }
  bs.wordsPtr = words;
  bs.numBits = nb;
  bs.numWords = nw;
  bs.allocPtr = a;
  return bs;
}

export function bitSetSet(bs: BitSet, bit: i32): void {
  if ((bs as usize) == 0 || bit < 0 || bit >= bs.numBits) return;
  let wi: i32 = bit >> 5;
  bs.wordsPtr[wi] = bs.wordsPtr[wi] | (1 << (bit & 31));
}

export function bitSetClear(bs: BitSet, bit: i32): void {
  if ((bs as usize) == 0 || bit < 0 || bit >= bs.numBits) return;
  let wi: i32 = bit >> 5;
  bs.wordsPtr[wi] = bs.wordsPtr[wi] & ~(1 << (bit & 31));
}

export function bitSetHas(bs: BitSet, bit: i32): bool {
  if ((bs as usize) == 0 || bit < 0 || bit >= bs.numBits) return false;
  return (bs.wordsPtr[bit >> 5] & (1 << (bit & 31))) != 0;
}

export function bitSetCount(bs: BitSet): i32 {
  if ((bs as usize) == 0) return 0;
  let total: i32 = 0;
  for (i in 0..bs.numWords) {
    let v: i32 = bs.wordsPtr[i];
    while (v != 0) {
      v = v & (v - 1);
      total += 1;
    }
  }
  return total;
}

// ---------------------------------------------------------------------------
// SparseSet (O(1) membership, insertion, and O(1) clear)
// ---------------------------------------------------------------------------

export struct SparseSet {
  densePtr: ptr<i32>;
  sparsePtr: ptr<i32>;
  len: i32;
  cap: i32;
  allocPtr: Allocator;
}

export function sparseSetNew(a: Allocator, cap: i32): SparseSet {
  let c: i32 = cap if cap > 0 else 64;
  let ss: SparseSet = memAlloc(a, sizeof(SparseSet)) as SparseSet;
  if ((ss as usize) == 0) return 0 as SparseSet;
  let dense: ptr<i32> = memAlloc(a, c * 4) as ptr<i32>;
  let sparse: ptr<i32> = memAlloc(a, c * 4) as ptr<i32>;
  if ((dense as usize) == 0 || (sparse as usize) == 0) return 0 as SparseSet;
  ss.densePtr = dense;
  ss.sparsePtr = sparse;
  ss.len = 0;
  ss.cap = c;
  ss.allocPtr = a;
  return ss;
}

export function sparseSetHas(ss: SparseSet, id: i32): bool {
  if ((ss as usize) == 0 || id < 0 || id >= ss.cap) return false;
  let idx: i32 = ss.sparsePtr[id];
  if (idx < 0 || idx >= ss.len) return false;
  return ss.densePtr[idx] == id;
}

export function sparseSetAdd(ss: SparseSet, id: i32): bool {
  if ((ss as usize) == 0 || id < 0 || id >= ss.cap) return false;
  if (sparseSetHas(ss, id)) return false;
  ss.densePtr[ss.len] = id;
  ss.sparsePtr[id] = ss.len;
  ss.len += 1;
  return true;
}

export function sparseSetClear(ss: SparseSet): void {
  if ((ss as usize) == 0) return;
  ss.len = 0;
}

export function sparseSetLen(ss: SparseSet): i32 {
  if ((ss as usize) == 0) return 0;
  return ss.len;
}

// ---------------------------------------------------------------------------
// RingBufU8 (fixed-capacity circular byte queue)
// ---------------------------------------------------------------------------

export struct RingBufU8 {
  data: ptr<u8>;
  cap: i32;
  head: i32;
  tail: i32;
  len: i32;
  allocPtr: Allocator;
}

export function ringNew(a: Allocator, cap: i32): RingBufU8 {
  let c: i32 = cap if cap > 0 else 64;
  let r: RingBufU8 = memAlloc(a, sizeof(RingBufU8)) as RingBufU8;
  if ((r as usize) == 0) return 0 as RingBufU8;
  let data: ptr<u8> = memAlloc(a, c) as ptr<u8>;
  if ((data as usize) == 0) {
    memFree(a, r as usize);
    return 0 as RingBufU8;
  }
  r.data = data;
  r.cap = c;
  r.head = 0;
  r.tail = 0;
  r.len = 0;
  r.allocPtr = a;
  return r;
}

export function ringPush(r: RingBufU8, byte: i32): bool {
  if ((r as usize) == 0 || r.len >= r.cap) return false;
  r.data[r.tail] = (byte & 255) as u8;
  r.tail += 1;
  if (r.tail >= r.cap) r.tail = 0;
  r.len += 1;
  return true;
}

export function ringPop(r: RingBufU8): i32 {
  if ((r as usize) == 0 || r.len <= 0) return -1;
  let val: i32 = r.data[r.head] as i32;
  r.head += 1;
  if (r.head >= r.cap) r.head = 0;
  r.len -= 1;
  return val;
}

export function ringLen(r: RingBufU8): i32 {
  if ((r as usize) == 0) return 0;
  return r.len;
}

export function ringCap(r: RingBufU8): i32 {
  if ((r as usize) == 0) return 0;
  return r.cap;
}

// ---------------------------------------------------------------------------
// Generic Zero-Cost Views & Growable Vectors: Span<T>, Vec<T>
// ---------------------------------------------------------------------------

export struct Span<T> {
  ptr: ptr<T>;
  count: i32;

  create(p: ptr<T>, len: i32): Span<T> {
    return Span<T> { ptr: p, count: len if len > 0 else 0 };
  }

  get(idx: i32): T {
    return this.ptr[idx];
  }

  set(idx: i32, val: T): void {
    this.ptr[idx] = val;
  }

  len(): i32 {
    return this.count;
  }

  isEmpty(): bool {
    return this.count <= 0;
  }

  sub(start: i32, end: i32): Span<T> {
    let s: i32 = 0 if start < 0 else start;
    if (s > this.count) s = this.count;
    let e: i32 = this.count if end > this.count else end;
    if (e < s) e = s;
    let zp: ptr<T> = 0 as ptr<T>;
    let p1: ptr<T> = &zp[1];
    let elemBytes: i32 = (p1 as usize) as i32;
    let subP: ptr<T> = ((this.ptr as usize) + ((s * elemBytes) as usize)) as ptr<T>;
    return Span<T> { ptr: subP, count: e - s };
  }
}

export struct Vec<T> {
  data: ptr<T>;
  count: i32;
  cap: i32;
  allocPtr: usize;

  create(initCap: i32): ptr<Vec<T>> {
    let c: i32 = initCap if initCap > 0 else 8;
    let zp: ptr<T> = 0 as ptr<T>;
    let p1: ptr<T> = &zp[1];
    let elemBytes: i32 = (p1 as usize) as i32;
    let vp: usize = memAlloc(0usize, sizeof(VecI32) as i32);
    if (vp == (0usize)) return 0 as ptr<Vec<T>>;
    let dp: usize = memAlloc(0usize, c * elemBytes);
    if (dp == (0usize)) return 0 as ptr<Vec<T>>;
    let v: ptr<Vec<T>> = vp as ptr<Vec<T>>;
    v.data = dp as ptr<T>;
    v.count = 0;
    v.cap = c;
    v.allocPtr = 0usize;
    return v;
  }

  createWithAlloc(allocPtr: usize, initCap: i32): ptr<Vec<T>> {
    let c: i32 = initCap if initCap > 0 else 8;
    let zp: ptr<T> = 0 as ptr<T>;
    let p1: ptr<T> = &zp[1];
    let elemBytes: i32 = (p1 as usize) as i32;
    let vp: usize = memAlloc(allocPtr, sizeof(VecI32) as i32);
    if (vp == (0usize)) return 0 as ptr<Vec<T>>;
    let dp: usize = memAlloc(allocPtr, c * elemBytes);
    if (dp == (0usize)) {
      memFree(allocPtr, vp);
      return 0 as ptr<Vec<T>>;
    }
    let v: ptr<Vec<T>> = vp as ptr<Vec<T>>;
    v.data = dp as ptr<T>;
    v.count = 0;
    v.cap = c;
    v.allocPtr = allocPtr;
    return v;
  }

  push(me: ptr<Vec<T>>, val: T): bool {
    if ((me as usize) == (0usize)) return false;
    if (me.count >= me.cap) {
      let newCap: i32 = me.cap * 2 if me.cap > 0 else 8;
      let zp: ptr<T> = 0 as ptr<T>;
      let p1: ptr<T> = &zp[1];
      let elemBytes: i32 = (p1 as usize) as i32;
      let newData: usize = memAlloc(me.allocPtr, newCap * elemBytes);
      if (newData == (0usize)) return false;
      if ((me.data as usize) != (0usize) && me.count > 0) {
        copyMem(newData, me.data as usize, me.count * elemBytes);
        memFree(me.allocPtr, me.data as usize);
      }
      me.data = newData as ptr<T>;
      me.cap = newCap;
    }
    me.data[me.count] = val;
    me.count += 1;
    return true;
  }

  get(me: ptr<Vec<T>>, idx: i32): T {
    return me.data[idx];
  }

  set(me: ptr<Vec<T>>, idx: i32, val: T): void {
    if ((me as usize) == (0usize)) return;
    if (idx < 0 || idx >= me.count) return;
    me.data[idx] = val;
  }

  len(me: ptr<Vec<T>>): i32 {
    return me.count if (me as usize) != (0usize) else 0;
  }

  asSpan(me: ptr<Vec<T>>): Span<T> {
    if ((me as usize) == (0usize)) {
      return Span<T> { ptr: 0 as ptr<T>, count: 0 };
    }
    return Span<T> { ptr: me.data, count: me.count };
  }

  clear(me: ptr<Vec<T>>): void {
    if ((me as usize) == (0usize)) return;
    me.count = 0;
  }
}

export function spanCreate<T>(p: ptr<T>, len: i32): Span<T> {
  return Span<T> { ptr: p, count: len if len > 0 else 0 };
}

export function vecCreate<T>(initCap: i32): ptr<Vec<T>> {
  let c: i32 = initCap if initCap > 0 else 8;
  let zp: ptr<T> = 0 as ptr<T>;
  let p1: ptr<T> = &zp[1];
  let elemBytes: i32 = (p1 as usize) as i32;
  let vp: usize = memAlloc(0usize, sizeof(VecI32) as i32);
  if (vp == (0usize)) return 0 as ptr<Vec<T>>;
  let dp: usize = memAlloc(0usize, c * elemBytes);
  if (dp == (0usize)) return 0 as ptr<Vec<T>>;
  let v: ptr<Vec<T>> = vp as ptr<Vec<T>>;
  v.data = dp as ptr<T>;
  v.count = 0;
  v.cap = c;
  v.allocPtr = 0usize;
  return v;
}
