// SPDX-License-Identifier: AGPL-3.0-or-later
// Portable Zero-Alloc Streams, Buffered I/O, and Pull-Based Iterators.
import { stdAlloc } from "../alloc/arena";
import { RingBufU8, ringPop, ringPush, VecU8, vecU8Get, vecU8Len, vecU8Push } from "../collections/containers";
import { osAutoTarget, osCapabilities, osWriteConsole } from "../platform/os/os";
import { nesConsoleInit } from "../platform/sys/bsp/nes_ppu";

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

export function streamFromMem(bufPtr: usize, len: i32, cap: i32): ByteStream {
  let s: ByteStream = stdAlloc(sizeof(ByteStream)) as ByteStream;
  s.kind = STREAM_MEM;
  s.ctxPtr = bufPtr;
  s.len = len if len > 0 else 0;
  s.cap = cap if cap > 0 else 0;
  s.pos = 0;
  return s;
}

export function streamFromVec(v: VecU8): ByteStream {
  let s: ByteStream = stdAlloc(sizeof(ByteStream)) as ByteStream;
  s.kind = STREAM_VEC;
  s.ctxPtr = v as usize;
  s.len = vecU8Len(v) if (v as usize) != 0 else 0;
  s.cap = 0;
  s.pos = 0;
  return s;
}

export function streamFromRing(r: RingBufU8): ByteStream {
  let s: ByteStream = stdAlloc(sizeof(ByteStream)) as ByteStream;
  s.kind = STREAM_RING;
  s.ctxPtr = r as usize;
  s.len = 0;
  s.cap = 0;
  s.pos = 0;
  return s;
}

export function streamFromOs(target: i32): ByteStream {
  let s: ByteStream = stdAlloc(sizeof(ByteStream)) as ByteStream;
  s.kind = STREAM_OS;
  s.ctxPtr = target as usize;
  s.len = osCapabilities(target);
  s.cap = 0;
  s.pos = 0;
  return s;
}

export function streamStdout(): ByteStream {
  return streamFromOs(osAutoTarget());
}

export function stdoutWrite(dataPtr: usize, dataLen: i32): i32 {
  return osWriteConsole(osAutoTarget(), dataPtr, dataLen);
}

export function stdoutInitNes(): void {
  nesConsoleInit();
}

export function streamWrite(s: ByteStream, dataPtr: usize, dataLen: i32): i32 {
  if ((s as usize) == 0 || dataPtr == 0 || dataLen <= 0) return 0;
  if (s.kind == STREAM_MEM) {
    if (s.ctxPtr == 0 || s.pos >= s.cap) return 0;
    let avail: i32 = s.cap - s.pos;
    let n: i32 = dataLen if dataLen < avail else avail;
    for (i in 0..n) {
      store<u8>(s.ctxPtr + ((s.pos + i) as usize), load<u8>(dataPtr + (i as usize)));
    }
    s.pos += n;
    if (s.pos > s.len) s.len = s.pos;
    return n;
  }
  if (s.kind == STREAM_VEC) {
    if (s.ctxPtr == 0) return 0;
    let v: VecU8 = s.ctxPtr as VecU8;
    let n: i32 = 0;
    for (i in 0..dataLen) {
      if (!vecU8Push(v, load<u8>(dataPtr + (i as usize)) as i32)) break;
      n += 1;
    }
    s.len = vecU8Len(v);
    return n;
  }
  if (s.kind == STREAM_RING) {
    if (s.ctxPtr == 0) return 0;
    let r: RingBufU8 = s.ctxPtr as RingBufU8;
    let n: i32 = 0;
    for (i in 0..dataLen) {
      if (!ringPush(r, load<u8>(dataPtr + (i as usize)) as i32)) break;
      n += 1;
    }
    return n;
  }
  if (s.kind == STREAM_OS) {
    return osWriteConsole(s.ctxPtr as i32, dataPtr, dataLen);
  }
  return 0;
}

export function streamRead(s: ByteStream, outPtr: usize, maxLen: i32): i32 {
  if ((s as usize) == 0 || outPtr == 0 || maxLen <= 0) return 0;
  if (s.kind == STREAM_MEM) {
    if (s.ctxPtr == 0 || s.pos >= s.len) return 0;
    let avail: i32 = s.len - s.pos;
    let n: i32 = maxLen if maxLen < avail else avail;
    for (i in 0..n) {
      store<u8>(outPtr + (i as usize), load<u8>(s.ctxPtr + ((s.pos + i) as usize)));
    }
    s.pos += n;
    return n;
  }
  if (s.kind == STREAM_VEC) {
    if (s.ctxPtr == 0) return 0;
    let v: VecU8 = s.ctxPtr as VecU8;
    let vLen: i32 = vecU8Len(v);
    if (s.pos >= vLen) return 0;
    let avail: i32 = vLen - s.pos;
    let n: i32 = maxLen if maxLen < avail else avail;
    for (i in 0..n) {
      store<u8>(outPtr + (i as usize), vecU8Get(v, s.pos + i) as u8);
    }
    s.pos += n;
    return n;
  }
  if (s.kind == STREAM_RING) {
    if (s.ctxPtr == 0) return 0;
    let r: RingBufU8 = s.ctxPtr as RingBufU8;
    let n: i32 = 0;
    for (i in 0..maxLen) {
      let b: i32 = ringPop(r);
      if (b < 0) break;
      store<u8>(outPtr + (i as usize), b as u8);
      n += 1;
    }
    return n;
  }
  return 0;
}

export function streamResetPos(s: ByteStream): void {
  if ((s as usize) == 0) return;
  s.pos = 0;
}

// ---------------------------------------------------------------------------
// Buffered Writer & Buffered Reader
// ---------------------------------------------------------------------------

export struct BufWriter {
  streamPtr: ByteStream;
  bufPtr: ptr<u8>;
  cap: i32;
  pos: i32;
  totalWritten: i32;
}

export struct BufReader {
  streamPtr: ByteStream;
  bufPtr: ptr<u8>;
  cap: i32;
  pos: i32;
  fill: i32;
  eof: i32;
  bytesRead: i32;
}

export function bwNew(s: ByteStream, bufCap: i32): BufWriter {
  let c: i32 = bufCap if bufCap > 0 else 256;
  let bw: BufWriter = stdAlloc(sizeof(BufWriter)) as BufWriter;
  bw.streamPtr = s;
  bw.bufPtr = stdAlloc(c) as ptr<u8>;
  bw.cap = c;
  bw.pos = 0;
  bw.totalWritten = 0;
  return bw;
}

export function bwFlush(bw: BufWriter): i32 {
  if ((bw as usize) == 0) return 0;
  if (bw.pos <= 0 || (bw.streamPtr as usize) == 0) return 0;
  let written: i32 = streamWrite(bw.streamPtr, bw.bufPtr as usize, bw.pos);
  if (written > 0) bw.totalWritten += written;
  bw.pos = 0;
  return written;
}

export function bwWriteByte(bw: BufWriter, ch: i32): bool {
  if ((bw as usize) == 0) return false;
  if (bw.pos >= bw.cap) {
    bwFlush(bw);
  }
  if (bw.pos >= bw.cap) return false;
  bw.bufPtr[bw.pos] = (ch & 255) as u8;
  bw.pos += 1;
  return true;
}

export function bwWriteBytes(bw: BufWriter, dataPtr: usize, len: i32): i32 {
  if ((bw as usize) == 0 || dataPtr == 0 || len <= 0) return 0;
  let count: i32 = 0;
  for (i in 0..len) {
    if (!bwWriteByte(bw, load<u8>(dataPtr + (i as usize)) as i32)) break;
    count += 1;
  }
  return count;
}

export function bwWriteStr(bw: BufWriter, s: ptr<u8>): i32 {
  if ((bw as usize) == 0 || (s as usize) == 0) return 0;
  let i: i32 = 0;
  let written: i32 = 0;
  while (s[i] != 0) {
    let ch: i32 = s[i] as i32;
    if (ch == 92 && s[i + 1] != 0) {
      let nxt: i32 = s[i + 1] as i32;
      if (nxt == 110) { bwWriteByte(bw, 10); written += 1; i += 2; continue; }
      if (nxt == 114) { bwWriteByte(bw, 13); written += 1; i += 2; continue; }
      if (nxt == 116) { bwWriteByte(bw, 9); written += 1; i += 2; continue; }
      if (nxt == 34) { bwWriteByte(bw, 34); written += 1; i += 2; continue; }
      if (nxt == 92) { bwWriteByte(bw, 92); written += 1; i += 2; continue; }
    }
    bwWriteByte(bw, ch);
    written += 1;
    i += 1;
  }
  return written;
}

export function bwWriteI32(bw: BufWriter, val: i32): i32 {
  if ((bw as usize) == 0) return 0;
  if (val == 0) {
    bwWriteByte(bw, 48);
    return 1;
  }
  let written: i32 = 0;
  let n: i32 = val;
  if (n < 0) {
    bwWriteByte(bw, 45);
    written += 1;
    if (n == -2147483648) {
      written += bwWriteStr(bw, "2147483648" as ptr<u8>);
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
    bwWriteByte(bw, 48 + d);
    written += 1;
    n = n - d * div;
    div = div / 10;
  }
  return written;
}

export function brNew(s: ByteStream, bufCap: i32): BufReader {
  let c: i32 = bufCap if bufCap > 0 else 256;
  let br: BufReader = stdAlloc(sizeof(BufReader)) as BufReader;
  br.streamPtr = s;
  br.bufPtr = stdAlloc(c) as ptr<u8>;
  br.cap = c;
  br.pos = 0;
  br.fill = 0;
  br.eof = 0;
  br.bytesRead = 0;
  return br;
}

export function brReadByte(br: BufReader): i32 {
  if ((br as usize) == 0) return -1;
  if (br.pos >= br.fill) {
    if (br.eof != 0 || (br.streamPtr as usize) == 0) return -1;
    let n: i32 = streamRead(br.streamPtr, br.bufPtr as usize, br.cap);
    if (n <= 0) {
      br.eof = 1;
      return -1;
    }
    br.pos = 0;
    br.fill = n;
  }
  let b: i32 = br.bufPtr[br.pos] as i32;
  br.pos += 1;
  br.bytesRead += 1;
  return b;
}

export function brBytesRead(br: BufReader): i32 {
  if ((br as usize) == 0) return 0;
  return br.bytesRead;
}

// ---------------------------------------------------------------------------
// Track 3: Zero-Libc Buffered Streaming (BufWriter & BufReader)
// ---------------------------------------------------------------------------

export function bufWriterNew(s: ByteStream, cap: i32): BufWriter {
  let c: i32 = cap if cap > 0 else 4096;
  let bw: BufWriter = stdAlloc(sizeof(BufWriter)) as BufWriter;
  bw.streamPtr = s;
  bw.bufPtr = stdAlloc(c) as ptr<u8>;
  bw.cap = c;
  bw.pos = 0;
  bw.totalWritten = 0;
  return bw;
}

export function bufWriterFlush(bw: BufWriter): i32 {
  if ((bw as usize) == 0) return -1;
  if (bw.pos <= 0) return 0;
  if ((bw.streamPtr as usize) == 0) return -1;
  let n: i32 = streamWrite(bw.streamPtr, bw.bufPtr as usize, bw.pos);
  if (n < 0) return -1;
  bw.totalWritten += n;
  bw.pos = 0;
  return n;
}

export function bufWriterByte(bw: BufWriter, b: i32): i32 {
  if ((bw as usize) == 0) return -1;
  if (bw.pos < bw.cap) {
    bw.bufPtr[bw.pos] = (b & 255) as u8;
    bw.pos += 1;
    return 1;
  }
  let fl: i32 = bufWriterFlush(bw);
  if (fl <= 0) return -1;
  bw.bufPtr[bw.pos] = (b & 255) as u8;
  bw.pos += 1;
  return 1;
}

export function bufWriterBytes(bw: BufWriter, srcPtr: usize, len: i32): i32 {
  if ((bw as usize) == 0) return -1;
  if (len <= 0) return 0;
  if (srcPtr == 0) return -1;
  if (len >= bw.cap) {
    if (bw.pos > 0) {
      let fl: i32 = bufWriterFlush(bw);
      if (fl <= 0) return -1;
    }
    if ((bw.streamPtr as usize) == 0) return -1;
    let n: i32 = streamWrite(bw.streamPtr, srcPtr, len);
    if (n < 0) return -1;
    bw.totalWritten += n;
    return n;
  }
  let copied: i32 = 0;
  while (copied < len) {
    let avail: i32 = bw.cap - bw.pos;
    if (avail <= 0) {
      let fl: i32 = bufWriterFlush(bw);
      if (fl <= 0) return copied if copied > 0 else -1;
      avail = bw.cap - bw.pos;
    }
    let rem: i32 = len - copied;
    let chunk: i32 = rem if rem < avail else avail;
    for (i in 0..chunk) {
      bw.bufPtr[bw.pos + i] = load<u8>(srcPtr + ((copied + i) as usize));
    }
    bw.pos += chunk;
    copied += chunk;
  }
  return copied;
}

export function bufWriterPos(bw: BufWriter): i32 {
  if ((bw as usize) == 0) return 0;
  return bw.pos;
}

export function bufWriterTotal(bw: BufWriter): i32 {
  if ((bw as usize) == 0) return 0;
  return bw.totalWritten;
}

export function bufReaderNew(s: ByteStream, cap: i32): BufReader {
  let c: i32 = cap if cap > 0 else 4096;
  let br: BufReader = stdAlloc(sizeof(BufReader)) as BufReader;
  br.streamPtr = s;
  br.bufPtr = stdAlloc(c) as ptr<u8>;
  br.cap = c;
  br.pos = 0;
  br.fill = 0;
  br.eof = 0;
  br.bytesRead = 0;
  return br;
}

export function bufReaderByte(br: BufReader): i32 {
  if ((br as usize) == 0) return -1;
  if (br.pos < br.fill) {
    let b: i32 = br.bufPtr[br.pos] as i32;
    br.pos += 1;
    br.bytesRead += 1;
    return b;
  }
  if (br.eof != 0 || (br.streamPtr as usize) == 0) return -1;
  let n: i32 = streamRead(br.streamPtr, br.bufPtr as usize, br.cap);
  if (n <= 0) {
    br.eof = 1;
    return -1;
  }
  br.pos = 1;
  br.fill = n;
  br.bytesRead += 1;
  return br.bufPtr[0] as i32;
}

export function bufReaderReadBytes(br: BufReader, dstPtr: usize, maxLen: i32): i32 {
  if ((br as usize) == 0 || dstPtr == 0) return -1;
  if (maxLen <= 0) return 0;
  let total: i32 = 0;
  while (total < maxLen) {
    if (br.pos < br.fill) {
      let avail: i32 = br.fill - br.pos;
      let rem: i32 = maxLen - total;
      let chunk: i32 = rem if rem < avail else avail;
      for (i in 0..chunk) {
        store<u8>(dstPtr + ((total + i) as usize), br.bufPtr[br.pos + i]);
      }
      br.pos += chunk;
      br.bytesRead += chunk;
      total += chunk;
    } else {
      if (br.eof != 0 || (br.streamPtr as usize) == 0) break;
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
        let n: i32 = streamRead(br.streamPtr, br.bufPtr as usize, br.cap);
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

export function bufReaderReadLine(br: BufReader, dstPtr: usize, maxLen: i32): i32 {
  if ((br as usize) == 0 || maxLen < 0) return -1;
  let count: i32 = 0;
  let gotAny: i32 = 0;
  while (true) {
    if (count >= maxLen) break;
    let ch: i32 = bufReaderByte(br);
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

export function rangeInit(it: RangeIter, start: i32, end: i32, step: i32): void {
  if ((it as usize) == 0) return;
  it.cur = start;
  it.end = end;
  it.step = step if step != 0 else 1;
}

export function rangeNew(start: i32, end: i32, step: i32): RangeIter {
  let it: RangeIter = stdAlloc(sizeof(RangeIter)) as RangeIter;
  rangeInit(it, start, end, step);
  return it;
}

export function rangeNext(it: RangeIter, outPtr: usize): bool {
  if ((it as usize) == 0) return false;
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
  it: FilterMapIter,
  start: i32,
  end: i32,
  step: i32,
  filterKind: i32,
  filterArg: i32,
  mapKind: i32,
  mapArg: i32
): void {
  if ((it as usize) == 0) return;
  it.cur = start;
  it.end = end;
  it.step = step if step != 0 else 1;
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
): FilterMapIter {
  let it: FilterMapIter = stdAlloc(sizeof(FilterMapIter)) as FilterMapIter;
  filterMapInit(it, start, end, step, filterKind, filterArg, mapKind, mapArg);
  return it;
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

export function filterMapNext(it: FilterMapIter, outPtr: usize): bool {
  if ((it as usize) == 0) return false;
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
