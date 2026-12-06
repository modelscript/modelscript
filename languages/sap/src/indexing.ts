// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * `@modelscript/sap` — Declarative UnifiedWorkspace Indexing.
 *
 * Indexes UC Berkeley SAP IV / SAP2000 structural FEA decks (`.s2k`, `.sap`, `.sap4`)
 * into `UnifiedWorkspace`.
 */

import type { DslIndexFileContext, LanguageIndexingConfig } from "@modelscript/dsl";
import { parseSap } from "./parser/index.js";

export const sapIndexing: LanguageIndexingConfig = {
  canIndex(uri: string, text: string): boolean {
    const lower = uri.toLowerCase();
    if (lower.endsWith(".s2k") || lower.endsWith(".sap") || lower.endsWith(".sap4")) {
      return true;
    }
    if (!text) return false;
    return /TABLE:\s+"JOINT COORDINATES"/.test(text) || text.includes("END TABLE DATA");
  },

  indexFile(ctx: DslIndexFileContext): void {
    const program = parseSap(ctx.text, ctx.uri);
    ctx.setParsedModel(program);

    const rootName = program.control.programName ?? program.control.heading ?? "SAP Model";
    const rootId = ctx.addSymbol(
      rootName,
      "Package",
      null,
      0,
      ctx.text.length,
      {
        format: program.format,
        units: program.control.currUnits,
        jointCount: program.joints.length,
        frameCount: program.frames.length,
        materialCount: program.materials.length,
      },
      {
        ruleName: "Program",
        namePath: rootName,
      },
    );

    for (const table of program.tables) {
      ctx.addSymbol(
        table.name || "TABLE",
        "Namespace",
        rootId,
        table.span.startOffset,
        table.span.endOffset,
        { rowCount: table.rows.length },
        { ruleName: "TableHeader", namePath: `${rootName}.${table.name}` },
      );
    }

    for (const joint of program.joints) {
      ctx.addSymbol(
        `Joint_${joint.id}`,
        "Property",
        rootId,
        joint.span.startOffset,
        joint.span.endOffset,
        { id: joint.id, x: joint.x, y: joint.y, z: joint.z },
        { ruleName: "FieldAssignment", namePath: `${rootName}.Joint.${joint.id}` },
      );
    }

    for (const frame of program.frames) {
      ctx.addSymbol(
        `Frame_${frame.id}`,
        "Component",
        rootId,
        frame.span.startOffset,
        frame.span.endOffset,
        { id: frame.id, jointI: frame.jointI, jointJ: frame.jointJ, section: frame.section },
        { ruleName: "FieldAssignment", namePath: `${rootName}.Frame.${frame.id}` },
      );
    }

    for (const mat of program.materials) {
      ctx.addSymbol(
        mat.name,
        "Class",
        rootId,
        mat.span.startOffset,
        mat.span.endOffset,
        { e1: mat.e1, u12: mat.u12, g12: mat.g12 },
        { ruleName: "FieldAssignment", namePath: `${rootName}.Material.${mat.name}` },
      );
    }

    for (const lp of program.loadPatterns) {
      ctx.addSymbol(
        lp.name,
        "Variable",
        rootId,
        lp.span.startOffset,
        lp.span.endOffset,
        { designType: lp.designType, selfWtMultiplier: lp.selfWtMultiplier },
        { ruleName: "FieldAssignment", namePath: `${rootName}.LoadPattern.${lp.name}` },
      );
    }
  },
};
