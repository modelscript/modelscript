// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --target=posix
// Verifies `--target=posix` resolves `@modelscript/std/sys/pal` to `sys/pal/posix/index.ms`
// and that all core, fs, time, random, net, and env PAL exports typecheck cleanly.
import {
  Descriptor,
  FileKind,
  INVALID_DESCRIPTOR,
  OpenFlags,
  PREOPEN_DIRECTORY_DESCRIPTOR,
  SCRATCH_COUNT,
  SCRATCH_DESCRIPTOR,
  SCRATCH_IOVEC,
  SCRATCH_RECORD,
  SCRATCH_SIZES,
  SCRATCH_WIDE,
  STDERR_DESCRIPTOR,
  STDIN_DESCRIPTOR,
  STDOUT_DESCRIPTOR,
  SeekWhence,
  ShutdownHow,
  acceptConnection,
  closeDescriptor,
  copyArgument,
  copyEnvironmentEntry,
  countArguments,
  countEnvironmentEntries,
  exitProcess,
  fillRandomBytes,
  makeDirectory,
  monotonicNanoseconds,
  openDirectory,
  openPath,
  pathKind,
  pathSize,
  readDescriptor,
  readDirectoryRaw,
  realtimeNanoseconds,
  receiveSocket,
  removeDirectory,
  seekDescriptor,
  sendSocket,
  shutdownSocket,
  unlinkPath,
  writeDescriptor,
  writeStderr,
  writeStdout,
} from "@modelscript/std/sys/pal";

// Non-invoked helper referencing every PAL export so the compiler typechecks the full surface.
// Because it is never called from the test entry point, unused libc imports are pruned for WASM host execution.
function verifyPosixPalSurface(buf: usize, len: usize): i64 {
  let fd: i32 = openPath(buf, len, OpenFlags.Read | OpenFlags.Write | OpenFlags.Create);
  let w: i32 = writeDescriptor(fd, buf, len);
  let r: i32 = readDescriptor(fd, buf, len);
  let wo: i32 = writeStdout(buf, len);
  let we: i32 = writeStderr(buf, len);
  let pos: i64 = seekDescriptor(fd, 0 as i64, SeekWhence.Start);
  let c: i32 = closeDescriptor(fd);
  let ul: i32 = unlinkPath(buf, len);
  let md: i32 = makeDirectory(buf, len);
  let rd: i32 = removeDirectory(buf, len);
  let pk: i32 = pathKind(buf, len);
  let ps: i64 = pathSize(buf, len);
  let dfd: i32 = openDirectory(buf, len);
  let dr: i32 = readDirectoryRaw(dfd, buf, len, 0 as i64);
  let mt: i64 = monotonicNanoseconds();
  let rt: i64 = realtimeNanoseconds();
  let rng: i32 = fillRandomBytes(buf, len);
  let conn: i32 = acceptConnection(fd);
  let rx: i32 = receiveSocket(conn, buf, len);
  let tx: i32 = sendSocket(conn, buf, len);
  let sd: i32 = shutdownSocket(conn, ShutdownHow.Both);
  let ac: i32 = countArguments();
  let av: i32 = copyArgument(0, buf, len);
  let ec: i32 = countEnvironmentEntries();
  let ev: i32 = copyEnvironmentEntry(0, buf, len);
  exitProcess(0);
  return (w + r + wo + we + c + ul + md + rd + pk + dfd + dr + rng + conn + rx + tx + sd + ac + av + ec + ev) as i64
    + pos + ps + mt + rt;
}

export function test_posix_pal_compile(): i32 {
  if (SCRATCH_IOVEC != 16 || SCRATCH_COUNT != 24 || SCRATCH_DESCRIPTOR != 28) return 1;
  if (SCRATCH_SIZES != 32 || SCRATCH_WIDE != 40 || SCRATCH_RECORD != 64) return 2;
  if (STDIN_DESCRIPTOR != 0 || STDOUT_DESCRIPTOR != 1 || STDERR_DESCRIPTOR != 2) return 3;
  if (PREOPEN_DIRECTORY_DESCRIPTOR != 3) return 4;
  if ((INVALID_DESCRIPTOR as i32) != -1) return 5;
  let d: Descriptor = STDOUT_DESCRIPTOR as Descriptor;
  if ((d as i32) != 1) return 6;
  if (OpenFlags.Read != 1 || OpenFlags.Write != 2 || OpenFlags.Create != 4) return 7;
  if (OpenFlags.Truncate != 8 || OpenFlags.Append != 16 || OpenFlags.Directory != 32) return 8;
  if (SeekWhence.Start != 0 || SeekWhence.Current != 1 || SeekWhence.End != 2) return 9;
  if (FileKind.Directory != 3 || FileKind.Regular != 4) return 10;
  if (ShutdownHow.Read != 1 || ShutdownHow.Write != 2 || ShutdownHow.Both != 3) return 11;

  // Safe non-libc runtime checks on POSIX stubs.
  if (countArguments() != 0) return 12;
  if (copyArgument(0, SCRATCH_RECORD, 4) != 0) return 13;
  if (readDirectoryRaw(3, SCRATCH_RECORD, 4, 0 as i64) != -38) return 14;
  if (countEnvironmentEntries() != 0) return 15;
  if (copyEnvironmentEntry(0, SCRATCH_RECORD, 4) != -1) return 16;

  // Keep verifyPosixPalSurface referenced so typechecking covers every call site without executing libc.
  let runSurface = false;
  if (runSurface) {
    let sink = verifyPosixPalSurface(SCRATCH_RECORD, 0);
    if (sink < (0 as i64)) return 17;
  }

  return 0;
}
