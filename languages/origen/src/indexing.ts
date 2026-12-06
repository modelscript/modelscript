// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/origen — Declarative UnifiedWorkspace Indexing.
 *
 * Indexes ORNL ORIGEN / ORIGEN2 nuclear isotope generation & decay decks
 * (`.ori`, `.origen`, `.o2`) into UnifiedWorkspace with content sniffing.
 */

import type { DslIndexFileContext, LanguageIndexingConfig } from "@modelscript/dsl";
import { parseOrigen } from "./parser/index.js";

export const origenIndexing: LanguageIndexingConfig = {
  canIndex(uri: string, text: string): boolean {
    const lower = uri.toLowerCase();
    if (lower.endsWith(".ori") || lower.endsWith(".origen") || lower.endsWith(".o2")) {
      return true;
    }
    if (!text) return false;
    const hasDistinctOrigenCard = /^\s*(?:TIT|BAS|LIB|PHO|INP|IRP|DEC|OPTL)(?:\s|$)/im.test(text);
    if (!hasDistinctOrigenCard) return false;
    const hasEndCard = /^\s*END(?:\s|$)/im.test(text);
    const hasZaiLine = /^\s*\d{5,7}\s+[+-]?(?:\d+\.?\d*|\.\d+)/m.test(text);
    const hasStepOrLib = /^\s*(?:LIB|IRP|DEC)(?:\s|$)/im.test(text);
    return hasEndCard || hasZaiLine || hasStepOrLib;
  },

  indexFile(ctx: DslIndexFileContext): void {
    const program = parseOrigen(ctx.text, ctx.uri);
    ctx.setParsedModel(program);

    const rootId = ctx.addSymbol(
      program.title,
      "Package",
      null,
      0,
      ctx.text.length,
      {
        basis: program.basis,
        nuclides: program.nuclides.length,
        irradiationSteps: program.irradiationSteps.length,
        decaySteps: program.decaySteps.length,
      },
      {
        ruleName: "Program",
        namePath: "title",
      },
    );

    for (const nuc of program.nuclides) {
      ctx.addSymbol(
        nuc.symbol,
        "Property",
        rootId,
        nuc.span.startOffset,
        nuc.span.endOffset,
        {
          kind: "NUCLIDE",
          zai: nuc.zai,
          nuclide: nuc.name,
          amount: nuc.amount,
        },
        {
          ruleName: "NuclideCard",
          namePath: nuc.zaiText,
          nameStartOffset: nuc.zaiSpan.startOffset,
          nameEndOffset: nuc.zaiSpan.endOffset,
        },
      );
    }

    for (let i = 0; i < program.irradiationSteps.length; i++) {
      const irp = program.irradiationSteps[i]!;
      ctx.addSymbol(
        `IRP_${i + 1}`,
        "Variable",
        rootId,
        irp.span.startOffset,
        irp.span.endOffset,
        { kind: "IRP", time: irp.time, powerOrFlux: irp.powerOrFlux },
        { ruleName: "IrpCard", namePath: `IRP_${i + 1}` },
      );
    }

    for (let i = 0; i < program.decaySteps.length; i++) {
      const dec = program.decaySteps[i]!;
      ctx.addSymbol(
        `DEC_${i + 1}`,
        "Variable",
        rootId,
        dec.span.startOffset,
        dec.span.endOffset,
        { kind: "DEC", time: dec.time },
        { ruleName: "DecCard", namePath: `DEC_${i + 1}` },
      );
    }
  },
};
