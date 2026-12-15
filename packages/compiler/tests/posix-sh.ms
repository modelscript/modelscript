// SPDX-License-Identifier: AGPL-3.0-or-later
// Minimalist Ring-3 POSIX Shell compiled with `elf64.ms --userland`.
import { alloc, arenaInit } from "../stage0/arena";
import {
  O_RDONLY,
  O_WRONLY,
  sysClose,
  sysExit,
  sysGetpid,
  sysOpen,
  sysPipe,
  sysRead,
  sysReaddir,
  sysSpawn,
  sysWaitpid,
  sysWrite,
} from "../std/sys/posix/sys";

function strLenZ(p: usize): i32 {
  let n: i32 = 0;
  while (load<u8>(p + (n as usize)) != (0 as u8)) n += 1;
  return n;
}

function writeStr(fd: i32, s: ptr<u8>): void {
  let p: usize = s as usize;
  sysWrite(fd, p, strLenZ(p));
}

function writeInt(fd: i32, v: i32): void {
  let buf: usize = alloc(16);
  if (v == 0) {
    store<u8>(buf, 48 as u8);
    sysWrite(fd, buf, 1);
    return;
  }
  let n: i32 = v;
  if (n < 0) {
    store<u8>(buf, 45 as u8);
    sysWrite(fd, buf, 1);
    n = -n;
  }
  let len: i32 = 0;
  while (n > 0) {
    store<u8>(buf + (len as usize), (48 + (n % 10)) as u8);
    n = n / 10;
    len += 1;
  }
  let rev: usize = alloc(16);
  for (let i: i32 = 0; i < len; i++) {
    store<u8>(rev + (i as usize), load<u8>(buf + ((len - 1 - i) as usize)));
  }
  sysWrite(fd, rev, len);
}

function tokEq(tok: usize, s: ptr<u8>): bool {
  let a: usize = tok;
  let b: usize = s as usize;
  let i: i32 = 0;
  while (true) {
    let ca: u8 = load<u8>(a + (i as usize));
    let cb: u8 = load<u8>(b + (i as usize));
    if (ca != cb) return false;
    if (ca == (0 as u8)) return true;
    i += 1;
  }
  return false;
}

function readLine(buf: usize, maxLen: i32): i32 {
  let pos: i32 = 0;
  let chBuf: usize = alloc(4);
  while (pos < maxLen - 1) {
    let r: i32 = sysRead(0, chBuf, 1);
    if (r <= 0) break;
    let ch: i32 = load<u8>(chBuf) as i32;
    if (ch == 10 || ch == 13) break;
    if (ch == 8 || ch == 127) {
      if (pos > 0) pos -= 1;
      continue;
    }
    store<u8>(buf + (pos as usize), ch as u8);
    pos += 1;
  }
  store<u8>(buf + (pos as usize), 0 as u8);
  return pos;
}

function splitTokens(line: usize, len: i32, toks: usize, maxToks: i32): i32 {
  let n: i32 = 0;
  let i: i32 = 0;
  while (i < len && n < maxToks) {
    while (i < len && (load<u8>(line + (i as usize)) as i32) <= 32) i += 1;
    if (i >= len) break;
    store<i64>(toks + ((n * 8) as usize), (line + (i as usize)) as i64);
    n += 1;
    while (i < len && (load<u8>(line + (i as usize)) as i32) > 32) i += 1;
    if (i < len) {
      store<u8>(line + (i as usize), 0 as u8);
      i += 1;
    }
  }
  return n;
}

function runCommand(toks: usize, argc: i32, inFd: i32, outFd: i32): i32 {
  if (argc <= 0) return 0;
  let cmd: usize = load<i64>(toks) as usize;

  if (tokEq(cmd, "exit" as ptr<u8>)) {
    return -999;
  }
  if (tokEq(cmd, "uname" as ptr<u8>)) {
    writeStr(outFd, "ModelScript-OS x86_64\n" as ptr<u8>);
    return 0;
  }
  if (tokEq(cmd, "pid" as ptr<u8>)) {
    writeInt(outFd, sysGetpid());
    writeStr(outFd, "\n" as ptr<u8>);
    return 0;
  }
  if (tokEq(cmd, "echo" as ptr<u8>)) {
    let sp: usize = alloc(2);
    store<u8>(sp, 32 as u8);
    let nl: usize = alloc(2);
    store<u8>(nl, 10 as u8);
    for (let i: i32 = 1; i < argc; i++) {
      if (i > 1) sysWrite(outFd, sp, 1);
      let arg: usize = load<i64>(toks + ((i * 8) as usize)) as usize;
      sysWrite(outFd, arg, strLenZ(arg));
    }
    sysWrite(outFd, nl, 1);
    return 0;
  }
  if (tokEq(cmd, "ls" as ptr<u8>)) {
    let dirBuf: usize = alloc(512);
    let n: i32 = sysReaddir(dirBuf, 512);
    if (n > 0) sysWrite(outFd, dirBuf, n);
    return 0;
  }
  if (tokEq(cmd, "cat" as ptr<u8>)) {
    let targetFd: i32 = inFd;
    let opened: i32 = -1;
    if (argc >= 2) {
      let path: usize = load<i64>(toks + 8) as usize;
      opened = sysOpen(path, O_RDONLY);
      if (opened < 0) {
        writeStr(2, "cat: open failed\n" as ptr<u8>);
        return 1;
      }
      targetFd = opened;
    }
    let ioBuf: usize = alloc(512);
    while (true) {
      let r: i32 = sysRead(targetFd, ioBuf, 512);
      if (r <= 0) break;
      sysWrite(outFd, ioBuf, r);
    }
    if (opened >= 0) sysClose(opened);
    return 0;
  }

  // External ELF binary via SYS_SPAWN + SYS_WAITPID
  let childPid: i32 = sysSpawn(cmd, inFd, outFd, 2);
  if (childPid < 0) {
    writeStr(2, "sh: command not found\n" as ptr<u8>);
    return 127;
  }
  return sysWaitpid(childPid);
}

export fn main(): i32 {
  arenaInit(4);
  let lineBuf: usize = alloc(256);
  let toks: usize = alloc(256);
  let pipeFds: usize = alloc(16);

  writeStr(1, "msx-sh ready\n" as ptr<u8>);

  while (true) {
    writeStr(1, "$ " as ptr<u8>);
    let len: i32 = readLine(lineBuf, 256);
    if (len < 0) break;
    let argc: i32 = splitTokens(lineBuf, len, toks, 32);
    if (argc == 0) continue;

    // Check for single pipe `|` or output redirect `>`
    let pipeIdx: i32 = -1;
    let redirIdx: i32 = -1;
    for (let i: i32 = 0; i < argc; i++) {
      let t: usize = load<i64>(toks + ((i * 8) as usize)) as usize;
      if (tokEq(t, "|" as ptr<u8>)) {
        pipeIdx = i;
        break;
      }
      if (tokEq(t, ">" as ptr<u8>)) {
        redirIdx = i;
        break;
      }
    }

    if (pipeIdx > 0 && pipeIdx + 1 < argc) {
      if (sysPipe(pipeFds) == 0) {
        let rFd: i32 = load<i32>(pipeFds + 0);
        let wFd: i32 = load<i32>(pipeFds + 4);
        runCommand(toks, pipeIdx, 0, wFd);
        sysClose(wFd);
        runCommand(toks + (((pipeIdx + 1) * 8) as usize), argc - pipeIdx - 1, rFd, 1);
        sysClose(rFd);
      }
      continue;
    }

    let outFd: i32 = 1;
    let openedOut: i32 = -1;
    let effArgc: i32 = argc;
    if (redirIdx > 0 && redirIdx + 1 < argc) {
      let outPath: usize = load<i64>(toks + (((redirIdx + 1) * 8) as usize)) as usize;
      openedOut = sysOpen(outPath, O_WRONLY);
      if (openedOut >= 0) {
        outFd = openedOut;
        effArgc = redirIdx;
      }
    }

    let rc: i32 = runCommand(toks, effArgc, 0, outFd);
    if (openedOut >= 0) sysClose(openedOut);
    if (rc == -999) break;
  }

  sysExit(0);
  return 0;
}
