// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { UD_UPOS_SET, UD_UPOS_TAGS, lintConlluSource, lowerConlluToStandoffSpans } from "../src/index.js";

describe("CoNLL-U Treebank Queries & UD v2 Tagset Coverage (@modelscript/conllu)", () => {
  it("validates all 17 canonical UD v2 Universal POS tags", () => {
    assert.equal(UD_UPOS_TAGS.length, 17);
    const lines = ["# sent_id = all-upos"];
    UD_UPOS_TAGS.forEach((tag, idx) => {
      assert.equal(UD_UPOS_SET.has(tag), true);
      const id = idx + 1;
      const head = id === 1 ? 0 : 1;
      const deprel = id === 1 ? "root" : "dep";
      lines.push(`${id}\tw${id}\tw${id}\t${tag}\t_\t_\t${head}\t${deprel}\t_\t_`);
    });

    const doc = lines.join("\n") + "\n";
    assert.deepEqual(lintConlluSource(doc), []);

    const lowered = lowerConlluToStandoffSpans(doc);
    assert.equal(lowered.tokens.length, 17);
    assert.equal(lowered.dependencyEdges.length, 17);
  });

  it("extracts multi-sentence dependency trees and non-projective edge spans accurately", () => {
    const nonProjective = `# sent_id = nonproj
# text = Who did you see yesterday?
1\tWho\twho\tPRON\tWP\t_\t4\tobj\t_\t_
2\tdid\tdo\tAUX\tVBD\t_\t4\taux\t_\t_
3\tyou\tyou\tPRON\tPRP\t_\t4\tnsubj\t_\t_
4\tsee\tsee\tVERB\tVB\t_\t0\troot\t_\t_
5\tyesterday\tyesterday\tADV\tNN\t_\t4\tobl:tmod\t_\tSpaceAfter=No
6\t?\t?\tPUNCT\t.\t_\t4\tpunct\t_\t_
`;
    assert.deepEqual(lintConlluSource(nonProjective), []);
    const lowered = lowerConlluToStandoffSpans(nonProjective);
    const rootEdge = lowered.dependencyEdges.find((e) => e.head === 0);
    assert.ok(rootEdge && rootEdge.dependent === 4);
    assert.equal(lowered.text.slice(rootEdge.start, rootEdge.end), "see");

    const longObj = lowered.dependencyEdges.find((e) => e.deprel === "obj");
    assert.ok(longObj && longObj.head === 4 && longObj.dependent === 1);
    assert.equal(lowered.text.slice(longObj.start, longObj.end), "Who did you see");
  });
});
