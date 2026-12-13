// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ifc — 3D Tessellator & 2D Floorplan Slicer Bridge.
 *
 * Bridges `@modelscript/ifc` document indices (`IfcDocumentIndex`) to
 * `@modelscript/cad` 3D geometry compilation and 2D floorplan slicing.
 */

import {
  type CompileIfcOptions,
  type IfcInstancedBatchLike,
  type IfcInstancedSceneLike,
  type IfcMappedInstanceLike,
  type IfcTypedMeshLike,
  compileIfcToInstancedScene,
  compileIfcToMeshes,
  evaluateIfcProfile,
  resolvePlacementMatrix,
} from "@modelscript/cad/ifc-compiler";
import { sliceAllIfcFloorplans, sliceIfcFloorplan } from "@modelscript/cad/ifc-floorplan";
import type { IfcDocumentIndex, IfcFloorplanSlice, IfcSerializedMesh } from "./types.js";

export {
  compileIfcToInstancedScene,
  compileIfcToMeshes,
  evaluateIfcProfile,
  resolvePlacementMatrix,
  sliceAllIfcFloorplans,
  sliceIfcFloorplan,
};
export type {
  CompileIfcOptions,
  IfcInstancedBatchLike,
  IfcInstancedSceneLike,
  IfcMappedInstanceLike,
  IfcTypedMeshLike,
};

/**
 * Compiles all physical building/MEP elements in an `IfcDocumentIndex` into
 * serialized world-space 3D triangle meshes (`IfcSerializedMesh[]`).
 */
export function compileIfcDocument(index: IfcDocumentIndex, options?: CompileIfcOptions): IfcSerializedMesh[] {
  return compileIfcToMeshes(index, options);
}

/**
 * Slices compiled 3D meshes at `z = elevationM + cutHeightM` for a single storey
 * to produce 2D floorplan segments and `IFCSPACE` room polygons.
 */
export function sliceDocumentFloorplan(
  index: IfcDocumentIndex,
  meshes: readonly IfcSerializedMesh[],
  storeyId: number,
  cutHeightM = 1.2,
): IfcFloorplanSlice {
  return sliceIfcFloorplan(index, meshes, storeyId, cutHeightM);
}

/**
 * Generates 2D floorplan slices for every `IFCBUILDINGSTOREY` in `index`.
 */
export function sliceAllDocumentFloorplans(
  index: IfcDocumentIndex,
  meshes: readonly IfcSerializedMesh[],
  cutHeightM = 1.2,
): IfcFloorplanSlice[] {
  return sliceAllIfcFloorplans(index, meshes, cutHeightM);
}
