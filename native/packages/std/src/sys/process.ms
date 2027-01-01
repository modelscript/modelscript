// SPDX-License-Identifier: AGPL-3.0-or-later
// Portable subprocess builder (`@modelscript/std/sys/process`).
//
// WASI Preview 1 and freestanding targets lack process spawning, so `spawn()` / `status()`
// return `-38` (`-ENOSYS`) by default without pulling POSIX-only imports into WASM builds.
// POSIX callers (or deterministic unit tests) install host implementations via `setProcessHooks`.
import { Closeable } from "@modelscript/std/core/closeable";
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { Vector } from "@modelscript/std/coll/vector";
import {
  palProcessClosePipe,
  palProcessKill,
  palProcessReadPipe,
  palProcessSpawn,
  palProcessSpawnIo,
  palProcessSpawnPiped,
  palProcessTryWait,
  palProcessWait,
  palProcessWritePipe,
} from "@modelscript/std/sys/pal/process";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";

const ERR_ENOSYS: i32 = 38;

let gSpawnHook: ((usize, usize, usize, i32) => i32)? = null;
let gWaitHook: ((i32, usize) => i32)? = null;
let gOutputHook: ((usize, usize, usize, i32, ByteBuffer, ByteBuffer) => i32)? = null;
let gIoSpawnHook: ((usize, usize, usize, i32, usize, usize, usize, usize, usize, usize) => i32)? = null;
let gPipedSpawnHook: ((usize, usize, usize, i32, usize, usize, usize) => i32)? = null;
let gPipeReadHook: ((i32, usize, usize) => i32)? = null;
let gPipeWriteHook: ((i32, usize, usize) => i32)? = null;
let gPipeCloseHook: ((i32) => i32)? = null;
let gTryWaitHook: ((i32, usize) => i32)? = null;
let gKillHook: ((i32, i32) => i32)? = null;

function invokePipedSpawnHook(
  fn: (usize, usize, usize, i32, usize, usize, usize) => i32,
  pathPtr: usize,
  pathLen: usize,
  argvPtr: usize,
  argvCount: i32,
  cwdPtr: usize,
  cwdLen: usize,
  outFdsPtr: usize
): i32 {
  return fn(pathPtr, pathLen, argvPtr, argvCount, cwdPtr, cwdLen, outFdsPtr);
}

function invokePipeIoHook(fn: (i32, usize, usize) => i32, fd: i32, ptr: usize, len: usize): i32 {
  return fn(fd, ptr, len);
}

function invokePipeCloseHook(fn: (i32) => i32, fd: i32): i32 {
  return fn(fd);
}

function invokeKillHook(fn: (i32, i32) => i32, pid: i32, sig: i32): i32 {
  return fn(pid, sig);
}

function invokeSpawnHook(
  fn: (usize, usize, usize, i32) => i32,
  pathPtr: usize,
  pathLen: usize,
  argvPtr: usize,
  argvCount: i32
): i32 {
  return fn(pathPtr, pathLen, argvPtr, argvCount);
}

function invokeIoSpawnHook(
  fn: (usize, usize, usize, i32, usize, usize, usize, usize, usize, usize) => i32,
  pathPtr: usize,
  pathLen: usize,
  argvPtr: usize,
  argvCount: i32,
  cwdPtr: usize,
  cwdLen: usize,
  outPtr: usize,
  outLen: usize,
  errPtr: usize,
  errLen: usize
): i32 {
  return fn(pathPtr, pathLen, argvPtr, argvCount, cwdPtr, cwdLen, outPtr, outLen, errPtr, errLen);
}

function invokeWaitHook(fn: (i32, usize) => i32, pid: i32, outStatusPtr: usize): i32 {
  return fn(pid, outStatusPtr);
}

function invokeOutputHook(
  fn: (usize, usize, usize, i32, ByteBuffer, ByteBuffer) => i32,
  pathPtr: usize,
  pathLen: usize,
  argvPtr: usize,
  argvCount: i32,
  outStdout: ByteBuffer,
  outStderr: ByteBuffer
): i32 {
  return fn(pathPtr, pathLen, argvPtr, argvCount, outStdout, outStderr);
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

// Installs an optional POSIX spawn-with-I/O backend matching `ms_posix_spawn_io`:
// `spawnIo(pathPtr, pathLen, argvPtr, argvCount, cwdPtr, cwdLen, outPtr, outLen, errPtr, errLen)`
// returning child PID (`> 0`) or `-errno` (e.g. `-38` / `-ENOSYS` when unsupported).
// Note: `sys/process.ms` deliberately avoids importing `@external("env", "ms_posix_spawn_io")`
// directly so WASI builds never acquire extra imports; POSIX hosts install `spawnProcessIo`
// (from `@modelscript/std/sys/pal/posix`) and `waitProcess` here.
export function setProcessIoBackend(
  spawnIoFn: (usize, usize, usize, i32, usize, usize, usize, usize, usize, usize) => i32,
  waitFn: ((i32, usize) => i32)? = null
): void {
  gIoSpawnHook = spawnIoFn;
  if (waitFn != null) gWaitHook = waitFn;
}

export function clearProcessIoBackend(): void {
  gIoSpawnHook = null;
}

export function setProcessPipedBackend(
  spawnPipedFn: (usize, usize, usize, i32, usize, usize, usize) => i32,
  readFdFn: (i32, usize, usize) => i32,
  writeFdFn: (i32, usize, usize) => i32,
  closeFdFn: (i32) => i32,
  waitFn: (i32, usize) => i32,
  tryWaitFn: (i32, usize) => i32,
  killFn: (i32, i32) => i32
): void {
  gPipedSpawnHook = spawnPipedFn;
  gPipeReadHook = readFdFn;
  gPipeWriteHook = writeFdFn;
  gPipeCloseHook = closeFdFn;
  gWaitHook = waitFn;
  gTryWaitHook = tryWaitFn;
  gKillHook = killFn;
}

export function clearProcessPipedBackend(): void {
  gPipedSpawnHook = null;
  gPipeReadHook = null;
  gPipeWriteHook = null;
  gPipeCloseHook = null;
  gTryWaitHook = null;
  gKillHook = null;
}

// Installs an optional output-capture hook used by `Command.output()`.
export function setProcessOutputHook(
  outputFn: (usize, usize, usize, i32, ByteBuffer, ByteBuffer) => i32
): void {
  gOutputHook = outputFn;
}

export function clearProcessOutputHook(): void {
  gOutputHook = null;
}

export function clearProcessHooks(): void {
  gSpawnHook = null;
  gWaitHook = null;
  gOutputHook = null;
  gIoSpawnHook = null;
}

export struct ExitStatus {
  code: i32;

  success(): bool {
    return this.code == 0;
  }
}

export struct CommandOutput {
  status: ExitStatus;
  stdout: String;
  stderr: String;
}

function needsQuoting(s: String): bool {
  if (s.len == 0) return true;
  let i: isize = 0;
  while (i < s.len) {
    let b: u8 = 0u8;
    unsafe {
      b = s.data[i];
    }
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
    let b: u8 = 0u8;
    unsafe {
      b = s.data[i];
    }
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
  workDir: String;
  outRedirect: String;
  errRedirect: String;

  constructor(program: String) {
    this.program = program;
    this.args = new Vector<String>(8);
    this.workDir = String.new(0, 0);
    this.outRedirect = String.new(0, 0);
    this.errRedirect = String.new(0, 0);
  }

  arg(value: String): Command {
    this.args.push(value);
    return this;
  }

  cwd(dir: String): Command {
    this.workDir = dir;
    return this;
  }

  getCwd(): String? {
    if (this.workDir.len == 0) return null;
    return this.workDir;
  }

  stdoutPath(path: String): Command {
    this.outRedirect = path;
    return this;
  }

  stderrPath(path: String): Command {
    this.errRedirect = path;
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

  // Spawns the command via the installed process hook (or `setProcessIoBackend` when no basic spawn
  // hook is installed), passing `argv` as `(ptr: u32, len: u32)` pairs with `argv[0] = this.program`.
  // Returns child PID (`> 0`) or `-errno` (`-38` when unsupported).
  spawn(): i32 {
    let hook = gSpawnHook;
    let ioHook = gIoSpawnHook;
    let argvCount = (1 as isize) + this.args.len;
    let mark = scratchMark();
    let argvBuf = scratchAlloc((argvCount as usize) * 8);
    unsafe {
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
    }
    let pid: i32 = -ERR_ENOSYS;
    if (hook != null) {
      pid = invokeSpawnHook(hook, this.program.data as usize, this.program.len as usize, argvBuf, argvCount as i32);
    } else if (ioHook != null) {
      let cwdPtr: usize = (this.workDir.data as usize) if this.workDir.len > 0 else 0;
      let cwdLen: usize = (this.workDir.len as usize) if this.workDir.len > 0 else 0;
      pid = invokeIoSpawnHook(
        ioHook,
        this.program.data as usize,
        this.program.len as usize,
        argvBuf,
        argvCount as i32,
        cwdPtr,
        cwdLen,
        0,
        0,
        0,
        0
      );
    } else if (this.workDir.len > 0) {
      pid = palProcessSpawnIo(
        this.program.data as usize,
        this.program.len as usize,
        argvBuf,
        argvCount as i32,
        this.workDir.data as usize,
        this.workDir.len as usize,
        0,
        0,
        0,
        0
      );
    } else {
      pid = palProcessSpawn(this.program.data as usize, this.program.len as usize, argvBuf, argvCount as i32);
    }
    scratchReset(mark);
    return pid;
  }

  // Spawns the command and waits for completion. Returns `ExitStatus { code: -38 }` when unsupported.
  status(): ExitStatus {
    let pid = this.spawn();
    if (pid < 0) return ExitStatus { code: pid };
    let waitFn = gWaitHook;
    let mark = scratchMark();
    let statusPtr = scratchAlloc(4);
    unsafe {
      (statusPtr as i32*)[0] = 0;
    }
    let waited = invokeWaitHook(waitFn, pid, statusPtr) if waitFn != null else palProcessWait(pid, statusPtr);
    let code: i32 = 0;
    unsafe {
      code = (statusPtr as i32*)[0];
    }
    scratchReset(mark);
    if (waited < 0) return ExitStatus { code: waited };
    return ExitStatus { code: code };
  }

  // Runs the command and captures stdout/stderr via the installed output hook, or via anonymous
  // pipes (`setProcessPipedBackend`) when no file redirection paths are specified, or delegates to
  // `setProcessIoBackend` (`ms_posix_spawn_io`-compatible) with `cwd` / redirection paths.
  // Throws `ErrorKind.Unsupported` when no output, piped, or I/O backend hook is configured (default WASI).
  output(): CommandOutput throws Error {
    let hook = gOutputHook;
    let pipedHook = gPipedSpawnHook;
    let ioHook = gIoSpawnHook;
    if (hook == null && pipedHook != null && this.outRedirect.len == 0 && this.errRedirect.len == 0) {
      return this.outputWithInput("");
    }
    if (hook == null && ioHook == null) {
      throw Error.withMessage(
        ErrorKind.Unsupported,
        ERR_ENOSYS,
        "command output capture is not supported without a process output hook"
      );
    }
    let argvCount = (1 as isize) + this.args.len;
    let mark = scratchMark();
    let argvBuf = scratchAlloc((argvCount as usize) * 8);
    unsafe {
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
    }
    let outBuf = new ByteBuffer(64);
    let errBuf = new ByteBuffer(64);
    if (hook != null) {
      let code = invokeOutputHook(
        hook,
        this.program.data as usize,
        this.program.len as usize,
        argvBuf,
        argvCount as i32,
        outBuf,
        errBuf
      );
      scratchReset(mark);
      return CommandOutput {
        status: ExitStatus { code: code },
        stdout: outBuf.toView(),
        stderr: errBuf.toView(),
      };
    }
    if (ioHook == null) {
      scratchReset(mark);
      throw Error.withMessage(
        ErrorKind.Unsupported,
        ERR_ENOSYS,
        "command output capture is not supported without a process output hook"
      );
    }
    let cwdPtr: usize = (this.workDir.data as usize) if this.workDir.len > 0 else 0;
    let cwdLen: usize = (this.workDir.len as usize) if this.workDir.len > 0 else 0;
    let outPtr: usize = (this.outRedirect.data as usize) if this.outRedirect.len > 0 else 0;
    let outLen: usize = (this.outRedirect.len as usize) if this.outRedirect.len > 0 else 0;
    let errPtr: usize = (this.errRedirect.data as usize) if this.errRedirect.len > 0 else 0;
    let errLen: usize = (this.errRedirect.len as usize) if this.errRedirect.len > 0 else 0;
    let pid = invokeIoSpawnHook(
      ioHook,
      this.program.data as usize,
      this.program.len as usize,
      argvBuf,
      argvCount as i32,
      cwdPtr,
      cwdLen,
      outPtr,
      outLen,
      errPtr,
      errLen
    );
    if (pid < 0) {
      scratchReset(mark);
      let errnoVal = -pid;
      let kind = ErrorKind.Unsupported if errnoVal == ERR_ENOSYS else ErrorKind.Other;
      throw Error.withMessage(kind, errnoVal, "process spawn_io failed");
    }
    let waitFn = gWaitHook;
    if (waitFn == null) {
      scratchReset(mark);
      throw Error.withMessage(
        ErrorKind.Unsupported,
        ERR_ENOSYS,
        "process I/O backend requires a wait hook to collect exit status"
      );
    }
    let statusPtr = scratchAlloc(4);
    unsafe {
      (statusPtr as i32*)[0] = 0;
    }
    let waited = invokeWaitHook(waitFn, pid, statusPtr);
    let code: i32 = 0;
    unsafe {
      code = (statusPtr as i32*)[0];
    }
    scratchReset(mark);
    if (waited < 0) {
      throw Error.withMessage(ErrorKind.Other, -waited, "process wait failed");
    }
    return CommandOutput {
      status: ExitStatus { code: code },
      stdout: outBuf.toView(),
      stderr: errBuf.toView(),
    };
  }

  // Spawns the command with anonymous stdin/stdout/stderr pipes, writes `stdinData`,
  // closes stdin, drains stdout/stderr, waits for exit, and closes pipe descriptors.
  outputWithInput(stdinData: String): CommandOutput throws Error {
    let child = this.spawnPiped();
    if (stdinData.len > 0) {
      let _ = child.writeStdin(stdinData);
    }
    child.closeStdin();
    let stdout = child.readStdoutAll();
    let stderr = child.readStderrAll();
    let status = child.wait();
    child.close();
    return CommandOutput {
      status: status,
      stdout: stdout,
      stderr: stderr,
    };
  }

  // Spawns the command with anonymous stdin/stdout/stderr pipes via `setProcessPipedBackend`.
  spawnPiped(): ChildProcess throws Error {
    let hook = gPipedSpawnHook;
    let argvCount = (1 as isize) + this.args.len;
    let mark = scratchMark();
    let argvBuf = scratchAlloc((argvCount as usize) * 8);
    let fdsBuf = scratchAlloc(12);
    unsafe {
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
      let fds = fdsBuf as i32*;
      fds[0] = -1;
      fds[1] = -1;
      fds[2] = -1;
    }
    let cwdPtr: usize = (this.workDir.data as usize) if this.workDir.len > 0 else 0;
    let cwdLen: usize = (this.workDir.len as usize) if this.workDir.len > 0 else 0;
    let pid = invokePipedSpawnHook(
      hook,
      this.program.data as usize,
      this.program.len as usize,
      argvBuf,
      argvCount as i32,
      cwdPtr,
      cwdLen,
      fdsBuf
    ) if hook != null else palProcessSpawnPiped(
      this.program.data as usize,
      this.program.len as usize,
      argvBuf,
      argvCount as i32,
      cwdPtr,
      cwdLen,
      fdsBuf
    );
    let inFd: i32 = -1;
    let outFd: i32 = -1;
    let errFd: i32 = -1;
    unsafe {
      let fds = fdsBuf as i32*;
      inFd = fds[0];
      outFd = fds[1];
      errFd = fds[2];
    }
    scratchReset(mark);
    if (pid < 0) {
      let errnoVal = -pid;
      let kind = ErrorKind.Unsupported if errnoVal == ERR_ENOSYS else ErrorKind.Other;
      throw Error.withMessage(kind, errnoVal, "process spawn_piped failed");
    }
    return new ChildProcess(pid, inFd, outFd, errFd);
  }
}

export class ChildProcess implements Closeable {
  private childPid: i32;
  private inFd: i32;
  private outFd: i32;
  private errFd: i32;
  private waited: bool;
  private exitCode: i32;
  private closed: bool;

  constructor(pid: i32, inFd: i32, outFd: i32, errFd: i32) {
    this.childPid = pid;
    this.inFd = inFd;
    this.outFd = outFd;
    this.errFd = errFd;
    this.waited = false;
    this.exitCode = 0;
    this.closed = false;
  }

  pid(): i32 {
    return this.childPid;
  }

  stdinFd(): i32 {
    return this.inFd;
  }

  stdoutFd(): i32 {
    return this.outFd;
  }

  stderrFd(): i32 {
    return this.errFd;
  }

  writeStdin(data: String): i32 {
    let wf = gPipeWriteHook;
    if (this.inFd < 0) return -ERR_ENOSYS;
    let total: isize = 0;
    while (total < data.len) {
      let ptr = (data.data as usize) + (total as usize);
      let rem = (data.len - total) as usize;
      let n = invokePipeIoHook(wf, this.inFd, ptr, rem) if wf != null else palProcessWritePipe(this.inFd, ptr, rem);
      if (n < 0) return n;
      if (n == 0) break;
      total += n as isize;
    }
    return total as i32;
  }

  closeStdin(): void {
    if (this.inFd >= 0) {
      let cf = gPipeCloseHook;
      if (cf != null) {
        let _ = invokePipeCloseHook(cf, this.inFd);
      } else {
        let _ = palProcessClosePipe(this.inFd);
      }
      this.inFd = -1;
    }
  }

  private readFdAll(fd: i32): String {
    let rf = gPipeReadHook;
    if (fd < 0) return "";
    let buf = new ByteBuffer(256);
    let mark = scratchMark();
    let chunk = scratchAlloc(1024);
    while (true) {
      let n = invokePipeIoHook(rf, fd, chunk, 1024) if rf != null else palProcessReadPipe(fd, chunk, 1024);
      if (n <= 0) break;
      unsafe {
        buf.writeBytes(chunk as u8*, n as isize);
      }
    }
    scratchReset(mark);
    return buf.toView();
  }

  readStdoutAll(): String {
    return this.readFdAll(this.outFd);
  }

  readStdoutLine(): String {
    let rf = gPipeReadHook;
    if (this.outFd < 0) return "";
    let buf = new ByteBuffer(128);
    let mark = scratchMark();
    let byteBuf = scratchAlloc(1);
    while (true) {
      let n = invokePipeIoHook(rf, this.outFd, byteBuf, 1) if rf != null else palProcessReadPipe(this.outFd, byteBuf, 1);
      if (n <= 0) break;
      let b: u8 = 0u8;
      unsafe {
        b = (byteBuf as u8*)[0];
      }
      buf.writeByte(b as i32);
      if (b == 10u8) break;
    }
    scratchReset(mark);
    return buf.toView();
  }

  readStderrAll(): String {
    return this.readFdAll(this.errFd);
  }

  tryWait(): ExitStatus? {
    if (this.waited) return ExitStatus { code: this.exitCode };
    let tw = gTryWaitHook;
    if (this.childPid <= 0) return null;
    let mark = scratchMark();
    let statusPtr = scratchAlloc(4);
    unsafe {
      (statusPtr as i32*)[0] = 0;
    }
    let r = invokeWaitHook(tw, this.childPid, statusPtr) if tw != null else palProcessTryWait(this.childPid, statusPtr);
    let code: i32 = 0;
    unsafe {
      code = (statusPtr as i32*)[0];
    }
    scratchReset(mark);
    if (r == 0) return null;
    if (r < 0) return ExitStatus { code: r };
    this.waited = true;
    this.exitCode = code;
    return ExitStatus { code: code };
  }

  wait(): ExitStatus {
    if (this.waited) return ExitStatus { code: this.exitCode };
    let wf = gWaitHook;
    if (this.childPid <= 0) return ExitStatus { code: -ERR_ENOSYS };
    let mark = scratchMark();
    let statusPtr = scratchAlloc(4);
    unsafe {
      (statusPtr as i32*)[0] = 0;
    }
    let r = invokeWaitHook(wf, this.childPid, statusPtr) if wf != null else palProcessWait(this.childPid, statusPtr);
    let code: i32 = 0;
    unsafe {
      code = (statusPtr as i32*)[0];
    }
    scratchReset(mark);
    if (r < 0) return ExitStatus { code: r };
    this.waited = true;
    this.exitCode = code;
    return ExitStatus { code: code };
  }

  kill(sig: i32 = 15): i32 {
    let kf = gKillHook;
    if (this.childPid <= 0) return -ERR_ENOSYS;
    if (kf != null) return invokeKillHook(kf, this.childPid, sig);
    return palProcessKill(this.childPid, sig);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.closeStdin();
    let cf = gPipeCloseHook;
    if (this.outFd >= 0) {
      if (cf != null) {
        let _ = invokePipeCloseHook(cf, this.outFd);
      } else {
        let _ = palProcessClosePipe(this.outFd);
      }
      this.outFd = -1;
    }
    if (this.errFd >= 0) {
      if (cf != null) {
        let _ = invokePipeCloseHook(cf, this.errFd);
      } else {
        let _ = palProcessClosePipe(this.errFd);
      }
      this.errFd = -1;
    }
    if (!this.waited && this.childPid > 0) {
      let _ = this.wait();
    }
  }
}
