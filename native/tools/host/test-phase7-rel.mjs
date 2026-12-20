#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 7.1 live execution parity runner:
// Executes compiler-generated REG_REL MIR kernels (EL++ taxonomy subsumption,
// Leapfrog 2-way merge-join, WCOJ triangle counter, standoff overlap, min-plus shortest path)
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
const tmpDir = path.join(nativeRoot, "dist", `.phase7-rel-tmp-${process.pid}`);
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
    ["packages/compiler/tests/phase7-emit-rel.ms", "-o", "__emit_rel__.wasm"],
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
    console.error("Failed to compile phase7-emit-rel.ms:\n" + stderr);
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
const relWasmBytes = runEmitter(emitterWasm, "wasm");
const relC23Bytes = runEmitter(emitterWasm, "c23");

// Shared test inputs
const joinA = [
  [1, 10],
  [1, 20],
  [3, 30],
  [5, 50],
];
const joinB = [
  [1, 100],
  [1, 200],
  [2, 999],
  [5, 500],
];
const expectedJoin = [
  [1, 10, 100],
  [1, 10, 200],
  [1, 20, 100],
  [1, 20, 200],
  [5, 50, 500],
];
// Directed edges (sorted by u, v) with 4 triangles: (0,1,2), (0,1,3), (0,2,3), (1,2,3)
const triEdges = [
  [0, 1],
  [0, 2],
  [0, 3],
  [1, 2],
  [1, 3],
  [2, 3],
  [3, 4],
  [4, 0],
];
// Sorted spans: (docId, start, end, id)
const spans = [
  [1, 0, 10, 10],
  [1, 5, 15, 11],
  [1, 6, 9, 12],
  [1, 10, 20, 13],
  [2, 4, 12, 20],
];
const INF = 1000000000;
const initDist = [0, 10, 2, INF, INF, 0, 5, INF, INF, INF, 0, 3, INF, 1, INF, 0];
const expectedDist = [0, 6, 2, 5, INF, 0, 5, 8, INF, 4, 0, 3, INF, 1, 6, 0];

// 1. Live WASM-MIR verification
let mem = null;
const imports = createHostImports(() => mem, [], {
  onPrint() {},
  onEprint() {},
  onExit(c) {
    throw new HostExit(c);
  },
});
const relMod = new WebAssembly.Module(relWasmBytes);
const relInst = new WebAssembly.Instance(relMod, imports);
mem = relInst.exports.memory;
const dv = new DataView(mem.buffer);
const ex = relInst.exports;

// Taxonomy checks (classes 0..10)
const taxChecks = [
  [4, 2, 1],
  [4, 6, 1],
  [4, 10, 1],
  [4, 1, 1],
  [2, 4, 0],
  [4, 0, 0],
  [8, 0, 1],
  [-1, 2, 0],
  [4, 11, 0],
];
for (const [sub, sup, exp] of taxChecks) {
  assertEq(`wasm.tax_subsumes(${sub},${sup})`, ex.tax_subsumes(sub, sup) | 0, exp);
}

// Memory layout >= 4096 to stay clear of static .rodata at 1024+
const OFF_A = 4096;
const OFF_B = 4256;
const OFF_JOUT = 4416;
const OFF_EDGES = 4672;
const OFF_SPANS = 4928;
const OFF_SOUT = 5184;
const OFF_DIST = 5440;

joinA.forEach(([k, v], i) => {
  dv.setInt32(OFF_A + i * 8, k, true);
  dv.setInt32(OFF_A + i * 8 + 4, v, true);
});
joinB.forEach(([k, v], i) => {
  dv.setInt32(OFF_B + i * 8, k, true);
  dv.setInt32(OFF_B + i * 8 + 4, v, true);
});
const wasmJoinCnt = ex.rel_join2(OFF_A, joinA.length, OFF_B, joinB.length, OFF_JOUT, 16) | 0;
assertEq("wasm.rel_join2.count", wasmJoinCnt, expectedJoin.length);
expectedJoin.forEach(([k, a1, b1], i) => {
  assertEq(`wasm.rel_join2[${i}].k`, dv.getInt32(OFF_JOUT + i * 12, true), k);
  assertEq(`wasm.rel_join2[${i}].a1`, dv.getInt32(OFF_JOUT + i * 12 + 4, true), a1);
  assertEq(`wasm.rel_join2[${i}].b1`, dv.getInt32(OFF_JOUT + i * 12 + 8, true), b1);
});

triEdges.forEach(([u, v], i) => {
  dv.setInt32(OFF_EDGES + i * 8, u, true);
  dv.setInt32(OFF_EDGES + i * 8 + 4, v, true);
});
const wasmTriCnt = ex.rel_triangles(OFF_EDGES, triEdges.length) | 0;
assertEq("wasm.rel_triangles", wasmTriCnt, 4);

spans.forEach(([d, s, e, id], i) => {
  dv.setInt32(OFF_SPANS + i * 16, d, true);
  dv.setInt32(OFF_SPANS + i * 16 + 4, s, true);
  dv.setInt32(OFF_SPANS + i * 16 + 8, e, true);
  dv.setInt32(OFF_SPANS + i * 16 + 12, id, true);
});
const wasmSpanCnt = ex.standoff_overlap(OFF_SPANS, spans.length, 1, 10, 12, OFF_SOUT, 16) | 0;
assertEq("wasm.standoff_overlap.count", wasmSpanCnt, 2);
assertEq("wasm.standoff_overlap[0]", dv.getInt32(OFF_SOUT, true), 11);
assertEq("wasm.standoff_overlap[1]", dv.getInt32(OFF_SOUT + 4, true), 13);
const wasmSpanD2 = ex.standoff_overlap(OFF_SPANS, spans.length, 2, 0, 5, OFF_SOUT, 16) | 0;
assertEq("wasm.standoff_overlap.doc2", wasmSpanD2, 1);
assertEq("wasm.standoff_overlap.doc2[0]", dv.getInt32(OFF_SOUT, true), 20);

initDist.forEach((v, i) => dv.setInt32(OFF_DIST + i * 4, v, true));
const wasmSpIters = ex.rel_shortest_path(4, OFF_DIST) | 0;
if (wasmSpIters < 1 || wasmSpIters > 16) {
  console.error(`FAIL wasm.rel_shortest_path iters=${wasmSpIters}`);
  cleanup();
  process.exit(1);
}
const wasmDist = [];
for (let i = 0; i < 16; i++) {
  const v = dv.getInt32(OFF_DIST + i * 4, true);
  assertEq(`wasm.rel_shortest_path[${i}]`, v, expectedDist[i]);
  wasmDist.push(v);
}

console.log(
  `PASS WASM-MIR: tax_subsumes=9/9, rel_join2=${wasmJoinCnt}, rel_triangles=${wasmTriCnt}, standoff_overlap=${wasmSpanCnt}+${wasmSpanD2}, shortest_path(iters=${wasmSpIters})`,
);

// 2. Live C23-MIR verification & exact parity check
const cPath = path.join(tmpDir, "phase7_rel.c");
const driverPath = path.join(tmpDir, "driver_rel.c");
const binPath = path.join(tmpDir, "phase7_rel_bin");
fs.writeFileSync(cPath, relC23Bytes);

fs.writeFileSync(
  driverPath,
  `
#include "${cPath}"
#include <stdio.h>
#include <stdint.h>

#define tax_subsumes __ms_fn_0
#define rel_join2 __ms_fn_1
#define rel_triangles __ms_fn_2
#define standoff_overlap __ms_fn_3
#define rel_shortest_path __ms_fn_4

static int chk(const char* name, int32_t a, int32_t b) {
  if (a != b) {
    fprintf(stderr, "FAIL %s: actual=%d expected=%d\\n", name, a, b);
    return 1;
  }
  return 0;
}

int main(void) {
  __ms_ensure_mem();
  if (chk("c23.tax(4,2)", tax_subsumes(4, 2), 1)) return 1;
  if (chk("c23.tax(4,6)", tax_subsumes(4, 6), 1)) return 1;
  if (chk("c23.tax(4,10)", tax_subsumes(4, 10), 1)) return 1;
  if (chk("c23.tax(4,1)", tax_subsumes(4, 1), 1)) return 1;
  if (chk("c23.tax(2,4)", tax_subsumes(2, 4), 0)) return 1;
  if (chk("c23.tax(4,0)", tax_subsumes(4, 0), 0)) return 1;
  if (chk("c23.tax(8,0)", tax_subsumes(8, 0), 1)) return 1;
  if (chk("c23.tax(-1,2)", tax_subsumes(-1, 2), 0)) return 1;
  if (chk("c23.tax(4,11)", tax_subsumes(4, 11), 0)) return 1;

  uint32_t offA = 4096, offB = 4256, offJ = 4416, offE = 4672, offS = 4928, offSO = 5184, offD = 5440;
  int32_t* pA = (int32_t*)(__ms_mem + offA);
  int32_t* pB = (int32_t*)(__ms_mem + offB);
  int32_t* pJ = (int32_t*)(__ms_mem + offJ);
  int32_t* pE = (int32_t*)(__ms_mem + offE);
  int32_t* pS = (int32_t*)(__ms_mem + offS);
  int32_t* pSO = (int32_t*)(__ms_mem + offSO);
  int32_t* pD = (int32_t*)(__ms_mem + offD);

  int32_t aData[8] = {1,10, 1,20, 3,30, 5,50};
  int32_t bData[8] = {1,100, 1,200, 2,999, 5,500};
  for (int i = 0; i < 8; i++) { pA[i] = aData[i]; pB[i] = bData[i]; }
  int32_t jc = rel_join2(offA, 4, offB, 4, offJ, 16);
  if (chk("c23.rel_join2.count", jc, 5)) return 1;
  int32_t jExp[15] = {1,10,100, 1,10,200, 1,20,100, 1,20,200, 5,50,500};
  for (int i = 0; i < 15; i++) if (chk("c23.rel_join2.val", pJ[i], jExp[i])) return 1;

  int32_t eData[16] = {0,1, 0,2, 0,3, 1,2, 1,3, 2,3, 3,4, 4,0};
  for (int i = 0; i < 16; i++) pE[i] = eData[i];
  int32_t tc = rel_triangles(offE, 8);
  if (chk("c23.rel_triangles", tc, 4)) return 1;

  int32_t sData[20] = {1,0,10,10, 1,5,15,11, 1,6,9,12, 1,10,20,13, 2,4,12,20};
  for (int i = 0; i < 20; i++) pS[i] = sData[i];
  int32_t sc = standoff_overlap(offS, 5, 1, 10, 12, offSO, 16);
  if (chk("c23.standoff.count", sc, 2)) return 1;
  if (chk("c23.standoff[0]", pSO[0], 11)) return 1;
  if (chk("c23.standoff[1]", pSO[1], 13)) return 1;
  int32_t sd2 = standoff_overlap(offS, 5, 2, 0, 5, offSO, 16);
  if (chk("c23.standoff.doc2", sd2, 1)) return 1;
  if (chk("c23.standoff.doc2[0]", pSO[0], 20)) return 1;

  int32_t dInit[16] = {
    0, 10, 2, 1000000000,
    1000000000, 0, 5, 1000000000,
    1000000000, 1000000000, 0, 3,
    1000000000, 1, 1000000000, 0
  };
  int32_t dExp[16] = {
    0, 6, 2, 5,
    1000000000, 0, 5, 8,
    1000000000, 4, 0, 3,
    1000000000, 1, 6, 0
  };
  for (int i = 0; i < 16; i++) pD[i] = dInit[i];
  int32_t iters = rel_shortest_path(4, offD);
  if (chk("c23.shortest_path.iters", iters, ${wasmSpIters})) return 1;
  for (int i = 0; i < 16; i++) if (chk("c23.shortest_path.dist", pD[i], dExp[i])) return 1;

  printf("PASS C23-MIR: tax_subsumes=9/9, rel_join2=%d, rel_triangles=%d, standoff_overlap=%d+%d, shortest_path(iters=%d)\\n", jc, tc, sc, sd2, iters);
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
console.log("Phase 7.1 REG_REL live WASM-MIR + C23-MIR parity: ALL CHECKS PASSED");
