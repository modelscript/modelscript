// SPDX-License-Identifier: AGPL-3.0-or-later

import { createHumanitiesTheoryCoordinator } from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { compileConlluDocument } from "../src/compiler.js";
import { lowerConlluToStandoffSpans } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe("CoNLL-U Cross-Language Interop & RDF/Ontology Projections (@modelscript/conllu)", () => {
  it("projects CoNLL-U linguistic annotations into CIDOC-CRM E33_Linguistic_Object ontology assertions", () => {
    const sample = fs.readFileSync(path.resolve(__dirname, "../examples/01-ud-english-sample/example.conllu"), "utf-8");
    const compiled = compileConlluDocument(sample);
    assert.deepEqual(compiled.diagnostics, []);

    const coordinator = createHumanitiesTheoryCoordinator();
    coordinator.assertLiteral({
      predicate: "subClassOf",
      args: ["Sentence", "E33_Linguistic_Object"],
      domain: "ontology",
    });
    coordinator.assertLiteral({ predicate: "subClassOf", args: ["Token", "E90_Symbolic_Object"], domain: "ontology" });
    coordinator.assertLiteral({ predicate: "disjoint", args: ["Sentence", "E21_Person"], domain: "ontology" });

    for (const sent of compiled.standoff.sentences) {
      const sentIri = `urn:conllu:sent:${sent.sentId ?? sent.sentenceIndex}`;
      coordinator.assertLiteral({ predicate: "classAssertion", args: [sentIri, "Sentence"], domain: "ontology" });
    }
    for (const tok of compiled.standoff.tokens) {
      const tokIri = `urn:conllu:tok:${tok.sentenceIndex}:${tok.id}`;
      coordinator.assertLiteral({ predicate: "classAssertion", args: [tokIri, "Token"], domain: "ontology" });
    }

    const res = coordinator.checkSat();
    assert.equal(res.isSat, true);
  });

  it("projects CoNLL-U dependency graphs to lossless standoff span records and reconstructed text", () => {
    const src = `# sent_id = proj-1
# text = Books inspire readers.
1\tBooks\tbook\tNOUN\tNNS\tNumber=Plur\t2\tnsubj\t_\t_
2\tinspire\tinspire\tVERB\tVBP\tTense=Pres\t0\troot\t_\t_
3\treaders\treader\tNOUN\tNNS\tNumber=Plur\t2\tobj\t_\tSpaceAfter=No
4\t.\t.\tPUNCT\t.\t_\t2\tpunct\t_\t_
`;
    const lowered = lowerConlluToStandoffSpans(src);
    assert.equal(lowered.text, "Books inspire readers.");
    assert.equal(lowered.sentences[0]!.metadata["sent_id"], "proj-1");

    const nsubj = lowered.dependencyEdges.find((e) => e.deprel === "nsubj");
    assert.ok(nsubj);
    assert.equal(lowered.text.slice(nsubj.start, nsubj.end), "Books inspire");

    const obj = lowered.dependencyEdges.find((e) => e.deprel === "obj");
    assert.ok(obj);
    assert.equal(lowered.text.slice(obj.start, obj.end), "inspire readers");
  });
});
