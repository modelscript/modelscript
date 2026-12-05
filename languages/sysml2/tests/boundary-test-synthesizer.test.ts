// SPDX-License-Identifier: AGPL-3.0-or-later

import { RegionDecomposer, type RegionBranchInput } from "@modelscript/formal";
import { type NonlinearConstraint } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BoundaryTestSynthesizer } from "../src/boundary-test-synthesizer.js";
import { SysML2DaeLowerer } from "../src/sysml2-dae-lowerer.js";

describe("Formal Boundary-Condition & 100% MC/DC Test Suite Synthesizer (Imandra Parity)", () => {
  it("synthesizes nominal and boundary test cases from decomposed regions", () => {
    // Piecewise controller: speed <= 50 (Eco) vs speed > 50 (Power)
    const condition: NonlinearConstraint = {
      expr: { kind: "var", name: "speed" },
      rel: "<=",
      rhs: 50,
    };

    const decomposition = RegionDecomposer.decompose([condition], {
      domainBounds: new Map([["speed", [0, 100]]]),
    });

    const suite = BoundaryTestSynthesizer.synthesizeTestSuite(decomposition, {
      suiteName: "SpeedControllerTests",
    });

    assert.strictEqual(suite.name, "SpeedControllerTests");
    assert.strictEqual(suite.coverageMetrics.totalRegions, 2);
    assert.strictEqual(suite.coverageMetrics.regionsCovered, 2);

    // Verify nominal test cases
    const nominalTests = suite.testCases.filter((tc) => tc.category === "nominal");
    assert.strictEqual(nominalTests.length, 2, "Should generate 1 nominal test per region");

    const t1 = nominalTests.find((t) => t.expectedRegionId === "R_1")!;
    assert.ok(t1.inputs["speed"]! <= 50.05, "t1 speed must fall within region 1");

    const t2 = nominalTests.find((t) => t.expectedRegionId === "R_2")!;
    assert.ok(t2.inputs["speed"]! >= 49.95, "t2 speed must fall within region 2");

    // Verify boundary test cases
    const boundaryTests = suite.testCases.filter((tc) => tc.category === "boundary");
    assert.ok(boundaryTests.length >= 1, "Should generate boundary test cases for the shared facet");
  });

  it("synthesizes 100% MC/DC test pairs demonstrating independent condition effects", () => {
    const branches: RegionBranchInput[] = [
      {
        id: "mode_safe",
        constraints: [
          { expr: { kind: "var", name: "pressure" }, rel: "<=", rhs: 100 },
          { expr: { kind: "var", name: "temp" }, rel: "<=", rhs: 75 },
        ],
        terminalValue: "safe",
      },
      {
        id: "mode_vent",
        constraints: [{ expr: { kind: "var", name: "pressure" }, rel: ">=", rhs: 100 }],
        terminalValue: "vent",
      },
    ];

    const decomposition = RegionDecomposer.decomposeBranches(branches, {
      domainBounds: new Map([
        ["pressure", [0, 200]],
        ["temp", [0, 150]],
      ]),
    });

    const suite = BoundaryTestSynthesizer.synthesizeTestSuite(decomposition, {
      suiteName: "SafetyValveMcdc",
    });

    // Check MC/DC test cases
    const mcdcTests = suite.testCases.filter((tc) => tc.category === "mcdc");
    assert.ok(mcdcTests.length >= 2, "Should generate paired MC/DC test cases");

    const testT = mcdcTests.find((t) => t.id.endsWith("_T"))!;
    const testF = mcdcTests.find((t) => t.id.endsWith("_F"))!;

    assert.ok(testT, "Must have true-branch test");
    assert.ok(testF, "Must have false-branch test");
    assert.strictEqual(testT.pairedTestId, testF.id, "Test pairs must reference each other");
    assert.strictEqual(testF.pairedTestId, testT.id);
    assert.strictEqual(testT.independentCondition, testF.independentCondition);
    assert.notStrictEqual(testT.expectedRegionId, testF.expectedRegionId, "Toggling condition must toggle outcome");
  });

  it("serializes test suite to CTRF JSON format", () => {
    const condition: NonlinearConstraint = {
      expr: { kind: "var", name: "flow" },
      rel: "<=",
      rhs: 10,
    };
    const decomp = RegionDecomposer.decompose([condition], {
      domainBounds: new Map([["flow", [0, 30]]]),
    });

    const suite = BoundaryTestSynthesizer.synthesizeTestSuite(decomp, {
      suiteName: "FlowRegulatorSuite",
    });

    const ctrfJson = BoundaryTestSynthesizer.exportToCtrfJson(suite);
    const parsed = JSON.parse(ctrfJson);

    assert.strictEqual(parsed.report.reportFormat, "CTRF");
    assert.strictEqual(parsed.report.results.tool.name, "modelscript-boundary-synthesizer");
    assert.ok(parsed.report.results.summary.tests > 0);
    assert.strictEqual(parsed.report.results.tests.length, suite.testCases.length);
  });

  it("serializes test suite to JUnit XML format", () => {
    const condition: NonlinearConstraint = {
      expr: { kind: "var", name: "altitude" },
      rel: "<=",
      rhs: 1000,
    };
    const decomp = RegionDecomposer.decompose([condition], {
      domainBounds: new Map([["altitude", [0, 5000]]]),
    });

    const suite = BoundaryTestSynthesizer.synthesizeTestSuite(decomp, {
      suiteName: "AltitudeWarningSuite",
    });

    const junitXml = BoundaryTestSynthesizer.exportToJUnitXml(suite);

    assert.ok(junitXml.includes('<?xml version="1.0" encoding="UTF-8"?>'));
    assert.ok(junitXml.includes('<testsuites name="AltitudeWarningSuite"'));
    assert.ok(junitXml.includes('<testcase name="test_nom_R_1"'));
  });

  it("generates executable Modelica .mos experiment script", () => {
    const condition: NonlinearConstraint = {
      expr: { kind: "var", name: "temp" },
      rel: "<=",
      rhs: 100,
    };
    const decomp = RegionDecomposer.decompose([condition], {
      domainBounds: new Map([["temp", [0, 200]]]),
    });

    const suite = BoundaryTestSynthesizer.synthesizeTestSuite(decomp, {
      suiteName: "ThermostatSimulation",
    });

    const mos = BoundaryTestSynthesizer.exportToModelicaMos(suite, "ThermostatModel");

    assert.ok(mos.includes("loadModel(Modelica);"));
    assert.ok(mos.includes('loadFile("ThermostatModel.mo");'));
    assert.ok(mos.includes("simulate(ThermostatModel"));
    assert.ok(mos.includes('simflags="-override=temp='));
    assert.ok(!mos.includes("parameterValues="));
  });

  it("executes synthesized test cases directly against lowered SysML v2 Action DAE", async () => {
    const actionSrc = `
      action def LimitSwitch {
        in item pos : Real;
        out item mode : Real;
        if (pos <= 10.0) {
          assign mode := 1.0;
        } else {
          assign mode := 2.0;
        }
      }
    `;
    const lowered = await SysML2DaeLowerer.lowerAction(actionSrc);

    const condition: NonlinearConstraint = {
      expr: { kind: "var", name: "pos" },
      rel: "<=",
      rhs: 10,
    };
    const decomp = RegionDecomposer.decompose([condition], {
      domainBounds: new Map([["pos", [0, 20]]]),
    });

    const suite = BoundaryTestSynthesizer.synthesizeTestSuite(decomp, {
      suiteName: "LimitSwitchFormalSuite",
    });

    const report = BoundaryTestSynthesizer.runSynthesizedTestsAgainstAction(suite, lowered, "mode");

    assert.strictEqual(report.totalTests, suite.testCases.length);
    assert.strictEqual(report.failed, 0);
    assert.strictEqual(report.passed, suite.testCases.length);
    assert.ok(report.totalDurationMs >= 0);

    for (const r of report.results) {
      assert.strictEqual(r.passed, true);
      assert.ok(r.actualOutcome === 1.0 || r.actualOutcome === 2.0);
    }
  });

  it("synthesizes true DO-178C MC/DC independence pairs for compound guard (a > 0 && b < 10) || c > 5", () => {
    const compoundAction = `
      action def CompoundGuardCtrl {
        in item a : Real;
        in item b : Real;
        in item c : Real;
        out item y : Real;
        if ((a > 0 && b < 10) || c > 5) {
          assign y := 1.0;
        } else {
          assign y := 0.0;
        }
      }
    `;

    const suite = BoundaryTestSynthesizer.synthesizeFromSysml(compoundAction, {
      suiteName: "CompoundMcdcSuite",
      includeMcdc: true,
    });

    assert.strictEqual(suite.coverageMetrics.totalAtomicConditions, 3);
    assert.strictEqual(suite.coverageMetrics.coveredAtomicConditions, 3);
    assert.strictEqual(suite.coverageMetrics.mcdcPairsCount, 3);
    assert.strictEqual(suite.coverageMetrics.isFullMcdcCovered, true);

    const mcdcTests = suite.testCases.filter((tc) => tc.category === "mcdc");
    assert.strictEqual(mcdcTests.length, 6, "3 atomic conditions => 6 paired MC/DC tests");

    const evalAtoms = (inp: Record<string, number>) => [(inp["a"] ?? 0) > 0, (inp["b"] ?? 0) < 10, (inp["c"] ?? 0) > 5];
    const evalDecision = (inp: Record<string, number>) => {
      const [c0, c1, c2] = evalAtoms(inp);
      return (c0! && c1!) || c2!;
    };

    const pairs = new Map<string, [(typeof mcdcTests)[0], (typeof mcdcTests)[0]]>();
    for (const t of mcdcTests) {
      assert.ok(t.independentCondition, "Each MC/DC test must name its independent condition");
      assert.ok(t.pairedTestId, "Each MC/DC test must link to its pair");
      const key = [t.id, t.pairedTestId].sort().join("::");
      if (!pairs.has(key)) {
        const partner = mcdcTests.find((o) => o.id === t.pairedTestId)!;
        pairs.set(key, [t, partner]);
      }
    }
    assert.strictEqual(pairs.size, 3);

    for (const [t1, t2] of pairs.values()) {
      const a1 = evalAtoms(t1.inputs);
      const a2 = evalAtoms(t2.inputs);
      let diffCount = 0;
      for (let i = 0; i < 3; i++) {
        if (a1[i] !== a2[i]) diffCount++;
      }
      assert.strictEqual(diffCount, 1, `Pair (${t1.id}, ${t2.id}) must differ on exactly 1 atomic condition`);
      assert.notStrictEqual(
        evalDecision(t1.inputs),
        evalDecision(t2.inputs),
        `Pair (${t1.id}, ${t2.id}) must flip the overall decision outcome`,
      );
    }
  });

  it("reports coupled/unachievable conditions honestly with isFullMcdcCovered = false", () => {
    const coupledModel = `
      action def CoupledGuardCtrl {
        in item x : Real;
        out item y : Real;
        if (x > 10 && x > 5) {
          assign y := 1.0;
        } else {
          assign y := 0.0;
        }
      }
    `;

    const suite = BoundaryTestSynthesizer.synthesizeFromSysml(coupledModel, {
      suiteName: "CoupledMcdcSuite",
      includeMcdc: true,
    });

    assert.strictEqual(suite.coverageMetrics.totalAtomicConditions, 2);
    assert.strictEqual(suite.coverageMetrics.coveredAtomicConditions, 1);
    assert.strictEqual(suite.coverageMetrics.isFullMcdcCovered, false);
    assert.ok(
      suite.coverageMetrics.unachievableMcdcConditions && suite.coverageMetrics.unachievableMcdcConditions.length === 1,
      "Should report the coupled x > 5 condition as unachievable",
    );
  });

  it("catches wrong-branch execution for string/branch expectedOutcome and reports failed status in CTRF and JUnit", async () => {
    // Buggy action has wrong threshold (pressure < 0) so both 'safe' and 'vent' take the else branch
    const buggyValveSrc = `
      action def BuggyValve {
        in item pressure : Real;
        in item temp : Real;
        out item mode : Real;
        if (pressure < 0.0) {
          assign mode := 1.0;
        } else {
          assign mode := 2.0;
        }
      }
    `;
    const lowered = await SysML2DaeLowerer.lowerAction(buggyValveSrc);

    const branches: RegionBranchInput[] = [
      {
        id: "mode_safe",
        constraints: [
          { expr: { kind: "var", name: "pressure" }, rel: "<=", rhs: 100 },
          { expr: { kind: "var", name: "temp" }, rel: "<=", rhs: 75 },
        ],
        terminalValue: "safe",
      },
      {
        id: "mode_vent",
        constraints: [{ expr: { kind: "var", name: "pressure" }, rel: ">=", rhs: 100 }],
        terminalValue: "vent",
      },
    ];
    const decomp = RegionDecomposer.decomposeBranches(branches, {
      domainBounds: new Map([
        ["pressure", [0, 200]],
        ["temp", [0, 150]],
      ]),
    });
    const suite = BoundaryTestSynthesizer.synthesizeTestSuite(decomp, {
      suiteName: "BuggyValveBranchSuite",
    });

    const report = BoundaryTestSynthesizer.runSynthesizedTestsAgainstAction(suite, lowered, "mode");
    assert.ok(report.failed > 0, "Wrong-branch execution on string expectedOutcome must fail");

    // Also verify explicit "then"/"else" branch expectedOutcome catches inverted branch condition
    const invertedAction = await SysML2DaeLowerer.lowerAction(`
      action def InvertedAction {
        in item x : Real;
        out item y : Real;
        if (x > 10.0) {
          assign y := 1.0;
        } else {
          assign y := 2.0;
        }
      }
    `);
    const branchSuite = BoundaryTestSynthesizer.synthesizeTestSuite(
      RegionDecomposer.decomposeBranches(
        [
          {
            id: "b_then",
            constraints: [{ expr: { kind: "var", name: "x" }, rel: "<=", rhs: 10 }],
            terminalValue: "then",
          },
          {
            id: "b_else",
            constraints: [{ expr: { kind: "var", name: "x" }, rel: ">=", rhs: 11 }],
            terminalValue: "else",
          },
        ],
        { domainBounds: new Map([["x", [0, 20]]]) },
      ),
      { suiteName: "ExplicitBranchSuite" },
    );
    const invReport = BoundaryTestSynthesizer.runSynthesizedTestsAgainstAction(branchSuite, invertedAction, "y");
    assert.strictEqual(
      invReport.failed,
      branchSuite.testCases.length,
      "All tests take the inverted branch and must fail",
    );

    const ctrf = JSON.parse(BoundaryTestSynthesizer.exportToCtrfJson(suite, "0.1.0", report));
    assert.strictEqual(ctrf.report.results.summary.failed, report.failed);
    assert.ok(
      ctrf.report.results.tests.some((t: { status: string }) => t.status === "failed"),
      "CTRF report must contain failed test status",
    );

    const junit = BoundaryTestSynthesizer.exportToJUnitXml(suite, report);
    assert.ok(junit.includes(`failures="${report.failed}"`));
    assert.ok(junit.includes("<failure message="));
  });
});
