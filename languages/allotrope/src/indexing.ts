// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/allotrope — Declarative UnifiedWorkspace Indexing.
 *
 * Indexes Allotrope Simple Model (ASM) JSON documents (.asm.json, .allotrope.json)
 * into UnifiedWorkspace.
 */

import type { DslIndexFileContext, LanguageIndexingConfig } from "@modelscript/dsl";
import { parseAllotrope } from "./parser/allotrope-parser.js";

export const allotropeIndexing: LanguageIndexingConfig = {
  canIndex(uri: string, text: string): boolean {
    const lower = uri.toLowerCase();
    if (lower.endsWith(".asm.json") || lower.endsWith(".allotrope.json")) return true;
    return Boolean(text && (text.includes('"$asm.manifest"') || text.includes('"measurement aggregate document"')));
  },

  indexFile(ctx: DslIndexFileContext): void {
    try {
      const doc = parseAllotrope(ctx.text, ctx.uri);
      ctx.setParsedModel(doc);

      const rootName = doc.techniqueKey || "AllotropeASM";
      const rootId = ctx.addSymbol(
        rootName,
        "package",
        null,
        0,
        ctx.text.length,
        {
          asmManifest: doc.asmManifest,
          measurementCount: doc.measurements.length,
          techniqueKey: doc.techniqueKey,
        },
        {
          ruleName: "allotrope_symbol",
          namePath: rootName,
        },
      );

      for (const meas of doc.measurements) {
        const measId = ctx.addSymbol(
          meas.measurementId,
          "module",
          rootId,
          meas.range?.startOffset ?? 0,
          meas.range?.endOffset ?? ctx.text.length,
          {
            technique: meas.technique,
            sampleId: meas.sampleId,
            peakCount: meas.peaks.length,
            quantityCount: meas.quantities.size,
          },
          {
            ruleName: "allotrope_symbol",
            namePath: meas.measurementId,
          },
        );

        for (const qty of meas.quantities.values()) {
          ctx.addSymbol(
            qty.name,
            "variable",
            measId,
            qty.range?.startOffset ?? meas.range?.startOffset ?? 0,
            qty.range?.endOffset ?? meas.range?.endOffset ?? ctx.text.length,
            { value: qty.value, unit: qty.unit },
            { ruleName: "allotrope_symbol", namePath: `${meas.measurementId}.${qty.name}` },
          );
        }

        for (let i = 0; i < meas.peaks.length; i++) {
          const peak = meas.peaks[i]!;
          const peakName = peak.identifier || peak.compoundName || `peak_${peak.index ?? i + 1}`;
          ctx.addSymbol(
            peakName,
            "constant",
            measId,
            peak.range?.startOffset ?? meas.range?.startOffset ?? 0,
            peak.range?.endOffset ?? meas.range?.endOffset ?? ctx.text.length,
            {
              retentionTime: peak.retentionTime?.value,
              peakArea: peak.peakArea?.value,
              compoundName: peak.compoundName,
            },
            { ruleName: "allotrope_symbol", namePath: `${meas.measurementId}.${peakName}` },
          );
        }
      }
    } catch {
      // Ignore parse failures during background workspace indexing
    }
  },
};
