// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/dexpi — Declarative UnifiedWorkspace Indexing.
 *
 * Indexes DEXPI / Proteus XML P&ID documents (.dexpi, .pid.xml) into UnifiedWorkspace.
 */

import type { DslIndexFileContext, LanguageIndexingConfig } from "@modelscript/dsl";
import { parseDexpi } from "./parser/dexpi-parser.js";

export const dexpiIndexing: LanguageIndexingConfig = {
  canIndex(uri: string, text: string): boolean {
    const lower = uri.toLowerCase();
    if (lower.endsWith(".dexpi") || lower.endsWith(".pid.xml")) return true;
    return Boolean(text && text.includes("<PlantModel"));
  },

  indexFile(ctx: DslIndexFileContext): void {
    try {
      const doc = parseDexpi(ctx.text, ctx.uri);
      ctx.setParsedModel(doc);
      const m = doc.model;

      const rootName = m.name || m.id || "DexpiPlantModel";
      const rootId = ctx.addSymbol(
        rootName,
        "package",
        null,
        0,
        ctx.text.length,
        {
          equipmentCount: m.equipment.length,
          pipingSystemCount: m.pipingSystems.length,
          instrumentCount: m.instruments.length,
        },
        {
          ruleName: "dexpi_symbol",
          namePath: rootName,
        },
      );

      for (const eq of m.equipment) {
        const eqName = eq.tagName || eq.id;
        if (!eqName) continue;
        const eqId = ctx.addSymbol(
          eqName,
          "struct",
          rootId,
          eq.range?.startOffset ?? 0,
          eq.range?.endOffset ?? ctx.text.length,
          {
            id: eq.id,
            componentClass: eq.componentClass,
            nozzleCount: eq.nozzles.length,
          },
          {
            ruleName: "dexpi_symbol",
            namePath: eqName,
          },
        );

        for (const noz of eq.nozzles) {
          const nozName = noz.tagName || noz.id;
          if (!nozName) continue;
          ctx.addSymbol(
            nozName,
            "variable",
            eqId,
            noz.range?.startOffset ?? 0,
            noz.range?.endOffset ?? ctx.text.length,
            { id: noz.id, componentClass: noz.componentClass },
            { ruleName: "dexpi_symbol", namePath: `${eqName}.${nozName}` },
          );
        }
      }

      for (const sys of m.pipingSystems) {
        const sysName = sys.tagName || sys.id;
        if (!sysName) continue;
        const sysId = ctx.addSymbol(
          sysName,
          "module",
          rootId,
          sys.range?.startOffset ?? 0,
          sys.range?.endOffset ?? ctx.text.length,
          {
            id: sys.id,
            fluidCode: sys.fluidCode,
            segmentCount: sys.segments.length,
          },
          { ruleName: "dexpi_symbol", namePath: sysName },
        );

        for (const seg of sys.segments) {
          const segName = seg.tagName || seg.id;
          if (!segName) continue;
          ctx.addSymbol(
            segName,
            "variable",
            sysId,
            seg.range?.startOffset ?? 0,
            seg.range?.endOffset ?? ctx.text.length,
            {
              id: seg.id,
              from: seg.connection?.fromId ?? seg.connection?.fromNode,
              to: seg.connection?.toId ?? seg.connection?.toNode,
            },
            { ruleName: "dexpi_symbol", namePath: `${sysName}.${segName}` },
          );
        }
      }

      for (const inst of m.instruments) {
        const instName = inst.tagName || inst.id;
        if (!instName) continue;
        ctx.addSymbol(
          instName,
          "constant",
          rootId,
          inst.range?.startOffset ?? 0,
          inst.range?.endOffset ?? ctx.text.length,
          {
            id: inst.id,
            componentClass: inst.componentClass,
            measuredVariable: inst.measuredVariable,
          },
          { ruleName: "dexpi_symbol", namePath: instName },
        );
      }
    } catch {
      // Ignore parse failures during background workspace indexing
    }
  },
};
