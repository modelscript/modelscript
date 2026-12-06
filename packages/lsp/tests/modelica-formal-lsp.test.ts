// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import test from "node:test";
import { DiagnosticSeverity } from "vscode-languageserver";
import { TextDocument } from "vscode-languageserver-textdocument";
import { registerCodeLensProvider } from "../src/providers/codeLensProvider.js";
import { registerHoverProvider } from "../src/providers/hoverProvider.js";
import { registerBuiltinLanguagePlugins } from "../src/registry/builtin-plugins.js";
import { ValidationService } from "../src/services/validation-service.js";

let builtinsRegistered = false;
function ensureBuiltinsRegistered() {
  if (builtinsRegistered) return;
  builtinsRegistered = true;
  registerBuiltinLanguagePlugins({
    workspaceManager: {
      getWorkspaceIndex: () => ({}),
      setWorkspaceIndex: () => {},
      getQueryEngine: () => null,
      setQueryEngine: () => {},
      unifiedWorkspace: { registerWorkspace: () => {} },
    } as any,
    parserService: { getParser: () => null, getFacade: () => null } as any,
    connection: { console: { info() {}, log() {}, warn() {}, error() {} } } as any,
  });
}

test("LSP Formal Verification: Sound 4-Color Diagnostics, CodeLens, and Hovers", async (t) => {
  ensureBuiltinsRegistered();
  const modelicaUri = "file:///workspace/FormalControl.mo";
  const modelicaContent = `
package FormalControl
  function safeFilter
    input Real u;
    output Real y;
  algorithm
    y := u * 2.0;
  end safeFilter;

  function dangerousDivision
    input Real x;
    output Real y;
  algorithm
    y := 100.0 / 0.0;
  end dangerousDivision;

  function unprovenSqrt
    input Real s;
    output Real r;
  algorithm
    r := sqrt(s);
  end unprovenSqrt;
end FormalControl;
`;

  const doc = TextDocument.create(modelicaUri, "modelica", 1, modelicaContent);

  const mockConnection: any = {
    console: { log: () => {}, error: () => {}, warn: () => {}, info: () => {} },
    sendDiagnostics: () => {},
    sendNotification: () => {},
    onRequest: () => {},
    onHover: () => {},
  };

  const mockDocManager: any = {
    documents: new Map([[modelicaUri, doc]]),
    documentTrees: new Map(),
  };

  const mockWorkspaceManager: any = {
    getQueryEngine: () => undefined,
    unifiedWorkspace: {
      owl2Store: {
        getAxioms: () => [],
        setAxioms: () => {},
      },
    },
    getWorkspaceIndex: () => ({
      getFileIndex: (uri: string) => {
        if (uri === modelicaUri) {
          return {
            symbols: new Map([
              [
                1,
                {
                  id: 1,
                  name: "safeFilter",
                  classKind: "function",
                  selectionRange: { start: { line: 2, character: 11 }, end: { line: 2, character: 21 } },
                },
              ],
              [
                2,
                {
                  id: 2,
                  name: "dangerousDivision",
                  classKind: "function",
                  selectionRange: { start: { line: 9, character: 11 }, end: { line: 9, character: 28 } },
                },
              ],
              [
                3,
                {
                  id: 3,
                  name: "unprovenSqrt",
                  classKind: "function",
                  selectionRange: { start: { line: 16, character: 11 }, end: { line: 16, character: 23 } },
                },
              ],
            ]),
          };
        }
        return undefined;
      },
    }),
  };

  const mockParserService: any = {};

  const validationService = new ValidationService(
    mockConnection,
    mockDocManager,
    mockWorkspaceManager,
    mockParserService,
  );

  await t.test("should run abstract interpretation and emit Red/Orange 4-color LSP diagnostics", async () => {
    const diagnostics: any[] = [];
    await validationService.postValidateModelicaAbstractInterpretation(modelicaUri, doc, diagnostics);

    assert.ok(diagnostics.length >= 2, `Expected at least 2 diagnostics, got ${diagnostics.length}`);

    // 1. Red Error for dangerousDivision: division by zero
    const divError = diagnostics.find((d) => d.severity === DiagnosticSeverity.Error && d.code === "division_by_zero");
    assert.ok(divError, "Must emit DiagnosticSeverity.Error for definite division by zero");
    assert.strictEqual(divError.source, "modelscript-prover");
    assert.ok(divError.message.includes("[Formal Proof Defect]"));

    // 2. Orange Warning for unprovenSqrt: potential sqrt domain violation
    const sqrtWarning = diagnostics.find((d) => d.severity === DiagnosticSeverity.Warning && d.code === "math_domain");
    assert.ok(sqrtWarning, "Must emit DiagnosticSeverity.Warning for unproven sqrt domain");
    assert.strictEqual(sqrtWarning.source, "modelscript-prover");
    assert.ok(sqrtWarning.message.includes("[Formal Proof Unproven]"));

    // 3. Check cached proof results for all 3 functions
    const proofMap = validationService.modelicaProofResultsByUri.get(modelicaUri);
    assert.ok(proofMap, "Must cache proofMap in validationService");
    assert.strictEqual(proofMap.get("safeFilter")?.isCertifiedSafe, true);
    assert.strictEqual(proofMap.get("dangerousDivision")?.isCertifiedSafe, false);
    assert.strictEqual(proofMap.get("unprovenSqrt")?.isCertifiedSafe, false);
  });

  await t.test("should generate formal verification CodeLens proof badges for verified and defective functions", () => {
    let codeLensHandler: any = null;
    const codeLensConnection: any = {
      onRequest: (method: string, handler: any) => {
        if (method === "textDocument/codeLens") {
          codeLensHandler = handler;
        }
      },
    };

    const mockContext: any = {
      connection: codeLensConnection,
      documents: { get: (uri: string) => (uri === modelicaUri ? doc : undefined) },
      workspaceManager: mockWorkspaceManager,
      validationService,
    };

    registerCodeLensProvider(mockContext);
    assert.ok(codeLensHandler, "CodeLens handler must be registered");

    // In default ('stable' / 'problemsOnly') mode, only defective/unproven functions get badges
    const defaultLenses = codeLensHandler({ textDocument: { uri: modelicaUri } });
    assert.strictEqual(
      defaultLenses.find((l: any) => l.command.title.includes("Formally Verified")),
      undefined,
      "Default problemsOnly mode must suppress healthy '✓ Formally Verified' badge on safeFilter",
    );
    assert.ok(
      defaultLenses.find((l: any) => l.command.title.includes("Formal Defect")),
      "Default problemsOnly mode must still surface '✗ Formal Defect' on dangerousDivision",
    );

    // In 'preview' channel / verification: 'all', all proof badges are shown
    mockContext.settings = {
      features: { channel: "preview" },
      codeLens: { verification: "all" },
    };

    const lenses = codeLensHandler({ textDocument: { uri: modelicaUri } });
    assert.ok(lenses.length >= 3, `Expected at least 3 lenses, got ${lenses.length}`);

    // 1. safeFilter: 100% Proven Safe Green badge
    const safeLens = lenses.find((l: any) => l.command.title.includes("Formally Verified"));
    assert.ok(safeLens, "Must have '✓ Formally Verified' badge for safeFilter");
    assert.strictEqual(safeLens.command.command, "modelscript.showProofDetails");
    assert.strictEqual(safeLens.command.arguments[1], "safeFilter");

    // 2. dangerousDivision: Formal Defect Red badge
    const defectLens = lenses.find((l: any) => l.command.title.includes("Formal Defect"));
    assert.ok(defectLens, "Must have '✗ Formal Defect' badge for dangerousDivision");
    assert.strictEqual(defectLens.command.arguments[1], "dangerousDivision");

    // 3. unprovenSqrt: Formal Proof Unproven Orange badge
    const unprovenLens = lenses.find((l: any) => l.command.title.includes("unproven condition"));
    assert.ok(unprovenLens, "Must have '⚠ Formal Proof' badge for unprovenSqrt");
    assert.strictEqual(unprovenLens.command.arguments[1], "unprovenSqrt");
  });

  await t.test("should generate CodeLens using CST parse tree when documentManager has cached tree", () => {
    let codeLensHandler: any = null;
    const codeLensConnection: any = {
      onRequest: (method: string, handler: any) => {
        if (method === "textDocument/codeLens") {
          codeLensHandler = handler;
        }
      },
    };

    const mockCstTree = {
      rootNode: {
        type: "stored_definition",
        children: [
          {
            type: "class_definition",
            children: [
              { type: "class_prefixes", text: "function", startPosition: { row: 14, column: 2 } },
              { type: "identifier", text: "safeFilter", startPosition: { row: 14, column: 11 } },
            ],
          },
          {
            type: "class_definition",
            children: [
              { type: "class_prefixes", text: "function", startPosition: { row: 21, column: 2 } },
              { type: "identifier", text: "dangerousDivision", startPosition: { row: 21, column: 11 } },
            ],
          },
        ],
      },
    };

    const mockContext: any = {
      connection: codeLensConnection,
      documents: { get: (uri: string) => (uri === modelicaUri ? doc : undefined) },
      documentManager: {
        getDocumentTree: (uri: string) => (uri === modelicaUri ? mockCstTree : null),
        documentTrees: new Map([[modelicaUri, mockCstTree]]),
      },
      workspaceManager: mockWorkspaceManager,
      validationService,
      settings: {
        features: { channel: "preview" },
        codeLens: { verification: "all" },
      },
    };

    registerCodeLensProvider(mockContext);
    assert.ok(codeLensHandler, "CodeLens handler must be registered");

    const lenses = codeLensHandler({ textDocument: { uri: modelicaUri } });
    assert.ok(lenses.length >= 2, `Expected at least 2 lenses via CST, got ${lenses.length}`);
    const safeLens = lenses.find((l: any) => l.command?.arguments?.[1] === "safeFilter");
    assert.ok(safeLens, "Must resolve safeFilter via CST");
    assert.strictEqual(safeLens.range.start.line, 14);
    assert.strictEqual(safeLens.range.start.character, 11);
  });

  await t.test("should display formal interval invariants on variable hover", async () => {
    let hoverHandler: any = null;
    const hoverConnection: any = {
      onHover: (handler: any) => {
        hoverHandler = handler;
      },
    };

    const mockDocs: any = {
      get: (uri: string) => (uri === modelicaUri ? doc : undefined),
    };

    // Mock bridge with hover definition
    const mockBridge: any = {
      hover: () => ({
        contents: "```modelica\nReal u\n```",
        range: { start: { line: 3, character: 15 }, end: { line: 3, character: 16 } },
      }),
    };
    validationService.documentLSPBridges.set(modelicaUri, mockBridge);

    registerHoverProvider(hoverConnection, mockDocs, validationService);
    assert.ok(hoverHandler, "Hover handler must be registered");

    // Hover on 'u' at line 6 (inside safeFilter algorithm: y := u * 2.0;)
    const hoverPos = doc.positionAt(modelicaContent.indexOf("u * 2.0"));
    const hoverResult = await hoverHandler({
      textDocument: { uri: modelicaUri },
      position: hoverPos,
    });

    assert.ok(hoverResult, "Must return hover result");
    assert.ok(
      hoverResult.contents.value.includes("Formal Invariant") || hoverResult.contents.value.includes("Real u"),
      "Hover must display variable documentation and formal invariant context",
    );
  });

  await t.test("should display accurate [1, 10] formal invariant for loop variable", async () => {
    const loopUri = "file:///workspace/BouncingBall.mo";
    const loopContent = `model BouncingBall
algorithm
  for i in 1:10 loop
  end for;
end BouncingBall;
`;

    const loopDoc = TextDocument.create(loopUri, "modelica", 1, loopContent);
    mockDocManager.documents.set(loopUri, loopDoc);

    const diags: any[] = [];
    await validationService.postValidateModelicaAbstractInterpretation(loopUri, loopDoc, diags);

    let loopHoverHandler: any = null;
    const hoverConn: any = {
      onHover: (h: any) => {
        loopHoverHandler = h;
      },
    };
    const loopMockDocs: any = {
      get: (uri: string) => (uri === loopUri ? loopDoc : undefined),
    };
    const loopMockBridge: any = {
      hover: () => ({
        contents: "```modelica\nInteger i\n```",
        range: { start: { line: 2, character: 6 }, end: { line: 2, character: 7 } },
      }),
    };
    validationService.documentLSPBridges.set(loopUri, loopMockBridge);
    registerHoverProvider(hoverConn, loopMockDocs, validationService);

    const loopHoverPos = loopDoc.positionAt(loopContent.indexOf("for i in 1:10 loop") + 4);
    const loopHoverResult = await loopHoverHandler({
      textDocument: { uri: loopUri },
      position: loopHoverPos,
    });

    assert.ok(loopHoverResult, "Must return hover result for loop variable");
    assert.ok(
      loopHoverResult.contents.value.includes("i ∈ [1, 10]"),
      `Hover must display 'i ∈ [1, 10]' invariant, got: ${loopHoverResult.contents.value}`,
    );
  });

  await t.test(
    "should verify continuous DAE equations, emitting Red diagnostics and CodeLens proof badges",
    async () => {
      const daeUri = "file:///workspace/DaeModel.mo";
      const daeContent = `
package DaeModel
  model SafeCircuit
    Real V(start = 10.0);
    Real R(start = 2.0);
    Real I;
  equation
    I = V / R;
  end SafeCircuit;

  model SingularCircuit
    Real V(start = 10.0);
    Real R(start = 0.0);
    Real I;
  equation
    I = V / 0.0;
  end SingularCircuit;
end DaeModel;
`;

      const daeDoc = TextDocument.create(daeUri, "modelica", 1, daeContent);
      mockDocManager.documents.set(daeUri, daeDoc);
      validationService.daeVerificationBudgetMs = 10000;

      const { DAEBuilder, VarType, Variability, BinOp, EqKind } = await import("@modelscript/runtime");
      const safeStart = daeContent.indexOf("model SafeCircuit");
      const singStart = daeContent.indexOf("model SingularCircuit");
      (validationService as any).listModelicaClassesForUri = () => [
        { name: "SafeCircuit", symbolId: 10, startOffset: safeStart, endOffset: singStart },
        { name: "SingularCircuit", symbolId: 11, startOffset: singStart, endOffset: daeContent.length },
      ];
      (validationService as any).flattenModelicaClassForVerification = (name: string) => {
        const arena: any = new DAEBuilder();
        const v = arena.addVariable("V", VarType.Real, Variability.Parameter);
        const r = arena.addVariable("R", VarType.Real, Variability.Parameter);
        arena.addVariable("I", VarType.Real, Variability.Continuous);
        const denom = name === "SafeCircuit" ? arena.addNameExpr("R") : arena.addRealLiteral(0.0);
        if (name === "SafeCircuit") {
          arena.setVarAttr(v, "min", arena.addRealLiteral(8.0));
          arena.setVarAttr(v, "max", arena.addRealLiteral(12.0));
          arena.setVarAttr(r, "min", arena.addRealLiteral(2.0));
          arena.setVarAttr(r, "max", arena.addRealLiteral(4.0));
        } else {
          arena.setVarAttr(v, "min", arena.addRealLiteral(8.0));
          arena.setVarAttr(v, "max", arena.addRealLiteral(12.0));
        }
        const rhs = arena.addBinaryExpr(BinOp.Div, arena.addNameExpr("V"), denom);
        arena.addEquation(EqKind.Simple, arena.addNameExpr("I"), rhs);
        return arena;
      };

      const diagnostics: any[] = [];
      await validationService.postValidateModelicaDaeReachability(daeUri, daeDoc, diagnostics);

      assert.ok(diagnostics.length >= 1, `Expected at least 1 DAE diagnostic, got ${diagnostics.length}`);

      // Check Definite Error diagnostic for SingularCircuit
      const divZeroDiag = diagnostics.find((d) => d.severity === DiagnosticSeverity.Error && d.code === "div_by_zero");
      assert.ok(divZeroDiag, "Must emit DiagnosticSeverity.Error for definite division by zero in equation");
      assert.strictEqual(divZeroDiag.source, "modelscript-dae-verifier");
      assert.ok(divZeroDiag.message.includes("[DAE Formal Defect]"));

      // Check CodeLens badges
      const daeWorkspaceManager: any = {
        getQueryEngine: () => undefined,
        getWorkspaceIndex: () => ({
          getFileIndex: (uri: string) => {
            if (uri === daeUri) {
              return {
                symbols: new Map([
                  [
                    10,
                    {
                      id: 10,
                      name: "SafeCircuit",
                      classKind: "model",
                      selectionRange: { start: { line: 2, character: 8 }, end: { line: 2, character: 19 } },
                    },
                  ],
                  [
                    11,
                    {
                      id: 11,
                      name: "SingularCircuit",
                      classKind: "model",
                      selectionRange: { start: { line: 9, character: 8 }, end: { line: 9, character: 23 } },
                    },
                  ],
                ]),
              };
            }
            return undefined;
          },
        }),
      };

      let codeLensHandler: any = null;
      const codeLensConnection: any = {
        onRequest: (method: string, handler: any) => {
          if (method === "textDocument/codeLens") {
            codeLensHandler = handler;
          }
        },
      };

      const mockDaeContext: any = {
        connection: codeLensConnection,
        documents: { get: (uri: string) => (uri === daeUri ? daeDoc : undefined) },
        workspaceManager: daeWorkspaceManager,
        validationService,
        settings: {
          features: { channel: "preview" },
          codeLens: { verification: "all" },
        },
      };

      registerCodeLensProvider(mockDaeContext);
      const lenses = codeLensHandler({ textDocument: { uri: daeUri } });

      const safeLens = lenses.find((l: any) => l.command.title.includes("no singularities"));
      assert.ok(safeLens, "Must have '✓ DAE: no singularities' badge for SafeCircuit");
      assert.strictEqual(safeLens.command.arguments[1], "SafeCircuit");

      const defectLens = lenses.find((l: any) => l.command.title.includes("DAE Defect"));
      assert.ok(defectLens, "Must have '✗ DAE Defect' badge for SingularCircuit");
      assert.strictEqual(defectLens.command.arguments[1], "SingularCircuit");

      // Check Variable Hover for SafeCircuit
      let hoverHandler: any = null;
      const hoverConn: any = {
        onHover: (h: any) => {
          hoverHandler = h;
        },
      };
      const mockHoverBridge: any = {
        hover: () => ({
          contents: "```modelica\nReal V\n```",
          range: { start: { line: 3, character: 9 }, end: { line: 3, character: 10 } },
        }),
      };
      validationService.documentLSPBridges.set(daeUri, mockHoverBridge);
      const daeMockDocs: any = {
        get: (uri: string) => (uri === daeUri ? daeDoc : undefined),
      };
      registerHoverProvider(hoverConn, daeMockDocs, validationService);

      const vHoverPos = daeDoc.positionAt(daeContent.indexOf("Real V(") + 5);
      const hoverRes = await hoverHandler({
        textDocument: { uri: daeUri },
        position: vHoverPos,
      });

      assert.ok(hoverRes, "Must return hover result for variable V");
      assert.ok(
        hoverRes.contents.value.includes("DAE Reachability Invariant"),
        `Hover must display DAE reachability invariant, got: ${hoverRes.contents.value}`,
      );
    },
  );

  await t.test(
    "should accurately detect array out of bounds in for loop and position CodeLens above loop without repeating",
    async () => {
      const testUri = "file:///workspace/test.mo";
      const testContent = `model X
  Real x[5];
algorithm
  for i in 1:10 loop
    x[i] := i;
  end for;
end X;
`;
      const testDoc = TextDocument.create(testUri, "modelica", 1, testContent);

      const diagnostics: any[] = [];
      await validationService.postValidateModelicaAbstractInterpretation(testUri, testDoc, diagnostics);

      // 1. Proof must NOT be certified safe
      const proofMap = validationService.modelicaProofResultsByUri.get(testUri);
      assert.ok(proofMap, "Must have proofMap for testUri");
      const proofX = proofMap.get("X");
      assert.ok(proofX, "Must have proof result for X");
      assert.strictEqual(proofX.isCertifiedSafe, false, "Must not certify unsafe model as safe");

      // 2. Must emit an array out of bounds diagnostic
      const oobDiag = diagnostics.find((d) => d.code === "array_out_of_bounds");
      assert.ok(oobDiag, "Must emit diagnostic for array_out_of_bounds");
      assert.ok(oobDiag.message.includes("Array element assignment 'x[i] := i'"));

      // 3. Test CodeLens generation with simulated cross-file symbol collision
      let codeLensHandler: any = null;
      const testConn: any = {
        onRequest: (method: string, h: any) => {
          if (method === "textDocument/codeLens") codeLensHandler = h;
        },
      };

      const testWorkspaceManager: any = {
        getWorkspaceIndex: (lang: string) => {
          if (lang === "modelica") {
            return {
              getFileIndex: (_u: string) => ({
                symbols: new Map([
                  // Symbol in current file
                  [
                    1,
                    {
                      id: 1,
                      name: "X",
                      kind: "Class",
                      startOffset: 0,
                      startOffset: 0,
                      resourceId: testUri,
                    },
                  ],
                  // Foreign symbols from other workspace files also named "X"
                  [
                    2,
                    {
                      id: 2,
                      name: "X",
                      kind: "Class",
                      startOffset: 850,
                      startOffset: 850,
                      resourceId: "file:///other/TestArrayUnknown.mo",
                    },
                  ],
                  [
                    3,
                    {
                      id: 3,
                      name: "X",
                      kind: "Class",
                      startOffset: 1200,
                      startOffset: 1200,
                      resourceId: "file:///other/ClassMod6.mo",
                    },
                  ],
                ]),
              }),
            };
          }
          return undefined;
        },
      };

      const testContext: any = {
        connection: testConn,
        documents: { get: (uri: string) => (uri === testUri ? testDoc : undefined) },
        workspaceManager: testWorkspaceManager,
        validationService,
      };

      registerCodeLensProvider(testContext);
      const lenses = codeLensHandler({ textDocument: { uri: testUri } });

      // Check model-level lens
      const modelProofLens = lenses.find(
        (l: any) => l.range.start.line === 0 && l.command.title.includes("Formal Proof"),
      );
      assert.ok(modelProofLens, "Must have Formal Proof badge on model X (line 0)");
      assert.ok(
        !modelProofLens.command.title.includes("100% Proven Safe"),
        "Model lens must not claim 100% Proven Safe",
      );
      assert.ok(
        modelProofLens.command.title.includes("array out of bounds"),
        "Model lens must identify array out of bounds",
      );

      // Check loop-level lens above 'for i in 1:10 loop' (line 3)
      const loopLens = lenses.find(
        (l: any) => l.range.start.line === 3 && l.command.title.includes("Array index out of bounds"),
      );
      assert.ok(loopLens, "Must place formal proof lens directly above the for loop (line 3)");

      // Crucial: check that NO duplicate lenses are placed on line 6 (end X;)
      const endLineLenses = lenses.filter((l: any) => l.range.start.line === 6);
      assert.strictEqual(
        endLineLenses.length,
        0,
        `Expected 0 duplicate lenses on line 6 (end X;), but got ${endLineLenses.length}`,
      );
    },
  );

  await t.test(
    "should not report false singular algebraic loop for coupled continuous ODE state equations (PressureInterlock)",
    async () => {
      const daeUri = "file:///workspace/PressureInterlock.mo";
      const daeContent = `
model PressureInterlock
  Real p1;
  Real p2;
equation
  der(p1) = -0.5 * (p1 - p2);
  der(p2) = -0.5 * (p2 - p1);
end PressureInterlock;
`;
      const daeDoc = TextDocument.create(daeUri, "modelica", 1, daeContent);
      mockDocManager.documents.set(daeUri, daeDoc);

      const { DAEBuilder, VarType, Variability, Causality, BinOp, EqKind } = await import("@modelscript/runtime");
      const modelStart = daeContent.indexOf("model PressureInterlock");
      (validationService as any).listModelicaClassesForUri = () => [
        { name: "PressureInterlock", symbolId: 20, startOffset: modelStart, endOffset: daeContent.length },
      ];
      (validationService as any).flattenModelicaClassForVerification = () => {
        const arena: any = new DAEBuilder();
        arena.addVariable("p1", VarType.Real, Variability.Continuous, Causality.Local);
        arena.addVariable("p2", VarType.Real, Variability.Continuous, Causality.Local);
        const derP1 = arena.addDerExpr(arena.addNameExpr("p1"));
        const rhs1 = arena.addBinaryExpr(
          BinOp.Mul,
          arena.addRealLiteral(-0.5),
          arena.addBinaryExpr(BinOp.Sub, arena.addNameExpr("p1"), arena.addNameExpr("p2")),
        );
        arena.addEquation(EqKind.Simple, derP1, rhs1);

        const derP2 = arena.addDerExpr(arena.addNameExpr("p2"));
        const rhs2 = arena.addBinaryExpr(
          BinOp.Mul,
          arena.addRealLiteral(-0.5),
          arena.addBinaryExpr(BinOp.Sub, arena.addNameExpr("p2"), arena.addNameExpr("p1")),
        );
        arena.addEquation(EqKind.Simple, derP2, rhs2);
        return arena;
      };

      const diagnostics: any[] = [];
      await validationService.postValidateModelicaDaeReachability(daeUri, daeDoc, diagnostics);

      const singularLoop = diagnostics.find((d) => d.code === "singular_algebraic_loop");
      assert.strictEqual(
        singularLoop,
        undefined,
        "Coupled ODE state equations must not be classified as singular algebraic loops",
      );
    },
  );

  await t.test(
    "should not report false vanishing derivative warnings or attach diagnostics to annotation lines (RLCCircuit)",
    async () => {
      const rlcUri = "file:///workspace/RLCTest.mo";
      const rlcContent = `model RLCTest
  Modelica.Electrical.Analog.Sources.SineVoltage Vb(V = 10, f = 50)
    annotation(Placement(transformation(origin = {-70, 0})));
  Modelica.Electrical.Analog.Basic.Inductor L(L = 0.5)
    annotation(Placement(transformation(origin = {0, 40})));
  Modelica.Electrical.Analog.Basic.Capacitor C(C = 1e-4)
    annotation(Placement(transformation(origin = {20, 0})));
equation
  connect(Vb.p, L.p)
    annotation(Line(points = {{-70, 10}, {-70, 40}}));
end RLCTest;
`;
      const rlcDoc = TextDocument.create(rlcUri, "modelica", 1, rlcContent);
      mockDocManager.documents.set(rlcUri, rlcDoc);

      const { DAEBuilder, VarType, Variability, Causality, BinOp, EqKind } = await import("@modelscript/runtime");
      const modelStart = rlcContent.indexOf("model RLCTest");
      (validationService as any).listModelicaClassesForUri = () => [
        { name: "RLCTest", symbolId: 30, startOffset: modelStart, endOffset: rlcContent.length },
      ];
      (validationService as any).flattenModelicaClassForVerification = () => {
        const arena: any = new DAEBuilder();
        const lVar = arena.addVariable("L.i", VarType.Real, Variability.Continuous, Causality.Local);
        const l_L = arena.addVariable("L.L", VarType.Real, Variability.Parameter, Causality.Local);
        arena.setVarExpression(l_L, arena.addRealLiteral(0.5));
        const l_v = arena.addVariable("L.v", VarType.Real, Variability.Continuous, Causality.Local);

        const cVar = arena.addVariable("C.v", VarType.Real, Variability.Continuous, Causality.Local);
        const c_C = arena.addVariable("C.C", VarType.Real, Variability.Parameter, Causality.Local);
        arena.setVarExpression(c_C, arena.addRealLiteral(1e-4));
        const c_i = arena.addVariable("C.i", VarType.Real, Variability.Continuous, Causality.Local);

        // L.L * der(L.i) = L.v
        const derL = arena.addDerExpr(arena.addNameExpr("L.i"));
        const lhsL = arena.addBinaryExpr(BinOp.Mul, arena.addNameExpr("L.L"), derL);
        arena.addEquation(EqKind.Simple, lhsL, arena.addNameExpr("L.v"));

        // C.i = C.C * der(C.v)
        const derC = arena.addDerExpr(arena.addNameExpr("C.v"));
        const rhsC = arena.addBinaryExpr(BinOp.Mul, arena.addNameExpr("C.C"), derC);
        arena.addEquation(EqKind.Simple, arena.addNameExpr("C.i"), rhsC);

        return arena;
      };

      const diagnostics: any[] = [];
      await validationService.postValidateModelicaDaeReachability(rlcUri, rlcDoc, diagnostics);

      // 1. Must not report false singular algebraic loop or vanishing derivative
      const vanishing = diagnostics.filter((d) => d.code === "singular_algebraic_loop");
      assert.strictEqual(vanishing.length, 0, "Scaled derivatives with constant parameters must not vanish");

      // 2. Diagnostics must never target annotation lines
      for (const diag of diagnostics) {
        const textOnLine = rlcContent.split("\n")[diag.range.start.line] ?? "";
        assert.ok(
          !textOnLine.trim().startsWith("annotation"),
          `Diagnostic must not be placed on annotation line: "${textOnLine.trim()}"`,
        );
      }
    },
  );

  await t.test(
    "should report M7101/M7102 error on over-constrained DAE equations and locate the offending equation line",
    async () => {
      const overUri = "file:///workspace/OverconstrainedDrive.mo";
      const overContent = `model OverconstrainedDrive
  Real phi;
  Real w;
equation
  phi = 0.5;
  phi = 1.0;
end OverconstrainedDrive;
`;
      const overDoc = TextDocument.create(overUri, "modelica", 1, overContent);
      mockDocManager.documents.set(overUri, overDoc);

      const { DAEBuilder, VarType, Variability, Causality, EqKind } = await import("@modelscript/runtime");
      const modelStart = overContent.indexOf("model OverconstrainedDrive");
      (validationService as any).listModelicaClassesForUri = () => [
        { name: "OverconstrainedDrive", symbolId: 31, startOffset: modelStart, endOffset: overContent.length },
      ];
      (validationService as any).flattenModelicaClassForVerification = () => {
        const arena: any = new DAEBuilder();
        arena.addVariable("phi", VarType.Real, Variability.Continuous, Causality.Local);
        arena.addVariable("w", VarType.Real, Variability.Continuous, Causality.Local);
        arena.addEquation(EqKind.Simple, arena.addNameExpr("phi"), arena.addRealLiteral(0.5));
        arena.addEquation(EqKind.Simple, arena.addNameExpr("phi"), arena.addRealLiteral(1.0));
        return arena;
      };

      const diagnostics: any[] = [];
      await validationService.postValidateModelicaDaeReachability(overUri, overDoc, diagnostics);

      const structural = diagnostics.find((d) => d.code === "M7101" || d.code === "M7102");
      assert.ok(structural, `Expected M7101/M7102 diagnostic, got: ${JSON.stringify(diagnostics)}`);
      assert.strictEqual(structural.severity, DiagnosticSeverity.Error);
      assert.ok(structural.message.includes("OverconstrainedDrive"));
      const offendingLine = overContent.split("\n")[structural.range.start.line] ?? "";
      assert.ok(
        offendingLine.includes("phi ="),
        `Expected diagnostic on offending equation line, got: "${offendingLine}"`,
      );
    },
  );
});
