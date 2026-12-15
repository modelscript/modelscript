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
  dosDir,
  dosExec,
  dosExit,
  dosMkdir,
  dosReadFile,
  dosReadKey,
  dosRename,
  dosRmdir,
  dosSleep,
  dosWrite,
  dosWriteFile,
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

const CMD_COUNT: i32 = 22;
let gCmdNames: usize = 0;
let gCmdFns: usize = 0;
let gEnvKeys: usize = 0;
let gEnvVals: usize = 0;
let gEnvCnt: i32 = 0;
let gExpBuf: usize = 0;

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
}

function expandEnvVars(line: usize, len: i32): i32 {
  if (gExpBuf == 0) gExpBuf = alloc(256);
  let outLen: i32 = 0;
  let i: i32 = 0;
  while (i < len && outLen < 254) {
    let c: i32 = load<u8>(line + (i as usize)) as i32;
    if (c == 37 && gEnvCnt > 0) {
      let endPct: i32 = -1;
      for (let j: i32 = i + 1; j < len; j++) {
        if (load<u8>(line + (j as usize)) == (37 as u8)) { endPct = j; break; }
      }
      if (endPct > i + 1) {
        let val: usize = envLookup(line + ((i + 1) as usize), endPct - i - 1);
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

function execLine(line: usize, len: i32, toks: usize): i32 {
  let expLen: i32 = expandEnvVars(line, len);
  let argc: i32 = splitArgs(gExpBuf, expLen, toks, 16);
  if (argc <= 0) return 0;
  // Support `>` output redirection for ECHO / DIR / TYPE / VER
  let redirPath: usize = 0;
  if (argc >= 3) {
    let maybeGt: usize = load<i64>(toks + (((argc - 2) * 8) as usize)) as usize;
    if (load<u8>(maybeGt) == (62 as u8) && load<u8>(maybeGt + 1) == (0 as u8)) {
      redirPath = load<i64>(toks + (((argc - 1) * 8) as usize)) as usize;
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
      dosWriteFile(redirPath, outBuf, outN);
      return 0;
    }
    if (cmdEq(cmd, "DIR" as ptr<u8>) || cmdEq(cmd, "اعرض" as ptr<u8>)) {
      outN = dosDir(outBuf, 512);
      if (outN > 0) dosWriteFile(redirPath, outBuf, outN);
      return 0;
    }
  }
  for (let i: i32 = 0; i < CMD_COUNT; i++) {
    let cname: ptr<u8> = (load<i64>(gCmdNames + ((i * 8) as usize)) as usize) as ptr<u8>;
    if (cmdEq(cmd, cname)) {
      let fnPtr: usize = load<i64>(gCmdFns + ((i * 8) as usize)) as usize;
      return callPtr(fnPtr, toks as i64, argc as i64) as i32;
    }
  }
  // Try external .ELF program
  let rc: i32 = dosExec(cmd);
  if (rc < 0) {
    dosPrint("Bad command or file name\n" as ptr<u8>);
  }
  return 0;
}

function runAutoexec(toks: usize): i32 {
  let bat: usize = alloc(1024);
  let n: i32 = dosReadFile("AUTOEXEC.BAT" as ptr<u8> as usize, bat, 1024);
  if (n <= 0) return 0;
  let start: i32 = 0;
  for (let i: i32 = 0; i <= n; i++) {
    if (i == n || load<u8>(bat + (i as usize)) == (10 as u8) || load<u8>(bat + (i as usize)) == (13 as u8)) {
      let lineLen: i32 = i - start;
      if (lineLen > 0) {
        if (execLine(bat + (start as usize), lineLen, toks) == -999) return -999;
      }
      start = i + 1;
    }
  }
  return 0;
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
