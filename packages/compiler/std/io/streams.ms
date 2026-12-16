// SPDX-License-Identifier: AGPL-3.0-or-later
// Portable Zero-Alloc Streams, Buffered I/O, and Pull-Based Iterators.
import { stdAlloc } from "../alloc/arena";
import { ringPop, ringPush, VecU8, vecU8Get, vecU8Len, vecU8Push } from "../collections/containers";
import { osAutoTarget, osCapabilities, osWriteConsole } from "../os/os";
import { nesConsoleInit } from "../sys/bsp/nes_ppu";

export const STREAM_MEM: i32 = 1;
export const STREAM_VEC: i32 = 2;
export const STREAM_RING: i32 = 3;
export const STREAM_OS: i32 = 4;

export const ITER_PRED_ALL: i32 = 0;
export const ITER_PRED_EVEN: i32 = 1;
export const ITER_PRED_ODD: i32 = 2;
export const ITER_PRED_POS: i32 = 3;
export const ITER_PRED_MOD_EQ: i32 = 4;

export const ITER_MAP_ID: i32 = 0;
export const ITER_MAP_SQ: i32 = 1;
export const ITER_MAP_MUL: i32 = 2;
export const ITER_MAP_ADD: i32 = 3;

export struct ByteStream {
  kind: i32;
  ctxPtr: usize;
  len: i32;
  cap: i32;
  pos: i32;
}

export function streamFromMem(bufPtr: usize, len: i32, cap: i32): usize {
  let sp: usize = stdAlloc(sizeof(ByteStream));
  let s: ByteStream = changetype<ByteStream>(sp);
  s.kind = STREAM_MEM;
  s.ctxPtr = bufPtr;
  s.len = len > 0 ? len : 0;
  s.cap = cap > 0 ? cap : 0;
  s.pos = 0;
  return sp;
}

export function streamFromVec(vecPtr: usize): usize {
  let sp: usize = stdAlloc(sizeof(ByteStream));
  let s: ByteStream = changetype<ByteStream>(sp);
  s.kind = STREAM_VEC;
  s.ctxPtr = vecPtr;
  s.len = vecPtr != 0 ? vecU8Len(vecPtr) : 0;
  s.cap = 0;
  s.pos = 0;
  return sp;
}

export function streamFromRing(ringPtr: usize): usize {
  let sp: usize = stdAlloc(sizeof(ByteStream));
  let s: ByteStream = changetype<ByteStream>(sp);
  s.kind = STREAM_RING;
  s.ctxPtr = ringPtr;
  s.len = 0;
  s.cap = 0;
  s.pos = 0;
  return sp;
}

export function streamFromOs(target: i32): usize {
  let sp: usize = stdAlloc(sizeof(ByteStream));
  let s: ByteStream = changetype<ByteStream>(sp);
  s.kind = STREAM_OS;
  s.ctxPtr = target as usize;
  s.len = osCapabilities(target);
  s.cap = 0;
  s.pos = 0;
  return sp;
}

export function streamStdout(): usize {
  return streamFromOs(osAutoTarget());
}

export function stdoutWrite(dataPtr: usize, dataLen: i32): i32 {
  return osWriteConsole(osAutoTarget(), dataPtr, dataLen);
}

export function stdoutInitNes(): void {
  nesConsoleInit();
}

export function streamWrite(sPtr: usize, dataPtr: usize, dataLen: i32): i32 {
  if (sPtr == 0 || dataPtr == 0 || dataLen <= 0) return 0;
  let s: ByteStream = changetype<ByteStream>(sPtr);
  if (s.kind == STREAM_MEM) {
    if (s.ctxPtr == 0 || s.pos >= s.cap) return 0;
    let avail: i32 = s.cap - s.pos;
    let n: i32 = dataLen < avail ? dataLen : avail;
    for (let i: i32 = 0; i < n; i++) {
      store<u8>(s.ctxPtr + ((s.pos + i) as usize), load<u8>(dataPtr + (i as usize)));
    }
    s.pos += n;
    if (s.pos > s.len) s.len = s.pos;
    return n;
  }
  if (s.kind == STREAM_VEC) {
    if (s.ctxPtr == 0) return 0;
    let n: i32 = 0;
    for (let i: i32 = 0; i < dataLen; i++) {
      if (!vecU8Push(s.ctxPtr, load<u8>(dataPtr + (i as usize)) as i32)) break;
      n += 1;
    }
    s.len = vecU8Len(s.ctxPtr);
    return n;
  }
  if (s.kind == STREAM_RING) {
    if (s.ctxPtr == 0) return 0;
    let n: i32 = 0;
    for (let i: i32 = 0; i < dataLen; i++) {
      if (!ringPush(s.ctxPtr, load<u8>(dataPtr + (i as usize)) as i32)) break;
      n += 1;
    }
    return n;
  }
  if (s.kind == STREAM_OS) {
    return osWriteConsole(s.ctxPtr as i32, dataPtr, dataLen);
  }
  return 0;
}

export function streamRead(sPtr: usize, outPtr: usize, maxLen: i32): i32 {
  if (sPtr == 0 || outPtr == 0 || maxLen <= 0) return 0;
  let s: ByteStream = changetype<ByteStream>(sPtr);
  if (s.kind == STREAM_MEM) {
    if (s.ctxPtr == 0 || s.pos >= s.len) return 0;
    let avail: i32 = s.len - s.pos;
    let n: i32 = maxLen < avail ? maxLen : avail;
    for (let i: i32 = 0; i < n; i++) {
      store<u8>(outPtr + (i as usize), load<u8>(s.ctxPtr + ((s.pos + i) as usize)));
    }
    s.pos += n;
    return n;
  }
  if (s.kind == STREAM_VEC) {
    if (s.ctxPtr == 0) return 0;
    let vLen: i32 = vecU8Len(s.ctxPtr);
    if (s.pos >= vLen) return 0;
    let avail: i32 = vLen - s.pos;
    let n: i32 = maxLen < avail ? maxLen : avail;
    for (let i: i32 = 0; i < n; i++) {
      store<u8>(outPtr + (i as usize), vecU8Get(s.ctxPtr, s.pos + i) as u8);
    }
    s.pos += n;
    return n;
  }
  if (s.kind == STREAM_RING) {
    if (s.ctxPtr == 0) return 0;
    let n: i32 = 0;
    for (let i: i32 = 0; i < maxLen; i++) {
      let b: i32 = ringPop(s.ctxPtr);
      if (b < 0) break;
      store<u8>(outPtr + (i as usize), b as u8);
      n += 1;
    }
    return n;
  }
  return 0;
}

export function streamResetPos(sPtr: usize): void {
  if (sPtr == 0) return;
  changetype<ByteStream>(sPtr).pos = 0;
}

// ---------------------------------------------------------------------------
// Buffered Writer & Buffered Reader
// ---------------------------------------------------------------------------

export struct BufWriter {
  streamPtr: usize;
  bufPtr: usize;
  cap: i32;
  pos: i32;
  totalWritten: i32;
}

export struct BufReader {
  streamPtr: usize;
  bufPtr: usize;
  cap: i32;
  pos: i32;
  fill: i32;
  eof: i32;
  bytesRead: i32;
}

export function bwNew(streamPtr: usize, bufCap: i32): usize {
  let c: i32 = bufCap > 0 ? bufCap : 256;
  let wp: usize = stdAlloc(sizeof(BufWriter));
  let bw: BufWriter = changetype<BufWriter>(wp);
  bw.streamPtr = streamPtr;
  bw.bufPtr = stdAlloc(c);
  bw.cap = c;
  bw.pos = 0;
  bw.totalWritten = 0;
  return wp;
}

export function bwFlush(bwPtr: usize): i32 {
  if (bwPtr == 0) return 0;
  let bw: BufWriter = changetype<BufWriter>(bwPtr);
  if (bw.pos <= 0 || bw.streamPtr == 0) return 0;
  let written: i32 = streamWrite(bw.streamPtr, bw.bufPtr, bw.pos);
  if (written > 0) bw.totalWritten += written;
  bw.pos = 0;
  return written;
}

export function bwWriteByte(bwPtr: usize, ch: i32): bool {
  if (bwPtr == 0) return false;
  let bw: BufWriter = changetype<BufWriter>(bwPtr);
  if (bw.pos >= bw.cap) {
    bwFlush(bwPtr);
  }
  if (bw.pos >= bw.cap) return false;
  store<u8>(bw.bufPtr + (bw.pos as usize), (ch & 255) as u8);
  bw.pos += 1;
  return true;
}

export function bwWriteBytes(bwPtr: usize, dataPtr: usize, len: i32): i32 {
  if (bwPtr == 0 || dataPtr == 0 || len <= 0) return 0;
  let count: i32 = 0;
  for (let i: i32 = 0; i < len; i++) {
    if (!bwWriteByte(bwPtr, load<u8>(dataPtr + (i as usize)) as i32)) break;
    count += 1;
  }
  return count;
}

export function bwWriteStr(bwPtr: usize, s: ptr<u8>): i32 {
  if (bwPtr == 0 || (s as usize) == 0) return 0;
  let i: i32 = 0;
  let written: i32 = 0;
  while (s[i] != 0) {
    let ch: i32 = s[i] as i32;
    if (ch == 92 && s[i + 1] != 0) {
      let nxt: i32 = s[i + 1] as i32;
      if (nxt == 110) { bwWriteByte(bwPtr, 10); written += 1; i += 2; continue; }
      if (nxt == 114) { bwWriteByte(bwPtr, 13); written += 1; i += 2; continue; }
      if (nxt == 116) { bwWriteByte(bwPtr, 9); written += 1; i += 2; continue; }
      if (nxt == 34) { bwWriteByte(bwPtr, 34); written += 1; i += 2; continue; }
      if (nxt == 92) { bwWriteByte(bwPtr, 92); written += 1; i += 2; continue; }
    }
    bwWriteByte(bwPtr, ch);
    written += 1;
    i += 1;
  }
  return written;
}

export function bwWriteI32(bwPtr: usize, val: i32): i32 {
  if (bwPtr == 0) return 0;
  if (val == 0) {
    bwWriteByte(bwPtr, 48);
    return 1;
  }
  let written: i32 = 0;
  let n: i32 = val;
  if (n < 0) {
    bwWriteByte(bwPtr, 45);
    written += 1;
    if (n == -2147483648) {
      written += bwWriteStr(bwPtr, "2147483648" as ptr<u8>);
      return written;
    }
    n = -n;
  }
  let div: i32 = 1;
  while (n / div >= 10) {
    div = div * 10;
  }
  while (div > 0) {
    let d: i32 = n / div;
    bwWriteByte(bwPtr, 48 + d);
    written += 1;
    n = n - d * div;
    div = div / 10;
  }
  return written;
}

export function brNew(streamPtr: usize, bufCap: i32): usize {
  let c: i32 = bufCap > 0 ? bufCap : 256;
  let rp: usize = stdAlloc(sizeof(BufReader));
  let br: BufReader = changetype<BufReader>(rp);
  br.streamPtr = streamPtr;
  br.bufPtr = stdAlloc(c);
  br.cap = c;
  br.pos = 0;
  br.fill = 0;
  br.eof = 0;
  br.bytesRead = 0;
  return rp;
}

export function brReadByte(brPtr: usize): i32 {
  if (brPtr == 0) return -1;
  let br: BufReader = changetype<BufReader>(brPtr);
  if (br.pos >= br.fill) {
    if (br.eof != 0 || br.streamPtr == 0) return -1;
    let n: i32 = streamRead(br.streamPtr, br.bufPtr, br.cap);
    if (n <= 0) {
      br.eof = 1;
      return -1;
    }
    br.pos = 0;
    br.fill = n;
  }
  let b: i32 = load<u8>(br.bufPtr + (br.pos as usize)) as i32;
  br.pos += 1;
  br.bytesRead += 1;
  return b;
}

export function brBytesRead(brPtr: usize): i32 {
  return brPtr != 0 ? changetype<BufReader>(brPtr).bytesRead : 0;
}

// ---------------------------------------------------------------------------
// Track 3: Zero-Libc Buffered Streaming (BufWriter & BufReader)
// ---------------------------------------------------------------------------

export function bufWriterNew(streamPtr: usize, cap: i32): usize {
  let c: i32 = cap > 0 ? cap : 4096;
  let wp: usize = stdAlloc(sizeof(BufWriter));
  let bw: BufWriter = changetype<BufWriter>(wp);
  bw.streamPtr = streamPtr;
  bw.bufPtr = stdAlloc(c);
  bw.cap = c;
  bw.pos = 0;
  bw.totalWritten = 0;
  return wp;
}

export function bufWriterFlush(bwPtr: usize): i32 {
  if (bwPtr == 0) return -1;
  let bw: BufWriter = changetype<BufWriter>(bwPtr);
  if (bw.pos <= 0) return 0;
  if (bw.streamPtr == 0) return -1;
  let n: i32 = streamWrite(bw.streamPtr, bw.bufPtr, bw.pos);
  if (n < 0) return -1;
  bw.totalWritten += n;
  bw.pos = 0;
  return n;
}

export function bufWriterByte(bwPtr: usize, b: i32): i32 {
  if (bwPtr == 0) return -1;
  let bw: BufWriter = changetype<BufWriter>(bwPtr);
  if (bw.pos < bw.cap) {
    store<u8>(bw.bufPtr + (bw.pos as usize), (b & 255) as u8);
    bw.pos += 1;
    return 1;
  }
  let fl: i32 = bufWriterFlush(bwPtr);
  if (fl <= 0) return -1;
  store<u8>(bw.bufPtr + (bw.pos as usize), (b & 255) as u8);
  bw.pos += 1;
  return 1;
}

export function bufWriterBytes(bwPtr: usize, srcPtr: usize, len: i32): i32 {
  if (bwPtr == 0) return -1;
  if (len <= 0) return 0;
  if (srcPtr == 0) return -1;
  let bw: BufWriter = changetype<BufWriter>(bwPtr);
  if (len >= bw.cap) {
    if (bw.pos > 0) {
      let fl: i32 = bufWriterFlush(bwPtr);
      if (fl <= 0) return -1;
    }
    if (bw.streamPtr == 0) return -1;
    let n: i32 = streamWrite(bw.streamPtr, srcPtr, len);
    if (n < 0) return -1;
    bw.totalWritten += n;
    return n;
  }
  let copied: i32 = 0;
  while (copied < len) {
    let avail: i32 = bw.cap - bw.pos;
    if (avail <= 0) {
      let fl: i32 = bufWriterFlush(bwPtr);
      if (fl <= 0) return copied > 0 ? copied : -1;
      avail = bw.cap - bw.pos;
    }
    let rem: i32 = len - copied;
    let chunk: i32 = rem < avail ? rem : avail;
    for (let i: i32 = 0; i < chunk; i++) {
      store<u8>(bw.bufPtr + ((bw.pos + i) as usize), load<u8>(srcPtr + ((copied + i) as usize)));
    }
    bw.pos += chunk;
    copied += chunk;
  }
  return copied;
}

export function bufWriterPos(bwPtr: usize): i32 {
  return bwPtr != 0 ? changetype<BufWriter>(bwPtr).pos : 0;
}

export function bufWriterTotal(bwPtr: usize): i32 {
  return bwPtr != 0 ? changetype<BufWriter>(bwPtr).totalWritten : 0;
}

export function bufReaderNew(streamPtr: usize, cap: i32): usize {
  let c: i32 = cap > 0 ? cap : 4096;
  let rp: usize = stdAlloc(sizeof(BufReader));
  let br: BufReader = changetype<BufReader>(rp);
  br.streamPtr = streamPtr;
  br.bufPtr = stdAlloc(c);
  br.cap = c;
  br.pos = 0;
  br.fill = 0;
  br.eof = 0;
  br.bytesRead = 0;
  return rp;
}

export function bufReaderByte(brPtr: usize): i32 {
  if (brPtr == 0) return -1;
  let br: BufReader = changetype<BufReader>(brPtr);
  if (br.pos < br.fill) {
    let b: i32 = load<u8>(br.bufPtr + (br.pos as usize)) as i32;
    br.pos += 1;
    br.bytesRead += 1;
    return b;
  }
  if (br.eof != 0 || br.streamPtr == 0) return -1;
  let n: i32 = streamRead(br.streamPtr, br.bufPtr, br.cap);
  if (n <= 0) {
    br.eof = 1;
    return -1;
  }
  br.pos = 1;
  br.fill = n;
  br.bytesRead += 1;
  return load<u8>(br.bufPtr) as i32;
}

export function bufReaderReadBytes(brPtr: usize, dstPtr: usize, maxLen: i32): i32 {
  if (brPtr == 0 || dstPtr == 0) return -1;
  if (maxLen <= 0) return 0;
  let br: BufReader = changetype<BufReader>(brPtr);
  let total: i32 = 0;
  while (total < maxLen) {
    if (br.pos < br.fill) {
      let avail: i32 = br.fill - br.pos;
      let rem: i32 = maxLen - total;
      let chunk: i32 = rem < avail ? rem : avail;
      for (let i: i32 = 0; i < chunk; i++) {
        store<u8>(dstPtr + ((total + i) as usize), load<u8>(br.bufPtr + ((br.pos + i) as usize)));
      }
      br.pos += chunk;
      br.bytesRead += chunk;
      total += chunk;
    } else {
      if (br.eof != 0 || br.streamPtr == 0) break;
      let rem: i32 = maxLen - total;
      if (rem >= br.cap) {
        let n: i32 = streamRead(br.streamPtr, dstPtr + (total as usize), rem);
        if (n <= 0) {
          br.eof = 1;
          break;
        }
        br.bytesRead += n;
        total += n;
      } else {
        let n: i32 = streamRead(br.streamPtr, br.bufPtr, br.cap);
        if (n <= 0) {
          br.eof = 1;
          break;
        }
        br.pos = 0;
        br.fill = n;
      }
    }
  }
  return total;
}

export function bufReaderReadLine(brPtr: usize, dstPtr: usize, maxLen: i32): i32 {
  if (brPtr == 0 || maxLen < 0) return -1;
  let count: i32 = 0;
  let gotAny: i32 = 0;
  while (true) {
    if (count >= maxLen) break;
    let ch: i32 = bufReaderByte(brPtr);
    if (ch < 0) {
      if (gotAny == 0) return -1;
      break;
    }
    gotAny = 1;
    if (ch == 10) {
      if (count > 0 && dstPtr != 0 && load<u8>(dstPtr + ((count - 1) as usize)) == 13) {
        count -= 1;
      }
      break;
    }
    if (dstPtr != 0) {
      store<u8>(dstPtr + (count as usize), ch as u8);
    }
    count += 1;
  }
  return count;
}

// ---------------------------------------------------------------------------
// Pull-Based Zero-Alloc Iterators: RangeIter & FilterMapIter
// ---------------------------------------------------------------------------

export struct RangeIter {
  cur: i32;
  end: i32;
  step: i32;
}

export function rangeInit(itPtr: usize, start: i32, end: i32, step: i32): void {
  if (itPtr == 0) return;
  let it: RangeIter = changetype<RangeIter>(itPtr);
  it.cur = start;
  it.end = end;
  it.step = step != 0 ? step : 1;
}

export function rangeNew(start: i32, end: i32, step: i32): usize {
  let itPtr: usize = stdAlloc(sizeof(RangeIter));
  rangeInit(itPtr, start, end, step);
  return itPtr;
}

export function rangeNext(itPtr: usize, outPtr: usize): bool {
  if (itPtr == 0) return false;
  let it: RangeIter = changetype<RangeIter>(itPtr);
  if (it.step > 0) {
    if (it.cur >= it.end) return false;
  } else {
    if (it.cur <= it.end) return false;
  }
  if (outPtr != 0) {
    store<i32>(outPtr, it.cur);
  }
  it.cur += it.step;
  return true;
}

export struct FilterMapIter {
  cur: i32;
  end: i32;
  step: i32;
  filterKind: i32;
  filterArg: i32;
  mapKind: i32;
  mapArg: i32;
}

export function filterMapInit(
  itPtr: usize,
  start: i32,
  end: i32,
  step: i32,
  filterKind: i32,
  filterArg: i32,
  mapKind: i32,
  mapArg: i32
): void {
  if (itPtr == 0) return;
  let it: FilterMapIter = changetype<FilterMapIter>(itPtr);
  it.cur = start;
  it.end = end;
  it.step = step != 0 ? step : 1;
  it.filterKind = filterKind;
  it.filterArg = filterArg;
  it.mapKind = mapKind;
  it.mapArg = mapArg;
}

export function filterMapNew(
  start: i32,
  end: i32,
  step: i32,
  filterKind: i32,
  filterArg: i32,
  mapKind: i32,
  mapArg: i32
): usize {
  let itPtr: usize = stdAlloc(sizeof(FilterMapIter));
  filterMapInit(itPtr, start, end, step, filterKind, filterArg, mapKind, mapArg);
  return itPtr;
}

function iterMatchFilter(val: i32, kind: i32, arg: i32): bool {
  if (kind == ITER_PRED_ALL) return true;
  if (kind == ITER_PRED_EVEN) return (val & 1) == 0;
  if (kind == ITER_PRED_ODD) return (val & 1) != 0;
  if (kind == ITER_PRED_POS) return val > 0;
  if (kind == ITER_PRED_MOD_EQ) return arg != 0 && (val % arg) == 0;
  return true;
}

function iterApplyMap(val: i32, kind: i32, arg: i32): i32 {
  if (kind == ITER_MAP_SQ) return val * val;
  if (kind == ITER_MAP_MUL) return val * arg;
  if (kind == ITER_MAP_ADD) return val + arg;
  return val;
}

export function filterMapNext(itPtr: usize, outPtr: usize): bool {
  if (itPtr == 0) return false;
  let it: FilterMapIter = changetype<FilterMapIter>(itPtr);
  while (true) {
    if (it.step > 0) {
      if (it.cur >= it.end) return false;
    } else {
      if (it.cur <= it.end) return false;
    }
    let val: i32 = it.cur;
    it.cur += it.step;
    if (iterMatchFilter(val, it.filterKind, it.filterArg)) {
      if (outPtr != 0) {
        store<i32>(outPtr, iterApplyMap(val, it.mapKind, it.mapArg));
      }
      return true;
    }
  }
  return false;
}

export function iterSumEvenSq(start: i32, end: i32): i32 {
  let sum: i32 = 0;
  let cur: i32 = start;
  while (cur < end) {
    if ((cur & 1) == 0) {
      sum += cur * cur;
    }
    cur += 1;
  }
  return sum;
}
