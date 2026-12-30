// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 29 regression tests:
// - Persistent epoll/kqueue poller fd lifecycle in Reactor (create once, add/del incrementally, closePoller)
// - Nanosecond-precision DateTime (utc/fromUnixNanos/toUnixNanos/parseIso8601/formatIso8601Nanos/add*)
// - Incremental 128 KiB ZstdEncoder & pull-streaming ZstdDecoder (reads first chunk before EOF + checksum check)
import { ZstdDecoder, ZstdEncoder, zstdCompress } from "@modelscript/std/compress";
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { InputStream, OutputStream } from "@modelscript/std/io/stream";
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { Reactor } from "@modelscript/std/sync";
import { assertEqual, assertFalse, assertTrue } from "@modelscript/std/test/assert";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { DateTime } from "@modelscript/std/time";

let gCreateCount: i32 = 0;
let gCtlAddCount: i32 = 0;
let gCtlDelCount: i32 = 0;
let gWaitCount: i32 = 0;
let gCloseCount: i32 = 0;
let gNextReadyFd: i32 = -1;

function fakeTask(_ctx: usize): bool {
  return true;
}

function mockEpollCreate(): i32 {
  gCreateCount += 1;
  return 99;
}

function mockEpollCtl(_epfd: i32, op: i32, _fd: i32, _events: i32): i32 {
  if (op == 1) gCtlAddCount += 1;
  else if (op == 2) gCtlDelCount += 1;
  return 0;
}

function mockEpollWait(_epfd: i32, outPtr: usize, _maxEv: i32, _timeoutMs: i32): i32 {
  gWaitCount += 1;
  if (gNextReadyFd >= 0) {
    unsafe {
      let pair = outPtr as i32*;
      pair[0] = gNextReadyFd;
      pair[1] = 1;
    }
    gNextReadyFd = -1;
    return 1;
  }
  return 0;
}

function mockEpollClose(epfd: i32): i32 {
  if (epfd == 99) gCloseCount += 1;
  return 0;
}

export function test_persistent_reactor_poller(): i32 {
  arenaInit(16);
  gCreateCount = 0;
  gCtlAddCount = 0;
  gCtlDelCount = 0;
  gWaitCount = 0;
  gCloseCount = 0;
  gNextReadyFd = 10;

  let r = new Reactor();
  r.setEpollBackendWithClose(mockEpollCreate, mockEpollCtl, mockEpollWait, mockEpollClose);
  if (assertFalse(r.hasPersistentPoller()) != 0) return 1;
  if (assertEqual(r.persistentPollerFd(), -1) != 0) return 2;

  let t1 = r.executor.spawn(fakeTask, 0);
  let t2 = r.executor.spawn(fakeTask, 0);
  let id1 = r.registerInterest(10, 1, r.executor.waker(t1));
  let id2 = r.registerInterest(20, 1, r.executor.waker(t2));
  let _id1 = id1;

  // First poll creates the persistent epfd once and adds both fds; fd 10 wakes and is deleted.
  let w1 = r.pollEpollOnce(0);
  if (assertEqual(w1, 1) != 0) return 3;
  if (assertTrue(r.hasPersistentPoller()) != 0) return 4;
  if (assertEqual(r.persistentPollerFd(), 99) != 0) return 5;
  if (assertEqual(gCreateCount, 1) != 0) return 6;
  if (assertEqual(gCtlAddCount, 2) != 0) return 7;
  if (assertEqual(gCtlDelCount, 1) != 0) return 8;

  // Registering a new interest while persistent fd is active adds immediately.
  let t3 = r.executor.spawn(fakeTask, 0);
  let _id3 = r.registerInterest(30, 1, r.executor.waker(t3));
  if (assertEqual(gCtlAddCount, 3) != 0) return 9;

  // Cancelling id2 deletes immediately from persistent fd.
  r.cancelInterest(id2);
  if (assertEqual(gCtlDelCount, 2) != 0) return 10;

  // Second poll reuses the exact same epfd (gCreateCount remains 1).
  gNextReadyFd = 30;
  let w2 = r.pollEpollOnce(0);
  if (assertEqual(w2, 1) != 0) return 11;
  if (assertEqual(gCreateCount, 1) != 0) return 12;
  if (assertEqual(gWaitCount, 2) != 0) return 13;
  if (assertEqual(gCtlDelCount, 3) != 0) return 14;

  // Closing the poller calls closeFn once and resets state.
  r.closePoller();
  if (assertEqual(gCloseCount, 1) != 0) return 15;
  if (assertFalse(r.hasPersistentPoller()) != 0) return 16;
  if (assertEqual(r.persistentPollerFd(), -1) != 0) return 17;
  return 0;
}

export function test_datetime_nanosecond_precision(): i32 {
  arenaInit(16);
  try {
    // 1. Direct nanosecond construction & millisecond sync.
    let dt1 = DateTime.utc(2026, 12, 29, 14, 30, 45, 0, 123456789);
    if (assertEqual(dt1.nanosecond, 123456789) != 0) return 1;
    if (assertEqual(dt1.millisecond, 123) != 0) return 2;
    let isoNs = dt1.formatIso8601Nanos();
    if (!isoNs.equals("2026-12-29T14:30:45.123456789Z")) return 3;

    // 2. 1 ns difference distinguished by equals & compare.
    let dt2 = DateTime.utc(2026, 12, 29, 14, 30, 45, 0, 123456790);
    if (assertFalse(dt1.equals(dt2)) != 0) return 4;
    if (assertEqual(dt1.compare(dt2), -1) != 0) return 5;
    if (assertEqual(dt2.compare(dt1), 1) != 0) return 6;

    // 3. Round-trip via fromUnixNanos / toUnixNanos (positive & negative pre-1970).
    let unixNs = dt1.toUnixNanos();
    let rt1 = DateTime.fromUnixNanos(unixNs);
    if (!rt1.equals(dt1)) return 7;

    let pre1970 = DateTime.fromUnixNanos(-1 as i64);
    if (pre1970.year != 1969 || pre1970.month != 12 || pre1970.day != 31) return 8;
    if (pre1970.hour != 23 || pre1970.minute != 59 || pre1970.second != 59) return 9;
    if (assertEqual(pre1970.nanosecond, 999999999) != 0) return 10;
    if (assertEqual(pre1970.millisecond, 999) != 0) return 11;

    // 4. parseIso8601 with 3, 6, and 9 fractional digits + timezone offset preserving nanoseconds.
    let p3 = DateTime.parseIso8601("2026-12-29T14:30:45.123Z");
    if (assertEqual(p3.nanosecond, 123000000) != 0) return 12;
    let p6 = DateTime.parseIso8601("2026-12-29T14:30:45.123456Z");
    if (assertEqual(p6.nanosecond, 123456000) != 0) return 13;
    let p9 = DateTime.parseIso8601("2026-12-29T14:30:45.123456789+03:00");
    if (!p9.formatIso8601Nanos().equals("2026-12-29T11:30:45.123456789Z")) return 14;

    // 5. addSeconds/addDays/addMonths/addYears preserve nanosecond precision.
    if (assertEqual(dt1.addSeconds(15 as i64).nanosecond, 123456789) != 0) return 15;
    if (assertEqual(dt1.addDays(2 as i64).nanosecond, 123456789) != 0) return 16;
    if (assertEqual(dt1.addMonths(1).nanosecond, 123456789) != 0) return 17;
    if (assertEqual(dt1.addYears(1).nanosecond, 123456789) != 0) return 18;
    return 0;
  } catch (_e) {
    return 99;
  }
}

class MemOut implements OutputStream {
  buf: ByteBuffer;

  constructor(cap: isize = 4096) {
    this.buf = new ByteBuffer(cap);
  }

  write(data: u8*, len: usize): i32 throws Error {
    if (len == 0) return 0;
    this.buf.writeBytes(data, len as isize);
    return len as i32;
  }

  flush(): void throws Error {}
}

class ChunkedIn implements InputStream {
  buf: ByteBuffer;
  pos: isize;
  chunkSize: isize;
  chunksRead: i32;
  totalChunks: i32;

  constructor(buf: ByteBuffer, chunkSize: isize) {
    this.buf = buf;
    this.pos = 0;
    this.chunkSize = chunkSize;
    this.chunksRead = 0;
    if (buf.len <= 0) this.totalChunks = 0;
    else this.totalChunks = ((buf.len + chunkSize - 1) / chunkSize) as i32;
  }

  read(out: u8*, len: usize): i32 throws Error {
    let rem = this.buf.len - this.pos;
    if (rem <= 0 || len == 0) return 0;
    let take = rem;
    if (this.chunkSize < take) take = this.chunkSize;
    if ((len as isize) < take) take = len as isize;
    unsafe {
      copyBytes(out as usize, (this.buf.data as usize) + (this.pos as usize), take as usize);
    }
    this.pos += take;
    if (take > 0) this.chunksRead += 1;
    return take as i32;
  }
}

export function test_streaming_zstd_encoder_and_pull_decoder(): i32 {
  arenaInit(32);
  // Build >260 KiB spanning >2 full 128 KiB Zstd blocks (incompressible-ish mix + runs so blocks are non-trivial).
  let totalLen: isize = 270000;
  let payload = new ByteBuffer(totalLen);
  for (let i: i32 = 0; i < (totalLen as i32); i += 1) {
    let b = ((i * 7) + (i / 251)) & 0x7f;
    if ((i & 63) < 40) b = 65 + (i & 7);
    payload.writeByte(b);
  }

  try {
    // 1. Incremental ZstdEncoder -> MemOut -> ChunkedIn (256-byte chunks) -> pull-streaming ZstdDecoder.
    let zOut = new MemOut(16384);
    let zEnc = new ZstdEncoder(zOut);
    zEnc.write(payload.data, payload.len as usize);
    zEnc.finish();

    let zIn = new ChunkedIn(zOut.buf, 256);
    let zDec = new ZstdDecoder(zIn);
    let firstPtr: u8* = 0 as u8*;
    unsafe { firstPtr = alloc(1024) as u8*; }
    let firstN = zDec.read(firstPtr, 1024);
    if (firstN <= 0) return 1;
    if (zIn.chunksRead >= zIn.totalChunks) return 2;

    let restored = new ByteBuffer(totalLen);
    restored.writeBytes(firstPtr, firstN as isize);
    let rest = zDec.readAll();
    restored.writeBytes(rest.data, rest.len);
    if (restored.len != payload.len) return 3;
    unsafe {
      for (let i: isize = 0; i < payload.len; i += 1) {
        if (restored.data[i] != payload.data[i]) return 4;
      }
    }

    // 2. Empty input via ZstdEncoder round-trips cleanly.
    let emptyOut = new MemOut(64);
    let emptyEnc = new ZstdEncoder(emptyOut);
    emptyEnc.finish();
    let emptyDec = new ZstdDecoder(new ChunkedIn(emptyOut.buf, 16));
    let emptyGot = emptyDec.readAll();
    if (emptyGot.len != 0) return 5;

    // 3. Single-shot checksummed frame from zstdCompress() decodes via ZstdDecoder, and bad checksum rejects.
    let sample: String = "hello zstd streaming checksum verification hello zstd streaming!";
    let framed = zstdCompress(sample.data, sample.len);
    let decFramed = new ZstdDecoder(new ChunkedIn(framed, 16));
    let gotFramed = decFramed.readAll();
    if (!gotFramed.toView().equals(sample)) return 6;

    let badFramed = new ByteBuffer(framed.len);
    badFramed.writeBytes(framed.data, framed.len);
    unsafe {
      badFramed.data[badFramed.len - 1] = badFramed.data[badFramed.len - 1] ^ 0xFFu8;
    }
    let badThrew = false;
    try {
      let bd = new ZstdDecoder(new ChunkedIn(badFramed, 16));
      let _r = bd.readAll();
    } catch (e) {
      if (e.kind == ErrorKind.InvalidInput) badThrew = true;
    }
    if (!badThrew) return 7;

    return 0;
  } catch (_e) {
    return 99;
  }
}
