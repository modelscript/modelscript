// SPDX-License-Identifier: AGPL-3.0-or-later
// Post-codegen WebAssembly binary translation validator.
// Validates `\0asm` magic/version, parses Type/Import/Function/Code sections,
// decodes locals + i32/i64/f32/f64/v128 stack-machine bytecode, lifts both
// MIR and WASM into the shared SymValArena DAG, and checks semantic equivalence.
// Stage-0 compatible (zero generics, zero closures, strict unsafe blocks).
import { alloc } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { MirFunc, MirModule } from "../ir/mir";
import { LINK_IMPORT, MIR_TY_F32, MIR_TY_F64, MIR_TY_INT, MIR_TY_VEC, MIR_TY_VOID, TY_MIR_VOID } from "../ir/mir-types";
import {
  CODEGEN_VAL_MISMATCH,
  CODEGEN_VAL_PROVED,
  CODEGEN_VAL_UNVALIDATED,
  CodegenValResult,
  mirLiftFuncRetExpr,
  SOP_ADD,
  SOP_AND,
  SOP_ASHR,
  SOP_BITCAST_F2I,
  SOP_BITCAST_I2F,
  SOP_FABS,
  SOP_FADD,
  SOP_FCEIL,
  SOP_FCMP_EQ,
  SOP_FCMP_GE,
  SOP_FCMP_GT,
  SOP_FCMP_LE,
  SOP_FCMP_LT,
  SOP_FCMP_NE,
  SOP_FDIV,
  SOP_FFLOOR,
  SOP_FMAX,
  SOP_FMIN,
  SOP_FMUL,
  SOP_FNEAREST,
  SOP_FNEG,
  SOP_FPEXT,
  SOP_FPTOSI,
  SOP_FPTOUI,
  SOP_FPTRUNC,
  SOP_FSQRT,
  SOP_FSUB,
  SOP_FTRUNC,
  SOP_ICMP_EQ,
  SOP_ICMP_NE,
  SOP_ICMP_SGE,
  SOP_ICMP_SGT,
  SOP_ICMP_SLE,
  SOP_ICMP_SLT,
  SOP_ICMP_UGE,
  SOP_ICMP_UGT,
  SOP_ICMP_ULE,
  SOP_ICMP_ULT,
  SOP_LSHR,
  SOP_MUL,
  SOP_OR,
  SOP_SDIV,
  SOP_SEXT16,
  SOP_SEXT32,
  SOP_SEXT8,
  SOP_SHL,
  SOP_SITOFP,
  SOP_SREM,
  SOP_SUB,
  SOP_TRUNC32,
  SOP_UDIV,
  SOP_UITOFP,
  SOP_UREM,
  SOP_XOR,
  SOP_ZEXT32,
  symExprEquiv,
  SymValArena,
} from "./x64-validate";

const WASM_WT_I32: i32 = 0x7f;
const WASM_WT_I64: i32 = 0x7e;
const WASM_WT_F32: i32 = 0x7d;
const WASM_WT_F64: i32 = 0x7c;
const WASM_WT_V128: i32 = 0x7b;

// ─── Binary Reader Helpers ───────────────────────────────────────────────────
class WasmCursor {
  ptr: usize;
  len: i32;
  pos: i32;
  ok: bool;

  constructor(ptr: usize, len: i32, start: i32) {
    this.ptr = ptr;
    this.len = len;
    this.pos = start;
    this.ok = true;
  }

  readU8(): i32 {
    if (this.pos >= this.len) {
      this.ok = false;
      return 0;
    }
    let v = 0;
    unsafe { v = (this.ptr as u8*)[this.pos] as i32; }
    this.pos = this.pos + 1;
    return v;
  }

  readU32Leb(): i32 {
    let result = 0;
    let shift = 0;
    while (true) {
      if (this.pos >= this.len || shift > 35) {
        this.ok = false;
        return 0;
      }
      let b = this.readU8();
      result = result | ((b & 0x7f) << shift);
      if ((b & 0x80) == 0) return result;
      shift = shift + 7;
    }
  }

  readI32Leb(): i32 {
    let result = 0;
    let shift = 0;
    let b = 0;
    while (true) {
      if (this.pos >= this.len || shift > 35) {
        this.ok = false;
        return 0;
      }
      b = this.readU8();
      result = result | ((b & 0x7f) << shift);
      shift = shift + 7;
      if ((b & 0x80) == 0) break;
    }
    if (shift < 32 && (b & 0x40) != 0) {
      result = result | ((-1) << shift);
    }
    return result;
  }

  readI64Leb(): i64 {
    let result: i64 = 0 as i64;
    let shift: i64 = 0 as i64;
    let b = 0;
    while (true) {
      if (this.pos >= this.len || shift > (70 as i64)) {
        this.ok = false;
        return 0 as i64;
      }
      b = this.readU8();
      result = result | (((b & 0x7f) as i64) << shift);
      shift = shift + (7 as i64);
      if ((b & 0x80) == 0) break;
    }
    if (shift < (64 as i64) && (b & 0x40) != 0) {
      result = result | ((-1 as i64) << shift);
    }
    return result;
  }

  readU32Raw(): i64 {
    if (this.pos + 4 > this.len) {
      this.ok = false;
      return 0 as i64;
    }
    let b0 = this.readU8() as i64;
    let b1 = this.readU8() as i64;
    let b2 = this.readU8() as i64;
    let b3 = this.readU8() as i64;
    return b0 | (b1 << (8 as i64)) | (b2 << (16 as i64)) | (b3 << (24 as i64));
  }

  readU64Raw(): i64 {
    let lo = this.readU32Raw();
    let hi = this.readU32Raw();
    return lo | (hi << (32 as i64));
  }

  skipName(): bool {
    let n = this.readU32Leb();
    if (!this.ok || n < 0 || this.pos + n > this.len) {
      this.ok = false;
      return false;
    }
    this.pos = this.pos + n;
    return true;
  }

  skipValType(): bool {
    let t = this.readU8();
    if (t == 0x63 || t == 0x64) {
      this.readI32Leb(); // heap type
    }
    return this.ok;
  }

  skipLimits(): bool {
    let flags = this.readU8();
    if ((flags & 4) != 0) {
      // memory64 limits use u64 LEB128
      this.readI64Leb();
      if ((flags & 1) != 0) this.readI64Leb();
    } else {
      this.readU32Leb();
      if ((flags & 1) != 0) this.readU32Leb();
    }
    return this.ok;
  }
}

// ─── Parsed WASM Type & Code Metadata ────────────────────────────────────────
class WasmSigInfo {
  paramStart: i32;
  paramCount: i32;
  retCount: i32;
  retWt: i32;

  constructor(ps: i32, pc: i32, rc: i32, rwt: i32) {
    this.paramStart = ps;
    this.paramCount = pc;
    this.retCount = rc;
    this.retWt = rwt;
  }
}

function wasmWtBits(wt: i32): i32 {
  if (wt == WASM_WT_I64 || wt == WASM_WT_F64) return 64;
  if (wt == WASM_WT_V128) return 128;
  return 32;
}

function wasmWtIsFloat(wt: i32): bool {
  return wt == WASM_WT_F32 || wt == WASM_WT_F64;
}

function wasmMirTyBits(mod: MirModule, ty: i32): i32 {
  if (ty < 0 || ty >= mod.tyCount) return 32;
  unsafe {
    let k = mod.tyKind[ty];
    if (k == MIR_TY_VOID) return 0;
    if (k == MIR_TY_INT) return mod.tyBits[ty];
    if (k == MIR_TY_F32) return 32;
    if (k == MIR_TY_F64) return 64;
    if (k == MIR_TY_VEC) return 128;
  }
  return 32;
}

function wasmMirTyIsVoid(mod: MirModule, ty: i32): bool {
  if (ty == TY_MIR_VOID || ty < 0 || ty >= mod.tyCount) return true;
  unsafe { return mod.tyKind[ty] == MIR_TY_VOID; }
}

// ─── Symbolic Execution State & Control Frames ───────────────────────────────
const WVAL_STACK_CAP: i32 = 256;
const WCTRL_STACK_CAP: i32 = 64;

function wCloneI32(src: i32*, n: i32): i32* {
  unsafe {
    let d = alloc(((n if n > 0 else 1) as usize) * 4) as i32*;
    if (n > 0) copyBytes(d as usize, src as usize, (n as usize) * 4);
    return d;
  }
}

class WasmExecState {
  locals: i32*;
  localDef: i32*;
  localCount: i32;
  stkVal: i32*;
  stkDef: i32*;
  sp: i32;
  dead: bool;
  pathCond: i32; // 0 = unconditional true, else SymValId boolean condition

  constructor(localCount: i32) {
    this.localCount = localCount;
    let lc = localCount if localCount > 0 else 1;
    unsafe {
      this.locals = alloc((lc as usize) * 4) as i32*;
      this.localDef = alloc((lc as usize) * 4) as i32*;
      this.stkVal = alloc((WVAL_STACK_CAP as usize) * 4) as i32*;
      this.stkDef = alloc((WVAL_STACK_CAP as usize) * 4) as i32*;
      for (let i = 0; i < lc; i += 1) {
        this.locals[i] = 0;
        this.localDef[i] = 0;
      }
      for (let i = 0; i < WVAL_STACK_CAP; i += 1) {
        this.stkVal[i] = 0;
        this.stkDef[i] = 0;
      }
    }
    this.sp = 0;
    this.dead = false;
    this.pathCond = 0;
  }

  clone(): WasmExecState {
    let c = new WasmExecState(this.localCount);
    if (this.localCount > 0) {
      unsafe {
        copyBytes(c.locals as usize, this.locals as usize, (this.localCount as usize) * 4);
        copyBytes(c.localDef as usize, this.localDef as usize, (this.localCount as usize) * 4);
      }
    }
    if (this.sp > 0) {
      unsafe {
        copyBytes(c.stkVal as usize, this.stkVal as usize, (this.sp as usize) * 4);
        copyBytes(c.stkDef as usize, this.stkDef as usize, (this.sp as usize) * 4);
      }
    }
    c.sp = this.sp;
    c.dead = this.dead;
    c.pathCond = this.pathCond;
    return c;
  }

  push(val: i32, defOff: i32): bool {
    if (this.sp >= WVAL_STACK_CAP) return false;
    unsafe {
      this.stkVal[this.sp] = val;
      this.stkDef[this.sp] = defOff;
    }
    this.sp = this.sp + 1;
    return true;
  }

  pop(): i32 {
    if (this.sp <= 0) return -1;
    this.sp = this.sp - 1;
    unsafe { return this.stkVal[this.sp]; }
  }

  popDef(): i32 {
    unsafe { return this.stkDef[this.sp]; }
  }
}

class WasmCtrlFrame {
  isIf: bool;
  inElse: bool;
  ifCond: i32;
  saved: WasmExecState?;
  thenEnd: WasmExecState?;
  hasBrOut: bool;
  brOut: WasmExecState?;
  hasBlockRes: bool;
  startPos: i32;

  constructor(isIf: bool, ifCond: i32, startPos: i32, saved: WasmExecState?, hasBlockRes: bool) {
    this.isIf = isIf;
    this.inElse = false;
    this.ifCond = ifCond;
    this.saved = saved;
    this.thenEnd = null;
    this.hasBrOut = false;
    this.brOut = null;
    this.hasBlockRes = hasBlockRes;
    this.startPos = startPos;
  }
}

function wMergeStates(arena: SymValArena, cond: i32, a: WasmExecState, b: WasmExecState): WasmExecState {
  if (a.dead) return b.clone();
  if (b.dead) return a.clone();
  let m = new WasmExecState(a.localCount);
  for (let i = 0; i < a.localCount; i += 1) {
    unsafe {
      let av = a.locals[i];
      let bv = b.locals[i];
      if (av == bv) {
        m.locals[i] = av;
        m.localDef[i] = a.localDef[i];
      } else {
        m.locals[i] = arena.mkSelect(cond, av, bv, 32);
        m.localDef[i] = a.localDef[i] if a.localDef[i] > b.localDef[i] else b.localDef[i];
      }
    }
  }
  let minSp = a.sp if a.sp < b.sp else b.sp;
  m.sp = minSp;
  for (let i = 0; i < minSp; i += 1) {
    unsafe {
      let av = a.stkVal[i];
      let bv = b.stkVal[i];
      if (av == bv) {
        m.stkVal[i] = av;
        m.stkDef[i] = a.stkDef[i];
      } else {
        m.stkVal[i] = arena.mkSelect(cond, av, bv, 32);
        m.stkDef[i] = a.stkDef[i] if a.stkDef[i] > b.stkDef[i] else b.stkDef[i];
      }
    }
  }
  m.dead = false;
  return m;
}

class WasmLiftRes {
  status: i32;
  retExpr: i32;
  retDefOff: i32;
  reason: u8*;

  constructor() {
    this.status = CODEGEN_VAL_UNVALIDATED;
    this.retExpr = 0;
    this.retDefOff = 0;
    this.reason = "" as u8*;
  }
}

function wSkipBlockType(cur: WasmCursor): i32 {
  let bt = cur.readU8();
  if (bt == 0x40) return 0; // empty
  if (bt == WASM_WT_I32 || bt == WASM_WT_I64 || bt == WASM_WT_F32 || bt == WASM_WT_F64 || bt == WASM_WT_V128) {
    return 1;
  }
  // Signed LEB32 type index (already read first byte)
  if ((bt & 0x80) != 0) {
    while ((cur.readU8() & 0x80) != 0) {}
  }
  return 0;
}

function wLiftBody(
  wasmPtr: usize,
  bodyStart: i32,
  bodyEnd: i32,
  paramWts: i32*,
  paramCount: i32,
  retBits: i32,
  arena: SymValArena
): WasmLiftRes {
  let res = new WasmLiftRes();
  let cur = new WasmCursor(wasmPtr, bodyEnd, bodyStart);

  // 1. Decode local declarations
  let declGroups = cur.readU32Leb();
  if (!cur.ok || declGroups < 0 || declGroups > 1024) {
    res.status = CODEGEN_VAL_MISMATCH;
    res.retDefOff = bodyStart;
    res.reason = "invalid WASM locals section" as u8*;
    return res;
  }
  let extraLocals = 0;
  let localWtsCap = paramCount + 64;
  unsafe {
    let localWts = alloc((localWtsCap as usize) * 4) as i32*;
    for (let pi = 0; pi < paramCount; pi += 1) {
      localWts[pi] = paramWts[pi];
    }
    for (let gi = 0; gi < declGroups; gi += 1) {
      let cnt = cur.readU32Leb();
      let wt = cur.readU8();
      if (!cur.ok || cnt < 0 || cnt > 4096) {
        res.status = CODEGEN_VAL_MISMATCH;
        res.retDefOff = cur.pos;
        res.reason = "invalid WASM local declaration" as u8*;
        return res;
      }
      if (wt == 0x63 || wt == 0x64) cur.readI32Leb();
      if (paramCount + extraLocals + cnt > localWtsCap) {
        let nc = (paramCount + extraLocals + cnt) * 2;
        let nw = alloc((nc as usize) * 4) as i32*;
        copyBytes(nw as usize, localWts as usize, ((paramCount + extraLocals) as usize) * 4);
        localWts = nw;
        localWtsCap = nc;
      }
      for (let k = 0; k < cnt; k += 1) {
        localWts[paramCount + extraLocals + k] = wt;
      }
      extraLocals += cnt;
    }

    let totalLocals = paramCount + extraLocals;
    let st = new WasmExecState(totalLocals);
    for (let pi = 0; pi < paramCount; pi += 1) {
      let wt = localWts[pi];
      st.locals[pi] = arena.mkParam(pi, wasmWtBits(wt), wasmWtIsFloat(wt));
      st.localDef[pi] = bodyStart;
    }
    for (let li = paramCount; li < totalLocals; li += 1) {
      let wt = localWts[li];
      if (wt == WASM_WT_F32 || wt == WASM_WT_F64) {
        st.locals[li] = arena.mkConstF(0 as i64, wasmWtBits(wt));
      } else {
        st.locals[li] = arena.mkConstI(0 as i64, wasmWtBits(wt));
      }
      st.localDef[li] = bodyStart;
    }

    let ctrl = alloc((WCTRL_STACK_CAP as usize) * sizeof(usize)) as WasmCtrlFrame*;
    let ctrlDepth = 0;

    // Track explicit return values guarded by path condition (in order of encounter)
    let retConds = alloc(64 * 4) as i32*;
    let retVals = alloc(64 * 4) as i32*;
    let retDefs = alloc(64 * 4) as i32*;
    let retCnt = 0;

    // 2. Decode and symbolically execute bytecode stream
    let steps = 0;
    while (cur.pos < bodyEnd) {
      steps += 1;
      if (steps > 4096) {
        res.status = CODEGEN_VAL_UNVALIDATED;
        res.retDefOff = cur.pos;
        res.reason = "WASM instruction limit exceeded" as u8*;
        return res;
      }
      let opOff = cur.pos;
      let op = cur.readU8();
      if (!cur.ok) {
        res.status = CODEGEN_VAL_MISMATCH;
        res.retDefOff = opOff;
        res.reason = "truncated WASM instruction" as u8*;
        return res;
      }

      // Control flow opcodes (always track nesting even in dead paths)
      if (op == 0x02) { // block
        let hasRes = wSkipBlockType(cur) != 0;
        if (ctrlDepth >= WCTRL_STACK_CAP) {
          res.status = CODEGEN_VAL_UNVALIDATED;
          res.retDefOff = opOff;
          return res;
        }
        ctrl[ctrlDepth] = new WasmCtrlFrame(false, 0, opOff, null, hasRes);
        ctrlDepth += 1;
        continue;
      }
      if (op == 0x03) { // loop -> unsupported for acyclic proof
        res.status = CODEGEN_VAL_UNVALIDATED;
        res.retDefOff = opOff;
        res.reason = "WASM loop opcode" as u8*;
        return res;
      }
      if (op == 0x04) { // if
        let hasRes = wSkipBlockType(cur) != 0;
        if (ctrlDepth >= WCTRL_STACK_CAP) {
          res.status = CODEGEN_VAL_UNVALIDATED;
          res.retDefOff = opOff;
          return res;
        }
        let cond = 0;
        if (!st.dead) {
          cond = st.pop();
          if (cond < 0) {
            res.status = CODEGEN_VAL_MISMATCH;
            res.retDefOff = opOff;
            res.reason = "WASM stack underflow at if" as u8*;
            return res;
          }
        }
        let saved = st.clone();
        ctrl[ctrlDepth] = new WasmCtrlFrame(true, cond, opOff, saved, hasRes);
        ctrlDepth += 1;
        if (!st.dead) {
          if (arena.isUndef(cond)) {
            res.status = CODEGEN_VAL_UNVALIDATED;
            res.retDefOff = opOff;
            res.reason = "WASM indeterminate if condition" as u8*;
            return res;
          }
          st.pathCond = cond;
        }
        continue;
      }
      if (op == 0x05) { // else
        if (ctrlDepth <= 0) {
          res.status = CODEGEN_VAL_MISMATCH;
          res.retDefOff = opOff;
          res.reason = "unmatched WASM else" as u8*;
          return res;
        }
        let fr = ctrl[ctrlDepth - 1];
        if (!fr.isIf || fr.inElse) {
          res.status = CODEGEN_VAL_MISMATCH;
          res.retDefOff = opOff;
          res.reason = "invalid WASM else" as u8*;
          return res;
        }
        fr.thenEnd = st.clone();
        fr.inElse = true;
        if (fr.saved != null) {
          st = fr.saved.clone();
          st.pathCond = -fr.ifCond; // negated tag for else path
        }
        continue;
      }
      if (op == 0x0b) { // end
        if (ctrlDepth == 0) {
          // End of function body
          break;
        }
        ctrlDepth -= 1;
        let fr = ctrl[ctrlDepth];
        if (fr.isIf) {
          if (fr.inElse && fr.thenEnd != null) {
            st = wMergeStates(arena, fr.ifCond, fr.thenEnd, st);
          } else if (fr.saved != null) {
            st = wMergeStates(arena, fr.ifCond, st, fr.saved);
          }
          if (fr.hasBrOut && fr.brOut != null) {
            if (st.dead) st = fr.brOut;
          }
        } else {
          if (fr.hasBrOut && fr.brOut != null) {
            if (st.dead) st = fr.brOut;
            else st = wMergeStates(arena, fr.brOut.pathCond if fr.brOut.pathCond > 0 else 0, fr.brOut, st);
          }
        }
        continue;
      }

      // Skip instructions on dead paths (still decode immediates to keep sync!)
      if (op == 0x00) { // unreachable
        st.dead = true;
        continue;
      }
      if (op == 0x01) { // nop
        continue;
      }
      if (op == 0x0c) { // br labelIdx
        let depth = cur.readU32Leb();
        if (!cur.ok) { res.status = CODEGEN_VAL_MISMATCH; res.retDefOff = opOff; return res; }
        if (!st.dead) {
          let targetIdx = ctrlDepth - 1 - depth;
          if (targetIdx < 0) {
            res.status = CODEGEN_VAL_MISMATCH;
            res.retDefOff = opOff;
            res.reason = "WASM branch depth out of bounds" as u8*;
            return res;
          }
          let tfr = ctrl[targetIdx];
          if (!tfr.hasBrOut) {
            tfr.hasBrOut = true;
            tfr.brOut = st.clone();
          } else if (tfr.brOut != null && tfr.brOut.dead) {
            tfr.brOut = st.clone();
          } else {
            // Multiple live branches into same block without simple merge -> unvalidated
            res.status = CODEGEN_VAL_UNVALIDATED;
            res.retDefOff = opOff;
            res.reason = "WASM multi-edge block merge" as u8*;
            return res;
          }
          st.dead = true;
        }
        continue;
      }
      if (op == 0x0d) { // br_if labelIdx
        let depth = cur.readU32Leb();
        if (!cur.ok) { res.status = CODEGEN_VAL_MISMATCH; res.retDefOff = opOff; return res; }
        if (!st.dead) {
          let cond = st.pop();
          if (cond < 0) { res.status = CODEGEN_VAL_MISMATCH; res.retDefOff = opOff; return res; }
          let targetIdx = ctrlDepth - 1 - depth;
          if (targetIdx < 0) { res.status = CODEGEN_VAL_MISMATCH; res.retDefOff = opOff; return res; }
          let tfr = ctrl[targetIdx];
          let taken = st.clone();
          taken.pathCond = cond;
          if (!tfr.hasBrOut) {
            tfr.hasBrOut = true;
            tfr.brOut = taken;
          } else {
            res.status = CODEGEN_VAL_UNVALIDATED;
            res.retDefOff = opOff;
            return res;
          }
        }
        continue;
      }
      if (op == 0x0e) { // br_table -> unsupported
        res.status = CODEGEN_VAL_UNVALIDATED;
        res.retDefOff = opOff;
        res.reason = "WASM br_table unsupported" as u8*;
        return res;
      }
      if (op == 0x0f) { // return
        if (!st.dead) {
          let rv = st.pop();
          let rd = st.popDef();
          if (rv < 0) {
            res.status = CODEGEN_VAL_MISMATCH;
            res.retDefOff = opOff;
            res.reason = "WASM stack underflow at return" as u8*;
            return res;
          }
          if (retCnt < 64) {
            // Find active innermost `if` condition if any
            let guard = 0;
            if (ctrlDepth > 0) {
              let topFr = ctrl[ctrlDepth - 1];
              if (topFr.isIf) {
                guard = (-topFr.ifCond) if topFr.inElse else topFr.ifCond;
              }
            }
            retConds[retCnt] = guard;
            retVals[retCnt] = rv;
            retDefs[retCnt] = rd if rd > 0 else opOff;
            retCnt += 1;
          }
          st.dead = true;
        }
        continue;
      }
      if (op == 0x10 || op == 0x11 || op == 0x12 || op == 0x13) {
        // call / call_indirect / return_call / return_call_indirect -> UNVALIDATED
        res.status = CODEGEN_VAL_UNVALIDATED;
        res.retDefOff = opOff;
        res.reason = "WASM call opcode" as u8*;
        return res;
      }
      if (op == 0x1a) { // drop
        if (!st.dead) {
          let v = st.pop();
          if (v < 0) { res.status = CODEGEN_VAL_MISMATCH; res.retDefOff = opOff; return res; }
        }
        continue;
      }
      if (op == 0x1b || op == 0x1c) { // select / select t*
        if (op == 0x1c) {
          let tn = cur.readU32Leb();
          for (let k = 0; k < tn; k += 1) cur.skipValType();
        }
        if (!st.dead) {
          let cond = st.pop();
          let fVal = st.pop();
          let tVal = st.pop();
          if (cond < 0 || fVal < 0 || tVal < 0) {
            res.status = CODEGEN_VAL_MISMATCH;
            res.retDefOff = opOff;
            res.reason = "WASM stack underflow at select" as u8*;
            return res;
          }
          let sel = arena.mkSelect(cond, tVal, fVal, retBits);
          st.push(sel, opOff);
        }
        continue;
      }

      // Locals
      if (op == 0x20 || op == 0x21 || op == 0x22) {
        let idx = cur.readU32Leb();
        if (!cur.ok) { res.status = CODEGEN_VAL_MISMATCH; res.retDefOff = opOff; return res; }
        if (idx < 0 || idx >= totalLocals) {
          res.status = CODEGEN_VAL_MISMATCH;
          res.retDefOff = opOff;
          res.reason = "WASM local index out of bounds" as u8*;
          return res;
        }
        if (!st.dead) {
          if (op == 0x20) { // local.get
            st.push(st.locals[idx], st.localDef[idx]);
          } else if (op == 0x21) { // local.set
            let v = st.pop();
            let d = st.popDef();
            if (v < 0) { res.status = CODEGEN_VAL_MISMATCH; res.retDefOff = opOff; return res; }
            st.locals[idx] = v;
            st.localDef[idx] = d if d > 0 else opOff;
          } else { // local.tee
            if (st.sp <= 0) { res.status = CODEGEN_VAL_MISMATCH; res.retDefOff = opOff; return res; }
            st.locals[idx] = st.stkVal[st.sp - 1];
            st.localDef[idx] = st.stkDef[st.sp - 1];
          }
        }
        continue;
      }

      // Globals / memory -> unsupported for pure equivalence validator
      if (op == 0x23 || op == 0x24 || (op >= 0x28 && op <= 0x40)) {
        res.status = CODEGEN_VAL_UNVALIDATED;
        res.retDefOff = opOff;
        res.reason = "WASM global or memory opcode" as u8*;
        return res;
      }

      // Constants
      if (op == 0x41) { // i32.const
        let v = cur.readI32Leb();
        if (!cur.ok) { res.status = CODEGEN_VAL_MISMATCH; res.retDefOff = opOff; return res; }
        if (!st.dead) st.push(arena.mkConstI(v as i64, 32), opOff);
        continue;
      }
      if (op == 0x42) { // i64.const
        let v = cur.readI64Leb();
        if (!cur.ok) { res.status = CODEGEN_VAL_MISMATCH; res.retDefOff = opOff; return res; }
        if (!st.dead) st.push(arena.mkConstI(v, 64), opOff);
        continue;
      }
      if (op == 0x43) { // f32.const
        let bits = cur.readU32Raw();
        if (!cur.ok) { res.status = CODEGEN_VAL_MISMATCH; res.retDefOff = opOff; return res; }
        if (!st.dead) st.push(arena.mkConstF(bits, 32), opOff);
        continue;
      }
      if (op == 0x44) { // f64.const
        let bits = cur.readU64Raw();
        if (!cur.ok) { res.status = CODEGEN_VAL_MISMATCH; res.retDefOff = opOff; return res; }
        if (!st.dead) st.push(arena.mkConstF(bits, 64), opOff);
        continue;
      }

      // i32.eqz / i64.eqz
      if (op == 0x45 || op == 0x50) {
        let bw = 32 if op == 0x45 else 64;
        if (!st.dead) {
          let a = st.pop();
          if (a < 0) { res.status = CODEGEN_VAL_MISMATCH; res.retDefOff = opOff; return res; }
          st.push(arena.mkBin(SOP_ICMP_EQ, a, arena.mkConstI(0 as i64, bw), bw), opOff);
        }
        continue;
      }

      // Integer comparisons (i32: 0x46..0x4f, i64: 0x51..0x5a)
      if ((op >= 0x46 && op <= 0x4f) || (op >= 0x51 && op <= 0x5a)) {
        let bw = 32 if op <= 0x4f else 64;
        let idx = (op - 0x46) if op <= 0x4f else (op - 0x51);
        let sop = SOP_ICMP_EQ;
        switch (idx) {
          case 0: sop = SOP_ICMP_EQ; break;
          case 1: sop = SOP_ICMP_NE; break;
          case 2: sop = SOP_ICMP_SLT; break;
          case 3: sop = SOP_ICMP_ULT; break;
          case 4: sop = SOP_ICMP_SGT; break;
          case 5: sop = SOP_ICMP_UGT; break;
          case 6: sop = SOP_ICMP_SLE; break;
          case 7: sop = SOP_ICMP_ULE; break;
          case 8: sop = SOP_ICMP_SGE; break;
          default: sop = SOP_ICMP_UGE; break;
        }
        if (!st.dead) {
          let b = st.pop();
          let a = st.pop();
          if (a < 0 || b < 0) { res.status = CODEGEN_VAL_MISMATCH; res.retDefOff = opOff; return res; }
          st.push(arena.mkBin(sop, a, b, bw), opOff);
        }
        continue;
      }

      // Float comparisons (f32: 0x5b..0x60, f64: 0x61..0x66)
      if ((op >= 0x5b && op <= 0x60) || (op >= 0x61 && op <= 0x66)) {
        let bw = 32 if op <= 0x60 else 64;
        let idx = (op - 0x5b) if op <= 0x60 else (op - 0x61);
        let sop = SOP_FCMP_EQ;
        switch (idx) {
          case 0: sop = SOP_FCMP_EQ; break;
          case 1: sop = SOP_FCMP_NE; break;
          case 2: sop = SOP_FCMP_LT; break;
          case 3: sop = SOP_FCMP_GT; break;
          case 4: sop = SOP_FCMP_LE; break;
          default: sop = SOP_FCMP_GE; break;
        }
        if (!st.dead) {
          let b = st.pop();
          let a = st.pop();
          if (a < 0 || b < 0) { res.status = CODEGEN_VAL_MISMATCH; res.retDefOff = opOff; return res; }
          st.push(arena.mkBin(sop, a, b, bw), opOff);
        }
        continue;
      }

      // i32/i64 bitop opcodes (clz, ctz, popcnt) -> decode cleanly; unvalidated in live paths
      if ((op >= 0x67 && op <= 0x69) || (op >= 0x79 && op <= 0x7b)) {
        if (!st.dead) {
          let a = st.pop();
          if (a < 0) { res.status = CODEGEN_VAL_MISMATCH; res.retDefOff = opOff; return res; }
          res.status = CODEGEN_VAL_UNVALIDATED;
          res.retDefOff = opOff;
          res.reason = "WASM bitop opcode" as u8*;
          return res;
        }
        continue;
      }

      // i32/i64 rotate opcodes (rotl, rotr) -> decode cleanly; unvalidated in live paths
      if (op == 0x77 || op == 0x78 || op == 0x89 || op == 0x8a) {
        if (!st.dead) {
          let b = st.pop();
          let a = st.pop();
          if (a < 0 || b < 0) { res.status = CODEGEN_VAL_MISMATCH; res.retDefOff = opOff; return res; }
          res.status = CODEGEN_VAL_UNVALIDATED;
          res.retDefOff = opOff;
          res.reason = "WASM rotate opcode" as u8*;
          return res;
        }
        continue;
      }

      // i32 ALU (0x6a..0x76) & i64 ALU (0x7c..0x88)
      if ((op >= 0x6a && op <= 0x76) || (op >= 0x7c && op <= 0x88)) {
        let bw = 32 if op <= 0x76 else 64;
        let idx = (op - 0x6a) if op <= 0x76 else (op - 0x7c);
        let sop = SOP_ADD;
        switch (idx) {
          case 0: sop = SOP_ADD; break;
          case 1: sop = SOP_SUB; break;
          case 2: sop = SOP_MUL; break;
          case 3: sop = SOP_SDIV; break;
          case 4: sop = SOP_UDIV; break;
          case 5: sop = SOP_SREM; break;
          case 6: sop = SOP_UREM; break;
          case 7: sop = SOP_AND; break;
          case 8: sop = SOP_OR; break;
          case 9: sop = SOP_XOR; break;
          case 10: sop = SOP_SHL; break;
          case 11: sop = SOP_ASHR; break;
          default: sop = SOP_LSHR; break;
        }
        if (!st.dead) {
          let b = st.pop();
          let a = st.pop();
          if (a < 0 || b < 0) { res.status = CODEGEN_VAL_MISMATCH; res.retDefOff = opOff; return res; }
          st.push(arena.mkBin(sop, a, b, bw), opOff);
        }
        continue;
      }

      // f32 unary (0x8b..0x91) & f64 unary (0x99..0x9f)
      if ((op >= 0x8b && op <= 0x91) || (op >= 0x99 && op <= 0x9f)) {
        let bw = 32 if op <= 0x91 else 64;
        let idx = (op - 0x8b) if op <= 0x91 else (op - 0x99);
        let uop = SOP_FABS;
        switch (idx) {
          case 0: uop = SOP_FABS; break;
          case 1: uop = SOP_FNEG; break;
          case 2: uop = SOP_FCEIL; break;
          case 3: uop = SOP_FFLOOR; break;
          case 4: uop = SOP_FTRUNC; break;
          case 5: uop = SOP_FNEAREST; break;
          default: uop = SOP_FSQRT; break;
        }
        if (!st.dead) {
          let a = st.pop();
          if (a < 0) { res.status = CODEGEN_VAL_MISMATCH; res.retDefOff = opOff; return res; }
          st.push(arena.mkUn(uop, a, bw), opOff);
        }
        continue;
      }

      // f32 binary (0x92..0x97) & f64 binary (0xa0..0xa5)
      if ((op >= 0x92 && op <= 0x97) || (op >= 0xa0 && op <= 0xa5)) {
        let bw = 32 if op <= 0x97 else 64;
        let idx = (op - 0x92) if op <= 0x97 else (op - 0xa0);
        let sop = SOP_FADD;
        switch (idx) {
          case 0: sop = SOP_FADD; break;
          case 1: sop = SOP_FSUB; break;
          case 2: sop = SOP_FMUL; break;
          case 3: sop = SOP_FDIV; break;
          case 4: sop = SOP_FMIN; break;
          default: sop = SOP_FMAX; break;
        }
        if (!st.dead) {
          let b = st.pop();
          let a = st.pop();
          if (a < 0 || b < 0) { res.status = CODEGEN_VAL_MISMATCH; res.retDefOff = opOff; return res; }
          st.push(arena.mkBin(sop, a, b, bw), opOff);
        }
        continue;
      }

      // Scalar conversions & reinterpret (0xa7..0xc4)
      if (op >= 0xa7 && op <= 0xc4) {
        if (!st.dead) {
          let a = st.pop();
          if (a < 0) { res.status = CODEGEN_VAL_MISMATCH; res.retDefOff = opOff; return res; }
          let outE = 0;
          if (op == 0xa7) outE = arena.mkUn(SOP_TRUNC32, a, 32);
          else if (op == 0xa8 || op == 0xa9) outE = arena.mkUn(SOP_FPTOSI, a, 32);
          else if (op == 0xaa || op == 0xab) outE = arena.mkUn(SOP_FPTOUI, a, 32);
          else if (op == 0xac) outE = arena.mkUn(SOP_SEXT32, a, 64);
          else if (op == 0xad) outE = arena.mkUn(SOP_ZEXT32, a, 64);
          else if (op == 0xae || op == 0xaf) outE = arena.mkUn(SOP_FPTOSI, a, 64);
          else if (op == 0xb0 || op == 0xb1) outE = arena.mkUn(SOP_FPTOUI, a, 64);
          else if (op == 0xb2 || op == 0xb4) outE = arena.mkUn(SOP_SITOFP, a, 32);
          else if (op == 0xb3 || op == 0xb5) outE = arena.mkUn(SOP_UITOFP, a, 32);
          else if (op == 0xb6) outE = arena.mkUn(SOP_FPTRUNC, a, 32);
          else if (op == 0xb7 || op == 0xb9) outE = arena.mkUn(SOP_SITOFP, a, 64);
          else if (op == 0xb8 || op == 0xba) outE = arena.mkUn(SOP_UITOFP, a, 64);
          else if (op == 0xbb) outE = arena.mkUn(SOP_FPEXT, a, 64);
          else if (op == 0xbc) outE = arena.mkUn(SOP_BITCAST_F2I, a, 32);
          else if (op == 0xbd) outE = arena.mkUn(SOP_BITCAST_F2I, a, 64);
          else if (op == 0xbe) outE = arena.mkUn(SOP_BITCAST_I2F, a, 32);
          else if (op == 0xbf) outE = arena.mkUn(SOP_BITCAST_I2F, a, 64);
          else if (op == 0xc0) outE = arena.mkUn(SOP_SEXT8, a, 32);
          else if (op == 0xc1) outE = arena.mkUn(SOP_SEXT16, a, 32);
          else if (op == 0xc2) outE = arena.mkUn(SOP_SEXT8, a, 64);
          else if (op == 0xc3) outE = arena.mkUn(SOP_SEXT16, a, 64);
          else outE = arena.mkUn(SOP_SEXT32, a, 64);
          st.push(outE, opOff);
        }
        continue;
      }

      // 0xfc prefix (trunc_sat / bulk memory)
      if (op == 0xfc) {
        cur.readU32Leb();
        res.status = CODEGEN_VAL_UNVALIDATED;
        res.retDefOff = opOff;
        res.reason = "WASM 0xfc opcode unsupported" as u8*;
        return res;
      }

      // 0xfd prefix (v128 SIMD)
      if (op == 0xfd) {
        let simdOp = cur.readU32Leb();
        if (!cur.ok) {
          res.status = CODEGEN_VAL_MISMATCH;
          res.retDefOff = opOff;
          res.reason = "truncated WASM v128 SIMD opcode" as u8*;
          return res;
        }
        if (simdOp == 0x0c) {
          // v128.const (16-byte immediate)
          if (cur.pos + 16 > bodyEnd) {
            res.status = CODEGEN_VAL_MISMATCH;
            res.retDefOff = opOff;
            res.reason = "truncated WASM v128.const immediate" as u8*;
            return res;
          }
          cur.pos = cur.pos + 16;
        } else if (simdOp >= 167 && simdOp <= 170) {
          // i64x2.extend_low/high_i32x4_s/u (no immediate)
          res.status = CODEGEN_VAL_UNVALIDATED;
          res.retDefOff = opOff;
          res.reason = "WASM i64x2.extend v128 SIMD opcode" as u8*;
          return res;
        }
        res.status = CODEGEN_VAL_UNVALIDATED;
        res.retDefOff = opOff;
        res.reason = "WASM v128 SIMD opcode" as u8*;
        return res;
      }

      // Any unknown/corrupted opcode inside a verified function body -> MISMATCH!
      res.status = CODEGEN_VAL_MISMATCH;
      res.retDefOff = opOff;
      res.reason = "invalid or corrupted WASM opcode" as u8*;
      return res;
    }

    // 3. Extract merged return expression
    let finalExpr = 0;
    let finalDef = bodyEnd - 1;
    if (!st.dead && st.sp > 0) {
      finalExpr = st.stkVal[st.sp - 1];
      finalDef = st.stkDef[st.sp - 1];
    }
    if (retCnt > 0) {
      if (finalExpr == 0 && retCnt == 1) {
        finalExpr = retVals[0];
        finalDef = retDefs[0];
      } else if (finalExpr == 0 && retCnt == 2 && retConds[0] != 0) {
        let c = retConds[0];
        if (c > 0) finalExpr = arena.mkSelect(c, retVals[0], retVals[1], retBits);
        else finalExpr = arena.mkSelect(-c, retVals[1], retVals[0], retBits);
        finalDef = retDefs[0] if retDefs[0] > retDefs[1] else retDefs[1];
      } else {
        // Fold explicit returns right-to-left over fallthrough
        let acc = finalExpr;
        let maxD = finalDef;
        let k = retCnt - 1;
        while (k >= 0) {
          let c = retConds[k];
          if (acc == 0) {
            acc = retVals[k];
          } else if (c > 0) {
            acc = arena.mkSelect(c, retVals[k], acc, retBits);
          } else if (c < 0) {
            acc = arena.mkSelect(-c, acc, retVals[k], retBits);
          } else {
            acc = retVals[k];
          }
          if (retDefs[k] > maxD) maxD = retDefs[k];
          k -= 1;
        }
        finalExpr = acc;
        finalDef = maxD;
      }
    }

    if (arena.isUndef(finalExpr)) {
      res.status = CODEGEN_VAL_MISMATCH;
      res.retDefOff = finalDef;
      res.reason = "WASM function produced undefined return value" as u8*;
      return res;
    }
    res.status = CODEGEN_VAL_PROVED;
    res.retExpr = finalExpr;
    res.retDefOff = finalDef;
    return res;
  }
}

// ─── Public API: validateWasmCodegen ─────────────────────────────────────────
export function validateWasmCodegen(mod: MirModule, wasmBuf: ByteBuffer): CodegenValResult {
  let len = wasmBuf.len as i32;
  let ptr = wasmBuf.data as usize;
  if (ptr == 0 || len < 8) {
    return new CodegenValResult(CODEGEN_VAL_MISMATCH, 0, "WASM buffer too small" as u8*);
  }
  unsafe {
    let b = ptr as u8*;
    // Validate magic \0asm and version 1
    if (b[0] != 0x00u8 || b[1] != 0x61u8 || b[2] != 0x73u8 || b[3] != 0x6du8) {
      return new CodegenValResult(CODEGEN_VAL_MISMATCH, 0, "invalid WASM magic header" as u8*);
    }
    if (b[4] != 0x01u8 || b[5] != 0x00u8 || b[6] != 0x00u8 || b[7] != 0x00u8) {
      return new CodegenValResult(CODEGEN_VAL_MISMATCH, 4, "unsupported WASM binary version" as u8*);
    }
  }

  let cur = new WasmCursor(ptr, len, 8);
  let sigCap = 64;
  let sigCount = 0;
  let paramPoolCap = 256;
  let paramPoolLen = 0;
  unsafe {
    let sigs = alloc((sigCap as usize) * sizeof(usize)) as WasmSigInfo*;
    let paramPool = alloc((paramPoolCap as usize) * 4) as i32*;
    let impFnCount = 0;
    let fnTypeCap = 64;
    let fnTypeCount = 0;
    let fnTypes = alloc((fnTypeCap as usize) * 4) as i32*;

    let codeStarts = alloc(64 * 4) as i32*;
    let codeEnds = alloc(64 * 4) as i32*;
    let codeCap = 64;
    let codeCount = 0;

    while (cur.pos < len) {
      let secOff = cur.pos;
      let secId = cur.readU8();
      let secSize = cur.readU32Leb();
      if (!cur.ok || secSize < 0 || cur.pos + secSize > len) {
        return new CodegenValResult(CODEGEN_VAL_MISMATCH, secOff, "corrupt WASM section size" as u8*);
      }
      let secEnd = cur.pos + secSize;

      if (secId == 1) { // Type section
        let cnt = cur.readU32Leb();
        if (!cur.ok || cnt < 0) {
          return new CodegenValResult(CODEGEN_VAL_MISMATCH, cur.pos, "corrupt WASM type section" as u8*);
        }
        for (let i = 0; i < cnt; i += 1) {
          let form = cur.readU8();
          if (form == 0x4e) { // WasmGC rec group -> skip rest of type section for now
            cur.pos = secEnd;
            break;
          }
          if (form != 0x60) {
            return new CodegenValResult(CODEGEN_VAL_UNVALIDATED, cur.pos - 1, "non-func WASM type form" as u8*);
          }
          let pc = cur.readU32Leb();
          let ps = paramPoolLen;
          if (paramPoolLen + pc > paramPoolCap) {
            let nc = (paramPoolLen + pc) * 2;
            let np = alloc((nc as usize) * 4) as i32*;
            if (paramPoolLen > 0) copyBytes(np as usize, paramPool as usize, (paramPoolLen as usize) * 4);
            paramPool = np;
            paramPoolCap = nc;
          }
          for (let pi = 0; pi < pc; pi += 1) {
            let wt = cur.readU8();
            if (wt == 0x63 || wt == 0x64) cur.readI32Leb();
            paramPool[paramPoolLen] = wt;
            paramPoolLen += 1;
          }
          let rc = cur.readU32Leb();
          let rwt = WASM_WT_I32;
          for (let ri = 0; ri < rc; ri += 1) {
            let wt = cur.readU8();
            if (wt == 0x63 || wt == 0x64) cur.readI32Leb();
            if (ri == 0) rwt = wt;
          }
          if (sigCount >= sigCap) {
            let nc = sigCap * 2;
            let ns = alloc((nc as usize) * sizeof(usize)) as WasmSigInfo*;
            copyBytes(ns as usize, sigs as usize, (sigCount as usize) * sizeof(usize));
            sigs = ns;
            sigCap = nc;
          }
          sigs[sigCount] = new WasmSigInfo(ps, pc, rc, rwt);
          sigCount += 1;
        }
      } else if (secId == 2) { // Import section
        let cnt = cur.readU32Leb();
        for (let i = 0; i < cnt; i += 1) {
          if (!cur.skipName() || !cur.skipName()) break;
          let kind = cur.readU8();
          if (kind == 0x00) {
            cur.readU32Leb();
            impFnCount += 1;
          } else if (kind == 0x01) {
            cur.readU8();
            cur.skipLimits();
          } else if (kind == 0x02) {
            cur.skipLimits();
          } else if (kind == 0x03) {
            cur.skipValType();
            cur.readU8();
          }
        }
      } else if (secId == 3) { // Function section
        let cnt = cur.readU32Leb();
        if (cnt > fnTypeCap) {
          let nc = cnt * 2;
          fnTypes = alloc((nc as usize) * 4) as i32*;
          fnTypeCap = nc;
        }
        fnTypeCount = cnt;
        for (let i = 0; i < cnt; i += 1) {
          fnTypes[i] = cur.readU32Leb();
        }
      } else if (secId == 10) { // Code section
        let cnt = cur.readU32Leb();
        if (cnt > codeCap) {
          let nc = cnt * 2;
          codeStarts = alloc((nc as usize) * 4) as i32*;
          codeEnds = alloc((nc as usize) * 4) as i32*;
          codeCap = nc;
        }
        codeCount = cnt;
        for (let i = 0; i < cnt; i += 1) {
          let bodySz = cur.readU32Leb();
          if (!cur.ok || bodySz < 0 || cur.pos + bodySz > secEnd) {
            return new CodegenValResult(CODEGEN_VAL_MISMATCH, cur.pos, "corrupt WASM function body size" as u8*);
          }
          codeStarts[i] = cur.pos;
          codeEnds[i] = cur.pos + bodySz;
          cur.pos = cur.pos + bodySz;
        }
      }
      cur.pos = secEnd;
    }

    if (codeCount != fnTypeCount) {
      return new CodegenValResult(CODEGEN_VAL_MISMATCH, 0, "WASM function/code section count mismatch" as u8*);
    }

    let agg = new CodegenValResult(CODEGEN_VAL_PROVED, -1, "proved WASM codegen equivalence" as u8*);
    let defIdx = 0;
    for (let fi = 0; fi < mod.fnCount; fi += 1) {
      let fn = mod.getFunc(fi);
      if (fn.linkage == LINK_IMPORT) continue;
      if (defIdx >= codeCount) {
        return new CodegenValResult(CODEGEN_VAL_MISMATCH, 0, "WASM missing code body for MIR function" as u8*);
      }
      let tIdx = fnTypes[defIdx];
      if (tIdx < 0 || tIdx >= sigCount) {
        return new CodegenValResult(CODEGEN_VAL_MISMATCH, codeStarts[defIdx], "WASM invalid function type index" as u8*);
      }
      let sig = sigs[tIdx];
      let arena = new SymValArena();
      let mirExpr = mirLiftFuncRetExpr(mod, fn, arena);
      if (mirExpr == -2) {
        agg.funcsChecked += 1;
        agg.funcsUnvalidated += 1;
        defIdx += 1;
        continue;
      }
      let retBits = wasmMirTyBits(mod, fn.retTy);
      let lift = wLiftBody(
        ptr,
        codeStarts[defIdx],
        codeEnds[defIdx],
        ((paramPool as usize) + ((sig.paramStart as usize) * 4)) as i32*,
        sig.paramCount,
        retBits,
        arena
      );
      agg.funcsChecked += 1;
      if (lift.status == CODEGEN_VAL_UNVALIDATED) {
        agg.funcsUnvalidated += 1;
      } else if (lift.status == CODEGEN_VAL_MISMATCH) {
        agg.funcsMismatch += 1;
        agg.status = CODEGEN_VAL_MISMATCH;
        agg.faultOffset = lift.retDefOff;
        agg.reason = lift.reason;
        return agg;
      } else if (symExprEquiv(arena, mirExpr, lift.retExpr)) {
        agg.funcsProved += 1;
      } else {
        agg.funcsMismatch += 1;
        agg.status = CODEGEN_VAL_MISMATCH;
        agg.faultOffset = lift.retDefOff;
        agg.reason = "WASM semantics disagree with MIR" as u8*;
        return agg;
      }
      defIdx += 1;
    }

    if (agg.funcsChecked == 0 || (agg.funcsProved == 0 && agg.funcsUnvalidated > 0)) {
      agg.status = CODEGEN_VAL_UNVALIDATED;
    } else if (agg.funcsUnvalidated > 0) {
      agg.status = CODEGEN_VAL_UNVALIDATED;
    }
    return agg;
  }
}
