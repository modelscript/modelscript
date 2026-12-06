// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl/bindings";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { compileConlluDocument } from "../src/compiler.js";
import { lintConlluDocument, type ConlluSyntaxNode } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { parser } = await createWasmParser(path.resolve(__dirname, "../dist/parser.wasm"));

const CONLLU_CORPUS: ReadonlyArray<{ id: string; text: string; expectedSentences: number }> = [
  {
    id: "english-mwt-and-empty-node",
    expectedSentences: 2,
    text: `# newdoc id = en-ewt-sample
# sent_id = en-1
# text = She didn't leave, nor did he.
1\tShe\tshe\tPRON\tPRP\tCase=Nom\t4\tnsubj\t4:nsubj\t_
2-3\tdidn't\t_\t_\t_\t_\t_\t_\t_\t_
2\tdid\tdo\tAUX\tVBD\tMood=Ind\t4\taux\t4:aux\t_
3\tn't\tnot\tPART\tRB\tPolarity=Neg\t4\tadvmod\t4:advmod\t_
4\tleave\tleave\tVERB\tVB\tVerbForm=Inf\t0\troot\t0:root\tSpaceAfter=No
5\t,\t,\tPUNCT\t,\t_\t8\tpunct\t8:punct\t_
6\tnor\tnor\tCCONJ\tCC\t_\t8\tcc\t8:cc\t_
7\tdid\tdo\tAUX\tVBD\tMood=Ind\t8\taux\t8:aux\t_
8.1\tleave\tleave\tVERB\tVB\tVerbForm=Inf\t_\t_\t4:conj:nor\t_
8\the\the\tPRON\tPRP\tCase=Nom\t4\tconj\t8.1:nsubj\tSpaceAfter=No
9\t.\t.\tPUNCT\t.\t_\t4\tpunct\t4:punct\t_

# sent_id = en-2
# text = Done.
1\tDone\tdo\tVERB\tVBN\tTense=Past\t0\troot\t_\tSpaceAfter=No
2\t.\t.\tPUNCT\t.\t_\t1\tpunct\t_\t_
`,
  },
  {
    id: "french-contractions",
    expectedSentences: 1,
    text: `# sent_id = fr-1
# text = Il va au marché du village.
1\tIl\til\tPRON\t_\t_\t2\tnsubj\t_\t_
2\tva\taller\tVERB\t_\t_\t0\troot\t_\t_
3-4\tau\t_\t_\t_\t_\t_\t_\t_\t_
3\tà\tà\tADP\t_\t_\t5\tcase\t_\t_
4\tle\tle\tDET\t_\t_\t5\tdet\t_\t_
5\tmarché\tmarché\tNOUN\t_\t_\t2\tobl\t_\t_
6-7\tdu\t_\t_\t_\t_\t_\t_\t_\t_
6\tde\tde\tADP\t_\t_\t8\tcase\t_\t_
7\tle\tle\tDET\t_\t_\t8\tdet\t_\t_
8\tvillage\tvillage\tNOUN\t_\t_\t5\tnmod\t_\tSpaceAfter=No
9\t.\t.\tPUNCT\t_\t_\t2\tpunct\t_\t_
`,
  },
  {
    id: "ancient-greek-homer",
    expectedSentences: 1,
    text: `# sent_id = grc-iliad-1
# text = μῆνιν ἄειδε θεά
1\tμῆνιν\tμῆνις\tNOUN\t_\tCase=Acc\t2\tobj\t_\t_
2\tἄειδε\tἀείδω\tVERB\t_\tMood=Imp\t0\troot\t_\t_
3\tθεά\tθεά\tNOUN\t_\tCase=Voc\t2\tvocative\t_\t_
`,
  },
  {
    id: "arabic-treebank",
    expectedSentences: 1,
    text: `# sent_id = ar-1
# text = قرأ الطالب الكتاب
1\tقرأ\tقَرَأَ\tVERB\t_\t_\t0\troot\t_\t_
2\tالطالب\tطَالِب\tNOUN\t_\t_\t1\tnsubj\t_\t_
3\tالكتاب\tكِتَاب\tNOUN\t_\t_\t1\tobj\t_\t_
`,
  },
  {
    id: "japanese-treebank",
    expectedSentences: 1,
    text: `# sent_id = ja-1
# text = 雨が降る。
1\t雨\t雨\tNOUN\t_\t_\t3\tnsubj\t_\tSpaceAfter=No
2\tが\tが\tADP\t_\t_\t1\tcase\t_\tSpaceAfter=No
3\t降る\t振る\tVERB\t_\t_\t0\troot\t_\tSpaceAfter=No
4\t。\t。\tPUNCT\t_\t_\t3\tpunct\t_\t_
`,
  },
];

describe("CoNLL-U WASM GLR Parser Corpus Stress Tests (@modelscript/conllu)", () => {
  it("parses and validates all 5 multilingual UD treebank documents without errors", () => {
    for (const entry of CONLLU_CORPUS) {
      const tree = parser.parse(entry.text);
      const root = tree.rootNode as unknown as ConlluSyntaxNode;
      const hasErr = typeof root.hasError === "function" ? root.hasError() : Boolean(root.hasError);
      assert.equal(hasErr, false, `Expected error-free WASM parse for ${entry.id}`);

      const diags = lintConlluDocument(root, entry.text);
      assert.deepEqual(diags, [], `Expected zero diagnostics for ${entry.id}: ${JSON.stringify(diags)}`);

      const compiled = compileConlluDocument(entry.text);
      assert.equal(compiled.sentenceCount, entry.expectedSentences);
      assert.deepEqual(compiled.diagnostics, []);
    }
  });

  it("parses bundled example.conllu and a 25-sentence synthetic UD corpus cleanly", () => {
    const example = fs.readFileSync(
      path.resolve(__dirname, "../examples/01-ud-english-sample/example.conllu"),
      "utf-8",
    );
    const exTree = parser.parse(example);
    assert.deepEqual(lintConlluDocument(exTree.rootNode as unknown as ConlluSyntaxNode, example), []);

    const sentences: string[] = [];
    for (let i = 1; i <= 25; i++) {
      sentences.push(
        [
          `# sent_id = corpus-${i}`,
          `# text = Token_${i} runs fast.`,
          `1\tToken_${i}\ttoken_${i}\tNOUN\tNN\t_\t2\tnsubj\t_\t_`,
          `2\truns\trun\tVERB\tVBZ\t_\t0\troot\t_\t_`,
          `3\tfast\tfast\tADV\tRB\t_\t2\tadvmod\t_\tSpaceAfter=No`,
          `4\t.\t.\tPUNCT\t.\t_\t2\tpunct\t_\t_`,
        ].join("\n"),
      );
    }
    const bigCorpus = sentences.join("\n\n") + "\n";
    const tree = parser.parse(bigCorpus);
    assert.deepEqual(lintConlluDocument(tree.rootNode as unknown as ConlluSyntaxNode, bigCorpus), []);

    const compiled = compileConlluDocument(bigCorpus);
    assert.equal(compiled.sentenceCount, 25);
    assert.equal(compiled.tokenCount, 100);
    assert.equal(compiled.edgeCount, 100);
  });
});
