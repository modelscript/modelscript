// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 25 regression tests:
// - Mixed-tier RC safety (`RC_MAGIC_TAG` guards `rcRetain`/`rcRelease` on arena-allocated `Vector<T>` fields)
// - Normal RC alloc/retain/release/dtor cycle preserved with `RC_MAGIC_TAG`
// - Anonymous pipe output capture via `Command.output()` & `Command.outputWithInput()`
import { Vector } from "@modelscript/std/coll/vector";
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { arenaInit } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import {
  rcAllocDtor,
  rcHasDtor,
  rcRelease,
  rcRetain,
  rcSetRawDtor,
  rcStrongCount,
} from "@modelscript/std/mem/rc";
import {
  Command,
  clearProcessPipedBackend,
  setProcessPipedBackend,
} from "@modelscript/std/sys/process";
import { assertEqual } from "@modelscript/std/test/assert";
import { String } from "@modelscript/std/text/string";

// Reproduces the exact Wave 3 class-with-4-Vector-fields layout that previously crashed
// when the generated constructor called `rcRetain` on arena-allocated `Vector<T>` fields.
class VecHolder {
  name: String;
  transitions: Vector<i64>;
  typeIndices: Vector<u8>;
  utcOffsetsSec: Vector<i32>;
  isDstFlags: Vector<bool>;

  constructor(
    name: String,
    transitions: Vector<i64>,
    typeIndices: Vector<u8>,
    utcOffsetsSec: Vector<i32>,
    isDstFlags: Vector<bool>,
  ) {
    this.name = name;
    this.transitions = transitions;
    this.typeIndices = typeIndices;
    this.utcOffsetsSec = utcOffsetsSec;
    this.isDstFlags = isDstFlags;
  }

  static make(name: String): VecHolder throws Error {
    let t = new Vector<i64>(2);
    t.push(1000 as i64);
    t.push(2000 as i64);
    let idx = new Vector<u8>(2);
    idx.push(1u8);
    idx.push(0u8);
    let offs = new Vector<i32>(2);
    offs.push(0);
    offs.push(3600);
    let dst = new Vector<bool>(2);
    dst.push(false);
    dst.push(true);
    return new VecHolder(name, t, idx, offs, dst);
  }
}

let gDtorCount: i32 = 0;

function onDtor(_ptr: usize): i32 {
  gDtorCount += 1;
  return 0;
}

export function test_rc_magic_tag_guards_arena_vectors_and_keeps_rc_working(): i32 {
  arenaInit(16);
  // 1. Mixed-tier class holding 4 arena Vectors must not corrupt headers or trap on drop.
  try {
    let h = VecHolder.make("Test/Holder");
    if (!h.name.equals("Test/Holder")) return 1;
    if (assertEqual(h.transitions.len as i32, 2) != 0) return 2;
    if (assertEqual(h.utcOffsetsSec.getUnchecked(1), 3600) != 0) return 3;
    if (!h.isDstFlags.getUnchecked(1)) return 4;
  } catch (_e) {
    return 99;
  }

  // 2. Genuine RC allocation keeps retain/release/dtor semantics intact.
  gDtorCount = 0;
  let p = rcAllocDtor(16, 0);
  if (p == 0) return 5;
  if (assertEqual(rcStrongCount(p), 1) != 0) return 6;
  rcSetRawDtor(p, fnAddr(onDtor) as usize);
  if (!rcHasDtor(p)) return 7;
  rcRetain(p);
  if (assertEqual(rcStrongCount(p), 2) != 0) return 8;
  rcRelease(p);
  if (assertEqual(rcStrongCount(p), 1) != 0) return 9;
  if (assertEqual(gDtorCount, 0) != 0) return 10;
  rcRelease(p);
  if (assertEqual(gDtorCount, 1) != 0) return 11;

  // 3. Direct rcRetain/rcRelease on a non-RC pointer (arena vector) is a safe no-op.
  let v = new Vector<i32>(4);
  v.push(7);
  v.push(9);
  rcRetain(v as usize);
  rcRelease(v as usize);
  if (assertEqual(v.getUnchecked(0), 7) != 0) return 12;
  if (assertEqual(v.getUnchecked(1), 9) != 0) return 13;

  return 0;
}

let gStdinClosed: bool = false;
let gCapturedStdin: String = "";
let gOutPos: isize = 0;
let gErrPos: isize = 0;
let gFakeOut: String = "";
let gFakeErr: String = "";
let gClosedFds: i32 = 0;

function fakeSpawnPiped(
  _pathPtr: usize,
  _pathLen: usize,
  _argvPtr: usize,
  _argvCount: i32,
  _cwdPtr: usize,
  _cwdLen: usize,
  outFdsPtr: usize,
): i32 {
  gStdinClosed = false;
  gCapturedStdin = "";
  gOutPos = 0;
  gErrPos = 0;
  gClosedFds = 0;
  unsafe {
    let fds = outFdsPtr as i32*;
    fds[0] = 100; // stdin write end
    fds[1] = 101; // stdout read end
    fds[2] = 102; // stderr read end
  }
  return 4242;
}

function fakePipeWrite(fd: i32, ptr: usize, len: usize): i32 {
  if (fd != 100) return -1;
  gCapturedStdin = String.new(ptr, len as isize);
  gFakeOut = "echo:" + gCapturedStdin;
  gFakeErr = "warn";
  return len as i32;
}

function fakePipeRead(fd: i32, ptr: usize, len: usize): i32 {
  let empty: String = "";
  let src = gFakeOut if fd == 101 else (gFakeErr if fd == 102 else empty);
  let pos = gOutPos if fd == 101 else gErrPos;
  let rem = src.len - pos;
  if (rem <= 0) return 0;
  let take = rem;
  if ((len as isize) < take) take = len as isize;
  copyBytes(ptr, (src.data as usize) + (pos as usize), take as usize);
  if (fd == 101) gOutPos += take;
  else if (fd == 102) gErrPos += take;
  return take as i32;
}

function fakePipeClose(fd: i32): i32 {
  if (fd == 100) gStdinClosed = true;
  gClosedFds += 1;
  return 0;
}

function fakeWait(_pid: i32, outStatusPtr: usize): i32 {
  unsafe {
    (outStatusPtr as i32*)[0] = 0;
  }
  return 4242;
}

function fakeTryWait(pid: i32, outStatusPtr: usize): i32 {
  return fakeWait(pid, outStatusPtr);
}

function fakeKill(_pid: i32, _sig: i32): i32 {
  return 0;
}

export function test_command_output_anonymous_pipes(): i32 {
  arenaInit(16);
  setProcessPipedBackend(
    fakeSpawnPiped,
    fakePipeRead,
    fakePipeWrite,
    fakePipeClose,
    fakeWait,
    fakeTryWait,
    fakeKill,
  );

  try {
    // 1. outputWithInput writes stdin, closes stdin, drains stdout/stderr, closes fds.
    let cmd1 = new Command("cat");
    let res1 = cmd1.outputWithInput("hello pipe");
    if (assertEqual(res1.status.code, 0) != 0) {
      clearProcessPipedBackend();
      return 1;
    }
    if (!gStdinClosed) {
      clearProcessPipedBackend();
      return 2;
    }
    if (!res1.stdout.equals("echo:hello pipe")) {
      clearProcessPipedBackend();
      return 3;
    }
    if (!res1.stderr.equals("warn")) {
      clearProcessPipedBackend();
      return 4;
    }
    if (assertEqual(gClosedFds, 3) != 0) {
      clearProcessPipedBackend();
      return 5;
    }

    // 2. output() automatically delegates to anonymous pipes when piped backend is installed.
    gFakeOut = "pipe-stdout";
    gFakeErr = "pipe-stderr";
    let cmd2 = new Command("echo");
    let res2 = cmd2.output();
    clearProcessPipedBackend();
    if (assertEqual(res2.status.code, 0) != 0) return 6;
    if (!res2.stdout.equals("pipe-stdout")) return 7;
    if (!res2.stderr.equals("pipe-stderr")) return 8;
    return 0;
  } catch (_e) {
    clearProcessPipedBackend();
    return 99;
  }
}
