// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser } from "@modelscript/dsl";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fastaLanguage } from "../src/language.js";

describe("@modelscript/fasta — DSL Grammar Specification", () => {
  it("defines formal declarative FASTA / FASTQ grammar metadata and rules", () => {
    assert.equal(fastaLanguage.name, "fasta");
    assert.equal(fastaLanguage.maturity, "experimental");
    assert.deepEqual(fastaLanguage.fileExtensions, [".fastq", ".fna", ".faa", ".fasta", ".fa"]);

    const rules = fastaLanguage.rules;
    assert.ok(rules);
    assert.ok(rules["Program"]);
    assert.ok(rules["FastaRecord"]);
    assert.ok(rules["FastqRecord"]);
    assert.ok(rules["SequenceBlock"]);
    assert.ok(rules["QualityBlock"]);
    assert.ok(rules["FastaHeader"]);
    assert.ok(rules["FastqHeader"]);
    assert.ok(rules["FastqPlus"]);
    assert.ok(rules["Comment"]);
    assert.ok(rules["SequenceChunk"]);
    assert.ok(rules["QualityChunk"]);
  });

  it("compiles fastaLanguage into WebAssembly GLR parse tables via buildParser", () => {
    const result = buildParser(fastaLanguage);
    assert.ok(result, "buildParser should return a compilation result");
    assert.ok(result.assemblyScriptFiles.length > 0, "Expected generated AssemblyScript files");

    const parserFile = result.assemblyScriptFiles.find((f) => f.filename === "parser.ts");
    assert.ok(parserFile && parserFile.content.length > 0, "Expected generated parser.ts");
    assert.ok(result.javascriptWrapper.js.length > 0, "Expected generated JS bindings wrapper");
  });
});
