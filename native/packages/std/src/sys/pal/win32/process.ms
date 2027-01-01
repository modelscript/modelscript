// SPDX-License-Identifier: AGPL-3.0-or-later
// Win32 PAL capability: subprocess management routed through the C23 Win32 runtime bridge.

@external("env", "ms_posix_spawn")
declare function winProcSpawn(pathPtr: usize, pathLen: i32, argvPtr: usize, argvCount: i32): i32;

@external("env", "ms_posix_spawn_io")
declare function winProcSpawnIo(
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
declare function winProcSpawnPiped(
  pathPtr: usize,
  pathLen: i32,
  argvPtr: usize,
  argvCount: i32,
  cwdPtr: usize,
  cwdLen: i32,
  outFdsPtr: usize
): i32;

@external("env", "ms_posix_waitpid")
declare function winProcWaitpid(pid: i32, outStatusPtr: usize): i32;

@external("env", "ms_posix_try_waitpid")
declare function winProcTryWaitpid(pid: i32, outStatusPtr: usize): i32;

@external("env", "ms_posix_kill")
declare function winProcKill(pid: i32, sig: i32): i32;

@external("libc", "read")
declare function winCrtRead(fd: i32, buf: usize, count: usize): isize;

@external("libc", "write")
declare function winCrtWrite(fd: i32, buf: usize, count: usize): isize;

@external("libc", "close")
declare function winCrtClose(fd: i32): i32;

const ERR_EIO: i32 = 29;

export function palProcessSpawn(pathPtr: usize, pathLen: usize, argvPtr: usize, argvCount: i32): i32 {
  unsafe { return winProcSpawn(pathPtr, pathLen as i32, argvPtr, argvCount); }
}

export function palProcessWait(pid: i32, outStatusPtr: usize): i32 {
  unsafe { return winProcWaitpid(pid, outStatusPtr); }
}

export function palProcessTryWait(pid: i32, outStatusPtr: usize): i32 {
  unsafe { return winProcTryWaitpid(pid, outStatusPtr); }
}

export function palProcessKill(pid: i32, sig: i32): i32 {
  unsafe { return winProcKill(pid, sig); }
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
    return winProcSpawnIo(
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
    return winProcSpawnPiped(pathPtr, pathLen as i32, argvPtr, argvCount, cwdPtr, cwdLen as i32, outFdsPtr);
  }
}

export function palProcessReadPipe(fd: i32, ptr: usize, len: usize): i32 {
  let n: isize = 0;
  unsafe { n = winCrtRead(fd, ptr, len); }
  if (n < 0) return -ERR_EIO;
  return n as i32;
}

export function palProcessWritePipe(fd: i32, ptr: usize, len: usize): i32 {
  let written: usize = 0;
  while (written < len) {
    let n: isize = 0;
    unsafe { n = winCrtWrite(fd, ptr + written, len - written); }
    if (n < 0) return -ERR_EIO;
    if (n == 0) break;
    written += n as usize;
  }
  return written as i32;
}

export function palProcessClosePipe(fd: i32): i32 {
  let r: i32 = 0;
  unsafe { r = winCrtClose(fd); }
  return -ERR_EIO if r < 0 else 0;
}
