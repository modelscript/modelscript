// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Declarative Workspace Indexing for MCAP / ROS 2 (.mcap) recording files.
 */

import type { DslIndexFileContext } from "@modelscript/dsl";
import type { UnifiedWorkspace } from "@modelscript/runtime";
import { parseMcap } from "./parser/mcap-parser.js";
import type { McapDocument } from "./types.js";

export interface McapWorkspaceModel {
  uri: string;
  profile: string;
  library: string;
  schemaCount: number;
  channelCount: number;
  messageCount: number;
  document: McapDocument;
}

export function stringToMcapBuffer(text: string): Uint8Array {
  const buf = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) {
    buf[i] = text.charCodeAt(i) & 0xff;
  }
  return buf;
}

export function canIndexMcap(uri: string, text?: string): boolean {
  if (uri.toLowerCase().endsWith(".mcap")) return true;
  if (text && text.startsWith("\x89MCAP0\r\n")) return true;
  return false;
}

export function indexMcapBuffer(uri: string, buffer: Uint8Array, ctx?: DslIndexFileContext): McapWorkspaceModel {
  const doc = parseMcap(buffer);

  const model: McapWorkspaceModel = {
    uri,
    profile: doc.header.profile,
    library: doc.header.library,
    schemaCount: doc.schemas.size,
    channelCount: doc.channels.size,
    messageCount: doc.messages.length,
    document: doc,
  };

  if (ctx) {
    ctx.setParsedModel(model);
    const rootName =
      uri
        .split(/[\\/]/)
        .pop()
        ?.replace(/\.mcap$/i, "") || "McapRecording";
    const rootId = ctx.addSymbol(
      rootName,
      "Package",
      null,
      0,
      buffer.length,
      {
        profile: doc.header.profile,
        library: doc.header.library,
        schemaCount: doc.schemas.size,
        channelCount: doc.channels.size,
        messageCount: doc.messages.length,
      },
      {
        ruleName: "mcap_recording",
        namePath: rootName,
      },
    );

    for (const schema of doc.schemas.values()) {
      ctx.addSymbol(
        schema.name,
        "Class",
        rootId,
        0,
        0,
        { id: schema.id, encoding: schema.encoding },
        {
          ruleName: "mcap_schema",
          namePath: `${rootName}.${schema.name}`,
        },
      );
    }

    for (const ch of doc.channels.values()) {
      const schema = ch.schemaId !== 0 ? doc.schemas.get(ch.schemaId) : undefined;
      ctx.addSymbol(
        ch.topic,
        "Variable",
        rootId,
        0,
        0,
        {
          channelId: ch.id,
          schemaId: ch.schemaId,
          schemaName: schema?.name ?? "",
          messageEncoding: ch.messageEncoding,
        },
        {
          ruleName: "mcap_channel",
          namePath: `${rootName}.${ch.topic}`,
        },
      );
    }
  }

  return model;
}

export function indexMcapDocument(ctx: DslIndexFileContext): void {
  try {
    const buf = stringToMcapBuffer(ctx.text);
    indexMcapBuffer(ctx.uri, buf, ctx);
  } catch {
    // Ignore invalid MCAP content during indexing
  }
}

export function getMcapModel(workspace: UnifiedWorkspace, uri: string): McapWorkspaceModel | undefined {
  return workspace.getParsedModel<McapWorkspaceModel>(uri);
}

export function getAllMcapModels(workspace: UnifiedWorkspace): McapWorkspaceModel[] {
  return Array.from(workspace.getAllParsedModels<McapWorkspaceModel>().values());
}
