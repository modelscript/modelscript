// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser } from "@modelscript/dsl";
import { createWasmParser } from "@modelscript/dsl/bindings";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  HumdrumErrorCode,
  type HumdrumSyntaxNode,
  humdrumLanguage,
  lintHumdrumDocument,
  lintHumdrumSource,
  parseKernSubtoken,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { parser } = await createWasmParser(path.resolve(__dirname, "../dist/parser.wasm"));

describe("@modelscript/humdrum", () => {
  it("compiles humdrumLanguage with 0 unresolved GLR conflicts", () => {
    const built = buildParser(humdrumLanguage, {
      sourcePath: path.resolve(__dirname, "../src/language.ts"),
      emitTablesBlob: true,
      tablesOnly: true,
    });
    assert.ok(built.tablesBlob && built.tablesBlob.length > 0);
    assert.equal(built.conflicts?.length ?? 0, 0);
  });

  it("parses and lints a valid multi-spine Humdrum **kern chorale cleanly", () => {
    const sample = fs.readFileSync(path.resolve(__dirname, "../examples/chorale-sample.krn"), "utf-8");
    const tree = parser.parse(sample);
    const hasErr =
      typeof (tree.rootNode as unknown as HumdrumSyntaxNode).hasError === "function"
        ? (tree.rootNode as unknown as { hasError: () => boolean }).hasError()
        : Boolean(tree.rootNode.hasError);
    assert.equal(hasErr, false);
    const diags = lintHumdrumDocument(tree.rootNode as unknown as HumdrumSyntaxNode, sample);
    assert.deepEqual(diags, []);
  });

  it("detects inconsistent spine column count (H2001) and missing *- terminator (H2002)", () => {
    const bad = ["!! Missing terminator and wrong column count", "**kern\t**kern", "*M4/4\t*M4/4", "4c\t4e", "4d"].join(
      "\n",
    );
    const tree = parser.parse(bad);
    const diags = lintHumdrumDocument(tree.rootNode as unknown as HumdrumSyntaxNode, bad);
    assert.ok(diags.some((d) => d.code === HumdrumErrorCode.INCONSISTENT_SPINE_COUNT.code));
    assert.ok(diags.some((d) => d.code === HumdrumErrorCode.MISSING_SPINE_TERMINATOR.code));
  });

  it("detects invalid **kern duration/pitch tokens (H3001)", () => {
    const badTokens = ["**kern\t**kern", "4c\t4h", "c4\t4cC", "*-\t*-"].join("\n");
    const diags = lintHumdrumSource(badTokens);
    const invalidErrs = diags.filter((d) => d.code === HumdrumErrorCode.INVALID_KERN_TOKEN.code);
    assert.equal(invalidErrs.length, 3);

    const parsed = parseKernSubtoken("8.cc#");
    assert.equal(parsed.valid, true);
    if (parsed.valid) {
      assert.equal(parsed.midi, 73);
      assert.equal(parsed.duration, 8);
      assert.equal(parsed.dots, 1);
    }
  });

  it("detects parallel fifths and parallel octaves across adjacent 2+ spine chords (H4001)", () => {
    const parallelScore = [
      "**kern\t**kern",
      "*M4/4\t*M4/4",
      "=1\t=1",
      "4c\t4g",
      "4d\t4a",
      "4e\t4ee",
      "4f\t4ff",
      "*-\t*-",
    ].join("\n");
    const tree = parser.parse(parallelScore);
    const diags = lintHumdrumDocument(tree.rootNode as unknown as HumdrumSyntaxNode, parallelScore);
    const parallelDiags = diags.filter((d) => d.code === HumdrumErrorCode.PARALLEL_FIFTHS_OCTAVES.code);
    assert.equal(parallelDiags.length, 2);
    assert.ok(parallelDiags.some((d) => d.message.includes("Parallel fifths")));
    assert.ok(parallelDiags.some((d) => d.message.includes("Parallel octaves")));
  });
});
