// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser } from "@modelscript/dsl";
import { createWasmParser } from "@modelscript/dsl/bindings";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { ead3Language, lintEad3Document, lintEad3Source, type GenericSyntaxNode } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/ead3 — Grammar, XML AST & Lints", () => {
  it("compiles ead3Language (xmlRules) into WASM GLR tables with zero unresolved conflicts", async () => {
    const buildResult = buildParser(ead3Language, { emitTablesBlob: true, tablesOnly: true });
    assert.equal(
      buildResult.conflicts?.length ?? 0,
      0,
      `Expected 0 unresolved conflicts, got: ${JSON.stringify(buildResult.conflicts)}`,
    );
    assert.ok(buildResult.tablesBlob && buildResult.tablesBlob.byteLength > 0, "Expected MSTB tablesBlob");

    const { parser } = await createWasmParser(buildResult.tablesBlob, {
      syntaxNames: buildResult.javascriptWrapper.syntaxNames,
    });

    for (const file of ["01-fonds-finding-aid.ead", "02-numbered-components.ead3.xml"]) {
      const source = fs.readFileSync(path.join(EXAMPLES_DIR, file), "utf-8");
      const tree = parser.parse(source);
      const hasError =
        typeof (tree.rootNode as { hasError?: unknown }).hasError === "function"
          ? (tree.rootNode as { hasError: () => boolean }).hasError()
          : Boolean((tree.rootNode as { hasError?: unknown }).hasError);
      assert.equal(hasError, false, `Expected error-free WASM parse for ${file}`);

      const cstDiags = lintEad3Document(tree.rootNode as unknown as GenericSyntaxNode, source);
      const srcDiags = lintEad3Source(source);
      assert.deepEqual(cstDiags, [], `Expected 0 CST lint diagnostics for ${file}`);
      assert.deepEqual(srcDiags, [], `Expected 0 source lint diagnostics for ${file}`);
    }
  });

  it("emits EAD3001 missing-control, EAD3002 missing-archdesc, EAD3003 missing-did, EAD3004 missing-unittitle, EAD4001 invalid-level, and EAD1002 mismatched-tag", () => {
    const missingBoth = `<ead></ead>`;
    const diagsMissing = lintEad3Source(missingBoth);
    assert.ok(
      diagsMissing.some((d) => d.id === "EAD3001"),
      "Expected EAD3001 missing-control",
    );
    assert.ok(
      diagsMissing.some((d) => d.id === "EAD3002"),
      "Expected EAD3002 missing-archdesc",
    );

    const brokenHierarchy = `<?xml version="1.0" encoding="UTF-8"?>
<ead>
  <control>
    <recordid>R-1</recordid>
    <filedesc><titlestmt><titleproper>Broken</titleproper></titlestmt></filedesc>
  </control>
  <archdesc level="boguslevel">
    <did>
      <unitdate>1900</unitdate>
    </did>
    <dsc>
      <c level="series">
        <p>No did here</p>
      </c>
      <c01 level="invalidc01">
        <did><unittitle>Bad close</wrongtag>
      </c01>
    </dsc>
  </archdesc>
</ead>`;

    const diags = lintEad3Source(brokenHierarchy);
    assert.ok(
      diags.some((d) => d.id === "EAD4001"),
      "Expected EAD4001 invalid-level",
    );
    assert.ok(
      diags.some((d) => d.id === "EAD3004"),
      "Expected EAD3004 missing-unittitle",
    );
    assert.ok(
      diags.some((d) => d.id === "EAD3003"),
      "Expected EAD3003 missing-did",
    );
    assert.ok(
      diags.some((d) => d.id === "EAD1002"),
      "Expected EAD1002 mismatched-tag",
    );
  });
});
