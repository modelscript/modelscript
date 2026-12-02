// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  BinOp,
  ConstraintTheoryOracle,
  DAEBuilder,
  EqKind,
  OntologyTheoryOracle,
  PBox,
  SemanticTheoryCoordinator,
  UnaryOp,
  VarType,
  Variability,
  initBltWasm,
} from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  UnifiedVerifier,
  resolveViolationLocation,
  type VerificationViolation,
} from "../src/verification/unified-verifier.js";

function assertValidNonEmptySpan(
  loc: VerificationViolation["location"],
  expectedUri?: string,
): asserts loc is NonNullable<VerificationViolation["location"]> {
  assert.ok(loc, "Violation location must be defined");
  if (expectedUri !== undefined) {
    assert.strictEqual(loc.uri, expectedUri);
  }
  assert.ok(typeof loc.line === "number" && loc.line >= 1, `Expected line >= 1, got ${loc.line}`);
  assert.ok(typeof loc.column === "number" && loc.column >= 1, `Expected column >= 1, got ${loc.column}`);
  assert.ok(
    typeof loc.endLine === "number" && loc.endLine >= loc.line,
    `Expected endLine (${loc.endLine}) >= line (${loc.line})`,
  );
  assert.ok(
    typeof loc.endColumn === "number" && (loc.endLine > loc.line || loc.endColumn > loc.column),
    `Expected non-empty span, got ${loc.line}:${loc.column}-${loc.endLine}:${loc.endColumn}`,
  );
}

describe("resolveViolationLocation", () => {
  it("prefers whole-word identifier matches over partial substring matches", () => {
    const src = ["model Exact", "  Real xmax = 10;", "  Real x = 0;", "end Exact;"].join("\n");
    const loc = resolveViolationLocation(src, "file:///Exact.mo", ["x"]);
    assertValidNonEmptySpan(loc, "file:///Exact.mo");
    assert.strictEqual(loc.line, 3);
    assert.strictEqual(loc.column, 8);
    assert.strictEqual(loc.endLine, 3);
    assert.strictEqual(loc.endColumn, 9);
  });

  it("matches qualified identifiers via leaf fallback and equation snippets", () => {
    const src = ["package Drive", "  part def Motor {", "    attribute speed : Real;", "  }", "end Drive;"].join("\n");
    const qualifiedLoc = resolveViolationLocation(src, "file:///drive.sysml", ["Drive.Motor.speed"]);
    assertValidNonEmptySpan(qualifiedLoc, "file:///drive.sysml");
    assert.strictEqual(qualifiedLoc.line, 3);
    assert.strictEqual(qualifiedLoc.column, 15);
    assert.strictEqual(qualifiedLoc.endColumn, 20);

    const snippetSrc = ["action def GuardCheck {", "  in item x : Real;", "  first d if x <= 10 then a;", "}"].join(
      "\n",
    );
    const snippetLoc = resolveViolationLocation(snippetSrc, "file:///guard.sysml", ["x <= 10"]);
    assertValidNonEmptySpan(snippetLoc, "file:///guard.sysml");
    assert.strictEqual(snippetLoc.line, 3);
    assert.strictEqual(snippetLoc.column, 14);
    assert.strictEqual(snippetLoc.endColumn, 21);
  });

  it("falls back to primary declaration header or 1:1-1:2 when sourceText has no match", () => {
    const src = ["", "package PlantPkg {", "  attribute temp : Real;", "}"].join("\n");
    const headerFallback = resolveViolationLocation(src, "file:///plant.sysml", ["nonexistentVar"]);
    assertValidNonEmptySpan(headerFallback, "file:///plant.sysml");
    assert.strictEqual(headerFallback.line, 2);
    assert.strictEqual(headerFallback.column, 1);
    assert.strictEqual(headerFallback.endLine, 2);
    assert.strictEqual(headerFallback.endColumn, "package PlantPkg {".length + 1);

    const emptyFallback = resolveViolationLocation(undefined, "file:///missing.mo", ["x"]);
    assert.deepStrictEqual(emptyFallback, {
      uri: "file:///missing.mo",
      line: 1,
      column: 1,
      endLine: 1,
      endColumn: 2,
    });
  });
});

describe("UnifiedVerifier formal violation locations", () => {
  it("resolves Stage 0 theory coordination violation locations to offending variable in sourceText", async () => {
    const sourceText = ["model Motion", "  Real vel_y;", "  Real pos_x;", "end Motion;"].join("\n");
    const uri = "file:///motion.mo";

    const coordinator = new SemanticTheoryCoordinator();
    coordinator.registerOracle(new ConstraintTheoryOracle());
    coordinator.assertLiteral({ predicate: "interval", args: ["pos_x", 10, 20], domain: "constraint" });
    coordinator.assertLiteral({ predicate: "interval", args: ["pos_x", 30, 40], domain: "constraint" });

    const report = await UnifiedVerifier.verify(
      { uri, sourceText, coordinator },
      { theoryCoordinator: true, all: false },
    );

    assert.strictEqual(report.summary.overallPassed, false);
    const masterViolation = report.stages["theory_coordination"]?.violations?.[0];
    assertValidNonEmptySpan(masterViolation?.location, uri);
    assert.strictEqual(masterViolation.location.line, 3);
    assert.strictEqual(masterViolation.location.column, 8);
    assert.strictEqual(masterViolation.location.endColumn, 13);

    const ontoCoord = new SemanticTheoryCoordinator();
    ontoCoord.registerOracle(new OntologyTheoryOracle());
    ontoCoord.assertLiteral({ predicate: "disjoint", args: ["ConceptA", "ConceptB"], domain: "ontology" });
    ontoCoord.assertLiteral({ predicate: "isa", args: ["pos_x", "ConceptA"], domain: "ontology" });
    ontoCoord.assertLiteral({ predicate: "isa", args: ["pos_x", "ConceptB"], domain: "ontology" });

    const ontoReport = await UnifiedVerifier.verify(
      { uri, sourceText, coordinator: ontoCoord },
      { theoryCoordinator: true, all: false },
    );
    const ontoMaster = ontoReport.stages["theory_coordination"]?.violations?.[0];
    assertValidNonEmptySpan(ontoMaster?.location, uri);
    assert.strictEqual(ontoMaster.location.line, 3);

    const taxonomyViolation = ontoReport.stages["taxonomy_bundles"]?.violations?.[0];
    assertValidNonEmptySpan(taxonomyViolation?.location, uri);
    assert.strictEqual(taxonomyViolation.location.line, 3);
    assert.strictEqual(taxonomyViolation.location.column, 8);
    assert.strictEqual(taxonomyViolation.location.endColumn, 13);
  });

  it("emits non-empty spans for Stage 1 decisions, Stage 3 contracts, and Stage 4 stateMachines", async () => {
    const decisionSysml = [
      "action def DecisionBug {",
      "  in item x : Real;",
      "  decide d;",
      "  action low;",
      "  action mid;",
      "  first d if x <= 10 then low;",
      "  first d if x >= 5 && x <= 20 then mid;",
      "}",
    ].join("\n");
    const decReport = await UnifiedVerifier.verify(
      { uri: "file:///decisions.sysml", sourceText: decisionSysml },
      { decisions: true, all: false },
    );
    for (const v of decReport.stages["decisions"]?.violations ?? []) {
      assertValidNonEmptySpan(v.location, "file:///decisions.sysml");
    }

    const contractSysml = [
      "package UnrefinedSystem {",
      "  part def Motor { assert constraint { speed <= 90; } }",
      "  requirement def SystemSpeedReq {",
      "    subject s : Powertrain;",
      "    assume constraint { ambientTemp >= -10; }",
      "    require constraint { speed >= 150; }",
      "  }",
      "  part def Powertrain { part motor : Motor; }",
      "}",
    ].join("\n");
    const contractReport = await UnifiedVerifier.verify(
      { uri: "file:///contracts.sysml", sourceText: contractSysml },
      { contracts: true, all: false },
    );
    const contractViolations = contractReport.stages["contracts"]?.violations ?? [];
    assert.ok(contractViolations.length > 0);
    for (const v of contractViolations) {
      assertValidNonEmptySpan(v.location, "file:///contracts.sysml");
    }

    const smSysml = [
      "package StateMachinePkg {",
      "  attribute x : Real;",
      "  state def ControllerSM {",
      "    state Idle;",
      "    state Active;",
      "    state Fault;",
      "    transition t1 first Idle if x >= 0 then Active;",
      "    transition t2 first Idle if x <= 10 then Fault;",
      "  }",
      "}",
    ].join("\n");
    const smReport = await UnifiedVerifier.verify(
      { uri: "file:///sm.sysml", sourceText: smSysml },
      { stateMachines: true, all: false },
    );
    const smViolations = smReport.stages["stateMachines"]?.violations ?? [];
    assert.ok(smViolations.length > 0);
    for (const v of smViolations) {
      assertValidNonEmptySpan(v.location, "file:///sm.sysml");
    }
    // Check that SARIF also receives non-empty region coordinates
    const sarif = JSON.parse(UnifiedVerifier.formatSarif(smReport));
    const region = sarif.runs[0].results[0].locations[0].physicalLocation.region;
    assert.ok(region.startLine >= 1 && region.startColumn >= 1 && region.endColumn > region.startColumn);
  });

  it("emits non-empty spans for Stage 10 algorithms and Stage 11 UQ violations", async () => {
    const algoMo = [
      "function UnsafeDiv",
      "  input Real a;",
      "  output Real y;",
      "algorithm",
      "  y := a / 0.0;",
      "end UnsafeDiv;",
    ].join("\n");

    const algoReport = await UnifiedVerifier.verify(
      { uri: "file:///algo.mo", sourceText: algoMo },
      { algorithms: true, all: false },
    );
    const algoStage = algoReport.stages["algorithms"];
    assert.ok(algoStage && !algoStage.skipped, "Stage 10 algorithms should run");
    const algoViolations = algoStage.violations ?? [];
    assert.ok(algoViolations.length > 0, "Division by zero should produce an algorithm violation");
    for (const v of algoViolations) {
      assertValidNonEmptySpan(v.location, "file:///algo.mo");
    }

    await initBltWasm();
    const stressBox = PBox.fromNormalRange(40, 42, 1.5, 2.0, 64, 1e-6);
    const uqMo = ["model BeamModel", "  Real displacement;", "  Real stress;", "end BeamModel;"].join("\n");
    const uqReport = await UnifiedVerifier.verify(
      {
        uri: "file:///beam.mo",
        sourceText: uqMo,
        uqConfig: {
          method: "pbox",
          pboxDistributions: new Map([["stress", stressBox]]),
          requirements: [{ state: "stress", operator: ">", threshold: 30.0, maxProbability: 0.1 }],
        },
      },
      { uq: true, all: false },
    );
    const uqViolation = uqReport.stages["uq"]?.violations?.[0];
    assertValidNonEmptySpan(uqViolation?.location, "file:///beam.mo");
    assert.strictEqual(uqViolation.location.line, 3);
    assert.strictEqual(uqViolation.location.column, 8);
    assert.strictEqual(uqViolation.location.endColumn, 14);

    // Also test Arena FORM UQ violation span resolution
    const arena = new DAEBuilder();
    arena.addVariable("x", VarType.Real, Variability.Continuous, 0, 1.0);
    arena.addVariable("der(x)", VarType.Real, Variability.Continuous, 0, 0.0);
    arena.addVariable("k", VarType.Real, Variability.Parameter, 0, 1.0);
    const xExpr = arena.addNameExpr("x");
    arena.addEquation(
      EqKind.Simple,
      arena.addDerExpr(xExpr),
      arena.addUnaryExpr(UnaryOp.Negate, arena.addBinaryExpr(BinOp.Mul, arena.addNameExpr("k"), xExpr)),
    );
    const decayMo = ["model Decay", "  parameter Real k = 1.0;", "  Real x(start = 1.0);", "end Decay;"].join("\n");
    const formReport = await UnifiedVerifier.verify(
      {
        uri: "file:///decay.mo",
        sourceText: decayMo,
        arena,
        uqConfig: {
          method: "form",
          randomVars: [{ name: "k", distribution: { type: "gaussian", mean: 1.0, stddev: 0.15 } }],
          requirements: [{ state: "x", operator: "<=", threshold: 0.35, maxProbability: 0.01 }],
          simulateOptions: { startTime: 0, stopTime: 1.0, step: 0.05 },
        },
      },
      { uq: true, all: false },
    );
    const formViolation = formReport.stages["uq"]?.violations?.[0];
    assertValidNonEmptySpan(formViolation?.location, "file:///decay.mo");
    assert.strictEqual(formViolation.location.line, 3);
    assert.strictEqual(formViolation.location.column, 8);
    assert.strictEqual(formViolation.location.endColumn, 9);
  });

  it("normalizes attachPolyglotDigitalThread diagnostic and conflict spans to be non-empty", () => {
    const baseReport = {
      timestamp: new Date().toISOString(),
      target: "file:///system.sysml",
      summary: {
        totalStages: 0,
        passedStages: 0,
        failedStages: 0,
        certifiedStages: 0,
        skippedStages: 0,
        totalViolations: 0,
        durationMs: 0,
        overallPassed: true,
      },
      stages: {},
    };

    const withArtifactDiag = UnifiedVerifier.attachPolyglotDigitalThread(structuredClone(baseReport), {
      scenarioId: "s1",
      scenarioTitle: "Scenario 1",
      domains: ["SysML2", "Modelica"],
      fileCount: 1,
      isSat: false,
      summaryText: "Mismatch",
      artifacts: [
        {
          uri: "file:///a.mo",
          diagnostics: [{ startLine: 4, startCol: 7, message: "Missing end span" }],
        },
      ],
    } as any);
    const diagLoc = withArtifactDiag.stages["polyglot_digital_thread"]?.violations?.[0]?.location;
    assertValidNonEmptySpan(diagLoc, "file:///a.mo");
    assert.deepStrictEqual(diagLoc, {
      uri: "file:///a.mo",
      line: 4,
      column: 7,
      endLine: 4,
      endColumn: 8,
    });

    const withConflict = UnifiedVerifier.attachPolyglotDigitalThread(structuredClone(baseReport), {
      scenarioId: "s2",
      scenarioTitle: "Scenario 2",
      domains: ["SysML2"],
      fileCount: 1,
      isSat: false,
      summaryText: "Theory conflict",
      conflicts: [{ explanation: "Incompatible bounds", culpritEntities: ["x"] }],
    } as any);
    const conflictLoc = withConflict.stages["polyglot_digital_thread"]?.violations?.[0]?.location;
    assertValidNonEmptySpan(conflictLoc, "file:///system.sysml");
  });
});
