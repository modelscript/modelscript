// SPDX-License-Identifier: AGPL-3.0-or-later
// Native Debug Adapter Protocol (DAP) server over stdio with a self-contained
// deterministic AST step runner (zero gdb/lldb dependency).
// Stage-0 compatible: zero generics, no `Class*` pointer arrays, linked lists & typed primitive pointers only.
import { alloc } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { readFileToStringView } from "@modelscript/std/sys/bootstrap/fs";
import { print } from "@modelscript/std/sys/bootstrap/io";
import { STDIN_DESCRIPTOR, readDescriptor } from "@modelscript/std/sys/pal";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { AstNode, NodeKind } from "../ir/ast";
import {
  TK_AMP,
  TK_ANDAND,
  TK_BANG,
  TK_CARET,
  TK_EQ,
  TK_EQEQ,
  TK_GT,
  TK_GTE,
  TK_LT,
  TK_LTE,
  TK_MINUS,
  TK_MINUSEQ,
  TK_NEQ,
  TK_OROR,
  TK_PERCENT,
  TK_PERCENTEQ,
  TK_PIPE,
  TK_PLUS,
  TK_PLUSEQ,
  TK_SHL,
  TK_SHR,
  TK_SLASH,
  TK_SLASHEQ,
  TK_STAR,
  TK_STAREQ,
  TK_TILDE,
} from "../parse/tokens";
import { aotGlrLastArena, parseWithAot } from "../parse/driver";
import { glrLowerErrorCount, setLowerFileId } from "../syntax/helpers";
import { lowerGlrCstToAst } from "../syntax/lower";
import { diagRegisterFile, diagRegisterFileSource, diagReset } from "../diag";
import {
  lspCopyTextToArena,
  lspDecodeJsonString,
  lspFindArrayFirst,
  lspFindArrayNext,
  lspFindObjectField,
  lspHasCstError,
  lspReadBool,
  lspReadI32,
  lspReadRawValue,
  lspWriteJsonString,
} from "../lsp/workspace";

// WASI EINTR errno (negated when returned by readDescriptor).
const DAP_NEG_EINTR: i32 = -27;

// Value kinds
const VAL_VOID: i32 = 0;
const VAL_INT: i32 = 1;
const VAL_FLOAT: i32 = 2;
const VAL_BOOL: i32 = 3;
const VAL_STR: i32 = 4;
const VAL_STRUCT: i32 = 5;
const VAL_ARRAY: i32 = 6;

// Run modes
const RUN_CONTINUE: i32 = 0;
const RUN_NEXT: i32 = 1;
const RUN_STEP_IN: i32 = 2;
const RUN_STEP_OUT: i32 = 3;

// Pending call return actions on caller frame
const PEND_NONE: i32 = 0;
const PEND_ASSIGN_LOCAL: i32 = 1;
const PEND_RETURN: i32 = 2;
const PEND_DISCARD: i32 = 3;

// Statement cursor kinds
const CUR_SEQ: i32 = 0;
const CUR_LOOP: i32 = 1;

const MAX_STEPS_PER_RESUME: i32 = 200000;
const MAX_CALL_DEPTH: i32 = 64;

// ---------------------------------------------------------------------------
// Content-Length stdio framing reader & writer
// ---------------------------------------------------------------------------

class DapReader {
  bufPtr: usize;
  bufCap: i32;
  bufStart: i32;
  bufEnd: i32;
  eof: bool;

  constructor(cap: i32) {
    let c = cap if cap > 4096 else 16384;
    this.bufPtr = alloc(c as usize);
    this.bufCap = c;
    this.bufStart = 0;
    this.bufEnd = 0;
    this.eof = false;
  }

  private compact(): void {
    if (this.bufStart <= 0) return;
    let avail = this.bufEnd - this.bufStart;
    if (avail > 0) {
      copyBytes(this.bufPtr, this.bufPtr + (this.bufStart as usize), avail as isize);
    }
    this.bufStart = 0;
    this.bufEnd = avail;
  }

  private fillMore(): i32 {
    if (this.eof) return 0;
    if (this.bufEnd >= this.bufCap) {
      this.compact();
      if (this.bufEnd >= this.bufCap) {
        let newCap = this.bufCap * 2;
        let newPtr = alloc(newCap as usize);
        let avail = this.bufEnd - this.bufStart;
        if (avail > 0) {
          copyBytes(newPtr, this.bufPtr + (this.bufStart as usize), avail as isize);
        }
        this.bufPtr = newPtr;
        this.bufCap = newCap;
        this.bufStart = 0;
        this.bufEnd = avail;
      }
    }
    let space = this.bufCap - this.bufEnd;
    if (space > 4096) space = 4096;
    while (true) {
      let n = readDescriptor(STDIN_DESCRIPTOR, this.bufPtr + (this.bufEnd as usize), space as usize);
      if (n == DAP_NEG_EINTR) continue;
      if (n <= 0) {
        this.eof = true;
        return 0;
      }
      this.bufEnd += n;
      return n;
    }
    return 0;
  }

  private findHeaderEnd(): i32 {
    unsafe { let b = this.bufPtr as u8*;
    let p = this.bufStart;
    while (p + 3 < this.bufEnd) {
      if (b[p] == 13u8 && b[p + 1] == 10u8 && b[p + 2] == 13u8 && b[p + 3] == 10u8) {
        return p;
      }
      p += 1;
    } }
    return -1;
  }

  private parseContentLength(hdrStart: i32, hdrEnd: i32): i32 {
    unsafe { let b = this.bufPtr as u8*;
    let prefix: String = "content-length:";
    let p = hdrStart;
    while (p < hdrEnd) {
      let lineEnd = p;
      while (lineEnd < hdrEnd && b[lineEnd] != 10u8) lineEnd += 1;
      let trimEnd = lineEnd;
      if (trimEnd > p && b[trimEnd - 1] == 13u8) trimEnd -= 1;
      if (trimEnd - p >= prefix.len as i32) {
        let matched = true;
        for (let k: isize = 0; k < prefix.len; k += 1) {
          let ch = b[p + (k as i32)] as i32;
          if (ch >= 65 && ch <= 90) ch += 32;
          if (ch != (prefix.data[k] as i32)) {
            matched = false;
            break;
          }
        }
        if (matched) {
          let vp = p + (prefix.len as i32);
          while (vp < trimEnd && (b[vp] == 32u8 || b[vp] == 9u8)) vp += 1;
          let acc: i32 = 0;
          let sawDigit = false;
          while (vp < trimEnd) {
            let d = b[vp] as i32;
            if (d < 48 || d > 57) break;
            sawDigit = true;
            acc = acc * 10 + (d - 48);
            vp += 1;
          }
          return acc if sawDigit else -1;
        }
      }
      p = lineEnd + 1;
    } }
    return -1;
  }

  readMessage(): String {
    while (true) {
      let hdrEnd = this.findHeaderEnd();
      if (hdrEnd >= 0) {
        let contentLen = this.parseContentLength(this.bufStart, hdrEnd);
        this.bufStart = hdrEnd + 4;
        if (contentLen < 0) return String.new(0, 0);
        unsafe { let bodyPtr = alloc((contentLen + 1) as usize) as u8*;
        let got: i32 = 0;
        let avail = this.bufEnd - this.bufStart;
        if (avail > 0) {
          let take = avail if avail < contentLen else contentLen;
          copyBytes(bodyPtr as usize, this.bufPtr + (this.bufStart as usize), take as isize);
          this.bufStart += take;
          got += take;
        }
        while (got < contentLen) {
          let want = contentLen - got;
          let n = readDescriptor(STDIN_DESCRIPTOR, (bodyPtr as usize) + (got as usize), want as usize);
          if (n == DAP_NEG_EINTR) continue;
          if (n <= 0) {
            this.eof = true;
            return String.new(0, 0);
          }
          got += n;
        }
        bodyPtr[contentLen] = 0u8;
        return String.fromBytes(bodyPtr, contentLen as isize); }
      }
      if (this.fillMore() <= 0) return String.new(0, 0);
    }
    return String.new(0, 0);
  }
}

let gDapSeq: i32 = 1;

function nextDapSeq(): i32 {
  let s = gDapSeq;
  gDapSeq = s + 1;
  return s;
}

function sendDapFrame(body: ByteBuffer): void {
  let hdr = new ByteBuffer(64);
  hdr.writeString("Content-Length: " as u8*);
  hdr.writeDecimalI32(body.len as i32);
  hdr.writeString("\r\n\r\n" as u8*);
  print(hdr.data as usize, hdr.len as usize);
  print(body.data as usize, body.len as usize);
}

function sendDapResponse(reqSeq: i32, command: String, bodyJson: String): void {
  let b = new ByteBuffer(bodyJson.len + command.len + 128);
  b.writeString("{\"seq\":" as u8*);
  b.writeDecimalI32(nextDapSeq());
  b.writeString(",\"type\":\"response\",\"request_seq\":" as u8*);
  b.writeDecimalI32(reqSeq);
  b.writeString(",\"success\":true,\"command\":" as u8*);
  lspWriteJsonString(b, command);
  b.writeString(",\"body\":" as u8*);
  b.writeView(bodyJson);
  b.writeByte(125);
  sendDapFrame(b);
}

function sendDapError(reqSeq: i32, command: String, msg: String): void {
  let b = new ByteBuffer(msg.len + command.len + 128);
  b.writeString("{\"seq\":" as u8*);
  b.writeDecimalI32(nextDapSeq());
  b.writeString(",\"type\":\"response\",\"request_seq\":" as u8*);
  b.writeDecimalI32(reqSeq);
  b.writeString(",\"success\":false,\"command\":" as u8*);
  lspWriteJsonString(b, command);
  b.writeString(",\"message\":" as u8*);
  lspWriteJsonString(b, msg);
  b.writeByte(125);
  sendDapFrame(b);
}

function sendDapEvent(eventName: String, bodyJson: String): void {
  let b = new ByteBuffer(bodyJson.len + eventName.len + 96);
  b.writeString("{\"seq\":" as u8*);
  b.writeDecimalI32(nextDapSeq());
  b.writeString(",\"type\":\"event\",\"event\":" as u8*);
  lspWriteJsonString(b, eventName);
  if (bodyJson.len > 0) {
    b.writeString(",\"body\":" as u8*);
    b.writeView(bodyJson);
  }
  b.writeByte(125);
  sendDapFrame(b);
}

function sendDapOutput(text: String): void {
  let b = new ByteBuffer(text.len + 64);
  b.writeString("{\"category\":\"stdout\",\"output\":" as u8*);
  lspWriteJsonString(b, text);
  b.writeByte(125);
  sendDapEvent("output", b.toView());
}

function sendDapStopped(reason: String): void {
  let b = new ByteBuffer(96);
  b.writeString("{\"reason\":" as u8*);
  lspWriteJsonString(b, reason);
  b.writeString(",\"threadId\":1,\"allThreadsStopped\":true}" as u8*);
  sendDapEvent("stopped", b.toView());
}

function sendDapExitedAndTerminated(exitCode: i32): void {
  let eb = new ByteBuffer(48);
  eb.writeString("{\"exitCode\":" as u8*);
  eb.writeDecimalI32(exitCode);
  eb.writeByte(125);
  sendDapEvent("exited", eb.toView());
  sendDapEvent("terminated", "{}");
}

// ---------------------------------------------------------------------------
// Runtime value, environment, breakpoint & frame structures
// ---------------------------------------------------------------------------

class DapVar {
  name: String;
  typeName: String;
  val: DapVal;
  next: DapVar?;

  constructor(name: String, typeName: String, val: DapVal, next: DapVar?) {
    this.name = name;
    this.typeName = typeName;
    this.val = val;
    this.next = next;
  }
}

class DapArrElem {
  val: DapVal;
  next: DapArrElem?;

  constructor(val: DapVal, next: DapArrElem?) {
    this.val = val;
    this.next = next;
  }
}

class DapVal {
  kind: i32;
  intVal: i64;
  floatVal: f64;
  strVal: String;
  typeName: String;
  fields: DapVar?;
  elems: DapArrElem?;

  constructor(kind: i32) {
    this.kind = kind;
    this.intVal = 0;
    this.floatVal = 0.0;
    this.strVal = String.new(0, 0);
    this.typeName = String.new(0, 0);
    this.fields = null;
    this.elems = null;
  }
}

function dapVoid(): DapVal {
  return new DapVal(VAL_VOID);
}

function dapInt(v: i64): DapVal {
  let r = new DapVal(VAL_INT);
  r.intVal = v;
  return r;
}

function dapFloat(v: f64): DapVal {
  let r = new DapVal(VAL_FLOAT);
  r.floatVal = v;
  return r;
}

function dapBool(v: bool): DapVal {
  let r = new DapVal(VAL_BOOL);
  r.intVal = 1 if v else 0;
  return r;
}

function dapStr(s: String): DapVal {
  let r = new DapVal(VAL_STR);
  r.strVal = s;
  return r;
}

function dapValTypeName(v: DapVal): String {
  if (v.kind == VAL_INT) return "i32";
  if (v.kind == VAL_FLOAT) return "f64";
  if (v.kind == VAL_BOOL) return "bool";
  if (v.kind == VAL_STR) return "str";
  if (v.kind == VAL_STRUCT && v.typeName.len > 0) return v.typeName;
  if (v.kind == VAL_ARRAY) return "array";
  return "void";
}

function dapValIsTruthy(v: DapVal): bool {
  if (v.kind == VAL_BOOL) return v.intVal != 0;
  if (v.kind == VAL_INT) return v.intVal != 0;
  if (v.kind == VAL_FLOAT) return v.floatVal != 0.0;
  if (v.kind == VAL_STR) return v.strVal.len > 0;
  if (v.kind == VAL_STRUCT || v.kind == VAL_ARRAY) return true;
  return false;
}

function dapWriteI64(b: ByteBuffer, v: i64): void {
  if (v == 0) {
    b.writeByte(48);
    return;
  }
  let x = v;
  if (x < 0) {
    b.writeByte(45);
    x = -x;
  }
  unsafe { let tmp = alloc(32) as u8*;
  let n = 0;
  while (x > 0) {
    tmp[n] = (48 + ((x % 10) as i32)) as u8;
    x = x / 10;
    n += 1;
  }
  while (n > 0) {
    n -= 1;
    b.writeByte(tmp[n] as i32);
  } }
}

function dapFormatVal(v: DapVal): String {
  let b = new ByteBuffer(64);
  if (v.kind == VAL_INT) {
    dapWriteI64(b, v.intVal);
    return b.toView();
  }
  if (v.kind == VAL_FLOAT) {
    let whole = v.floatVal as i64;
    dapWriteI64(b, whole);
    let frac = v.floatVal - (whole as f64);
    if (frac < 0.0) frac = -frac;
    b.writeByte(46);
    let scaled = (frac * 1000.0) as i64;
    if (scaled < 100) b.writeByte(48);
    if (scaled < 10) b.writeByte(48);
    dapWriteI64(b, scaled);
    return b.toView();
  }
  if (v.kind == VAL_BOOL) {
    if (v.intVal != 0) return "true";
    return "false";
  }
  if (v.kind == VAL_STR) {
    b.writeByte(34);
    b.writeView(v.strVal);
    b.writeByte(34);
    return b.toView();
  }
  if (v.kind == VAL_STRUCT) {
    if (v.typeName.len > 0) b.writeView(v.typeName);
    b.writeString(" { " as u8*);
    let f = v.fields;
    let first = true;
    while (f != null) {
      if (!first) b.writeString(", " as u8*);
      first = false;
      b.writeView(f.name);
      b.writeString(": " as u8*);
      b.writeView(dapFormatVal(f.val));
      f = f.next;
    }
    b.writeString(" }" as u8*);
    return b.toView();
  }
  if (v.kind == VAL_ARRAY) {
    b.writeByte(91);
    let e = v.elems;
    let first = true;
    while (e != null) {
      if (!first) b.writeString(", " as u8*);
      first = false;
      b.writeView(dapFormatVal(e.val));
      e = e.next;
    }
    b.writeByte(93);
    return b.toView();
  }
  return "null";
}

class DapBreakpoint {
  line: i32;
  next: DapBreakpoint?;

  constructor(line: i32, next: DapBreakpoint?) {
    this.line = line;
    this.next = next;
  }
}

class DapStmtCursor {
  kind: i32;
  nextStmt: AstNode?;
  condNode: AstNode?;
  bodyNode: AstNode?;
  stepNode: AstNode?;
  loopPhase: i32;
  parent: DapStmtCursor?;

  constructor(kind: i32, nextStmt: AstNode?, parent: DapStmtCursor?) {
    this.kind = kind;
    this.nextStmt = nextStmt;
    this.condNode = null;
    this.bodyNode = null;
    this.stepNode = null;
    this.loopPhase = 0;
    this.parent = parent;
  }
}

class DapFrame {
  id: i32;
  fnName: String;
  fnNode: AstNode;
  locals: DapVar?;
  filePath: String;
  curLine: i32;
  cursor: DapStmtCursor?;
  pendingKind: i32;
  pendingName: String;
  caller: DapFrame?;

  constructor(id: i32, fnName: String, fnNode: AstNode, filePath: String, caller: DapFrame?) {
    this.id = id;
    this.fnName = fnName;
    this.fnNode = fnNode;
    this.locals = null;
    this.filePath = filePath;
    this.curLine = fnNode.line if fnNode.line > 0 else 1;
    this.cursor = null;
    this.pendingKind = PEND_NONE;
    this.pendingName = String.new(0, 0);
    this.caller = caller;
  }
}

class DapSession {
  programPath: String;
  sourceName: String;
  prog: AstNode?;
  globals: DapVar?;
  breakpoints: DapBreakpoint?;
  topFrame: DapFrame?;
  nextFrameId: i32;
  stopOnEntry: bool;
  launched: bool;
  started: bool;
  terminated: bool;
  exitCode: i32;
  lastStoppedLine: i32;
  lastStoppedDepth: i32;

  constructor() {
    this.programPath = String.new(0, 0);
    this.sourceName = String.new(0, 0);
    this.prog = null;
    this.globals = null;
    this.breakpoints = null;
    this.topFrame = null;
    this.nextFrameId = 1;
    this.stopOnEntry = false;
    this.launched = false;
    this.started = false;
    this.terminated = false;
    this.exitCode = 0;
    this.lastStoppedLine = -1;
    this.lastStoppedDepth = -1;
  }
}

let gDapSession: DapSession? = null;

function dapSession(): DapSession {
  let s = gDapSession;
  if (s != null) return s;
  let created = new DapSession();
  gDapSession = created;
  return created;
}

function dapBasename(filePath: String): String {
  let lastSlash: isize = -1;
  for (let i: isize = 0; i < filePath.len; i += 1) {
    unsafe { let c = filePath.data[i] as i32;
    if (c == 47 || c == 92) lastSlash = i; }
  }
  if (lastSlash < 0) return filePath;
  return filePath.slice(lastSlash + 1, filePath.len);
}

function dapFrameDepth(f: DapFrame?): i32 {
  let d = 0;
  let cur = f;
  while (cur != null) {
    d += 1;
    cur = cur.caller;
  }
  return d;
}

function dapFindFrameById(s: DapSession, frameId: i32): DapFrame? {
  let cur = s.topFrame;
  while (cur != null) {
    if (cur.id == frameId) return cur;
    cur = cur.caller;
  }
  return s.topFrame;
}

function dapHasBreakpoint(s: DapSession, line: i32): bool {
  let bp = s.breakpoints;
  while (bp != null) {
    if (bp.line == line) return true;
    bp = bp.next;
  }
  return false;
}

function dapGetVar(frame: DapFrame?, s: DapSession, name: String): DapVal {
  if (frame != null) {
    let v = frame.locals;
    while (v != null) {
      if (v.name.equals(name)) return v.val;
      v = v.next;
    }
  }
  let g = s.globals;
  while (g != null) {
    if (g.name.equals(name)) return g.val;
    g = g.next;
  }
  return dapVoid();
}

function dapSetLocal(frame: DapFrame, name: String, typeName: String, val: DapVal): void {
  let v = frame.locals;
  while (v != null) {
    if (v.name.equals(name)) {
      v.val = val;
      if (typeName.len > 0) v.typeName = typeName;
      return;
    }
    v = v.next;
  }
  let copyPtr = lspCopyTextToArena(name);
  let nameCopy = String.new(copyPtr, name.len);
  let resolvedTy = typeName if typeName.len > 0 else dapValTypeName(val);
  frame.locals = new DapVar(nameCopy, resolvedTy, val, frame.locals);
}

function dapAssignVar(frame: DapFrame, s: DapSession, name: String, val: DapVal): void {
  let v = frame.locals;
  while (v != null) {
    if (v.name.equals(name)) {
      v.val = val;
      return;
    }
    v = v.next;
  }
  let g = s.globals;
  while (g != null) {
    if (g.name.equals(name)) {
      g.val = val;
      return;
    }
    g = g.next;
  }
  dapSetLocal(frame, name, dapValTypeName(val), val);
}

function dapFindFunction(s: DapSession, name: String): AstNode? {
  let prog = s.prog;
  if (prog == null) return null;
  let cur = prog.firstChild;
  while (cur != null) {
    if ((cur.kind == NodeKind.Fn || cur.kind == NodeKind.MacroFn) && cur.nameLen > 0 && cur.hasName(name)) {
      return cur;
    }
    cur = cur.next;
  }
  return null;
}

function dapFindEntryFn(s: DapSession): AstNode? {
  let mainFn = dapFindFunction(s, "main");
  if (mainFn != null) return mainFn;
  let prog = s.prog;
  if (prog == null) return null;
  let cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Fn || cur.kind == NodeKind.MacroFn) return cur;
    cur = cur.next;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Expression evaluator (supports locals, literals, ops, records, calls)
// ---------------------------------------------------------------------------

function dapEvalBinary(op: i32, l: DapVal, r: DapVal): DapVal {
  if (op == TK_ANDAND) return dapBool(dapValIsTruthy(l) && dapValIsTruthy(r));
  if (op == TK_OROR) return dapBool(dapValIsTruthy(l) || dapValIsTruthy(r));

  if (l.kind == VAL_STR || r.kind == VAL_STR) {
    if (op == TK_PLUS) {
      let lb = new ByteBuffer(64);
      if (l.kind == VAL_STR) lb.writeView(l.strVal);
      else lb.writeView(dapFormatVal(l));
      if (r.kind == VAL_STR) lb.writeView(r.strVal);
      else lb.writeView(dapFormatVal(r));
      let ptr = lspCopyTextToArena(lb.toView());
      return dapStr(String.new(ptr, lb.len));
    }
    if (op == TK_EQEQ) return dapBool(l.kind == r.kind && l.strVal.equals(r.strVal));
    if (op == TK_NEQ) return dapBool(!(l.kind == r.kind && l.strVal.equals(r.strVal)));
  }

  if (l.kind == VAL_FLOAT || r.kind == VAL_FLOAT) {
    let lf = l.floatVal if l.kind == VAL_FLOAT else (l.intVal as f64);
    let rf = r.floatVal if r.kind == VAL_FLOAT else (r.intVal as f64);
    if (op == TK_PLUS) return dapFloat(lf + rf);
    if (op == TK_MINUS) return dapFloat(lf - rf);
    if (op == TK_STAR) return dapFloat(lf * rf);
    if (op == TK_SLASH) return dapFloat(lf / rf if rf != 0.0 else 0.0);
    if (op == TK_EQEQ) return dapBool(lf == rf);
    if (op == TK_NEQ) return dapBool(lf != rf);
    if (op == TK_LT) return dapBool(lf < rf);
    if (op == TK_LTE) return dapBool(lf <= rf);
    if (op == TK_GT) return dapBool(lf > rf);
    if (op == TK_GTE) return dapBool(lf >= rf);
  }

  let li = l.intVal;
  let ri = r.intVal;
  if (op == TK_PLUS) return dapInt(li + ri);
  if (op == TK_MINUS) return dapInt(li - ri);
  if (op == TK_STAR) return dapInt(li * ri);
  if (op == TK_SLASH) return dapInt(li / ri if ri != 0 else 0);
  if (op == TK_PERCENT) return dapInt(li % ri if ri != 0 else 0);
  if (op == TK_AMP) return dapInt(li & ri);
  if (op == TK_PIPE) return dapInt(li | ri);
  if (op == TK_CARET) return dapInt(li ^ ri);
  if (op == TK_SHL) return dapInt(li << (ri as i32));
  if (op == TK_SHR) return dapInt(li >> (ri as i32));
  if (op == TK_EQEQ) return dapBool(li == ri);
  if (op == TK_NEQ) return dapBool(li != ri);
  if (op == TK_LT) return dapBool(li < ri);
  if (op == TK_LTE) return dapBool(li <= ri);
  if (op == TK_GT) return dapBool(li > ri);
  if (op == TK_GTE) return dapBool(li >= ri);
  return dapVoid();
}

function dapEvalExecStmtSync(s: DapSession, frame: DapFrame, stmt: AstNode?, depth: i32, outRet: usize*, hasRetPtr: i32*): void {
  if (stmt == null || depth > MAX_CALL_DEPTH) return;
  unsafe { if (hasRetPtr[0] != 0) return; }
  let k = stmt.kind;
  if (k == NodeKind.Block) {
    let ch = stmt.firstChild;
    while (ch != null) {
      dapEvalExecStmtSync(s, frame, ch, depth, outRet, hasRetPtr);
      unsafe { if (hasRetPtr[0] != 0) return; }
      ch = ch.next;
    }
    return;
  }
  if (k == NodeKind.Let) {
    let val = dapEvalExpr(s, frame, stmt.right, depth);
    if (stmt.nameLen > 0) {
      let tyName = String.new(0, 0);
      if (stmt.typeNode != null && stmt.typeNode.nameLen > 0) tyName = stmt.typeNode.nameView();
      dapSetLocal(frame, stmt.nameView(), tyName, val);
    }
    return;
  }
  if (k == NodeKind.Return) {
    let rv = dapEvalExpr(s, frame, stmt.left, depth) if stmt.left != null else dapVoid();
    unsafe { outRet[0] = rv as usize;
    hasRetPtr[0] = 1; }
    return;
  }
  if (k == NodeKind.ExprStmt) {
    dapEvalExpr(s, frame, stmt.left, depth);
    return;
  }
  if (k == NodeKind.If) {
    let cond = dapEvalExpr(s, frame, stmt.left, depth);
    if (dapValIsTruthy(cond)) {
      dapEvalExecStmtSync(s, frame, stmt.right, depth, outRet, hasRetPtr);
    } else if (stmt.extra != null) {
      dapEvalExecStmtSync(s, frame, stmt.extra, depth, outRet, hasRetPtr);
    }
    return;
  }
  if (k == NodeKind.While) {
    let guard = 0;
    while (guard < 10000) {
      guard += 1;
      let cond = dapEvalExpr(s, frame, stmt.left, depth);
      if (!dapValIsTruthy(cond)) break;
      dapEvalExecStmtSync(s, frame, stmt.right, depth, outRet, hasRetPtr);
      unsafe { if (hasRetPtr[0] != 0) return; }
    }
    return;
  }
  if (k == NodeKind.For) {
    if (stmt.extra != null) dapEvalExecStmtSync(s, frame, stmt.extra, depth, outRet, hasRetPtr);
    let guard = 0;
    while (guard < 10000) {
      guard += 1;
      if (stmt.left != null) {
        let cond = dapEvalExpr(s, frame, stmt.left, depth);
        if (!dapValIsTruthy(cond)) break;
      }
      dapEvalExecStmtSync(s, frame, stmt.firstChild, depth, outRet, hasRetPtr);
      unsafe { if (hasRetPtr[0] != 0) return; }
      if (stmt.right != null) dapEvalExpr(s, frame, stmt.right, depth);
    }
  }
}

function dapCallFnSync(s: DapSession, fnNode: AstNode, argsHead: DapArrElem?, depth: i32): DapVal {
  if (depth >= MAX_CALL_DEPTH) return dapVoid();
  let tmp = new DapFrame(0, fnNode.nameView(), fnNode, s.programPath, null);
  let p = fnNode.firstChild;
  let a = argsHead;
  while (p != null) {
    if (p.kind == NodeKind.Param && p.nameLen > 0) {
      let argVal = dapVoid();
      if (a != null) {
        argVal = a.val;
        a = a.next;
      }
      let tyName = dapValTypeName(argVal);
      if (p.typeNode != null && p.typeNode.nameLen > 0) {
        tyName = p.typeNode.nameView();
      }
      dapSetLocal(tmp, p.nameView(), tyName, argVal);
    }
    p = p.next;
  }
  unsafe { let retBuf = alloc(sizeof(usize) as usize) as usize*;
  retBuf[0] = 0;
  let hasRetBuf = alloc(4) as i32*;
  hasRetBuf[0] = 0;
  dapEvalExecStmtSync(s, tmp, fnNode.right, depth + 1, retBuf, hasRetBuf);
  if (hasRetBuf[0] != 0 && retBuf[0] != 0) return retBuf[0] as DapVal; }
  return dapVoid();
}

function dapEvalArgs(s: DapSession, frame: DapFrame?, callNode: AstNode, depth: i32): DapArrElem? {
  let head: DapArrElem? = null;
  let tail: DapArrElem? = null;
  let a = callNode.firstChild;
  while (a != null) {
    let v = dapEvalExpr(s, frame, a, depth);
    let el = new DapArrElem(v, null);
    if (tail == null) {
      head = el;
      tail = el;
    } else {
      tail.next = el;
      tail = el;
    }
    a = a.next;
  }
  return head;
}

function dapEvalBuiltin(callee: String, argsHead: DapArrElem?): i32 {
  if (callee.equals("print") || callee.equals("println") || callee.equals("console_log")) {
    let ob = new ByteBuffer(64);
    let a = argsHead;
    let first = true;
    while (a != null) {
      if (!first) ob.writeByte(32);
      first = false;
      if (a.val.kind == VAL_STR) ob.writeView(a.val.strVal);
      else ob.writeView(dapFormatVal(a.val));
      a = a.next;
    }
    if (callee.equals("println")) ob.writeByte(10);
    sendDapOutput(ob.toView());
    return 1;
  }
  return 0;
}

function dapEvalExpr(s: DapSession, frame: DapFrame?, expr: AstNode?, depth: i32): DapVal {
  if (expr == null) return dapVoid();
  let k = expr.kind;
  if (k == NodeKind.Int) {
    return dapInt(expr.intVal64 if expr.intVal64 != 0 else (expr.intVal as i64));
  }
  if (k == NodeKind.Float) {
    return dapFloat(expr.getFloatVal());
  }
  if (k == NodeKind.Bool) {
    return dapBool(expr.intVal != 0);
  }
  if (k == NodeKind.Str) {
    if (expr.namePtr != 0 && expr.nameLen > 0) return dapStr(expr.nameView());
    return dapStr("");
  }
  if (k == NodeKind.Null) {
    return dapVoid();
  }
  if (k == NodeKind.Ident) {
    if (expr.nameLen > 0) return dapGetVar(frame, s, expr.nameView());
    return dapVoid();
  }
  if (k == NodeKind.Cast) {
    return dapEvalExpr(s, frame, expr.left, depth);
  }
  if (k == NodeKind.Unary) {
    let inner = dapEvalExpr(s, frame, expr.left, depth);
    if (expr.op == TK_MINUS) {
      if (inner.kind == VAL_FLOAT) return dapFloat(-inner.floatVal);
      return dapInt(-inner.intVal);
    }
    if (expr.op == TK_BANG) return dapBool(!dapValIsTruthy(inner));
    if (expr.op == TK_TILDE) return dapInt(~inner.intVal);
    return inner;
  }
  if (k == NodeKind.Binary) {
    let l = dapEvalExpr(s, frame, expr.left, depth);
    let r = dapEvalExpr(s, frame, expr.right, depth);
    return dapEvalBinary(expr.op, l, r);
  }
  if (k == NodeKind.Ternary) {
    let cond = dapEvalExpr(s, frame, expr.left, depth);
    if (dapValIsTruthy(cond)) return dapEvalExpr(s, frame, expr.right, depth);
    return dapEvalExpr(s, frame, expr.extra, depth);
  }
  if (k == NodeKind.Assign) {
    let rhs = dapEvalExpr(s, frame, expr.right, depth);
    if (expr.left != null && expr.left.kind == NodeKind.Ident && expr.left.nameLen > 0 && frame != null) {
      let name = expr.left.nameView();
      let finalVal = rhs;
      if (expr.op == TK_PLUSEQ) finalVal = dapEvalBinary(TK_PLUS, dapGetVar(frame, s, name), rhs);
      else if (expr.op == TK_MINUSEQ) finalVal = dapEvalBinary(TK_MINUS, dapGetVar(frame, s, name), rhs);
      else if (expr.op == TK_STAREQ) finalVal = dapEvalBinary(TK_STAR, dapGetVar(frame, s, name), rhs);
      else if (expr.op == TK_SLASHEQ) finalVal = dapEvalBinary(TK_SLASH, dapGetVar(frame, s, name), rhs);
      else if (expr.op == TK_PERCENTEQ) finalVal = dapEvalBinary(TK_PERCENT, dapGetVar(frame, s, name), rhs);
      dapAssignVar(frame, s, name, finalVal);
      return finalVal;
    }
    let assignLhs = expr.left;
    if (assignLhs != null && assignLhs.kind == NodeKind.Member && assignLhs.nameLen > 0) {
      let obj = dapEvalExpr(s, frame, assignLhs.left, depth);
      if (obj.kind == VAL_STRUCT) {
        let fname = assignLhs.nameView();
        let fv = obj.fields;
        while (fv != null) {
          if (fv.name.equals(fname)) {
            fv.val = rhs;
            return rhs;
          }
          fv = fv.next;
        }
        obj.fields = new DapVar(fname, dapValTypeName(rhs), rhs, obj.fields);
      }
      return rhs;
    }
    return rhs;
  }
  if (k == NodeKind.RecordLit || k == NodeKind.NewExpr) {
    let rec = new DapVal(VAL_STRUCT);
    if (expr.left != null && expr.left.nameLen > 0) rec.typeName = expr.left.nameView();
    let prop = expr.firstChild;
    while (prop != null) {
      if (prop.nameLen > 0) {
        let pv = dapEvalExpr(s, frame, prop.right, depth);
        rec.fields = new DapVar(prop.nameView(), dapValTypeName(pv), pv, rec.fields);
      }
      prop = prop.next;
    }
    return rec;
  }
  if (k == NodeKind.Member) {
    let obj = dapEvalExpr(s, frame, expr.left, depth);
    if (obj.kind == VAL_STRUCT && expr.nameLen > 0) {
      let fname = expr.nameView();
      let fv = obj.fields;
      while (fv != null) {
        if (fv.name.equals(fname)) return fv.val;
        fv = fv.next;
      }
    }
    return dapVoid();
  }
  if (k == NodeKind.ArrayLit) {
    let arr = new DapVal(VAL_ARRAY);
    let tail: DapArrElem? = null;
    let ch = expr.firstChild;
    while (ch != null) {
      let el = new DapArrElem(dapEvalExpr(s, frame, ch, depth), null);
      if (tail == null) {
        arr.elems = el;
        tail = el;
      } else {
        tail.next = el;
        tail = el;
      }
      ch = ch.next;
    }
    return arr;
  }
  if (k == NodeKind.Index) {
    let arr = dapEvalExpr(s, frame, expr.left, depth);
    let idxVal = dapEvalExpr(s, frame, expr.right, depth);
    if (arr.kind == VAL_ARRAY && idxVal.kind == VAL_INT && idxVal.intVal >= 0) {
      let target = idxVal.intVal;
      let cur = arr.elems;
      let i: i64 = 0;
      while (cur != null) {
        if (i == target) return cur.val;
        i += 1;
        cur = cur.next;
      }
    }
    return dapVoid();
  }
  if (k == NodeKind.Call && expr.left != null && expr.left.kind == NodeKind.Ident && expr.left.nameLen > 0) {
    let cname = expr.left.nameView();
    let argsHead = dapEvalArgs(s, frame, expr, depth);
    if (dapEvalBuiltin(cname, argsHead) != 0) return dapVoid();
    let fnNode = dapFindFunction(s, cname);
    if (fnNode != null) return dapCallFnSync(s, fnNode, argsHead, depth);
    return dapVoid();
  }
  return dapVoid();
}

// ---------------------------------------------------------------------------
// Explicit-frame step engine (supports breakpoint, next, stepIn, stepOut)
// ---------------------------------------------------------------------------

function dapPushCallFrame(s: DapSession, fnNode: AstNode, argsHead: DapArrElem?, caller: DapFrame?): DapFrame {
  let fid = s.nextFrameId;
  s.nextFrameId = fid + 1;
  let fname: String = "<anon>";
  if (fnNode.nameLen > 0) fname = fnNode.nameView();
  let frame = new DapFrame(fid, fname, fnNode, s.programPath, caller);
  let p = fnNode.firstChild;
  let a = argsHead;
  while (p != null) {
    if (p.kind == NodeKind.Param && p.nameLen > 0) {
      let argVal = dapVoid();
      if (a != null) {
        argVal = a.val;
        a = a.next;
      }
      let tyName = dapValTypeName(argVal);
      if (p.typeNode != null && p.typeNode.nameLen > 0) {
        tyName = p.typeNode.nameView();
      }
      dapSetLocal(frame, p.nameView(), tyName, argVal);
    }
    p = p.next;
  }
  let body = fnNode.right;
  if (body != null && body.kind == NodeKind.Block) {
    let fc = body.firstChild;
    if (fc != null) {
      frame.cursor = new DapStmtCursor(CUR_SEQ, fc, null);
      if (fc.line > 0) frame.curLine = fc.line;
    } else {
      frame.cursor = null;
    }
  } else {
    frame.cursor = null;
  }
  s.topFrame = frame;
  return frame;
}

function dapPopAndDeliverReturn(s: DapSession, retVal: DapVal): void {
  let finished = s.topFrame;
  if (finished == null) return;
  let caller = finished.caller;
  s.topFrame = caller;
  if (caller == null) {
    s.terminated = true;
    s.exitCode = retVal.intVal as i32 if retVal.kind == VAL_INT else 0;
    return;
  }
  let pk = caller.pendingKind;
  let pname = caller.pendingName;
  caller.pendingKind = PEND_NONE;
  caller.pendingName = String.new(0, 0);
  if (pk == PEND_ASSIGN_LOCAL && pname.len > 0) {
    dapAssignVar(caller, s, pname, retVal);
  } else if (pk == PEND_RETURN) {
    dapPopAndDeliverReturn(s, retVal);
  }
}

function dapPeekNextStmtLine(frame: DapFrame): i32 {
  let cur = frame.cursor;
  while (cur != null) {
    if (cur.kind == CUR_SEQ) {
      if (cur.nextStmt != null) {
        if (cur.nextStmt.kind == NodeKind.Block) {
          let inner = cur.nextStmt.firstChild;
          if (inner != null && inner.line > 0) return inner.line;
        }
        return cur.nextStmt.line if cur.nextStmt.line > 0 else frame.curLine;
      }
      cur = cur.parent;
    } else if (cur.kind == CUR_LOOP) {
      if (cur.loopPhase == 0 && cur.condNode != null && cur.condNode.line > 0) return cur.condNode.line;
      if (cur.bodyNode != null && cur.bodyNode.line > 0) return cur.bodyNode.line;
      return frame.curLine;
    } else {
      cur = cur.parent;
    }
  }
  return -1;
}

function dapExecuteSingleStep(s: DapSession): bool {
  let frame = s.topFrame;
  if (frame == null) {
    s.terminated = true;
    return false;
  }
  let cur = frame.cursor;
  if (cur == null) {
    dapPopAndDeliverReturn(s, dapVoid());
    return s.topFrame != null;
  }
  if (cur.kind == CUR_LOOP) {
    if (cur.loopPhase == 1) {
      if (cur.stepNode != null) dapEvalExpr(s, frame, cur.stepNode, 0);
      cur.loopPhase = 0;
    }
    let keepGoing = true;
    if (cur.condNode != null) {
      let cv = dapEvalExpr(s, frame, cur.condNode, 0);
      keepGoing = dapValIsTruthy(cv);
    }
    if (!keepGoing) {
      frame.cursor = cur.parent;
      return true;
    }
    cur.loopPhase = 1;
    let body = cur.bodyNode;
    if (body != null && body.kind == NodeKind.Block) {
      frame.cursor = new DapStmtCursor(CUR_SEQ, body.firstChild, cur);
    } else if (body != null) {
      frame.cursor = new DapStmtCursor(CUR_SEQ, body, cur);
    }
    return true;
  }

  let stmt = cur.nextStmt;
  if (stmt == null) {
    frame.cursor = cur.parent;
    return true;
  }
  // Advance cursor past `stmt` first so pushing child scopes/calls returns cleanly.
  cur.nextStmt = stmt.next;
  if (stmt.line > 0) frame.curLine = stmt.line;

  let k = stmt.kind;
  if (k == NodeKind.Block) {
    if (stmt.firstChild != null) {
      frame.cursor = new DapStmtCursor(CUR_SEQ, stmt.firstChild, cur);
    }
    return true;
  }

  if (k == NodeKind.Let) {
    let rhs = stmt.right;
    if (
      rhs != null &&
      rhs.kind == NodeKind.Call &&
      rhs.left != null &&
      rhs.left.kind == NodeKind.Ident &&
      rhs.left.nameLen > 0 &&
      stmt.nameLen > 0
    ) {
      let cname = rhs.left.nameView();
      let fnNode = dapFindFunction(s, cname);
      if (fnNode != null) {
        let argsHead = dapEvalArgs(s, frame, rhs, 0);
        frame.pendingKind = PEND_ASSIGN_LOCAL;
        frame.pendingName = stmt.nameView();
        // Initialize slot so `variables` sees it immediately on return.
        let tyName: String = "";
        if (stmt.typeNode != null && stmt.typeNode.nameLen > 0) {
          tyName = stmt.typeNode.nameView();
        }
        dapSetLocal(frame, stmt.nameView(), tyName, dapVoid());
        dapPushCallFrame(s, fnNode, argsHead, frame);
        return true;
      }
    }
    let val = dapEvalExpr(s, frame, rhs, 0);
    if (stmt.nameLen > 0) {
      let tyName = dapValTypeName(val);
      if (stmt.typeNode != null && stmt.typeNode.nameLen > 0) {
        tyName = stmt.typeNode.nameView();
      }
      dapSetLocal(frame, stmt.nameView(), tyName, val);
    }
    return true;
  }

  if (k == NodeKind.ExprStmt) {
    let inner = stmt.left;
    if (
      inner != null &&
      inner.kind == NodeKind.Assign &&
      inner.op == TK_EQ &&
      inner.left != null &&
      inner.left.kind == NodeKind.Ident &&
      inner.left.nameLen > 0 &&
      inner.right != null &&
      inner.right.kind == NodeKind.Call &&
      inner.right.left != null &&
      inner.right.left.kind == NodeKind.Ident &&
      inner.right.left.nameLen > 0
    ) {
      let lhsIdent = inner.left;
      let rhsCall = inner.right;
      let rhsCallee = rhsCall.left;
      if (rhsCallee == null) return false;
      let cname = rhsCallee.nameView();
      let fnNode = dapFindFunction(s, cname);
      if (fnNode != null) {
        let argsHead = dapEvalArgs(s, frame, rhsCall, 0);
        frame.pendingKind = PEND_ASSIGN_LOCAL;
        frame.pendingName = lhsIdent.nameView();
        dapPushCallFrame(s, fnNode, argsHead, frame);
        return true;
      }
    }
    if (
      inner != null &&
      inner.kind == NodeKind.Call &&
      inner.left != null &&
      inner.left.kind == NodeKind.Ident &&
      inner.left.nameLen > 0
    ) {
      let cname = inner.left.nameView();
      let fnNode = dapFindFunction(s, cname);
      if (fnNode != null) {
        let argsHead = dapEvalArgs(s, frame, inner, 0);
        frame.pendingKind = PEND_DISCARD;
        dapPushCallFrame(s, fnNode, argsHead, frame);
        return true;
      }
    }
    dapEvalExpr(s, frame, inner, 0);
    return true;
  }

  if (k == NodeKind.Return) {
    let expr = stmt.left;
    if (
      expr != null &&
      expr.kind == NodeKind.Call &&
      expr.left != null &&
      expr.left.kind == NodeKind.Ident &&
      expr.left.nameLen > 0
    ) {
      let cname = expr.left.nameView();
      let fnNode = dapFindFunction(s, cname);
      if (fnNode != null) {
        let argsHead = dapEvalArgs(s, frame, expr, 0);
        frame.pendingKind = PEND_RETURN;
        dapPushCallFrame(s, fnNode, argsHead, frame);
        return true;
      }
    }
    let rv = dapEvalExpr(s, frame, expr, 0) if expr != null else dapVoid();
    dapPopAndDeliverReturn(s, rv);
    return s.topFrame != null;
  }

  if (k == NodeKind.If) {
    let cond = dapEvalExpr(s, frame, stmt.left, 0);
    let branch = stmt.right if dapValIsTruthy(cond) else stmt.extra;
    if (branch != null) {
      if (branch.kind == NodeKind.Block && branch.firstChild != null) {
        frame.cursor = new DapStmtCursor(CUR_SEQ, branch.firstChild, cur);
      } else {
        frame.cursor = new DapStmtCursor(CUR_SEQ, branch, cur);
      }
    }
    return true;
  }

  if (k == NodeKind.While) {
    let lc = new DapStmtCursor(CUR_LOOP, null, cur);
    lc.condNode = stmt.left;
    lc.bodyNode = stmt.right;
    lc.loopPhase = 0;
    frame.cursor = lc;
    return true;
  }

  if (k == NodeKind.For) {
    if (stmt.extra != null) {
      let init = stmt.extra;
      if (init.kind == NodeKind.Let) {
        let v = dapEvalExpr(s, frame, init.right, 0);
        if (init.nameLen > 0) dapSetLocal(frame, init.nameView(), dapValTypeName(v), v);
      } else if (init.kind == NodeKind.ExprStmt) {
        dapEvalExpr(s, frame, init.left, 0);
      }
    }
    let lc = new DapStmtCursor(CUR_LOOP, null, cur);
    lc.condNode = stmt.left;
    lc.stepNode = stmt.right;
    lc.bodyNode = stmt.firstChild;
    lc.loopPhase = 0;
    frame.cursor = lc;
    return true;
  }

  return true;
}

// Run until next stop event (breakpoint / step / entry) or termination.
function dapRunLoop(s: DapSession, mode: i32): void {
  let initialTop = s.topFrame;
  if (s.terminated || initialTop == null) {
    sendDapExitedAndTerminated(s.exitCode);
    return;
  }
  let startDepth = dapFrameDepth(initialTop);
  let startLine = initialTop.curLine;
  let steps = 0;
  while (steps < MAX_STEPS_PER_RESUME && !s.terminated && s.topFrame != null) {
    let frame = s.topFrame;
    let nextLine = dapPeekNextStmtLine(frame);
    if (nextLine > 0) frame.curLine = nextLine;
    let depth = dapFrameDepth(frame);

    // Check stop condition BEFORE executing the next statement so breakpoints
    // pause right before the target line executes (standard debugger semantics).
    if (steps > 0) {
      if (nextLine > 0 && dapHasBreakpoint(s, nextLine)) {
        s.lastStoppedLine = nextLine;
        s.lastStoppedDepth = depth;
        sendDapStopped("breakpoint");
        return;
      }
      if (mode == RUN_STEP_IN && nextLine > 0 && (nextLine != startLine || depth != startDepth)) {
        s.lastStoppedLine = nextLine;
        s.lastStoppedDepth = depth;
        sendDapStopped("step");
        return;
      }
      if (mode == RUN_NEXT && nextLine > 0 && depth <= startDepth && (nextLine != startLine || depth < startDepth)) {
        s.lastStoppedLine = nextLine;
        s.lastStoppedDepth = depth;
        sendDapStopped("step");
        return;
      }
      if (mode == RUN_STEP_OUT && nextLine > 0 && depth < startDepth) {
        s.lastStoppedLine = nextLine;
        s.lastStoppedDepth = depth;
        sendDapStopped("step");
        return;
      }
    } else if (mode == RUN_CONTINUE && nextLine > 0 && dapHasBreakpoint(s, nextLine) && s.lastStoppedLine != nextLine) {
      s.lastStoppedLine = nextLine;
      s.lastStoppedDepth = depth;
      sendDapStopped("breakpoint");
      return;
    }

    steps += 1;
    // Clear last-stopped marker after stepping off the paused line so loop breakpoints re-hit cleanly.
    if (steps == 1) {
      s.lastStoppedLine = -1;
      s.lastStoppedDepth = -1;
    }
    if (!dapExecuteSingleStep(s)) break;
  }
  sendDapExitedAndTerminated(s.exitCode);
}

// ---------------------------------------------------------------------------
// Minimal expression parser for DAP `evaluate` requests
// ---------------------------------------------------------------------------

function dapEvalExpressionText(s: DapSession, frame: DapFrame?, exprText: String): DapVal {
  if (exprText.len <= 0) return dapVoid();
  // Wrap expression inside `function __eval__() { return <expr>; }` and parse with real AOT parser.
  let wb = new ByteBuffer(exprText.len + 48);
  wb.writeString("function __eval__(): i32 { return " as u8*);
  wb.writeView(exprText);
  wb.writeString("; }" as u8*);
  let src = wb.toView();
  let root = parseWithAot(src);
  if (root >= 0) {
    let arena = aotGlrLastArena();
    if (!lspHasCstError(arena, root, 0)) {
      let prog = lowerGlrCstToAst(arena, root, src.data as usize);
      let fnNode = prog.firstChild;
      if (fnNode != null && fnNode.kind == NodeKind.Fn && fnNode.right != null && fnNode.right.firstChild != null) {
        let retStmt = fnNode.right.firstChild;
        if (retStmt.kind == NodeKind.Return && retStmt.left != null) {
          return dapEvalExpr(s, frame, retStmt.left, 0);
        }
      }
    }
  }
  // Direct variable lookup fallback.
  return dapGetVar(frame, s, exprText);
}

// ---------------------------------------------------------------------------
// DAP request handlers
// ---------------------------------------------------------------------------

function dapLoadProgram(s: DapSession, progPath: String): bool {
  let contents = readFileToStringView(progPath);
  if (contents.data as usize == 0 || contents.len < 0) return false;
  diagReset();
  let fid = diagRegisterFile(progPath);
  diagRegisterFileSource(fid, contents.data as usize, contents.len as i32);
  setLowerFileId(fid);
  let root = parseWithAot(contents);
  if (root < 0) return false;
  let arena = aotGlrLastArena();
  if (lspHasCstError(arena, root, 0)) return false;
  let prog = lowerGlrCstToAst(arena, root, contents.data as usize);
  if (glrLowerErrorCount() > 0) return false;

  s.programPath = String.new(lspCopyTextToArena(progPath), progPath.len);
  s.sourceName = dapBasename(s.programPath);
  s.prog = prog;
  s.globals = null;
  s.topFrame = null;
  s.nextFrameId = 1;
  s.started = false;
  s.terminated = false;
  s.exitCode = 0;
  s.lastStoppedLine = -1;
  s.lastStoppedDepth = -1;

  // Evaluate top-level `let`/`const` globals.
  let cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.GlobalLet && cur.nameLen > 0) {
      let gv = dapEvalExpr(s, null, cur.right, 0);
      let gty = dapValTypeName(gv);
      if (cur.typeNode != null && cur.typeNode.nameLen > 0) {
        gty = cur.typeNode.nameView();
      }
      s.globals = new DapVar(cur.nameView(), gty, gv, s.globals);
    }
    cur = cur.next;
  }

  let entry = dapFindEntryFn(s);
  if (entry == null) return false;
  dapPushCallFrame(s, entry, null, null);
  s.launched = true;
  return true;
}

function dapHandleStackTrace(s: DapSession): String {
  let b = new ByteBuffer(256);
  b.writeString("{\"stackFrames\":[" as u8*);
  let cur = s.topFrame;
  let count = 0;
  while (cur != null) {
    if (count > 0) b.writeByte(44);
    count += 1;
    b.writeString("{\"id\":" as u8*);
    b.writeDecimalI32(cur.id);
    b.writeString(",\"name\":" as u8*);
    lspWriteJsonString(b, cur.fnName);
    b.writeString(",\"source\":{\"name\":" as u8*);
    lspWriteJsonString(b, s.sourceName);
    b.writeString(",\"path\":" as u8*);
    lspWriteJsonString(b, cur.filePath);
    b.writeString("},\"line\":" as u8*);
    b.writeDecimalI32(cur.curLine if cur.curLine > 0 else 1);
    b.writeString(",\"column\":1}" as u8*);
    cur = cur.caller;
  }
  b.writeString("],\"totalFrames\":" as u8*);
  b.writeDecimalI32(count);
  b.writeByte(125);
  return b.toView();
}

function dapHandleVariables(s: DapSession, varRef: i32): String {
  let frame = dapFindFrameById(s, varRef);
  let b = new ByteBuffer(256);
  b.writeString("{\"variables\":[" as u8*);
  let first = true;
  if (frame != null) {
    let v = frame.locals;
    while (v != null) {
      if (!first) b.writeByte(44);
      first = false;
      b.writeString("{\"name\":" as u8*);
      lspWriteJsonString(b, v.name);
      b.writeString(",\"value\":" as u8*);
      lspWriteJsonString(b, dapFormatVal(v.val));
      b.writeString(",\"type\":" as u8*);
      lspWriteJsonString(b, v.typeName);
      b.writeString(",\"variablesReference\":0}" as u8*);
      v = v.next;
    }
  }
  b.writeString("]}" as u8*);
  return b.toView();
}

// ---------------------------------------------------------------------------
// Main DAP JSON message loop
// ---------------------------------------------------------------------------

export function runDapServer(): i32 {
  let reader = new DapReader(16384);
  unsafe { let endBuf = alloc(4) as i32*;
  let s = dapSession();

  while (true) {
    let msg = reader.readMessage();
    if (msg.len <= 0) {
      if (reader.eof) return 0;
      continue;
    }

    let limit = msg.len;
    let seqPos = lspFindObjectField(msg, 0, limit, "seq");
    let reqSeq = lspReadI32(msg, seqPos, limit) if seqPos >= 0 else 0;
    let cmdPos = lspFindObjectField(msg, 0, limit, "command");
    if (cmdPos < 0) continue;
    let command = lspDecodeJsonString(msg, cmdPos, limit, endBuf);
    let argsPos = lspFindObjectField(msg, 0, limit, "arguments");

    if (command.equals("initialize")) {
      sendDapResponse(
        reqSeq,
        command,
        "{\"supportsConfigurationDoneRequest\":true,\"supportsEvaluateForHovers\":true,\"supportsSetVariable\":false,\"supportsStepBack\":false,\"supportsRestartRequest\":false}"
      );
      sendDapEvent("initialized", "{}");
    } else if (command.equals("launch")) {
      let progPath = String.new(0, 0);
      let stopOnEntry = false;
      if (argsPos >= 0) {
        let pPos = lspFindObjectField(msg, argsPos, limit, "program");
        if (pPos >= 0) progPath = lspDecodeJsonString(msg, pPos, limit, endBuf);
        let soePos = lspFindObjectField(msg, argsPos, limit, "stopOnEntry");
        if (soePos >= 0) stopOnEntry = lspReadBool(msg, soePos, limit, false);
      }
      s.stopOnEntry = stopOnEntry;
      if (progPath.len <= 0) {
        sendDapError(reqSeq, command, "launch requires 'program' path");
      } else if (!dapLoadProgram(s, progPath)) {
        sendDapError(reqSeq, command, "failed to load or parse program");
      } else {
        sendDapResponse(reqSeq, command, "{}");
      }
    } else if (command.equals("setBreakpoints")) {
      let bpOut = new ByteBuffer(128);
      bpOut.writeString("{\"breakpoints\":[" as u8*);
      s.breakpoints = null;
      let first = true;
      if (argsPos >= 0) {
        let bpsPos = lspFindObjectField(msg, argsPos, limit, "breakpoints");
        if (bpsPos >= 0) {
          let elem = lspFindArrayFirst(msg, bpsPos, limit);
          while (elem >= 0) {
            let lPos = lspFindObjectField(msg, elem, limit, "line");
            if (lPos >= 0) {
              let ln = lspReadI32(msg, lPos, limit);
              if (ln > 0) {
                s.breakpoints = new DapBreakpoint(ln, s.breakpoints);
                if (!first) bpOut.writeByte(44);
                first = false;
                bpOut.writeString("{\"verified\":true,\"line\":" as u8*);
                bpOut.writeDecimalI32(ln);
                bpOut.writeByte(125);
              }
            }
            elem = lspFindArrayNext(msg, elem, limit);
          }
        }
      }
      bpOut.writeString("]}" as u8*);
      sendDapResponse(reqSeq, command, bpOut.toView());
    } else if (command.equals("configurationDone")) {
      sendDapResponse(reqSeq, command, "{}");
      if (s.launched && !s.started) {
        s.started = true;
        if (s.stopOnEntry && s.topFrame != null) {
          s.lastStoppedLine = s.topFrame.curLine;
          s.lastStoppedDepth = dapFrameDepth(s.topFrame);
          sendDapStopped("entry");
        } else {
          dapRunLoop(s, RUN_CONTINUE);
        }
      }
    } else if (command.equals("threads")) {
      sendDapResponse(reqSeq, command, "{\"threads\":[{\"id\":1,\"name\":\"main\"}]}");
    } else if (command.equals("stackTrace")) {
      sendDapResponse(reqSeq, command, dapHandleStackTrace(s));
    } else if (command.equals("scopes")) {
      let frameId = 1;
      if (argsPos >= 0) {
        let fPos = lspFindObjectField(msg, argsPos, limit, "frameId");
        if (fPos >= 0) frameId = lspReadI32(msg, fPos, limit);
      }
      let sb = new ByteBuffer(96);
      sb.writeString("{\"scopes\":[{\"name\":\"Locals\",\"variablesReference\":" as u8*);
      sb.writeDecimalI32(frameId);
      sb.writeString(",\"expensive\":false}]}" as u8*);
      sendDapResponse(reqSeq, command, sb.toView());
    } else if (command.equals("variables")) {
      let varRef = 1;
      if (argsPos >= 0) {
        let vPos = lspFindObjectField(msg, argsPos, limit, "variablesReference");
        if (vPos >= 0) varRef = lspReadI32(msg, vPos, limit);
      }
      sendDapResponse(reqSeq, command, dapHandleVariables(s, varRef));
    } else if (command.equals("continue")) {
      sendDapResponse(reqSeq, command, "{\"allThreadsContinued\":true}");
      dapRunLoop(s, RUN_CONTINUE);
    } else if (command.equals("next")) {
      sendDapResponse(reqSeq, command, "{}");
      dapRunLoop(s, RUN_NEXT);
    } else if (command.equals("stepIn")) {
      sendDapResponse(reqSeq, command, "{}");
      dapRunLoop(s, RUN_STEP_IN);
    } else if (command.equals("stepOut")) {
      sendDapResponse(reqSeq, command, "{}");
      dapRunLoop(s, RUN_STEP_OUT);
    } else if (command.equals("evaluate")) {
      let exprText = String.new(0, 0);
      let frameId = 1;
      if (argsPos >= 0) {
        let ePos = lspFindObjectField(msg, argsPos, limit, "expression");
        if (ePos >= 0) exprText = lspDecodeJsonString(msg, ePos, limit, endBuf);
        let fPos = lspFindObjectField(msg, argsPos, limit, "frameId");
        if (fPos >= 0) frameId = lspReadI32(msg, fPos, limit);
      }
      let frame = dapFindFrameById(s, frameId);
      let resultVal = dapEvalExpressionText(s, frame, exprText);
      let eb = new ByteBuffer(96);
      eb.writeString("{\"result\":" as u8*);
      lspWriteJsonString(eb, dapFormatVal(resultVal));
      eb.writeString(",\"type\":" as u8*);
      lspWriteJsonString(eb, dapValTypeName(resultVal));
      eb.writeString(",\"variablesReference\":0}" as u8*);
      sendDapResponse(reqSeq, command, eb.toView());
    } else if (command.equals("disconnect")) {
      sendDapResponse(reqSeq, command, "{}");
      return 0;
    } else {
      sendDapResponse(reqSeq, command, "{}");
    }
  } }
  return 0;
}
