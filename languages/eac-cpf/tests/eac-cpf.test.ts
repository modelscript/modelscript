// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser } from "@modelscript/dsl";
import { createWasmParser } from "@modelscript/dsl/bindings";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { eacCpfLanguage, lintEacCpfDocument, lintEacCpfSource, type GenericSyntaxNode } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/eac-cpf — Grammar, XML AST & Lints", () => {
  it("compiles eacCpfLanguage (xmlRules) into WASM GLR tables with zero unresolved conflicts", async () => {
    const buildResult = buildParser(eacCpfLanguage, { emitTablesBlob: true, tablesOnly: true });
    assert.equal(
      buildResult.conflicts?.length ?? 0,
      0,
      `Expected 0 unresolved conflicts, got: ${JSON.stringify(buildResult.conflicts)}`,
    );
    assert.ok(buildResult.tablesBlob && buildResult.tablesBlob.byteLength > 0, "Expected MSTB tablesBlob");

    const { parser } = await createWasmParser(buildResult.tablesBlob, {
      syntaxNames: buildResult.javascriptWrapper.syntaxNames,
    });

    for (const file of ["01-person-lovelace.eac", "02-corporate-body.eac-cpf.xml"]) {
      const source = fs.readFileSync(path.join(EXAMPLES_DIR, file), "utf-8");
      const tree = parser.parse(source);
      const hasError =
        typeof (tree.rootNode as { hasError?: unknown }).hasError === "function"
          ? (tree.rootNode as { hasError: () => boolean }).hasError()
          : Boolean((tree.rootNode as { hasError?: unknown }).hasError);
      assert.equal(hasError, false, `Expected error-free WASM parse for ${file}`);

      const cstDiags = lintEacCpfDocument(tree.rootNode as unknown as GenericSyntaxNode, source);
      const srcDiags = lintEacCpfSource(source);
      assert.deepEqual(cstDiags, [], `Expected 0 CST lint diagnostics for ${file}`);
      assert.deepEqual(srcDiags, [], `Expected 0 source lint diagnostics for ${file}`);
    }
  });

  it("emits EAC3001 missing-control, EAC3002 missing-cpf-description, EAC3003 missing-identity, EAC4001 invalid-entity-type, EAC4002 inverted-exist-dates, and EAC1002 mismatched-tag", () => {
    const emptyEac = `<eac-cpf></eac-cpf>`;
    const diagsEmpty = lintEacCpfSource(emptyEac);
    assert.ok(
      diagsEmpty.some((d) => d.id === "EAC3001"),
      "Expected EAC3001 missing-control",
    );
    assert.ok(
      diagsEmpty.some((d) => d.id === "EAC3002"),
      "Expected EAC3002 missing-cpf-description",
    );

    const broken = `<?xml version="1.0" encoding="UTF-8"?>
<eac-cpf>
  <control>
    <recordId>R-BAD</recordId>
  </control>
  <cpfDescription>
    <description>
      <existDates>
        <dateRange>
          <fromDate standardDate="1950-06-01">1950</fromDate>
          <toDate standardDate="1910-01-01">1910</toDate>
        </dateRange>
      </existDates>
    </description>
  </cpfDescription>
  <cpfDescription>
    <identity>
      <entityType>organization</entityType>
      <nameEntry><part>Bad Close</wrongTag></nameEntry>
    </identity>
  </cpfDescription>
</eac-cpf>`;

    const diags = lintEacCpfSource(broken);
    assert.ok(
      diags.some((d) => d.id === "EAC3003"),
      "Expected EAC3003 missing-identity",
    );
    assert.ok(
      diags.some((d) => d.id === "EAC4001"),
      "Expected EAC4001 invalid-entity-type",
    );
    assert.ok(
      diags.some((d) => d.id === "EAC4002"),
      "Expected EAC4002 inverted-exist-dates",
    );
    assert.ok(
      diags.some((d) => d.id === "EAC1002"),
      "Expected EAC1002 mismatched-tag",
    );
  });
});
