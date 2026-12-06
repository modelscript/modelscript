// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Language Server Protocol (LSP) services for NORAD TLE (`@modelscript/tle`).
 *
 * Provides diagnostics, document symbols, column-aware hover documentation,
 * and template/catalog completions.
 */

import type { TleDiagnosticSeverity } from "./errors.js";
import { lintTle } from "./lints/index.js";
import { parseTle } from "./parser/index.js";
import type { TleRecord } from "./types.js";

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
  kind: number; // 3 = Function, 6 = Variable, 14 = Keyword, 21 = Constant
  detail?: string | undefined;
  documentation?: string | undefined;
  insertText?: string | undefined;
}

function toLspSeverity(sev: TleDiagnosticSeverity): 1 | 2 | 3 {
  if (sev === "error") return 1;
  if (sev === "warning") return 2;
  return 3;
}

function makeRange(line: number, col: number, endLine?: number, endCol?: number): LspRange {
  const zeroLine = Math.max(0, line - 1);
  const zeroChar = Math.max(0, col - 1);
  const zeroEndLine = endLine !== undefined ? Math.max(zeroLine, endLine - 1) : zeroLine;
  const zeroEndChar = endCol !== undefined ? Math.max(0, endCol - 1) : zeroChar + 1;
  return {
    start: { line: zeroLine, character: zeroChar },
    end: { line: zeroEndLine, character: zeroEndChar },
  };
}

function makeColumnRange(zeroLine: number, startCol0: number, endCol0: number): LspRange {
  return {
    start: { line: zeroLine, character: startCol0 },
    end: { line: zeroLine, character: endCol0 },
  };
}

/**
 * Validates a NORAD TLE document and returns LSP diagnostics.
 */
export function validateTle(content: string, uri: string = "sample.tle"): LspDiagnostic[] {
  const program = parseTle(content, uri);
  const diags = lintTle(program);
  return diags.map((d) => ({
    range: makeRange(d.line, d.column, d.line, d.column + Math.max(1, d.endOffset - d.startOffset)),
    severity: toLspSeverity(d.severity),
    code: d.id,
    rule: d.rule,
    source: "tle",
    message: d.message,
  }));
}

/**
 * Extracts hierarchical LSP document symbols from a NORAD TLE catalog.
 */
export function getTleDocumentSymbols(content: string, uri: string = "sample.tle"): LspDocumentSymbol[] {
  const program = parseTle(content, uri);
  const lines = content.split(/\r?\n/);
  const lastLineIdx = Math.max(0, lines.length - 1);
  const lastLineLen = (lines[lastLineIdx] ?? "").length;

  const rootRange: LspRange = {
    start: { line: 0, character: 0 },
    end: { line: lastLineIdx, character: lastLineLen },
  };

  const children: LspDocumentSymbol[] = program.records.map((rec) => {
    const recRange = makeRange(rec.span.line, rec.span.col, rec.span.endLine, rec.span.endCol);
    const selRange = rec.nameSpan
      ? makeRange(rec.nameSpan.line, rec.nameSpan.col, rec.nameSpan.endLine, rec.nameSpan.endCol)
      : makeRange(rec.line1.span.line, rec.line1.span.col, rec.line1.span.endLine, rec.line1.span.endCol);

    const l1Range = makeRange(rec.line1.span.line, rec.line1.span.col, rec.line1.span.endLine, rec.line1.span.endCol);
    const l2Range = makeRange(rec.line2.span.line, rec.line2.span.col, rec.line2.span.endLine, rec.line2.span.endCol);

    const elemChildren: LspDocumentSymbol[] = [
      {
        name: "catalogNumber",
        detail: `${rec.line1.catalogNumberStr}${rec.line1.classification}`,
        kind: LspSymbolKind.Constant,
        range: l1Range,
        selectionRange: l1Range,
      },
      {
        name: "epoch",
        detail: `${rec.line1.epochFullYear} day ${rec.line1.epochDay.toFixed(8)}`,
        kind: LspSymbolKind.Property,
        range: l1Range,
        selectionRange: l1Range,
      },
      {
        name: "inclination",
        detail: `${rec.line2.inclination.toFixed(4)} deg`,
        kind: LspSymbolKind.Property,
        range: l2Range,
        selectionRange: l2Range,
      },
      {
        name: "raan",
        detail: `${rec.line2.raan.toFixed(4)} deg`,
        kind: LspSymbolKind.Property,
        range: l2Range,
        selectionRange: l2Range,
      },
      {
        name: "eccentricity",
        detail: rec.line2.eccentricity.toFixed(7),
        kind: LspSymbolKind.Property,
        range: l2Range,
        selectionRange: l2Range,
      },
      {
        name: "argPerigee",
        detail: `${rec.line2.argPerigee.toFixed(4)} deg`,
        kind: LspSymbolKind.Property,
        range: l2Range,
        selectionRange: l2Range,
      },
      {
        name: "meanAnomaly",
        detail: `${rec.line2.meanAnomaly.toFixed(4)} deg`,
        kind: LspSymbolKind.Property,
        range: l2Range,
        selectionRange: l2Range,
      },
      {
        name: "meanMotion",
        detail: `${rec.line2.meanMotion.toFixed(8)} rev/day`,
        kind: LspSymbolKind.Property,
        range: l2Range,
        selectionRange: l2Range,
      },
    ];

    return {
      name: rec.name,
      detail: `NORAD #${rec.catalogNumber} (a=${rec.derived.semiMajorAxisKm.toFixed(1)} km)`,
      kind: LspSymbolKind.Class,
      range: recRange,
      selectionRange: selRange,
      children: elemChildren,
    };
  });

  return [
    {
      name: program.name,
      detail: `NORAD TLE Catalog (${program.records.length} record${program.records.length === 1 ? "" : "s"})`,
      kind: LspSymbolKind.Package,
      range: rootRange,
      selectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
      children,
    },
  ];
}

interface Line1FieldSpec {
  start0: number;
  end0: number;
  title: string;
  describe: (rec: TleRecord) => string;
}

const LINE1_FIELDS: Line1FieldSpec[] = [
  { start0: 0, end0: 1, title: "Line Number (Col 1)", describe: () => "TLE Card Line `1` (orbital metadata & drag)." },
  {
    start0: 2,
    end0: 7,
    title: "NORAD Catalog Number (Cols 3–7)",
    describe: (r) => `Satellite Catalog Number: \`${r.line1.catalogNumberStr}\` (${r.line1.catalogNumber}).`,
  },
  {
    start0: 7,
    end0: 8,
    title: "Classification (Col 8)",
    describe: (r) => `Security Classification: \`${r.line1.classification}\` (U=Unclassified, C=Classified, S=Secret).`,
  },
  {
    start0: 9,
    end0: 17,
    title: "International Designator (Cols 10–17)",
    describe: (r) =>
      `COSPAR Launch Designator: \`${r.line1.intlDesignator}\` (Year \`${r.line1.launchYear}\`, Launch #${r.line1.launchNumber}, Piece \`${r.line1.launchPiece}\`).`,
  },
  {
    start0: 18,
    end0: 32,
    title: "Epoch Year & Day (Cols 19–32)",
    describe: (r) => `Epoch: \`${r.line1.epochFullYear}\`, Day of Year \`${r.line1.epochDay.toFixed(8)}\`.`,
  },
  {
    start0: 33,
    end0: 43,
    title: "First Derivative of Mean Motion (Cols 34–43)",
    describe: (r) => `Ballistic mean motion rate \`n_dot / 2\`: \`${r.line1.ndot}\` rev/day^2.`,
  },
  {
    start0: 44,
    end0: 52,
    title: "Second Derivative of Mean Motion (Cols 45–52)",
    describe: (r) => `Mean motion acceleration \`n_ddot / 6\`: \`${r.line1.nddot.toExponential(5)}\` rev/day^3.`,
  },
  {
    start0: 53,
    end0: 61,
    title: "BSTAR Drag Term (Cols 54–61)",
    describe: (r) =>
      `SGP4 radiation-pressure/drag coefficient \`B*\`: \`${r.line1.bstar.toExponential(5)}\` Earth radii^-1.`,
  },
  {
    start0: 62,
    end0: 63,
    title: "Ephemeris Type (Col 63)",
    describe: (r) => `Ephemeris Model Type: \`${r.line1.ephemerisType}\` (0 = SGP4/SDP4).`,
  },
  {
    start0: 64,
    end0: 68,
    title: "Element Set Number (Cols 65–68)",
    describe: (r) => `TLE Element Set Sequence Number: \`${r.line1.elementSetNumber}\`.`,
  },
  {
    start0: 68,
    end0: 69,
    title: "Modulo-10 Checksum (Col 69)",
    describe: (r) =>
      `Checksum: \`${r.line1.checksum}\` (computed \`${r.line1.computedChecksum}\`, ${r.line1.checksumValid ? "valid" : "mismatch"}).`,
  },
];

const LINE2_FIELDS: Line1FieldSpec[] = [
  {
    start0: 0,
    end0: 1,
    title: "Line Number (Col 1)",
    describe: () => "TLE Card Line `2` (Keplerian orbital elements).",
  },
  {
    start0: 2,
    end0: 7,
    title: "NORAD Catalog Number (Cols 3–7)",
    describe: (r) => `Satellite Catalog Number: \`${r.line2.catalogNumberStr}\` (${r.line2.catalogNumber}).`,
  },
  {
    start0: 8,
    end0: 16,
    title: "Inclination (Cols 9–16)",
    describe: (r) => `Orbital inclination \`i\`: \`${r.line2.inclination.toFixed(4)} deg\`.`,
  },
  {
    start0: 17,
    end0: 25,
    title: "RAAN (Cols 18–25)",
    describe: (r) => `Right Ascension of the Ascending Node \`Omega\`: \`${r.line2.raan.toFixed(4)} deg\`.`,
  },
  {
    start0: 26,
    end0: 33,
    title: "Eccentricity (Cols 27–33)",
    describe: (r) => `Orbital eccentricity \`e\`: \`${r.line2.eccentricity.toFixed(7)}\` (implied leading decimal).`,
  },
  {
    start0: 34,
    end0: 42,
    title: "Argument of Perigee (Cols 35–42)",
    describe: (r) => `Argument of perigee \`omega\`: \`${r.line2.argPerigee.toFixed(4)} deg\`.`,
  },
  {
    start0: 43,
    end0: 51,
    title: "Mean Anomaly (Cols 44–51)",
    describe: (r) => `Mean anomaly at epoch \`M0\`: \`${r.line2.meanAnomaly.toFixed(4)} deg\`.`,
  },
  {
    start0: 52,
    end0: 63,
    title: "Mean Motion (Cols 53–63)",
    describe: (r) =>
      `Mean motion \`n\`: \`${r.line2.meanMotion.toFixed(8)} rev/day\` (Period \`${(r.derived.orbitalPeriodSec / 60).toFixed(2)} min\`, Semi-major axis \`${r.derived.semiMajorAxisKm.toFixed(2)} km\`).`,
  },
  {
    start0: 63,
    end0: 68,
    title: "Revolution Number at Epoch (Cols 64–68)",
    describe: (r) => `Orbit revolution counter at epoch: \`${r.line2.revolutionNumber}\`.`,
  },
  {
    start0: 68,
    end0: 69,
    title: "Modulo-10 Checksum (Col 69)",
    describe: (r) =>
      `Checksum: \`${r.line2.checksum}\` (computed \`${r.line2.computedChecksum}\`, ${r.line2.checksumValid ? "valid" : "mismatch"}).`,
  },
];

/**
 * Provides column-aware markdown hover documentation for NORAD TLE lines.
 */
export function getTleHover(content: string, position: LspPosition, uri: string = "sample.tle"): LspHover | null {
  const program = parseTle(content, uri);
  const lineOneBased = position.line + 1;
  const col0 = position.character;

  for (const rec of program.records) {
    if (rec.nameSpan && rec.nameSpan.line === lineOneBased) {
      return {
        contents: {
          kind: "markdown",
          value: [
            `**${rec.name}** — NORAD Catalog \`#${rec.catalogNumber}\``,
            `- Epoch: \`${rec.line1.epochFullYear}\` Day \`${rec.line1.epochDay.toFixed(5)}\``,
            `- Semi-major axis: \`${rec.derived.semiMajorAxisKm.toFixed(2)} km\` (Perigee \`${rec.derived.perigeeAltitudeKm.toFixed(1)} km\`, Apogee \`${rec.derived.apogeeAltitudeKm.toFixed(1)} km\`)`,
            `- Inclination: \`${rec.line2.inclination.toFixed(4)} deg\`, Eccentricity: \`${rec.line2.eccentricity.toFixed(7)}\``,
          ].join("\n"),
        },
        range: makeRange(rec.nameSpan.line, rec.nameSpan.col, rec.nameSpan.endLine, rec.nameSpan.endCol),
      };
    }

    if (rec.line1.span.line === lineOneBased) {
      const spec = LINE1_FIELDS.find((f) => col0 >= f.start0 && col0 < f.end0);
      if (spec) {
        return {
          contents: {
            kind: "markdown",
            value: `**${spec.title}**\n\n${spec.describe(rec)}`,
          },
          range: makeColumnRange(position.line, spec.start0, spec.end0),
        };
      }
      return {
        contents: {
          kind: "markdown",
          value: `**TLE Line 1** — \`${rec.name}\` (NORAD \`#${rec.catalogNumber}\`)`,
        },
        range: makeRange(rec.line1.span.line, rec.line1.span.col, rec.line1.span.endLine, rec.line1.span.endCol),
      };
    }

    if (rec.line2.span.line === lineOneBased) {
      const spec = LINE2_FIELDS.find((f) => col0 >= f.start0 && col0 < f.end0);
      if (spec) {
        return {
          contents: {
            kind: "markdown",
            value: `**${spec.title}**\n\n${spec.describe(rec)}`,
          },
          range: makeColumnRange(position.line, spec.start0, spec.end0),
        };
      }
      return {
        contents: {
          kind: "markdown",
          value: `**TLE Line 2** — \`${rec.name}\` (NORAD \`#${rec.catalogNumber}\`)`,
        },
        range: makeRange(rec.line2.span.line, rec.line2.span.col, rec.line2.span.endLine, rec.line2.span.endCol),
      };
    }
  }

  return null;
}

const TLE_COMPLETIONS: LspCompletionItem[] = [
  {
    label: "1 (TLE Line 1 Template)",
    kind: 14,
    detail: "NORAD TLE Line 1 (69 columns)",
    documentation:
      "Card Line 1: catalog number, classification, international designator, epoch, ndot, nddot, bstar, checksum.",
    insertText: "1 00000U 00000A   24001.00000000  .00000000  00000-0  00000-0 0  0000",
  },
  {
    label: "2 (TLE Line 2 Template)",
    kind: 14,
    detail: "NORAD TLE Line 2 (69 columns)",
    documentation:
      "Card Line 2: catalog number, inclination, RAAN, eccentricity, arg of perigee, mean anomaly, mean motion, rev, checksum.",
    insertText: "2 00000  51.6400 000.0000 0001000 000.0000 000.0000 15.50000000000000",
  },
  {
    label: "U",
    kind: 21,
    detail: "Unclassified",
    documentation: "NORAD TLE security classification: Unclassified.",
  },
  {
    label: "C",
    kind: 21,
    detail: "Classified",
    documentation: "NORAD TLE security classification: Classified.",
  },
  {
    label: "S",
    kind: 21,
    detail: "Secret",
    documentation: "NORAD TLE security classification: Secret.",
  },
];

/**
 * Provides TLE card template, classification code, and catalog symbol completions.
 */
export function getTleCompletions(
  content: string,
  position: LspPosition,
  uri: string = "sample.tle",
): LspCompletionItem[] {
  const program = parseTle(content, uri);
  const lines = content.split(/\r?\n/);
  const lineText = lines[position.line] ?? "";
  const prefixText = lineText.slice(0, position.character).trim().toLowerCase();

  const items: LspCompletionItem[] = [...TLE_COMPLETIONS];
  for (const rec of program.records) {
    items.push({
      label: rec.name,
      kind: 6,
      detail: `NORAD #${rec.catalogNumber} (${rec.line2.inclination.toFixed(2)} deg)`,
      documentation: `Mean motion ${rec.line2.meanMotion.toFixed(4)} rev/day, e=${rec.line2.eccentricity.toFixed(7)}`,
    });
  }

  if (!prefixText) {
    return items;
  }
  return items.filter((item) => item.label.toLowerCase().startsWith(prefixText));
}
