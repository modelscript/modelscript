// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  ConstraintTheoryOracle,
  DigitalThreadHypergraph,
  SemanticTheoryCoordinator,
  ThreadDomain,
} from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { UnifiedVerifier, type VerificationInputContext } from "../src/verification/unified-verifier.js";

describe("UnifiedVerifier", () => {
  it("should thread cancellationToken through UnifiedVerifier.verify", async () => {
    const coordinator = new SemanticTheoryCoordinator();
    coordinator.registerOracle(new ConstraintTheoryOracle());

    const token = { isCancellationRequested: true };
    const report = await UnifiedVerifier.verify(
      {
        sourceText: "model Test end Test;",
        coordinator,
      },
      {
        theoryCoordinator: true,
        cancellationToken: token,
      },
    );

    assert.strictEqual(report.summary.overallPassed, false);
    assert.strictEqual(report.stages["theory_coordination"]?.passed, false);
    assert.ok(report.stages["theory_coordination"]?.summary.includes("cancelled by client token"));
  });

  it("should reuse existing hypergraph thread slot in UnifiedVerifier.verify", async () => {
    const hg = new DigitalThreadHypergraph();
    const s0 = hg.createThread(101);
    hg.bindDomainNode(s0, ThreadDomain.SysML2, 2001);
    assert.strictEqual(hg.getThreadCount(), 1);

    await UnifiedVerifier.verify(
      {
        sourceText: "package P {}",
        hypergraph: hg,
      },
      { updateHypergraph: true, all: false },
    );
    assert.strictEqual(hg.getThreadCount(), 1, "syncDigitalThread must reuse existing thread slot when present");
  });

  it("emits standard compliance rules, clauses, margins, and methods across SARIF, CTRF, HTML, and DHF reports", () => {
    const sampleReport = {
      timestamp: "2026-11-15T00:00:00.000Z",
      target: "VesselSeparator.mo",
      summary: {
        totalStages: 1,
        passedStages: 0,
        failedStages: 1,
        certifiedStages: 0,
        skippedStages: 0,
        totalViolations: 1,
        durationMs: 12.5,
        overallPassed: false,
      },
      stages: {
        flowpipes: {
          stage: "flowpipes",
          name: "DAE Interval Reachability",
          passed: false,
          durationMs: 12.5,
          summary: "1 ASME BPVC VIII-1 violation",
          violations: [
            {
              stage: "flowpipes",
              severity: "error" as const,
              message: "Shell thickness 12.0 mm violates UG-27(c)(1) minimum 17.28 mm.",
              standard: "ASME BPVC VIII-1",
              clauseId: "UG-27(c)(1)",
              margin: -5.28,
              verificationMethod: "formal-interval",
            },
          ],
        },
      },
    };

    const sarif = JSON.parse(UnifiedVerifier.formatSarif(sampleReport as any));
    assert.strictEqual(sarif.runs[0].results[0].ruleId, "ASME-BPVC-VIII-1:UG-27(c)(1)");
    assert.strictEqual(sarif.runs[0].results[0].properties.standard, "ASME BPVC VIII-1");
    assert.strictEqual(sarif.runs[0].results[0].properties.clauseId, "UG-27(c)(1)");
    assert.strictEqual(sarif.runs[0].results[0].properties.margin, -5.28);
    assert.strictEqual(sarif.runs[0].results[0].properties.verificationMethod, "formal-interval");

    const ctrf = UnifiedVerifier.formatCtrf(sampleReport as any);
    assert.strictEqual(ctrf.report.results.tests[0]?.extra?.["standardClause"], "ASME BPVC VIII-1 UG-27(c)(1)");
    assert.strictEqual(ctrf.report.results.tests[0]?.extra?.["margin"], -5.28);
    assert.strictEqual(ctrf.report.results.tests[0]?.extra?.["verificationMethod"], "formal-interval");

    const html = UnifiedVerifier.formatHtml(sampleReport as any);
    assert.ok(html.includes("ASME BPVC VIII-1 UG-27(c)(1)"));
    assert.ok(html.includes("-5.2800"));
    assert.ok(html.includes("[formal-interval]"));

    const dhf = UnifiedVerifier.formatDhf(sampleReport as any);
    assert.ok(dhf.includes("ASME BPVC VIII-1 UG-27(c)(1)"));
    assert.ok(dhf.includes("Margin: -5.2800"));
  });

  it("should forward Stage 0 contracted state space to downstream stages in UnifiedVerifier", async () => {
    const coordinator = new SemanticTheoryCoordinator();
    const constraints = new ConstraintTheoryOracle();
    coordinator.registerOracle(constraints);

    coordinator.assertLiteral({
      predicate: "interval",
      args: ["pos_x", 10, 20],
      domain: "constraint",
    });

    const ctx: VerificationInputContext = {
      uri: "file:///model/system.mo",
      coordinator,
    };

    const report = await UnifiedVerifier.verify(ctx, {
      theoryCoordinator: true,
      all: false,
    });

    assert.ok(report.stages.theory_coordination, "Theory coordination stage should be present");
    assert.equal(report.stages.theory_coordination.passed, true);
    assert.notEqual(report.stages.theory_coordination.skipped, true);
    assert.ok(report.stages.parameter_constraints, "Parameter constraints stage should be present");
    assert.equal(report.stages.parameter_constraints.passed, true);
    assert.notEqual(report.stages.parameter_constraints.skipped, true);
    assert.equal(report.stages.taxonomy_bundles?.skipped, true, "Untouched ontology oracle should be skipped");

    assert.ok(ctx.contractedStateSpace, "Contracted state space should be forwarded into context");
    assert.ok(ctx.contractedStateSpace!.has("pos_x"), "pos_x should be in contracted state space");
    const bounds = ctx.contractedStateSpace!.get("pos_x");
    assert.equal(bounds?.[0], 10);
    assert.equal(bounds?.[1], 20);
  });

  it("should run Stage 3 contracts without skipping and detect unrefined SysML v2 contracts", async () => {
    const unrefinedSysml = `
      package UnrefinedSystem {
        part def Motor {
          assert constraint { speed <= 90; }
        }
        requirement def SystemSpeedReq {
          subject s : Powertrain;
          assume constraint { ambientTemp >= -10; }
          require constraint { speed >= 150; }
        }
        part def Powertrain {
          part motor : Motor;
        }
      }
    `;

    const failReport = await UnifiedVerifier.verify(
      { uri: "file:///model/unrefined.sysml", sourceText: unrefinedSysml },
      { contracts: true, all: false },
    );

    const stage3Fail = failReport.stages["contracts"];
    assert.ok(stage3Fail, "Stage 3 contracts must be present");
    assert.notStrictEqual(stage3Fail.skipped, true, "Stage 3 must NOT be skipped");
    assert.strictEqual(stage3Fail.passed, false, "Unrefined system contract must fail Stage 3");
    assert.ok((stage3Fail.violations?.length ?? 0) > 0, "Stage 3 must report contract violation(s)");
    assert.strictEqual(stage3Fail.violations?.[0]?.id, "MSC-VERIFY-CONTRACT-VIOLATION");

    const refinedSysml = `
      package RefinedSystem {
        part def Motor {}
        requirement def MotorReq {
          subject m : Motor;
          assume constraint { ambientTemp >= -20; }
          require constraint { speed >= 160; }
        }
        requirement def SystemReq {
          subject s : Powertrain;
          assume constraint { ambientTemp >= -10; }
          require constraint { speed >= 150; }
        }
        part def Powertrain {
          part motor : Motor;
        }
      }
    `;

    const passReport = await UnifiedVerifier.verify(
      { uri: "file:///model/refined.sysml", sourceText: refinedSysml },
      { contracts: true, all: false },
    );

    const stage3Pass = passReport.stages["contracts"];
    assert.ok(stage3Pass, "Stage 3 contracts must be present");
    assert.notStrictEqual(stage3Pass.skipped, true, "Stage 3 must NOT be skipped");
    assert.strictEqual(stage3Pass.passed, true, "Refined system contract must pass Stage 3");
    assert.strictEqual(stage3Pass.certified, true);
  });

  it("should run Stage 4 on StateDefinition and ActionDefinition and detect state nondeterminism", async () => {
    const nondetStateSysml = `
      package StateMachinePkg {
        attribute x : Real;
        state def ControllerSM {
          state Idle;
          state Active;
          state Fault;
          transition t1 first Idle if x >= 0 then Active;
          transition t2 first Idle if x <= 10 then Fault;
        }
      }
    `;

    const smReport = await UnifiedVerifier.verify(
      { uri: "file:///model/sm.sysml", sourceText: nondetStateSysml },
      { stateMachines: true, all: false },
    );

    const stage4 = smReport.stages["stateMachines"];
    assert.ok(stage4, "Stage 4 stateMachines must be present");
    assert.notStrictEqual(stage4.skipped, true, "Stage 4 must NOT be skipped for StateDefinition");
    assert.strictEqual(stage4.passed, false, "Nondeterministic StateDefinition must fail Stage 4");
    assert.ok(
      stage4.violations?.some((v) => v.id === "MSC-VERIFY-STATE-NONDETERMINISM"),
      "Stage 4 must emit MSC-VERIFY-STATE-NONDETERMINISM",
    );

    // Also verify QueryDB path with real SysML2 QueryDB for ActionDefinition soundness (reading res.diagnostics)
    const sysmlPkg = ["@modelscript", "sysml2"].join("/");
    const sysml = (await import(sysmlPkg)) as {
      getSysmlParser: () => { parse: (src: string) => { rootNode: unknown } | null } | null;
      createSysML2WorkspaceIndex: () => {
        register: (uri: string, getRoot: () => unknown, src: string) => void;
        getIndex: (opts: { eager: boolean }) => unknown;
      };
      createSysML2QueryEngine: (
        index: unknown,
        tree: unknown,
      ) => {
        toQueryDB: () => VerificationInputContext["queryDB"];
      };
    };
    const brokenActionSrc = `
      action def BrokenAction {
        out item y : Real;
        decide d;
        action a1;
        action a2;
        join j;
        first d if y > 0 then a1;
        first d else then a2;
        first a1 then j;
        first a2 then j;
      }
    `;
    const parser = sysml.getSysmlParser()!;
    const tree = parser.parse(brokenActionSrc)!;
    const ws = sysml.createSysML2WorkspaceIndex();
    ws.register("file:///model/action.sysml", () => tree.rootNode as any, brokenActionSrc);
    const qe = sysml.createSysML2QueryEngine(ws.getIndex({ eager: true }), tree);
    const realQueryDB = qe.toQueryDB();

    const actReport = await UnifiedVerifier.verify(
      { uri: "file:///model/action.sysml", queryDB: realQueryDB },
      { stateMachines: true, all: false },
    );
    const stage4Act = actReport.stages["stateMachines"];
    assert.ok(stage4Act, "Stage 4 should run on QueryDB ActionDefinition");
    assert.notStrictEqual(stage4Act.skipped, true);
    assert.strictEqual(stage4Act.passed, false);
    assert.ok((stage4Act.violations?.length ?? 0) > 0);
  });

  it("should read unhandledScenarioBox and overlappingBranches in Stage 1/2 decisions", async () => {
    const decisionSysml = `
      action def DecisionBug {
        in item x : Real;
        decide d;
        action low;
        action mid;
        first d if x <= 10 then low;
        first d if x >= 5 && x <= 20 then mid;
      }
    `;

    const report = await UnifiedVerifier.verify(
      { uri: "file:///model/decisions.sysml", sourceText: decisionSysml },
      { decisions: true, all: false },
    );

    const decStage = report.stages["decisions"];
    assert.ok(decStage);
    assert.notStrictEqual(decStage.skipped, true);
    assert.strictEqual(decStage.passed, false);
    const gapViolation = decStage.violations?.find((v) => v.id === "MSC-VERIFY-DECISION-GAP");
    const overlapViolation = decStage.violations?.find((v) => v.id === "MSC-VERIFY-DECISION-OVERLAP");
    assert.ok(gapViolation?.witness, "Gap violation must attach unhandledScenarioBox witness");
    assert.ok(overlapViolation?.witness, "Overlap violation must attach overlappingBranches witness");
  });
});
