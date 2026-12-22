// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 2: Deeper @modelscript/std 1.0 tests — unified Allocator across collections,
// vstd-style contracts, Reactor OS poll hook, Process Command builder, HTTP client helpers,
// and Unicode UCD predicates & multi-script case folding.
import { BTreeMap } from "@modelscript/std/coll/btree-map";
import { HashMap } from "@modelscript/std/coll/hash-map";
import { clampIndex, Vector } from "@modelscript/std/coll/vector";
import { paddedBlockLen } from "@modelscript/std/crypto";
import { buildHttpRequest, parseHttpResponse } from "@modelscript/std/http";
import { nd1InBounds, nd1Index, nd2Index } from "@modelscript/std/math/ndview";
import { CountingAllocator, HeapAllocator, ScratchAllocator } from "@modelscript/std/mem";
import { arenaInit, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { alignUpUsize, compareBytes, isValidSliceRange } from "@modelscript/std/mem/bytes";
import { INTEREST_READ, Reactor } from "@modelscript/std/sync/reactor";
import { clearProcessHooks, Command, ExitStatus, setProcessHooks } from "@modelscript/std/sys/process";
import {
  equalsIgnoreCaseUtf8,
  isUnicodeAlphanumeric,
  isUnicodeAlphabetic,
  isUnicodeLowercase,
  isUnicodeNumeric,
  isUnicodeUppercase,
  isUnicodeWhitespace,
  toLowerCodepoint,
  toLowerUtf8,
  toUpperCodepoint,
  toUpperUtf8,
} from "@modelscript/std/text";
import { String } from "@modelscript/std/text/string";

export function test_allocator_vector_zero_leak(): i32 {
  arenaInit(16);
  let inner = new HeapAllocator();
  let counting = new CountingAllocator(inner);
  let v = Vector<i32>.withAllocator(counting, 8);
  for (let i = 0; i < 100; i += 1) {
    v.push(i * 3);
  }
  if (v.len != 100) return 1;
  if (v.get(0) != 0 || v.get(99) != 297) return 2;
  if (counting.allocCount < 2) return 3; // must have grown at least once
  v.free();
  if (counting.allocCount != counting.freeCount) return 4;
  return 0;
}

export function test_allocator_hashmap_zero_leak(): i32 {
  arenaInit(16);
  let inner = new HeapAllocator();
  let counting = new CountingAllocator(inner);
  let m = HashMap<i64, i64>.withAllocator(counting, 8);
  for (let i: i64 = 0; i < 60; i += 1) {
    m.put(i, i * i);
  }
  if (m.len != 60) return 1;
  let got = m.get(9 as i64);
  if (got == null || got != (81 as i64)) return 2;
  if (counting.allocCount < 6) return 3; // 3 arrays initially + rehashes
  m.free();
  if (counting.allocCount != counting.freeCount) return 4;
  return 0;
}

export function test_allocator_btreemap_zero_leak(): i32 {
  arenaInit(16);
  let inner = new HeapAllocator();
  let counting = new CountingAllocator(inner);
  let bt = BTreeMap<i64, i64>.withAllocator(counting);
  for (let i: i64 = 0; i < 80; i += 1) {
    bt.set(i, i + 1000);
  }
  if (bt.len() != 80) return 1;
  let got = bt.get(42 as i64);
  if (got == null || got != (1042 as i64)) return 2;
  if (counting.allocCount == 0) return 3;
  bt.free();
  if (counting.allocCount != counting.freeCount) return 4;

  // Also test withHeap()
  let bh = BTreeMap<i64, i64>.withHeap();
  for (let i: i64 = 0; i < 40; i += 1) bh.set(i, i * 2);
  if (bh.len() != 40) return 5;
  bh.free();
  return 0;
}

@alloc(ManualScratch)
export function test_scratch_allocator(): i32 {
  arenaInit(16);
  let mark = scratchMark();
  let sa = new ScratchAllocator();
  let p = sa.allocate(64);
  if (p == 0) { scratchReset(mark); return 1; }
  sa.free(p);
  scratchReset(mark);
  return 0;
}

export function test_vstd_contracts(): i32 {
  arenaInit(16);
  if (alignUpUsize(0, 8) != 0) return 1;
  if (alignUpUsize(1, 8) != 8) return 2;
  if (alignUpUsize(16, 8) != 16) return 3;
  if (alignUpUsize(17, 16) != 32) return 4;
  if (!isValidSliceRange(10, 2, 7)) return 5;
  if (isValidSliceRange(10, 7, 2)) return 6;
  if (isValidSliceRange(10, 0, 11)) return 7;
  let a = "abc" as u8*;
  let b = "abd" as u8*;
  if (compareBytes(a as usize, 3, b as usize, 3) != -1) return 8;
  if (compareBytes(b as usize, 3, a as usize, 3) != 1) return 9;
  if (compareBytes(a as usize, 3, a as usize, 3) != 0) return 10;

  if (!nd1InBounds(10, 0) || !nd1InBounds(10, 9) || nd1InBounds(10, 10) || nd1InBounds(10, -1)) return 11;
  if (nd1Index(4, 3, 2) != 10) return 12;
  if (nd2Index(1, 2, 5, 3, 1) != 14) return 13;

  let v = new Vector<i32>(16);
  v.push(1);
  v.push(2);
  if (v.remainingCapacity() != 14) return 14;
  if (clampIndex(-5, 10) != 0) return 15;
  if (clampIndex(99, 10) != 9) return 16;
  if (clampIndex(4, 10) != 4) return 17;

  if (paddedBlockLen(0, 16) != 0) return 18;
  if (paddedBlockLen(1, 16) != 16) return 19;
  if (paddedBlockLen(16, 16) != 16) return 20;
  if (paddedBlockLen(17, 16) != 32) return 21;
  return 0;
}

let gMockPollCalls: i32 = 0;

function mockPollReady(fd: i32, events: i32, timeoutNs: u64): i32 {
  let _t = timeoutNs;
  gMockPollCalls += 1;
  if (fd == 42 && (events & INTEREST_READ) != 0) return INTEREST_READ;
  return 0;
}

function mockPollTask(ctx: usize): bool {
  let _c = ctx;
  return true;
}

export function test_reactor_poll_os(): i32 {
  arenaInit(16);
  gMockPollCalls = 0;
  let r = new Reactor();
  r.setFakeNowNs(1000 as u64);
  r.setPollBackend(mockPollReady);
  let t1 = r.executor.spawn(mockPollTask, 0 as usize);
  let w1 = r.executor.waker(t1);
  let _id1 = r.registerInterest(42, INTEREST_READ, w1);
  let woken = r.pollOs(0 as u64);
  if (woken != 1) return 1;
  if (gMockPollCalls != 1) return 2;
  let _ran = r.pollOnce(0 as u64);
  if (gMockPollCalls != 2) return 3;
  return 0;
}

let gSpawnSeenCount: i32 = 0;

function mockSpawn(pathPtr: usize, pathLen: i32, argvPtr: usize, argvCount: i32): i32 {
  let _pp = pathPtr;
  let _pl = pathLen;
  let _ap = argvPtr;
  gSpawnSeenCount = argvCount;
  return 1234;
}

function mockWait(pid: i32, outStatusPtr: usize): i32 {
  if (pid != 1234) return -10;
  unsafe { (outStatusPtr as i32*)[0] = 0; }
  return pid;
}

export function test_process_command(): i32 {
  arenaInit(16);
  clearProcessHooks();
  let cmd = new Command(String.fromCString("/bin/echo" as usize));
  cmd.arg(String.fromCString("hello world" as usize)).arg(String.fromCString("x" as usize));
  if (cmd.argCount() != 2) return 1;
  let line = cmd.formatCommandLine();
  if (line.len == 0) return 2;
  // Unhooked returns -ENOSYS (-38)
  if (cmd.spawn() != -38) return 3;
  let st0 = cmd.status();
  if (st0.success()) return 4;

  // Hooked lifecycle
  setProcessHooks(mockSpawn, mockWait);
  let st1 = cmd.status();
  clearProcessHooks();
  if (!st1.success()) return 5;
  if (gSpawnSeenCount != 3) return 6; // program + 2 args
  let ok = ExitStatus { code: 0 };
  let bad = ExitStatus { code: 2 };
  if (!ok.success() || bad.success()) return 7;
  return 0;
}

export function test_http_client_helpers(): i32 {
  arenaInit(16);
  let req = buildHttpRequest(
    String.fromCString("GET" as usize),
    String.fromCString("example.com" as usize),
    String.fromCString("/api/v1" as usize),
    String.fromCString("" as usize),
    String.fromCString("" as usize)
  ) catch (e) { let _e = e; return 1; };
  if (req.find(String.fromCString("GET /api/v1 HTTP/1.1\r\n" as usize)) != 0) return 2;
  if (req.find(String.fromCString("Host: example.com\r\n" as usize)) < 0) return 3;

  // CRLF injection MUST be rejected
  let rejected = false;
  let _bad = buildHttpRequest(
    String.fromCString("GET" as usize),
    String.fromCString("example.com\r\nX-Evil: 1" as usize),
    String.fromCString("/" as usize),
    String.fromCString("" as usize),
    String.fromCString("" as usize)
  ) catch (e) { let _e = e; rejected = true; };
  if (!rejected) return 4;

  // Parse Content-Length response
  let rawResp = String.fromCString("HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhello" as usize);
  let resp = parseHttpResponse(rawResp) catch (e) { let _e = e; return 5; };
  if (resp.statusCode != 200) return 6;
  if (!resp.body.equals(String.fromCString("hello" as usize))) return 7;
  return 0;
}

export function test_unicode_ucd_and_case_folding(): i32 {
  arenaInit(16);
  // Latin-1, Greek, Cyrillic, Arabic, CJK predicates
  if (!isUnicodeAlphabetic(0x00C9)) return 1;   // É
  if (!isUnicodeUppercase(0x00C9)) return 2;
  if (!isUnicodeLowercase(0x00E9)) return 3;    // é
  if (!isUnicodeAlphabetic(0x03A9)) return 4;   // Ω
  if (!isUnicodeAlphabetic(0x0416)) return 5;   // Ж
  if (!isUnicodeAlphabetic(0x0645)) return 6;   // Arabic م
  if (!isUnicodeNumeric(0x0665)) return 7;      // Arabic-Indic digit ٥
  if (!isUnicodeAlphanumeric(0x0665)) return 8;
  if (!isUnicodeAlphabetic(0x4E2D)) return 9;   // CJK 中
  if (!isUnicodeWhitespace(0x00A0)) return 10;  // NBSP
  if (!isUnicodeWhitespace(0x3000)) return 11;  // Ideographic space
  if (isUnicodeWhitespace(0x0041)) return 12;

  // Codepoint case folding
  if (toLowerCodepoint(0x00C9) != 0x00E9) return 13; // É -> é
  if (toUpperCodepoint(0x00E9) != 0x00C9) return 14; // é -> É
  if (toLowerCodepoint(0x03A9) != 0x03C9) return 15; // Ω -> ω
  if (toUpperCodepoint(0x03C2) != 0x03A3) return 16; // ς -> Σ
  if (toLowerCodepoint(0x0416) != 0x0436) return 17; // Ж -> ж
  if (toUpperCodepoint(0x044F) != 0x042F) return 18; // я -> Я
  if (toUpperCodepoint(0x0451) != 0x0401) return 19; // ё -> Ё

  // UTF-8 string case folding
  let upper = String.fromCString("CAFÉ Ω Ж" as usize);
  let lower = String.fromCString("café ω ж" as usize);
  if (!toLowerUtf8(upper).equals(lower)) return 20;
  if (!toUpperUtf8(lower).equals(upper)) return 21;
  if (!equalsIgnoreCaseUtf8(upper, lower)) return 22;
  return 0;
}
