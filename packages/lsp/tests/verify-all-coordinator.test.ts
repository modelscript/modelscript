// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  AbstractDomainOracle,
  ConstraintTheoryOracle,
  DimensionalTheoryOracle,
  FlowAlgebraOracle,
  OntologyTheoryOracle,
  SemanticTheoryCoordinator,
} from "@modelscript/runtime";
import assert from "node:assert";
import test from "node:test";
import { TextDocument } from "vscode-languageserver-textdocument";
import { registerAnalysisEndpoints } from "../src/handlers/analysisEndpoints.js";

test("LSP Analysis Endpoints: Semantic Theory Coordinator Integration in verifyAll", async (t) => {
  const handlers = new Map<string, (...args: any[]) => any>();
  const mockConnection: any = {
    onRequest: (method: string, handler: (...args: any[]) => any) => {
      handlers.set(method, handler);
    },
    console: {
      info: () => {},
      warn: () => {},
      error: () => {},
    },
  };

  const docUri = "file:///workspace/TestTheoryModel.mo";
  const sourceText = `model TestTheoryModel
  parameter Real x = 1.0;
  parameter Real y = 2.0;
equation
  der(x) = y;
end TestTheoryModel;`;

  const doc = TextDocument.create(docUri, "modelica", 1, sourceText);
  const coordinator = new SemanticTheoryCoordinator();
  coordinator.registerOracle(new OntologyTheoryOracle());
  coordinator.registerOracle(new ConstraintTheoryOracle());
  coordinator.registerOracle(new AbstractDomainOracle());
  coordinator.registerOracle(new DimensionalTheoryOracle());
  coordinator.registerOracle(new FlowAlgebraOracle());

  const mockContext: any = {
    connection: mockConnection,
    workspaceManager: {
      getDocument: () => doc,
      getQueryEngine: () => undefined,
      unifiedWorkspace: undefined,
      coordinator,
      getCoordinator: () => coordinator,
    },
    parserService: {
      sharedContext: undefined,
    },
  };

  registerAnalysisEndpoints(mockContext);

  await t.test("modelscript/verifyAll skips vacuous coordinator stages when zero assertions exist", async () => {
    const handler = handlers.get("modelscript/verifyAll");
    assert.ok(handler, "modelscript/verifyAll must be registered");

    const report = await handler({
      uri: docUri,
      options: {
        all: true,
      },
    });

    assert.ok(report, "Must return unified report");
    assert.ok(report.stages.theory_coordination, "Stages must contain theory_coordination");
    assert.strictEqual(report.stages.theory_coordination.passed, true);
    assert.strictEqual(report.stages.theory_coordination.skipped, true);
    assert.strictEqual(report.stages.theory_coordination.certified, false);

    assert.strictEqual(report.stages.taxonomy_bundles.skipped, true);
    assert.strictEqual(report.stages.parameter_constraints.skipped, true);
    assert.strictEqual(report.stages.abstract_domains.skipped, true);
    assert.strictEqual(report.stages.flow_algebra.skipped, true);
    assert.strictEqual(report.stages.unit_systems.skipped, true);
    assert.strictEqual(report.stages.decisions.skipped, true);
    assert.ok(report.stages.decisions.summary.includes("no decision tables detected"));
  });

  await t.test("modelscript/verifyAll activates only domain stages with asserted literals", async () => {
    const handler = handlers.get("modelscript/verifyAll");
    coordinator.assertLiteral({
      predicate: "isa",
      args: ["Resistor1", "TwoPinElement"],
      domain: "ontology",
    });
    coordinator.assertLiteral({
      predicate: "interval",
      args: ["R", 100, 2000],
      domain: "constraint",
    });

    const report = await handler({
      uri: docUri,
      options: { all: true },
    });

    assert.strictEqual(report.stages.theory_coordination.passed, true);
    assert.strictEqual(report.stages.theory_coordination.certified, true);
    assert.notStrictEqual(report.stages.theory_coordination.skipped, true);
    assert.ok(report.stages.theory_coordination.summary.includes("All theory oracles mutually satisfiable"));

    assert.strictEqual(report.stages.taxonomy_bundles.passed, true);
    assert.notStrictEqual(report.stages.taxonomy_bundles.skipped, true);

    assert.strictEqual(report.stages.parameter_constraints.passed, true);
    assert.notStrictEqual(report.stages.parameter_constraints.skipped, true);

    // Oracles with 0 asserted literals remain skipped rather than vacuously green
    assert.strictEqual(report.stages.flow_algebra.skipped, true);
    assert.strictEqual(report.stages.decisions.skipped, true);

    assert.strictEqual(report.summary.overallPassed, true);
    assert.ok(report.summary.passedStages >= 3);

    coordinator.reset();
  });

  await t.test(
    "modelscript/verifyAll isolates failing stage and reports conflict on oracle contradiction",
    async () => {
      const handler = handlers.get("modelscript/verifyAll");

      // Inject dimension conflict into workspace coordinator
      const coordinator = mockContext.workspaceManager.getCoordinator();
      coordinator.assertLiteral({
        predicate: "dimension",
        args: ["lengthVar", [1, 0, 0, 0, 0, 0, 0]],
        domain: "constraint",
      });
      coordinator.assertLiteral({
        predicate: "dimension",
        args: ["massVar", [0, 1, 0, 0, 0, 0, 0]],
        domain: "constraint",
      });
      coordinator.assertLiteral({
        predicate: "equal",
        args: ["lengthVar", "massVar"],
        domain: "constraint",
      });

      const report = await handler({
        uri: docUri,
        options: { all: true },
      });

      assert.strictEqual(report.summary.overallPassed, false);
      assert.strictEqual(report.stages.theory_coordination.passed, false);
      assert.strictEqual(report.stages.unit_systems.passed, false);
      assert.ok((report.stages.unit_systems.violations?.length ?? 0) > 0);
      assert.ok(report.stages.unit_systems.violations![0]!.message.includes("Dimensional Inconsistency"));

      // ConstraintTheoryOracle participated without contradicting itself; untouched oracles remain skipped
      assert.strictEqual(report.stages.parameter_constraints.passed, true);
      assert.strictEqual(report.stages.taxonomy_bundles.skipped, true);
      assert.strictEqual(report.stages.abstract_domains.skipped, true);
      assert.strictEqual(report.stages.flow_algebra.skipped, true);

      // Clean up coordinator
      coordinator.reset();
    },
  );

  await t.test(
    "modelscript/verifyAll gates overallPassed on WASM syntax and error-severity semantic diagnostics",
    async () => {
      const brokenHandlers = new Map<string, (...args: any[]) => any>();
      const brokenUri = "file:///workspace/BrokenSyntax.mo";
      const brokenDoc = TextDocument.create(brokenUri, "modelica", 1, "model BrokenSyntax\n  ERROR\nend BrokenSyntax;");
      registerAnalysisEndpoints({
        connection: {
          onRequest: (m: string, h: (...args: any[]) => any) => brokenHandlers.set(m, h),
          console: { info: () => {}, warn: () => {}, error: () => {} },
        },
        workspaceManager: {
          getDocument: () => brokenDoc,
          getQueryEngine: () => undefined,
          unifiedWorkspace: undefined,
          coordinator: new SemanticTheoryCoordinator(),
        },
        parserService: {
          sharedContext: undefined,
          getParser: () => ({
            parse: () => ({
              rootPtr: 1,
              rootNode: { id: 1, hasError: true },
              delete: () => {},
            }),
          }),
          getFacade: () => ({
            getDiagnostics: () => [
              { startOffset: 21, endOffset: 26, code: 1001, severity: 1, message: "Unexpected token 'ERROR'." },
            ],
          }),
        },
      } as any);

      const brokenVerify = brokenHandlers.get("modelscript/verifyAll")!;
      const brokenReport = await brokenVerify({ uri: brokenUri, options: { all: true } });

      assert.strictEqual(brokenReport.summary.overallPassed, false);
      assert.ok(brokenReport.stages.syntax_and_lints, "Must emit syntax_and_lints stage");
      assert.strictEqual(brokenReport.stages.syntax_and_lints.passed, false);
      assert.strictEqual(brokenReport.stages.syntax_and_lints.violations.length, 1);
      assert.strictEqual(brokenReport.stages.syntax_and_lints.violations[0].id, "M1001");
      assert.strictEqual(brokenReport.stages.syntax_and_lints.violations[0].location.line, 2);
    },
  );

  await t.test("modelscript/verifyAll supports SARIF, JUnit, CTRF, HTML, and DHF export formats", async () => {
    const handler = handlers.get("modelscript/verifyAll");

    // 1. SARIF format
    const sarifReport = await handler({
      uri: docUri,
      format: "sarif",
    });
    assert.ok(sarifReport.artifacts?.formattedOutput);
    const sarifJson = JSON.parse(sarifReport.artifacts.formattedOutput);
    assert.ok(sarifJson.$schema || sarifJson.version);
    assert.ok(Array.isArray(sarifJson.runs));

    // 2. JUnit format
    const junitReport = await handler({
      uri: docUri,
      format: "junit",
    });
    assert.ok(junitReport.artifacts?.formattedOutput);
    assert.ok(
      junitReport.artifacts.formattedOutput.includes("<testsuite") ||
        junitReport.artifacts.formattedOutput.includes("<?xml"),
    );

    // 3. CTRF format
    const ctrfReport = await handler({
      uri: docUri,
      format: "ctrf",
    });
    assert.ok(ctrfReport.artifacts?.formattedOutput);

    // 4. HTML format
    const htmlReport = await handler({
      uri: docUri,
      format: "html",
    });
    assert.ok(htmlReport.artifacts?.formattedOutput);
    assert.ok(htmlReport.artifacts.formattedOutput.includes("<!DOCTYPE html>"));

    // 5. DHF format
    const dhfReport = await handler({
      uri: docUri,
      format: "dhf",
    });
    assert.ok(dhfReport.artifacts?.formattedOutput);
    assert.ok(dhfReport.artifacts.formattedOutput.includes("ISO 26262"));
  });

  await t.test("modelscript/verifyAll extracts CandidateFilter Pareto fronts when trade study is enabled", async () => {
    const handler = handlers.get("modelscript/verifyAll");

    const mockCandidates = [
      { id: "variant_1", objectives: { mass: 10, cost: 100 }, tier1Passed: true, tier2Passed: true },
      { id: "variant_2", objectives: { mass: 20, cost: 50 }, tier1Passed: true, tier2Passed: true },
      { id: "variant_3", objectives: { mass: 30, cost: 120 }, tier1Passed: true, tier2Passed: true }, // Dominated by variant_1
    ];

    const report = await handler({
      uri: docUri,
      options: { tradeStudy: true },
      candidates: mockCandidates,
    });

    assert.ok(report.tradeStudy, "Must include tradeStudy field in report");
    assert.strictEqual(report.tradeStudy.candidatesCount, 3);
    assert.ok(report.tradeStudy.paretoFrontsCount >= 1);
    assert.ok(report.tradeStudy.topParetoFront.length >= 1);
  });

  await t.test(
    "modelscript/verifyAll publishes and clears M7101 structural DAE singularity diagnostics via LSP",
    async () => {
      const { Causality, DAEBuilder, EqKind, initBltWasm, StringInterner, Variability, VarType } =
        await import("@modelscript/runtime");
      const { ValidationService } = await import("../src/services/validation-service.js");
      const { DocumentManager } = await import("../src/services/document-manager.js");
      await initBltWasm();

      const verHandlers = new Map<string, (...args: any[]) => any>();
      const sentDiagnostics: Array<{ uri: string; diagnostics: any[] }> = [];
      const modelUri = "file:///workspace/OverConstrained.mo";
      let currentSource = `model OverConstrained
  Real x;
equation
  x = 1.0;
  x = 2.0;
end OverConstrained;`;
      let isOverConstrained = true;

      const mockConn: any = {
        onRequest: (m: string, h: (...args: any[]) => any) => verHandlers.set(m, h),
        sendDiagnostics: (p: { uri: string; diagnostics: any[] }) => sentDiagnostics.push(p),
        sendNotification: () => {},
        console: { info: () => {}, warn: () => {}, error: () => {}, log: () => {} },
      };

      const mockDocs: any = {
        get: (u: string) => (u === modelUri ? TextDocument.create(modelUri, "modelica", 1, currentSource) : undefined),
        all: () => [TextDocument.create(modelUri, "modelica", 1, currentSource)],
      };
      const docMgr = new DocumentManager(mockDocs, () => null as any);
      const wsMgr: any = {
        getDocument: (u: string) =>
          u === modelUri ? TextDocument.create(modelUri, "modelica", 1, currentSource) : undefined,
        getQueryEngine: () => undefined,
        unifiedWorkspace: undefined,
        coordinator: new SemanticTheoryCoordinator(),
      };
      const parserSvc: any = {
        sharedContext: {
          flattenArena: () => {
            const dae = new DAEBuilder(new StringInterner(), "OverConstrained");
            dae.addVariable("x", VarType.Real, Variability.Continuous, Causality.Local, 0.0);
            dae.addEquation(EqKind.Simple, dae.addNameExpr("x"), dae.addRealLiteral(1.0));
            if (isOverConstrained) {
              dae.addEquation(EqKind.Simple, dae.addNameExpr("x"), dae.addRealLiteral(2.0));
            }
            return dae;
          },
        },
      };
      const valSvc = new ValidationService(mockConn, docMgr, wsMgr, parserSvc);

      registerAnalysisEndpoints({
        connection: mockConn,
        documents: mockDocs,
        documentManager: docMgr,
        workspaceManager: wsMgr,
        parserService: parserSvc,
        validationService: valSvc,
      } as any);

      const verifyAll = verHandlers.get("modelscript/verifyAll")!;
      const failReport = await verifyAll({ uri: modelUri, options: { all: true } });

      const m7101Violation = failReport.stages.syntax_and_lints?.violations?.find(
        (v: any) => v.id === "M7101" || v.id === "M7102",
      );
      assert.ok(m7101Violation, "verifyAll should report M7101/M7102 violation");
      assert.ok(m7101Violation.location.line >= 4, "Violation should point to equation line");

      assert.equal(sentDiagnostics.length, 1);
      const published = sentDiagnostics[0]!.diagnostics;
      assert.equal(published.length, 1);
      assert.equal(published[0].source, "modelscript-verifier");
      assert.ok(published[0].code === "M7101" || published[0].code === "M7102");
      assert.ok(published[0].range.start.line >= 3);
      assert.ok(
        published[0].range.end.character > published[0].range.start.character,
        "Published diagnostic range must be non-empty",
      );

      // Fix the fault and re-verify: verifier diagnostics must be cleared
      isOverConstrained = false;
      currentSource = `model OverConstrained
  Real x;
equation
  x = 1.0;
end OverConstrained;`;
      await verifyAll({ uri: modelUri, options: { all: true } });
      assert.equal(sentDiagnostics.length, 2);
      assert.deepEqual(sentDiagnostics[1]!.diagnostics, []);
    },
  );
});
