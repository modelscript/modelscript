// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Diagnostic, Range } from "vscode-languageserver";
import { TextDocument } from "vscode-languageserver-textdocument";
import { resolveSysmlVerificationRange } from "../src/services/validation/modelica-verification.js";
import {
  findRangeForIriImpl,
  postValidatePolyglotDriftImpl,
  routeReasonerDiagnosticsImpl,
  type ReasonerDiagnosticsContext,
} from "../src/services/validation/reasoner-diagnostics.js";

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
