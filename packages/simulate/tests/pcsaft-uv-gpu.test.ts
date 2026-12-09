// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  BIOCHEM_BATCHED_SSA_WGSL,
  BIOCHEM_BATCHED_VP_PK_WGSL,
  runBatchedBioChemCompute,
  solveCubicEos,
  solvePcSaftEos,
  solvePTFlash,
  solveUVFlash,
  type PcSaftComponent,
  type UVFlashComponent,
} from "../src/index.js";
import * as chemIndex from "../src/solvers/chem/index.js";

const R_GAS = 8.314462618;
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const simulateRoot = path.resolve(__dirname, "..");

interface BioChemThermoWasmExports {
  memory: WebAssembly.Memory;
  alloc(bytes: number): number;
  free(ptr: number): void;
  solveCubicEosRootWasm(c2: number, c1: number, c0: number, B: number, selectVapor: number): number;
  solveRachfordRiceWasm(n: number, zPtr: number, kPtr: number): number;
  prCompressibilityFactorWasm(
    n: number,
    xPtr: number,
    tcPtr: number,
    pcPtr: number,
    omegaPtr: number,
    kijPtr: number,
    T: number,
    P: number,
    selectVapor: number,
  ): number;
}

describe("Workstream 1: PC-SAFT EOS, UV Flash, WASM Thermo & WebGPU Batched Shaders", () => {
  it("exports solvePcSaftEos, solveUVFlash, WGSL shaders, and runBatchedBioChemCompute cleanly", () => {
    assert.equal(typeof chemIndex.solvePcSaftEos, "function");
    assert.equal(typeof chemIndex.solveUVFlash, "function");
    assert.equal(typeof solvePcSaftEos, "function");
    assert.equal(typeof solveUVFlash, "function");
    assert.equal(typeof runBatchedBioChemCompute, "function");
    assert.equal(typeof BIOCHEM_BATCHED_SSA_WGSL, "string");
    assert.equal(typeof BIOCHEM_BATCHED_VP_PK_WGSL, "string");
  });

  it("evaluates Gross-Sadowski PC-SAFT EOS in ideal-gas and dense liquid limits", () => {
    const nHexane: PcSaftComponent = {
      name: "n-hexane",
      m: 3.0576,
      sigma: 3.7983,
      epsilonK: 236.77,
    };

    // Ideal-gas limit at very low pressure (100 Pa, 400 K)
    const ig = solvePcSaftEos([nHexane], [1.0], 400, 100);
    assert.ok(Math.abs(ig.Z_V - 1.0) < 1e-4, `Expected Z_V ~ 1 in IG limit, got ${ig.Z_V}`);
    assert.ok(Math.abs(ig.phiV[0]! - 1.0) < 1e-4, `Expected phiV ~ 1 in IG limit, got ${ig.phiV[0]}`);
    assert.ok(Math.abs(ig.H_dep) < 50, `Expected |H_dep| small in IG limit, got ${ig.H_dep}`);
    const expectedRhoIg = 100 / (R_GAS * 400);
    assert.ok(
      Math.abs(ig.densityV - expectedRhoIg) / expectedRhoIg < 1e-4,
      `Expected IG density ${expectedRhoIg}, got ${ig.densityV}`,
    );

    // Dense subcooled liquid at 298.15 K, 101325 Pa
    const liq = solvePcSaftEos([nHexane], [1.0], 298.15, 101325);
    assert.ok(liq.Z_L < 0.02, `Expected liquid Z_L << 1 for n-hexane, got ${liq.Z_L}`);
    assert.ok(liq.densityL > 6000 && liq.densityL < 9000, `Unexpected n-hexane liquid molar density ${liq.densityL}`);
    assert.ok(liq.densityL > liq.densityV, "Liquid density must exceed vapor density");
    assert.ok(liq.H_depL < -20000, `Expected negative liquid departure enthalpy, got ${liq.H_depL}`);
    assert.ok(liq.H_dep <= liq.H_depV, "Lower-Gibbs phase should select liquid at 298.15 K");
  });

  it("captures 2B self-association and binary kij effects in PC-SAFT EOS", () => {
    const ethanolNoAssoc: PcSaftComponent = {
      name: "ethanol-nonassoc",
      m: 2.3827,
      sigma: 3.1771,
      epsilonK: 198.24,
    };
    const ethanolAssoc: PcSaftComponent = {
      ...ethanolNoAssoc,
      name: "ethanol-2B",
      kappaAB: 0.032384,
      epsABK: 2653.4,
    };

    const resNo = solvePcSaftEos([ethanolNoAssoc], [1.0], 300, 101325);
    const resAssoc = solvePcSaftEos([ethanolAssoc], [1.0], 300, 101325);

    assert.ok(
      resAssoc.densityL > resNo.densityL,
      `2B association must increase liquid density (${resAssoc.densityL} vs ${resNo.densityL})`,
    );
    assert.ok(
      resAssoc.H_depL < resNo.H_depL - 10000,
      `2B association must deepen negative departure enthalpy (${resAssoc.H_depL} vs ${resNo.H_depL})`,
    );
    assert.ok(
      resAssoc.phiL[0]! < resNo.phiL[0]!,
      `2B association must reduce fugacity coefficient (${resAssoc.phiL[0]} vs ${resNo.phiL[0]})`,
    );

    // Binary methane + n-hexane mixture with kij sensitivity
    const methane: PcSaftComponent = {
      name: "methane",
      m: 1.0,
      sigma: 3.7039,
      epsilonK: 150.03,
    };
    const nHexane: PcSaftComponent = {
      name: "n-hexane",
      m: 3.0576,
      sigma: 3.7983,
      epsilonK: 236.77,
    };

    const binZero = solvePcSaftEos([methane, nHexane], [0.4, 0.6], 300, 2e6);
    const binKij = solvePcSaftEos([methane, nHexane], [0.4, 0.6], 300, 2e6, [
      [0, 0.05],
      [0.05, 0],
    ]);
    assert.ok(Number.isFinite(binKij.Z_L) && Number.isFinite(binKij.Z_V));
    assert.notEqual(binKij.phiL[0]!, binZero.phiL[0]!);
    assert.ok(
      binKij.phiL[0]! > binZero.phiL[0]!,
      "Positive kij reduces cross-attraction and raises methane liquid fugacity coefficient",
    );
  });

  it("round-trips UV flash from known two-phase, liquid, and vapor (T, P) states", () => {
    const propane: UVFlashComponent = {
      name: "propane",
      Tc: 369.83,
      Pc: 4.248e6,
      omega: 0.152,
      cpCoeffs: [73.5, 0.12, 0, 0],
      H_ig_ref: -103800,
      T_ref: 298.15,
    };
    const nButane: UVFlashComponent = {
      name: "n-butane",
      Tc: 425.12,
      Pc: 3.796e6,
      omega: 0.2,
      cpCoeffs: [98.5, 0.15, 0, 0],
      H_ig_ref: -126150,
      T_ref: 298.15,
    };
    const comps = [propane, nButane];
    const z = [0.55, 0.45];

    const computeUVAtTP = (T: number, P: number) => {
      const pt = solvePTFlash(comps, z, T, P, { model: "PR", tolerance: 1e-11 });
      const eosL = solveCubicEos("PR", comps, pt.x, T, P);
      const eosV = solveCubicEos("PR", comps, pt.y, T, P);
      const hIg = (w: Float64Array) => {
        let s = 0;
        for (let i = 0; i < comps.length; i++) {
          const c = comps[i]!;
          const [a0, a1] = c.cpCoeffs!;
          const tr = c.T_ref!;
          s += w[i]! * (c.H_ig_ref! + a0 * (T - tr) + 0.5 * a1 * (T * T - tr * tr));
        }
        return s;
      };
      const V_L = (eosL.Z_L * R_GAS * T) / P;
      const V_V = (eosV.Z_V * R_GAS * T) / P;
      const U_L = hIg(pt.x) + eosL.H_depL - eosL.Z_L * R_GAS * T;
      const U_V = hIg(pt.y) + eosV.H_depV - eosV.Z_V * R_GAS * T;
      const beta = pt.vaporFraction;
      return {
        pt,
        U: (1 - beta) * U_L + beta * U_V,
        V: (1 - beta) * V_L + beta * V_V,
      };
    };

    // Case 1: Two-phase mixture at T = 320 K, P = 900 kPa
    const T_tp = 320;
    const P_tp = 9e5;
    const refTp = computeUVAtTP(T_tp, P_tp);
    assert.equal(refTp.pt.phase, "two-phase");

    const uvTp = solveUVFlash(comps, z, refTp.U, refTp.V, { model: "PR" });
    assert.equal(uvTp.converged, true);
    assert.equal(uvTp.phase, "two-phase");
    assert.ok(Math.abs(uvTp.T - T_tp) < 0.05, `Expected T ~ ${T_tp}, got ${uvTp.T}`);
    assert.ok(Math.abs(uvTp.P - P_tp) / P_tp < 1e-3, `Expected P ~ ${P_tp}, got ${uvTp.P}`);
    assert.ok(
      Math.abs(uvTp.vaporFraction - refTp.pt.vaporFraction) < 1e-3,
      `Expected beta ~ ${refTp.pt.vaporFraction}, got ${uvTp.vaporFraction}`,
    );
    assert.ok(Math.abs(uvTp.U - refTp.U) < 5.0);
    assert.ok(Math.abs(uvTp.V - refTp.V) / refTp.V < 1e-5);

    // Case 2: Superheated vapor at T = 420 K, P = 200 kPa
    const T_vap = 420;
    const P_vap = 2e5;
    const refVap = computeUVAtTP(T_vap, P_vap);
    assert.equal(refVap.pt.phase, "vapor");
    const uvVap = solveUVFlash(comps, z, refVap.U, refVap.V, { model: "PR" });
    assert.equal(uvVap.converged, true);
    assert.equal(uvVap.phase, "vapor");
    assert.ok(Math.abs(uvVap.T - T_vap) < 0.05);
    assert.ok(Math.abs(uvVap.P - P_vap) / P_vap < 1e-3);

    // Case 3: Subcooled liquid at T = 260 K, P = 2.5 MPa
    const T_liq = 260;
    const P_liq = 2.5e6;
    const refLiq = computeUVAtTP(T_liq, P_liq);
    assert.equal(refLiq.pt.phase, "liquid");
    const uvLiq = solveUVFlash(comps, z, refLiq.U, refLiq.V, {
      model: "PR",
      TInitial: 270,
      PInitial: 2e6,
    });
    assert.equal(uvLiq.converged, true);
    assert.equal(uvLiq.phase, "liquid");
    assert.ok(Math.abs(uvLiq.T - T_liq) < 0.05);
    assert.ok(Math.abs(uvLiq.P - P_liq) / P_liq < 2e-3);
  });

  it("validates WGSL compute shaders and executes batched SSA and VP-PK kernels deterministically", async () => {
    // Structural WGSL assertions
    for (const wgsl of [BIOCHEM_BATCHED_SSA_WGSL, BIOCHEM_BATCHED_VP_PK_WGSL]) {
      assert.ok(wgsl.includes("@compute"));
      assert.ok(wgsl.includes("@workgroup_size"));
      assert.ok(wgsl.includes("@group(0) @binding(0)"));
      assert.ok(wgsl.includes("fn main("));
    }
    assert.ok(BIOCHEM_BATCHED_SSA_WGSL.includes("747796405u"));
    assert.ok(BIOCHEM_BATCHED_SSA_WGSL.includes("2891336453u"));
    assert.ok(BIOCHEM_BATCHED_VP_PK_WGSL.includes("pk_rhs"));

    // 1. Batched SSA: birth-death process 0 -> A (k1 = 10.0), A -> 0 (k2 = 0.2), steady-state mean = 50
    const ssaParams = {
      nTrajectories: 128,
      initialCounts: [50],
      rates: [10.0, 0.2],
      stoichiometry: [[1], [-1]],
      reactantIndices: [-1, 0],
      nSteps: 400,
      dt: 0.05,
      seed: 1337,
    } as const;

    const ssaRun1 = await runBatchedBioChemCompute("ssa", ssaParams);
    const ssaRun2 = await runBatchedBioChemCompute("ssa", ssaParams);
    assert.equal(ssaRun1.kind, "ssa");
    assert.equal(ssaRun1.shader, "BIOCHEM_BATCHED_SSA_WGSL");
    assert.equal(ssaRun1.finalCounts.length, 128);
    assert.deepEqual(ssaRun1.finalCounts, ssaRun2.finalCounts);
    for (let i = 0; i < ssaRun1.finalCounts.length; i++) {
      assert.ok(ssaRun1.finalCounts[i]! >= 0);
    }
    assert.ok(
      Math.abs(ssaRun1.meanCounts[0]! - 50) < 5,
      `Expected birth-death steady-state mean ~ 50, got ${ssaRun1.meanCounts[0]}`,
    );

    // 2. Batched Virtual-Patient 2-compartment PK/PD ensemble
    const patients = [
      { ka: 1.2, ke: 0.25, k12: 0.4, k21: 0.2, vc: 12, dose: 200, emax: 100, ec50: 4.0 },
      { ka: 0.8, ke: 0.15, k12: 0.3, k21: 0.15, vc: 10, dose: 400, emax: 100, ec50: 4.0 },
      { ka: 1.5, ke: 0.35, k12: 0.5, k21: 0.25, vc: 15, dose: 100, emax: 100, ec50: 4.0 },
    ];
    const pkRun1 = await runBatchedBioChemCompute("vp_pk", {
      patients,
      nSteps: 200,
      dt: 0.05,
      isOral: true,
    });
    const pkRun2 = await runBatchedBioChemCompute("vp_pk", {
      patients,
      nSteps: 200,
      dt: 0.05,
      isOral: true,
    });

    assert.equal(pkRun1.kind, "vp_pk");
    assert.equal(pkRun1.shader, "BIOCHEM_BATCHED_VP_PK_WGSL");
    assert.deepEqual(pkRun1.cCentral, pkRun2.cCentral);
    assert.deepEqual(pkRun1.auc, pkRun2.auc);

    // At t = 10 h, oral depot aGut(10) = dose * exp(-ka * 10)
    const expectedGut0 = 200 * Math.exp(-1.2 * 10);
    assert.ok(
      Math.abs(pkRun1.aGut[0]! - expectedGut0) < 1e-3,
      `Expected aGut ~ ${expectedGut0}, got ${pkRun1.aGut[0]}`,
    );
    assert.ok(pkRun1.cMax[1]! > pkRun1.cMax[2]!, "Higher dose / lower ke patient must have larger Cmax");
    assert.ok(pkRun1.auc[1]! > pkRun1.auc[0]! && pkRun1.auc[0]! > pkRun1.auc[2]!);
    assert.ok(pkRun1.pdEffect[1]! > 0 && pkRun1.pdEffect[1]! < 100);
  });

  it("exports biochem_thermo AssemblyScript kernels and matches TS PR/RR solvers in simulate.wasm", () => {
    const asIndexSrc = fs.readFileSync(path.join(simulateRoot, "assembly", "index.ts"), "utf8");
    const asBioChemSrc = fs.readFileSync(path.join(simulateRoot, "assembly", "biochem_thermo.ts"), "utf8");
    assert.ok(asIndexSrc.includes("./biochem_thermo"));
    assert.ok(asBioChemSrc.includes("export function solveCubicEosRootWasm"));
    assert.ok(asBioChemSrc.includes("export function solveRachfordRiceWasm"));
    assert.ok(asBioChemSrc.includes("export function prCompressibilityFactorWasm"));

    const wasmPathCandidates = [
      path.resolve(simulateRoot, "../dsl/dist/modelscript-core.wasm"),
      path.join(simulateRoot, "dist", "wasm", "simulate.wasm"),
      path.join(simulateRoot, "build", "simulate.wasm"),
    ];
    const wasmPath = wasmPathCandidates.find((p) => fs.existsSync(p));
    assert.ok(wasmPath, `Expected compiled simulate.wasm at one of: ${wasmPathCandidates.join(", ")}`);
    const mod = new WebAssembly.Module(fs.readFileSync(wasmPath));
    const inst = new WebAssembly.Instance(mod, {
      env: {
        abort: () => {
          throw new Error("[simulate.wasm] AssemblyScript abort");
        },
      },
      parser: { logInt: () => {} },
      engine: { debugLog: () => {} },
      host: { runHostQuery: () => 0 },
    });
    const wasm = inst.exports as unknown as BioChemThermoWasmExports;
    assert.equal(typeof wasm.solveCubicEosRootWasm, "function");
    assert.equal(typeof wasm.solveRachfordRiceWasm, "function");
    assert.equal(typeof wasm.prCompressibilityFactorWasm, "function");

    // 1. Compare PR cubic root & compressibility factor against TS solveCubicEos("PR", ...)
    const comps = [
      { Tc: 190.564, Pc: 4.599e6, omega: 0.0115 },
      { Tc: 425.12, Pc: 3.796e6, omega: 0.2 },
    ];
    const comp = [0.35, 0.65];
    const kij = [
      [0, 0.02],
      [0.02, 0],
    ];
    const T = 310;
    const P = 3.5e6;
    const tsPr = solveCubicEos("PR", comps, comp, T, P, kij);

    const c2 = -(1 - tsPr.B);
    const c1 = tsPr.A - 3 * tsPr.B * tsPr.B - 2 * tsPr.B;
    const c0 = -(tsPr.A * tsPr.B - tsPr.B * tsPr.B - tsPr.B * tsPr.B * tsPr.B);
    const wasmZL = wasm.solveCubicEosRootWasm(c2, c1, c0, tsPr.B, 0);
    const wasmZV = wasm.solveCubicEosRootWasm(c2, c1, c0, tsPr.B, 1);
    assert.ok(Math.abs(wasmZL - tsPr.Z_L) < 1e-12);
    assert.ok(Math.abs(wasmZV - tsPr.Z_V) < 1e-12);

    // Full mixture PR compressibility call in WASM linear memory
    const xPtr = wasm.alloc(16);
    const tcPtr = wasm.alloc(16);
    const pcPtr = wasm.alloc(16);
    const wPtr = wasm.alloc(16);
    const kijPtr = wasm.alloc(32);
    try {
      const f64 = new Float64Array(wasm.memory.buffer);
      f64.set(comp, xPtr >>> 3);
      f64.set([comps[0]!.Tc, comps[1]!.Tc], tcPtr >>> 3);
      f64.set([comps[0]!.Pc, comps[1]!.Pc], pcPtr >>> 3);
      f64.set([comps[0]!.omega, comps[1]!.omega], wPtr >>> 3);
      f64.set([0, 0.02, 0.02, 0], kijPtr >>> 3);

      const fullZL = wasm.prCompressibilityFactorWasm(2, xPtr, tcPtr, pcPtr, wPtr, kijPtr, T, P, 0);
      const fullZV = wasm.prCompressibilityFactorWasm(2, xPtr, tcPtr, pcPtr, wPtr, kijPtr, T, P, 1);
      assert.ok(Math.abs(fullZL - tsPr.Z_L) < 1e-12);
      assert.ok(Math.abs(fullZV - tsPr.Z_V) < 1e-12);

      // 2. Rachford-Rice WASM solver check
      const zPtr = wasm.alloc(24);
      const kPtr = wasm.alloc(24);
      try {
        const mem = new Float64Array(wasm.memory.buffer);
        const zVec = [0.3, 0.4, 0.3];
        const kVec = [2.8, 0.9, 0.35];
        mem.set(zVec, zPtr >>> 3);
        mem.set(kVec, kPtr >>> 3);
        const beta = wasm.solveRachfordRiceWasm(3, zPtr, kPtr);
        assert.ok(beta > 0 && beta < 1);
        let rrSum = 0;
        for (let i = 0; i < 3; i++) {
          rrSum += (zVec[i]! * (kVec[i]! - 1)) / (1 + beta * (kVec[i]! - 1));
        }
        assert.ok(Math.abs(rrSum) < 1e-12, `Expected RR residual ~ 0, got ${rrSum}`);

        // Subcooled & superheated limits
        mem.set([0.2, 0.5, 0.3], kPtr >>> 3);
        assert.equal(wasm.solveRachfordRiceWasm(3, zPtr, kPtr), 0.0);
        mem.set([1.5, 2.0, 3.0], kPtr >>> 3);
        assert.equal(wasm.solveRachfordRiceWasm(3, zPtr, kPtr), 1.0);
      } finally {
        wasm.free(zPtr);
        wasm.free(kPtr);
      }
    } finally {
      wasm.free(xPtr);
      wasm.free(tcPtr);
      wasm.free(pcPtr);
      wasm.free(wPtr);
      wasm.free(kijPtr);
    }
  });
});
