// SPDX-License-Identifier: AGPL-3.0-or-later
// Persistent hot-reload REPL session (`ReplSession`):
//   - Tier 1 fast path: in-process scalar/arithmetic/bool expression evaluator
//     over persisted `let`/`const` bindings (zero subprocess spawn, sub-ms).
//   - Tier 2 hot-reload native path: compiles session via `--emit=shared` and
//     `clang`/`gcc -shared -fPIC` into `.msc-cache/repl/turn_<N>.so`, updates
//     the active `dlsym` function pointer table, and invokes `__repl_eval()`
//     in-process. Falls back cleanly to cold `--emit=elf-x64` subprocess
//     execution when `--cold` is selected, no C compiler is present, or the
//     host lacks `dlopen` (e.g. WASM).
//   - Meta-commands: `:help`, `:load <file.ms>`, `:reload`, `:type <expr>`,
//     `:time <expr>`, `:inspect <fn>`, `:vars`, `:reset`, `:quit`.
// Stage-0 safe: zero generics, no `Class*` pointer arrays, no `String[]`.
import { alloc } from "@modelscript/std/mem/arena";
import { bytesEqual, copyBytes } from "@modelscript/std/mem/bytes";
import { readFileToStringView, writeFile } from "@modelscript/std/sys/bootstrap/fs";
import { print, printError } from "@modelscript/std/sys/bootstrap/io";
import { FileKind, makeDirectory, pathKind } from "@modelscript/std/sys/pal/wasi-fs";
import { monotonicNanoseconds } from "@modelscript/std/sys/pal/wasi-time";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";

@external("env", "ms_posix_spawn")
declare function msPosixSpawn(
  pathPtr: usize,
  pathLen: i32,
  argvPtr: usize,
  argc: i32
): i32;

@external("env", "ms_posix_spawn_io")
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
declare function msPosixWaitpid(pid: i32, outStatusPtr: usize): i32;

@external("env", "ms_posix_self_exe")
declare function msPosixSelfExe(outPtr: usize, outCap: i32): i32;

@external("dl", "dlopen")
declare function replDlOpen(path: usize, flags: i32): usize;

@external("dl", "dlsym")
declare function replDlSym(handle: usize, symbol: usize): usize;

@external("dl", "dlclose")
declare function replDlClose(handle: usize): i32;

@external("dl", "dlcall0_i32")
declare function replDlCall0I32(sym: usize): i32;

const REPL_RTLD_NOW: i32 = 2;

// Symbol kinds stored in ReplSession.symKinds
export const SYM_KIND_VAR: i32 = 1;
export const SYM_KIND_CONST: i32 = 2;
export const SYM_KIND_FN: i32 = 3;
export const SYM_KIND_TYPE: i32 = 4;

// Expression evaluation status codes
const EVAL_OK: i32 = 0;
const EVAL_UNSUPPORTED: i32 = 1;
const EVAL_ERR_DIV_ZERO: i32 = 2;

// Export value kinds from fast-path evaluator
const FAST_TY_NONE: i32 = 0;
const FAST_TY_I32: i32 = 1;
const FAST_TY_I64: i32 = 2;
const FAST_TY_BOOL: i32 = 3;
const FAST_TY_F64: i32 = 4;
const FAST_TY_STRING: i32 = 5;

const MAX_DEFS: i32 = 256;
const MAX_FILES: i32 = 64;
const MAX_SYMS: i32 = 256;
const MAX_HOT_EXPORTS: i32 = 128;

// ─── String & Byte Helpers ───────────────────────────────────────────────────
function cloneStr(s: String): String {
  if (!s.isValid() || s.len < 0) return String.new(0, -1);
  if (s.len == 0) return String.new(0, 0);
  unsafe {
    let buf = alloc((s.len + 1) as usize) as u8*;
    copyBytes(buf as usize, s.data as usize, s.len as usize);
    buf[s.len] = 0u8;
    return String.fromBytes(buf, s.len);
  }
}

function makeCStr(s: String): usize {
  unsafe {
    let buf = alloc((s.len + 1) as usize) as u8*;
    if (s.len > 0) copyBytes(buf as usize, s.data as usize, s.len as usize);
    buf[s.len] = 0u8;
    return buf as usize;
  }
}

function ensureReplDir(dir: String): bool {
  if (!dir.isValid() || dir.len <= 0) return false;
  let k = pathKind(dir.data as usize, dir.len as usize);
  if (k == FileKind.Directory) return true;
  if (k >= 0) return false;
  let i: isize = 1;
  while (i < dir.len) {
    let ch = 0;
    unsafe { ch = dir.data[i] as i32; }
    if (ch == 47) {
      let pref = dir.slice(0, i);
      let pk = pathKind(pref.data as usize, pref.len as usize);
      if (pk < 0) {
        let rc = makeDirectory(pref.data as usize, pref.len as usize);
        if (rc < 0 && pathKind(pref.data as usize, pref.len as usize) != FileKind.Directory) return false;
      } else if (pk != FileKind.Directory) {
        return false;
      }
    }
    i += 1;
  }
  let rcFinal = makeDirectory(dir.data as usize, dir.len as usize);
  if (rcFinal < 0 && pathKind(dir.data as usize, dir.len as usize) != FileKind.Directory) return false;
  return true;
}

export function trimReplStr(s: String): String {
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

function isIdentStart(c: i32): bool {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 95;
}

function isIdentChar(c: i32): bool {
  return isIdentStart(c) || (c >= 48 && c <= 57);
}

function isDigitChar(c: i32): bool {
  return c >= 48 && c <= 57;
}

function isHexChar(c: i32): bool {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
}

function hexVal(c: i32): i64 {
  if (c >= 48 && c <= 57) return (c - 48) as i64;
  if (c >= 65 && c <= 70) return (c - 55) as i64;
  return (c - 87) as i64;
}

function strTableGet(ptrs: usize*, lens: isize*, idx: i32): String {
  unsafe { return String.new(ptrs[idx], lens[idx]); }
}

function strTableSet(ptrs: usize*, lens: isize*, idx: i32, s: String): void {
  let c = cloneStr(s);
  unsafe {
    ptrs[idx] = c.data as usize;
    lens[idx] = c.len;
  }
}

function pushArgPair(argvBuf: u32*, argc: i32, s: String): i32 {
  unsafe {
    argvBuf[argc * 2] = (s.data as usize) as u32;
    argvBuf[argc * 2 + 1] = s.len as u32;
  }
  return argc + 1;
}

function waitChildPid(pid: i32): i32 {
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

function printStr(s: String): void {
  if (s.isValid() && s.len > 0) print(s.data as usize, s.len as usize);
}

function printErrStr(s: String): void {
  if (s.isValid() && s.len > 0) printError(s.data as usize, s.len as usize);
}

function printBuf(b: ByteBuffer): void {
  if (b.len > 0) print(b.data as usize, b.len as usize);
}

function countLines(s: String): i32 {
  if (!s.isValid() || s.len <= 0) return 0;
  let n = 1;
  let i: isize = 0;
  while (i < s.len) {
    let c = 0;
    unsafe { c = s.data[i] as i32; }
    if (c == 10 && i + 1 < s.len) n += 1;
    i += 1;
  }
  return n;
}

// ─── Declaration Classification ──────────────────────────────────────────────
export function isReplTopLevelDef(line: String): bool {
  return (
    line.startsWith("import ") ||
    line.startsWith("function ") ||
    line.startsWith("export ") ||
    line.startsWith("struct ") ||
    line.startsWith("class ") ||
    line.startsWith("enum ") ||
    line.startsWith("trait ") ||
    line.startsWith("interface ") ||
    line.startsWith("newtype ") ||
    line.startsWith("type ")
  );
}

export function isReplStatementLine(line: String): bool {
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

// Extract top-level declared identifier name and kind (`SYM_KIND_FN`, `SYM_KIND_TYPE`, etc.)
// from a single line starting with a declaration keyword. Returns empty String if unnamed.
function extractDeclHeader(line: String, outKind: i32*): String {
  let s = trimReplStr(line);
  if (s.startsWith("export ")) s = trimReplStr(s.slice(7, s.len));
  let kind = 0;
  let rest = String.new(0, 0);
  if (s.startsWith("function ")) {
    kind = SYM_KIND_FN;
    rest = trimReplStr(s.slice(9, s.len));
  } else if (s.startsWith("struct ")) {
    kind = SYM_KIND_TYPE;
    rest = trimReplStr(s.slice(7, s.len));
  } else if (s.startsWith("class ")) {
    kind = SYM_KIND_TYPE;
    rest = trimReplStr(s.slice(6, s.len));
  } else if (s.startsWith("enum ")) {
    kind = SYM_KIND_TYPE;
    rest = trimReplStr(s.slice(5, s.len));
  } else if (s.startsWith("interface ")) {
    kind = SYM_KIND_TYPE;
    rest = trimReplStr(s.slice(10, s.len));
  } else if (s.startsWith("trait ")) {
    kind = SYM_KIND_TYPE;
    rest = trimReplStr(s.slice(6, s.len));
  } else if (s.startsWith("newtype ")) {
    kind = SYM_KIND_TYPE;
    rest = trimReplStr(s.slice(8, s.len));
  } else if (s.startsWith("type ")) {
    kind = SYM_KIND_TYPE;
    rest = trimReplStr(s.slice(5, s.len));
  } else if (s.startsWith("const ")) {
    kind = SYM_KIND_CONST;
    rest = trimReplStr(s.slice(6, s.len));
  } else if (s.startsWith("let ")) {
    kind = SYM_KIND_VAR;
    rest = trimReplStr(s.slice(4, s.len));
  } else {
    unsafe { outKind[0] = 0; }
    return String.new(0, 0);
  }
  let end: isize = 0;
  while (end < rest.len) {
    let c = 0;
    unsafe { c = rest.data[end] as i32; }
    if ((end == 0 && isIdentStart(c)) || (end > 0 && isIdentChar(c))) {
      end += 1;
    } else {
      break;
    }
  }
  unsafe { outKind[0] = kind; }
  return rest.slice(0, end);
}

// Compute net brace balance delta (`{` minus `}`) skipping string literals and `//` comments.
export function replBraceDelta(line: String): i32 {
  let delta = 0;
  let i: isize = 0;
  let inStr = false;
  let inChr = false;
  while (i < line.len) {
    let c = 0;
    unsafe { c = line.data[i] as i32; }
    if (inStr) {
      if (c == 92 && i + 1 < line.len) {
        i += 2;
        continue;
      }
      if (c == 34) inStr = false;
      i += 1;
      continue;
    }
    if (inChr) {
      if (c == 92 && i + 1 < line.len) {
        i += 2;
        continue;
      }
      if (c == 39) inChr = false;
      i += 1;
      continue;
    }
    if (c == 47 && i + 1 < line.len) {
      let n = 0;
      unsafe { n = line.data[i + 1] as i32; }
      if (n == 47) break; // line comment
    }
    if (c == 34) inStr = true;
    else if (c == 39) inChr = true;
    else if (c == 123) delta += 1;
    else if (c == 125) delta -= 1;
    i += 1;
  }
  return delta;
}

// ─── Fast-Path Recursive-Descent Scalar Expression Evaluator ─────────────────
// Supports: integer/hex literals, bool literals (`true`/`false`), unary `+`/`-`/`!`,
// binary `* / % + - < <= > >= == != && ||`, parentheses, and persisted scalar variables.
class FastExprEval {
  src: String;
  pos: isize;
  session: ReplSession;
  status: i32;
  valType: i32; // FAST_TY_I32, FAST_TY_I64, FAST_TY_BOOL

  constructor(src: String, session: ReplSession) {
    this.src = src;
    this.pos = 0;
    this.session = session;
    this.status = EVAL_OK;
    this.valType = FAST_TY_I32;
  }

  skipWs(): void {
    while (this.pos < this.src.len) {
      let c = 0;
      unsafe { c = this.src.data[this.pos] as i32; }
      if (c == 32 || c == 9 || c == 13 || c == 10) this.pos += 1;
      else break;
    }
  }

  peek(): i32 {
    if (this.pos >= this.src.len) return 0;
    unsafe { return this.src.data[this.pos] as i32; }
  }

  peekAt(off: isize): i32 {
    let idx = this.pos + off;
    if (idx < 0 || idx >= this.src.len) return 0;
    unsafe { return this.src.data[idx] as i32; }
  }

  evalAll(): i64 {
    let v = this.parseOr();
    this.skipWs();
    if (this.status == EVAL_OK && this.pos < this.src.len) {
      this.status = EVAL_UNSUPPORTED;
    }
    return v;
  }

  parseOr(): i64 {
    let lhs = this.parseAnd();
    let lt = this.valType;
    while (this.status == EVAL_OK) {
      this.skipWs();
      if (this.peek() == 124 && this.peekAt(1) == 124) {
        this.pos += 2;
        let rhs = this.parseAnd();
        let rt = this.valType;
        if (lt != FAST_TY_BOOL || rt != FAST_TY_BOOL) {
          this.status = EVAL_UNSUPPORTED;
          return 0 as i64;
        }
        lhs = (1 as i64) if (lhs != (0 as i64) || rhs != (0 as i64)) else (0 as i64);
        lt = FAST_TY_BOOL;
        this.valType = FAST_TY_BOOL;
      } else {
        break;
      }
    }
    return lhs;
  }

  parseAnd(): i64 {
    let lhs = this.parseEq();
    let lt = this.valType;
    while (this.status == EVAL_OK) {
      this.skipWs();
      if (this.peek() == 38 && this.peekAt(1) == 38) {
        this.pos += 2;
        let rhs = this.parseEq();
        let rt = this.valType;
        if (lt != FAST_TY_BOOL || rt != FAST_TY_BOOL) {
          this.status = EVAL_UNSUPPORTED;
          return 0 as i64;
        }
        lhs = (1 as i64) if (lhs != (0 as i64) && rhs != (0 as i64)) else (0 as i64);
        lt = FAST_TY_BOOL;
        this.valType = FAST_TY_BOOL;
      } else {
        break;
      }
    }
    return lhs;
  }

  parseEq(): i64 {
    let lhs = this.parseCmp();
    let lt = this.valType;
    while (this.status == EVAL_OK) {
      this.skipWs();
      let c0 = this.peek();
      let c1 = this.peekAt(1);
      if (c0 == 61 && c1 == 61) {
        this.pos += 2;
        let rhs = this.parseCmp();
        if (this.valType == FAST_TY_BOOL && lt != FAST_TY_BOOL) {
          this.status = EVAL_UNSUPPORTED;
          return 0 as i64;
        }
        lhs = (1 as i64) if lhs == rhs else (0 as i64);
        lt = FAST_TY_BOOL;
        this.valType = FAST_TY_BOOL;
      } else if (c0 == 33 && c1 == 61) {
        this.pos += 2;
        let rhs = this.parseCmp();
        if (this.valType == FAST_TY_BOOL && lt != FAST_TY_BOOL) {
          this.status = EVAL_UNSUPPORTED;
          return 0 as i64;
        }
        lhs = (1 as i64) if lhs != rhs else (0 as i64);
        lt = FAST_TY_BOOL;
        this.valType = FAST_TY_BOOL;
      } else {
        break;
      }
    }
    return lhs;
  }

  parseCmp(): i64 {
    let lhs = this.parseAdd();
    let lt = this.valType;
    while (this.status == EVAL_OK) {
      this.skipWs();
      let c0 = this.peek();
      let c1 = this.peekAt(1);
      if (c0 == 60 && c1 == 61) {
        this.pos += 2;
        let rhs = this.parseAdd();
        if (lt == FAST_TY_BOOL || this.valType == FAST_TY_BOOL) {
          this.status = EVAL_UNSUPPORTED;
          return 0 as i64;
        }
        lhs = (1 as i64) if lhs <= rhs else (0 as i64);
        lt = FAST_TY_BOOL;
        this.valType = FAST_TY_BOOL;
      } else if (c0 == 62 && c1 == 61) {
        this.pos += 2;
        let rhs = this.parseAdd();
        if (lt == FAST_TY_BOOL || this.valType == FAST_TY_BOOL) {
          this.status = EVAL_UNSUPPORTED;
          return 0 as i64;
        }
        lhs = (1 as i64) if lhs >= rhs else (0 as i64);
        lt = FAST_TY_BOOL;
        this.valType = FAST_TY_BOOL;
      } else if (c0 == 60 && c1 != 60) {
        this.pos += 1;
        let rhs = this.parseAdd();
        if (lt == FAST_TY_BOOL || this.valType == FAST_TY_BOOL) {
          this.status = EVAL_UNSUPPORTED;
          return 0 as i64;
        }
        lhs = (1 as i64) if lhs < rhs else (0 as i64);
        lt = FAST_TY_BOOL;
        this.valType = FAST_TY_BOOL;
      } else if (c0 == 62 && c1 != 62) {
        this.pos += 1;
        let rhs = this.parseAdd();
        if (lt == FAST_TY_BOOL || this.valType == FAST_TY_BOOL) {
          this.status = EVAL_UNSUPPORTED;
          return 0 as i64;
        }
        lhs = (1 as i64) if lhs > rhs else (0 as i64);
        lt = FAST_TY_BOOL;
        this.valType = FAST_TY_BOOL;
      } else {
        break;
      }
    }
    return lhs;
  }

  parseAdd(): i64 {
    let lhs = this.parseMul();
    let lt = this.valType;
    while (this.status == EVAL_OK) {
      this.skipWs();
      let c = this.peek();
      if (c == 43 && this.peekAt(1) != 61) {
        this.pos += 1;
        let rhs = this.parseMul();
        if (lt == FAST_TY_BOOL || this.valType == FAST_TY_BOOL) {
          this.status = EVAL_UNSUPPORTED;
          return 0 as i64;
        }
        lhs = lhs + rhs;
        lt = FAST_TY_I64 if (lt == FAST_TY_I64 || this.valType == FAST_TY_I64) else FAST_TY_I32;
        this.valType = lt;
      } else if (c == 45 && this.peekAt(1) != 61) {
        this.pos += 1;
        let rhs = this.parseMul();
        if (lt == FAST_TY_BOOL || this.valType == FAST_TY_BOOL) {
          this.status = EVAL_UNSUPPORTED;
          return 0 as i64;
        }
        lhs = lhs - rhs;
        lt = FAST_TY_I64 if (lt == FAST_TY_I64 || this.valType == FAST_TY_I64) else FAST_TY_I32;
        this.valType = lt;
      } else {
        break;
      }
    }
    return lhs;
  }

  parseMul(): i64 {
    let lhs = this.parseUnary();
    let lt = this.valType;
    while (this.status == EVAL_OK) {
      this.skipWs();
      let c = this.peek();
      if (c == 42 && this.peekAt(1) != 61) {
        this.pos += 1;
        let rhs = this.parseUnary();
        if (lt == FAST_TY_BOOL || this.valType == FAST_TY_BOOL) {
          this.status = EVAL_UNSUPPORTED;
          return 0 as i64;
        }
        lhs = lhs * rhs;
        lt = FAST_TY_I64 if (lt == FAST_TY_I64 || this.valType == FAST_TY_I64) else FAST_TY_I32;
        this.valType = lt;
      } else if (c == 47 && this.peekAt(1) != 61 && this.peekAt(1) != 47) {
        this.pos += 1;
        let rhs = this.parseUnary();
        if (lt == FAST_TY_BOOL || this.valType == FAST_TY_BOOL) {
          this.status = EVAL_UNSUPPORTED;
          return 0 as i64;
        }
        if (rhs == (0 as i64)) {
          this.status = EVAL_ERR_DIV_ZERO;
          return 0 as i64;
        }
        lhs = lhs / rhs;
        lt = FAST_TY_I64 if (lt == FAST_TY_I64 || this.valType == FAST_TY_I64) else FAST_TY_I32;
        this.valType = lt;
      } else if (c == 37 && this.peekAt(1) != 61) {
        this.pos += 1;
        let rhs = this.parseUnary();
        if (lt == FAST_TY_BOOL || this.valType == FAST_TY_BOOL) {
          this.status = EVAL_UNSUPPORTED;
          return 0 as i64;
        }
        if (rhs == (0 as i64)) {
          this.status = EVAL_ERR_DIV_ZERO;
          return 0 as i64;
        }
        lhs = lhs % rhs;
        lt = FAST_TY_I64 if (lt == FAST_TY_I64 || this.valType == FAST_TY_I64) else FAST_TY_I32;
        this.valType = lt;
      } else {
        break;
      }
    }
    return lhs;
  }

  parseUnary(): i64 {
    this.skipWs();
    let c = this.peek();
    if (c == 45) {
      this.pos += 1;
      let v = this.parseUnary();
      if (this.valType == FAST_TY_BOOL) {
        this.status = EVAL_UNSUPPORTED;
        return 0 as i64;
      }
      return -v;
    }
    if (c == 43) {
      this.pos += 1;
      let v = this.parseUnary();
      if (this.valType == FAST_TY_BOOL) {
        this.status = EVAL_UNSUPPORTED;
        return 0 as i64;
      }
      return v;
    }
    if (c == 33 && this.peekAt(1) != 61) {
      this.pos += 1;
      let v = this.parseUnary();
      if (this.valType != FAST_TY_BOOL) {
        this.status = EVAL_UNSUPPORTED;
        return 0 as i64;
      }
      return (1 as i64) if v == (0 as i64) else (0 as i64);
    }
    return this.parsePrimary();
  }

  parsePrimary(): i64 {
    this.skipWs();
    let c = this.peek();
    if (c == 40) {
      this.pos += 1;
      let v = this.parseOr();
      this.skipWs();
      if (this.peek() != 41) {
        this.status = EVAL_UNSUPPORTED;
        return 0 as i64;
      }
      this.pos += 1;
      return v;
    }
    if (isDigitChar(c)) {
      let acc: i64 = 0 as i64;
      if (c == 48 && (this.peekAt(1) == 120 || this.peekAt(1) == 88)) {
        this.pos += 2;
        let digits = 0;
        while (this.pos < this.src.len) {
          let hc = this.peek();
          if (hc == 95) { this.pos += 1; continue; }
          if (!isHexChar(hc)) break;
          acc = (acc << (4 as i64)) | hexVal(hc);
          digits += 1;
          this.pos += 1;
        }
        if (digits == 0) {
          this.status = EVAL_UNSUPPORTED;
          return 0 as i64;
        }
      } else {
        while (this.pos < this.src.len) {
          let dc = this.peek();
          if (dc == 95) { this.pos += 1; continue; }
          if (dc == 46) {
            // Floating-point literal: fall through to compiled backend.
            this.status = EVAL_UNSUPPORTED;
            return 0 as i64;
          }
          if (!isDigitChar(dc)) break;
          acc = acc * (10 as i64) + ((dc - 48) as i64);
          this.pos += 1;
        }
      }
      // Reject suffix letters (e.g. `1u8`, `2f64`, `1e5`) so compiler handles them.
      if (isIdentStart(this.peek())) {
        this.status = EVAL_UNSUPPORTED;
        return 0 as i64;
      }
      if (acc > (2147483647 as i64) || acc < (-2147483648 as i64)) {
        this.valType = FAST_TY_I64;
      } else {
        this.valType = FAST_TY_I32;
      }
      return acc;
    }
    if (isIdentStart(c)) {
      let startPos = this.pos;
      while (this.pos < this.src.len && isIdentChar(this.peek())) {
        this.pos += 1;
      }
      let name = this.src.slice(startPos, this.pos);
      this.skipWs();
      // Reject calls, member access, or indexing (`f(x)`, `a.b`, `a[0]`) on fast path.
      let nc = this.peek();
      if (nc == 40 || nc == 46 || nc == 91) {
        this.status = EVAL_UNSUPPORTED;
        return 0 as i64;
      }
      if (name.equals("true")) {
        this.valType = FAST_TY_BOOL;
        return 1 as i64;
      }
      if (name.equals("false")) {
        this.valType = FAST_TY_BOOL;
        return 0 as i64;
      }
      let idx = this.session.findSym(name);
      if (idx >= 0) {
        unsafe {
          let sk = this.session.symKinds[idx];
          if ((sk == SYM_KIND_VAR || sk == SYM_KIND_CONST) && this.session.symHasVal[idx] != 0) {
            this.valType = this.session.symFastTy[idx];
            return this.session.symVals[idx];
          }
        }
      }
      this.status = EVAL_UNSUPPORTED;
      return 0 as i64;
    }
    this.status = EVAL_UNSUPPORTED;
    return 0 as i64;
  }
}

// Parse `#ifdef MS_FREESTANDING ... #endif` wrapper lines in `--emit=shared` C output
// to populate the active export map (`exportName -> __ms_fn_<N>`).
function isCIdentChar(c: i32): bool {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c == 95;
}

function findSubstr(hay: String, needle: String, startOff: isize): isize {
  if (needle.len <= 0 || hay.len < needle.len) return -1;
  let limit = hay.len - needle.len;
  let i = startOff;
  while (i <= limit) {
    if (bytesEqual((hay.data as usize) + (i as usize), needle.data as usize, needle.len as usize)) {
      return i;
    }
    i += 1;
  }
  return -1;
}

// ─── Persistent REPL Session ─────────────────────────────────────────────────
export class ReplSession {
  selfExe: String;
  hasPosix: bool;
  persistMode: bool;
  ccPath: String;
  ccProbed: bool;
  dlDisabled: bool;

  replDir: String;
  srcPath: String;
  cPath: String;
  soPath: String;
  binPath: String;
  errPath: String;
  outPath: String;
  mirPath: String;

  turnCount: i32;
  lastBackend: String;

  // Active hot-reloaded shared library handle (plain usize for Stage-0 safety)
  activeLib: usize;
  activeSoPath: String;
  hotExpNamesPtr: usize*;
  hotExpNamesLen: isize*;
  hotExpSymsPtr: usize*;
  hotExpSymsLen: isize*;
  hotExpCount: i32;

  // Top-level definitions (replaceable by name for hot-reload redefinition)
  defNamesPtr: usize*;
  defNamesLen: isize*;
  defTextsPtr: usize*;
  defTextsLen: isize*;
  defKinds: i32*;
  defFileIdx: i32*; // -1 = interactive turn, >= 0 = tracked file index
  defCount: i32;

  // Accumulated statements inside `__repl_eval()` / `main()`
  stmts: ByteBuffer;

  // Tracked files for `:load` / `:reload`
  filePathsPtr: usize*;
  filePathsLen: isize*;
  fileCount: i32;

  // Persistent symbol & scalar slot table
  symNamesPtr: usize*;
  symNamesLen: isize*;
  symTypesPtr: usize*;
  symTypesLen: isize*;
  symKinds: i32*;
  symFastTy: i32*;
  symVals: i64*;
  symHasVal: i32*;
  symFileIdx: i32*;
  symCount: i32;

  constructor(persistMode: bool) {
    this.persistMode = persistMode;
    this.hasPosix = false;
    this.selfExe = String.new(0, 0);
    this.ccPath = String.new(0, 0);
    this.ccProbed = false;
    this.dlDisabled = false;

    this.replDir = ".msc-cache/repl";
    this.srcPath = ".msc-cache/repl/session.ms";
    this.cPath = ".msc-cache/repl/session.c";
    this.soPath = ".msc-cache/repl/turn_0.so";
    this.binPath = ".msc-cache/repl/session";
    this.errPath = ".msc-cache/repl/err.txt";
    this.outPath = ".msc-cache/repl/out.txt";
    this.mirPath = ".msc-cache/repl/session.mir";

    this.turnCount = 0;
    this.lastBackend = "cold" if !persistMode else "fast";
    this.activeLib = 0 as usize;
    this.activeSoPath = String.new(0, 0);

    unsafe {
      this.hotExpNamesPtr = alloc((MAX_HOT_EXPORTS as usize) * sizeof(usize)) as usize*;
      this.hotExpNamesLen = alloc((MAX_HOT_EXPORTS as usize) * sizeof(isize)) as isize*;
      this.hotExpSymsPtr = alloc((MAX_HOT_EXPORTS as usize) * sizeof(usize)) as usize*;
      this.hotExpSymsLen = alloc((MAX_HOT_EXPORTS as usize) * sizeof(isize)) as isize*;
      this.hotExpCount = 0;

      this.defNamesPtr = alloc((MAX_DEFS as usize) * sizeof(usize)) as usize*;
      this.defNamesLen = alloc((MAX_DEFS as usize) * sizeof(isize)) as isize*;
      this.defTextsPtr = alloc((MAX_DEFS as usize) * sizeof(usize)) as usize*;
      this.defTextsLen = alloc((MAX_DEFS as usize) * sizeof(isize)) as isize*;
      this.defKinds = alloc((MAX_DEFS as usize) * 4) as i32*;
      this.defFileIdx = alloc((MAX_DEFS as usize) * 4) as i32*;
      this.defCount = 0;

      this.filePathsPtr = alloc((MAX_FILES as usize) * sizeof(usize)) as usize*;
      this.filePathsLen = alloc((MAX_FILES as usize) * sizeof(isize)) as isize*;
      this.fileCount = 0;

      this.symNamesPtr = alloc((MAX_SYMS as usize) * sizeof(usize)) as usize*;
      this.symNamesLen = alloc((MAX_SYMS as usize) * sizeof(isize)) as isize*;
      this.symTypesPtr = alloc((MAX_SYMS as usize) * sizeof(usize)) as usize*;
      this.symTypesLen = alloc((MAX_SYMS as usize) * sizeof(isize)) as isize*;
      this.symKinds = alloc((MAX_SYMS as usize) * 4) as i32*;
      this.symFastTy = alloc((MAX_SYMS as usize) * 4) as i32*;
      this.symVals = alloc((MAX_SYMS as usize) * 8) as i64*;
      this.symHasVal = alloc((MAX_SYMS as usize) * 4) as i32*;
      this.symFileIdx = alloc((MAX_SYMS as usize) * 4) as i32*;
      this.symCount = 0;
    }

    this.stmts = new ByteBuffer(1024);
  }

  init(): bool {
    let exeBuf = alloc(4096);
    let exeLen = 0;
    unsafe {
      exeLen = msPosixSelfExe(exeBuf, 4095);
      if (exeLen > 0) {
        (exeBuf as u8*)[exeLen] = 0u8;
        this.selfExe = String.new(exeBuf, exeLen as isize);
        this.hasPosix = true;
      }
    }
    if (!this.hasPosix) {
      printErrStr("error: 'msc repl' requires a native POSIX host (ms_posix_self_exe unavailable)\n");
      return false;
    }
    if (!ensureReplDir(this.replDir)) {
      printErrStr("error: failed to create .msc-cache/repl directory\n");
      return false;
    }
    return true;
  }

  close(): void {
    if (this.activeLib != (0 as usize)) {
      unsafe { let _rc = replDlClose(this.activeLib); }
      this.activeLib = 0 as usize;
      this.activeSoPath = String.new(0, 0);
    }
    this.hotExpCount = 0;
  }

  reset(): void {
    this.close();
    this.defCount = 0;
    this.fileCount = 0;
    this.symCount = 0;
    this.stmts.clear();
    this.turnCount = 0;
    this.lastBackend = "cold" if !this.persistMode else "fast";
  }

  private probeCCompiler(): String {
    if (this.ccProbed) return this.ccPath;
    this.ccProbed = true;
    let empty: String = "";
    let candidates0: String = "clang";
    let candidates1: String = "gcc";
    for (let ci = 0; ci < 2; ci += 1) {
      let cc = candidates0 if ci == 0 else candidates1;
      unsafe {
        let argv = alloc((4 * 8) as usize) as u32*;
        let n = 0;
        n = pushArgPair(argv, n, cc);
        n = pushArgPair(argv, n, "--version");
        let pid = msPosixSpawnIo(
          cc.data as usize,
          cc.len as i32,
          argv as usize,
          n,
          0,
          0,
          empty.data as usize,
          0,
          empty.data as usize,
          0
        );
        if (pid >= 0 && waitChildPid(pid) == 0) {
          this.ccPath = cloneStr(cc);
          return this.ccPath;
        }
      }
    }
    this.ccPath = String.new(0, 0);
    return this.ccPath;
  }

  private canUseHotSo(): bool {
    if (!this.persistMode || this.dlDisabled) return false;
    return this.probeCCompiler().len > 0;
  }

  // ─── Symbol & Def Table Management ─────────────────────────────────────────
  findSym(name: String): i32 {
    if (!name.isValid() || name.len <= 0) return -1;
    let i = this.symCount - 1;
    while (i >= 0) {
      let cur = strTableGet(this.symNamesPtr, this.symNamesLen, i);
      if (cur.equals(name)) return i;
      i -= 1;
    }
    return -1;
  }

  private upsertSym(
    name: String,
    kind: i32,
    tyName: String,
    fastTy: i32,
    val: i64,
    hasVal: bool,
    fileIdx: i32
  ): void {
    if (!name.isValid() || name.len <= 0) return;
    let idx = this.findSym(name);
    if (idx < 0) {
      if (this.symCount >= MAX_SYMS) return;
      idx = this.symCount;
      this.symCount += 1;
      strTableSet(this.symNamesPtr, this.symNamesLen, idx, name);
    }
    strTableSet(this.symTypesPtr, this.symTypesLen, idx, tyName);
    unsafe {
      this.symKinds[idx] = kind;
      this.symFastTy[idx] = fastTy;
      this.symVals[idx] = val;
      this.symHasVal[idx] = 1 if hasVal else 0;
      this.symFileIdx[idx] = fileIdx;
    }
  }

  private findDef(name: String): i32 {
    if (!name.isValid() || name.len <= 0) return -1;
    let i = 0;
    while (i < this.defCount) {
      let cur = strTableGet(this.defNamesPtr, this.defNamesLen, i);
      if (cur.equals(name)) return i;
      i += 1;
    }
    return -1;
  }

  private upsertDef(name: String, text: String, kind: i32, fileIdx: i32): i32 {
    // Imports and unnamed defs are always appended rather than deduplicated by name.
    let idx = -1;
    if (name.len > 0 && (kind == SYM_KIND_FN || kind == SYM_KIND_TYPE)) {
      idx = this.findDef(name);
    }
    if (idx >= 0) {
      strTableSet(this.defTextsPtr, this.defTextsLen, idx, text);
      unsafe {
        this.defKinds[idx] = kind;
        this.defFileIdx[idx] = fileIdx;
      }
      return idx;
    }
    if (this.defCount >= MAX_DEFS) return -1;
    idx = this.defCount;
    this.defCount += 1;
    strTableSet(this.defNamesPtr, this.defNamesLen, idx, name);
    strTableSet(this.defTextsPtr, this.defTextsLen, idx, text);
    unsafe {
      this.defKinds[idx] = kind;
      this.defFileIdx[idx] = fileIdx;
    }
    return idx;
  }

  private findHotExport(name: String): String {
    let i = 0;
    while (i < this.hotExpCount) {
      let cur = strTableGet(this.hotExpNamesPtr, this.hotExpNamesLen, i);
      if (cur.equals(name)) return strTableGet(this.hotExpSymsPtr, this.hotExpSymsLen, i);
      i += 1;
    }
    return String.new(0, 0);
  }

  private findTrackedFile(path: String): i32 {
    let i = 0;
    while (i < this.fileCount) {
      let cur = strTableGet(this.filePathsPtr, this.filePathsLen, i);
      if (cur.equals(path)) return i;
      i += 1;
    }
    return -1;
  }

  private registerTrackedFile(path: String): i32 {
    let existing = this.findTrackedFile(path);
    if (existing >= 0) return existing;
    if (this.fileCount >= MAX_FILES) return -1;
    let idx = this.fileCount;
    this.fileCount += 1;
    strTableSet(this.filePathsPtr, this.filePathsLen, idx, path);
    return idx;
  }

  private removeDefsForFile(fileIdx: i32): void {
    let w = 0;
    let r = 0;
    while (r < this.defCount) {
      let fi = -1;
      unsafe { fi = this.defFileIdx[r]; }
      if (fi != fileIdx) {
        if (w != r) {
          unsafe {
            this.defNamesPtr[w] = this.defNamesPtr[r];
            this.defNamesLen[w] = this.defNamesLen[r];
            this.defTextsPtr[w] = this.defTextsPtr[r];
            this.defTextsLen[w] = this.defTextsLen[r];
            this.defKinds[w] = this.defKinds[r];
            this.defFileIdx[w] = this.defFileIdx[r];
          }
        }
        w += 1;
      }
      r += 1;
    }
    this.defCount = w;
  }

  private removeSymsForFile(fileIdx: i32): void {
    let w = 0;
    let r = 0;
    while (r < this.symCount) {
      let fi = -1;
      unsafe { fi = this.symFileIdx[r]; }
      if (fi != fileIdx) {
        if (w != r) {
          unsafe {
            this.symNamesPtr[w] = this.symNamesPtr[r];
            this.symNamesLen[w] = this.symNamesLen[r];
            this.symTypesPtr[w] = this.symTypesPtr[r];
            this.symTypesLen[w] = this.symTypesLen[r];
            this.symKinds[w] = this.symKinds[r];
            this.symFastTy[w] = this.symFastTy[r];
            this.symVals[w] = this.symVals[r];
            this.symHasVal[w] = this.symHasVal[r];
            this.symFileIdx[w] = this.symFileIdx[r];
          }
        }
        w += 1;
      }
      r += 1;
    }
    this.symCount = w;
  }

  // Register top-level symbols discovered inside a loaded file's source.
  private indexFileSymbols(src: String, fileIdx: i32): i32 {
    let found = 0;
    let pos: isize = 0;
    let depth = 0;
    let kindBox: i32* = 0 as i32*;
    unsafe { kindBox = alloc(4) as i32*; }
    while (pos < src.len) {
      let ls = pos;
      while (pos < src.len) {
        let ch = 0;
        unsafe { ch = src.data[pos] as i32; }
        if (ch == 10) break;
        pos += 1;
      }
      let line = trimReplStr(src.slice(ls, pos));
      if (pos < src.len) pos += 1;
      if (depth == 0 && line.len > 0 && !line.startsWith("//")) {
        let name = extractDeclHeader(line, kindBox);
        let k = 0;
        unsafe { k = kindBox[0]; }
        if (name.len > 0 && k != 0) {
          let tyLabel: String = "fn" if k == SYM_KIND_FN else ("type" if k == SYM_KIND_TYPE else "unknown");
          this.upsertSym(name, k, tyLabel, FAST_TY_NONE, 0 as i64, false, fileIdx);
          found += 1;
        }
      }
      depth += replBraceDelta(line);
      if (depth < 0) depth = 0;
    }
    return found;
  }

  // ─── Program Generation & Compiler Invocation ──────────────────────────────
  private writeSessionProgram(transient: String, forShared: bool): bool {
    let totalDefLen: isize = 0;
    let i = 0;
    while (i < this.defCount) {
      unsafe { totalDefLen += this.defTextsLen[i] + 2; }
      i += 1;
    }
    let prog = new ByteBuffer(totalDefLen + this.stmts.len + transient.len + 160);
    // Emit import-leading defs first so interactive `:load` files with imports stay valid.
    i = 0;
    while (i < this.defCount) {
      let txt = strTableGet(this.defTextsPtr, this.defTextsLen, i);
      if (trimReplStr(txt).startsWith("import ")) {
        prog.writeView(txt);
        prog.writeByte(10);
      }
      i += 1;
    }
    i = 0;
    while (i < this.defCount) {
      let txt = strTableGet(this.defTextsPtr, this.defTextsLen, i);
      if (!trimReplStr(txt).startsWith("import ")) {
        prog.writeView(txt);
        prog.writeByte(10);
      }
      i += 1;
    }
    if (forShared) {
      prog.writeString("export function ms_repl_eval(): i32 {\n" as u8*);
    } else {
      prog.writeString("export function main(): i32 {\n" as u8*);
    }
    if (this.stmts.len > 0) {
      prog.writeView(this.stmts.toView());
      prog.writeByte(10);
    }
    if (transient.len > 0) {
      prog.writeView(transient);
      prog.writeByte(10);
    }
    prog.writeString("  return 0;\n}\n" as u8*);
    let wr = writeFile(this.srcPath.data as usize, this.srcPath.len, prog.data as usize, prog.len);
    return wr >= 0;
  }

  private parseSharedExportMap(cSrc: String): void {
    this.hotExpCount = 0;
    let marker: String = "#ifdef MS_FREESTANDING";
    let endifTok: String = "#endif";
    let fnPrefix: String = "__ms_fn_";
    let searchPos: isize = 0;
    while (searchPos < cSrc.len) {
      let mPos = findSubstr(cSrc, marker, searchPos);
      if (mPos < 0) break;
      let blockStart = mPos + marker.len;
      let blockEnd = findSubstr(cSrc, endifTok, blockStart);
      if (blockEnd < 0) break;
      let pos = blockStart;
      while (pos < blockEnd) {
        let ls = pos;
        while (pos < blockEnd) {
          let ch = 0;
          unsafe { ch = cSrc.data[pos] as i32; }
          if (ch == 10) break;
          pos += 1;
        }
        let line = trimReplStr(cSrc.slice(ls, pos));
        if (pos < blockEnd) pos += 1;
        if (line.len == 0) continue;
        let symPos = findSubstr(line, fnPrefix, 0);
        if (symPos < 0) continue;
        // Parse `__ms_fn_<digits>`
        let symEnd = symPos + fnPrefix.len;
        while (symEnd < line.len) {
          let dc = 0;
          unsafe { dc = line.data[symEnd] as i32; }
          if (isDigitChar(dc)) symEnd += 1;
          else break;
        }
        if (symEnd <= symPos + fnPrefix.len) continue;
        let cSym = line.slice(symPos, symEnd);
        // Parse original exported function name before '('
        let lpPos: isize = 0;
        while (lpPos < symPos) {
          let pc = 0;
          unsafe { pc = line.data[lpPos] as i32; }
          if (pc == 40) break;
          lpPos += 1;
        }
        if (lpPos <= 0 || lpPos >= symPos) continue;
        let nameEnd = lpPos;
        let nameStart = nameEnd;
        while (nameStart > 0) {
          let nc = 0;
          unsafe { nc = line.data[nameStart - 1] as i32; }
          if (isCIdentChar(nc)) nameStart -= 1;
          else break;
        }
        if (nameStart >= nameEnd) continue;
        let expName = line.slice(nameStart, nameEnd);
        if (this.hotExpCount < MAX_HOT_EXPORTS) {
          strTableSet(this.hotExpNamesPtr, this.hotExpNamesLen, this.hotExpCount, expName);
          strTableSet(this.hotExpSymsPtr, this.hotExpSymsLen, this.hotExpCount, cSym);
          this.hotExpCount += 1;
        }
      }
      searchPos = blockEnd + endifTok.len;
    }
  }

  private printSavedError(): void {
    let errText = readFileToStringView(this.errPath);
    if (errText.isValid() && errText.len > 0) {
      printError(errText.data as usize, errText.len as usize);
    } else {
      printError("error: compilation failed\n" as usize, 26);
    }
  }

  private nextSoPath(): String {
    let nb = new ByteBuffer(64);
    nb.writeString(".msc-cache/repl/turn_" as u8*);
    nb.writeDecimalI32(this.turnCount);
    nb.writeString(".so" as u8*);
    return cloneStr(nb.toView());
  }

  // Compiles `session.ms` -> `session.c` -> `turn_<N>.so`, swaps active handle,
  // and optionally invokes `__repl_eval()`. Returns:
  //   >= 0 : exit/return value (or 0 if !runEval)
  //   -2   : ModelScript compilation error
  //   -3   : shared library toolchain / dlopen unavailable (caller should fall back to cold elf-x64)
  private compileAndRunHotSo(transient: String, runEval: bool, quietCompileErr: bool): i32 {
    if (!this.canUseHotSo()) return -3;
    if (!this.writeSessionProgram(transient, true)) return -3;
    let empty: String = "";
    unsafe {
      // 1. Emit shared C23
      let cArgv = alloc((8 * 8) as usize) as u32*;
      let cn = 0;
      cn = pushArgPair(cArgv, cn, this.selfExe);
      cn = pushArgPair(cArgv, cn, this.srcPath);
      cn = pushArgPair(cArgv, cn, "--emit=shared");
      cn = pushArgPair(cArgv, cn, "-o");
      cn = pushArgPair(cArgv, cn, this.cPath);
      let cPid = msPosixSpawnIo(
        this.selfExe.data as usize,
        this.selfExe.len as i32,
        cArgv as usize,
        cn,
        0,
        0,
        empty.data as usize,
        0,
        this.errPath.data as usize,
        this.errPath.len as i32
      );
      if (waitChildPid(cPid) != 0) {
        if (!quietCompileErr) this.printSavedError();
        return -2;
      }

      // 2. Parse export map (`__repl_eval` -> `__ms_fn_N`)
      let cSrc = readFileToStringView(this.cPath);
      if (!cSrc.isValid() || cSrc.len <= 0) return -3;
      this.parseSharedExportMap(cSrc);
      let evalCSym = this.findHotExport("ms_repl_eval");
      if (evalCSym.len == 0) return -3;

      // 3. Compile shared object (.so)
      let soPath = this.nextSoPath();
      let cc = this.probeCCompiler();
      let ccArgv = alloc((16 * 8) as usize) as u32*;
      let ccn = 0;
      ccn = pushArgPair(ccArgv, ccn, cc);
      ccn = pushArgPair(ccArgv, ccn, "-std=c23");
      ccn = pushArgPair(ccArgv, ccn, "-O1");
      ccn = pushArgPair(ccArgv, ccn, "-shared");
      ccn = pushArgPair(ccArgv, ccn, "-fPIC");
      ccn = pushArgPair(ccArgv, ccn, "-Wno-unused-parameter");
      ccn = pushArgPair(ccArgv, ccn, "-Wno-unused-function");
      ccn = pushArgPair(ccArgv, ccn, "-Wno-unused-variable");
      ccn = pushArgPair(ccArgv, ccn, "-Wno-unused-label");
      ccn = pushArgPair(ccArgv, ccn, "-Wno-unused-but-set-variable");
      ccn = pushArgPair(ccArgv, ccn, this.cPath);
      ccn = pushArgPair(ccArgv, ccn, "-lpthread");
      ccn = pushArgPair(ccArgv, ccn, "-lm");
      ccn = pushArgPair(ccArgv, ccn, "-o");
      ccn = pushArgPair(ccArgv, ccn, soPath);
      let ccPid = msPosixSpawnIo(
        cc.data as usize,
        cc.len as i32,
        ccArgv as usize,
        ccn,
        0,
        0,
        empty.data as usize,
        0,
        this.errPath.data as usize,
        this.errPath.len as i32
      );
      if (waitChildPid(ccPid) != 0) {
        this.dlDisabled = true;
        return -3;
      }

      // 4. dlopen & hot-swap active handle
      let cSo = makeCStr(soPath);
      let h = replDlOpen(cSo, REPL_RTLD_NOW);
      if (h == (0 as usize)) {
        this.dlDisabled = true;
        return -3;
      }
      let cEvalSym = makeCStr(evalCSym);
      let evalSym = replDlSym(h, cEvalSym);
      if (evalSym == (0 as usize)) {
        let _cc = replDlClose(h);
        this.dlDisabled = true;
        return -3;
      }

      if (this.activeLib != (0 as usize)) {
        let _old = replDlClose(this.activeLib);
      }
      this.activeLib = h;
      this.activeSoPath = soPath;
      this.soPath = soPath;
      this.lastBackend = "hot-so";

      if (!runEval) return 0;
      let res = replDlCall0I32(evalSym);
      return res;
    }
  }

  private compileAndRunCold(transient: String, runBin: bool, quietCompileErr: bool): i32 {
    if (!this.writeSessionProgram(transient, false)) return -1;
    let empty: String = "";
    unsafe {
      let cArgv = alloc((8 * 8) as usize) as u32*;
      let cn = 0;
      cn = pushArgPair(cArgv, cn, this.selfExe);
      cn = pushArgPair(cArgv, cn, this.srcPath);
      cn = pushArgPair(cArgv, cn, "--emit=elf-x64");
      cn = pushArgPair(cArgv, cn, "-o");
      cn = pushArgPair(cArgv, cn, this.binPath);
      let cPid = msPosixSpawnIo(
        this.selfExe.data as usize,
        this.selfExe.len as i32,
        cArgv as usize,
        cn,
        0,
        0,
        empty.data as usize,
        0,
        this.errPath.data as usize,
        this.errPath.len as i32
      );
      let cRc = waitChildPid(cPid);
      if (cRc != 0) {
        if (!quietCompileErr) this.printSavedError();
        return -2;
      }
      this.lastBackend = "cold";
      if (!runBin) return 0;

      let chArgv = alloc((4 * 8) as usize) as u32*;
      let chn = 0;
      chn = pushArgPair(chArgv, chn, "chmod");
      chn = pushArgPair(chArgv, chn, "+x");
      chn = pushArgPair(chArgv, chn, this.binPath);
      let chRc = waitChildPid(msPosixSpawn("chmod", 5, chArgv as usize, chn));
      if (chRc != 0) {
        printError("error: failed to chmod repl binary\n" as usize, 35);
        return -1;
      }

      let rArgv = alloc((2 * 8) as usize) as u32*;
      let rn = pushArgPair(rArgv, 0, this.binPath);
      let rPid = msPosixSpawnIo(
        this.binPath.data as usize,
        this.binPath.len as i32,
        rArgv as usize,
        rn,
        0,
        0,
        this.outPath.data as usize,
        this.outPath.len as i32,
        this.errPath.data as usize,
        this.errPath.len as i32
      );
      let rRc = waitChildPid(rPid);
      let outText = readFileToStringView(this.outPath);
      if (outText.isValid() && outText.len > 0) {
        print(outText.data as usize, outText.len as usize);
      }
      let errText = readFileToStringView(this.errPath);
      if (errText.isValid() && errText.len > 0) {
        printError(errText.data as usize, errText.len as usize);
      }
      return rRc;
    }
  }

  private compileAndRun(transient: String, runEval: bool, quietCompileErr: bool): i32 {
    this.turnCount += 1;
    if (this.canUseHotSo()) {
      let hRc = this.compileAndRunHotSo(transient, runEval, quietCompileErr);
      if (hRc != -3) return hRc;
    }
    return this.compileAndRunCold(transient, runEval, quietCompileErr);
  }

  private printFastValue(val: i64, fastTy: i32): void {
    let mb = new ByteBuffer(48);
    mb.writeString("=> " as u8*);
    if (fastTy == FAST_TY_BOOL) {
      if (val != (0 as i64)) mb.writeString("true" as u8*);
      else mb.writeString("false" as u8*);
    } else {
      mb.writeDecimalI64(val);
    }
    mb.writeByte(10);
    printBuf(mb);
  }

  private fastTypeLabel(fastTy: i32): String {
    if (fastTy == FAST_TY_BOOL) return "bool";
    if (fastTy == FAST_TY_I64) return "i64";
    if (fastTy == FAST_TY_F64) return "f64";
    if (fastTy == FAST_TY_STRING) return "String";
    return "i32";
  }

  private tryFastScalarEval(expr: String, outVal: i64*, outTy: i32*): i32 {
    if (!this.persistMode) return EVAL_UNSUPPORTED;
    let ev = new FastExprEval(expr, this);
    let val = ev.evalAll();
    if (ev.status == EVAL_OK) {
      unsafe {
        outVal[0] = val;
        outTy[0] = ev.valType;
      }
      this.lastBackend = "fast";
    }
    return ev.status;
  }

  // Parse simple `let <name> [: <type>] = <expr>;` or `const <name> [: <type>] = <expr>;`
  // or `<name> = <expr>;` to keep the fast-path scalar slot table synchronized.
  // Returns true if the RHS evaluated cleanly on the in-process fast path.
  private tryTrackScalarBinding(stmt: String): bool {
    let s = trimReplStr(stmt);
    if (s.len > 0) {
      let last = 0;
      unsafe { last = s.data[s.len - 1] as i32; }
      if (last == 59) s = trimReplStr(s.slice(0, s.len - 1));
    }
    let kind = SYM_KIND_VAR;
    let isDecl = false;
    if (s.startsWith("let ")) {
      isDecl = true;
      kind = SYM_KIND_VAR;
      s = trimReplStr(s.slice(4, s.len));
    } else if (s.startsWith("const ")) {
      isDecl = true;
      kind = SYM_KIND_CONST;
      s = trimReplStr(s.slice(6, s.len));
    }
    let nameEnd: isize = 0;
    while (nameEnd < s.len) {
      let c = 0;
      unsafe { c = s.data[nameEnd] as i32; }
      if ((nameEnd == 0 && isIdentStart(c)) || (nameEnd > 0 && isIdentChar(c))) nameEnd += 1;
      else break;
    }
    if (nameEnd <= 0) return false;
    let name = s.slice(0, nameEnd);
    let rest = trimReplStr(s.slice(nameEnd, s.len));
    let explicitTy = String.new(0, 0);
    if (isDecl && rest.startsWith(":")) {
      let eqPos: isize = 1;
      while (eqPos < rest.len) {
        let c = 0;
        unsafe { c = rest.data[eqPos] as i32; }
        if (c == 61) break;
        eqPos += 1;
      }
      if (eqPos >= rest.len) return false;
      explicitTy = trimReplStr(rest.slice(1, eqPos));
      rest = trimReplStr(rest.slice(eqPos, rest.len));
    }
    // Must be plain `=` (not `==`, `!=`, `<=`, etc.)
    if (!rest.startsWith("=")) return false;
    if (rest.len >= 2) {
      let c1 = 0;
      unsafe { c1 = rest.data[1] as i32; }
      if (c1 == 61) return false;
    }
    let rhs = trimReplStr(rest.slice(1, rest.len));
    let valBox: i64* = 0 as i64*;
    let tyBox: i32* = 0 as i32*;
    unsafe {
      valBox = alloc(8) as i64*;
      tyBox = alloc(4) as i32*;
    }
    let fRc = this.tryFastScalarEval(rhs, valBox, tyBox);
    if (fRc == EVAL_OK) {
      let fv = 0 as i64;
      let ft = FAST_TY_I32;
      unsafe {
        fv = valBox[0];
        ft = tyBox[0];
      }
      let tyLabel = explicitTy if explicitTy.len > 0 else this.fastTypeLabel(ft);
      if (explicitTy.equals("i64")) ft = FAST_TY_I64;
      else if (explicitTy.equals("bool")) ft = FAST_TY_BOOL;
      else if (explicitTy.equals("i32")) ft = FAST_TY_I32;
      else if (explicitTy.len > 0) return false;
      this.upsertSym(name, kind, tyLabel, ft, fv, true, -1);
      return true;
    }
    if (isDecl) {
      let tyLabel = explicitTy if explicitTy.len > 0 else "unknown";
      this.upsertSym(name, kind, tyLabel, FAST_TY_NONE, 0 as i64, false, -1);
    } else {
      // Non-scalar assignment invalidates cached scalar value.
      let existing = this.findSym(name);
      if (existing >= 0) {
        unsafe { this.symHasVal[existing] = 0; }
      }
    }
    return false;
  }

  // ─── Meta-Commands ─────────────────────────────────────────────────────────
  cmdHelp(): void {
    let b = new ByteBuffer(512);
    b.writeString("REPL commands (mode: " as u8*);
    if (this.persistMode) b.writeString("persist" as u8*);
    else b.writeString("cold" as u8*);
    b.writeString("):\n" as u8*);
    b.writeString("  :help            Show this help\n" as u8*);
    b.writeString("  :load <file.ms>  Load and track a ModelScript source file\n" as u8*);
    b.writeString("  :reload          Reload all tracked files and hot-swap\n" as u8*);
    b.writeString("  :type <expr>     Show or check the type of an expression\n" as u8*);
    b.writeString("  :time <expr>     Evaluate and report elapsed execution time\n" as u8*);
    b.writeString("  :inspect <fn>    Inspect a function definition, symbol, and MIR\n" as u8*);
    b.writeString("  :vars            Show session bindings, defs, files, and mode\n" as u8*);
    b.writeString("  :reset           Clear accumulated definitions, state, and files\n" as u8*);
    b.writeString("  :quit, :q        Exit the REPL\n" as u8*);
    printBuf(b);
  }

  cmdVars(): void {
    let b = new ByteBuffer(512);
    b.writeString("mode: " as u8*);
    if (this.persistMode) b.writeString("persist" as u8*);
    else b.writeString("cold" as u8*);
    b.writeString(" | backend: " as u8*);
    b.writeView(this.lastBackend);
    b.writeString(" | turn: " as u8*);
    b.writeDecimalI32(this.turnCount);
    b.writeString(" | files: " as u8*);
    b.writeDecimalI32(this.fileCount);
    b.writeString(" | defs: " as u8*);
    b.writeDecimalI32(this.defCount);
    b.writeString(" | syms: " as u8*);
    b.writeDecimalI32(this.symCount);
    b.writeByte(10);
    if (this.activeSoPath.len > 0) {
      b.writeString("active-so: " as u8*);
      b.writeView(this.activeSoPath);
      b.writeByte(10);
    }
    let i = 0;
    while (i < this.fileCount) {
      let fp = strTableGet(this.filePathsPtr, this.filePathsLen, i);
      b.writeString("  file: " as u8*);
      b.writeView(fp);
      b.writeByte(10);
      i += 1;
    }
    i = 0;
    while (i < this.symCount) {
      let name = strTableGet(this.symNamesPtr, this.symNamesLen, i);
      let ty = strTableGet(this.symTypesPtr, this.symTypesLen, i);
      let kind = 0;
      let hasVal = 0;
      let fTy = 0;
      let val = 0 as i64;
      unsafe {
        kind = this.symKinds[i];
        hasVal = this.symHasVal[i];
        fTy = this.symFastTy[i];
        val = this.symVals[i];
      }
      b.writeString("  " as u8*);
      if (kind == SYM_KIND_FN) {
        b.writeString("fn " as u8*);
        b.writeView(name);
        let mapped = this.findHotExport(name);
        if (mapped.len > 0) {
          b.writeString(" -> " as u8*);
          b.writeView(mapped);
        }
      } else if (kind == SYM_KIND_TYPE) {
        b.writeString("type " as u8*);
        b.writeView(name);
      } else {
        if (kind == SYM_KIND_CONST) b.writeString("const " as u8*);
        else b.writeString("let " as u8*);
        b.writeView(name);
        b.writeString(" : " as u8*);
        b.writeView(ty);
        if (hasVal != 0) {
          b.writeString(" = " as u8*);
          if (fTy == FAST_TY_BOOL) {
            if (val != (0 as i64)) b.writeString("true" as u8*);
            else b.writeString("false" as u8*);
          } else {
            b.writeDecimalI64(val);
          }
        }
      }
      b.writeByte(10);
      i += 1;
    }
    printBuf(b);
  }

  cmdLoad(rawPath: String): void {
    let path = trimReplStr(rawPath);
    if (path.len == 0) {
      printError("usage: :load <file.ms>\n" as usize, 23);
      return;
    }
    let src = readFileToStringView(path);
    if (!src.isValid() || src.len < 0) {
      let eb = new ByteBuffer(path.len + 48);
      eb.writeString("error: failed to read '" as u8*);
      eb.writeView(path);
      eb.writeString("'\n" as u8*);
      printError(eb.data as usize, eb.len as usize);
      return;
    }

    let prevFileCount = this.fileCount;
    let prevDefCount = this.defCount;
    let prevSymCount = this.symCount;
    let fIdx = this.registerTrackedFile(path);
    if (fIdx < 0) {
      printError("error: tracked file limit reached\n" as usize, 34);
      return;
    }
    // Replacing an already-tracked file clears its prior defs/syms before re-adding.
    this.removeDefsForFile(fIdx);
    this.removeSymsForFile(fIdx);
    let label = cloneStr(path);
    this.upsertDef(label, src, 0, fIdx);
    let numSyms = this.indexFileSymbols(src, fIdx);

    let rc = this.compileAndRun("", false, false);
    if (rc == -2) {
      // Roll back loaded definitions if compilation failed.
      this.removeDefsForFile(fIdx);
      this.removeSymsForFile(fIdx);
      if (fIdx == prevFileCount) {
        this.fileCount = prevFileCount;
        this.defCount = prevDefCount;
        this.symCount = prevSymCount;
      }
      return;
    }
    let mb = new ByteBuffer(path.len + 96);
    mb.writeString("loaded " as u8*);
    mb.writeView(path);
    mb.writeString(" (" as u8*);
    mb.writeDecimalI32(countLines(src));
    mb.writeString(" lines, " as u8*);
    mb.writeDecimalI32(numSyms);
    mb.writeString(" defs) [" as u8*);
    mb.writeView(this.lastBackend);
    mb.writeString("]\n" as u8*);
    printBuf(mb);
  }

  cmdReload(): void {
    if (this.fileCount == 0) {
      print("no tracked files to reload\n" as usize, 27);
      return;
    }
    // Snapshot defs & syms so failed reload preserves previous good session.
    let savedDefCount = this.defCount;
    let savedSymCount = this.symCount;
    let sdNP: usize* = 0 as usize*;
    let sdNL: isize* = 0 as isize*;
    let sdTP: usize* = 0 as usize*;
    let sdTL: isize* = 0 as isize*;
    let sdK: i32* = 0 as i32*;
    let sdF: i32* = 0 as i32*;
    unsafe {
      sdNP = alloc((savedDefCount as usize) * sizeof(usize)) as usize*;
      sdNL = alloc((savedDefCount as usize) * sizeof(isize)) as isize*;
      sdTP = alloc((savedDefCount as usize) * sizeof(usize)) as usize*;
      sdTL = alloc((savedDefCount as usize) * sizeof(isize)) as isize*;
      sdK = alloc((savedDefCount as usize) * 4) as i32*;
      sdF = alloc((savedDefCount as usize) * 4) as i32*;
      for (let i = 0; i < savedDefCount; i += 1) {
        sdNP[i] = this.defNamesPtr[i];
        sdNL[i] = this.defNamesLen[i];
        sdTP[i] = this.defTextsPtr[i];
        sdTL[i] = this.defTextsLen[i];
        sdK[i] = this.defKinds[i];
        sdF[i] = this.defFileIdx[i];
      }
    }
    let ssNP: usize* = 0 as usize*;
    let ssNL: isize* = 0 as isize*;
    let ssTP: usize* = 0 as usize*;
    let ssTL: isize* = 0 as isize*;
    let ssK: i32* = 0 as i32*;
    let ssFT: i32* = 0 as i32*;
    let ssV: i64* = 0 as i64*;
    let ssHV: i32* = 0 as i32*;
    let ssF: i32* = 0 as i32*;
    unsafe {
      ssNP = alloc((savedSymCount as usize) * sizeof(usize)) as usize*;
      ssNL = alloc((savedSymCount as usize) * sizeof(isize)) as isize*;
      ssTP = alloc((savedSymCount as usize) * sizeof(usize)) as usize*;
      ssTL = alloc((savedSymCount as usize) * sizeof(isize)) as isize*;
      ssK = alloc((savedSymCount as usize) * 4) as i32*;
      ssFT = alloc((savedSymCount as usize) * 4) as i32*;
      ssV = alloc((savedSymCount as usize) * 8) as i64*;
      ssHV = alloc((savedSymCount as usize) * 4) as i32*;
      ssF = alloc((savedSymCount as usize) * 4) as i32*;
      for (let i = 0; i < savedSymCount; i += 1) {
        ssNP[i] = this.symNamesPtr[i];
        ssNL[i] = this.symNamesLen[i];
        ssTP[i] = this.symTypesPtr[i];
        ssTL[i] = this.symTypesLen[i];
        ssK[i] = this.symKinds[i];
        ssFT[i] = this.symFastTy[i];
        ssV[i] = this.symVals[i];
        ssHV[i] = this.symHasVal[i];
        ssF[i] = this.symFileIdx[i];
      }
    }

    let ok = true;
    let fi = 0;
    while (fi < this.fileCount) {
      let path = strTableGet(this.filePathsPtr, this.filePathsLen, fi);
      let src = readFileToStringView(path);
      if (!src.isValid() || src.len < 0) {
        let eb = new ByteBuffer(path.len + 48);
        eb.writeString("error: failed to reload '" as u8*);
        eb.writeView(path);
        eb.writeString("'\n" as u8*);
        printError(eb.data as usize, eb.len as usize);
        ok = false;
        break;
      }
      this.removeDefsForFile(fi);
      this.removeSymsForFile(fi);
      this.upsertDef(cloneStr(path), src, 0, fi);
      let _ns = this.indexFileSymbols(src, fi);
      fi += 1;
    }

    if (ok) {
      let rc = this.compileAndRun("", false, false);
      if (rc == -2) ok = false;
    }

    if (!ok) {
      this.defCount = savedDefCount;
      unsafe {
        for (let i = 0; i < savedDefCount; i += 1) {
          this.defNamesPtr[i] = sdNP[i];
          this.defNamesLen[i] = sdNL[i];
          this.defTextsPtr[i] = sdTP[i];
          this.defTextsLen[i] = sdTL[i];
          this.defKinds[i] = sdK[i];
          this.defFileIdx[i] = sdF[i];
        }
      }
      this.symCount = savedSymCount;
      unsafe {
        for (let i = 0; i < savedSymCount; i += 1) {
          this.symNamesPtr[i] = ssNP[i];
          this.symNamesLen[i] = ssNL[i];
          this.symTypesPtr[i] = ssTP[i];
          this.symTypesLen[i] = ssTL[i];
          this.symKinds[i] = ssK[i];
          this.symFastTy[i] = ssFT[i];
          this.symVals[i] = ssV[i];
          this.symHasVal[i] = ssHV[i];
          this.symFileIdx[i] = ssF[i];
        }
      }
      return;
    }

    let mb = new ByteBuffer(64);
    mb.writeString("reloaded " as u8*);
    mb.writeDecimalI32(this.fileCount);
    mb.writeString(" file(s) [" as u8*);
    mb.writeView(this.lastBackend);
    mb.writeString("]\n" as u8*);
    printBuf(mb);
  }

  cmdType(rawExpr: String): void {
    let expr = trimReplStr(rawExpr);
    if (expr.len == 0) {
      printError("usage: :type <expr>\n" as usize, 20);
      return;
    }
    // Check string literal directly.
    if (expr.len >= 2) {
      let c0 = 0;
      let cLast = 0;
      unsafe {
        c0 = expr.data[0] as i32;
        cLast = expr.data[expr.len - 1] as i32;
      }
      if (c0 == 34 && cLast == 34) {
        let mb = new ByteBuffer(expr.len + 24);
        mb.writeView(expr);
        mb.writeString(" : String\n" as u8*);
        printBuf(mb);
        return;
      }
    }
    // Check known symbol in session table.
    let sIdx = this.findSym(expr);
    if (sIdx >= 0) {
      let ty = strTableGet(this.symTypesPtr, this.symTypesLen, sIdx);
      if (!ty.equals("unknown")) {
        let mb = new ByteBuffer(expr.len + ty.len + 16);
        mb.writeView(expr);
        mb.writeString(" : " as u8*);
        mb.writeView(ty);
        mb.writeByte(10);
        printBuf(mb);
        return;
      }
    }
    // Try fast scalar type inference.
    let valBox: i64* = 0 as i64*;
    let tyBox: i32* = 0 as i32*;
    unsafe {
      valBox = alloc(8) as i64*;
      tyBox = alloc(4) as i32*;
    }
    let fRc = this.tryFastScalarEval(expr, valBox, tyBox);
    if (fRc == EVAL_OK) {
      let ft = 0;
      unsafe { ft = tyBox[0]; }
      let mb = new ByteBuffer(expr.len + 24);
      mb.writeView(expr);
      mb.writeString(" : " as u8*);
      mb.writeView(this.fastTypeLabel(ft));
      mb.writeByte(10);
      printBuf(mb);
      return;
    }
    // Fallback to compiler type-check probe (cold check avoids building a full .so).
    let tb = new ByteBuffer(expr.len + 40);
    tb.writeString("  let __repl_type_probe = (" as u8*);
    tb.writeView(expr);
    tb.writeString(");" as u8*);
    let rc = this.compileAndRunCold(tb.toView(), false, false);
    if (rc == 0) print("ok (typechecks cleanly)\n" as usize, 24);
  }

  cmdTime(rawExpr: String): void {
    let expr = trimReplStr(rawExpr);
    if (expr.len == 0) {
      printError("usage: :time <expr>\n" as usize, 20);
      return;
    }
    let t0 = monotonicNanoseconds();
    this.evalLine(expr);
    let t1 = monotonicNanoseconds();
    let mb = new ByteBuffer(64);
    if (t0 < (0 as i64) || t1 < (0 as i64) || t1 < t0) {
      mb.writeString("time: unavailable\n" as u8*);
    } else {
      let ns = t1 - t0;
      let us = ns / (1000 as i64);
      let msWhole = us / (1000 as i64);
      let msFrac = us % (1000 as i64);
      mb.writeString("time: " as u8*);
      mb.writeDecimalI64(msWhole);
      mb.writeByte(46);
      if (msFrac < (100 as i64)) mb.writeByte(48);
      if (msFrac < (10 as i64)) mb.writeByte(48);
      mb.writeDecimalI64(msFrac);
      mb.writeString(" ms (" as u8*);
      mb.writeDecimalI64(us);
      mb.writeString(" us) [" as u8*);
      mb.writeView(this.lastBackend);
      mb.writeString("]\n" as u8*);
    }
    printBuf(mb);
  }

  cmdInspect(rawName: String): void {
    let name = trimReplStr(rawName);
    if (name.len == 0) {
      printError("usage: :inspect <fn>\n" as usize, 21);
      return;
    }
    let foundDef = false;
    let b = new ByteBuffer(256);
    b.writeString("inspect: " as u8*);
    b.writeView(name);
    b.writeByte(10);

    let mapped = this.findHotExport(name);
    if (mapped.len > 0) {
      b.writeString("  hot-symbol: " as u8*);
      b.writeView(mapped);
      if (this.activeSoPath.len > 0) {
        b.writeString(" (" as u8*);
        b.writeView(this.activeSoPath);
        b.writeByte(41);
      }
      b.writeByte(10);
    }

    // Search interactive defs first, then tracked file blobs for `function <name>`.
    let dIdx = this.findDef(name);
    if (dIdx >= 0) {
      foundDef = true;
      let txt = strTableGet(this.defTextsPtr, this.defTextsLen, dIdx);
      b.writeString("  source:\n    " as u8*);
      b.writeView(txt);
      b.writeByte(10);
    } else {
      let patA = new ByteBuffer(name.len + 16);
      patA.writeString("function " as u8*);
      patA.writeView(name);
      let pat = patA.toView();
      let i = 0;
      while (i < this.defCount) {
        let txt = strTableGet(this.defTextsPtr, this.defTextsLen, i);
        let p = findSubstr(txt, pat, 0);
        if (p >= 0) {
          let after = p + pat.len;
          let validBound = after >= txt.len;
          if (!validBound) {
            let ac = 0;
            unsafe { ac = txt.data[after] as i32; }
            validBound = !isIdentChar(ac);
          }
          if (validBound) {
            foundDef = true;
            let nl = findSubstr(txt, "\n", p);
            let sig = txt.slice(p, nl if nl >= 0 else txt.len);
            b.writeString("  signature: " as u8*);
            b.writeView(trimReplStr(sig));
            b.writeByte(10);
            break;
          }
        }
        i += 1;
      }
    }

    if (!foundDef) {
      let sIdx = this.findSym(name);
      if (sIdx >= 0) {
        foundDef = true;
        let ty = strTableGet(this.symTypesPtr, this.symTypesLen, sIdx);
        b.writeString("  symbol: " as u8*);
        b.writeView(name);
        b.writeString(" : " as u8*);
        b.writeView(ty);
        b.writeByte(10);
      }
    }

    if (!foundDef) {
      b.writeString("  not found in current session\n" as u8*);
      printBuf(b);
      return;
    }

    // Attempt to emit MIR excerpt for the function via `--emit=mir`.
    if (this.writeSessionProgram("", false)) {
      let empty: String = "";
      unsafe {
        let argv = alloc((8 * 8) as usize) as u32*;
        let n = 0;
        n = pushArgPair(argv, n, this.selfExe);
        n = pushArgPair(argv, n, this.srcPath);
        n = pushArgPair(argv, n, "--emit=mir");
        n = pushArgPair(argv, n, "-o");
        n = pushArgPair(argv, n, this.mirPath);
        let pid = msPosixSpawnIo(
          this.selfExe.data as usize,
          this.selfExe.len as i32,
          argv as usize,
          n,
          0,
          0,
          empty.data as usize,
          0,
          this.errPath.data as usize,
          this.errPath.len as i32
        );
        if (pid >= 0 && waitChildPid(pid) == 0) {
          let mir = readFileToStringView(this.mirPath);
          if (mir.isValid() && mir.len > 0) {
            // Match `fn @"<name>"`, `fn @"_m<digits>_<name>"`, or `fn <name>`.
            let fp: i32 = -1;
            let qPat = new ByteBuffer(name.len + 8);
            qPat.writeString("fn @\"" as u8*);
            qPat.writeView(name);
            qPat.writeByte(34);
            fp = findSubstr(mir, qPat.toView(), 0);
            if (fp < 0) {
              let mPat = new ByteBuffer(8);
              mPat.writeString("fn @\"_m" as u8*);
              let mView = mPat.toView();
              let scanFrom: i32 = 0;
              while (fp < 0 && scanFrom < mir.len) {
                let mp = findSubstr(mir, mView, scanFrom);
                if (mp < 0) break;
                let k = mp + mView.len;
                let digits = 0;
                while (k < mir.len) {
                  let ch = mir.data[k] as i32;
                  if (ch >= 48 && ch <= 57) {
                    digits += 1;
                    k += 1;
                  } else {
                    break;
                  }
                }
                if (digits > 0 && k < mir.len && (mir.data[k] as i32) == 95) {
                  k += 1;
                  if (k + name.len < mir.len && (mir.data[k + name.len] as i32) == 34) {
                    let matched = true;
                    let j = 0;
                    while (j < name.len) {
                      if (mir.data[k + j] != name.data[j]) {
                        matched = false;
                        break;
                      }
                      j += 1;
                    }
                    if (matched) {
                      fp = mp;
                      break;
                    }
                  }
                }
                scanFrom = mp + mView.len;
              }
            }
            if (fp < 0) {
              let fnPat = new ByteBuffer(name.len + 8);
              fnPat.writeString("fn " as u8*);
              fnPat.writeView(name);
              fp = findSubstr(mir, fnPat.toView(), 0);
            }
            if (fp >= 0) {
              let ls = fp;
              while (ls > 0) {
                let pc = 0;
                unsafe { pc = mir.data[ls - 1] as i32; }
                if (pc == 10) break;
                ls -= 1;
              }
              let shown = 0;
              let cur = ls;
              b.writeString("  mir:\n" as u8*);
              while (cur < mir.len && shown < 24) {
                let le = cur;
                while (le < mir.len) {
                  let ch = 0;
                  unsafe { ch = mir.data[le] as i32; }
                  if (ch == 10) break;
                  le += 1;
                }
                let mline = mir.slice(cur, le);
                b.writeString("    " as u8*);
                b.writeView(mline);
                b.writeByte(10);
                shown += 1;
                if (shown > 1 && mline.equals("}")) break;
                cur = le + 1;
              }
            } else {
              b.writeString("  mir: (" as u8*);
              b.writeDecimalI32(mir.len as i32);
              b.writeString(" bytes emitted)\n" as u8*);
            }
          }
        }
      }
    }

    printBuf(b);
  }

  // ─── Turn Evaluation ───────────────────────────────────────────────────────
  evalLine(line: String): void {
    if (isReplTopLevelDef(line)) {
      let kindBox: i32* = 0 as i32*;
    unsafe { kindBox = alloc(4) as i32*; }
      let name = extractDeclHeader(line, kindBox);
      let kind = 0;
      unsafe { kind = kindBox[0]; }

      let prevDefCount = this.defCount;
      let existingIdx = -1;
      let prevText = String.new(0, 0);
      let prevKind = 0;
      let prevFile = -1;
      if (name.len > 0 && (kind == SYM_KIND_FN || kind == SYM_KIND_TYPE)) {
        existingIdx = this.findDef(name);
        if (existingIdx >= 0) {
          prevText = cloneStr(strTableGet(this.defTextsPtr, this.defTextsLen, existingIdx));
          unsafe {
            prevKind = this.defKinds[existingIdx];
            prevFile = this.defFileIdx[existingIdx];
          }
        }
      }

      let defIdx = this.upsertDef(name, line, kind, -1);
      let rc = this.compileAndRun("", false, false);
      if (rc == -2) {
        if (existingIdx >= 0) {
          strTableSet(this.defTextsPtr, this.defTextsLen, existingIdx, prevText);
          unsafe {
            this.defKinds[existingIdx] = prevKind;
            this.defFileIdx[existingIdx] = prevFile;
          }
        } else if (defIdx >= 0) {
          this.defCount = prevDefCount;
        }
        return;
      }
      if (name.len > 0 && kind != 0) {
        let tyLabel: String = "fn" if kind == SYM_KIND_FN else ("type" if kind == SYM_KIND_TYPE else "unknown");
        this.upsertSym(name, kind, tyLabel, FAST_TY_NONE, 0 as i64, false, -1);
      }
      return;
    }

    if (line.startsWith("return ") || line.startsWith("return;")) {
      // Tier 1 fast path for `return <pure-scalar-expr>;`
      if (line.startsWith("return ")) {
        let retExpr = trimReplStr(line.slice(7, line.len));
        if (retExpr.len > 0) {
          let last = 0;
          unsafe { last = retExpr.data[retExpr.len - 1] as i32; }
          if (last == 59) retExpr = trimReplStr(retExpr.slice(0, retExpr.len - 1));
        }
        let valBox: i64* = 0 as i64*;
        let tyBox: i32* = 0 as i32*;
        unsafe {
          valBox = alloc(8) as i64*;
          tyBox = alloc(4) as i32*;
        }
        let fRc = this.tryFastScalarEval(retExpr, valBox, tyBox);
        if (fRc == EVAL_OK) {
          let fv = 0 as i64;
          let ft = FAST_TY_I32;
          unsafe {
            fv = valBox[0];
            ft = tyBox[0];
          }
          this.turnCount += 1;
          this.printFastValue(fv, ft);
          return;
        }
      }
      let rc = this.compileAndRun(line, true, false);
      if (rc >= 0) {
        let mb = new ByteBuffer(32);
        mb.writeString("=> " as u8*);
        mb.writeDecimalI32(rc);
        mb.writeByte(10);
        printBuf(mb);
      }
      return;
    }

    if (isReplStatementLine(line)) {
      let savedLen = this.stmts.len;
      this.stmts.writeString("  " as u8*);
      this.stmts.writeView(line);
      this.stmts.writeByte(10);

      // In persistent mode, pure scalar `let`/`const` bindings skip full native compile.
      let beforeSymCount = this.symCount;
      let isSimpleBinding = this.persistMode && (line.startsWith("let ") || line.startsWith("const "));
      if (isSimpleBinding && this.tryTrackScalarBinding(line)) {
        this.turnCount += 1;
        this.lastBackend = "fast";
        return;
      }

      let rc = this.compileAndRun("", true, false);
      if (rc == -2) {
        this.stmts.len = savedLen;
        this.symCount = beforeSymCount;
        return;
      }
      let _tracked = this.tryTrackScalarBinding(line);
      return;
    }

    // Expression line: Tier 1 fast path first.
    let valBox: i64* = 0 as i64*;
    let tyBox: i32* = 0 as i32*;
    unsafe {
      valBox = alloc(8) as i64*;
      tyBox = alloc(4) as i32*;
    }
    let fRc = this.tryFastScalarEval(line, valBox, tyBox);
    if (fRc == EVAL_OK) {
      let fv = 0 as i64;
      let ft = FAST_TY_I32;
      unsafe {
        fv = valBox[0];
        ft = tyBox[0];
      }
      this.turnCount += 1;
      this.printFastValue(fv, ft);
      return;
    }
    if (fRc == EVAL_ERR_DIV_ZERO) {
      printError("error: division by zero\n" as usize, 24);
      return;
    }

    // Tier 2: compile single-pass as `return (<expr>) as i32;` first;
    // only fall back to statement form `(<expr>);` for void/non-numeric expressions.
    let rb = new ByteBuffer(line.len + 40);
    rb.writeString("  return (" as u8*);
    rb.writeView(line);
    rb.writeString(") as i32;" as u8*);
    let rc = this.compileAndRun(rb.toView(), true, true);
    if (rc == -2) {
      let sb = new ByteBuffer(line.len + 32);
      sb.writeString("  " as u8*);
      sb.writeView(line);
      sb.writeString(";" as u8*);
      let _sRc = this.compileAndRun(sb.toView(), true, false);
      return;
    }
    if (rc >= 0) {
      let mb = new ByteBuffer(32);
      mb.writeString("=> " as u8*);
      mb.writeDecimalI32(rc);
      mb.writeByte(10);
      printBuf(mb);
    }
  }
}
