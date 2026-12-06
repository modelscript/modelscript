// SPDX-License-Identifier: AGPL-3.0-or-later

import { DAEBuilder } from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lowerFastaToDae, parseFasta } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/fasta — DAE Arena Lowering", () => {
  it("lowers FASTA sequence metrics and hybridization dynamics into DAEBuilder", () => {
    const lacz = fs.readFileSync(path.join(EXAMPLES_DIR, "01-ecoli-gene", "lacz.fasta"), "utf8");
    const prog = parseFasta(lacz, "lacz.fasta");
    const dae = new DAEBuilder();
    const res = lowerFastaToDae(prog, dae);

    assert.equal(res.dae, dae);
    assert.ok(dae.getVarCount() > 0, "Expected populated DAEBuilder variables");
    assert.ok(res.equationCount > 0, "Expected lowered DAE equations");
    assert.equal(res.equationCount, dae.getEqCount());
    assert.equal(dae.getVarCount(), dae.getEqCount(), "Expected structurally square DAE");
    assert.ok(res.stateVarIndices.length >= 2, "Expected continuous state variables");
    assert.ok(res.parameterIndices.length >= 7, "Expected lowered parameter variables");

    assert.ok(res.variableMap.has("sequence_count"));
    assert.ok(res.variableMap.has("total_residue_length"));
    assert.ok(res.variableMap.has("gc_content_percent"));
    assert.ok(res.variableMap.has("molecular_weight_da"));
    assert.ok(res.variableMap.has("ds_fraction"));
    assert.ok(res.variableMap.has("seq_len_NC_000913_lacZ"));
  });

  it("creates a DAEBuilder automatically when omitted and lowers FASTQ Phred metrics", () => {
    const fastq = fs.readFileSync(path.join(EXAMPLES_DIR, "02-reads-fastq", "reads.fastq"), "utf8");
    const res = lowerFastaToDae(fastq);

    assert.ok(res.dae.getVarCount() > 0);
    assert.ok(res.variableMap.has("mean_phred_READ_0001"));
    assert.ok(res.variableMap.has("mean_phred_READ_0002"));
    assert.equal(res.dae.getVarCount(), res.equationCount);
  });
});
