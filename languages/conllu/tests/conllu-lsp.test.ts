// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getConlluCompletions, getConlluDefinition, getConlluDocumentSymbols, getConlluHover } from "../src/index.js";

const SAMPLE_CONLLU = `# sent_id = s1
# text = Cats sleep.
1\tCats\tcat\tNOUN\tNNS\tNumber=Plur\t2\tnsubj\t_\t_
2\tsleep\tsleep\tVERB\tVBP\tTense=Pres\t0\troot\t_\tSpaceAfter=No
3\t.\t.\tPUNCT\t.\t_\t2\tpunct\t_\t_

# sent_id = s2
# text = Hi!
1\tHi\thi\tINTJ\tUH\t_\t0\troot\t_\tSpaceAfter=No
2\t!\t!\tPUNCT\t.\t_\t1\tpunct\t_\t_`;

describe("CoNLL-U LSP Services (@modelscript/conllu)", () => {
  it("extracts sentence and token document symbols", () => {
    const syms = getConlluDocumentSymbols(SAMPLE_CONLLU);
    assert.equal(syms.length, 2);
    assert.equal(syms[0]!.name, "Sentence s1");
    assert.equal(syms[0]!.detail, "Cats sleep.");
    assert.ok(syms[0]!.children && syms[0]!.children.length === 5);
    assert.equal(syms[1]!.name, "Sentence s2");
    assert.deepEqual(getConlluDocumentSymbols(""), []);
  });

  it("provides column-aware hover for UPOS, HEAD, DEPREL, and metadata comments", () => {
    const lines = SAMPLE_CONLLU.split("\n");
    const tokenLineIdx = 2; // 1\tCats\tcat\tNOUN\tNNS\tNumber=Plur\t2\tnsubj\t_\t_
    const uposCol = lines[tokenLineIdx]!.indexOf("NOUN") + 1;
    const uposHover = getConlluHover(SAMPLE_CONLLU, { line: tokenLineIdx, character: uposCol });
    assert.ok(uposHover);
    assert.equal(uposHover.contents.kind, "markdown");
    assert.ok(uposHover.contents.value.includes("UPOS"));
    assert.ok(uposHover.contents.value.includes("Noun"));

    const headCol = lines[tokenLineIdx]!.indexOf("\t2\t") + 1;
    const headHover = getConlluHover(SAMPLE_CONLLU, { line: tokenLineIdx, character: headCol });
    assert.ok(headHover);
    assert.ok(headHover.contents.value.includes("Head Token #2"));
    assert.ok(headHover.contents.value.includes("sleep"));

    const metaHover = getConlluHover(SAMPLE_CONLLU, { line: 0, character: 4 });
    assert.ok(metaHover);
    assert.ok(metaHover.contents.value.includes("sent_id"));
  });

  it("provides column-aware completions for UPOS, HEAD, DEPREL, and comments", () => {
    const lines = SAMPLE_CONLLU.split("\n");
    const tokenLineIdx = 2;
    const uposCol = lines[tokenLineIdx]!.indexOf("NOUN");
    const uposCompletions = getConlluCompletions(SAMPLE_CONLLU, { line: tokenLineIdx, character: uposCol });
    assert.equal(uposCompletions.length, 17);
    assert.ok(uposCompletions.some((c) => c.label === "VERB"));

    const headCol = lines[tokenLineIdx]!.indexOf("\t2\t") + 1;
    const headCompletions = getConlluCompletions(SAMPLE_CONLLU, { line: tokenLineIdx, character: headCol });
    assert.ok(headCompletions.some((c) => c.label === "0"));
    assert.ok(headCompletions.some((c) => c.label === "2" && c.detail?.includes("sleep")));

    const deprelCol = lines[tokenLineIdx]!.indexOf("nsubj");
    const deprelCompletions = getConlluCompletions(SAMPLE_CONLLU, { line: tokenLineIdx, character: deprelCol });
    assert.ok(deprelCompletions.some((c) => c.label === "nsubj"));
    assert.ok(deprelCompletions.some((c) => c.label === "root"));
  });

  it("resolves go-to-definition from HEAD column to head token line", () => {
    const lines = SAMPLE_CONLLU.split("\n");
    const headCol = lines[2]!.indexOf("\t2\t") + 1;
    const loc = getConlluDefinition(SAMPLE_CONLLU, { line: 2, character: headCol });
    assert.ok(loc);
    assert.equal(loc.range.start.line, 3);
  });
});
