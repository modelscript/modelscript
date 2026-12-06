// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser } from "@modelscript/dsl";
import { createWasmParser } from "@modelscript/dsl/bindings";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  extractSpeakerNetwork,
  FountainErrorCode,
  fountainLanguage,
  type FountainSyntaxNode,
  lintFountainDocument,
  lintFountainSource,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { parser } = await createWasmParser(path.resolve(__dirname, "../dist/parser.wasm"));

describe("@modelscript/fountain", () => {
  it("compiles fountainLanguage with 0 unresolved GLR conflicts", () => {
    const built = buildParser(fountainLanguage, {
      sourcePath: path.resolve(__dirname, "../src/language.ts"),
      emitTablesBlob: true,
      tablesOnly: true,
    });
    assert.ok(built.tablesBlob && built.tablesBlob.length > 0);
    assert.equal(built.conflicts?.length ?? 0, 0);
  });

  it("parses and lints a valid Fountain screenplay cleanly", () => {
    const sample = fs.readFileSync(path.resolve(__dirname, "../examples/observatory.fountain"), "utf-8");
    const tree = parser.parse(sample);
    const hasErr =
      typeof (tree.rootNode as unknown as FountainSyntaxNode).hasError === "function"
        ? (tree.rootNode as unknown as { hasError: () => boolean }).hasError()
        : Boolean(tree.rootNode.hasError);
    assert.equal(hasErr, false);
    const diags = lintFountainDocument(tree.rootNode as unknown as FountainSyntaxNode, sample);
    assert.deepEqual(diags, []);
  });

  it("detects empty/malformed scene headings (F2001), empty title keys (F2002), and orphan dialogue (F3001)", () => {
    const flawed = [
      "Title:",
      "Author: Ada",
      "",
      "INT.",
      "",
      "(whispering without character cue)",
      "Is anyone there?",
      "",
      ".   ",
    ].join("\n");
    const tree = parser.parse(flawed);
    const diags = lintFountainDocument(tree.rootNode as unknown as FountainSyntaxNode, flawed);
    assert.ok(diags.some((d) => d.code === FountainErrorCode.EMPTY_TITLE_KEY.code));
    assert.equal(diags.filter((d) => d.code === FountainErrorCode.MALFORMED_SCENE_HEADING.code).length, 2);
    assert.ok(diags.some((d) => d.code === FountainErrorCode.ORPHAN_DIALOGUE.code));

    const pure = lintFountainSource(flawed);
    assert.equal(pure.length, diags.length);
  });

  it("extracts character turn counts and co-occurrence scene edges via extractSpeakerNetwork", () => {
    const sample = fs.readFileSync(path.resolve(__dirname, "../examples/observatory.fountain"), "utf-8");
    const network = extractSpeakerNetwork(sample);
    assert.equal(network.turnCounts["ELENA"], 2);
    assert.equal(network.turnCounts["MARCUS"], 2);
    assert.equal(network.characters.length, 2);
    assert.equal(network.edges.length, 1);
    assert.deepEqual(network.edges[0], {
      source: "ELENA",
      target: "MARCUS",
      scenes: ["INT. OBSERVATORY DOME - NIGHT"],
      weight: 1,
    });
  });
});
