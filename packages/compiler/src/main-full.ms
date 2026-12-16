// SPDX-License-Identifier: AGPL-3.0-or-later
// Unified Self-Hosted ModelScript CLI Entry (`modelscript`):
// Supports `modelscript <file.ms> ...` as well as `modelscript opt|ssa|hdl <file.ms> [EntityName] [--verilog]`.
import { alloc, arenaInit, host_arg_count, host_arg_get, host_eprint, sliceEq } from "../stage0/arena";
import { compileWasmCli } from "./cli";
import { runHdlCli, runOptimCli, runSsaCli } from "./domain-cli";

@unsafe
export function main(): i32 {
  arenaInit(32);
  let argc: i32 = host_arg_count();
  if (argc >= 1) {
    let subBuf: usize = alloc(64);
    let subLen: i32 = host_arg_get(0, subBuf, 64);
    let isOpt: bool = sliceEq(subBuf, subLen, "opt" as usize, 3);
    let isSsa: bool = sliceEq(subBuf, subLen, "ssa" as usize, 3);
    let isHdl: bool = sliceEq(subBuf, subLen, "hdl" as usize, 3);
    if (isOpt || isSsa || isHdl) {
      if (argc < 2) {
        host_eprint("Usage: modelscript <opt|ssa|hdl> <file.ms> [EntityName]\n" as usize, 57);
        return 1;
      }
      let inBuf: usize = alloc(512);
      let inLen: i32 = host_arg_get(1, inBuf, 512);
      let entBuf: usize = alloc(128);
      let entLen: i32 = 0;
      let emitVerilog: bool = false;
      for (let i: i32 = 2; i < argc; i++) {
        let ab: usize = alloc(128);
        let al: i32 = host_arg_get(i, ab, 128);
        if (sliceEq(ab, al, "--verilog" as usize, 9)) {
          emitVerilog = true;
        } else if (entLen == 0) {
          entBuf = ab;
          entLen = al;
        }
      }
      if (isOpt) return runOptimCli(inBuf, inLen, entBuf, entLen);
      if (isSsa) return runSsaCli(inBuf, inLen, entBuf, entLen);
      return runHdlCli(inBuf, inLen, entBuf, entLen, emitVerilog);
    }
  }
  return compileWasmCli();
}
