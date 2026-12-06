// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Diagnostic error codes for `@modelscript/fasta` (FASTA1001–FASTA4003).
 */

export const FastaErrorCode = {
  SYNTAX_ERROR: {
    code: 1001,
    id: "FASTA1001",
    rule: "syntax-error",
    severity: "error" as const,
    message: (detail: string) => `Syntax error in FASTA/FASTQ document: ${detail}.`,
  },
  EMPTY_DOCUMENT: {
    code: 1002,
    id: "FASTA1002",
    rule: "empty-document",
    severity: "error" as const,
    message: () => "FASTA/FASTQ document contains no sequence records.",
  },
  DUPLICATE_SEQUENCE_ID: {
    code: 2001,
    id: "FASTA2001",
    rule: "duplicate-sequence-id",
    severity: "error" as const,
    message: (seqId: string) => `Duplicate sequence identifier '${seqId}'.`,
  },
  EMPTY_SEQUENCE_ID: {
    code: 2002,
    id: "FASTA2002",
    rule: "empty-sequence-id",
    severity: "error" as const,
    message: () => "Sequence header is missing an identifier.",
  },
  FASTQ_LENGTH_MISMATCH: {
    code: 3001,
    id: "FASTA3001",
    rule: "fastq-length-mismatch",
    severity: "error" as const,
    message: (seqId: string, seqLen: number, qualLen: number) =>
      `FASTQ sequence '${seqId}' length (${seqLen}) does not match quality score length (${qualLen}).`,
  },
  INVALID_RESIDUE: {
    code: 3002,
    id: "FASTA3002",
    rule: "invalid-residue",
    severity: "error" as const,
    message: (seqId: string, residue: string, moleculeKind: string) =>
      `Invalid ${moleculeKind} residue '${residue}' in sequence '${seqId}'.`,
  },
  EMPTY_SEQUENCE: {
    code: 3003,
    id: "FASTA3003",
    rule: "empty-sequence",
    severity: "error" as const,
    message: (seqId: string) => `Sequence record '${seqId}' contains zero residues.`,
  },
  INVALID_QUALITY_CHAR: {
    code: 3004,
    id: "FASTA3004",
    rule: "invalid-quality-char",
    severity: "error" as const,
    message: (seqId: string, charCode: number) =>
      `Invalid FASTQ Phred quality ASCII code ${charCode} in read '${seqId}' (expected 33..126).`,
  },
  LOW_QUALITY_READ: {
    code: 4001,
    id: "FASTA4001",
    rule: "low-quality-read",
    severity: "warning" as const,
    message: (seqId: string, meanPhred: number) =>
      `Read '${seqId}' has low mean Phred quality (${meanPhred.toFixed(1)} < 20.0).`,
  },
  MIXED_FORMATS: {
    code: 4002,
    id: "FASTA4002",
    rule: "mixed-formats",
    severity: "warning" as const,
    message: (fastaCount: number, fastqCount: number) =>
      `Document mixes ${fastaCount} FASTA and ${fastqCount} FASTQ records.`,
  },
  DEGENERATE_RESIDUES: {
    code: 4003,
    id: "FASTA4003",
    rule: "degenerate-residues",
    severity: "info" as const,
    message: (seqId: string, pct: number) =>
      `Sequence '${seqId}' contains ${pct.toFixed(1)}% ambiguous residues (N/X).`,
  },
} as const;
