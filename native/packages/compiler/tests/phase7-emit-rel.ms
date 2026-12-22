// SPDX-License-Identifier: AGPL-3.0-or-later
// Standalone emitter for `tools/host/test-phase7-rel.mjs`:
// Emits live WASM-MIR and C23-MIR artifacts containing Phase 7.1 REG_REL kernels.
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
  ElppTBox,
  mirLowerRelShortestPathFixpoint,
  mirLowerRelTriangleWcoj,
  mirLowerRelWcojJoin2,
  mirLowerStandoffOverlap,
  mirLowerTaxonomySubsumes,
} from "../src/passes/mir-opt/mir-rel";

export function main(): i32 {
  arenaInit(32);
  // Classes: 0=BOT, 1=TOP, 2=Vehicle, 3=MotorVehicle, 4=ElectricCar,
  //          5=Battery, 6=ZeroEmission, 7=Combustion, 8=BadHybrid, 9=Cell, 10=LithiumOwner
  let tb = new ElppTBox(11, 4);
  tb.addSubClass(3, 2);
  tb.addSubClass(4, 3);
  tb.addExistsRhs(4, 0, 5);
  tb.addExistsRhs(5, 1, 9);
  tb.addRoleSub(0, 2);
  tb.addRoleChain(0, 1, 3);
  tb.addExistsLhs(2, 5, 6);
  tb.addExistsLhs(3, 9, 10);
  tb.addDisjoint(6, 7);
  tb.addSubClass(8, 4);
  tb.addSubClass(8, 7);
  let tax = tb.classify();

  let mod = new MirModule();
  let _f0 = mirLowerTaxonomySubsumes(mod, tax, "tax_subsumes" as usize, 12);
  let _f1 = mirLowerRelWcojJoin2(mod, "rel_join2" as usize, 9);
  let _f2 = mirLowerRelTriangleWcoj(mod, "rel_triangles" as usize, 13);
  let _f3 = mirLowerStandoffOverlap(mod, "standoff_overlap" as usize, 16);
  let _f4 = mirLowerRelShortestPathFixpoint(mod, "rel_shortest_path" as usize, 17);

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
  let outName: String = "phase7_rel.c" if mode == 1 else "phase7_rel.wasm";
  let rc = writeFile(outName.data as usize, outName.len, out.data as usize, out.len);
  return 0 if rc >= 0 else 1;
}
