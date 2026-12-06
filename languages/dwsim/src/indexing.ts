// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/dwsim — Declarative UnifiedWorkspace Indexing.
 *
 * Indexes DWSIM XML flowsheet documents (.dwxmz, .dwsim.xml, .xml) into UnifiedWorkspace.
 */

import type { DslIndexFileContext, LanguageIndexingConfig } from "@modelscript/dsl";
import { parseDwsim } from "./parser/dwsim-parser.js";

export const dwsimIndexing: LanguageIndexingConfig = {
  canIndex(uri: string, text: string): boolean {
    const lower = uri.toLowerCase();
    if (lower.endsWith(".dwxmz") || lower.endsWith(".dwsim.xml")) return true;
    return Boolean(text && text.includes("<DWSIM_Simulation_Data"));
  },

  indexFile(ctx: DslIndexFileContext): void {
    try {
      const doc = parseDwsim(ctx.text, ctx.uri);
      ctx.setParsedModel(doc);
      const m = doc.model;

      const rootName = m.name || m.id || "DwsimFlowsheet";
      const rootId = ctx.addSymbol(
        rootName,
        "package",
        null,
        0,
        ctx.text.length,
        {
          propertyPackageCount: m.propertyPackages.length,
          materialStreamCount: m.materialStreams.length,
          energyStreamCount: m.energyStreams.length,
          unitOperationCount: m.unitOperations.length,
        },
        {
          ruleName: "dwsim_symbol",
          namePath: rootName,
        },
      );

      for (const pkg of m.propertyPackages) {
        const pkgName = pkg.name || pkg.id;
        if (!pkgName) continue;
        ctx.addSymbol(
          pkgName,
          "module",
          rootId,
          pkg.range?.startOffset ?? 0,
          pkg.range?.endOffset ?? ctx.text.length,
          { id: pkg.id, packageType: pkg.packageType },
          { ruleName: "dwsim_symbol", namePath: `${rootName}.${pkgName}` },
        );
      }

      for (const ms of m.materialStreams) {
        const msName = ms.tag || ms.name || ms.id;
        if (!msName) continue;
        ctx.addSymbol(
          msName,
          "variable",
          rootId,
          ms.range?.startOffset ?? 0,
          ms.range?.endOffset ?? ctx.text.length,
          {
            id: ms.id,
            temperatureK: ms.temperatureK,
            pressurePa: ms.pressurePa,
            massFlowKgS: ms.massFlowKgS,
          },
          { ruleName: "dwsim_symbol", namePath: `${rootName}.${msName}` },
        );
      }

      for (const es of m.energyStreams) {
        const esName = es.tag || es.name || es.id;
        if (!esName) continue;
        ctx.addSymbol(
          esName,
          "constant",
          rootId,
          es.range?.startOffset ?? 0,
          es.range?.endOffset ?? ctx.text.length,
          { id: es.id, energyFlowW: es.energyFlowW },
          { ruleName: "dwsim_symbol", namePath: `${rootName}.${esName}` },
        );
      }

      for (const unit of m.unitOperations) {
        const unitName = unit.tag || unit.name || unit.id;
        if (!unitName) continue;
        ctx.addSymbol(
          unitName,
          "struct",
          rootId,
          unit.range?.startOffset ?? 0,
          unit.range?.endOffset ?? ctx.text.length,
          {
            id: unit.id,
            unitType: unit.unitType,
            inlets: unit.inletStreamIds,
            outlets: unit.outletStreamIds,
          },
          { ruleName: "dwsim_symbol", namePath: `${rootName}.${unitName}` },
        );
      }
    } catch {
      // Ignore parse failures during background workspace indexing
    }
  },
};
