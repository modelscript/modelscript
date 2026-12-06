// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseFasta } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/fasta — Cleanroom Parser", () => {
  it("parses the E. coli lacZ FASTA example with accurate sequence, GC%, and molecular weight", () => {
    const laczPath = path.join(EXAMPLES_DIR, "01-ecoli-gene", "lacz.fasta");
    const content = fs.readFileSync(laczPath, "utf8");
    const prog = parseFasta(content, laczPath);

    assert.equal(prog.format, "fasta");
    assert.equal(prog.parseDiagnostics.length, 0);
    assert.equal(prog.records.length, 1);

    const rec = prog.records[0]!;
    assert.equal(rec.kind, "fasta");
    assert.equal(rec.id, "NC_000913_lacZ");
    assert.equal(rec.description, "E. coli beta-galactosidase fragment");
    assert.equal(rec.sequenceLines, 3);
    assert.equal(rec.sequence.length, 180);
    assert.equal(rec.moleculeKind, "dna");
    assert.ok(rec.gcContentPercent > 50 && rec.gcContentPercent < 65);
    assert.ok(rec.molecularWeightDa > 50000);
    assert.equal(prog.stats.sequenceCount, 1);
    assert.equal(prog.stats.totalResidueLength, 180);
  });

  it("parses the paired FASTQ reads example with header attributes and Phred scores", () => {
    const fastqPath = path.join(EXAMPLES_DIR, "02-reads-fastq", "reads.fastq");
    const content = fs.readFileSync(fastqPath, "utf8");
    const prog = parseFasta(content, fastqPath);

    assert.equal(prog.format, "fastq");
    assert.equal(prog.parseDiagnostics.length, 0);
    assert.equal(prog.records.length, 2);

    const r1 = prog.records[0]!;
    assert.equal(r1.kind, "fastq");
    assert.equal(r1.id, "READ_0001");
    assert.equal(r1.attributes["length"], "36");
    assert.equal(r1.sequence.length, 36);
    assert.equal(r1.quality?.length, 36);
    assert.equal(r1.qualityEncoding, "phred33");
    assert.ok(r1.meanPhredQuality !== undefined && r1.meanPhredQuality < 20);

    const r2 = prog.records[1]!;
    assert.equal(r2.kind, "fastq");
    assert.equal(r2.id, "READ_0002");
    assert.equal(r2.sequence.length, 36);
    assert.equal(r2.quality?.length, 36);
    assert.equal(r2.meanPhredQuality, 40);
    assert.equal(prog.stats.totalResidueLength, 72);
  });

  it("parses semicolon comments and protein FASTA (.faa) records", () => {
    const proteinFasta = [
      "; Lipman & Pearson 1985 comment",
      ">sp|P00722|BGAL_ECOLI Beta-galactosidase",
      "MTMITDSLAVVLQRRDWENPGVTQLNRLAAHPPFASWRNSEEARTDRPSQQLRSLNGEWR",
    ].join("\n");
    const prog = parseFasta(proteinFasta, "bgal.faa");

    assert.equal(prog.comments.length, 1);
    assert.equal(prog.comments[0]?.text, "Lipman & Pearson 1985 comment");
    assert.equal(prog.records.length, 1);
    assert.equal(prog.records[0]?.moleculeKind, "protein");
    assert.equal(prog.records[0]?.gcContentPercent, 0);
    assert.ok((prog.records[0]?.molecularWeightDa ?? 0) > 6000);
  });
});
