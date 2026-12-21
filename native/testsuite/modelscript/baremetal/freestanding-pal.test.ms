// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --target=freestanding
// Freestanding PAL test: verifies zero host imports, pluggable write/uart/exit hooks, static bump pool, and -ENOSYS stubs.
import {
  Descriptor,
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
  closeDescriptor,
  copyArgument,
  countArguments,
  exitProcess,
  freestandingStaticAlloc,
  freestandingStaticCapacity,
  freestandingStaticPoolInit,
  freestandingStaticUsedBytes,
  freestandingUartWriteByte,
  openPath,
  readDescriptor,
  setFreestandingExitHook,
  setFreestandingUartAddr,
  setFreestandingWriteHook,
  writeDescriptor,
  writeStderr,
  writeStdout,
} from "@modelscript/std/sys/pal";

let gCapturedFd: i32 = -1;
let gCapturedLen: i32 = 0;
let gCapturedFirstByte: u8 = 0u8;
let gCapturedExitCode: i32 = -999;

function testWriteHook(fd: i32, ptr: usize, len: usize): i32 {
  gCapturedFd = fd;
  gCapturedLen = len as i32;
  unsafe {
    if (len > 0) gCapturedFirstByte = (ptr as u8*)[0];
  }
  return len as i32;
}

function testExitHook(code: i32): void {
  gCapturedExitCode = code;
}

export function test_freestanding_pal(): i32 {
  // Verify exported constants and scratch slots match WASI PAL contract.
  if (SCRATCH_IOVEC != 16 || SCRATCH_COUNT != 24 || SCRATCH_DESCRIPTOR != 28) return 1;
  if (SCRATCH_SIZES != 32 || SCRATCH_WIDE != 40 || SCRATCH_RECORD != 64) return 2;
  if (STDIN_DESCRIPTOR != 0 || STDOUT_DESCRIPTOR != 1 || STDERR_DESCRIPTOR != 2) return 3;
  if (PREOPEN_DIRECTORY_DESCRIPTOR != 3) return 4;
  if ((INVALID_DESCRIPTOR as i32) != -1) return 5;
  let d: Descriptor = STDOUT_DESCRIPTOR as Descriptor;
  if ((d as i32) != 1) return 6;
  if (OpenFlags.Read != 1 || OpenFlags.Write != 2 || OpenFlags.Directory != 32) return 7;

  // Allocate a scratch page for test buffers (zero allocator dependency).
  let page = memory.grow(1);
  if (page < 0) return 8;
  let base = (page as usize) << 16;
  let uartAddr = base;
  let msgAddr = base + 16;
  let poolBase = base + 64;

  unsafe {
    let msg = msgAddr as u8*;
    msg[0] = 0x48u8; // 'H'
    msg[1] = 0x69u8; // 'i'
  }

  // Unimplemented OS operations return -38 (-ENOSYS).
  if (openPath(msgAddr, 2, OpenFlags.Read) != -38) return 9;
  if (readDescriptor(STDIN_DESCRIPTOR, msgAddr, 2) != -38) return 10;
  if (closeDescriptor(STDOUT_DESCRIPTOR) != -38) return 11;
  if (countArguments() != 0) return 12;
  if (copyArgument(0, msgAddr, 2) != 0) return 13;

  // Without write hook or UART address, writes return -38 (-ENOSYS).
  if (writeStdout(msgAddr, 2) != -38) return 14;
  if (writeStderr(msgAddr, 2) != -38) return 15;

  // Direct UART byte store helper.
  unsafe { volatileStore<u8>(uartAddr as u8*, 0u8); }
  freestandingUartWriteByte(uartAddr, 0x5Au8);
  unsafe { if (volatileLoad<u8>(uartAddr as u8*) != 0x5Au8) return 16; }

  // Configuring UART address routes writeStdout / writeStderr to volatileStore<u8>.
  unsafe { volatileStore<u8>(uartAddr as u8*, 0u8); }
  setFreestandingUartAddr(uartAddr);
  if (writeStdout(msgAddr, 2) != 2) return 17;
  unsafe { if (volatileLoad<u8>(uartAddr as u8*) != 0x69u8) return 18; } // last byte 'i'

  // Write hook takes precedence over UART address.
  unsafe { volatileStore<u8>(uartAddr as u8*, 0xAAu8); }
  setFreestandingWriteHook(testWriteHook);
  if (writeStderr(msgAddr, 2) != 2) return 19;
  if (gCapturedFd != STDERR_DESCRIPTOR || gCapturedLen != 2 || gCapturedFirstByte != 0x48u8) return 20;
  unsafe { if (volatileLoad<u8>(uartAddr as u8*) != 0xAAu8) return 21; } // untouched
  if (writeDescriptor(7, msgAddr, 1) != 1 || gCapturedFd != 7) return 22;

  // Exit hook intercepts exitProcess without trapping.
  setFreestandingExitHook(testExitHook);
  exitProcess(42);
  if (gCapturedExitCode != 42) return 23;

  // Static bump pool: 8-byte alignment, zero-init, exhaustion returns 0.
  freestandingStaticPoolInit(poolBase, 32);
  if (freestandingStaticCapacity() != 32 || freestandingStaticUsedBytes() != 0) return 24;

  // Poison pool memory first to prove zero-initialization.
  unsafe {
    let poolBytes = poolBase as u8*;
    for (let i = 0; i < 32; i += 1) {
      poolBytes[i] = 0xFFu8;
    }
  }

  let p1 = freestandingStaticAlloc(3); // rounded up to 8
  if (p1 != poolBase || (p1 & 7) != 0) return 25;
  if (freestandingStaticUsedBytes() != 8) return 26;
  unsafe { if ((p1 as u8*)[0] != 0u8 || (p1 as u8*)[7] != 0u8) return 27; }

  let p2 = freestandingStaticAlloc(16);
  if (p2 != poolBase + 8 || (p2 & 7) != 0) return 28;
  if (freestandingStaticUsedBytes() != 24) return 29;

  // Exhaustion returns 0 without advancing offset.
  if (freestandingStaticAlloc(16) != 0) return 30;
  if (freestandingStaticUsedBytes() != 24) return 31;

  // Exact fit succeeds.
  let p3 = freestandingStaticAlloc(8);
  if (p3 != poolBase + 24 || freestandingStaticUsedBytes() != 32) return 32;

  return 0;
}
