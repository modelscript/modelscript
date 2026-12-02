// SPDX-License-Identifier: AGPL-3.0-or-later

import { collectWasmSyntaxErrors } from "@modelscript/dsl";
import { lowerIbisToDae } from "./dae/ibis-to-dae.js";
import { lintIbis } from "./lints/index.js";
import { getIbisWasmParser, parseIbis, resolveIbisModel } from "./parser/ibis-parser.js";
import { ibisToModelica } from "./projections/ibis-to-modelica.js";
import { calculateOutputResistance, evaluateBufferCurrent } from "./solvers/buffer-solver.js";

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

export type LspDiagnosticTag = "unnecessary" | "deprecated";

export interface LspDiagnosticRelatedInformation {
  message: string;
  uri?: string | undefined;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
  line?: number | undefined;
  col?: number | undefined;
  endLine?: number | undefined;
  endCol?: number | undefined;
}

export interface LspDiagnostic {
  range: LspRange;
  severity: 1 | 2 | 3 | 4; // 1 = Error, 2 = Warning, 3 = Info, 4 = Hint
  code?: string | number | undefined;
  rule?: string | undefined;
  source?: string | undefined;
  message: string;
  tags?: LspDiagnosticTag[] | undefined;
  relatedInformation?: LspDiagnosticRelatedInformation[] | undefined;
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

function getTrimmedLineBounds(lines: readonly string[], lineIdx: number): { start: number; end: number } {
  const raw = lines[lineIdx] ?? "";
  const trimmedEnd = raw.trimEnd().length;
  if (trimmedEnd === 0) return { start: 0, end: 1 };
  const firstNonWs = raw.search(/\S/);
  const start = firstNonWs >= 0 ? firstNonWs : 0;
  return { start, end: Math.max(start + 1, trimmedEnd) };
}

function findFirstNonEmptyLineRange(lines: readonly string[]): LspRange {
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? "";
    if (raw.trim().length > 0) {
      const { start, end } = getTrimmedLineBounds(lines, i);
      return {
        start: { line: i, character: start },
        end: { line: i, character: end },
      };
    }
  }
  return { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } };
}

export function validateIbis(text: string): LspDiagnostic[] {
  const lines = text.split(/\r?\n/);
  try {
    const cstTree = getIbisWasmParser().parse(text);
    const syntaxDiags: LspDiagnostic[] = collectAllWasmErrors(cstTree?.rootNode).map((err) => {
      const startLine = Math.max(0, err.startLine - 1);
      const endLine = Math.max(startLine, err.endLine - 1);
      const startChar = Math.max(0, err.startColumn - 1);
      const lineLen = (lines[endLine] ?? "").trimEnd().length;
      const endChar =
        endLine === startLine
          ? Math.max(startChar + 1, Math.min(Math.max(startChar + 1, lineLen), err.endColumn - 1))
          : Math.max(0, err.endColumn - 1);
      return {
        range: {
          start: { line: startLine, character: startChar },
          end: { line: endLine, character: endChar },
        },
        severity: 1,
        code: "M8300",
        rule: "syntax-error",
        source: "modelscript-ibis",
        message: `[M8300] ${err.message}`,
      };
    });

    const deck = parseIbis(text, undefined, cstTree);
    const diags = lintIbis(deck);

    const lintDiags: LspDiagnostic[] = diags.map((d) => {
      const severity = d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3;
      const startLine = Math.max(0, d.range.startLine - 1);
      const endLine = Math.max(startLine, d.range.endLine - 1);
      const lineBounds = getTrimmedLineBounds(lines, startLine);
      const startChar = Math.max(0, d.range.startCol - 1);
      const rawEnd = Math.max(startChar + 1, d.range.endCol - 1);
      const endChar =
        endLine === startLine
          ? Math.min(rawEnd, Math.max(startChar + 1, lineBounds.end))
          : Math.max(0, d.range.endCol - 1);
      return {
        range: {
          start: { line: startLine, character: startChar },
          end: { line: endLine, character: endChar },
        },
        severity,
        code: `M${d.code}`,
        ...(d.rule ? { rule: d.rule } : {}),
        source: "modelscript-ibis",
        message: `[M${d.code}] ${d.message}`,
        ...(d.tags && d.tags.length > 0 ? { tags: d.tags } : {}),
        ...(d.relatedInformation && d.relatedInformation.length > 0
          ? { relatedInformation: d.relatedInformation }
          : {}),
      };
    });

    return [...syntaxDiags, ...lintDiags];
  } catch (err: unknown) {
    return [
      {
        range: findFirstNonEmptyLineRange(lines),
        severity: 1,
        code: "M8300",
        rule: "parse-error",
        source: "modelscript-ibis",
        message: `Parse Error: ${err instanceof Error ? err.message : String(err)}`,
      },
    ];
  }
}

export function getIbisDocumentSymbols(text: string): LspDocumentSymbol[] {
  try {
    const deck = parseIbis(text);
    const lines = text.split(/\r?\n/);
    const lastLineIdx = Math.max(0, lines.length - 1);
    const lastLineEnd = (lines[lastLineIdx] ?? "").trimEnd().length;
    const firstSelection = findFirstNonEmptyLineRange(lines);
    const symbols: LspDocumentSymbol[] = [];

    const rootSymbol: LspDocumentSymbol = {
      name: deck.fileName || "IBIS Document",
      detail: `IBIS v${deck.ibisVer}, Components: ${deck.components.size}, Models: ${deck.models.size}`,
      kind: LspSymbolKind.Package,
      range: {
        start: { line: 0, character: 0 },
        end: { line: lastLineIdx, character: lastLineEnd },
      },
      selectionRange: firstSelection,
      children: [],
    };

    // Components
    for (const [compName, comp] of deck.components) {
      const compLine = Math.max(0, comp.line - 1);
      const compBounds = getTrimmedLineBounds(lines, compLine);
      const compLineRaw = lines[compLine] ?? "";
      const nameIdx = compLineRaw.indexOf(compName);
      const compSym: LspDocumentSymbol = {
        name: compName,
        detail: `Component (${comp.pins.size} pins)`,
        kind: LspSymbolKind.Class,
        range: {
          start: { line: compLine, character: compBounds.start },
          end: { line: compLine, character: compBounds.end },
        },
        selectionRange:
          nameIdx >= 0
            ? {
                start: { line: compLine, character: nameIdx },
                end: { line: compLine, character: nameIdx + compName.length },
              }
            : {
                start: { line: compLine, character: compBounds.start },
                end: { line: compLine, character: compBounds.end },
              },
        children: [],
      };

      for (const [pinName, pin] of comp.pins) {
        const pinLine = Math.max(0, pin.line - 1);
        const pinBounds = getTrimmedLineBounds(lines, pinLine);
        const pinLineRaw = lines[pinLine] ?? "";
        const pinIdx = pinLineRaw.indexOf(pinName);
        compSym.children!.push({
          name: `${pinName} (${pin.signalName})`,
          detail: `Model: ${pin.modelName}`,
          kind: LspSymbolKind.Field,
          range: {
            start: { line: pinLine, character: pinBounds.start },
            end: { line: pinLine, character: pinBounds.end },
          },
          selectionRange:
            pinIdx >= 0
              ? {
                  start: { line: pinLine, character: pinIdx },
                  end: { line: pinLine, character: pinIdx + pinName.length },
                }
              : {
                  start: { line: pinLine, character: pinBounds.start },
                  end: { line: pinLine, character: pinBounds.end },
                },
        });
      }

      rootSymbol.children!.push(compSym);
    }

    // Models
    for (const [modName, mod] of deck.models) {
      const modLine = Math.max(0, mod.line - 1);
      const modBounds = getTrimmedLineBounds(lines, modLine);
      const modLineRaw = lines[modLine] ?? "";
      const modIdx = modLineRaw.indexOf(modName);
      rootSymbol.children!.push({
        name: modName,
        detail: `Model [${mod.modelType}] (Vcc=${mod.voltageRange.typ}V, Ccomp=${(mod.cComp.typ * 1e12).toFixed(1)}pF)`,
        kind: LspSymbolKind.Interface,
        range: {
          start: { line: modLine, character: modBounds.start },
          end: { line: modLine, character: modBounds.end },
        },
        selectionRange:
          modIdx >= 0
            ? {
                start: { line: modLine, character: modIdx },
                end: { line: modLine, character: modIdx + modName.length },
              }
            : {
                start: { line: modLine, character: modBounds.start },
                end: { line: modLine, character: modBounds.end },
              },
      });
    }

    symbols.push(rootSymbol);
    return symbols;
  } catch {
    return [];
  }
}

export function getIbisHover(text: string, pos: LspPosition): LspHover | undefined {
  try {
    const deck = parseIbis(text);
    const line = pos.line + 1;

    // Check components
    for (const [compName, comp] of deck.components) {
      if (comp.line === line) {
        return {
          contents: {
            kind: "markdown",
            value: `**IBIS Component: \`${compName}\`**\n- **Pins:** ${comp.pins.size}\n- **R_pkg:** ${comp.package.rPkg.typ} Ω\n- **L_pkg:** ${(comp.package.lPkg.typ * 1e9).toFixed(2)} nH\n- **C_pkg:** ${(comp.package.cPkg.typ * 1e12).toFixed(2)} pF`,
          },
        };
      }

      for (const [pinName, pin] of comp.pins) {
        if (pin.line === line) {
          const mod = resolveIbisModel(deck, pin.modelName);
          return {
            contents: {
              kind: "markdown",
              value: `**Pin: \`${pinName}\`**\n- **Signal:** ${pin.signalName}\n- **Model:** ${pin.modelName} (${mod?.modelType ?? "Unknown"})\n${mod ? `- **Supply Voltage:** ${mod.voltageRange.typ} V\n- **C_comp:** ${(mod.cComp.typ * 1e12).toFixed(2)} pF` : ""}`,
            },
          };
        }
      }
    }

    // Check models
    for (const [modName, mod] of deck.models) {
      if (mod.line === line) {
        const { rOnLow, rOnHigh } = calculateOutputResistance(mod);
        return {
          contents: {
            kind: "markdown",
            value: `**IBIS Buffer Model: \`${modName}\`**\n- **Type:** ${mod.modelType}\n- **Supply Voltage:** ${mod.voltageRange.typ} V (range: ${mod.voltageRange.min}V - ${mod.voltageRange.max}V)\n- **Die Capacitance C_comp:** ${(mod.cComp.typ * 1e12).toFixed(2)} pF\n- **Est. Output Resistance (R_on):** ${rOnLow.toFixed(1)} Ω (Low) / ${rOnHigh.toFixed(1)} Ω (High)`,
          },
        };
      }
    }

    return undefined;
  } catch {
    return undefined;
  }
}

export async function executeIbisAction(actionId: string, text: string): Promise<unknown> {
  const deck = parseIbis(text);

  switch (actionId) {
    case "ibis_lint":
      return lintIbis(deck);
    case "ibis_to_dae": {
      const dae = lowerIbisToDae(deck);
      return {
        modelName: "IbisBufferModule",
        variableCount: dae.variables().length,
        equationCount: dae.equations().length,
      };
    }
    case "ibis_to_modelica":
      return ibisToModelica(deck);
    case "ibis_eval_buffer": {
      const firstMod = deck.models.values().next().value;
      if (!firstMod) return null;
      return {
        modelName: firstMod.name,
        resistance: calculateOutputResistance(firstMod),
        currentSample: evaluateBufferCurrent(firstMod, 1.5, 1),
      };
    }
    default:
      throw new Error(`Unknown IBIS action: ${actionId}`);
  }
}
