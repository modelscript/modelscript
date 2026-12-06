// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl/bindings";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lintTextGridDocument, lintTextGridSource, type GenericSyntaxNode } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { parser } = await createWasmParser(path.resolve(__dirname, "../dist/parser.wasm"));

describe("Praat TextGrid (@modelscript/textgrid)", () => {
  it("parses and validates utterance.textgrid cleanly with zero diagnostics", () => {
    const source = fs.readFileSync(path.resolve(__dirname, "../examples/utterance.textgrid"), "utf-8");
    const tree = parser.parse(source);
    const diags = lintTextGridDocument(tree.rootNode as unknown as GenericSyntaxNode, source);
    assert.deepEqual(diags, [], `Expected zero diagnostics, got: ${JSON.stringify(diags)}`);
  });

  it("detects xmin > xmax, tier out of bounds, overlapping intervals, and size mismatch", () => {
    const badGlobalBounds = `File type = "ooTextFile"
Object class = "TextGrid"
xmin = 2.0
xmax = 1.0
tiers? <exists>
size = 0`;
    const gTree = parser.parse(badGlobalBounds);
    assert.ok(
      lintTextGridDocument(gTree.rootNode as unknown as GenericSyntaxNode, badGlobalBounds).some(
        (d) => d.code === "TG2001",
      ),
      "Expected TG2001 for xmin > xmax",
    );

    const outOfBounds = `File type = "ooTextFile"
Object class = "TextGrid"
xmin = 0
xmax = 2.0
tiers? <exists>
size = 1
item [1]:
    class = "IntervalTier"
    name = "words"
    xmin = 0
    xmax = 3.5
    intervals: size = 1
    intervals [1]:
        xmin = 0
        xmax = 1.0
        text = "hi"`;
    const oTree = parser.parse(outOfBounds);
    assert.ok(
      lintTextGridDocument(oTree.rootNode as unknown as GenericSyntaxNode, outOfBounds).some(
        (d) => d.code === "TG2002",
      ),
      "Expected TG2002 for tier bounds exceeding global xmax",
    );

    const overlapAndMismatch = `File type = "ooTextFile"
Object class = "TextGrid"
xmin = 0
xmax = 2.0
tiers? <exists>
size = 1
item [1]:
    class = "IntervalTier"
    name = "phones"
    xmin = 0
    xmax = 2.0
    intervals: size = 3
    intervals [1]:
        xmin = 0
        xmax = 1.2
        text = "a"
    intervals [2]:
        xmin = 0.8
        xmax = 2.0
        text = "b"`;
    const mTree = parser.parse(overlapAndMismatch);
    const diags = lintTextGridDocument(mTree.rootNode as unknown as GenericSyntaxNode, overlapAndMismatch);
    assert.ok(
      diags.some((d) => d.code === "TG2003"),
      "Expected TG2003 for overlapping intervals",
    );
    assert.ok(
      diags.some((d) => d.code === "TG2004"),
      "Expected TG2004 for tier size mismatch",
    );
    assert.ok(lintTextGridSource(overlapAndMismatch).some((d) => d.code === "TG2003"));
  });

  it("detects out-of-order points in TextTier", () => {
    const badPoints = `File type = "ooTextFile"
Object class = "TextGrid"
xmin = 0
xmax = 2.0
tiers? <exists>
size = 1
item [1]:
    class = "TextTier"
    name = "events"
    xmin = 0
    xmax = 2.0
    points: size = 2
    points [1]:
        number = 1.5
        mark = "late"
    points [2]:
        number = 0.5
        mark = "early"`;
    const tree = parser.parse(badPoints);
    assert.ok(
      lintTextGridDocument(tree.rootNode as unknown as GenericSyntaxNode, badPoints).some((d) => d.code === "TG2003"),
      "Expected TG2003 for out-of-order points",
    );
  });
});
