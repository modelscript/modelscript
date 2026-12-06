// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser } from "@modelscript/dsl";
import { createWasmParser } from "@modelscript/dsl/bindings";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lintTagml, lowerTagmlToStandoffSpans, tagmlLanguage } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/tagml — Grammar, Standoff Lowering & Lints", () => {
  it("compiles tagmlLanguage into WASM GLR tables with zero unresolved conflicts", async () => {
    const buildResult = buildParser(tagmlLanguage, { emitTablesBlob: true, tablesOnly: true });
    assert.equal(
      buildResult.conflicts?.length ?? 0,
      0,
      `Expected 0 unresolved conflicts, got: ${JSON.stringify(buildResult.conflicts)}`,
    );
    assert.ok(buildResult.tablesBlob && buildResult.tablesBlob.byteLength > 0, "Expected MSTB tablesBlob");

    const { parser } = await createWasmParser(buildResult.tablesBlob, {
      syntaxNames: buildResult.javascriptWrapper.syntaxNames,
    });

    for (const file of ["01-overlapping-sonnet.tagml", "02-annotations-milestones.tagml"]) {
      const source = fs.readFileSync(path.join(EXAMPLES_DIR, file), "utf-8");
      const tree = parser.parse(source);
      const hasError =
        typeof (tree.rootNode as { hasError?: unknown }).hasError === "function"
          ? (tree.rootNode as { hasError: () => boolean }).hasError()
          : Boolean((tree.rootNode as { hasError?: unknown }).hasError);
      assert.equal(hasError, false, `Expected error-free WASM parse for ${file}`);
      const diags = lintTagml(source);
      assert.deepEqual(diags, [], `Expected 0 lint diagnostics for ${file}, got: ${JSON.stringify(diags)}`);
    }
  });

  it("emits TML2001 unclosed-tag, TML2002 mismatched-tag, TML2003 mismatched-layer, TML2004 invalid-milestone, and TML3001 duplicate-id", () => {
    const broken = `
[text+doc @id="x1">
[p+base @id="x1">Hello
[l+verse>world<l+prose]
[|]
[pb /]
<wrong]
`;
    const diags = lintTagml(broken);
    assert.ok(
      diags.some((d) => d.id === "TML3001"),
      "Expected TML3001 duplicate-id",
    );
    assert.ok(
      diags.some((d) => d.id === "TML2003"),
      "Expected TML2003 mismatched-layer",
    );
    assert.ok(
      diags.filter((d) => d.id === "TML2004").length >= 2,
      "Expected TML2004 invalid-milestone for [|] and [pb /]",
    );
    assert.ok(
      diags.some((d) => d.id === "TML2002"),
      "Expected TML2002 mismatched-tag for <wrong]",
    );
    assert.ok(
      diags.some((d) => d.id === "TML2001"),
      "Expected TML2001 unclosed-tag for [text> and [p>",
    );
  });

  it("lowers overlapping TAGML hierarchies and milestones into base text and layer-tagged standoff spans", () => {
    const sample = fs.readFileSync(path.join(EXAMPLES_DIR, "01-overlapping-sonnet.tagml"), "utf-8");
    const lowered = lowerTagmlToStandoffSpans(sample);

    assert.ok(lowered.text.includes("Shall I compare thee"));
    assert.ok(lowered.text.includes("to a summer's day?"));
    assert.ok(!lowered.text.includes("[l+verse"), "Base text must exclude TAGML markup");

    const verseSpans = lowered.layers["verse"] ?? [];
    const syntaxSpans = lowered.layers["syntax"] ?? [];
    const speechSpans = lowered.layers["speech"] ?? [];
    const docSpans = lowered.layers["doc"] ?? [];

    assert.ok(docSpans.some((s) => s.tag === "text" && s.attributes["@id"] === "doc-1"));
    assert.equal(verseSpans.filter((s) => s.tag === "l").length, 4);

    const sentence = syntaxSpans.find((s) => s.tag === "s");
    assert.ok(sentence);
    assert.ok(sentence.text.includes("Shall I compare thee"));
    assert.ok(sentence.text.includes("to a summer's day?"));

    const speech = speechSpans.find((s) => s.tag === "q");
    assert.ok(speech);
    assert.equal(speech.attributes["speaker"], "poet");
    assert.ok(speech.text.includes("Thou art more lovely"));
    assert.ok(speech.text.includes("and more temperate."));

    // Verify milestone lowering on example 02
    const sample2 = fs.readFileSync(path.join(EXAMPLES_DIR, "02-annotations-milestones.tagml"), "utf-8");
    const lowered2 = lowerTagmlToStandoffSpans(sample2);
    assert.equal(lowered2.milestones.length, 2);
    assert.ok(lowered2.milestones.some((m) => m.tag === "pb" && m.attributes["n"] === "1r"));
    assert.ok(lowered2.milestones.some((m) => m.tag === "lb" && m.start === m.end));
    assert.ok((lowered2.layers["base"] ?? []).some((s) => s.tag === "edition"));
    assert.ok((lowered2.layers["diplomatic"] ?? []).some((s) => s.tag === "edition"));
  });
});
