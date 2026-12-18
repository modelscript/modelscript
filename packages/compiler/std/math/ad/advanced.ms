// SPDX-License-Identifier: AGPL-3.0-or-later
// Advanced Automatic Differentiation, Event Relaxation, Symbolic Isolation, & Fused Kernel Compiler.
// Ported from packages/runtime/src/autodiff/{wasm-adjoint-synthesizer,wasm_event_relaxer,wasm_isolation,fused_kernel}.ts.

import { stdAlloc } from "../../alloc/arena";
import { ScratchPool, ScratchScope, scratchPoolNew, scratchScope } from "../../alloc/scratch-pool";
import {
  DB_EQ_INITIAL,
  DB_EQ_SIMPLE,
  DB_EXPR_BIN,
  DB_EXPR_BOOL,
  DB_EXPR_CALL,
  DB_EXPR_DER,
  DB_EXPR_IF,
  DB_EXPR_INT,
  DB_EXPR_NEG,
  DB_EXPR_REAL,
  DB_EXPR_VAR,
  DB_OP_ADD,
  DB_OP_DIV,
  DB_OP_EQ,
  DB_OP_GE,
  DB_OP_GT,
  DB_OP_LE,
  DB_OP_LT,
  DB_OP_MUL,
  DB_OP_NE,
  DB_OP_POW,
  DB_OP_SUB,
  DaeBinOp,
  DaeBuilder,
  DaeEqRec,
  DaeExprRec,
  DaeVarRec,
  EqId,
  ExprId,
  VarId,
} from "../../dae/dae-builder";
import { FacetCallTag, dbExprCall1, dbExprCall2 } from "../../dae/facets";
import { StdBuf, stdBufByte, stdBufDataPtr, stdBufI32, stdBufLen, stdBufNew, stdBufSlice, stdBufStr } from "../../text/buf";
import {
  cosF64,
  expF64,
  fabs,
  fmax,
  fmin,
  logF64,
  powF64,
  sinF64,
  sqrtF64,
  tanF64,
  tanhF64,
} from "../elementary";
import { AdTape, TapeOp } from "../sparse-hessian";

// ============================================================================
// 1. WASM Bytecode Reverse-Mode Adjoint Synthesizer (wasm-enzyme)
// ============================================================================

export newtype WasmInstId = i32;
export newtype WasmLocalId = i32;
export newtype ExecBlockId = i32;
export newtype FusedInstId = i32;

export enum WasmOp {
  WasmNop = 0x01,
  Block = 0x02,
  Loop = 0x03,
  If = 0x04,
  Else = 0x05,
  End = 0x0b,
  Br = 0x0c,
  BrIf = 0x0d,
  Return = 0x0f,
  Call = 0x10,
  Select = 0x1b,
  LocalGet = 0x20,
  LocalSet = 0x21,
  LocalTee = 0x22,
  I32Load = 0x28,
  F64Load = 0x2b,
  I32Store = 0x36,
  F64Store = 0x39,
  I32Const = 0x41,
  F64Const = 0x44,
  I32Eqz = 0x45,
  I32Eq = 0x46,
  I32Ne = 0x47,
  I32LtS = 0x48,
  I32GtS = 0x4a,
  I32LeS = 0x4c,
  I32GeS = 0x4e,
  F64Eq = 0x61,
  F64Ne = 0x62,
  F64Lt = 0x63,
  F64Gt = 0x64,
  F64Le = 0x65,
  F64Ge = 0x66,
  I32Add = 0x6a,
  I32Sub = 0x6b,
  I32Mul = 0x6c,
  F64Abs = 0x99,
  F64Neg = 0x9a,
  F64Sqrt = 0x9f,
  F64Add = 0xa0,
  F64Sub = 0xa1,
  F64Mul = 0xa2,
  F64Div = 0xa3
}

export enum WasmValType {
  I32 = 0x7f,
  F64 = 0x7c,
  Void = 0x40
}

// SoA WASM Function IR for forward + synthesized reverse adjoint bytecode
export struct WasmFuncIR {
  paramCount: i32;
  localCount: i32;
  resultCount: i32;
  paramTypes: ptr<i32>;
  localTypes: ptr<i32>;

  instCount: i32;
  instCap: i32;
  opcodes: ptr<i32>;
  immI32: ptr<i32>;
  immI32B: ptr<i32>;
  immF64: ptr<f64>;

  create(paramCount: i32, localCount: i32, resultCount: i32): ptr<WasmFuncIR> {
    let pCap: i32 = paramCount if paramCount > 0 else 1;
    let lCap: i32 = localCount if localCount > 0 else 1;
    let f: ptr<WasmFuncIR> = stdAlloc(sizeof(WasmFuncIR) as i32) as ptr<WasmFuncIR>;
    f.paramCount = paramCount;
    f.localCount = localCount;
    f.resultCount = resultCount;
    f.paramTypes = stdAlloc(pCap * 4) as ptr<i32>;
    f.localTypes = stdAlloc(lCap * 4) as ptr<i32>;
    for (let i: i32 = 0; i < pCap; i += 1) f.paramTypes[i] = WasmValType.F64 as i32;
    for (let i: i32 = 0; i < lCap; i += 1) f.localTypes[i] = WasmValType.F64 as i32;

    f.instCount = 0;
    f.instCap = 64;
    f.opcodes = stdAlloc(f.instCap * 4) as ptr<i32>;
    f.immI32 = stdAlloc(f.instCap * 4) as ptr<i32>;
    f.immI32B = stdAlloc(f.instCap * 4) as ptr<i32>;
    f.immF64 = stdAlloc(f.instCap * 8) as ptr<f64>;
    return f;
  }

  pushInst(op: WasmOp, a: i32, b: i32, fv: f64): WasmInstId {
    if (this.instCount >= this.instCap) {
      let nc: i32 = this.instCap * 2;
      let no: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let na: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nb: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nf: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      for (let i: i32 = 0; i < this.instCount; i += 1) {
        no[i] = this.opcodes[i];
        na[i] = this.immI32[i];
        nb[i] = this.immI32B[i];
        nf[i] = this.immF64[i];
      }
      this.opcodes = no;
      this.immI32 = na;
      this.immI32B = nb;
      this.immF64 = nf;
      this.instCap = nc;
    }
    let id: i32 = this.instCount;
    this.opcodes[id] = op as i32;
    this.immI32[id] = a;
    this.immI32B[id] = b;
    this.immF64[id] = fv;
    this.instCount = id + 1;
    return id as WasmInstId;
  }

  emitOp(op: WasmOp): WasmInstId {
    return this.pushInst(op, 0, 0, 0.0);
  }

  emitLocal(op: WasmOp, localIdx: i32): WasmInstId {
    return this.pushInst(op, localIdx, 0, 0.0);
  }

  emitF64Const(val: f64): WasmInstId {
    return this.pushInst(WasmOp.F64Const, 0, 0, val);
  }

  emitI32Const(val: i32): WasmInstId {
    return this.pushInst(WasmOp.I32Const, val, 0, 0.0);
  }

  emitMem(op: WasmOp, align: i32, offset: i32): WasmInstId {
    return this.pushInst(op, align, offset, 0.0);
  }
}

function lebPushU32(buf: usize, val: u32): void {
  let v: u32 = val;
  while (true) {
    let b: u32 = v & (0x7f as u32);
    v = v >> (7u32);
    if (v != (0u32)) {
      stdBufByte(buf, (b | (0x80 as u32)) as i32);
    } else {
      stdBufByte(buf, b as i32);
      break;
    }
  }
}

function lebPushS32(buf: usize, val: i32): void {
  let v: i32 = val;
  let more: bool = true;
  while (more) {
    let b: i32 = v & 0x7f;
    v = v >> 7;
    if ((v == 0 && (b & 0x40) == 0) || (v == -1 && (b & 0x40) != 0)) {
      more = false;
    } else {
      b = b | 0x80;
    }
    stdBufByte(buf, b);
  }
}

function emitSectionHeader(outBuf: usize, sectionId: i32, bodyBuf: usize): void {
  stdBufByte(outBuf, sectionId);
  let blen: i32 = stdBufLen(bodyBuf);
  lebPushU32(outBuf, blen as u32);
  stdBufSlice(outBuf, stdBufDataPtr(bodyBuf), blen);
}

// Primal value stack slot recorded during forward execution for reverse-mode adjoint synthesis
struct SynthNode {
  op: i32;
  arg0: i32;
  arg1: i32;
  arg2: i32;
  immI: i32;
  immI2: i32;
  immF: f64;
  savedLocal: i32;
}

export struct AdjointSynthesizer {
  shadowMemoryOffset: i32;
  tapeMemoryOffset: i32;
  pool: ptr<ScratchPool>;
  f64Scratch: ptr<f64>;

  create(shadowMemOffset: i32, tapeMemOffset: i32, pool: ptr<ScratchPool>): ptr<AdjointSynthesizer> {
    let s: ptr<AdjointSynthesizer> = stdAlloc(sizeof(AdjointSynthesizer) as i32) as ptr<AdjointSynthesizer>;
    s.shadowMemoryOffset = shadowMemOffset if shadowMemOffset > 0 else 4096;
    s.tapeMemoryOffset = tapeMemOffset if tapeMemOffset > 0 else 16384;
    s.pool = pool if (pool as usize) != 0 else scratchPoolNew(16384);
    s.f64Scratch = stdAlloc(8) as ptr<f64>;
    return s;
  }

  // Compiles an IR function to standard WASM binary bytes inside `outBuf`.
  encodeFuncWasm(
    fnIr: ptr<WasmFuncIR>,
    exportNamePtr: usize,
    exportNameLen: i32,
    outBuf: usize
  ): void {
    // WASM magic + version
    stdBufByte(outBuf, 0x00); stdBufByte(outBuf, 0x61); stdBufByte(outBuf, 0x73); stdBufByte(outBuf, 0x6d);
    stdBufByte(outBuf, 0x01); stdBufByte(outBuf, 0x00); stdBufByte(outBuf, 0x00); stdBufByte(outBuf, 0x00);

    // 1. Type section
    let tSec: StdBuf = stdBufNew(64);
    stdBufByte(tSec, 1);
    stdBufByte(tSec, 0x60);
    lebPushU32(tSec, fnIr.paramCount as u32);
    for (let i: i32 = 0; i < fnIr.paramCount; i += 1) stdBufByte(tSec, fnIr.paramTypes[i]);
    lebPushU32(tSec, fnIr.resultCount as u32);
    for (let i: i32 = 0; i < fnIr.resultCount; i += 1) stdBufByte(tSec, WasmValType.F64 as i32);
    emitSectionHeader(outBuf, 1, tSec);

    // 2. Function section
    let fSec: StdBuf = stdBufNew(16);
    stdBufByte(fSec, 1);
    stdBufByte(fSec, 0);
    emitSectionHeader(outBuf, 3, fSec);

    // 3. Memory section (1 page)
    let mSec: StdBuf = stdBufNew(16);
    stdBufByte(mSec, 1);
    stdBufByte(mSec, 0);
    stdBufByte(mSec, 1);
    emitSectionHeader(outBuf, 5, mSec);

    // 4. Export section
    let eSec: StdBuf = stdBufNew(64);
    stdBufByte(eSec, 1);
    lebPushU32(eSec, exportNameLen as u32);
    stdBufSlice(eSec, exportNamePtr, exportNameLen);
    stdBufByte(eSec, 0x00);
    stdBufByte(eSec, 0);
    emitSectionHeader(outBuf, 7, eSec);

    // 5. Code section
    let body: StdBuf = stdBufNew(256);
    let nExtraLocals: i32 = fnIr.localCount - fnIr.paramCount;
    if (nExtraLocals > 0) {
      lebPushU32(body, 1u32);
      lebPushU32(body, nExtraLocals as u32);
      stdBufByte(body, WasmValType.F64 as i32);
    } else {
      stdBufByte(body, 0);
    }

    for (let i: i32 = 0; i < fnIr.instCount; i += 1) {
      let op: i32 = fnIr.opcodes[i];
      stdBufByte(body, op);
      if (op == (WasmOp.Block as i32) || op == (WasmOp.Loop as i32) || op == (WasmOp.If as i32)) {
        stdBufByte(body, WasmValType.Void as i32);
      } else if (
        op == (WasmOp.LocalGet as i32) ||
        op == (WasmOp.LocalSet as i32) ||
        op == (WasmOp.LocalTee as i32) ||
        op == (WasmOp.Br as i32) ||
        op == (WasmOp.BrIf as i32) ||
        op == (WasmOp.Call as i32)
      ) {
        lebPushU32(body, fnIr.immI32[i] as u32);
      } else if (op == (WasmOp.I32Const as i32)) {
        lebPushS32(body, fnIr.immI32[i]);
      } else if (op == (WasmOp.F64Const as i32)) {
        this.f64Scratch[0] = fnIr.immF64[i];
        stdBufSlice(body, this.f64Scratch as usize, 8);
      } else if (
        op == (WasmOp.F64Load as i32) ||
        op == (WasmOp.F64Store as i32) ||
        op == (WasmOp.I32Load as i32) ||
        op == (WasmOp.I32Store as i32)
      ) {
        lebPushU32(body, fnIr.immI32[i] as u32);
        lebPushU32(body, fnIr.immI32B[i] as u32);
      }
    }
    stdBufByte(body, WasmOp.End as i32);

    let cSec: StdBuf = stdBufNew(300);
    stdBufByte(cSec, 1);
    let bodyLen: i32 = stdBufLen(body);
    lebPushU32(cSec, bodyLen as u32);
    stdBufSlice(cSec, stdBufDataPtr(body), bodyLen);
    emitSectionHeader(outBuf, 10, cSec);
  }

  // Synthesizes a straight-line/select/memory reverse-mode adjoint WasmFuncIR from `orig`.
  // Adjoint parameters: [...origParams, barY], results: one f64 adjoint per f64 parameter.
  synthesizeAdjointIR(orig: ptr<WasmFuncIR>): ptr<WasmFuncIR> {
    let nParams: i32 = orig.paramCount;
    let nF64Params: i32 = 0;
    for (let i: i32 = 0; i < nParams; i += 1) {
      if (orig.paramTypes[i] == (WasmValType.F64 as i32)) nF64Params += 1;
    }
    let hasRes: bool = orig.resultCount > 0;
    let adjParamCount: i32 = nParams + (1 if hasRes else 0);
    let barYLocal: i32 = nParams if hasRes else -1;

    // Allocate shadow adjoint locals for every original local + saved value slots
    let nOrigLocals: i32 = orig.localCount if orig.localCount > nParams else nParams;
    let maxNodes: i32 = orig.instCount + 16;
    let adj: ptr<WasmFuncIR> = WasmFuncIR.create(adjParamCount, adjParamCount + nOrigLocals * 2 + maxNodes, nF64Params);
    for (let i: i32 = 0; i < nParams; i += 1) adj.paramTypes[i] = orig.paramTypes[i];
    if (hasRes) adj.paramTypes[barYLocal] = WasmValType.F64 as i32;

    with (scratchScope(this.pool)) {
      let nodes: ptr<SynthNode> = this.pool.allocBytes(maxNodes * (sizeof(SynthNode) as i32)) as ptr<SynthNode>;
      let stack: ptr<i32> = this.pool.allocI32(maxNodes);
      let sp: i32 = 0;
      let nodeCount: i32 = 0;
      let nextLocal: i32 = adjParamCount + nOrigLocals;

      // Copy parameter slots into local slots if needed, then trace forward symbolic expression DAG
      for (let i: i32 = 0; i < orig.instCount; i += 1) {
        let op: i32 = orig.opcodes[i];
        if (op == (WasmOp.End as i32) || op == (WasmOp.Return as i32) || op == (WasmOp.WasmNop as i32)) continue;

        let nid: i32 = nodeCount;
        let nd: ptr<SynthNode> = ((nodes as usize) + ((nid * (sizeof(SynthNode) as i32)) as usize)) as ptr<SynthNode>;
        nd.op = op;
        nd.arg0 = -1;
        nd.arg1 = -1;
        nd.arg2 = -1;
        nd.immI = orig.immI32[i];
        nd.immI2 = orig.immI32B[i];
        nd.immF = orig.immF64[i];
        nd.savedLocal = nextLocal;
        nextLocal += 1;
        nodeCount += 1;

        if (op == (WasmOp.LocalGet as i32) || op == (WasmOp.F64Const as i32) || op == (WasmOp.I32Const as i32)) {
          // Replay value onto stack and save
          if (op == (WasmOp.LocalGet as i32)) adj.emitLocal(WasmOp.LocalGet, nd.immI);
          else if (op == (WasmOp.F64Const as i32)) adj.emitF64Const(nd.immF);
          else adj.emitI32Const(nd.immI);
          if (op != (WasmOp.I32Const as i32)) adj.emitLocal(WasmOp.LocalSet, nd.savedLocal);
          stack[sp] = nid;
          sp += 1;
        } else if (op == (WasmOp.LocalSet as i32) || op == (WasmOp.LocalTee as i32)) {
          let src: i32 = stack[sp - 1] if sp > 0 else -1;
          if (op == (WasmOp.LocalSet as i32) && sp > 0) sp -= 1;
          nd.arg0 = src;
          if (src >= 0) {
            let sNd: ptr<SynthNode> = ((nodes as usize) + ((src * (sizeof(SynthNode) as i32)) as usize)) as ptr<SynthNode>;
            adj.emitLocal(WasmOp.LocalGet, sNd.savedLocal);
            adj.emitLocal(WasmOp.LocalSet, nd.immI);
          }
        } else if (
          op == (WasmOp.F64Neg as i32) ||
          op == (WasmOp.F64Abs as i32) ||
          op == (WasmOp.F64Sqrt as i32)
        ) {
          let a: i32 = stack[sp - 1] if sp > 0 else -1;
          if (sp > 0) sp -= 1;
          nd.arg0 = a;
          if (a >= 0) {
            let aNd: ptr<SynthNode> = ((nodes as usize) + ((a * (sizeof(SynthNode) as i32)) as usize)) as ptr<SynthNode>;
            adj.emitLocal(WasmOp.LocalGet, aNd.savedLocal);
            adj.emitOp(op as WasmOp);
            adj.emitLocal(WasmOp.LocalSet, nd.savedLocal);
          }
          stack[sp] = nid;
          sp += 1;
        } else if (
          op == (WasmOp.F64Add as i32) ||
          op == (WasmOp.F64Sub as i32) ||
          op == (WasmOp.F64Mul as i32) ||
          op == (WasmOp.F64Div as i32)
        ) {
          let b: i32 = stack[sp - 1] if sp > 0 else -1;
          if (sp > 0) sp -= 1;
          let a: i32 = stack[sp - 1] if sp > 0 else -1;
          if (sp > 0) sp -= 1;
          nd.arg0 = a;
          nd.arg1 = b;
          if (a >= 0 && b >= 0) {
            let aNd: ptr<SynthNode> = ((nodes as usize) + ((a * (sizeof(SynthNode) as i32)) as usize)) as ptr<SynthNode>;
            let bNd: ptr<SynthNode> = ((nodes as usize) + ((b * (sizeof(SynthNode) as i32)) as usize)) as ptr<SynthNode>;
            adj.emitLocal(WasmOp.LocalGet, aNd.savedLocal);
            adj.emitLocal(WasmOp.LocalGet, bNd.savedLocal);
            adj.emitOp(op as WasmOp);
            adj.emitLocal(WasmOp.LocalSet, nd.savedLocal);
          }
          stack[sp] = nid;
          sp += 1;
        } else if (op == (WasmOp.Select as i32)) {
          let c: i32 = stack[sp - 1] if sp > 0 else -1; if (sp > 0) sp -= 1;
          let b: i32 = stack[sp - 1] if sp > 0 else -1; if (sp > 0) sp -= 1;
          let a: i32 = stack[sp - 1] if sp > 0 else -1; if (sp > 0) sp -= 1;
          nd.arg0 = a;
          nd.arg1 = b;
          nd.arg2 = c;
          stack[sp] = nid;
          sp += 1;
        }
      }

      // Reserve adjoint accumulator locals per node
      let barBase: i32 = nextLocal;
      nextLocal += nodeCount;
      let paramBarBase: i32 = nextLocal;
      nextLocal += nOrigLocals;
      adj.localCount = nextLocal;

      if (hasRes && sp > 0) {
        let outNid: i32 = stack[sp - 1];
        adj.emitLocal(WasmOp.LocalGet, barYLocal);
        adj.emitLocal(WasmOp.LocalSet, barBase + outNid);
      }

      // Reverse sweep emitting adjoint propagation instructions
      let k: i32 = nodeCount - 1;
      while (k >= 0) {
        let nd: ptr<SynthNode> = ((nodes as usize) + ((k * (sizeof(SynthNode) as i32)) as usize)) as ptr<SynthNode>;
        let op: i32 = nd.op;
        let barK: i32 = barBase + k;

        if (op == (WasmOp.LocalGet as i32)) {
          let locIdx: i32 = nd.immI;
          if (locIdx >= 0 && locIdx < nOrigLocals) {
            adj.emitLocal(WasmOp.LocalGet, paramBarBase + locIdx);
            adj.emitLocal(WasmOp.LocalGet, barK);
            adj.emitOp(WasmOp.F64Add);
            adj.emitLocal(WasmOp.LocalSet, paramBarBase + locIdx);
          }
        } else if (op == (WasmOp.LocalSet as i32) && nd.arg0 >= 0) {
          let locIdx: i32 = nd.immI;
          let barA: i32 = barBase + nd.arg0;
          adj.emitLocal(WasmOp.LocalGet, barA);
          adj.emitLocal(WasmOp.LocalGet, paramBarBase + locIdx);
          adj.emitOp(WasmOp.F64Add);
          adj.emitLocal(WasmOp.LocalSet, barA);
          adj.emitF64Const(0.0);
          adj.emitLocal(WasmOp.LocalSet, paramBarBase + locIdx);
        } else if (op == (WasmOp.F64Add as i32) && nd.arg0 >= 0 && nd.arg1 >= 0) {
          let barA: i32 = barBase + nd.arg0;
          let barB: i32 = barBase + nd.arg1;
          adj.emitLocal(WasmOp.LocalGet, barA);
          adj.emitLocal(WasmOp.LocalGet, barK);
          adj.emitOp(WasmOp.F64Add);
          adj.emitLocal(WasmOp.LocalSet, barA);
          adj.emitLocal(WasmOp.LocalGet, barB);
          adj.emitLocal(WasmOp.LocalGet, barK);
          adj.emitOp(WasmOp.F64Add);
          adj.emitLocal(WasmOp.LocalSet, barB);
        } else if (op == (WasmOp.F64Sub as i32) && nd.arg0 >= 0 && nd.arg1 >= 0) {
          let barA: i32 = barBase + nd.arg0;
          let barB: i32 = barBase + nd.arg1;
          adj.emitLocal(WasmOp.LocalGet, barA);
          adj.emitLocal(WasmOp.LocalGet, barK);
          adj.emitOp(WasmOp.F64Add);
          adj.emitLocal(WasmOp.LocalSet, barA);
          adj.emitLocal(WasmOp.LocalGet, barB);
          adj.emitLocal(WasmOp.LocalGet, barK);
          adj.emitOp(WasmOp.F64Sub);
          adj.emitLocal(WasmOp.LocalSet, barB);
        } else if (op == (WasmOp.F64Mul as i32) && nd.arg0 >= 0 && nd.arg1 >= 0) {
          let aNd: ptr<SynthNode> = ((nodes as usize) + ((nd.arg0 * (sizeof(SynthNode) as i32)) as usize)) as ptr<SynthNode>;
          let bNd: ptr<SynthNode> = ((nodes as usize) + ((nd.arg1 * (sizeof(SynthNode) as i32)) as usize)) as ptr<SynthNode>;
          let barA: i32 = barBase + nd.arg0;
          let barB: i32 = barBase + nd.arg1;
          adj.emitLocal(WasmOp.LocalGet, barA);
          adj.emitLocal(WasmOp.LocalGet, barK);
          adj.emitLocal(WasmOp.LocalGet, bNd.savedLocal);
          adj.emitOp(WasmOp.F64Mul);
          adj.emitOp(WasmOp.F64Add);
          adj.emitLocal(WasmOp.LocalSet, barA);

          adj.emitLocal(WasmOp.LocalGet, barB);
          adj.emitLocal(WasmOp.LocalGet, barK);
          adj.emitLocal(WasmOp.LocalGet, aNd.savedLocal);
          adj.emitOp(WasmOp.F64Mul);
          adj.emitOp(WasmOp.F64Add);
          adj.emitLocal(WasmOp.LocalSet, barB);
        } else if (op == (WasmOp.F64Div as i32) && nd.arg0 >= 0 && nd.arg1 >= 0) {
          let aNd: ptr<SynthNode> = ((nodes as usize) + ((nd.arg0 * (sizeof(SynthNode) as i32)) as usize)) as ptr<SynthNode>;
          let bNd: ptr<SynthNode> = ((nodes as usize) + ((nd.arg1 * (sizeof(SynthNode) as i32)) as usize)) as ptr<SynthNode>;
          let barA: i32 = barBase + nd.arg0;
          let barB: i32 = barBase + nd.arg1;
          adj.emitLocal(WasmOp.LocalGet, barA);
          adj.emitLocal(WasmOp.LocalGet, barK);
          adj.emitLocal(WasmOp.LocalGet, bNd.savedLocal);
          adj.emitOp(WasmOp.F64Div);
          adj.emitOp(WasmOp.F64Add);
          adj.emitLocal(WasmOp.LocalSet, barA);

          adj.emitLocal(WasmOp.LocalGet, barB);
          adj.emitLocal(WasmOp.LocalGet, barK);
          adj.emitLocal(WasmOp.LocalGet, aNd.savedLocal);
          adj.emitOp(WasmOp.F64Mul);
          adj.emitLocal(WasmOp.LocalGet, bNd.savedLocal);
          adj.emitLocal(WasmOp.LocalGet, bNd.savedLocal);
          adj.emitOp(WasmOp.F64Mul);
          adj.emitOp(WasmOp.F64Div);
          adj.emitOp(WasmOp.F64Sub);
          adj.emitLocal(WasmOp.LocalSet, barB);
        } else if (op == (WasmOp.F64Neg as i32) && nd.arg0 >= 0) {
          let barA: i32 = barBase + nd.arg0;
          adj.emitLocal(WasmOp.LocalGet, barA);
          adj.emitLocal(WasmOp.LocalGet, barK);
          adj.emitOp(WasmOp.F64Sub);
          adj.emitLocal(WasmOp.LocalSet, barA);
        } else if (op == (WasmOp.F64Sqrt as i32) && nd.arg0 >= 0) {
          let barA: i32 = barBase + nd.arg0;
          adj.emitLocal(WasmOp.LocalGet, barA);
          adj.emitLocal(WasmOp.LocalGet, barK);
          adj.emitF64Const(2.0);
          adj.emitLocal(WasmOp.LocalGet, nd.savedLocal);
          adj.emitOp(WasmOp.F64Mul);
          adj.emitOp(WasmOp.F64Div);
          adj.emitOp(WasmOp.F64Add);
          adj.emitLocal(WasmOp.LocalSet, barA);
        }
        k -= 1;
      }

      // Push f64 parameter adjoints as multi-value WASM return
      for (let i: i32 = 0; i < nParams; i += 1) {
        if (orig.paramTypes[i] == (WasmValType.F64 as i32)) {
          adj.emitLocal(WasmOp.LocalGet, paramBarBase + i);
        }
      }
      adj.emitOp(WasmOp.End);
      return adj;
    }
    return adj;
  }

  // Directly executes forward + reverse-mode differentiation on `orig` IR (including loops, if/else, select, mem).
  evalIrAdjoint(
    orig: ptr<WasmFuncIR>,
    params: ptr<f64>,
    barY: f64,
    outParamGrads: ptr<f64>,
    mem: ptr<f64>,
    memSize: i32
  ): f64 {
    let nParams: i32 = orig.paramCount;
    let nLocals: i32 = orig.localCount if orig.localCount > nParams else nParams;
    for (let i: i32 = 0; i < nParams; i += 1) outParamGrads[i] = 0.0;

    with (scratchScope(this.pool)) {
      let locals: ptr<f64> = this.pool.allocF64(nLocals);
      for (let i: i32 = 0; i < nParams; i += 1) locals[i] = params[i];
      for (let i: i32 = nParams; i < nLocals; i += 1) locals[i] = 0.0;

      // Forward-pass value tape (records dynamic instruction trace across loops/branches)
      let maxTrace: i32 = orig.instCount * 64 + 64;
      let trOp: ptr<i32> = this.pool.allocI32(maxTrace);
      let trA: ptr<i32> = this.pool.allocI32(maxTrace);
      let trB: ptr<i32> = this.pool.allocI32(maxTrace);
      let trC: ptr<i32> = this.pool.allocI32(maxTrace);
      let trVal: ptr<f64> = this.pool.allocF64(maxTrace);
      let trLen: i32 = 0;

      let stackNode: ptr<i32> = this.pool.allocI32(256);
      let sp: i32 = 0;
      let localOwner: ptr<i32> = this.pool.allocI32(nLocals);
      for (let i: i32 = 0; i < nLocals; i += 1) localOwner[i] = -1;

      // Seed parameter entries on trace
      for (let i: i32 = 0; i < nParams; i += 1) {
        trOp[trLen] = -100 - i;
        trA[trLen] = i;
        trB[trLen] = -1;
        trC[trLen] = -1;
        trVal[trLen] = params[i];
        localOwner[i] = trLen;
        trLen += 1;
      }

      // Precompute matching Block/Loop/If/Else/End targets
      let matchEnd: ptr<i32> = this.pool.allocI32(orig.instCount if orig.instCount > 0 else 1);
      let matchElse: ptr<i32> = this.pool.allocI32(orig.instCount if orig.instCount > 0 else 1);
      let cfStack: ptr<i32> = this.pool.allocI32(64);
      let cfSp: i32 = 0;
      for (let i: i32 = 0; i < orig.instCount; i += 1) {
        matchEnd[i] = -1;
        matchElse[i] = -1;
        let op: i32 = orig.opcodes[i];
        if (op == (WasmOp.Block as i32) || op == (WasmOp.Loop as i32) || op == (WasmOp.If as i32)) {
          cfStack[cfSp] = i;
          cfSp += 1;
        } else if (op == (WasmOp.Else as i32) && cfSp > 0) {
          matchElse[cfStack[cfSp - 1]] = i;
        } else if (op == (WasmOp.End as i32) && cfSp > 0) {
          cfSp -= 1;
          matchEnd[cfStack[cfSp]] = i;
        }
      }

      let rtKind: ptr<i32> = this.pool.allocI32(64);
      let rtStart: ptr<i32> = this.pool.allocI32(64);
      let rtEnd: ptr<i32> = this.pool.allocI32(64);
      let rtSp: i32 = 0;

      let pc: i32 = 0;
      let steps: i32 = 0;
      while (pc < orig.instCount && trLen < maxTrace - 4 && steps < 4096) {
        steps += 1;
        let op: i32 = orig.opcodes[pc];
        let immA: i32 = orig.immI32[pc];
        let immB: i32 = orig.immI32B[pc];
        let immF: f64 = orig.immF64[pc];

        if (op == (WasmOp.Block as i32) || op == (WasmOp.Loop as i32)) {
          rtKind[rtSp] = op;
          rtStart[rtSp] = pc;
          rtEnd[rtSp] = matchEnd[pc];
          rtSp += 1;
          pc += 1;
          continue;
        }
        if (op == (WasmOp.If as i32)) {
          let condN: i32 = stackNode[sp - 1] if sp > 0 else -1;
          if (sp > 0) sp -= 1;
          let condV: f64 = trVal[condN] if condN >= 0 else 0.0;
          rtKind[rtSp] = op;
          rtStart[rtSp] = pc;
          rtEnd[rtSp] = matchEnd[pc];
          rtSp += 1;
          if (condV == 0.0) {
            pc = matchElse[pc] + 1 if matchElse[pc] >= 0 else matchEnd[pc];
          } else {
            pc += 1;
          }
          continue;
        }
        if (op == (WasmOp.Else as i32)) {
          // Finished then-branch; jump to matching End
          if (rtSp > 0) pc = rtEnd[rtSp - 1];
          else pc += 1;
          continue;
        }
        if (op == (WasmOp.End as i32)) {
          if (rtSp > 0) rtSp -= 1;
          pc += 1;
          continue;
        }
        if (op == (WasmOp.Br as i32) || op == (WasmOp.BrIf as i32)) {
          let doBr: bool = true;
          if (op == (WasmOp.BrIf as i32)) {
            let condN: i32 = stackNode[sp - 1] if sp > 0 else -1;
            if (sp > 0) sp -= 1;
            doBr = condN >= 0 && trVal[condN] != 0.0;
          }
          if (doBr && rtSp - 1 - immA >= 0) {
            let targetIdx: i32 = rtSp - 1 - immA;
            rtSp = targetIdx + 1;
            if (rtKind[targetIdx] == (WasmOp.Loop as i32)) {
              pc = rtStart[targetIdx] + 1;
            } else {
              pc = rtEnd[targetIdx] + 1;
              rtSp -= 1;
            }
            continue;
          }
          pc += 1;
          continue;
        }
        if (op == (WasmOp.Return as i32)) break;

        if (op == (WasmOp.LocalGet as i32)) {
          let owner: i32 = localOwner[immA] if (immA >= 0 && immA < nLocals) else -1;
          if (owner >= 0) {
            stackNode[sp] = owner;
            sp += 1;
          } else {
            trOp[trLen] = op;
            trA[trLen] = immA;
            trVal[trLen] = locals[immA] if (immA >= 0 && immA < nLocals) else 0.0;
            stackNode[sp] = trLen;
            sp += 1;
            trLen += 1;
          }
          pc += 1;
          continue;
        }
        if (op == (WasmOp.LocalSet as i32) || op == (WasmOp.LocalTee as i32)) {
          let src: i32 = stackNode[sp - 1] if sp > 0 else -1;
          if (op == (WasmOp.LocalSet as i32) && sp > 0) sp -= 1;
          if (src >= 0 && immA >= 0 && immA < nLocals) {
            locals[immA] = trVal[src];
            localOwner[immA] = src;
          }
          pc += 1;
          continue;
        }
        if (op == (WasmOp.F64Const as i32) || op == (WasmOp.I32Const as i32)) {
          trOp[trLen] = op;
          trVal[trLen] = immF if op == (WasmOp.F64Const as i32) else (immA as f64);
          stackNode[sp] = trLen;
          sp += 1;
          trLen += 1;
          pc += 1;
          continue;
        }
        if (op == (WasmOp.F64Load as i32)) {
          let addrN: i32 = stackNode[sp - 1] if sp > 0 else -1; if (sp > 0) sp -= 1;
          let byteAddr: i32 = ((trVal[addrN] as i32) if addrN >= 0 else 0) + immB;
          let idx: i32 = byteAddr >> 3;
          let v: f64 = mem[idx] if ((mem as usize) != 0 && idx >= 0 && idx < memSize) else 0.0;
          trOp[trLen] = op;
          trA[trLen] = idx;
          trVal[trLen] = v;
          stackNode[sp] = trLen;
          sp += 1;
          trLen += 1;
          pc += 1;
          continue;
        }
        if (op == (WasmOp.F64Store as i32)) {
          let valN: i32 = stackNode[sp - 1] if sp > 0 else -1; if (sp > 0) sp -= 1;
          let addrN: i32 = stackNode[sp - 1] if sp > 0 else -1; if (sp > 0) sp -= 1;
          let byteAddr: i32 = ((trVal[addrN] as i32) if addrN >= 0 else 0) + immB;
          let idx: i32 = byteAddr >> 3;
          if ((mem as usize) != 0 && idx >= 0 && idx < memSize && valN >= 0) {
            mem[idx] = trVal[valN];
          }
          trOp[trLen] = op;
          trA[trLen] = idx;
          trB[trLen] = valN;
          trVal[trLen] = trVal[valN] if valN >= 0 else 0.0;
          trLen += 1;
          pc += 1;
          continue;
        }
        if (op == (WasmOp.Select as i32)) {
          let cN: i32 = stackNode[sp - 1] if sp > 0 else -1; if (sp > 0) sp -= 1;
          let bN: i32 = stackNode[sp - 1] if sp > 0 else -1; if (sp > 0) sp -= 1;
          let aN: i32 = stackNode[sp - 1] if sp > 0 else -1; if (sp > 0) sp -= 1;
          let condTrue: bool = cN >= 0 && trVal[cN] != 0.0;
          trOp[trLen] = op;
          trA[trLen] = aN;
          trB[trLen] = bN;
          trC[trLen] = 1 if condTrue else 0;
          trVal[trLen] = (trVal[aN] if aN >= 0 else 0.0) if condTrue else (trVal[bN] if bN >= 0 else 0.0);
          stackNode[sp] = trLen;
          sp += 1;
          trLen += 1;
          pc += 1;
          continue;
        }
        if (op == (WasmOp.F64Neg as i32) || op == (WasmOp.F64Abs as i32) || op == (WasmOp.F64Sqrt as i32) || op == (WasmOp.I32Eqz as i32)) {
          let aN: i32 = stackNode[sp - 1] if sp > 0 else -1; if (sp > 0) sp -= 1;
          let av: f64 = trVal[aN] if aN >= 0 else 0.0;
          let res: f64 = 0.0;
          if (op == (WasmOp.F64Neg as i32)) res = -av;
          else if (op == (WasmOp.F64Abs as i32)) res = fabs(av);
          else if (op == (WasmOp.F64Sqrt as i32)) res = sqrtF64(av);
          else res = 1.0 if av == 0.0 else 0.0;
          trOp[trLen] = op;
          trA[trLen] = aN;
          trVal[trLen] = res;
          stackNode[sp] = trLen;
          sp += 1;
          trLen += 1;
          pc += 1;
          continue;
        }
        // Binary arithmetic / comparison
        let bN: i32 = stackNode[sp - 1] if sp > 0 else -1; if (sp > 0) sp -= 1;
        let aN: i32 = stackNode[sp - 1] if sp > 0 else -1; if (sp > 0) sp -= 1;
        let av: f64 = trVal[aN] if aN >= 0 else 0.0;
        let bv: f64 = trVal[bN] if bN >= 0 else 0.0;
        let res: f64 = 0.0;
        if (op == (WasmOp.F64Add as i32) || op == (WasmOp.I32Add as i32)) res = av + bv;
        else if (op == (WasmOp.F64Sub as i32) || op == (WasmOp.I32Sub as i32)) res = av - bv;
        else if (op == (WasmOp.F64Mul as i32) || op == (WasmOp.I32Mul as i32)) res = av * bv;
        else if (op == (WasmOp.F64Div as i32)) res = av / bv;
        else if (op == (WasmOp.F64Lt as i32) || op == (WasmOp.I32LtS as i32)) res = 1.0 if av < bv else 0.0;
        else if (op == (WasmOp.F64Gt as i32) || op == (WasmOp.I32GtS as i32)) res = 1.0 if av > bv else 0.0;
        else if (op == (WasmOp.F64Le as i32) || op == (WasmOp.I32LeS as i32)) res = 1.0 if av <= bv else 0.0;
        else if (op == (WasmOp.F64Ge as i32) || op == (WasmOp.I32GeS as i32)) res = 1.0 if av >= bv else 0.0;
        else if (op == (WasmOp.F64Eq as i32) || op == (WasmOp.I32Eq as i32)) res = 1.0 if av == bv else 0.0;
        else if (op == (WasmOp.F64Ne as i32) || op == (WasmOp.I32Ne as i32)) res = 1.0 if av != bv else 0.0;

        trOp[trLen] = op;
        trA[trLen] = aN;
        trB[trLen] = bN;
        trVal[trLen] = res;
        stackNode[sp] = trLen;
        sp += 1;
        trLen += 1;
        pc += 1;
      }

      let outVal: f64 = trVal[stackNode[sp - 1]] if sp > 0 else 0.0;
      let trBar: ptr<f64> = this.pool.allocF64(trLen if trLen > 0 else 1);
      for (let i: i32 = 0; i < trLen; i += 1) trBar[i] = 0.0;
      let shadowMem: ptr<f64> = this.pool.allocF64(memSize if memSize > 0 else 1);
      for (let i: i32 = 0; i < memSize; i += 1) shadowMem[i] = 0.0;

      if (sp > 0) trBar[stackNode[sp - 1]] = barY;

      let k: i32 = trLen - 1;
      while (k >= 0) {
        let op: i32 = trOp[k];
        let a: i32 = trA[k];
        let b: i32 = trB[k];
        let c: i32 = trC[k];
        let bk: f64 = trBar[k];

        if (op <= -100) {
          let pid: i32 = -100 - op;
          if (pid >= 0 && pid < nParams) outParamGrads[pid] += bk;
        } else if (op == (WasmOp.F64Store as i32)) {
          if (a >= 0 && a < memSize && b >= 0) {
            trBar[b] += shadowMem[a];
            shadowMem[a] = 0.0;
          }
        } else if (op == (WasmOp.F64Load as i32)) {
          if (a >= 0 && a < memSize) shadowMem[a] += bk;
        } else if (bk != 0.0) {
          if (op == (WasmOp.F64Add as i32)) {
            if (a >= 0) trBar[a] += bk;
            if (b >= 0) trBar[b] += bk;
          } else if (op == (WasmOp.F64Sub as i32)) {
            if (a >= 0) trBar[a] += bk;
            if (b >= 0) trBar[b] -= bk;
          } else if (op == (WasmOp.F64Mul as i32)) {
            if (a >= 0 && b >= 0) {
              trBar[a] += bk * trVal[b];
              trBar[b] += bk * trVal[a];
            }
          } else if (op == (WasmOp.F64Div as i32)) {
            if (a >= 0 && b >= 0) {
              let vb: f64 = trVal[b];
              trBar[a] += bk / vb;
              trBar[b] -= (bk * trVal[a]) / (vb * vb);
            }
          } else if (op == (WasmOp.F64Neg as i32)) {
            if (a >= 0) trBar[a] -= bk;
          } else if (op == (WasmOp.F64Abs as i32)) {
            if (a >= 0) trBar[a] += bk if trVal[a] >= 0.0 else -bk;
          } else if (op == (WasmOp.F64Sqrt as i32)) {
            if (a >= 0 && trVal[k] != 0.0) trBar[a] += bk / (2.0 * trVal[k]);
          } else if (op == (WasmOp.Select as i32)) {
            if (c != 0 && a >= 0) trBar[a] += bk;
            else if (c == 0 && b >= 0) trBar[b] += bk;
          }
        }
        k -= 1;
      }
      return outVal;
    }
    return 0.0;
  }
}

// ============================================================================
// 2. Smooth Sigmoidal / Heaviside Event Relaxer (wasm_event_relaxer.ts)
// ============================================================================

@no_gc
export function relaxSigmoid(g: f64, k: f64): f64 {
  return 0.5 * (1.0 + tanhF64(0.5 * k * g));
}

@no_gc
export function relaxIfElseVal(cond: f64, thenVal: f64, elseVal: f64, k: f64): f64 {
  let s: f64 = relaxSigmoid(cond, k);
  return s * thenVal + (1.0 - s) * elseVal;
}

@no_gc
export function relaxAbsVal(x: f64, k: f64): f64 {
  let eps: f64 = (1.0 / k) if k > 0.0 else 1.0e-3;
  return sqrtF64(x * x + eps * eps);
}

@no_gc
export function relaxSignVal(x: f64, k: f64): f64 {
  return tanhF64(k * x);
}

@no_gc
export function relaxMaxVal(a: f64, b: f64, k: f64): f64 {
  let s: f64 = relaxSigmoid(a - b, k);
  return s * a + (1.0 - s) * b;
}

@no_gc
export function relaxMinVal(a: f64, b: f64, k: f64): f64 {
  let s: f64 = relaxSigmoid(a - b, k);
  return (1.0 - s) * a + s * b;
}

export struct EventRelaxer {
  dae: ptr<DaeBuilder>;
  smoothness: f64;
  relaxIfElse: bool;
  relaxAbs: bool;
  relaxSign: bool;
  relaxMaxMin: bool;
  cacheOut: ptr<i32>;
  cacheCap: i32;

  create(
    dae: ptr<DaeBuilder>,
    smoothness: f64,
    relaxIfElse: bool,
    relaxAbs: bool,
    relaxSign: bool,
    relaxMaxMin: bool
  ): ptr<EventRelaxer> {
    let r: ptr<EventRelaxer> = stdAlloc(sizeof(EventRelaxer) as i32) as ptr<EventRelaxer>;
    r.dae = dae;
    r.smoothness = smoothness if smoothness > 0.0 else 50.0;
    r.relaxIfElse = relaxIfElse;
    r.relaxAbs = relaxAbs;
    r.relaxSign = relaxSign;
    r.relaxMaxMin = relaxMaxMin;
    let c: i32 = dae.exprCount * 2 if dae.exprCount > 64 else 256;
    r.cacheCap = c;
    r.cacheOut = stdAlloc(c * 4) as ptr<i32>;
    for (let i: i32 = 0; i < c; i += 1) r.cacheOut[i] = -1;
    return r;
  }

  ensureCache(exprId: i32): void {
    if (exprId < this.cacheCap) return;
    let nc: i32 = this.cacheCap * 2;
    while (nc <= exprId) nc = nc * 2;
    let arr: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    for (let i: i32 = 0; i < this.cacheCap; i += 1) arr[i] = this.cacheOut[i];
    for (let i: i32 = this.cacheCap; i < nc; i += 1) arr[i] = -1;
    this.cacheOut = arr;
    this.cacheCap = nc;
  }

  buildSigmoid(indicatorExpr: ExprId): ExprId {
    let b: ptr<DaeBuilder> = this.dae;
    let halfK: ExprId = b.exprReal(0.5 * this.smoothness);
    let scaled: ExprId = b.exprBin(DaeBinOp.Mul, halfK, indicatorExpr);
    let th: ExprId = dbExprCall1(b, FacetCallTag.CallTanh, "tanh" as usize, 4, scaled);
    let onePlus: ExprId = b.exprBin(DaeBinOp.Add, b.exprReal(1.0), th);
    return b.exprBin(DaeBinOp.Mul, b.exprReal(0.5), onePlus);
  }

  extractIndicator(condExpr: ExprId): ExprId {
    let b: ptr<DaeBuilder> = this.dae;
    let rec: ptr<DaeExprRec> = b.exprPtr(condExpr);
    if ((rec as usize) != 0 && rec.kind == DB_EXPR_BIN) {
      let l: ExprId = this.relaxExpression(rec.left as ExprId);
      let r: ExprId = this.relaxExpression(rec.right as ExprId);
      if (rec.op == DB_OP_GT || rec.op == DB_OP_GE) return b.exprBin(DaeBinOp.Sub, l, r);
      if (rec.op == DB_OP_LT || rec.op == DB_OP_LE) return b.exprBin(DaeBinOp.Sub, r, l);
    }
    let relCond: ExprId = this.relaxExpression(condExpr);
    return b.exprBin(DaeBinOp.Sub, relCond, b.exprReal(0.5));
  }

  buildSmoothIfElse(condExpr: ExprId, thenExpr: ExprId, elseExpr: ExprId): ExprId {
    let b: ptr<DaeBuilder> = this.dae;
    let ind: ExprId = this.extractIndicator(condExpr);
    let sig: ExprId = this.buildSigmoid(ind);
    let termT: ExprId = b.exprBin(DaeBinOp.Mul, sig, thenExpr);
    let oneMinus: ExprId = b.exprBin(DaeBinOp.Sub, b.exprReal(1.0), sig);
    let termE: ExprId = b.exprBin(DaeBinOp.Mul, oneMinus, elseExpr);
    return b.exprBin(DaeBinOp.Add, termT, termE);
  }

  buildSmoothAbs(xExpr: ExprId): ExprId {
    let b: ptr<DaeBuilder> = this.dae;
    let eps: f64 = 1.0 / this.smoothness;
    let x2: ExprId = b.exprBin(DaeBinOp.Mul, xExpr, xExpr);
    let sum: ExprId = b.exprBin(DaeBinOp.Add, x2, b.exprReal(eps * eps));
    return dbExprCall1(b, FacetCallTag.CallSqrt, "sqrt" as usize, 4, sum);
  }

  buildSmoothSign(xExpr: ExprId): ExprId {
    let b: ptr<DaeBuilder> = this.dae;
    let kx: ExprId = b.exprBin(DaeBinOp.Mul, b.exprReal(this.smoothness), xExpr);
    return dbExprCall1(b, FacetCallTag.CallTanh, "tanh" as usize, 4, kx);
  }

  buildSmoothMax(aExpr: ExprId, bExpr: ExprId): ExprId {
    let b: ptr<DaeBuilder> = this.dae;
    let diff: ExprId = b.exprBin(DaeBinOp.Sub, aExpr, bExpr);
    let sig: ExprId = this.buildSigmoid(diff);
    let tA: ExprId = b.exprBin(DaeBinOp.Mul, sig, aExpr);
    let oneMinus: ExprId = b.exprBin(DaeBinOp.Sub, b.exprReal(1.0), sig);
    let tB: ExprId = b.exprBin(DaeBinOp.Mul, oneMinus, bExpr);
    return b.exprBin(DaeBinOp.Add, tA, tB);
  }

  buildSmoothMin(aExpr: ExprId, bExpr: ExprId): ExprId {
    let b: ptr<DaeBuilder> = this.dae;
    let diff: ExprId = b.exprBin(DaeBinOp.Sub, aExpr, bExpr);
    let sig: ExprId = this.buildSigmoid(diff);
    let oneMinus: ExprId = b.exprBin(DaeBinOp.Sub, b.exprReal(1.0), sig);
    let tA: ExprId = b.exprBin(DaeBinOp.Mul, oneMinus, aExpr);
    let tB: ExprId = b.exprBin(DaeBinOp.Mul, sig, bExpr);
    return b.exprBin(DaeBinOp.Add, tA, tB);
  }

  relaxExpression(exprId: ExprId): ExprId {
    let eid: i32 = exprId as i32;
    if (eid < 0) return exprId;
    this.ensureCache(eid);
    if (this.cacheOut[eid] >= 0) return this.cacheOut[eid] as ExprId;

    let b: ptr<DaeBuilder> = this.dae;
    let rec: ptr<DaeExprRec> = b.exprPtr(exprId);
    let kind: i32 = rec.kind;
    let res: ExprId = exprId;

    if (kind == DB_EXPR_IF && this.relaxIfElse) {
      let rt: ExprId = this.relaxExpression(rec.left as ExprId);
      let re: ExprId = this.relaxExpression(rec.right as ExprId);
      res = this.buildSmoothIfElse(rec.data1 as ExprId, rt, re);
    } else if (kind == DB_EXPR_BIN) {
      let rl: ExprId = this.relaxExpression(rec.left as ExprId);
      let rr: ExprId = this.relaxExpression(rec.right as ExprId);
      if ((rl as i32) != rec.left || (rr as i32) != rec.right) {
        res = b.exprBin(rec.op as DaeBinOp, rl, rr);
      }
    } else if (kind == DB_EXPR_NEG) {
      let rl: ExprId = this.relaxExpression(rec.left as ExprId);
      if ((rl as i32) != rec.left) res = b.exprNeg(rl);
    } else if (kind == DB_EXPR_CALL) {
      let tag: i32 = rec.op;
      let a0: ExprId = this.relaxExpression(rec.left as ExprId);
      if (tag == (FacetCallTag.CallAbs as i32) && this.relaxAbs) {
        res = this.buildSmoothAbs(a0);
      } else if (tag == (FacetCallTag.CallSign as i32) && this.relaxSign) {
        res = this.buildSmoothSign(a0);
      } else if (tag == (FacetCallTag.CallMax as i32) && this.relaxMaxMin) {
        let a1: ExprId = this.relaxExpression(rec.right as ExprId);
        res = this.buildSmoothMax(a0, a1);
      } else if (tag == (FacetCallTag.CallMin as i32) && this.relaxMaxMin) {
        let a1: ExprId = this.relaxExpression(rec.right as ExprId);
        res = this.buildSmoothMin(a0, a1);
      }
    }

    this.cacheOut[eid] = res as i32;
    return res;
  }

  relaxAllEquations(): i32 {
    let b: ptr<DaeBuilder> = this.dae;
    let changed: i32 = 0;
    for (let i: i32 = 0; i < b.eqCount; i += 1) {
      let eq: ptr<DaeEqRec> = b.eqPtr(i as EqId);
      if (eq.kind == DB_EQ_SIMPLE || eq.kind == DB_EQ_INITIAL) {
        let nl: ExprId = this.relaxExpression(eq.lhs as ExprId);
        let nr: ExprId = this.relaxExpression(eq.rhs as ExprId);
        if ((nl as i32) != eq.lhs) { eq.lhs = nl as i32; changed += 1; }
        if ((nr as i32) != eq.rhs) { eq.rhs = nr as i32; changed += 1; }
      }
    }
    for (let v: i32 = 0; v < b.varCount; v += 1) {
      let vr: ptr<DaeVarRec> = b.varPtr(v as VarId);
      if (vr.bindExpr >= 0) {
        let nb: ExprId = this.relaxExpression(vr.bindExpr as ExprId);
        if ((nb as i32) != vr.bindExpr) { vr.bindExpr = nb as i32; changed += 1; }
      }
    }
    return changed;
  }
}

// ============================================================================
// 3. Symbolic Subgraph Isolation & Execution Block Builder (wasm_isolation.ts)
// ============================================================================

export enum ExecBlockKind {
  Single = 0,
  System = 1,
  Algorithm = 2
}

export struct ExecBlock {
  kind: ExecBlockKind;
  varIdx: VarId;
  exprId: ExprId;
  eqIdx: EqId;
}

export struct LinearCoeffs {
  ok: bool;
  aId: ExprId;
  bId: ExprId;
}

export struct TapeIsolator {
  dae: ptr<DaeBuilder>;

  create(dae: ptr<DaeBuilder>): ptr<TapeIsolator> {
    let iso: ptr<TapeIsolator> = stdAlloc(sizeof(TapeIsolator) as i32) as ptr<TapeIsolator>;
    iso.dae = dae;
    return iso;
  }

  isTargetVar(exprId: ExprId, targetVar: VarId): bool {
    let eid: i32 = exprId as i32;
    if (eid < 0 || eid >= this.dae.exprCount) return false;
    let rec: ptr<DaeExprRec> = this.dae.exprPtr(exprId);
    return rec.kind == DB_EXPR_VAR && rec.data1 == (targetVar as i32);
  }

  containsVar(exprId: ExprId, targetVar: VarId): bool {
    let eid: i32 = exprId as i32;
    if (eid < 0 || eid >= this.dae.exprCount) return false;
    if (this.isTargetVar(exprId, targetVar)) return true;
    let rec: ptr<DaeExprRec> = this.dae.exprPtr(exprId);
    let kind: i32 = rec.kind;
    if (kind == DB_EXPR_BIN) {
      return this.containsVar(rec.left as ExprId, targetVar) || this.containsVar(rec.right as ExprId, targetVar);
    }
    if (kind == DB_EXPR_NEG || kind == DB_EXPR_DER) {
      return this.containsVar(rec.left as ExprId, targetVar);
    }
    if (kind == DB_EXPR_CALL) {
      if (this.containsVar(rec.left as ExprId, targetVar)) return true;
      if (rec.right >= 0 && this.containsVar(rec.right as ExprId, targetVar)) return true;
      return false;
    }
    if (kind == DB_EXPR_IF) {
      return this.containsVar(rec.data1 as ExprId, targetVar)
        || this.containsVar(rec.left as ExprId, targetVar)
        || this.containsVar(rec.right as ExprId, targetVar);
    }
    return false;
  }

  countOccurrences(exprId: ExprId, targetVar: VarId): i32 {
    let eid: i32 = exprId as i32;
    if (eid < 0 || eid >= this.dae.exprCount) return 0;
    if (this.isTargetVar(exprId, targetVar)) return 1;
    let rec: ptr<DaeExprRec> = this.dae.exprPtr(exprId);
    let kind: i32 = rec.kind;
    if (kind == DB_EXPR_BIN) {
      return this.countOccurrences(rec.left as ExprId, targetVar)
        + this.countOccurrences(rec.right as ExprId, targetVar);
    }
    if (kind == DB_EXPR_NEG || kind == DB_EXPR_DER) {
      return this.countOccurrences(rec.left as ExprId, targetVar);
    }
    if (kind == DB_EXPR_CALL) {
      let c: i32 = this.countOccurrences(rec.left as ExprId, targetVar);
      if (rec.right >= 0) c += this.countOccurrences(rec.right as ExprId, targetVar);
      return c;
    }
    if (kind == DB_EXPR_IF) {
      return this.countOccurrences(rec.data1 as ExprId, targetVar)
        + this.countOccurrences(rec.left as ExprId, targetVar)
        + this.countOccurrences(rec.right as ExprId, targetVar);
    }
    return 0;
  }

  isExplicitlySolvable(eqId: EqId, targetVar: VarId): ExprId {
    let eq: ptr<DaeEqRec> = this.dae.eqPtr(eqId);
    if ((eq as usize) == 0) return -1 as ExprId;
    let l: ExprId = eq.lhs as ExprId;
    let r: ExprId = eq.rhs as ExprId;
    if (this.isTargetVar(l, targetVar) && !this.containsVar(r, targetVar)) return r;
    if (this.isTargetVar(r, targetVar) && !this.containsVar(l, targetVar)) return l;
    return -1 as ExprId;
  }

  isZeroExpr(exprId: ExprId): bool {
    let eid: i32 = exprId as i32;
    if (eid < 0) return false;
    let rec: ptr<DaeExprRec> = this.dae.exprPtr(exprId);
    if (rec.kind == DB_EXPR_REAL) return rec.realVal == 0.0;
    if (rec.kind == DB_EXPR_INT) return rec.data1 == 0;
    return false;
  }

  // Extracts (aId, bId) such that expr = A*x + B.
  extractLinearCoeffs(
    exprId: ExprId,
    targetVar: VarId
  ): LinearCoeffs {
    let b: ptr<DaeBuilder> = this.dae;
    if ((exprId as i32) < 0) return LinearCoeffs { ok: false, aId: -1 as ExprId, bId: -1 as ExprId };
    if (!this.containsVar(exprId, targetVar)) {
      return LinearCoeffs { ok: true, aId: b.exprReal(0.0), bId: exprId };
    }
    if (this.isTargetVar(exprId, targetVar)) {
      return LinearCoeffs { ok: true, aId: b.exprReal(1.0), bId: b.exprReal(0.0) };
    }
    let rec: ptr<DaeExprRec> = b.exprPtr(exprId);
    if (rec.kind == DB_EXPR_NEG) {
      let inner: LinearCoeffs = this.extractLinearCoeffs(rec.left as ExprId, targetVar);
      if (!inner.ok) return inner;
      return LinearCoeffs { ok: true, aId: b.exprNeg(inner.aId), bId: b.exprNeg(inner.bId) };
    }
    if (rec.kind == DB_EXPR_BIN) {
      let l: ExprId = rec.left as ExprId;
      let r: ExprId = rec.right as ExprId;
      let op: i32 = rec.op;
      if (op == DB_OP_ADD || op == DB_OP_SUB) {
        let lc: LinearCoeffs = this.extractLinearCoeffs(l, targetVar);
        if (!lc.ok) return lc;
        let rc: LinearCoeffs = this.extractLinearCoeffs(r, targetVar);
        if (!rc.ok) return rc;
        let dOp: DaeBinOp = DaeBinOp.Add if op == DB_OP_ADD else DaeBinOp.Sub;
        return LinearCoeffs { ok: true, aId: b.exprBin(dOp, lc.aId, rc.aId), bId: b.exprBin(dOp, lc.bId, rc.bId) };
      }
      if (op == DB_OP_MUL) {
        let lHas: bool = this.containsVar(l, targetVar);
        let rHas: bool = this.containsVar(r, targetVar);
        if (!lHas) {
          let rc: LinearCoeffs = this.extractLinearCoeffs(r, targetVar);
          if (!rc.ok) return rc;
          return LinearCoeffs { ok: true, aId: b.exprBin(DaeBinOp.Mul, l, rc.aId), bId: b.exprBin(DaeBinOp.Mul, l, rc.bId) };
        }
        if (!rHas) {
          let lc: LinearCoeffs = this.extractLinearCoeffs(l, targetVar);
          if (!lc.ok) return lc;
          return LinearCoeffs { ok: true, aId: b.exprBin(DaeBinOp.Mul, lc.aId, r), bId: b.exprBin(DaeBinOp.Mul, lc.bId, r) };
        }
        return LinearCoeffs { ok: false, aId: -1 as ExprId, bId: -1 as ExprId };
      }
      if (op == DB_OP_DIV && !this.containsVar(r, targetVar)) {
        let lc: LinearCoeffs = this.extractLinearCoeffs(l, targetVar);
        if (!lc.ok) return lc;
        return LinearCoeffs { ok: true, aId: b.exprBin(DaeBinOp.Div, lc.aId, r), bId: b.exprBin(DaeBinOp.Div, lc.bId, r) };
      }
    }
    return LinearCoeffs { ok: false, aId: -1 as ExprId, bId: -1 as ExprId };
  }

  // Recursive peeling when `targetVar` occurs once: solves `expr(x) = valueExpr`.
  invertSingleOccurrence(
    exprId: ExprId,
    targetVar: VarId,
    valueExpr: ExprId
  ): ExprId {
    if ((exprId as i32) < 0) return -1 as ExprId;
    if (this.isTargetVar(exprId, targetVar)) return valueExpr;
    let b: ptr<DaeBuilder> = this.dae;
    let rec: ptr<DaeExprRec> = b.exprPtr(exprId);

    if (rec.kind == DB_EXPR_NEG) {
      return this.invertSingleOccurrence(rec.left as ExprId, targetVar, b.exprNeg(valueExpr));
    }
    if (rec.kind == DB_EXPR_BIN) {
      let l: ExprId = rec.left as ExprId;
      let r: ExprId = rec.right as ExprId;
      let lHas: bool = this.containsVar(l, targetVar);
      let rHas: bool = this.containsVar(r, targetVar);
      if (lHas == rHas) return -1 as ExprId;
      let varSide: ExprId = l if lHas else r;
      let other: ExprId = r if lHas else l;
      let op: i32 = rec.op;
      if (op == DB_OP_ADD) {
        return this.invertSingleOccurrence(varSide, targetVar, b.exprBin(DaeBinOp.Sub, valueExpr, other));
      }
      if (op == DB_OP_SUB) {
        let nextVal: ExprId = b.exprBin(DaeBinOp.Add, valueExpr, other) if lHas else b.exprBin(DaeBinOp.Sub, other, valueExpr);
        return this.invertSingleOccurrence(varSide, targetVar, nextVal);
      }
      if (op == DB_OP_MUL) {
        return this.invertSingleOccurrence(varSide, targetVar, b.exprBin(DaeBinOp.Div, valueExpr, other));
      }
      if (op == DB_OP_DIV) {
        let nextVal: ExprId = b.exprBin(DaeBinOp.Mul, valueExpr, other) if lHas else b.exprBin(DaeBinOp.Div, other, valueExpr);
        return this.invertSingleOccurrence(varSide, targetVar, nextVal);
      }
      if (op == DB_OP_POW && lHas) {
        let invExp: ExprId = b.exprBin(DaeBinOp.Div, b.exprReal(1.0), other);
        return this.invertSingleOccurrence(varSide, targetVar, b.exprBin(DaeBinOp.Pow, valueExpr, invExp));
      }
    }
    if (rec.kind == DB_EXPR_CALL) {
      let tag: i32 = rec.op;
      let inner: ExprId = rec.left as ExprId;
      if (tag == (FacetCallTag.CallExp as i32)) {
        return this.invertSingleOccurrence(inner, targetVar, dbExprCall1(b, FacetCallTag.CallLog, "log" as usize, 3, valueExpr));
      }
      if (tag == (FacetCallTag.CallLog as i32)) {
        return this.invertSingleOccurrence(inner, targetVar, dbExprCall1(b, FacetCallTag.CallExp, "exp" as usize, 3, valueExpr));
      }
      if (tag == (FacetCallTag.CallSqrt as i32)) {
        return this.invertSingleOccurrence(inner, targetVar, b.exprBin(DaeBinOp.Mul, valueExpr, valueExpr));
      }
    }
    return -1 as ExprId;
  }

  // Isolates `targetVar` in `eqId`: explicit -> linear A*x+B=0 -> single-occurrence peeling.
  isolateSymbolically(eqId: EqId, targetVar: VarId): ExprId {
    let explicitRhs: ExprId = this.isExplicitlySolvable(eqId, targetVar);
    if ((explicitRhs as i32) >= 0) return explicitRhs;

    let eq: ptr<DaeEqRec> = this.dae.eqPtr(eqId);
    if ((eq as usize) == 0) return -1 as ExprId;
    let b: ptr<DaeBuilder> = this.dae;
    let lhs: ExprId = eq.lhs as ExprId;
    let rhs: ExprId = eq.rhs as ExprId;
    let residual: ExprId = b.exprBin(DaeBinOp.Sub, lhs, rhs);

    let lc: LinearCoeffs = this.extractLinearCoeffs(residual, targetVar);
    if (lc.ok && !this.isZeroExpr(lc.aId)) {
      return b.exprBin(DaeBinOp.Div, b.exprNeg(lc.bId), lc.aId);
    }

    let lCnt: i32 = this.countOccurrences(lhs, targetVar);
    let rCnt: i32 = this.countOccurrences(rhs, targetVar);
    if (lCnt == 1 && rCnt == 0) {
      let res: ExprId = this.invertSingleOccurrence(lhs, targetVar, rhs);
      if ((res as i32) >= 0) return res;
    }
    if (rCnt == 1 && lCnt == 0) {
      let res: ExprId = this.invertSingleOccurrence(rhs, targetVar, lhs);
      if ((res as i32) >= 0) return res;
    }
    if (this.countOccurrences(residual, targetVar) == 1) {
      let res: ExprId = this.invertSingleOccurrence(residual, targetVar, b.exprReal(0.0));
      if ((res as i32) >= 0) return res;
    }
    return -1 as ExprId;
  }

  buildExecutionBlocks(
    eqOrder: ptr<EqId>,
    varOrder: ptr<VarId>,
    n: i32,
    outBlocks: ptr<ExecBlock>
  ): i32 {
    let cnt: i32 = 0;
    for (let i: i32 = 0; i < n; i += 1) {
      let eqId: EqId = eqOrder[i];
      let vId: VarId = varOrder[i];
      let iso: ExprId = this.isolateSymbolically(eqId, vId);
      if ((iso as i32) >= 0) {
        outBlocks[i] = ExecBlock {
          kind: ExecBlockKind.Single,
          varIdx: vId,
          exprId: iso,
          eqIdx: eqId,
        };
      } else {
        outBlocks[i] = ExecBlock {
          kind: ExecBlockKind.System,
          varIdx: vId,
          exprId: -1 as ExprId,
          eqIdx: eqId,
        };
      }
      cnt += 1;
    }
    return cnt;
  }
}

// ============================================================================
// 4. XLA-Style Fused Operator & Equation Kernel Compiler (fused_kernel.ts)
// ============================================================================

export enum FusedOp {
  FusedLoadEnv = 0,
  FusedLoadReg = 1,
  FusedLoadConst = 2,
  FusedAdd = 3,
  FusedSub = 4,
  FusedMul = 5,
  FusedDiv = 6,
  FusedPow = 7,
  FusedNeg = 8,
  FusedSin = 9,
  FusedCos = 10,
  FusedTan = 11,
  FusedExp = 12,
  FusedLog = 13,
  FusedSqrt = 14,
  FusedTanh = 15,
  FusedAbs = 16,
  FusedIfSelect = 17,
  FusedStoreEnv = 18
}

export struct FusedAdKernel {
  dae: ptr<DaeBuilder>;
  enableCse: bool;
  regCount: i32;
  eliminatedWrites: i32;
  eliminatedSubexpressions: i32;

  instCount: i32;
  instCap: i32;
  ops: ptr<i32>;
  dstRegs: ptr<i32>;
  argA: ptr<i32>;
  argB: ptr<i32>;
  argC: ptr<i32>;
  constVals: ptr<f64>;

  // CSE hash table over (op, argA, argB, argC, f64Bits)
  cseBuckets: ptr<i32>;
  cseCap: i32;
  f64Scratch: ptr<f64>;

  // Register map per DAE variable: regId (>=0 if resident in register)
  varToReg: ptr<i32>;
  varPersistent: ptr<i32>;
  varCap: i32;

  create(dae: ptr<DaeBuilder>, enableCse: bool): ptr<FusedAdKernel> {
    let k: ptr<FusedAdKernel> = stdAlloc(sizeof(FusedAdKernel) as i32) as ptr<FusedAdKernel>;
    k.dae = dae;
    k.enableCse = enableCse;
    k.regCount = 0;
    k.eliminatedWrites = 0;
    k.eliminatedSubexpressions = 0;

    k.instCount = 0;
    k.instCap = 128;
    k.ops = stdAlloc(k.instCap * 4) as ptr<i32>;
    k.dstRegs = stdAlloc(k.instCap * 4) as ptr<i32>;
    k.argA = stdAlloc(k.instCap * 4) as ptr<i32>;
    k.argB = stdAlloc(k.instCap * 4) as ptr<i32>;
    k.argC = stdAlloc(k.instCap * 4) as ptr<i32>;
    k.constVals = stdAlloc(k.instCap * 8) as ptr<f64>;

    k.cseCap = 256;
    k.cseBuckets = stdAlloc(k.cseCap * 4) as ptr<i32>;
    for (let i: i32 = 0; i < k.cseCap; i += 1) k.cseBuckets[i] = -1;
    k.f64Scratch = stdAlloc(8) as ptr<f64>;

    let vc: i32 = dae.varCount if dae.varCount > 16 else 64;
    k.varCap = vc;
    k.varToReg = stdAlloc(vc * 4) as ptr<i32>;
    k.varPersistent = stdAlloc(vc * 4) as ptr<i32>;
    for (let i: i32 = 0; i < vc; i += 1) {
      k.varToReg[i] = -1;
      k.varPersistent[i] = 1;
    }
    return k;
  }

  setVarPersistent(varId: VarId, persistent: bool): void {
    let idx: i32 = varId as i32;
    if (idx >= 0 && idx < this.varCap) this.varPersistent[idx] = 1 if persistent else 0;
  }

  hashInst(op: i32, a: i32, b: i32, c: i32, val: f64): i32 {
    this.f64Scratch[0] = val;
    let bits: u64 = load<u64>(this.f64Scratch as usize);
    let h: u32 = 2166136261u32;
    h = (h ^ (op as u32)) * (16777619u32);
    h = (h ^ (a as u32)) * (16777619u32);
    h = (h ^ (b as u32)) * (16777619u32);
    h = (h ^ (c as u32)) * (16777619u32);
    h = (h ^ ((bits & (0xffffffff as u64)) as u32)) * (16777619u32);
    h = (h ^ (((bits >> 32) & (0xffffffff as u64)) as u32)) * (16777619u32);
    return (h as i32) & 0x7fffffff;
  }

  emitRaw(op: FusedOp, a: i32, b: i32, c: i32, val: f64): i32 {
    let opI: i32 = op as i32;
    if (this.enableCse && op != FusedOp.FusedStoreEnv) {
      let h: i32 = this.hashInst(opI, a, b, c, val);
      let mask: i32 = this.cseCap - 1;
      let slot: i32 = h & mask;
      while (this.cseBuckets[slot] >= 0) {
        let ex: i32 = this.cseBuckets[slot];
        this.f64Scratch[0] = val;
        let bNew: u64 = load<u64>(this.f64Scratch as usize);
        this.f64Scratch[0] = this.constVals[ex];
        let bEx: u64 = load<u64>(this.f64Scratch as usize);
        if (
          this.ops[ex] == opI &&
          this.argA[ex] == a &&
          this.argB[ex] == b &&
          this.argC[ex] == c &&
          bNew == bEx
        ) {
          this.eliminatedSubexpressions += 1;
          return this.dstRegs[ex];
        }
        slot = (slot + 1) & mask;
      }
      if ((this.instCount + 1) * 10 >= this.cseCap * 7) {
        let nc: i32 = this.cseCap * 2;
        let nb: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
        for (let i: i32 = 0; i < nc; i += 1) nb[i] = -1;
        let nMask: i32 = nc - 1;
        for (let idx: i32 = 0; idx < this.instCount; idx += 1) {
          if (this.ops[idx] == (FusedOp.FusedStoreEnv as i32)) continue;
          let s2: i32 = this.hashInst(this.ops[idx], this.argA[idx], this.argB[idx], this.argC[idx], this.constVals[idx]) & nMask;
          while (nb[s2] >= 0) s2 = (s2 + 1) & nMask;
          nb[s2] = idx;
        }
        this.cseBuckets = nb;
        this.cseCap = nc;
      }
    }

    if (this.instCount >= this.instCap) {
      let nc: i32 = this.instCap * 2;
      let no: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nd: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let na: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nb: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let ncc: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nv: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
      for (let i: i32 = 0; i < this.instCount; i += 1) {
        no[i] = this.ops[i];
        nd[i] = this.dstRegs[i];
        na[i] = this.argA[i];
        nb[i] = this.argB[i];
        ncc[i] = this.argC[i];
        nv[i] = this.constVals[i];
      }
      this.ops = no;
      this.dstRegs = nd;
      this.argA = na;
      this.argB = nb;
      this.argC = ncc;
      this.constVals = nv;
      this.instCap = nc;
    }

    let idx: i32 = this.instCount;
    let dst: i32 = -1 if op == FusedOp.FusedStoreEnv else this.regCount;
    if (op != FusedOp.FusedStoreEnv) this.regCount += 1;
    this.ops[idx] = opI;
    this.dstRegs[idx] = dst;
    this.argA[idx] = a;
    this.argB[idx] = b;
    this.argC[idx] = c;
    this.constVals[idx] = val;
    this.instCount = idx + 1;

    if (this.enableCse && op != FusedOp.FusedStoreEnv) {
      let h2: i32 = this.hashInst(opI, a, b, c, val);
      let mask2: i32 = this.cseCap - 1;
      let slot2: i32 = h2 & mask2;
      while (this.cseBuckets[slot2] >= 0) slot2 = (slot2 + 1) & mask2;
      this.cseBuckets[slot2] = idx;
    }
    return dst;
  }

  compileExpr(exprId: ExprId): i32 {
    let eid: i32 = exprId as i32;
    if (eid < 0 || eid >= this.dae.exprCount) return this.emitRaw(FusedOp.FusedLoadConst, 0, 0, 0, 0.0);
    let rec: ptr<DaeExprRec> = this.dae.exprPtr(exprId);
    let kind: i32 = rec.kind;

    if (kind == DB_EXPR_REAL) return this.emitRaw(FusedOp.FusedLoadConst, 0, 0, 0, rec.realVal);
    if (kind == DB_EXPR_INT || kind == DB_EXPR_BOOL) return this.emitRaw(FusedOp.FusedLoadConst, 0, 0, 0, rec.data1 as f64);
    if (kind == DB_EXPR_VAR) {
      let vIdx: i32 = rec.data1;
      if (vIdx >= 0 && vIdx < this.varCap && this.varToReg[vIdx] >= 0) {
        return this.varToReg[vIdx];
      }
      return this.emitRaw(FusedOp.FusedLoadEnv, vIdx, 0, 0, 0.0);
    }
    if (kind == DB_EXPR_NEG) {
      let r0: i32 = this.compileExpr(rec.left as ExprId);
      return this.emitRaw(FusedOp.FusedNeg, r0, 0, 0, 0.0);
    }
    if (kind == DB_EXPR_BIN) {
      let l: i32 = this.compileExpr(rec.left as ExprId);
      let r: i32 = this.compileExpr(rec.right as ExprId);
      let op: i32 = rec.op;
      if (op == DB_OP_ADD) return this.emitRaw(FusedOp.FusedAdd, l, r, 0, 0.0);
      if (op == DB_OP_SUB) return this.emitRaw(FusedOp.FusedSub, l, r, 0, 0.0);
      if (op == DB_OP_MUL) return this.emitRaw(FusedOp.FusedMul, l, r, 0, 0.0);
      if (op == DB_OP_DIV) return this.emitRaw(FusedOp.FusedDiv, l, r, 0, 0.0);
      if (op == DB_OP_POW) return this.emitRaw(FusedOp.FusedPow, l, r, 0, 0.0);
    }
    if (kind == DB_EXPR_IF) {
      let rc: i32 = this.compileExpr(rec.data1 as ExprId);
      let rt: i32 = this.compileExpr(rec.left as ExprId);
      let re: i32 = this.compileExpr(rec.right as ExprId);
      return this.emitRaw(FusedOp.FusedIfSelect, rc, rt, re, 0.0);
    }
    if (kind == DB_EXPR_CALL) {
      let r0: i32 = this.compileExpr(rec.left as ExprId);
      let tag: i32 = rec.op;
      if (tag == (FacetCallTag.CallSin as i32)) return this.emitRaw(FusedOp.FusedSin, r0, 0, 0, 0.0);
      if (tag == (FacetCallTag.CallCos as i32)) return this.emitRaw(FusedOp.FusedCos, r0, 0, 0, 0.0);
      if (tag == (FacetCallTag.CallTan as i32)) return this.emitRaw(FusedOp.FusedTan, r0, 0, 0, 0.0);
      if (tag == (FacetCallTag.CallExp as i32)) return this.emitRaw(FusedOp.FusedExp, r0, 0, 0, 0.0);
      if (tag == (FacetCallTag.CallLog as i32)) return this.emitRaw(FusedOp.FusedLog, r0, 0, 0, 0.0);
      if (tag == (FacetCallTag.CallSqrt as i32)) return this.emitRaw(FusedOp.FusedSqrt, r0, 0, 0, 0.0);
      if (tag == (FacetCallTag.CallTanh as i32)) return this.emitRaw(FusedOp.FusedTanh, r0, 0, 0, 0.0);
      if (tag == (FacetCallTag.CallAbs as i32)) return this.emitRaw(FusedOp.FusedAbs, r0, 0, 0, 0.0);
    }
    return this.emitRaw(FusedOp.FusedLoadConst, 0, 0, 0, 0.0);
  }

  compileBlocks(blocks: ptr<ExecBlock>, nBlocks: i32): void {
    for (let i: i32 = 0; i < nBlocks; i += 1) {
      let blk: ExecBlock = blocks[i];
      if (blk.kind != ExecBlockKind.Single) continue;
      let reg: i32 = this.compileExpr(blk.exprId);
      let vIdx: i32 = blk.varIdx as i32;
      if (vIdx >= 0 && vIdx < this.varCap) {
        this.varToReg[vIdx] = reg;
        if (this.varPersistent[vIdx] != 0) {
          this.emitRaw(FusedOp.FusedStoreEnv, vIdx, reg, 0, 0.0);
        } else {
          this.eliminatedWrites += 1;
        }
      }
    }
  }

  evaluate(env: ptr<f64>, regs: ptr<f64>): void {
    fusedKernelEval(this, env, regs);
  }

  // Lowers the fused register-allocated kernel into an AdTape for reverse-mode gradients & HVP.
  toAdTape(outVarTapeNodes: ptr<i32>): ptr<AdTape> {
    let tape: ptr<AdTape> = AdTape.create(this.instCount + 16);
    let regToNode: ptr<i32> = stdAlloc((this.regCount if this.regCount > 0 else 1) * 4) as ptr<i32>;
    for (let i: i32 = 0; i < this.instCount; i += 1) {
      let op: FusedOp = this.ops[i] as FusedOp;
      let dst: i32 = this.dstRegs[i];
      let a: i32 = this.argA[i];
      let b: i32 = this.argB[i];
      switch (op) {
        FusedLoadEnv => { regToNode[dst] = tape.pushVar(a); },
        FusedLoadConst => { regToNode[dst] = tape.pushConst(this.constVals[i]); },
        FusedAdd => { regToNode[dst] = tape.pushAdd(regToNode[a], regToNode[b]); },
        FusedSub => { regToNode[dst] = tape.pushSub(regToNode[a], regToNode[b]); },
        FusedMul => { regToNode[dst] = tape.pushMul(regToNode[a], regToNode[b]); },
        FusedDiv => { regToNode[dst] = tape.pushDiv(regToNode[a], regToNode[b]); },
        FusedPow => { regToNode[dst] = tape.pushPow(regToNode[a], regToNode[b]); },
        FusedNeg => { regToNode[dst] = tape.pushNeg(regToNode[a]); },
        FusedSin => { regToNode[dst] = tape.pushSin(regToNode[a]); },
        FusedCos => { regToNode[dst] = tape.pushCos(regToNode[a]); },
        FusedTan => { regToNode[dst] = tape.pushTan(regToNode[a]); },
        FusedExp => { regToNode[dst] = tape.pushExp(regToNode[a]); },
        FusedLog => { regToNode[dst] = tape.pushLog(regToNode[a]); },
        FusedSqrt => { regToNode[dst] = tape.pushSqrt(regToNode[a]); },
        FusedStoreEnv => {
          if ((outVarTapeNodes as usize) != 0 && a >= 0) outVarTapeNodes[a] = regToNode[b];
        },
        _ => {}
      }
    }
    return tape;
  }

  emitSource(outBuf: usize): void {
    stdBufStr(outBuf, "fn evaluateFused(env: ptr<f64>, regs: ptr<f64>): void {\n" as ptr<u8>);
    for (let i: i32 = 0; i < this.instCount; i += 1) {
      let op: FusedOp = this.ops[i] as FusedOp;
      let dst: i32 = this.dstRegs[i];
      let a: i32 = this.argA[i];
      let b: i32 = this.argB[i];
      stdBufStr(outBuf, "  " as ptr<u8>);
      if (op == FusedOp.FusedStoreEnv) {
        stdBufStr(outBuf, "env[" as ptr<u8>);
        stdBufI32(outBuf, a);
        stdBufStr(outBuf, "] = r" as ptr<u8>);
        stdBufI32(outBuf, b);
        stdBufStr(outBuf, ";\n" as ptr<u8>);
      } else {
        stdBufStr(outBuf, "let r" as ptr<u8>);
        stdBufI32(outBuf, dst);
        stdBufStr(outBuf, ": f64 = " as ptr<u8>);
        switch (op) {
          FusedLoadEnv => { stdBufStr(outBuf, "env[" as ptr<u8>); stdBufI32(outBuf, a); stdBufByte(outBuf, 93); },
          FusedLoadConst => { stdBufI32(outBuf, this.constVals[i] as i32); },
          FusedAdd => { stdBufByte(outBuf, 114); stdBufI32(outBuf, a); stdBufStr(outBuf, " + r" as ptr<u8>); stdBufI32(outBuf, b); },
          FusedSub => { stdBufByte(outBuf, 114); stdBufI32(outBuf, a); stdBufStr(outBuf, " - r" as ptr<u8>); stdBufI32(outBuf, b); },
          FusedMul => { stdBufByte(outBuf, 114); stdBufI32(outBuf, a); stdBufStr(outBuf, " * r" as ptr<u8>); stdBufI32(outBuf, b); },
          FusedDiv => { stdBufByte(outBuf, 114); stdBufI32(outBuf, a); stdBufStr(outBuf, " / r" as ptr<u8>); stdBufI32(outBuf, b); },
          FusedNeg => { stdBufStr(outBuf, "-r" as ptr<u8>); stdBufI32(outBuf, a); },
          _ => { stdBufStr(outBuf, "op(" as ptr<u8>); stdBufI32(outBuf, a); stdBufByte(outBuf, 41); }
        }
        stdBufStr(outBuf, ";\n" as ptr<u8>);
      }
    }
    stdBufStr(outBuf, "}\n" as ptr<u8>);
  }
}

@no_gc
export function fusedKernelEval(k: ptr<FusedAdKernel>, env: ptr<f64>, regs: ptr<f64>): void {
  for (let i: i32 = 0; i < k.instCount; i += 1) {
    let op: FusedOp = k.ops[i] as FusedOp;
    let dst: i32 = k.dstRegs[i];
    let a: i32 = k.argA[i];
    let b: i32 = k.argB[i];
    let c: i32 = k.argC[i];
    switch (op) {
      FusedLoadEnv => { regs[dst] = env[a]; },
      FusedLoadReg => { regs[dst] = regs[a]; },
      FusedLoadConst => { regs[dst] = k.constVals[i]; },
      FusedAdd => { regs[dst] = regs[a] + regs[b]; },
      FusedSub => { regs[dst] = regs[a] - regs[b]; },
      FusedMul => { regs[dst] = regs[a] * regs[b]; },
      FusedDiv => { regs[dst] = regs[a] / regs[b]; },
      FusedPow => { regs[dst] = powF64(regs[a], regs[b]); },
      FusedNeg => { regs[dst] = -regs[a]; },
      FusedSin => { regs[dst] = sinF64(regs[a]); },
      FusedCos => { regs[dst] = cosF64(regs[a]); },
      FusedTan => { regs[dst] = tanF64(regs[a]); },
      FusedExp => { regs[dst] = expF64(regs[a]); },
      FusedLog => { regs[dst] = logF64(regs[a]); },
      FusedSqrt => { regs[dst] = sqrtF64(regs[a]); },
      FusedTanh => { regs[dst] = tanhF64(regs[a]); },
      FusedAbs => { regs[dst] = fabs(regs[a]); },
      FusedIfSelect => { regs[dst] = regs[b] if regs[a] != 0.0 else regs[c]; },
      FusedStoreEnv => { env[a] = regs[b]; },
      _ => {}
    }
  }
}
