// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl/bindings";
import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { TeiErrorCode, lintTeiDocument, lintTeiSource, type GenericSyntaxNode } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { parser } = await createWasmParser(path.resolve(__dirname, "../dist/parser.wasm"));

describe("TEI Negative Lint Diagnostics Coverage (@modelscript/tei)", () => {
  it("reports T1001 PARSE_ERROR on malformed XML syntax", () => {
    const malformed = `<TEI><teiHeader><fileDesc><titleStmt><title>Broken</title></titleStmt></fileDesc></teiHeader><text><body><p>unclosed`;
    const tree = parser.parse(malformed);
    const cstDiags = lintTeiDocument(tree.rootNode as unknown as GenericSyntaxNode, malformed);
    const srcDiags = lintTeiSource(malformed);

    assert.ok(
      cstDiags.some((d) => d.code === TeiErrorCode.PARSE_ERROR.code),
      "Expected T1001 from CST linter",
    );
    assert.ok(
      srcDiags.some((d) => d.code === TeiErrorCode.PARSE_ERROR.code),
      "Expected T1001 from source linter",
    );
  });

  it("reports T1002 MISMATCHED_TAG when opening and closing XML tag names differ", () => {
    const mismatched = `<TEI>
  <teiHeader><fileDesc><titleStmt><title>Mismatch</title></titleStmt></fileDesc></teiHeader>
  <text><body><div><p>Text</q></div></body></text>
</TEI>`;
    const tree = parser.parse(mismatched);
    const cstDiags = lintTeiDocument(tree.rootNode as unknown as GenericSyntaxNode, mismatched);
    const srcDiags = lintTeiSource(mismatched);

    for (const diags of [cstDiags, srcDiags]) {
      const m = diags.find((d) => d.code === TeiErrorCode.MISMATCHED_TAG.code);
      assert.ok(m, "Expected T1002 mismatched-tag diagnostic");
      assert.equal(m.rule, "mismatched-tag");
      assert.ok(m.message.includes("p") && m.message.includes("q"));
    }
  });

  it("reports T2001 UNDECLARED_WITNESS for undeclared @wit sigla including multi-witness lists", () => {
    const xml = `<TEI>
  <teiHeader><fileDesc><titleStmt><title>Wit</title></titleStmt>
    <sourceDesc><listWit><witness xml:id="A">Codex A</witness></listWit></sourceDesc>
  </fileDesc></teiHeader>
  <text><body><p><app><lem wit="#A #X #Y">alpha</lem></app></p></body></text>
</TEI>`;
    const tree = parser.parse(xml);
    const diags = lintTeiDocument(tree.rootNode as unknown as GenericSyntaxNode, xml);
    const witDiags = diags.filter((d) => d.code === TeiErrorCode.UNDECLARED_WITNESS.code);
    assert.equal(witDiags.length, 2, "Expected T2001 for #X and #Y");
    assert.ok(witDiags.some((d) => d.message.includes("#X")));
    assert.ok(witDiags.some((d) => d.message.includes("#Y")));
  });

  it("reports T2002 BROKEN_REFERENCE for broken @ref and @target pointers", () => {
    const xml = `<TEI>
  <teiHeader><fileDesc><titleStmt><title>Ptr</title></titleStmt></fileDesc></teiHeader>
  <text><body><p xml:id="ok">
    <persName ref="#missing_pers">X</persName>
    <ptr target="#missing_ptr"/>
    <ptr target="#ok"/>
  </p></body></text>
</TEI>`;
    const diags = lintTeiSource(xml);
    const broken = diags.filter((d) => d.code === TeiErrorCode.BROKEN_REFERENCE.code);
    assert.equal(broken.length, 2, "Expected T2002 for #missing_pers and #missing_ptr only");
  });

  it("reports T3001 MISSING_TEI_HEADER unless requireTeiHeader is false", () => {
    const noHeader = `<TEI><text><body><p>Body without header</p></body></text></TEI>`;
    const tree = parser.parse(noHeader);
    const diagsStrict = lintTeiDocument(tree.rootNode as unknown as GenericSyntaxNode, noHeader);
    assert.ok(
      diagsStrict.some((d) => d.code === TeiErrorCode.MISSING_TEI_HEADER.code),
      "Expected T3001",
    );

    const diagsRelaxed = lintTeiDocument(tree.rootNode as unknown as GenericSyntaxNode, noHeader, {
      requireTeiHeader: false,
    });
    assert.equal(
      diagsRelaxed.some((d) => d.code === TeiErrorCode.MISSING_TEI_HEADER.code),
      false,
    );
  });

  it("reports T3002 EMPTY_APP when <app> has no <lem> or <rdg> child", () => {
    const emptyApp = `<TEI>
  <teiHeader><fileDesc><titleStmt><title>App</title></titleStmt></fileDesc></teiHeader>
  <text><body><p><app><note>only a note</note></app><app/></p></body></text>
</TEI>`;
    const diags = lintTeiSource(emptyApp);
    const emptyErrs = diags.filter((d) => d.code === TeiErrorCode.EMPTY_APP.code);
    assert.equal(emptyErrs.length, 2, "Expected two T3002 empty-app diagnostics");
  });

  it("reports T4001 INVALID_GAP_ATTRIBUTE for non-positive or non-numeric @quantity, @atLeast, @atMost", () => {
    const badGap = `<TEI>
  <teiHeader><fileDesc><titleStmt><title>Gap</title></titleStmt></fileDesc></teiHeader>
  <text><body><p>
    <gap reason="lost" quantity="0" unit="character"/>
    <gap reason="lost" atLeast="-2" unit="character"/>
    <gap reason="lost" atMost="many" unit="line"/>
    <gap reason="lost" quantity="2.5" unit="cm"/>
  </p></body></text>
</TEI>`;
    const diags = lintTeiSource(badGap);
    const gapErrs = diags.filter((d) => d.code === TeiErrorCode.INVALID_GAP_ATTRIBUTE.code);
    assert.equal(gapErrs.length, 3, "Expected T4001 on 0, -2, and 'many'; 2.5 is valid");
  });
});
