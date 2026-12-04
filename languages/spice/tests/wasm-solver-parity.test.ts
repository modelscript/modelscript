// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  getSpiceWasmExports,
  isSpiceWasmAvailable,
  packCircuitToSoa,
  parseSpice,
  setSpiceWasmDisabled,
  solveAc,
  solveAcTs,
  solveOp,
  solveOpTs,
  solveTran,
  solveTranTs,
  type AcResult,
  type OperatingPoint,
  type TransientResult,
} from "../src/index.js";

function maxOpDiff(a: OperatingPoint, b: OperatingPoint): number {
  let maxErr = 0;
  for (const [k, va] of a.nodeVoltages) {
    const vb = b.nodeVoltages.get(k) ?? 0;
    const err = Math.abs(va - vb);
    if (err > maxErr) maxErr = err;
  }
  for (const [k, ia] of a.branchCurrents) {
    const ib = b.branchCurrents.get(k) ?? 0;
    const err = Math.abs(ia - ib);
    if (err > maxErr) maxErr = err;
  }
  return maxErr;
}

function maxAcDiff(a: AcResult, b: AcResult): number {
  assert.strictEqual(a.frequency.length, b.frequency.length);
  let maxErr = 0;
  for (let i = 0; i < a.frequency.length; i++) {
    const ferr = Math.abs((a.frequency[i] ?? 0) - (b.frequency[i] ?? 0));
    if (ferr > maxErr) maxErr = ferr;
  }
  const checkSigMap = (ma: AcResult["nodeVoltages"], mb: AcResult["nodeVoltages"]) => {
    for (const [k, sa] of ma) {
      const sb = mb.get(k);
      assert.ok(sb, `Missing AC signal ${k}`);
      for (let i = 0; i < sa.real.length; i++) {
        maxErr = Math.max(
          maxErr,
          Math.abs((sa.real[i] ?? 0) - (sb.real[i] ?? 0)),
          Math.abs((sa.imag[i] ?? 0) - (sb.imag[i] ?? 0)),
          Math.abs((sa.magnitude[i] ?? 0) - (sb.magnitude[i] ?? 0)),
          Math.abs((sa.magnitudeDb[i] ?? 0) - (sb.magnitudeDb[i] ?? 0)),
          Math.abs((sa.phaseDeg[i] ?? 0) - (sb.phaseDeg[i] ?? 0)),
        );
      }
    }
  };
  checkSigMap(a.nodeVoltages, b.nodeVoltages);
  checkSigMap(a.branchCurrents, b.branchCurrents);
  return maxErr;
}

function maxTranDiff(a: TransientResult, b: TransientResult): number {
  assert.strictEqual(a.time.length, b.time.length);
  let maxErr = 0;
  for (let i = 0; i < a.time.length; i++) {
    const terr = Math.abs((a.time[i] ?? 0) - (b.time[i] ?? 0));
    if (terr > maxErr) maxErr = terr;
  }
  const checkTrajMap = (ma: TransientResult["nodeVoltages"], mb: TransientResult["nodeVoltages"]) => {
    for (const [k, va] of ma) {
      const vb = mb.get(k);
      assert.ok(vb, `Missing transient trajectory ${k}`);
      assert.strictEqual(va.length, vb.length);
      for (let i = 0; i < va.length; i++) {
        const err = Math.abs((va[i] ?? 0) - (vb[i] ?? 0));
        if (err > maxErr) maxErr = err;
      }
    }
  };
  checkTrajMap(a.nodeVoltages, b.nodeVoltages);
  checkTrajMap(a.branchCurrents, b.branchCurrents);
  return maxErr;
}

describe("SPICE WASM MNA + .OP/.AC/.TRAN Differential Parity", () => {
  it("loads modelscript-core.wasm SPICE MNA kernel with required C-ABI exports", () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const coreWasmPath = path.resolve(here, "../../../packages/dsl/dist/modelscript-core.wasm");
    const legacyWasmPath = path.resolve(here, "../dist/spice-solver.wasm");
    const wasmPath = fs.existsSync(coreWasmPath) ? coreWasmPath : legacyWasmPath;
    const isCore = wasmPath === coreWasmPath;
    assert.ok(fs.existsSync(wasmPath), `Expected WASM artifact at ${wasmPath}`);

    const bytes = fs.readFileSync(wasmPath);
    const mod = new WebAssembly.Module(bytes);
    const exportNames = new Set(WebAssembly.Module.exports(mod).map((e) => e.name));
    for (const req of [
      isCore ? "spice_alloc" : "alloc",
      isCore ? "spice_free" : "free",
      "solve_op_wasm",
      "solve_ac_wasm",
      "solve_tran_wasm",
      "rlvr_eval_spice_batch",
      "memory",
    ]) {
      assert.ok(exportNames.has(req), `Missing WASM export '${req}'`);
    }

    const imports = WebAssembly.Module.imports(mod).length
      ? { env: { abort: () => {}, trace: () => {}, seed: () => 0.5 }, engine: { debugLog: () => {} } }
      : {};
    const inst = new WebAssembly.Instance(mod, imports);
    assert.ok(inst.exports);
    assert.ok(isSpiceWasmAvailable());
  });

  it("achieves < 1e-9 parity on .OP across linear, controlled sources (E,F,G,H), Diode, BJT, and MOSFET circuits", () => {
    const circuits: Array<{ label: string; netlist: string }> = [
      {
        label: "Controlled sources (E,F,G,H) + R/V/I",
        netlist: `* Controlled sources OP
V1 in 0 DC 10
R1 in n1 1k
R2 n1 0 1k
E1 out_e 0 n1 0 2.5
R3 out_e 0 10k
G1 0 out_g n1 0 2m
R4 out_g 0 1k
Vsense out_e mid DC 0
R5 mid 0 5k
F1 0 out_f Vsense 4.0
R6 out_f 0 1k
H1 out_h 0 Vsense 1000
R7 out_h 0 2k
I1 0 n1 DC 1m
.OP
.END`,
      },
      {
        label: "Shockley Diode bridge + R",
        netlist: `* Diode OP
V1 in 0 DC 5
R1 in a 1k
D1 a b DMOD
D2 b 0 DMOD
R2 b 0 2.2k
.MODEL DMOD D (IS=2.5e-14 N=1.15)
.OP
.END`,
      },
      {
        label: "NPN + PNP BJT bias network",
        netlist: `* Dual BJT OP
VCC vcc 0 DC 12
VBB in 0 DC 2.5
RB in b1 10k
RC vcc c1 2k
RE e1 0 470
Q1 c1 b1 e1 QNPN
Q2 0 c1 e2 QPNP
RE2 vcc e2 1k
.MODEL QNPN NPN (IS=1e-14 BF=150 BR=2)
.MODEL QPNP PNP (IS=1.5e-14 BF=120 BR=1.5)
.OP
.END`,
      },
      {
        label: "CMOS Inverter / NMOS + PMOS stage",
        netlist: `* CMOS DC OP
VDD vdd 0 DC 5
VIN in 0 DC 2.4
M1 out in 0 0 NMOS1 W=20u L=1u
M2 out in vdd vdd PMOS1 W=40u L=1u
RL out 0 100k
.MODEL NMOS1 NMOS (VTO=0.7 KP=1.2e-4)
.MODEL PMOS1 PMOS (VTO=-0.8 KP=6e-5)
.OP
.END`,
      },
    ];

    let worstOpErr = 0;
    for (const c of circuits) {
      const parsed = parseSpice(c.netlist);
      const wasmOp = solveOp(parsed);
      const tsOp = solveOpTs(parsed);

      assert.strictEqual(wasmOp.converged, tsOp.converged, `${c.label}: converged mismatch`);
      assert.strictEqual(wasmOp.iterations, tsOp.iterations, `${c.label}: iteration count mismatch`);
      const err = maxOpDiff(wasmOp, tsOp);
      if (err > worstOpErr) worstOpErr = err;
      assert.ok(err < 1e-9, `${c.label}: expected .OP diff < 1e-9, got ${err}`);
    }
    console.log(`[PARITY] .OP worst max-abs-diff across 4 circuits = ${worstOpErr.toExponential(3)}`);
  });

  it("achieves < 1e-9 parity on .AC across RLC, coupled inductors (K), controlled sources, and linearized BJT", () => {
    const circuits: Array<{ label: string; netlist: string }> = [
      {
        label: "Series RLC + Controlled G/E AC",
        netlist: `* RLC + VCVS/VCCS AC
V1 in 0 AC 2 30
L1 in n1 1m
C1 n1 out 100n
R1 out 0 50
E1 buf 0 out 0 2.0
G1 0 out_g buf 0 1m
R2 out_g 0 1k
.AC DEC 15 100 100k
.END`,
      },
      {
        label: "Coupled Inductor Transformer (K1 L1 L2) AC OCT",
        netlist: `* Transformer AC
V1 pri 0 AC 5
RS pri p1 10
L1 p1 0 10m
L2 sec 0 40m
K1 L1 L2 0.995
RL sec 0 1k
.AC OCT 8 100 20k
.END`,
      },
      {
        label: "Linearized Common-Emitter BJT AC",
        netlist: `* BJT CE AC
VCC vcc 0 DC 12
VIN in 0 DC 1.5 AC 1
RB in base 10k
RC vcc col 2k
RE emit 0 500
CE emit 0 100u
Q1 col base emit NPN_AMP
.MODEL NPN_AMP NPN (IS=1e-14 BF=150)
.AC LIN 25 100 50k
.END`,
      },
    ];

    let worstAcErr = 0;
    for (const c of circuits) {
      const parsed = parseSpice(c.netlist);
      const wasmAc = solveAc(parsed);
      const tsAc = solveAcTs(parsed);
      const err = maxAcDiff(wasmAc, tsAc);
      if (err > worstAcErr) worstAcErr = err;
      assert.ok(err < 1e-9, `${c.label}: expected .AC diff < 1e-9, got ${err}`);
    }
    console.log(`[PARITY] .AC worst max-abs-diff across 3 circuits = ${worstAcErr.toExponential(3)}`);
  });

  it("achieves < 1e-6 parity on .TRAN (Trapezoidal & Euler, PULSE/SINE/PWL, Diode/BJT/MOSFET switching converter)", () => {
    const circuits: Array<{
      label: string;
      netlist: string;
      opts?: { tstep?: number; tstop?: number; uic?: boolean; method?: "trapezoidal" | "euler" };
    }> = [
      {
        label: "Diode Rectifier + SINE (Trapezoidal)",
        netlist: `* Diode Half-Wave Rectifier
V1 in 0 SINE(0 5 1k)
D1 in out 1N4148
R1 out 0 1k
C1 out 0 1u
.MODEL 1N4148 D (IS=1e-14 N=1.0)
.TRAN 10u 2m UIC
.END`,
        opts: { tstep: 10e-6, tstop: 2e-3, uic: true, method: "trapezoidal" },
      },
      {
        label: "PWL-driven BJT inverter (Backward Euler)",
        netlist: `* BJT PWL Transient
VCC vcc 0 DC 5
VIN in 0 PWL(0 0 100u 0 200u 3 500u 3 600u 0 1m 0)
RB in base 10k
RC vcc col 1k
Q1 col base 0 QNPN
C1 col 0 10n
.MODEL QNPN NPN (IS=1e-14 BF=100)
.TRAN 10u 1m
.END`,
        opts: { tstep: 10e-6, tstop: 1e-3, method: "euler" },
      },
      {
        label: "MOSFET Boost/Low-Side Switching Converter + PULSE + Diode + L/C",
        netlist: `* Switching Converter (NMOS + Freewheeling Diode + L + C)
VIN vin 0 DC 12
VGATE gate 0 PULSE(0 10 0 50n 50n 4u 10u)
RG gate g_int 10
L1 vin sw 100u
M1 sw g_int 0 0 SW_NMOS W=50u L=1u
D1 sw out D_FAST
C1 out 0 10u
RLOAD out 0 25
.MODEL SW_NMOS NMOS (VTO=2.0 KP=1e-2)
.MODEL D_FAST D (IS=1e-12 N=1.0)
.TRAN 200n 200u UIC
.END`,
        opts: { tstep: 200e-9, tstop: 200e-6, uic: true, method: "trapezoidal" },
      },
      {
        label: "Coupled Inductor Transformer (K1 L1 L2) + SINE Transient",
        netlist: `* Coupled Inductor Transient
V1 pri 0 SINE(0 5 1k)
L1 pri 0 10m
L2 sec 0 40m
K1 L1 L2 0.999
RL sec 0 10k
.TRAN 20u 2m UIC
.END`,
        opts: { tstep: 20e-6, tstop: 2e-3, uic: true },
      },
    ];

    let worstTranErr = 0;
    for (const c of circuits) {
      const parsed = parseSpice(c.netlist);
      const wasmTran = solveTran(parsed, c.opts);
      const tsTran = solveTranTs(parsed, c.opts);

      assert.ok(wasmTran.time.length > 10, `${c.label}: expected trajectory points`);
      const err = maxTranDiff(wasmTran, tsTran);
      if (err > worstTranErr) worstTranErr = err;
      assert.ok(err < 1e-6, `${c.label}: expected .TRAN diff < 1e-6, got ${err}`);
    }
    console.log(`[PARITY] .TRAN worst max-abs-diff across 4 circuits = ${worstTranErr.toExponential(3)}`);
  });

  it("evaluates PVT corners via flat C-ABI rlvr_eval_spice_batch with zero host imports", () => {
    const netlist = `* Divider Corner Sweep
V1 in 0 DC 10
R1 in out 1k
R2 out 0 1k
.OP
.END`;
    const circuit = parseSpice(netlist);
    const wasm = getSpiceWasmExports();
    assert.ok(wasm);

    const packed = packCircuitToSoa(wasm, circuit);
    const r2CompIdx = packed.compNameToIdx.get("R2");
    assert.ok(r2CompIdx !== undefined);
    const outNodeIdx = packed.indexing.nodeToIdx.get("OUT");
    assert.ok(outNodeIdx !== undefined);

    // 4 corners for R2: [500, 1000, 2000, 4000] Ohms
    // V(OUT) = 10 * R2 / (1000 + R2) => [3.3333V, 5.0V, 6.6667V, 8.0V]
    // Spec: 4.5V <= V(OUT) <= 7.0V -> corners 1 & 2 pass (passCount = 2)
    const r2Vals = [500, 1000, 2000, 4000];
    const numCorners = r2Vals.length;

    let cornersPtr = 0;
    let targetCompPtr = 0;
    let targetFieldPtr = 0;
    let valuesPtr = 0;
    let specPtr = 0;
    let verdictsPtr = 0;

    try {
      cornersPtr = wasm.alloc(20);
      targetCompPtr = wasm.alloc(4);
      targetFieldPtr = wasm.alloc(4);
      valuesPtr = wasm.alloc(numCorners * 8);
      specPtr = wasm.alloc(104);
      verdictsPtr = wasm.alloc(numCorners * 16);

      // Fresh views AFTER all alloc() calls
      const buf = wasm.memory.buffer;
      const cDv = new DataView(buf, cornersPtr, 20);
      cDv.setInt32(0, 1, true); // K = 1 override per corner
      cDv.setInt32(4, 0, true);
      cDv.setUint32(8, targetCompPtr, true);
      cDv.setUint32(12, targetFieldPtr, true);
      cDv.setUint32(16, valuesPtr, true);

      new Int32Array(buf, targetCompPtr, 1)[0] = r2CompIdx;
      new Int32Array(buf, targetFieldPtr, 1)[0] = 0; // field 0 = component value
      new Float64Array(buf, valuesPtr, numCorners).set(r2Vals);

      const sDv = new DataView(buf, specPtr, 104);
      sDv.setInt32(0, 0, true); // ANALYSIS_OP
      sDv.setInt32(4, outNodeIdx, true);
      sDv.setInt32(8, 0, true); // METRIC_VALUE
      sDv.setInt32(12, 100, true);
      sDv.setFloat64(16, 1e-6, true);
      sDv.setFloat64(24, 0.8, true);
      sDv.setFloat64(88, 4.5, true); // minBound
      sDv.setFloat64(96, 7.0, true); // maxBound

      const passCount = wasm.rlvr_eval_spice_batch(packed.netPtr, cornersPtr, numCorners, specPtr, verdictsPtr);
      assert.strictEqual(passCount, 2);

      // Fresh view AFTER WASM call
      const outDv = new DataView(wasm.memory.buffer, verdictsPtr, numCorners * 16);
      const expectedV = r2Vals.map((r2) => (10 * r2) / (1000 + r2));
      const expectedPass = [0, 1, 1, 0];

      for (let c = 0; c < numCorners; c++) {
        const passed = outDv.getInt32(c * 16 + 0, true);
        const converged = outDv.getInt32(c * 16 + 4, true);
        const measured = outDv.getFloat64(c * 16 + 8, true);
        assert.strictEqual(converged, 1);
        assert.strictEqual(passed, expectedPass[c]);
        assert.ok(Math.abs(measured - (expectedV[c] ?? 0)) < 1e-12);
      }

      // Verify original R2 value in packed netlist was restored
      const restoredOp = solveOp(circuit);
      assert.ok(Math.abs((restoredOp.nodeVoltages.get("OUT") ?? 0) - 5.0) < 1e-12);
    } finally {
      if (verdictsPtr !== 0) wasm.free(verdictsPtr);
      if (specPtr !== 0) wasm.free(specPtr);
      if (valuesPtr !== 0) wasm.free(valuesPtr);
      if (targetFieldPtr !== 0) wasm.free(targetFieldPtr);
      if (targetCompPtr !== 0) wasm.free(targetCompPtr);
      if (cornersPtr !== 0) wasm.free(cornersPtr);
      wasm.free(packed.netPtr);
    }
  });

  it("falls back cleanly to pure TS solvers when WASM is disabled", () => {
    const netlist = `* Fallback test
V1 in 0 DC 5 AC 1 SINE(0 5 1k)
R1 in out 1k
C1 out 0 1u
.OP
.AC DEC 5 100 10k
.TRAN 10u 100u UIC
.END`;
    const circuit = parseSpice(netlist);

    setSpiceWasmDisabled(true);
    try {
      const op = solveOp(circuit);
      const ac = solveAc(circuit);
      const tran = solveTran(circuit, { tstep: 10e-6, tstop: 100e-6, uic: true });
      assert.ok(op.converged);
      assert.ok(ac.frequency.length > 5);
      assert.ok(tran.time.length > 5);
    } finally {
      setSpiceWasmDisabled(false);
    }
  });
});
