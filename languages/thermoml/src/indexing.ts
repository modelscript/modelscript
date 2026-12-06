// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/thermoml — Declarative UnifiedWorkspace Indexing.
 *
 * Indexes IUPAC ThermoML XML documents (.thermoml, .tml.xml, .xml) into UnifiedWorkspace.
 */

import type { DslIndexFileContext, LanguageIndexingConfig } from "@modelscript/dsl";
import { parseThermoML } from "./parser/thermoml-parser.js";

export const thermomlIndexing: LanguageIndexingConfig = {
  canIndex(uri: string, text: string): boolean {
    const lower = uri.toLowerCase();
    if (lower.endsWith(".thermoml") || lower.endsWith(".tml.xml")) return true;
    return Boolean(text && text.includes("<DataReport"));
  },

  indexFile(ctx: DslIndexFileContext): void {
    try {
      const doc = parseThermoML(ctx.text, ctx.uri);
      ctx.setParsedModel(doc);
      const r = doc.report;

      const rootName = r.citation.title || "ThermoMLDataReport";
      const rootId = ctx.addSymbol(
        rootName,
        "package",
        null,
        0,
        ctx.text.length,
        {
          compoundCount: r.compounds.length,
          datasetCount: r.pureOrMixtureData.length,
          doi: r.citation.doi,
        },
        {
          ruleName: "thermoml_symbol",
          namePath: rootName,
        },
      );

      for (const comp of r.compounds) {
        const compName = comp.commonNames[0] || comp.formula || `Compound_${comp.orgNum}`;
        ctx.addSymbol(
          compName,
          "struct",
          rootId,
          comp.range?.startOffset ?? 0,
          comp.range?.endOffset ?? ctx.text.length,
          {
            orgNum: comp.orgNum,
            formula: comp.formula,
            inChIKey: comp.standardInChIKey,
          },
          { ruleName: "thermoml_symbol", namePath: `${rootName}.${compName}` },
        );
      }

      for (const ds of r.pureOrMixtureData) {
        const dsName = `Dataset_${ds.dataNumber}`;
        const dsId = ctx.addSymbol(
          dsName,
          "module",
          rootId,
          ds.range?.startOffset ?? 0,
          ds.range?.endOffset ?? ctx.text.length,
          {
            dataNumber: ds.dataNumber,
            propertyCount: ds.properties.length,
            pointCount: ds.numValues.length,
          },
          { ruleName: "thermoml_symbol", namePath: `${rootName}.${dsName}` },
        );

        for (const prop of ds.properties) {
          ctx.addSymbol(
            prop.propName || `Property_${prop.propNumber}`,
            "variable",
            dsId,
            prop.range?.startOffset ?? 0,
            prop.range?.endOffset ?? ctx.text.length,
            { propNumber: prop.propNumber, phase: prop.phase },
            { ruleName: "thermoml_symbol", namePath: `${dsName}.Property_${prop.propNumber}` },
          );
        }
      }
    } catch {
      // Ignore parse failures during background workspace indexing
    }
  },
};
