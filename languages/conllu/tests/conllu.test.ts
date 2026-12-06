// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl/bindings";
import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  ConlluErrorCode,
  UD_UPOS_TAGS,
  lintConlluDocument,
  lintConlluSource,
  lowerConlluToStandoffSpans,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { parser } = await createWasmParser(path.resolve(__dirname, "../dist/parser.wasm"));

const VALID_SAMPLE = `# newdoc id = mf920901
# sent_id = s1
# Free comment line
# text = They can't buy books.
1\tThey\tthey\tPRON\tPRP\tCase=Nom\t4\tnsubj\t_\t_
2-3\tcan't\t_\t_\t_\t_\t_\t_\t_\t_
2\tcan\tcan\tAUX\tMD\t_\t4\taux\t_\t_
3\tn't\tnot\tPART\tRB\t_\t4\tadvmod\t_\t_
4\tbuy\tbuy\tVERB\tVB\t_\t0\troot\t_\t_
4.1\tpurchase\tpurchase\tVERB\tVB\t_\t_\t_\t_\t_
5\tbooks\tbook\tNOUN\tNNS\t_\t4\tobj\t_\tSpaceAfter=No
6\t.\t.\tPUNCT\t.\t_\t4\tpunct\t_\t_

# sent_id = s2
# text = Hello!
1\tHello\thello\tINTJ\tUH\t_\t0\troot\t_\tSpaceAfter=No
2\t!\t!\tPUNCT\t.\t_\t1\tpunct\t_\t_
`;

describe("CoNLL-U Parser, Linter & Lowering (@modelscript/conllu)", () => {
  it("parses valid CoNLL-U with metadata comments, free comments, MWTs, empty nodes, and blank separators", () => {
    const tree = parser.parse(VALID_SAMPLE);
    const hasErr =
      typeof (tree.rootNode as any).hasError === "function"
        ? (tree.rootNode as any).hasError()
        : Boolean(tree.rootNode.hasError);
    assert.equal(hasErr, false);
    const diags = lintConlluDocument(tree.rootNode as any, VALID_SAMPLE);
    assert.deepEqual(diags, []);
    assert.equal(UD_UPOS_TAGS.length, 17);
  });

  it("detects wrong column count (!= 10) and invalid UPOS tag", () => {
    const bad = [
      "# sent_id = bad1",
      "1\tDogs\tdog\tNN\tNNS\t_\t2\tnsubj\t_\t_",
      "2\tbark\tbark\tVERB\tVBP\t_\t0\troot\t_",
    ].join("\n");
    const tree = parser.parse(bad);
    const diags = lintConlluDocument(tree.rootNode as any, bad);
    assert.ok(diags.some((d) => d.code === ConlluErrorCode.INVALID_UPOS.code));
    assert.ok(diags.some((d) => d.code === ConlluErrorCode.WRONG_COLUMN_COUNT.code));

    const pureDiags = lintConlluSource(bad);
    assert.ok(pureDiags.some((d) => d.code === ConlluErrorCode.INVALID_UPOS.code));
    assert.ok(pureDiags.some((d) => d.code === ConlluErrorCode.WRONG_COLUMN_COUNT.code));
  });

  it("detects out-of-range HEAD, dependency cycles, missing root, and multiple roots", () => {
    const cycleAndMissingRoot = [
      "1\tA\ta\tNOUN\t_\t_\t2\tdep\t_\t_",
      "2\tB\tb\tVERB\t_\t_\t1\tdep\t_\t_",
      "3\tC\tc\tADV\t_\t_\t99\tadvmod\t_\t_",
    ].join("\n");
    const tree1 = parser.parse(cycleAndMissingRoot);
    const d1 = lintConlluDocument(tree1.rootNode as any, cycleAndMissingRoot);
    assert.ok(d1.some((d) => d.code === ConlluErrorCode.DEPENDENCY_CYCLE.code));
    assert.ok(d1.some((d) => d.code === ConlluErrorCode.HEAD_OUT_OF_RANGE.code));
    assert.ok(d1.some((d) => d.code === ConlluErrorCode.MISSING_ROOT.code));

    const multiRoot = [
      "1\tFirst\tfirst\tNOUN\t_\t_\t0\troot\t_\t_",
      "2\tSecond\tsecond\tVERB\t_\t_\t0\troot\t_\t_",
    ].join("\n");
    const tree2 = parser.parse(multiRoot);
    const d2 = lintConlluDocument(tree2.rootNode as any, multiRoot);
    assert.ok(d2.some((d) => d.code === ConlluErrorCode.MULTIPLE_ROOTS.code));
  });

  it("lowers CoNLL-U sentences into standoff sentence, token, multiword, and dependency-edge records", () => {
    const lowered = lowerConlluToStandoffSpans(VALID_SAMPLE);
    assert.equal(lowered.sentences.length, 2);
    assert.equal(lowered.sentences[0]!.sentId, "s1");
    assert.equal(lowered.sentences[0]!.text, "They can't buy books.");
    assert.equal(lowered.sentences[1]!.text, "Hello!");
    assert.equal(lowered.text.slice(lowered.sentences[0]!.start, lowered.sentences[0]!.end), "They can't buy books.");
    assert.equal(lowered.text.slice(lowered.sentences[1]!.start, lowered.sentences[1]!.end), "Hello!");

    assert.equal(lowered.multiwords.length, 1);
    const mwt = lowered.multiwords[0]!;
    assert.equal(mwt.id, "2-3");
    assert.equal(lowered.text.slice(mwt.start, mwt.end), "can't");

    const books = lowered.tokens.find((t) => t.form === "books");
    assert.ok(books);
    assert.equal(lowered.text.slice(books.start, books.end), "books");

    const emptyNode = lowered.tokens.find((t) => t.isEmptyNode);
    assert.ok(emptyNode);
    assert.equal(emptyNode.start, emptyNode.end);

    assert.ok(lowered.dependencyEdges.some((e) => e.sentenceIndex === 0 && e.head === 0 && e.dependent === 4));
    assert.ok(
      lowered.dependencyEdges.some(
        (e) => e.sentenceIndex === 0 && e.head === 4 && e.dependent === 1 && e.deprel === "nsubj",
      ),
    );
  });
});
