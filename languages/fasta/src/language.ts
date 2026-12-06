// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, field, language, optional, repeat, repeat1, semanticToken, seq } from "@modelscript/dsl";
import { FastaErrorCode } from "./errors.js";
import { fastaIndexing } from "./indexing.js";

/**
 * Formal `@modelscript/dsl` WASM GLR language specification for
 * FASTA (1985, Lipman & Pearson) and Sanger FASTQ sequence formats.
 */
export const fastaLanguage = language({
  name: "fasta",
  fileExtensions: [".fastq", ".fna", ".faa", ".fasta", ".fa"],
  maturity: "experimental",
  indexing: fastaIndexing,
  lsp: {
    fileExtensions: [".fastq", ".fna", ".faa", ".fasta", ".fa"],
  },
  errorCodes: FastaErrorCode,

  extras: () => [/\s+/],

  rules: {
    Program: ($) => repeat(choice($["FastaRecord"]!, $["FastqRecord"]!, $["Comment"]!)),

    FastaRecord: ($) => seq(field("header", $["FastaHeader"]!), optional(field("sequence", $["SequenceBlock"]!))),

    FastqRecord: ($) =>
      seq(
        field("header", $["FastqHeader"]!),
        field("sequence", $["SequenceBlock"]!),
        field("plus", $["FastqPlus"]!),
        field("quality", $["QualityBlock"]!),
      ),

    SequenceBlock: ($) => repeat1($["SequenceChunk"]!),

    QualityBlock: ($) => repeat1(choice($["SequenceChunk"]!, $["QualityChunk"]!)),

    FastaHeader: () => semanticToken("class", />[^\r\n]*/, ["declaration"]),

    FastqHeader: () => semanticToken("class", /@[^\r\n]*/, ["declaration"]),

    FastqPlus: () => semanticToken("operator", /\+[^\r\n]*/),

    Comment: () => semanticToken("comment", /;[^\r\n]*/),

    SequenceChunk: () => semanticToken("string", /[A-Za-z*-]+/),

    QualityChunk: () => semanticToken("number", /[^ \t\r\nA-Za-z*\->@+;][^ \t\r\n]*/),
  },
});

export default fastaLanguage;
