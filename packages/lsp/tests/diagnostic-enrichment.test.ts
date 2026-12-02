// SPDX-License-Identifier: AGPL-3.0-or-later

import { lintCSource } from "@modelscript/c";
import { allModelicaLints } from "@modelscript/modelica";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CodeActionKind, Diagnostic, DiagnosticSeverity, DiagnosticTag } from "vscode-languageserver";
import { TextDocument } from "vscode-languageserver-textdocument";
import { deduplicateAllDiagnostics } from "../src/services/diagnostic-dedup.js";
import {
  applyInlineSuppressions,
  applySeverityProfile,
  enrichDiagnosticMetadata,
  filterCascadingSyntaxSubtreeDiagnostics,
  getCommentPrefixForLang,
  mapDiagnosticTags,
} from "../src/services/validation/diagnostic-enrichment.js";
import {
  applyDiagnosticFiltersImpl,
  normalizePluginDiagnostics,
} from "../src/services/validation/polyglot-validator.js";
import { convertWasmLintDiagnosticsToLsp } from "../src/services/validation/syntax-and-wasm-diagnostics.js";
import { collectUniversalDiagnosticCodeActions } from "../src/services/validation/universal-code-actions.js";

describe("Diagnostic Enrichment & Universal Lint Surfacing", () => {
  it("normalizePluginDiagnostics preserves tags, relatedInformation, data.rule, codeDescription, and multi-line ranges", () => {
    const src = ["int f(void) {", "  return 1;", "  int a = 2;", "  int b = 3;", "}"].join("\n");
    const doc = TextDocument.create("file:///test.c", "c", 1, src);
    const startOffset = src.indexOf("int a = 2;");
    const endOffset = src.indexOf("int b = 3;") + "int b = 3;".length;
    const retStart = src.indexOf("return 1;");
    const retEnd = retStart + "return 1;".length;

    const diags = normalizePluginDiagnostics(
      [
        {
          code: 8404,
          rule: "unreachable-code",
          severity: "warning",
          message: "Unreachable code.",
          startOffset,
          endOffset,
          tags: ["unnecessary"],
          relatedInformation: [
            {
              message: "Control flow terminated here.",
              startOffset: retStart,
              endOffset: retEnd,
            },
          ],
          codeDescription: { href: "https://modelscript.org/docs/diagnostics/c/unreachable-code" },
        },
      ],
      "c",
      src,
      doc,
      (_t, _l, c) => c + 1,
    );

    assert.equal(diags.length, 1);
    const d = diags[0]!;
    assert.deepEqual(d.range, {
      start: { line: 2, character: 2 },
      end: { line: 3, character: 12 },
    });
    assert.deepEqual(d.tags, [DiagnosticTag.Unnecessary]);
    assert.equal(d.relatedInformation?.length, 1);
    assert.equal(d.relatedInformation![0]!.location.uri, "file:///test.c");
    assert.equal(d.relatedInformation![0]!.location.range.start.line, 1);
    assert.equal((d.data as { rule?: string })?.rule, "unreachable-code");
    assert.equal(d.codeDescription?.href, "https://modelscript.org/docs/diagnostics/c/unreachable-code");
  });

  it("mapDiagnosticTags performs convention-based auto-tagging for Unnecessary and Deprecated", () => {
    assert.deepEqual(mapDiagnosticTags(undefined, "unreachable-code", "Unreachable"), [DiagnosticTag.Unnecessary]);
    assert.deepEqual(mapDiagnosticTags(undefined, "unused-variable", "Unused 'x'"), [DiagnosticTag.Unnecessary]);
    assert.deepEqual(mapDiagnosticTags(undefined, "dead_code_block", "Dead"), [DiagnosticTag.Unnecessary]);
    assert.deepEqual(mapDiagnosticTags(undefined, "deprecated-api", "Old API"), [DiagnosticTag.Deprecated]);
    assert.deepEqual(mapDiagnosticTags(undefined, undefined, "Symbol 'foo' is deprecated."), [
      DiagnosticTag.Deprecated,
    ]);
    assert.equal(mapDiagnosticTags(undefined, "type-mismatch", "Expected Real"), undefined);
  });

  it("convertWasmLintDiagnosticsToLsp supports hint severity, tags, and data.rule", () => {
    const src = "model M\n  Real x;\nend M;\n";
    const doc = TextDocument.create("file:///M.mo", "modelica", 1, src);
    const plugin = {
      id: "modelica",
      name: "Modelica",
      languageDef: {
        lints: {
          unusedVar: {
            code: 4999,
            severity: "hint",
            tags: ["unnecessary" as const],
            message: (target: { text: string }) => `Unused variable '${target.text}'.`,
          },
        },
        errorCodes: {
          4999: {
            code: 4999,
            rule: "unused-variable",
            severity: "hint",
            message: (name: string) => `Unused variable '${name}'.`,
          },
        },
      },
    };
    const startOff = src.indexOf("x;");
    const res = convertWasmLintDiagnosticsToLsp(
      undefined,
      [{ startOffset: startOff, endOffset: startOff + 1, code: 4999, lintName: "unusedVar" }],
      doc,
      plugin as never,
      src,
    );

    assert.equal(res.length, 1);
    assert.equal(res[0]!.severity, DiagnosticSeverity.Hint);
    assert.deepEqual(res[0]!.tags, [DiagnosticTag.Unnecessary]);
    assert.equal((res[0]!.data as { rule?: string })?.rule, "unused-variable");
  });

  it("applyDiagnosticFiltersImpl attaches generalized codeDescription and filters disabledRules by data.rule", () => {
    const diags: Diagnostic[] = [
      {
        severity: DiagnosticSeverity.Warning,
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
        code: "F201",
        source: "fortran",
        message: "Implicit none missing.",
        data: { rule: "missing-implicit-none", langId: "fortran" },
      },
      {
        severity: DiagnosticSeverity.Warning,
        range: { start: { line: 1, character: 0 }, end: { line: 1, character: 5 } },
        code: "V101",
        source: "vhdl",
        message: "Unused signal 's'.",
        data: { rule: "unused-signal", langId: "vhdl" },
      },
    ];

    const filtered = applyDiagnosticFiltersImpl({ disabledRules: ["missing-implicit-none"] }, diags, {
      langId: "vhdl",
    });
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0]!.code, "V101");
    assert.deepEqual(filtered[0]!.tags, [DiagnosticTag.Unnecessary]);
    assert.equal(
      filtered[0]!.codeDescription?.href,
      "https://modelscript.org/reference/linter-rules?rule=unused-signal#vhdl",
    );

    const enrichedOnly = applyDiagnosticFiltersImpl({}, [diags[0]!], { langId: "fortran" });
    assert.equal(
      enrichedOnly[0]!.codeDescription?.href,
      "https://modelscript.org/reference/linter-rules?rule=missing-implicit-none#fortran",
    );

    const moEnriched = enrichDiagnosticMetadata(
      {
        severity: DiagnosticSeverity.Error,
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
        code: "M3001",
        message: "Type mismatch.",
      },
      "modelica",
    );
    assert.equal(
      moEnriched.codeDescription?.href,
      "https://modelscript.org/reference/linter-rules?rule=M3001#modelica",
    );
  });

  it("applyInlineSuppressions suppresses matching rules across comment syntaxes and flags unused suppressions", () => {
    const cSrc = [
      "// modelscript-disable-next-line unreachable-code",
      "  int dead = 1;",
      "// modelscript-disable-next-line unused-variable",
      "  int alive = 2;",
    ].join("\n");

    const cDiags: Diagnostic[] = [
      {
        severity: DiagnosticSeverity.Warning,
        range: { start: { line: 1, character: 2 }, end: { line: 1, character: 15 } },
        code: 8404,
        message: "Unreachable code.",
        data: { rule: "unreachable-code", langId: "c" },
      },
    ];

    const outC = applyInlineSuppressions(cDiags, cSrc, "c");
    assert.equal(outC.length, 1);
    assert.equal(outC[0]!.code, "unused-suppression");
    assert.equal(outC[0]!.severity, DiagnosticSeverity.Hint);
    assert.deepEqual(outC[0]!.tags, [DiagnosticTag.Unnecessary]);
    assert.equal(outC[0]!.range.start.line, 2);

    const pySrc = "# modelscript-disable-next-line unused-import\nimport os\n";
    const pyOut = applyInlineSuppressions(
      [
        {
          severity: DiagnosticSeverity.Warning,
          range: { start: { line: 1, character: 0 }, end: { line: 1, character: 9 } },
          code: "unused-import",
          message: "Unused import 'os'.",
          data: { rule: "unused-import" },
        },
      ],
      pySrc,
      "python",
    );
    assert.equal(pyOut.length, 0);

    const vhdlSrc = "-- modelscript-disable-line V101\nsignal s : bit;\n";
    const vhdlOut = applyInlineSuppressions(
      [
        {
          severity: DiagnosticSeverity.Warning,
          range: { start: { line: 1, character: 0 }, end: { line: 1, character: 15 } },
          code: "V101",
          message: "Unused signal.",
          data: { rule: "unused-signal" },
        },
      ],
      vhdlSrc,
      "vhdl",
    );
    // disable-line on line 0 does not match line 1 -> emits unused-suppression on line 0 + keeps V101 on line 1
    assert.equal(vhdlOut.length, 2);
    assert.equal(getCommentPrefixForLang("vhdl").line, "--");
    assert.equal(getCommentPrefixForLang("fortran").line, "!");
    assert.deepEqual(getCommentPrefixForLang("urdf").block, ["<!--", "-->"]);
  });

  it("deduplicateAllDiagnostics merges tags/relatedInformation and collapses overlapping UNREACHABLE_CODE + MISRA_2_1_UNREACHABLE_CODE", () => {
    const d1: Diagnostic = {
      severity: DiagnosticSeverity.Warning,
      range: { start: { line: 3, character: 2 }, end: { line: 5, character: 10 } },
      code: 8404,
      source: "c",
      message: "Unreachable code.",
      tags: [DiagnosticTag.Unnecessary],
      relatedInformation: [
        {
          location: {
            uri: "file:///a.c",
            range: { start: { line: 2, character: 2 }, end: { line: 2, character: 11 } },
          },
          message: "Control flow terminated here.",
        },
      ],
      data: { rule: "unreachable-code", langId: "c" },
    };
    const d2: Diagnostic = {
      severity: DiagnosticSeverity.Error,
      range: { start: { line: 3, character: 2 }, end: { line: 3, character: 12 } },
      code: "MISRA_2_1_UNREACHABLE_CODE",
      source: "c-misra",
      message: "MISRA C:2012 Rule 2.1: Unreachable code.",
      data: { rule: "2.1" },
    };

    const deduped = deduplicateAllDiagnostics([d1, d2]);
    assert.equal(deduped.length, 1);
    assert.deepEqual(deduped[0]!.range, d1.range);
    assert.deepEqual(deduped[0]!.tags, [DiagnosticTag.Unnecessary]);
    assert.equal(deduped[0]!.relatedInformation?.length, 1);
  });

  it("end-to-end C linter + normalizePluginDiagnostics surfaces multi-statement dead code with Unnecessary tag and relatedInformation", () => {
    const src = [
      "int compute(int x) {",
      "  return x + 1;",
      "  int dead1 = 10;",
      "  int dead2 = dead1 + 20;",
      "  return dead2;",
      "}",
    ].join("\n");
    const rawDiags = lintCSource(src);
    const doc = TextDocument.create("file:///dead.c", "c", 1, src);
    const lspDiags = applyDiagnosticFiltersImpl(
      {},
      normalizePluginDiagnostics(rawDiags, "c", src, doc, (_t, _l, c) => c + 1),
      { text: src, langId: "c", uri: "file:///dead.c" },
    );

    const unreachable = lspDiags.filter((d) => (d.data as { rule?: string } | undefined)?.rule === "unreachable-code");
    assert.equal(unreachable.length, 1);
    const diag = unreachable[0]!;
    assert.equal(diag.range.start.line, 2);
    assert.equal(diag.range.end.line, 4);
    assert.deepEqual(diag.tags, [DiagnosticTag.Unnecessary]);
    assert.equal(diag.relatedInformation?.length, 1);
    assert.equal(diag.relatedInformation![0]!.location.range.start.line, 1);
    assert.ok(diag.relatedInformation![0]!.message.includes("terminated"));
    assert.ok(enrichDiagnosticMetadata(diag, "c").codeDescription?.href.includes("unreachable-code"));
  });

  it("applySeverityProfile adjusts Unnecessary and Deprecated severities by profile", () => {
    const unnecessaryWarn: Diagnostic = {
      severity: DiagnosticSeverity.Warning,
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
      tags: [DiagnosticTag.Unnecessary],
      message: "Unused variable 'x'.",
    };
    const deprecatedHint: Diagnostic = {
      severity: DiagnosticSeverity.Hint,
      range: { start: { line: 1, character: 0 }, end: { line: 1, character: 5 } },
      tags: [DiagnosticTag.Deprecated],
      message: "Deprecated API.",
    };

    assert.equal(
      applySeverityProfile(unnecessaryWarn, { lintProfile: "default" }).severity,
      DiagnosticSeverity.Warning,
    );
    assert.equal(applySeverityProfile(unnecessaryWarn, { lintProfile: "relaxed" }).severity, DiagnosticSeverity.Hint);
    assert.equal(applySeverityProfile(unnecessaryWarn, { unnecessaryAsHint: true }).severity, DiagnosticSeverity.Hint);
    assert.equal(applySeverityProfile(deprecatedHint, { lintProfile: "strict" }).severity, DiagnosticSeverity.Warning);
    assert.equal(applySeverityProfile(deprecatedHint, { lintProfile: "misra" }).severity, DiagnosticSeverity.Warning);
  });

  it("filterCascadingSyntaxSubtreeDiagnostics suppresses secondary semantic lints near syntax errors but preserves distant ones", () => {
    const syntaxDiags: Diagnostic[] = [
      {
        severity: DiagnosticSeverity.Error,
        range: { start: { line: 3, character: 2 }, end: { line: 3, character: 10 } },
        code: "1001",
        message: "Syntax error.",
      },
    ];
    const semanticDiags: Diagnostic[] = [
      {
        severity: DiagnosticSeverity.Warning,
        range: { start: { line: 4, character: 2 }, end: { line: 4, character: 8 } },
        code: "C8401",
        message: "Undeclared identifier due to broken syntax.",
      },
      {
        severity: DiagnosticSeverity.Warning,
        range: { start: { line: 12, character: 2 }, end: { line: 12, character: 8 } },
        code: "C8413",
        message: "Unused variable 'z'.",
      },
    ];
    const kept = filterCascadingSyntaxSubtreeDiagnostics(semanticDiags, syntaxDiags);
    assert.equal(kept.length, 1);
    assert.equal(kept[0]!.code, "C8413");
  });

  it("collectUniversalDiagnosticCodeActions provides CompilerLint.fixes, dead/unused fixes, disable actions across comment styles, and SourceFixAll", () => {
    const src = [
      "// modelscript-disable-next-line unused-variable",
      "int alive = 1;",
      "import UnusedMod;",
      "int f(void) {",
      "  int unusedVar = 2;",
      "  return 1;",
      "  int dead1 = 3;",
      "  int dead2 = 4;",
      "}",
      "int ok = 5; // modelscript-disable-line dead-code",
    ].join("\n");
    const doc = TextDocument.create("file:///demo.c", "c", 1, src);

    const unusedSupp1: Diagnostic = {
      severity: DiagnosticSeverity.Hint,
      tags: [DiagnosticTag.Unnecessary],
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 48 } },
      code: "unused-suppression",
      message: "Unused suppression.",
      data: { rule: "unused-suppression", langId: "c" },
    };
    const unusedSupp2: Diagnostic = {
      severity: DiagnosticSeverity.Hint,
      tags: [DiagnosticTag.Unnecessary],
      range: { start: { line: 9, character: 12 }, end: { line: 9, character: 50 } },
      code: "unused-suppression",
      message: "Unused inline suppression.",
      data: { rule: "unused-suppression", langId: "c" },
    };
    const unusedImportDiag: Diagnostic = {
      severity: DiagnosticSeverity.Warning,
      tags: [DiagnosticTag.Unnecessary],
      range: { start: { line: 2, character: 0 }, end: { line: 2, character: 17 } },
      code: 2024,
      message: "Unused import 'UnusedMod'.",
      data: { rule: "unused-import", langId: "c" },
    };
    const varOff = src.indexOf("unusedVar");
    const unusedVarDiag: Diagnostic = {
      severity: DiagnosticSeverity.Warning,
      tags: [DiagnosticTag.Unnecessary],
      range: {
        start: doc.positionAt(varOff),
        end: doc.positionAt(varOff + "unusedVar".length),
      },
      code: 8413,
      message: "Unused variable 'unusedVar'.",
      data: { rule: "unused-variable", langId: "c" },
    };
    const unreachableDiag: Diagnostic = {
      severity: DiagnosticSeverity.Warning,
      tags: [DiagnosticTag.Unnecessary],
      range: { start: { line: 6, character: 2 }, end: { line: 7, character: 12 } },
      code: 8404,
      message: "Unreachable code.",
      data: { rule: "unreachable-code", langId: "c" },
    };
    const lintFixDiag: Diagnostic = {
      severity: DiagnosticSeverity.Warning,
      range: { start: { line: 1, character: 4 }, end: { line: 1, character: 9 } },
      code: 9001,
      message: "Custom lint issue.",
      data: { lintName: "customLint", rule: "custom-lint", langId: "c" },
    };

    const actions = collectUniversalDiagnosticCodeActions({
      document: doc,
      diagnostics: [unusedSupp1, unusedSupp2, unusedImportDiag, unusedVarDiag, unreachableDiag, lintFixDiag],
      plugin: {
        id: "c",
        languageDef: {
          lints: {
            customLint: {
              code: 9001,
              fixes: [
                {
                  title: "Apply multi-edit custom fix",
                  isPreferred: true,
                  generateEdit: () => [
                    { startOffset: src.indexOf("alive"), endOffset: src.indexOf("alive") + 5, newText: "live" },
                  ],
                },
              ],
            },
          },
        },
      },
    });

    const titles = actions.map((a) => a.title);
    assert.ok(titles.includes("Remove unused suppression comment"));
    assert.ok(titles.includes("Remove unused import"));
    assert.ok(titles.includes("Prefix 'unusedVar' with '_'"));
    assert.ok(titles.includes("Remove unreachable code"));
    assert.ok(titles.includes("Apply multi-edit custom fix"));
    assert.ok(titles.includes("Disable 'unreachable-code' on this line"));

    // Verify full-line vs inline unused-suppression removal edits
    const suppRemovals = actions.filter((a) => a.title === "Remove unused suppression comment");
    assert.equal(suppRemovals.length, 2);
    assert.deepEqual(suppRemovals[0]!.edit!.changes!["file:///demo.c"]![0]!.range, {
      start: { line: 0, character: 0 },
      end: { line: 1, character: 0 },
    });
    assert.deepEqual(suppRemovals[1]!.edit!.changes!["file:///demo.c"]![0]!.range, {
      start: { line: 9, character: 11 },
      end: { line: 9, character: 50 },
    });

    // Verify SourceFixAll batches preferred non-overlapping edits
    const fixAll = actions.find((a) => a.kind === CodeActionKind.SourceFixAll);
    assert.ok(fixAll);
    assert.equal(fixAll!.edit!.changes!["file:///demo.c"]!.length, 3);

    // Verify comment styles for disable-next-line across languages
    for (const [langId, ruleSlug, expectedPrefix] of [
      ["python", "unused-import", "# modelscript-disable-next-line unused-import"],
      ["vhdl", "unused-signal", "-- modelscript-disable-next-line unused-signal"],
      ["fortran", "dead-code", "! modelscript-disable-next-line dead-code"],
      ["urdf", "bad-link", "<!-- modelscript-disable-next-line bad-link -->"],
    ] as const) {
      const lDoc = TextDocument.create(`file:///test.${langId}`, langId, 1, "  stmt\n");
      const lActions = collectUniversalDiagnosticCodeActions({
        document: lDoc,
        diagnostics: [
          {
            severity: DiagnosticSeverity.Warning,
            range: { start: { line: 0, character: 2 }, end: { line: 0, character: 6 } },
            code: "R1",
            message: "msg",
            data: { rule: ruleSlug },
          },
        ],
        plugin: { id: langId },
      });
      const disable = lActions.find((a) => a.title.startsWith("Disable "));
      assert.ok(disable);
      assert.equal(disable!.edit!.changes![lDoc.uri]![0]!.newText.trim(), expectedPrefix);
    }
  });

  it("Modelica declarative CompilerLint.fixes on M1003 and M4146 produce valid quick fixes via collectUniversalDiagnosticCodeActions", () => {
    const src = ["model Demo", "  parameter Real k;", "  Real a[0] = {};", "end Demo;"].join("\n");
    const doc = TextDocument.create("file:///Demo.mo", "modelica", 1, src);

    const kOff = src.indexOf("k;");
    const m4146: Diagnostic = {
      severity: DiagnosticSeverity.Warning,
      range: { start: doc.positionAt(kOff), end: doc.positionAt(kOff + 1) },
      code: 4146,
      message: "Parameter 'k' has no value.",
      data: { lintName: "parameterNoValue", langId: "modelica" },
    };
    const emptyArrOff = src.indexOf("{}");
    const m1003: Diagnostic = {
      severity: DiagnosticSeverity.Error,
      range: { start: doc.positionAt(emptyArrOff), end: doc.positionAt(emptyArrOff + 2) },
      code: 1003,
      message: "Parse error: Empty array constructors are not valid in Modelica.",
      data: { lintName: "emptyArrayConstructor", langId: "modelica" },
    };

    const actions = collectUniversalDiagnosticCodeActions({
      document: doc,
      diagnostics: [m4146, m1003],
      plugin: {
        id: "modelica",
        languageDef: { lints: allModelicaLints },
      },
    });

    const initFix = actions.find((a) => a.title === "Initialize parameter 'k' with '= 0.0'");
    assert.ok(initFix);
    assert.equal(initFix!.edit!.changes![doc.uri]![0]!.newText, " = 0.0");

    const arrFix = actions.find((a) => a.title === "Replace empty array constructor with 'fill(0.0, 0)'");
    assert.ok(arrFix);
    assert.equal(arrFix!.edit!.changes![doc.uri]![0]!.newText, "fill(0.0, 0)");

    const fixAll = actions.find((a) => a.kind === CodeActionKind.SourceFixAll);
    assert.ok(fixAll);
    assert.equal(fixAll!.edit!.changes![doc.uri]!.length, 2);
  });
});
