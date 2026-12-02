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

export function indexCanDbcDocument(ctx: DslIndexFileContext): void {
  const { uri, text } = ctx;
  try {
    const doc = parseDbc(text, uri);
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
      ctx.addSymbol(
        node.name,
        "Component",
        rootId,
        0,
        0,
        { comment: node.comment },
        {
          ruleName: "dbc_ecu_node",
          namePath: `${rootName}.${node.name}`,
        },
      );
    }

    for (const msg of doc.messages) {
      const msgId = ctx.addSymbol(
        msg.name,
        "Class",
        rootId,
        0,
        0,
        { id: msg.id, isExtended: msg.isExtended, dlc: msg.dlc, transmitter: msg.transmitter },
        {
          ruleName: "dbc_message",
          namePath: `${rootName}.${msg.name}`,
        },
      );

      for (const sig of msg.signals) {
        ctx.addSymbol(
          sig.name,
          "Variable",
          msgId,
          0,
          0,
          {
            startBit: sig.startBit,
            bitLength: sig.bitLength,
            byteOrder: sig.byteOrder,
            unit: sig.unit,
            factor: sig.factor,
            offset: sig.offset,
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
