// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computeRichardsonGci,
  runCaeFormalVvSuite,
  type CaeFormalVvSuiteReport,
} from "../src/verification/cae-vv-suite.js";

describe("Track E: Formal CAE Verification & Validation (ASME V&V 10 & 20)", () => {
  let suiteReport: CaeFormalVvSuiteReport | undefined;
  const getReport = (): CaeFormalVvSuiteReport => {
    if (!suiteReport) {
      suiteReport = runCaeFormalVvSuite();
    }
    return suiteReport;
  };

  it("computeRichardsonGci recovers analytical order p, extrapolated value, and GCI for uniform and non-uniform ratios", () => {
    // 1. Uniform refinement ratio r21 = r32 = 2.0, exact order p = 2.0
    const fExact = 12.5;
    const c = 0.8;
    const h1 = 0.05;
    const f1 = fExact + c * Math.pow(h1, 2.0);
    const f2 = fExact + c * Math.pow(2.0 * h1, 2.0);
    const f3 = fExact + c * Math.pow(4.0 * h1, 2.0);

    const gciUniform = computeRichardsonGci(f1, f2, f3, 2.0, 2.0, 1.25);
    assert.equal(gciUniform.convergedMonotonically, true);
    assert.ok(Math.abs(gciUniform.observedOrder - 2.0) < 1e-12, `Expected p=2.0, got ${gciUniform.observedOrder}`);
    assert.ok(
      Math.abs(gciUniform.extrapolatedValue - fExact) < 1e-12,
      `Expected f_ext=${fExact}, got ${gciUniform.extrapolatedValue}`,
    );
    assert.ok(gciUniform.gciFine > 0 && gciUniform.gciFine < 1e-3);
    assert.ok(
      Math.abs(gciUniform.asymptoticRatio - 1.0) < 1e-2,
      `Expected asymptoticRatio ~ 1.0, got ${gciUniform.asymptoticRatio}`,
    );

    // 2. Non-uniform refinement ratios r21 = 1.5, r32 = 1.8, exact order p = 1.75
    const pTrue = 1.75;
    const r21 = 1.5;
    const r32 = 1.8;
    const g1 = fExact + c * Math.pow(h1, pTrue);
    const g2 = fExact + c * Math.pow(r21 * h1, pTrue);
    const g3 = fExact + c * Math.pow(r21 * r32 * h1, pTrue);

    const gciNonUniform = computeRichardsonGci(g1, g2, g3, r21, r32, 1.25);
    assert.equal(gciNonUniform.convergedMonotonically, true);
    assert.ok(
      Math.abs(gciNonUniform.observedOrder - pTrue) < 1e-10,
      `Expected non-uniform p=${pTrue}, got ${gciNonUniform.observedOrder}`,
    );
    assert.ok(
      Math.abs(gciNonUniform.extrapolatedValue - fExact) < 1e-10,
      `Expected non-uniform f_ext=${fExact}, got ${gciNonUniform.extrapolatedValue}`,
    );
    assert.ok(
      Math.abs(gciNonUniform.asymptoticRatio - 1.0) < 1e-2,
      `Expected asymptoticRatio ~ 1.0, got ${gciNonUniform.asymptoticRatio}`,
    );

    // 3. Oscillatory convergence detection (eps32 * eps21 < 0)
    const gciOsc = computeRichardsonGci(1.01, 0.96, 1.16, 2.0, 2.0, 1.25);
    assert.equal(gciOsc.convergedMonotonically, false);
    assert.ok(Math.abs(gciOsc.observedOrder - 2.0) < 1e-12);
  });

  it("ASME V&V 10 FEA: 3D constant-strain patch test (Tet4/Tet10) and uniaxial stress parity", () => {
    const patch = getReport().cases.find((c) => c.id === "VV10-FEA-01-PatchAndUniaxial");
    assert.ok(patch, "Missing VV10-FEA-01-PatchAndUniaxial diagnostic");
    assert.equal(patch.passed, true, `Patch & uniaxial failed: ${patch.summary} (${JSON.stringify(patch.metrics)})`);
    assert.ok(Number(patch.metrics.tet4PatchDispRelErr) < 1e-7);
    assert.ok(Number(patch.metrics.tet10PatchDispRelErr) < 1e-7);
    assert.ok(Number(patch.metrics.uniaxialStressRelErr) < 1e-6);
  });

  it("ASME V&V 10 FEA: 3-grid Tet10 cantilever bending refinement (4x1x1, 8x2x2, 16x4x4) GCI", () => {
    const cantilever = getReport().cases.find((c) => c.id === "VV10-FEA-02-CantileverTet10Gci");
    assert.ok(cantilever && cantilever.gci, "Missing VV10-FEA-02-CantileverTet10Gci GCI diagnostic");
    assert.equal(
      cantilever.passed,
      true,
      `Tet10 cantilever GCI failed: ${cantilever.summary} (${JSON.stringify(cantilever.metrics)})`,
    );
    assert.ok(
      cantilever.gci.observedOrder >= 1.5,
      `Expected Tet10 observedOrder >= 1.5, got ${cantilever.gci.observedOrder}`,
    );
    assert.ok(cantilever.gci.gciFine < 0.02, `Expected Tet10 gciFine < 0.02, got ${cantilever.gci.gciFine}`);
  });

  it("ASME V&V 10 FEA: Undamped Newmark-beta cantilever free-vibration f1 matches Euler-Bernoulli within < 5%", () => {
    const modal = getReport().cases.find((c) => c.id === "VV10-FEA-03-CantileverModalF1");
    assert.ok(modal, "Missing VV10-FEA-03-CantileverModalF1 diagnostic");
    assert.equal(modal.passed, true, `Modal frequency V&V failed: ${modal.summary} (${JSON.stringify(modal.metrics)})`);
    assert.ok(
      Number(modal.metrics.relativeError) < 0.05,
      `Expected modal relativeError < 0.05, got ${modal.metrics.relativeError}`,
    );
  });

  it("ASME V&V 20 CFD: 3D Compressible Navier-Stokes + Spalart-Allmaras MMS converges at ~2nd order (p >= 1.7)", () => {
    const mms = getReport().cases.find((c) => c.id === "VV20-CFD-01-NsSa3DMms");
    assert.ok(mms, "Missing VV20-CFD-01-NsSa3DMms diagnostic");
    assert.equal(mms.passed, true, `NS+SA MMS failed: ${mms.summary} (${JSON.stringify(mms.metrics)})`);
    assert.ok(
      Number(mms.metrics.order16To32) >= 1.7,
      `Expected NS+SA MMS order >= 1.7, got ${mms.metrics.order16To32}`,
    );
    assert.ok(
      Number(mms.metrics.minEquationOrder16To32) >= 1.7,
      `Expected min per-equation MMS order >= 1.7, got ${mms.metrics.minEquationOrder16To32}`,
    );
  });

  it("ASME V&V 20 CFD: 3-grid 2D isentropic vortex advection achieves 2nd-order convergence and bounded GCI", () => {
    const vortex = getReport().cases.find((c) => c.id === "VV20-CFD-02-IsentropicVortexGci");
    assert.ok(vortex && vortex.gci, "Missing VV20-CFD-02-IsentropicVortexGci GCI diagnostic");
    assert.equal(
      vortex.passed,
      true,
      `Isentropic vortex failed: ${vortex.summary} (${JSON.stringify(vortex.metrics)})`,
    );
    assert.ok(
      Number(vortex.metrics.solutionOrder32To64) >= 1.7,
      `Expected vortex L2 order >= 1.7, got ${vortex.metrics.solutionOrder32To64}`,
    );
    assert.ok(vortex.gci.gciFine < 0.02, `Expected vortex gciFine < 0.02, got ${vortex.gci.gciFine}`);
  });

  it("runCaeFormalVvSuite aggregates all ASME V&V 10 & 20 diagnostics cleanly", () => {
    const report = getReport();
    assert.equal(report.totalCount, 5);
    assert.equal(report.passedCount, 5);
    assert.equal(report.allPassed, true);
  });
});
