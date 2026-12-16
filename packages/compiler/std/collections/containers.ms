// SPDX-License-Identifier: AGPL-3.0-or-later
// Portable Zero-Cost Containers: Slice, Vec{I32,F64,U8}, SmallVecI32, FlatMapI32, BitSet, SparseSet, RingBufU8.
import { stdAlloc } from "../alloc/arena";
import { allocBytes, allocFree } from "../alloc/allocator";

function memAlloc(allocPtr: usize, bytes: i32): usize {
  if (allocPtr != 0) return allocBytes(allocPtr, bytes);
  return stdAlloc(bytes);
}

function memFree(allocPtr: usize, ptr: usize): void {
  if (allocPtr != 0 && ptr != 0) {
    allocFree(allocPtr, ptr);
  }
}

function copyMem(dst: usize, src: usize, bytes: i32): void {
  for (let i: i32 = 0; i < bytes; i++) {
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
  store<i32>(sp + 4, len > 0 ? len : 0);
  return sp;
}

export function slicePtr(sPtr: usize): usize {
  return sPtr != 0 ? load<usize>(sPtr) : 0;
}

export function sliceLen(sPtr: usize): i32 {
  return sPtr != 0 ? load<i32>(sPtr + 4) : 0;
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
  let s: i32 = start < 0 ? 0 : start;
  if (s > len) s = len;
  let e: i32 = end > len ? len : end;
  if (e < s) e = s;
  let stride: i32 = elemSize > 0 ? elemSize : 1;
  let subPtr: usize = p != 0 ? p + ((s * stride) as usize) : 0;
  return sliceNew(subPtr, e - s);
}

export function sliceSub(sPtr: usize, start: i32, end: i32): usize {
  return sliceSubStride(sPtr, start, end, 1);
}

// ---------------------------------------------------------------------------
// Growable Typed Vectors: VecI32, VecF64, VecU8
// ---------------------------------------------------------------------------

export struct VecI32 {
  data: usize;
  len: i32;
  cap: i32;
  allocPtr: usize;
}

export struct VecF64 {
  data: usize;
  len: i32;
  cap: i32;
  allocPtr: usize;
}

export struct VecF32 {
  data: usize;
  len: i32;
  cap: i32;
  allocPtr: usize;
}

export struct VecU8 {
  data: usize;
  len: i32;
  cap: i32;
  allocPtr: usize;
}

function vecAllocCommon(allocPtr: usize, initCap: i32, elemSize: i32): usize {
  let c: i32 = initCap > 0 ? initCap : 8;
  let vp: usize = memAlloc(allocPtr, sizeof(VecI32));
  if (vp == 0) return 0;
  let data: usize = memAlloc(allocPtr, c * elemSize);
  if (data == 0) {
    memFree(allocPtr, vp);
    return 0;
  }
  let v: VecI32 = changetype<VecI32>(vp);
  v.data = data;
  v.len = 0;
  v.cap = c;
  v.allocPtr = allocPtr;
  return vp;
}

function vecEnsureCap(vPtr: usize, elemSize: i32): bool {
  if (vPtr == 0) return false;
  let v: VecI32 = changetype<VecI32>(vPtr);
  if (v.len < v.cap) return true;
  let newCap: i32 = v.cap > 0 ? v.cap * 2 : 8;
  let newData: usize = memAlloc(v.allocPtr, newCap * elemSize);
  if (newData == 0) return false;
  if (v.data != 0 && v.len > 0) {
    copyMem(newData, v.data, v.len * elemSize);
    memFree(v.allocPtr, v.data);
  }
  v.data = newData;
  v.cap = newCap;
  return true;
}

export function vecI32New(allocPtr: usize, initCap: i32): usize {
  return vecAllocCommon(allocPtr, initCap, 4);
}

export function vecI32Push(vPtr: usize, val: i32): bool {
  if (!vecEnsureCap(vPtr, 4)) return false;
  let v: VecI32 = changetype<VecI32>(vPtr);
  store<i32>(v.data + ((v.len * 4) as usize), val);
  v.len += 1;
  return true;
}

export function vecI32Get(vPtr: usize, idx: i32): i32 {
  if (vPtr == 0) return 0;
  let v: VecI32 = changetype<VecI32>(vPtr);
  if (idx < 0 || idx >= v.len) return 0;
  return load<i32>(v.data + ((idx * 4) as usize));
}

export function vecI32Set(vPtr: usize, idx: i32, val: i32): void {
  if (vPtr == 0) return;
  let v: VecI32 = changetype<VecI32>(vPtr);
  if (idx < 0 || idx >= v.len) return;
  store<i32>(v.data + ((idx * 4) as usize), val);
}

export function vecI32Len(vPtr: usize): i32 {
  return vPtr != 0 ? changetype<VecI32>(vPtr).len : 0;
}

export function vecI32Pop(vPtr: usize): i32 {
  if (vPtr == 0) return 0;
  let v: VecI32 = changetype<VecI32>(vPtr);
  if (v.len <= 0) return 0;
  v.len -= 1;
  return load<i32>(v.data + ((v.len * 4) as usize));
}

export function vecI32Clear(vPtr: usize): void {
  if (vPtr == 0) return;
  changetype<VecI32>(vPtr).len = 0;
}

// Generic Vec* aliases (defaulting to VecI32; vecLen/vecClear work for all Vec* types)
export function vecNew(allocPtr: usize, initCap: i32): usize {
  return vecI32New(allocPtr, initCap);
}

export function vecPush(vPtr: usize, val: i32): bool {
  return vecI32Push(vPtr, val);
}

export function vecGet(vPtr: usize, idx: i32): i32 {
  return vecI32Get(vPtr, idx);
}

export function vecSet(vPtr: usize, idx: i32, val: i32): void {
  vecI32Set(vPtr, idx, val);
}

export function vecLen(vPtr: usize): i32 {
  return vecI32Len(vPtr);
}

export function vecPop(vPtr: usize): i32 {
  return vecI32Pop(vPtr);
}

export function vecClear(vPtr: usize): void {
  vecI32Clear(vPtr);
}

export function vecF64New(allocPtr: usize, initCap: i32): usize {
  return vecAllocCommon(allocPtr, initCap, 8);
}

export function vecF64Push(vPtr: usize, val: f64): bool {
  if (!vecEnsureCap(vPtr, 8)) return false;
  let v: VecF64 = changetype<VecF64>(vPtr);
  store<f64>(v.data + ((v.len * 8) as usize), val);
  v.len += 1;
  return true;
}

export function vecF64Get(vPtr: usize, idx: i32): f64 {
  if (vPtr == 0) return 0.0;
  let v: VecF64 = changetype<VecF64>(vPtr);
  if (idx < 0 || idx >= v.len) return 0.0;
  return load<f64>(v.data + ((idx * 8) as usize));
}

export function vecF64Set(vPtr: usize, idx: i32, val: f64): void {
  if (vPtr == 0) return;
  let v: VecF64 = changetype<VecF64>(vPtr);
  if (idx < 0 || idx >= v.len) return;
  store<f64>(v.data + ((idx * 8) as usize), val);
}

export function vecF64Len(vPtr: usize): i32 {
  return vPtr != 0 ? changetype<VecF64>(vPtr).len : 0;
}

export function vecF64Pop(vPtr: usize): f64 {
  if (vPtr == 0) return 0.0;
  let v: VecF64 = changetype<VecF64>(vPtr);
  if (v.len <= 0) return 0.0;
  v.len -= 1;
  return load<f64>(v.data + ((v.len * 8) as usize));
}

export function vecF64Clear(vPtr: usize): void {
  if (vPtr == 0) return;
  changetype<VecF64>(vPtr).len = 0;
}

export function vecF32New(allocPtr: usize, initCap: i32): usize {
  return vecAllocCommon(allocPtr, initCap, 4);
}

export function vecF32Push(vPtr: usize, val: f32): bool {
  if (!vecEnsureCap(vPtr, 4)) return false;
  let v: VecF32 = changetype<VecF32>(vPtr);
  store<f32>(v.data + ((v.len * 4) as usize), val);
  v.len += 1;
  return true;
}

export function vecF32Get(vPtr: usize, idx: i32): f32 {
  if (vPtr == 0) return 0.0 as f32;
  let v: VecF32 = changetype<VecF32>(vPtr);
  if (idx < 0 || idx >= v.len) return 0.0 as f32;
  return load<f32>(v.data + ((idx * 4) as usize));
}

export function vecF32Set(vPtr: usize, idx: i32, val: f32): void {
  if (vPtr == 0) return;
  let v: VecF32 = changetype<VecF32>(vPtr);
  if (idx < 0 || idx >= v.len) return;
  store<f32>(v.data + ((idx * 4) as usize), val);
}

export function vecF32Len(vPtr: usize): i32 {
  return vPtr != 0 ? changetype<VecF32>(vPtr).len : 0;
}

export function vecF32Pop(vPtr: usize): f32 {
  if (vPtr == 0) return 0.0 as f32;
  let v: VecF32 = changetype<VecF32>(vPtr);
  if (v.len <= 0) return 0.0 as f32;
  v.len -= 1;
  return load<f32>(v.data + ((v.len * 4) as usize));
}

export function vecF32Clear(vPtr: usize): void {
  if (vPtr == 0) return;
  changetype<VecF32>(vPtr).len = 0;
}

export function vecU8New(allocPtr: usize, initCap: i32): usize {
  return vecAllocCommon(allocPtr, initCap, 1);
}

export function vecU8Push(vPtr: usize, val: i32): bool {
  if (!vecEnsureCap(vPtr, 1)) return false;
  let v: VecU8 = changetype<VecU8>(vPtr);
  store<u8>(v.data + (v.len as usize), (val & 255) as u8);
  v.len += 1;
  return true;
}

export function vecU8Get(vPtr: usize, idx: i32): i32 {
  if (vPtr == 0) return 0;
  let v: VecU8 = changetype<VecU8>(vPtr);
  if (idx < 0 || idx >= v.len) return 0;
  return load<u8>(v.data + (idx as usize)) as i32;
}

export function vecU8Set(vPtr: usize, idx: i32, val: i32): void {
  if (vPtr == 0) return;
  let v: VecU8 = changetype<VecU8>(vPtr);
  if (idx < 0 || idx >= v.len) return;
  store<u8>(v.data + (idx as usize), (val & 255) as u8);
}

export function vecU8Len(vPtr: usize): i32 {
  return vPtr != 0 ? changetype<VecU8>(vPtr).len : 0;
}

export function vecU8Pop(vPtr: usize): i32 {
  if (vPtr == 0) return 0;
  let v: VecU8 = changetype<VecU8>(vPtr);
  if (v.len <= 0) return 0;
  v.len -= 1;
  return load<u8>(v.data + (v.len as usize)) as i32;
}

export function vecU8Clear(vPtr: usize): void {
  if (vPtr == 0) return;
  changetype<VecU8>(vPtr).len = 0;
}

// ---------------------------------------------------------------------------
// SmallVecI32 (inline 8 x i32 storage + spill pointer to allocPtr)
// ---------------------------------------------------------------------------

export struct SmallVecI32 {
  len: i32;
  cap: i32;
  allocPtr: usize;
  spillPtr: usize;
  e0: i32;
  e1: i32;
  e2: i32;
  e3: i32;
  e4: i32;
  e5: i32;
  e6: i32;
  e7: i32;
}

export function smallVecInit(svPtr: usize, allocPtr: usize): void {
  if (svPtr == 0) return;
  let sv: SmallVecI32 = changetype<SmallVecI32>(svPtr);
  sv.len = 0;
  sv.cap = 8;
  sv.allocPtr = allocPtr;
  sv.spillPtr = 0;
  sv.e0 = 0; sv.e1 = 0; sv.e2 = 0; sv.e3 = 0;
  sv.e4 = 0; sv.e5 = 0; sv.e6 = 0; sv.e7 = 0;
}

export function smallVecNew(allocPtr: usize): usize {
  let svPtr: usize = memAlloc(allocPtr, sizeof(SmallVecI32));
  if (svPtr == 0) return 0;
  smallVecInit(svPtr, allocPtr);
  return svPtr;
}

export function smallVecPush(svPtr: usize, val: i32): bool {
  if (svPtr == 0) return false;
  let sv: SmallVecI32 = changetype<SmallVecI32>(svPtr);
  let inlinePtr: usize = svPtr + 16;
  if (sv.spillPtr == 0) {
    if (sv.len < 8) {
      store<i32>(inlinePtr + ((sv.len * 4) as usize), val);
      sv.len += 1;
      return true;
    }
    let newCap: i32 = 16;
    let buf: usize = memAlloc(sv.allocPtr, newCap * 4);
    if (buf == 0) return false;
    copyMem(buf, inlinePtr, 32);
    sv.spillPtr = buf;
    sv.cap = newCap;
    store<i32>(buf + ((sv.len * 4) as usize), val);
    sv.len += 1;
    return true;
  }
  if (sv.len >= sv.cap) {
    let newCap: i32 = sv.cap * 2;
    let newBuf: usize = memAlloc(sv.allocPtr, newCap * 4);
    if (newBuf == 0) return false;
    copyMem(newBuf, sv.spillPtr, sv.len * 4);
    memFree(sv.allocPtr, sv.spillPtr);
    sv.spillPtr = newBuf;
    sv.cap = newCap;
  }
  store<i32>(sv.spillPtr + ((sv.len * 4) as usize), val);
  sv.len += 1;
  return true;
}

export function smallVecGet(svPtr: usize, idx: i32): i32 {
  if (svPtr == 0) return 0;
  let sv: SmallVecI32 = changetype<SmallVecI32>(svPtr);
  if (idx < 0 || idx >= sv.len) return 0;
  let base: usize = sv.spillPtr != 0 ? sv.spillPtr : (svPtr + 16);
  return load<i32>(base + ((idx * 4) as usize));
}

export function smallVecSet(svPtr: usize, idx: i32, val: i32): void {
  if (svPtr == 0) return;
  let sv: SmallVecI32 = changetype<SmallVecI32>(svPtr);
  if (idx < 0 || idx >= sv.len) return;
  let base: usize = sv.spillPtr != 0 ? sv.spillPtr : (svPtr + 16);
  store<i32>(base + ((idx * 4) as usize), val);
}

export function smallVecLen(svPtr: usize): i32 {
  return svPtr != 0 ? changetype<SmallVecI32>(svPtr).len : 0;
}

export function smallVecPop(svPtr: usize): i32 {
  if (svPtr == 0) return 0;
  let sv: SmallVecI32 = changetype<SmallVecI32>(svPtr);
  if (sv.len <= 0) return 0;
  sv.len -= 1;
  let base: usize = sv.spillPtr != 0 ? sv.spillPtr : (svPtr + 16);
  return load<i32>(base + ((sv.len * 4) as usize));
}

export function smallVecClear(svPtr: usize): void {
  if (svPtr == 0) return;
  changetype<SmallVecI32>(svPtr).len = 0;
}

export function smallVecIsSpilled(svPtr: usize): bool {
  return svPtr != 0 && changetype<SmallVecI32>(svPtr).spillPtr != 0;
}

// ---------------------------------------------------------------------------
// FlatMapI32 (open-addressed linear-probing hash table in linear memory)
// ---------------------------------------------------------------------------

export struct FlatMapI32 {
  keysPtr: usize;
  valsPtr: usize;
  statesPtr: usize;
  len: i32;
  cap: i32;
  allocPtr: usize;
}

function hashI32(k: i32): i32 {
  let h: i32 = k * -1640531527;
  h = h ^ ((h >> 16) & 65535);
  return h;
}

function nextPow2(n: i32): i32 {
  let c: i32 = 16;
  while (c < n) c *= 2;
  return c;
}

export function flatMapNew(allocPtr: usize, initCap: i32): usize {
  let c: i32 = nextPow2(initCap);
  let mp: usize = memAlloc(allocPtr, sizeof(FlatMapI32));
  if (mp == 0) return 0;
  let keys: usize = memAlloc(allocPtr, c * 4);
  let vals: usize = memAlloc(allocPtr, c * 4);
  let states: usize = memAlloc(allocPtr, c);
  if (keys == 0 || vals == 0 || states == 0) return 0;
  let m: FlatMapI32 = changetype<FlatMapI32>(mp);
  m.keysPtr = keys;
  m.valsPtr = vals;
  m.statesPtr = states;
  m.len = 0;
  m.cap = c;
  m.allocPtr = allocPtr;
  return mp;
}

function flatMapInsertDirect(keys: ptr<i32>, vals: ptr<i32>, states: ptr<u8>, cap: i32, key: i32, val: i32): i32 {
  let mask: i32 = cap - 1;
  let slot: i32 = hashI32(key) & mask;
  for (let p: i32 = 0; p < cap; p++) {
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
  let newKeys: usize = memAlloc(m.allocPtr, newCap * 4);
  let newVals: usize = memAlloc(m.allocPtr, newCap * 4);
  let newStates: usize = memAlloc(m.allocPtr, newCap);
  if (newKeys == 0 || newVals == 0 || newStates == 0) return false;

  let oldKeys: ptr<i32> = m.keysPtr as ptr<i32>;
  let oldVals: ptr<i32> = m.valsPtr as ptr<i32>;
  let oldStates: ptr<u8> = m.statesPtr as ptr<u8>;
  let nk: ptr<i32> = newKeys as ptr<i32>;
  let nv: ptr<i32> = newVals as ptr<i32>;
  let ns: ptr<u8> = newStates as ptr<u8>;

  for (let i: i32 = 0; i < m.cap; i++) {
    if ((oldStates[i] as i32) == 1) {
      flatMapInsertDirect(nk, nv, ns, newCap, oldKeys[i], oldVals[i]);
    }
  }
  memFree(m.allocPtr, m.keysPtr);
  memFree(m.allocPtr, m.valsPtr);
  memFree(m.allocPtr, m.statesPtr);
  m.keysPtr = newKeys;
  m.valsPtr = newVals;
  m.statesPtr = newStates;
  m.cap = newCap;
  return true;
}

export function flatMapPut(mPtr: usize, key: i32, val: i32): bool {
  if (mPtr == 0) return false;
  let m: FlatMapI32 = changetype<FlatMapI32>(mPtr);
  if ((m.len + 1) * 10 > m.cap * 7) {
    if (!flatMapRehash(m, m.cap * 2)) return false;
  }
  let res: i32 = flatMapInsertDirect(
    m.keysPtr as ptr<i32>,
    m.valsPtr as ptr<i32>,
    m.statesPtr as ptr<u8>,
    m.cap,
    key,
    val
  );
  if (res < 0) return false;
  if (res > 0) m.len += 1;
  return true;
}

function flatMapFindSlot(m: FlatMapI32, key: i32): i32 {
  let mask: i32 = m.cap - 1;
  let keys: ptr<i32> = m.keysPtr as ptr<i32>;
  let states: ptr<u8> = m.statesPtr as ptr<u8>;
  let slot: i32 = hashI32(key) & mask;
  for (let p: i32 = 0; p < m.cap; p++) {
    let st: i32 = states[slot] as i32;
    if (st == 0) return -1;
    if (st == 1 && keys[slot] == key) return slot;
    slot = (slot + 1) & mask;
  }
  return -1;
}

export function flatMapGet(mPtr: usize, key: i32): i32 {
  if (mPtr == 0) return 0;
  let m: FlatMapI32 = changetype<FlatMapI32>(mPtr);
  let slot: i32 = flatMapFindSlot(m, key);
  if (slot < 0) return 0;
  return (m.valsPtr as ptr<i32>)[slot];
}

export function flatMapHas(mPtr: usize, key: i32): bool {
  if (mPtr == 0) return false;
  return flatMapFindSlot(changetype<FlatMapI32>(mPtr), key) >= 0;
}

export function flatMapLen(mPtr: usize): i32 {
  return mPtr != 0 ? changetype<FlatMapI32>(mPtr).len : 0;
}

// ---------------------------------------------------------------------------
// BitSet (dense bit array)
// ---------------------------------------------------------------------------

export struct BitSet {
  wordsPtr: usize;
  numBits: i32;
  numWords: i32;
  allocPtr: usize;
}

export function bitSetNew(allocPtr: usize, numBits: i32): usize {
  let nb: i32 = numBits > 0 ? numBits : 64;
  let nw: i32 = (nb + 31) >> 5;
  let bp: usize = memAlloc(allocPtr, sizeof(BitSet));
  if (bp == 0) return 0;
  let words: usize = memAlloc(allocPtr, nw * 4);
  if (words == 0) {
    memFree(allocPtr, bp);
    return 0;
  }
  let bs: BitSet = changetype<BitSet>(bp);
  bs.wordsPtr = words;
  bs.numBits = nb;
  bs.numWords = nw;
  bs.allocPtr = allocPtr;
  return bp;
}

export function bitSetSet(bsPtr: usize, bit: i32): void {
  if (bsPtr == 0) return;
  let bs: BitSet = changetype<BitSet>(bsPtr);
  if (bit < 0 || bit >= bs.numBits) return;
  let w: ptr<i32> = bs.wordsPtr as ptr<i32>;
  let wi: i32 = bit >> 5;
  w[wi] = w[wi] | (1 << (bit & 31));
}

export function bitSetClear(bsPtr: usize, bit: i32): void {
  if (bsPtr == 0) return;
  let bs: BitSet = changetype<BitSet>(bsPtr);
  if (bit < 0 || bit >= bs.numBits) return;
  let w: ptr<i32> = bs.wordsPtr as ptr<i32>;
  let wi: i32 = bit >> 5;
  w[wi] = w[wi] & ~(1 << (bit & 31));
}

export function bitSetHas(bsPtr: usize, bit: i32): bool {
  if (bsPtr == 0) return false;
  let bs: BitSet = changetype<BitSet>(bsPtr);
  if (bit < 0 || bit >= bs.numBits) return false;
  let w: ptr<i32> = bs.wordsPtr as ptr<i32>;
  return (w[bit >> 5] & (1 << (bit & 31))) != 0;
}

export function bitSetCount(bsPtr: usize): i32 {
  if (bsPtr == 0) return 0;
  let bs: BitSet = changetype<BitSet>(bsPtr);
  let w: ptr<i32> = bs.wordsPtr as ptr<i32>;
  let total: i32 = 0;
  for (let i: i32 = 0; i < bs.numWords; i++) {
    let v: i32 = w[i];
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
  densePtr: usize;
  sparsePtr: usize;
  len: i32;
  cap: i32;
  allocPtr: usize;
}

export function sparseSetNew(allocPtr: usize, cap: i32): usize {
  let c: i32 = cap > 0 ? cap : 64;
  let sp: usize = memAlloc(allocPtr, sizeof(SparseSet));
  if (sp == 0) return 0;
  let dense: usize = memAlloc(allocPtr, c * 4);
  let sparse: usize = memAlloc(allocPtr, c * 4);
  if (dense == 0 || sparse == 0) return 0;
  let ss: SparseSet = changetype<SparseSet>(sp);
  ss.densePtr = dense;
  ss.sparsePtr = sparse;
  ss.len = 0;
  ss.cap = c;
  ss.allocPtr = allocPtr;
  return sp;
}

export function sparseSetHas(ssPtr: usize, id: i32): bool {
  if (ssPtr == 0) return false;
  let ss: SparseSet = changetype<SparseSet>(ssPtr);
  if (id < 0 || id >= ss.cap) return false;
  let idx: i32 = (ss.sparsePtr as ptr<i32>)[id];
  if (idx < 0 || idx >= ss.len) return false;
  return (ss.densePtr as ptr<i32>)[idx] == id;
}

export function sparseSetAdd(ssPtr: usize, id: i32): bool {
  if (ssPtr == 0) return false;
  let ss: SparseSet = changetype<SparseSet>(ssPtr);
  if (id < 0 || id >= ss.cap) return false;
  if (sparseSetHas(ssPtr, id)) return false;
  (ss.densePtr as ptr<i32>)[ss.len] = id;
  (ss.sparsePtr as ptr<i32>)[id] = ss.len;
  ss.len += 1;
  return true;
}

export function sparseSetClear(ssPtr: usize): void {
  if (ssPtr == 0) return;
  changetype<SparseSet>(ssPtr).len = 0;
}

export function sparseSetLen(ssPtr: usize): i32 {
  return ssPtr != 0 ? changetype<SparseSet>(ssPtr).len : 0;
}

// ---------------------------------------------------------------------------
// RingBufU8 (fixed-capacity circular byte queue)
// ---------------------------------------------------------------------------

export struct RingBufU8 {
  data: usize;
  cap: i32;
  head: i32;
  tail: i32;
  len: i32;
  allocPtr: usize;
}

export function ringNew(allocPtr: usize, cap: i32): usize {
  let c: i32 = cap > 0 ? cap : 64;
  let rp: usize = memAlloc(allocPtr, sizeof(RingBufU8));
  if (rp == 0) return 0;
  let data: usize = memAlloc(allocPtr, c);
  if (data == 0) {
    memFree(allocPtr, rp);
    return 0;
  }
  let r: RingBufU8 = changetype<RingBufU8>(rp);
  r.data = data;
  r.cap = c;
  r.head = 0;
  r.tail = 0;
  r.len = 0;
  r.allocPtr = allocPtr;
  return rp;
}

export function ringPush(rPtr: usize, byte: i32): bool {
  if (rPtr == 0) return false;
  let r: RingBufU8 = changetype<RingBufU8>(rPtr);
  if (r.len >= r.cap) return false;
  store<u8>(r.data + (r.tail as usize), (byte & 255) as u8);
  r.tail += 1;
  if (r.tail >= r.cap) r.tail = 0;
  r.len += 1;
  return true;
}

export function ringPop(rPtr: usize): i32 {
  if (rPtr == 0) return -1;
  let r: RingBufU8 = changetype<RingBufU8>(rPtr);
  if (r.len <= 0) return -1;
  let val: i32 = load<u8>(r.data + (r.head as usize)) as i32;
  r.head += 1;
  if (r.head >= r.cap) r.head = 0;
  r.len -= 1;
  return val;
}

export function ringLen(rPtr: usize): i32 {
  return rPtr != 0 ? changetype<RingBufU8>(rPtr).len : 0;
}

export function ringCap(rPtr: usize): i32 {
  return rPtr != 0 ? changetype<RingBufU8>(rPtr).cap : 0;
}

// ---------------------------------------------------------------------------
// Generic Zero-Cost Views & Growable Vectors: Span<T>, Vec<T>
// ---------------------------------------------------------------------------

export struct Span<T> {
  ptr: ptr<T>;
  count: i32;

  fn create(p: ptr<T>, len: i32): Span<T> {
    return Span<T> { ptr: p, count: len > 0 ? len : 0 };
  }

  fn get(self: Span<T>, idx: i32): T {
    return self.ptr[idx];
  }

  fn set(self: Span<T>, idx: i32, val: T): void {
    self.ptr[idx] = val;
  }

  fn len(self: Span<T>): i32 {
    return self.count;
  }

  fn isEmpty(self: Span<T>): bool {
    return self.count <= 0;
  }

  fn sub(self: Span<T>, start: i32, end: i32): Span<T> {
    let s: i32 = start < 0 ? 0 : start;
    if (s > self.count) s = self.count;
    let e: i32 = end > self.count ? self.count : end;
    if (e < s) e = s;
    let zp: ptr<T> = 0 as ptr<T>;
    let p1: ptr<T> = &zp[1];
    let elemBytes: i32 = (p1 as usize) as i32;
    let subP: ptr<T> = ((self.ptr as usize) + ((s * elemBytes) as usize)) as ptr<T>;
    return Span<T> { ptr: subP, count: e - s };
  }
}

export struct Vec<T> {
  data: ptr<T>;
  count: i32;
  cap: i32;
  allocPtr: usize;

  fn create(initCap: i32): ptr<Vec<T>> {
    let c: i32 = initCap > 0 ? initCap : 8;
    let zp: ptr<T> = 0 as ptr<T>;
    let p1: ptr<T> = &zp[1];
    let elemBytes: i32 = (p1 as usize) as i32;
    let vp: usize = memAlloc(0 as usize, sizeof(VecI32) as i32);
    if (vp == (0 as usize)) return 0 as ptr<Vec<T>>;
    let dp: usize = memAlloc(0 as usize, c * elemBytes);
    if (dp == (0 as usize)) return 0 as ptr<Vec<T>>;
    let v: ptr<Vec<T>> = vp as ptr<Vec<T>>;
    v.data = dp as ptr<T>;
    v.count = 0;
    v.cap = c;
    v.allocPtr = 0 as usize;
    return v;
  }

  fn createWithAlloc(allocPtr: usize, initCap: i32): ptr<Vec<T>> {
    let c: i32 = initCap > 0 ? initCap : 8;
    let zp: ptr<T> = 0 as ptr<T>;
    let p1: ptr<T> = &zp[1];
    let elemBytes: i32 = (p1 as usize) as i32;
    let vp: usize = memAlloc(allocPtr, sizeof(VecI32) as i32);
    if (vp == (0 as usize)) return 0 as ptr<Vec<T>>;
    let dp: usize = memAlloc(allocPtr, c * elemBytes);
    if (dp == (0 as usize)) {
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

  fn push(me: ptr<Vec<T>>, val: T): bool {
    if ((me as usize) == (0 as usize)) return false;
    if (me.count >= me.cap) {
      let newCap: i32 = me.cap > 0 ? me.cap * 2 : 8;
      let zp: ptr<T> = 0 as ptr<T>;
      let p1: ptr<T> = &zp[1];
      let elemBytes: i32 = (p1 as usize) as i32;
      let newData: usize = memAlloc(me.allocPtr, newCap * elemBytes);
      if (newData == (0 as usize)) return false;
      if ((me.data as usize) != (0 as usize) && me.count > 0) {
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

  fn get(me: ptr<Vec<T>>, idx: i32): T {
    return me.data[idx];
  }

  fn set(me: ptr<Vec<T>>, idx: i32, val: T): void {
    if ((me as usize) == (0 as usize)) return;
    if (idx < 0 || idx >= me.count) return;
    me.data[idx] = val;
  }

  fn len(me: ptr<Vec<T>>): i32 {
    return (me as usize) != (0 as usize) ? me.count : 0;
  }

  fn asSpan(me: ptr<Vec<T>>): Span<T> {
    if ((me as usize) == (0 as usize)) {
      return Span<T> { ptr: 0 as ptr<T>, count: 0 };
    }
    return Span<T> { ptr: me.data, count: me.count };
  }

  fn clear(me: ptr<Vec<T>>): void {
    if ((me as usize) == (0 as usize)) return;
    me.count = 0;
  }
}

export fn spanCreate<T>(p: ptr<T>, len: i32): Span<T> {
  return Span<T> { ptr: p, count: len > 0 ? len : 0 };
}

export fn vecCreate<T>(initCap: i32): ptr<Vec<T>> {
  let c: i32 = initCap > 0 ? initCap : 8;
  let zp: ptr<T> = 0 as ptr<T>;
  let p1: ptr<T> = &zp[1];
  let elemBytes: i32 = (p1 as usize) as i32;
  let vp: usize = memAlloc(0 as usize, sizeof(VecI32) as i32);
  if (vp == (0 as usize)) return 0 as ptr<Vec<T>>;
  let dp: usize = memAlloc(0 as usize, c * elemBytes);
  if (dp == (0 as usize)) return 0 as ptr<Vec<T>>;
  let v: ptr<Vec<T>> = vp as ptr<Vec<T>>;
  v.data = dp as ptr<T>;
  v.count = 0;
  v.cap = c;
  v.allocPtr = 0 as usize;
  return v;
}
