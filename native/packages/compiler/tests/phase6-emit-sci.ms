// SPDX-License-Identifier: AGPL-3.0-or-later
// Standalone emitter used by `tools/host/test-phase6-sci.mjs` to emit live WASM-MIR
// and C23-MIR artifacts containing compiler-generated AD (JVP/VJP/HVP) and Interval
// functions for end-to-end execution parity verification.
import { writeFile } from "@modelscript/std/fs";
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { argumentCount, getArgument } from "@modelscript/std/sys";
import { String } from "@modelscript/std/text/string";
import { checkErrorCount } from "../src/check/diag";
import { emitC23Mir } from "../src/emit/c23-mir";
import { emitWasmMir } from "../src/emit/wasm-mir";
import { MirFunc, MirModule } from "../src/ir/mir";
import { computeFuncCanonicalHash, f64ToBits, MirBuilder } from "../src/ir/mir-builder";
import { mirAnalyzeFunc } from "../src/ir/mir-cfg";
import {
  CC_DEFAULT,
  EFF_ALL,
  LINK_EXPORT,
  MIR_OP_BUILTIN,
  MIR_OP_CONST_FLOAT,
  MIR_OP_FADD,
  MIR_OP_FDIV,
  MIR_OP_FMUL,
  MIR_OP_FSUB,
  REG_SEQ,
  TY_MIR_F64,
  UNIF_WORKGROUP,
} from "../src/ir/mir-types";
import { BUILTIN_F64_SQRT } from "../src/ir/types";
import {
  mirBuildHvpFunc,
  mirBuildJvpFunc,
  mirBuildJvpWithPrimalFunc,
  mirBuildVjpFunc,
} from "../src/passes/mir-opt/mir-ad";
import {
  IV_JOIN_HULL,
  IV_JOIN_SPLIT,
  mirBuildIntervalFunc,
} from "../src/passes/mir-opt/mir-interval-lift";

function makeSig(mod: MirModule, nParams: i32): i32 {
  let s = mod.tyExtraUsed;
  for (let i = 0; i < nParams; i += 1) mod.pushTypeExtra(TY_MIR_F64);
  return mod.internFnType(TY_MIR_F64, s, nParams, CC_DEFAULT, EFF_ALL);
}

function buildRosenbrock(mod: MirModule): MirFunc {
  let fn = new MirFunc(-1, "rosen" as usize, 5, makeSig(mod, 2), TY_MIR_F64, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  let bld = new MirBuilder(mod, fn);
  let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb = bld.addBlock(r);
  let x = bld.addFuncParam(TY_MIR_F64);
  let y = bld.addFuncParam(TY_MIR_F64);
  let one = bld.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F64, 0, 0, f64ToBits(1.0), 0);
  let h = bld.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F64, 0, 0, f64ToBits(100.0), 0);
  let omx = bld.appendInst2(MIR_OP_FSUB, TY_MIR_F64, 0, 0, 0 as i64, 0, one, x);
  let t1 = bld.appendInst2(MIR_OP_FMUL, TY_MIR_F64, 0, 0, 0 as i64, 0, omx, omx);
  let x2 = bld.appendInst2(MIR_OP_FMUL, TY_MIR_F64, 0, 0, 0 as i64, 0, x, x);
  let ymx2 = bld.appendInst2(MIR_OP_FSUB, TY_MIR_F64, 0, 0, 0 as i64, 0, y, x2);
  let ymx2_2 = bld.appendInst2(MIR_OP_FMUL, TY_MIR_F64, 0, 0, 0 as i64, 0, ymx2, ymx2);
  let t2 = bld.appendInst2(MIR_OP_FMUL, TY_MIR_F64, 0, 0, 0 as i64, 0, h, ymx2_2);
  let res = bld.appendInst2(MIR_OP_FADD, TY_MIR_F64, 0, 0, 0 as i64, 0, t1, t2);
  bld.setTermRet(bb, res);
  mirAnalyzeFunc(fn);
  computeFuncCanonicalHash(mod, fn);
  mod.addFunc(fn);
  return fn;
}

function buildHypotDiv(mod: MirModule): MirFunc {
  let fn = new MirFunc(-1, "hypot_div" as usize, 9, makeSig(mod, 2), TY_MIR_F64, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  let bld = new MirBuilder(mod, fn);
  let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb = bld.addBlock(r);
  let x = bld.addFuncParam(TY_MIR_F64);
  let y = bld.addFuncParam(TY_MIR_F64);
  let two = bld.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F64, 0, 0, f64ToBits(2.0), 0);
  let x2 = bld.appendInst2(MIR_OP_FMUL, TY_MIR_F64, 0, 0, 0 as i64, 0, x, x);
  let y2 = bld.appendInst2(MIR_OP_FMUL, TY_MIR_F64, 0, 0, 0 as i64, 0, y, y);
  let sum = bld.appendInst2(MIR_OP_FADD, TY_MIR_F64, 0, 0, 0 as i64, 0, x2, y2);
  let norm = bld.appendInst1(MIR_OP_BUILTIN, TY_MIR_F64, 0, BUILTIN_F64_SQRT, 0 as i64, 0, sum);
  let den = bld.appendInst2(MIR_OP_FADD, TY_MIR_F64, 0, 0, 0 as i64, 0, x, two);
  let res = bld.appendInst2(MIR_OP_FDIV, TY_MIR_F64, 0, 0, 0 as i64, 0, norm, den);
  bld.setTermRet(bb, res);
  mirAnalyzeFunc(fn);
  computeFuncCanonicalHash(mod, fn);
  mod.addFunc(fn);
  return fn;
}

function buildQuad(mod: MirModule): MirFunc {
  let fn = new MirFunc(-1, "quad" as usize, 4, makeSig(mod, 1), TY_MIR_F64, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  let bld = new MirBuilder(mod, fn);
  let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb = bld.addBlock(r);
  let x = bld.addFuncParam(TY_MIR_F64);
  let one = bld.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F64, 0, 0, f64ToBits(1.0), 0);
  let omx = bld.appendInst2(MIR_OP_FSUB, TY_MIR_F64, 0, 0, 0 as i64, 0, one, x);
  let res = bld.appendInst2(MIR_OP_FMUL, TY_MIR_F64, 0, 0, 0 as i64, 0, x, omx);
  bld.setTermRet(bb, res);
  mirAnalyzeFunc(fn);
  computeFuncCanonicalHash(mod, fn);
  mod.addFunc(fn);
  return fn;
}

function buildRecip(mod: MirModule): MirFunc {
  let fn = new MirFunc(-1, "recip" as usize, 5, makeSig(mod, 1), TY_MIR_F64, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  let bld = new MirBuilder(mod, fn);
  let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb = bld.addBlock(r);
  let x = bld.addFuncParam(TY_MIR_F64);
  let one = bld.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F64, 0, 0, f64ToBits(1.0), 0);
  let res = bld.appendInst2(MIR_OP_FDIV, TY_MIR_F64, 0, 0, 0 as i64, 0, one, x);
  bld.setTermRet(bb, res);
  mirAnalyzeFunc(fn);
  computeFuncCanonicalHash(mod, fn);
  mod.addFunc(fn);
  return fn;
}

export function main(): i32 {
  arenaInit(32);
  let mod = new MirModule();
  let rosen = buildRosenbrock(mod);
  let g = buildHypotDiv(mod);
  let quad = buildQuad(mod);
  let recip = buildRecip(mod);

  let _jvpR = mirBuildJvpFunc(mod, rosen, "rosen_jvp" as usize, 9);
  let _jvpPR = mirBuildJvpWithPrimalFunc(mod, rosen, "rosen_jvp_pair" as usize, 14);
  let _vjpR = mirBuildVjpFunc(mod, rosen, "rosen_vjp" as usize, 9);
  let _hvpR = mirBuildHvpFunc(mod, rosen, "rosen_hvp" as usize, 9);
  let _vjpG = mirBuildVjpFunc(mod, g, "g_vjp" as usize, 5);
  let _qHull = mirBuildIntervalFunc(mod, quad, "quad_iv_hull" as usize, 12, IV_JOIN_HULL, 1);
  let _qSplit = mirBuildIntervalFunc(mod, quad, "quad_iv_split" as usize, 13, IV_JOIN_SPLIT, 16);
  let _rIv = mirBuildIntervalFunc(mod, recip, "recip_iv" as usize, 8, IV_JOIN_HULL, 1);

  let mode = 0; // 0=wasm, 1=c23
  if (argumentCount() > 0) {
    unsafe {
      let buf = alloc(64) as u8*;
      let n = getArgument(0, buf as usize, 64);
      if (n == 3 && buf[0] == 99u8 && buf[1] == 50u8 && buf[2] == 51u8) mode = 1;
    }
  }

  let out = emitC23Mir(mod) if mode == 1 else emitWasmMir(mod);
  let outName: String = "phase6_sci.c" if mode == 1 else "phase6_sci.wasm";
  let rc = writeFile(outName.data as usize, outName.len, out.data as usize, out.len);
  return 0 if rc >= 0 else 1;
}
