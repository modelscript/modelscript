// SPDX-License-Identifier: AGPL-3.0-or-later

import { FastaErrorCode } from "../errors.js";
import type {
  FastaComment,
  FastaDocumentStats,
  FastaFormat,
  FastaParseDiagnostic,
  FastaProgram,
  FastaSequenceRecord,
  FastaSpan,
  QualityEncoding,
  SequenceMoleculeKind,
} from "../types.js";

interface SourceLine {
  text: string;
  trimmed: string;
  startOffset: number;
  endOffset: number;
  lineNumber: number;
}

const DNA_MW: Record<string, number> = {
  A: 313.21,
  C: 289.18,
  G: 329.21,
  T: 304.2,
  N: 308.95,
};

const RNA_MW: Record<string, number> = {
  A: 329.21,
  C: 305.18,
  G: 345.21,
  U: 306.17,
  N: 321.44,
};

const PROTEIN_MW: Record<string, number> = {
  A: 71.08,
  R: 156.19,
  N: 114.1,
  D: 115.09,
  C: 103.14,
  E: 129.12,
  Q: 128.13,
  G: 57.05,
  H: 137.14,
  I: 113.16,
  L: 113.16,
  K: 128.17,
  M: 131.19,
  F: 147.18,
  P: 97.12,
  S: 87.08,
  T: 101.1,
  W: 186.21,
  Y: 163.18,
  V: 99.13,
  U: 150.04,
  O: 237.3,
};

const PROTEIN_ONLY_RE = /[EFILPQZJO*]/i;
const NUCLEIC_CHAR_RE = /[ACGTRYSWKMBDHVNU]/i;

function splitSourceLines(text: string): SourceLine[] {
  const result: SourceLine[] = [];
  let offset = 0;
  let lineNumber = 1;

  while (offset <= text.length) {
    const nlIndex = text.indexOf("\n", offset);
    if (nlIndex === -1) {
      const raw = text.slice(offset);
      const withoutCr = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
      if (offset < text.length || result.length === 0) {
        result.push({
          text: withoutCr,
          trimmed: withoutCr.trim(),
          startOffset: offset,
          endOffset: offset + withoutCr.length,
          lineNumber,
        });
      }
      break;
    }

    const raw = text.slice(offset, nlIndex);
    const withoutCr = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    result.push({
      text: withoutCr,
      trimmed: withoutCr.trim(),
      startOffset: offset,
      endOffset: offset + withoutCr.length,
      lineNumber,
    });
    offset = nlIndex + 1;
    lineNumber++;
  }

  return result;
}

function makeSpan(startOffset: number, endOffset: number, line: number, col: number = 1): FastaSpan {
  return { startOffset, endOffset, line, col };
}

function parseHeaderLine(rawHeaderContent: string): {
  id: string;
  description: string;
  attributes: Record<string, string>;
} {
  const trimmed = rawHeaderContent.trim();
  if (!trimmed) {
    return { id: "", description: "", attributes: {} };
  }

  const firstWs = trimmed.search(/\s/);
  const id = firstWs === -1 ? trimmed : trimmed.slice(0, firstWs);
  const description = firstWs === -1 ? "" : trimmed.slice(firstWs).trim();
  const attributes: Record<string, string> = {};

  if (description) {
    const tokens = description.split(/\s+/);
    for (const tok of tokens) {
      const eqIdx = tok.indexOf("=");
      if (eqIdx > 0 && eqIdx < tok.length - 1) {
        const key = tok.slice(0, eqIdx);
        const val = tok.slice(eqIdx + 1);
        attributes[key] = val;
      }
    }
  }

  return { id, description, attributes };
}

export function inferMoleculeKind(sequence: string, uri: string = ""): SequenceMoleculeKind {
  const ungapped = sequence.replace(/[-\s]/g, "");
  if (ungapped.length === 0) return "unknown";

  const lowerUri = uri.toLowerCase();
  if (lowerUri.endsWith(".faa")) {
    return "protein";
  }

  if (PROTEIN_ONLY_RE.test(ungapped)) {
    return "protein";
  }

  const upper = ungapped.toUpperCase();
  const hasU = upper.includes("U");
  const hasT = upper.includes("T");
  if (hasU && !hasT) {
    return "rna";
  }

  if (NUCLEIC_CHAR_RE.test(upper)) {
    return "dna";
  }

  return "unknown";
}

export function computeGcContentPercent(sequence: string, moleculeKind: SequenceMoleculeKind): number {
  if (moleculeKind === "protein" || moleculeKind === "unknown") return 0;
  let gc = 0;
  let total = 0;
  for (let i = 0; i < sequence.length; i++) {
    const ch = sequence[i]?.toUpperCase() ?? "";
    if (ch === "-" || ch === " " || ch === "\t") continue;
    total++;
    if (ch === "G" || ch === "C" || ch === "S") {
      gc++;
    }
  }
  if (total === 0) return 0;
  return Number(((gc / total) * 100).toFixed(2));
}

export function estimateMolecularWeightDa(sequence: string, moleculeKind: SequenceMoleculeKind): number {
  const ungapped = sequence.replace(/[-\s*]/g, "").toUpperCase();
  if (ungapped.length === 0) return 0;

  let sum = 0;
  if (moleculeKind === "protein") {
    for (let i = 0; i < ungapped.length; i++) {
      const ch = ungapped[i] ?? "";
      sum += PROTEIN_MW[ch] ?? 110.0;
    }
    return Number((sum + 18.015).toFixed(2));
  }

  if (moleculeKind === "rna") {
    for (let i = 0; i < ungapped.length; i++) {
      const ch = ungapped[i] ?? "";
      sum += RNA_MW[ch] ?? 321.44;
    }
    return Number((sum + 18.015).toFixed(2));
  }

  for (let i = 0; i < ungapped.length; i++) {
    const ch = ungapped[i] ?? "";
    sum += DNA_MW[ch] ?? 308.95;
  }
  return Number((sum + 18.015).toFixed(2));
}

function analyzePhredQuality(quality: string): {
  meanPhredQuality: number | undefined;
  qualityEncoding: QualityEncoding;
} {
  if (quality.length === 0) {
    return { meanPhredQuality: undefined, qualityEncoding: "phred33" };
  }

  let minCode = Infinity;
  let maxCode = -Infinity;
  for (let i = 0; i < quality.length; i++) {
    const code = quality.charCodeAt(i);
    if (code < minCode) minCode = code;
    if (code > maxCode) maxCode = code;
  }

  const qualityEncoding: QualityEncoding = minCode >= 64 && maxCode > 74 ? "phred64" : "phred33";
  const offset = qualityEncoding === "phred64" ? 64 : 33;

  let totalQ = 0;
  for (let i = 0; i < quality.length; i++) {
    totalQ += quality.charCodeAt(i) - offset;
  }

  return {
    meanPhredQuality: Number((totalQ / quality.length).toFixed(2)),
    qualityEncoding,
  };
}

function computeDocumentStats(records: FastaSequenceRecord[]): FastaDocumentStats {
  let totalResidueLength = 0;
  let weightedGc = 0;
  let nucleicLength = 0;
  let molecularWeightDa = 0;
  let fastaCount = 0;
  let fastqCount = 0;
  let phredSum = 0;
  let phredCount = 0;

  for (const rec of records) {
    const len = rec.sequence.length;
    totalResidueLength += len;
    molecularWeightDa += rec.molecularWeightDa;
    if (rec.kind === "fasta") {
      fastaCount++;
    } else {
      fastqCount++;
    }
    if (rec.moleculeKind === "dna" || rec.moleculeKind === "rna") {
      const ungappedLen = rec.sequence.replace(/[-\s]/g, "").length;
      nucleicLength += ungappedLen;
      weightedGc += (rec.gcContentPercent / 100) * ungappedLen;
    }
    if (rec.meanPhredQuality !== undefined) {
      phredSum += rec.meanPhredQuality * (rec.quality?.length ?? 0);
      phredCount += rec.quality?.length ?? 0;
    }
  }

  const gcContentPercent = nucleicLength > 0 ? Number(((weightedGc / nucleicLength) * 100).toFixed(2)) : 0;

  return {
    sequenceCount: records.length,
    totalResidueLength,
    gcContentPercent,
    molecularWeightDa: Number(molecularWeightDa.toFixed(2)),
    fastaCount,
    fastqCount,
    meanPhredQuality: phredCount > 0 ? Number((phredSum / phredCount).toFixed(2)) : undefined,
  };
}

/**
 * Cleanroom parser for FASTA (`.fasta`, `.fa`, `.fna`, `.faa`) and FASTQ (`.fastq`) sequence files.
 */
export function parseFasta(text: string, uri: string = "sample.fasta"): FastaProgram {
  const lines = splitSourceLines(text);
  const records: FastaSequenceRecord[] = [];
  const comments: FastaComment[] = [];
  const parseDiagnostics: FastaParseDiagnostic[] = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trimmed) {
      i++;
      continue;
    }

    if (line.trimmed.startsWith(";")) {
      comments.push({
        text: line.trimmed.slice(1).trim(),
        span: makeSpan(line.startOffset, line.endOffset, line.lineNumber, 1),
      });
      i++;
      continue;
    }

    if (line.trimmed.startsWith(">")) {
      const headerCol = line.text.indexOf(">") + 1;
      const headerSpan = makeSpan(line.startOffset, line.endOffset, line.lineNumber, headerCol);
      const { id, description, attributes } = parseHeaderLine(line.trimmed.slice(1));

      if (!id) {
        parseDiagnostics.push({
          code: FastaErrorCode.EMPTY_SEQUENCE_ID.code,
          id: FastaErrorCode.EMPTY_SEQUENCE_ID.id,
          rule: FastaErrorCode.EMPTY_SEQUENCE_ID.rule,
          severity: FastaErrorCode.EMPTY_SEQUENCE_ID.severity,
          message: FastaErrorCode.EMPTY_SEQUENCE_ID.message(),
          span: headerSpan,
        });
      }

      i++;
      const seqChunks: string[] = [];
      let seqStartOffset = line.endOffset;
      let seqEndOffset = line.endOffset;
      let seqStartLine = line.lineNumber;
      let seqLines = 0;

      while (i < lines.length) {
        const cur = lines[i]!;
        if (!cur.trimmed) {
          i++;
          continue;
        }
        if (cur.trimmed.startsWith(">") || cur.trimmed.startsWith("@")) {
          break;
        }
        if (cur.trimmed.startsWith(";")) {
          comments.push({
            text: cur.trimmed.slice(1).trim(),
            span: makeSpan(cur.startOffset, cur.endOffset, cur.lineNumber, 1),
          });
          i++;
          continue;
        }
        if (seqLines === 0) {
          seqStartOffset = cur.startOffset;
          seqStartLine = cur.lineNumber;
        }
        seqEndOffset = cur.endOffset;
        seqLines++;
        seqChunks.push(cur.trimmed.replace(/\s+/g, ""));
        i++;
      }

      const sequence = seqChunks.join("");
      const moleculeKind = inferMoleculeKind(sequence, uri);
      const gcContentPercent = computeGcContentPercent(sequence, moleculeKind);
      const molecularWeightDa = estimateMolecularWeightDa(sequence, moleculeKind);
      const sequenceSpan = makeSpan(seqStartOffset, seqEndOffset, seqStartLine, 1);

      records.push({
        kind: "fasta",
        id,
        description,
        attributes,
        headerRaw: line.trimmed,
        sequence,
        sequenceLines: seqLines,
        moleculeKind,
        gcContentPercent,
        molecularWeightDa,
        headerSpan,
        sequenceSpan,
        span: makeSpan(
          headerSpan.startOffset,
          Math.max(headerSpan.endOffset, seqEndOffset),
          headerSpan.line,
          headerCol,
        ),
      });
      continue;
    }

    if (line.trimmed.startsWith("@")) {
      const headerCol = line.text.indexOf("@") + 1;
      const headerSpan = makeSpan(line.startOffset, line.endOffset, line.lineNumber, headerCol);
      const { id, description, attributes } = parseHeaderLine(line.trimmed.slice(1));

      if (!id) {
        parseDiagnostics.push({
          code: FastaErrorCode.EMPTY_SEQUENCE_ID.code,
          id: FastaErrorCode.EMPTY_SEQUENCE_ID.id,
          rule: FastaErrorCode.EMPTY_SEQUENCE_ID.rule,
          severity: FastaErrorCode.EMPTY_SEQUENCE_ID.severity,
          message: FastaErrorCode.EMPTY_SEQUENCE_ID.message(),
          span: headerSpan,
        });
      }

      i++;
      const seqChunks: string[] = [];
      let seqStartOffset = line.endOffset;
      let seqEndOffset = line.endOffset;
      let seqStartLine = line.lineNumber;
      let seqLines = 0;

      while (i < lines.length) {
        const cur = lines[i]!;
        if (!cur.trimmed) {
          i++;
          continue;
        }
        if (cur.trimmed.startsWith("+") || cur.trimmed.startsWith(">") || cur.trimmed.startsWith("@")) {
          break;
        }
        if (seqLines === 0) {
          seqStartOffset = cur.startOffset;
          seqStartLine = cur.lineNumber;
        }
        seqEndOffset = cur.endOffset;
        seqLines++;
        seqChunks.push(cur.trimmed.replace(/\s+/g, ""));
        i++;
      }

      const sequence = seqChunks.join("");
      const sequenceSpan = makeSpan(seqStartOffset, seqEndOffset, seqStartLine, 1);

      let plusHeader: string | undefined;
      let plusSpan: FastaSpan | undefined;
      let quality: string | undefined;
      let qualitySpan: FastaSpan | undefined;
      let recordEndOffset = Math.max(headerSpan.endOffset, seqEndOffset);

      if (i < lines.length && lines[i]!.trimmed.startsWith("+")) {
        const plusLine = lines[i]!;
        plusHeader = plusLine.trimmed.slice(1).trim();
        plusSpan = makeSpan(plusLine.startOffset, plusLine.endOffset, plusLine.lineNumber, 1);
        recordEndOffset = plusLine.endOffset;
        i++;

        const qualChunks: string[] = [];
        let qualStartOffset = plusLine.endOffset;
        let qualEndOffset = plusLine.endOffset;
        let qualStartLine = plusLine.lineNumber;
        let qualLen = 0;

        while (i < lines.length) {
          const cur = lines[i]!;
          if (!cur.trimmed) {
            i++;
            continue;
          }
          if (
            qualChunks.length > 0 &&
            (qualLen >= sequence.length || cur.trimmed.startsWith("@") || cur.trimmed.startsWith(">"))
          ) {
            break;
          }
          if (qualChunks.length === 0) {
            qualStartOffset = cur.startOffset;
            qualStartLine = cur.lineNumber;
          }
          const cleaned = cur.trimmed.replace(/\s+/g, "");
          qualChunks.push(cleaned);
          qualLen += cleaned.length;
          qualEndOffset = cur.endOffset;
          recordEndOffset = qualEndOffset;
          i++;
          if (qualLen >= sequence.length) {
            break;
          }
        }

        if (qualChunks.length === 0) {
          parseDiagnostics.push({
            code: FastaErrorCode.SYNTAX_ERROR.code,
            id: FastaErrorCode.SYNTAX_ERROR.id,
            rule: FastaErrorCode.SYNTAX_ERROR.rule,
            severity: FastaErrorCode.SYNTAX_ERROR.severity,
            message: FastaErrorCode.SYNTAX_ERROR.message(
              `Missing quality score line after '+' separator in FASTQ read '${id || "(unnamed)"}'`,
            ),
            span: plusSpan,
          });
        } else {
          quality = qualChunks.join("");
          qualitySpan = makeSpan(qualStartOffset, qualEndOffset, qualStartLine, 1);
        }
      } else {
        parseDiagnostics.push({
          code: FastaErrorCode.SYNTAX_ERROR.code,
          id: FastaErrorCode.SYNTAX_ERROR.id,
          rule: FastaErrorCode.SYNTAX_ERROR.rule,
          severity: FastaErrorCode.SYNTAX_ERROR.severity,
          message: FastaErrorCode.SYNTAX_ERROR.message(
            `Expected '+' separator line in FASTQ record '${id || "(unnamed)"}'`,
          ),
          span: headerSpan,
        });
      }

      const moleculeKind = inferMoleculeKind(sequence, uri);
      const gcContentPercent = computeGcContentPercent(sequence, moleculeKind);
      const molecularWeightDa = estimateMolecularWeightDa(sequence, moleculeKind);
      const qualInfo = quality !== undefined ? analyzePhredQuality(quality) : undefined;

      records.push({
        kind: "fastq",
        id,
        description,
        attributes,
        headerRaw: line.trimmed,
        sequence,
        sequenceLines: seqLines,
        moleculeKind,
        gcContentPercent,
        molecularWeightDa,
        plusHeader,
        quality,
        meanPhredQuality: qualInfo?.meanPhredQuality,
        qualityEncoding: qualInfo?.qualityEncoding,
        headerSpan,
        sequenceSpan,
        plusSpan,
        qualitySpan,
        span: makeSpan(headerSpan.startOffset, recordEndOffset, headerSpan.line, headerCol),
      });
      continue;
    }

    parseDiagnostics.push({
      code: FastaErrorCode.SYNTAX_ERROR.code,
      id: FastaErrorCode.SYNTAX_ERROR.id,
      rule: FastaErrorCode.SYNTAX_ERROR.rule,
      severity: FastaErrorCode.SYNTAX_ERROR.severity,
      message: FastaErrorCode.SYNTAX_ERROR.message(
        `Unexpected content '${line.trimmed.slice(0, 32)}' outside a FASTA ('>') or FASTQ ('@') record`,
      ),
      span: makeSpan(line.startOffset, line.endOffset, line.lineNumber, 1),
    });
    i++;
  }

  const stats = computeDocumentStats(records);
  const format: FastaFormat =
    stats.fastaCount > 0 && stats.fastqCount > 0 ? "mixed" : stats.fastqCount > 0 ? "fastq" : "fasta";

  return {
    uri,
    format,
    records,
    comments,
    stats,
    parseDiagnostics,
  };
}
