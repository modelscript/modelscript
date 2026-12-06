// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * `@modelscript/lef-def` — Declarative UnifiedWorkspace Indexing.
 *
 * Indexes Cadence LEF (`.lef`) and DEF (`.def`) physical IC library and floorplan
 * files into `UnifiedWorkspace`.
 */

import type { DslIndexFileContext, LanguageIndexingConfig } from "@modelscript/dsl";
import { parseLefDef } from "./parser/index.js";

export const lefDefIndexing: LanguageIndexingConfig = {
  canIndex(uri: string, text: string): boolean {
    const lower = uri.toLowerCase();
    if (lower.endsWith(".lef") || lower.endsWith(".def")) {
      return true;
    }
    if (!text) return false;
    const hasVersion = /\bVERSION\b/.test(text);
    const hasLefMarker = /\bMACRO\b/.test(text) || /\bLAYER\b/.test(text);
    const hasDefMarker = /\bDIEAREA\b/.test(text) || /\bCOMPONENTS\b/.test(text);
    return hasVersion && (hasLefMarker || hasDefMarker);
  },

  indexFile(ctx: DslIndexFileContext): void {
    const program = parseLefDef(ctx.text, ctx.uri);
    ctx.setParsedModel(program);

    const rootName = program.designName ?? (program.format === "def" ? "DEF_DESIGN" : "LEF_LIBRARY");
    const rootId = ctx.addSymbol(
      rootName,
      "Module",
      null,
      0,
      ctx.text.length,
      {
        format: program.format,
        ...(program.version !== undefined ? { version: program.version } : {}),
        layers: program.layers.length,
        macros: program.macros.length,
        components: program.components.length,
        nets: program.nets.length,
      },
      {
        ruleName: "Program",
        namePath: rootName,
      },
    );

    for (const layer of program.layers) {
      ctx.addSymbol(
        layer.name,
        "Property",
        rootId,
        layer.span.startOffset,
        layer.endSpan?.endOffset ?? layer.span.endOffset,
        {
          kind: "LAYER",
          ...(layer.type !== undefined ? { type: layer.type } : {}),
          ...(layer.width !== undefined ? { width: layer.width } : {}),
          ...(layer.pitch !== undefined ? { pitch: layer.pitch } : {}),
        },
        { ruleName: "LayerBlock", namePath: `${rootName}.${layer.name}` },
      );
    }

    for (const via of program.vias) {
      ctx.addSymbol(
        via.name,
        "Property",
        rootId,
        via.span.startOffset,
        via.endSpan?.endOffset ?? via.span.endOffset,
        { kind: "VIA", isDefault: via.isDefault, layerCount: via.layers.length },
        { ruleName: "ViaBlock", namePath: `${rootName}.${via.name}` },
      );
    }

    for (const site of program.sites) {
      ctx.addSymbol(
        site.name,
        "Class",
        rootId,
        site.span.startOffset,
        site.endSpan?.endOffset ?? site.span.endOffset,
        {
          kind: "SITE",
          ...(site.size !== undefined ? { width: site.size.width, height: site.size.height } : {}),
        },
        { ruleName: "SiteBlock", namePath: `${rootName}.${site.name}` },
      );
    }

    for (const macro of program.macros) {
      const macroId = ctx.addSymbol(
        macro.name,
        "Class",
        rootId,
        macro.span.startOffset,
        macro.endSpan?.endOffset ?? macro.span.endOffset,
        {
          kind: "MACRO",
          ...(macro.className !== undefined ? { className: macro.className } : {}),
          ...(macro.size !== undefined ? { width: macro.size.width, height: macro.size.height } : {}),
          pinCount: macro.pins.length,
        },
        { ruleName: "MacroBlock", namePath: `${rootName}.${macro.name}` },
      );

      for (const pin of macro.pins) {
        ctx.addSymbol(
          pin.name,
          "Property",
          macroId,
          pin.span.startOffset,
          pin.endSpan?.endOffset ?? pin.span.endOffset,
          {
            kind: "PIN",
            ...(pin.direction !== undefined ? { direction: pin.direction } : {}),
          },
          { ruleName: "MacroPinBlock", namePath: `${rootName}.${macro.name}.${pin.name}` },
        );
      }
    }

    for (const comp of program.components) {
      ctx.addSymbol(
        comp.instanceName,
        "Variable",
        rootId,
        comp.span.startOffset,
        comp.span.endOffset,
        {
          kind: "COMPONENT",
          macro: comp.macroName,
          ...(comp.placementStatus !== undefined ? { status: comp.placementStatus } : {}),
        },
        { ruleName: "ComponentItem", namePath: `${rootName}.${comp.instanceName}` },
      );
    }

    for (const pin of program.designPins) {
      ctx.addSymbol(
        pin.name,
        "Property",
        rootId,
        pin.span.startOffset,
        pin.span.endOffset,
        {
          kind: "DEF_PIN",
          ...(pin.direction !== undefined ? { direction: pin.direction } : {}),
          ...(pin.netName !== undefined ? { net: pin.netName } : {}),
        },
        { ruleName: "DefPinItem", namePath: `${rootName}.${pin.name}` },
      );
    }

    for (const net of program.nets) {
      ctx.addSymbol(
        net.name,
        "Variable",
        rootId,
        net.span.startOffset,
        net.span.endOffset,
        {
          kind: "NET",
          connections: net.connections.length,
        },
        { ruleName: "NetItem", namePath: `${rootName}.${net.name}` },
      );
    }
  },
};
