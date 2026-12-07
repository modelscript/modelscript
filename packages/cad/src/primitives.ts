// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — Primitive shape constructors.
 *
 * Each function returns an immutable {@link Solid} node describing the
 * shape.  No geometry is tessellated at construction time; the tree is
 * evaluated lazily during STEP compilation.
 */

import type {
  BoundaryPatchType,
  BoundarySurfaceSolid,
  BoxOptions,
  BoxSolid,
  ChamferSolid,
  CircularPatternSolid,
  CylinderOptions,
  CylinderSolid,
  DeleteFacesSolid,
  DraftSolid,
  ExtrusionSolid,
  FilletSolid,
  HoleKind,
  HoleSolid,
  LinearPatternSolid,
  LoftSection,
  LoftSolid,
  MirrorSolid,
  OffsetFaceSolid,
  PolyhedronOptions,
  PolyhedronSolid,
  SheetMetalBaseSolid,
  SheetMetalFlangeSolid,
  ShellSolid,
  Solid,
  SolidSourceMetadata,
  SphereOptions,
  SphereSolid,
  SweepSolid,
  TaggedPatchSolid,
  ThickenSolid,
  TorusOptions,
  TorusSolid,
  Vec3,
} from "./types.js";
import { SolidKind } from "./types.js";

let nameCounter = 0;
function autoName(prefix: string): string {
  return `${prefix}_${++nameCounter}`;
}

/** Reset the auto-name counter (useful in tests). */
export function resetNameCounter(): void {
  nameCounter = 0;
}

// ── Constructors ─────────────────────────────────────────────────────────

/**
 * Create an axis-aligned box centered at the origin.
 *
 * @example
 * ```ts
 * const body = box({ width: 10, height: 3, depth: 10, name: "CentralBody" });
 * ```
 */
export function box(opts: BoxOptions): BoxSolid {
  return Object.freeze({
    kind: SolidKind.Box,
    name: opts.name ?? autoName("Box"),
    width: opts.width,
    height: opts.height,
    depth: opts.depth,
    sourceMetadata: opts.sourceMetadata,
  });
}

/**
 * Create a cylinder or cone/frustum centered at the origin with its axis along Y.
 *
 * @example
 * ```ts
 * const motor = cylinder({ radius: 1.5, height: 2, name: "Motor_FR" });
 * ```
 */
export function cylinder(opts: CylinderOptions): CylinderSolid {
  return Object.freeze({
    kind: SolidKind.Cylinder,
    name: opts.name ?? autoName("Cylinder"),
    radius: opts.radius,
    radiusBottom: opts.radiusBottom ?? opts.radius,
    radiusTop: opts.radiusTop ?? opts.radius,
    height: opts.height,
    segments: opts.segments ?? 24,
    sourceMetadata: opts.sourceMetadata,
  });
}

/**
 * Create a polyhedron from 3D points and polygonal face index loops.
 */
export function polyhedron(opts: PolyhedronOptions): PolyhedronSolid {
  return Object.freeze({
    kind: SolidKind.Polyhedron,
    name: opts.name ?? autoName("Polyhedron"),
    points: opts.points,
    faces: opts.faces,
    sourceMetadata: opts.sourceMetadata,
  });
}

/**
 * Create a sphere centered at the origin.
 *
 * @example
 * ```ts
 * const ball = sphere({ radius: 5, name: "Joint" });
 * ```
 */
export function sphere(opts: SphereOptions): SphereSolid {
  return Object.freeze({
    kind: SolidKind.Sphere,
    name: opts.name ?? autoName("Sphere"),
    radius: opts.radius,
    widthSegments: opts.widthSegments ?? 48,
    heightSegments: opts.heightSegments ?? 24,
    sourceMetadata: opts.sourceMetadata,
  });
}

/**
 * Create a torus centered at the origin with the ring in the XZ plane.
 *
 * @example
 * ```ts
 * const guard = torus({ major: 3, minor: 0.15, name: "PropGuard_FR" });
 * ```
 */
export function torus(opts: TorusOptions): TorusSolid {
  return Object.freeze({
    kind: SolidKind.Torus,
    name: opts.name ?? autoName("Torus"),
    major: opts.major,
    minor: opts.minor,
    majorSegments: opts.majorSegments ?? 24,
    minorSegments: opts.minorSegments ?? 8,
    sourceMetadata: opts.sourceMetadata,
  });
}

/**
 * Attach a semantic physical boundary patch / connector port to a solid geometry.
 *
 * @example
 * ```ts
 * const motorFlange = tagPatch(cylinder({ radius: 1.5, height: 2 }), {
 *   portName: "motor_flange",
 *   portType: "mechanical_flange",
 *   normal: [0, 1, 0]
 * });
 * ```
 */
export function tagPatch(
  child: Solid,
  tag: {
    portName: string;
    portType: BoundaryPatchType;
    normal?: Vec3 | undefined;
    surfaceArea?: number | undefined;
    name?: string | undefined;
  },
): TaggedPatchSolid {
  return Object.freeze({
    kind: SolidKind.TaggedPatch,
    name: tag.name ?? autoName(`Port_${tag.portName}`),
    child,
    tag: {
      portName: tag.portName,
      portType: tag.portType,
      normal: tag.normal,
      surfaceArea: tag.surfaceArea,
    },
    sourceMetadata: child.sourceMetadata,
  });
}

/**
 * Apply a geometric fillet (rounded blend radius) to a solid geometry.
 * Eliminates infinite stress singularities at sharp internal re-entrant corners in FEA.
 *
 * @example
 * ```ts
 * const roundedBracket = fillet(box({ width: 10, height: 10, depth: 2 }), 1.0);
 * ```
 */
export function fillet(child: Solid, radius: number, edges?: string[], name?: string): FilletSolid {
  return Object.freeze({
    kind: SolidKind.Fillet,
    name: name ?? autoName("Fillet"),
    child,
    radius,
    edges,
    sourceMetadata: child.sourceMetadata,
  });
}

/**
 * Apply a geometric chamfer (beveled corner blend) to a solid geometry.
 *
 * @example
 * ```ts
 * const beveledPlate = chamfer(box({ width: 10, height: 10, depth: 2 }), 0.5);
 * ```
 */
export function chamfer(child: Solid, distance: number, edges?: string[], name?: string): ChamferSolid {
  return Object.freeze({
    kind: SolidKind.Chamfer,
    name: name ?? autoName("Chamfer"),
    child,
    distance,
    edges,
    sourceMetadata: child.sourceMetadata,
  });
}

/**
 * Create a linear extrusion of a 2D planar polygon.
 *
 * @example
 * ```ts
 * const bracket = linearExtrude([[0, 0], [20, 0], [15, 10], [0, 10]], 5);
 * ```
 */
export function linearExtrude(
  polygon: readonly [number, number][],
  height: number,
  opts?: {
    twist?: number | undefined;
    scale?: number | undefined;
    mode?: "new" | "add" | "remove" | "intersect" | undefined;
    symmetric?: boolean | undefined;
    draftAngleDeg?: number | undefined;
    upToFace?: string | undefined;
    name?: string | undefined;
    sourceMetadata?: SolidSourceMetadata | undefined;
  },
): ExtrusionSolid {
  return Object.freeze({
    kind: SolidKind.Extrusion,
    name: opts?.name ?? autoName("Extrusion"),
    polygon,
    height,
    twist: opts?.twist,
    scale: opts?.scale,
    mode: opts?.mode,
    symmetric: opts?.symmetric,
    draftAngleDeg: opts?.draftAngleDeg,
    upToFace: opts?.upToFace,
    sourceMetadata: opts?.sourceMetadata,
  });
}

/**
 * Create an analytical surface-of-revolution solid from a 2D closed profile `[r, z][]`.
 */
export function revolve(
  polygon: readonly [number, number][],
  angle = 360,
  opts?: {
    segments?: number | undefined;
    name?: string | undefined;
    sourceMetadata?: SolidSourceMetadata | undefined;
  },
): import("./types.js").RevolveSolid {
  return Object.freeze({
    kind: SolidKind.Revolve,
    name: opts?.name ?? autoName("Revolve"),
    polygon,
    angle,
    segments: opts?.segments,
    sourceMetadata: opts?.sourceMetadata,
  });
}

/**
 * Hollow a solid into a thin-walled shell of uniform thickness, optionally removing open faces.
 */
export function shell(
  child: Solid,
  thickness: number,
  openFaces?: readonly string[],
  opts?: { name?: string | undefined; sourceMetadata?: SolidSourceMetadata | undefined },
): ShellSolid {
  return Object.freeze({
    kind: SolidKind.Shell,
    name: opts?.name ?? autoName("Shell"),
    child,
    thickness,
    openFaces,
    sourceMetadata: opts?.sourceMetadata ?? child.sourceMetadata,
  });
}

/**
 * Push/pull offset one or more topological faces of a solid along their surface normal.
 */
export function offsetFace(
  child: Solid,
  faces: readonly string[],
  distance: number,
  opts?: { name?: string | undefined; sourceMetadata?: SolidSourceMetadata | undefined },
): OffsetFaceSolid {
  return Object.freeze({
    kind: SolidKind.OffsetFace,
    name: opts?.name ?? autoName("OffsetFace"),
    child,
    faces,
    distance,
    sourceMetadata: opts?.sourceMetadata ?? child.sourceMetadata,
  });
}

/**
 * Remove and heal selected B-Rep faces (defeaturing holes, bosses, or fillets).
 */
export function deleteFaces(
  child: Solid,
  faces: readonly string[],
  opts?: { name?: string | undefined; sourceMetadata?: SolidSourceMetadata | undefined },
): DeleteFacesSolid {
  return Object.freeze({
    kind: SolidKind.DeleteFaces,
    name: opts?.name ?? autoName("DeleteFaces"),
    child,
    faces,
    sourceMetadata: opts?.sourceMetadata ?? child.sourceMetadata,
  });
}

/**
 * Sweep a closed 2D profile along a 3D spine polyline.
 */
export function sweep(
  profile: readonly (readonly [number, number])[],
  path: readonly Vec3[],
  opts?: { name?: string | undefined; sourceMetadata?: SolidSourceMetadata | undefined },
): SweepSolid {
  return Object.freeze({
    kind: SolidKind.Sweep,
    name: opts?.name ?? autoName("Sweep"),
    profile,
    path,
    sourceMetadata: opts?.sourceMetadata,
  });
}

/**
 * Loft smoothly between two or more planar Z cross-sections.
 */
export function loft(
  sections: readonly LoftSection[],
  opts?: { name?: string | undefined; sourceMetadata?: SolidSourceMetadata | undefined },
): LoftSolid {
  return Object.freeze({
    kind: SolidKind.Loft,
    name: opts?.name ?? autoName("Loft"),
    sections,
    sourceMetadata: opts?.sourceMetadata,
  });
}

/**
 * Repeat a child solid linearly along `axis` by `spacing` for `count` instances.
 */
export function linearPattern(
  child: Solid,
  axis: Vec3,
  spacing: number,
  count: number,
  opts?: { name?: string | undefined; sourceMetadata?: SolidSourceMetadata | undefined },
): LinearPatternSolid {
  return Object.freeze({
    kind: SolidKind.LinearPattern,
    name: opts?.name ?? autoName("LinearPattern"),
    child,
    axis,
    spacing,
    count: Math.max(1, Math.floor(count)),
    sourceMetadata: opts?.sourceMetadata ?? child.sourceMetadata,
  });
}

/**
 * Repeat a child solid circularly around `axis` across `totalAngleDeg` degrees.
 */
export function circularPattern(
  child: Solid,
  axis: Vec3,
  count: number,
  totalAngleDeg = 360,
  opts?: { name?: string | undefined; sourceMetadata?: SolidSourceMetadata | undefined },
): CircularPatternSolid {
  return Object.freeze({
    kind: SolidKind.CircularPattern,
    name: opts?.name ?? autoName("CircularPattern"),
    child,
    axis,
    count: Math.max(1, Math.floor(count)),
    totalAngleDeg,
    sourceMetadata: opts?.sourceMetadata ?? child.sourceMetadata,
  });
}

/** Cuts a standard mechanical hole (`simple`, `counterbore`, `countersink`, `tapped`) into `child`. */
export function hole(
  child: Solid,
  opts: {
    position: Vec3;
    axis?: Vec3 | undefined;
    holeKind?: HoleKind | undefined;
    diameter: number;
    depth: number;
    cboreDiameter?: number | undefined;
    cboreDepth?: number | undefined;
    csinkAngleDeg?: number | undefined;
    threadSpec?: string | undefined;
    name?: string | undefined;
    sourceMetadata?: SolidSourceMetadata | undefined;
  },
): HoleSolid {
  return Object.freeze({
    kind: SolidKind.Hole,
    name: opts.name ?? autoName("Hole"),
    child,
    holeKind: opts.holeKind ?? "simple",
    position: opts.position,
    axis: (opts.axis ?? [0, 0, -1]) as Vec3,
    diameter: opts.diameter,
    depth: opts.depth,
    cboreDiameter: opts.cboreDiameter,
    cboreDepth: opts.cboreDepth,
    csinkAngleDeg: opts.csinkAngleDeg,
    threadSpec: opts.threadSpec,
    sourceMetadata: opts.sourceMetadata ?? child.sourceMetadata,
  });
}

/** Mirrors a child solid across a datum plane or custom plane frame. */
export function mirrorSolid(
  child: Solid,
  plane: "XY" | "XZ" | "YZ" | { readonly origin: Vec3; readonly normal: Vec3 } = "YZ",
  opts?: { merge?: boolean | undefined; name?: string | undefined; sourceMetadata?: SolidSourceMetadata | undefined },
): MirrorSolid {
  return Object.freeze({
    kind: SolidKind.Mirror,
    name: opts?.name ?? autoName("Mirror"),
    child,
    plane,
    merge: opts?.merge,
    sourceMetadata: opts?.sourceMetadata ?? child.sourceMetadata,
  });
}

/** Applies a mold/manufacturing draft taper angle relative to `pullDirection`. */
export function draft(
  child: Solid,
  angleDeg: number,
  opts?: {
    faces?: readonly string[] | undefined;
    pullDirection?: Vec3 | undefined;
    name?: string | undefined;
    sourceMetadata?: SolidSourceMetadata | undefined;
  },
): DraftSolid {
  return Object.freeze({
    kind: SolidKind.Draft,
    name: opts?.name ?? autoName("Draft"),
    child,
    faces: opts?.faces ?? [],
    pullDirection: (opts?.pullDirection ?? [0, 0, 1]) as Vec3,
    angleDeg,
    sourceMetadata: opts?.sourceMetadata ?? child.sourceMetadata,
  });
}

/** Sheet metal base flange plate. */
export function sheetMetalBase(
  width: number,
  height: number,
  thickness: number,
  opts?: { kFactor?: number | undefined; name?: string | undefined; sourceMetadata?: SolidSourceMetadata | undefined },
): SheetMetalBaseSolid {
  return Object.freeze({
    kind: SolidKind.SheetMetalBase,
    name: opts?.name ?? autoName("SheetMetalBase"),
    width,
    height,
    thickness,
    kFactor: opts?.kFactor,
    sourceMetadata: opts?.sourceMetadata,
  });
}

/** Sheet metal bent edge flange attached to `child`. */
export function sheetMetalFlange(
  child: Solid,
  side: "north" | "south" | "east" | "west",
  length: number,
  opts?: {
    angleDeg?: number | undefined;
    bendRadius?: number | undefined;
    thickness?: number | undefined;
    name?: string | undefined;
    sourceMetadata?: SolidSourceMetadata | undefined;
  },
): SheetMetalFlangeSolid {
  return Object.freeze({
    kind: SolidKind.SheetMetalFlange,
    name: opts?.name ?? autoName("SheetMetalFlange"),
    child,
    side,
    length,
    angleDeg: opts?.angleDeg ?? 90,
    bendRadius: opts?.bendRadius ?? 2,
    thickness: opts?.thickness ?? 2,
    sourceMetadata: opts?.sourceMetadata ?? child.sourceMetadata,
  });
}

/** Coons boundary surface patch interpolating two U/V boundary curve pairs. */
export function boundarySurface(
  uCurve0: readonly Vec3[],
  uCurve1: readonly Vec3[],
  vCurve0: readonly Vec3[],
  vCurve1: readonly Vec3[],
  opts?: { name?: string | undefined; sourceMetadata?: SolidSourceMetadata | undefined },
): BoundarySurfaceSolid {
  return Object.freeze({
    kind: SolidKind.BoundarySurface,
    name: opts?.name ?? autoName("BoundarySurface"),
    uCurve0,
    uCurve1,
    vCurve0,
    vCurve1,
    sourceMetadata: opts?.sourceMetadata,
  });
}

/** Thickens a surface mesh or solid skin along vertex normals. */
export function thicken(
  child: Solid,
  thickness: number,
  opts?: { name?: string | undefined; sourceMetadata?: SolidSourceMetadata | undefined },
): ThickenSolid {
  return Object.freeze({
    kind: SolidKind.Thicken,
    name: opts?.name ?? autoName("Thicken"),
    child,
    thickness,
    sourceMetadata: opts?.sourceMetadata ?? child.sourceMetadata,
  });
}
