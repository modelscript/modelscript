// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { compileCStep, simulateCRoutine } from "../src/codegen/step-compiler.js";
import { verifyCRoutine } from "../src/formal/verifier.js";
import { cActionHandlers } from "../src/lsp-actions.js";

describe("@modelscript/c Simulation Step Compiler Suite", () => {
  test("compiles and steps direct algebraic calculations", () => {
    const src = `
double inA = $InA;
double inB = $InB;
$OutC = inA * 2.5 + inB;
`;
    const compiled = compileCStep(src);
    const inMap = new Map<string, number>([
      ["InA", 4.0],
      ["InB", 3.0],
    ]);
    const outMap = new Map<string, number>();
    const statesReal = new Float64Array(1);
    const statesInt = new Int32Array(1);

    compiled.step({
      dt: 0.001,
      time: 0.0,
      firstStep: true,
      inputs: (port: string) => inMap.get(port) ?? 0,
      setOutput: (port: string, val: number) => outMap.set(port, val),
      statesReal,
      statesInt,
    });

    // 4.0 * 2.5 + 3.0 = 13.0
    assert.equal(outMap.get("OutC"), 13.0);
  });

  test("integrates 1st order low-pass filter over multiple simulation steps", () => {
    // Continuous filter: dy/dt = (u - y) / tau
    // Discrete Euler: y[k] = y[k-1] + dt * (u - y[k-1]) / tau
    const src = `
#pragma state real:1 int:0
double tau = 0.01;
double u = $In;
if (FIRST_STEP) {
  statesReal[0] = 0.0;
}
double y = statesReal[0] + DT * (u - statesReal[0]) / tau;
statesReal[0] = y;
$Out = y;
`;
    const compiled = compileCStep(src);
    assert.equal(compiled.numRealStates, 1);

    const statesReal = new Float64Array(compiled.numRealStates);
    const statesInt = new Int32Array(compiled.numIntStates);
    const inMap = new Map<string, number>([["In", 10.0]]);
    const outMap = new Map<string, number>();

    const dt = 0.001;
    let time = 0.0;

    // Step 1: y ≈ 0 + 0.001 * (10 - 0) / 0.01 = 1.0
    compiled.step({
      dt,
      time,
      firstStep: true,
      inputs: (port: string) => inMap.get(port) ?? 0,
      setOutput: (port: string, val: number) => outMap.set(port, val),
      statesReal,
      statesInt,
    });
    assert.ok(Math.abs((outMap.get("Out") ?? 0) - 1.0) < 1e-4);

    // Step 50 times (50 ms, 5 time constants, expect ~9.93)
    for (let i = 1; i < 50; i++) {
      time += dt;
      compiled.step({
        dt,
        time,
        firstStep: false,
        inputs: (port: string) => inMap.get(port) ?? 0,
        setOutput: (port: string, val: number) => outMap.set(port, val),
        statesReal,
        statesInt,
      });
    }

    const finalVal = outMap.get("Out") ?? 0;
    assert.ok(finalVal > 9.9 && finalVal < 10.0, `Expected ~9.93, got ${finalVal}`);
  });

  test("evaluates standard math intrinsics (sin, cos, sqrt, fmin, fmax)", () => {
    const src = `
double angle = 0.5;
$SinVal = sin(angle);
$CosVal = cos(angle);
$SqrtVal = sqrt(16.0);
$MaxVal = fmax(12.5, 3.2);
`;
    const compiled = compileCStep(src);
    const outMap = new Map<string, number>();
    compiled.step({
      dt: 0.001,
      time: 0.0,
      firstStep: true,
      inputs: () => 0,
      setOutput: (port, val) => outMap.set(port, val),
      statesReal: new Float64Array(1),
      statesInt: new Int32Array(1),
    });

    assert.ok(Math.abs((outMap.get("SinVal") ?? 0) - Math.sin(0.5)) < 1e-6);
    assert.ok(Math.abs((outMap.get("CosVal") ?? 0) - Math.cos(0.5)) < 1e-6);
    assert.equal(outMap.get("SqrtVal"), 4.0);
    assert.equal(outMap.get("MaxVal"), 12.5);
  });

  test("executes { ... } compound blocks exactly once instead of looping", () => {
    const src = `
double acc = 0.0;
{
  double step = 5.0;
  acc += step;
}
$Out = acc;
`;
    const compiled = compileCStep(src);
    assert.ok(
      compiled.ast.some((s) => s.kind === "block"),
      "Should parse { ... } as block statement",
    );
    const outMap = new Map<string, number>();
    compiled.step({
      dt: 0.001,
      time: 0.0,
      firstStep: true,
      inputs: () => 0,
      setOutput: (port, val) => outMap.set(port, val),
      statesReal: new Float64Array(1),
      statesInt: new Int32Array(1),
    });

    assert.equal(outMap.get("Out"), 5.0);
  });

  test("handles break, continue, return, and intra-AST user function calls", () => {
    const src = `
double clamp(double val, double lo, double hi) {
  if (val < lo) return lo;
  if (val > hi) return hi;
  return val;
}

double sum = 0.0;
for (int i = 0; i < 10; i++) {
  if (i == 2) continue;
  if (i == 6) break;
  sum += clamp(i * 10.0, 10.0, 40.0);
}
$Out = sum;
`;
    const compiled = compileCStep(src);
    const outMap = new Map<string, number>();
    compiled.step({
      dt: 0.001,
      time: 0.0,
      firstStep: true,
      inputs: () => 0,
      setOutput: (port, val) => outMap.set(port, val),
      statesReal: new Float64Array(1),
      statesInt: new Int32Array(1),
    });

    // i=0 -> clamp(0, 10, 40) = 10
    // i=1 -> clamp(10, 10, 40) = 10
    // i=2 -> continue (skipped)
    // i=3 -> clamp(30, 10, 40) = 30
    // i=4 -> clamp(40, 10, 40) = 40
    // i=5 -> clamp(50, 10, 40) = 40
    // i=6 -> break
    // Total = 10 + 10 + 30 + 40 + 40 = 130
    assert.equal(outMap.get("Out"), 130.0);
  });

  test("compiles and executes switch/case/default, ternary ?:, and (type)expr casts", () => {
    const src = `
int mode = (int)$Mode;
double u = $Input;
double gain = 1.0;

switch (mode) {
  case 0:
    gain = 0.5;
    break;
  case 1:
  case 2:
    gain = 2.0;
    break;
  default:
    gain = 4.0;
    break;
}

double scaled = (u > 0.0) ? (u * gain) : (-u * gain);
int truncated = (int)(scaled + 0.75);
$OutScaled = scaled;
$OutTrunc = truncated;
`;
    const compiled = compileCStep(src);
    assert.ok(
      compiled.ast.some((s) => s.kind === "switch"),
      "Should parse switch statement",
    );

    const runWith = (modeVal: number, uVal: number) => {
      const outMap = new Map<string, number>();
      compiled.step({
        dt: 0.001,
        time: 0.0,
        firstStep: true,
        inputs: (p) => (p === "Mode" ? modeVal : uVal),
        setOutput: (p, v) => outMap.set(p, v),
        statesReal: new Float64Array(1),
        statesInt: new Int32Array(1),
      });
      return outMap;
    };

    // mode = 0.9 -> (int)0.9 = 0 -> gain = 0.5 -> u = -6.0 -> scaled = 3.0 -> (int)(3.75) = 3
    const res0 = runWith(0.9, -6.0);
    assert.equal(res0.get("OutScaled"), 3.0);
    assert.equal(res0.get("OutTrunc"), 3);

    // mode = 2 -> matches grouped case 1/2 -> gain = 2.0 -> u = 3.5 -> scaled = 7.0 -> (int)(7.75) = 7
    const res2 = runWith(2.0, 3.5);
    assert.equal(res2.get("OutScaled"), 7.0);
    assert.equal(res2.get("OutTrunc"), 7);

    // mode = 99 -> default -> gain = 4.0 -> u = 1.25 -> scaled = 5.0
    const resDef = runWith(99.0, 1.25);
    assert.equal(resDef.get("OutScaled"), 5.0);
  });

  test("verifyCRoutine: detects division-by-zero, math domain violations, out-of-bounds array indexing, and null/uninit pointer dereferences", () => {
    const unsafeCode = [
      "double denom = $InDenom - 5.0;", // line 1: [0, 10] - 5 = [-5, 5] (contains 0!)
      "double ratio = 100.0 / denom;", // line 2: C_VERIFY_DIV_BY_ZERO
      "double badRoot = sqrt(-4.0);", // line 3: C_VERIFY_MATH_DOMAIN
      "double badLog = log(0.0);", // line 4: C_VERIFY_MATH_DOMAIN
      "double buf[4] = {1.0, 2.0, 3.0, 4.0};", // line 5
      "double oob = buf[4];", // line 6: C_VERIFY_ARRAY_OUT_OF_BOUNDS (valid: 0..3)
      "double *uninitPtr;", // line 7
      "double v1 = *uninitPtr;", // line 8: C_VERIFY_UNINIT_PTR_DEREF
      "double *nullPtr = NULL;", // line 9
      "*nullPtr = 42.0;", // line 10: C_VERIFY_NULL_DEREF
    ].join("\n");

    const unsafeRes = verifyCRoutine(unsafeCode, {
      inputIntervals: { InDenom: { min: 0, max: 10 } },
    });

    assert.equal(unsafeRes.verified, false);
    const codes = unsafeRes.diagnostics.map((d) => d.code);
    assert.ok(codes.includes("C_VERIFY_DIV_BY_ZERO"), "Should detect division by zero");
    assert.ok(codes.includes("C_VERIFY_MATH_DOMAIN"), "Should detect math domain violation");
    assert.ok(codes.includes("C_VERIFY_ARRAY_OUT_OF_BOUNDS"), "Should detect array out-of-bounds");
    assert.ok(codes.includes("C_VERIFY_UNINIT_PTR_DEREF"), "Should detect uninitialized pointer deref");
    assert.ok(codes.includes("C_VERIFY_NULL_DEREF"), "Should detect null pointer deref");

    const divDiag = unsafeRes.diagnostics.find((d) => d.code === "C_VERIFY_DIV_BY_ZERO")!;
    assert.equal(divDiag.line, 2);
    assert.ok(divDiag.col > 0);

    const oobDiag = unsafeRes.diagnostics.find((d) => d.code === "C_VERIFY_ARRAY_OUT_OF_BOUNDS")!;
    assert.equal(oobDiag.line, 6);

    // Verify that path-sensitive branch refinement proves guarded code SAFE (0 diagnostics)
    const safeGuardedCode = `
double x = $InX;
double buf[4] = {1.0, 2.0, 3.0, 4.0};
double *ptr = &x;
if (x > 1.0 && ptr != NULL) {
  double safeDiv = 10.0 / x;
  double safeRoot = sqrt(x);
  double safeLog = log(x);
  *ptr = safeDiv + safeRoot + safeLog;
}
for (int i = 0; i < 4; i++) {
  buf[i] = buf[i] * 2.0;
}
`;
    const safeRes = verifyCRoutine(safeGuardedCode, {
      inputIntervals: { InX: { min: -5, max: 20 } },
    });
    assert.equal(
      safeRes.verified,
      true,
      `Expected guarded routine to verify cleanly, got: ${JSON.stringify(safeRes.diagnostics)}`,
    );
  });

  test("simulateCRoutine: simulates $Port + #pragma state low-pass filter segment", async () => {
    const src = `
#pragma state real:1 int:0
double tau = 0.01;
double u = $In;
if (FIRST_STEP) {
  statesReal[0] = 0.0;
}
double y = statesReal[0] + DT * (u - statesReal[0]) / tau;
statesReal[0] = y;
$Out = y;
`;
    const res = await simulateCRoutine(src, {
      startTime: 0,
      stopTime: 0.05,
      dt: 0.001,
      inputs: { In: 10.0 },
    });

    assert.equal(res.routineName, "c_routine");
    assert.equal(res.t.length, 51);
    assert.ok(res.states.includes("Out"));
    const outIdx = res.states.indexOf("Out");
    const firstOut = res.y[0]![outIdx]!;
    const lastOut = res.y[res.y.length - 1]![outIdx]!;
    assert.ok(Math.abs(firstOut - 1.0) < 1e-4, `Expected firstOut ~1.0, got ${firstOut}`);
    assert.ok(lastOut > 9.9 && lastOut < 10.0, `Expected lastOut ~9.94, got ${lastOut}`);
  });

  test("simulateCRoutine: executes standalone C function with pointer output and static state", async () => {
    const src = `
void step(double u, double *y) {
  static double acc = 0.0;
  acc = acc + u * DT;
  *y = acc;
}
`;
    const res = await simulateCRoutine(src, {
      startTime: 0,
      stopTime: 0.1,
      dt: 0.01,
      inputs: { u: (t) => (t >= 0 ? 2.0 : 0.0) },
    });

    assert.equal(res.routineName, "step");
    assert.equal(res.t.length, 11);
    assert.ok(res.states.includes("y"));
    const yIdx = res.states.indexOf("y");
    const finalY = res.y[res.y.length - 1]![yIdx]!;
    // 11 steps * 2.0 * 0.01 = 0.22
    assert.ok(Math.abs(finalY - 0.22) < 1e-6, `Expected finalY = 0.22, got ${finalY}`);
    assert.ok(Math.abs((res.finalLocals["acc"] ?? 0) - 0.22) < 1e-6);
  });

  test("simulateCRoutine: executes value-returning C function and onStatement hook", async () => {
    const src = `
double gain(double u) {
  double scaled = u * 3.0;
  return scaled;
}
`;
    const visitedLines: number[] = [];
    const res = await simulateCRoutine(src, {
      startTime: 0,
      stopTime: 0.02,
      dt: 0.01,
      inputs: { u: 4.0 },
      onStatement: (line) => {
        visitedLines.push(line);
      },
    });

    assert.equal(res.routineName, "gain");
    assert.ok(res.states.includes("gain"));
    const gainIdx = res.states.indexOf("gain");
    assert.equal(res.y[res.y.length - 1]![gainIdx], 12.0);
    assert.ok(visitedLines.length >= 3, `Expected statement hooks to fire, got ${visitedLines.length}`);
  });

  test("cActionHandlers: supports simulate_c and lower_c_to_dae", async () => {
    const simRes = (await cActionHandlers["simulate_c"]!(
      {
        documentText: `
double step(double u) {
  return u + 1.0;
}
`,
      },
      { startTime: 0, stopTime: 0.05, dt: 0.01 },
    )) as { routineName: string; t: number[]; states: string[]; y: number[][] };

    assert.equal(simRes.routineName, "step");
    assert.equal(simRes.t.length, 6);
    assert.ok(simRes.states.includes("step"));

    const daeRes = (await cActionHandlers["lower_c_to_dae"]!({
      documentText: `
dx[0] = -2.0 * x[0] + u;
y = 3.0 * x[0];
`,
    })) as { equationCount: number; stateCount: number };

    assert.equal(daeRes.equationCount, 2);
    assert.equal(daeRes.stateCount, 1);
  });

  test("simulateCRoutine WASM vs TS parity across filters, static/pointer state, and control-flow helpers", async () => {
    const filterSrc = `
#pragma state real:1 int:0
double tau = 0.01;
double u = $In;
if (FIRST_STEP) {
  statesReal[0] = 0.0;
}
double y = statesReal[0] + DT * (u - statesReal[0]) / tau;
statesReal[0] = y;
$Out = y;
`;
    const filterWasm = await simulateCRoutine(filterSrc, {
      startTime: 0,
      stopTime: 0.05,
      dt: 0.001,
      inputs: { In: 10.0 },
      backend: "wasm",
    });
    const filterTs = await simulateCRoutine(filterSrc, {
      startTime: 0,
      stopTime: 0.05,
      dt: 0.001,
      inputs: { In: 10.0 },
      backend: "ts",
    });
    assert.deepEqual(filterWasm.states, filterTs.states);
    for (let i = 0; i < filterTs.t.length; i++) {
      for (let k = 0; k < filterTs.states.length; k++) {
        assert.ok(Math.abs(filterWasm.y[i]![k]! - filterTs.y[i]![k]!) < 1e-10);
      }
    }

    const staticPtrSrc = `
void step(double u, double *y) {
  static double acc = 0.0;
  acc = acc + u * DT;
  *y = acc;
}
`;
    const spWasm = await simulateCRoutine(staticPtrSrc, {
      startTime: 0,
      stopTime: 0.1,
      dt: 0.01,
      inputs: { u: (t) => 2.0 + Math.sin(t * 10.0) },
      backend: "wasm",
    });
    const spTs = await simulateCRoutine(staticPtrSrc, {
      startTime: 0,
      stopTime: 0.1,
      dt: 0.01,
      inputs: { u: (t) => 2.0 + Math.sin(t * 10.0) },
      backend: "ts",
    });
    assert.deepEqual(spWasm.states, spTs.states);
    for (let i = 0; i < spTs.t.length; i++) {
      for (let k = 0; k < spTs.states.length; k++) {
        assert.ok(Math.abs(spWasm.y[i]![k]! - spTs.y[i]![k]!) < 1e-10);
      }
    }

    const helperSrc = `
double clamp(double val, double lo, double hi) {
  if (val < lo) return lo;
  if (val > hi) return hi;
  return val;
}

int mode = (int)$Mode;
double u = $Input;
double gain = 1.0;
switch (mode) {
  case 0:
    gain = 0.5;
    break;
  case 1:
  case 2:
    gain = 2.0;
    break;
  default:
    gain = 4.0;
    break;
}
double sum = 0.0;
for (int i = 0; i < 6; i++) {
  if (i == 2) continue;
  if (i == 5) break;
  sum += clamp(i * u * gain, -20.0, 20.0);
}
$OutSum = (sum > 0.0) ? sum : -sum;
`;
    const hWasm = await simulateCRoutine(helperSrc, {
      startTime: 0,
      stopTime: 0.05,
      dt: 0.01,
      inputs: { Mode: (t) => (t < 0.025 ? 2 : 9), Input: (t) => 1.5 + t * 10.0 },
      backend: "wasm",
    });
    const hTs = await simulateCRoutine(helperSrc, {
      startTime: 0,
      stopTime: 0.05,
      dt: 0.01,
      inputs: { Mode: (t) => (t < 0.025 ? 2 : 9), Input: (t) => 1.5 + t * 10.0 },
      backend: "ts",
    });
    assert.deepEqual(hWasm.states, hTs.states);
    for (let i = 0; i < hTs.t.length; i++) {
      for (let k = 0; k < hTs.states.length; k++) {
        assert.ok(Math.abs(hWasm.y[i]![k]! - hTs.y[i]![k]!) < 1e-10);
      }
    }

    const doWhileSrc = `
double step(double u) {
  int i = 0;
  double acc = 0.0;
  do {
    i = i + 1;
    if (i == 2) continue;
    acc += u * i;
    if (i == 4) break;
  } while (i < 10);
  return acc;
}
`;
    const dwWasm = await simulateCRoutine(doWhileSrc, {
      startTime: 0,
      stopTime: 0.02,
      dt: 0.01,
      inputs: { u: 2.0 },
      backend: "wasm",
    });
    const dwTs = await simulateCRoutine(doWhileSrc, {
      startTime: 0,
      stopTime: 0.02,
      dt: 0.01,
      inputs: { u: 2.0 },
      backend: "ts",
    });
    assert.deepEqual(dwWasm.states, dwTs.states);
    const stepIdxW = dwWasm.states.indexOf("step");
    const stepIdxT = dwTs.states.indexOf("step");
    const uIdxW = dwWasm.states.indexOf("u");
    const uIdxT = dwTs.states.indexOf("u");
    for (let i = 0; i < dwTs.t.length; i++) {
      assert.ok(Math.abs(dwWasm.y[i]![stepIdxW]! - dwTs.y[i]![stepIdxT]!) < 1e-10);
      assert.ok(Math.abs(dwWasm.y[i]![stepIdxW]! - 16.0) < 1e-10);
      assert.ok(Math.abs(dwWasm.y[i]![uIdxW]! - dwTs.y[i]![uIdxT]!) < 1e-10);
    }
  });
});
