// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl/bindings";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lintCldfDocument, lintCldfSource, type GenericSyntaxNode } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { parser } = await createWasmParser(path.resolve(__dirname, "../dist/parser.wasm"));

describe("CLDF Table Schema (@modelscript/cldf)", () => {
  it("parses and validates wordlist.cldf.json with zero diagnostics", () => {
    const source = fs.readFileSync(path.resolve(__dirname, "../examples/wordlist.cldf.json"), "utf-8");
    const tree = parser.parse(source);
    const diags = lintCldfDocument(tree.rootNode as unknown as GenericSyntaxNode, source);
    assert.deepEqual(diags, [], `Expected zero diagnostics, got: ${JSON.stringify(diags)}`);
  });

  it("reports missing @context, missing dc:conformsTo, and missing tables", () => {
    const incomplete = JSON.stringify({
      "dc:title": "Incomplete CLDF package",
    });
    const tree = parser.parse(incomplete);
    const cstDiags = lintCldfDocument(tree.rootNode as unknown as GenericSyntaxNode, incomplete);
    const srcDiags = lintCldfSource(incomplete);

    for (const diags of [cstDiags, srcDiags]) {
      assert.ok(
        diags.some((d) => d.code === "CLDF2001"),
        "Expected CLDF2001 missing @context",
      );
      assert.ok(
        diags.some((d) => d.code === "CLDF2002"),
        "Expected CLDF2002 missing dc:conformsTo",
      );
      assert.ok(
        diags.some((d) => d.code === "CLDF2003"),
        "Expected CLDF2003 missing tables",
      );
    }
  });

  it("detects invalid foreignKeys referencing non-existent table url or column name", () => {
    const badFk = JSON.stringify({
      "@context": "http://www.w3.org/ns/csvw",
      "dc:conformsTo": "http://cldf.clld.org/v1.0/terms.rdf#Wordlist",
      tables: [
        {
          url: "forms.csv",
          tableSchema: {
            columns: [
              { name: "ID", datatype: "string" },
              { name: "Language_ID", datatype: "string" },
            ],
            foreignKeys: [
              {
                columnReference: "Language_ID",
                reference: {
                  resource: "missing_table.csv",
                  columnReference: "ID",
                },
              },
              {
                columnReference: "Language_ID",
                reference: {
                  resource: "languages.csv",
                  columnReference: "NonExistentColumn",
                },
              },
            ],
          },
        },
        {
          url: "languages.csv",
          tableSchema: {
            columns: [{ name: "ID", datatype: "string" }],
          },
        },
      ],
    });

    const tree = parser.parse(badFk);
    const diags = lintCldfDocument(tree.rootNode as unknown as GenericSyntaxNode, badFk);
    const fkErrors = diags.filter((d) => d.code === "CLDF3001");
    assert.equal(fkErrors.length, 2, `Expected 2 CLDF3001 errors, got: ${JSON.stringify(fkErrors)}`);
  });
});
