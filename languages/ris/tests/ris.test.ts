// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser } from "@modelscript/dsl";
import { createWasmParser } from "@modelscript/dsl/bindings";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  lintRisDocument,
  lintRisSource,
  risCstToCslJson,
  risLanguage,
  risToCslJson,
  type GenericSyntaxNode,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/ris — Grammar, Lints & CSL-JSON", () => {
  it("compiles risLanguage into WASM GLR tables with zero unresolved conflicts", async () => {
    const buildResult = buildParser(risLanguage, { emitTablesBlob: true, tablesOnly: true });
    assert.equal(
      buildResult.conflicts?.length ?? 0,
      0,
      `Expected 0 unresolved conflicts, got: ${JSON.stringify(buildResult.conflicts)}`,
    );
    assert.ok(buildResult.tablesBlob && buildResult.tablesBlob.byteLength > 0, "Expected MSTB tablesBlob");

    const { parser } = await createWasmParser(buildResult.tablesBlob, {
      syntaxNames: buildResult.javascriptWrapper.syntaxNames,
    });

    for (const file of ["01-journal-and-book.ris", "02-conference-and-thesis.ris"]) {
      const source = fs.readFileSync(path.join(EXAMPLES_DIR, file), "utf-8");
      const tree = parser.parse(source);
      const hasError =
        typeof (tree.rootNode as { hasError?: unknown }).hasError === "function"
          ? (tree.rootNode as { hasError: () => boolean }).hasError()
          : Boolean((tree.rootNode as { hasError?: unknown }).hasError);
      assert.equal(hasError, false, `Expected error-free WASM parse for ${file}`);

      const cstDiags = lintRisDocument(tree.rootNode as unknown as GenericSyntaxNode, source);
      const srcDiags = lintRisSource(source);
      assert.deepEqual(cstDiags, [], `Expected 0 CST lint diagnostics for ${file}`);
      assert.deepEqual(srcDiags, [], `Expected 0 source lint diagnostics for ${file}`);

      const cslFromCst = risCstToCslJson(tree.rootNode as unknown as GenericSyntaxNode, source);
      const cslFromSrc = risToCslJson(source);
      assert.deepEqual(cslFromCst, cslFromSrc);
    }
  });

  it("emits RIS2001 malformed-tag-line, RIS3001 missing-ty, RIS3002 missing-er, and RIS3003 invalid-year", () => {
    const noTy = `TI  - Orphan Record\nPY  - 2024\nER  - \n`;
    assert.ok(
      lintRisSource(noTy).some((d) => d.id === "RIS3001"),
      "Expected RIS3001 missing-ty",
    );

    const broken = ["TY  - JOUR", "TI - Missing second space", "PY  - 20x4", "Y1  - 2024/14/01/"].join("\n");
    const diags = lintRisSource(broken);
    assert.ok(
      diags.some((d) => d.id === "RIS2001"),
      "Expected RIS2001 malformed-tag-line",
    );
    assert.ok(
      diags.some((d) => d.id === "RIS3002"),
      "Expected RIS3002 missing-er",
    );
    assert.equal(
      diags.filter((d) => d.id === "RIS3003").length,
      2,
      "Expected 2 RIS3003 invalid-year diagnostics for PY and Y1",
    );
  });

  it("projects RIS records into CSL-JSON items via risToCslJson", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "01-journal-and-book.ris"), "utf-8");
    const items = risToCslJson(src);
    assert.equal(items.length, 2);

    const [article, book] = items;
    assert.ok(article && book);
    assert.equal(article.id, "lovelace-1843");
    assert.equal(article.type, "article-journal");
    assert.equal(article["container-title"], "Scientific Memoirs");
    assert.equal(article.volume, "3");
    assert.equal(article.page, "666-731");
    assert.deepEqual(article.issued, { "date-parts": [[1843, 8]] });
    assert.deepEqual(article.author, [
      { family: "Menabrea", given: "Luigi Federico" },
      { family: "Lovelace", given: "Ada" },
    ]);

    assert.equal(book.id, "babbage-1864");
    assert.equal(book.type, "book");
    assert.equal(book.ISBN, "9780521170253");
    assert.equal(book["publisher-place"], "London");
    assert.deepEqual(book.issued, { "date-parts": [[1864]] });
  });
});
