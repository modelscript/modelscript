// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  fastaIndexing,
  getFastaCompletions,
  getFastaDocumentSymbols,
  getFastaHover,
  validateFasta,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/fasta — LSP & Workspace Indexing", () => {
  it("sniffs FASTA/FASTQ headers in fastaIndexing.canIndex and yields to GenBank LOCUS", () => {
    const canIndex = fastaIndexing.canIndex!;
    assert.equal(canIndex("sample.fasta", ">seq1\nATGC\n"), true);
    assert.equal(canIndex("sample.fa", "@read1\nATGC\n+\nIIII\n"), true);
    assert.equal(canIndex("reads.fastq", ""), true);
    assert.equal(canIndex("genes.fna", ">g1\nATG"), true);
    assert.equal(canIndex("proteins.faa", ">p1\nMKVL"), true);
    assert.equal(canIndex("unknown.txt", "  >seq1\nACGT"), true);

    // GenBank coexistence guard
    assert.equal(canIndex("plasmid.fasta", "LOCUS       NC_000913 4641 bp DNA linear"), false);
    assert.equal(canIndex("plasmid.fa", "LOCUS       pUC19 2686 bp\n>seq1\nATGC"), false);
    assert.equal(canIndex("plain.fasta", "Not a fasta header"), false);
  });

  it("returns LSP diagnostics, symbols, hover, and completions", () => {
    const fastq = fs.readFileSync(path.join(EXAMPLES_DIR, "02-reads-fastq", "reads.fastq"), "utf8");

    const diags = validateFasta(fastq, "reads.fastq");
    assert.equal(diags.filter((d) => d.severity === 1).length, 0);

    const symbols = getFastaDocumentSymbols(fastq, "reads.fastq");
    assert.equal(symbols.length, 1);
    assert.equal(symbols[0]?.children?.length, 2);
    assert.equal(symbols[0]?.children?.[0]?.name, "READ_0001");
    assert.equal(symbols[0]?.children?.[1]?.name, "READ_0002");

    const headerHover = getFastaHover(fastq, { line: 0, character: 2 }, "reads.fastq");
    assert.ok(headerHover);
    assert.ok(headerHover.contents.value.includes("READ_0001"));

    const qualHover = getFastaHover(fastq, { line: 7, character: 0 }, "reads.fastq");
    assert.ok(qualHover);
    assert.ok(qualHover.contents.value.includes("Phred Q"));
    assert.ok(qualHover.contents.value.includes("40"));

    const completions = getFastaCompletions(fastq, { line: 0, character: 0 }, "reads.fastq");
    assert.ok(completions.some((c) => c.label.startsWith(">seq_id")));
    assert.ok(completions.some((c) => c.label === "READ_0001"));
  });
});
