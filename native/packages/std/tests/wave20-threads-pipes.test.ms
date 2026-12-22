// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 20 verification: Command.cwd / setProcessIoBackend / stdoutPath / stderrPath,
// Thread wrapper (spawn/join/id/yieldNow/currentId), and TaskPool.startWorkers / joinWorkers.
import { ErrorKind } from "@modelscript/std/core/error";
import { arenaInit } from "@modelscript/std/mem/arena";
import { Atomic, TaskPool, Thread } from "@modelscript/std/sync";
import {
  Command,
  clearProcessHooks,
  clearProcessIoBackend,
  clearProcessOutputHook,
  setProcessIoBackend,
  setProcessOutputHook,
} from "@modelscript/std/sys/process";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { assertEqual, assertFalse, assertTrue } from "@modelscript/std/test/assert";

// Global state captured by mock `spawnIo` / `wait` hooks during process tests.
let gLastArgvCount: i32 = 0;
let gLastCwdLen: usize = 0;
let gLastOutLen: usize = 0;
let gLastErrLen: usize = 0;
let gLastCwdFirstByte: u8 = 0u8;
let gLastOutFirstByte: u8 = 0u8;
let gLastErrFirstByte: u8 = 0u8;
let gMockNextPid: i32 = 4321;
let gMockExitCode: i32 = 0;
let gMockWaitPidSeen: i32 = 0;
let gMockWaitReturn: i32 = 0;

function resetMockIoState(): void {
  gLastArgvCount = 0;
  gLastCwdLen = 0;
  gLastOutLen = 0;
  gLastErrLen = 0;
  gLastCwdFirstByte = 0u8;
  gLastOutFirstByte = 0u8;
  gLastErrFirstByte = 0u8;
  gMockNextPid = 4321;
  gMockExitCode = 0;
  gMockWaitPidSeen = 0;
  gMockWaitReturn = 0;
}

function mockSpawnIo(
  _pathPtr: usize,
  _pathLen: usize,
  _argvPtr: usize,
  argvCount: i32,
  cwdPtr: usize,
  cwdLen: usize,
  outPtr: usize,
  outLen: usize,
  errPtr: usize,
  errLen: usize
): i32 {
  gLastArgvCount = argvCount;
  gLastCwdLen = cwdLen;
  gLastOutLen = outLen;
  gLastErrLen = errLen;
  unsafe {
    gLastCwdFirstByte = (cwdPtr as u8*)[0] if (cwdPtr != 0 && cwdLen > 0) else 0u8;
    gLastOutFirstByte = (outPtr as u8*)[0] if (outPtr != 0 && outLen > 0) else 0u8;
    gLastErrFirstByte = (errPtr as u8*)[0] if (errPtr != 0 && errLen > 0) else 0u8;
  }
  return gMockNextPid;
}

function mockWaitIo(pid: i32, outStatusPtr: usize): i32 {
  gMockWaitPidSeen = pid;
  if (gMockWaitReturn < 0) return gMockWaitReturn;
  unsafe { (outStatusPtr as i32*)[0] = gMockExitCode; }
  return pid;
}

function priorityOutputHook(
  _pathPtr: usize,
  _pathLen: usize,
  _argvPtr: usize,
  argvCount: i32,
  outStdout: ByteBuffer,
  outStderr: ByteBuffer
): i32 {
  outStdout.writeView("hook:");
  outStdout.writeDecimalI32(argvCount);
  outStderr.writeView("err");
  return 0;
}

export function test_process_io_backend_and_cwd(): i32 {
  arenaInit(16);
  clearProcessHooks();
  resetMockIoState();

  // Default Command has null cwd.
  let cmd = new Command("/bin/ls").arg("-la");
  if (assertTrue(cmd.getCwd() == null) != 0) return 1;

  // Chained cwd / stdoutPath / stderrPath builders.
  let ret = cmd.cwd("/srv/app").stdoutPath("out.log").stderrPath("err.log");
  let wd = ret.getCwd();
  if (wd == null || !wd.equals("/srv/app")) return 2;

  // Unhooked output() still throws Unsupported (-ENOSYS).
  let errKind = 0;
  let errCode = 0;
  cmd.output() catch (e) {
    errKind = e.kind;
    errCode = e.code;
  };
  if (assertEqual(errKind, ErrorKind.Unsupported as i32) != 0) return 3;
  if (assertEqual(errCode, 38) != 0) return 4;

  // Unhooked spawn() still returns -38.
  if (assertEqual(cmd.spawn(), -38) != 0) return 5;

  // Install I/O backend without wait hook: output() fails with Unsupported.
  setProcessIoBackend(mockSpawnIo);
  errKind = 0;
  cmd.output() catch (e) { errKind = e.kind; };
  if (assertEqual(errKind, ErrorKind.Unsupported as i32) != 0) return 6;
  if (assertEqual(gLastArgvCount, 2) != 0) return 7;
  if (assertEqual(gLastCwdLen, 8 as usize) != 0) return 8;
  if (assertEqual(gLastCwdFirstByte as i32, 47) != 0) return 9; // '/'
  if (assertEqual(gLastOutLen, 7 as usize) != 0) return 10;
  if (assertEqual(gLastOutFirstByte as i32, 111) != 0) return 11; // 'o'
  if (assertEqual(gLastErrLen, 7 as usize) != 0) return 12;
  if (assertEqual(gLastErrFirstByte as i32, 101) != 0) return 13; // 'e'

  // Install I/O backend with wait hook: output() succeeds and passes exit code.
  gMockNextPid = 5678;
  gMockExitCode = 7;
  setProcessIoBackend(mockSpawnIo, mockWaitIo);
  let out = cmd.output() catch (e) { let _e = e; return 14; };
  if (assertEqual(out.status.code, 7) != 0) return 15;
  if (assertFalse(out.status.success()) != 0) return 16;
  if (assertEqual(gMockWaitPidSeen, 5678) != 0) return 17;
  if (assertTrue(out.stdout.equals("")) != 0) return 18;
  if (assertTrue(out.stderr.equals("")) != 0) return 19;

  // spawn() and status() also delegate to gIoSpawnHook when no basic spawn hook is set.
  resetMockIoState();
  gMockNextPid = 9012;
  gMockExitCode = 0;
  let st = cmd.status();
  if (assertTrue(st.success()) != 0) return 20;
  if (assertEqual(gMockWaitPidSeen, 9012) != 0) return 21;
  if (assertEqual(gLastCwdLen, 8 as usize) != 0) return 22;
  if (assertEqual(gLastOutLen, 0 as usize) != 0) return 23;
  if (assertEqual(gLastErrLen, 0 as usize) != 0) return 24;

  // -ENOSYS from spawnIo maps to ErrorKind.Unsupported.
  gMockNextPid = -38;
  errKind = 0;
  cmd.output() catch (e) { errKind = e.kind; };
  if (assertEqual(errKind, ErrorKind.Unsupported as i32) != 0) return 25;

  // Other negative errno (e.g. -2 ENOENT) maps to ErrorKind.Other with positive code.
  gMockNextPid = -2;
  errKind = 0;
  errCode = 0;
  cmd.output() catch (e) {
    errKind = e.kind;
    errCode = e.code;
  };
  if (assertEqual(errKind, ErrorKind.Other as i32) != 0) return 26;
  if (assertEqual(errCode, 2) != 0) return 27;

  // setProcessOutputHook takes precedence over setProcessIoBackend.
  gMockNextPid = 1111;
  setProcessOutputHook(priorityOutputHook);
  let out2 = cmd.output() catch (e) { let _e = e; return 28; };
  if (assertTrue(out2.status.success()) != 0) return 29;
  if (assertTrue(out2.stdout.equals("hook:2")) != 0) return 30;
  if (assertTrue(out2.stderr.equals("err")) != 0) return 31;

  // clearProcessOutputHook falls back to ioBackend; clearProcessIoBackend removes it.
  clearProcessOutputHook();
  gMockNextPid = 2222;
  gMockExitCode = 0;
  let out3 = cmd.output() catch (e) { let _e = e; return 32; };
  if (assertEqual(gMockWaitPidSeen, 2222) != 0) return 33;
  if (assertTrue(out3.status.success()) != 0) return 34;

  clearProcessIoBackend();
  errKind = 0;
  cmd.output() catch (e) { errKind = e.kind; };
  if (assertEqual(errKind, ErrorKind.Unsupported as i32) != 0) return 35;

  clearProcessHooks();
  return 0;
}

class ThreadWorkState {
  done: Atomic<i32>;
  seenTid: Atomic<i32>;

  constructor() {
    this.done = new Atomic<i32>(0);
    this.seenTid = new Atomic<i32>(-1);
  }
}

function sampleThreadWorker(arg: usize): void {
  let st: ThreadWorkState;
  unsafe { st = arg as ThreadWorkState; }
  st.seenTid.store(Thread.currentId());
  st.done.store(42);
}

export function test_thread_api(): i32 {
  arenaInit(16);

  // Main thread ID is 0 and yieldNow() is safe.
  if (assertEqual(Thread.currentId(), 0) != 0) return 1;
  Thread.yieldNow();

  // Invalid / non-positive IDs normalize to -1 and cannot be joined.
  let bad0 = new Thread(0);
  if (assertEqual(bad0.id(), -1) != 0) return 2;
  if (assertEqual(bad0.join(), -1) != 0) return 3;
  let badNeg = new Thread(-7);
  if (assertEqual(badNeg.id(), -1) != 0) return 4;
  if (assertEqual(badNeg.join(), -1) != 0) return 5;

  // Spawn works on threaded targets (id > 0, join == 0, repeat join == -1)
  // and falls back gracefully on single-threaded WASI (id == -1, join == -1).
  let st = new ThreadWorkState();
  let t = Thread.spawn(sampleThreadWorker, st as usize);
  if (t.id() > 0) {
    if (assertEqual(t.join(), 0) != 0) return 6;
    if (assertEqual(t.join(), -1) != 0) return 7;
    if (assertEqual(st.done.load(), 42) != 0) return 8;
    if (assertEqual(st.seenTid.load(), t.id()) != 0) return 9;
  } else {
    if (assertEqual(t.id(), -1) != 0) return 10;
    if (assertEqual(t.join(), -1) != 0) return 11;
  }
  return 0;
}

class PoolAtomicState {
  count: Atomic<i32>;
  sum: Atomic<i32>;

  constructor() {
    this.count = new Atomic<i32>(0);
    this.sum = new Atomic<i32>(0);
  }
}

function addTenAtomic(ctx: usize): void {
  let st: PoolAtomicState;
  unsafe { st = ctx as PoolAtomicState; }
  st.sum.fetchAdd(10);
  st.count.fetchAdd(1);
}

export function test_task_pool_workers(): i32 {
  arenaInit(16);

  let pool = new TaskPool(2);
  let st = new PoolAtomicState();
  if (assertTrue(pool.submit(addTenAtomic, st as usize)) != 0) return 1;
  if (assertTrue(pool.submit(addTenAtomic, st as usize)) != 0) return 2;
  if (assertTrue(pool.submit(addTenAtomic, st as usize)) != 0) return 3;

  // Starts native workers where supported, or cooperatively drains and returns 0.
  let started = pool.startWorkers();
  if (assertTrue(started >= 0) != 0) return 4;
  if (assertTrue(started <= 2) != 0) return 5;

  // Calling startWorkers() a second time is idempotent.
  if (assertEqual(pool.startWorkers(), started) != 0) return 6;

  // Submit one more task while workers are active (or before joinWorkers() fallback drain).
  if (assertTrue(pool.submit(addTenAtomic, st as usize)) != 0) return 7;

  pool.joinWorkers();
  if (assertTrue(pool.isShutdown()) != 0) return 8;
  if (assertEqual(pool.pending(), 0 as isize) != 0) return 9;
  if (assertEqual(pool.completed(), 4 as i64) != 0) return 10;
  if (assertEqual(st.count.load(), 4) != 0) return 11;
  if (assertEqual(st.sum.load(), 40) != 0) return 12;

  // Submitting after joinWorkers() is rejected.
  if (assertFalse(pool.submit(addTenAtomic, st as usize)) != 0) return 13;
  return 0;
}
