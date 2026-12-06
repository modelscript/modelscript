// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl/bindings";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lintOntolexDocument, lintOntolexSource, projectOntolexToOwl2, type GenericSyntaxNode } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { parser } = await createWasmParser(path.resolve(__dirname, "../dist/parser.wasm"));

describe("OntoLex-Lemon / TEI Lex-0 (@modelscript/ontolex)", () => {
  it("parses and validates english-lexicon.ontolex cleanly with zero diagnostics", () => {
    const source = fs.readFileSync(path.resolve(__dirname, "../examples/english-lexicon.ontolex"), "utf-8");
    const tree = parser.parse(source);
    const diags = lintOntolexDocument(tree.rootNode as unknown as GenericSyntaxNode, source);
    assert.deepEqual(diags, [], `Expected zero diagnostics, got: ${JSON.stringify(diags)}`);
  });

  it("detects missing canonical form, duplicate IDs, undefined lexicon/sense refs, and invalid BCP-47 tags", () => {
    const badSource = `
lexicon lex_a {
  language: "english_invalid";
}

entry e_one {
  lexicon: missing_lex;
  pos: "noun";
  form "cats"@en_US;
  sense s_one {
    evokes: Animal;
    relatedSense: nonexistent_sense;
  }
}

entry e_one {
  canonical: "dup"@en;
  sense s_one {
    definition: "duplicate sense";
  }
}
`;
    const tree = parser.parse(badSource);
    const diags = lintOntolexDocument(tree.rootNode as unknown as GenericSyntaxNode, badSource);
    const codes = new Set(diags.map((d) => d.code));
    assert.ok(codes.has("ONT2001"), `Expected ONT2001 missing canonical form, got ${[...codes].join(",")}`);
    assert.ok(codes.has("ONT2002"), `Expected ONT2002 duplicate ID, got ${[...codes].join(",")}`);
    assert.ok(codes.has("ONT2003"), `Expected ONT2003 undefined lexicon ref, got ${[...codes].join(",")}`);
    assert.ok(codes.has("ONT2004"), `Expected ONT2004 undefined sense ref, got ${[...codes].join(",")}`);
    assert.ok(codes.has("ONT3001"), `Expected ONT3001 invalid BCP-47 tag, got ${[...codes].join(",")}`);
    assert.ok(lintOntolexSource(badSource).some((d) => d.code === "ONT3001"));
  });

  it("projects OntoLex-Lemon documents into valid OWL 2 Functional-Style Syntax", () => {
    const source = fs.readFileSync(path.resolve(__dirname, "../examples/english-lexicon.ontolex"), "utf-8");
    const owl = projectOntolexToOwl2(source);
    assert.match(owl, /Prefix\(ontolex:=<http:\/\/www\.w3\.org\/ns\/lemon\/ontolex#>\)/);
    assert.match(owl, /ClassAssertion\(ontolex:LexicalEntry :dog_n\)/);
    assert.match(owl, /ClassAssertion\(ontolex:Form :dog_n_canonical\)/);
    assert.match(owl, /DataPropertyAssertion\(ontolex:writtenRep :dog_n_canonical "dog"@en-US\)/);
    assert.match(owl, /DataPropertyAssertion\(ontolex:writtenRep :dog_n_form_1 "dogs"@en-US\)/);
    assert.match(owl, /ClassAssertion\(ontolex:LexicalSense :dog_animal\)/);
    assert.match(owl, /ObjectPropertyAssertion\(ontolex:evokes :dog_animal dbp:Dog\)/);
  });
});
