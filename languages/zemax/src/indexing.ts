// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * `@modelscript/zemax` — Declarative UnifiedWorkspace Indexing & Content Sniffing.
 */

import type { DslIndexFileContext, LanguageIndexingConfig } from "@modelscript/dsl";
import { parseZemax } from "./parser/index.js";

const ZEMAX_CODEV_SNIFF_RE = /\b(VERS|SURF|UNIT|ENPD|WAVM|CURV|DISZ|GLAS|LEN|RDY|THI|GLA)\b/i;

export const zemaxIndexing: LanguageIndexingConfig = {
  canIndex(uri: string, text: string): boolean {
    const lower = uri.toLowerCase();
    if (lower.endsWith(".zmx") || lower.endsWith(".len")) {
      return true;
    }
    // For .seq files (shared with PSS/E) or generic content sniffing, require Zemax/CODE V tokens
    if (!text) return false;
    return ZEMAX_CODEV_SNIFF_RE.test(text);
  },

  indexFile(ctx: DslIndexFileContext): void {
    const program = parseZemax(ctx.text, ctx.uri);
    ctx.setParsedModel(program);

    const rootId = ctx.addSymbol(
      program.title,
      "Package",
      null,
      0,
      ctx.text.length,
      {
        format: program.format,
        version: program.version,
        unit: program.unit,
        enpd: program.enpd,
        surfaceCount: program.surfaces.length,
        wavelengthCount: program.wavelengths.length,
      },
      {
        ruleName: "Program",
        namePath: "title",
      },
    );

    if (program.enpd !== undefined && program.enpdSpan) {
      ctx.addSymbol(
        "ENPD",
        "Constant",
        rootId,
        program.enpdSpan.startOffset,
        program.enpdSpan.endOffset,
        { kind: "aperture", value: program.enpd, unit: "mm" },
        { ruleName: "EnpdDirective", namePath: "ENPD" },
      );
    }

    for (const wl of program.wavelengths) {
      ctx.addSymbol(
        `WAVM_${wl.index}`,
        "Constant",
        rootId,
        wl.span.startOffset,
        wl.span.endOffset,
        { kind: "wavelength", wavelengthUm: wl.wavelengthUm, weight: wl.weight },
        { ruleName: "WavmDirective", namePath: `WAVM_${wl.index}` },
      );
    }

    for (const surf of program.surfaces) {
      ctx.addSymbol(
        `SURF_${surf.index}`,
        "Class",
        rootId,
        surf.span.startOffset,
        surf.span.endOffset,
        {
          index: surf.index,
          surfaceType: surf.surfaceType,
          curvature: surf.curvature,
          radius: surf.radius,
          thickness: surf.isInfiniteThickness ? "INFINITY" : surf.thickness,
          glass: surf.glass,
          semiDiameter: surf.semiDiameter,
          conic: surf.conic,
          isStop: surf.isStop,
        },
        {
          ruleName: "SurfDirective",
          namePath: `SURF_${surf.index}`,
        },
      );
    }
  },
};
