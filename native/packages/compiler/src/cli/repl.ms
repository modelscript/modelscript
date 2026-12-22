// SPDX-License-Identifier: AGPL-3.0-or-later
// `msc repl` — interactive stdin REPL accumulating definitions and statements,
// compiling via self-exe `--emit=elf-x64`, and executing each turn cleanly.
// Stage-0 safe: zero generics, no `Class*` pointer arrays.
import { alloc } from "@modelscript/std/mem/arena";
import { readFileToStringView, writeFile } from "@modelscript/std/sys/bootstrap/fs";
import { print, printError } from "@modelscript/std/sys/bootstrap/io";
import { STDIN_DESCRIPTOR, readDescriptor } from "@modelscript/std/sys/pal";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { ensureDirRecursive } from "../module/query-driver";

@external("env", "ms_posix_spawn")
@alloc(NoRetain)
declare function msPosixSpawn(
  pathPtr: usize,
  pathLen: i32,
  argvPtr: usize,
  argc: i32
): i32;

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

function pushReplArg(argvBuf: u32*, argc: i32, s: String): i32 {
  unsafe {
    argvBuf[argc * 2] = (s.data as usize) as u32;
    argvBuf[argc * 2 + 1] = s.len as u32;
  }
  return argc + 1;
}

function waitReplPid(pid: i32): i32 {
  if (pid < 0) return -1;
  unsafe {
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

function trimLine(s: String): String {
  let l: isize = 0;
  let r: isize = s.len;
  while (l < r) {
    let c = 0;
    unsafe { c = s.data[l] as i32; }
    if (c == 32 || c == 9 || c == 13 || c == 10) l += 1;
    else break;
  }
  while (r > l) {
    let c = 0;
    unsafe { c = s.data[r - 1] as i32; }
    if (c == 32 || c == 9 || c == 13 || c == 10) r -= 1;
    else break;
  }
  return s.slice(l, r);
}

function isTopLevelDef(line: String): bool {
  return (
    line.startsWith("import ") ||
    line.startsWith("function ") ||
    line.startsWith("export ") ||
    line.startsWith("struct ") ||
    line.startsWith("class ") ||
    line.startsWith("enum ") ||
    line.startsWith("trait ") ||
    line.startsWith("newtype ") ||
    line.startsWith("type ")
  );
}

function isStatementLine(line: String): bool {
  if (line.len <= 0) return false;
  let last = 0;
  unsafe { last = line.data[line.len - 1] as i32; }
  if (last == 59 || last == 125) return true; // ';' or '}'
  return (
    line.startsWith("let ") ||
    line.startsWith("const ") ||
    line.startsWith("if ") ||
    line.startsWith("if(") ||
    line.startsWith("while ") ||
    line.startsWith("while(") ||
    line.startsWith("for ") ||
    line.startsWith("for(") ||
    line.startsWith("return ") ||
    line.startsWith("return;") ||
    line.startsWith("unsafe ") ||
    line.startsWith("{")
  );
}

function readStdinLine(byteBuf: usize): String {
  let out = new ByteBuffer(128);
  while (true) {
    let n = readDescriptor(STDIN_DESCRIPTOR, byteBuf, 1);
    if (n <= 0) {
      if (out.len == 0) return String.new(0, -1); // EOF
      break;
    }
    let ch = 0;
    unsafe { ch = (byteBuf as u8*)[0] as i32; }
    if (ch == 10) break;
    if (ch != 13) out.writeByte(ch as u8);
  }
  return out.toView();
}

function writeReplProgram(srcPath: String, defs: ByteBuffer, stmts: ByteBuffer, transient: String): bool {
  let prog = new ByteBuffer(defs.len + stmts.len + transient.len + 128);
  if (defs.len > 0) {
    prog.writeView(defs.toView());
    prog.writeByte(10);
  }
  prog.writeString("export function main(): i32 {\n" as u8*);
  if (stmts.len > 0) {
    prog.writeView(stmts.toView());
    prog.writeByte(10);
  }
  if (transient.len > 0) {
    prog.writeView(transient);
    prog.writeByte(10);
  }
  prog.writeString("  return 0;\n}\n" as u8*);
  let wr = writeFile(srcPath.data as usize, srcPath.len, prog.data as usize, prog.len);
  return wr >= 0;
}

function compileAndRunRepl(selfExe: String, srcPath: String, binPath: String, errPath: String, outPath: String, runBin: bool): i32 {
  let empty: String = "";
  unsafe {
    let cArgv = alloc((8 * 8) as usize) as u32*;
    let cn = 0;
    cn = pushReplArg(cArgv, cn, selfExe);
    cn = pushReplArg(cArgv, cn, srcPath);
    cn = pushReplArg(cArgv, cn, "--emit=elf-x64");
    cn = pushReplArg(cArgv, cn, "-o");
    cn = pushReplArg(cArgv, cn, binPath);
    let cPid = msPosixSpawnIo(
      selfExe.data as usize,
      selfExe.len as i32,
      cArgv as usize,
      cn,
      0,
      0,
      empty.data as usize,
      0,
      errPath.data as usize,
      errPath.len as i32
    );
    let cRc = waitReplPid(cPid);
    if (cRc != 0) {
      let errText = readFileToStringView(errPath);
      if (errText.isValid() && errText.len > 0) {
        printError(errText.data as usize, errText.len as usize);
      } else {
        printError("error: compilation failed\n" as usize, 26);
      }
      return -2;
    }
    if (!runBin) return 0;

    let chArgv = alloc((4 * 8) as usize) as u32*;
    let chn = 0;
    chn = pushReplArg(chArgv, chn, "chmod");
    chn = pushReplArg(chArgv, chn, "+x");
    chn = pushReplArg(chArgv, chn, binPath);
    let chRc = waitReplPid(msPosixSpawn("chmod", 5, chArgv as usize, chn));
    if (chRc != 0) {
      printError("error: failed to chmod repl binary\n" as usize, 35);
      return -1;
    }

    let rArgv = alloc((2 * 8) as usize) as u32*;
    let rn = pushReplArg(rArgv, 0, binPath);
    let rPid = msPosixSpawnIo(
      binPath.data as usize,
      binPath.len as i32,
      rArgv as usize,
      rn,
      0,
      0,
      outPath.data as usize,
      outPath.len as i32,
      errPath.data as usize,
      errPath.len as i32
    );
    let rRc = waitReplPid(rPid);
    let outText = readFileToStringView(outPath);
    if (outText.isValid() && outText.len > 0) {
      print(outText.data as usize, outText.len as usize);
    }
    let errText = readFileToStringView(errPath);
    if (errText.isValid() && errText.len > 0) {
      printError(errText.data as usize, errText.len as usize);
    }
    return rRc;
  }
}

export function runCliRepl(): i32 {
  let exeBuf = alloc(4096);
  let exeLen = 0;
  unsafe {
    exeLen = msPosixSelfExe(exeBuf, 4095);
    if (exeLen <= 0) {
      printError("error: 'msc repl' requires a native POSIX host (ms_posix_self_exe unavailable)\n" as usize, 80);
      return 1;
    }
    (exeBuf as u8*)[exeLen] = 0u8;
  }
  let selfExe = String.new(exeBuf, exeLen as isize);

  let replDir: String = ".msc-cache/repl";
  if (!ensureDirRecursive(replDir)) {
    printError("error: failed to create .msc-cache/repl directory\n" as usize, 50);
    return 1;
  }

  let srcPath: String = ".msc-cache/repl/session.ms";
  let binPath: String = ".msc-cache/repl/session";
  let errPath: String = ".msc-cache/repl/err.txt";
  let outPath: String = ".msc-cache/repl/out.txt";

  let defs = new ByteBuffer(1024);
  let stmts = new ByteBuffer(1024);
  let byteBuf = alloc(4);
  let prompt: String = "ms> ";

  print("ModelScript REPL — type :help for commands, :quit to exit\n" as usize, 58);

  while (true) {
    print(prompt.data as usize, prompt.len as usize);
    let raw = readStdinLine(byteBuf);
    if (!raw.isValid() || raw.len < 0) {
      print("\n" as usize, 1);
      break;
    }
    let line = trimLine(raw);
    if (line.len == 0) continue;

    if (line.equals(":quit") || line.equals(":q")) {
      break;
    }
    if (line.equals(":reset")) {
      defs.len = 0;
      stmts.len = 0;
      print("session reset\n" as usize, 14);
      continue;
    }
    if (line.equals(":help")) {
      let h: String = "REPL commands:\n  :quit, :q      Exit the REPL\n  :reset         Clear accumulated definitions and statements\n  :type <expr>   Check an expression against the current session\n  :help          Show this help\n";
      print(h.data as usize, h.len as usize);
      continue;
    }
    if (line.startsWith(":type ")) {
      let expr = trimLine(line.slice(6, line.len));
      let tb = new ByteBuffer(expr.len + 32);
      tb.writeString("  let __repl_type_probe = (" as u8*);
      tb.writeView(expr);
      tb.writeString(");" as u8*);
      if (writeReplProgram(srcPath, defs, stmts, tb.toView())) {
        let rc = compileAndRunRepl(selfExe, srcPath, binPath, errPath, outPath, false);
        if (rc == 0) print("ok (typechecks cleanly)\n" as usize, 24);
      }
      continue;
    }

    if (isTopLevelDef(line)) {
      let savedLen = defs.len;
      defs.writeView(line);
      defs.writeByte(10);
      if (writeReplProgram(srcPath, defs, stmts, "")) {
        let rc = compileAndRunRepl(selfExe, srcPath, binPath, errPath, outPath, false);
        if (rc == -2) {
          defs.len = savedLen;
        }
      } else {
        defs.len = savedLen;
      }
      continue;
    }

    if (line.startsWith("return ") || line.startsWith("return;")) {
      if (writeReplProgram(srcPath, defs, stmts, line)) {
        let rc = compileAndRunRepl(selfExe, srcPath, binPath, errPath, outPath, true);
        if (rc >= 0) {
          let mb = new ByteBuffer(32);
          mb.writeString("=> " as u8*);
          mb.writeDecimalI32(rc);
          mb.writeByte(10);
          print(mb.data as usize, mb.len as usize);
        }
      }
      continue;
    }

    if (isStatementLine(line)) {
      let savedLen = stmts.len;
      stmts.writeString("  " as u8*);
      stmts.writeView(line);
      stmts.writeByte(10);
      if (writeReplProgram(srcPath, defs, stmts, "")) {
        let rc = compileAndRunRepl(selfExe, srcPath, binPath, errPath, outPath, true);
        if (rc == -2) {
          stmts.len = savedLen;
        }
      } else {
        stmts.len = savedLen;
      }
      continue;
    }

    // Expression line: wrap cleanly in a statement that returns/evaluates it.
    let eb = new ByteBuffer(line.len + 48);
    eb.writeString("  let __repl_val = (" as u8*);
    eb.writeView(line);
    eb.writeString(");" as u8*);
    if (writeReplProgram(srcPath, defs, stmts, eb.toView())) {
      let rc = compileAndRunRepl(selfExe, srcPath, binPath, errPath, outPath, true);
      if (rc == 0) {
        // Also print numeric value when expression fits cleanly in i32 exit code.
        let rb = new ByteBuffer(line.len + 48);
        rb.writeString("  return (" as u8*);
        rb.writeView(line);
        rb.writeString(") as i32;" as u8*);
        if (writeReplProgram(srcPath, defs, stmts, rb.toView())) {
          let empty: String = "";
          unsafe {
            let cArgv = alloc((8 * 8) as usize) as u32*;
            let cn = 0;
            cn = pushReplArg(cArgv, cn, selfExe);
            cn = pushReplArg(cArgv, cn, srcPath);
            cn = pushReplArg(cArgv, cn, "--emit=elf-x64");
            cn = pushReplArg(cArgv, cn, "-o");
            cn = pushReplArg(cArgv, cn, binPath);
            let cPid = msPosixSpawnIo(
              selfExe.data as usize,
              selfExe.len as i32,
              cArgv as usize,
              cn,
              0,
              0,
              empty.data as usize,
              0,
              errPath.data as usize,
              errPath.len as i32
            );
            if (waitReplPid(cPid) == 0) {
              let chArgv = alloc((4 * 8) as usize) as u32*;
              let chn = 0;
              chn = pushReplArg(chArgv, chn, "chmod");
              chn = pushReplArg(chArgv, chn, "+x");
              chn = pushReplArg(chArgv, chn, binPath);
              if (waitReplPid(msPosixSpawn("chmod", 5, chArgv as usize, chn)) == 0) {
                let rArgv = alloc((2 * 8) as usize) as u32*;
                let rn = pushReplArg(rArgv, 0, binPath);
                let valRc = waitReplPid(msPosixSpawnIo(
                  binPath.data as usize,
                  binPath.len as i32,
                  rArgv as usize,
                  rn,
                  0,
                  0,
                  outPath.data as usize,
                  outPath.len as i32,
                  errPath.data as usize,
                  errPath.len as i32
                ));
                if (valRc >= 0) {
                  let mb = new ByteBuffer(32);
                  mb.writeString("=> " as u8*);
                  mb.writeDecimalI32(valRc);
                  mb.writeByte(10);
                  print(mb.data as usize, mb.len as usize);
                }
              }
            }
          }
        }
      }
    }
  }
  return 0;
}
