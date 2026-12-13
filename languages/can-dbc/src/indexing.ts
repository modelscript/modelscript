// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Declarative Workspace Indexing for Vector CAN / CAN-FD Signal Databases (.dbc).
 */

import type { DslIndexFileContext } from "@modelscript/dsl";
import type { UnifiedWorkspace } from "@modelscript/runtime";
import { parseDbc } from "./parser/dbc-parser.js";
import type { DbcDocument } from "./types.js";

export interface CanDbcWorkspaceModel {
  uri: string;
  version: string;
  baudrate: number;
  nodeCount: number;
  messageCount: number;
  signalCount: number;
  document: DbcDocument;
}

export function canIndexCanDbc(uri: string, text?: string): boolean {
  const lower = uri.toLowerCase();
  if (lower.endsWith(".dbc")) return true;
  if (text && (/^\s*BU_\s*:/m.test(text) || /^\s*BO_\s+\d+\s+/m.test(text))) {
    return true;
  }
  return false;
}

function computeLineOffsets(source: string): number[] {
  const offsets: number[] = [0];
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 10) {
      offsets.push(i + 1);
    }
  }
  return offsets;
}

function lineByteSpan(
  source: string,
  lineOffsets: number[],
  line: number | undefined,
): { startOffset: number; endOffset: number } {
  if (line === undefined || line < 1 || line > lineOffsets.length) {
    return { startOffset: 0, endOffset: 0 };
  }
  const startOffset = lineOffsets[line - 1] ?? 0;
  let endOffset = line < lineOffsets.length ? lineOffsets[line]! - 1 : source.length;
  if (endOffset > startOffset && source.charCodeAt(endOffset - 1) === 13) {
    endOffset--;
  }
  return { startOffset, endOffset: Math.max(startOffset, endOffset) };
}

function computeRawSignalBounds(bitLength: number, isSigned: boolean): { rawMin: number; rawMax: number } {
  const bits = Math.max(0, Math.min(53, Math.trunc(bitLength)));
  if (bits === 0) return { rawMin: 0, rawMax: 0 };
  if (isSigned) {
    const mag = Math.pow(2, bits - 1);
    return { rawMin: -mag, rawMax: mag - 1 };
  }
  return { rawMin: 0, rawMax: Math.pow(2, bits) - 1 };
}

export function indexCanDbcDocument(ctx: DslIndexFileContext): void {
  const { uri, text } = ctx;
  try {
    const doc = parseDbc(text, uri);
    const lineOffsets = computeLineOffsets(text);
    const signalCount = doc.messages.reduce((acc, m) => acc + m.signals.length, 0);
    const model: CanDbcWorkspaceModel = {
      uri,
      version: doc.version,
      baudrate: doc.baudrate,
      nodeCount: doc.nodes.length,
      messageCount: doc.messages.length,
      signalCount,
      document: doc,
    };
    ctx.setParsedModel(model);

    const rootName =
      uri
        .split(/[\\/]/)
        .pop()
        ?.replace(/\.dbc$/i, "") || "CanNetwork";
    const rootId = ctx.addSymbol(
      rootName,
      "Package",
      null,
      0,
      text.length,
      {
        baudrate: doc.baudrate,
        nodeCount: doc.nodes.length,
        messageCount: doc.messages.length,
        signalCount,
      },
      {
        ruleName: "dbc_network",
        namePath: rootName,
      },
    );

    for (const node of doc.nodes) {
      const span = lineByteSpan(text, lineOffsets, node.line);
      ctx.addSymbol(
        node.name,
        "Component",
        rootId,
        span.startOffset,
        span.endOffset,
        {
          comment: node.comment,
          ...(node.line !== undefined ? { line: node.line } : {}),
        },
        {
          ruleName: "dbc_ecu_node",
          namePath: `${rootName}.${node.name}`,
        },
      );
    }

    for (const msg of doc.messages) {
      const msgSpan = lineByteSpan(text, lineOffsets, msg.line);
      const msgId = ctx.addSymbol(
        msg.name,
        "Class",
        rootId,
        msgSpan.startOffset,
        msgSpan.endOffset,
        {
          id: msg.id,
          isExtended: msg.isExtended,
          dlc: msg.dlc,
          transmitter: msg.transmitter,
          ...(msg.line !== undefined ? { line: msg.line } : {}),
        },
        {
          ruleName: "dbc_message",
          namePath: `${rootName}.${msg.name}`,
        },
      );

      for (const sig of msg.signals) {
        const sigSpan = lineByteSpan(text, lineOffsets, sig.line);
        const { rawMin, rawMax } = computeRawSignalBounds(sig.bitLength, sig.isSigned);
        const hasExplicitRange =
          Number.isFinite(sig.min) && Number.isFinite(sig.max) && (sig.min !== sig.max || sig.max !== 0);
        const scaledA = rawMin * sig.factor + sig.offset;
        const scaledB = rawMax * sig.factor + sig.offset;
        const physMin = hasExplicitRange ? sig.min : Math.min(scaledA, scaledB);
        const physMax = hasExplicitRange ? sig.max : Math.max(scaledA, scaledB);

        ctx.addSymbol(
          sig.name,
          "Variable",
          msgId,
          sigSpan.startOffset,
          sigSpan.endOffset,
          {
            startBit: sig.startBit,
            bitLength: sig.bitLength,
            byteOrder: sig.byteOrder,
            isSigned: sig.isSigned,
            unit: sig.unit,
            factor: sig.factor,
            offset: sig.offset,
            rangeMin: physMin,
            rangeMax: physMax,
            rawMin,
            rawMax,
            requiresCorrespondence: true,
            linkTargets: [sig.name],
            role: "bus_signal",
            txNode: msg.transmitter,
            rxNodes: sig.receivers,
            ...(sig.line !== undefined ? { line: sig.line } : {}),
          },
          {
            ruleName: "dbc_signal",
            namePath: `${rootName}.${msg.name}.${sig.name}`,
          },
        );
      }
    }
  } catch {
    // Ignore non-DBC content during indexing
  }
}

export function getCanDbcModel(workspace: UnifiedWorkspace, uri: string): CanDbcWorkspaceModel | undefined {
  return workspace.getParsedModel<CanDbcWorkspaceModel>(uri);
}

export function getAllCanDbcModels(workspace: UnifiedWorkspace): CanDbcWorkspaceModel[] {
  return Array.from(workspace.getAllParsedModels<CanDbcWorkspaceModel>().values());
}
