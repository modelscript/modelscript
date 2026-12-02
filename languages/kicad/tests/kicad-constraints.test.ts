// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import { describe, it } from "node:test";
import {
  constraintsToAutorouteOptions,
  constraintsToCegisSpec,
  evaluateHighSpeedConstraints,
  type HighSpeedConstraintSet,
} from "../src/constraints.js";
import { verifyKiCadBoardFormal } from "../src/formal/ecad-theory.js";
import { parseKiCadBoard } from "../src/parser/kicad-parser.js";

const STACKUP_4L = `
  (setup
    (stackup
      (layer "F.Cu" (type "copper") (thickness 0.035))
      (layer "dielectric 1" (type "prepreg") (thickness 0.2) (material "FR4") (epsilon_r 4.3))
      (layer "In1.Cu" (type "copper") (thickness 0.035))
      (layer "dielectric 2" (type "core") (thickness 0.2) (material "FR4") (epsilon_r 4.3))
      (layer "B.Cu" (type "copper") (thickness 0.035))
    )
  )
`;

describe("@modelscript/kicad — High-Speed Constraint Manager", () => {
  it("evaluates NetClass impedance, width, via count, and length (pass and fail)", () => {
    // 0.36 mm on F.Cu over h = 0.2 mm FR4 (Er = 4.3) is ~50 Ohm microstrip
    const source = `(kicad_pcb
      (version 20240108)
      (generator "pcbnew")
      ${STACKUP_4L}
      (net 0 "")
      (net 1 "DDR_DQ0")
      (net 2 "DDR_DQ1")
      (net 3 "DDR_BAD_Z")
      (segment (start 0 0) (end 40 0) (width 0.36) (layer "F.Cu") (net 1))
      (segment (start 0 5) (end 40 5) (width 0.36) (layer "F.Cu") (net 2))
      (segment (start 0 10) (end 70 10) (width 0.10) (layer "F.Cu") (net 3))
      (via (at 20 10) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 3))
      (via (at 35 10) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 3))
      (via (at 50 10) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 3))
    )`;

    const passConstraints: HighSpeedConstraintSet = {
      netClasses: [
        {
          name: "DDR_GOOD",
          nets: ["DDR_DQ0", "DDR_DQ1"],
          targetZ0Ohm: 50,
          z0TolOhm: 8,
          minWidthMm: 0.2,
          maxWidthMm: 0.5,
          maxViasPerNet: 2,
          maxLengthMm: 50,
        },
      ],
    };

    const passReport = evaluateHighSpeedConstraints(source, passConstraints);
    assert.strictEqual(passReport.passed, true);
    assert.strictEqual(passReport.violationCount, 0);
    const dq0 = passReport.netMetrics["DDR_DQ0"]!;
    assert.ok(Math.abs(dq0.lengthMm - 40) < 1e-6);
    assert.strictEqual(dq0.viaCount, 0);
    assert.strictEqual(dq0.minWidthMm, 0.36);
    assert.ok(dq0.estimatedZ0Ohm !== undefined && dq0.estimatedZ0Ohm > 42 && dq0.estimatedZ0Ohm < 58);
    assert.ok(dq0.delayPs > 180 && dq0.delayPs < 300);

    const failConstraints: HighSpeedConstraintSet = {
      netClasses: [
        {
          name: "DDR_ALL",
          nets: ["DDR_*"],
          targetZ0Ohm: 50,
          z0TolOhm: 8,
          minWidthMm: 0.2,
          maxWidthMm: 0.3,
          maxViasPerNet: 2,
          maxLengthMm: 60,
        },
      ],
    };

    const failReport = evaluateHighSpeedConstraints(source, failConstraints);
    assert.strictEqual(failReport.passed, false);
    const cats = new Set(failReport.violations.map((v) => v.category));
    assert.ok(cats.has("impedance"), "Expected impedance violation on DDR_BAD_Z");
    assert.ok(cats.has("width"), "Expected minWidthMm and maxWidthMm violations");
    assert.ok(cats.has("via_count"), "Expected via_count violation on DDR_BAD_Z");
    assert.ok(cats.has("length"), "Expected length violation on DDR_BAD_Z");

    const badZViolations = failReport.violations.filter((v) => v.target === "DDR_BAD_Z");
    assert.ok(badZViolations.some((v) => v.category === "impedance" && v.measured > 70));
    assert.ok(badZViolations.some((v) => v.category === "via_count" && v.measured === 3));
    assert.ok(badZViolations.some((v) => v.category === "length" && Math.abs(v.measured - 70) < 1e-6));
  });

  it("includes arcs and unrouted pad-to-pad Manhattan fallback in net metrics", () => {
    const board = parseKiCadBoard(`(kicad_pcb
      (version 20240108)
      (generator "pcbnew")
      ${STACKUP_4L}
      (net 0 "")
      (net 1 "ARC_NET")
      (net 2 "UNROUTED_NET")
      (arc (start 0 0) (mid 10 10) (end 20 0) (width 0.35) (layer "F.Cu") (net 1))
      (footprint "R_0603" (layer "F.Cu") (at 0 0)
        (property "Reference" "R1")
        (pad "1" smd rect (at 0 0) (size 0.8 0.8) (layers "F.Cu") (net 2 "UNROUTED_NET"))
      )
      (footprint "R_0603" (layer "F.Cu") (at 12 8)
        (property "Reference" "R2")
        (pad "1" smd rect (at 0 0) (size 0.8 0.8) (layers "F.Cu") (net 2 "UNROUTED_NET"))
      )
    )`);

    const report = evaluateHighSpeedConstraints(board, {
      netClasses: [{ name: "ALL", nets: ["ARC_NET", "UNROUTED_NET"], maxLengthMm: 15 }],
    });

    const arcMetrics = report.netMetrics["ARC_NET"]!;
    // Semicircle of radius 10 mm -> pi * 10 = 31.4159 mm
    assert.ok(Math.abs(arcMetrics.lengthMm - Math.PI * 10) < 0.05);
    assert.strictEqual(arcMetrics.minWidthMm, 0.35);

    const unroutedMetrics = report.netMetrics["UNROUTED_NET"]!;
    assert.ok(Math.abs(unroutedMetrics.lengthMm - 20) < 1e-6); // |12-0| + |8-0| = 20 mm
    assert.strictEqual(unroutedMetrics.estimatedZ0Ohm, undefined);
    assert.strictEqual(report.passed, false);
    assert.strictEqual(report.violations.length, 2);
  });

  it("evaluates DiffPair skew and coupled 2D-BEM Zdiff (pass and fail)", () => {
    // Closely coupled 100 Ohm differential pair on F.Cu (w = 0.25, gap = 0.15 -> center dist = 0.40 mm)
    const passingBoard = parseKiCadBoard(`(kicad_pcb
      (version 20240108)
      (generator "pcbnew")
      ${STACKUP_4L}
      (net 0 "")
      (net 1 "USB_DP")
      (net 2 "USB_DN")
      (segment (start 0 10) (end 50 10) (width 0.25) (layer "F.Cu") (net 1))
      (segment (start 0 10.4) (end 50.1 10.4) (width 0.25) (layer "F.Cu") (net 2))
    )`);

    const constraints: HighSpeedConstraintSet = {
      diffPairs: [
        {
          name: "USB_DIFF",
          netP: "USB_DP",
          netN: "USB_DN",
          targetZdiffOhm: 100,
          zdiffTolOhm: 15,
          maxSkewMm: 0.25,
          gapMm: 0.15,
        },
      ],
    };

    const passReport = evaluateHighSpeedConstraints(passingBoard, constraints);
    assert.strictEqual(passReport.passed, true, JSON.stringify(passReport.violations));
    assert.strictEqual(passReport.diffPairSummary.length, 1);
    const dpPass = passReport.diffPairSummary[0]!;
    assert.ok(Math.abs(dpPass.skewMm - 0.1) < 1e-6);
    assert.ok(dpPass.zdiffOhm !== undefined && dpPass.zdiffOhm > 85 && dpPass.zdiffOhm < 115);
    assert.strictEqual(dpPass.passed, true);

    // Wide trace + wide gap drops Zdiff well below 100 Ohm, plus excessive skew
    const failingBoard = parseKiCadBoard(`(kicad_pcb
      (version 20240108)
      (generator "pcbnew")
      ${STACKUP_4L}
      (net 0 "")
      (net 1 "USB_DP")
      (net 2 "USB_DN")
      (segment (start 0 10) (end 50 10) (width 0.60) (layer "F.Cu") (net 1))
      (segment (start 0 10.75) (end 52.5 10.75) (width 0.60) (layer "F.Cu") (net 2))
    )`);

    const failReport = evaluateHighSpeedConstraints(failingBoard, constraints);
    assert.strictEqual(failReport.passed, false);
    assert.strictEqual(failReport.diffPairSummary[0]!.passed, false);
    assert.ok(failReport.violations.some((v) => v.category === "diff_skew"));
    assert.ok(failReport.violations.some((v) => v.category === "diff_impedance"));
  });

  it("evaluates MatchGroup delta and length limits (pass and fail)", () => {
    const board = parseKiCadBoard(`(kicad_pcb
      (version 20240108)
      (generator "pcbnew")
      ${STACKUP_4L}
      (net 0 "")
      (net 1 "DDR_A0")
      (net 2 "DDR_A1")
      (net 3 "DDR_A2")
      (segment (start 0 0) (end 25 0) (width 0.35) (layer "F.Cu") (net 1))
      (segment (start 0 5) (end 25.3 5) (width 0.35) (layer "F.Cu") (net 2))
      (segment (start 0 10) (end 28.0 10) (width 0.35) (layer "F.Cu") (net 3))
    )`);

    const passReport = evaluateHighSpeedConstraints(board, {
      matchGroups: [
        {
          name: "ADDR_PAIR",
          nets: ["DDR_A0", "DDR_A1"],
          maxDeltaMm: 0.5,
          minLengthMm: 20,
          maxLengthMm: 30,
        },
      ],
    });
    assert.strictEqual(passReport.passed, true);
    assert.strictEqual(passReport.matchGroupSummary.length, 1);
    assert.ok(Math.abs(passReport.matchGroupSummary[0]!.deltaMm - 0.3) < 1e-6);
    assert.strictEqual(passReport.matchGroupSummary[0]!.passed, true);

    const failReport = evaluateHighSpeedConstraints(board, {
      matchGroups: [
        {
          name: "ADDR_BUS",
          nets: ["DDR_A*"],
          maxDeltaMm: 0.5,
          minLengthMm: 26,
          maxLengthMm: 27,
        },
      ],
    });
    assert.strictEqual(failReport.passed, false);
    assert.strictEqual(failReport.matchGroupSummary[0]!.passed, false);
    assert.ok(Math.abs(failReport.matchGroupSummary[0]!.deltaMm - 3.0) < 1e-6);
    assert.ok(failReport.violations.some((v) => v.category === "match_group"));
    assert.ok(failReport.violations.some((v) => v.category === "length" && v.target === "DDR_A0"));
    assert.ok(failReport.violations.some((v) => v.category === "length" && v.target === "DDR_A2"));
  });

  it("evaluates XSignalPinPair pin-to-pin graph path (with via transition) and full-net fallback", () => {
    // Daisy-chained net CLK: U1.1 (0,0) -> via (20,0) on F.Cu -> U2.1 (30,0) on B.Cu -> U3.1 (70,0) on B.Cu
    // Pin-to-pin U1.1 -> U2.1 is 30 mm, while full net length is 70 mm!
    const board = parseKiCadBoard(`(kicad_pcb
      (version 20240108)
      (generator "pcbnew")
      ${STACKUP_4L}
      (net 0 "")
      (net 1 "CLK")
      (footprint "IC" (layer "F.Cu") (at 0 0)
        (property "Reference" "U1")
        (pad "1" smd rect (at 0 0) (size 0.8 0.8) (layers "F.Cu") (net 1 "CLK"))
      )
      (footprint "IC" (layer "B.Cu") (at 30 0)
        (property "Reference" "U2")
        (pad "1" smd rect (at 0 0) (size 0.8 0.8) (layers "B.Cu") (net 1 "CLK"))
      )
      (footprint "IC" (layer "B.Cu") (at 70 0)
        (property "Reference" "U3")
        (pad "1" smd rect (at 0 0) (size 0.8 0.8) (layers "B.Cu") (net 1 "CLK"))
      )
      (segment (start 0 0) (end 20 0) (width 0.35) (layer "F.Cu") (net 1))
      (via (at 20 0) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 1))
      (segment (start 20 0) (end 30 0) (width 0.35) (layer "B.Cu") (net 1))
      (segment (start 30 0) (end 70 0) (width 0.35) (layer "B.Cu") (net 1))
    )`);

    // 30 mm on FR4 microstrip has delay ~ 170-200 ps; 70 mm has delay ~ 400-460 ps
    const pinPairReport = evaluateHighSpeedConstraints(board, {
      xSignals: [
        {
          id: "XS_U1_U2",
          net: "CLK",
          fromComponent: "U1",
          fromPin: "1",
          toComponent: "U2",
          toPin: "1",
          minLengthMm: 28,
          maxLengthMm: 32,
          minDelayPs: 140,
          maxDelayPs: 230,
        },
      ],
    });
    assert.strictEqual(pinPairReport.passed, true, JSON.stringify(pinPairReport.violations));

    // Too tight maxDelayPs and minLengthMm check on full-net fallback vs pin-to-pin
    const failReport = evaluateHighSpeedConstraints(board, {
      xSignals: [
        {
          id: "XS_U1_U3_TIGHT",
          net: "CLK",
          fromComponent: "U1",
          fromPin: "1",
          toComponent: "U3",
          toPin: "1",
          maxDelayPs: 250,
          maxLengthMm: 50,
        },
        {
          id: "XS_FULL_NET_MIN",
          net: "CLK",
          minDelayPs: 600,
          minLengthMm: 80,
        },
      ],
    });
    assert.strictEqual(failReport.passed, false);
    assert.strictEqual(failReport.violations.filter((v) => v.category === "xsignal_delay").length, 2);
    assert.strictEqual(failReport.violations.filter((v) => v.category === "length").length, 2);
  });

  it("bridges HighSpeedConstraintSet to AutorouteOptions and CegisRepairSpec", () => {
    const constraints: HighSpeedConstraintSet = {
      netClasses: [
        {
          name: "RF_50",
          nets: ["RF_SIG"],
          targetZ0Ohm: 50,
          z0TolOhm: 8,
          minWidthMm: 0.35,
          minClearanceMm: 0.25,
        },
        {
          name: "FINE_HS",
          nets: ["HS_A", "HS_B"],
          minWidthMm: 0.15,
          minClearanceMm: 0.12,
        },
      ],
      diffPairs: [
        {
          name: "DP_1",
          netP: "USB_DP",
          netN: "USB_DN",
          targetZdiffOhm: 90,
          maxSkewMm: 0.2,
          gapMm: 0.18,
        },
        {
          name: "DP_2",
          netP: "LVDS_P",
          netN: "LVDS_N",
          maxSkewMm: 0.4,
        },
      ],
      matchGroups: [
        {
          name: "BUS_MATCH",
          nets: ["HS_A", "HS_B"],
          maxDeltaMm: 0.1,
        },
      ],
    };

    const routeOpts = constraintsToAutorouteOptions(constraints);
    assert.strictEqual(routeOpts.trackWidthMm, 0.15);
    assert.strictEqual(routeOpts.clearanceMm, 0.12);
    assert.strictEqual(routeOpts.maxLengthMatchDeltaMm, 0.1);
    assert.deepStrictEqual(routeOpts.diffPairs, [
      { posNet: "USB_DP", negNet: "USB_DN", gapMm: 0.18 },
      { posNet: "LVDS_P", negNet: "LVDS_N" },
    ]);

    const cegisSpec = constraintsToCegisSpec(constraints);
    assert.strictEqual(cegisSpec.targetZ0Ohm, 50);
    assert.strictEqual(cegisSpec.z0TolOhm, 8);
    assert.strictEqual(cegisSpec.diffZ0TargetOhm, 90);
    assert.strictEqual(cegisSpec.maxSkewMm, 0.2);
    assert.ok(cegisSpec.targetNets?.includes("RF_SIG"));
    assert.ok(cegisSpec.targetNets?.includes("USB_DP"));

    // Verify cegisSpec integrates cleanly with verifyKiCadBoardFormal
    const board = parseKiCadBoard(`(kicad_pcb
      (version 20240108)
      ${STACKUP_4L}
      (net 0 "")
      (net 1 "RF_SIG")
      (segment (start 0 0) (end 20 0) (width 0.36) (layer "F.Cu") (net 1))
    )`);
    const formalReport = verifyKiCadBoardFormal(board, cegisSpec);
    assert.strictEqual(formalReport.sat, true);

    // Wildcards in constraints omit targetNets so formal verifier evaluates all board signal nets
    const wildcardSpec = constraintsToCegisSpec({
      netClasses: [{ name: "ALL_DDR", nets: ["DDR_*"], targetZ0Ohm: 50 }],
    });
    assert.strictEqual(wildcardSpec.targetNets, undefined);
  });

  it("evaluates internal stripline traces on In1.Cu using 2D-BEM cavity symmetry", () => {
    const board = parseKiCadBoard(`(kicad_pcb
      (version 20240108)
      ${STACKUP_4L}
      (net 0 "")
      (net 1 "STRIP_SIG")
      (segment (start 0 0) (end 30 0) (width 0.16) (layer "In1.Cu") (net 1))
    )`);

    const report = evaluateHighSpeedConstraints(board, {
      netClasses: [
        {
          name: "STRIPLINE_50",
          nets: ["STRIP_SIG"],
          targetZ0Ohm: 50,
          z0TolOhm: 10,
        },
      ],
    });
    const m = report.netMetrics["STRIP_SIG"]!;
    assert.ok(m.estimatedZ0Ohm !== undefined && m.estimatedZ0Ohm > 40 && m.estimatedZ0Ohm < 60);
    assert.strictEqual(report.passed, true, JSON.stringify(report.violations));
  });
});
