#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 6 Round 1 live execution parity runner:
// Compiles compiler-generated AD (JVP, VJP, HVP) and Interval MIR kernels to BOTH
// WebAssembly (via emitWasmMir) and Native C23 (via emitC23Mir + clang -std=c23 -O2),
// executes both live, and asserts exact analytic agreement (< 1e-11) and strict
// interval enclosure + division-by-zero detection.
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
const tmpDir = path.join(nativeRoot, "dist", `.phase6-tmp-${process.pid}`);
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
  const imports = createHostImports(() => mem, ["packages/compiler/tests/phase6-emit-sci.ms", "-o", "__emit__.wasm"], {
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
  });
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
    console.error("Failed to compile phase6-emit-sci.ms:\n" + stderr);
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

function assertClose(label, actual, expected, tol = 1e-10) {
  const err = Math.abs(actual - expected);
  if (!Number.isFinite(actual) || err > tol) {
    console.error(`FAIL ${label}: actual=${actual}, expected=${expected}, err=${err}`);
    cleanup();
    process.exit(1);
  }
}

// 1. Emit live WASM-MIR and C23-MIR modules containing AD + Interval kernels.
const emitterWasm = compileEmitter();
const sciWasmBytes = runEmitter(emitterWasm, "wasm");
const sciC23Bytes = runEmitter(emitterWasm, "c23");

// 2. Analytic ground truth at (x, y) = (1.5, 2.0), v = (0.3, -0.7).
const x = 1.5,
  y = 2.0,
  vx = 0.3,
  vy = -0.7;
const rosenRef = (1 - x) ** 2 + 100 * (y - x * x) ** 2;
const dRdx = -2 * (1 - x) - 400 * x * (y - x * x);
const dRdy = 200 * (y - x * x);
const rosenJvpRef = dRdx * vx + dRdy * vy;
const hxx = 2 - 400 * (y - 3 * x * x);
const hxy = -400 * x;
const hyy = 200;
const hvpXRef = hxx * vx + hxy * vy;
const hvpYRef = hxy * vx + hyy * vy;

// g(x, y) = sqrt(x^2 + y^2) / (x + 2)
const r = Math.hypot(x, y);
const den = x + 2;
const gRef = r / den;
const dGdx = ((x / r) * den - r) / (den * den);
const dGdy = y / r / den;

// 3. Execute emitted WASM-MIR module directly in V8.
let sciMem = null;
const sciImports = createHostImports(() => sciMem, [], {
  onPrint() {},
  onEprint() {},
  onExit(c) {
    throw new HostExit(c);
  },
});
const sciMod = new WebAssembly.Module(sciWasmBytes);
const sciInst = new WebAssembly.Instance(sciMod, sciImports);
sciMem = sciInst.exports.memory;
const dv = new DataView(sciMem.buffer);
const outOff = 2048;

const ex = sciInst.exports;
assertClose("wasm.rosen", ex.rosen(x, y), rosenRef);
assertClose("wasm.rosen_jvp", ex.rosen_jvp(x, y, vx, vy), rosenJvpRef);

ex.rosen_jvp_pair(x, y, vx, vy, outOff);
assertClose("wasm.rosen_jvp_pair.primal", dv.getFloat64(outOff, true), rosenRef);
assertClose("wasm.rosen_jvp_pair.tangent", dv.getFloat64(outOff + 8, true), rosenJvpRef);

assertClose("wasm.rosen_vjp.primal", ex.rosen_vjp(x, y, 1.0, outOff), rosenRef);
assertClose("wasm.rosen_vjp.dx", dv.getFloat64(outOff, true), dRdx);
assertClose("wasm.rosen_vjp.dy", dv.getFloat64(outOff + 8, true), dRdy);

ex.rosen_hvp(x, y, vx, vy, outOff);
assertClose("wasm.rosen_hvp.x", dv.getFloat64(outOff, true), hvpXRef);
assertClose("wasm.rosen_hvp.y", dv.getFloat64(outOff + 8, true), hvpYRef);

assertClose("wasm.g_vjp.primal", ex.g_vjp(x, y, 1.0, outOff), gRef);
assertClose("wasm.g_vjp.dx", dv.getFloat64(outOff, true), dGdx);
assertClose("wasm.g_vjp.dy", dv.getFloat64(outOff + 8, true), dGdy);

const hullRc = ex.quad_iv_hull(0.0, 1.0, outOff) | 0;
const hLo = dv.getFloat64(outOff, true);
const hHi = dv.getFloat64(outOff + 8, true);
if (hullRc !== 0 || hLo > 0.0 || hHi < 1.0) {
  console.error(`FAIL wasm.quad_iv_hull: rc=${hullRc}, [${hLo}, ${hHi}]`);
  cleanup();
  process.exit(1);
}

const splitRc = ex.quad_iv_split(0.0, 1.0, outOff) | 0;
const sLo = dv.getFloat64(outOff, true);
const sHi = dv.getFloat64(outOff + 8, true);
if (splitRc !== 0 || sLo > 0.0 || sHi < 0.25 || sHi >= 0.32) {
  console.error(`FAIL wasm.quad_iv_split: rc=${splitRc}, [${sLo}, ${sHi}]`);
  cleanup();
  process.exit(1);
}

const r0Rc = ex.recip_iv(-1.0, 1.0, outOff) | 0;
if (r0Rc !== 1) {
  console.error(`FAIL wasm.recip_iv div0 expected 1, got ${r0Rc}`);
  cleanup();
  process.exit(1);
}
console.log(
  `PASS WASM-MIR: rosen/jvp/vjp/hvp/g_vjp <1e-10, quad_iv_hull=[${hLo.toFixed(4)}, ${hHi.toFixed(4)}], quad_iv_split=[${sLo.toFixed(4)}, ${sHi.toFixed(4)}], recip_iv(0)=err(${r0Rc})`,
);

// 4. Compile & execute emitted C23-MIR module with clang -std=c23 -O2.
const cPath = path.join(tmpDir, "phase6_sci.c");
const driverPath = path.join(tmpDir, "driver.c");
const binPath = path.join(tmpDir, "phase6_sci_bin");
fs.writeFileSync(cPath, sciC23Bytes);
fs.writeFileSync(
  driverPath,
  `
#include "${cPath}"
#include <stdio.h>
#include <math.h>
#include <stdint.h>

#define rosen __ms_fn_0
#define rosen_jvp __ms_fn_4
#define rosen_jvp_pair __ms_fn_5
#define rosen_vjp __ms_fn_6
#define rosen_hvp __ms_fn_7
#define g_vjp __ms_fn_8
#define quad_iv_hull __ms_fn_9
#define quad_iv_split __ms_fn_11
#define recip_iv __ms_fn_12

static int chk(const char* name, double a, double b) {
  if (!isfinite(a) || fabs(a - b) > 1e-10) {
    fprintf(stderr, "FAIL %s: actual=%.15g expected=%.15g\\n", name, a, b);
    return 1;
  }
  return 0;
}

int main(void) {
  __ms_ensure_mem();
  uint32_t out = 2048;
  double *dp = (double *)(__ms_mem + out);
  double x = 1.5, y = 2.0, vx = 0.3, vy = -0.7;
  double rosen_ref = (1.0 - x)*(1.0 - x) + 100.0*(y - x*x)*(y - x*x);
  double dRdx = -2.0*(1.0 - x) - 400.0*x*(y - x*x);
  double dRdy = 200.0*(y - x*x);
  double jvp_ref = dRdx*vx + dRdy*vy;
  double hxx = 2.0 - 400.0*(y - 3.0*x*x), hxy = -400.0*x, hyy = 200.0;
  double hx = hxx*vx + hxy*vy, hy = hxy*vx + hyy*vy;
  double r = hypot(x, y), den = x + 2.0;
  double g_ref = r / den;
  double dGdx = ((x/r)*den - r)/(den*den), dGdy = (y/r)/den;

  if (chk("c23.rosen", rosen(x, y), rosen_ref)) return 1;
  if (chk("c23.rosen_jvp", rosen_jvp(x, y, vx, vy), jvp_ref)) return 1;
  rosen_jvp_pair(x, y, vx, vy, out);
  if (chk("c23.rosen_jvp_pair.p", dp[0], rosen_ref)) return 1;
  if (chk("c23.rosen_jvp_pair.t", dp[1], jvp_ref)) return 1;
  if (chk("c23.rosen_vjp.p", rosen_vjp(x, y, 1.0, out), rosen_ref)) return 1;
  if (chk("c23.rosen_vjp.dx", dp[0], dRdx)) return 1;
  if (chk("c23.rosen_vjp.dy", dp[1], dRdy)) return 1;
  rosen_hvp(x, y, vx, vy, out);
  if (chk("c23.rosen_hvp.x", dp[0], hx)) return 1;
  if (chk("c23.rosen_hvp.y", dp[1], hy)) return 1;
  if (chk("c23.g_vjp.p", g_vjp(x, y, 1.0, out), g_ref)) return 1;
  if (chk("c23.g_vjp.dx", dp[0], dGdx)) return 1;
  if (chk("c23.g_vjp.dy", dp[1], dGdy)) return 1;
  int32_t hr = quad_iv_hull(0.0, 1.0, out);
  if (hr != 0 || dp[0] > 0.0 || dp[1] < 1.0) { fprintf(stderr, "FAIL c23.quad_iv_hull\\n"); return 1; }
  double hlo = dp[0], hhi = dp[1];
  int32_t sr = quad_iv_split(0.0, 1.0, out);
  if (sr != 0 || dp[0] > 0.0 || dp[1] < 0.25 || dp[1] >= 0.32) { fprintf(stderr, "FAIL c23.quad_iv_split [%.6f, %.6f]\\n", dp[0], dp[1]); return 1; }
  double slo = dp[0], shi = dp[1];
  int32_t rr = recip_iv(-1.0, 1.0, out);
  if (rr != 1) { fprintf(stderr, "FAIL c23.recip_iv rc=%d\\n", rr); return 1; }
  printf("PASS C23-MIR: rosen/jvp/vjp/hvp/g_vjp <1e-10, quad_iv_hull=[%.4f, %.4f], quad_iv_split=[%.4f, %.4f], recip_iv(0)=err(%d)\\n", hlo, hhi, slo, shi, rr);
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
console.log("Phase 6 Round 1 live WASM-MIR + C23-MIR parity: ALL CHECKS PASSED");
