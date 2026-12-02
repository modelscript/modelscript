// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import { describe, it } from "node:test";
import { solveCrossSection2dEm } from "../src/em/cross-section-2d.js";
import { solveBoardPlaneImpedance25d } from "../src/em/planar-pdn-25d.js";
import { computeTraceImpedance } from "../src/parasitics.js";
import { parseKiCadBoard } from "../src/parser/kicad-parser.js";

describe("2D Cross-Section BEM/MoM EM Solver", () => {
  it("matches Hammerstad analytical Z0 within 15% for canonical 50 Ohm microstrip", () => {
    const h = 0.2;
    const w = 0.36;
    const t = 0.035;
    const er = 4.3;

    const hammerstad = computeTraceImpedance(w, h, t, er, true);
    const res = solveCrossSection2dEm({
      conductors: [
        {
          name: "SIG",
          xCenterMm: 0,
          yBottomMm: h,
          widthBottomMm: w,
          thicknessMm: t,
        },
      ],
      dielectricHeightMm: h,
      erSubstrate: er,
      panelCountPerFace: 6,
    });

    assert.deepStrictEqual(res.conductorNames, ["SIG"]);
    assert.strictEqual(res.cMatrixPFPerM.length, 1);
    assert.strictEqual(res.lMatrixNHPerM.length, 1);
    assert.strictEqual(res.z0MatrixOhm.length, 1);
    assert.strictEqual(res.zOddOhm, undefined);
    assert.strictEqual(res.zEvenOhm, undefined);
    assert.strictEqual(res.zDiffOhm, undefined);

    const z0Bem = res.z0MatrixOhm[0]![0]!;
    const relErr = Math.abs(z0Bem - hammerstad.z0Ohm) / hammerstad.z0Ohm;
    assert.ok(
      relErr < 0.15,
      `Expected BEM Z0 (${z0Bem.toFixed(2)} Ohm) within 15% of Hammerstad (${hammerstad.z0Ohm.toFixed(2)} Ohm), relErr=${(relErr * 100).toFixed(2)}%`,
    );
    assert.ok(res.effectiveEr[0]! > 1 && res.effectiveEr[0]! < er);
    assert.ok(res.cMatrixPFPerM[0]![0]! > 50 && res.cMatrixPFPerM[0]![0]! < 200);
    assert.ok(res.lMatrixNHPerM[0]![0]! > 150 && res.lMatrixNHPerM[0]![0]! < 500);
  });

  it("accounts for solder mask dielectric loading by increasing effectiveEr and lowering Z0", () => {
    const base = solveCrossSection2dEm({
      conductors: [{ name: "SIG", xCenterMm: 0, yBottomMm: 0.2, widthBottomMm: 0.36, thicknessMm: 0.035 }],
      dielectricHeightMm: 0.2,
      erSubstrate: 4.3,
    });
    const withMask = solveCrossSection2dEm({
      conductors: [{ name: "SIG", xCenterMm: 0, yBottomMm: 0.2, widthBottomMm: 0.36, thicknessMm: 0.035 }],
      dielectricHeightMm: 0.2,
      erSubstrate: 4.3,
      solderMaskThicknessMm: 0.025,
      erSolderMask: 3.5,
    });

    assert.ok(withMask.effectiveEr[0]! > base.effectiveEr[0]!);
    assert.ok(withMask.cMatrixPFPerM[0]![0]! > base.cMatrixPFPerM[0]![0]!);
    assert.ok(withMask.z0MatrixOhm[0]![0]! < base.z0MatrixOhm[0]![0]!);
  });

  it("exhibits monotonic capacitance and Z0 with trapezoidal etch widening/narrowing", () => {
    const widthsTop = [0.24, 0.36, 0.48];
    const results = widthsTop.map((widthTopMm) =>
      solveCrossSection2dEm({
        conductors: [
          {
            name: "ETCH",
            xCenterMm: 0,
            yBottomMm: 0.2,
            widthBottomMm: 0.36,
            widthTopMm,
            thicknessMm: 0.035,
          },
        ],
        dielectricHeightMm: 0.2,
        erSubstrate: 4.3,
        panelCountPerFace: 5,
      }),
    );

    const cVals = results.map((r) => r.cMatrixPFPerM[0]![0]!);
    const zVals = results.map((r) => r.z0MatrixOhm[0]![0]!);

    assert.ok(cVals[0]! < cVals[1]! && cVals[1]! < cVals[2]!, `Expected C to increase monotonically: ${cVals}`);
    assert.ok(zVals[0]! > zVals[1]! && zVals[1]! > zVals[2]!, `Expected Z0 to decrease monotonically: ${zVals}`);
  });

  it("enforces stripline multi-image symmetry and analytical permittivity", () => {
    const h = 0.2;
    const t = 0.035;
    const upperH = 2 * h + t; // symmetric stripline: 0.2 mm below, 0.2 mm above
    const er = 4.3;

    const centered = solveCrossSection2dEm({
      conductors: [
        { name: "D_P", xCenterMm: -0.25, yBottomMm: h, widthBottomMm: 0.2, thicknessMm: t },
        { name: "D_N", xCenterMm: 0.25, yBottomMm: h, widthBottomMm: 0.2, thicknessMm: t },
      ],
      dielectricHeightMm: h,
      erSubstrate: er,
      upperGroundHeightMm: upperH,
      panelCountPerFace: 5,
    });

    assert.ok(Math.abs(centered.effectiveEr[0]! - er) < 1e-6);
    assert.ok(Math.abs(centered.effectiveEr[1]! - er) < 1e-6);

    const c00 = centered.cMatrixPFPerM[0]![0]!;
    const c11 = centered.cMatrixPFPerM[1]![1]!;
    const l00 = centered.lMatrixNHPerM[0]![0]!;
    const l11 = centered.lMatrixNHPerM[1]![1]!;
    const z00 = centered.z0MatrixOhm[0]![0]!;
    const z11 = centered.z0MatrixOhm[1]![1]!;

    assert.ok(Math.abs(c00 - c11) / c00 < 1e-6);
    assert.ok(Math.abs(l00 - l11) / l00 < 1e-6);
    assert.ok(Math.abs(z00 - z11) / z00 < 1e-6);
    assert.ok(centered.zEvenOhm! > centered.zOddOhm!);
    assert.ok(Math.abs(centered.zDiffOhm! - 2 * centered.zOddOhm!) < 1e-9);

    // Shifting single stripline trace closer to lower ground lowers Z0 relative to mid-plane
    const midSingle = solveCrossSection2dEm({
      conductors: [{ name: "S", xCenterMm: 0, yBottomMm: h, widthBottomMm: 0.2, thicknessMm: t }],
      dielectricHeightMm: h,
      erSubstrate: er,
      upperGroundHeightMm: upperH,
    });
    const shiftedSingle = solveCrossSection2dEm({
      conductors: [{ name: "S", xCenterMm: 0, yBottomMm: 0.08, widthBottomMm: 0.2, thicknessMm: t }],
      dielectricHeightMm: h,
      erSubstrate: er,
      upperGroundHeightMm: upperH,
    });
    assert.ok(shiftedSingle.z0MatrixOhm[0]![0]! < midSingle.z0MatrixOhm[0]![0]!);
  });

  it("computes coupled 2-conductor microstrip differential-pair parameters", () => {
    const res = solveCrossSection2dEm({
      conductors: [
        { name: "USB_DP", xCenterMm: -0.22, yBottomMm: 0.2, widthBottomMm: 0.24, thicknessMm: 0.035 },
        { name: "USB_DM", xCenterMm: 0.22, yBottomMm: 0.2, widthBottomMm: 0.24, thicknessMm: 0.035 },
      ],
      dielectricHeightMm: 0.2,
      erSubstrate: 4.3,
      panelCountPerFace: 5,
    });

    assert.ok(res.cMatrixPFPerM[0]![1]! < 0, "Mutual Maxwell capacitance C12 must be negative");
    assert.ok(res.lMatrixNHPerM[0]![1]! > 0, "Mutual inductance L12 must be positive");
    assert.ok(res.z0MatrixOhm[0]![1]! > 0, "Coupled impedance Z0[0][1] must be positive");
    assert.ok(res.zOddOhm !== undefined && res.zEvenOhm !== undefined && res.zDiffOhm !== undefined);
    assert.ok(res.zEvenOhm! > res.zOddOhm!, `Expected zEven (${res.zEvenOhm}) > zOdd (${res.zOddOhm})`);
    assert.ok(Math.abs(res.zDiffOhm! - 2 * res.zOddOhm!) < 1e-9);
    assert.ok(res.zDiffOhm! > 70 && res.zDiffOhm! < 130, `Reasonable diff impedance: ${res.zDiffOhm}`);
  });

  it("validates conductor and geometry inputs", () => {
    assert.throws(() =>
      solveCrossSection2dEm({
        conductors: [],
        dielectricHeightMm: 0.2,
        erSubstrate: 4.3,
      }),
    );
    assert.throws(() =>
      solveCrossSection2dEm({
        conductors: [{ name: "A", xCenterMm: 0, yBottomMm: 0.2, widthBottomMm: 0.2, thicknessMm: 0.035 }],
        dielectricHeightMm: -0.1,
        erSubstrate: 4.3,
      }),
    );
  });
});

describe("2.5D Planar PDN PEEC Solver", () => {
  const SOLID_BOARD_PCB = `(kicad_pcb
    (version 20240108)
    (generator "pcbnew")
    (layers
      (0 "F.Cu" signal)
      (1 "In1.Cu" power)
      (2 "In2.Cu" power)
      (31 "B.Cu" signal)
      (44 "Edge.Cuts" user)
    )
    (setup
      (stackup
        (layer "F.Cu" (type "copper") (thickness 0.035))
        (layer "dielectric 1" (type "prepreg") (thickness 0.15) (material "FR4") (epsilon_r 4.3) (loss_tangent 0.02))
        (layer "In1.Cu" (type "copper") (thickness 0.035))
        (layer "dielectric 2" (type "core") (thickness 0.2) (material "FR4") (epsilon_r 4.3) (loss_tangent 0.02))
        (layer "In2.Cu" (type "copper") (thickness 0.035))
        (layer "dielectric 3" (type "prepreg") (thickness 0.15) (material "FR4") (epsilon_r 4.3) (loss_tangent 0.02))
        (layer "B.Cu" (type "copper") (thickness 0.035))
      )
    )
    (net 0 "")
    (net 1 "VCC")
    (net 2 "GND")
    (net 3 "HS_CLK")
    (gr_rect (start 0 0) (end 100 80) (layer "Edge.Cuts"))
    (zone (net 2) (net_name "GND") (layer "In1.Cu")
      (polygon (pts (xy 0 0) (xy 100 0) (xy 100 80) (xy 0 80)))
      (filled_polygon (layer "In1.Cu") (pts (xy 0 0) (xy 100 0) (xy 100 80) (xy 0 80)))
    )
    (zone (net 1) (net_name "VCC") (layer "In2.Cu")
      (polygon (pts (xy 0 0) (xy 100 0) (xy 100 80) (xy 0 80)))
      (filled_polygon (layer "In2.Cu") (pts (xy 0 0) (xy 100 0) (xy 100 80) (xy 0 80)))
    )
    (segment (start 15 40) (end 85 40) (width 0.2) (layer "F.Cu") (net 3))
  )`;

  const SOLID_BOARD_WITH_DECAP_PCB = `(kicad_pcb
    (version 20240108)
    (generator "pcbnew")
    (layers
      (0 "F.Cu" signal)
      (1 "In1.Cu" power)
      (2 "In2.Cu" power)
      (31 "B.Cu" signal)
      (44 "Edge.Cuts" user)
    )
    (setup
      (stackup
        (layer "F.Cu" (type "copper") (thickness 0.035))
        (layer "dielectric 1" (type "prepreg") (thickness 0.15) (material "FR4") (epsilon_r 4.3) (loss_tangent 0.02))
        (layer "In1.Cu" (type "copper") (thickness 0.035))
        (layer "dielectric 2" (type "core") (thickness 0.2) (material "FR4") (epsilon_r 4.3) (loss_tangent 0.02))
        (layer "In2.Cu" (type "copper") (thickness 0.035))
        (layer "dielectric 3" (type "prepreg") (thickness 0.15) (material "FR4") (epsilon_r 4.3) (loss_tangent 0.02))
        (layer "B.Cu" (type "copper") (thickness 0.035))
      )
    )
    (net 0 "")
    (net 1 "VCC")
    (net 2 "GND")
    (net 3 "HS_CLK")
    (gr_rect (start 0 0) (end 100 80) (layer "Edge.Cuts"))
    (footprint "Capacitor_SMD:C_0603"
      (layer "F.Cu")
      (at 25 40)
      (property "Reference" "C1")
      (property "Value" "100nF")
      (pad "1" smd roundrect (at -0.8 0) (size 0.9 0.9) (layers "F.Cu") (net 1 "VCC"))
      (pad "2" smd roundrect (at 0.8 0) (size 0.9 0.9) (layers "F.Cu") (net 2 "GND"))
    )
    (footprint "Capacitor_SMD:C_0402"
      (layer "F.Cu")
      (at 28 40)
      (property "Reference" "C2")
      (property "Value" "10nF")
      (pad "1" smd roundrect (at -0.5 0) (size 0.6 0.6) (layers "F.Cu") (net 1 "VCC"))
      (pad "2" smd roundrect (at 0.5 0) (size 0.6 0.6) (layers "F.Cu") (net 2 "GND"))
    )
    (zone (net 2) (net_name "GND") (layer "In1.Cu")
      (polygon (pts (xy 0 0) (xy 100 0) (xy 100 80) (xy 0 80)))
      (filled_polygon (layer "In1.Cu") (pts (xy 0 0) (xy 100 0) (xy 100 80) (xy 0 80)))
    )
    (zone (net 1) (net_name "VCC") (layer "In2.Cu")
      (polygon (pts (xy 0 0) (xy 100 0) (xy 100 80) (xy 0 80)))
      (filled_polygon (layer "In2.Cu") (pts (xy 0 0) (xy 100 0) (xy 100 80) (xy 0 80)))
    )
    (segment (start 15 40) (end 85 40) (width 0.2) (layer "F.Cu") (net 3))
  )`;

  const SPLIT_PLANE_PCB = `(kicad_pcb
    (version 20240108)
    (generator "pcbnew")
    (layers
      (0 "F.Cu" signal)
      (1 "In1.Cu" power)
      (2 "In2.Cu" power)
      (31 "B.Cu" signal)
      (44 "Edge.Cuts" user)
    )
    (setup
      (stackup
        (layer "F.Cu" (type "copper") (thickness 0.035))
        (layer "dielectric 1" (type "prepreg") (thickness 0.15) (material "FR4") (epsilon_r 4.3) (loss_tangent 0.02))
        (layer "In1.Cu" (type "copper") (thickness 0.035))
        (layer "dielectric 2" (type "core") (thickness 0.2) (material "FR4") (epsilon_r 4.3) (loss_tangent 0.02))
        (layer "In2.Cu" (type "copper") (thickness 0.035))
      )
    )
    (net 0 "")
    (net 1 "VCC")
    (net 2 "GND")
    (net 3 "HS_DATA")
    (gr_rect (start 0 0) (end 100 80) (layer "Edge.Cuts"))
    (zone (net 2) (net_name "GND") (layer "In1.Cu")
      (polygon (pts (xy 0 0) (xy 100 0) (xy 100 80) (xy 0 80)))
      (filled_polygon (layer "In1.Cu") (pts (xy 0 0) (xy 100 0) (xy 100 80) (xy 0 80)))
    )
    (zone (net 1) (net_name "VCC") (layer "In2.Cu")
      (polygon (pts (xy 0 0) (xy 42 0) (xy 42 80) (xy 0 80)))
      (filled_polygon (layer "In2.Cu") (pts (xy 0 0) (xy 42 0) (xy 42 80) (xy 0 80)))
    )
    (zone (net 1) (net_name "VCC") (layer "In2.Cu")
      (polygon (pts (xy 58 0) (xy 100 0) (xy 100 80) (xy 58 80)))
      (filled_polygon (layer "In2.Cu") (pts (xy 58 0) (xy 100 0) (xy 100 80) (xy 58 80)))
    )
    (segment (start 20 40) (end 80 40) (width 0.2) (layer "F.Cu") (net 3))
  )`;

  it("computes finite positive impedance, detects cavity resonances, and sees no split penalty on solid plane", () => {
    const board = parseKiCadBoard(SOLID_BOARD_PCB);
    const res = solveBoardPlaneImpedance25d(board, {
      powerNet: "VCC",
      portLocationMm: [25, 40],
      fStartHz: 1e5,
      fStopHz: 1e9,
      points: 81,
    });

    assert.strictEqual(res.powerNet, "VCC");
    assert.strictEqual(res.gridNx, 10);
    assert.strictEqual(res.gridNy, 8);
    assert.strictEqual(res.frequenciesHz.length, 81);
    assert.strictEqual(res.zPdnMagOhm.length, 81);
    assert.strictEqual(res.zPdnPhaseDeg.length, 81);
    assert.strictEqual(res.splitPlanePenaltyDetected, false);

    for (let i = 0; i < res.zPdnMagOhm.length; i++) {
      assert.ok(Number.isFinite(res.zPdnMagOhm[i]!) && res.zPdnMagOhm[i]! > 0);
      assert.ok(Number.isFinite(res.zPdnPhaseDeg[i]!) && Math.abs(res.zPdnPhaseDeg[i]!) <= 180);
    }

    assert.ok(res.peakImpedanceOhm > 0 && Number.isFinite(res.peakImpedanceOhm));
    assert.ok(res.firstResonanceHz >= 1e5 && res.firstResonanceHz <= 1e9);
    assert.ok(res.antiResonancesHz.length > 0, "Expected at least one cavity/anti-resonance peak below 1 GHz");
  });

  it("shows decoupling capacitors strictly lower PDN impedance in the MHz band and trigger anti-resonance", () => {
    const bareBoard = parseKiCadBoard(SOLID_BOARD_PCB);
    const decapBoard = parseKiCadBoard(SOLID_BOARD_WITH_DECAP_PCB);

    const bare = solveBoardPlaneImpedance25d(bareBoard, {
      powerNet: "VCC",
      portLocationMm: [25, 40],
      fStartHz: 1e5,
      fStopHz: 1e9,
      points: 81,
    });

    // Auto-discovers C1 (100 nF) and C2 (10 nF) from board footprints
    const withAutoDecap = solveBoardPlaneImpedance25d(decapBoard, {
      powerNet: "VCC",
      portLocationMm: [25, 40],
      fStartHz: 1e5,
      fStopHz: 1e9,
      points: 81,
    });

    // Explicit decaps option override
    const withExplicitDecap = solveBoardPlaneImpedance25d(bareBoard, {
      powerNet: "VCC",
      portLocationMm: [25, 40],
      fStartHz: 1e5,
      fStopHz: 1e9,
      points: 81,
      decaps: [
        { xMm: 25, yMm: 40, capacitanceF: 100e-9, esrOhm: 0.02, eslH: 0.5e-9 },
        { xMm: 28, yMm: 40, capacitanceF: 10e-9, esrOhm: 0.02, eslH: 0.5e-9 },
      ],
    });

    // Compare impedance at ~10 MHz (mid-sweep index ~40)
    const idx10MHz = bare.frequenciesHz.findIndex((f) => f >= 1e7);
    assert.ok(idx10MHz > 0);
    assert.ok(
      withAutoDecap.zPdnMagOhm[idx10MHz]! < bare.zPdnMagOhm[idx10MHz]!,
      `Expected auto decaps (${withAutoDecap.zPdnMagOhm[idx10MHz]}) < bare (${bare.zPdnMagOhm[idx10MHz]}) at 10 MHz`,
    );
    assert.ok(
      withExplicitDecap.zPdnMagOhm[idx10MHz]! < bare.zPdnMagOhm[idx10MHz]!,
      `Expected explicit decaps (${withExplicitDecap.zPdnMagOhm[idx10MHz]}) < bare (${bare.zPdnMagOhm[idx10MHz]}) at 10 MHz`,
    );

    assert.ok(withAutoDecap.antiResonancesHz.length > 0, "Expected decap-plane anti-resonance peak");
    assert.ok(withAutoDecap.firstResonanceHz >= 1e6 && withAutoDecap.firstResonanceHz <= 5e8);
  });

  it("detects splitPlanePenaltyDetected when a signal trace crosses a split zone gap", () => {
    const splitBoard = parseKiCadBoard(SPLIT_PLANE_PCB);
    const res = solveBoardPlaneImpedance25d(splitBoard, {
      powerNet: "VCC",
      portLocationMm: [20, 40],
    });

    assert.strictEqual(res.splitPlanePenaltyDetected, true);
    assert.ok(res.zPdnMagOhm.every((z) => Number.isFinite(z) && z > 0));
  });
});
