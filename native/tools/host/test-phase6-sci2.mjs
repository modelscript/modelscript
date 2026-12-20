#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 6 Round 2 live execution parity runner:
// Executes compiler-generated Stochastic UQ, REG_SYMBOLIC RK4/hybrid, and REG_OPT
// NLP solver MIR kernels on BOTH WebAssembly (wasm-mir) and Native C23 (c23-mir + clang).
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
const tmpDir = path.join(nativeRoot, "dist", `.phase6-sci2-tmp-${process.pid}`);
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
    ["packages/compiler/tests/phase6-emit-sci2.ms", "-o", "__emit2__.wasm"],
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
    console.error("Failed to compile phase6-emit-sci2.ms:\n" + stderr);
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
    console.error(`Emitter2 failed (mode=${modeArg}, rc=${rc}):\n${stderr}`);
    cleanup();
    process.exit(1);
  }
  return outBuf;
}

function assertClose(label, actual, expected, tol = 1e-9) {
  const err = Math.abs(actual - expected);
  if (!Number.isFinite(actual) || err > tol) {
    console.error(`FAIL ${label}: actual=${actual}, expected=${expected}, err=${err}`);
    cleanup();
    process.exit(1);
  }
}

const emitterWasm = compileEmitter();
const sciWasmBytes = runEmitter(emitterWasm, "wasm");
const sciC23Bytes = runEmitter(emitterWasm, "c23");

// 1. Live WASM-MIR verification
let mem = null;
const imports = createHostImports(() => mem, [], {
  onPrint() {},
  onEprint() {},
  onExit(c) {
    throw new HostExit(c);
  },
});
const sciMod = new WebAssembly.Module(sciWasmBytes);
const sciInst = new WebAssembly.Instance(sciMod, imports);
mem = sciInst.exports.memory;
const dv = new DataView(mem.buffer);
const ex = sciInst.exports;

const OFF_MU = 2048;
const OFF_STD = 2080;
const OFF_EPS = 2112;
const OFF_OUT = 2144;
const OFF_GSTD = 2176;
const OFF_ST = 2208;
const OFF_PRM = 2240;

// Stochastic UQ on f(x, y) = 2x + 3y with mu=(1, 2), std=(0.5, 0.2)
// Exact mean = 8.0, exact var = (2*0.5)^2 + (3*0.2)^2 = 1.0 + 0.36 = 1.36
dv.setFloat64(OFF_MU, 1.0, true);
dv.setFloat64(OFF_MU + 8, 2.0, true);
dv.setFloat64(OFF_STD, 0.5, true);
dv.setFloat64(OFF_STD + 8, 0.2, true);
dv.setFloat64(OFF_EPS, 1.5, true);
dv.setFloat64(OFF_EPS + 8, -0.5, true);

ex.lin_moment(OFF_MU, OFF_STD, OFF_OUT);
assertClose("wasm.lin_moment.mean", dv.getFloat64(OFF_OUT, true), 8.0, 1e-10);
assertClose("wasm.lin_moment.var", dv.getFloat64(OFF_OUT + 8, true), 1.36, 1e-10);

const nSamples = ex.lin_mc(OFF_MU, OFF_STD, 42, 500, OFF_OUT) | 0;
if (nSamples !== 1000) {
  console.error(`FAIL wasm.lin_mc nSamples=${nSamples}`);
  cleanup();
  process.exit(1);
}
assertClose("wasm.lin_mc.mean", dv.getFloat64(OFF_OUT, true), 8.0, 1e-9); // Antithetic exact on linear!
assertClose("wasm.lin_mc.var", dv.getFloat64(OFF_OUT + 8, true), 1.36, 0.25);

const repY = ex.lin_reparam(OFF_MU, OFF_STD, OFF_EPS, OFF_OUT, OFF_GSTD);
assertClose("wasm.lin_reparam.y", repY, 2 * (1 + 0.5 * 1.5) + 3 * (2 + 0.2 * -0.5), 1e-10);
assertClose("wasm.lin_reparam.dMu0", dv.getFloat64(OFF_OUT, true), 2.0, 1e-10);
assertClose("wasm.lin_reparam.dMu1", dv.getFloat64(OFF_OUT + 8, true), 3.0, 1e-10);
assertClose("wasm.lin_reparam.dStd0", dv.getFloat64(OFF_GSTD, true), 3.0, 1e-10);
assertClose("wasm.lin_reparam.dStd1", dv.getFloat64(OFF_GSTD + 8, true), -1.5, 1e-10);

const pbRc = ex.lin_pbox(OFF_MU, OFF_MU, OFF_STD, 2.0, OFF_OUT) | 0;
const pbLo = dv.getFloat64(OFF_OUT, true);
const pbHi = dv.getFloat64(OFF_OUT + 8, true);
if (pbRc !== 0 || pbLo > 8.0 || pbHi < 8.0) {
  console.error(`FAIL wasm.lin_pbox: rc=${pbRc}, [${pbLo}, ${pbHi}]`);
  cleanup();
  process.exit(1);
}

// Harmonic oscillator: x'' = -x from (1, 0) over [0, pi] in 200 RK4 steps -> (-1, 0)
dv.setFloat64(OFF_ST, 1.0, true);
dv.setFloat64(OFF_ST + 8, 0.0, true);
ex.osc_rk4(0.0, Math.PI / 200.0, 200, OFF_ST, OFF_PRM);
assertClose("wasm.osc_rk4.x", dv.getFloat64(OFF_ST, true), -1.0, 1e-6);
assertClose("wasm.osc_rk4.v", dv.getFloat64(OFF_ST + 8, true), 0.0, 1e-6);

// Bouncing ball: h(0)=5, v(0)=0, g=9.81, e=0.8 over 1.2s (impact ~1.01s -> bounces upward!)
dv.setFloat64(OFF_ST, 5.0, true);
dv.setFloat64(OFF_ST + 8, 0.0, true);
dv.setFloat64(OFF_PRM, 9.81, true);
dv.setFloat64(OFF_PRM + 8, 0.8, true);
ex.ball_rk4(0.0, 0.005, 240, OFF_ST, OFF_PRM);
const bhEnd = dv.getFloat64(OFF_ST, true);
const bvEnd = dv.getFloat64(OFF_ST + 8, true);
if (!(bhEnd >= -0.2 && bvEnd > 0.0)) {
  console.error(`FAIL wasm.ball_rk4: h=${bhEnd}, v=${bvEnd}`);
  cleanup();
  process.exit(1);
}

// REG_OPT NLP solver on (x - 3)^2 + 2*(y + 1)^2
dv.setFloat64(OFF_ST, 0.0, true);
dv.setFloat64(OFF_ST + 8, 0.0, true);
const finalObj = ex.quad_opt_solve(OFF_ST, 0.1, 100);
assertClose("wasm.quad_opt.x", dv.getFloat64(OFF_ST, true), 3.0, 1e-4);
assertClose("wasm.quad_opt.y", dv.getFloat64(OFF_ST + 8, true), -1.0, 1e-4);
assertClose("wasm.quad_opt.obj", finalObj, 0.0, 1e-7);

console.log(
  `PASS WASM-MIR: lin_moment/mc/reparam/pbox, osc_rk4=(-1,0), ball_rk4=(h=${bhEnd.toFixed(3)}, v=${bvEnd.toFixed(3)}), quad_opt_solve(obj=${finalObj.toExponential(2)})`,
);

// 2. Live C23-MIR verification (determine exact __ms_fn_<i> order from fn declarations)
const cPath = path.join(tmpDir, "phase6_sci2.c");
const driverPath = path.join(tmpDir, "driver2.c");
const binPath = path.join(tmpDir, "phase6_sci2_bin");
fs.writeFileSync(cPath, sciC23Bytes);

// Function indices match mod.addFunc() order in phase6-emit-sci2.ms:
// 0=lin2, 1=lin_mc, 2=vjp(lin_mom), 3=lin_moment, 4=vjp(lin_rep), 5=lin_reparam,
// 6=iv_inner(pbox), 7=iv_split(pbox), 8=lin_pbox, 9=osc_rhs, 10=osc_rk4,
// 11=ball_rhs, 12=ball_rk4, 13=quad_obj, 14=vjp(quad_opt), 15=quad_opt_solve
fs.writeFileSync(
  driverPath,
  `
#include "${cPath}"
#include <stdio.h>
#include <math.h>
#include <stdint.h>

#define lin_mc __ms_fn_1
#define lin_moment __ms_fn_3
#define lin_reparam __ms_fn_5
#define lin_pbox __ms_fn_8
#define osc_rk4 __ms_fn_10
#define ball_rk4 __ms_fn_12
#define quad_opt_solve __ms_fn_15

static int chk(const char* name, double a, double b, double tol) {
  if (!isfinite(a) || fabs(a - b) > tol) {
    fprintf(stderr, "FAIL %s: actual=%.15g expected=%.15g (tol=%.3g)\\n", name, a, b, tol);
    return 1;
  }
  return 0;
}

int main(void) {
  __ms_ensure_mem();
  uint32_t mu = 2048, sd = 2080, ep = 2112, out = 2144, gsd = 2176, st = 2208, prm = 2240;
  double *pmu = (double*)(__ms_mem + mu), *psd = (double*)(__ms_mem + sd), *pep = (double*)(__ms_mem + ep);
  double *pout = (double*)(__ms_mem + out), *pgsd = (double*)(__ms_mem + gsd);
  double *pst = (double*)(__ms_mem + st), *pprm = (double*)(__ms_mem + prm);

  pmu[0] = 1.0; pmu[1] = 2.0; psd[0] = 0.5; psd[1] = 0.2; pep[0] = 1.5; pep[1] = -0.5;
  lin_moment(mu, sd, out);
  if (chk("c23.lin_moment.mean", pout[0], 8.0, 1e-10)) return 1;
  if (chk("c23.lin_moment.var", pout[1], 1.36, 1e-10)) return 1;

  int32_t ns = lin_mc(mu, sd, 42, 500, out);
  if (ns != 1000) { fprintf(stderr, "FAIL c23.lin_mc ns=%d\\n", ns); return 1; }
  if (chk("c23.lin_mc.mean", pout[0], 8.0, 1e-9)) return 1;
  if (chk("c23.lin_mc.var", pout[1], 1.36, 0.25)) return 1;

  double ry = lin_reparam(mu, sd, ep, out, gsd);
  if (chk("c23.lin_reparam.y", ry, 2.0*(1.0 + 0.5*1.5) + 3.0*(2.0 - 0.1), 1e-10)) return 1;
  if (chk("c23.lin_reparam.dMu0", pout[0], 2.0, 1e-10)) return 1;
  if (chk("c23.lin_reparam.dMu1", pout[1], 3.0, 1e-10)) return 1;
  if (chk("c23.lin_reparam.dStd0", pgsd[0], 3.0, 1e-10)) return 1;
  if (chk("c23.lin_reparam.dStd1", pgsd[1], -1.5, 1e-10)) return 1;

  int32_t prc = lin_pbox(mu, mu, sd, 2.0, out);
  if (prc != 0 || pout[0] > 8.0 || pout[1] < 8.0) { fprintf(stderr, "FAIL c23.lin_pbox rc=%d [%.4f, %.4f]\\n", prc, pout[0], pout[1]); return 1; }

  pst[0] = 1.0; pst[1] = 0.0;
  osc_rk4(0.0, 3.141592653589793 / 200.0, 200, st, prm);
  if (chk("c23.osc_rk4.x", pst[0], -1.0, 1e-6)) return 1;
  if (chk("c23.osc_rk4.v", pst[1], 0.0, 1e-6)) return 1;

  pst[0] = 5.0; pst[1] = 0.0; pprm[0] = 9.81; pprm[1] = 0.8;
  ball_rk4(0.0, 0.005, 240, st, prm);
  if (!(pst[0] >= -0.2 && pst[1] > 0.0)) { fprintf(stderr, "FAIL c23.ball_rk4 h=%.4f v=%.4f\\n", pst[0], pst[1]); return 1; }
  double bh = pst[0], bv = pst[1];

  pst[0] = 0.0; pst[1] = 0.0;
  double obj = quad_opt_solve(st, 0.1, 100);
  if (chk("c23.quad_opt.x", pst[0], 3.0, 1e-4)) return 1;
  if (chk("c23.quad_opt.y", pst[1], -1.0, 1e-4)) return 1;
  if (chk("c23.quad_opt.obj", obj, 0.0, 1e-7)) return 1;

  printf("PASS C23-MIR: lin_moment/mc/reparam/pbox, osc_rk4=(-1,0), ball_rk4=(h=%.3f, v=%.3f), quad_opt_solve(obj=%.2e)\\n", bh, bv, obj);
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
console.log("Phase 6 Round 2 live WASM-MIR + C23-MIR parity: ALL CHECKS PASSED");
