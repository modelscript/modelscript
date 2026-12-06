// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildWorkpieceGdtOverlay, type WorkpieceFeatureOverlayInput } from "../src/gdt-overlay.js";

describe("Workpiece Quality -> 3D GD&T Overlay", () => {
  it("classifies PASS (<=75%), MARGINAL (75%-100%), and FAIL (>100%) deviations accurately", () => {
    const features: WorkpieceFeatureOverlayInput[] = [
      {
        featureId: "bore_pass_boundary",
        qifCharacteristicId: "QIF-CHAR-1",
        nominalMm: 20.0,
        tolerancePlusMm: 0.1,
        toleranceMinusMm: 0.1,
        measuredValueMm: 20.075, // exactly 75% of 0.1 -> PASS
        anchor: [10, 20, 30],
      },
      {
        featureId: "bore_marginal_predicted",
        qifCharacteristicId: "QIF-CHAR-2",
        nominalMm: 50.0,
        tolerancePlusMm: 0.1,
        toleranceMinusMm: 0.05,
        predictedValueMm: 49.955, // -0.045 vs minus tol 0.05 = 90% -> MARGINAL
      },
      {
        featureId: "face_fail_over_tol",
        nominalMm: 10.0,
        tolerancePlusMm: 0.04,
        toleranceMinusMm: 0.04,
        predictedValueMm: 10.02,
        measuredValueMm: 10.06, // measured overrides predicted: +0.06 > 0.04 -> FAIL
      },
    ];

    const overlay = buildWorkpieceGdtOverlay(features, {
      partName: "TurbineDisk",
      residualStressMpa: 245,
    });

    assert.strictEqual(overlay.datums.length, 0);
    assert.strictEqual(overlay.callouts.length, 3);

    const [cPass, cMarginal, cFail] = overlay.callouts;
    assert.ok(cPass && cMarginal && cFail);

    assert.strictEqual(cPass.id, "QIF-CHAR-1");
    assert.strictEqual(cPass.label, "bore_pass_boundary");
    assert.strictEqual(cPass.status, "PASS");
    assert.ok(Math.abs((cPass.measured ?? 0) - 0.075) < 1e-9);
    assert.deepStrictEqual(cPass.anchor, [10, 20, 30]);
    assert.ok(cPass.note?.includes("245 MPa"));
    assert.ok(cPass.note?.includes("TurbineDisk"));

    assert.strictEqual(cMarginal.id, "QIF-CHAR-2");
    assert.strictEqual(cMarginal.tolerance, 0.05);
    assert.strictEqual(cMarginal.status, "MARGINAL");
    assert.ok(Math.abs((cMarginal.measured ?? 0) - 0.045) < 1e-9);
    assert.ok(cMarginal.note?.includes("predicted=49.955mm"));

    assert.strictEqual(cFail.id, "face_fail_over_tol");
    assert.strictEqual(cFail.status, "FAIL");
    assert.ok(Math.abs((cFail.measured ?? 0) - 0.06) < 1e-9);
    assert.ok(cFail.note?.includes("measured=10.060mm"));
  });

  it("handles features without predicted/measured values and omits residualStress when not supplied", () => {
    const overlay = buildWorkpieceGdtOverlay([
      {
        featureId: "datum_pad",
        nominalMm: 5.0,
        tolerancePlusMm: 0.02,
        toleranceMinusMm: 0.03,
      },
    ]);

    assert.strictEqual(overlay.callouts.length, 1);
    const callout = overlay.callouts[0]!;
    assert.strictEqual(callout.status, "PASS");
    assert.strictEqual(callout.measured, undefined);
    assert.strictEqual(callout.tolerance, 0.03);
    assert.ok(!callout.note?.includes("residualStress"));
  });
});
