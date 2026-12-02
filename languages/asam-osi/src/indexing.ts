// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Declarative Workspace Indexing for ASAM OSI 3.x (.osi, .osi.json) traces.
 */

import type { DslIndexFileContext } from "@modelscript/dsl";
import type { UnifiedWorkspace } from "@modelscript/runtime";
import { parseOsi } from "./parser/osi-parser.js";
import type { OsiTraceDocument } from "./types.js";

export interface OsiWorkspaceModel {
  uri: string;
  format: "protobuf" | "json";
  frameCount: number;
  movingObjectIds: number[];
  laneIds: number[];
  document: OsiTraceDocument;
}

export function stringToOsiInput(text: string): string | Uint8Array {
  const trimmed = text.trimStart();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    return text;
  }
  const buf = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) {
    buf[i] = text.charCodeAt(i) & 0xff;
  }
  return buf;
}

export function canIndexOsi(uri: string, text?: string): boolean {
  const lower = uri.toLowerCase();
  if (lower.endsWith(".osi") || lower.endsWith(".osi.json")) return true;
  if (text && (text.includes('"movingObjects"') || text.includes('"hostVehicleId"'))) return true;
  return false;
}

export function indexOsiInput(uri: string, input: string | Uint8Array, ctx?: DslIndexFileContext): OsiWorkspaceModel {
  const doc = parseOsi(input);
  const movingSet = new Set<number>();
  const laneSet = new Set<number>();

  for (const frame of doc.frames) {
    for (const mo of frame.movingObjects) movingSet.add(mo.id);
    for (const l of frame.lanes) laneSet.add(l.id);
  }

  const model: OsiWorkspaceModel = {
    uri,
    format: doc.format,
    frameCount: doc.frames.length,
    movingObjectIds: Array.from(movingSet),
    laneIds: Array.from(laneSet),
    document: doc,
  };

  if (ctx) {
    ctx.setParsedModel(model);
    const rootName =
      uri
        .split(/[\\/]/)
        .pop()
        ?.replace(/(\.osi\.json|\.osi)$/i, "") || "OsiTrace";
    const rootId = ctx.addSymbol(
      rootName,
      "Package",
      null,
      0,
      typeof input === "string" ? input.length : input.length,
      {
        format: doc.format,
        frameCount: doc.frames.length,
        movingObjectCount: movingSet.size,
        laneCount: laneSet.size,
      },
      {
        ruleName: "osi_trace",
        namePath: rootName,
      },
    );

    const first = doc.frames[0];
    if (first) {
      for (const mo of first.movingObjects) {
        const isHost = first.hostVehicleId !== undefined && mo.id === first.hostVehicleId;
        const label = isHost ? `Host_${mo.id}` : `MovingObject_${mo.id}`;
        ctx.addSymbol(
          label,
          "Class",
          rootId,
          0,
          0,
          { id: mo.id, type: mo.type, isHost },
          {
            ruleName: "osi_moving_object",
            namePath: `${rootName}.${label}`,
          },
        );
      }
      for (const lane of first.lanes) {
        const label = `Lane_${lane.id}`;
        ctx.addSymbol(
          label,
          "Variable",
          rootId,
          0,
          0,
          { id: lane.id, isHostVehicleLane: lane.isHostVehicleLane ?? false },
          {
            ruleName: "osi_lane",
            namePath: `${rootName}.${label}`,
          },
        );
      }
    }
  }

  return model;
}

export function indexOsiDocument(ctx: DslIndexFileContext): void {
  try {
    indexOsiInput(ctx.uri, stringToOsiInput(ctx.text), ctx);
  } catch {
    // Ignore invalid OSI content during indexing
  }
}

export function getOsiModel(workspace: UnifiedWorkspace, uri: string): OsiWorkspaceModel | undefined {
  return workspace.getParsedModel<OsiWorkspaceModel>(uri);
}

export function getAllOsiModels(workspace: UnifiedWorkspace): OsiWorkspaceModel[] {
  return Array.from(workspace.getAllParsedModels<OsiWorkspaceModel>().values());
}
