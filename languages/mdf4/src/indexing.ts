// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Declarative Workspace Indexing for ASAM MDF4 (.mf4, .mdf) measurement files.
 */

import type { DslIndexFileContext } from "@modelscript/dsl";
import type { UnifiedWorkspace } from "@modelscript/runtime";
import { parseMdf4 } from "./parser/mdf4-parser.js";
import type { Mdf4Document } from "./types.js";

export interface Mdf4WorkspaceModel {
  uri: string;
  versionNumber: number;
  programId: string;
  dataGroupCount: number;
  channelGroupCount: number;
  channelCount: number;
  document: Mdf4Document;
}

export function stringToMdf4Buffer(text: string): Uint8Array {
  const buf = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) {
    buf[i] = text.charCodeAt(i) & 0xff;
  }
  return buf;
}

export function canIndexMdf4(uri: string, text?: string): boolean {
  const lower = uri.toLowerCase();
  if (lower.endsWith(".mf4") || lower.endsWith(".mdf")) return true;
  if (text && text.startsWith("MDF     ")) return true;
  return false;
}

export function indexMdf4Buffer(uri: string, buffer: Uint8Array, ctx?: DslIndexFileContext): Mdf4WorkspaceModel {
  const doc = parseMdf4(buffer);
  let channelGroupCount = 0;
  let channelCount = 0;
  for (const dg of doc.dataGroups) {
    channelGroupCount += dg.channelGroups.length;
    for (const cg of dg.channelGroups) {
      channelCount += cg.channels.length;
    }
  }

  const model: Mdf4WorkspaceModel = {
    uri,
    versionNumber: doc.header.versionNumber,
    programId: doc.header.idProg,
    dataGroupCount: doc.dataGroups.length,
    channelGroupCount,
    channelCount,
    document: doc,
  };

  if (ctx) {
    ctx.setParsedModel(model);
    const rootName =
      uri
        .split(/[\\/]/)
        .pop()
        ?.replace(/\.(mf4|mdf)$/i, "") || "Mdf4Recording";
    const rootId = ctx.addSymbol(
      rootName,
      "Package",
      null,
      0,
      buffer.length,
      {
        versionNumber: doc.header.versionNumber,
        programId: doc.header.idProg,
        channelGroupCount,
        channelCount,
      },
      {
        ruleName: "mdf4_recording",
        namePath: rootName,
      },
    );

    let cgIndex = 0;
    for (const dg of doc.dataGroups) {
      for (const cg of dg.channelGroups) {
        const cgLabel = cg.name || `Group_${cgIndex}`;
        const cgId = ctx.addSymbol(
          cgLabel,
          "Class",
          rootId,
          0,
          0,
          { cycleCount: cg.cycleCount, dataBytes: cg.dataBytes },
          {
            ruleName: "mdf4_channel_group",
            namePath: `${rootName}.${cgLabel}`,
          },
        );
        cgIndex++;

        for (const ch of cg.channels) {
          ctx.addSymbol(
            ch.name,
            "Variable",
            cgId,
            0,
            0,
            {
              unit: ch.unit,
              dataType: ch.dataType,
              channelType: ch.channelType,
              bitCount: ch.bitCount,
            },
            {
              ruleName: "mdf4_channel",
              namePath: `${rootName}.${cgLabel}.${ch.name}`,
            },
          );
        }
      }
    }
  }

  return model;
}

export function indexMdf4Document(ctx: DslIndexFileContext): void {
  try {
    const buf = stringToMdf4Buffer(ctx.text);
    indexMdf4Buffer(ctx.uri, buf, ctx);
  } catch {
    // Ignore invalid MDF4 content during indexing
  }
}

export function getMdf4Model(workspace: UnifiedWorkspace, uri: string): Mdf4WorkspaceModel | undefined {
  return workspace.getParsedModel<Mdf4WorkspaceModel>(uri);
}

export function getAllMdf4Models(workspace: UnifiedWorkspace): Mdf4WorkspaceModel[] {
  return Array.from(workspace.getAllParsedModels<Mdf4WorkspaceModel>().values());
}
