// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Workspace indexing configuration for `@modelscript/fasta`.
 *
 * Indexes FASTA (`.fasta`, `.fa`, `.fna`, `.faa`) and FASTQ (`.fastq`) sequence
 * documents into `UnifiedWorkspace` while yielding cleanly to `@modelscript/genbank`
 * when GenBank `LOCUS` records are present.
 */

import type { DslIndexFileContext, LanguageIndexingConfig } from "@modelscript/dsl";
import { parseFasta } from "./parser/index.js";

const FASTA_OR_FASTQ_HEADER_RE = /^\s*[>@]/m;
const GENBANK_LOCUS_RE = /\bLOCUS\s+/;

export const fastaIndexing: LanguageIndexingConfig = {
  canIndex(uri: string, text: string): boolean {
    if (GENBANK_LOCUS_RE.test(text)) {
      return false;
    }
    const lower = uri.toLowerCase();
    if (lower.endsWith(".fastq") || lower.endsWith(".fna") || lower.endsWith(".faa")) {
      return true;
    }
    if (!text) {
      return false;
    }
    return FASTA_OR_FASTQ_HEADER_RE.test(text);
  },

  indexFile(ctx: DslIndexFileContext): void {
    const program = parseFasta(ctx.text, ctx.uri);
    ctx.setParsedModel(program);

    const rootId = ctx.addSymbol(
      "FastaDocument",
      "Package",
      null,
      0,
      ctx.text.length,
      {
        format: program.format,
        sequenceCount: program.stats.sequenceCount,
        totalResidueLength: program.stats.totalResidueLength,
        gcContentPercent: program.stats.gcContentPercent,
        molecularWeightDa: program.stats.molecularWeightDa,
      },
      {
        ruleName: "Program",
        namePath: "FastaDocument",
      },
    );

    for (const rec of program.records) {
      const symbolName = rec.id || "(unnamed)";
      ctx.addSymbol(
        symbolName,
        "Class",
        rootId,
        rec.span.startOffset,
        rec.span.endOffset,
        {
          kind: rec.kind,
          description: rec.description,
          length: rec.sequence.length,
          moleculeKind: rec.moleculeKind,
          gcContentPercent: rec.gcContentPercent,
          molecularWeightDa: rec.molecularWeightDa,
          meanPhredQuality: rec.meanPhredQuality,
        },
        {
          ruleName: rec.kind === "fastq" ? "FastqRecord" : "FastaRecord",
          namePath: symbolName,
        },
      );
    }
  },
};
