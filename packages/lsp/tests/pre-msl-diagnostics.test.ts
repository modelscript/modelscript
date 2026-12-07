// SPDX-License-Identifier: AGPL-3.0-or-later

import type { SymbolEntry, SymbolIndex } from "@modelscript/runtime";
import assert from "node:assert/strict";
import test from "node:test";
import { Diagnostic, DiagnosticSeverity } from "vscode-languageserver";
import { DocumentManager } from "../src/services/document-manager.js";
import { ParserService } from "../src/services/parser-service.js";
import { ValidationService } from "../src/services/validation-service.js";
import { reconcileCrossLanguageWasmDiagnosticsImpl } from "../src/services/validation/cross-language-reconciliation.js";
import { WorkspaceManager } from "../src/services/workspace-manager.js";

test("reconcileCrossLanguageWasmDiagnosticsImpl handles self-referential package extends without stack overflow", () => {
  // Simulates MSL root package `Modelica` containing `extends Modelica.Icons.Package;`
  // while `Modelica.Icons` is still lazy-indexed (not yet present as a child of `Modelica`).
  const symbols = new Map<number, SymbolEntry>();
  symbols.set(1, {
    id: 1,
    name: "Modelica",
    kind: "Package",
    parentId: null,
    resourceId: "modelica://lib/Modelica 4.1.0/package.mo",
    startOffset: 0,
    endOffset: 100,
    language: "modelica",
  } as SymbolEntry);
  symbols.set(2, {
    id: 2,
    name: "Modelica.Icons.Package",
    kind: "Extends",
    parentId: 1,
    resourceId: "modelica://lib/Modelica 4.1.0/package.mo",
    startOffset: 20,
    endOffset: 50,
    language: "modelica",
  } as SymbolEntry);
  symbols.set(10, {
    id: 10,
    name: "Servo",
    kind: "Class",
    parentId: null,
    resourceId: "file:///embed_1/Servo.mo",
    startOffset: 0,
    endOffset: 120,
    language: "modelica",
  } as SymbolEntry);

  const unifiedIndex: SymbolIndex = {
    symbols,
    byName: new Map([
      ["Modelica", [1]],
      ["Servo", [10]],
    ]),
    childrenOf: new Map([
      [null, [1, 10]],
      [1, [2]],
    ]),
    symbolsByResource: new Map([
      ["modelica://lib/Modelica 4.1.0/package.mo", [1, 2]],
      ["file:///embed_1/Servo.mo", [10]],
    ]),
  };

  const text = `model Servo\n  Modelica.Blocks.Sources.Trapezoid refAngle;\nend Servo;\n`;
  const diag: Diagnostic = {
    range: { start: { line: 1, character: 2 }, end: { line: 1, character: 35 } },
    severity: DiagnosticSeverity.Error,
    code: 2003,
    message: "Class or type 'Modelica.Blocks.Sources.Trapezoid' not found in scope.",
  };

  // Must not throw RangeError: Maximum call stack size exceeded
  const out = reconcileCrossLanguageWasmDiagnosticsImpl(
    [diag],
    unifiedIndex,
    null,
    null,
    "file:///embed_1/Servo.mo",
    "modelica",
    text,
  );
  assert.equal(out.length, 1);
});

test("ValidationService.filterPendingStdlibDiagnostics defers unresolved MSL errors until Modelica loads", () => {
  const connection: any = {
    onRequest: () => {},
    onNotification: () => {},
    sendNotification: () => {},
    sendDiagnostics: () => {},
    console: { info: () => {}, log: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  };
  const documents: any = { get: () => undefined, all: () => [], keys: () => [] };
  const documentManager = new DocumentManager(documents, () => ({ getText: () => null, getNode: () => null }));
  const workspaceManager = new WorkspaceManager(documentManager);
  const parserService = new ParserService(connection, documentManager, workspaceManager, documents);
  const validationService = new ValidationService(connection, documentManager, workspaceManager, parserService);

  const text = `model ElectroThermalServoDrive\n  import SI = Modelica.Units.SI;\n  parameter SI.Resistance R = 1.0;\n  annotation(uses(Modelica(version = "4.1.0")));\nend ElectroThermalServoDrive;\n`;
  const syntaxDiag: Diagnostic = {
    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
    severity: DiagnosticSeverity.Error,
    code: 1001,
    message: "Syntax error",
  };
  const siDiag: Diagnostic = {
    range: { start: { line: 2, character: 12 }, end: { line: 2, character: 25 } },
    severity: DiagnosticSeverity.Error,
    code: 2003,
    message: "Class or type 'SI.Resistance' not found in scope.",
  };

  // While Modelica@4.1.0 is declared but not yet loaded, M2003 is deferred while syntax errors remain
  validationService.declaredDependencies.push({ name: "Modelica", version: "4.1.0" });
  const whileLoading = validationService.filterPendingStdlibDiagnostics([syntaxDiag, siDiag], "modelica", text);
  assert.equal(whileLoading.length, 1);
  assert.equal(whileLoading[0]!.code, 1001);

  // Once Modelica@4.1.0 is loaded, all diagnostics pass through normally
  validationService.markDependencyLoaded("Modelica", "4.1.0");
  const afterLoad = validationService.filterPendingStdlibDiagnostics([syntaxDiag, siDiag], "modelica", text);
  assert.equal(afterLoad.length, 2);
});

test("reconcileCrossLanguageWasmDiagnosticsImpl does not suppress M2002 for undeclared local variable matching external component name", () => {
  const symbols = new Map<number, SymbolEntry>();
  symbols.set(1, {
    id: 1,
    name: "SO",
    kind: "Class",
    parentId: null,
    resourceId: "modelica://lib/Modelica 4.1.0/Blocks/Interfaces.mo",
    startOffset: 0,
    endOffset: 100,
    language: "modelica",
  } as SymbolEntry);
  symbols.set(2, {
    id: 2,
    name: "y",
    kind: "Component",
    parentId: 1,
    resourceId: "modelica://lib/Modelica 4.1.0/Blocks/Interfaces.mo",
    startOffset: 20,
    endOffset: 40,
    language: "modelica",
  } as SymbolEntry);
  symbols.set(10, {
    id: 10,
    name: "Test",
    kind: "Class",
    parentId: null,
    resourceId: "file:///workspace/Test.mo",
    startOffset: 0,
    endOffset: 80,
    language: "modelica",
  } as SymbolEntry);
  symbols.set(11, {
    id: 11,
    name: "x",
    kind: "Component",
    parentId: 10,
    resourceId: "file:///workspace/Test.mo",
    startOffset: 20,
    endOffset: 30,
    language: "modelica",
  } as SymbolEntry);

  const unifiedIndex: SymbolIndex = {
    symbols,
    byName: new Map([
      ["SO", [1]],
      ["y", [2]],
      ["Test", [10]],
      ["x", [11]],
    ]),
    childrenOf: new Map([
      [null, [1, 10]],
      [1, [2]],
      [10, [11]],
    ]),
    symbolsByResource: new Map([
      ["modelica://lib/Modelica 4.1.0/Blocks/Interfaces.mo", [1, 2]],
      ["file:///workspace/Test.mo", [10, 11]],
    ]),
  };

  const text = `model Test\n  Real x;\nequation\n  x = 10;\n  y = 10;\nend Test;\n`;
  const m2002Diag: Diagnostic = {
    range: { start: { line: 4, character: 2 }, end: { line: 4, character: 3 } },
    severity: DiagnosticSeverity.Error,
    code: "M2002",
    message: "Variable 'y' not found in scope.",
  };

  const out = reconcileCrossLanguageWasmDiagnosticsImpl(
    [m2002Diag],
    unifiedIndex,
    null,
    null,
    "file:///workspace/Test.mo",
    "modelica",
    text,
  );
  assert.equal(out.length, 1, "Undeclared 'y' must keep its M2002 diagnostic even if MSL defines SO.y");
  assert.equal(out[0]!.code, "M2002");

  // However, if Test explicitly imports SO.y, M2002 is resolved and suppressed
  symbols.set(12, {
    id: 12,
    name: "SO.y",
    kind: "Import",
    parentId: 10,
    resourceId: "file:///workspace/Test.mo",
    startOffset: 12,
    endOffset: 25,
    language: "modelica",
  } as SymbolEntry);
  unifiedIndex.symbolsByResource!.set("file:///workspace/Test.mo", [10, 11, 12]);
  const m2002DiagImported: Diagnostic = {
    range: { start: { line: 5, character: 2 }, end: { line: 5, character: 3 } },
    severity: DiagnosticSeverity.Error,
    code: "M2002",
    message: "Variable 'y' not found in scope.",
  };
  const outImported = reconcileCrossLanguageWasmDiagnosticsImpl(
    [m2002DiagImported],
    unifiedIndex,
    null,
    null,
    "file:///workspace/Test.mo",
    "modelica",
    `model Test\n  import SO.y;\n  Real x;\nequation\n  x = 10;\n  y = 10;\nend Test;\n`,
  );
  assert.equal(outImported.length, 0, "Imported SO.y should still resolve and clear M2002");
});
