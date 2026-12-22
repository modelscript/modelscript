// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 7.2: First-Class `REG_SYNC` + `bv<N>` + `logic4<N>` + `bit.load`/`bit.store` + `event.*` Lowerer.
// Zero generics; Stage-0 compatible; zero external dependencies; no Class* pointer arrays.
// Provides:
//   - Arbitrary-width bitvector helpers (bvMask32/64, bvSlice32, bvConcat32, bvSext32)
//   - IEEE-1364 4-state dual-rail Logic4 ALU (NOT, AND, OR, XOR, RESOLVE)
//   - Zero-copy packed bitstream codec (bitLoadU32, bitStoreU32, BitCodecSchema)
//   - Synchronous circuit IR (SyncModule) with combinational cycle checker, topological sort,
//     synthesizable Verilog-2001 emitter, and synthesizable VHDL-2008 emitter
//   - GR(1) reactive controller synthesizer (Piterman-Pnueli-Sa'ar) + fUML/RTC event state machine
//   - 4 compiled MIR REG_SYNC kernel lowerers (WASM-MIR & C23-MIR parity):
//       * mirLowerSyncCycleStepper
//       * mirLowerBitCodecDecode
//       * mirLowerLogic4Alu
//       * mirLowerGr1Controller
import { alloc } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { MirFunc, MirModule } from "../../ir/mir";
import { computeFuncCanonicalHash, MirBuilder } from "../../ir/mir-builder";
import { mirAnalyzeFunc } from "../../ir/mir-cfg";
import {
  AS_STACK,
  CAST_ZEXT,
  CC_DEFAULT,
  EFF_MEM_READ,
  EFF_MEM_WRITE,
  LINK_EXPORT,
  MIR_CC_EQ,
  MIR_CC_NE,
  MIR_CC_SGE,
  MIR_CC_SGT,
  MIR_CC_SLT,
  MIR_OP_ADD,
  MIR_OP_AND,
  MIR_OP_ASHR,
  MIR_OP_BITNOT,
  MIR_OP_CAST,
  MIR_OP_CONST_INT,
  MIR_OP_FIELD_ADDR,
  MIR_OP_ICMP,
  MIR_OP_INDEX_ADDR,
  MIR_OP_LOAD,
  MIR_OP_LSHR,
  MIR_OP_MUL,
  MIR_OP_OR,
  MIR_OP_SELECT,
  MIR_OP_SHL,
  MIR_OP_STACK_LOAD,
  MIR_OP_STACK_SLOT,
  MIR_OP_STACK_STORE,
  MIR_OP_STORE,
  MIR_OP_STR_ADDR,
  MIR_OP_SUB,
  MIR_OP_XOR,
  REG_SYNC,
  TY_MIR_BOOL,
  TY_MIR_I32,
  TY_MIR_PTR_U8,
  TY_MIR_U8,
  TY_MIR_VOID,
  UNIF_WORKGROUP,
} from "../../ir/mir-types";

// ─── Constants ───────────────────────────────────────────────────────────────

export const LOGIC4_OP_NOT: i32 = 0;
export const LOGIC4_OP_AND: i32 = 1;
export const LOGIC4_OP_OR: i32 = 2;
export const LOGIC4_OP_XOR: i32 = 3;
export const LOGIC4_OP_RESOLVE: i32 = 4;

export const SYNC_SIG_INPUT: i32 = 0;
export const SYNC_SIG_REG: i32 = 1;
export const SYNC_SIG_WIRE: i32 = 2;
export const SYNC_SIG_OUTPUT: i32 = 3;

export const SYNC_EXPR_CONST: i32 = 0;
export const SYNC_EXPR_SIG: i32 = 1;
export const SYNC_EXPR_PRE: i32 = 2;
export const SYNC_EXPR_ADD: i32 = 3;
export const SYNC_EXPR_SUB: i32 = 4;
export const SYNC_EXPR_AND: i32 = 5;
export const SYNC_EXPR_OR: i32 = 6;
export const SYNC_EXPR_XOR: i32 = 7;
export const SYNC_EXPR_NOT: i32 = 8;
export const SYNC_EXPR_SHL: i32 = 9;
export const SYNC_EXPR_LSHR: i32 = 10;
export const SYNC_EXPR_EQ: i32 = 11;
export const SYNC_EXPR_LT: i32 = 12;
export const SYNC_EXPR_MUX: i32 = 13;
export const SYNC_EXPR_SLICE: i32 = 14;
export const SYNC_EXPR_CONCAT: i32 = 15;

// ─── Allocation Helpers ──────────────────────────────────────────────────────

function synAllocI32(n: i32, initVal: i32): i32* {
  let sz = n if n > 0 else 1;
  unsafe { let p = alloc((sz as usize) * 4) as i32*;
  for (let i = 0; i < sz; i += 1) p[i] = initVal;
  return p; }
}

function synGrowI32(old: i32*, count: i32, newCap: i32, initVal: i32): i32* {
  unsafe { let p = alloc((newCap as usize) * 4) as i32*;
  for (let i = 0; i < count; i += 1) p[i] = old[i];
  for (let i = count; i < newCap; i += 1) p[i] = initVal;
  return p; }
}

function synAllocU8(n: i32, initVal: i32): u8* {
  let sz = n if n > 0 else 1;
  unsafe { let p = alloc(sz as usize) as u8*;
  for (let i = 0; i < sz; i += 1) p[i] = initVal as u8;
  return p; }
}

function synAllocUsize(n: i32): usize* {
  let sz = n if n > 0 else 1;
  unsafe { let p = alloc((sz as usize) * 8) as usize*;
  for (let i = 0; i < sz; i += 1) p[i] = 0;
  return p; }
}

function synGrowUsize(old: usize*, count: i32, newCap: i32): usize* {
  unsafe { let p = alloc((newCap as usize) * 8) as usize*;
  for (let i = 0; i < count; i += 1) p[i] = old[i];
  for (let i = count; i < newCap; i += 1) p[i] = 0;
  return p; }
}

// ─── 1. Bitvector (bv<N>) & IEEE-1364 4-State Logic (logic4<N>) ─────────────

export function bvMask32(width: i32): i32 {
  if (width <= 0) return 0;
  if (width >= 32) return -1;
  return (1 << width) - 1;
}

export function bvMask64(width: i32): i64 {
  if (width <= 0) return 0 as i64;
  if (width >= 64) return -1 as i64;
  return ((1 as i64) << (width as i64)) - (1 as i64);
}

export function bvSlice32(v: i32, hi: i32, lo: i32): i32 {
  if (hi < lo || lo < 0 || lo >= 32) return 0;
  let shifted = ((v as u32) >> (lo as u32)) as i32;
  return shifted & bvMask32(hi - lo + 1);
}

export function bvConcat32(a: i32, b: i32, bWidth: i32): i32 {
  if (bWidth <= 0) return a;
  if (bWidth >= 32) return b;
  return (a << bWidth) | (b & bvMask32(bWidth));
}

export function bvSext32(v: i32, width: i32): i32 {
  if (width <= 0) return 0;
  if (width >= 32) return v;
  let sh = 32 - width;
  return (v << sh) >> sh;
}

// Dual-rail encoding per bit: 0=(0,0), 1=(1,0), X=(0,1), Z=(1,1)
export class Logic4 {
  val: i32;
  unk: i32;
  width: i32;

  constructor(val: i32, unk: i32, width: i32) {
    let m = bvMask32(width);
    this.width = width;
    this.val = val & m;
    this.unk = unk & m;
  }
}

export function logic4Not(aVal: i32, aUnk: i32, width: i32, outVal: i32*, outUnk: i32*): void {
  let m = bvMask32(width);
  unsafe { outVal[0] = ((~aVal) & (~aUnk)) & m; }
  unsafe { outUnk[0] = aUnk & m; }
}

export function logic4And(
  aVal: i32, aUnk: i32, bVal: i32, bUnk: i32, width: i32, outVal: i32*, outUnk: i32*
): void {
  let m = bvMask32(width);
  let aZero = (~aVal) & (~aUnk);
  let bZero = (~bVal) & (~bUnk);
  let defZero = aZero | bZero;
  let defOne = (aVal & (~aUnk)) & (bVal & (~bUnk));
  unsafe { outVal[0] = defOne & m; }
  unsafe { outUnk[0] = (~(defZero | defOne)) & m; }
}

export function logic4Or(
  aVal: i32, aUnk: i32, bVal: i32, bUnk: i32, width: i32, outVal: i32*, outUnk: i32*
): void {
  let m = bvMask32(width);
  let defOne = (aVal & (~aUnk)) | (bVal & (~bUnk));
  let defZero = ((~aVal) & (~aUnk)) & ((~bVal) & (~bUnk));
  unsafe { outVal[0] = defOne & m; }
  unsafe { outUnk[0] = (~(defOne | defZero)) & m; }
}

export function logic4Xor(
  aVal: i32, aUnk: i32, bVal: i32, bUnk: i32, width: i32, outVal: i32*, outUnk: i32*
): void {
  let m = bvMask32(width);
  let u = (aUnk | bUnk) & m;
  unsafe { outVal[0] = (aVal ^ bVal) & (~u) & m; }
  unsafe { outUnk[0] = u; }
}

export function logic4Resolve(
  aVal: i32, aUnk: i32, bVal: i32, bUnk: i32, width: i32, outVal: i32*, outUnk: i32*
): void {
  let m = bvMask32(width);
  let aZ = aVal & aUnk;
  let bZ = bVal & bUnk;
  let aX = (~aVal) & aUnk;
  let bX = (~bVal) & bUnk;
  let bothZ = aZ & bZ;
  let aDef = ~aUnk;
  let bDef = ~bUnk;
  let conflict = aDef & bDef & (aVal ^ bVal);
  let resX = (aX | bX | conflict) & m;
  let defOne = ((aZ & bDef & bVal) | (bZ & aDef & aVal) | (aDef & bDef & aVal & bVal)) & (~resX);
  unsafe { outVal[0] = (defOne | bothZ) & m; }
  unsafe { outUnk[0] = (resX | bothZ) & m; }
}

// ─── 2. Zero-Copy Packed Bitstream Codec ─────────────────────────────────────

export function bitLoadU32(buf: u8*, bitOff: i32, width: i32, bigEndian: bool): i32 {
  if (width <= 0 || width > 32) return 0;
  let acc = 0;
  if (bigEndian) {
    for (let k = 0; k < width; k += 1) {
      let absBit = bitOff + k;
      let bIdx = absBit >> 3;
      let bShift = 7 - (absBit & 7);
      unsafe { let bit = ((buf[bIdx] as i32) >> bShift) & 1;
      acc = (acc << 1) | bit; }
    }
  } else {
    for (let k = 0; k < width; k += 1) {
      let absBit = bitOff + k;
      let bIdx = absBit >> 3;
      let bShift = absBit & 7;
      unsafe { let bit = ((buf[bIdx] as i32) >> bShift) & 1;
      acc = acc | (bit << k); }
    }
  }
  return acc;
}

export function bitStoreU32(buf: u8*, bitOff: i32, width: i32, val: i32, bigEndian: bool): void {
  if (width <= 0 || width > 32) return;
  if (bigEndian) {
    for (let k = 0; k < width; k += 1) {
      let absBit = bitOff + k;
      let bIdx = absBit >> 3;
      let bShift = 7 - (absBit & 7);
      let srcBit = (((val as u32) >> ((width - 1 - k) as u32)) as i32) & 1;
      let mask = 1 << bShift;
      unsafe { let old = buf[bIdx] as i32;
      buf[bIdx] = ((old & (~mask)) | (srcBit << bShift)) as u8; }
    }
  } else {
    for (let k = 0; k < width; k += 1) {
      let absBit = bitOff + k;
      let bIdx = absBit >> 3;
      let bShift = absBit & 7;
      let srcBit = (((val as u32) >> (k as u32)) as i32) & 1;
      let mask = 1 << bShift;
      unsafe { let old = buf[bIdx] as i32;
      buf[bIdx] = ((old & (~mask)) | (srcBit << bShift)) as u8; }
    }
  }
}

export class BitCodecSchema {
  fieldCount: i32;
  fieldCap: i32;
  totalBits: i32;
  fBitOff: i32*;
  fBitWidth: i32*;
  fBigEndian: i32*;
  fSigned: i32*;

  constructor(initCap: i32) {
    let c = initCap if initCap > 8 else 32;
    this.fieldCount = 0;
    this.fieldCap = c;
    this.totalBits = 0;
    this.fBitOff = synAllocI32(c, 0);
    this.fBitWidth = synAllocI32(c, 0);
    this.fBigEndian = synAllocI32(c, 0);
    this.fSigned = synAllocI32(c, 0);
  }

  addField(bitOff: i32, bitWidth: i32, bigEndian: bool, isSigned: bool): i32 {
    let id = this.fieldCount;
    if (id + 1 > this.fieldCap) {
      let nc = this.fieldCap * 2;
      this.fBitOff = synGrowI32(this.fBitOff, this.fieldCount, nc, 0);
      this.fBitWidth = synGrowI32(this.fBitWidth, this.fieldCount, nc, 0);
      this.fBigEndian = synGrowI32(this.fBigEndian, this.fieldCount, nc, 0);
      this.fSigned = synGrowI32(this.fSigned, this.fieldCount, nc, 0);
      this.fieldCap = nc;
    }
    unsafe { this.fBitOff[id] = bitOff; }
    unsafe { this.fBitWidth[id] = bitWidth; }
    unsafe { this.fBigEndian[id] = 1 if bigEndian else 0; }
    unsafe { this.fSigned[id] = 1 if isSigned else 0; }
    this.fieldCount = id + 1;
    let endBit = bitOff + bitWidth;
    if (endBit > this.totalBits) this.totalBits = endBit;
    return id;
  }

  addPackedField(bitWidth: i32, bigEndian: bool, isSigned: bool): i32 {
    return this.addField(this.totalBits, bitWidth, bigEndian, isSigned);
  }

  encode(fields: i32*, outBuf: u8*): i32 {
    let nBytes = (this.totalBits + 7) >> 3;
    for (let b = 0; b < nBytes; b += 1) unsafe { outBuf[b] = 0u8; }
    for (let i = 0; i < this.fieldCount; i += 1) {
      unsafe { bitStoreU32(outBuf, this.fBitOff[i], this.fBitWidth[i], fields[i], this.fBigEndian[i] != 0); }
    }
    return nBytes;
  }

  decode(buf: u8*, outFields: i32*): i32 {
    for (let i = 0; i < this.fieldCount; i += 1) {
      unsafe { let raw = bitLoadU32(buf, this.fBitOff[i], this.fBitWidth[i], this.fBigEndian[i] != 0);
      if (this.fSigned[i] != 0) raw = bvSext32(raw, this.fBitWidth[i]);
      outFields[i] = raw; }
    }
    return this.fieldCount;
  }
}

// ─── 3. Synchronous Circuit IR, Cycle Checker, Verilog & VHDL Emitters ───────

export class SyncModule {
  sigCount: i32;
  sigCap: i32;
  sigKind: i32*;
  sigWidth: i32*;
  sigInit: i32*;
  sigNamePtr: usize*;
  sigNameLen: i32*;

  exprCount: i32;
  exprCap: i32;
  exprOp: i32*;
  exprA: i32*;
  exprB: i32*;
  exprC: i32*;
  exprWidth: i32*;
  exprConst: i32*;

  combCount: i32;
  combCap: i32;
  combLhs: i32*;
  combRhs: i32*;

  regNextCount: i32;
  regNextCap: i32;
  regNextLhs: i32*;
  regNextRhs: i32*;

  constructor() {
    let sc = 32;
    this.sigCount = 0; this.sigCap = sc;
    this.sigKind = synAllocI32(sc, 0);
    this.sigWidth = synAllocI32(sc, 1);
    this.sigInit = synAllocI32(sc, 0);
    this.sigNamePtr = synAllocUsize(sc);
    this.sigNameLen = synAllocI32(sc, 0);

    let ec = 64;
    this.exprCount = 0; this.exprCap = ec;
    this.exprOp = synAllocI32(ec, 0);
    this.exprA = synAllocI32(ec, -1);
    this.exprB = synAllocI32(ec, -1);
    this.exprC = synAllocI32(ec, -1);
    this.exprWidth = synAllocI32(ec, 1);
    this.exprConst = synAllocI32(ec, 0);

    let ac = 32;
    this.combCount = 0; this.combCap = ac;
    this.combLhs = synAllocI32(ac, -1);
    this.combRhs = synAllocI32(ac, -1);

    this.regNextCount = 0; this.regNextCap = ac;
    this.regNextLhs = synAllocI32(ac, -1);
    this.regNextRhs = synAllocI32(ac, -1);
  }

  private addSig(kind: i32, namePtr: usize, nameLen: i32, width: i32, initVal: i32): i32 {
    let id = this.sigCount;
    if (id + 1 > this.sigCap) {
      let nc = this.sigCap * 2;
      this.sigKind = synGrowI32(this.sigKind, this.sigCount, nc, 0);
      this.sigWidth = synGrowI32(this.sigWidth, this.sigCount, nc, 1);
      this.sigInit = synGrowI32(this.sigInit, this.sigCount, nc, 0);
      this.sigNamePtr = synGrowUsize(this.sigNamePtr, this.sigCount, nc);
      this.sigNameLen = synGrowI32(this.sigNameLen, this.sigCount, nc, 0);
      this.sigCap = nc;
    }
    let w = 1 if width < 1 else (32 if width > 32 else width);
    unsafe { this.sigKind[id] = kind; }
    unsafe { this.sigWidth[id] = w; }
    unsafe { this.sigInit[id] = initVal & bvMask32(w); }
    unsafe { this.sigNamePtr[id] = namePtr; }
    unsafe { this.sigNameLen[id] = nameLen; }
    this.sigCount = id + 1;
    return id;
  }

  addInput(namePtr: usize, nameLen: i32, width: i32): i32 {
    return this.addSig(SYNC_SIG_INPUT, namePtr, nameLen, width, 0);
  }

  addReg(namePtr: usize, nameLen: i32, width: i32, initVal: i32): i32 {
    return this.addSig(SYNC_SIG_REG, namePtr, nameLen, width, initVal);
  }

  addWire(namePtr: usize, nameLen: i32, width: i32): i32 {
    return this.addSig(SYNC_SIG_WIRE, namePtr, nameLen, width, 0);
  }

  addOutput(namePtr: usize, nameLen: i32, width: i32): i32 {
    return this.addSig(SYNC_SIG_OUTPUT, namePtr, nameLen, width, 0);
  }

  private pushExpr(op: i32, a: i32, b: i32, c: i32, width: i32, cst: i32): i32 {
    let id = this.exprCount;
    if (id + 1 > this.exprCap) {
      let nc = this.exprCap * 2;
      this.exprOp = synGrowI32(this.exprOp, this.exprCount, nc, 0);
      this.exprA = synGrowI32(this.exprA, this.exprCount, nc, -1);
      this.exprB = synGrowI32(this.exprB, this.exprCount, nc, -1);
      this.exprC = synGrowI32(this.exprC, this.exprCount, nc, -1);
      this.exprWidth = synGrowI32(this.exprWidth, this.exprCount, nc, 1);
      this.exprConst = synGrowI32(this.exprConst, this.exprCount, nc, 0);
      this.exprCap = nc;
    }
    unsafe { this.exprOp[id] = op; }
    unsafe { this.exprA[id] = a; }
    unsafe { this.exprB[id] = b; }
    unsafe { this.exprC[id] = c; }
    unsafe { this.exprWidth[id] = width; }
    unsafe { this.exprConst[id] = cst; }
    this.exprCount = id + 1;
    return id;
  }

  eConst(val: i32, width: i32): i32 { return this.pushExpr(SYNC_EXPR_CONST, -1, -1, -1, width, val & bvMask32(width)); }
  eSig(sigId: i32): i32 { unsafe { return this.pushExpr(SYNC_EXPR_SIG, sigId, -1, -1, this.sigWidth[sigId], 0); } }
  ePre(sigId: i32): i32 { unsafe { return this.pushExpr(SYNC_EXPR_PRE, sigId, -1, -1, this.sigWidth[sigId], 0); } }
  eUnary(op: i32, a: i32, width: i32): i32 { return this.pushExpr(op, a, -1, -1, width, 0); }
  eBin(op: i32, a: i32, b: i32, width: i32): i32 { return this.pushExpr(op, a, b, -1, width, 0); }
  eMux(cond: i32, tExpr: i32, fExpr: i32, width: i32): i32 { return this.pushExpr(SYNC_EXPR_MUX, cond, tExpr, fExpr, width, 0); }
  eSlice(a: i32, hi: i32, lo: i32): i32 { return this.pushExpr(SYNC_EXPR_SLICE, a, hi, lo, hi - lo + 1, 0); }
  eConcat(a: i32, b: i32, bWidth: i32, outWidth: i32): i32 { return this.pushExpr(SYNC_EXPR_CONCAT, a, b, bWidth, outWidth, 0); }

  addCombAssign(lhsSig: i32, rhsExpr: i32): void {
    let id = this.combCount;
    if (id + 1 > this.combCap) {
      let nc = this.combCap * 2;
      this.combLhs = synGrowI32(this.combLhs, this.combCount, nc, -1);
      this.combRhs = synGrowI32(this.combRhs, this.combCount, nc, -1);
      this.combCap = nc;
    }
    unsafe { this.combLhs[id] = lhsSig; }
    unsafe { this.combRhs[id] = rhsExpr; }
    this.combCount = id + 1;
  }

  addRegNext(regSig: i32, rhsExpr: i32): void {
    let id = this.regNextCount;
    if (id + 1 > this.regNextCap) {
      let nc = this.regNextCap * 2;
      this.regNextLhs = synGrowI32(this.regNextLhs, this.regNextCount, nc, -1);
      this.regNextRhs = synGrowI32(this.regNextRhs, this.regNextCount, nc, -1);
      this.regNextCap = nc;
    }
    unsafe { this.regNextLhs[id] = regSig; }
    unsafe { this.regNextRhs[id] = rhsExpr; }
    this.regNextCount = id + 1;
  }

  private collectCombDeps(exprId: i32, targetSig: i32, adj: u8*, n: i32): void {
    if (exprId < 0 || exprId >= this.exprCount) return;
    unsafe { let op = this.exprOp[exprId];
    if (op == SYNC_EXPR_CONST || op == SYNC_EXPR_PRE) return;
    if (op == SYNC_EXPR_SIG) {
      let src = this.exprA[exprId];
      if (src >= 0 && src < n) {
        let sk = this.sigKind[src];
        if (sk == SYNC_SIG_WIRE || sk == SYNC_SIG_OUTPUT) {
          adj[targetSig * n + src] = 1u8;
        }
      }
      return;
    }
    if (op == SYNC_EXPR_SLICE) {
      this.collectCombDeps(this.exprA[exprId], targetSig, adj, n);
      return;
    }
    if (op == SYNC_EXPR_CONCAT) {
      this.collectCombDeps(this.exprA[exprId], targetSig, adj, n);
      this.collectCombDeps(this.exprB[exprId], targetSig, adj, n);
      return;
    } }
    unsafe { this.collectCombDeps(this.exprA[exprId], targetSig, adj, n); }
    unsafe { if (this.exprB[exprId] >= 0) this.collectCombDeps(this.exprB[exprId], targetSig, adj, n); }
    unsafe { if (this.exprC[exprId] >= 0) this.collectCombDeps(this.exprC[exprId], targetSig, adj, n); }
  }

  private dfsCombOrder(sig: i32, n: i32, adj: u8*, state: u8*, sigToAssign: i32*, orderOut: i32*, outCnt: i32*): bool {
    unsafe { state[sig] = 1u8; }
    for (let dep = 0; dep < n; dep += 1) {
      unsafe { if (adj[sig * n + dep] != 0u8) {
        if (state[dep] == 1u8) return false; // combinational cycle!
        if (state[dep] == 0u8) {
          if (!this.dfsCombOrder(dep, n, adj, state, sigToAssign, orderOut, outCnt)) return false;
        }
      } }
    }
    unsafe { state[sig] = 2u8; }
    unsafe { let ai = sigToAssign[sig];
    if (ai >= 0) {
      orderOut[outCnt[0]] = ai;
      outCnt[0] = outCnt[0] + 1;
    } }
    return true;
  }

  computeCombTopoOrder(orderOut: i32*): i32 {
    let n = this.sigCount;
    if (n <= 0 || this.combCount <= 0) return 0;
    let adj = synAllocU8(n * n, 0);
    let sigToAssign = synAllocI32(n, -1);
    for (let i = 0; i < this.combCount; i += 1) {
      unsafe { let lhs = this.combLhs[i];
      sigToAssign[lhs] = i;
      this.collectCombDeps(this.combRhs[i], lhs, adj, n); }
    }
    let state = synAllocU8(n, 0);
    let outCnt = synAllocI32(1, 0);
    for (let i = 0; i < this.combCount; i += 1) {
      unsafe { let lhs = this.combLhs[i];
      if (state[lhs] == 0u8) {
        if (!this.dfsCombOrder(lhs, n, adj, state, sigToAssign, orderOut, outCnt)) return -1;
      } }
    }
    unsafe { return outCnt[0]; }
  }

  checkCombinationalAcyclic(): bool {
    let order = synAllocI32(this.combCount + 1, 0);
    return this.computeCombTopoOrder(order) >= 0;
  }

  private wSigName(b: ByteBuffer, sigId: i32): void {
    unsafe { b.writeBytes(this.sigNamePtr[sigId] as u8*, this.sigNameLen[sigId] as isize); }
  }

  private wVerilogExpr(b: ByteBuffer, eid: i32): void {
    if (eid < 0 || eid >= this.exprCount) { b.writeByte(48); return; }
    unsafe { let op = this.exprOp[eid];
    if (op == SYNC_EXPR_CONST) {
      b.writeDecimalI32(this.exprWidth[eid]);
      b.writeString("'d" as u8*);
      b.writeDecimalI32(this.exprConst[eid]);
      return;
    }
    if (op == SYNC_EXPR_SIG || op == SYNC_EXPR_PRE) {
      this.wSigName(b, this.exprA[eid]);
      return;
    }
    if (op == SYNC_EXPR_NOT) {
      b.writeString("(~" as u8*);
      this.wVerilogExpr(b, this.exprA[eid]);
      b.writeByte(41);
      return;
    }
    if (op == SYNC_EXPR_MUX) {
      b.writeByte(40);
      this.wVerilogExpr(b, this.exprA[eid]);
      b.writeString(" ? " as u8*);
      this.wVerilogExpr(b, this.exprB[eid]);
      b.writeString(" : " as u8*);
      this.wVerilogExpr(b, this.exprC[eid]);
      b.writeByte(41);
      return;
    }
    if (op == SYNC_EXPR_SLICE) {
      this.wVerilogExpr(b, this.exprA[eid]);
      b.writeByte(91);
      b.writeDecimalI32(this.exprB[eid]);
      b.writeByte(58);
      b.writeDecimalI32(this.exprC[eid]);
      b.writeByte(93);
      return;
    }
    if (op == SYNC_EXPR_CONCAT) {
      b.writeByte(123);
      this.wVerilogExpr(b, this.exprA[eid]);
      b.writeString(", " as u8*);
      this.wVerilogExpr(b, this.exprB[eid]);
      b.writeByte(125);
      return;
    }
    b.writeByte(40);
    this.wVerilogExpr(b, this.exprA[eid]);
    if (op == SYNC_EXPR_ADD) b.writeString(" + " as u8*);
    else if (op == SYNC_EXPR_SUB) b.writeString(" - " as u8*);
    else if (op == SYNC_EXPR_AND) b.writeString(" & " as u8*);
    else if (op == SYNC_EXPR_OR) b.writeString(" | " as u8*);
    else if (op == SYNC_EXPR_XOR) b.writeString(" ^ " as u8*);
    else if (op == SYNC_EXPR_SHL) b.writeString(" << " as u8*);
    else if (op == SYNC_EXPR_LSHR) b.writeString(" >> " as u8*);
    else if (op == SYNC_EXPR_EQ) b.writeString(" == " as u8*);
    else if (op == SYNC_EXPR_LT) b.writeString(" < " as u8*); }
    unsafe { this.wVerilogExpr(b, this.exprB[eid]); }
    b.writeByte(41);
  }

  emitVerilog(modNamePtr: usize, modNameLen: i32): ByteBuffer {
    let b = new ByteBuffer(1024);
    b.writeString("module " as u8*);
    unsafe { b.writeBytes(modNamePtr as u8*, modNameLen as isize); }
    b.writeString(" (\n  input wire clk,\n  input wire rst" as u8*);
    for (let i = 0; i < this.sigCount; i += 1) {
      unsafe { let sk = this.sigKind[i];
      if (sk != SYNC_SIG_INPUT && sk != SYNC_SIG_OUTPUT) continue;
      b.writeString(",\n  " as u8*);
      b.writeString(("input wire " as u8*) if sk == SYNC_SIG_INPUT else ("output wire " as u8*)); }
      unsafe { if (this.sigWidth[i] > 1) {
        b.writeByte(91);
        b.writeDecimalI32(this.sigWidth[i] - 1);
        b.writeString(":0] " as u8*);
      } }
      this.wSigName(b, i);
    }
    b.writeString("\n);\n" as u8*);

    for (let i = 0; i < this.sigCount; i += 1) {
      unsafe { let sk = this.sigKind[i];
      if (sk == SYNC_SIG_REG || sk == SYNC_SIG_WIRE) {
        b.writeString(("  reg " as u8*) if sk == SYNC_SIG_REG else ("  wire " as u8*));
        if (this.sigWidth[i] > 1) {
          b.writeByte(91);
          b.writeDecimalI32(this.sigWidth[i] - 1);
          b.writeString(":0] " as u8*);
        }
        this.wSigName(b, i);
        b.writeString(";\n" as u8*);
      } }
    }

    for (let i = 0; i < this.combCount; i += 1) {
      b.writeString("  assign " as u8*);
      unsafe { this.wSigName(b, this.combLhs[i]); }
      b.writeString(" = " as u8*);
      unsafe { this.wVerilogExpr(b, this.combRhs[i]); }
      b.writeString(";\n" as u8*);
    }

    if (this.regNextCount > 0) {
      b.writeString("  always @(posedge clk) begin\n    if (rst) begin\n" as u8*);
      for (let i = 0; i < this.sigCount; i += 1) {
        unsafe { if (this.sigKind[i] == SYNC_SIG_REG) {
          b.writeString("      " as u8*);
          this.wSigName(b, i);
          b.writeString(" <= " as u8*);
          b.writeDecimalI32(this.sigWidth[i]);
          b.writeString("'d" as u8*);
          b.writeDecimalI32(this.sigInit[i]);
          b.writeString(";\n" as u8*);
        } }
      }
      b.writeString("    end else begin\n" as u8*);
      for (let i = 0; i < this.regNextCount; i += 1) {
        b.writeString("      " as u8*);
        unsafe { this.wSigName(b, this.regNextLhs[i]); }
        b.writeString(" <= " as u8*);
        unsafe { this.wVerilogExpr(b, this.regNextRhs[i]); }
        b.writeString(";\n" as u8*);
      }
      b.writeString("    end\n  end\n" as u8*);
    }
    b.writeString("endmodule\n" as u8*);
    return b;
  }

  private wVhdlType(b: ByteBuffer, w: i32): void {
    if (w <= 1) b.writeString("std_logic" as u8*);
    else {
      b.writeString("unsigned(" as u8*);
      b.writeDecimalI32(w - 1);
      b.writeString(" downto 0)" as u8*);
    }
  }

  private wVhdlExpr(b: ByteBuffer, eid: i32): void {
    if (eid < 0 || eid >= this.exprCount) { b.writeString("'0'" as u8*); return; }
    unsafe { let op = this.exprOp[eid];
    let w = this.exprWidth[eid];
    if (op == SYNC_EXPR_CONST) {
      if (w <= 1) b.writeString(("'1'" as u8*) if this.exprConst[eid] != 0 else ("'0'" as u8*));
      else {
        b.writeString("to_unsigned(" as u8*);
        b.writeDecimalI32(this.exprConst[eid]);
        b.writeString(", " as u8*);
        b.writeDecimalI32(w);
        b.writeByte(41);
      }
      return;
    }
    if (op == SYNC_EXPR_SIG || op == SYNC_EXPR_PRE) {
      this.wSigName(b, this.exprA[eid]);
      return;
    }
    if (op == SYNC_EXPR_NOT) {
      b.writeString("(not " as u8*);
      this.wVhdlExpr(b, this.exprA[eid]);
      b.writeByte(41);
      return;
    }
    if (op == SYNC_EXPR_MUX) {
      b.writeString("(" as u8*);
      this.wVhdlExpr(b, this.exprB[eid]);
      b.writeString(" when " as u8*);
      this.wVhdlExpr(b, this.exprA[eid]);
      b.writeString(" = '1' else " as u8*);
      this.wVhdlExpr(b, this.exprC[eid]);
      b.writeByte(41);
      return;
    }
    if (op == SYNC_EXPR_SLICE) {
      this.wVhdlExpr(b, this.exprA[eid]);
      b.writeByte(40);
      b.writeDecimalI32(this.exprB[eid]);
      b.writeString(" downto " as u8*);
      b.writeDecimalI32(this.exprC[eid]);
      b.writeByte(41);
      return;
    }
    if (op == SYNC_EXPR_CONCAT) {
      b.writeByte(40);
      this.wVhdlExpr(b, this.exprA[eid]);
      b.writeString(" & " as u8*);
      this.wVhdlExpr(b, this.exprB[eid]);
      b.writeByte(41);
      return;
    }
    b.writeByte(40);
    this.wVhdlExpr(b, this.exprA[eid]);
    if (op == SYNC_EXPR_ADD) b.writeString(" + " as u8*);
    else if (op == SYNC_EXPR_SUB) b.writeString(" - " as u8*);
    else if (op == SYNC_EXPR_AND) b.writeString(" and " as u8*);
    else if (op == SYNC_EXPR_OR) b.writeString(" or " as u8*);
    else if (op == SYNC_EXPR_XOR) b.writeString(" xor " as u8*);
    else if (op == SYNC_EXPR_EQ) b.writeString(" = " as u8*);
    else if (op == SYNC_EXPR_LT) b.writeString(" < " as u8*);
    else if (op == SYNC_EXPR_SHL) b.writeString(" sll " as u8*);
    else if (op == SYNC_EXPR_LSHR) b.writeString(" srl " as u8*); }
    unsafe { this.wVhdlExpr(b, this.exprB[eid]); }
    b.writeByte(41);
  }

  emitVhdl(entNamePtr: usize, entNameLen: i32): ByteBuffer {
    let b = new ByteBuffer(1024);
    b.writeString("library ieee;\nuse ieee.std_logic_1164.all;\nuse ieee.numeric_std.all;\n\nentity " as u8*);
    unsafe { b.writeBytes(entNamePtr as u8*, entNameLen as isize); }
    b.writeString(" is\n  port (\n    clk : in std_logic;\n    rst : in std_logic" as u8*);
    for (let i = 0; i < this.sigCount; i += 1) {
      unsafe { let sk = this.sigKind[i];
      if (sk != SYNC_SIG_INPUT && sk != SYNC_SIG_OUTPUT) continue;
      b.writeString(";\n    " as u8*);
      this.wSigName(b, i);
      b.writeString((" : in " as u8*) if sk == SYNC_SIG_INPUT else (" : out " as u8*)); }
      unsafe { this.wVhdlType(b, this.sigWidth[i]); }
    }
    b.writeString("\n  );\nend entity;\n\narchitecture rtl of " as u8*);
    unsafe { b.writeBytes(entNamePtr as u8*, entNameLen as isize); }
    b.writeString(" is\n" as u8*);
    for (let i = 0; i < this.sigCount; i += 1) {
      unsafe { let sk = this.sigKind[i];
      if (sk == SYNC_SIG_REG || sk == SYNC_SIG_WIRE) {
        b.writeString("  signal " as u8*);
        this.wSigName(b, i);
        b.writeString(" : " as u8*);
        this.wVhdlType(b, this.sigWidth[i]);
        b.writeString(";\n" as u8*);
      } }
    }
    b.writeString("begin\n" as u8*);
    for (let i = 0; i < this.combCount; i += 1) {
      b.writeString("  " as u8*);
      unsafe { this.wSigName(b, this.combLhs[i]); }
      b.writeString(" <= " as u8*);
      unsafe { this.wVhdlExpr(b, this.combRhs[i]); }
      b.writeString(";\n" as u8*);
    }
    if (this.regNextCount > 0) {
      b.writeString("  process(clk)\n  begin\n    if rising_edge(clk) then\n      if rst = '1' then\n" as u8*);
      for (let i = 0; i < this.sigCount; i += 1) {
        unsafe { if (this.sigKind[i] == SYNC_SIG_REG) {
          b.writeString("        " as u8*);
          this.wSigName(b, i);
          b.writeString(" <= " as u8*);
          if (this.sigWidth[i] <= 1) {
            b.writeString(("'1'" as u8*) if this.sigInit[i] != 0 else ("'0'" as u8*));
          } else {
            b.writeString("to_unsigned(" as u8*);
            b.writeDecimalI32(this.sigInit[i]);
            b.writeString(", " as u8*);
            b.writeDecimalI32(this.sigWidth[i]);
            b.writeByte(41);
          }
          b.writeString(";\n" as u8*);
        } }
      }
      b.writeString("      else\n" as u8*);
      for (let i = 0; i < this.regNextCount; i += 1) {
        b.writeString("        " as u8*);
        unsafe { this.wSigName(b, this.regNextLhs[i]); }
        b.writeString(" <= " as u8*);
        unsafe { this.wVhdlExpr(b, this.regNextRhs[i]); }
        b.writeString(";\n" as u8*);
      }
      b.writeString("      end if;\n    end if;\n  end process;\n" as u8*);
    }
    b.writeString("end architecture;\n" as u8*);
    return b;
  }
}

// ─── 4. GR(1) Reactive Controller Synthesizer & fUML/RTC State Machine ───────

export class Gr1Game {
  numStates: i32;
  maxEnvMoves: i32;
  numAssumps: i32;
  numGoals: i32;
  initMask: u8*;
  safeMask: u8*;
  envJustice: u8*;
  sysJustice: u8*;
  envCount: i32*;
  transMask: u8*;

  constructor(numStates: i32, maxEnvMoves: i32, numAssumps: i32, numGoals: i32) {
    let n = numStates if numStates > 0 else 1;
    let me = maxEnvMoves if maxEnvMoves > 0 else 1;
    let na = numAssumps if numAssumps > 0 else 1;
    let ng = numGoals if numGoals > 0 else 1;
    this.numStates = n;
    this.maxEnvMoves = me;
    this.numAssumps = na;
    this.numGoals = ng;
    this.initMask = synAllocU8(n, 0);
    this.safeMask = synAllocU8(n, 1);
    this.envJustice = synAllocU8(na * n, 0);
    this.sysJustice = synAllocU8(ng * n, 0);
    this.envCount = synAllocI32(n, 0);
    this.transMask = synAllocU8(n * me * n, 0);
  }

  setInitial(q: i32): void {
    if (q >= 0 && q < this.numStates) unsafe { this.initMask[q] = 1u8; }
  }

  setSafe(q: i32, safe: bool): void {
    if (q >= 0 && q < this.numStates) unsafe { this.safeMask[q] = (1 if safe else 0) as u8; }
  }

  addMove(q: i32, envMove: i32, nextQ: i32): void {
    if (q < 0 || q >= this.numStates || envMove < 0 || envMove >= this.maxEnvMoves || nextQ < 0 || nextQ >= this.numStates) return;
    unsafe { if (envMove + 1 > this.envCount[q]) this.envCount[q] = envMove + 1; }
    unsafe { this.transMask[(q * this.maxEnvMoves + envMove) * this.numStates + nextQ] = 1u8; }
  }

  addEnvJustice(assumpIdx: i32, q: i32): void {
    if (assumpIdx >= 0 && assumpIdx < this.numAssumps && q >= 0 && q < this.numStates) {
      unsafe { this.envJustice[assumpIdx * this.numStates + q] = 1u8; }
    }
  }

  addSysJustice(goalIdx: i32, q: i32): void {
    if (goalIdx >= 0 && goalIdx < this.numGoals && q >= 0 && q < this.numStates) {
      unsafe { this.sysJustice[goalIdx * this.numStates + q] = 1u8; }
    }
  }
}

export class Gr1Result {
  realizable: bool;
  numStates: i32;
  numGoals: i32;
  maxEnvMoves: i32;
  iterations: i32;
  winMask: u8*;
  strategy: i32*;

  constructor(n: i32, ng: i32, me: i32) {
    this.realizable = false;
    this.numStates = n;
    this.numGoals = ng;
    this.maxEnvMoves = me;
    this.iterations = 0;
    this.winMask = synAllocU8(n, 0);
    this.strategy = synAllocI32(ng * n * me, -1);
  }

  getAction(goalIdx: i32, q: i32, envMove: i32): i32 {
    if (goalIdx < 0 || goalIdx >= this.numGoals || q < 0 || q >= this.numStates || envMove < 0 || envMove >= this.maxEnvMoves) return -1;
    unsafe { return this.strategy[(goalIdx * this.numStates + q) * this.maxEnvMoves + envMove]; }
  }
}

function gr1Cpre(spec: Gr1Game, target: u8*, out: u8*): void {
  let n = spec.numStates;
  let me = spec.maxEnvMoves;
  for (let q = 0; q < n; q += 1) {
    unsafe { out[q] = 0u8; }
    unsafe { if (spec.safeMask[q] == 0u8) continue; }
    unsafe { let ec = spec.envCount[q];
    if (ec <= 0) continue;
    let allOk = true;
    for (let e = 0; e < ec; e += 1) {
      let base = (q * me + e) * n;
      let hasWin = false;
      for (let nq = 0; nq < n; nq += 1) {
        if (spec.transMask[base + nq] != 0u8 && spec.safeMask[nq] != 0u8 && target[nq] != 0u8) {
          hasWin = true;
          break;
        }
      }
      if (!hasWin) { allOk = false; break; }
    }
    if (allOk) out[q] = 1u8; }
  }
}

function gr1Eq(a: u8*, b: u8*, n: i32): bool {
  for (let i = 0; i < n; i += 1) {
    unsafe { if (a[i] != b[i]) return false; }
  }
  return true;
}

export function synthesizeGr1(spec: Gr1Game): Gr1Result {
  let n = spec.numStates;
  let ng = spec.numGoals;
  let na = spec.numAssumps;
  let me = spec.maxEnvMoves;
  let res = new Gr1Result(n, ng, me);

  let sysJ = synAllocU8(ng * n, 0);
  for (let g = 0; g < ng; g += 1) {
    let any = false;
    for (let q = 0; q < n; q += 1) {
      unsafe { let v = spec.sysJustice[g * n + q];
      sysJ[g * n + q] = v;
      if (v != 0u8) any = true; }
    }
    if (!any) {
      for (let q = 0; q < n; q += 1) unsafe { sysJ[g * n + q] = 1u8; }
    }
  }
  let envJ = synAllocU8(na * n, 0);
  for (let a = 0; a < na; a += 1) {
    let any = false;
    for (let q = 0; q < n; q += 1) {
      unsafe { let v = spec.envJustice[a * n + q];
      envJ[a * n + q] = v;
      if (v != 0u8) any = true; }
    }
    if (!any) {
      for (let q = 0; q < n; q += 1) unsafe { envJ[a * n + q] = 1u8; }
    }
  }

  let Z = synAllocU8(n, 0);
  let Zprev = synAllocU8(n, 0);
  let cpreZ = synAllocU8(n, 0);
  let startSet = synAllocU8(n, 0);
  let Y = synAllocU8(n, 0);
  let Yprev = synAllocU8(n, 0);
  let cpreY = synAllocU8(n, 0);
  let nextY = synAllocU8(n, 0);
  let X = synAllocU8(n, 0);
  let Xprev = synAllocU8(n, 0);
  let cpreX = synAllocU8(n, 0);

  let maxRanks = n + 4;
  let yRank = synAllocI32(ng * n, maxRanks);
  for (let q = 0; q < n; q += 1) unsafe { Z[q] = spec.safeMask[q]; }

  let maxIters = n * ng + 10;
  let iter = 0;
  while (iter < maxIters) {
    iter += 1;
    for (let q = 0; q < n; q += 1) unsafe { Zprev[q] = Z[q]; }
    for (let i = 0; i < ng * n; i += 1) unsafe { yRank[i] = maxRanks; }

    for (let j = 0; j < ng; j += 1) {
      gr1Cpre(spec, Z, cpreZ);
      for (let q = 0; q < n; q += 1) {
        unsafe { startSet[q] = (1 if (sysJ[j * n + q] != 0u8 && cpreZ[q] != 0u8) else 0) as u8; }
        unsafe { Y[q] = 0u8; }
      }

      let rIdx = 0;
      while (rIdx < maxRanks) {
        for (let q = 0; q < n; q += 1) {
          unsafe { Yprev[q] = Y[q]; }
          unsafe { nextY[q] = 0u8; }
        }
        gr1Cpre(spec, Y, cpreY);

        for (let a = 0; a < na; a += 1) {
          for (let q = 0; q < n; q += 1) unsafe { X[q] = Z[q]; }
          let xIter = 0;
          while (xIter < maxRanks) {
            xIter += 1;
            for (let q = 0; q < n; q += 1) unsafe { Xprev[q] = X[q]; }
            gr1Cpre(spec, X, cpreX);
            for (let q = 0; q < n; q += 1) {
              unsafe { let inGoalOrY = startSet[q] != 0u8 || cpreY[q] != 0u8;
              let avoidEnv = envJ[a * n + q] == 0u8 && cpreX[q] != 0u8;
              X[q] = (1 if (Z[q] != 0u8 && (inGoalOrY || avoidEnv)) else 0) as u8; }
            }
            if (gr1Eq(X, Xprev, n)) break;
          }
          for (let q = 0; q < n; q += 1) {
            unsafe { if (X[q] != 0u8) nextY[q] = 1u8; }
          }
        }

        for (let q = 0; q < n; q += 1) {
          unsafe { Y[q] = nextY[q]; }
          unsafe { if (Y[q] != 0u8 && rIdx < yRank[j * n + q]) yRank[j * n + q] = rIdx; }
        }
        rIdx += 1;
        if (gr1Eq(Y, Yprev, n)) break;
      }

      for (let q = 0; q < n; q += 1) {
        unsafe { Z[q] = (1 if (Z[q] != 0u8 && Y[q] != 0u8) else 0) as u8; }
      }
    }
    if (gr1Eq(Z, Zprev, n)) break;
  }

  res.iterations = iter;
  for (let q = 0; q < n; q += 1) unsafe { res.winMask[q] = Z[q]; }

  let hasInit = false;
  let allWin = true;
  for (let q = 0; q < n; q += 1) {
    unsafe { if (spec.initMask[q] != 0u8) {
      hasInit = true;
      if (Z[q] == 0u8) { allWin = false; break; }
    } }
  }
  res.realizable = hasInit && allWin;

  if (res.realizable) {
    for (let g = 0; g < ng; g += 1) {
      for (let q = 0; q < n; q += 1) {
        unsafe { if (Z[q] == 0u8) continue; }
        unsafe { let ec = spec.envCount[q];
        for (let e = 0; e < ec; e += 1) {
          let base = (q * me + e) * n;
          let best = -1;
          let bestRank = maxRanks + 1;
          for (let nq = 0; nq < n; nq += 1) {
            if (spec.transMask[base + nq] == 0u8 || Z[nq] == 0u8) continue;
            if (sysJ[g * n + nq] != 0u8) {
              best = nq;
              break;
            }
            let rk = yRank[g * n + nq];
            if (rk < bestRank) {
              bestRank = rk;
              best = nq;
            }
          }
          res.strategy[(g * n + q) * me + e] = best;
        } }
      }
    }
  }
  return res;
}

// Deterministic fUML Run-to-Completion (RTC) event state machine
export class RtcStateMachine {
  tCount: i32;
  tCap: i32;
  tSrc: i32*;
  tEvt: i32*;
  tGuardMask: i32*;
  tDst: i32*;
  tAction: i32*;

  constructor(initCap: i32) {
    let c = initCap if initCap > 8 else 32;
    this.tCount = 0;
    this.tCap = c;
    this.tSrc = synAllocI32(c, -1);
    this.tEvt = synAllocI32(c, -1);
    this.tGuardMask = synAllocI32(c, 0);
    this.tDst = synAllocI32(c, -1);
    this.tAction = synAllocI32(c, -1);
  }

  addTransition(srcState: i32, eventId: i32, guardMask: i32, dstState: i32, actionId: i32): i32 {
    let id = this.tCount;
    if (id + 1 > this.tCap) {
      let nc = this.tCap * 2;
      this.tSrc = synGrowI32(this.tSrc, this.tCount, nc, -1);
      this.tEvt = synGrowI32(this.tEvt, this.tCount, nc, -1);
      this.tGuardMask = synGrowI32(this.tGuardMask, this.tCount, nc, 0);
      this.tDst = synGrowI32(this.tDst, this.tCount, nc, -1);
      this.tAction = synGrowI32(this.tAction, this.tCount, nc, -1);
      this.tCap = nc;
    }
    unsafe { this.tSrc[id] = srcState; }
    unsafe { this.tEvt[id] = eventId; }
    unsafe { this.tGuardMask[id] = guardMask; }
    unsafe { this.tDst[id] = dstState; }
    unsafe { this.tAction[id] = actionId; }
    this.tCount = id + 1;
    return id;
  }

  stepEvent(curState: i32, eventId: i32, guardFlags: i32, outAction: i32*): i32 {
    for (let i = 0; i < this.tCount; i += 1) {
      unsafe { if (this.tSrc[i] == curState && this.tEvt[i] == eventId) {
        let gm = this.tGuardMask[i];
        if ((guardFlags & gm) == gm) {
          outAction[0] = this.tAction[i];
          return this.tDst[i];
        }
      } }
    }
    unsafe { outAction[0] = -1; }
    return curState;
  }
}

// ─── 5. Compiled MIR REG_SYNC Kernel Lowerers ────────────────────────────────

function synConstI32(bld: MirBuilder, v: i32): i32 {
  return bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, v as i64, 0);
}

function synI32Slot(mod: MirModule, bld: MirBuilder): i32 {
  let ptrTy = mod.internPtrType(TY_MIR_I32, AS_STACK);
  return bld.appendInst0(MIR_OP_STACK_SLOT, ptrTy, 0, 4, 0 as i64, 0);
}

function synStSlot(bld: MirBuilder, slot: i32, v: i32): void {
  bld.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, slot, v);
}

function synLdSlot(bld: MirBuilder, slot: i32): i32 {
  return bld.appendInst1(MIR_OP_STACK_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, slot);
}

function synLdI32(bld: MirBuilder, basePtr: i32, idx: i32): i32 {
  let addr = bld.appendInst2(MIR_OP_INDEX_ADDR, TY_MIR_PTR_U8, 0, 4, 0 as i64, 0, basePtr, synConstI32(bld, idx));
  return bld.appendInst1(MIR_OP_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, addr);
}

function synStI32(bld: MirBuilder, basePtr: i32, idx: i32, val: i32): void {
  let addr = bld.appendInst2(MIR_OP_INDEX_ADDR, TY_MIR_PTR_U8, 0, 4, 0 as i64, 0, basePtr, synConstI32(bld, idx));
  bld.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, addr, val);
}

function synLdU8AsI32(bld: MirBuilder, basePtr: i32, byteIdx: i32): i32 {
  let addr = bld.appendInst2(MIR_OP_INDEX_ADDR, TY_MIR_PTR_U8, 0, 1, 0 as i64, 0, basePtr, synConstI32(bld, byteIdx));
  let b = bld.appendInst1(MIR_OP_LOAD, TY_MIR_U8, 0, 0, 0 as i64, 0, addr);
  return bld.appendInst1(MIR_OP_CAST, TY_MIR_I32, 0, CAST_ZEXT, 0 as i64, 0, b);
}

function synJmp(bld: MirBuilder, fromBlk: i32, targetBlk: i32): void {
  bld.setTermJmp(fromBlk, targetBlk, 0, 0);
}

function synBr(bld: MirBuilder, fromBlk: i32, cond: i32, thenBlk: i32, elseBlk: i32): void {
  bld.setTermBr(fromBlk, cond, thenBlk, 0, 0, elseBlk, 0, 0);
}

function synMakeSig(mod: MirModule, params: i32*, count: i32, retTy: i32, eff: i32): i32 {
  let s = mod.tyExtraUsed;
  for (let i = 0; i < count; i += 1) unsafe { mod.pushTypeExtra(params[i]); }
  return mod.internFnType(retTy, s, count, CC_DEFAULT, eff);
}

function synMaskVal(bld: MirBuilder, v: i32, width: i32): i32 {
  if (width >= 32) return v;
  return bld.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0, v, synConstI32(bld, bvMask32(width)));
}

function synEmitExpr(sync: SyncModule, bld: MirBuilder, eid: i32, sigSlots: i32*): i32 {
  if (eid < 0 || eid >= sync.exprCount) return synConstI32(bld, 0);
  unsafe { let op = sync.exprOp[eid];
  let w = sync.exprWidth[eid];
  if (op == SYNC_EXPR_CONST) return synConstI32(bld, sync.exprConst[eid] & bvMask32(w));
  if (op == SYNC_EXPR_SIG || op == SYNC_EXPR_PRE) return synLdSlot(bld, sigSlots[sync.exprA[eid]]);
  if (op == SYNC_EXPR_NOT) {
    let a = synEmitExpr(sync, bld, sync.exprA[eid], sigSlots);
    return synMaskVal(bld, bld.appendInst1(MIR_OP_BITNOT, TY_MIR_I32, 0, 0, 0 as i64, 0, a), w);
  }
  if (op == SYNC_EXPR_MUX) {
    let c = synEmitExpr(sync, bld, sync.exprA[eid], sigSlots);
    let cb = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_NE, 0 as i64, 0, c, synConstI32(bld, 0));
    let tv = synEmitExpr(sync, bld, sync.exprB[eid], sigSlots);
    let fv = synEmitExpr(sync, bld, sync.exprC[eid], sigSlots);
    return synMaskVal(bld, bld.appendInst3(MIR_OP_SELECT, TY_MIR_I32, 0, 0, 0 as i64, 0, cb, tv, fv), w);
  }
  if (op == SYNC_EXPR_SLICE) {
    let a = synEmitExpr(sync, bld, sync.exprA[eid], sigSlots);
    let lo = sync.exprC[eid];
    let sh = bld.appendInst2(MIR_OP_LSHR, TY_MIR_I32, 0, 0, 0 as i64, 0, a, synConstI32(bld, lo));
    return synMaskVal(bld, sh, w);
  }
  if (op == SYNC_EXPR_CONCAT) {
    let a = synEmitExpr(sync, bld, sync.exprA[eid], sigSlots);
    let b = synEmitExpr(sync, bld, sync.exprB[eid], sigSlots);
    let bw = sync.exprC[eid];
    let sa = bld.appendInst2(MIR_OP_SHL, TY_MIR_I32, 0, 0, 0 as i64, 0, a, synConstI32(bld, bw));
    let mb = synMaskVal(bld, b, bw);
    return synMaskVal(bld, bld.appendInst2(MIR_OP_OR, TY_MIR_I32, 0, 0, 0 as i64, 0, sa, mb), w);
  }
  let a = synEmitExpr(sync, bld, sync.exprA[eid], sigSlots);
  let b = synEmitExpr(sync, bld, sync.exprB[eid], sigSlots);
  if (op == SYNC_EXPR_ADD) return synMaskVal(bld, bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, a, b), w);
  if (op == SYNC_EXPR_SUB) return synMaskVal(bld, bld.appendInst2(MIR_OP_SUB, TY_MIR_I32, 0, 0, 0 as i64, 0, a, b), w);
  if (op == SYNC_EXPR_AND) return synMaskVal(bld, bld.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0, a, b), w);
  if (op == SYNC_EXPR_OR) return synMaskVal(bld, bld.appendInst2(MIR_OP_OR, TY_MIR_I32, 0, 0, 0 as i64, 0, a, b), w);
  if (op == SYNC_EXPR_XOR) return synMaskVal(bld, bld.appendInst2(MIR_OP_XOR, TY_MIR_I32, 0, 0, 0 as i64, 0, a, b), w);
  if (op == SYNC_EXPR_SHL) return synMaskVal(bld, bld.appendInst2(MIR_OP_SHL, TY_MIR_I32, 0, 0, 0 as i64, 0, a, b), w);
  if (op == SYNC_EXPR_LSHR) return synMaskVal(bld, bld.appendInst2(MIR_OP_LSHR, TY_MIR_I32, 0, 0, 0 as i64, 0, a, b), w);
  if (op == SYNC_EXPR_EQ) {
    let cb = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_EQ, 0 as i64, 0, a, b);
    return bld.appendInst3(MIR_OP_SELECT, TY_MIR_I32, 0, 0, 0 as i64, 0, cb, synConstI32(bld, 1), synConstI32(bld, 0));
  }
  if (op == SYNC_EXPR_LT) {
    let cb = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, a, b);
    return bld.appendInst3(MIR_OP_SELECT, TY_MIR_I32, 0, 0, 0 as i64, 0, cb, synConstI32(bld, 1), synConstI32(bld, 0));
  } }
  return synConstI32(bld, 0);
}

// 5.1: Cycle-accurate synchronous circuit stepper: (statePtr, inPtr, outPtr, rst) -> 0
// Returns null if a combinational cycle is detected.
export function mirLowerSyncCycleStepper(
  mod: MirModule, sync: SyncModule, namePtr: usize, nameLen: i32
): MirFunc? {
  let topo = synAllocI32(sync.combCount + 1, 0);
  let topoCnt = sync.computeCombTopoOrder(topo);
  if (topoCnt < 0) return null;

  let pt = synAllocI32(4, TY_MIR_PTR_U8);
  unsafe { pt[3] = TY_MIR_I32; }
  let eff = EFF_MEM_READ | EFF_MEM_WRITE;
  let sig = synMakeSig(mod, pt, 4, TY_MIR_I32, eff);
  let fn = new MirFunc(-1, namePtr, nameLen, sig, TY_MIR_I32, LINK_EXPORT, CC_DEFAULT, eff);
  let bld = new MirBuilder(mod, fn);
  let reg = bld.addRegion(REG_SYNC, -1, eff, UNIF_WORKGROUP, 0);

  let bbEntry = bld.addBlock(reg);
  let statePtr = bld.addFuncParam(TY_MIR_PTR_U8);
  let inPtr = bld.addFuncParam(TY_MIR_PTR_U8);
  let outPtr = bld.addFuncParam(TY_MIR_PTR_U8);
  let rst = bld.addFuncParam(TY_MIR_I32);

  let sigSlots = synAllocI32(sync.sigCount + 1, -1);
  for (let i = 0; i < sync.sigCount; i += 1) {
    unsafe { sigSlots[i] = synI32Slot(mod, bld); }
  }
  let inIdx = 0;
  for (let i = 0; i < sync.sigCount; i += 1) {
    unsafe { if (sync.sigKind[i] == SYNC_SIG_INPUT) {
      let raw = synLdI32(bld, inPtr, inIdx);
      synStSlot(bld, sigSlots[i], synMaskVal(bld, raw, sync.sigWidth[i]));
      inIdx += 1;
    } else {
      synStSlot(bld, sigSlots[i], synConstI32(bld, 0));
    } }
  }

  let bbReset = bld.addBlock(reg);
  let bbTick = bld.addBlock(reg);
  let bbCombOut = bld.addBlock(reg);

  bld.positionAtBlock(bbEntry);
  let isRst = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_NE, 0 as i64, 0, rst, synConstI32(bld, 0));
  synBr(bld, bbEntry, isRst, bbReset, bbTick);

  // Reset: initialize all registers to initVal
  bld.positionAtBlock(bbReset);
  let rIdx = 0;
  for (let i = 0; i < sync.sigCount; i += 1) {
    unsafe { if (sync.sigKind[i] == SYNC_SIG_REG) {
      let iv = synConstI32(bld, sync.sigInit[i]);
      synStSlot(bld, sigSlots[i], iv);
      synStI32(bld, statePtr, rIdx, iv);
      rIdx += 1;
    } }
  }
  synJmp(bld, bbReset, bbCombOut);

  // Tick: load current regs, eval comb in topo order, compute next regs without WAR hazards, update
  bld.positionAtBlock(bbTick);
  let regSlotOfSig = synAllocI32(sync.sigCount + 1, -1);
  let rc = 0;
  for (let i = 0; i < sync.sigCount; i += 1) {
    unsafe { if (sync.sigKind[i] == SYNC_SIG_REG) {
      regSlotOfSig[i] = rc;
      let cur = synLdI32(bld, statePtr, rc);
      synStSlot(bld, sigSlots[i], synMaskVal(bld, cur, sync.sigWidth[i]));
      rc += 1;
    } }
  }
  for (let ti = 0; ti < topoCnt; ti += 1) {
    unsafe { let ai = topo[ti];
    let lhs = sync.combLhs[ai];
    let ev = synEmitExpr(sync, bld, sync.combRhs[ai], sigSlots);
    synStSlot(bld, sigSlots[lhs], synMaskVal(bld, ev, sync.sigWidth[lhs])); }
  }
  let nextVals = synAllocI32(sync.regNextCount + 1, -1);
  for (let ni = 0; ni < sync.regNextCount; ni += 1) {
    unsafe { let rs = sync.regNextLhs[ni];
    nextVals[ni] = synMaskVal(bld, synEmitExpr(sync, bld, sync.regNextRhs[ni], sigSlots), sync.sigWidth[rs]); }
  }
  for (let ni = 0; ni < sync.regNextCount; ni += 1) {
    unsafe { let rs = sync.regNextLhs[ni];
    synStSlot(bld, sigSlots[rs], nextVals[ni]);
    synStI32(bld, statePtr, regSlotOfSig[rs], nextVals[ni]); }
  }
  synJmp(bld, bbTick, bbCombOut);

  // Post-edge combinational evaluation + write outputs
  bld.positionAtBlock(bbCombOut);
  for (let ti = 0; ti < topoCnt; ti += 1) {
    unsafe { let ai = topo[ti];
    let lhs = sync.combLhs[ai];
    let ev = synEmitExpr(sync, bld, sync.combRhs[ai], sigSlots);
    synStSlot(bld, sigSlots[lhs], synMaskVal(bld, ev, sync.sigWidth[lhs])); }
  }
  let outIdx = 0;
  for (let i = 0; i < sync.sigCount; i += 1) {
    unsafe { if (sync.sigKind[i] == SYNC_SIG_OUTPUT) {
      synStI32(bld, outPtr, outIdx, synLdSlot(bld, sigSlots[i]));
      outIdx += 1;
    } }
  }
  bld.setTermRet(bbCombOut, synConstI32(bld, 0));

  mirAnalyzeFunc(fn);
  computeFuncCanonicalHash(mod, fn);
  mod.addFunc(fn);
  return fn;
}

// 5.2: Unrolled zero-copy packed bitstream decoder: (bufPtr, outFieldsPtr) -> fieldCount
export function mirLowerBitCodecDecode(
  mod: MirModule, schema: BitCodecSchema, namePtr: usize, nameLen: i32
): MirFunc {
  let pt = synAllocI32(2, TY_MIR_PTR_U8);
  let eff = EFF_MEM_READ | EFF_MEM_WRITE;
  let sig = synMakeSig(mod, pt, 2, TY_MIR_I32, eff);
  let fn = new MirFunc(-1, namePtr, nameLen, sig, TY_MIR_I32, LINK_EXPORT, CC_DEFAULT, eff);
  let bld = new MirBuilder(mod, fn);
  let reg = bld.addRegion(REG_SYNC, -1, eff, UNIF_WORKGROUP, 0);

  let bb = bld.addBlock(reg);
  let bufPtr = bld.addFuncParam(TY_MIR_PTR_U8);
  let outPtr = bld.addFuncParam(TY_MIR_PTR_U8);

  for (let fi = 0; fi < schema.fieldCount; fi += 1) {
    unsafe { let bitOff = schema.fBitOff[fi];
    let width = schema.fBitWidth[fi];
    let be = schema.fBigEndian[fi] != 0;
    let acc = synConstI32(bld, 0);
    for (let k = 0; k < width; k += 1) {
      let absBit = bitOff + k;
      let bIdx = absBit >> 3;
      let bShift = (7 - (absBit & 7)) if be else (absBit & 7);
      let byteV = synLdU8AsI32(bld, bufPtr, bIdx);
      let sh = bld.appendInst2(MIR_OP_LSHR, TY_MIR_I32, 0, 0, 0 as i64, 0, byteV, synConstI32(bld, bShift));
      let bit = bld.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0, sh, synConstI32(bld, 1));
      if (be) {
        let shifted = bld.appendInst2(MIR_OP_SHL, TY_MIR_I32, 0, 0, 0 as i64, 0, acc, synConstI32(bld, 1));
        acc = bld.appendInst2(MIR_OP_OR, TY_MIR_I32, 0, 0, 0 as i64, 0, shifted, bit);
      } else {
        let placed = bld.appendInst2(MIR_OP_SHL, TY_MIR_I32, 0, 0, 0 as i64, 0, bit, synConstI32(bld, k));
        acc = bld.appendInst2(MIR_OP_OR, TY_MIR_I32, 0, 0, 0 as i64, 0, acc, placed);
      }
    }
    if (schema.fSigned[fi] != 0 && width > 0 && width < 32) {
      let sh = synConstI32(bld, 32 - width);
      let up = bld.appendInst2(MIR_OP_SHL, TY_MIR_I32, 0, 0, 0 as i64, 0, acc, sh);
      acc = bld.appendInst2(MIR_OP_ASHR, TY_MIR_I32, 0, 0, 0 as i64, 0, up, sh);
    }
    synStI32(bld, outPtr, fi, acc); }
  }
  bld.setTermRet(bb, synConstI32(bld, schema.fieldCount));

  mirAnalyzeFunc(fn);
  computeFuncCanonicalHash(mod, fn);
  mod.addFunc(fn);
  return fn;
}

// 5.3: Compiled IEEE-1364 4-state Logic4 ALU: (op, aVal, aUnk, bVal, bUnk, width, outPtr) -> hasUnk
export function mirLowerLogic4Alu(mod: MirModule, namePtr: usize, nameLen: i32): MirFunc {
  let pt = synAllocI32(7, TY_MIR_I32);
  unsafe { pt[6] = TY_MIR_PTR_U8; }
  let eff = EFF_MEM_READ | EFF_MEM_WRITE;
  let sig = synMakeSig(mod, pt, 7, TY_MIR_I32, eff);
  let fn = new MirFunc(-1, namePtr, nameLen, sig, TY_MIR_I32, LINK_EXPORT, CC_DEFAULT, eff);
  let bld = new MirBuilder(mod, fn);
  let reg = bld.addRegion(REG_SYNC, -1, eff, UNIF_WORKGROUP, 0);

  let bbEntry = bld.addBlock(reg);
  let op = bld.addFuncParam(TY_MIR_I32);
  let aVal = bld.addFuncParam(TY_MIR_I32);
  let aUnk = bld.addFuncParam(TY_MIR_I32);
  let bVal = bld.addFuncParam(TY_MIR_I32);
  let bUnk = bld.addFuncParam(TY_MIR_I32);
  let width = bld.addFuncParam(TY_MIR_I32);
  let outPtr = bld.addFuncParam(TY_MIR_PTR_U8);

  let mSlot = synI32Slot(mod, bld);
  let rvSlot = synI32Slot(mod, bld);
  let ruSlot = synI32Slot(mod, bld);
  synStSlot(bld, rvSlot, synConstI32(bld, 0));
  synStSlot(bld, ruSlot, synConstI32(bld, 0));

  let bbMaskWide = bld.addBlock(reg);
  let bbMaskNarrow = bld.addBlock(reg);
  let bbDispatch0 = bld.addBlock(reg);
  let bbNot = bld.addBlock(reg);
  let bbDispatch1 = bld.addBlock(reg);
  let bbAnd = bld.addBlock(reg);
  let bbDispatch2 = bld.addBlock(reg);
  let bbOr = bld.addBlock(reg);
  let bbDispatch3 = bld.addBlock(reg);
  let bbXor = bld.addBlock(reg);
  let bbResolve = bld.addBlock(reg);
  let bbExit = bld.addBlock(reg);

  bld.positionAtBlock(bbEntry);
  let wide = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SGE, 0 as i64, 0, width, synConstI32(bld, 32));
  synBr(bld, bbEntry, wide, bbMaskWide, bbMaskNarrow);

  bld.positionAtBlock(bbMaskWide);
  synStSlot(bld, mSlot, synConstI32(bld, -1));
  synJmp(bld, bbMaskWide, bbDispatch0);

  bld.positionAtBlock(bbMaskNarrow);
  let mw = bld.appendInst2(MIR_OP_SUB, TY_MIR_I32, 0, 0, 0 as i64, 0, bld.appendInst2(MIR_OP_SHL, TY_MIR_I32, 0, 0, 0 as i64, 0, synConstI32(bld, 1), width), synConstI32(bld, 1));
  synStSlot(bld, mSlot, mw);
  synJmp(bld, bbMaskNarrow, bbDispatch0);

  bld.positionAtBlock(bbDispatch0);
  let eq0 = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_EQ, 0 as i64, 0, op, synConstI32(bld, LOGIC4_OP_NOT));
  synBr(bld, bbDispatch0, eq0, bbNot, bbDispatch1);

  bld.positionAtBlock(bbNot);
  let m0 = synLdSlot(bld, mSlot);
  let na = bld.appendInst1(MIR_OP_BITNOT, TY_MIR_I32, 0, 0, 0 as i64, 0, aVal);
  let nau = bld.appendInst1(MIR_OP_BITNOT, TY_MIR_I32, 0, 0, 0 as i64, 0, aUnk);
  synStSlot(bld, rvSlot, bld.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0, bld.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0, na, nau), m0));
  synStSlot(bld, ruSlot, bld.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0, aUnk, m0));
  synJmp(bld, bbNot, bbExit);

  bld.positionAtBlock(bbDispatch1);
  let eq1 = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_EQ, 0 as i64, 0, op, synConstI32(bld, LOGIC4_OP_AND));
  synBr(bld, bbDispatch1, eq1, bbAnd, bbDispatch2);

  bld.positionAtBlock(bbAnd);
  let m1 = synLdSlot(bld, mSlot);
  let aZero = bld.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0, bld.appendInst1(MIR_OP_BITNOT, TY_MIR_I32, 0, 0, 0 as i64, 0, aVal), bld.appendInst1(MIR_OP_BITNOT, TY_MIR_I32, 0, 0, 0 as i64, 0, aUnk));
  let bZero = bld.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0, bld.appendInst1(MIR_OP_BITNOT, TY_MIR_I32, 0, 0, 0 as i64, 0, bVal), bld.appendInst1(MIR_OP_BITNOT, TY_MIR_I32, 0, 0, 0 as i64, 0, bUnk));
  let defZ = bld.appendInst2(MIR_OP_OR, TY_MIR_I32, 0, 0, 0 as i64, 0, aZero, bZero);
  let defO = bld.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0,
    bld.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0, aVal, bld.appendInst1(MIR_OP_BITNOT, TY_MIR_I32, 0, 0, 0 as i64, 0, aUnk)),
    bld.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0, bVal, bld.appendInst1(MIR_OP_BITNOT, TY_MIR_I32, 0, 0, 0 as i64, 0, bUnk)));
  synStSlot(bld, rvSlot, bld.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0, defO, m1));
  synStSlot(bld, ruSlot, bld.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0, bld.appendInst1(MIR_OP_BITNOT, TY_MIR_I32, 0, 0, 0 as i64, 0, bld.appendInst2(MIR_OP_OR, TY_MIR_I32, 0, 0, 0 as i64, 0, defZ, defO)), m1));
  synJmp(bld, bbAnd, bbExit);

  bld.positionAtBlock(bbDispatch2);
  let eq2 = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_EQ, 0 as i64, 0, op, synConstI32(bld, LOGIC4_OP_OR));
  synBr(bld, bbDispatch2, eq2, bbOr, bbDispatch3);

  bld.positionAtBlock(bbOr);
  let m2 = synLdSlot(bld, mSlot);
  let defO2 = bld.appendInst2(MIR_OP_OR, TY_MIR_I32, 0, 0, 0 as i64, 0,
    bld.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0, aVal, bld.appendInst1(MIR_OP_BITNOT, TY_MIR_I32, 0, 0, 0 as i64, 0, aUnk)),
    bld.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0, bVal, bld.appendInst1(MIR_OP_BITNOT, TY_MIR_I32, 0, 0, 0 as i64, 0, bUnk)));
  let defZ2 = bld.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0,
    bld.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0, bld.appendInst1(MIR_OP_BITNOT, TY_MIR_I32, 0, 0, 0 as i64, 0, aVal), bld.appendInst1(MIR_OP_BITNOT, TY_MIR_I32, 0, 0, 0 as i64, 0, aUnk)),
    bld.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0, bld.appendInst1(MIR_OP_BITNOT, TY_MIR_I32, 0, 0, 0 as i64, 0, bVal), bld.appendInst1(MIR_OP_BITNOT, TY_MIR_I32, 0, 0, 0 as i64, 0, bUnk)));
  synStSlot(bld, rvSlot, bld.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0, defO2, m2));
  synStSlot(bld, ruSlot, bld.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0, bld.appendInst1(MIR_OP_BITNOT, TY_MIR_I32, 0, 0, 0 as i64, 0, bld.appendInst2(MIR_OP_OR, TY_MIR_I32, 0, 0, 0 as i64, 0, defO2, defZ2)), m2));
  synJmp(bld, bbOr, bbExit);

  bld.positionAtBlock(bbDispatch3);
  let eq3 = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_EQ, 0 as i64, 0, op, synConstI32(bld, LOGIC4_OP_XOR));
  synBr(bld, bbDispatch3, eq3, bbXor, bbResolve);

  bld.positionAtBlock(bbXor);
  let m3 = synLdSlot(bld, mSlot);
  let ux = bld.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0, bld.appendInst2(MIR_OP_OR, TY_MIR_I32, 0, 0, 0 as i64, 0, aUnk, bUnk), m3);
  let vx = bld.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0,
    bld.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0, bld.appendInst2(MIR_OP_XOR, TY_MIR_I32, 0, 0, 0 as i64, 0, aVal, bVal), bld.appendInst1(MIR_OP_BITNOT, TY_MIR_I32, 0, 0, 0 as i64, 0, ux)),
    m3);
  synStSlot(bld, rvSlot, vx);
  synStSlot(bld, ruSlot, ux);
  synJmp(bld, bbXor, bbExit);

  bld.positionAtBlock(bbResolve);
  let m4 = synLdSlot(bld, mSlot);
  let aZ = bld.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0, aVal, aUnk);
  let bZ = bld.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0, bVal, bUnk);
  let aX = bld.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0, bld.appendInst1(MIR_OP_BITNOT, TY_MIR_I32, 0, 0, 0 as i64, 0, aVal), aUnk);
  let bX = bld.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0, bld.appendInst1(MIR_OP_BITNOT, TY_MIR_I32, 0, 0, 0 as i64, 0, bVal), bUnk);
  let bothZ = bld.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0, aZ, bZ);
  let aDef = bld.appendInst1(MIR_OP_BITNOT, TY_MIR_I32, 0, 0, 0 as i64, 0, aUnk);
  let bDef = bld.appendInst1(MIR_OP_BITNOT, TY_MIR_I32, 0, 0, 0 as i64, 0, bUnk);
  let conflict = bld.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0,
    bld.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0, aDef, bDef),
    bld.appendInst2(MIR_OP_XOR, TY_MIR_I32, 0, 0, 0 as i64, 0, aVal, bVal));
  let resX = bld.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0,
    bld.appendInst2(MIR_OP_OR, TY_MIR_I32, 0, 0, 0 as i64, 0, bld.appendInst2(MIR_OP_OR, TY_MIR_I32, 0, 0, 0 as i64, 0, aX, bX), conflict),
    m4);
  let t1 = bld.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0, bld.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0, aZ, bDef), bVal);
  let t2 = bld.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0, bld.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0, bZ, aDef), aVal);
  let t3 = bld.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0, bld.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0, aDef, bDef), bld.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0, aVal, bVal));
  let defOne4 = bld.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0,
    bld.appendInst2(MIR_OP_OR, TY_MIR_I32, 0, 0, 0 as i64, 0, bld.appendInst2(MIR_OP_OR, TY_MIR_I32, 0, 0, 0 as i64, 0, t1, t2), t3),
    bld.appendInst1(MIR_OP_BITNOT, TY_MIR_I32, 0, 0, 0 as i64, 0, resX));
  synStSlot(bld, rvSlot, bld.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0, bld.appendInst2(MIR_OP_OR, TY_MIR_I32, 0, 0, 0 as i64, 0, defOne4, bothZ), m4));
  synStSlot(bld, ruSlot, bld.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0, bld.appendInst2(MIR_OP_OR, TY_MIR_I32, 0, 0, 0 as i64, 0, resX, bothZ), m4));
  synJmp(bld, bbResolve, bbExit);

  bld.positionAtBlock(bbExit);
  let rv = synLdSlot(bld, rvSlot);
  let ru = synLdSlot(bld, ruSlot);
  synStI32(bld, outPtr, 0, rv);
  synStI32(bld, outPtr, 1, ru);
  let hasU = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_NE, 0 as i64, 0, ru, synConstI32(bld, 0));
  let retV = bld.appendInst3(MIR_OP_SELECT, TY_MIR_I32, 0, 0, 0 as i64, 0, hasU, synConstI32(bld, 1), synConstI32(bld, 0));
  bld.setTermRet(bbExit, retV);

  mirAnalyzeFunc(fn);
  computeFuncCanonicalHash(mod, fn);
  mod.addFunc(fn);
  return fn;
}

// 5.4: Compiled GR(1) Mealy controller lookup: (goalIdx, state, envMove) -> nextState (-1 if OOB)
export function mirLowerGr1Controller(
  mod: MirModule, res: Gr1Result, namePtr: usize, nameLen: i32
): MirFunc {
  let totalElems = res.numGoals * res.numStates * res.maxEnvMoves;
  let byteLen = totalElems * 4;
  let baseOff = mod.dataLen if mod.dataLen >= 1024 else 1024;
  let alignedOff = (baseOff + 7) & -8;
  mod.addStringWithOffset(res.strategy as usize, byteLen, alignedOff);

  let pt = synAllocI32(3, TY_MIR_I32);
  let eff = EFF_MEM_READ;
  let sig = synMakeSig(mod, pt, 3, TY_MIR_I32, eff);
  let fn = new MirFunc(-1, namePtr, nameLen, sig, TY_MIR_I32, LINK_EXPORT, CC_DEFAULT, eff);
  let bld = new MirBuilder(mod, fn);
  let reg = bld.addRegion(REG_SYNC, -1, eff, UNIF_WORKGROUP, 0);

  let bbEntry = bld.addBlock(reg);
  let goalIdx = bld.addFuncParam(TY_MIR_I32);
  let state = bld.addFuncParam(TY_MIR_I32);
  let envMove = bld.addFuncParam(TY_MIR_I32);
  let bbGHi = bld.addBlock(reg);
  let bbSLo = bld.addBlock(reg);
  let bbSHi = bld.addBlock(reg);
  let bbELo = bld.addBlock(reg);
  let bbEHi = bld.addBlock(reg);
  let bbLoad = bld.addBlock(reg);
  let bbNeg1 = bld.addBlock(reg);

  bld.positionAtBlock(bbEntry);
  synBr(bld, bbEntry, bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SGE, 0 as i64, 0, goalIdx, synConstI32(bld, 0)), bbGHi, bbNeg1);
  bld.positionAtBlock(bbGHi);
  synBr(bld, bbGHi, bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, goalIdx, synConstI32(bld, res.numGoals)), bbSLo, bbNeg1);
  bld.positionAtBlock(bbSLo);
  synBr(bld, bbSLo, bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SGE, 0 as i64, 0, state, synConstI32(bld, 0)), bbSHi, bbNeg1);
  bld.positionAtBlock(bbSHi);
  synBr(bld, bbSHi, bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, state, synConstI32(bld, res.numStates)), bbELo, bbNeg1);
  bld.positionAtBlock(bbELo);
  synBr(bld, bbELo, bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SGE, 0 as i64, 0, envMove, synConstI32(bld, 0)), bbEHi, bbNeg1);
  bld.positionAtBlock(bbEHi);
  synBr(bld, bbEHi, bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, envMove, synConstI32(bld, res.maxEnvMoves)), bbLoad, bbNeg1);

  bld.positionAtBlock(bbLoad);
  let row = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0,
    bld.appendInst2(MIR_OP_MUL, TY_MIR_I32, 0, 0, 0 as i64, 0, goalIdx, synConstI32(bld, res.numStates)),
    state);
  let idx = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0,
    bld.appendInst2(MIR_OP_MUL, TY_MIR_I32, 0, 0, 0 as i64, 0, row, synConstI32(bld, res.maxEnvMoves)),
    envMove);
  let base = bld.appendInst0(MIR_OP_STR_ADDR, TY_MIR_PTR_U8, 0, 0, alignedOff as i64, 0);
  let addr = bld.appendInst2(MIR_OP_INDEX_ADDR, TY_MIR_PTR_U8, 0, 4, 0 as i64, 0, base, idx);
  let val = bld.appendInst1(MIR_OP_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, addr);
  bld.setTermRet(bbLoad, val);

  bld.positionAtBlock(bbNeg1);
  bld.setTermRet(bbNeg1, synConstI32(bld, -1));

  mirAnalyzeFunc(fn);
  computeFuncCanonicalHash(mod, fn);
  mod.addFunc(fn);
  return fn;
}
