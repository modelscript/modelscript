// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl/bindings";
import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  lintConlluDocument,
  lintConlluSource,
  lowerConlluToStandoffSpans,
  type ConlluSyntaxNode,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { parser } = await createWasmParser(path.resolve(__dirname, "../dist/parser.wasm"));

describe("CoNLL-U Edge Cases, Spacing & Unicode Scripts (@modelscript/conllu)", () => {
  it("handles empty, whitespace-only, and comment-only documents cleanly", () => {
    for (const src of ["", "\n\n", "# newdoc id = empty\n# global.columns = ID FORM LEMMA\n"]) {
      assert.deepEqual(lintConlluSource(src), []);
      const lowered = lowerConlluToStandoffSpans(src);
      assert.equal(lowered.tokens.length, 0);
    }
  });

  it("handles CRLF line endings and chained SpaceAfter=No tokens accurately", () => {
    const crlf = [
      "# sent_id = crlf-1",
      "# text = (A+B)!",
      "1\t(\t(\tPUNCT\t_\t_\t2\tpunct\t_\tSpaceAfter=No",
      "2\tA\tA\tPROPN\t_\t_\t0\troot\t_\tSpaceAfter=No|Gloss=alpha",
      "3\t+\t+\tSYM\t_\t_\t2\tcc\t_\tSpaceAfter=No",
      "4\tB\tB\tPROPN\t_\t_\t2\tconj\t_\tSpaceAfter=No",
      "5\t)\t)\tPUNCT\t_\t_\t2\tpunct\t_\tSpaceAfter=No",
      "6\t!\t!\tPUNCT\t_\t_\t2\tpunct\t_\t_",
    ].join("\r\n");

    assert.deepEqual(lintConlluSource(crlf), []);
    const lowered = lowerConlluToStandoffSpans(crlf);
    assert.equal(lowered.sentences[0]!.text, "(A+B)!");
    assert.equal(lowered.text, "(A+B)!");
  });

  it("handles empty nodes at initial/final positions and multilingual Unicode surface forms", () => {
    const src = [
      "# sent_id = unicode-1",
      "# text = Χαῖρε سلام 東京",
      "0.1\t[impl]\t_\tVERB\t_\t_\t_\t_\t_\t_",
      "1\tΧαῖρε\tχαίρω\tVERB\t_\t_\t0\troot\t_\t_",
      "2\tسلام\tسَلَام\tNOUN\t_\t_\t1\tobj\t_\t_",
      "3\t東京\t東京\tPROPN\t_\t_\t1\tobl\t_\t_",
      "3.1\t[loc]\t_\tADP\t_\t_\t_\t_\t_\t_",
    ].join("\n");

    const tree = parser.parse(src);
    assert.deepEqual(lintConlluDocument(tree.rootNode as unknown as ConlluSyntaxNode, src), []);

    const lowered = lowerConlluToStandoffSpans(src);
    assert.equal(lowered.sentences[0]!.text, "Χαῖρε سلام 東京");
    const emptyNodes = lowered.tokens.filter((t) => t.isEmptyNode);
    assert.equal(emptyNodes.length, 2);
    for (const en of emptyNodes) {
      assert.equal(en.start, en.end);
    }
    for (const reg of lowered.tokens.filter((t) => !t.isEmptyNode)) {
      assert.equal(lowered.text.slice(reg.start, reg.end), reg.form);
    }
  });
});
