// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl/bindings";
import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  lintCidocCrmDocument,
  lintCidocCrmSource,
  parseCidocCrmSource,
  parseEdtfInterval,
  unquoteString,
  type GenericSyntaxNode,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { parser } = await createWasmParser(path.resolve(__dirname, "../dist/parser.wasm"));

describe("CIDOC-CRM Edge Cases, Comments & Unicode Scripts (@modelscript/cidoc-crm)", () => {
  it("handles empty and comment-only documents gracefully", () => {
    const emptyCases = [
      "",
      "   \n\t ",
      "// single line comment only\n// second comment",
      "/* block comment\n   spanning lines */",
    ];
    for (const src of emptyCases) {
      const doc = parseCidocCrmSource(src);
      assert.equal(doc.entities.length, 0);
      assert.equal(doc.timespans.length, 0);
      assert.equal(doc.triples.length, 0);
      assert.deepEqual(lintCidocCrmSource(src), []);
    }
  });

  it("preserves Unicode labels and notes across Greek, Arabic, and CJK scripts", () => {
    const src = `
entity parthenon : E22_Human-Made_Object {
  label: "Παρθενών";
  note: "Acropolis of Athens (Ἀθῆναι)";
}
entity alexandria : E53_Place {
  label: "الإسكندرية";
}
entity kyoto_museum : E39_Actor {
  label: "京都国立博物館";
}
triple parthenon P53_has_former_or_current_location alexandria;
triple parthenon P52_has_current_owner kyoto_museum;
`;
    const tree = parser.parse(src);
    assert.deepEqual(lintCidocCrmDocument(tree.rootNode as unknown as GenericSyntaxNode, src), []);

    const doc = parseCidocCrmSource(src);
    assert.equal(doc.entities[0]!.label, "Παρθενών");
    assert.equal(doc.entities[1]!.label, "الإسكندرية");
    assert.equal(doc.entities[2]!.label, "京都国立博物館");
  });

  it("handles escaped characters in string literals and numeric/literal triple objects", () => {
    assert.equal(unquoteString('"line1\\nline2\\t\\"quoted\\""'), 'line1\nline2\t"quoted"');

    const src = `
entity tablet : E22_Human-Made_Object {
  label: "Tablet \\"A\\"";
  note: "Line 1\\nLine 2";
}
entity dim : E54_Dimension { label: "Weight"; }
triple tablet P43_has_dimension dim;
triple tablet P3_has_note "Excavated in 1930";
triple dim P90_has_value 42.5;
`;
    const tree = parser.parse(src);
    assert.deepEqual(lintCidocCrmDocument(tree.rootNode as unknown as GenericSyntaxNode, src), []);
    const doc = parseCidocCrmSource(src);
    assert.equal(doc.triples.find((t) => t.predicate === "P3_has_note")?.objectKind, "literal");
    assert.equal(doc.triples.find((t) => t.predicate === "P90_has_value")?.objectKind, "number");
  });

  it("rejects malformed EDTF edge cases cleanly", () => {
    for (const bad of ["", "   ", "2020/2010", "../..", "1900-02-29", "2024-00-10", "2024-04-31", "15XXX"]) {
      assert.equal(parseEdtfInterval(bad), null, `Expected null for invalid EDTF '${bad}'`);
    }
  });
});
