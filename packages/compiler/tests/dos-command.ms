// SPDX-License-Identifier: AGPL-3.0-or-later
// DOS-like COMMAND.ELF Shell (compiled with `elf64.ms --userland`):
//   - Executes AUTOEXEC.BAT on boot if present
//   - Interactive C:\> prompt with case-insensitive commands
//   - callPtr command table: DIR, TYPE, COPY, DEL, REN, CLS, ECHO, VER, PAUSE, BEEP, EXIT
//   - Foreground EXEC of external .ELF binaries (e.g. HELLO.ELF)
import { alloc, arenaInit } from "../stage0/arena";
import {
  dosBeep,
  dosChcp,
  dosChdir,
  dosCls,
  dosDelete,
  dosDhcp,
  dosDir,
  dosDnsResolve,
  dosExec,
  dosExecLinux,
  dosExit,
  dosGetApTasksRun,
  dosGetApTicks,
  dosGetCpuCount,
  dosGetPid,
  dosGetTicks,
  dosGfxText,
  dosGuiTerm,
  dosHttpGet,
  dosKill,
  dosMkdir,
  dosNvmeRead,
  dosNvmeWrite,
  dosPing,
  dosPs,
  dosReadFile,
  dosReadKey,
  dosRename,
  dosRmdir,
  dosSetDrive,
  dosSleep,
  dosSpawn,
  dosTftpGet,
  dosWaitPid,
  dosWrite,
  dosWriteFile,
  dosXhciStatus,
  dosYield,
} from "../std/sys/dos/dos";

function strLenZ(p: usize): i32 {
  let n: i32 = 0;
  while (load<u8>(p + (n as usize)) != (0 as u8)) n += 1;
  return n;
}

function dosPrint(s: ptr<u8>): void {
  let p: usize = s as usize;
  dosWrite(p, strLenZ(p));
}

function toUpper(c: i32): i32 {
  if (c >= 97 && c <= 122) return c - 32;
  return c;
}

function cmdEq(tok: usize, upperLit: ptr<u8>): bool {
  let b: usize = upperLit as usize;
  let i: i32 = 0;
  while (true) {
    let ca: i32 = toUpper(load<u8>(tok + (i as usize)) as i32);
    let cb: i32 = load<u8>(b + (i as usize)) as i32;
    if (ca != cb) return false;
    if (cb == 0) return true;
    i += 1;
  }
  return false;
}

function splitArgs(line: usize, len: i32, toks: usize, maxToks: i32): i32 {
  let n: i32 = 0;
  let i: i32 = 0;
  while (i < len && n < maxToks) {
    while (i < len && (load<u8>(line + (i as usize)) as i32) <= 32) i += 1;
    if (i >= len) break;
    store<i64>(toks + ((n * 8) as usize), (line + (i as usize)) as i64);
    n += 1;
    while (i < len && (load<u8>(line + (i as usize)) as i32) > 32) i += 1;
    store<u8>(line + (i as usize), 0 as u8);
    i += 1;
  }
  return n;
}

function cmdDir(toks: usize, argc: i32): i32 {
  let buf: usize = alloc(1024);
  let n: i32 = dosDir(buf, 1024);
  dosPrint(" Volume in drive C is MSX-DOS\n" as ptr<u8>);
  if (n > 0) dosWrite(buf, n);
  return 0;
}

function cmdType(toks: usize, argc: i32): i32 {
  if (argc < 2) { dosPrint("Required parameter missing\n" as ptr<u8>); return 1; }
  let path: usize = load<i64>(toks + 8) as usize;
  let buf: usize = alloc(4096);
  let n: i32 = dosReadFile(path, buf, 4096);
  if (n < 0) { dosPrint("File not found\n" as ptr<u8>); return 1; }
  dosWrite(buf, n);
  return 0;
}

function cmdCopy(toks: usize, argc: i32): i32 {
  if (argc < 3) { dosPrint("Required parameter missing\n" as ptr<u8>); return 1; }
  let src: usize = load<i64>(toks + 8) as usize;
  let dst: usize = load<i64>(toks + 16) as usize;
  let buf: usize = alloc(4096);
  let n: i32 = dosReadFile(src, buf, 4096);
  if (n < 0) { dosPrint("File not found\n" as ptr<u8>); return 1; }
  if (dosWriteFile(dst, buf, n) < 0) { dosPrint("Write error\n" as ptr<u8>); return 1; }
  dosPrint("        1 file(s) copied.\n" as ptr<u8>);
  return 0;
}

function cmdDel(toks: usize, argc: i32): i32 {
  if (argc < 2) { dosPrint("Required parameter missing\n" as ptr<u8>); return 1; }
  let path: usize = load<i64>(toks + 8) as usize;
  if (dosDelete(path) != 0) { dosPrint("File not found\n" as ptr<u8>); return 1; }
  return 0;
}

function cmdRen(toks: usize, argc: i32): i32 {
  if (argc < 3) { dosPrint("Required parameter missing\n" as ptr<u8>); return 1; }
  let oldP: usize = load<i64>(toks + 8) as usize;
  let newP: usize = load<i64>(toks + 16) as usize;
  if (dosRename(oldP, newP) != 0) { dosPrint("File not found\n" as ptr<u8>); return 1; }
  return 0;
}

function cmdCls(toks: usize, argc: i32): i32 {
  dosCls();
  return 0;
}

function cmdEcho(toks: usize, argc: i32): i32 {
  let sp: usize = alloc(2); store<u8>(sp, 32 as u8);
  let nl: usize = alloc(2); store<u8>(nl, 10 as u8);
  for (let i: i32 = 1; i < argc; i++) {
    if (i > 1) dosWrite(sp, 1);
    let arg: usize = load<i64>(toks + ((i * 8) as usize)) as usize;
    dosWrite(arg, strLenZ(arg));
  }
  dosWrite(nl, 1);
  return 0;
}

function cmdVer(toks: usize, argc: i32): i32 {
  dosPrint("MSX-DOS Version 1.0 (x86_64)\n" as ptr<u8>);
  return 0;
}

function cmdPause(toks: usize, argc: i32): i32 {
  dosSleep(5);
  return 0;
}

function cmdBeep(toks: usize, argc: i32): i32 {
  dosBeep(880, 10);
  return 0;
}

function cmdExit(toks: usize, argc: i32): i32 {
  return -999;
}

function cmdCd(toks: usize, argc: i32): i32 {
  if (argc < 2) { dosPrint("Required parameter missing\n" as ptr<u8>); return 1; }
  let path: usize = load<i64>(toks + 8) as usize;
  if (dosChdir(path) != 0) { dosPrint("Invalid directory\n" as ptr<u8>); return 1; }
  return 0;
}

function cmdMd(toks: usize, argc: i32): i32 {
  if (argc < 2) { dosPrint("Required parameter missing\n" as ptr<u8>); return 1; }
  let path: usize = load<i64>(toks + 8) as usize;
  if (dosMkdir(path) != 0) { dosPrint("Unable to create directory\n" as ptr<u8>); return 1; }
  return 0;
}

function cmdRd(toks: usize, argc: i32): i32 {
  if (argc < 2) { dosPrint("Required parameter missing\n" as ptr<u8>); return 1; }
  let path: usize = load<i64>(toks + 8) as usize;
  if (dosRmdir(path) != 0) { dosPrint("Invalid path, not directory\n" as ptr<u8>); return 1; }
  return 0;
}

function parseIntZ(p: usize): i32 {
  let v: i32 = 0;
  let i: i32 = 0;
  while (true) {
    let c: i32 = load<u8>(p + (i as usize)) as i32;
    if (c < 48 || c > 57) break;
    v = v * 10 + (c - 48);
    i += 1;
  }
  return v;
}

function cmdChcp(toks: usize, argc: i32): i32 {
  if (argc < 2) { dosPrint("CHCP <437|720|65001>\n" as ptr<u8>); return 1; }
  let cp: i32 = parseIntZ(load<i64>(toks + 8) as usize);
  let rc: i32 = dosChcp(cp);
  if (rc < 0) { dosPrint("Invalid code page\n" as ptr<u8>); return 1; }
  if (cp == 720 || cp == 65001) {
    dosPrint("Active code page: 720 (Arabic)\n" as ptr<u8>);
  } else {
    dosPrint("Active code page: 437\n" as ptr<u8>);
  }
  return 0;
}

const CMD_COUNT: i32 = 41;
let gCurDriveChar: u8 = 67 as u8; // 'C'
let gCmdNames: usize = 0;
let gCmdFns: usize = 0;
let gEnvKeys: usize = 0;
let gEnvVals: usize = 0;
let gEnvCnt: i32 = 0;
let gExpBuf: usize = 0;
let gErrorLevel: i32 = 0;
let gErrLevelStr: usize = 0;
let gBatArgs: usize = 0;
let gBatArgCnt: i32 = 0;
let gBatShift: i32 = 0;
let gBatDepth: i32 = 0;

function toUpperAscii(c: i32): i32 {
  if (c >= 97 && c <= 122) return c - 32;
  return c;
}

function envLookup(key: usize, kLen: i32): usize {
  for (let i: i32 = 0; i < gEnvCnt; i++) {
    let ek: usize = load<i64>(gEnvKeys + ((i * 8) as usize)) as usize;
    let isMatch: bool = true;
    for (let j: i32 = 0; j < kLen; j++) {
      if (toUpperAscii(load<u8>(ek + (j as usize)) as i32) != toUpperAscii(load<u8>(key + (j as usize)) as i32)) {
        isMatch = false; break;
      }
    }
    if (isMatch && load<u8>(ek + (kLen as usize)) == (0 as u8)) {
      return load<i64>(gEnvVals + ((i * 8) as usize)) as usize;
    }
  }
  return 0;
}

function cmdSet(toks: usize, argc: i32): i32 {
  if (gEnvKeys == 0) {
    gEnvKeys = alloc(16 * 8);
    gEnvVals = alloc(16 * 8);
  }
  if (argc < 2) {
    let eq: usize = alloc(2); store<u8>(eq, 61 as u8);
    let nl: usize = alloc(2); store<u8>(nl, 10 as u8);
    for (let i: i32 = 0; i < gEnvCnt; i++) {
      let ek: usize = load<i64>(gEnvKeys + ((i * 8) as usize)) as usize;
      let ev: usize = load<i64>(gEnvVals + ((i * 8) as usize)) as usize;
      dosWrite(ek, strLenZ(ek));
      dosWrite(eq, 1);
      dosWrite(ev, strLenZ(ev));
      dosWrite(nl, 1);
    }
    return 0;
  }
  let arg: usize = load<i64>(toks + 8) as usize;
  let alen: i32 = strLenZ(arg);
  let eqPos: i32 = -1;
  for (let i: i32 = 0; i < alen; i++) {
    if (load<u8>(arg + (i as usize)) == (61 as u8)) { eqPos = i; break; }
  }
  if (eqPos <= 0 || gEnvCnt >= 16) return 1;
  let kBuf: usize = alloc(64);
  for (let i: i32 = 0; i < eqPos && i < 63; i++) store<u8>(kBuf + (i as usize), load<u8>(arg + (i as usize)));
  store<u8>(kBuf + (eqPos as usize), 0 as u8);
  let vBuf: usize = alloc(128);
  let vLen: i32 = alen - eqPos - 1;
  for (let i: i32 = 0; i < vLen && i < 127; i++) store<u8>(vBuf + (i as usize), load<u8>(arg + ((eqPos + 1 + i) as usize)));
  store<u8>(vBuf + (vLen as usize), 0 as u8);
  store<i64>(gEnvKeys + ((gEnvCnt * 8) as usize), kBuf as i64);
  store<i64>(gEnvVals + ((gEnvCnt * 8) as usize), vBuf as i64);
  gEnvCnt += 1;
  return 0;
}

function parseIpBe(s: usize): i32 {
  let acc: i32 = 0;
  let oct: i32 = 0;
  let i: i32 = 0;
  while (true) {
    let c: i32 = load<u8>(s + (i as usize)) as i32;
    if (c >= 48 && c <= 57) {
      oct = oct * 10 + (c - 48);
    } else if (c == 46 || c == 0) {
      acc = (acc << 8) | (oct & 255);
      oct = 0;
      if (c == 0) break;
    } else {
      break;
    }
    i += 1;
  }
  return acc;
}

function cmdPing(toks: usize, argc: i32): i32 {
  let ipStr: usize = (argc >= 2) ? (load<i64>(toks + 8) as usize) : ("10.0.2.2" as ptr<u8> as usize);
  let ipBe: i32 = parseIpBe(ipStr);
  let rtt: i32 = dosPing(ipBe);
  if (rtt >= 0) {
    dosPrint("Reply from " as ptr<u8>);
    dosWrite(ipStr, strLenZ(ipStr));
    dosPrint(": bytes=16 time<10ms TTL=64\n" as ptr<u8>);
    return 0;
  }
  dosPrint("Request timed out.\n" as ptr<u8>);
  return 1;
}

function cmdTftp(toks: usize, argc: i32): i32 {
  if (argc < 3) { dosPrint("Usage: TFTP <ip> <remote> [local]\n" as ptr<u8>); return 1; }
  let ipBe: i32 = parseIpBe(load<i64>(toks + 8) as usize);
  let remote: usize = load<i64>(toks + 16) as usize;
  let local: usize = (argc >= 4) ? (load<i64>(toks + 24) as usize) : remote;
  let buf: usize = alloc(4096);
  let n: i32 = dosTftpGet(ipBe, remote, buf, 4096);
  if (n < 0) { dosPrint("TFTP transfer failed\n" as ptr<u8>); return 1; }
  dosWriteFile(local, buf, n);
  dosPrint("TFTP OK\n" as ptr<u8>);
  return 0;
}

function printIpBe(ip: i32): void {
  let b: usize = alloc(24);
  let pos: i32 = 0;
  for (let s: i32 = 24; s >= 0; s -= 8) {
    let oct: i32 = (ip >> s) & 255;
    if (oct >= 100) { store<u8>(b + (pos as usize), (48 + oct / 100) as u8); pos += 1; }
    if (oct >= 10) { store<u8>(b + (pos as usize), (48 + (oct / 10) % 10) as u8); pos += 1; }
    store<u8>(b + (pos as usize), (48 + (oct % 10)) as u8); pos += 1;
    if (s > 0) { store<u8>(b + (pos as usize), 46 as u8); pos += 1; }
  }
  store<u8>(b + (pos as usize), 10 as u8); pos += 1;
  dosWrite(b, pos);
}

function cmdDhcp(toks: usize, argc: i32): i32 {
  let ip: i32 = dosDhcp();
  if (ip == 0 || ip < 0 && ip > -10) { dosPrint("DHCP failed\n" as ptr<u8>); return 1; }
  dosPrint("DHCP IP: " as ptr<u8>);
  printIpBe(ip);
  return 0;
}

function cmdNslookup(toks: usize, argc: i32): i32 {
  if (argc < 2) return 1;
  let ip: i32 = dosDnsResolve(load<i64>(toks + 8) as usize);
  if (ip < 0 && ip > -10) { dosPrint("DNS failed\n" as ptr<u8>); return 1; }
  dosPrint("DNS IP: " as ptr<u8>);
  printIpBe(ip);
  return 0;
}

function cmdHttpGet(toks: usize, argc: i32): i32 {
  if (argc < 5) { dosPrint("Usage: HTTPGET <ip> <port> <path> <local>\n" as ptr<u8>); return 1; }
  let ipBe: i32 = parseIpBe(load<i64>(toks + 8) as usize);
  let portStr: usize = load<i64>(toks + 16) as usize;
  let port: i32 = 0;
  let pi: i32 = 0;
  while (load<u8>(portStr + (pi as usize)) >= (48 as u8) && load<u8>(portStr + (pi as usize)) <= (57 as u8)) {
    port = port * 10 + ((load<u8>(portStr + (pi as usize)) as i32) - 48);
    pi += 1;
  }
  let rPath: usize = load<i64>(toks + 24) as usize;
  let lPath: usize = load<i64>(toks + 32) as usize;
  let buf: usize = alloc(2048);
  let n: i32 = dosHttpGet(ipBe, port, rPath, buf, 2048);
  if (n < 0) { dosPrint("HTTP failed\n" as ptr<u8>); return 1; }
  dosWriteFile(lPath, buf, n);
  dosPrint("HTTP OK\n" as ptr<u8>);
  return 0;
}

function parseDecI64(tok: usize): i64 {
  let val: i64 = 0;
  let ti: i32 = 0;
  while (load<u8>(tok + (ti as usize)) >= (48 as u8) && load<u8>(tok + (ti as usize)) <= (57 as u8)) {
    val = val * 10 + ((load<u8>(tok + (ti as usize)) as i64) - 48);
    ti += 1;
  }
  return val;
}

function cmdNvme(toks: usize, argc: i32): i32 {
  let lba: i64 = 0;
  if (argc >= 2) {
    lba = parseDecI64(load<i64>(toks + 8) as usize);
  }
  dosYield();
  let sec: usize = alloc(512);
  let rc: i32 = dosNvmeRead(lba, sec);
  if (rc < 0) {
    dosPrint("NVME failed\n" as ptr<u8>);
    return 1;
  }
  let nLen: i32 = 0;
  while (nLen < 64 && load<u8>(sec + (nLen as usize)) >= (32 as u8) && load<u8>(sec + (nLen as usize)) < (127 as u8)) {
    nLen += 1;
  }
  dosPrint("NVME OK: " as ptr<u8>);
  store<u8>(sec + (nLen as usize), 0 as u8);
  if (nLen > 0) dosPrint(sec as ptr<u8>);
  dosPrint("\n" as ptr<u8>);
  return 0;
}

function cmdNvmeWrite(toks: usize, argc: i32): i32 {
  if (argc < 3) {
    dosPrint("Required parameter missing\n" as ptr<u8>);
    return 1;
  }
  let lba: i64 = parseDecI64(load<i64>(toks + 8) as usize);
  let sec: usize = alloc(512);
  for (let z: i32 = 0; z < 512; z++) store<u8>(sec + (z as usize), 0 as u8);
  let pos: i32 = 0;
  for (let i: i32 = 2; i < argc && pos < 511; i++) {
    if (i > 2) {
      store<u8>(sec + (pos as usize), 32 as u8);
      pos += 1;
    }
    let a: usize = load<i64>(toks + ((i * 8) as usize)) as usize;
    let k: i32 = 0;
    while (pos < 511) {
      let ch: u8 = load<u8>(a + (k as usize));
      if (ch == (0 as u8)) break;
      store<u8>(sec + (pos as usize), ch);
      pos += 1;
      k += 1;
    }
  }
  dosYield();
  let rc: i32 = dosNvmeWrite(lba, sec);
  if (rc < 0) {
    dosPrint("NVMEWRITE failed\n" as ptr<u8>);
    return 1;
  }
  dosPrint("NVMEWRITE OK\n" as ptr<u8>);
  return 0;
}

function printDecI32(val: i32): void {
  let numBuf: usize = alloc(16);
  let revBuf: usize = alloc(16);
  let n: i32 = 0;
  let v: i32 = val;
  if (v <= 0) {
    store<u8>(numBuf + 0, 48 as u8);
    store<u8>(numBuf + 1, 0 as u8);
  } else {
    while (v > 0 && n < 15) {
      store<u8>(revBuf + (n as usize), (48 + (v % 10)) as u8);
      v = v / 10;
      n += 1;
    }
    for (let i: i32 = 0; i < n; i++) {
      store<u8>(numBuf + (i as usize), load<u8>(revBuf + ((n - 1 - i) as usize)));
    }
    store<u8>(numBuf + (n as usize), 0 as u8);
  }
  dosPrint(numBuf as ptr<u8>);
}

function cmdPs(toks: usize, argc: i32): i32 {
  dosPrint("PID  STATE    NAME\n" as ptr<u8>);
  let buf: usize = alloc(1024);
  let n: i32 = dosPs(buf, 1024);
  if (n > 0) {
    dosWrite(buf, n);
    return 0;
  }
  let pid: i32 = dosGetPid();
  printDecI32(pid);
  dosPrint("    RUNNING  COMMAND.ELF\n" as ptr<u8>);
  return 0;
}

function cmdRunLinux(toks: usize, argc: i32): i32 {
  if (argc < 2) { dosPrint("Required parameter missing\n" as ptr<u8>); return 1; }
  let path: usize = load<i64>(toks + 8) as usize;
  let rc: i32 = dosExecLinux(path);
  if (rc < 0) { dosPrint("Linux ELF exec failed\n" as ptr<u8>); return 1; }
  return rc;
}

function cmdSpawn(toks: usize, argc: i32): i32 {
  if (argc < 2) { dosPrint("Required parameter missing\n" as ptr<u8>); return 1; }
  let path: usize = load<i64>(toks + 8) as usize;
  let pid: i32 = dosSpawn(path);
  if (pid < 0) { dosPrint("SPAWN failed\n" as ptr<u8>); return 1; }
  dosPrint("SPAWN PID " as ptr<u8>);
  printDecI32(pid);
  dosPrint("\n" as ptr<u8>);
  return 0;
}

function cmdKill(toks: usize, argc: i32): i32 {
  if (argc < 2) { dosPrint("Required parameter missing\n" as ptr<u8>); return 1; }
  let pid: i32 = parseIntZ(load<i64>(toks + 8) as usize);
  let rc: i32 = dosKill(pid);
  if (rc < 0) { dosPrint("KILL failed\n" as ptr<u8>); return 1; }
  dosPrint("KILLED PID " as ptr<u8>);
  printDecI32(pid);
  dosPrint("\n" as ptr<u8>);
  return 0;
}

function cmdWait(toks: usize, argc: i32): i32 {
  if (argc < 2) { dosPrint("Required parameter missing\n" as ptr<u8>); return 1; }
  let pid: i32 = parseIntZ(load<i64>(toks + 8) as usize);
  let rc: i32 = dosWaitPid(pid);
  while (rc == -2) {
    dosYield();
    rc = dosWaitPid(pid);
  }
  if (rc < 0) { dosPrint("WAIT failed\n" as ptr<u8>); return 1; }
  dosPrint("WAIT PID " as ptr<u8>);
  printDecI32(pid);
  dosPrint(" EXIT " as ptr<u8>);
  printDecI32(rc);
  dosPrint("\n" as ptr<u8>);
  return 0;
}

function cmdDriveC(toks: usize, argc: i32): i32 {
  if (dosSetDrive(0) != 0) { dosPrint("Drive C: not ready\n" as ptr<u8>); return 1; }
  gCurDriveChar = 67 as u8;
  return 0;
}

function cmdDriveD(toks: usize, argc: i32): i32 {
  if (dosSetDrive(1) != 0) { dosPrint("Drive D: not ready\n" as ptr<u8>); return 1; }
  gCurDriveChar = 68 as u8;
  return 0;
}

function cmdDriveE(toks: usize, argc: i32): i32 {
  if (dosSetDrive(2) != 0) { dosPrint("Drive E: not ready\n" as ptr<u8>); return 1; }
  gCurDriveChar = 69 as u8;
  return 0;
}

function cmdSmp(toks: usize, argc: i32): i32 {
  dosPrint("CPUS: " as ptr<u8>);
  printDecI32(dosGetCpuCount());
  dosPrint("\nAP_TICKS: " as ptr<u8>);
  printDecI32(dosGetApTicks());
  dosPrint("\nAP_TASKS: " as ptr<u8>);
  printDecI32(dosGetApTasksRun());
  dosPrint("\n" as ptr<u8>);
  return 0;
}

function cmdGfxText(toks: usize, argc: i32): i32 {
  let msg: usize = ("ModelScript VBE TTF" as ptr<u8>) as usize;
  let len: i32 = 19;
  if (argc >= 2) {
    msg = load<i64>(toks + 8) as usize;
    len = strLenZ(msg);
  }
  let rc: i32 = dosGfxText(msg, len, 16, 16, 0x00FFFFFF);
  if (rc < 0) {
    dosPrint("GFXTEXT_ERR\n" as ptr<u8>);
    return 1;
  }
  dosPrint("GFXTEXT_OK\n" as ptr<u8>);
  return 0;
}

function cmdGuiTerm(toks: usize, argc: i32): i32 {
  let enable: i32 = 1;
  if (argc >= 2) {
    let arg: usize = load<i64>(toks + 8) as usize;
    if (cmdEq(arg, "OFF" as ptr<u8>)) {
      enable = 0;
    } else if (cmdEq(arg, "ON" as ptr<u8>)) {
      enable = 1;
    }
  }
  let rc: i32 = dosGuiTerm(enable);
  if (rc < 0) {
    dosPrint("GUITERM_ERR\n" as ptr<u8>);
    return 1;
  }
  if (enable != 0) {
    dosPrint("GUITERM_ON_OK\n" as ptr<u8>);
  } else {
    dosPrint("GUITERM_OFF_OK\n" as ptr<u8>);
  }
  return 0;
}

function cmdXhci(toks: usize, argc: i32): i32 {
  if (dosXhciStatus() != 0) {
    dosPrint("XHCI: READY\n" as ptr<u8>);
  } else {
    dosPrint("XHCI: NONE\n" as ptr<u8>);
  }
  dosPrint("TICKS: " as ptr<u8>);
  printDecI32(dosGetTicks());
  dosPrint("\n" as ptr<u8>);
  return 0;
}

function registerCmd(idx: i32, name: ptr<u8>, fnPtr: usize): void {
  store<i64>(gCmdNames + ((idx * 8) as usize), name as usize as i64);
  store<i64>(gCmdFns + ((idx * 8) as usize), fnPtr as i64);
}

function initCmdTable(): void {
  gCmdNames = alloc(CMD_COUNT * 8);
  gCmdFns = alloc(CMD_COUNT * 8);
  registerCmd(0, "DIR" as ptr<u8>, fnAddr(cmdDir));
  registerCmd(1, "TYPE" as ptr<u8>, fnAddr(cmdType));
  registerCmd(2, "COPY" as ptr<u8>, fnAddr(cmdCopy));
  registerCmd(3, "DEL" as ptr<u8>, fnAddr(cmdDel));
  registerCmd(4, "REN" as ptr<u8>, fnAddr(cmdRen));
  registerCmd(5, "CLS" as ptr<u8>, fnAddr(cmdCls));
  registerCmd(6, "ECHO" as ptr<u8>, fnAddr(cmdEcho));
  registerCmd(7, "VER" as ptr<u8>, fnAddr(cmdVer));
  registerCmd(8, "PAUSE" as ptr<u8>, fnAddr(cmdPause));
  registerCmd(9, "BEEP" as ptr<u8>, fnAddr(cmdBeep));
  registerCmd(10, "EXIT" as ptr<u8>, fnAddr(cmdExit));
  registerCmd(11, "CD" as ptr<u8>, fnAddr(cmdCd));
  registerCmd(12, "MD" as ptr<u8>, fnAddr(cmdMd));
  registerCmd(13, "RD" as ptr<u8>, fnAddr(cmdRd));
  registerCmd(14, "CHCP" as ptr<u8>, fnAddr(cmdChcp));
  // Arabic DOS command aliases
  registerCmd(15, "اعرض" as ptr<u8>, fnAddr(cmdDir));
  registerCmd(16, "اطبع" as ptr<u8>, fnAddr(cmdEcho));
  registerCmd(17, "انسخ" as ptr<u8>, fnAddr(cmdCopy));
  registerCmd(18, "احذف" as ptr<u8>, fnAddr(cmdDel));
  registerCmd(19, "امسح" as ptr<u8>, fnAddr(cmdCls));
  registerCmd(20, "اخرج" as ptr<u8>, fnAddr(cmdExit));
  registerCmd(21, "SET" as ptr<u8>, fnAddr(cmdSet));
  registerCmd(22, "PING" as ptr<u8>, fnAddr(cmdPing));
  registerCmd(23, "TFTP" as ptr<u8>, fnAddr(cmdTftp));
  registerCmd(24, "DHCP" as ptr<u8>, fnAddr(cmdDhcp));
  registerCmd(25, "NSLOOKUP" as ptr<u8>, fnAddr(cmdNslookup));
  registerCmd(26, "HTTPGET" as ptr<u8>, fnAddr(cmdHttpGet));
  registerCmd(27, "NVME" as ptr<u8>, fnAddr(cmdNvme));
  registerCmd(28, "NVMEWRITE" as ptr<u8>, fnAddr(cmdNvmeWrite));
  registerCmd(29, "PS" as ptr<u8>, fnAddr(cmdPs));
  registerCmd(30, "RUNLINUX" as ptr<u8>, fnAddr(cmdRunLinux));
  registerCmd(31, "SPAWN" as ptr<u8>, fnAddr(cmdSpawn));
  registerCmd(32, "KILL" as ptr<u8>, fnAddr(cmdKill));
  registerCmd(33, "WAIT" as ptr<u8>, fnAddr(cmdWait));
  registerCmd(34, "C:" as ptr<u8>, fnAddr(cmdDriveC));
  registerCmd(35, "D:" as ptr<u8>, fnAddr(cmdDriveD));
  registerCmd(36, "XHCI" as ptr<u8>, fnAddr(cmdXhci));
  registerCmd(37, "E:" as ptr<u8>, fnAddr(cmdDriveE));
  registerCmd(38, "SMP" as ptr<u8>, fnAddr(cmdSmp));
  registerCmd(39, "GFXTEXT" as ptr<u8>, fnAddr(cmdGfxText));
  registerCmd(40, "GUITERM" as ptr<u8>, fnAddr(cmdGuiTerm));
}

function formatErrLevel(): usize {
  if (gErrLevelStr == 0) gErrLevelStr = alloc(16);
  let v: i32 = gErrorLevel;
  if (v < 0) v = -v;
  if (v == 0) {
    store<u8>(gErrLevelStr + 0, 48 as u8);
    store<u8>(gErrLevelStr + 1, 0 as u8);
    return gErrLevelStr;
  }
  let tmp: i32 = v;
  let digits: i32 = 0;
  while (tmp > 0 && digits < 10) {
    store<u8>(gErrLevelStr + (digits as usize), (48 + (tmp % 10)) as u8);
    tmp /= 10;
    digits += 1;
  }
  for (let i: i32 = 0; i < (digits >> 1); i++) {
    let t: u8 = load<u8>(gErrLevelStr + (i as usize));
    store<u8>(gErrLevelStr + (i as usize), load<u8>(gErrLevelStr + ((digits - 1 - i) as usize)));
    store<u8>(gErrLevelStr + ((digits - 1 - i) as usize), t);
  }
  store<u8>(gErrLevelStr + (digits as usize), 0 as u8);
  return gErrLevelStr;
}

function expandEnvVars(line: usize, len: i32): i32 {
  if (gExpBuf == 0) gExpBuf = alloc(256);
  let outLen: i32 = 0;
  let i: i32 = 0;
  while (i < len && outLen < 254) {
    let c: i32 = load<u8>(line + (i as usize)) as i32;
    if (c == 37) {
      // Check %1..%9 batch argument expansion
      if (i + 1 < len) {
        let nc: i32 = load<u8>(line + ((i + 1) as usize)) as i32;
        if (nc >= 49 && nc <= 57 && gBatArgs != 0) {
          let argIdx: i32 = (nc - 49) + gBatShift;
          if (argIdx < gBatArgCnt) {
            let av: usize = load<i64>(gBatArgs + ((argIdx * 8) as usize)) as usize;
            let al: i32 = strLenZ(av);
            for (let k: i32 = 0; k < al && outLen < 254; k++) {
              store<u8>(gExpBuf + (outLen as usize), load<u8>(av + (k as usize)));
              outLen += 1;
            }
          }
          i += 2;
          continue;
        }
      }
      let endPct: i32 = -1;
      for (let j: i32 = i + 1; j < len; j++) {
        if (load<u8>(line + (j as usize)) == (37 as u8)) { endPct = j; break; }
      }
      if (endPct > i + 1) {
        let keyLen: i32 = endPct - i - 1;
        let val: usize = 0;
        if (keyLen == 10 && toUpperAscii(load<u8>(line + ((i + 1) as usize)) as i32) == 69 && toUpperAscii(load<u8>(line + ((i + 6) as usize)) as i32) == 76) {
          val = formatErrLevel();
        } else if (gEnvCnt > 0) {
          val = envLookup(line + ((i + 1) as usize), keyLen);
        }
        if (val != 0) {
          let vLen: i32 = strLenZ(val);
          for (let k: i32 = 0; k < vLen && outLen < 254; k++) {
            store<u8>(gExpBuf + (outLen as usize), load<u8>(val + (k as usize)));
            outLen += 1;
          }
          i = endPct + 1;
          continue;
        }
      }
    }
    store<u8>(gExpBuf + (outLen as usize), c as u8);
    outLen += 1;
    i += 1;
  }
  store<u8>(gExpBuf + (outLen as usize), 0 as u8);
  return outLen;
}

function writeOrAppendFile(path: usize, buf: usize, len: i32, append: bool): void {
  if (!append) {
    dosWriteFile(path, buf, len);
    return;
  }
  let full: usize = alloc(2048);
  let oldN: i32 = dosReadFile(path, full, 1536);
  if (oldN < 0) oldN = 0;
  let toCopy: i32 = len < (2048 - oldN) ? len : (2048 - oldN);
  for (let i: i32 = 0; i < toCopy; i++) {
    store<u8>(full + ((oldN + i) as usize), load<u8>(buf + (i as usize)));
  }
  dosWriteFile(path, full, oldN + toCopy);
}

function execLine(line: usize, len: i32, toks: usize): i32 {
  let expLen: i32 = expandEnvVars(line, len);
  if (expLen <= 0) return 0;
  // Ignore batch label lines `:label`
  if (load<u8>(gExpBuf) == (58 as u8)) return 0;

  // Support `|` pipe: `LHS | RHS` -> write LHS to _PIPE.TMP and run `RHS _PIPE.TMP`
  let pipePos: i32 = -1;
  for (let i: i32 = 0; i < expLen; i++) {
    if (load<u8>(gExpBuf + (i as usize)) == (124 as u8)) { pipePos = i; break; }
  }
  if (pipePos > 0) {
    let rhs: usize = alloc(256);
    let rOff: i32 = 0;
    for (let i: i32 = pipePos + 1; i < expLen; i++) {
      store<u8>(rhs + (rOff as usize), load<u8>(gExpBuf + (i as usize)));
      rOff += 1;
    }
    let pArg: ptr<u8> = " _PIPE.TMP" as ptr<u8>;
    let aLen: i32 = strLenZ(pArg as usize);
    for (let i: i32 = 0; i < aLen; i++) {
      store<u8>(rhs + (rOff as usize), load<u8>((pArg as usize) + (i as usize)));
      rOff += 1;
    }

    let lhs: usize = alloc(256);
    for (let i: i32 = 0; i < pipePos; i++) store<u8>(lhs + (i as usize), load<u8>(gExpBuf + (i as usize)));
    let pSuffix: ptr<u8> = " > _PIPE.TMP" as ptr<u8>;
    let sLen: i32 = strLenZ(pSuffix as usize);
    for (let i: i32 = 0; i < sLen; i++) store<u8>(lhs + ((pipePos + i) as usize), load<u8>((pSuffix as usize) + (i as usize)));
    execLine(lhs, pipePos + sLen, toks);

    let rcP: i32 = execLine(rhs, rOff, toks);
    dosDelete("_PIPE.TMP" as ptr<u8> as usize);
    return rcP;
  }

  let argc: i32 = splitArgs(gExpBuf, expLen, toks, 16);
  if (argc <= 0) return 0;

  let cmdFirst: usize = load<i64>(toks) as usize;

  // Support `FOR %v IN (a b c) DO <cmd>`
  if (cmdEq(cmdFirst, "FOR" as ptr<u8>) && argc >= 6) {
    let varTok: usize = load<i64>(toks + 8) as usize;
    let varCh: i32 = (strLenZ(varTok) >= 2) ? (load<u8>(varTok + 1) as i32) : 0;
    let openIdx: i32 = -1;
    let closeIdx: i32 = -1;
    let doIdx: i32 = -1;
    for (let i: i32 = 2; i < argc; i++) {
      let tk: usize = load<i64>(toks + ((i * 8) as usize)) as usize;
      if (openIdx < 0 && load<u8>(tk) == (40 as u8)) openIdx = i;
      if (load<u8>(tk + ((strLenZ(tk) - 1) as usize)) == (41 as u8) && closeIdx < 0) closeIdx = i;
      if (cmdEq(tk, "DO" as ptr<u8>)) { doIdx = i; break; }
    }
    if (varCh != 0 && openIdx >= 0 && closeIdx >= openIdx && doIdx > closeIdx && doIdx + 1 < argc) {
      let itemBuf: usize = alloc(256);
      let cmdTpl: usize = alloc(256);
      let tLen: i32 = 0;
      for (let i: i32 = doIdx + 1; i < argc; i++) {
        if (i > doIdx + 1 && tLen < 254) { store<u8>(cmdTpl + (tLen as usize), 32 as u8); tLen += 1; }
        let a: usize = load<i64>(toks + ((i * 8) as usize)) as usize;
        let al: i32 = strLenZ(a);
        for (let k: i32 = 0; k < al && tLen < 254; k++) {
          store<u8>(cmdTpl + (tLen as usize), load<u8>(a + (k as usize)));
          tLen += 1;
        }
      }
      for (let ti: i32 = openIdx; ti <= closeIdx; ti++) {
        let it: usize = load<i64>(toks + ((ti * 8) as usize)) as usize;
        let itL: i32 = strLenZ(it);
        let sOff: i32 = (load<u8>(it) == (40 as u8)) ? 1 : 0;
        let eOff: i32 = (itL > 0 && load<u8>(it + ((itL - 1) as usize)) == (41 as u8)) ? (itL - 1) : itL;
        if (eOff <= sOff) continue;
        let outL: i32 = 0;
        for (let k: i32 = 0; k < tLen && outL < 254; k++) {
          let c: u8 = load<u8>(cmdTpl + (k as usize));
          if (c == (37 as u8) && k + 1 < tLen && (load<u8>(cmdTpl + ((k + 1) as usize)) as i32) == varCh) {
            for (let m: i32 = sOff; m < eOff && outL < 254; m++) {
              store<u8>(itemBuf + (outL as usize), load<u8>(it + (m as usize)));
              outL += 1;
            }
            k += 1;
          } else {
            store<u8>(itemBuf + (outL as usize), c);
            outL += 1;
          }
        }
        if (execLine(itemBuf, outL, toks) == -999) return -999;
      }
    }
    return 0;
  }

  // Support `CALL <bat> [args...]`
  if (cmdEq(cmdFirst, "CALL" as ptr<u8>) && argc >= 2) {
    if (gBatDepth >= 4) return 1;
    let batPath: usize = load<i64>(toks + 8) as usize;
    let batBuf: usize = alloc(1024);
    let bn: i32 = dosReadFile(batPath, batBuf, 1024);
    if (bn <= 0) { dosPrint("Batch file not found\n" as ptr<u8>); gErrorLevel = 1; return 1; }
    let savedArgs: usize = gBatArgs;
    let savedCnt: i32 = gBatArgCnt;
    let savedShift: i32 = gBatShift;
    let curArgs: usize = alloc(80);
    let cnt: i32 = argc - 2;
    if (cnt > 10) cnt = 10;
    for (let k: i32 = 0; k < cnt; k++) {
      let srcA: usize = load<i64>(toks + (((k + 2) * 8) as usize)) as usize;
      let al: i32 = strLenZ(srcA);
      let cpA: usize = alloc(al + 1);
      for (let m: i32 = 0; m <= al; m++) store<u8>(cpA + (m as usize), load<u8>(srcA + (m as usize)));
      store<i64>(curArgs + ((k * 8) as usize), cpA as i64);
    }
    gBatArgs = curArgs; gBatArgCnt = cnt; gBatShift = 0; gBatDepth += 1;
    let rB: i32 = runBatchBuf(batBuf, bn, toks);
    gBatDepth -= 1; gBatArgs = savedArgs; gBatArgCnt = savedCnt; gBatShift = savedShift;
    return rB;
  }

  if (cmdEq(cmdFirst, "SHIFT" as ptr<u8>)) {
    gBatShift += 1;
    return 0;
  }

  // Support `IF <lhs>==<rhs> <cmd...>` and `IF ERRORLEVEL N <cmd...>`
  if (cmdEq(cmdFirst, "IF" as ptr<u8>) && argc >= 3) {
    let cond: usize = load<i64>(toks + 8) as usize;
    let condOk: bool = false;
    let cmdStartIdx: i32 = 2;
    if (cmdEq(cond, "ERRORLEVEL" as ptr<u8>) && argc >= 4) {
      let nTok: usize = load<i64>(toks + 16) as usize;
      let thresh: i32 = 0;
      let ni: i32 = 0;
      while (load<u8>(nTok + (ni as usize)) >= (48 as u8) && load<u8>(nTok + (ni as usize)) <= (57 as u8)) {
        thresh = thresh * 10 + ((load<u8>(nTok + (ni as usize)) as i32) - 48);
        ni += 1;
      }
      condOk = (gErrorLevel >= thresh);
      cmdStartIdx = 3;
    } else {
      let cLen: i32 = strLenZ(cond);
      let eqIdx: i32 = -1;
      for (let i: i32 = 0; i + 1 < cLen; i++) {
        if (load<u8>(cond + (i as usize)) == (61 as u8) && load<u8>(cond + ((i + 1) as usize)) == (61 as u8)) {
          eqIdx = i; break;
        }
      }
      if (eqIdx >= 0) {
        let rLen: i32 = cLen - (eqIdx + 2);
        if (eqIdx == rLen) {
          condOk = true;
          for (let i: i32 = 0; i < eqIdx; i++) {
            if (load<u8>(cond + (i as usize)) != load<u8>(cond + ((eqIdx + 2 + i) as usize))) { condOk = false; break; }
          }
        }
      }
    }
    if (!condOk) return 0;
    let sub: usize = alloc(256);
    let subLen: i32 = 0;
    for (let i: i32 = cmdStartIdx; i < argc; i++) {
      if (i > cmdStartIdx && subLen < 254) { store<u8>(sub + (subLen as usize), 32 as u8); subLen += 1; }
      let a: usize = load<i64>(toks + ((i * 8) as usize)) as usize;
      let al: i32 = strLenZ(a);
      for (let k: i32 = 0; k < al && subLen < 254; k++) {
        store<u8>(sub + (subLen as usize), load<u8>(a + (k as usize)));
        subLen += 1;
      }
    }
    return execLine(sub, subLen, toks);
  }

  // Support `>` and `>>` output redirection for ECHO / DIR
  let redirPath: usize = 0;
  let redirAppend: bool = false;
  if (argc >= 3) {
    let maybeGt: usize = load<i64>(toks + (((argc - 2) * 8) as usize)) as usize;
    if (load<u8>(maybeGt) == (62 as u8) && load<u8>(maybeGt + 1) == (0 as u8)) {
      redirPath = load<i64>(toks + (((argc - 1) * 8) as usize)) as usize;
      argc -= 2;
    } else if (load<u8>(maybeGt) == (62 as u8) && load<u8>(maybeGt + 1) == (62 as u8) && load<u8>(maybeGt + 2) == (0 as u8)) {
      redirPath = load<i64>(toks + (((argc - 1) * 8) as usize)) as usize;
      redirAppend = true;
      argc -= 2;
    }
  }
  let cmd: usize = load<i64>(toks) as usize;
  if (redirPath != 0) {
    let outBuf: usize = alloc(512);
    let outN: i32 = 0;
    if (cmdEq(cmd, "ECHO" as ptr<u8>) || cmdEq(cmd, "اطبع" as ptr<u8>)) {
      for (let i: i32 = 1; i < argc; i++) {
        if (i > 1 && outN < 510) { store<u8>(outBuf + (outN as usize), 32 as u8); outN += 1; }
        let a: usize = load<i64>(toks + ((i * 8) as usize)) as usize;
        let al: i32 = strLenZ(a);
        for (let k: i32 = 0; k < al && outN < 510; k++) { store<u8>(outBuf + (outN as usize), load<u8>(a + (k as usize))); outN += 1; }
      }
      store<u8>(outBuf + (outN as usize), 10 as u8); outN += 1;
      writeOrAppendFile(redirPath, outBuf, outN, redirAppend);
      return 0;
    }
    if (cmdEq(cmd, "DIR" as ptr<u8>) || cmdEq(cmd, "اعرض" as ptr<u8>)) {
      outN = dosDir(outBuf, 512);
      if (outN > 0) writeOrAppendFile(redirPath, outBuf, outN, redirAppend);
      return 0;
    }
  }
  for (let i: i32 = 0; i < CMD_COUNT; i++) {
    let cname: ptr<u8> = (load<i64>(gCmdNames + ((i * 8) as usize)) as usize) as ptr<u8>;
    if (cmdEq(cmd, cname)) {
      let fnPtr: usize = load<i64>(gCmdFns + ((i * 8) as usize)) as usize;
      let rCmd: i32 = callPtr(fnPtr, toks as i64, argc as i64) as i32;
      if (rCmd != -999) gErrorLevel = rCmd;
      return rCmd;
    }
  }
  // Try external .ELF program (current dir, then %PATH%)
  let rc: i32 = dosExec(cmd);
  if (rc < 0 && gEnvCnt > 0) {
    let pKey: ptr<u8> = "PATH" as ptr<u8>;
    let pathVal: usize = envLookup(pKey as usize, 4);
    if (pathVal != 0) {
      let pLen: i32 = strLenZ(pathVal);
      let cLen: i32 = strLenZ(cmd);
      let tryBuf: usize = alloc(128);
      let s: i32 = 0;
      for (let i: i32 = 0; i <= pLen; i++) {
        if (i == pLen || load<u8>(pathVal + (i as usize)) == (59 as u8)) {
          let segL: i32 = i - s;
          if (segL > 0 && segL + cLen + 2 < 128) {
            if (dosChdir(pathVal + (s as usize)) == 0) {
              rc = dosExec(cmd);
              dosChdir("\\" as ptr<u8> as usize);
              if (rc >= 0) break;
            }
          }
          s = i + 1;
        }
      }
    }
  }
  if (rc < 0) {
    dosPrint("Bad command or file name\n" as ptr<u8>);
    gErrorLevel = 1;
  } else {
    gErrorLevel = rc;
  }
  return 0;
}

function runBatchBuf(bat: usize, n: i32, toks: usize): i32 {
  let start: i32 = 0;
  let i: i32 = 0;
  while (i <= n) {
    if (i == n || load<u8>(bat + (i as usize)) == (10 as u8) || load<u8>(bat + (i as usize)) == (13 as u8)) {
      let lineLen: i32 = i - start;
      if (lineLen > 0) {
        let lPtr: usize = bat + (start as usize);
        if (load<u8>(lPtr) == (58 as u8)) { start = i + 1; i += 1; continue; }
        if (lineLen > 5 && toUpperAscii(load<u8>(lPtr + 0) as i32) == 71 && toUpperAscii(load<u8>(lPtr + 1) as i32) == 79 && toUpperAscii(load<u8>(lPtr + 2) as i32) == 84 && toUpperAscii(load<u8>(lPtr + 3) as i32) == 79 && load<u8>(lPtr + 4) == (32 as u8)) {
          let lblStart: i32 = 5;
          if (lblStart < lineLen && load<u8>(lPtr + (lblStart as usize)) == (58 as u8)) lblStart += 1;
          let lblLen: i32 = lineLen - lblStart;
          let pos: i32 = 0;
          let jumped: bool = false;
          while (pos < n) {
            let ls: i32 = pos;
            while (pos < n && load<u8>(bat + (pos as usize)) != (10 as u8) && load<u8>(bat + (pos as usize)) != (13 as u8)) pos += 1;
            let ll: i32 = pos - ls;
            if (ll == lblLen + 1 && load<u8>(bat + (ls as usize)) == (58 as u8)) {
              let ok: bool = true;
              for (let k: i32 = 0; k < lblLen; k++) {
                if (toUpperAscii(load<u8>(bat + ((ls + 1 + k) as usize)) as i32) != toUpperAscii(load<u8>(lPtr + ((lblStart + k) as usize)) as i32)) { ok = false; break; }
              }
              if (ok) { start = pos + 1; i = start; jumped = true; break; }
            }
            pos += 1;
          }
          if (jumped) continue;
        }
        if (execLine(lPtr, lineLen, toks) == -999) return -999;
      }
      start = i + 1;
    }
    i += 1;
  }
  return 0;
}

function runAutoexec(toks: usize): i32 {
  let bat: usize = alloc(1024);
  let n: i32 = dosReadFile("AUTOEXEC.BAT" as ptr<u8> as usize, bat, 1024);
  if (n <= 0) return 0;
  return runBatchBuf(bat, n, toks);
}

export fn main(): i32 {
  arenaInit(4);
  initCmdTable();
  let lineBuf: usize = alloc(256);
  let toks: usize = alloc(128);

  dosPrint("MSX-DOS 1.0 COMMAND.ELF\n" as ptr<u8>);
  if (runAutoexec(toks) == -999) {
    dosExit(0);
    return 0;
  }

  let promptBuf: usize = alloc(8);
  store<u8>(promptBuf + 0, 67 as u8); // 'C'
  store<u8>(promptBuf + 1, 58 as u8); // ':'
  store<u8>(promptBuf + 2, 92 as u8); // '\'
  store<u8>(promptBuf + 3, 62 as u8); // '>'

  let lastBuf: usize = alloc(256);
  let lastLen: i32 = 0;

  while (true) {
    store<u8>(promptBuf + 0, gCurDriveChar);
    dosWrite(promptBuf, 4);
    let len: i32 = 0;
    let curPos: i32 = 0;
    let escState: i32 = 0;
    while (len < 255) {
      let ch: i32 = dosReadKey();
      if (ch <= 0) break;
      if (escState == 1) {
        if (ch == 91) { escState = 2; continue; }
        escState = 0;
      } else if (escState == 2) {
        escState = 0;
        if (ch == 68 && curPos > 0) { curPos -= 1; continue; }
        if (ch == 67 && curPos < len) { curPos += 1; continue; }
        if (ch == 72) { curPos = 0; continue; }
        if (ch == 70) { curPos = len; continue; }
        if (ch == 65 && lastLen > 0) {
          for (let k: i32 = 0; k < lastLen; k++) store<u8>(lineBuf + (k as usize), load<u8>(lastBuf + (k as usize)));
          len = lastLen; curPos = len;
          dosWrite(lineBuf, len);
          continue;
        }
        continue;
      }
      if (ch == 3) {
        dosPrint("^C\n" as ptr<u8>);
        len = 0; curPos = 0;
        break;
      }
      if (ch == 27) { escState = 1; continue; }
      if (ch == 10 || ch == 13) break;
      if (ch == 9) {
        // Tab filename completion on current word prefix
        let wStart: i32 = curPos;
        while (wStart > 0 && load<u8>(lineBuf + ((wStart - 1) as usize)) != (32 as u8)) wStart -= 1;
        let pLen: i32 = curPos - wStart;
        if (pLen > 0) {
          let dirB: usize = alloc(512);
          let dirN: i32 = dosDir(dirB, 512);
          let s: i32 = 0;
          for (let i: i32 = 0; i <= dirN; i++) {
            if (i == dirN || load<u8>(dirB + (i as usize)) == (10 as u8)) {
              let eLen: i32 = 0;
              while (s + eLen < i && load<u8>(dirB + ((s + eLen) as usize)) != (32 as u8)) eLen += 1;
              if (eLen > pLen) {
                let ok: bool = true;
                for (let k: i32 = 0; k < pLen; k++) {
                  if (toUpperAscii(load<u8>(dirB + ((s + k) as usize)) as i32) != toUpperAscii(load<u8>(lineBuf + ((wStart + k) as usize)) as i32)) {
                    ok = false; break;
                  }
                }
                if (ok && len + (eLen - pLen) < 255) {
                  let addN: i32 = eLen - pLen;
                  for (let k: i32 = 0; k < addN; k++) {
                    store<u8>(lineBuf + ((curPos + k) as usize), load<u8>(dirB + ((s + pLen + k) as usize)));
                  }
                  dosWrite(lineBuf + (curPos as usize), addN);
                  len += addN;
                  curPos += addN;
                  break;
                }
              }
              s = i + 1;
            }
          }
        }
        continue;
      }
      if (ch == 8 || ch == 127) {
        if (curPos > 0) {
          for (let k: i32 = curPos - 1; k + 1 < len; k++) store<u8>(lineBuf + (k as usize), load<u8>(lineBuf + ((k + 1) as usize)));
          len -= 1; curPos -= 1;
          dosPrint("\b \b" as ptr<u8>);
        }
        continue;
      }
      if (curPos < len) {
        for (let k: i32 = len; k > curPos; k--) store<u8>(lineBuf + (k as usize), load<u8>(lineBuf + ((k - 1) as usize)));
      }
      store<u8>(lineBuf + (curPos as usize), ch as u8);
      len += 1; curPos += 1;
    }
    store<u8>(lineBuf + (len as usize), 0 as u8);
    if (len > 0) {
      for (let k: i32 = 0; k < len; k++) store<u8>(lastBuf + (k as usize), load<u8>(lineBuf + (k as usize)));
      lastLen = len;
    }
    if (execLine(lineBuf, len, toks) == -999) break;
  }

  dosExit(0);
  return 0;
}
