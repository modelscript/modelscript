// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/tle — Declarative UnifiedWorkspace Indexing.
 *
 * Indexes NORAD Two-Line Element Sets (.tle, .3le) and raw 69-column
 * consecutive Line 1 / Line 2 blocks into UnifiedWorkspace.
 */

import type { DslIndexFileContext, LanguageIndexingConfig } from "@modelscript/dsl";
import { parseTle } from "./parser/index.js";

const TLE_LINE1_69_RE = /^1 \d{5}[A-Za-z ].{61}$/;
const TLE_LINE2_69_RE = /^2 \d{5} .{61}$/;

export const tleIndexing: LanguageIndexingConfig = {
  canIndex(uri: string, text: string): boolean {
    const lower = uri.toLowerCase();
    if (lower.endsWith(".tle") || lower.endsWith(".3le")) {
      return true;
    }
    if (!text) return false;

    const lines = text.split(/\r?\n/);
    const nonEmpty: string[] = [];
    for (const line of lines) {
      const cleaned = line.endsWith("\r") ? line.slice(0, -1) : line;
      if (cleaned.trim().length === 0 || cleaned.trim().startsWith("#")) continue;
      nonEmpty.push(cleaned);
    }

    for (let i = 0; i + 1 < nonEmpty.length; i++) {
      const l1 = nonEmpty[i]!;
      const l2 = nonEmpty[i + 1]!;
      if (TLE_LINE1_69_RE.test(l1) && TLE_LINE2_69_RE.test(l2)) {
        return true;
      }
    }
    return false;
  },

  indexFile(ctx: DslIndexFileContext): void {
    const program = parseTle(ctx.text, ctx.uri);
    ctx.setParsedModel(program);

    const rootId = ctx.addSymbol(
      program.name,
      "Package",
      null,
      0,
      ctx.text.length,
      {
        recordCount: program.records.length,
      },
      {
        ruleName: "Program",
        namePath: program.name,
      },
    );

    for (const record of program.records) {
      const satId = ctx.addSymbol(
        record.name,
        "Class",
        rootId,
        record.span.startOffset,
        record.span.endOffset,
        {
          catalogNumber: record.catalogNumber,
          classification: record.line1.classification,
          intlDesignator: record.line1.intlDesignator,
          epochFullYear: record.line1.epochFullYear,
          epochDay: record.line1.epochDay,
          inclination: record.line2.inclination,
          raan: record.line2.raan,
          eccentricity: record.line2.eccentricity,
          argPerigee: record.line2.argPerigee,
          meanAnomaly: record.line2.meanAnomaly,
          meanMotion: record.line2.meanMotion,
          semiMajorAxisKm: record.derived.semiMajorAxisKm,
        },
        {
          ruleName: "TleRecord",
          namePath: record.name,
        },
      );

      const elementProps: Array<{ name: string; value: number; span: typeof record.line1.span; rule: string }> = [
        { name: "epoch", value: record.line1.epochDay, span: record.line1.span, rule: "ElementLine1" },
        { name: "bstar", value: record.line1.bstar, span: record.line1.span, rule: "ElementLine1" },
        { name: "inclination", value: record.line2.inclination, span: record.line2.span, rule: "ElementLine2" },
        { name: "raan", value: record.line2.raan, span: record.line2.span, rule: "ElementLine2" },
        { name: "eccentricity", value: record.line2.eccentricity, span: record.line2.span, rule: "ElementLine2" },
        { name: "argPerigee", value: record.line2.argPerigee, span: record.line2.span, rule: "ElementLine2" },
        { name: "meanAnomaly", value: record.line2.meanAnomaly, span: record.line2.span, rule: "ElementLine2" },
        { name: "meanMotion", value: record.line2.meanMotion, span: record.line2.span, rule: "ElementLine2" },
      ];

      for (const prop of elementProps) {
        ctx.addSymbol(
          prop.name,
          "Property",
          satId,
          prop.span.startOffset,
          prop.span.endOffset,
          { value: prop.value },
          {
            ruleName: prop.rule,
            namePath: `${record.name}.${prop.name}`,
          },
        );
      }
    }
  },
};
