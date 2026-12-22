// SPDX-License-Identifier: AGPL-3.0-or-later
// `msc run <file.ms> [--wasm] [-- args...]` — compile and execute immediately,
// forwarding command-line arguments and returning the exact child exit code.
// Stage-0 safe: zero generics, no `Class*` pointer arrays.
import { alloc } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { readFileToStringView } from "@modelscript/std/sys/bootstrap/fs";
import { printError } from "@modelscript/std/sys/bootstrap/io";
import { getArgument } from "@modelscript/std/sys/bootstrap/sys";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { ensureDirRecursive, formatHash64Hex, hashMixBytes } from "../module/query-driver";

@external("env", "ms_posix_spawn")
@alloc(NoRetain)
declare function msPosixSpawn(
  pathPtr: usize,
  pathLen: i32,
  argvPtr: usize,
  argc: i32
): i32;

@external("env", "ms_posix_waitpid")
@alloc(NoRetain)
declare function msPosixWaitpid(pid: i32, outStatusPtr: usize): i32;

@external("env", "ms_posix_self_exe")
@alloc(NoRetain)
declare function msPosixSelfExe(outPtr: usize, outCap: i32): i32;

const RUN_MAX_ARGS: i32 = 128;

function cloneRunStr(s: String): String {
  if (s.len <= 0) return String.new(0, 0);
  unsafe {
    let buf = alloc((s.len + 1) as usize) as u8*;
    copyBytes(buf as usize, s.data as usize, s.len as usize);
    buf[s.len] = 0u8;
    return String.fromBytes(buf, s.len);
  }
}

function readRunArg(idx: i32): String {
  let buf = alloc(512);
  let n = getArgument(idx, buf, 512);
  return String.new(buf, n);
}

function pushRunArg(argvBuf: u32*, argc: i32, s: String): i32 {
  if (argc >= RUN_MAX_ARGS) return argc;
  unsafe {
    argvBuf[argc * 2] = (s.data as usize) as u32;
    argvBuf[argc * 2 + 1] = s.len as u32;
  }
  return argc + 1;
}

function spawnInheritWait(exe: String, argvBuf: u32*, argc: i32): i32 {
  unsafe {
    let pid = msPosixSpawn(exe.data as usize, exe.len as i32, argvBuf as usize, argc);
    if (pid < 0) return -1;
    let statusSlot = alloc(4) as i32*;
    statusSlot[0] = 0;
    while (true) {
      let r = msPosixWaitpid(pid, statusSlot as usize);
      if (r == -4) continue; // EINTR
      if (r < 0) return -1;
      break;
    }
    return statusSlot[0];
  }
}

function printRunErr(msg: String): void {
  if (msg.len > 0) printError(msg.data as usize, msg.len as usize);
}

function resolveSelfExePath(): String {
  let buf = alloc(4096);
  let n = 0;
  unsafe {
    n = msPosixSelfExe(buf, 4095);
    if (n <= 0) return String.new(0, -1);
    (buf as u8*)[n] = 0u8;
  }
  return String.new(buf, n as isize);
}

function makeRunArtifactPath(inPath: String, ext: String): String {
  let h = hashMixBytes(0xcbf29ce484222325 as u64, inPath.data as usize, inPath.len as i32);
  let hex = formatHash64Hex(h);
  let b = new ByteBuffer(64);
  b.writeString(".msc-cache/run/bin_" as u8*);
  b.writeView(hex);
  b.writeView(ext);
  return cloneRunStr(b.toView());
}

function chmodExec(binPath: String): i32 {
  unsafe {
    let argv = alloc((4 * 8) as usize) as u32*;
    let n = 0;
    n = pushRunArg(argv, n, "chmod");
    n = pushRunArg(argv, n, "+x");
    n = pushRunArg(argv, n, binPath);
    return spawnInheritWait("chmod", argv, n);
  }
}

// Compiles `inPath` into `.msc-cache/run/` via self-exe and executes it,
// forwarding CLI arguments from `forwardStartIdx..argc-1` and returning its exit code.
export function runCliRun(inPath: String, forwardStartIdx: i32, argc: i32, useWasm: bool): i32 {
  if (!inPath.isValid() || inPath.len <= 0) {
    printRunErr("usage: msc run [--wasm] <file.ms> [-- args...]\n");
    return 1;
  }
  let src = readFileToStringView(inPath);
  if (!src.isValid() || src.len < 0) {
    let eb = new ByteBuffer(256);
    eb.writeString("error: cannot read input file '" as u8*);
    eb.writeView(inPath);
    eb.writeString("'\n" as u8*);
    printRunErr(eb.toView());
    return 1;
  }
  let selfExe = resolveSelfExePath();
  if (!selfExe.isValid() || selfExe.len <= 0) {
    printRunErr("error: 'msc run' requires a native POSIX host (ms_posix_self_exe unavailable)\n");
    return 1;
  }
  let cacheDir: String = ".msc-cache/run";
  if (!ensureDirRecursive(cacheDir)) {
    printRunErr("error: failed to create .msc-cache/run directory\n");
    return 1;
  }

  let ext: String = "";
  if (useWasm) ext = ".wasm";
  let outBin = makeRunArtifactPath(inPath, ext);
  let emitFlag: String = "--emit=elf-x64";
  if (useWasm) emitFlag = "--emit=wasm";

  unsafe {
    let cArgv = alloc((8 * 8) as usize) as u32*;
    let cn = 0;
    cn = pushRunArg(cArgv, cn, selfExe);
    cn = pushRunArg(cArgv, cn, inPath);
    cn = pushRunArg(cArgv, cn, emitFlag);
    cn = pushRunArg(cArgv, cn, "-o");
    cn = pushRunArg(cArgv, cn, outBin);
    let cRc = spawnInheritWait(selfExe, cArgv, cn);
    if (cRc != 0) {
      if (cRc < 0) {
        printRunErr("error: failed to invoke compiler for 'msc run'\n");
        return 1;
      }
      return cRc;
    }
  }

  let startIdx = forwardStartIdx;
  if (startIdx < argc) {
    let maybeDashDash = readRunArg(startIdx);
    if (maybeDashDash.equals("--")) {
      startIdx += 1;
    }
  }

  if (useWasm) {
    let runnerScript: String = "native/tools/host/run-wasm.mjs";
    let probe = readFileToStringView(runnerScript);
    if (!probe.isValid() || probe.len <= 0) {
      runnerScript = "tools/host/run-wasm.mjs";
      probe = readFileToStringView(runnerScript);
    }
    if (!probe.isValid() || probe.len <= 0) {
      printRunErr("error: 'msc run --wasm' could not locate tools/host/run-wasm.mjs\n");
      return 1;
    }
    unsafe {
      let wArgv = alloc((RUN_MAX_ARGS * 8) as usize) as u32*;
      let wn = 0;
      wn = pushRunArg(wArgv, wn, "node");
      wn = pushRunArg(wArgv, wn, runnerScript);
      wn = pushRunArg(wArgv, wn, outBin);
      wn = pushRunArg(wArgv, wn, "--");
      for (let i = startIdx; i < argc; i += 1) {
        let fa = readRunArg(i);
        wn = pushRunArg(wArgv, wn, cloneRunStr(fa));
      }
      let wRc = spawnInheritWait("node", wArgv, wn);
      if (wRc < 0) {
        printRunErr("error: failed to spawn node for 'msc run --wasm'\n");
        return 1;
      }
      return wRc;
    }
  }

  let chmodRc = chmodExec(outBin);
  if (chmodRc != 0) {
    printRunErr("error: failed to mark compiled binary executable\n");
    return 1;
  }

  unsafe {
    let rArgv = alloc((RUN_MAX_ARGS * 8) as usize) as u32*;
    let rn = 0;
    rn = pushRunArg(rArgv, rn, outBin);
    for (let i = startIdx; i < argc; i += 1) {
      let fa = readRunArg(i);
      rn = pushRunArg(rArgv, rn, cloneRunStr(fa));
    }
    let rRc = spawnInheritWait(outBin, rArgv, rn);
    if (rRc < 0) {
      printRunErr("error: failed to execute compiled binary\n");
      return 1;
    }
    return rRc;
  }
}
