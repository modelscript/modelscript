// SPDX-License-Identifier: AGPL-3.0-or-later
import {
  stdAlloc,
  stdArenaAllocCount,
  stdArenaCurrentBytes,
  stdArenaMark,
  stdArenaPeakBytes,
  stdArenaReset,
  stdSliceEq,
} from "../std/alloc/arena";
import {
  hashMapU64Delete,
  hashMapU64Get,
  hashMapU64Has,
  hashMapU64Len,
  hashMapU64New,
  hashMapU64Set,
  setU64Add,
  setU64Delete,
  setU64Has,
  setU64Len,
  setU64New,
} from "../std/collections/hashmap-u64";
import {
  chunkedVecU32Clear,
  chunkedVecU32Get,
  chunkedVecU32Len,
  chunkedVecU32New,
  chunkedVecU32Push,
  chunkedVecU32Set,
} from "../std/collections/chunked-vec";
import {
  stringInternerCount,
  stringInternerEqSlice,
  stringInternerIntern,
  stringInternerLen,
  stringInternerLookup,
  stringInternerNew,
  stringInternerPtr,
} from "../std/text/interner";
import {
  diagBufCode,
  diagBufCount,
  diagBufEmit,
  diagBufEnd,
  diagBufMsgLen,
  diagBufMsgPtr,
  diagBufNew,
  diagBufReset,
  diagBufStart,
  stdBufDataPtr,
  stdBufLen,
  stdBufNew,
  stdBufSlice,
} from "../std/text/buf";

export fn test_hashmap_u64(): i32 {
  let hm: usize = hashMapU64New(0, 16);
  for (let i: i32 = 0; i < 64; i += 1) {
    let k: u64 = ((i as u64) << (32 as u64)) | ((i * 7 + 3) as u64);
    hashMapU64Set(hm, k, (i * 100) as i64);
  }
  if (hashMapU64Len(hm) != 64) return 1;
  let k10: u64 = ((10 as u64) << (32 as u64)) | (73 as u64);
  if (!hashMapU64Has(hm, k10)) return 2;
  if (hashMapU64Get(hm, k10, -1 as i64) != (1000 as i64)) return 3;
  if (!hashMapU64Delete(hm, k10)) return 4;
  if (hashMapU64Has(hm, k10)) return 5;
  if (hashMapU64Len(hm) != 63) return 6;

  let s: usize = setU64New(0, 16);
  if (!setU64Add(s, k10)) return 7;
  if (setU64Add(s, k10)) return 8;
  if (!setU64Has(s, k10)) return 9;
  if (setU64Len(s) != 1) return 10;
  if (!setU64Delete(s, k10)) return 11;
  if (setU64Len(s) != 0) return 12;
  return 0;
}

export fn test_chunked_vec(): i32 {
  let v: usize = chunkedVecU32New(0, 2);
  for (let i: i32 = 0; i < 2500; i += 1) {
    chunkedVecU32Push(v, (i * 3 + 1) as u32);
  }
  if (chunkedVecU32Len(v) != 2500) return 1;
  if (chunkedVecU32Get(v, 0) != (1 as u32)) return 2;
  if (chunkedVecU32Get(v, 1024) != (3073 as u32)) return 3;
  if (chunkedVecU32Get(v, 2499) != (7498 as u32)) return 4;
  chunkedVecU32Set(v, 1500, 99999 as u32);
  if (chunkedVecU32Get(v, 1500) != (99999 as u32)) return 5;
  chunkedVecU32Clear(v);
  if (chunkedVecU32Len(v) != 0) return 6;
  return 0;
}

export fn test_interner_and_bulk_mem(): i32 {
  let buf: usize = stdAlloc(64);
  memory.fill(buf, 65, 5); // "AAAAA"
  let dst: usize = stdAlloc(64);
  memory.copy(dst, buf, 5);
  for (let i: i32 = 0; i < 5; i += 1) {
    if (load<u8>(dst + (i as usize)) != (65 as u8)) return 1;
  }

  let si: usize = stringInternerNew(0, 4, 32);
  let id1: i32 = stringInternerIntern(si, buf, 5);
  let id2: i32 = stringInternerIntern(si, dst, 5);
  if (id1 != 0 || id2 != 0) return 2;
  if (stringInternerLookup(si, dst, 5) != 0) return 3;
  if (!stringInternerEqSlice(si, 0, buf, 5)) return 4;
  if (stringInternerLen(si, 0) != 5) return 5;
  if (stringInternerPtr(si, 0) == 0) return 6;

  // Trigger growth
  for (let k: i32 = 0; k < 20; k += 1) {
    store<u8>(buf, (66 + k) as u8);
    stringInternerIntern(si, buf, 5);
  }
  if (stringInternerCount(si) != 21) return 7;
  return 0;
}

export fn test_diag_and_arena(): i32 {
  let m: usize = stdArenaMark();
  let c0: i32 = stdArenaAllocCount();
  let p0: usize = stdAlloc(128);
  let peak: usize = stdArenaPeakBytes();
  let cur: usize = stdArenaCurrentBytes();
  if (stdArenaAllocCount() <= c0 || peak < cur || cur == 0) return 1;

  let sb: usize = stdBufNew(16);
  memory.fill(p0, 88, 4); // "XXXX"
  stdBufSlice(sb, p0, 4);
  if (stdBufLen(sb) != 4) return 2;

  let db: usize = diagBufNew(0, 4);
  diagBufEmit(db, 3001, 10, 20, stdBufDataPtr(sb), stdBufLen(sb));
  if (diagBufCount(db) != 1) return 3;
  if (diagBufCode(db, 0) != 3001) return 4;
  if (diagBufStart(db, 0) != 10 || diagBufEnd(db, 0) != 20) return 5;
  if (diagBufMsgLen(db, 0) != 4) return 6;
  if (load<u8>(diagBufMsgPtr(db, 0)) != (88 as u8)) return 7;
  diagBufReset(db);
  if (diagBufCount(db) != 0) return 8;

  stdArenaReset(m);
  if (stdArenaPeakBytes() < peak) return 9;
  return 0;
}

@inline
fn readU32Inline(p: usize): u32 {
  return load<u32>(p);
}

export fn test_shared_host_mem(hostAddr: i32): i32 {
  let v: i32 = readU32Inline(hostAddr as usize) as i32;
  store<i32>((hostAddr + 4) as usize, v + 42);
  let a: usize = stdAlloc(16);
  let b: usize = stdAlloc(16);
  memory.fill(a, 77, 13);
  memory.copy(b, a, 13);
  if (!stdSliceEq(a, 13, b, 13)) return -1;
  return v + 42;
}
