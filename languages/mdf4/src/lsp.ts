// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Language Server Protocol (LSP) services for ASAM MDF4 (.mf4, .mdf) measurement files.
 */

import { stringToMdf4Buffer } from "./indexing.js";
import { lintMdf4, type Mdf4LintOptions } from "./lints/mdf4-linter.js";
import { parseMdf4 } from "./parser/mdf4-parser.js";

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

function toBuffer(content: string | Uint8Array): Uint8Array {
  return typeof content === "string" ? stringToMdf4Buffer(content) : content;
}

export function getMdf4DocumentSymbols(content: string | Uint8Array, uri?: string): LspDocumentSymbol[] {
  const doc = parseMdf4(toBuffer(content));
  const zeroRange: LspRange = { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };
  const rootName = uri?.split(/[\\/]/).pop() ?? `MDF4 (${doc.header.idVers.trim() || "4.10"})`;

  const groupSymbols: LspDocumentSymbol[] = [];
  let cgIndex = 0;

  for (const dg of doc.dataGroups) {
    for (const cg of dg.channelGroups) {
      const cgName = cg.name || `ChannelGroup_${cgIndex}`;
      cgIndex++;

      const chSymbols: LspDocumentSymbol[] = cg.channels.map((ch) => ({
        name: ch.name,
        detail: `${ch.channelType} | ${ch.dataType} (${ch.bitCount}b) | unit=${ch.unit || "-"} | conv=${ch.conversion.kind}`,
        kind:
          ch.channelType === "master" || ch.channelType === "virtual_master"
            ? LspSymbolKind.Constant
            : LspSymbolKind.Field,
        range: zeroRange,
        selectionRange: zeroRange,
      }));

      groupSymbols.push({
        name: cgName,
        detail: `${cg.cycleCount} samples, ${cg.channels.length} channels (${cg.dataBytes} bytes/rec)`,
        kind: LspSymbolKind.Class,
        range: zeroRange,
        selectionRange: zeroRange,
        children: chSymbols,
      });
    }
  }

  return [
    {
      name: rootName,
      detail: `ASAM MDF v${(doc.header.versionNumber / 100).toFixed(2)} (${doc.header.idProg || "MDF4"})`,
      kind: LspSymbolKind.File,
      range: zeroRange,
      selectionRange: zeroRange,
      children: groupSymbols,
    },
  ];
}

export function getMdf4Diagnostics(content: string | Uint8Array, options?: Mdf4LintOptions): LspDiagnosticItem[] {
  const doc = parseMdf4(toBuffer(content));
  const zeroRange: LspRange = { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };
  const diags = lintMdf4(doc, options);

  return diags.map((d) => ({
    range: zeroRange,
    severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
    code: d.code,
    source: "mdf4-lint",
    message: d.message,
  }));
}
