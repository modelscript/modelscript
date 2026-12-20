#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 7.2 live execution parity runner:
// Executes compiler-generated REG_SYNC MIR kernels (8-bit counter cycle stepper,
// unaligned BE/LE bit codec decoder, IEEE-1364 4-state Logic4 ALU, GR(1) Mealy controller)
// on BOTH WebAssembly (wasm-mir) and Native C23 (c23-mir + clang).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createHostImports, nativeRoot } from "./run-wasm.mjs";

const compilerWasmPath = path.join(nativeRoot, "dist", "msc.wasm");
if (!fs.existsSync(compilerWasmPath)) {
  console.error(`Missing compiler WASM: ${compilerWasmPath}`);
  process.exit(1);
}

const compilerModule = await WebAssembly.compile(fs.readFileSync(compilerWasmPath));
const tmpDir = path.join(nativeRoot, "dist", `.phase7-sync-tmp-${process.pid}`);
fs.mkdirSync(tmpDir, { recursive: true });
const cleanup = () => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {}
};
process.on("SIGINT", () => {
  cleanup();
  process.exit(130);
});
process.on("SIGTERM", () => {
  cleanup();
  process.exit(143);
});

class HostExit extends Error {
  constructor(code) {
    super(`exit(${code})`);
    this.code = code;
  }
}

function compileEmitter() {
  let mem = null;
  let emitted = null;
  let stderr = "";
  const imports = createHostImports(
    () => mem,
    ["packages/compiler/tests/phase7-emit-sync.ms", "-o", "__emit_sync__.wasm"],
    {
      onPrint() {},
      onEprint(s) {
        stderr += s;
      },
      onWriteFile(_p, buf) {
        emitted = buf;
        return 0;
      },
      onExit(c) {
        throw new HostExit(c);
      },
    },
  );
  const inst = new WebAssembly.Instance(compilerModule, imports);
  mem = inst.exports.memory;
  let rc = 0;
  try {
    rc = inst.exports.main() | 0;
  } catch (e) {
    if (e instanceof HostExit) rc = e.code;
    else throw e;
  }
  if (rc !== 0 || !emitted) {
    console.error("Failed to compile phase7-emit-sync.ms:\n" + stderr);
    cleanup();
    process.exit(1);
  }
  return emitted;
}

function runEmitter(emitterWasmBytes, modeArg) {
  let mem = null;
  let outBuf = null;
  let stderr = "";
  const imports = createHostImports(() => mem, [modeArg], {
    onPrint() {},
    onEprint(s) {
      stderr += s;
    },
    onWriteFile(_p, buf) {
      outBuf = buf;
      return 0;
    },
    onExit(c) {
      throw new HostExit(c);
    },
  });
  const mod = new WebAssembly.Module(emitterWasmBytes);
  const inst = new WebAssembly.Instance(mod, imports);
  mem = inst.exports.memory;
  let rc = 0;
  try {
    rc = inst.exports.main() | 0;
  } catch (e) {
    if (e instanceof HostExit) rc = e.code;
    else throw e;
  }
  if (rc !== 0 || !outBuf) {
    console.error(`Emitter failed (mode=${modeArg}, rc=${rc}):\n${stderr}`);
    cleanup();
    process.exit(1);
  }
  return outBuf;
}

function assertEq(label, actual, expected) {
  if (actual !== expected) {
    console.error(`FAIL ${label}: actual=${actual}, expected=${expected}`);
    cleanup();
    process.exit(1);
  }
}

const emitterWasm = compileEmitter();
const syncWasmBytes = runEmitter(emitterWasm, "wasm");
const syncC23Bytes = runEmitter(emitterWasm, "c23");

// Pre-encoded 4-byte packet: f0=5 (3b BE), f1=27 (5b BE), f2=-123 (12b signed BE = 0xF85), f3=11 (4b LE at bit 24)
const pktBytes = [0xbb, 0xf8, 0x50, 0x0b];

// 1. Live WASM-MIR verification
let mem = null;
const imports = createHostImports(() => mem, [], {
  onPrint() {},
  onEprint() {},
  onExit(c) {
    throw new HostExit(c);
  },
});
const syncMod = new WebAssembly.Module(syncWasmBytes);
const syncInst = new WebAssembly.Instance(syncMod, imports);
mem = syncInst.exports.memory;
const dv = new DataView(mem.buffer);
const ex = syncInst.exports;

const OFF_ST = 4096;
const OFF_IN = 4128;
const OFF_OUT = 4160;
const OFF_PKT = 4192;
const OFF_FLD = 4224;
const OFF_L4 = 4256;

// Reset -> 0
dv.setInt32(OFF_IN, 0, true);
dv.setInt32(OFF_IN + 4, 0, true);
dv.setInt32(OFF_IN + 8, 0, true);
ex.sync_counter_step(OFF_ST, OFF_IN, OFF_OUT, 1);
assertEq("wasm.cnt.rst", dv.getInt32(OFF_OUT, true), 0);

// Load 254 -> 254
dv.setInt32(OFF_IN, 0, true);
dv.setInt32(OFF_IN + 4, 1, true);
dv.setInt32(OFF_IN + 8, 254, true);
ex.sync_counter_step(OFF_ST, OFF_IN, OFF_OUT, 0);
assertEq("wasm.cnt.load254", dv.getInt32(OFF_OUT, true), 254);
assertEq("wasm.cnt.load254.ovf", dv.getInt32(OFF_OUT + 4, true), 0);

// Tick en=1 -> 255 (ovf=1)
dv.setInt32(OFF_IN, 1, true);
dv.setInt32(OFF_IN + 4, 0, true);
dv.setInt32(OFF_IN + 8, 0, true);
ex.sync_counter_step(OFF_ST, OFF_IN, OFF_OUT, 0);
assertEq("wasm.cnt.255", dv.getInt32(OFF_OUT, true), 255);
assertEq("wasm.cnt.255.ovf", dv.getInt32(OFF_OUT + 4, true), 1);

// Tick en=1 -> wraps to 0 (bv<8> exact wrap!)
ex.sync_counter_step(OFF_ST, OFF_IN, OFF_OUT, 0);
assertEq("wasm.cnt.wrap0", dv.getInt32(OFF_OUT, true), 0);
assertEq("wasm.cnt.wrap0.ovf", dv.getInt32(OFF_OUT + 4, true), 0);

// Tick en=0 -> holds 0
dv.setInt32(OFF_IN, 0, true);
ex.sync_counter_step(OFF_ST, OFF_IN, OFF_OUT, 0);
assertEq("wasm.cnt.hold0", dv.getInt32(OFF_OUT, true), 0);

// Bit codec decode
pktBytes.forEach((b, i) => dv.setUint8(OFF_PKT + i, b));
assertEq("wasm.codec.n", ex.codec_decode(OFF_PKT, OFF_FLD) | 0, 4);
assertEq("wasm.codec.f0", dv.getInt32(OFF_FLD, true), 5);
assertEq("wasm.codec.f1", dv.getInt32(OFF_FLD + 4, true), 27);
assertEq("wasm.codec.f2", dv.getInt32(OFF_FLD + 8, true), -123);
assertEq("wasm.codec.f3", dv.getInt32(OFF_FLD + 12, true), 11);

// Logic4 ALU tests: [op, av, au, bv, bu, w, expV, expU, expRet]
const l4Tests = [
  [0, 1, 1, 0, 0, 1, 0, 1, 1], // ~Z = X
  [1, 0, 0, 0, 1, 1, 0, 0, 0], // 0 & X = 0
  [1, 1, 0, 0, 1, 1, 0, 1, 1], // 1 & X = X
  [2, 1, 0, 1, 1, 1, 1, 0, 0], // 1 | Z = 1
  [3, 1, 0, 0, 1, 1, 0, 1, 1], // 1 ^ X = X
  [4, 1, 1, 1, 0, 1, 1, 0, 0], // resolve(Z, 1) = 1
  [4, 0, 0, 1, 0, 1, 0, 1, 1], // resolve(0, 1) = X
  [4, 1, 1, 1, 1, 1, 1, 1, 1], // resolve(Z, Z) = Z
];
l4Tests.forEach(([op, av, au, bv, bu, w, ev, eu, er], i) => {
  const rc = ex.logic4_alu(op, av, au, bv, bu, w, OFF_L4) | 0;
  assertEq(`wasm.l4[${i}].ret`, rc, er);
  assertEq(`wasm.l4[${i}].val`, dv.getInt32(OFF_L4, true), ev);
  assertEq(`wasm.l4[${i}].unk`, dv.getInt32(OFF_L4 + 4, true), eu);
});

// GR(1) controller lookup parity capture
const gr1Table = [];
for (let g = 0; g < 2; g++) {
  for (let s = 0; s < 4; s++) {
    for (let e = 0; e < 2; e++) {
      const nq = ex.gr1_ctrl_step(g, s, e) | 0;
      if (nq === 3) {
        console.error("FAIL wasm.gr1 entered unsafe state 3");
        cleanup();
        process.exit(1);
      }
      gr1Table.push(nq);
    }
  }
}
assertEq("wasm.gr1.oob", ex.gr1_ctrl_step(0, 99, 0) | 0, -1);

console.log(
  `PASS WASM-MIR: sync_counter_step=5/5, codec_decode=[5,27,-123,11], logic4_alu=8/8, gr1_ctrl_step=16/16+oob`,
);

// 2. Live C23-MIR verification & exact parity
const cPath = path.join(tmpDir, "phase7_sync.c");
const driverPath = path.join(tmpDir, "driver_sync.c");
const binPath = path.join(tmpDir, "phase7_sync_bin");
fs.writeFileSync(cPath, syncC23Bytes);

fs.writeFileSync(
  driverPath,
  `
#include "${cPath}"
#include <stdio.h>
#include <stdint.h>

#define sync_counter_step __ms_fn_0
#define codec_decode __ms_fn_1
#define logic4_alu __ms_fn_2
#define gr1_ctrl_step __ms_fn_3

static int chk(const char* name, int32_t a, int32_t b) {
  if (a != b) {
    fprintf(stderr, "FAIL %s: actual=%d expected=%d\\n", name, a, b);
    return 1;
  }
  return 0;
}

int main(void) {
  __ms_ensure_mem();
  uint32_t st = 4096, in = 4128, out = 4160, pkt = 4192, fld = 4224, l4 = 4256;
  int32_t* pIn = (int32_t*)(__ms_mem + in);
  int32_t* pOut = (int32_t*)(__ms_mem + out);
  uint8_t* pPkt = __ms_mem + pkt;
  int32_t* pFld = (int32_t*)(__ms_mem + fld);
  int32_t* pL4 = (int32_t*)(__ms_mem + l4);

  pIn[0] = 0; pIn[1] = 0; pIn[2] = 0;
  sync_counter_step(st, in, out, 1);
  if (chk("c23.cnt.rst", pOut[0], 0)) return 1;
  pIn[0] = 0; pIn[1] = 1; pIn[2] = 254;
  sync_counter_step(st, in, out, 0);
  if (chk("c23.cnt.load254", pOut[0], 254)) return 1;
  if (chk("c23.cnt.load254.ovf", pOut[1], 0)) return 1;
  pIn[0] = 1; pIn[1] = 0; pIn[2] = 0;
  sync_counter_step(st, in, out, 0);
  if (chk("c23.cnt.255", pOut[0], 255)) return 1;
  if (chk("c23.cnt.255.ovf", pOut[1], 1)) return 1;
  sync_counter_step(st, in, out, 0);
  if (chk("c23.cnt.wrap0", pOut[0], 0)) return 1;
  if (chk("c23.cnt.wrap0.ovf", pOut[1], 0)) return 1;
  pIn[0] = 0;
  sync_counter_step(st, in, out, 0);
  if (chk("c23.cnt.hold0", pOut[0], 0)) return 1;

  pPkt[0] = 0xBB; pPkt[1] = 0xF8; pPkt[2] = 0x50; pPkt[3] = 0x0B;
  if (chk("c23.codec.n", codec_decode(pkt, fld), 4)) return 1;
  if (chk("c23.codec.f0", pFld[0], 5)) return 1;
  if (chk("c23.codec.f1", pFld[1], 27)) return 1;
  if (chk("c23.codec.f2", pFld[2], -123)) return 1;
  if (chk("c23.codec.f3", pFld[3], 11)) return 1;

  int32_t tests[8][9] = {
    {0, 1, 1, 0, 0, 1, 0, 1, 1},
    {1, 0, 0, 0, 1, 1, 0, 0, 0},
    {1, 1, 0, 0, 1, 1, 0, 1, 1},
    {2, 1, 0, 1, 1, 1, 1, 0, 0},
    {3, 1, 0, 0, 1, 1, 0, 1, 1},
    {4, 1, 1, 1, 0, 1, 1, 0, 0},
    {4, 0, 0, 1, 0, 1, 0, 1, 1},
    {4, 1, 1, 1, 1, 1, 1, 1, 1},
  };
  for (int i = 0; i < 8; i++) {
    int32_t rc = logic4_alu(tests[i][0], tests[i][1], tests[i][2], tests[i][3], tests[i][4], tests[i][5], l4);
    if (chk("c23.l4.ret", rc, tests[i][8])) return 1;
    if (chk("c23.l4.val", pL4[0], tests[i][6])) return 1;
    if (chk("c23.l4.unk", pL4[1], tests[i][7])) return 1;
  }

  int32_t expGr1[16] = {${gr1Table.join(",")}};
  int k = 0;
  for (int g = 0; g < 2; g++) {
    for (int s = 0; s < 4; s++) {
      for (int e = 0; e < 2; e++) {
        if (chk("c23.gr1", gr1_ctrl_step(g, s, e), expGr1[k++])) return 1;
      }
    }
  }
  if (chk("c23.gr1.oob", gr1_ctrl_step(0, 99, 0), -1)) return 1;

  printf("PASS C23-MIR: sync_counter_step=5/5, codec_decode=[5,27,-123,11], logic4_alu=8/8, gr1_ctrl_step=16/16+oob\\n");
  return 0;
}
`,
);

const cc = spawnSync("clang", ["-std=c23", "-O2", driverPath, "-o", binPath, "-lm"], { encoding: "utf8" });
if (cc.status !== 0) {
  console.error("FAIL clang C23-MIR:\n" + cc.stderr);
  cleanup();
  process.exit(1);
}
const run = spawnSync(binPath, [], { encoding: "utf8" });
if (run.stdout) process.stdout.write(run.stdout);
if (run.status !== 0) {
  console.error("FAIL C23-MIR run:\n" + run.stderr);
  cleanup();
  process.exit(1);
}

cleanup();
console.log("Phase 7.2 REG_SYNC live WASM-MIR + C23-MIR parity: ALL CHECKS PASSED");
