// SPDX-License-Identifier: AGPL-3.0-or-later

import type { DslIndexFileContext } from "@modelscript/dsl";
import type { UnifiedWorkspace } from "@modelscript/runtime";
import { parseCmg } from "./parser/cmg-parser.js";
import type { CmgDeck } from "./types.js";

/**
 * Multi-file workspace indexer for CMG (IMEX / GEM / STARS) reservoir decks.
 */
export function canIndexCmg(uri: string, text?: string): boolean {
  const lower = uri.toLowerCase();
  if (lower.endsWith(".cmg") || lower.endsWith(".imex") || lower.endsWith(".gem") || lower.endsWith(".stars")) {
    return true;
  }
  if (lower.endsWith(".dat") && text) {
    return /\*RESULTS\b|\*INUNIT\b|\*GRID\b/.test(text) || (/^\s*\*\*/m.test(text) && /\*[A-Z]{2,}/.test(text));
  }
  if (text && /\*RESULTS\s+\*SIMULATOR\s+\*(IMEX|GEM|STARS)\b/i.test(text)) {
    return true;
  }
  return false;
}

export function indexCmgDocument(ctx: DslIndexFileContext): void {
  const { uri, text } = ctx;
  try {
    const deck = parseCmg(text, uri);
    ctx.setParsedModel(deck);

    const rootName = deck.title || "CmgReservoirModel";
    const rootId = ctx.addSymbol(
      rootName,
      "package",
      null,
      0,
      text.length,
      {
        mode: deck.mode,
        units: deck.units,
        eos: deck.eos,
        dualPorosity: deck.grid.dualPorosity,
        dualPermeability: deck.grid.dualPermeability,
      },
      { ruleName: "cmg_symbol", namePath: rootName },
    );

    const gridStart = deck.grid.range?.startOffset ?? 0;
    const gridEnd = deck.grid.range?.endOffset ?? Math.min(text.length, 64);
    ctx.addSymbol(
      "CmgGrid",
      "struct",
      rootId,
      gridStart,
      gridEnd,
      {
        ni: deck.grid.ni,
        nj: deck.grid.nj,
        nk: deck.grid.nk,
        poro: deck.grid.poro,
        permI: deck.grid.permI,
        dualPorosity: deck.grid.dualPorosity,
      },
      { ruleName: "cmg_symbol", namePath: "CmgGrid" },
    );

    for (const comp of deck.components) {
      ctx.addSymbol(
        comp.name,
        "field",
        rootId,
        0,
        Math.min(text.length, 32),
        {
          moleFraction: comp.moleFraction,
          mw: comp.mw,
          pc: comp.pc,
          tc: comp.tc,
        },
        { ruleName: "cmg_symbol", namePath: comp.name },
      );
    }

    for (const rxn of deck.reactions) {
      const start = rxn.range?.startOffset ?? 0;
      const end = rxn.range?.endOffset ?? Math.min(text.length, start + 32);
      ctx.addSymbol(
        rxn.name,
        "function",
        rootId,
        start,
        end,
        {
          reactants: rxn.reactants,
          products: rxn.products,
          activationEnergy: rxn.activationEnergy,
          enthalpy: rxn.enthalpy,
        },
        { ruleName: "cmg_symbol", namePath: rxn.name },
      );
    }

    for (const [name, well] of deck.wells) {
      const start = well.range?.startOffset ?? 0;
      const end = well.range?.endOffset ?? Math.min(text.length, start + 32);
      ctx.addSymbol(
        name,
        "component",
        rootId,
        start,
        end,
        {
          type: well.type,
          operateMode: well.operateMode,
          targetValue: well.targetValue,
          i: well.i,
          j: well.j,
          k1: well.k1,
          k2: well.k2,
        },
        { ruleName: "cmg_symbol", namePath: name },
      );
    }
  } catch {
    // Ignore partial parse errors during workspace indexing
  }
}

export function getCmgDeck(workspace: UnifiedWorkspace, uri: string): CmgDeck | undefined {
  return workspace.getParsedModel<CmgDeck>(uri);
}
