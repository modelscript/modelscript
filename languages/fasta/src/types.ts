// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Domain intermediate representation (IR) types for `@modelscript/fasta`.
 */

export interface FastaSpan {
  startOffset: number;
  endOffset: number;
  line: number;
  col: number;
}

export type FastaFormat = "fasta" | "fastq" | "mixed";

export type SequenceMoleculeKind = "dna" | "rna" | "protein" | "unknown";

export type QualityEncoding = "phred33" | "phred64";

export interface FastaComment {
  text: string;
  span: FastaSpan;
}

export interface FastaSequenceRecord {
  kind: "fasta" | "fastq";
  id: string;
  description: string;
  attributes: Record<string, string>;
  headerRaw: string;
  sequence: string;
  sequenceLines: number;
  moleculeKind: SequenceMoleculeKind;
  gcContentPercent: number;
  molecularWeightDa: number;
  plusHeader?: string | undefined;
  quality?: string | undefined;
  meanPhredQuality?: number | undefined;
  qualityEncoding?: QualityEncoding | undefined;
  headerSpan: FastaSpan;
  sequenceSpan: FastaSpan;
  plusSpan?: FastaSpan | undefined;
  qualitySpan?: FastaSpan | undefined;
  span: FastaSpan;
}

export interface FastaParseDiagnostic {
  code: number;
  id: string;
  rule: string;
  severity: "error" | "warning" | "info";
  message: string;
  span: FastaSpan;
}

export interface FastaDocumentStats {
  sequenceCount: number;
  totalResidueLength: number;
  gcContentPercent: number;
  molecularWeightDa: number;
  fastaCount: number;
  fastqCount: number;
  meanPhredQuality?: number | undefined;
}

export interface FastaProgram {
  uri: string;
  format: FastaFormat;
  records: FastaSequenceRecord[];
  comments: FastaComment[];
  stats: FastaDocumentStats;
  parseDiagnostics: FastaParseDiagnostic[];
}

export type FastaDocument = FastaProgram;
