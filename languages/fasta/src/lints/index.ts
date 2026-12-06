// SPDX-License-Identifier: AGPL-3.0-or-later

import { FastaErrorCode } from "../errors.js";
import { parseFasta } from "../parser/index.js";
import type { FastaProgram, FastaSpan } from "../types.js";

export interface FastaDiagnostic {
  code: number;
  id: string;
  rule: string;
  severity: "error" | "warning" | "info";
  message: string;
  span: FastaSpan;
}

const VALID_DNA_RESIDUES = new Set(["A", "C", "G", "T", "R", "Y", "S", "W", "K", "M", "B", "D", "H", "V", "N", "-"]);

const VALID_RNA_RESIDUES = new Set(["A", "C", "G", "U", "R", "Y", "S", "W", "K", "M", "B", "D", "H", "V", "N", "-"]);

const VALID_PROTEIN_RESIDUES = new Set([
  "A",
  "B",
  "C",
  "D",
  "E",
  "F",
  "G",
  "H",
  "I",
  "J",
  "K",
  "L",
  "M",
  "N",
  "O",
  "P",
  "Q",
  "R",
  "S",
  "T",
  "U",
  "V",
  "W",
  "X",
  "Y",
  "Z",
  "*",
  "-",
]);

/**
 * Lints a FASTA/FASTQ source string or parsed `FastaProgram` against domain and structural rules.
 */
export function lintFasta(textOrProgram: string | FastaProgram, uri: string = "sample.fasta"): FastaDiagnostic[] {
  const program = typeof textOrProgram === "string" ? parseFasta(textOrProgram, uri) : textOrProgram;
  const diagnostics: FastaDiagnostic[] = [...program.parseDiagnostics];

  if (program.records.length === 0 && program.parseDiagnostics.length === 0) {
    diagnostics.push({
      code: FastaErrorCode.EMPTY_DOCUMENT.code,
      id: FastaErrorCode.EMPTY_DOCUMENT.id,
      rule: FastaErrorCode.EMPTY_DOCUMENT.rule,
      severity: FastaErrorCode.EMPTY_DOCUMENT.severity,
      message: FastaErrorCode.EMPTY_DOCUMENT.message(),
      span: { startOffset: 0, endOffset: 0, line: 1, col: 1 },
    });
    return diagnostics;
  }

  if (program.stats.fastaCount > 0 && program.stats.fastqCount > 0) {
    const first = program.records[0]!;
    diagnostics.push({
      code: FastaErrorCode.MIXED_FORMATS.code,
      id: FastaErrorCode.MIXED_FORMATS.id,
      rule: FastaErrorCode.MIXED_FORMATS.rule,
      severity: FastaErrorCode.MIXED_FORMATS.severity,
      message: FastaErrorCode.MIXED_FORMATS.message(program.stats.fastaCount, program.stats.fastqCount),
      span: first.headerSpan,
    });
  }

  const seenIds = new Set<string>();

  for (const rec of program.records) {
    const label = rec.id || "(unnamed)";

    if (rec.id) {
      if (seenIds.has(rec.id)) {
        diagnostics.push({
          code: FastaErrorCode.DUPLICATE_SEQUENCE_ID.code,
          id: FastaErrorCode.DUPLICATE_SEQUENCE_ID.id,
          rule: FastaErrorCode.DUPLICATE_SEQUENCE_ID.rule,
          severity: FastaErrorCode.DUPLICATE_SEQUENCE_ID.severity,
          message: FastaErrorCode.DUPLICATE_SEQUENCE_ID.message(rec.id),
          span: rec.headerSpan,
        });
      } else {
        seenIds.add(rec.id);
      }
    }

    if (rec.sequence.length === 0) {
      diagnostics.push({
        code: FastaErrorCode.EMPTY_SEQUENCE.code,
        id: FastaErrorCode.EMPTY_SEQUENCE.id,
        rule: FastaErrorCode.EMPTY_SEQUENCE.rule,
        severity: FastaErrorCode.EMPTY_SEQUENCE.severity,
        message: FastaErrorCode.EMPTY_SEQUENCE.message(label),
        span: rec.headerSpan,
      });
    } else {
      const alphabet =
        rec.moleculeKind === "protein"
          ? VALID_PROTEIN_RESIDUES
          : rec.moleculeKind === "rna"
            ? VALID_RNA_RESIDUES
            : VALID_DNA_RESIDUES;

      let invalidReported = false;
      let ambiguousCount = 0;
      let ungappedCount = 0;

      for (let i = 0; i < rec.sequence.length; i++) {
        const ch = rec.sequence[i]!;
        const upper = ch.toUpperCase();
        if (upper !== "-") {
          ungappedCount++;
          if (upper === "N" || upper === "X") {
            ambiguousCount++;
          }
        }
        if (!invalidReported && !alphabet.has(upper)) {
          invalidReported = true;
          diagnostics.push({
            code: FastaErrorCode.INVALID_RESIDUE.code,
            id: FastaErrorCode.INVALID_RESIDUE.id,
            rule: FastaErrorCode.INVALID_RESIDUE.rule,
            severity: FastaErrorCode.INVALID_RESIDUE.severity,
            message: FastaErrorCode.INVALID_RESIDUE.message(label, ch, rec.moleculeKind),
            span: rec.sequenceSpan,
          });
        }
      }

      if (ungappedCount > 0) {
        const ambiguousPct = (ambiguousCount / ungappedCount) * 100;
        if (ambiguousPct > 25) {
          diagnostics.push({
            code: FastaErrorCode.DEGENERATE_RESIDUES.code,
            id: FastaErrorCode.DEGENERATE_RESIDUES.id,
            rule: FastaErrorCode.DEGENERATE_RESIDUES.rule,
            severity: FastaErrorCode.DEGENERATE_RESIDUES.severity,
            message: FastaErrorCode.DEGENERATE_RESIDUES.message(label, ambiguousPct),
            span: rec.sequenceSpan,
          });
        }
      }
    }

    if (rec.kind === "fastq" && rec.quality !== undefined) {
      if (rec.quality.length !== rec.sequence.length) {
        diagnostics.push({
          code: FastaErrorCode.FASTQ_LENGTH_MISMATCH.code,
          id: FastaErrorCode.FASTQ_LENGTH_MISMATCH.id,
          rule: FastaErrorCode.FASTQ_LENGTH_MISMATCH.rule,
          severity: FastaErrorCode.FASTQ_LENGTH_MISMATCH.severity,
          message: FastaErrorCode.FASTQ_LENGTH_MISMATCH.message(label, rec.sequence.length, rec.quality.length),
          span: rec.qualitySpan ?? rec.headerSpan,
        });
      }

      for (let i = 0; i < rec.quality.length; i++) {
        const code = rec.quality.charCodeAt(i);
        if (code < 33 || code > 126) {
          diagnostics.push({
            code: FastaErrorCode.INVALID_QUALITY_CHAR.code,
            id: FastaErrorCode.INVALID_QUALITY_CHAR.id,
            rule: FastaErrorCode.INVALID_QUALITY_CHAR.rule,
            severity: FastaErrorCode.INVALID_QUALITY_CHAR.severity,
            message: FastaErrorCode.INVALID_QUALITY_CHAR.message(label, code),
            span: rec.qualitySpan ?? rec.headerSpan,
          });
          break;
        }
      }

      if (rec.meanPhredQuality !== undefined && rec.meanPhredQuality < 20) {
        diagnostics.push({
          code: FastaErrorCode.LOW_QUALITY_READ.code,
          id: FastaErrorCode.LOW_QUALITY_READ.id,
          rule: FastaErrorCode.LOW_QUALITY_READ.rule,
          severity: FastaErrorCode.LOW_QUALITY_READ.severity,
          message: FastaErrorCode.LOW_QUALITY_READ.message(label, rec.meanPhredQuality),
          span: rec.qualitySpan ?? rec.headerSpan,
        });
      }
    }
  }

  return diagnostics;
}
