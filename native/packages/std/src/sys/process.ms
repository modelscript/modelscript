// SPDX-License-Identifier: AGPL-3.0-or-later
// Portable subprocess builder (`@modelscript/std/sys/process`).
//
// WASI Preview 1 and freestanding targets lack process spawning, so `spawn()` / `status()`
// return `-38` (`-ENOSYS`) by default without pulling POSIX-only imports into WASM builds.
// POSIX callers (or deterministic unit tests) install host implementations via `setProcessHooks`.
import { scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { Vector } from "@modelscript/std/coll/vector";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";

const ERR_ENOSYS: i32 = 38;

let gSpawnHook: ((usize, usize, usize, i32) => i32)? = null;
let gWaitHook: ((i32, usize) => i32)? = null;

function invokeSpawnHook(
  fn: (usize, usize, usize, i32) => i32,
  pathPtr: usize,
  pathLen: usize,
  argvPtr: usize,
  argvCount: i32
): i32 {
  return fn(pathPtr, pathLen, argvPtr, argvCount);
}

function invokeWaitHook(fn: (i32, usize) => i32, pid: i32, outStatusPtr: usize): i32 {
  return fn(pid, outStatusPtr);
}

// Installs spawn/wait backend hooks matching the POSIX PAL contract:
// `spawn(pathPtr, pathLen, argvPtr, argvCount)` where `argvPtr` holds `argvCount` contiguous
// 8-byte `(ptr: u32, len: u32)` pairs (entry 0 is the program name), returning child PID or `-errno`.
// `wait(pid, outStatusPtr)` writes the normalized `i32` exit code to `outStatusPtr`, returning PID or `-errno`.
export function setProcessHooks(
  spawnFn: (usize, usize, usize, i32) => i32,
  waitFn: (i32, usize) => i32
): void {
  gSpawnHook = spawnFn;
  gWaitHook = waitFn;
}

export function clearProcessHooks(): void {
  gSpawnHook = null;
  gWaitHook = null;
}

export struct ExitStatus {
  code: i32;

  success(): bool {
    return this.code == 0;
  }
}

function needsQuoting(s: String): bool {
  if (s.len == 0) return true;
  let i: isize = 0;
  while (i < s.len) {
    let b = s.data[i];
    if (b == 32u8 || b == 9u8 || b == 34u8 || b == 10u8 || b == 13u8) return true;
    i += 1;
  }
  return false;
}

function appendQuoted(buf: ByteBuffer, s: String): void {
  if (!needsQuoting(s)) {
    buf.writeView(s);
    return;
  }
  buf.writeByte(34); // '"'
  let i: isize = 0;
  while (i < s.len) {
    let b = s.data[i];
    if (b == 34u8 || b == 92u8) {
      buf.writeByte(92); // '\\'
    }
    buf.writeByte(b as i32);
    i += 1;
  }
  buf.writeByte(34); // '"'
}

export class Command {
  program: String;
  args: Vector<String>;

  constructor(program: String) {
    this.program = program;
    this.args = new Vector<String>(8);
  }

  arg(value: String): Command {
    this.args.push(value);
    return this;
  }

  argCount(): isize {
    return this.args.len;
  }

  getProgram(): String {
    return this.program;
  }

  formatCommandLine(): String {
    let buf = new ByteBuffer(64);
    appendQuoted(buf, this.program);
    let i: isize = 0;
    while (i < this.args.len) {
      buf.writeByte(32);
      appendQuoted(buf, this.args.get(i));
      i += 1;
    }
    return buf.toView();
  }

  // Spawns the command via the installed process hook, passing `argv` as `(ptr: u32, len: u32)` pairs
  // with `argv[0] = this.program`. Returns child PID (`> 0`) or `-errno` (`-38` when unsupported).
  @alloc(ManualScratch)
  spawn(): i32 {
    let hook = gSpawnHook;
    if (hook == null) return -ERR_ENOSYS;
    let argvCount = (1 as isize) + this.args.len;
    let mark = scratchMark();
    let argvBuf = scratchAlloc((argvCount as usize) * 8);
    let slots = argvBuf as u32*;
    slots[0] = (this.program.data as usize) as u32;
    slots[1] = (this.program.len as usize) as u32;
    let i: isize = 0;
    while (i < this.args.len) {
      let a = this.args.get(i);
      let base = (i + 1) * 2;
      slots[base] = (a.data as usize) as u32;
      slots[base + 1] = (a.len as usize) as u32;
      i += 1;
    }
    let pid = invokeSpawnHook(hook, this.program.data as usize, this.program.len as usize, argvBuf, argvCount as i32);
    scratchReset(mark);
    return pid;
  }

  // Spawns the command and waits for completion. Returns `ExitStatus { code: -38 }` when unsupported.
  @alloc(ManualScratch)
  status(): ExitStatus {
    let pid = this.spawn();
    if (pid < 0) return ExitStatus { code: pid };
    let waitFn = gWaitHook;
    if (waitFn == null) return ExitStatus { code: -ERR_ENOSYS };
    let mark = scratchMark();
    let statusPtr = scratchAlloc(4);
    (statusPtr as i32*)[0] = 0;
    let waited = invokeWaitHook(waitFn, pid, statusPtr);
    let code = (statusPtr as i32*)[0];
    scratchReset(mark);
    if (waited < 0) return ExitStatus { code: waited };
    return ExitStatus { code: code };
  }
}
