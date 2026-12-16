// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/nexus — Multi-File Workspace Indexer (.fcs, .nex, .nexus, .dat).
 */

import type { DslIndexFileContext } from "@modelscript/dsl";
import type { UnifiedWorkspace } from "@modelscript/runtime";
import { parseNexus } from "./parser/nexus-parser.js";
import type { NexusDeck } from "./types.js";

const NEXUS_SNIFF_RE = /\b(RUNCONTROL|RUNCONTROL_FILE|WELLSPEC|NETWORK|NODES|CONNS|WELLHEAD|SURFACE_FILE)\b/;

export function canIndexNexus(uri: string, text?: string): boolean {
  const lower = uri.toLowerCase();
  if (lower.endsWith(".fcs") || lower.endsWith(".nex") || lower.endsWith(".nexus")) {
    return true;
  }
  if (text) {
    if (NEXUS_SNIFF_RE.test(text)) {
      return true;
    }
    const hasBangComment = /(?:^|\r?\n)\s*!/.test(text);
    if (hasBangComment && /\b(GRID|PORO|TIME|PINIT)\b/.test(text)) {
      return true;
    }
  }
  return false;
}

export function indexNexusDocument(ctx: DslIndexFileContext): void {
  const { uri, text } = ctx;
  try {
    const deck = parseNexus(text, uri);
    ctx.setParsedModel(deck);

    const rootName = deck.title || "NexusModel";
    const rootId = ctx.addSymbol(
      rootName,
      "package",
      null,
      0,
      text.length,
      {
        units: deck.units,
        nx: deck.grid.nx,
        ny: deck.grid.ny,
        nz: deck.grid.nz,
      },
      { ruleName: "nexus_symbol", namePath: rootName },
    );

    const gridStart = deck.grid.range?.startOffset ?? 0;
    const gridEnd = deck.grid.range?.endOffset ?? Math.min(50, text.length);
    ctx.addSymbol(
      "NexusGrid",
      "struct",
      rootId,
      gridStart,
      gridEnd,
      {
        nx: deck.grid.nx,
        ny: deck.grid.ny,
        nz: deck.grid.nz,
        poro: deck.grid.poro,
        permX: deck.grid.permX,
      },
      { ruleName: "nexus_symbol", namePath: "NexusGrid" },
    );

    for (const [name, well] of deck.wells) {
      const start = well.range?.startOffset ?? 0;
      const end = well.range?.endOffset ?? Math.min(start + 50, text.length);
      ctx.addSymbol(
        name,
        "component",
        rootId,
        start,
        end,
        {
          completions: well.completions.length,
          wellheadNode: deck.network.wellheads.get(name),
        },
        { ruleName: "nexus_symbol", namePath: name },
      );
    }

    for (const [name, node] of deck.network.nodes) {
      const start = node.range?.startOffset ?? 0;
      const end = node.range?.endOffset ?? Math.min(start + 50, text.length);
      ctx.addSymbol(
        name,
        "field",
        rootId,
        start,
        end,
        {
          nodeType: node.type,
          depth: node.depth,
          fixedPressure: node.fixedPressure,
        },
        { ruleName: "nexus_symbol", namePath: name },
      );
    }

    for (const conn of deck.network.connections) {
      const start = conn.range?.startOffset ?? 0;
      const end = conn.range?.endOffset ?? Math.min(start + 50, text.length);
      ctx.addSymbol(
        conn.name,
        "field",
        rootId,
        start,
        end,
        {
          fromNode: conn.fromNode,
          toNode: conn.toNode,
          diameter: conn.diameter,
          length: conn.length,
        },
        { ruleName: "nexus_symbol", namePath: conn.name },
      );
    }
  } catch {
    // Ignore partial parse errors during incremental workspace indexing
  }
}

export function getNexusDeck(workspace: UnifiedWorkspace, uri: string): NexusDeck | undefined {
  return workspace.getParsedModel<NexusDeck>(uri);
}
