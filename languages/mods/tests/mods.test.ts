// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser } from "@modelscript/dsl";
import { createWasmParser } from "@modelscript/dsl/bindings";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  lintModsDocument,
  lintModsSource,
  modsCstToCslJson,
  modsLanguage,
  modsToCslJson,
  type GenericSyntaxNode,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/mods — Grammar, XML AST, Lints & CSL-JSON", () => {
  it("compiles modsLanguage (xmlRules) into WASM GLR tables with zero unresolved conflicts", async () => {
    const buildResult = buildParser(modsLanguage, { emitTablesBlob: true, tablesOnly: true });
    assert.equal(
      buildResult.conflicts?.length ?? 0,
      0,
      `Expected 0 unresolved conflicts, got: ${JSON.stringify(buildResult.conflicts)}`,
    );
    assert.ok(buildResult.tablesBlob && buildResult.tablesBlob.byteLength > 0, "Expected MSTB tablesBlob");

    const { parser } = await createWasmParser(buildResult.tablesBlob, {
      syntaxNames: buildResult.javascriptWrapper.syntaxNames,
    });

    for (const file of ["01-single-book.mods", "02-collection.mods.xml"]) {
      const source = fs.readFileSync(path.join(EXAMPLES_DIR, file), "utf-8");
      const tree = parser.parse(source);
      const hasError =
        typeof (tree.rootNode as { hasError?: unknown }).hasError === "function"
          ? (tree.rootNode as { hasError: () => boolean }).hasError()
          : Boolean((tree.rootNode as { hasError?: unknown }).hasError);
      assert.equal(hasError, false, `Expected error-free WASM parse for ${file}`);

      const cstDiags = lintModsDocument(tree.rootNode as unknown as GenericSyntaxNode, source);
      const srcDiags = lintModsSource(source);
      assert.deepEqual(cstDiags, [], `Expected 0 CST lint diagnostics for ${file}`);
      assert.deepEqual(srcDiags, [], `Expected 0 source lint diagnostics for ${file}`);

      const cslFromCst = modsCstToCslJson(tree.rootNode as unknown as GenericSyntaxNode, source);
      const cslFromSrc = modsToCslJson(source);
      assert.deepEqual(cslFromCst, cslFromSrc);
    }
  });

  it("emits MODS3001 missing-title-info, MODS3002 missing-title, MODS4001 invalid-role-term, and MODS1002 mismatched-tag", () => {
    const missingTitleInfo = `<mods><originInfo><dateIssued>2024</dateIssued></originInfo></mods>`;
    const diags1 = lintModsSource(missingTitleInfo);
    assert.ok(
      diags1.some((d) => d.id === "MODS3001"),
      "Expected MODS3001 missing-title-info",
    );

    const broken = `<modsCollection>
  <mods>
    <titleInfo><subTitle>Missing main title</subTitle></titleInfo>
    <name>
      <namePart>Doe, Jane</namePart>
      <role><roleTerm type="code">boguscode</roleTerm></role>
    </name>
  </mods>
  <mods>
    <titleInfo><title>Mismatched</wrongTag></titleInfo>
  </mods>
</modsCollection>`;

    const diags2 = lintModsSource(broken);
    assert.ok(
      diags2.some((d) => d.id === "MODS3002"),
      "Expected MODS3002 missing-title",
    );
    assert.ok(
      diags2.some((d) => d.id === "MODS4001"),
      "Expected MODS4001 invalid-role-term",
    );
    assert.ok(
      diags2.some((d) => d.id === "MODS1002"),
      "Expected MODS1002 mismatched-tag",
    );
  });

  it("projects MODS records into CSL-JSON items via modsToCslJson", () => {
    const bookSrc = fs.readFileSync(path.join(EXAMPLES_DIR, "01-single-book.mods"), "utf-8");
    const [book] = modsToCslJson(bookSrc);
    assert.ok(book);
    assert.equal(book.id, "babbage-1864");
    assert.equal(book.type, "book");
    assert.equal(book.title, "Passages from the Life of a Philosopher");
    assert.deepEqual(book.author, [{ family: "Babbage", given: "Charles" }]);
    assert.deepEqual(book.issued, { "date-parts": [[1864]] });
    assert.equal(book["publisher-place"], "London");

    const colSrc = fs.readFileSync(path.join(EXAMPLES_DIR, "02-collection.mods.xml"), "utf-8");
    const [article] = modsToCslJson(colSrc);
    assert.ok(article);
    assert.equal(article.type, "article-journal");
    assert.equal(article["container-title"], "Scientific Memoirs");
    assert.equal(article.volume, "3");
    assert.equal(article.page, "666-731");
    assert.equal(article.DOI, "10.1000/analytical-engine-1843");
    assert.deepEqual(article.translator, [{ family: "Lovelace", given: "Ada" }]);
  });
});
