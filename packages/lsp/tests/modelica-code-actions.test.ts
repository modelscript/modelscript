// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import { Diagnostic, DiagnosticSeverity } from "vscode-languageserver";
import { TextDocument } from "vscode-languageserver-textdocument";
import { getModelicaQuickFixes } from "../src/services/modelica-code-actions.js";

test("getModelicaQuickFixes offers Declare Real and typo replacement for M2002", () => {
  const src = `model Test "hello"\n  Real x;\nequation\n  x = 10;\n  y = 10;\nend Test;\n`;
  const doc = TextDocument.create("file:///workspace/Test.mo", "modelica", 1, src);
  const diag: Diagnostic = {
    range: { start: { line: 4, character: 2 }, end: { line: 4, character: 3 } },
    severity: DiagnosticSeverity.Error,
    code: "M2002",
    message: "Variable 'y' not found in scope.",
  };

  const actions = getModelicaQuickFixes(doc, diag.range, [diag]);
  const declareFix = actions.find((a) => a.title === "Declare 'Real y;' in 'Test'");
  assert.ok(declareFix, `Expected Declare Real y quick fix, got: ${JSON.stringify(actions.map((a) => a.title))}`);
  assert.equal(declareFix.isPreferred, true);
  assert.deepEqual(declareFix.diagnostics, [diag]);
  const edits = declareFix.edit?.changes?.[doc.uri] ?? [];
  assert.equal(edits.length, 1);
  assert.equal(edits[0]!.range.start.line, 2);
  assert.equal(edits[0]!.range.start.character, 0);
  assert.equal(edits[0]!.newText, "  Real y;\n");

  const renameFix = actions.find((a) => a.title === "Change 'y' to 'x'");
  assert.ok(renameFix, "Expected typo suggestion 'Change y to x'");
  assert.equal(renameFix.edit?.changes?.[doc.uri]?.[0]?.newText, "x");
});

test("getModelicaQuickFixes infers Boolean and String types from equation context", () => {
  const src = ["model Flags", "  Real x;", "equation", "  flag = x > 0;", '  label = "ok";', "end Flags;", ""].join(
    "\n",
  );
  const doc = TextDocument.create("file:///workspace/Flags.mo", "modelica", 1, src);

  const flagDiag: Diagnostic = {
    range: { start: { line: 3, character: 2 }, end: { line: 3, character: 6 } },
    severity: DiagnosticSeverity.Error,
    code: 2002,
    message: "Variable 'flag' not found in scope.",
  };
  const labelDiag: Diagnostic = {
    range: { start: { line: 4, character: 2 }, end: { line: 4, character: 7 } },
    severity: DiagnosticSeverity.Error,
    code: "M2002",
    message: "Variable 'label' not found in scope.",
  };

  const flagActions = getModelicaQuickFixes(doc, flagDiag.range, [flagDiag]);
  assert.ok(flagActions.some((a) => a.title === "Declare 'Boolean flag;' in 'Flags'"));

  const labelActions = getModelicaQuickFixes(doc, labelDiag.range, [labelDiag]);
  assert.ok(labelActions.some((a) => a.title === "Declare 'String label;' in 'Flags'"));
});
