// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Language Server Protocol (LSP) services for ASAM OSI 3.x (.osi, .osi.json).
 */

import { stringToOsiInput } from "./indexing.js";
import { lintOsi, type AsamOsiLintOptions } from "./lints/osi-linter.js";
import { parseOsi } from "./parser/osi-parser.js";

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
  source: string;
  message: string;
}

function normalizeInput(content: string | Uint8Array): string | Uint8Array {
  return typeof content === "string" ? stringToOsiInput(content) : content;
}

export function getOsiDocumentSymbols(content: string | Uint8Array, uri?: string): LspDocumentSymbol[] {
  const doc = parseOsi(normalizeInput(content));
  const zeroRange: LspRange = { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };
  const rootName = uri?.split(/[\\/]/).pop() ?? `ASAM OSI (${doc.format})`;

  const frameSymbols: LspDocumentSymbol[] = doc.frames.map((frame, idx) => {
    const objSymbols: LspDocumentSymbol[] = frame.movingObjects.map((mo) => ({
      name: mo.id === frame.hostVehicleId ? `Host_${mo.id}` : `Object_${mo.id}`,
      detail: `${mo.type} | pos=(${mo.base.position.x.toFixed(2)}, ${mo.base.position.y.toFixed(2)}) | yaw=${mo.base.orientation.yaw.toFixed(3)}`,
      kind: LspSymbolKind.Class,
      range: zeroRange,
      selectionRange: zeroRange,
    }));

    const tStr = frame.timestamp
      ? `${frame.timestamp.seconds}.${String(frame.timestamp.nanos).padStart(9, "0")}s`
      : "-";
    return {
      name: `Frame_${idx}`,
      detail: `t=${tStr} | ${frame.movingObjects.length} moving, ${frame.lanes.length} lanes`,
      kind: LspSymbolKind.Struct,
      range: zeroRange,
      selectionRange: zeroRange,
      children: objSymbols,
    };
  });

  return [
    {
      name: rootName,
      detail: `OSI 3.x (${doc.format}) | ${doc.frames.length} frame(s)`,
      kind: LspSymbolKind.File,
      range: zeroRange,
      selectionRange: zeroRange,
      children: frameSymbols,
    },
  ];
}

export function getOsiDiagnostics(content: string | Uint8Array, options?: AsamOsiLintOptions): LspDiagnosticItem[] {
  const doc = parseOsi(normalizeInput(content));
  const zeroRange: LspRange = { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };
  const diags = lintOsi(doc, options);

  return diags.map((d) => ({
    range: zeroRange,
    severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
    code: d.code,
    source: "asam-osi-lint",
    message: d.message,
  }));
}
