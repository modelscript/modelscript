// SPDX-License-Identifier: AGPL-3.0-or-later
// Structured counterexample witnesses for contract diagnostics (`--verify=infer --diag-format=json`).
// Stage-0 safe: no generics, strict `unsafe` blocks, arena-backed linked lists.
import { alloc } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { diagAttachHelp } from "../diag";
import { AstNode, NodeKind } from "../ir/ast";
import {
  TK_ANDAND,
  TK_BANG,
  TK_EQEQ,
  TK_GT,
  TK_GTE,
  TK_LT,
  TK_LTE,
  TK_MINUS,
  TK_NEQ,
  TK_OROR,
  TK_PERCENT,
  TK_PLUS,
  TK_SLASH,
  TK_STAR,
} from "../parse/tokens";
import { Interval, IntervalEnv, ivEnvLookup, ivIsEmpty, ivIsFinite } from "./interval";
import { LraTableau } from "./lra";
import { OCT_INF, Octagon } from "./octagon";

export const CX_VAL_INT: i32 = 0;
export const CX_VAL_FLOAT: i32 = 1;
export const CX_VAL_BOOL: i32 = 2;
export const CX_VAL_STR: i32 = 3;

const CX_MAX_VARS: i32 = 16;
const CX_MAX_CANDS: i32 = 12;
const CX_EVAL_UNKNOWN: i32 = 0;
const CX_EVAL_TRUE: i32 = 1;
const CX_EVAL_FALSE: i32 = -1;
const CX_HALF_INF: i32 = OCT_INF / 2;

function cloneStrArena(s: String): String {
  if (!s.isValid() || s.len <= 0) return String.new(0, 0);
  unsafe {
    let buf = alloc(s.len + 1) as u8*;
    copyBytes(buf as usize, s.data as usize, s.len);
    buf[s.len] = 0 as u8;
    return String.fromBytes(buf, s.len);
  }
}

function compareStrLex(a: String, b: String): i32 {
  let n = a.len;
  if (b.len < n) n = b.len;
  unsafe {
    let i: isize = 0;
    while (i < n) {
      let ca = a.data[i] as i32;
      let cb = b.data[i] as i32;
      if (ca < cb) return -1;
      if (ca > cb) return 1;
      i += 1;
    }
  }
  if (a.len < b.len) return -1;
  if (a.len > b.len) return 1;
  return 0;
}

function writeJsonStrEscaped(b: ByteBuffer, s: String): void {
  b.writeByte(34); // '"'
  if (s.isValid() && s.len > 0) {
    let n = s.len;
    unsafe {
      let i: isize = 0;
      while (i < n) {
        let c = s.data[i] as i32;
        if (c == 34) { b.writeByte(92); b.writeByte(34); }
        else if (c == 92) { b.writeByte(92); b.writeByte(92); }
        else if (c == 10) { b.writeByte(92); b.writeByte(110); }
        else if (c == 13) { b.writeByte(92); b.writeByte(114); }
        else if (c == 9) { b.writeByte(92); b.writeByte(116); }
        else if (c == 8) { b.writeByte(92); b.writeByte(98); }
        else if (c == 12) { b.writeByte(92); b.writeByte(102); }
        else if (c < 32) {
          let hi = (c >> 4) & 15;
          let lo = c & 15;
          b.writeString("\\u00" as u8*);
          let hByte = (48 + hi) if hi < 10 else (87 + hi);
          let lByte = (48 + lo) if lo < 10 else (87 + lo);
          b.writeByte(hByte as u8);
          b.writeByte(lByte as u8);
        } else {
          b.writeByte(c as u8);
        }
        i += 1;
      }
    }
  }
  b.writeByte(34); // '"'
}

function f64AbsLocal(x: f64): f64 {
  if (x < 0.0) return -x;
  return x;
}

function writeFormattedFloatJson(b: ByteBuffer, v: f64): void {
  if (v != v) {
    b.writeString("\"NaN\"" as u8*);
    return;
  }
  if (!ivIsFinite(v)) {
    if (v > 0.0) b.writeString("\"Infinity\"" as u8*);
    else b.writeString("\"-Infinity\"" as u8*);
    return;
  }
  if (v == 0.0) {
    b.writeString("0.0" as u8*);
    return;
  }
  let tmp = new ByteBuffer(48);
  tmp.writeDecimalF64(v, 4);
  let tv = tmp.toView();
  // Trim trailing zeros after '.' while keeping at least one fractional digit (e.g. -3.0000 -> -3.0).
  let dotIdx: isize = -1;
  unsafe {
    let i: isize = 0;
    while (i < tv.len) {
      let ch = tv.data[i];
      if (ch == ('.' as u8)) dotIdx = i;
      if (ch == ('e' as u8) || ch == ('E' as u8)) {
        // Keep scientific notation verbatim.
        b.writeView(tv);
        return;
      }
      i += 1;
    }
    let outLen = tv.len;
    if (dotIdx >= 0) {
      while (outLen > dotIdx + 2 && tv.data[outLen - 1] == ('0' as u8)) {
        outLen -= 1;
      }
    }
    b.writeBytes(tv.data, outLen);
  }
}

export class CounterexampleEntry {
  name: String;
  kind: i32;
  intVal: i64;
  floatVal: f64;
  strVal: String;
  next: CounterexampleEntry?;

  constructor(name: String, kind: i32, intVal: i64, floatVal: f64, strVal: String) {
    this.name = name;
    this.kind = kind;
    this.intVal = intVal;
    this.floatVal = floatVal;
    this.strVal = strVal;
    this.next = null;
  }

  writeValueJson(b: ByteBuffer): void {
    if (this.kind == CX_VAL_INT) {
      b.writeDecimalI64(this.intVal);
    } else if (this.kind == CX_VAL_FLOAT) {
      writeFormattedFloatJson(b, this.floatVal);
    } else if (this.kind == CX_VAL_BOOL) {
      if (this.intVal != (0 as i64)) b.writeString("true" as u8*);
      else b.writeString("false" as u8*);
    } else {
      writeJsonStrEscaped(b, this.strVal);
    }
  }

  writeValueText(b: ByteBuffer): void {
    if (this.kind == CX_VAL_INT) {
      b.writeDecimalI64(this.intVal);
    } else if (this.kind == CX_VAL_FLOAT) {
      if (this.floatVal != this.floatVal) {
        b.writeString("NaN" as u8*);
      } else if (!ivIsFinite(this.floatVal)) {
        if (this.floatVal > 0.0) b.writeString("Infinity" as u8*);
        else b.writeString("-Infinity" as u8*);
      } else {
        writeFormattedFloatJson(b, this.floatVal);
      }
    } else if (this.kind == CX_VAL_BOOL) {
      if (this.intVal != (0 as i64)) b.writeString("true" as u8*);
      else b.writeString("false" as u8*);
    } else {
      writeJsonStrEscaped(b, this.strVal);
    }
  }
}

export class CounterexampleModel {
  cxHead: CounterexampleEntry?;
  cxTail: CounterexampleEntry?;
  count: i32;
  solver: String;
  expectedUnit: String;
  actualUnit: String;

  constructor() {
    this.cxHead = null;
    this.cxTail = null;
    this.count = 0;
    this.solver = String.new(0, 0);
    this.expectedUnit = String.new(0, 0);
    this.actualUnit = String.new(0, 0);
  }

  hasBindings(): bool {
    return this.count > 0;
  }

  hasUnits(): bool {
    return (this.expectedUnit.isValid() && this.expectedUnit.len > 0) ||
      (this.actualUnit.isValid() && this.actualUnit.len > 0);
  }

  isEmpty(): bool {
    return !this.hasBindings() && !this.hasUnits();
  }

  setSolver(solver: String): void {
    this.solver = cloneStrArena(solver);
  }

  setUnitMismatch(expectedUnit: String, actualUnit: String): void {
    this.expectedUnit = cloneStrArena(expectedUnit);
    this.actualUnit = cloneStrArena(actualUnit);
  }

  find(name: String): CounterexampleEntry? {
    let cur = this.cxHead;
    while (cur != null) {
      if (cur.name.equals(name)) return cur;
      cur = cur.next;
    }
    return null;
  }

  private setEntry(name: String, kind: i32, intVal: i64, floatVal: f64, strVal: String): void {
    if (!name.isValid() || name.len <= 0) return;
    let existing = this.find(name);
    if (existing != null) {
      existing.kind = kind;
      existing.intVal = intVal;
      existing.floatVal = floatVal;
      existing.strVal = cloneStrArena(strVal);
      return;
    }
    let entry = new CounterexampleEntry(cloneStrArena(name), kind, intVal, floatVal, cloneStrArena(strVal));
    let t = this.cxTail;
    if (t == null) {
      this.cxHead = entry;
    } else {
      t.next = entry;
    }
    this.cxTail = entry;
    this.count += 1;
  }

  setInt(name: String, v: i64): void {
    this.setEntry(name, CX_VAL_INT, v, v as f64, String.new(0, 0));
  }

  setI32(name: String, v: i32): void {
    this.setInt(name, v as i64);
  }

  setFloat(name: String, v: f64): void {
    this.setEntry(name, CX_VAL_FLOAT, 0 as i64, v, String.new(0, 0));
  }

  setBool(name: String, v: bool): void {
    let iv: i64 = 1 as i64 if v else 0 as i64;
    this.setEntry(name, CX_VAL_BOOL, iv, 0.0, String.new(0, 0));
  }

  setStr(name: String, v: String): void {
    this.setEntry(name, CX_VAL_STR, 0 as i64, 0.0, v);
  }

  private sortedEntries(): usize* {
    let n = this.count;
    if (n <= 0) return 0 as usize*;
    unsafe {
      let arr = alloc((n as usize) * (sizeof(usize) as usize)) as usize*;
      let idx: i32 = 0;
      let cur = this.cxHead;
      while (cur != null && idx < n) {
        arr[idx] = cur as usize;
        idx += 1;
        cur = cur.next;
      }
      // Deterministic insertion sort by entry name.
      let i: i32 = 1;
      while (i < idx) {
        let keyPtr = arr[i];
        let keyEntry = keyPtr as CounterexampleEntry;
        let j = i - 1;
        while (j >= 0) {
          let prevEntry = arr[j] as CounterexampleEntry;
          if (compareStrLex(prevEntry.name, keyEntry.name) <= 0) break;
          arr[j + 1] = arr[j];
          j -= 1;
        }
        arr[j + 1] = keyPtr;
        i += 1;
      }
      return arr;
    }
  }

  // Formats deterministically as compact JSON: `{"a": -1, "b": 0}`
  // (plus `"expectedUnit"` / `"actualUnit"` when physical-unit mismatch metadata is present).
  formatJsonInto(b: ByteBuffer): void {
    b.writeByte('{' as u8);
    let first = true;
    let n = this.count;
    if (n > 0) {
      let arr = this.sortedEntries();
      unsafe {
        let i: i32 = 0;
        while (i < n) {
          let entry = arr[i] as CounterexampleEntry;
          if (!first) b.writeString(", " as u8*);
          first = false;
          writeJsonStrEscaped(b, entry.name);
          b.writeString(": " as u8*);
          entry.writeValueJson(b);
          i += 1;
        }
      }
    }
    if (this.expectedUnit.isValid() && this.expectedUnit.len > 0) {
      if (!first) b.writeString(", " as u8*);
      first = false;
      b.writeString("\"expectedUnit\": " as u8*);
      writeJsonStrEscaped(b, this.expectedUnit);
    }
    if (this.actualUnit.isValid() && this.actualUnit.len > 0) {
      if (!first) b.writeString(", " as u8*);
      first = false;
      b.writeString("\"actualUnit\": " as u8*);
      writeJsonStrEscaped(b, this.actualUnit);
    }
    b.writeByte('}' as u8);
  }

  toJson(): String {
    let b = new ByteBuffer(64);
    this.formatJsonInto(b);
    return b.toView();
  }

  // Formats deterministically as human-readable text: `when a = -1, b = 0`
  // (plus unit mismatch summary when present).
  formatTextInto(b: ByteBuffer): void {
    let n = this.count;
    if (n > 0) {
      b.writeString("when " as u8*);
      let arr = this.sortedEntries();
      unsafe {
        let i: i32 = 0;
        while (i < n) {
          let entry = arr[i] as CounterexampleEntry;
          if (i > 0) b.writeString(", " as u8*);
          b.writeView(entry.name);
          b.writeString(" = " as u8*);
          entry.writeValueText(b);
          i += 1;
        }
      }
    }
    if (this.hasUnits()) {
      if (n > 0) b.writeString(" (" as u8*);
      b.writeString("unit mismatch: expected '" as u8*);
      b.writeView(this.expectedUnit);
      b.writeString("', got '" as u8*);
      b.writeView(this.actualUnit);
      b.writeByte('\'' as u8);
      if (n > 0) b.writeByte(')' as u8);
    }
  }

  toText(): String {
    let b = new ByteBuffer(64);
    this.formatTextInto(b);
    return b.toView();
  }

  formatHelpInto(b: ByteBuffer): void {
    b.writeString("counterexample: " as u8*);
    this.formatJsonInto(b);
  }

  toHelp(): String {
    let b = new ByteBuffer(96);
    this.formatHelpInto(b);
    return b.toView();
  }
}

export function attachCounterexampleHelp(model: CounterexampleModel?): void {
  if (model == null || model.isEmpty()) return;
  diagAttachHelp(model.toHelp());
}

export function attachUnitMismatchCounterexample(expectedUnit: String, actualUnit: String): CounterexampleModel {
  let m = new CounterexampleModel();
  m.setSolver(String.fromCString("units" as usize));
  m.setUnitMismatch(expectedUnit, actualUnit);
  attachCounterexampleHelp(m);
  return m;
}

// ---------- LRA Model Extraction ----------

export function extractCounterexampleFromLra(tab: LraTableau): CounterexampleModel? {
  let nu = tab.userCount;
  if (nu <= 0) return null;
  let m = new CounterexampleModel();
  m.setSolver(String.fromCString("lra" as usize));
  unsafe {
    let i: i32 = 0;
    while (i < nu) {
      let name = String.new(tab.varPtrs[i], tab.varLens[i] as isize);
      let r = tab.valR[i];
      let d = tab.valD[i];
      let eff = r;
      if (d > 1.0e-9) eff = r + 1.0;
      else if (d < -1.0e-9) eff = r - 1.0;
      if (eff >= -2147483647.0 && eff <= 2147483647.0) {
        let iv = eff as i64;
        if (f64AbsLocal(eff - (iv as f64)) < 1.0e-6) {
          m.setInt(name, iv);
        } else {
          m.setFloat(name, eff);
        }
      } else {
        m.setFloat(name, eff);
      }
      i += 1;
    }
  }
  if (m.isEmpty()) return null;
  return m;
}

// ---------- Candidate Witness Synthesis & Evaluation ----------

function cxVarKey(e: AstNode?): String {
  if (e == null) return String.new(0, 0);
  if (e.kind == NodeKind.Ident && e.nameLen > 0) return e.nameView();
  if (e.kind == NodeKind.Member && e.nameLen == 3) {
    let base = e.left;
    let mem = e.nameView();
    if (base != null && base.kind == NodeKind.Ident && base.nameLen > 0 &&
        mem.equals(String.fromCString("len" as usize))) {
      let b = new ByteBuffer(base.nameLen + 5);
      b.writeView(base.nameView());
      b.writeString(".len" as u8*);
      return b.toView();
    }
  }
  return String.new(0, 0);
}

function isLenKey(k: String): bool {
  if (k.len <= 4) return false;
  return k.endsWith(String.fromCString(".len" as usize));
}

class CxVarSet {
  names: usize*;
  lens: i32*;
  count: i32;

  constructor() {
    this.count = 0;
    unsafe {
      this.names = alloc((CX_MAX_VARS as usize) * (sizeof(usize) as usize)) as usize*;
      this.lens = alloc((CX_MAX_VARS as usize) * 4) as i32*;
    }
  }

  nameAt(idx: i32): String {
    unsafe { return String.new(this.names[idx], this.lens[idx] as isize); }
  }

  add(name: String): i32 {
    if (!name.isValid() || name.len <= 0) return -1;
    let i: i32 = 0;
    while (i < this.count) {
      if (this.nameAt(i).equals(name)) return i;
      i += 1;
    }
    if (this.count >= CX_MAX_VARS) return -1;
    let id = this.count;
    let cloned = cloneStrArena(name);
    unsafe {
      this.names[id] = cloned.data as usize;
      this.lens[id] = cloned.len as i32;
    }
    this.count = id + 1;
    return id;
  }
}

function collectExprVars(e: AstNode?, vs: CxVarSet, depth: i32): void {
  if (e == null || depth > 24) return;
  let k = cxVarKey(e);
  if (k.len > 0) {
    vs.add(k);
    return;
  }
  if (e.kind == NodeKind.Unary) {
    collectExprVars(e.left, vs, depth + 1);
    return;
  }
  if (e.kind == NodeKind.Binary) {
    collectExprVars(e.left, vs, depth + 1);
    collectExprVars(e.right, vs, depth + 1);
  }
}

function exprHasFloatLiteral(e: AstNode?, depth: i32): bool {
  if (e == null || depth > 24) return false;
  if (e.kind == NodeKind.Float) return true;
  if (e.kind == NodeKind.Unary) return exprHasFloatLiteral(e.left, depth + 1);
  if (e.kind == NodeKind.Binary) {
    return exprHasFloatLiteral(e.left, depth + 1) || exprHasFloatLiteral(e.right, depth + 1);
  }
  return false;
}

class EvalNumBox {
  ok: bool;
  val: i64;
  constructor() {
    this.ok = false;
    this.val = 0 as i64;
  }
}

class EvalF64Box {
  ok: bool;
  val: f64;
  constructor() {
    this.ok = false;
    this.val = 0.0;
  }
}

function evalArithInt(e: AstNode?, model: CounterexampleModel, out: EvalNumBox, depth: i32): void {
  out.ok = false;
  if (e == null || depth > 24) return;
  if (e.kind == NodeKind.Int) {
    out.ok = true;
    out.val = e.intVal as i64;
    return;
  }
  let vk = cxVarKey(e);
  if (vk.len > 0) {
    let entry = model.find(vk);
    if (entry != null && entry.kind == CX_VAL_INT) {
      out.ok = true;
      out.val = entry.intVal;
    }
    return;
  }
  if (e.kind == NodeKind.Unary && e.op == TK_MINUS) {
    evalArithInt(e.left, model, out, depth + 1);
    if (out.ok) out.val = -out.val;
    return;
  }
  if (e.kind == NodeKind.Binary) {
    let lb = new EvalNumBox();
    let rb = new EvalNumBox();
    evalArithInt(e.left, model, lb, depth + 1);
    if (!lb.ok) return;
    evalArithInt(e.right, model, rb, depth + 1);
    if (!rb.ok) return;
    if (e.op == TK_PLUS) { out.ok = true; out.val = lb.val + rb.val; }
    else if (e.op == TK_MINUS) { out.ok = true; out.val = lb.val - rb.val; }
    else if (e.op == TK_STAR) { out.ok = true; out.val = lb.val * rb.val; }
    else if (e.op == TK_SLASH && rb.val != (0 as i64)) { out.ok = true; out.val = lb.val / rb.val; }
    else if (e.op == TK_PERCENT && rb.val != (0 as i64)) { out.ok = true; out.val = lb.val % rb.val; }
  }
}

function evalArithF64(e: AstNode?, model: CounterexampleModel, out: EvalF64Box, depth: i32): void {
  out.ok = false;
  if (e == null || depth > 24) return;
  if (e.kind == NodeKind.Float) {
    out.ok = true;
    out.val = e.getFloatVal();
    return;
  }
  if (e.kind == NodeKind.Int) {
    out.ok = true;
    out.val = e.intVal as f64;
    return;
  }
  let vk = cxVarKey(e);
  if (vk.len > 0) {
    let entry = model.find(vk);
    if (entry != null) {
      if (entry.kind == CX_VAL_FLOAT) {
        out.ok = true;
        out.val = entry.floatVal;
      } else if (entry.kind == CX_VAL_INT) {
        out.ok = true;
        out.val = entry.intVal as f64;
      }
    }
    return;
  }
  if (e.kind == NodeKind.Unary && e.op == TK_MINUS) {
    evalArithF64(e.left, model, out, depth + 1);
    if (out.ok) out.val = -out.val;
    return;
  }
  if (e.kind == NodeKind.Binary) {
    let lb = new EvalF64Box();
    let rb = new EvalF64Box();
    evalArithF64(e.left, model, lb, depth + 1);
    if (!lb.ok) return;
    evalArithF64(e.right, model, rb, depth + 1);
    if (!rb.ok) return;
    if (e.op == TK_PLUS) { out.ok = true; out.val = lb.val + rb.val; }
    else if (e.op == TK_MINUS) { out.ok = true; out.val = lb.val - rb.val; }
    else if (e.op == TK_STAR) { out.ok = true; out.val = lb.val * rb.val; }
    else if (e.op == TK_SLASH && rb.val != 0.0) { out.ok = true; out.val = lb.val / rb.val; }
  }
}

function evalCmpI64(op: i32, l: i64, r: i64): i32 {
  if (op == TK_EQEQ) { if (l == r) return CX_EVAL_TRUE; return CX_EVAL_FALSE; }
  if (op == TK_NEQ) { if (l != r) return CX_EVAL_TRUE; return CX_EVAL_FALSE; }
  if (op == TK_LT) { if (l < r) return CX_EVAL_TRUE; return CX_EVAL_FALSE; }
  if (op == TK_LTE) { if (l <= r) return CX_EVAL_TRUE; return CX_EVAL_FALSE; }
  if (op == TK_GT) { if (l > r) return CX_EVAL_TRUE; return CX_EVAL_FALSE; }
  if (op == TK_GTE) { if (l >= r) return CX_EVAL_TRUE; return CX_EVAL_FALSE; }
  return CX_EVAL_UNKNOWN;
}

function evalCmpF64(op: i32, l: f64, r: f64): i32 {
  if (op == TK_EQEQ) { if (l == r) return CX_EVAL_TRUE; return CX_EVAL_FALSE; }
  if (op == TK_NEQ) { if (l != r) return CX_EVAL_TRUE; return CX_EVAL_FALSE; }
  if (op == TK_LT) { if (l < r) return CX_EVAL_TRUE; return CX_EVAL_FALSE; }
  if (op == TK_LTE) { if (l <= r) return CX_EVAL_TRUE; return CX_EVAL_FALSE; }
  if (op == TK_GT) { if (l > r) return CX_EVAL_TRUE; return CX_EVAL_FALSE; }
  if (op == TK_GTE) { if (l >= r) return CX_EVAL_TRUE; return CX_EVAL_FALSE; }
  return CX_EVAL_UNKNOWN;
}

export function evalPredWithModel(expr: AstNode?, model: CounterexampleModel, isFloatMode: bool, depth: i32): i32 {
  if (expr == null || depth > 24) return CX_EVAL_UNKNOWN;
  if (expr.kind == NodeKind.Bool) {
    if (expr.intVal != 0) return CX_EVAL_TRUE;
    return CX_EVAL_FALSE;
  }
  if (expr.kind == NodeKind.Ident) {
    let entry = model.find(expr.nameView());
    if (entry != null && entry.kind == CX_VAL_BOOL) {
      if (entry.intVal != (0 as i64)) return CX_EVAL_TRUE;
      return CX_EVAL_FALSE;
    }
    return CX_EVAL_UNKNOWN;
  }
  if (expr.kind == NodeKind.Unary && expr.op == TK_BANG) {
    let inner = evalPredWithModel(expr.left, model, isFloatMode, depth + 1);
    if (inner == CX_EVAL_TRUE) return CX_EVAL_FALSE;
    if (inner == CX_EVAL_FALSE) return CX_EVAL_TRUE;
    return CX_EVAL_UNKNOWN;
  }
  if (expr.kind == NodeKind.Binary) {
    if (expr.op == TK_ANDAND) {
      let l = evalPredWithModel(expr.left, model, isFloatMode, depth + 1);
      let r = evalPredWithModel(expr.right, model, isFloatMode, depth + 1);
      if (l == CX_EVAL_FALSE || r == CX_EVAL_FALSE) return CX_EVAL_FALSE;
      if (l == CX_EVAL_TRUE && r == CX_EVAL_TRUE) return CX_EVAL_TRUE;
      return CX_EVAL_UNKNOWN;
    }
    if (expr.op == TK_OROR) {
      let l = evalPredWithModel(expr.left, model, isFloatMode, depth + 1);
      let r = evalPredWithModel(expr.right, model, isFloatMode, depth + 1);
      if (l == CX_EVAL_TRUE || r == CX_EVAL_TRUE) return CX_EVAL_TRUE;
      if (l == CX_EVAL_FALSE && r == CX_EVAL_FALSE) return CX_EVAL_FALSE;
      return CX_EVAL_UNKNOWN;
    }
    if (isFloatMode || exprHasFloatLiteral(expr, 0)) {
      let lf = new EvalF64Box();
      let rf = new EvalF64Box();
      evalArithF64(expr.left, model, lf, 0);
      evalArithF64(expr.right, model, rf, 0);
      if (lf.ok && rf.ok) return evalCmpF64(expr.op, lf.val, rf.val);
      return CX_EVAL_UNKNOWN;
    }
    let li = new EvalNumBox();
    let ri = new EvalNumBox();
    evalArithInt(expr.left, model, li, 0);
    evalArithInt(expr.right, model, ri, 0);
    if (li.ok && ri.ok) return evalCmpI64(expr.op, li.val, ri.val);
  }
  return CX_EVAL_UNKNOWN;
}

class CandPoolInt {
  vals: i64*;
  count: i32;
  hasLo: bool;
  hasHi: bool;
  lo: i64;
  hi: i64;

  constructor() {
    this.count = 0;
    this.hasLo = false;
    this.hasHi = false;
    this.lo = 0 as i64;
    this.hi = 0 as i64;
    unsafe { this.vals = alloc((CX_MAX_CANDS as usize) * 8) as i64*; }
  }

  inBounds(v: i64): bool {
    if (this.hasLo && v < this.lo) return false;
    if (this.hasHi && v > this.hi) return false;
    return true;
  }

  add(v: i64): void {
    if (!this.inBounds(v)) return;
    unsafe {
      let i: i32 = 0;
      while (i < this.count) {
        if (this.vals[i] == v) return;
        i += 1;
      }
      if (this.count < CX_MAX_CANDS) {
        this.vals[this.count] = v;
        this.count += 1;
      }
    }
  }

  at(idx: i32): i64 {
    unsafe { return this.vals[idx]; }
  }
}

class CandPoolF64 {
  vals: f64*;
  count: i32;
  hasLo: bool;
  hasHi: bool;
  lo: f64;
  hi: f64;

  constructor() {
    this.count = 0;
    this.hasLo = false;
    this.hasHi = false;
    this.lo = 0.0;
    this.hi = 0.0;
    unsafe { this.vals = alloc((CX_MAX_CANDS as usize) * 8) as f64*; }
  }

  inBounds(v: f64): bool {
    if (this.hasLo && v < this.lo) return false;
    if (this.hasHi && v > this.hi) return false;
    return true;
  }

  add(v: f64): void {
    if (!ivIsFinite(v) || !this.inBounds(v)) return;
    unsafe {
      let i: i32 = 0;
      while (i < this.count) {
        if (f64AbsLocal(this.vals[i] - v) < 1.0e-12) return;
        i += 1;
      }
      if (this.count < CX_MAX_CANDS) {
        this.vals[this.count] = v;
        this.count += 1;
      }
    }
  }

  at(idx: i32): f64 {
    unsafe { return this.vals[idx]; }
  }
}

function collectIntConsts(e: AstNode?, vals: i64*, countOut: i32*, depth: i32): void {
  if (e == null || depth > 24) return;
  if (e.kind == NodeKind.Int) {
    unsafe {
      let c = countOut[0];
      if (c < 8) {
        vals[c] = e.intVal as i64;
        countOut[0] = c + 1;
      }
    }
    return;
  }
  if (e.kind == NodeKind.Unary && e.op == TK_MINUS && e.left != null && e.left.kind == NodeKind.Int) {
    unsafe {
      let c = countOut[0];
      if (c < 8) {
        vals[c] = -(e.left.intVal as i64);
        countOut[0] = c + 1;
      }
    }
    return;
  }
  if (e.kind == NodeKind.Unary) {
    collectIntConsts(e.left, vals, countOut, depth + 1);
    return;
  }
  if (e.kind == NodeKind.Binary) {
    collectIntConsts(e.left, vals, countOut, depth + 1);
    collectIntConsts(e.right, vals, countOut, depth + 1);
  }
}

function collectF64Consts(e: AstNode?, vals: f64*, countOut: i32*, depth: i32): void {
  if (e == null || depth > 24) return;
  if (e.kind == NodeKind.Float) {
    unsafe {
      let c = countOut[0];
      if (c < 8) {
        vals[c] = e.getFloatVal();
        countOut[0] = c + 1;
      }
    }
    return;
  }
  if (e.kind == NodeKind.Int) {
    unsafe {
      let c = countOut[0];
      if (c < 8) {
        vals[c] = e.intVal as f64;
        countOut[0] = c + 1;
      }
    }
    return;
  }
  if (e.kind == NodeKind.Unary && e.op == TK_MINUS && e.left != null) {
    if (e.left.kind == NodeKind.Float) {
      unsafe {
        let c = countOut[0];
        if (c < 8) {
          vals[c] = -e.left.getFloatVal();
          countOut[0] = c + 1;
        }
      }
      return;
    }
    if (e.left.kind == NodeKind.Int) {
      unsafe {
        let c = countOut[0];
        if (c < 8) {
          vals[c] = -(e.left.intVal as f64);
          countOut[0] = c + 1;
        }
      }
      return;
    }
  }
  if (e.kind == NodeKind.Unary) {
    collectF64Consts(e.left, vals, countOut, depth + 1);
    return;
  }
  if (e.kind == NodeKind.Binary) {
    collectF64Consts(e.left, vals, countOut, depth + 1);
    collectF64Consts(e.right, vals, countOut, depth + 1);
  }
}

function initIntPool(
  pool: CandPoolInt,
  name: String,
  oct: Octagon?,
  ivEnv: IntervalEnv?,
  consts: i64*,
  constCount: i32
): void {
  if (isLenKey(name)) {
    pool.hasLo = true;
    pool.lo = 0 as i64;
  }
  if (oct != null) {
    let oi = oct.findVar(name);
    if (oi >= 0) {
      let lb = oct.lowerBound(oi);
      let ub = oct.upperBound(oi);
      if (lb > -CX_HALF_INF) {
        pool.hasLo = true;
        pool.lo = lb as i64;
      }
      if (ub < CX_HALF_INF) {
        pool.hasHi = true;
        pool.hi = ub as i64;
      }
    }
  }
  if (!pool.hasLo && !pool.hasHi && ivEnv != null) {
    let iv = ivEnvLookup(ivEnv, name);
    if (iv != null && !ivIsEmpty(iv)) {
      if (ivIsFinite(iv.lo) && iv.lo >= -1.0e9 && iv.lo <= 1.0e9) {
        pool.hasLo = true;
        pool.lo = iv.lo as i64;
      }
      if (ivIsFinite(iv.hi) && iv.hi >= -1.0e9 && iv.hi <= 1.0e9) {
        pool.hasHi = true;
        pool.hi = iv.hi as i64;
      }
    }
  }
  if (pool.hasLo && pool.hasHi && pool.lo == pool.hi) {
    pool.add(pool.lo);
    return;
  }
  if (pool.hasLo && pool.hasHi) {
    pool.add(pool.lo);
    pool.add(pool.hi);
  } else if (pool.hasLo) {
    pool.add(pool.lo);
  } else if (pool.hasHi) {
    pool.add(pool.hi);
  }
  // Seed constant-adjacent values next so e.g. `x >= 0` picks `-1`, `x > 0` picks `0`.
  unsafe {
    let ci: i32 = 0;
    while (ci < constCount) {
      let cv = consts[ci];
      pool.add(cv - (1 as i64));
      pool.add(cv);
      pool.add(cv + (1 as i64));
      ci += 1;
    }
  }
  pool.add(-1 as i64);
  pool.add(0 as i64);
  pool.add(1 as i64);
  if (pool.hasLo) {
    pool.add(pool.lo);
    pool.add(pool.lo + (1 as i64));
  }
  if (pool.hasHi) {
    pool.add(pool.hi);
    pool.add(pool.hi - (1 as i64));
  }
}

function initF64Pool(
  pool: CandPoolF64,
  name: String,
  ivEnv: IntervalEnv?,
  consts: f64*,
  constCount: i32
): void {
  if (ivEnv != null) {
    let iv = ivEnvLookup(ivEnv, name);
    if (iv != null && !ivIsEmpty(iv)) {
      if (ivIsFinite(iv.lo)) {
        pool.hasLo = true;
        pool.lo = iv.lo;
      }
      if (ivIsFinite(iv.hi)) {
        pool.hasHi = true;
        pool.hi = iv.hi;
      }
    }
  }
  if (pool.hasLo && pool.hasHi && f64AbsLocal(pool.lo - pool.hi) < 1.0e-9) {
    pool.add(pool.lo);
    return;
  }
  if (pool.hasLo && pool.hasHi) {
    pool.add(pool.lo);
    pool.add(pool.hi);
    pool.add(0.5 * (pool.lo + pool.hi));
  }
  unsafe {
    let ci: i32 = 0;
    while (ci < constCount) {
      let cv = consts[ci];
      pool.add(cv - 1.0);
      pool.add(cv);
      pool.add(cv + 1.0);
      ci += 1;
    }
  }
  pool.add(-1.0);
  pool.add(0.0);
  pool.add(1.0);
  if (pool.hasLo) {
    pool.add(pool.lo);
    pool.add(pool.lo + 1.0);
  }
  if (pool.hasHi) {
    pool.add(pool.hi);
    pool.add(pool.hi - 1.0);
  }
}

// Check simple single-variable or two-variable direct falsifying witnesses first
// so canonical bounds like `x >= 0 -> -1`, `x > 0 -> 0`, `a < b -> a=0, b=0`,
// `x != 0 -> 0`, `lo <= x && x <= hi -> x = lo - 1` always pick the cleanest witness.
function tryDirectIntWitness(
  expr: AstNode,
  oct: Octagon?,
  ivEnv: IntervalEnv?,
  out: CounterexampleModel
): bool {
  if (expr.kind != NodeKind.Binary) return false;
  let op = expr.op;
  let lNode = expr.left;
  let rNode = expr.right;
  if (lNode == null || rNode == null) return false;

  if (op == TK_ANDAND) {
    if (tryDirectIntWitness(lNode, oct, ivEnv, out)) {
      if (evalPredWithModel(expr, out, false, 0) == CX_EVAL_FALSE) return true;
    }
    let alt = new CounterexampleModel();
    if (tryDirectIntWitness(rNode, oct, ivEnv, alt)) {
      if (evalPredWithModel(expr, alt, false, 0) == CX_EVAL_FALSE) {
        let e = alt.cxHead;
        while (e != null) {
          if (e.kind == CX_VAL_INT) out.setInt(e.name, e.intVal);
          e = e.next;
        }
        return true;
      }
    }
    return false;
  }

  let lk = cxVarKey(lNode);
  let rk = cxVarKey(rNode);
  let rIsConst = rNode.kind == NodeKind.Int ||
    (rNode.kind == NodeKind.Unary && rNode.op == TK_MINUS && rNode.left != null && rNode.left.kind == NodeKind.Int);
  let lIsConst = lNode.kind == NodeKind.Int ||
    (lNode.kind == NodeKind.Unary && lNode.op == TK_MINUS && lNode.left != null && lNode.left.kind == NodeKind.Int);

  if (lk.len > 0 && rIsConst) {
    let c: i64 = 0 as i64;
    if (rNode.kind == NodeKind.Int) {
      c = rNode.intVal as i64;
    } else {
      let rl = rNode.left;
      if (rl == null) return false;
      c = -(rl.intVal as i64);
    }
    let pool = new CandPoolInt();
    let emptyConsts = 0 as i64*;
    initIntPool(pool, lk, oct, ivEnv, emptyConsts, 0);
    let cand: i64 = c;
    if (op == TK_GTE) cand = c - (1 as i64);
    else if (op == TK_GT) cand = c;
    else if (op == TK_LTE) cand = c + (1 as i64);
    else if (op == TK_LT) cand = c;
    else if (op == TK_NEQ) cand = c;
    else if (op == TK_EQEQ) {
      if (c == (0 as i64)) cand = 1 as i64;
      else cand = 0 as i64;
    } else return false;
    if (pool.inBounds(cand)) {
      out.setInt(lk, cand);
      return evalPredWithModel(expr, out, false, 0) == CX_EVAL_FALSE;
    }
    if (op == TK_EQEQ && pool.inBounds(c + (1 as i64))) {
      out.setInt(lk, c + (1 as i64));
      return evalPredWithModel(expr, out, false, 0) == CX_EVAL_FALSE;
    }
    return false;
  }

  if (lIsConst && rk.len > 0) {
    let c: i64 = 0 as i64;
    if (lNode.kind == NodeKind.Int) {
      c = lNode.intVal as i64;
    } else {
      let ll = lNode.left;
      if (ll == null) return false;
      c = -(ll.intVal as i64);
    }
    let pool = new CandPoolInt();
    let emptyConsts = 0 as i64*;
    initIntPool(pool, rk, oct, ivEnv, emptyConsts, 0);
    let cand: i64 = c;
    if (op == TK_LTE) cand = c - (1 as i64);
    else if (op == TK_LT) cand = c;
    else if (op == TK_GTE) cand = c + (1 as i64);
    else if (op == TK_GT) cand = c;
    else if (op == TK_NEQ) cand = c;
    else if (op == TK_EQEQ) {
      if (c == (0 as i64)) cand = 1 as i64;
      else cand = 0 as i64;
    } else return false;
    if (pool.inBounds(cand)) {
      out.setInt(rk, cand);
      return evalPredWithModel(expr, out, false, 0) == CX_EVAL_FALSE;
    }
    return false;
  }

  if (lk.len > 0 && rk.len > 0 && !lk.equals(rk)) {
    let lp = new CandPoolInt();
    let rp = new CandPoolInt();
    let emptyConsts = 0 as i64*;
    initIntPool(lp, lk, oct, ivEnv, emptyConsts, 0);
    initIntPool(rp, rk, oct, ivEnv, emptyConsts, 0);
    let a: i64 = 0 as i64;
    let b: i64 = 0 as i64;
    if (op == TK_LT || op == TK_GT || op == TK_NEQ) {
      a = 0 as i64; b = 0 as i64;
    } else if (op == TK_LTE) {
      a = 1 as i64; b = 0 as i64;
    } else if (op == TK_GTE) {
      a = 0 as i64; b = 1 as i64;
    } else if (op == TK_EQEQ) {
      a = 0 as i64; b = 1 as i64;
    } else {
      return false;
    }
    if (lp.inBounds(a) && rp.inBounds(b)) {
      out.setInt(lk, a);
      out.setInt(rk, b);
      return evalPredWithModel(expr, out, false, 0) == CX_EVAL_FALSE;
    }
  }
  return false;
}

function synthesizeIntCounterexample(
  expr: AstNode,
  vs: CxVarSet,
  oct: Octagon?,
  ivEnv: IntervalEnv?,
  solverName: String
): CounterexampleModel? {
  let n = vs.count;
  if (n <= 0) return null;

  // Fast path: clean direct falsifying witness.
  let direct = new CounterexampleModel();
  direct.setSolver(solverName);
  if (tryDirectIntWitness(expr, oct, ivEnv, direct)) {
    // Also attach any other vars that are pinned to exact values in Octagon.
    if (oct != null) {
      let i: i32 = 0;
      while (i < n) {
        let nm = vs.nameAt(i);
        if (direct.find(nm) == null) {
          let oi = oct.findVar(nm);
          if (oi >= 0) {
            let lb = oct.lowerBound(oi);
            let ub = oct.upperBound(oi);
            if (lb > -CX_HALF_INF && ub < CX_HALF_INF && lb == ub) {
              direct.setInt(nm, lb as i64);
            }
          }
        }
        i += 1;
      }
    }
    return direct;
  }

  unsafe {
    let consts = alloc(64) as i64*;
    let cCountBox = alloc(4) as i32*;
    cCountBox[0] = 0;
    collectIntConsts(expr, consts, cCountBox, 0);
    let cCount = cCountBox[0];

    let poolsPtr = alloc((n as usize) * (sizeof(usize) as usize)) as usize*;
    let i: i32 = 0;
    while (i < n) {
      let p = new CandPoolInt();
      initIntPool(p, vs.nameAt(i), oct, ivEnv, consts, cCount);
      if (p.count <= 0) return null;
      poolsPtr[i] = p as usize;
      i += 1;
    }

    let model = new CounterexampleModel();
    model.setSolver(solverName);

    // Initialize to each variable's first candidate.
    i = 0;
    while (i < n) {
      let p = poolsPtr[i] as CandPoolInt;
      model.setInt(vs.nameAt(i), p.at(0));
      i += 1;
    }
    if (evalPredWithModel(expr, model, false, 0) == CX_EVAL_FALSE) return model;

    // Single-variable sweep.
    i = 0;
    while (i < n) {
      let p = poolsPtr[i] as CandPoolInt;
      let nm = vs.nameAt(i);
      let saved = p.at(0);
      let j: i32 = 0;
      while (j < p.count) {
        model.setInt(nm, p.at(j));
        if (evalPredWithModel(expr, model, false, 0) == CX_EVAL_FALSE) return model;
        j += 1;
      }
      model.setInt(nm, saved);
      i += 1;
    }

    // Two-variable bounded search.
    if (n >= 2) {
      let i0: i32 = 0;
      while (i0 < n) {
        let p0 = poolsPtr[i0] as CandPoolInt;
        let nm0 = vs.nameAt(i0);
        let i1 = i0 + 1;
        while (i1 < n) {
          let p1 = poolsPtr[i1] as CandPoolInt;
          let nm1 = vs.nameAt(i1);
          let j0: i32 = 0;
          while (j0 < p0.count) {
            model.setInt(nm0, p0.at(j0));
            let j1: i32 = 0;
            while (j1 < p1.count) {
              model.setInt(nm1, p1.at(j1));
              if (evalPredWithModel(expr, model, false, 0) == CX_EVAL_FALSE) return model;
              j1 += 1;
            }
            j0 += 1;
          }
          model.setInt(nm0, p0.at(0));
          model.setInt(nm1, p1.at(0));
          i1 += 1;
        }
        i0 += 1;
      }
    }

    // Three-variable bounded search (capped for compile-time speed).
    if (n == 3) {
      let p0 = poolsPtr[0] as CandPoolInt;
      let p1 = poolsPtr[1] as CandPoolInt;
      let p2 = poolsPtr[2] as CandPoolInt;
      let l0 = p0.count; if (l0 > 5) l0 = 5;
      let l1 = p1.count; if (l1 > 5) l1 = 5;
      let l2 = p2.count; if (l2 > 5) l2 = 5;
      let a: i32 = 0;
      while (a < l0) {
        model.setInt(vs.nameAt(0), p0.at(a));
        let b: i32 = 0;
        while (b < l1) {
          model.setInt(vs.nameAt(1), p1.at(b));
          let c: i32 = 0;
          while (c < l2) {
            model.setInt(vs.nameAt(2), p2.at(c));
            if (evalPredWithModel(expr, model, false, 0) == CX_EVAL_FALSE) return model;
            c += 1;
          }
          b += 1;
        }
        a += 1;
      }
    }

    // Fallback: if all variables are pinned to exact values in Octagon, still emit those bindings.
    let allPinned = true;
    i = 0;
    while (i < n) {
      let p = poolsPtr[i] as CandPoolInt;
      if (!p.hasLo || !p.hasHi || p.lo != p.hi) {
        allPinned = false;
        break;
      }
      i += 1;
    }
    if (allPinned) {
      let pinned = new CounterexampleModel();
      pinned.setSolver(solverName);
      i = 0;
      while (i < n) {
        let p = poolsPtr[i] as CandPoolInt;
        pinned.setInt(vs.nameAt(i), p.lo);
        i += 1;
      }
      return pinned;
    }
  }
  return null;
}

function synthesizeF64Counterexample(
  expr: AstNode,
  vs: CxVarSet,
  ivEnv: IntervalEnv?,
  solverName: String
): CounterexampleModel? {
  let n = vs.count;
  if (n <= 0) return null;
  unsafe {
    let consts = alloc(64) as f64*;
    let cCountBox = alloc(4) as i32*;
    cCountBox[0] = 0;
    collectF64Consts(expr, consts, cCountBox, 0);
    let cCount = cCountBox[0];

    let poolsPtr = alloc((n as usize) * (sizeof(usize) as usize)) as usize*;
    let i: i32 = 0;
    while (i < n) {
      let p = new CandPoolF64();
      initF64Pool(p, vs.nameAt(i), ivEnv, consts, cCount);
      if (p.count <= 0) return null;
      poolsPtr[i] = p as usize;
      i += 1;
    }

    let model = new CounterexampleModel();
    model.setSolver(solverName);
    i = 0;
    while (i < n) {
      let p = poolsPtr[i] as CandPoolF64;
      model.setFloat(vs.nameAt(i), p.at(0));
      i += 1;
    }
    if (evalPredWithModel(expr, model, true, 0) == CX_EVAL_FALSE) return model;

    i = 0;
    while (i < n) {
      let p = poolsPtr[i] as CandPoolF64;
      let nm = vs.nameAt(i);
      let saved = p.at(0);
      let j: i32 = 0;
      while (j < p.count) {
        model.setFloat(nm, p.at(j));
        if (evalPredWithModel(expr, model, true, 0) == CX_EVAL_FALSE) return model;
        j += 1;
      }
      model.setFloat(nm, saved);
      i += 1;
    }

    if (n >= 2) {
      let i0: i32 = 0;
      while (i0 < n) {
        let p0 = poolsPtr[i0] as CandPoolF64;
        let nm0 = vs.nameAt(i0);
        let i1 = i0 + 1;
        while (i1 < n) {
          let p1 = poolsPtr[i1] as CandPoolF64;
          let nm1 = vs.nameAt(i1);
          let j0: i32 = 0;
          while (j0 < p0.count) {
            model.setFloat(nm0, p0.at(j0));
            let j1: i32 = 0;
            while (j1 < p1.count) {
              model.setFloat(nm1, p1.at(j1));
              if (evalPredWithModel(expr, model, true, 0) == CX_EVAL_FALSE) return model;
              j1 += 1;
            }
            j0 += 1;
          }
          model.setFloat(nm0, p0.at(0));
          model.setFloat(nm1, p1.at(0));
          i1 += 1;
        }
        i0 += 1;
      }
    }
  }
  return null;
}

export function synthesizeCounterexampleForExpr(
  expr: AstNode?,
  oct: Octagon?,
  ivEnv: IntervalEnv?,
  isFloatMode: bool,
  solverName: String
): CounterexampleModel? {
  if (expr == null) return null;
  let vs = new CxVarSet();
  collectExprVars(expr, vs, 0);
  if (vs.count <= 0) return null;
  if (isFloatMode || exprHasFloatLiteral(expr, 0)) {
    return synthesizeF64Counterexample(expr, vs, ivEnv, solverName);
  }
  return synthesizeIntCounterexample(expr, vs, oct, ivEnv, solverName);
}

// Helper for interval-domain violations (e.g. `sqrt`, `log`, `asin`/`acos`, division by zero).
export function synthesizeIntervalViolation(
  varName: String,
  iv: Interval,
  badLo: bool,
  badVal: f64
): CounterexampleModel? {
  let m = new CounterexampleModel();
  m.setSolver(String.fromCString("interval" as usize));
  let name = varName;
  if (!name.isValid() || name.len <= 0) {
    name = String.fromCString("x" as usize);
  }
  if (!ivIsEmpty(iv) && ivIsFinite(badVal)) {
    if (badLo && ivIsFinite(iv.lo)) m.setFloat(name, iv.lo);
    else if (!badLo && ivIsFinite(iv.hi)) m.setFloat(name, iv.hi);
    else m.setFloat(name, badVal);
  } else {
    m.setFloat(name, badVal);
  }
  return m;
}
