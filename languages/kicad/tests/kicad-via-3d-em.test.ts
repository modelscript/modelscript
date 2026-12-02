// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import { describe, it } from "node:test";
import { analyzeBoardHighSpeedVias, exportViaTouchstoneS2p, solveVia3dDiscontinuity } from "../src/em/via-3d-em.js";
import { parseKiCadBoard } from "../src/parser/kicad-parser.js";

describe("3D Full-Wave Via / Coaxial Discontinuity & Stub Resonance EM Solver", () => {
  it("enforces strict passivity and reciprocity across 0.1–40 GHz", () => {
    const res = solveVia3dDiscontinuity(
      {
        drillDiameterMm: 0.25,
        padDiameterMm: 0.5,
        antipadDiameterMm: 1.0,
        boardThicknessMm: 1.6,
        startLayerDepthMm: 0,
        endLayerDepthMm: 0.6,
        returnViaDistanceMm: 1.2,
        er: 4.2,
        lossTangent: 0.02,
      },
      { fStartGHz: 0.1, fStopGHz: 40, numPoints: 201 },
    );

    assert.strictEqual(res.sweep.length, 201);
    assert.ok(
      res.maxPassivityViolation <= 1e-9,
      `Expected maxPassivityViolation <= 1e-9, got ${res.maxPassivityViolation}`,
    );

    for (const pt of res.sweep) {
      assert.ok(pt.passivitySum <= 1 + 1e-9, `Passivity violated at ${pt.freqGHz} GHz: sum=${pt.passivitySum}`);
      assert.ok(
        Math.abs(pt.s21Db - pt.s12Db) < 1e-12,
        `Reciprocity violated at ${pt.freqGHz} GHz: |S21-S12|=${Math.abs(pt.s21Db - pt.s12Db)}`,
      );
      assert.ok(
        Math.abs(pt.s11Db - pt.s22Db) < 1e-12,
        `Symmetry violated at ${pt.freqGHz} GHz: |S11-S22|=${Math.abs(pt.s11Db - pt.s22Db)}`,
      );
    }

    assert.ok(res.tdrProfileOhm.length >= 200);
    assert.strictEqual(res.tdrProfileOhm[0]?.timePs, 0);
    assert.strictEqual(res.tdrProfileOhm[res.tdrProfileOhm.length - 1]?.timePs, 250);
  });

  it("matches analytical quarter-wave stub resonance for 1.0 mm (~36.6 GHz) and 1.4 mm (~26.1 GHz) stubs in FR4", () => {
    const stub10 = solveVia3dDiscontinuity(
      {
        drillDiameterMm: 0.25,
        padDiameterMm: 0.5,
        antipadDiameterMm: 1.0,
        boardThicknessMm: 1.6,
        startLayerDepthMm: 0,
        endLayerDepthMm: 0.6, // 1.0 mm stub
        er: 4.2,
        lossTangent: 0.02,
      },
      { fStartGHz: 0.1, fStopGHz: 40, numPoints: 401 },
    );

    assert.ok(Math.abs(stub10.stubLengthMm - 1.0) < 1e-9);
    assert.ok(stub10.stubResonanceGHz !== null);
    const relErr10 = Math.abs(stub10.stubResonanceGHz - 36.57) / 36.57;
    assert.ok(
      relErr10 < 0.05,
      `Expected ~36.6 GHz resonance for 1.0 mm stub, got ${stub10.stubResonanceGHz.toFixed(2)} GHz`,
    );
    assert.ok(
      stub10.minS21Db < -10,
      `Expected deep S21 notch (< -10 dB) for 1.0 mm stub, got ${stub10.minS21Db.toFixed(2)} dB`,
    );

    // Confirm notch occurs near the analytical resonance frequency
    const notchPoint10 = stub10.sweep.reduce((best, p) => (p.s21Db < best.s21Db ? p : best), stub10.sweep[0]!);
    assert.ok(
      Math.abs(notchPoint10.freqGHz - stub10.stubResonanceGHz) < 1.0,
      `Expected notch at ${notchPoint10.freqGHz.toFixed(2)} GHz near ${stub10.stubResonanceGHz.toFixed(2)} GHz`,
    );

    const stub14 = solveVia3dDiscontinuity(
      {
        drillDiameterMm: 0.25,
        padDiameterMm: 0.5,
        antipadDiameterMm: 1.0,
        boardThicknessMm: 1.6,
        startLayerDepthMm: 0,
        endLayerDepthMm: 0.2, // 1.4 mm stub
        er: 4.2,
        lossTangent: 0.02,
      },
      { fStartGHz: 0.1, fStopGHz: 40, numPoints: 401 },
    );

    assert.ok(Math.abs(stub14.stubLengthMm - 1.4) < 1e-9);
    assert.ok(stub14.stubResonanceGHz !== null);
    const relErr14 = Math.abs(stub14.stubResonanceGHz - 26.12) / 26.12;
    assert.ok(
      relErr14 < 0.05,
      `Expected ~26.1 GHz resonance for 1.4 mm stub, got ${stub14.stubResonanceGHz.toFixed(2)} GHz`,
    );
    assert.ok(
      stub14.minS21Db < -10,
      `Expected deep S21 notch (< -10 dB) for 1.4 mm stub, got ${stub14.minS21Db.toFixed(2)} dB`,
    );
    const notchPoint14 = stub14.sweep.reduce((best, p) => (p.s21Db < best.s21Db ? p : best), stub14.sweep[0]!);
    assert.ok(
      Math.abs(notchPoint14.freqGHz - stub14.stubResonanceGHz) < 1.0,
      `Expected notch at ${notchPoint14.freqGHz.toFixed(2)} GHz near ${stub14.stubResonanceGHz.toFixed(2)} GHz`,
    );
  });

  it("removes stub resonance notch when backdrilled to 0.15 mm remaining stub", () => {
    const unbackdrilled = solveVia3dDiscontinuity(
      {
        drillDiameterMm: 0.25,
        padDiameterMm: 0.5,
        antipadDiameterMm: 1.0,
        boardThicknessMm: 1.6,
        startLayerDepthMm: 0,
        endLayerDepthMm: 0.2, // 1.4 mm stub
        er: 4.2,
      },
      { fStartGHz: 0.1, fStopGHz: 40, numPoints: 201 },
    );

    const backdrilled = solveVia3dDiscontinuity(
      {
        drillDiameterMm: 0.25,
        padDiameterMm: 0.5,
        antipadDiameterMm: 1.0,
        boardThicknessMm: 1.6,
        startLayerDepthMm: 0,
        endLayerDepthMm: 0.2,
        backdrillRemainingStubMm: 0.15,
        er: 4.2,
      },
      { fStartGHz: 0.1, fStopGHz: 40, numPoints: 201 },
    );

    assert.ok(Math.abs(backdrilled.stubLengthMm - 0.15) < 1e-9);
    assert.ok(backdrilled.stubResonanceGHz !== null && backdrilled.stubResonanceGHz > 200);
    assert.ok(
      backdrilled.minS21Db > -3,
      `Expected backdrilled S21 > -3 dB across 0.1-40 GHz, got ${backdrilled.minS21Db.toFixed(2)} dB`,
    );

    // Compare S21 right at the original ~26.1 GHz resonance
    const fRes = unbackdrilled.stubResonanceGHz!;
    const origAtFRes = unbackdrilled.sweep.reduce((best, p) =>
      Math.abs(p.freqGHz - fRes) < Math.abs(best.freqGHz - fRes) ? p : best,
    );
    const bdAtFRes = backdrilled.sweep.reduce((best, p) =>
      Math.abs(p.freqGHz - fRes) < Math.abs(best.freqGHz - fRes) ? p : best,
    );
    assert.ok(
      bdAtFRes.s21Db - origAtFRes.s21Db > 10,
      `Expected > 10 dB S21 improvement at ${fRes.toFixed(1)} GHz: before=${origAtFRes.s21Db.toFixed(2)}, after=${bdAtFRes.s21Db.toFixed(2)}`,
    );
  });

  it("reduces loop inductance and improves high-frequency S11 with closer return GND via", () => {
    const closeReturn = solveVia3dDiscontinuity({
      drillDiameterMm: 0.25,
      padDiameterMm: 0.45,
      antipadDiameterMm: 1.1,
      boardThicknessMm: 1.6,
      startLayerDepthMm: 0,
      endLayerDepthMm: 1.6, // full through-via, no stub
      returnViaDistanceMm: 0.6,
    });

    const farReturn = solveVia3dDiscontinuity({
      drillDiameterMm: 0.25,
      padDiameterMm: 0.45,
      antipadDiameterMm: 1.1,
      boardThicknessMm: 1.6,
      startLayerDepthMm: 0,
      endLayerDepthMm: 1.6,
      returnViaDistanceMm: 2.5,
    });

    assert.ok(
      closeReturn.inductanceNh < farReturn.inductanceNh,
      `Expected closeReturn L (${closeReturn.inductanceNh.toFixed(3)} nH) < farReturn L (${farReturn.inductanceNh.toFixed(3)} nH)`,
    );
    assert.ok(
      closeReturn.s11At10GHzDb < farReturn.s11At10GHzDb,
      `Expected closeReturn S11@10GHz (${closeReturn.s11At10GHzDb.toFixed(2)} dB) < farReturn (${farReturn.s11At10GHzDb.toFixed(2)} dB)`,
    );
    assert.ok(
      farReturn.tdrPeakImpedanceOhm > 52,
      `Expected inductive TDR peak > 52 Ohm, got ${farReturn.tdrPeakImpedanceOhm.toFixed(2)}`,
    );
  });

  it("shows capacitive TDR dip below 50 Ohm for large-pad / tight-antipad via", () => {
    const capVia = solveVia3dDiscontinuity({
      drillDiameterMm: 0.3,
      padDiameterMm: 0.85,
      antipadDiameterMm: 0.95,
      boardThicknessMm: 1.2,
      startLayerDepthMm: 0,
      endLayerDepthMm: 0.3,
      backdrillRemainingStubMm: 0,
      returnViaDistanceMm: 0.5,
      er: 4.5,
    });

    assert.ok(
      capVia.tdrMinImpedanceOhm < 49,
      `Expected capacitive TDR dip < 49 Ohm, got ${capVia.tdrMinImpedanceOhm.toFixed(2)} Ohm`,
    );
  });

  it("exports valid Touchstone v1 .s2p format", () => {
    const res = solveVia3dDiscontinuity(
      {
        drillDiameterMm: 0.25,
        padDiameterMm: 0.5,
        antipadDiameterMm: 1.0,
        boardThicknessMm: 1.6,
      },
      { fStartGHz: 1, fStopGHz: 20, numPoints: 20 },
    );

    const s2p = exportViaTouchstoneS2p(res);
    const lines = s2p
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);

    const optionLine = lines.find((l) => l.startsWith("#"));
    assert.strictEqual(optionLine, "# GHZ S DB R 50");

    const dataLines = lines.filter((l) => !l.startsWith("!") && !l.startsWith("#"));
    assert.strictEqual(dataLines.length, 20);
    for (const row of dataLines) {
      const cols = row.split(/\s+/).map(Number);
      assert.strictEqual(cols.length, 9);
      assert.ok(cols.every((v) => Number.isFinite(v)));
    }
  });

  it("flags un-backdrilled high-speed via on a 4-layer KiCadBoard in analyzeBoardHighSpeedVias", () => {
    const pcbText = `(kicad_pcb
      (version 20240108)
      (generator "pcbnew")
      (layers
        (0 "F.Cu" signal)
        (1 "In1.Cu" signal)
        (2 "In2.Cu" power)
        (31 "B.Cu" signal)
        (44 "Edge.Cuts" user)
      )
      (setup
        (stackup
          (layer "F.Cu" (type "copper") (thickness 0.035))
          (layer "dielectric 1" (type "prepreg") (thickness 0.165) (material "FR4") (epsilon_r 4.2) (loss_tangent 0.02))
          (layer "In1.Cu" (type "copper") (thickness 0.035))
          (layer "dielectric 2" (type "core") (thickness 1.13) (material "FR4") (epsilon_r 4.2) (loss_tangent 0.02))
          (layer "In2.Cu" (type "copper") (thickness 0.035))
          (layer "dielectric 3" (type "prepreg") (thickness 0.165) (material "FR4") (epsilon_r 4.2) (loss_tangent 0.02))
          (layer "B.Cu" (type "copper") (thickness 0.035))
        )
      )
      (net 0 "")
      (net 1 "GND")
      (net 2 "PCIE_TX_P")
      (net 3 "GPIO_SLOW")
      (segment (start 10 20) (end 20 20) (width 0.15) (layer "F.Cu") (net 2))
      (segment (start 20 20) (end 40 20) (width 0.15) (layer "In1.Cu") (net 2))
      (via (at 20 20) (size 0.5) (drill 0.25) (layers "F.Cu" "B.Cu") (net 2))
      (via (at 20.8 20) (size 0.5) (drill 0.25) (layers "F.Cu" "B.Cu") (net 1))
      (segment (start 10 35) (end 30 35) (width 0.2) (layer "F.Cu") (net 3))
      (segment (start 30 35) (end 45 35) (width 0.2) (layer "B.Cu") (net 3))
      (via (at 30 35) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 3))
      (via (at 30.8 35) (size 0.5) (drill 0.25) (layers "F.Cu" "B.Cu") (net 1))
    )`;

    const board = parseKiCadBoard(pcbText);
    const report = analyzeBoardHighSpeedVias(board, { nyquistGHz: 20 });

    assert.strictEqual(report.totalViasAnalyzed, 2);
    assert.strictEqual(report.warnings.length, 0);
    assert.strictEqual(report.criticalVias.length, 1);

    const pcieVia = report.vias.find((v) => v.netName === "PCIE_TX_P");
    assert.ok(pcieVia !== undefined);
    assert.strictEqual(pcieVia.startLayer, "F.Cu");
    assert.strictEqual(pcieVia.endLayer, "In1.Cu");
    assert.ok(Math.abs(pcieVia.returnViaDistanceMm - 0.8) < 1e-6);
    assert.ok(pcieVia.stubLengthMm > 1.2 && pcieVia.stubLengthMm < 1.5);
    assert.ok(pcieVia.stubResonanceGHz !== null && pcieVia.stubResonanceGHz < 30);
    assert.strictEqual(pcieVia.backdrillRecommended, true);
    assert.ok(pcieVia.riskReason !== undefined && pcieVia.riskReason.length > 0);

    const gpioVia = report.vias.find((v) => v.netName === "GPIO_SLOW");
    assert.ok(gpioVia !== undefined);
    assert.strictEqual(gpioVia.startLayer, "F.Cu");
    assert.strictEqual(gpioVia.endLayer, "B.Cu");
    assert.ok(gpioVia.stubLengthMm < 1e-6);
    assert.strictEqual(gpioVia.backdrillRecommended, false);

    // Also verify targetSignalNets filtering
    const filteredReport = analyzeBoardHighSpeedVias(board, {
      nyquistGHz: 20,
      targetSignalNets: ["PCIE_TX_P"],
    });
    assert.strictEqual(filteredReport.totalViasAnalyzed, 1);
    assert.strictEqual(filteredReport.vias[0]?.netName, "PCIE_TX_P");
  });
});
