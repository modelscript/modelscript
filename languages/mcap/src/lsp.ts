// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Language Server Protocol (LSP) services for MCAP / ROS 2 (.mcap) recordings.
 */

import { stringToMcapBuffer } from "./indexing.js";
import { lintMcap, type McapLintOptions } from "./lints/mcap-linter.js";
import { parseMcap } from "./parser/mcap-parser.js";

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
  return typeof content === "string" ? stringToMcapBuffer(content) : content;
}

export function getMcapDocumentSymbols(content: string | Uint8Array, uri?: string): LspDocumentSymbol[] {
  const doc = parseMcap(toBuffer(content));
  const zeroRange: LspRange = { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };
  const rootName = uri?.split(/[\\/]/).pop() ?? `MCAP (${doc.header.profile || "ros2"})`;

  const msgCounts = new Map<number, number>();
  for (const m of doc.messages) {
    msgCounts.set(m.channelId, (msgCounts.get(m.channelId) ?? 0) + 1);
  }

  const channelSymbols: LspDocumentSymbol[] = [];
  for (const ch of doc.channels.values()) {
    const schema = ch.schemaId !== 0 ? doc.schemas.get(ch.schemaId) : undefined;
    const count = msgCounts.get(ch.id) ?? 0;
    channelSymbols.push({
      name: ch.topic,
      detail: `${schema?.name ?? "schemaless"} (${ch.messageEncoding}) | ${count} msg(s)`,
      kind: LspSymbolKind.Variable,
      range: zeroRange,
      selectionRange: zeroRange,
    });
  }

  return [
    {
      name: rootName,
      detail: `MCAP profile=${doc.header.profile || "-"} | ${doc.channels.size} channel(s), ${doc.messages.length} msg(s)`,
      kind: LspSymbolKind.File,
      range: zeroRange,
      selectionRange: zeroRange,
      children: channelSymbols,
    },
  ];
}

export function getMcapDiagnostics(content: string | Uint8Array, options?: McapLintOptions): LspDiagnosticItem[] {
  const doc = parseMcap(toBuffer(content));
  const zeroRange: LspRange = { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };
  const diags = lintMcap(doc, options);

  return diags.map((d) => ({
    range: zeroRange,
    severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
    code: d.code,
    source: "mcap-lint",
    message: d.message,
  }));
}
