// SPDX-License-Identifier: AGPL-3.0-or-later

import { ModflowErrorCode } from "./errors.js";
import { lintModflow } from "./lints/index.js";
import { parseModflow } from "./parser/index.js";
import type { ModflowModel } from "./types.js";

export interface LspPosition {
  line: number;
  character: number;
}

export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

export interface LspDiagnostic {
  range: LspRange;
  severity: 1 | 2 | 3 | 4;
  code: number | string;
  rule?: string | undefined;
  source: string;
  message: string;
  tags?: Array<"unnecessary" | "deprecated"> | undefined;
}

export interface LspHover {
  contents: { kind: "markdown" | "plaintext"; value: string };
  range?: LspRange | undefined;
}

export interface LspDocumentSymbol {
  name: string;
  detail?: string | undefined;
  kind: number;
  range: LspRange;
  selectionRange: LspRange;
}

export function validateModflow(text: string): LspDiagnostic[] {
  const lines = text.split(/\r?\n/);
  const trimmedLineRange = (lineOneBased: number): LspRange => {
    const l = Math.min(Math.max(0, lineOneBased - 1), Math.max(0, lines.length - 1));
    const lt = lines[l] ?? "";
    const firstNonWs = lt.search(/\S/);
    const sChar = firstNonWs >= 0 ? firstNonWs : 0;
    const eChar = Math.max(sChar + 1, lt.trimEnd().length);
    return { start: { line: l, character: sChar }, end: { line: l, character: Math.min(lt.length, eChar) } };
  };

  try {
    const model = parseModflow(text);
    const diags = lintModflow(model);
    return diags.map((d) => {
      const startLine = Math.min(Math.max(0, d.line - 1), Math.max(0, lines.length - 1));
      const endLine = Math.min(Math.max(startLine, d.endLine - 1), Math.max(0, lines.length - 1));
      const startLt = lines[startLine] ?? "";
      const endLt = lines[endLine] ?? "";
      const startChar = Math.min(Math.max(0, d.col - 1), startLt.length);
      const endChar =
        endLine === startLine
          ? Math.min(Math.max(startChar + 1, d.endCol - 1), Math.max(startChar + 1, startLt.trimEnd().length))
          : Math.min(Math.max(0, d.endCol - 1), endLt.length);
      return {
        range:
          d.endCol > d.col || endLine > startLine
            ? { start: { line: startLine, character: startChar }, end: { line: endLine, character: endChar } }
            : trimmedLineRange(d.line),
        severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
        code: `MF${d.code}`,
        rule: d.rule,
        source: "modflow",
        message: d.message,
      };
    });
  } catch (err) {
    const firstNonEmptyIdx = Math.max(
      0,
      lines.findIndex((l) => l.trim().length > 0),
    );
    return [
      {
        range: trimmedLineRange(firstNonEmptyIdx + 1),
        severity: 1,
        code: `MF${ModflowErrorCode.PARSE_ERROR.code}`,
        rule: ModflowErrorCode.PARSE_ERROR.rule,
        source: "modflow",
        message: err instanceof Error ? err.message : String(err),
      },
    ];
  }
}

export function getModflowDocumentSymbols(input: string | ModflowModel): LspDocumentSymbol[] {
  let model: ModflowModel;
  try {
    model = typeof input === "string" ? parseModflow(input) : input;
  } catch {
    return [];
  }

  const lines = typeof input === "string" ? input.split(/\r?\n/) : [];
  const lineRange = (line: number, endLine: number, fallbackLen: number): LspRange => {
    const sLine = Math.min(Math.max(0, line), Math.max(0, lines.length - 1));
    const eLine = Math.min(Math.max(sLine, endLine), Math.max(sLine, lines.length - 1));
    const lt = lines[eLine] ?? "";
    const endChar = lt.length > 0 ? Math.max(1, lt.trimEnd().length) : Math.max(1, fallbackLen);
    return { start: { line: sLine, character: 0 }, end: { line: eLine, character: endChar } };
  };
  const symbols: LspDocumentSymbol[] = [];

  if (model.dis) {
    const label = `DIS (${model.dis.nlay}x${model.dis.nrow}x${model.dis.ncol})`;
    symbols.push({
      name: label,
      detail: `Grid: ${model.dis.nlay} layers, ${model.dis.nrow} rows, ${model.dis.ncol} cols`,
      kind: 5,
      range: lineRange(0, 10, label.length),
      selectionRange: lineRange(0, 0, label.length),
    });
  }

  if (model.npf) {
    const label = `NPF (K=${model.npf.k})`;
    symbols.push({
      name: label,
      detail: `Hydraulic Conductivity K: ${model.npf.k} m/d`,
      kind: 14,
      range: lineRange(0, 20, label.length),
      selectionRange: lineRange(0, 0, label.length),
    });
  }

  for (const w of model.wells) {
    const l = Math.max(0, (w.line ?? 1) - 1);
    const label = w.name ?? `Well (${w.cell.layer}, ${w.cell.row}, ${w.cell.col})`;
    const r = lineRange(l, l, label.length);
    symbols.push({
      name: label,
      detail: `Pumping rate: ${w.q} m^3/d`,
      kind: 13,
      range: r,
      selectionRange: r,
    });
  }

  for (const r of model.rivers) {
    const l = Math.max(0, (r.line ?? 1) - 1);
    const label = `River (${r.cell.layer}, ${r.cell.row}, ${r.cell.col})`;
    const rng = lineRange(l, l, label.length);
    symbols.push({
      name: label,
      detail: `Stage: ${r.stage} m, Cond: ${r.cond} m^2/d`,
      kind: 13,
      range: rng,
      selectionRange: { start: { line: l, character: 0 }, end: { line: l, character: 10 } },
    });
  }

  for (const c of model.chds) {
    const l = Math.max(0, (c.line ?? 1) - 1);
    symbols.push({
      name: `CHD (${c.cell.layer}, ${c.cell.row}, ${c.cell.col})`,
      detail: `Constant Head: ${c.head} m`,
      kind: 13,
      range: { start: { line: l, character: 0 }, end: { line: l, character: 80 } },
      selectionRange: { start: { line: l, character: 0 }, end: { line: l, character: 10 } },
    });
  }

  return symbols;
}

export function getModflowHover(text: string, pos: LspPosition): LspHover | null {
  try {
    const model = parseModflow(text);
    const symbols = getModflowDocumentSymbols(model);
    for (const s of symbols) {
      if (pos.line >= s.range.start.line && pos.line <= s.range.end.line) {
        return {
          contents: {
            kind: "markdown",
            value: `**MODFLOW ${s.detail ?? ""}**: \`${s.name}\``,
          },
          range: s.range,
        };
      }
    }
  } catch {
    // Ignore
  }
  return null;
}
