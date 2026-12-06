// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/vtk — Declarative UnifiedWorkspace Indexing.
 *
 * Indexes Legacy ASCII VTK DataFiles (`.vtk`) and `# vtk DataFile Version` content
 * into `UnifiedWorkspace`.
 */

import type { DslIndexFileContext, LanguageIndexingConfig } from "@modelscript/dsl";
import { parseVtk } from "./parser/index.js";

export const vtkIndexing: LanguageIndexingConfig = {
  canIndex(uri: string, text: string): boolean {
    if (uri.toLowerCase().endsWith(".vtk")) {
      return true;
    }
    if (!text) return false;
    return /^\s*#\s*vtk\s+DataFile\s+Version\b/i.test(text);
  },

  indexFile(ctx: DslIndexFileContext): void {
    const program = parseVtk(ctx.text, ctx.uri);
    ctx.setParsedModel(program);

    const rootName = program.title || "vtk_dataset";
    const rootId = ctx.addSymbol(
      rootName,
      "Package",
      null,
      0,
      ctx.text.length,
      {
        version: program.version ?? "unknown",
        format: program.format ?? "ASCII",
        datasetType: program.datasetType ?? "UNKNOWN",
        pointCount: program.pointCount,
        cellCount: program.cellCount,
      },
      {
        ruleName: "Program",
        namePath: rootName,
      },
    );

    if (program.datasetType && program.datasetSpan) {
      ctx.addSymbol(
        program.datasetType,
        "Class",
        rootId,
        program.datasetSpan.startOffset,
        program.datasetSpan.endOffset,
        {
          kind: "DATASET",
          pointCount: program.pointCount,
          cellCount: program.cellCount,
        },
        {
          ruleName: "DatasetStmt",
          namePath: program.datasetType,
        },
      );
    }

    if (program.declaredPointCount > 0) {
      const ptsStmt = program.statements.find((s) => s.kind === "POINTS");
      ctx.addSymbol(
        "POINTS",
        "Property",
        rootId,
        ptsStmt?.span.startOffset ?? 0,
        ptsStmt?.span.endOffset ?? 0,
        {
          count: program.pointCount,
          dataType: program.pointDataType ?? "float",
        },
        {
          ruleName: "PointsStmt",
          namePath: "POINTS",
        },
      );
    }

    for (const grp of program.cellGroups) {
      ctx.addSymbol(
        grp.keyword,
        "Property",
        rootId,
        grp.span.startOffset,
        grp.span.endOffset,
        {
          count: grp.count,
          totalIntegers: grp.totalIntegers,
        },
        {
          ruleName: "TopologyStmt",
          namePath: grp.keyword,
        },
      );
    }

    for (const scalar of program.scalars) {
      ctx.addSymbol(
        scalar.name,
        "Variable",
        rootId,
        scalar.span.startOffset,
        scalar.span.endOffset,
        {
          kind: "SCALARS",
          dataType: scalar.dataType,
          numComp: scalar.numComp,
          location: scalar.location,
          valueCount: scalar.values.length,
        },
        {
          ruleName: "ScalarsStmt",
          namePath: scalar.name,
        },
      );
    }

    for (const vec of program.vectors) {
      ctx.addSymbol(
        vec.name,
        "Variable",
        rootId,
        vec.span.startOffset,
        vec.span.endOffset,
        {
          kind: vec.kind,
          dataType: vec.dataType,
          location: vec.location,
          valueCount: vec.values.length,
        },
        {
          ruleName: "VectorsStmt",
          namePath: vec.name,
        },
      );
    }
  },
};
