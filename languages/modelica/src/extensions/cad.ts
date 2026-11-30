// SPDX-License-Identifier: AGPL-3.0-or-later

import type { CadDynamicBinding, ComponentDefaultTransform } from "@modelscript/cad";
import {
  createMslGridSurfaceMesh,
  createMslPipeSurfaceMesh,
  createMslRectangleSurfaceMesh,
  createMslShapeMesh,
  createMslTorusMesh,
  extractArenaVisualizers,
  type ExtractArenaVisualizersOptions,
  type ExtractedVisualizerComponent,
  type ProceduralMeshPayload,
  type VisualizerArenaLike,
} from "./visualizers.js";

export {
  createMslGridSurfaceMesh,
  createMslPipeSurfaceMesh,
  createMslRectangleSurfaceMesh,
  createMslShapeMesh,
  createMslTorusMesh,
  extractArenaVisualizers,
  type ExtractArenaVisualizersOptions,
  type ExtractedVisualizerComponent,
  type ProceduralMeshPayload,
};

export type ModelicaCadDynamicBinding =
  CadDynamicBinding | { property: string; variable: string; value?: number | undefined };

export interface ModelicaCadContextLike {
  flattenArena?:
    | ((targetClassName: string, targetSymbolId?: number, uri?: string) => VisualizerArenaLike | null | undefined)
    | undefined;
}

export interface ModelicaCadComponent {
  name: string;
  cad: string;
  dynamicBindings: ModelicaCadDynamicBinding[];
  shapeType?: string | undefined;
  defaults?: ComponentDefaultTransform | undefined;
  proceduralMesh?: ProceduralMeshPayload | undefined;
  unresolvedExternalUri?: string | undefined;
}

/**
 * Extracts standard `Modelica.Mechanics.MultiBody` visualizers (`Shape`, `Vector`, `Surface`)
 * from a Modelica model using linear memory arena flattening.
 *
 * Legacy `annotation(CAD(...))` entries are intentionally ignored so Modelica 3D visualization
 * is driven exclusively by standard Modelica MultiBody components.
 */
export function extractModelicaCadComponents(
  sharedContext: ModelicaCadContextLike | VisualizerArenaLike | null | undefined,
  targetClassName: string,
  targetSymbolId?: number,
  uri?: string,
  options?: ExtractArenaVisualizersOptions,
): ModelicaCadComponent[] {
  if (!sharedContext || !targetClassName) return [];

  const arena: VisualizerArenaLike | null | undefined =
    "flattenArena" in sharedContext && typeof sharedContext.flattenArena === "function"
      ? sharedContext.flattenArena(targetClassName, targetSymbolId, uri)
      : "varCount" in sharedContext
        ? sharedContext
        : null;
  if (!arena) return [];

  const data: ModelicaCadComponent[] = [];
  const seenNames = new Set<string>();

  // Standard `Modelica.Mechanics.MultiBody.Visualizers` (`Shape`, `Vector`, `Surface`)
  const visualizers = extractArenaVisualizers(arena, options);
  for (const vis of visualizers) {
    if (seenNames.has(vis.name)) continue;
    seenNames.add(vis.name);
    data.push({
      name: vis.name,
      cad: vis.cad,
      shapeType: vis.shapeType,
      dynamicBindings: vis.dynamicBindings,
      defaults: vis.defaults,
      proceduralMesh: vis.proceduralMesh,
      ...(vis.unresolvedExternalUri ? { unresolvedExternalUri: vis.unresolvedExternalUri } : {}),
    });
  }

  return data;
}
