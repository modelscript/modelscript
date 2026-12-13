// SPDX-License-Identifier: AGPL-3.0-or-later

import { runModelicaPedanticSotaLints } from "@modelscript/modelica";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CodeActionKind,
  DiagnosticSeverity,
  type CodeAction,
  type CodeActionParams,
  type Connection,
  type Diagnostic,
  type TextDocuments,
} from "vscode-languageserver";
import { TextDocument } from "vscode-languageserver-textdocument";
import { registerWorkspaceFeaturesProvider } from "../src/providers/workspaceFeaturesProvider.js";
import { collectFastStaticDiagnostics } from "../src/services/validation/polyglot-validator.js";

function setupCodeActionHarness(docsByUri: Map<string, TextDocument>): (params: CodeActionParams) => CodeAction[] {
  let codeActionHandler: ((params: CodeActionParams) => CodeAction[]) | null = null;
  const mockConnection = {
    onReferences: () => {},
    onDefinition: () => {},
    onRenameRequest: () => {},
    onWorkspaceSymbol: () => {},
    onCodeAction: (handler: (params: CodeActionParams) => CodeAction[]) => {
      codeActionHandler = handler;
    },
  } as unknown as Connection;

  const mockDocuments = {
    get: (uri: string) => docsByUri.get(uri),
    all: () => Array.from(docsByUri.values()),
  } as unknown as TextDocuments<TextDocument>;

  registerWorkspaceFeaturesProvider(
    mockConnection,
    mockDocuments,
    new Map(),
    async () => {},
    async () => null,
  );

  assert.ok(codeActionHandler, "Expected onCodeAction handler to be registered");
  return codeActionHandler!;
}

describe("SOTA Modelica & SysML v2 LSP QuickFix CodeActions (M4160, M4163, M4167, M7826, S7025)", () => {
  it("M4160: inserts missing 'each' on array component modifier and removes spurious 'each' on scalar component", () => {
    const uri = "file:///workspace/EachViolations.mo";
    const source = [
      "model EachViolations",
      "  Real arr[3](start = 1.0);",
      "  Real s(each start = 2.0);",
      "equation",
      "  arr = {1.0, 2.0, 3.0};",
      "  s = 2.0;",
      "end EachViolations;",
      "",
    ].join("\n");

    const doc = TextDocument.create(uri, "modelica", 1, source);
    const runCodeActions = setupCodeActionHarness(new Map([[uri, doc]]));

    const lintDiags = runModelicaPedanticSotaLints(source, null).filter((d) => d.code === 4160);
    assert.equal(lintDiags.length, 2, "Expected 2 M4160 diagnostics from runModelicaPedanticSotaLints");

    const missingDiagRaw = lintDiags.find((d) => d.message.includes("requires 'each'"))!;
    const spuriousDiagRaw = lintDiags.find((d) => d.message.includes("not allowed on scalar"))!;
    assert.ok(missingDiagRaw && spuriousDiagRaw);

    const missingRange = {
      start: doc.positionAt(missingDiagRaw.range!.startIndex!),
      end: doc.positionAt(missingDiagRaw.range!.endIndex!),
    };
    const missingActions = runCodeActions({
      textDocument: { uri },
      range: missingRange,
      context: {
        diagnostics: [
          {
            range: missingRange,
            severity: DiagnosticSeverity.Warning,
            code: "M4160",
            source: "modelscript-fast-static",
            message: missingDiagRaw.message,
          },
        ],
      },
    });

    const insertFix = missingActions.find(
      (a) => a.kind === CodeActionKind.QuickFix && a.title.includes("Insert 'each'"),
    );
    assert.ok(insertFix, `Expected M4160 insert 'each' QuickFix, got: ${JSON.stringify(missingActions)}`);
    const updatedMissing = TextDocument.applyEdits(doc, insertFix.edit!.changes![uri]!);
    assert.ok(
      updatedMissing.includes("  Real arr[3](each start = 1.0);"),
      `Expected 'each start = 1.0', got:\n${updatedMissing}`,
    );

    const spuriousRange = {
      start: doc.positionAt(spuriousDiagRaw.range!.startIndex!),
      end: doc.positionAt(spuriousDiagRaw.range!.endIndex!),
    };
    const spuriousActions = runCodeActions({
      textDocument: { uri },
      range: spuriousRange,
      context: {
        diagnostics: [
          {
            range: spuriousRange,
            severity: DiagnosticSeverity.Warning,
            code: 4160,
            source: "modelscript-fast-static",
            message: spuriousDiagRaw.message,
          },
        ],
      },
    });

    const removeFix = spuriousActions.find(
      (a) => a.kind === CodeActionKind.QuickFix && a.title.includes("Remove spurious 'each'"),
    );
    assert.ok(removeFix, `Expected M4160 remove spurious 'each' QuickFix, got: ${JSON.stringify(spuriousActions)}`);
    const updatedSpurious = TextDocument.applyEdits(doc, removeFix.edit!.changes![uri]!);
    assert.ok(
      updatedSpurious.includes("  Real s(start = 2.0);"),
      `Expected 'Real s(start = 2.0);', got:\n${updatedSpurious}`,
    );
  });

  it("M4163: replaces deprecated 'Hide' annotation with 'HideResult'", () => {
    const uri = "file:///workspace/DeprecatedHide.mo";
    const source = [
      "model DeprecatedHide",
      "  Real x annotation(Hide = true);",
      "equation",
      "  x = 1.0;",
      "end DeprecatedHide;",
      "",
    ].join("\n");

    const doc = TextDocument.create(uri, "modelica", 1, source);
    const runCodeActions = setupCodeActionHarness(new Map([[uri, doc]]));

    const lintDiag = runModelicaPedanticSotaLints(source, null).find((d) => d.code === 4163);
    assert.ok(lintDiag, "Expected M4163 diagnostic from runModelicaPedanticSotaLints");

    const diagRange = {
      start: doc.positionAt(lintDiag.range!.startIndex!),
      end: doc.positionAt(lintDiag.range!.endIndex!),
    };
    const actions = runCodeActions({
      textDocument: { uri },
      range: diagRange,
      context: {
        diagnostics: [
          {
            range: diagRange,
            severity: DiagnosticSeverity.Warning,
            code: "M4163",
            source: "modelscript-fast-static",
            message: lintDiag.message,
          },
        ],
      },
    });

    const quickFix = actions.find(
      (a) => a.kind === CodeActionKind.QuickFix && a.title === "Replace deprecated 'Hide' with 'HideResult'",
    );
    assert.ok(quickFix, `Expected M4163 QuickFix, got: ${JSON.stringify(actions)}`);
    const updated = TextDocument.applyEdits(doc, quickFix.edit!.changes![uri]!);
    assert.ok(
      updated.includes("  Real x annotation(HideResult = true);"),
      `Expected 'HideResult = true', got:\n${updated}`,
    );
  });

  it("M4167: replaces nonlinear initialization term with suggested homotopy(...) call", () => {
    const uri = "file:///workspace/NonlinearInit.mo";
    const source = [
      "model NonlinearInit",
      "  Real T(start = 300);",
      "  Real Q;",
      "  parameter Real sigma = 5.67e-8;",
      "equation",
      "  Q = sigma * T^4;",
      "end NonlinearInit;",
      "",
    ].join("\n");

    const doc = TextDocument.create(uri, "modelica", 1, source);
    const runCodeActions = setupCodeActionHarness(new Map([[uri, doc]]));

    const lintDiag = runModelicaPedanticSotaLints(source, null).find((d) => d.code === 4167);
    assert.ok(lintDiag, "Expected M4167 diagnostic from runModelicaPedanticSotaLints");

    const diagRange = {
      start: doc.positionAt(lintDiag.range!.startIndex!),
      end: doc.positionAt(lintDiag.range!.endIndex!),
    };
    const actions = runCodeActions({
      textDocument: { uri },
      range: diagRange,
      context: {
        diagnostics: [
          {
            range: diagRange,
            severity: DiagnosticSeverity.Information,
            code: "M4167",
            source: "modelscript-fast-static",
            message: lintDiag.message,
          },
        ],
      },
    });

    const quickFix = actions.find(
      (a) => a.kind === CodeActionKind.QuickFix && a.title.includes("Wrap 'T^4' with homotopy(...)"),
    );
    assert.ok(quickFix, `Expected M4167 QuickFix, got: ${JSON.stringify(actions)}`);
    const updated = TextDocument.applyEdits(doc, quickFix.edit!.changes![uri]!);
    assert.ok(
      updated.includes("  Q = sigma * homotopy(T^4,"),
      `Expected 'Q = sigma * homotopy(T^4, ...)', got:\n${updated}`,
    );
  });

  it("M7826: applies CEGIS initialization start and parameter repairs on target declaration lines", () => {
    const uri = "file:///workspace/ConflictingInit.mo";
    const source = [
      "model ConflictingInit",
      "  parameter Real target = 10.0;",
      "  Real x(min = 0.0, max = 10.0, start = 2.0, fixed = true);",
      "  Real y(min = 0.0, max = 10.0);",
      "initial equation",
      "  x = 6.0;",
      "end ConflictingInit;",
      "",
    ].join("\n");

    const doc = TextDocument.create(uri, "modelica", 1, source);
    const runCodeActions = setupCodeActionHarness(new Map([[uri, doc]]));

    // 1. Existing start = 2.0 updated to start = 6 (diagnostic on initial equation line)
    const actionsStart = runCodeActions({
      textDocument: { uri },
      range: { start: { line: 5, character: 2 }, end: { line: 5, character: 9 } },
      context: {
        diagnostics: [
          {
            range: { start: { line: 5, character: 2 }, end: { line: 5, character: 9 } },
            severity: DiagnosticSeverity.Information,
            code: "M7826",
            source: "modelscript-formal",
            message:
              "Craig interpolant / CEGIS initialization repair hint for 'ConflictingInit': conflict={x=6.0; x(start=2)}; interpolant [x >= 6]; suggested repair: x=6.",
          },
        ],
      },
    });

    const startFix = actionsStart.find(
      (a) => a.kind === CodeActionKind.QuickFix && a.title.includes("Apply CEGIS initialization repair"),
    );
    assert.ok(startFix, `Expected M7826 QuickFix for start repair, got: ${JSON.stringify(actionsStart)}`);
    const updatedStart = TextDocument.applyEdits(doc, startFix.edit!.changes![uri]!);
    assert.ok(
      updatedStart.includes("  Real x(min = 0.0, max = 10.0, start = 6, fixed = true);"),
      `Expected start = 6 on x declaration, got:\n${updatedStart}`,
    );

    // 2. Insert start = 4 on declaration without start + parameter binding repair
    const actionsParamAndInsert = runCodeActions({
      textDocument: { uri },
      range: { start: { line: 3, character: 2 }, end: { line: 3, character: 32 } },
      context: {
        diagnostics: [
          {
            range: { start: { line: 3, character: 2 }, end: { line: 3, character: 32 } },
            severity: DiagnosticSeverity.Information,
            code: 7826,
            source: "modelscript-formal",
            message:
              "Craig interpolant / CEGIS initialization repair hint for 'ConflictingInit': interpolant [y <= 4]; suggested repair: target=7, y=4.",
          },
        ],
      },
    });

    const multiFix = actionsParamAndInsert.find(
      (a) => a.kind === CodeActionKind.QuickFix && a.title.includes("Apply CEGIS initialization repair"),
    );
    assert.ok(
      multiFix,
      `Expected M7826 QuickFix for parameter + start insert, got: ${JSON.stringify(actionsParamAndInsert)}`,
    );
    const updatedMulti = TextDocument.applyEdits(doc, multiFix.edit!.changes![uri]!);
    assert.ok(
      updatedMulti.includes("  parameter Real target = 7;"),
      `Expected parameter target = 7, got:\n${updatedMulti}`,
    );
    assert.ok(
      updatedMulti.includes("  Real y(min = 0.0, max = 10.0, start = 4);"),
      `Expected inserted start = 4 on y, got:\n${updatedMulti}`,
    );
  });

  it("S7025: inserts synthesized CEGIS assume constraint into enclosing requirement block", () => {
    const uri = "file:///workspace/ActuatorContract.sysml";
    const source = [
      "package RepairBad {",
      "  requirement def ActuatorContract {",
      "    attribute x : Real;",
      "    attribute y : Real = 2 * x;",
      "    assume constraint { x >= 0 and x <= 10 }",
      "    require constraint { y <= 12 }",
      "  }",
      "}",
      "",
    ].join("\n");

    const doc = TextDocument.create(uri, "sysml2", 1, source);
    const runCodeActions = setupCodeActionHarness(new Map([[uri, doc]]));

    const actions = runCodeActions({
      textDocument: { uri },
      range: { start: { line: 1, character: 2 }, end: { line: 1, character: 34 } },
      context: {
        diagnostics: [
          {
            range: { start: { line: 1, character: 2 }, end: { line: 1, character: 34 } },
            severity: DiagnosticSeverity.Information,
            code: "S7025",
            source: "sysml2",
            message:
              "[Interpolant/CEGIS] Suggested minimal contract repair for 'ActuatorContract': add 'assume constraint { x <= 6 }' to satisfy 'y <= 12' (CraigInterpolator + CEGIS, 4 iter).",
          },
        ],
      },
    });

    const quickFix = actions.find(
      (a) =>
        a.kind === CodeActionKind.QuickFix &&
        a.title === "Insert synthesized contract assumption 'assume constraint { x <= 6 }'",
    );
    assert.ok(quickFix, `Expected S7025 QuickFix, got: ${JSON.stringify(actions)}`);
    const updated = TextDocument.applyEdits(doc, quickFix.edit!.changes![uri]!);
    assert.ok(
      updated.includes("    require constraint { y <= 12 }\n    assume constraint { x <= 6 }\n  }"),
      `Expected synthesized assumption inserted before closing '}', got:\n${updated}`,
    );
  });

  it("collectFastStaticDiagnostics runs Modelica pedantic lints cleanly and deduplicates by code + line", async () => {
    const uri = "file:///workspace/PedanticCheck.mo";
    const source = [
      "model PedanticCheck",
      "  Real arr[3](start = 1.0);",
      "  Real x annotation(Hide = true);",
      "  Real T(start = 300);",
      "  Real Q;",
      "  parameter Real sigma = 5.67e-8;",
      "equation",
      "  arr = {1.0, 2.0, 3.0};",
      "  x = 1.0;",
      "  Q = sigma * T^4;",
      "end PedanticCheck;",
      "",
    ].join("\n");
    const doc = TextDocument.create(uri, "modelica", 1, source);

    const diags = await collectFastStaticDiagnostics(true, "modelica", uri, source, null, doc, {
      pedantic: true,
    });
    const codes = new Set(diags.map((d) => d.code));
    assert.ok(codes.has("M4160"), "Expected M4160 from collectFastStaticDiagnostics");
    assert.ok(codes.has("M4163"), "Expected M4163 from collectFastStaticDiagnostics");
    assert.ok(codes.has("M4167"), "Expected M4167 from collectFastStaticDiagnostics");

    // Deduplication: pre-existing M4160 on line 1 must not be duplicated
    const existingDiagnostics: Diagnostic[] = [
      {
        range: { start: { line: 1, character: 14 }, end: { line: 1, character: 25 } },
        severity: DiagnosticSeverity.Warning,
        code: 4160,
        source: "modelica",
        message: "existing M4160",
      },
    ];
    const deduped = await collectFastStaticDiagnostics(true, "modelica", uri, source, null, doc, {
      pedantic: true,
      existingDiagnostics,
    });
    assert.equal(
      deduped.filter((d) => d.code === "M4160").length,
      0,
      "Expected M4160 on line 1 to be deduplicated against existing WASM CompilerLint diagnostic",
    );

    // Pedantic disabled
    const disabled = await collectFastStaticDiagnostics(true, "modelica", uri, source, null, doc, {
      pedantic: false,
    });
    assert.equal(
      disabled.filter((d) => String(d.code).startsWith("M416")).length,
      0,
      "Expected no M416x diagnostics when pedantic: false",
    );
  });
});
