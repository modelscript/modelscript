// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Diagnostic, Range } from "vscode-languageserver";
import { TextDocument } from "vscode-languageserver-textdocument";
import type { LanguagePlugin } from "../src/registry/LanguageRegistry.js";
import { resolveSysmlVerificationRange } from "../src/services/validation/modelica-verification.js";
import {
  validateCustomPluginDocumentImpl,
  type PolyglotValidatorContext,
} from "../src/services/validation/polyglot-validator.js";
import {
  findRangeForIriImpl,
  postValidatePolyglotDriftImpl,
  routeReasonerDiagnosticsImpl,
  type ReasonerDiagnosticsContext,
} from "../src/services/validation/reasoner-diagnostics.js";
import { collectSyntaxErrorsFromRoot } from "../src/services/validation/syntax-and-wasm-diagnostics.js";

function assertNonEmptyRange(range: Range) {
  assert.ok(
    range.end.line > range.start.line ||
      (range.end.line === range.start.line && range.end.character > range.start.character),
    `Expected non-empty range, got ${JSON.stringify(range)}`,
  );
}

describe("SysML2 verification diagnostic range fallbacks", () => {
  const sysmlSource = [
    "package ThermalReq {",
    "  requirement MaxTemp {",
    "    doc /* ASME-UG27 */",
    "    subject motor : Motor;",
    "    require constraint { motor.T <= 350 }",
    "  }",
    "}",
  ].join("\n");
  const uri = "file:///proj/thermal.sysml";
  const doc = TextDocument.create(uri, "sysml2", 1, sysmlSource);

  it("uses findRangeForIri when non-empty", () => {
    const expected: Range = { start: { line: 1, character: 14 }, end: { line: 1, character: 21 } };
    const range = resolveSysmlVerificationRange(() => expected, doc, uri, {
      constraintId: "http://ex.org/req#MaxTemp" as unknown as number,
    });
    assert.deepEqual(range, expected);
  });

  it("falls back to constraintId local identifier when findRangeForIri returns null or 0-width", () => {
    const rangeNull = resolveSysmlVerificationRange(() => null, doc, uri, {
      constraintId: "http://ex.org/req#MaxTemp" as unknown as number,
    });
    assert.deepEqual(rangeNull, {
      start: { line: 1, character: 14 },
      end: { line: 1, character: 21 },
    });

    const rangeZero = resolveSysmlVerificationRange(
      () => ({ start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }),
      doc,
      uri,
      {
        constraintId: "http://ex.org/req#MaxTemp" as unknown as number,
      },
    );
    assert.deepEqual(rangeZero, {
      start: { line: 1, character: 14 },
      end: { line: 1, character: 21 },
    });
  });

  it("falls back to standardClause when numeric constraintId cannot be located", () => {
    const range = resolveSysmlVerificationRange(() => null, doc, uri, {
      constraintId: 42,
      standardClause: "ASME-UG27",
    });
    assert.deepEqual(range, {
      start: { line: 2, character: 11 },
      end: { line: 2, character: 20 },
    });
    assertNonEmptyRange(range);
  });

  it("falls back to first non-empty line when no identifier matches, and never emits 0:0-0:0", () => {
    const paddedDoc = TextDocument.create(uri, "sysml2", 1, "\n   \n  package EmptyCase {}\n");
    const range = resolveSysmlVerificationRange(() => null, paddedDoc, uri, {
      constraintId: 99,
      standardClause: "NO_SUCH_CLAUSE",
    });
    assert.deepEqual(range, {
      start: { line: 2, character: 2 },
      end: { line: 2, character: 22 },
    });
    assertNonEmptyRange(range);

    const blankDoc = TextDocument.create(uri, "sysml2", 1, "   \n");
    const blankRange = resolveSysmlVerificationRange(() => null, blankDoc, uri, {
      constraintId: 99,
    });
    assertNonEmptyRange(blankRange);
  });
});

describe("Reasoner diagnostics non-empty range fallbacks", () => {
  it("findRangeForIriImpl falls back to IRI local name in document text when unindexed", () => {
    const ttlUri = "file:///proj/plant.ttl";
    const ttlText = ["@prefix ex: <http://example.org/plant#> .", "", "ex:Pump a ex:MechanicalDevice ."].join("\n");
    const doc = TextDocument.create(ttlUri, "turtle", 1, ttlText);

    const ctx = {
      workspaceManager: {
        unifiedWorkspace: {
          getIndex: () => ({
            symbols: new Map(),
            byName: new Map(),
            childrenOf: new Map(),
          }),
        },
      },
      documentManager: {
        documents: new Map([[ttlUri, doc]]),
        documentTrees: new Map(),
      },
    } as unknown as Pick<ReasonerDiagnosticsContext, "workspaceManager" | "documentManager">;

    const range = findRangeForIriImpl(ctx, "<http://example.org/plant#Pump>", ttlUri);
    assert.ok(range, "Expected non-null range from local name text fallback");
    assert.deepEqual(range, {
      start: { line: 2, character: 3 },
      end: { line: 2, character: 7 },
    });
    assertNonEmptyRange(range);
  });

  it("routeReasonerDiagnosticsImpl falls back to non-empty document range for unindexed OWL/TTL conflicts", () => {
    const ttlUri = "file:///proj/conflict.ttl";
    const ttlText = ["#", "  ex:Valve a ex:FluidComponent ."].join("\n");
    const doc = TextDocument.create(ttlUri, "turtle", 1, ttlText);
    const currentSemanticDiagnostics: Diagnostic[] = [];

    const ctx = {
      connection: {
        console: { info: () => {}, error: () => {}, log: () => {}, warn: () => {} },
        sendDiagnostics: () => {},
      },
      documentManager: {
        documents: new Map([[ttlUri, doc]]),
        documentTrees: new Map(),
        lazyLibTrees: new Map(),
      },
      parserService: {},
      workspaceManager: {
        unifiedWorkspace: {
          getIndex: () => ({
            symbols: new Map(),
            byName: new Map(),
            childrenOf: new Map(),
          }),
        },
      },
      reasonerService: {},
      reasonerDiagnosticsByUri: new Map<string, Diagnostic[]>(),
      lastSemanticDiagnostics: new Map<string, Diagnostic[]>(),
    } as unknown as ReasonerDiagnosticsContext;

    routeReasonerDiagnosticsImpl(
      ctx,
      ttlUri,
      {
        isConsistent: false,
        explanation: "Unsatisfiable ontology",
        minimalConflictCore: [{ type: "ClassAssertion", classIri: "http://example.org/ont#UnknownThing" }],
      },
      currentSemanticDiagnostics,
      "owl2-reasoner",
    );

    assert.equal(currentSemanticDiagnostics.length, 1);
    const diagRange = currentSemanticDiagnostics[0]!.range;
    assertNonEmptyRange(diagRange);
    // Should match "@prefix" or first non-empty line, never exceeding short line 0 length (1 char)
    assert.deepEqual(diagRange, {
      start: { line: 0, character: 0 },
      end: { line: 0, character: 1 },
    });
  });

  it("postValidatePolyglotDriftImpl resolves parameter names in text when symbol offsets are missing or 0-width", () => {
    const moUri = "file:///proj/Pump.mo";
    const sysmlUri = "file:///proj/Pump.sysml";
    const moText = ["model Pump", "  parameter Real maxPressure = 120.0;", "end Pump;"].join("\n");
    const sysmlText = ["part def Pump {", "  attribute maxPressure = 80.0;", "}"].join("\n");

    const moDoc = TextDocument.create(moUri, "modelica", 1, moText);
    const sysmlDoc = TextDocument.create(sysmlUri, "sysml2", 1, sysmlText);

    const makeIndex = (uri: string, startOffset?: number, endOffset?: number) => ({
      symbols: new Map([
        [
          1,
          {
            id: 1,
            name: "Pump",
            kind: "Class",
            resourceId: uri,
            startOffset: 0,
            endOffset: 4,
          },
        ],
        [
          2,
          {
            id: 2,
            name: "maxPressure",
            kind: "Component",
            parentId: 1,
            resourceId: uri,
            startOffset,
            endOffset,
            metadata: { value: uri === moUri ? 120.0 : 80.0 },
          },
        ],
      ]),
      byName: new Map(),
      childrenOf: new Map(),
    });

    const ctx = {
      connection: { console: { error: () => {} } },
      documentManager: {
        documents: new Map([
          [moUri, moDoc],
          [sysmlUri, sysmlDoc],
        ]),
      },
      workspaceManager: {
        unifiedWorkspace: {
          listDocumentUris: () => [moUri, sysmlUri],
          getNativeFileIndex: (u: string) => (u === moUri ? makeIndex(moUri) : makeIndex(sysmlUri, 15, 15)),
        },
      },
    } as unknown as Pick<ReasonerDiagnosticsContext, "connection" | "documentManager" | "workspaceManager">;

    const diagnostics: Diagnostic[] = [];
    postValidatePolyglotDriftImpl(ctx, moUri, "modelica", diagnostics);

    assert.equal(diagnostics.length, 1);
    const diag = diagnostics[0]!;
    assert.deepEqual(diag.range, {
      start: { line: 1, character: 17 },
      end: { line: 1, character: 28 },
    });
    assertNonEmptyRange(diag.range);

    assert.ok(diag.relatedInformation && diag.relatedInformation.length === 1);
    const relRange = diag.relatedInformation[0]!.location.range;
    assert.deepEqual(relRange, {
      start: { line: 1, character: 12 },
      end: { line: 1, character: 23 },
    });
    assertNonEmptyRange(relRange);
  });
});

describe("Custom validator WASM syntax squiggles", () => {
  const fortranWithSyntaxErr = [
    "subroutine thermal_node_step(t_wall)",
    "  implicit none",
    "  real(8), intent(inout) :: t_wall",
    "end subroutine thermal_node_step",
    "test",
  ].join("\n");
  const fortranClean = [
    "subroutine thermal_node_step(t_wall)",
    "  implicit none",
    "  real(8), intent(inout) :: t_wall",
    "end subroutine thermal_node_step",
  ].join("\n");
  const f90Uri = "file:///sandbox/thermal_node_step.f90";

  it("collectSyntaxErrorsFromRoot expands zero-width token ranges and resolves facade via ctx.getFacade", () => {
    const doc = TextDocument.create(f90Uri, "fortran", 1, fortranWithSyntaxErr);
    const errOffset = fortranWithSyntaxErr.indexOf("test");
    const mockFacade = {
      loadSource: () => {},
      getDiagnostics: () => [
        {
          startOffset: errOffset,
          endOffset: errOffset,
          severity: 1,
          code: "ERROR",
          message: "Syntax Error: Unexpected 'test'",
        },
      ],
    };
    const rootNode = {
      id: 101,
      hasError: true,
    };
    const plugin = {
      id: "fortran",
      name: "Fortran",
      extensions: [".f90"],
    } as unknown as LanguagePlugin;

    const { syntaxDiags } = collectSyntaxErrorsFromRoot(
      {
        defaultModelicaFacade: null,
        getFacade: (langId) => (langId === "fortran" ? mockFacade : null),
        console: { error: () => {}, warn: () => {} },
      },
      rootNode,
      doc,
      plugin,
    );

    assert.equal(syntaxDiags.length, 1);
    assert.deepEqual(syntaxDiags[0]!.range, {
      start: { line: 4, character: 0 },
      end: { line: 4, character: 4 },
    });
    assert.equal(syntaxDiags[0]!.message, "Syntax Error: Unexpected 'test'");
  });

  it("validateCustomPluginDocumentImpl merges WASM syntax diagnostics when custom validate returns [] and clears when fixed", async () => {
    const published: Array<{ uri: string; diagnostics: Diagnostic[] }> = [];
    const lastIndexedText = new Map<string, string>();
    const documentRevisions = new Map<string, number>([[f90Uri, 1]]);
    const lastSemanticDiagnostics = new Map<string, Diagnostic[]>();

    const plugin = {
      id: "fortran",
      name: "Fortran",
      extensions: [".f90"],
      customHandlers: {
        validate: async () => [],
      },
    } as unknown as LanguagePlugin;

    const errOffset = fortranWithSyntaxErr.indexOf("test");
    const mockFacade = {
      loadSource: () => {},
      getDiagnostics: () => [
        {
          startOffset: errOffset,
          endOffset: errOffset,
          severity: 1,
          code: "ERROR",
          message: "Syntax Error: Unexpected 'test'",
        },
      ],
    };

    const ctx = {
      connection: {
        console: { error: () => {}, warn: () => {} },
        sendDiagnostics: (p: { uri: string; diagnostics: Diagnostic[] }) => published.push(p),
      },
      documentManager: {
        documentTrees: new Map(),
      },
      workspaceManager: {},
      parserService: {},
      lastIndexedText,
      documentRevisions,
      documentLSPBridges: new Map(),
      clearRevalidationTimer: () => {},
      withWasmParserLock: async <T>(fn: () => T) => fn(),
      computeTokenEndCharacter: (_t: string, _l: number, c: number) => c + 1,
      parseIncrementalWasmTree: (_uri: string, _langId: string, text: string) => ({
        rootNode: {
          id: text.includes("test") ? 101 : 102,
          hasError: text.includes("test"),
          text,
        },
      }),
      collectSyntaxErrors: (rootNode: unknown, doc: TextDocument, p?: LanguagePlugin) =>
        collectSyntaxErrorsFromRoot(
          {
            defaultModelicaFacade: null,
            getFacade: (langId) =>
              langId === "fortran" && (rootNode as { hasError?: boolean }).hasError ? mockFacade : null,
            console: { error: () => {}, warn: () => {} },
          },
          rootNode,
          doc,
          p,
        ),
      indexNativeDslDocument: () => false,
      createDefaultQueryEngine: () => ({}) as never,
      syncWorkspaceStateAfterIndex: () => {},
      populateClassWrappers: () => {},
      finalizeCrossLanguageValidation: async (params: { uri: string; diagnostics: Diagnostic[] }) => {
        lastSemanticDiagnostics.set(params.uri, params.diagnostics);
        published.push({ uri: params.uri, diagnostics: params.diagnostics });
        return params.diagnostics;
      },
    } as unknown as PolyglotValidatorContext;

    const errDoc = TextDocument.create(f90Uri, "fortran", 1, fortranWithSyntaxErr);
    await validateCustomPluginDocumentImpl(ctx, errDoc, fortranWithSyntaxErr, plugin);

    assert.equal(published.length, 1);
    assert.equal(published[0]!.diagnostics.length, 1);
    assert.deepEqual(published[0]!.diagnostics[0]!.range, {
      start: { line: 4, character: 0 },
      end: { line: 4, character: 4 },
    });

    documentRevisions.set(f90Uri, 2);
    const cleanDoc = TextDocument.create(f90Uri, "fortran", 2, fortranClean);
    await validateCustomPluginDocumentImpl(ctx, cleanDoc, fortranClean, plugin);

    assert.equal(published.length, 2);
    assert.equal(published[1]!.diagnostics.length, 0);
  });
});
