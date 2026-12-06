// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser } from "@modelscript/dsl";
import { createWasmParser } from "@modelscript/dsl/bindings";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lintLmnl, lmnlLanguage, lowerLmnlToStandoffSpans } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/lmnl — Grammar, Standoff Lowering & Lints", () => {
  it("compiles lmnlLanguage into WASM GLR tables with zero unresolved conflicts", async () => {
    const buildResult = buildParser(lmnlLanguage, { emitTablesBlob: true, tablesOnly: true });
    assert.equal(
      buildResult.conflicts?.length ?? 0,
      0,
      `Expected 0 unresolved conflicts, got: ${JSON.stringify(buildResult.conflicts)}`,
    );
    assert.ok(buildResult.tablesBlob && buildResult.tablesBlob.byteLength > 0, "Expected MSTB tablesBlob");

    const { parser } = await createWasmParser(buildResult.tablesBlob, {
      syntaxNames: buildResult.javascriptWrapper.syntaxNames,
    });

    for (const file of ["01-overlapping-sonnet.lmnl", "02-annotations-milestones.lmnl"]) {
      const source = fs.readFileSync(path.join(EXAMPLES_DIR, file), "utf-8");
      const tree = parser.parse(source);
      const hasError =
        typeof (tree.rootNode as { hasError?: unknown }).hasError === "function"
          ? (tree.rootNode as { hasError: () => boolean }).hasError()
          : Boolean((tree.rootNode as { hasError?: unknown }).hasError);
      assert.equal(hasError, false, `Expected error-free WASM parse for ${file}`);

      const diags = lintLmnl(source);
      assert.deepEqual(diags, [], `Expected 0 lint diagnostics for ${file}, got: ${JSON.stringify(diags)}`);
    }
  });

  it("emits LMNL2001 unclosed-tag, LMNL2002 mismatched-tag, and LMNL2003 malformed-annotation", () => {
    const broken = `
[sonnet [author}Anon{wrong]}
[l [n}1}Hello{l]
[p}Unclosed paragraph
{orphan]
`;
    const diags = lintLmnl(broken);
    assert.ok(
      diags.some((d) => d.id === "LMNL2003"),
      "Expected LMNL2003 malformed-annotation",
    );
    assert.ok(
      diags.some((d) => d.id === "LMNL2002"),
      "Expected LMNL2002 mismatched-tag",
    );
    assert.ok(
      diags.some((d) => d.id === "LMNL2001"),
      "Expected LMNL2001 unclosed-tag",
    );
  });

  it("lowers overlapping LMNL ranges, annotations, and milestones into standoff spans", () => {
    const sonnet = fs.readFileSync(path.join(EXAMPLES_DIR, "01-overlapping-sonnet.lmnl"), "utf-8");
    const lowered = lowerLmnlToStandoffSpans(sonnet);

    assert.ok(lowered.text.includes("Shall I compare thee to a summer's day?"));
    assert.ok(lowered.text.includes("Thou art more lovely and more temperate:"));
    assert.ok(!lowered.text.includes("[l "), "Base text must exclude LMNL range tags");
    assert.ok(!lowered.text.includes("Shakespeare"), "Base text must exclude inline header annotations");

    const lines = lowered.rangesByTag["l"] ?? [];
    assert.equal(lines.length, 2);
    assert.deepEqual(lines[0]?.annotations["n"], ["1"]);
    assert.deepEqual(lines[1]?.annotations["n"], ["2"]);

    const sentences = lowered.rangesByTag["s"] ?? [];
    assert.equal(sentences.length, 1);
    assert.ok(sentences[0]?.text.includes("Shall I compare thee"));
    assert.ok(sentences[0]?.text.includes("more temperate:"));

    const sonnetSpans = lowered.rangesByTag["sonnet"] ?? [];
    assert.equal(sonnetSpans.length, 1);
    assert.deepEqual(sonnetSpans[0]?.annotations["author"], ["William Shakespeare"]);
    assert.deepEqual(sonnetSpans[0]?.annotations["n"], ["18"]);

    assert.equal(lowered.milestones.length, 1);
    assert.equal(lowered.milestones[0]?.tag, "lb");
    assert.equal(lowered.milestones[0]?.start, lowered.milestones[0]?.end);

    const ex2 = fs.readFileSync(path.join(EXAMPLES_DIR, "02-annotations-milestones.lmnl"), "utf-8");
    const lowered2 = lowerLmnlToStandoffSpans(ex2);
    assert.equal(lowered2.milestones.length, 2);
    assert.ok(lowered2.milestones.some((m) => m.tag === "pb" && m.annotations["n"]?.[0] === "1r"));
    assert.ok(lowered2.annotations.some((a) => a.name === "who" && a.value === "narrator"));
  });
});
