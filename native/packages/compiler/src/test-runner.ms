// SPDX-License-Identifier: AGPL-3.0-or-later
// Self-hosted parallel native test runner (`msc test`).
// Defaults to fast direct x86-64 native codegen (`selfExe --emit=elf-x64`), with
// `--backend=c23` opt-in for C23/clang checks (and `--freestanding` or baremetal
// tests automatically using C23 + `-DMS_FREESTANDING -ffreestanding -nostdlib`).
// Supports `--format=text` (default) and `--format=json`.
// Stage-0 compatible: zero generics, no `Class*` pointer arrays.
import { alloc } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { readFileToStringView } from "@modelscript/std/sys/bootstrap/fs";
import { print, printError } from "@modelscript/std/sys/bootstrap/io";
import { getArgument } from "@modelscript/std/sys/bootstrap/sys";
import { closeDescriptor } from "@modelscript/std/sys/pal";
import { FileKind, openDirectory, pathKind, readDirectoryRaw } from "@modelscript/std/sys/pal/wasi-fs";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { getPkgNativeDepCount, getPkgNativeDepLinkFlagAt, loadPackageDefaultsFromDir } from "./module/package";

@external("env", "ms_posix_spawn_io")
@alloc(NoRetain)
declare function msPosixSpawnIo(
  pathPtr: usize,
  pathLen: i32,
  argvPtr: usize,
  argc: i32,
  cwdPtr: usize,
  cwdLen: i32,
  outPtr: usize,
  outLen: i32,
  errPtr: usize,
  errLen: i32
): i32;

@external("env", "ms_posix_waitpid")
@alloc(NoRetain)
declare function msPosixWaitpid(pid: i32, outStatusPtr: usize): i32;

@external("env", "ms_posix_self_exe")
@alloc(NoRetain)
declare function msPosixSelfExe(outPtr: usize, outCap: i32): i32;

@external("env", "ms_posix_cpu_count")
@alloc(NoRetain)
declare function msPosixCpuCount(): i32;

@external("wasi_snapshot_preview1", "clock_time_get")
@alloc(NoRetain)
declare function wasiClockTimeGet(id: i32, precision: i64, outPtr: usize): i32;

const STAGE_DONE: i32 = 0;
const STAGE_EMIT: i32 = 1;
const STAGE_FREESTANDING: i32 = 2;
const STAGE_CC: i32 = 3;
const STAGE_RUN: i32 = 4;

const OUTCOME_PENDING: u8 = 0u8;
const OUTCOME_PASSED: u8 = 1u8;
const OUTCOME_FAILED: u8 = 2u8;
const OUTCOME_SKIPPED: u8 = 3u8;

const MAX_ACTIVE_SLOTS: i32 = 32;
const MAX_ARGS_CAP: i32 = 64;
const MAX_EXTRA_FLAGS: i32 = 32;

function cloneCStrBytes(s: String): String {
  if (s.len <= 0) return String.new(0, 0);
  unsafe { let buf = alloc((s.len + 1) as usize) as u8*;
  copyBytes(buf as usize, s.data as usize, s.len as usize);
  buf[s.len] = 0u8;
  return String.fromBytes(buf, s.len); }
}

function readCliArg(idx: i32): String {
  let buf = alloc(512);
  let n = getArgument(idx, buf, 512);
  return String.new(buf, n);
}

function parsePosInt(sv: String): i32 {
  if (sv.len <= 0) return -1;
  let acc: i32 = 0;
  let i: isize = 0;
  while (i < sv.len) {
    unsafe { let c = sv.data[i] as i32;
    if (c < 48 || c > 57) return -1;
    acc = acc * 10 + (c - 48); }
    i += 1;
  }
  return acc;
}

function nowNs(): i64 {
  unsafe { let slot = alloc(8) as i64*;
  slot[0] = 0 as i64;
  let _ = wasiClockTimeGet(1, 0 as i64, slot as usize);
  return slot[0]; }
}

function printErrStr(s: String): void {
  if (s.len > 0) printError(s.data as usize, s.len as usize);
}

function printOutStr(s: String): void {
  if (s.len > 0) print(s.data as usize, s.len as usize);
}

function pushArg(argvBuf: u32*, argc: i32, s: String): i32 {
  if (argc >= MAX_ARGS_CAP) return argc;
  unsafe { argvBuf[argc * 2] = (s.data as usize) as u32;
  argvBuf[argc * 2 + 1] = s.len as u32; }
  return argc + 1;
}

function spawnAndWait(exe: String, argvBuf: u32*, argc: i32): i32 {
  unsafe { let pid = msPosixSpawnIo(
    exe.data as usize,
    exe.len as i32,
    argvBuf as usize,
    argc,
    0,
    0,
    0,
    0,
    0,
    0
  );
  if (pid < 0) return -1;
  let statusSlot = alloc(4) as i32*;
  statusSlot[0] = 0;
  while (true) {
    let r = msPosixWaitpid(pid, statusSlot as usize);
    if (r == -4) continue; // EINTR
    if (r < 0) return -1;
    break;
  }
  return statusSlot[0]; }
}

function runMkdirP(dirPath: String): i32 {
  unsafe { let argv = alloc((4 * 8) as usize) as u32*;
  let argc = 0;
  argc = pushArg(argv, argc, "mkdir");
  argc = pushArg(argv, argc, "-p");
  argc = pushArg(argv, argc, dirPath);
  return spawnAndWait("mkdir", argv, argc); }
}

function runRmRf(dirPath: String): i32 {
  unsafe { let argv = alloc((4 * 8) as usize) as u32*;
  let argc = 0;
  argc = pushArg(argv, argc, "rm");
  argc = pushArg(argv, argc, "-rf");
  argc = pushArg(argv, argc, dirPath);
  return spawnAndWait("rm", argv, argc); }
}

function runChmodX(filePath: String): i32 {
  unsafe { let argv = alloc((4 * 8) as usize) as u32*;
  let argc = 0;
  argc = pushArg(argv, argc, "chmod");
  argc = pushArg(argv, argc, "0755");
  argc = pushArg(argv, argc, filePath);
  return spawnAndWait("chmod", argv, argc); }
}

function pathTestName(filePath: String): String {
  let start: isize = 0;
  let i: isize = 0;
  while (i < filePath.len) {
    unsafe { if (filePath.data[i] == 47u8) start = i + 1; }
    i += 1;
  }
  let end = filePath.len;
  let suffix: String = ".test.ms";
  if (end - start >= suffix.len && filePath.endsWith(suffix)) {
    end = end - suffix.len;
  }
  if (end <= start) return filePath;
  return filePath.slice(start, end);
}

function writeJsonEscaped(bb: ByteBuffer, s: String): void {
  let i: isize = 0;
  while (i < s.len) {
    unsafe { let c = s.data[i] as i32;
    if (c == 34) {
      bb.writeByte(92);
      bb.writeByte(34);
    } else if (c == 92) {
      bb.writeByte(92);
      bb.writeByte(92);
    } else if (c == 8) {
      bb.writeByte(92);
      bb.writeByte(98);
    } else if (c == 12) {
      bb.writeByte(92);
      bb.writeByte(102);
    } else if (c == 10) {
      bb.writeByte(92);
      bb.writeByte(110);
    } else if (c == 13) {
      bb.writeByte(92);
      bb.writeByte(114);
    } else if (c == 9) {
      bb.writeByte(92);
      bb.writeByte(116);
    } else if (c >= 0 && c < 32) {
      bb.writeString("\\u00" as u8*);
      bb.writeHexU32(c, 2);
    } else {
      bb.writeByte(c);
    } }
    i += 1;
  }
}

function pathJoin(a: String, b: String): String {
  if (a.len <= 0) return cloneCStrBytes(b);
  let bb = new ByteBuffer(a.len + b.len + 2);
  bb.writeView(a);
  unsafe { if (a.data[a.len - 1] != 47u8) bb.writeByte(47); }
  bb.writeView(b);
  return cloneCStrBytes(bb.toView());
}

function pathBaseNameNoExt(filePath: String): String {
  let start: isize = 0;
  let i: isize = 0;
  while (i < filePath.len) {
    unsafe { if (filePath.data[i] == 47u8) start = i + 1; }
    i += 1;
  }
  let end = filePath.len;
  let suffix: String = ".test.ms";
  if (end - start >= suffix.len && filePath.endsWith(suffix)) {
    end = end - suffix.len;
  }
  let bb = new ByteBuffer(end - start + 2);
  let j = start;
  while (j < end) {
    unsafe { let c = filePath.data[j] as i32;
    if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c == 95) {
      bb.writeByte(c);
    } else {
      bb.writeByte(95);
    } }
    j += 1;
  }
  if (bb.len == 0) bb.writeByte(116);
  return cloneCStrBytes(bb.toView());
}

function buildIndexedPath(dir: String, idx: i32, base: String, ext: String): String {
  let bb = new ByteBuffer(dir.len + base.len + ext.len + 24);
  bb.writeView(dir);
  bb.writeByte(47);
  bb.writeDecimalI32(idx);
  bb.writeByte(95);
  bb.writeView(base);
  bb.writeView(ext);
  return cloneCStrBytes(bb.toView());
}

function buildRunDir(runRoot: String, idx: i32): String {
  let bb = new ByteBuffer(runRoot.len + 24);
  bb.writeView(runRoot);
  bb.writeByte(47);
  bb.writeDecimalI32(idx);
  return cloneCStrBytes(bb.toView());
}

function buildRunDistDir(runDir: String): String {
  let bb = new ByteBuffer(runDir.len + 8);
  bb.writeView(runDir);
  bb.writeString("/dist" as u8*);
  return cloneCStrBytes(bb.toView());
}

function strContains(hay: String, needle: String): bool {
  if (needle.len <= 0) return true;
  if (hay.len < needle.len) return false;
  let lim = hay.len - needle.len;
  let i: isize = 0;
  while (i <= lim) {
    let ok = true;
    let j: isize = 0;
    while (j < needle.len) {
      unsafe { if (hay.data[i + j] != needle.data[j]) {
        ok = false;
        break;
      } }
      j += 1;
    }
    if (ok) return true;
    i += 1;
  }
  return false;
}

function strTrim(s: String): String {
  let a: isize = 0;
  let b: isize = s.len;
  while (a < b) {
    unsafe { let c = s.data[a] as i32;
    if (c == 32 || c == 9 || c == 13 || c == 10) a += 1;
    else break; }
  }
  while (b > a) {
    unsafe { let c = s.data[b - 1] as i32;
    if (c == 32 || c == 9 || c == 13 || c == 10) b -= 1;
    else break; }
  }
  return s.slice(a, b);
}

function readSmallFile(p: String): String {
  let s = readFileToStringView(p);
  if (s.len < 0) return String.new(0, 0);
  return s;
}

class TestRunnerState {
  testCount: i32;
  testCap: i32;
  testPathPtr: usize*;
  testPathLen: i32*;
  testCPathPtr: usize*;
  testCPathLen: i32*;
  testObjPathPtr: usize*;
  testObjPathLen: i32*;
  testBinPathPtr: usize*;
  testBinPathLen: i32*;
  testOutPathPtr: usize*;
  testOutPathLen: i32*;
  testErrPathPtr: usize*;
  testErrPathLen: i32*;
  testRunDirPtr: usize*;
  testRunDirLen: i32*;
  testExpectErr: u8*;
  testExpectErrMsgPtr: usize*;
  testExpectErrMsgLen: i32*;
  testExpectTrap: u8*;
  testIsBaremetal: u8*;
  testUseC23: u8*;
  testStartNs: i64*;
  testDurationMs: i32*;
  testOutcome: u8*;
  testExitCode: i32*;
  testOutputPtr: usize*;
  testOutputLen: i32*;
  testFlagsStart: i32*;
  testFlagsCount: i32*;

  // Flat pool of per-test compiler flag strings
  flagCount: i32;
  flagCap: i32;
  flagPtr: usize*;
  flagLen: i32*;

  // Ready queue (ring buffer of test indices + stage)
  qCap: i32;
  qHead: i32;
  qTail: i32;
  qCount: i32;
  qIdx: i32*;
  qStage: i32*;

  // Active child slots
  slotPid: i32*;
  slotTestIdx: i32*;
  slotStage: i32*;
  activeCount: i32;

  // Counters
  passed: i32;
  failed: i32;
  skipped: i32;
  failures: ByteBuffer;

  constructor() {
    this.testCount = 0;
    this.testCap = 512;
    unsafe { this.testPathPtr = alloc((512 * sizeof(usize)) as usize) as usize*;
    this.testPathLen = alloc((512 * 4) as usize) as i32*;
    this.testCPathPtr = alloc((512 * sizeof(usize)) as usize) as usize*;
    this.testCPathLen = alloc((512 * 4) as usize) as i32*;
    this.testObjPathPtr = alloc((512 * sizeof(usize)) as usize) as usize*;
    this.testObjPathLen = alloc((512 * 4) as usize) as i32*;
    this.testBinPathPtr = alloc((512 * sizeof(usize)) as usize) as usize*;
    this.testBinPathLen = alloc((512 * 4) as usize) as i32*;
    this.testOutPathPtr = alloc((512 * sizeof(usize)) as usize) as usize*;
    this.testOutPathLen = alloc((512 * 4) as usize) as i32*;
    this.testErrPathPtr = alloc((512 * sizeof(usize)) as usize) as usize*;
    this.testErrPathLen = alloc((512 * 4) as usize) as i32*;
    this.testRunDirPtr = alloc((512 * sizeof(usize)) as usize) as usize*;
    this.testRunDirLen = alloc((512 * 4) as usize) as i32*;
    this.testExpectErr = alloc(512) as u8*;
    this.testExpectErrMsgPtr = alloc((512 * sizeof(usize)) as usize) as usize*;
    this.testExpectErrMsgLen = alloc((512 * 4) as usize) as i32*;
    this.testExpectTrap = alloc(512) as u8*;
    this.testIsBaremetal = alloc(512) as u8*;
    this.testUseC23 = alloc(512) as u8*;
    this.testStartNs = alloc((512 * 8) as usize) as i64*;
    this.testDurationMs = alloc((512 * 4) as usize) as i32*;
    this.testOutcome = alloc(512) as u8*;
    this.testExitCode = alloc((512 * 4) as usize) as i32*;
    this.testOutputPtr = alloc((512 * sizeof(usize)) as usize) as usize*;
    this.testOutputLen = alloc((512 * 4) as usize) as i32*;
    this.testFlagsStart = alloc((512 * 4) as usize) as i32*;
    this.testFlagsCount = alloc((512 * 4) as usize) as i32*; }

    this.flagCount = 0;
    this.flagCap = 2048;
    unsafe { this.flagPtr = alloc((2048 * sizeof(usize)) as usize) as usize*;
    this.flagLen = alloc((2048 * 4) as usize) as i32*; }

    this.qCap = 2048;
    this.qHead = 0;
    this.qTail = 0;
    this.qCount = 0;
    unsafe { this.qIdx = alloc((2048 * 4) as usize) as i32*;
    this.qStage = alloc((2048 * 4) as usize) as i32*;

    this.slotPid = alloc((MAX_ACTIVE_SLOTS * 4) as usize) as i32*;
    this.slotTestIdx = alloc((MAX_ACTIVE_SLOTS * 4) as usize) as i32*;
    this.slotStage = alloc((MAX_ACTIVE_SLOTS * 4) as usize) as i32*; }
    for (let i = 0; i < MAX_ACTIVE_SLOTS; i += 1) {
      unsafe { this.slotPid[i] = -1;
      this.slotTestIdx[i] = -1;
      this.slotStage[i] = STAGE_DONE; }
    }
    this.activeCount = 0;

    this.passed = 0;
    this.failed = 0;
    this.skipped = 0;
    this.failures = new ByteBuffer(4096);
  }

  private growTests(): void {
    let oldCap = this.testCap;
    let newCap = oldCap * 2;
    let pSz = sizeof(usize);

    unsafe { let npp = alloc((newCap as usize) * pSz) as usize*;
    copyBytes(npp as usize, this.testPathPtr as usize, (oldCap as usize) * pSz);
    this.testPathPtr = npp;
    let npl = alloc((newCap * 4) as usize) as i32*;
    copyBytes(npl as usize, this.testPathLen as usize, (oldCap * 4) as usize);
    this.testPathLen = npl;

    let ncp = alloc((newCap as usize) * pSz) as usize*;
    copyBytes(ncp as usize, this.testCPathPtr as usize, (oldCap as usize) * pSz);
    this.testCPathPtr = ncp;
    let ncl = alloc((newCap * 4) as usize) as i32*;
    copyBytes(ncl as usize, this.testCPathLen as usize, (oldCap * 4) as usize);
    this.testCPathLen = ncl;

    let nop = alloc((newCap as usize) * pSz) as usize*;
    copyBytes(nop as usize, this.testObjPathPtr as usize, (oldCap as usize) * pSz);
    this.testObjPathPtr = nop;
    let nol = alloc((newCap * 4) as usize) as i32*;
    copyBytes(nol as usize, this.testObjPathLen as usize, (oldCap * 4) as usize);
    this.testObjPathLen = nol;

    let nbp = alloc((newCap as usize) * pSz) as usize*;
    copyBytes(nbp as usize, this.testBinPathPtr as usize, (oldCap as usize) * pSz);
    this.testBinPathPtr = nbp;
    let nbl = alloc((newCap * 4) as usize) as i32*;
    copyBytes(nbl as usize, this.testBinPathLen as usize, (oldCap * 4) as usize);
    this.testBinPathLen = nbl;

    let noutp = alloc((newCap as usize) * pSz) as usize*;
    copyBytes(noutp as usize, this.testOutPathPtr as usize, (oldCap as usize) * pSz);
    this.testOutPathPtr = noutp;
    let noutl = alloc((newCap * 4) as usize) as i32*;
    copyBytes(noutl as usize, this.testOutPathLen as usize, (oldCap * 4) as usize);
    this.testOutPathLen = noutl;

    let nerrp = alloc((newCap as usize) * pSz) as usize*;
    copyBytes(nerrp as usize, this.testErrPathPtr as usize, (oldCap as usize) * pSz);
    this.testErrPathPtr = nerrp;
    let nerrl = alloc((newCap * 4) as usize) as i32*;
    copyBytes(nerrl as usize, this.testErrPathLen as usize, (oldCap * 4) as usize);
    this.testErrPathLen = nerrl;

    let nrdp = alloc((newCap as usize) * pSz) as usize*;
    copyBytes(nrdp as usize, this.testRunDirPtr as usize, (oldCap as usize) * pSz);
    this.testRunDirPtr = nrdp;
    let nrdl = alloc((newCap * 4) as usize) as i32*;
    copyBytes(nrdl as usize, this.testRunDirLen as usize, (oldCap * 4) as usize);
    this.testRunDirLen = nrdl;

    let nee = alloc(newCap as usize) as u8*;
    copyBytes(nee as usize, this.testExpectErr as usize, oldCap as usize);
    this.testExpectErr = nee;

    let neemp = alloc((newCap as usize) * pSz) as usize*;
    copyBytes(neemp as usize, this.testExpectErrMsgPtr as usize, (oldCap as usize) * pSz);
    this.testExpectErrMsgPtr = neemp;
    let neeml = alloc((newCap * 4) as usize) as i32*;
    copyBytes(neeml as usize, this.testExpectErrMsgLen as usize, (oldCap * 4) as usize);
    this.testExpectErrMsgLen = neeml;

    let net = alloc(newCap as usize) as u8*;
    copyBytes(net as usize, this.testExpectTrap as usize, oldCap as usize);
    this.testExpectTrap = net;

    let nbm = alloc(newCap as usize) as u8*;
    copyBytes(nbm as usize, this.testIsBaremetal as usize, oldCap as usize);
    this.testIsBaremetal = nbm;

    let nuc = alloc(newCap as usize) as u8*;
    copyBytes(nuc as usize, this.testUseC23 as usize, oldCap as usize);
    this.testUseC23 = nuc;

    let nsn = alloc((newCap * 8) as usize) as i64*;
    copyBytes(nsn as usize, this.testStartNs as usize, (oldCap * 8) as usize);
    this.testStartNs = nsn;

    let ndm = alloc((newCap * 4) as usize) as i32*;
    copyBytes(ndm as usize, this.testDurationMs as usize, (oldCap * 4) as usize);
    this.testDurationMs = ndm;

    let nou = alloc(newCap as usize) as u8*;
    copyBytes(nou as usize, this.testOutcome as usize, oldCap as usize);
    this.testOutcome = nou;

    let nec = alloc((newCap * 4) as usize) as i32*;
    copyBytes(nec as usize, this.testExitCode as usize, (oldCap * 4) as usize);
    this.testExitCode = nec;

    let noptr = alloc((newCap as usize) * pSz) as usize*;
    copyBytes(noptr as usize, this.testOutputPtr as usize, (oldCap as usize) * pSz);
    this.testOutputPtr = noptr;

    let nolen = alloc((newCap * 4) as usize) as i32*;
    copyBytes(nolen as usize, this.testOutputLen as usize, (oldCap * 4) as usize);
    this.testOutputLen = nolen;

    let nfs = alloc((newCap * 4) as usize) as i32*;
    copyBytes(nfs as usize, this.testFlagsStart as usize, (oldCap * 4) as usize);
    this.testFlagsStart = nfs;
    let nfc = alloc((newCap * 4) as usize) as i32*;
    copyBytes(nfc as usize, this.testFlagsCount as usize, (oldCap * 4) as usize);
    this.testFlagsCount = nfc; }

    this.testCap = newCap;
  }

  public addFlag(s: String): void {
    if (this.flagCount >= this.flagCap) {
      let oldCap = this.flagCap;
      let newCap = oldCap * 2;
      let pSz = sizeof(usize);
      unsafe { let np = alloc((newCap as usize) * pSz) as usize*;
      copyBytes(np as usize, this.flagPtr as usize, (oldCap as usize) * pSz);
      this.flagPtr = np;
      let nl = alloc((newCap * 4) as usize) as i32*;
      copyBytes(nl as usize, this.flagLen as usize, (oldCap * 4) as usize);
      this.flagLen = nl; }
      this.flagCap = newCap;
    }
    let c = cloneCStrBytes(s);
    unsafe { this.flagPtr[this.flagCount] = c.data as usize;
    this.flagLen[this.flagCount] = c.len as i32; }
    this.flagCount += 1;
  }

  public addTestPath(p: String): void {
    if (this.testCount >= this.testCap) this.growTests();
    let idx = this.testCount;
    let c = cloneCStrBytes(p);
    unsafe { this.testPathPtr[idx] = c.data as usize;
    this.testPathLen[idx] = c.len as i32;
    this.testExpectErr[idx] = 0u8;
    this.testExpectErrMsgPtr[idx] = 0;
    this.testExpectErrMsgLen[idx] = 0;
    this.testExpectTrap[idx] = 0u8;
    this.testIsBaremetal[idx] = 0u8;
    this.testUseC23[idx] = 0u8;
    this.testStartNs[idx] = 0 as i64;
    this.testDurationMs[idx] = 0;
    this.testOutcome[idx] = OUTCOME_PENDING;
    this.testExitCode[idx] = 0;
    this.testOutputPtr[idx] = 0;
    this.testOutputLen[idx] = 0;
    this.testFlagsStart[idx] = 0;
    this.testFlagsCount[idx] = 0; }
    this.testCount += 1;
  }

  public enqueue(testIdx: i32, stage: i32): void {
    if (this.qCount >= this.qCap) {
      let newCap = this.qCap * 2;
      unsafe { let ni = alloc((newCap * 4) as usize) as i32*;
      let ns = alloc((newCap * 4) as usize) as i32*;
      for (let i = 0; i < this.qCount; i += 1) {
        let pos = (this.qHead + i) % this.qCap;
        ni[i] = this.qIdx[pos];
        ns[i] = this.qStage[pos];
      }
      this.qIdx = ni;
      this.qStage = ns; }
      this.qHead = 0;
      this.qTail = this.qCount;
      this.qCap = newCap;
    }
    unsafe { this.qIdx[this.qTail] = testIdx;
    this.qStage[this.qTail] = stage; }
    this.qTail = (this.qTail + 1) % this.qCap;
    this.qCount += 1;
  }

  public dequeue(outSlot: i32*): bool {
    if (this.qCount <= 0) return false;
    unsafe { outSlot[0] = this.qIdx[this.qHead];
    outSlot[1] = this.qStage[this.qHead]; }
    this.qHead = (this.qHead + 1) % this.qCap;
    this.qCount -= 1;
    return true;
  }

  public recordFailure(stageLabel: String, relPath: String, detail: String): void {
    this.failed += 1;
    this.failures.writeString("FAIL [" as u8*);
    this.failures.writeView(stageLabel);
    this.failures.writeString("] " as u8*);
    this.failures.writeView(relPath);
    if (detail.len > 0) {
      this.failures.writeString(": " as u8*);
      this.failures.writeView(detail);
    }
    this.failures.writeByte(10);
  }

  public setTestResult(idx: i32, outcome: u8, exitCode: i32, output: String): void {
    unsafe {
      let startNs = this.testStartNs[idx];
      let durMs: i32 = 0;
      if (startNs > (0 as i64)) {
        let diff = nowNs() - startNs;
        if (diff > (0 as i64)) durMs = (diff / (1000000 as i64)) as i32;
      }
      this.testDurationMs[idx] = durMs;
      this.testOutcome[idx] = outcome;
      this.testExitCode[idx] = exitCode;
      if (output.len > 0) {
        let oc = cloneCStrBytes(output);
        this.testOutputPtr[idx] = oc.data as usize;
        this.testOutputLen[idx] = oc.len as i32;
      } else {
        this.testOutputPtr[idx] = 0;
        this.testOutputLen[idx] = 0;
      }
    }
  }

  public emitJsonSummary(totalDurationMs: i32): void {
    let bb = new ByteBuffer(4096);
    bb.writeString("{\"summary\":{\"passed\":" as u8*);
    bb.writeDecimalI32(this.passed);
    bb.writeString(",\"failed\":" as u8*);
    bb.writeDecimalI32(this.failed);
    bb.writeString(",\"durationMs\":" as u8*);
    bb.writeDecimalI32(totalDurationMs);
    bb.writeString("},\"tests\":[" as u8*);
    let emitted = 0;
    for (let i = 0; i < this.testCount; i += 1) {
      unsafe {
        let oc = this.testOutcome[i];
        if (oc != OUTCOME_PASSED && oc != OUTCOME_FAILED) continue;
        if (emitted > 0) bb.writeByte(44);
        let fp = String.new(this.testPathPtr[i], this.testPathLen[i] as isize);
        let name = pathTestName(fp);
        let out = String.new(this.testOutputPtr[i], this.testOutputLen[i] as isize);
        bb.writeString("{\"file\":\"" as u8*);
        writeJsonEscaped(bb, fp);
        bb.writeString("\",\"name\":\"" as u8*);
        writeJsonEscaped(bb, name);
        bb.writeString("\",\"passed\":" as u8*);
        if (oc == OUTCOME_PASSED) bb.writeString("true" as u8*);
        else bb.writeString("false" as u8*);
        bb.writeString(",\"durationMs\":" as u8*);
        bb.writeDecimalI32(this.testDurationMs[i]);
        bb.writeString(",\"exitCode\":" as u8*);
        bb.writeDecimalI32(this.testExitCode[i]);
        bb.writeString(",\"output\":\"" as u8*);
        writeJsonEscaped(bb, out);
        bb.writeString("\"}" as u8*);
        emitted += 1;
      }
    }
    bb.writeString("]}\n" as u8*);
    printOutStr(bb.toView());
  }
}

function discoverRecursive(st: TestRunnerState, dirPath: String, depth: i32): void {
  if (depth > 16) return;
  let k = pathKind(dirPath.data as usize, dirPath.len as usize);
  if (k == (FileKind.Regular as i32)) {
    if (dirPath.endsWith(".test.ms")) {
      st.addTestPath(dirPath);
    }
    return;
  }
  if (k != (FileKind.Directory as i32)) return;

  let fd = openDirectory(dirPath.data as usize, dirPath.len as usize);
  if (fd < 0) return;

  let bufCap = 16384;
  unsafe { let buf = alloc(bufCap as usize) as u8*;
  let cookie: i64 = 0 as i64;
  let subPathsPtr = alloc((256 * sizeof(usize)) as usize) as usize*;
  let subPathsLen = alloc((256 * 4) as usize) as i32*;
  let subCount = 0;
  let subCap = 256;

  while (true) {
    let used = readDirectoryRaw(fd, buf as usize, bufCap as usize, cookie);
    if (used <= 0) break;
    let off = 0;
    let advanced = false;
    while (off + 24 <= used) {
      let dNext = ((buf as usize) + (off as usize)) as i64*;
      let nextCookie = dNext[0];
      let dNamlen = (((buf as usize) + (off as usize) + 16) as u32*)[0] as i32;
      let dType = buf[off + 20] as i32;
      if (off + 24 + dNamlen > used) break;
      cookie = nextCookie;
      advanced = true;
      let nameStr = String.new((buf as usize) + (off as usize) + 24, dNamlen as isize);
      let isDot = nameStr.len == 1 && nameStr.data[0] == 46u8;
      let isDotDot = nameStr.len == 2 && nameStr.data[0] == 46u8 && nameStr.data[1] == 46u8;
      if (!isDot && !isDotDot && dNamlen > 0) {
        let child = pathJoin(dirPath, nameStr);
        if (dType == (FileKind.Directory as i32)) {
          if (subCount >= subCap) {
            let nc = subCap * 2;
            let pSz = sizeof(usize);
            let npp = alloc((nc as usize) * pSz) as usize*;
            copyBytes(npp as usize, subPathsPtr as usize, (subCap as usize) * pSz);
            subPathsPtr = npp;
            let npl = alloc((nc * 4) as usize) as i32*;
            copyBytes(npl as usize, subPathsLen as usize, (subCap * 4) as usize);
            subPathsLen = npl;
            subCap = nc;
          }
          subPathsPtr[subCount] = child.data as usize;
          subPathsLen[subCount] = child.len as i32;
          subCount += 1;
        } else if (nameStr.endsWith(".test.ms")) {
          st.addTestPath(child);
        }
      }
      off += 24 + dNamlen;
    }
    if (!advanced) break;
  }
  let _ = closeDescriptor(fd);

  for (let i = 0; i < subCount; i += 1) {
    let sp = String.new(subPathsPtr[i], subPathsLen[i] as isize);
    discoverRecursive(st, sp, depth + 1);
  } }
}

function parseTestDirectives(
  st: TestRunnerState,
  idx: i32,
  tmpDir: String,
  runRootDir: String,
  backendC23: bool,
  forceFreestanding: bool,
  verifyFlag: String
): void {
  unsafe { let filePath = String.new(st.testPathPtr[idx], st.testPathLen[idx] as isize);
  let base = pathBaseNameNoExt(filePath);
  let cPath = buildIndexedPath(tmpDir, idx, base, ".c");
  let objPath = buildIndexedPath(tmpDir, idx, base, ".o");
  let binPath = buildIndexedPath(tmpDir, idx, base, "");
  let outPath = buildIndexedPath(tmpDir, idx, base, ".out");
  let errPath = buildIndexedPath(tmpDir, idx, base, ".err");
  let runDir = buildRunDir(runRootDir, idx);

  st.testCPathPtr[idx] = cPath.data as usize;
  st.testCPathLen[idx] = cPath.len as i32;
  st.testObjPathPtr[idx] = objPath.data as usize;
  st.testObjPathLen[idx] = objPath.len as i32;
  st.testBinPathPtr[idx] = binPath.data as usize;
  st.testBinPathLen[idx] = binPath.len as i32;
  st.testOutPathPtr[idx] = outPath.data as usize;
  st.testOutPathLen[idx] = outPath.len as i32;
  st.testErrPathPtr[idx] = errPath.data as usize;
  st.testErrPathLen[idx] = errPath.len as i32;
  st.testRunDirPtr[idx] = runDir.data as usize;
  st.testRunDirLen[idx] = runDir.len as i32;

  if (forceFreestanding || strContains(filePath, "testsuite/modelscript/baremetal")) {
    st.testIsBaremetal[idx] = 1u8;
  }
  if (backendC23 || forceFreestanding || st.testIsBaremetal[idx] != 0u8) {
    st.testUseC23[idx] = 1u8;
  } else {
    st.testUseC23[idx] = 0u8;
  }

  let src = readSmallFile(filePath);
  let fStart = st.flagCount;
  let hasVerifyFlag = false;

  // Scan line by line for `// expect-error`, `// expect-trap`, `// msc-flags:`
  let pos: isize = 0;
  while (pos < src.len) {
    let lineEnd = pos;
    while (lineEnd < src.len && src.data[lineEnd] != 10u8) lineEnd += 1;
    let trimmed = strTrim(src.slice(pos, lineEnd));
    if (trimmed.startsWith("//")) {
      let body = strTrim(trimmed.slice(2, trimmed.len));
      if (body.equals("expect-error")) {
        st.testExpectErr[idx] = 1u8;
      } else if (body.startsWith("expect-error:")) {
        st.testExpectErr[idx] = 1u8;
        let msg = strTrim(body.slice(13, body.len));
        if (msg.len > 0) {
          let mc = cloneCStrBytes(msg);
          st.testExpectErrMsgPtr[idx] = mc.data as usize;
          st.testExpectErrMsgLen[idx] = mc.len as i32;
        }
      } else if (body.equals("expect-trap") || body.startsWith("expect-trap ")) {
        st.testExpectTrap[idx] = 1u8;
      } else if (body.startsWith("msc-flags:")) {
        let fstr = strTrim(body.slice(10, body.len));
        let fp: isize = 0;
        while (fp < fstr.len) {
          while (fp < fstr.len && (fstr.data[fp] == 32u8 || fstr.data[fp] == 9u8)) fp += 1;
          let ts = fp;
          while (fp < fstr.len && fstr.data[fp] != 32u8 && fstr.data[fp] != 9u8) fp += 1;
          if (fp > ts) {
            let tok = fstr.slice(ts, fp);
            if (!tok.startsWith("--emit=")) {
              if (tok.startsWith("--verify=")) hasVerifyFlag = true;
              st.addFlag(tok);
            }
          }
        }
      }
    }
    pos = lineEnd + 1;
  }

  if (verifyFlag.len > 0 && !hasVerifyFlag) {
    st.addFlag(verifyFlag);
  }
  st.testFlagsStart[idx] = fStart;
  st.testFlagsCount[idx] = st.flagCount - fStart; }
}

function spawnStage(
  st: TestRunnerState,
  selfExe: String,
  idx: i32,
  stage: i32,
  releaseMode: bool,
  extraFlagsPtr: usize*,
  extraFlagsLen: i32*,
  extraFlagCount: i32
): i32 {
  unsafe { let filePath = String.new(st.testPathPtr[idx], st.testPathLen[idx] as isize);
  let cPath = String.new(st.testCPathPtr[idx], st.testCPathLen[idx] as isize);
  let objPath = String.new(st.testObjPathPtr[idx], st.testObjPathLen[idx] as isize);
  let binPath = String.new(st.testBinPathPtr[idx], st.testBinPathLen[idx] as isize);
  let outPath = String.new(st.testOutPathPtr[idx], st.testOutPathLen[idx] as isize);
  let errPath = String.new(st.testErrPathPtr[idx], st.testErrPathLen[idx] as isize);
  let runDir = String.new(st.testRunDirPtr[idx], st.testRunDirLen[idx] as isize);

  let argv = alloc((MAX_ARGS_CAP * 8) as usize) as u32*;
  let argc = 0;

  if (stage == STAGE_EMIT) {
    let useC23 = st.testUseC23[idx] != 0u8;
    argc = pushArg(argv, argc, selfExe);
    argc = pushArg(argv, argc, filePath);
    if (useC23) {
      argc = pushArg(argv, argc, "--emit=c23");
      argc = pushArg(argv, argc, "-o");
      argc = pushArg(argv, argc, cPath);
    } else {
      argc = pushArg(argv, argc, "--emit=elf-x64");
      argc = pushArg(argv, argc, "-o");
      argc = pushArg(argv, argc, binPath);
    }
    for (let e = 0; e < extraFlagCount; e += 1) {
      argc = pushArg(argv, argc, String.new(extraFlagsPtr[e], extraFlagsLen[e] as isize));
    }
    let fs = st.testFlagsStart[idx];
    let fc = st.testFlagsCount[idx];
    for (let f = 0; f < fc; f += 1) {
      argc = pushArg(argv, argc, String.new(st.flagPtr[fs + f], st.flagLen[fs + f] as isize));
    }
    return msPosixSpawnIo(
      selfExe.data as usize,
      selfExe.len as i32,
      argv as usize,
      argc,
      0,
      0,
      0,
      0,
      errPath.data as usize,
      errPath.len as i32
    );
  }

  if (stage == STAGE_FREESTANDING) {
    let clangStr: String = "clang";
    argc = pushArg(argv, argc, clangStr);
    argc = pushArg(argv, argc, "-std=c23");
    argc = pushArg(argv, argc, "-O2");
    argc = pushArg(argv, argc, "-ffreestanding");
    argc = pushArg(argv, argc, "-nostdlib");
    argc = pushArg(argv, argc, "-fno-builtin");
    argc = pushArg(argv, argc, "-DMS_FREESTANDING");
    argc = pushArg(argv, argc, "-c");
    argc = pushArg(argv, argc, cPath);
    argc = pushArg(argv, argc, "-o");
    argc = pushArg(argv, argc, objPath);
    return msPosixSpawnIo(
      clangStr.data as usize,
      clangStr.len as i32,
      argv as usize,
      argc,
      0,
      0,
      0,
      0,
      errPath.data as usize,
      errPath.len as i32
    );
  }

  if (stage == STAGE_CC) {
    let clangStr: String = "clang";
    argc = pushArg(argv, argc, clangStr);
    argc = pushArg(argv, argc, "-std=c23");
    if (releaseMode) {
      argc = pushArg(argv, argc, "-O3");
      argc = pushArg(argv, argc, "-march=native");
      argc = pushArg(argv, argc, "-flto");
    } else {
      argc = pushArg(argv, argc, "-O2");
    }
    argc = pushArg(argv, argc, "-pthread");
    argc = pushArg(argv, argc, "-DMS_TEST_MAIN");
    argc = pushArg(argv, argc, cPath);
    argc = pushArg(argv, argc, "-lm");
    loadPackageDefaultsFromDir(filePath);
    let depCount = getPkgNativeDepCount();
    for (let di = 0; di < depCount; di += 1) {
      if (argc + 2 >= MAX_ARGS_CAP) break;
      let linkFlag = getPkgNativeDepLinkFlagAt(di);
      if (linkFlag.isValid() && linkFlag.len > 0) {
        argc = pushArg(argv, argc, linkFlag);
      }
    }
    argc = pushArg(argv, argc, "-o");
    argc = pushArg(argv, argc, binPath);
    return msPosixSpawnIo(
      clangStr.data as usize,
      clangStr.len as i32,
      argv as usize,
      argc,
      0,
      0,
      0,
      0,
      errPath.data as usize,
      errPath.len as i32
    );
  }

  if (stage == STAGE_RUN) {
    if (st.testUseC23[idx] == 0u8) {
      let _ = runChmodX(binPath);
    }
    let distSub = buildRunDistDir(runDir);
    let _ = runMkdirP(distSub);
    argc = pushArg(argv, argc, binPath);
    return msPosixSpawnIo(
      binPath.data as usize,
      binPath.len as i32,
      argv as usize,
      argc,
      runDir.data as usize,
      runDir.len as i32,
      outPath.data as usize,
      outPath.len as i32,
      errPath.data as usize,
      errPath.len as i32
    );
  } }

  return -1;
}

function handleStageComplete(
  st: TestRunnerState,
  idx: i32,
  stage: i32,
  exitCode: i32,
  verbose: bool,
  jsonMode: bool
): void {
  unsafe { let filePath = String.new(st.testPathPtr[idx], st.testPathLen[idx] as isize);
  let errPath = String.new(st.testErrPathPtr[idx], st.testErrPathLen[idx] as isize);
  let outPath = String.new(st.testOutPathPtr[idx], st.testOutPathLen[idx] as isize);

  if (stage == STAGE_EMIT) {
    if (st.testExpectErr[idx] != 0u8) {
      if (exitCode == 0) {
        let msg: String = "expected compile error, got exit=0";
        st.recordFailure("expect-error", filePath, msg);
        st.setTestResult(idx, OUTCOME_FAILED, exitCode, msg);
        return;
      }
      let got = readSmallFile(errPath);
      if (st.testExpectErrMsgLen[idx] > 0) {
        let want = String.new(st.testExpectErrMsgPtr[idx], st.testExpectErrMsgLen[idx] as isize);
        if (!strContains(got, want)) {
          let db = new ByteBuffer(256);
          db.writeString("expected \"" as u8*);
          db.writeView(want);
          db.writeString("\" in stderr" as u8*);
          st.recordFailure("expect-error", filePath, db.toView());
          st.setTestResult(idx, OUTCOME_FAILED, exitCode, db.toView());
          return;
        }
      }
      st.passed += 1;
      st.setTestResult(idx, OUTCOME_PASSED, exitCode, strTrim(got));
      if (verbose && !jsonMode) {
        let lb = new ByteBuffer(filePath.len + 32);
        lb.writeString("  PASS " as u8*);
        lb.writeView(filePath);
        lb.writeString(" (expect-error)\n" as u8*);
        printOutStr(lb.toView());
      }
      return;
    }

    if (exitCode != 0) {
      let errOut = strTrim(readSmallFile(errPath));
      st.recordFailure("emit", filePath, errOut);
      st.setTestResult(idx, OUTCOME_FAILED, exitCode, errOut);
      return;
    }
    if (st.testIsBaremetal[idx] != 0u8) {
      st.enqueue(idx, STAGE_FREESTANDING);
    } else if (st.testUseC23[idx] != 0u8) {
      st.enqueue(idx, STAGE_CC);
    } else {
      st.enqueue(idx, STAGE_RUN);
    }
    return;
  }

  if (stage == STAGE_FREESTANDING) {
    if (exitCode != 0) {
      let errOut = strTrim(readSmallFile(errPath));
      st.recordFailure("freestanding", filePath, errOut);
      st.setTestResult(idx, OUTCOME_FAILED, exitCode, errOut);
      return;
    }
    st.enqueue(idx, STAGE_CC);
    return;
  }

  if (stage == STAGE_CC) {
    if (exitCode != 0) {
      let errOut = strTrim(readSmallFile(errPath));
      st.recordFailure("clang", filePath, errOut);
      st.setTestResult(idx, OUTCOME_FAILED, exitCode, errOut);
      return;
    }
    st.enqueue(idx, STAGE_RUN);
    return;
  }

  if (stage == STAGE_RUN) {
    let expectTrap = st.testExpectTrap[idx] != 0u8;
    let ok = (exitCode != 0) if expectTrap else (exitCode == 0);
    if (!ok) {
      let detail = strTrim(readSmallFile(errPath));
      if (detail.len == 0) detail = strTrim(readSmallFile(outPath));
      let db = new ByteBuffer(detail.len + 64);
      db.writeString("exit=" as u8*);
      db.writeDecimalI32(exitCode);
      if (detail.len > 0) {
        db.writeString(" " as u8*);
        db.writeView(detail);
      }
      st.recordFailure("run", filePath, db.toView());
      st.setTestResult(idx, OUTCOME_FAILED, exitCode, detail);
      return;
    }
    let out = strTrim(readSmallFile(outPath));
    if (out.len == 0) out = strTrim(readSmallFile(errPath));
    st.passed += 1;
    st.setTestResult(idx, OUTCOME_PASSED, exitCode, out);
    if (verbose && !jsonMode) {
      let lb = new ByteBuffer(filePath.len + 16);
      lb.writeString("  PASS " as u8*);
      lb.writeView(filePath);
      lb.writeByte(10);
      printOutStr(lb.toView());
    }
  } }
}

export function runNativeTests(argc: i32, startArgIdx: i32): i32 {
  let exeBuf = alloc(4097);
  unsafe { let exeLen = msPosixSelfExe(exeBuf, 4096);
  if (exeLen <= 0) {
    printErrStr("error: 'msc test' requires native msc_native (run 'make build-native' first)\n");
    return 1;
  }
  let selfExe = String.new(exeBuf, exeLen as isize);

  let cpuCount = msPosixCpuCount();
  let jobs = cpuCount;
  if (jobs > 8) jobs = 8;
  if (jobs < 1) jobs = 1;
  let releaseMode = false;
  let forceFreestanding = false;
  let backendC23 = false;
  let jsonMode = false;
  let verbose = false;
  let fuzzSchedule = false;
  let fuzzIters = 1;
  let fuzzSeed = 1337;
  let verifyFlag: String = "";

  let extraFlagsPtr = alloc((MAX_EXTRA_FLAGS * sizeof(usize)) as usize) as usize*;
  let extraFlagsLen = alloc((MAX_EXTRA_FLAGS * 4) as usize) as i32*;
  let extraFlagCount = 0;

  let targetsPtr = alloc((64 * sizeof(usize)) as usize) as usize*;
  let targetsLen = alloc((64 * 4) as usize) as i32*;
  let targetCount = 0;

  let jobsPrefix: String = "--jobs=";
  let verifyPrefix: String = "--verify=";
  let mscFlagPrefix: String = "--msc-flag=";
  let backendPrefix: String = "--backend=";
  let formatPrefix: String = "--format=";
  let fuzzItersPrefix: String = "--fuzz-iters=";
  let fuzzSeedPrefix: String = "--fuzz-seed=";

  let i = startArgIdx;
  while (i < argc) {
    let arg = readCliArg(i);
    if (arg.equals("--release")) {
      releaseMode = true;
    } else if (arg.equals("--freestanding")) {
      forceFreestanding = true;
      backendC23 = true;
    } else if (arg.equals("--fuzz-schedule")) {
      fuzzSchedule = true;
      if (fuzzIters < 3) fuzzIters = 3;
    } else if (arg.startsWith(fuzzItersPrefix)) {
      let fi = parsePosInt(arg.slice(fuzzItersPrefix.len, arg.len));
      if (fi < 1) {
        printErrStr("error: invalid --fuzz-iters value\n");
        return 1;
      }
      fuzzSchedule = true;
      fuzzIters = fi;
    } else if (arg.startsWith(fuzzSeedPrefix)) {
      let fsVal = parsePosInt(arg.slice(fuzzSeedPrefix.len, arg.len));
      if (fsVal < 0) {
        printErrStr("error: invalid --fuzz-seed value\n");
        return 1;
      }
      fuzzSeed = fsVal;
    } else if (arg.startsWith(backendPrefix)) {
      let bv = arg.slice(backendPrefix.len, arg.len);
      if (bv.equals("elf-x64")) {
        backendC23 = false;
      } else if (bv.equals("c23")) {
        backendC23 = true;
      } else {
        printErrStr("error: invalid --backend value (expected elf-x64 or c23)\n");
        return 1;
      }
    } else if (arg.startsWith(formatPrefix)) {
      let fv = arg.slice(formatPrefix.len, arg.len);
      if (fv.equals("text")) {
        jsonMode = false;
      } else if (fv.equals("json")) {
        jsonMode = true;
      } else {
        printErrStr("error: invalid --format value (expected text or json)\n");
        return 1;
      }
    } else if (arg.equals("--verbose") || arg.equals("-v")) {
      verbose = true;
    } else if (arg.equals("--help") || arg.equals("-h")) {
      printOutStr("usage: msc test [--jobs=N] [--backend=elf-x64|c23] [--format=text|json] [--release] [--freestanding] [--fuzz-schedule] [--fuzz-iters=N] [--fuzz-seed=S] [--verify=<mode>] [--msc-flag=<f>] [--verbose] [paths...]\n");
      return 0;
    } else if (arg.startsWith(jobsPrefix)) {
      let j = parsePosInt(arg.slice(jobsPrefix.len, arg.len));
      if (j < 1) {
        printErrStr("error: invalid --jobs value\n");
        return 1;
      }
      jobs = j;
    } else if (arg.startsWith(verifyPrefix)) {
      verifyFlag = cloneCStrBytes(arg);
    } else if (arg.startsWith(mscFlagPrefix)) {
      if (extraFlagCount < MAX_EXTRA_FLAGS) {
        let f = cloneCStrBytes(arg.slice(mscFlagPrefix.len, arg.len));
        extraFlagsPtr[extraFlagCount] = f.data as usize;
        extraFlagsLen[extraFlagCount] = f.len as i32;
        extraFlagCount += 1;
      }
    } else if (targetCount < 64) {
      let tc = cloneCStrBytes(arg);
      targetsPtr[targetCount] = tc.data as usize;
      targetsLen[targetCount] = tc.len as i32;
      targetCount += 1;
    }
    i += 1;
  }

  if (jobs > MAX_ACTIVE_SLOTS) jobs = MAX_ACTIVE_SLOTS;

  let tStart = nowNs();
  let pair = alloc(8) as i32*;
  let statusSlot = alloc(4) as i32*;
  let tmpDir: String = "dist/.msc-test-tmp";
  let runRootDir: String = "dist/.msc-test-tmp/run";
  let skipExpectErr = verifyFlag.equals("--verify=off");
  if (forceFreestanding) {
    backendC23 = true;
  }

  let fuzzIter = 0;
  let lastFailed = 0;
  while (fuzzIter < fuzzIters) {
    let curSeed = fuzzSeed + fuzzIter;
    if (fuzzSchedule && !jsonMode) {
      let fb = new ByteBuffer(96);
      fb.writeString("[msc test] fuzz-schedule iter " as u8*);
      fb.writeDecimalI32(fuzzIter + 1);
      fb.writeString("/" as u8*);
      fb.writeDecimalI32(fuzzIters);
      fb.writeString(" (seed=" as u8*);
      fb.writeDecimalI32(curSeed);
      fb.writeString(")\n" as u8*);
      printOutStr(fb.toView());
    }

    let st = new TestRunnerState();

    if (targetCount > 0) {
      for (let ti = 0; ti < targetCount; ti += 1) {
        discoverRecursive(st, String.new(targetsPtr[ti], targetsLen[ti] as isize), 0);
      }
    } else {
      discoverRecursive(st, "testsuite/modelscript/operators", 0);
      discoverRecursive(st, "testsuite/modelscript/control-flow", 0);
      discoverRecursive(st, "testsuite/modelscript/functions", 0);
      discoverRecursive(st, "testsuite/modelscript/generics", 0);
      discoverRecursive(st, "testsuite/modelscript/syntax", 0);
      discoverRecursive(st, "testsuite/modelscript/simd", 0);
      discoverRecursive(st, "testsuite/modelscript/memory", 0);
      discoverRecursive(st, "testsuite/modelscript/pointers", 0);
      discoverRecursive(st, "testsuite/modelscript/types", 0);
      discoverRecursive(st, "testsuite/modelscript/contracts", 0);
      discoverRecursive(st, "testsuite/modelscript/baremetal", 0);
      discoverRecursive(st, "packages/std/tests", 0);
      discoverRecursive(st, "tools/bootstrap/tests", 0);
    }

    let _ = runRmRf(tmpDir);
    if (runMkdirP(runRootDir) != 0) {
      printErrStr("error: failed to create dist/.msc-test-tmp/run\n");
      return 1;
    }

    for (let ti = 0; ti < st.testCount; ti += 1) {
      parseTestDirectives(st, ti, tmpDir, runRootDir, backendC23, forceFreestanding, verifyFlag);
      if (skipExpectErr && st.testExpectErr[ti] != 0u8) {
        st.skipped += 1;
        st.testOutcome[ti] = OUTCOME_SKIPPED;
      } else {
        st.enqueue(ti, STAGE_EMIT);
      }
    }

    while (st.qCount > 0 || st.activeCount > 0) {
      while (st.activeCount < jobs && st.dequeue(pair)) {
        let tidx = pair[0];
        let tstage = pair[1];
        let slot = -1;
        for (let s = 0; s < jobs; s += 1) {
          if (st.slotPid[s] < 0) {
            slot = s;
            break;
          }
        }
        if (slot < 0) break;
        if (tstage == STAGE_EMIT) {
          st.testStartNs[tidx] = nowNs();
        }
        let pid = spawnStage(st, selfExe, tidx, tstage, releaseMode, extraFlagsPtr, extraFlagsLen, extraFlagCount);
        if (pid < 0) {
          let fp = String.new(st.testPathPtr[tidx], st.testPathLen[tidx] as isize);
          let msg: String = "ms_posix_spawn_io failed";
          st.recordFailure("spawn", fp, msg);
          st.setTestResult(tidx, OUTCOME_FAILED, -1, msg);
        } else {
          st.slotPid[slot] = pid;
          st.slotTestIdx[slot] = tidx;
          st.slotStage[slot] = tstage;
          st.activeCount += 1;
        }
      }

      if (st.activeCount > 0) {
        statusSlot[0] = 0;
        let reaped = msPosixWaitpid(-1, statusSlot as usize);
        if (reaped == -4) continue; // EINTR
        if (reaped < 0) break;
        for (let s = 0; s < jobs; s += 1) {
          if (st.slotPid[s] == reaped) {
            let tidx = st.slotTestIdx[s];
            let tstage = st.slotStage[s];
            st.slotPid[s] = -1;
            st.slotTestIdx[s] = -1;
            st.slotStage[s] = STAGE_DONE;
            st.activeCount -= 1;
            handleStageComplete(st, tidx, tstage, statusSlot[0], verbose, jsonMode);
            break;
          }
        }
      }
    }

    let _ = runRmRf(tmpDir);

    let elapsedMs = ((nowNs() - tStart) / (1000000 as i64)) as i32;
    if (jsonMode) {
      st.emitJsonSummary(elapsedMs);
    } else {
      if (st.failures.len > 0) {
        printError(st.failures.data as usize, st.failures.len as usize);
      }
      let sum = new ByteBuffer(128);
      sum.writeString("[msc test] " as u8*);
      sum.writeDecimalI32(st.passed);
      sum.writeString(" passed, " as u8*);
      sum.writeDecimalI32(st.failed);
      sum.writeString(" failed, " as u8*);
      sum.writeDecimalI32(st.skipped);
      sum.writeString(" skipped across " as u8*);
      sum.writeDecimalI32(st.testCount);
      sum.writeString(" file(s) in " as u8*);
      sum.writeDecimalI32(elapsedMs);
      sum.writeString("ms (jobs=" as u8*);
      sum.writeDecimalI32(jobs);
      sum.writeString(")\n" as u8*);
      printOutStr(sum.toView());
    }

    if (st.failed > 0) {
      if (fuzzSchedule && !jsonMode) {
        let fbErr = new ByteBuffer(64);
        fbErr.writeString("[msc test] fuzz-schedule FAILED at seed=" as u8*);
        fbErr.writeDecimalI32(curSeed);
        fbErr.writeString("\n" as u8*);
        printErrStr(fbErr.toView());
      }
      lastFailed = 1;
      break;
    }
    fuzzIter += 1;
  }

  return lastFailed; }
}
