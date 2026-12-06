// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser } from "@modelscript/dsl";
import { createWasmParser } from "@modelscript/dsl/bindings";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { ctsLanguage, lintCts, parseCex, validateCtsUrn } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/cts — Grammar, CEX Parser & Lints", () => {
  it("compiles ctsLanguage into WASM GLR tables with zero unresolved conflicts", async () => {
    const buildResult = buildParser(ctsLanguage, { emitTablesBlob: true, tablesOnly: true });
    assert.equal(
      buildResult.conflicts?.length ?? 0,
      0,
      `Expected 0 unresolved conflicts, got: ${JSON.stringify(buildResult.conflicts)}`,
    );
    assert.ok(buildResult.tablesBlob && buildResult.tablesBlob.byteLength > 0, "Expected MSTB tablesBlob");

    const { parser } = await createWasmParser(buildResult.tablesBlob, {
      syntaxNames: buildResult.javascriptWrapper.syntaxNames,
    });

    for (const file of ["01-iliad-corpus.cex", "02-scholia-relations.cex"]) {
      const source = fs.readFileSync(path.join(EXAMPLES_DIR, file), "utf-8");
      const tree = parser.parse(source);
      const hasError =
        typeof (tree.rootNode as { hasError?: unknown }).hasError === "function"
          ? (tree.rootNode as { hasError: () => boolean }).hasError()
          : Boolean((tree.rootNode as { hasError?: unknown }).hasError);
      assert.equal(hasError, false, `Expected error-free WASM parse for ${file}`);

      const diags = lintCts(source);
      assert.deepEqual(diags, [], `Expected 0 lint diagnostics for ${file}, got: ${JSON.stringify(diags)}`);
    }
  });

  it("parses CEX blocks and validates CTS URN structure", () => {
    const sample = fs.readFileSync(path.join(EXAMPLES_DIR, "01-iliad-corpus.cex"), "utf-8");
    const doc = parseCex(sample);
    assert.equal(doc.blocks.length, 4);
    assert.deepEqual(
      doc.blocks.map((b) => b.name),
      ["cexversion", "citelibrary", "ctscatalog", "ctsdata"],
    );

    const validFull = validateCtsUrn("urn:cts:greekLit:tlg0012.tlg001.msA:1.1");
    assert.equal(validFull.valid, true);
    assert.equal(validFull.parsed?.namespace, "greekLit");
    assert.equal(validFull.parsed?.work, "tlg0012.tlg001.msA");
    assert.equal(validFull.parsed?.passage, "1.1");

    const missingPassage = validateCtsUrn("urn:cts:greekLit:tlg0012.tlg001.msA:", { requirePassage: true });
    assert.equal(missingPassage.valid, false);
    const catalogLevel = validateCtsUrn("urn:cts:greekLit:tlg0012.tlg001.msA:", { requirePassage: false });
    assert.equal(catalogLevel.valid, true);
  });

  it("emits CTS2001 unknown-block-header, CTS3001 malformed-cts-urn, CTS3002 duplicate-passage-urn, and CTS3003 empty-text-passage", () => {
    const broken = `
#!mysteryblock
foo#bar

#!ctsdata
urn:cts:greekLit:tlg0012.tlg001.msA:1.1#Sing, goddess
urn:cts:greekLit:tlg0012.tlg001.msA:1.1#Duplicate line
urn:cts:greekLit:tlg0012.tlg001.msA:1.2#
urn:cts:greekLit:bad_missing_passage#Some text
`;
    const diags = lintCts(broken);
    assert.ok(
      diags.some((d) => d.id === "CTS2001"),
      "Expected CTS2001 unknown-block-header",
    );
    assert.ok(
      diags.some((d) => d.id === "CTS3001"),
      "Expected CTS3001 malformed-cts-urn",
    );
    assert.ok(
      diags.some((d) => d.id === "CTS3002"),
      "Expected CTS3002 duplicate-passage-urn",
    );
    assert.ok(
      diags.some((d) => d.id === "CTS3003"),
      "Expected CTS3003 empty-text-passage",
    );
  });
});
