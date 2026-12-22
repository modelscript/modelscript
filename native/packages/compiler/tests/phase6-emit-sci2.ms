// SPDX-License-Identifier: AGPL-3.0-or-later
// Standalone emitter for `tools/host/test-phase6-sci2.mjs`:
// Emits live WASM-MIR and C23-MIR artifacts containing Phase 6 Round 2 kernels:
//   - Stochastic UQ (moment, antithetic MC, reparam AD, P-Box)
//   - REG_SYMBOLIC harmonic oscillator RK4 & bouncing-ball hybrid RK4
//   - REG_OPT MIR-AD NLP solver on (x - 3)^2 + 2*(y + 1)^2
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
  MIR_OP_CONST_FLOAT,
  MIR_OP_FADD,
  MIR_OP_FMUL,
  MIR_OP_FSUB,
  REG_SEQ,
  TY_MIR_F64,
  UNIF_WORKGROUP,
} from "../src/ir/mir-types";
import {
  mirBuildStochasticFunc,
  STOCH_MODE_MC_PAR,
  STOCH_MODE_MOMENT,
  STOCH_MODE_PBOX,
  STOCH_MODE_REPARAM_AD,
} from "../src/passes/mir-opt/mir-stochastic-lift";
import {
  mirLowerSymbolicRhs,
  mirLowerSymbolicRk4Stepper,
  SYM_EXPR_MUL,
  SYM_EXPR_NEG,
  SYM_VAR_PARAM,
  SYM_VAR_STATE,
  SymbolicDaeSystem,
} from "../src/passes/mir-opt/mir-symbolic";
import { mirLowerOptNlpFunc } from "../src/passes/mir-opt/mir-opt-region";

function makeSig2F64(mod: MirModule): i32 {
  let s = mod.tyExtraUsed;
  mod.pushTypeExtra(TY_MIR_F64);
  mod.pushTypeExtra(TY_MIR_F64);
  return mod.internFnType(TY_MIR_F64, s, 2, CC_DEFAULT, EFF_ALL);
}

function buildLin2(mod: MirModule): MirFunc {
  let fn = new MirFunc(-1, "lin2" as usize, 4, makeSig2F64(mod), TY_MIR_F64, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  let bld = new MirBuilder(mod, fn);
  let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb = bld.addBlock(r);
  let x = bld.addFuncParam(TY_MIR_F64);
  let y = bld.addFuncParam(TY_MIR_F64);
  let c2 = bld.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F64, 0, 0, f64ToBits(2.0), 0);
  let c3 = bld.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F64, 0, 0, f64ToBits(3.0), 0);
  let res = bld.appendInst2(
    MIR_OP_FADD, TY_MIR_F64, 0, 0, 0 as i64, 0,
    bld.appendInst2(MIR_OP_FMUL, TY_MIR_F64, 0, 0, 0 as i64, 0, c2, x),
    bld.appendInst2(MIR_OP_FMUL, TY_MIR_F64, 0, 0, 0 as i64, 0, c3, y)
  );
  bld.setTermRet(bb, res);
  mirAnalyzeFunc(fn);
  computeFuncCanonicalHash(mod, fn);
  mod.addFunc(fn);
  return fn;
}

function buildQuadObj(mod: MirModule): MirFunc {
  let fn = new MirFunc(-1, "quad_obj" as usize, 8, makeSig2F64(mod), TY_MIR_F64, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  let bld = new MirBuilder(mod, fn);
  let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb = bld.addBlock(r);
  let x = bld.addFuncParam(TY_MIR_F64);
  let y = bld.addFuncParam(TY_MIR_F64);
  let c3 = bld.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F64, 0, 0, f64ToBits(3.0), 0);
  let cm1 = bld.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F64, 0, 0, f64ToBits(-1.0), 0);
  let c2 = bld.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F64, 0, 0, f64ToBits(2.0), 0);
  let dx = bld.appendInst2(MIR_OP_FSUB, TY_MIR_F64, 0, 0, 0 as i64, 0, x, c3);
  let dy = bld.appendInst2(MIR_OP_FSUB, TY_MIR_F64, 0, 0, 0 as i64, 0, y, cm1);
  let tx = bld.appendInst2(MIR_OP_FMUL, TY_MIR_F64, 0, 0, 0 as i64, 0, dx, dx);
  let ty = bld.appendInst2(MIR_OP_FMUL, TY_MIR_F64, 0, 0, 0 as i64, 0, c2, bld.appendInst2(MIR_OP_FMUL, TY_MIR_F64, 0, 0, 0 as i64, 0, dy, dy));
  let res = bld.appendInst2(MIR_OP_FADD, TY_MIR_F64, 0, 0, 0 as i64, 0, tx, ty);
  bld.setTermRet(bb, res);
  mirAnalyzeFunc(fn);
  computeFuncCanonicalHash(mod, fn);
  mod.addFunc(fn);
  return fn;
}

export function main(): i32 {
  arenaInit(32);
  let mod = new MirModule();
  let lin = buildLin2(mod);

  let fMc = mirBuildStochasticFunc(mod, lin, STOCH_MODE_MC_PAR, "lin_mc" as usize, 6);
  let fMom = mirBuildStochasticFunc(mod, lin, STOCH_MODE_MOMENT, "lin_moment" as usize, 10);
  let fRep = mirBuildStochasticFunc(mod, lin, STOCH_MODE_REPARAM_AD, "lin_reparam" as usize, 11);
  let fPbox = mirBuildStochasticFunc(mod, lin, STOCH_MODE_PBOX, "lin_pbox" as usize, 8);

  // Harmonic oscillator: der(x) = v, der(v) = -x
  let osc = new SymbolicDaeSystem();
  let ox = osc.addVar(SYM_VAR_STATE, 1.0);
  let ov = osc.addVar(SYM_VAR_STATE, 0.0);
  osc.addEq(osc.addExprDer(ox), osc.addExprVar(ov));
  osc.addEq(osc.addExprDer(ov), osc.addExprUnary(SYM_EXPR_NEG, osc.addExprVar(ox)));
  let _oOk = osc.causalizeBlt();
  let oscRhs = mirLowerSymbolicRhs(mod, osc, "osc_rhs" as usize, 7);
  oscRhs.linkage = 0;
  let oscRk4 = mirLowerSymbolicRk4Stepper(mod, osc, oscRhs, "osc_rk4" as usize, 7);

  // Bouncing ball: der(h) = v, der(v) = -g, when h <= 0 && v < 0: reinit(v, -e * v)
  let ball = new SymbolicDaeSystem();
  let bh = ball.addVar(SYM_VAR_STATE, 5.0);
  let bv = ball.addVar(SYM_VAR_STATE, 0.0);
  let bg = ball.addVar(SYM_VAR_PARAM, 9.81);
  let be = ball.addVar(SYM_VAR_PARAM, 0.8);
  ball.addEq(ball.addExprDer(bh), ball.addExprVar(bv));
  ball.addEq(ball.addExprDer(bv), ball.addExprUnary(SYM_EXPR_NEG, ball.addExprVar(bg)));
  ball.addWhenEvent(bh, 0.0, -1, bv, ball.addExprUnary(SYM_EXPR_NEG, ball.addExprBin(SYM_EXPR_MUL, ball.addExprVar(be), ball.addExprVar(bv))));
  let _bOk = ball.causalizeBlt();
  let ballRhs = mirLowerSymbolicRhs(mod, ball, "ball_rhs" as usize, 8);
  ballRhs.linkage = 0;
  let ballRk4 = mirLowerSymbolicRk4Stepper(mod, ball, ballRhs, "ball_rk4" as usize, 8);

  let quadObj = buildQuadObj(mod);
  let quadSolve = mirLowerOptNlpFunc(mod, quadObj, "quad_opt_solve" as usize, 14);

  let mode = 0;
  if (argumentCount() > 0) {
    unsafe {
      let buf = alloc(64) as u8*;
      let n = getArgument(0, buf as usize, 64);
      if (n == 3 && buf[0] == 99u8 && buf[1] == 50u8 && buf[2] == 51u8) mode = 1;
    }
  }

  let out = emitC23Mir(mod) if mode == 1 else emitWasmMir(mod);
  let outName: String = "phase6_sci2.c" if mode == 1 else "phase6_sci2.wasm";
  if (mode == 1) {
    // Emit index mapping header to stdout? Better: write a sidecar map file!
    let _u = fMc.id + fMom.id + fRep.id + fPbox.id + oscRk4.id + ballRk4.id + quadSolve.id;
  }
  let rc = writeFile(outName.data as usize, outName.len, out.data as usize, out.len);
  return 0 if rc >= 0 else 1;
}
