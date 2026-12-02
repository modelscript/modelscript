// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Language Server Protocol (LSP) services for Vector CAN / CAN-FD DBC files.
 */

import { verifyDbcFormal } from "./formal/dbc-verifier.js";
import { lintDbc, type DbcLintOptions } from "./lints/dbc-linter.js";
import { parseDbc } from "./parser/dbc-parser.js";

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

export interface LspDiagnosticItem {
  range: LspRange;
  severity: 1 | 2 | 3;
  code?: string | number | undefined;
  rule?: string | undefined;
  tags?: ("unnecessary" | "deprecated")[] | undefined;
  source: string;
  message: string;
}

export function getCanDbcDocumentSymbols(content: string, uri?: string): LspDocumentSymbol[] {
  const doc = parseDbc(content, uri);
  const lines = content.split(/\r?\n/);
  const totalLines = lines.length;

  const lineRange = (line1Based?: number): LspRange => {
    const idx = Math.min(Math.max(0, (line1Based ?? 1) - 1), Math.max(0, totalLines - 1));
    const len = (lines[idx] ?? "").length;
    return {
      start: { line: idx, character: 0 },
      end: { line: idx, character: len },
    };
  };

  const fullRange: LspRange = {
    start: { line: 0, character: 0 },
    end: { line: Math.max(0, totalLines - 1), character: (lines[totalLines - 1] ?? "").length },
  };

  const symbols: LspDocumentSymbol[] = [];

  if (doc.nodes.length > 0) {
    symbols.push({
      name: `ECU Nodes (${doc.nodes.length})`,
      detail: doc.nodes.map((n) => n.name).join(", "),
      kind: LspSymbolKind.Namespace,
      range: lineRange(doc.nodes[0]?.line),
      selectionRange: lineRange(doc.nodes[0]?.line),
      children: doc.nodes.map((n) => ({
        name: n.name,
        ...(n.comment ? { detail: n.comment } : {}),
        kind: LspSymbolKind.Object,
        range: lineRange(n.line),
        selectionRange: lineRange(n.line),
      })),
    });
  }

  for (const msg of doc.messages) {
    const msgRange = lineRange(msg.line);
    const idHex = `0x${msg.id.toString(16).toUpperCase()}`;
    const sigChildren: LspDocumentSymbol[] = msg.signals.map((sig) => {
      const sRange = lineRange(sig.line);
      const orderTag = sig.byteOrder === "motorola" ? "BE" : "LE";
      const signTag = sig.isSigned ? "signed" : "unsigned";
      const unitPart = sig.unit ? ` [${sig.unit}]` : "";
      return {
        name: sig.name,
        detail: `${sig.startBit}|${sig.bitLength} ${orderTag} ${signTag} (${sig.factor}x + ${sig.offset})${unitPart}`,
        kind: LspSymbolKind.Field,
        range: sRange,
        selectionRange: sRange,
      };
    });

    symbols.push({
      name: `${msg.name} (${idHex})`,
      detail: `DLC=${msg.dlc}, TX=${msg.transmitter}, ${msg.signals.length} signal(s)`,
      kind: LspSymbolKind.Class,
      range: msgRange.start.line >= 0 ? msgRange : fullRange,
      selectionRange: msgRange,
      children: sigChildren,
    });
  }

  return symbols;
}

function diagnosticLineRange(lines: string[], line1Based?: number, token?: string): LspRange {
  const lineIdx = Math.min(Math.max(0, line1Based ? line1Based - 1 : 0), Math.max(0, lines.length - 1));
  const lineText = lines[lineIdx] ?? "";
  if (token) {
    const idx = lineText.indexOf(token);
    if (idx >= 0) {
      return {
        start: { line: lineIdx, character: idx },
        end: { line: lineIdx, character: idx + token.length },
      };
    }
  }
  const trimmedStart = lineText.length - lineText.trimStart().length;
  const trimmedEnd = lineText.trimEnd().length;
  return {
    start: { line: lineIdx, character: trimmedStart },
    end: { line: lineIdx, character: Math.max(trimmedStart + 1, trimmedEnd) },
  };
}

export function getCanDbcDiagnostics(content: string, uri?: string, options?: DbcLintOptions): LspDiagnosticItem[] {
  const doc = parseDbc(content, uri);
  const lines = content.split(/\r?\n/);
  const diags = lintDbc(doc, options);

  const items: LspDiagnosticItem[] = diags.map((d) => {
    let range: LspRange;
    if (d.line !== undefined && d.column !== undefined && d.endColumn !== undefined) {
      const startLine = Math.min(Math.max(0, d.line - 1), Math.max(0, lines.length - 1));
      const endLine = Math.min(Math.max(startLine, (d.endLine ?? d.line) - 1), Math.max(0, lines.length - 1));
      const startChar = Math.max(0, d.column - 1);
      const endChar = Math.max(endLine === startLine ? startChar + 1 : 0, d.endColumn - 1);
      range = {
        start: { line: startLine, character: startChar },
        end: { line: endLine, character: endChar },
      };
    } else {
      range = diagnosticLineRange(lines, d.line, d.signalName);
    }
    return {
      range,
      severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
      code: d.code,
      rule: d.rule,
      ...(d.tags ? { tags: d.tags } : {}),
      source: "can-dbc-lint",
      message: d.message,
    };
  });

  try {
    const formal = verifyDbcFormal(content);
    for (const fd of formal.diagnostics) {
      items.push({
        range: diagnosticLineRange(lines, fd.line, fd.signalName),
        severity: fd.severity === "error" ? 1 : 2,
        code: fd.code,
        rule: fd.code.toLowerCase().replace(/_/g, "-"),
        source: "can-dbc-formal",
        message: fd.message,
      });
    }
  } catch {
    // Preserve lint diagnostics if formal verification fails on malformed input
  }

  return items;
}
