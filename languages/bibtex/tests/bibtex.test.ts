// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl/bindings";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  bibtexCstToCslJson,
  bibtexToCslJson,
  lintBibtexDocument,
  lintBibtexSource,
  type GenericSyntaxNode,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { parser } = await createWasmParser(path.resolve(__dirname, "../dist/parser.wasm"));

describe("BibTeX / BibLaTeX Language (@modelscript/bibtex)", () => {
  it("parses sample bibliography with @string, @preamble, @comment, and entries cleanly", () => {
    const source = fs.readFileSync(path.resolve(__dirname, "../examples/01-textual-scholarship.bib"), "utf-8");
    const tree = parser.parse(source);
    const diags = lintBibtexDocument(tree.rootNode as unknown as GenericSyntaxNode, source);
    assert.deepEqual(diags, [], `Expected zero diagnostics, got: ${JSON.stringify(diags)}`);
  });

  it("emits B2001 duplicate key, B2002 undefined macro, B3001 missing required fields, and B3002 invalid year/EDTF", () => {
    const brokenBib = `
@string{ cup = "Cambridge University Press" }

@article{dupKey,
  author = {Doe, Jane},
  title = {First Paper},
  journal = unknown_journal,
  year = {2024}
}

@book{dupKey,
  title = {Missing Author and Publisher},
  year = {not-a-year}
}

@inproceedings{proc1,
  author = {Smith, John},
  title = {Incomplete Conf},
  year = 2023
}

@manuscript{ms1,
  date = {2024-13-01}
}
`;
    const tree = parser.parse(brokenBib);
    const cstDiags = lintBibtexDocument(tree.rootNode as unknown as GenericSyntaxNode, brokenBib);
    const srcDiags = lintBibtexSource(brokenBib);

    for (const diags of [cstDiags, srcDiags]) {
      assert.ok(
        diags.some((d) => d.code === 2001),
        "Expected B2001 duplicate-citation-key",
      );
      assert.ok(
        diags.some((d) => d.code === 2002),
        "Expected B2002 undefined-macro",
      );
      assert.ok(
        diags.some((d) => d.code === 3001),
        "Expected B3001 missing-required-field",
      );
      assert.ok(
        diags.some((d) => d.code === 3002),
        "Expected B3002 invalid-year-or-edtf",
      );
    }
  });

  it("projects BibTeX entries into CSL-JSON items with macro expansion and name parsing", () => {
    const source = fs.readFileSync(path.resolve(__dirname, "../examples/01-textual-scholarship.bib"), "utf-8");
    const tree = parser.parse(source);

    const fromSource = bibtexToCslJson(source);
    const fromCst = bibtexCstToCslJson(tree.rootNode as unknown as GenericSyntaxNode, source);

    for (const items of [fromSource, fromCst]) {
      assert.equal(items.length, 4);
      const west = items.find((i) => i.id === "west1973");
      assert.ok(west);
      assert.equal(west.type, "article-journal");
      assert.equal(west["container-title"], "Journal of Roman Studies");
      assert.deepEqual(west.author, [{ family: "West", given: "Martin L." }]);
      assert.deepEqual(west.issued, { "date-parts": [[1973, 1]] });
      assert.equal(west.page, "12-29");

      const reynolds = items.find((i) => i.id === "reynolds1991");
      assert.ok(reynolds);
      assert.equal(reynolds.type, "book");
      assert.equal(reynolds.publisher, "Cambridge University Press");
      assert.equal(reynolds.author?.length, 2);

      const ms = items.find((i) => i.id === "mediceus49");
      assert.ok(ms);
      assert.equal(ms.type, "manuscript");
      assert.deepEqual(ms.issued, { raw: "0450~/0500~" });
    }
  });
});
