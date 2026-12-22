// SPDX-License-Identifier: AGPL-3.0-or-later
// CAD geometry kernel barrel exports (`@modelscript/std/cad/index`).

export {
  BvhTree,
  bvhNew,
  bvhAddBox,
  bvhBuild,
  bvhQueryAabb,
  bvhRayHit,
  bvhMinClearance,
} from "./bvh";

export {
  SdfOp,
  SdfTape,
  TriMesh,
  sdfTapeNew,
  sdfPushBox,
  sdfPushSphere,
  sdfPushCylinder,
  sdfPushCone,
  sdfPushTorus,
  sdfPushBool,
  sdfPushTransform,
  sdfEval,
  sdfGrad,
  sdfExtractMesh,
  meshExportObj,
  meshExportStlBinary,
} from "./csg";

export {
  GcsKind,
  GcsSystem,
  gcsNew,
  gcsAddPoint,
  gcsAddConstraint,
  gcsGetX,
  gcsGetY,
  gcsSolve,
} from "./gcs";

export {
  MateKind,
  stepExportMesh,
  stepExportBoxSolid,
  stepParseSummary,
  assemblyMatesSolve,
} from "./step";
