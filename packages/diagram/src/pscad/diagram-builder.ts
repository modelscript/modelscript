// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  emitPscadBusNodes,
  emitPscadCategoryCards,
  emitPscadJunctions,
  emitPscadStickiesAndPlots,
  emitPscadWireEdges,
} from "./canvas-elements.js";
import { emitPscadComponentNodes } from "./component-builder.js";
import type {
  BusRenderInfo,
  PortAnchor,
  PscadDiagramGraph,
  PscadProjectLike,
  PscadViewportOptions,
  ViewportPredicate,
  X6CellData,
} from "./types.js";

/**
 * Builds an AntV X6-compatible diagram graph from a PSCAD project (or a specific sub-module).
 */
export function buildPscadDiagram(
  project: PscadProjectLike,
  moduleName?: string,
  options?: PscadViewportOptions,
): PscadDiagramGraph {
  const cells: X6CellData[] = [];
  const mod =
    (moduleName && project.subModules?.get(moduleName)) ||
    (moduleName && moduleName.includes(":") ? project.subModules?.get(moduleName.split(":").pop()!) : undefined) ||
    project.rootModule;

  const vp = options?.viewport;
  const vpMargin = 160;
  const lodThreshold = options?.lodComponentThreshold ?? 500;
  const isLowDetail = (options?.zoom !== undefined && options.zoom < 0.45) || mod.components.length > lodThreshold;

  const isInViewport: ViewportPredicate = (x, y, w = 0, h = 0) => {
    if (!vp) return true;
    return (
      x + w >= vp.minX - vpMargin &&
      x - w <= vp.maxX + vpMargin &&
      y + h >= vp.minY - vpMargin &&
      y - h <= vp.maxY + vpMargin
    );
  };

  const portAnchorMap = new Map<string, PortAnchor>();
  const busInfoMap = new Map<string, BusRenderInfo>();
  const isLibraryMode = project.projectType === "library";

  emitPscadBusNodes(mod, isInViewport, portAnchorMap, cells, busInfoMap);
  const { categoryCards, consumedStickyIds, consumedLineIds } = emitPscadCategoryCards(mod, cells);

  emitPscadComponentNodes({
    project,
    mod,
    isLibraryMode,
    isLowDetail,
    isInViewport,
    categoryCards,
    portAnchorMap,
    cells,
    options,
  });

  emitPscadWireEdges({
    mod,
    hasViewport: Boolean(vp),
    isLibraryMode,
    isInViewport,
    portAnchorMap,
    busInfoMap,
    cells,
  });

  emitPscadJunctions(project, mod, isLowDetail, isInViewport, cells);

  emitPscadStickiesAndPlots({
    mod,
    isInViewport,
    consumedStickyIds,
    consumedLineIds,
    cells,
  });

  return {
    cells,
    metadata: {
      projectName: project.name,
      moduleName: mod.name,
      nodeCount: cells.filter((c) => c.shape !== "edge").length,
      edgeCount: cells.filter((c) => c.shape === "edge").length,
    },
  };
}
