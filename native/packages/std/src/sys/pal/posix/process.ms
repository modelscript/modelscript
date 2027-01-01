// SPDX-License-Identifier: AGPL-3.0-or-later
// POSIX PAL capability: subprocess management (`@modelscript/std/sys/pal/process`).
// Deliberately self-contained (does not import `posix/index.ms`) to avoid import cycles with `sys/process.ms`.

@external("libc", "read")
declare function libcProcRead(fd: i32, buf: usize, count: usize): isize;

@external("libc", "write")
declare function libcProcWrite(fd: i32, buf: usize, count: usize): isize;

@external("libc", "close")
declare function libcProcClose(fd: i32): i32;

@external("env", "ms_posix_errno")
declare function msProcErrno(): i32;

@external("env", "ms_posix_spawn")
declare function msProcSpawn(pathPtr: usize, pathLen: i32, argvPtr: usize, argvCount: i32): i32;

@external("env", "ms_posix_spawn_io")
declare function msProcSpawnIo(
  pathPtr: usize,
  pathLen: i32,
  argvPtr: usize,
  argvCount: i32,
  cwdPtr: usize,
  cwdLen: i32,
  outPtr: usize,
  outLen: i32,
  errPtr: usize,
  errLen: i32
): i32;

@external("env", "ms_posix_spawn_piped")
declare function msProcSpawnPiped(
  pathPtr: usize,
  pathLen: i32,
  argvPtr: usize,
  argvCount: i32,
  cwdPtr: usize,
  cwdLen: i32,
  outFdsPtr: usize
): i32;

@external("env", "ms_posix_waitpid")
declare function msProcWaitpid(pid: i32, outStatusPtr: usize): i32;

@external("env", "ms_posix_try_waitpid")
declare function msProcTryWaitpid(pid: i32, outStatusPtr: usize): i32;

@external("env", "ms_posix_kill")
declare function msProcKill(pid: i32, sig: i32): i32;

const ERR_EIO: i32 = 29;

function procLastErrno(fallback: i32): i32 {
  let e: i32 = 0;
  unsafe { e = msProcErrno(); }
  return e if e > 0 else fallback;
}

export function palProcessSpawn(pathPtr: usize, pathLen: usize, argvPtr: usize, argvCount: i32): i32 {
  unsafe { return msProcSpawn(pathPtr, pathLen as i32, argvPtr, argvCount); }
}

export function palProcessWait(pid: i32, outStatusPtr: usize): i32 {
  unsafe { return msProcWaitpid(pid, outStatusPtr); }
}

export function palProcessTryWait(pid: i32, outStatusPtr: usize): i32 {
  unsafe { return msProcTryWaitpid(pid, outStatusPtr); }
}

export function palProcessKill(pid: i32, sig: i32): i32 {
  unsafe { return msProcKill(pid, sig); }
}

export function palProcessSpawnIo(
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
  unsafe {
    return msProcSpawnIo(
      pathPtr,
      pathLen as i32,
      argvPtr,
      argvCount,
      cwdPtr,
      cwdLen as i32,
      outPtr,
      outLen as i32,
      errPtr,
      errLen as i32
    );
  }
}

export function palProcessSpawnPiped(
  pathPtr: usize,
  pathLen: usize,
  argvPtr: usize,
  argvCount: i32,
  cwdPtr: usize,
  cwdLen: usize,
  outFdsPtr: usize
): i32 {
  unsafe {
    return msProcSpawnPiped(pathPtr, pathLen as i32, argvPtr, argvCount, cwdPtr, cwdLen as i32, outFdsPtr);
  }
}

export function palProcessReadPipe(fd: i32, ptr: usize, len: usize): i32 {
  let n: isize = 0;
  unsafe { n = libcProcRead(fd, ptr, len); }
  if (n < 0) return -procLastErrno(ERR_EIO);
  return n as i32;
}

export function palProcessWritePipe(fd: i32, ptr: usize, len: usize): i32 {
  let written: usize = 0;
  while (written < len) {
    let n: isize = 0;
    unsafe { n = libcProcWrite(fd, ptr + written, len - written); }
    if (n < 0) return -procLastErrno(ERR_EIO);
    if (n == 0) break;
    written += n as usize;
  }
  return written as i32;
}

export function palProcessClosePipe(fd: i32): i32 {
  let r: i32 = 0;
  unsafe { r = libcProcClose(fd); }
  if (r < 0) return -procLastErrno(ERR_EIO);
  return 0;
}
