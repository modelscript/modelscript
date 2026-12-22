// SPDX-License-Identifier: AGPL-3.0-or-later
// Standalone emitter for `tools/host/test-phase7-sync.mjs`:
// Emits live WASM-MIR and C23-MIR artifacts containing Phase 7.2 REG_SYNC kernels.
import { writeFile } from "@modelscript/std/fs";
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { argumentCount, getArgument } from "@modelscript/std/sys";
import { String } from "@modelscript/std/text/string";
import { checkErrorCount } from "../src/check/diag";
import { emitC23Mir } from "../src/emit/c23-mir";
import { emitWasmMir } from "../src/emit/wasm-mir";
import { MirModule } from "../src/ir/mir";
import { verifyMir } from "../src/ir/mir-verify";
import { optimizeMir } from "../src/passes/mir-opt/mir-opt";
import {
  BitCodecSchema,
  Gr1Game,
  mirLowerBitCodecDecode,
  mirLowerGr1Controller,
  mirLowerLogic4Alu,
  mirLowerSyncCycleStepper,
  SYNC_EXPR_ADD,
  SYNC_EXPR_AND,
  SYNC_EXPR_EQ,
  SyncModule,
  synthesizeGr1,
} from "../src/passes/mir-opt/mir-sync";

export function main(): i32 {
  arenaInit(32);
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

  let sc = new BitCodecSchema(8);
  let _c0 = sc.addPackedField(3, true, false);
  let _c1 = sc.addPackedField(5, true, false);
  let _c2 = sc.addPackedField(12, true, true);
  let _c3 = sc.addField(24, 4, false, false);

  let g = new Gr1Game(4, 2, 1, 2);
  g.setInitial(0);
  g.setSafe(3, false);
  g.addMove(0, 0, 1); g.addMove(0, 0, 0);
  g.addMove(0, 1, 2); g.addMove(0, 1, 0);
  g.addMove(1, 0, 0); g.addMove(1, 0, 2); g.addMove(1, 0, 3);
  g.addMove(1, 1, 2); g.addMove(1, 1, 0);
  g.addMove(2, 0, 1); g.addMove(2, 0, 0);
  g.addMove(2, 1, 0); g.addMove(2, 1, 1);
  g.addSysJustice(0, 1);
  g.addSysJustice(1, 2);
  let gr1 = synthesizeGr1(g);
  if (!gr1.realizable) return 4;

  let mod = new MirModule();
  if (mirLowerSyncCycleStepper(mod, s, "sync_counter_step" as usize, 17) == null) return 5;
  let _f1 = mirLowerBitCodecDecode(mod, sc, "codec_decode" as usize, 12);
  let _f2 = mirLowerLogic4Alu(mod, "logic4_alu" as usize, 10);
  let _f3 = mirLowerGr1Controller(mod, gr1, "gr1_ctrl_step" as usize, 13);

  if (verifyMir(mod, null) != 0) return 2;
  if (optimizeMir(mod, 2, true, null) != 0) return 3;

  let mode = 0;
  if (argumentCount() > 0) {
    unsafe {
      let buf = alloc(64) as u8*;
      let n = getArgument(0, buf as usize, 64);
      if (n == 3 && buf[0] == 99u8 && buf[1] == 50u8 && buf[2] == 51u8) mode = 1;
    }
  }

  let out = emitC23Mir(mod) if mode == 1 else emitWasmMir(mod);
  let outName: String = "phase7_sync.c" if mode == 1 else "phase7_sync.wasm";
  let rc = writeFile(outName.data as usize, outName.len, out.data as usize, out.len);
  return 0 if rc >= 0 else 1;
}
