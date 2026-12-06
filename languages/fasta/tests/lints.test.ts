// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { FastaErrorCode, lintFasta } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/fasta — Linter Diagnostics", () => {
  it("reports zero errors on valid FASTA and FASTQ examples", () => {
    const lacz = fs.readFileSync(path.join(EXAMPLES_DIR, "01-ecoli-gene", "lacz.fasta"), "utf8");
    const laczDiags = lintFasta(lacz, "lacz.fasta");
    assert.equal(laczDiags.filter((d) => d.severity === "error").length, 0);

    const fastq = fs.readFileSync(path.join(EXAMPLES_DIR, "02-reads-fastq", "reads.fastq"), "utf8");
    const fastqDiags = lintFasta(fastq, "reads.fastq");
    assert.equal(fastqDiags.filter((d) => d.severity === "error").length, 0);
    assert.ok(
      fastqDiags.some((d) => d.code === FastaErrorCode.LOW_QUALITY_READ.code && d.severity === "warning"),
      "Expected low-quality warning on READ_0001",
    );
  });

  it("detects duplicate sequence identifiers (FASTA2001)", () => {
    const dup = ">seq1\nATGC\n>seq1\nGCTA\n";
    const diags = lintFasta(dup);
    assert.ok(diags.some((d) => d.code === FastaErrorCode.DUPLICATE_SEQUENCE_ID.code));
  });

  it("detects FASTQ sequence/quality length mismatch (FASTA3001)", () => {
    const mismatch = "@READ_BAD\nACGTACGT\n+\nIIII\n";
    const diags = lintFasta(mismatch, "bad.fastq");
    assert.ok(diags.some((d) => d.code === FastaErrorCode.FASTQ_LENGTH_MISMATCH.code));
  });

  it("detects invalid residues (FASTA3002), empty sequences (FASTA3003), and stray syntax errors (FASTA1001)", () => {
    const invalidResidue = ">seq_bad\nATG123C\n";
    assert.ok(lintFasta(invalidResidue).some((d) => d.code === FastaErrorCode.INVALID_RESIDUE.code));

    const emptySeq = ">seq_empty\n>seq_ok\nACGT\n";
    assert.ok(lintFasta(emptySeq).some((d) => d.code === FastaErrorCode.EMPTY_SEQUENCE.code));

    const stray = "ATGCATGC\n>seq_ok\nACGT\n";
    assert.ok(lintFasta(stray).some((d) => d.code === FastaErrorCode.SYNTAX_ERROR.code));
  });
});
