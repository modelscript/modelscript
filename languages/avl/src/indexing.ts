// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * `@modelscript/avl` — Declarative UnifiedWorkspace Indexing & Content Sniffing.
 */

import type { DslIndexFileContext, LanguageIndexingConfig } from "@modelscript/dsl";
import { parseAvl } from "./parser/index.js";

export const avlIndexing: LanguageIndexingConfig = {
  canIndex(uri: string, text: string): boolean {
    const lower = uri.toLowerCase();
    if (lower.endsWith(".avl") || lower.endsWith(".mass") || lower.endsWith(".run") || lower.endsWith(".airfoil")) {
      return true;
    }
    if (!text) return false;
    return /\bSURFACE\b/i.test(text) && /\bSECTION\b/i.test(text) && /\b(?:Sref|Cref|Bref)\b/i.test(text);
  },

  indexFile(ctx: DslIndexFileContext): void {
    const program = parseAvl(ctx.text, ctx.uri);
    ctx.setParsedModel(program);

    const rootId = ctx.addSymbol(
      program.title,
      "Package",
      null,
      0,
      ctx.text.length,
      {
        kind: program.kind,
        mach: program.header.mach,
        sRef: program.header.sRef,
        cRef: program.header.cRef,
        bRef: program.header.bRef,
        surfaceCount: program.surfaces.length,
      },
      {
        ruleName: "Program",
        namePath: "title",
      },
    );

    for (const param of program.parameters) {
      ctx.addSymbol(
        param.name,
        param.kind === "reference" ? "Constant" : "Variable",
        rootId,
        param.span.startOffset,
        param.span.endOffset,
        {
          kind: param.kind,
          value: param.value,
        },
        {
          ruleName: "IdentifierEntry",
          namePath: param.name,
        },
      );
    }

    for (const surface of program.surfaces) {
      const surfaceId = ctx.addSymbol(
        surface.name,
        "Class",
        rootId,
        surface.span.startOffset,
        surface.span.endOffset,
        {
          nChordwise: surface.nChordwise,
          cSpace: surface.cSpace,
          yDuplicate: surface.yDuplicate,
          sectionCount: surface.sections.length,
        },
        {
          ruleName: "SurfaceDirective",
          namePath: surface.name,
        },
      );

      for (const section of surface.sections) {
        const secId = ctx.addSymbol(
          `${surface.name}.Section_${section.index}`,
          "Property",
          surfaceId,
          section.span.startOffset,
          section.span.endOffset,
          {
            chord: section.chord,
            aInc: section.aInc,
            airfoil: section.airfoil ? `${section.airfoil.kind} ${section.airfoil.value}` : undefined,
          },
          {
            ruleName: "SectionDirective",
            namePath: `${surface.name}.Section_${section.index}`,
          },
        );

        for (const ctrl of section.controls) {
          ctx.addSymbol(
            ctrl.name,
            "Field",
            secId,
            ctrl.span.startOffset,
            ctrl.span.endOffset,
            {
              gain: ctrl.gain,
              xHinge: ctrl.xHinge,
              sgnDup: ctrl.sgnDup,
            },
            {
              ruleName: "ControlDirective",
              namePath: `${surface.name}.${ctrl.name}`,
            },
          );
        }
      }
    }

    for (const body of program.bodies) {
      ctx.addSymbol(
        body.name,
        "Class",
        rootId,
        body.span.startOffset,
        body.span.endOffset,
        {
          nBody: body.nBody,
          bSpace: body.bSpace,
          bfile: body.bfile,
        },
        {
          ruleName: "FlagDirective",
          namePath: body.name,
        },
      );
    }

    for (const runCase of program.runCases) {
      ctx.addSymbol(
        runCase.name,
        "Function",
        rootId,
        runCase.span.startOffset,
        runCase.span.endOffset,
        {
          index: runCase.index,
          paramCount: runCase.params.length,
        },
        {
          ruleName: "Program",
          namePath: `RunCase_${runCase.index}`,
        },
      );
    }
  },
};
