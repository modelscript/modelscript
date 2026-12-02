// SPDX-License-Identifier: AGPL-3.0-or-later

import { collectWasmSyntaxErrors } from "@modelscript/dsl";
import { lowerTouchstoneToDae } from "./dae/touchstone-to-dae.js";
import { lintTouchstone, type TouchstoneDiagnosticTag, type TouchstoneRelatedLocation } from "./lints/index.js";
import { getTouchstoneWasmParser, parseTouchstone } from "./parser/touchstone-parser.js";
import { touchstoneToModelica } from "./projections/touchstone-to-modelica.js";
import { computeMaxSingularValue, fitStateSpaceModel, verifyPassivity } from "./solvers/vector-fitting.js";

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
  Number = 16,
  Boolean = 17,
  Array = 18,
  Object = 19,
  Key = 20,
  Null = 21,
  EnumMember = 22,
  Struct = 23,
  Event = 24,
  Operator = 25,
  TypeParameter = 26,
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
  severity: 1 | 2 | 3 | 4; // 1 = Error, 2 = Warning, 3 = Info, 4 = Hint
  code?: string | number | undefined;
  rule?: string | undefined;
  source?: string | undefined;
  message: string;
  tags?: TouchstoneDiagnosticTag[] | undefined;
  relatedInformation?: TouchstoneRelatedLocation[] | undefined;
}

export interface LspHover {
  contents: {
    kind: "markdown" | "plaintext";
    value: string;
  };
  range?: LspRange | undefined;
}

interface ErrNode {
  hasError?: boolean;
  isError?: boolean;
  text?: string;
  startPosition?: { row?: number; column?: number };
  endPosition?: { row?: number; column?: number };
  children?: unknown[];
}

function collectAllWasmErrors(rootNode: unknown) {
  const errs = collectWasmSyntaxErrors(rootNode);
  if (errs.length > 0 || !rootNode || typeof rootNode !== "object") return errs;
  const root = rootNode as ErrNode;
  if (!root.hasError) return errs;
  let target: ErrNode = root;
  let cur: ErrNode | undefined = root;
  while (cur && Array.isArray(cur.children)) {
    const next: ErrNode | undefined = cur.children.find((c): c is ErrNode =>
      Boolean(c && typeof c === "object" && ((c as ErrNode).isError || (c as ErrNode).hasError)),
    );
    if (!next) break;
    target = next;
    cur = next;
  }
  const sp = target.startPosition ?? { row: 0, column: 0 };
  const ep = target.endPosition ?? sp;
  const snippet = (target.text ?? "").trim().replace(/\s+/g, " ").slice(0, 32);
  return [
    {
      message: snippet ? `Unexpected or unclosed syntax near '${snippet}'.` : "Syntax error in input.",
      startLine: (sp.row ?? 0) + 1,
      startColumn: (sp.column ?? 0) + 1,
      endLine: (ep.row ?? sp.row ?? 0) + 1,
      endColumn: Math.max((sp.column ?? 0) + 2, (ep.column ?? 0) + 1),
      startOffset: 0,
      endOffset: 0,
    },
  ];
}

function firstNonEmptyTouchstoneRange(lines: string[]): LspRange {
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? "";
    const trimmedEnd = raw.trimEnd();
    if (trimmedEnd.trim().length > 0) {
      const startCol = Math.max(0, raw.search(/\S/));
      return {
        start: { line: i, character: startCol },
        end: { line: i, character: Math.max(startCol + 1, trimmedEnd.length) },
      };
    }
  }
  return { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } };
}

function trimmedLineRange(lines: string[], line0: number, fallbackCol = 0): LspRange {
  const raw = lines[line0] ?? "";
  const trimmedEnd = raw.trimEnd();
  if (trimmedEnd.trim().length === 0) {
    return {
      start: { line: line0, character: fallbackCol },
      end: { line: line0, character: fallbackCol + 1 },
    };
  }
  const startCol = Math.max(0, raw.search(/\S/));
  return {
    start: { line: line0, character: startCol },
    end: { line: line0, character: Math.max(startCol + 1, trimmedEnd.length) },
  };
}

export function validateTouchstone(text: string): LspDiagnostic[] {
  const lines = text.split(/\r?\n/);
  try {
    const cstTree = getTouchstoneWasmParser().parse(text);
    const syntaxDiags: LspDiagnostic[] = collectAllWasmErrors(cstTree?.rootNode).map((err) => {
      const startLine = Math.max(0, err.startLine - 1);
      const startChar = Math.max(0, err.startColumn - 1);
      const endLine = Math.max(startLine, err.endLine - 1);
      let endChar = Math.max(0, err.endColumn - 1);
      if (endLine === startLine && endChar <= startChar) {
        endChar = Math.max(startChar + 1, (lines[startLine] ?? "").trimEnd().length);
      }
      return {
        range: {
          start: { line: startLine, character: startChar },
          end: { line: endLine, character: endChar },
        },
        severity: 1,
        code: "M8300",
        rule: "syntax-error",
        source: "modelscript-touchstone",
        message: `[M8300] ${err.message}`,
      };
    });

    const deck = parseTouchstone(text, undefined, cstTree);
    const diags = lintTouchstone(deck);

    const lintDiags: LspDiagnostic[] = diags.map((d) => {
      const severity = d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3;
      const startLine = Math.max(0, d.range.startLine - 1);
      const endLine = Math.max(startLine, d.range.endLine - 1);
      const rawLine = lines[startLine] ?? "";
      const trimmedEnd = rawLine.trimEnd();
      const firstNonWs = trimmedEnd.trim().length > 0 ? Math.max(0, rawLine.search(/\S/)) : 0;
      const startChar = Math.max(firstNonWs, d.range.startCol - 1);
      const endLineLen = (lines[endLine] ?? "").trimEnd().length;
      const endChar = endLine === startLine ? Math.max(startChar + 1, endLineLen) : Math.max(1, endLineLen);
      return {
        range: {
          start: { line: startLine, character: startChar },
          end: { line: endLine, character: endChar },
        },
        severity,
        code: `M${d.code}`,
        rule: d.rule,
        source: "modelscript-touchstone",
        message: `[M${d.code}] ${d.message}`,
        ...(d.tags ? { tags: d.tags } : {}),
        ...(d.relatedInformation ? { relatedInformation: d.relatedInformation } : {}),
      };
    });

    return [...syntaxDiags, ...lintDiags];
  } catch (err: unknown) {
    return [
      {
        range: firstNonEmptyTouchstoneRange(lines),
        severity: 1,
        code: "M8300",
        rule: "parse-error",
        source: "modelscript-touchstone",
        message: `Parse Error: ${err instanceof Error ? err.message : String(err)}`,
      },
    ];
  }
}

export function getTouchstoneDocumentSymbols(text: string): LspDocumentSymbol[] {
  try {
    const lines = text.split(/\r?\n/);
    const deck = parseTouchstone(text);
    const symbols: LspDocumentSymbol[] = [];

    const firstRange = firstNonEmptyTouchstoneRange(lines);
    const lastLine0 = Math.max(0, (deck.points[deck.points.length - 1]?.line ?? lines.length) - 1);
    const lastLineEnd = (lines[lastLine0] ?? "").trimEnd().length;
    const rootSymbol: LspDocumentSymbol = {
      name: `Touchstone (${deck.numPorts}-Port)`,
      detail: `Type: ${deck.options.parameterType}, Format: ${deck.options.format}, Z0: ${deck.options.referenceResistance}Ω, Points: ${deck.points.length}`,
      kind: LspSymbolKind.Package,
      range: {
        start: { line: 0, character: 0 },
        end: { line: lastLine0, character: lastLineEnd },
      },
      selectionRange: firstRange,
      children: [],
    };

    // Option line
    const optRange = deck.options.line ? trimmedLineRange(lines, deck.options.line - 1) : firstRange;
    if (deck.options.line) {
      rootSymbol.children!.push({
        name: "OptionLine",
        detail: `# ${deck.options.frequencyUnit} ${deck.options.parameterType} ${deck.options.format} R ${deck.options.referenceResistance}`,
        kind: LspSymbolKind.Interface,
        range: optRange,
        selectionRange: optRange,
      });
    }

    // Ports
    for (let p = 1; p <= deck.numPorts; p++) {
      rootSymbol.children!.push({
        name: `Port ${p}`,
        detail: `Impedance: ${deck.options.referenceResistance} Ω`,
        kind: LspSymbolKind.Variable,
        range: optRange,
        selectionRange: optRange,
      });
    }

    // First and last frequency point samples
    if (deck.points.length > 0) {
      const pFirst = deck.points[0]!;
      const pLast = deck.points[deck.points.length - 1]!;
      const pFirstRange = trimmedLineRange(lines, pFirst.line - 1);
      const pLastRange = trimmedLineRange(lines, pLast.line - 1);
      rootSymbol.children!.push({
        name: "FrequencySweep",
        detail: `${pFirst.frequency} ${deck.options.frequencyUnit} to ${pLast.frequency} ${deck.options.frequencyUnit} (${deck.points.length} points)`,
        kind: LspSymbolKind.Constant,
        range: {
          start: pFirstRange.start,
          end: pLastRange.end,
        },
        selectionRange: pFirstRange,
      });
    }

    symbols.push(rootSymbol);
    return symbols;
  } catch {
    return [];
  }
}

export function getTouchstoneHover(text: string, pos: LspPosition): LspHover | undefined {
  try {
    const deck = parseTouchstone(text);
    const line = pos.line + 1;

    // Check option line
    if (deck.options.line === line) {
      return {
        contents: {
          kind: "markdown",
          value: `**Touchstone Options**\n- **Parameter:** ${deck.options.parameterType} (Scattering / N-Port)\n- **Format:** ${deck.options.format}\n- **Frequency Unit:** ${deck.options.frequencyUnit}\n- **Ref Impedance:** ${deck.options.referenceResistance} Ω`,
        },
      };
    }

    // Check data points
    for (const pt of deck.points) {
      if (pt.line === line) {
        const norm = computeMaxSingularValue(pt.matrix, deck.numPorts);
        const s11 = pt.matrix[0]?.[0];
        const s11_mag = s11 ? Math.sqrt(s11.re * s11.re + s11.im * s11.im) : 0;
        const s11_db = s11_mag > 1e-12 ? (20 * Math.log10(s11_mag)).toFixed(2) : "-inf";

        return {
          contents: {
            kind: "markdown",
            value: `**Frequency Sample: ${pt.frequency} ${deck.options.frequencyUnit}** (${(pt.frequencyHz / 1e9).toFixed(3)} GHz)\n- **Ports:** ${deck.numPorts}\n- **Spectral Norm ||S||:** ${norm.toFixed(4)} (${norm <= 1.0001 ? "✓ Passive" : "⚠ Non-passive"})\n- **|S11|:** ${s11_mag.toFixed(4)} (${s11_db} dB)`,
          },
        };
      }
    }

    return undefined;
  } catch {
    return undefined;
  }
}

export async function executeTouchstoneAction(actionId: string, text: string): Promise<unknown> {
  const deck = parseTouchstone(text);

  switch (actionId) {
    case "touchstone_lint":
      return lintTouchstone(deck);
    case "touchstone_passivity":
      return verifyPassivity(deck);
    case "touchstone_to_dae": {
      const dae = lowerTouchstoneToDae(deck);
      return {
        modelName: "NPortMacromodel",
        variableCount: dae.variables().length,
        equationCount: dae.equations().length,
      };
    }
    case "touchstone_to_modelica":
      return touchstoneToModelica(deck);
    case "touchstone_fit_macromodel":
      return fitStateSpaceModel(deck);
    default:
      throw new Error(`Unknown Touchstone action: ${actionId}`);
  }
}
