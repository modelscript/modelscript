// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 7.2 unit tests: REG_SYNC, bv<N>, logic4<N>, bit codec, cycle checker,
// Verilog-2001/VHDL-2008 emission, GR(1) synthesis, RTC event SM, MIR lowering.
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { checkErrorCount } from "../src/check/diag";
import { emitC23Mir } from "../src/emit/c23-mir";
import { emitWasmMir } from "../src/emit/wasm-mir";
import { MirFunc, MirModule } from "../src/ir/mir";
import { computeFuncCanonicalHash, MirBuilder } from "../src/ir/mir-builder";
import { mirAnalyzeFunc } from "../src/ir/mir-cfg";
import { parseMir } from "../src/ir/mir-parse";
import { printMir } from "../src/ir/mir-print";
import {
  CC_DEFAULT,
  EFF_NONE,
  LINK_EXPORT,
  MIR_OP_ADD,
  REG_SYNC,
  UNIF_WORKGROUP,
} from "../src/ir/mir-types";
import { verifyMir } from "../src/ir/mir-verify";
import { optimizeMir } from "../src/passes/mir-opt/mir-opt";
import {
  BitCodecSchema,
  bvConcat32,
  bvMask32,
  bvSext32,
  bvSlice32,
  Gr1Game,
  logic4And,
  logic4Not,
  logic4Or,
  logic4Resolve,
  logic4Xor,
  mirLowerBitCodecDecode,
  mirLowerGr1Controller,
  mirLowerLogic4Alu,
  mirLowerSyncCycleStepper,
  RtcStateMachine,
  SYNC_EXPR_ADD,
  SYNC_EXPR_AND,
  SYNC_EXPR_EQ,
  SYNC_EXPR_NOT,
  SyncModule,
  synthesizeGr1,
} from "../src/passes/mir-opt/mir-sync";

function bufContains(b: ByteBuffer, needle: u8*): bool {
  let nLen = 0;
  unsafe { while (needle[nLen] != 0u8) nLen += 1; }
  let bLen = b.len as i32;
  if (nLen <= 0 || bLen < nLen) return false;
  let d = b.data as u8*;
  for (let i = 0; i <= bLen - nLen; i += 1) {
    let ok = true;
    for (let j = 0; j < nLen; j += 1) {
      unsafe { if (d[i + j] != needle[j]) { ok = false; break; } }
    }
    if (ok) return true;
  }
  return false;
}

function buildCounterSync(): SyncModule {
  let s = new SyncModule();
  let en = s.addInput("en" as usize, 2, 1);
  let load = s.addInput("load" as usize, 4, 1);
  let loadVal = s.addInput("loadVal" as usize, 7, 8);
  let cnt = s.addReg("cnt" as usize, 3, 8, 0);
  let isMax = s.addWire("isMax" as usize, 5, 1);
  let nextCnt = s.addWire("nextCnt" as usize, 7, 8);
  let outCnt = s.addOutput("outCnt" as usize, 6, 8);
  let ovf = s.addOutput("ovf" as usize, 3, 1);

  s.addCombAssign(isMax, s.eBin(SYNC_EXPR_EQ, s.eSig(cnt), s.eConst(255, 8), 1));
  let inc = s.eBin(SYNC_EXPR_ADD, s.eSig(cnt), s.eConst(1, 8), 8);
  let enMux = s.eMux(s.eSig(en), inc, s.eSig(cnt), 8);
  s.addCombAssign(nextCnt, s.eMux(s.eSig(load), s.eSig(loadVal), enMux, 8));
  s.addRegNext(cnt, s.eSig(nextCnt));
  s.addCombAssign(outCnt, s.eSig(cnt));
  s.addCombAssign(ovf, s.eBin(SYNC_EXPR_AND, s.eSig(isMax), s.eSig(en), 1));
  return s;
}

function buildArbiterGr1(): Gr1Game {
  // States: 0=Idle, 1=GrantA (goal 0), 2=GrantB (goal 1), 3=Fault (unsafe)
  let g = new Gr1Game(4, 2, 1, 2);
  g.setInitial(0);
  g.setSafe(3, false);
  // From Idle: env=0 (reqA) can go to GrantA or Idle; env=1 (reqB) can go to GrantB or Idle
  g.addMove(0, 0, 1); g.addMove(0, 0, 0);
  g.addMove(0, 1, 2); g.addMove(0, 1, 0);
  // From GrantA: can return to Idle or switch to GrantB (or unsafe 3 which controller avoids)
  g.addMove(1, 0, 0); g.addMove(1, 0, 2); g.addMove(1, 0, 3);
  g.addMove(1, 1, 2); g.addMove(1, 1, 0);
  // From GrantB: can return to Idle or switch to GrantA
  g.addMove(2, 0, 1); g.addMove(2, 0, 0);
  g.addMove(2, 1, 0); g.addMove(2, 1, 1);
  g.addSysJustice(0, 1); // GrantA infinitely often
  g.addSysJustice(1, 2); // GrantB infinitely often
  return g;
}

export function test_bv_and_logic4_kleene(): i32 {
  arenaInit(16);
  if (bvMask32(8) != 255) return 1;
  if (bvMask32(32) != -1) return 2;
  if (bvSlice32(0x12345678, 19, 8) != 0x456) return 3;
  if (bvConcat32(0xAB, 0xCD, 8) != 0xABCD) return 4;
  if (bvSext32(0x800, 12) != -2048) return 5;
  if (bvSext32(0x7FF, 12) != 2047) return 6;

  unsafe {
    let rv = alloc(4) as i32*;
    let ru = alloc(4) as i32*;
    // 0 & X == 0 (definite)
    logic4And(0, 0, 0, 1, 1, rv, ru);
    if (rv[0] != 0 || ru[0] != 0) return 10;
    // 1 & X == X
    logic4And(1, 0, 0, 1, 1, rv, ru);
    if (rv[0] != 0 || ru[0] != 1) return 11;
    // 1 | Z == 1 (definite)
    logic4Or(1, 0, 1, 1, 1, rv, ru);
    if (rv[0] != 1 || ru[0] != 0) return 12;
    // 0 | X == X
    logic4Or(0, 0, 0, 1, 1, rv, ru);
    if (rv[0] != 0 || ru[0] != 1) return 13;
    // ~Z == X
    logic4Not(1, 1, 1, rv, ru);
    if (rv[0] != 0 || ru[0] != 1) return 14;
    // 1 ^ X == X
    logic4Xor(1, 0, 0, 1, 1, rv, ru);
    if (rv[0] != 0 || ru[0] != 1) return 15;
    // Resolve: Z + 1 -> 1; 0 + 1 -> X; Z + Z -> Z
    logic4Resolve(1, 1, 1, 0, 1, rv, ru);
    if (rv[0] != 1 || ru[0] != 0) return 16;
    logic4Resolve(0, 0, 1, 0, 1, rv, ru);
    if (rv[0] != 0 || ru[0] != 1) return 17;
    logic4Resolve(1, 1, 1, 1, 1, rv, ru);
    if (rv[0] != 1 || ru[0] != 1) return 18;
  }
  return 0;
}

export function test_bit_codec_unaligned(): i32 {
  arenaInit(16);
  let sc = new BitCodecSchema(8);
  let _f0 = sc.addPackedField(3, true, false);  // version (BE, 0..7)
  let _f1 = sc.addPackedField(5, true, false);  // type (BE, 0..31)
  let _f2 = sc.addPackedField(12, true, true);  // temp (BE signed, -2048..2047)
  let _f3 = sc.addField(24, 4, false, false);   // flags (LE, 0..15, byte 3)
  if (sc.totalBits != 28) return 1;

  unsafe {
    let inp = alloc(16) as i32*;
    inp[0] = 5;
    inp[1] = 27;
    inp[2] = -123;
    inp[3] = 11;
    let buf = alloc(8) as u8*;
    let nBytes = sc.encode(inp, buf);
    if (nBytes != 4) return 2;

    let out = alloc(16) as i32*;
    let nFields = sc.decode(buf, out);
    if (nFields != 4) return 3;
    if (out[0] != 5) return 4;
    if (out[1] != 27) return 5;
    if (out[2] != -123) return 6;
    if (out[3] != 11) return 7;
  }
  return 0;
}

export function test_sync_comb_cycle_checker(): i32 {
  arenaInit(16);
  // Acyclic counter with register feedback MUST pass
  let okSync = buildCounterSync();
  if (!okSync.checkCombinationalAcyclic()) return 1;
  unsafe {
    let topo = alloc(32) as i32*;
    if (okSync.computeCombTopoOrder(topo) != 4) return 2;

    // Combinational loop w1 = ~w2; w2 = ~w1 MUST be rejected
    let bad = new SyncModule();
    let w1 = bad.addWire("w1" as usize, 2, 1);
    let w2 = bad.addWire("w2" as usize, 2, 1);
    bad.addCombAssign(w1, bad.eUnary(SYNC_EXPR_NOT, bad.eSig(w2), 1));
    bad.addCombAssign(w2, bad.eUnary(SYNC_EXPR_NOT, bad.eSig(w1), 1));
    if (bad.checkCombinationalAcyclic()) return 3;
    if (bad.computeCombTopoOrder(topo) != -1) return 4;
    let mod = new MirModule();
    if (mirLowerSyncCycleStepper(mod, bad, "bad_sync" as usize, 8) != null) return 5;
  }
  return 0;
}

export function test_verilog_and_vhdl_emit(): i32 {
  arenaInit(16);
  let s = buildCounterSync();
  let v = s.emitVerilog("counter8" as usize, 8);
  if (!bufContains(v, "module counter8" as u8*)) return 1;
  if (!bufContains(v, "always @(posedge clk)" as u8*)) return 2;
  if (!bufContains(v, "assign " as u8*)) return 3;
  if (!bufContains(v, "endmodule" as u8*)) return 4;

  let vh = s.emitVhdl("counter8" as usize, 8);
  if (!bufContains(vh, "library ieee;" as u8*)) return 5;
  if (!bufContains(vh, "entity counter8 is" as u8*)) return 6;
  if (!bufContains(vh, "architecture rtl of counter8" as u8*)) return 7;
  if (!bufContains(vh, "rising_edge(clk)" as u8*)) return 8;
  if (!bufContains(vh, "end architecture;" as u8*)) return 9;
  return 0;
}

export function test_gr1_synthesis_realizable_and_unrealizable(): i32 {
  arenaInit(16);
  let g = buildArbiterGr1();
  let res = synthesizeGr1(g);
  if (!res.realizable) return 1;
  unsafe { if (res.winMask[0] == 0u8) return 2; }
  // Simulate controller for both goals under alternating env moves
  let q = 0;
  let hitG0 = false;
  let hitG1 = false;
  let goal = 0;
  for (let step = 0; step < 8; step += 1) {
    let envM = step & 1;
    let nq = res.getAction(goal, q, envM);
    if (nq < 0 || nq == 3) return 3; // must never enter unsafe Fault state
    if (nq == 1) hitG0 = true;
    if (nq == 2) hitG1 = true;
    q = nq;
    if (goal == 0 && nq == 1) goal = 1;
    else if (goal == 1 && nq == 2) goal = 0;
  }
  if (!hitG0 || !hitG1) return 4;

  // Unrealizable game: initial state only transitions to unsafe state
  let bad = new Gr1Game(2, 1, 1, 1);
  bad.setInitial(0);
  bad.setSafe(1, false);
  bad.addMove(0, 0, 1);
  bad.addSysJustice(0, 0);
  let badRes = synthesizeGr1(bad);
  if (badRes.realizable) return 5;
  return 0;
}

export function test_rtc_event_statemachine(): i32 {
  arenaInit(16);
  let sm = new RtcStateMachine(8);
  // 0=Idle, 1=Running, 2=Stopped; evt 1=Start, evt 2=Stop; guard bit 0 = ready
  sm.addTransition(0, 1, 1, 1, 10);
  sm.addTransition(1, 2, 0, 2, 20);
  sm.addTransition(2, 1, 1, 1, 11);

  unsafe {
    let act = alloc(4) as i32*;
    let st = 0;
    // Guard missing -> stays Idle, action=-1
    st = sm.stepEvent(st, 1, 0, act);
    if (st != 0 || act[0] != -1) return 1;
    // Guard set -> Running, action=10
    st = sm.stepEvent(st, 1, 1, act);
    if (st != 1 || act[0] != 10) return 2;
    // Unhandled event -> stays Running
    st = sm.stepEvent(st, 99, 1, act);
    if (st != 1 || act[0] != -1) return 3;
    // Stop -> Stopped, action=20
    st = sm.stepEvent(st, 2, 0, act);
    if (st != 2 || act[0] != 20) return 4;
  }
  return 0;
}

export function test_mir_sync_lower_verify_roundtrip(): i32 {
  arenaInit(32);
  let mod = new MirModule();
  let sync = buildCounterSync();
  let fStep = mirLowerSyncCycleStepper(mod, sync, "sync_counter_step" as usize, 17);
  if (fStep == null) return 1;

  let sc = new BitCodecSchema(8);
  let _c0 = sc.addPackedField(3, true, false);
  let _c1 = sc.addPackedField(5, true, false);
  let _c2 = sc.addPackedField(12, true, true);
  let _c3 = sc.addField(24, 4, false, false);
  let _fCod = mirLowerBitCodecDecode(mod, sc, "codec_decode" as usize, 12);
  let _fL4 = mirLowerLogic4Alu(mod, "logic4_alu" as usize, 10);
  let gr1 = synthesizeGr1(buildArbiterGr1());
  let _fGr1 = mirLowerGr1Controller(mod, gr1, "gr1_ctrl_step" as usize, 13);

  // Also verify first-class MIR_TY_BV types (bv<12> and bv<48>) across verify/roundtrip/emit
  let tyBv12 = mod.internBvType(12);
  let s12 = mod.tyExtraUsed;
  mod.pushTypeExtra(tyBv12); mod.pushTypeExtra(tyBv12);
  let sig12 = mod.internFnType(tyBv12, s12, 2, CC_DEFAULT, EFF_NONE);
  let f12 = new MirFunc(-1, "bv12_add" as usize, 8, sig12, tyBv12, LINK_EXPORT, CC_DEFAULT, EFF_NONE);
  let b12 = new MirBuilder(mod, f12);
  let r12 = b12.addRegion(REG_SYNC, -1, EFF_NONE, UNIF_WORKGROUP, 0);
  let bb12 = b12.addBlock(r12);
  let a12 = b12.addFuncParam(tyBv12);
  let c12 = b12.addFuncParam(tyBv12);
  b12.setTermRet(bb12, b12.appendInst2(MIR_OP_ADD, tyBv12, 0, 0, 0 as i64, 0, a12, c12));
  mirAnalyzeFunc(f12); computeFuncCanonicalHash(mod, f12); mod.addFunc(f12);

  let tyBv48 = mod.internBvType(48);
  let s48 = mod.tyExtraUsed;
  mod.pushTypeExtra(tyBv48); mod.pushTypeExtra(tyBv48);
  let sig48 = mod.internFnType(tyBv48, s48, 2, CC_DEFAULT, EFF_NONE);
  let f48 = new MirFunc(-1, "bv48_add" as usize, 8, sig48, tyBv48, LINK_EXPORT, CC_DEFAULT, EFF_NONE);
  let b48 = new MirBuilder(mod, f48);
  let r48 = b48.addRegion(REG_SYNC, -1, EFF_NONE, UNIF_WORKGROUP, 0);
  let bb48 = b48.addBlock(r48);
  let a48 = b48.addFuncParam(tyBv48);
  let c48 = b48.addFuncParam(tyBv48);
  b48.setTermRet(bb48, b48.appendInst2(MIR_OP_ADD, tyBv48, 0, 0, 0 as i64, 0, a48, c48));
  mirAnalyzeFunc(f48); computeFuncCanonicalHash(mod, f48); mod.addFunc(f48);

  if (verifyMir(mod, null) != 0) return 2;
  let txt = printMir(mod);
  let parsed = parseMir(txt.data, txt.len, null);
  if (parsed == null) return 3;
  let pm = parsed;
  if (verifyMir(pm, null) != 0) return 4;
  if (optimizeMir(mod, 2, true, null) != 0) return 5;
  if (emitWasmMir(mod).len < 64) return 6;
  if (emitC23Mir(mod).len < 64) return 7;
  return 0;
}
