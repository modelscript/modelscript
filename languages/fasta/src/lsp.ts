// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Language Server Protocol (LSP) services for `@modelscript/fasta`.
 *
 * Provides diagnostics, document symbols, sequence/Phred hover documentation,
 * and IUPAC/header completions.
 */

import { lintFasta } from "./lints/index.js";
import { parseFasta } from "./parser/index.js";

export interface LspPosition {
  line: number;
  character: number;
}

export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

export enum LspSymbolKind {
  File = 1,
  Module = 2,
  Namespace = 3,
  Package = 4,
  Class = 5,
  Method = 6,
  Property = 7,
  Field = 8,
  Constructor = 9,
  Enum = 10,
  Interface = 11,
  Function = 12,
  Variable = 13,
  Constant = 14,
  String = 15,
}

export interface LspDocumentSymbol {
  name: string;
  detail?: string | undefined;
  kind: LspSymbolKind;
  range: LspRange;
  selectionRange: LspRange;
  children?: LspDocumentSymbol[] | undefined;
}

export interface LspDiagnostic {
  range: LspRange;
  severity: 1 | 2 | 3 | 4;
  code: string;
  rule?: string | undefined;
  source: string;
  message: string;
}

export interface LspHover {
  contents: {
    kind: "markdown" | "plaintext";
    value: string;
  };
  range?: LspRange | undefined;
}

export interface LspCompletionItem {
  label: string;
  kind: number;
  detail?: string | undefined;
  documentation?: string | undefined;
  insertText?: string | undefined;
}

const IUPAC_RESIDUE_DOCS: Record<string, string> = {
  A: "Adenine (DNA/RNA) / Alanine (Protein)",
  C: "Cytosine (DNA/RNA) / Cysteine (Protein)",
  G: "Guanine (DNA/RNA) / Glycine (Protein)",
  T: "Thymine (DNA) / Threonine (Protein)",
  U: "Uracil (RNA) / Selenocysteine (Protein)",
  N: "Any nucleotide (A/C/G/T) / Asparagine (Protein)",
  R: "Purine (A or G) / Arginine (Protein)",
  Y: "Pyrimidine (C or T/U) / Tyrosine (Protein)",
  S: "Strong interaction (G or C) / Serine (Protein)",
  W: "Weak interaction (A or T/U) / Tryptophan (Protein)",
  K: "Keto (G or T/U) / Lysine (Protein)",
  M: "Amino (A or C) / Methionine (Protein)",
  B: "Not A (C, G, or T) / Asx (Protein)",
  D: "Not C (A, G, or T) / Aspartic acid (Protein)",
  H: "Not G (A, C, or T) / Histidine (Protein)",
  V: "Not T/U (A, C, or G) / Valine (Protein)",
  E: "Glutamic acid (Protein)",
  F: "Phenylalanine (Protein)",
  I: "Isoleucine (Protein)",
  L: "Leucine (Protein)",
  P: "Proline (Protein)",
  Q: "Glutamine (Protein)",
  X: "Any/unknown residue",
  "*": "Translation stop codon",
  "-": "Alignment gap",
};

const FASTA_SNIPPETS: Array<{
  label: string;
  kind: number;
  detail: string;
  doc: string;
  insertText?: string | undefined;
}> = [
  {
    label: ">seq_id description",
    kind: 14,
    detail: "FASTA sequence header",
    doc: "Starts a new FASTA nucleotide or protein sequence record.",
    insertText: ">${1:seq_01} ${2:description}\n",
  },
  {
    label: "@read_id length=",
    kind: 14,
    detail: "FASTQ read header",
    doc: "Starts a new 4-line FASTQ sequencing read record with Phred quality scores.",
    insertText: "@${1:READ_0001} length=${2:36}\n${3:ACGT}\n+\n${4:IIII}\n",
  },
  {
    label: "; comment",
    kind: 14,
    detail: "FASTA comment line",
    doc: "Legacy Lipman & Pearson semicolon comment line.",
    insertText: "; ${1:comment}\n",
  },
];

function offsetToPosition(text: string, offset: number): LspPosition {
  const clamped = Math.max(0, Math.min(offset, text.length));
  let line = 0;
  let lineStart = 0;
  for (let i = 0; i < clamped; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
      lineStart = i + 1;
    }
  }
  return { line, character: clamped - lineStart };
}

function positionToOffset(text: string, position: LspPosition): number {
  let line = 0;
  let i = 0;
  while (i < text.length && line < position.line) {
    if (text.charCodeAt(i) === 10) {
      line++;
    }
    i++;
  }
  return Math.min(text.length, i + Math.max(0, position.character));
}

function lineBoundsAt(text: string, lineIndex: number): { text: string; startOffset: number; endOffset: number } {
  const lines = text.split(/\r?\n/);
  const safeIdx = Math.max(0, Math.min(lineIndex, Math.max(0, lines.length - 1)));
  let offset = 0;
  for (let i = 0; i < safeIdx; i++) {
    const nl = text.indexOf("\n", offset);
    if (nl === -1) break;
    offset = nl + 1;
  }
  const lineText = lines[safeIdx] ?? "";
  return {
    text: lineText,
    startOffset: offset,
    endOffset: offset + lineText.length,
  };
}

/**
 * Validates a FASTA/FASTQ document and returns LSP diagnostics.
 */
export function validateFasta(content: string, uri: string = "sample.fasta"): LspDiagnostic[] {
  const diags = lintFasta(content, uri);
  return diags.map((d) => {
    const start = offsetToPosition(content, d.span.startOffset);
    const endOffset = Math.max(d.span.endOffset, d.span.startOffset + 1);
    const end = offsetToPosition(content, Math.min(content.length, endOffset));
    const severity: 1 | 2 | 3 = d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3;
    return {
      range: { start, end },
      severity,
      code: d.id,
      rule: d.rule,
      source: "fasta",
      message: d.message,
    };
  });
}

/**
 * Extracts hierarchical LSP document symbols for a FASTA/FASTQ file.
 */
export function getFastaDocumentSymbols(content: string, uri: string = "sample.fasta"): LspDocumentSymbol[] {
  const program = parseFasta(content, uri);
  const children: LspDocumentSymbol[] = program.records.map((rec) => {
    const range: LspRange = {
      start: offsetToPosition(content, rec.span.startOffset),
      end: offsetToPosition(content, rec.span.endOffset),
    };
    const selectionRange: LspRange = {
      start: offsetToPosition(content, rec.headerSpan.startOffset),
      end: offsetToPosition(content, rec.headerSpan.endOffset),
    };
    const qualityTag = rec.meanPhredQuality !== undefined ? `, Q=${rec.meanPhredQuality.toFixed(1)}` : "";
    const gcTag = rec.moleculeKind === "dna" || rec.moleculeKind === "rna" ? `, GC=${rec.gcContentPercent}%` : "";
    return {
      name: rec.id || "(unnamed)",
      detail: `${rec.kind.toUpperCase()} (${rec.moleculeKind}, ${rec.sequence.length} residues${gcTag}${qualityTag})`,
      kind: LspSymbolKind.Class,
      range,
      selectionRange,
    };
  });

  const fullRange: LspRange = {
    start: { line: 0, character: 0 },
    end: offsetToPosition(content, content.length),
  };
  const firstLine = lineBoundsAt(content, 0);

  return [
    {
      name: uri,
      detail: `${program.format.toUpperCase()} (${program.stats.sequenceCount} sequences, ${program.stats.totalResidueLength} residues)`,
      kind: LspSymbolKind.Module,
      range: fullRange,
      selectionRange: {
        start: { line: 0, character: 0 },
        end: { line: 0, character: Math.max(1, firstLine.text.length) },
      },
      children,
    },
  ];
}

/**
 * Provides markdown hover documentation for FASTA/FASTQ headers, residues, and Phred quality scores.
 */
export function getFastaHover(content: string, position: LspPosition, uri: string = "sample.fasta"): LspHover | null {
  const program = parseFasta(content, uri);
  const offset = positionToOffset(content, position);
  const lineInfo = lineBoundsAt(content, position.line);
  if (!lineInfo.text.trim()) return null;

  const record = program.records.find((rec) => offset >= rec.span.startOffset && offset <= rec.span.endOffset);
  if (!record) return null;

  const lineRange: LspRange = {
    start: { line: position.line, character: 0 },
    end: { line: position.line, character: lineInfo.text.length },
  };

  if (offset >= record.headerSpan.startOffset && offset <= record.headerSpan.endOffset) {
    const lines = [
      `### ${record.kind.toUpperCase()} Record \`${record.id || "(unnamed)"}\``,
      record.description ? `**Description:** ${record.description}` : "",
      `- **Molecule Kind:** \`${record.moleculeKind}\``,
      `- **Length:** \`${record.sequence.length}\` residues`,
      record.moleculeKind === "dna" || record.moleculeKind === "rna"
        ? `- **GC Content:** \`${record.gcContentPercent}%\``
        : "",
      `- **Estimated Molecular Weight:** \`${record.molecularWeightDa}\` Da`,
      record.meanPhredQuality !== undefined
        ? `- **Mean Phred Quality (${record.qualityEncoding ?? "phred33"}):** \`${record.meanPhredQuality}\``
        : "",
    ].filter(Boolean);

    return {
      range: lineRange,
      contents: {
        kind: "markdown",
        value: lines.join("\n"),
      },
    };
  }

  if (
    record.quality !== undefined &&
    record.qualitySpan &&
    offset >= record.qualitySpan.startOffset &&
    offset <= record.qualitySpan.endOffset
  ) {
    const col = Math.max(0, Math.min(position.character, lineInfo.text.length - 1));
    const qChar = lineInfo.text[col] ?? record.quality[0] ?? "I";
    const phredOffset = record.qualityEncoding === "phred64" ? 64 : 33;
    const qScore = qChar.charCodeAt(0) - phredOffset;
    const pError = Math.pow(10, -qScore / 10);
    return {
      range: {
        start: { line: position.line, character: col },
        end: { line: position.line, character: col + 1 },
      },
      contents: {
        kind: "markdown",
        value: [
          `### FASTQ Phred Quality Score`,
          `- **Character:** \`${qChar}\` (ASCII ${qChar.charCodeAt(0)})`,
          `- **Phred Q (${record.qualityEncoding ?? "phred33"}):** \`${qScore}\``,
          `- **Base Call Error Probability:** \`${pError.toExponential(2)}\``,
          `- **Read Mean Q:** \`${record.meanPhredQuality ?? qScore}\``,
        ].join("\n"),
      },
    };
  }

  const col = Math.max(0, Math.min(position.character, Math.max(0, lineInfo.text.length - 1)));
  const residue = (lineInfo.text[col] ?? "").toUpperCase();
  const residueDesc = IUPAC_RESIDUE_DOCS[residue] ?? "Sequence residue";
  return {
    range: {
      start: { line: position.line, character: col },
      end: { line: position.line, character: col + 1 },
    },
    contents: {
      kind: "markdown",
      value: [
        `### Residue \`${residue || "-"}\` in \`${record.id || "(unnamed)"}\``,
        residueDesc,
        "",
        `Record length: \`${record.sequence.length}\` (${record.moleculeKind})`,
      ].join("\n"),
    },
  };
}

/**
 * Provides LSP completion items for FASTA/FASTQ headers, IUPAC codes, and indexed sequence IDs.
 */
export function getFastaCompletions(
  content: string,
  position: LspPosition,
  uri: string = "sample.fasta",
): LspCompletionItem[] {
  const items: LspCompletionItem[] = [];
  const lineInfo = lineBoundsAt(content, position.line);
  const beforeCursor = lineInfo.text.slice(0, Math.max(0, position.character)).trim();

  for (const snippet of FASTA_SNIPPETS) {
    if (!beforeCursor || snippet.label.startsWith(beforeCursor)) {
      items.push({
        label: snippet.label,
        kind: snippet.kind,
        detail: snippet.detail,
        documentation: snippet.doc,
        insertText: snippet.insertText,
      });
    }
  }

  for (const [code, desc] of Object.entries(IUPAC_RESIDUE_DOCS)) {
    if (code === "*" || code === "-") continue;
    if (!beforeCursor || code.startsWith(beforeCursor.toUpperCase())) {
      items.push({
        label: code,
        kind: 21,
        detail: `IUPAC residue (${code})`,
        documentation: desc,
      });
    }
  }

  const program = parseFasta(content, uri);
  const seenIds = new Set<string>();
  for (const rec of program.records) {
    if (rec.id && !seenIds.has(rec.id)) {
      seenIds.add(rec.id);
      items.push({
        label: rec.id,
        kind: 6,
        detail: `${rec.kind.toUpperCase()} sequence (${rec.sequence.length} bp/aa)`,
        documentation: rec.description || undefined,
      });
    }
  }

  return items;
}
