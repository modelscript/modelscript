// SPDX-License-Identifier: AGPL-3.0-or-later

import type { DslIndexFileContext } from "@modelscript/dsl";
import type { UnifiedWorkspace } from "@modelscript/runtime";
import { parseIntersect } from "./parser/intersect-parser.js";
import type { IntersectDeck } from "./types.js";

const INTERSECT_MARKERS_RE = /\b(?:MODEL_DEFINITION|FIELD_MANAGEMENT|START_PYTHON|IXPY|WELL_CONSTRAINT)\b/;

/**
 * Declarative multi-file workspace indexer for Schlumberger INTERSECT decks (.ixf, .ixpy, .data).
 */
export function canIndexIntersect(uri: string, text?: string): boolean {
  const lower = uri.toLowerCase();
  if (lower.endsWith(".ixf") || lower.endsWith(".ixpy")) return true;
  if (lower.endsWith(".data") && text) {
    return INTERSECT_MARKERS_RE.test(text);
  }
  return false;
}

export function indexIntersectDocument(ctx: DslIndexFileContext): void {
  const { uri, text } = ctx;
  try {
    const deck = parseIntersect(text, uri);
    ctx.setParsedModel(deck);

    const rootName = deck.eclipse.title || "IntersectModel";
    const rootId = ctx.addSymbol(
      rootName,
      "package",
      null,
      0,
      text.length,
      {
        format: deck.format,
        units: deck.eclipse.units,
        startDate: deck.eclipse.startDate,
        dimensions: deck.eclipse.dimensions,
        ixfBlocks: deck.ixfBlocks.length,
        ixpyScripts: deck.ixpyScripts.length,
      },
      { ruleName: "intersect_symbol", namePath: rootName },
    );

    if (!deck.isStandaloneIxpy && deck.eclipse.grid) {
      const start = deck.eclipse.grid.range?.startOffset ?? 0;
      const end = deck.eclipse.grid.range?.endOffset ?? 50;
      ctx.addSymbol(
        "ReservoirGrid",
        "struct",
        rootId,
        start,
        end,
        {
          nx: deck.eclipse.dimensions.nx,
          ny: deck.eclipse.dimensions.ny,
          nz: deck.eclipse.dimensions.nz,
          poro: deck.eclipse.grid.poro,
          permX: deck.eclipse.grid.permX,
        },
        { ruleName: "intersect_symbol", namePath: "ReservoirGrid" },
      );
    }

    for (const [name, well] of deck.eclipse.wells) {
      const start = well.range?.startOffset ?? 0;
      const end = well.range?.endOffset ?? 50;
      ctx.addSymbol(
        name,
        "component",
        rootId,
        start,
        end,
        {
          group: well.group,
          preferredPhase: well.preferredPhase,
          completions: well.completions.length,
          isProducer: Boolean(well.productionControl),
          isInjector: Boolean(well.injectionControl),
        },
        { ruleName: "intersect_symbol", namePath: name },
      );
    }

    for (const block of deck.ixfBlocks) {
      const label = block.name ? `${block.kind}:${block.name}` : block.kind;
      const start = block.range?.startOffset ?? 0;
      const end = block.range?.endOffset ?? start + 20;
      ctx.addSymbol(
        label,
        "class",
        rootId,
        start,
        end,
        {
          kind: block.kind,
          isEmpty: block.isEmpty,
          children: block.children.length,
        },
        { ruleName: "intersect_symbol", namePath: label },
      );
    }

    for (const script of deck.ixpyScripts) {
      const start = script.range?.startOffset ?? 0;
      const end = script.range?.endOffset ?? start + 20;
      ctx.addSymbol(
        script.name,
        "function",
        rootId,
        start,
        end,
        {
          wellRefs: script.wellRefs,
          groupRefs: script.groupRefs,
          constraints: script.constraints.length,
          actions: script.actions.length,
        },
        { ruleName: "intersect_symbol", namePath: script.name },
      );
    }
  } catch {
    // Ignore partial parse errors during workspace indexing
  }
}

export function getIntersectDeck(workspace: UnifiedWorkspace, uri: string): IntersectDeck | undefined {
  return workspace.getParsedModel<IntersectDeck>(uri);
}
