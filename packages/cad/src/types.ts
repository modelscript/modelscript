// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — Core type definitions.
 *
 * All geometry in the procedural CAD system is represented as a tree of
 * {@link Solid} nodes.  Each leaf is a primitive shape; interior nodes are
 * transforms and boolean operations.  The tree is evaluated lazily when
 * compiled to STEP.
 */

// ── Vectors & Matrices ───────────────────────────────────────────────────

/** A three-component vector [x, y, z]. */
export type Vec3 = readonly [number, number, number];

/** 4×4 column-major affine transform matrix. */
export type Mat4 = readonly [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
];

// ── Solid tree node kinds ────────────────────────────────────────────────

/** Discriminant tag for nodes in the procedural CSG {@link Solid} tree. */
export enum SolidKind {
  Box = "box",
  Cylinder = "cylinder",
  Sphere = "sphere",
  Torus = "torus",
  Transform = "transform",
  Union = "union",
  Subtract = "subtract",
  Intersect = "intersect",
  TaggedPatch = "tagged_patch",
  Fillet = "fillet",
  Chamfer = "chamfer",
  Shell = "shell",
  OffsetFace = "offset_face",
  DeleteFaces = "delete_faces",
  Extrusion = "extrusion",
  Revolve = "revolve",
  Sweep = "sweep",
  Loft = "loft",
  LinearPattern = "linear_pattern",
  CircularPattern = "circular_pattern",
  Hole = "hole",
  Mirror = "mirror",
  Draft = "draft",
  SheetMetalBase = "sheet_metal_base",
  SheetMetalFlange = "sheet_metal_flange",
  BoundarySurface = "boundary_surface",
  Thicken = "thicken",
  Polyhedron = "polyhedron",
}

// ── Solid source metadata ───────────────────────────────────────────────

/** Source byte span of a transform modifier (`translate`, `rotate`, `scale`) for bidirectional CST writeback. */
export interface TransformOffsetRange {
  /** Inclusive start byte offset in source. */
  readonly startOffset: number;
  /** Exclusive end byte offset in source. */
  readonly endOffset: number;
  /** True when the transform was authored in fluent method-chaining syntax. */
  readonly isFluent?: boolean | undefined;
}

/** Source code provenance metadata attached to a {@link Solid} node for interactive gizmo writeback. */
export interface SolidSourceMetadata {
  /** Optional parameter name associated with this solid's dimensions or position (e.g., 'arm_length'). */
  readonly parameterName?: string | undefined;
  /** Optional per-axis dimension parameter names [xParam, yParam, zParam] for primitives (e.g., cube([w, h, d])). */
  readonly dimensionParams?: readonly (string | undefined)[] | undefined;
  /** Evaluated primitive dimensions [w, h, d] or [r, h, r] for scale gizmo parameter inversion. */
  readonly dimensions?: Vec3 | undefined;
  /** Fluent or prefix transform method name (e.g., 'translate', 'rotate', 'scale'). */
  readonly transformMethod?: string | undefined;
  /** Index of the argument in the method call. */
  readonly argIndex?: number | undefined;
  /** CST start byte in source code. */
  readonly startOffset?: number | undefined;
  /** CST end byte in source code. */
  readonly endOffset?: number | undefined;
  /** CST start byte of the underlying primitive call. */
  readonly primitiveStartOffset?: number | undefined;
  /** CST end byte of the underlying primitive call. */
  readonly primitiveEndOffset?: number | undefined;
  /** Specific byte span for the `translate(...)` operation wrapping this solid. */
  readonly translateRange?: TransformOffsetRange | undefined;
  /** Specific byte span for the `rotate(...)` operation wrapping this solid. */
  readonly rotateRange?: TransformOffsetRange | undefined;
  /** Specific byte span for the `scale(...)` operation wrapping this solid. */
  readonly scaleRange?: TransformOffsetRange | undefined;
  /** Explicit user-authored translation offset [tx, ty, tz] in source code. */
  readonly translation?: Vec3 | undefined;
  /** Explicit user-authored Euler rotation [rx, ry, rz] (degrees) in source code. */
  readonly rotation?: Vec3 | undefined;
  /** Explicit user-authored scale factor [sx, sy, sz] in source code. */
  readonly scale?: Vec3 | undefined;
  /** Optional RGBA color [r, g, b, a] in [0, 1] assigned via color(...). */
  readonly color?: readonly [number, number, number, number] | undefined;
}

// ── Primitive option bags ────────────────────────────────────────────────

/** Construction options for a rectangular {@link BoxSolid} primitive. */
export interface BoxOptions {
  /** Full width along X. */
  width: number;
  /** Full height along Y. */
  height: number;
  /** Full depth along Z. */
  depth: number;
  /** Optional display name (propagated into STEP). */
  name?: string | undefined;
  /** Optional source CST provenance metadata. */
  sourceMetadata?: SolidSourceMetadata | undefined;
}

/** Construction options for a circular or frustum {@link CylinderSolid} primitive. */
export interface CylinderOptions {
  /** Radius of the circular cross-section (or average radius if frustum). */
  radius: number;
  /** Optional bottom radius (r1) for cones/frustums. Defaults to `radius`. */
  radiusBottom?: number | undefined;
  /** Optional top radius (r2) for cones/frustums. Defaults to `radius`. */
  radiusTop?: number | undefined;
  /** Full height along Y. */
  height: number;
  /** Number of facets for tessellation (default 24). */
  segments?: number | undefined;
  /** Optional display name. */
  name?: string | undefined;
  /** Optional source CST provenance metadata. */
  sourceMetadata?: SolidSourceMetadata | undefined;
}

/** Construction options for an arbitrary faceted {@link PolyhedronSolid} primitive. */
export interface PolyhedronOptions {
  /** 3D vertex coordinates [[x, y, z], ...]. */
  points: readonly Vec3[];
  /** Face vertex index loops [[i0, i1, i2, ...], ...]. */
  faces: readonly (readonly number[])[];
  /** Optional display name. */
  name?: string | undefined;
  /** Optional source CST provenance metadata. */
  sourceMetadata?: SolidSourceMetadata | undefined;
}

/** Construction options for a {@link SphereSolid} primitive. */
export interface SphereOptions {
  /** Radius of the sphere. */
  radius: number;
  /** Latitude segments (default 16). */
  widthSegments?: number | undefined;
  /** Longitude segments (default 12). */
  heightSegments?: number | undefined;
  /** Optional display name. */
  name?: string | undefined;
  /** Optional source CST provenance metadata. */
  sourceMetadata?: SolidSourceMetadata | undefined;
}

/** Construction options for a {@link TorusSolid} primitive. */
export interface TorusOptions {
  /** Major (ring) radius. */
  major: number;
  /** Minor (tube) radius. */
  minor: number;
  /** Segments around the ring (default 24). */
  majorSegments?: number | undefined;
  /** Segments around the tube (default 8). */
  minorSegments?: number | undefined;
  /** Optional display name. */
  name?: string | undefined;
  /** Optional source CST provenance metadata. */
  sourceMetadata?: SolidSourceMetadata | undefined;
}

/** Construction options for a linear 2D-to-3D {@link ExtrusionSolid} primitive. */
export interface ExtrusionOptions {
  /** 2D closed polygon vertices [[x0, y0], [x1, y1], ...]. */
  polygon: readonly [number, number][];
  /** Extrusion height along Z. */
  height: number;
  /** Optional twist angle in degrees. */
  twist?: number | undefined;
  /** Optional scale factor for the top cap. */
  scale?: number | undefined;
  /** Optional display name. */
  name?: string | undefined;
  /** Optional source CST provenance metadata. */
  sourceMetadata?: SolidSourceMetadata | undefined;
}

// ── Solid node types ─────────────────────────────────────────────────────

/** Axis-aligned rectangular box CSG leaf node. */
export interface BoxSolid {
  readonly kind: SolidKind.Box;
  readonly name: string;
  readonly width: number;
  readonly height: number;
  readonly depth: number;
  readonly sourceMetadata?: SolidSourceMetadata | undefined;
}

/** Linear extrusion of a closed 2D polygon along the Z axis. */
export interface ExtrusionSolid {
  readonly kind: SolidKind.Extrusion;
  readonly name: string;
  readonly polygon: readonly [number, number][];
  readonly height: number;
  readonly twist?: number | undefined;
  readonly scale?: number | undefined;
  readonly mode?: "new" | "add" | "remove" | "intersect" | undefined;
  readonly symmetric?: boolean | undefined;
  readonly draftAngleDeg?: number | undefined;
  readonly upToFace?: string | undefined;
  readonly sourceMetadata?: SolidSourceMetadata | undefined;
}

/** Right circular cylinder, cone, or frustum CSG leaf node. */
export interface CylinderSolid {
  readonly kind: SolidKind.Cylinder;
  readonly name: string;
  readonly radius: number;
  readonly radiusBottom?: number | undefined;
  readonly radiusTop?: number | undefined;
  readonly height: number;
  readonly segments: number;
  readonly sourceMetadata?: SolidSourceMetadata | undefined;
}

/** Arbitrary faceted polyhedron CSG leaf node defined by 3D points and polygonal face loops. */
export interface PolyhedronSolid {
  readonly kind: SolidKind.Polyhedron;
  readonly name: string;
  readonly points: readonly Vec3[];
  readonly faces: readonly (readonly number[])[];
  readonly sourceMetadata?: SolidSourceMetadata | undefined;
}

/** Sphere CSG leaf node centered at the origin. */
export interface SphereSolid {
  readonly kind: SolidKind.Sphere;
  readonly name: string;
  readonly radius: number;
  readonly widthSegments: number;
  readonly heightSegments: number;
  readonly sourceMetadata?: SolidSourceMetadata | undefined;
}

/** Torus CSG leaf node defined by major (ring) and minor (tube) radii. */
export interface TorusSolid {
  readonly kind: SolidKind.Torus;
  readonly name: string;
  readonly major: number;
  readonly minor: number;
  readonly majorSegments: number;
  readonly minorSegments: number;
  readonly sourceMetadata?: SolidSourceMetadata | undefined;
}

/** Affine 4x4 transformation node wrapping a child {@link Solid}. */
export interface TransformSolid {
  readonly kind: SolidKind.Transform;
  readonly name: string;
  readonly child: Solid;
  readonly matrix: Mat4;
  readonly sourceMetadata?: SolidSourceMetadata | undefined;
}

/** Binary CSG boolean node (`Union`, `Subtract`, or `Intersect`). */
export interface BooleanSolid {
  readonly kind: SolidKind.Union | SolidKind.Subtract | SolidKind.Intersect;
  readonly name: string;
  readonly left: Solid;
  readonly right: Solid;
  readonly sourceMetadata?: SolidSourceMetadata | undefined;
}

/** Engineering boundary condition / physical port category for tagged CAD surface patches. */
export type BoundaryPatchType =
  "fixed_support" | "mechanical_flange" | "fluid_inlet" | "fluid_outlet" | "aerodynamic_surface" | "thermal_interface";

/** Metadata tag binding a named boundary surface patch to a multiphysics port. */
export interface BoundaryPatchTag {
  /** Identifier of the associated multiphysics/FEA/CFD boundary port. */
  readonly portName: string;
  /** Physical boundary condition classification. */
  readonly portType: BoundaryPatchType;
  /** Optional outward unit normal vector of the tagged patch. */
  readonly normal?: Vec3 | undefined;
  /** Optional precomputed surface area in square meters/units. */
  readonly surfaceArea?: number | undefined;
}

/** CSG decorator node attaching a {@link BoundaryPatchTag} to a child {@link Solid}. */
export interface TaggedPatchSolid {
  readonly kind: SolidKind.TaggedPatch;
  readonly name: string;
  readonly child: Solid;
  readonly tag: BoundaryPatchTag;
  readonly sourceMetadata?: SolidSourceMetadata | undefined;
}

/** Edge fillet modifier node wrapping a child {@link Solid}. */
export interface FilletSolid {
  readonly kind: SolidKind.Fillet;
  readonly name: string;
  readonly child: Solid;
  readonly radius: number;
  readonly edges?: readonly string[] | undefined;
  readonly sourceMetadata?: SolidSourceMetadata | undefined;
}

/** Edge chamfer modifier node wrapping a child {@link Solid}. */
export interface ChamferSolid {
  readonly kind: SolidKind.Chamfer;
  readonly name: string;
  readonly child: Solid;
  readonly distance: number;
  readonly edges?: readonly string[] | undefined;
  readonly sourceMetadata?: SolidSourceMetadata | undefined;
}

/** Surface-of-revolution solid from a closed 2D profile `[r, z][]` around the local Z axis. */
export interface RevolveSolid {
  readonly kind: SolidKind.Revolve;
  readonly name: string;
  readonly polygon: readonly (readonly [number, number])[];
  readonly angle: number;
  readonly segments?: number | undefined;
  readonly sourceMetadata?: SolidSourceMetadata | undefined;
}

/** Hollowed thin-wall shell modifier node wrapping a child {@link Solid}. */
export interface ShellSolid {
  readonly kind: SolidKind.Shell;
  readonly name: string;
  readonly child: Solid;
  readonly thickness: number;
  readonly openFaces?: readonly string[] | undefined;
  readonly sourceMetadata?: SolidSourceMetadata | undefined;
}

/** Direct face push/pull offset modifier node wrapping a child {@link Solid}. */
export interface OffsetFaceSolid {
  readonly kind: SolidKind.OffsetFace;
  readonly name: string;
  readonly child: Solid;
  readonly faces: readonly string[];
  readonly distance: number;
  readonly sourceMetadata?: SolidSourceMetadata | undefined;
}

/** Direct B-Rep face removal / defeaturing node wrapping a child {@link Solid}. */
export interface DeleteFacesSolid {
  readonly kind: SolidKind.DeleteFaces;
  readonly name: string;
  readonly child: Solid;
  readonly faces: readonly string[];
  readonly sourceMetadata?: SolidSourceMetadata | undefined;
}

// ── Sub-Shape B-Rep Topology Descriptors ──────────────────────────────────

/** Analytical surface classification for a topological B-Rep face. */
export type BrepSurfaceKind = "plane" | "cylinder" | "cone" | "sphere" | "torus" | "bspline" | "unknown";

/** Analytical curve classification for a topological B-Rep edge. */
export type BrepEdgeCurveKind = "line" | "circle" | "arc" | "bspline" | "unknown";

/** Dihedral edge convexity across the two incident B-Rep faces. */
export type BrepEdgeConvexity = "convex" | "concave" | "tangent";

/** Topological face descriptor linking a contiguous mesh region to its analytical surface properties. */
export interface BrepFaceDescriptor {
  readonly id: string;
  readonly index: number;
  readonly provenanceId?: string | undefined;
  readonly surfaceKind: BrepSurfaceKind;
  readonly triStart: number;
  readonly triEnd: number;
  readonly normal: Vec3;
  readonly centroid: Vec3;
  readonly area: number;
  readonly radius?: number | undefined;
  readonly axis?: Vec3 | undefined;
}

/** Topological edge descriptor representing a sharp crease or wire polyline between adjacent faces. */
export interface BrepEdgeDescriptor {
  readonly id: string;
  readonly index: number;
  readonly provenanceId?: string | undefined;
  readonly curveKind: BrepEdgeCurveKind;
  readonly convexity: BrepEdgeConvexity;
  readonly adjacentFaces: readonly [string, string?];
  readonly points: readonly Vec3[];
  readonly length: number;
  readonly tangentStart?: Vec3 | undefined;
  readonly tangentEnd?: Vec3 | undefined;
}

/** Topological vertex descriptor at edge junctions. */
export interface BrepVertexDescriptor {
  readonly id: string;
  readonly index: number;
  readonly position: Vec3;
  readonly adjacentEdges: readonly string[];
}

/** Indexed sub-shape topology attached to evaluated B-Rep and procedural meshes. */
export interface BrepSubShapeTopology {
  readonly featureId?: string | undefined;
  readonly faces: readonly BrepFaceDescriptor[];
  readonly edges: readonly BrepEdgeDescriptor[];
  readonly vertices: readonly BrepVertexDescriptor[];
  readonly faceIndexByTriangle?: Uint32Array | number[] | undefined;
}

/** 2D cross-section polygon swept along a 3D spine polyline. */
export interface SweepSolid {
  readonly kind: SolidKind.Sweep;
  readonly name: string;
  readonly profile: readonly (readonly [number, number])[];
  readonly path: readonly Vec3[];
  readonly sourceMetadata?: SolidSourceMetadata | undefined;
}

/** Planar 2D cross-section at elevation `z` for a multi-section loft. */
export interface LoftSection {
  readonly z: number;
  readonly polygon: readonly (readonly [number, number])[];
}

/** Multi-section lofted solid interpolating between planar Z sections. */
export interface LoftSolid {
  readonly kind: SolidKind.Loft;
  readonly name: string;
  readonly sections: readonly LoftSection[];
  readonly sourceMetadata?: SolidSourceMetadata | undefined;
}

/** Linear array pattern repeating a child solid along `axis`. */
export interface LinearPatternSolid {
  readonly kind: SolidKind.LinearPattern;
  readonly name: string;
  readonly child: Solid;
  readonly axis: Vec3;
  readonly spacing: number;
  readonly count: number;
  readonly sourceMetadata?: SolidSourceMetadata | undefined;
}

/** Circular polar pattern repeating a child solid around `axis`. */
export interface CircularPatternSolid {
  readonly kind: SolidKind.CircularPattern;
  readonly name: string;
  readonly child: Solid;
  readonly axis: Vec3;
  readonly count: number;
  readonly totalAngleDeg: number;
  readonly sourceMetadata?: SolidSourceMetadata | undefined;
}

/** Analytical mass, center of mass, and 3x3 inertia tensor computed from a closed solid. */
export interface AnalyticalMassProperties {
  readonly volume: number;
  readonly surfaceArea: number;
  readonly mass: number;
  readonly density: number;
  readonly centerOfMass: Vec3;
  readonly inertiaTensor: readonly [Vec3, Vec3, Vec3];
}

export type HoleKind = "simple" | "counterbore" | "countersink" | "tapped";

export interface HoleSolid {
  readonly kind: SolidKind.Hole;
  readonly name: string;
  readonly child: Solid;
  readonly holeKind: HoleKind;
  readonly position: Vec3;
  readonly axis: Vec3;
  readonly diameter: number;
  readonly depth: number;
  readonly cboreDiameter?: number | undefined;
  readonly cboreDepth?: number | undefined;
  readonly csinkAngleDeg?: number | undefined;
  readonly threadSpec?: string | undefined;
  readonly sourceMetadata?: SolidSourceMetadata | undefined;
}

export interface MirrorSolid {
  readonly kind: SolidKind.Mirror;
  readonly name: string;
  readonly child: Solid;
  readonly plane: "XY" | "XZ" | "YZ" | { readonly origin: Vec3; readonly normal: Vec3 };
  readonly merge?: boolean | undefined;
  readonly sourceMetadata?: SolidSourceMetadata | undefined;
}

export interface DraftSolid {
  readonly kind: SolidKind.Draft;
  readonly name: string;
  readonly child: Solid;
  readonly faces: readonly string[];
  readonly pullDirection: Vec3;
  readonly angleDeg: number;
  readonly sourceMetadata?: SolidSourceMetadata | undefined;
}

export interface SheetMetalBaseSolid {
  readonly kind: SolidKind.SheetMetalBase;
  readonly name: string;
  readonly width: number;
  readonly height: number;
  readonly thickness: number;
  readonly kFactor?: number | undefined;
  readonly sourceMetadata?: SolidSourceMetadata | undefined;
}

export interface SheetMetalFlangeSolid {
  readonly kind: SolidKind.SheetMetalFlange;
  readonly name: string;
  readonly child: Solid;
  readonly side: "north" | "south" | "east" | "west";
  readonly length: number;
  readonly angleDeg: number;
  readonly bendRadius: number;
  readonly thickness: number;
  readonly sourceMetadata?: SolidSourceMetadata | undefined;
}

export interface BoundarySurfaceSolid {
  readonly kind: SolidKind.BoundarySurface;
  readonly name: string;
  readonly uCurve0: readonly Vec3[];
  readonly uCurve1: readonly Vec3[];
  readonly vCurve0: readonly Vec3[];
  readonly vCurve1: readonly Vec3[];
  readonly sourceMetadata?: SolidSourceMetadata | undefined;
}

export interface ThickenSolid {
  readonly kind: SolidKind.Thicken;
  readonly name: string;
  readonly child: Solid;
  readonly thickness: number;
  readonly sourceMetadata?: SolidSourceMetadata | undefined;
}

/** A node in the constructive solid geometry tree. */
export type Solid =
  | BoxSolid
  | CylinderSolid
  | SphereSolid
  | TorusSolid
  | ExtrusionSolid
  | RevolveSolid
  | SweepSolid
  | LoftSolid
  | LinearPatternSolid
  | CircularPatternSolid
  | HoleSolid
  | MirrorSolid
  | DraftSolid
  | SheetMetalBaseSolid
  | SheetMetalFlangeSolid
  | BoundarySurfaceSolid
  | ThickenSolid
  | PolyhedronSolid
  | TransformSolid
  | BooleanSolid
  | TaggedPatchSolid
  | FilletSolid
  | ChamferSolid
  | ShellSolid
  | OffsetFaceSolid
  | DeleteFacesSolid;

// ── Assembly ─────────────────────────────────────────────────────────────

/** Supported kinematic joint categories connecting a child part to its parent in an assembly graph. */
export type AssemblyJointKind =
  "fixed" | "revolute" | "prismatic" | "cylindrical" | "spherical" | "swashplate" | "slider-crank";

/** Kinematic joint specification attaching a part to its parent link. */
export interface AssemblyJointDefinition {
  /** Joint degree-of-freedom category. */
  readonly kind: AssemblyJointKind;
  /** Local joint origin relative to the parent frame `[x, y, z]`. */
  readonly origin: Vec3;
  /** Primary joint axis (unit vector in parent frame). */
  readonly axis?: Vec3 | undefined;
  /** Optional lower/upper motion limits (radians for revolute, meters for prismatic). */
  readonly limits?: readonly [number, number] | undefined;
  /** Optional simulation variable or actuator channel driving this joint. */
  readonly channel?: string | undefined;
  /** Whether this joint supports runtime detach/reconnect topology transitions. */
  readonly detachable?: boolean | undefined;
}

/** Named logical subsystem grouping parts for isolation, ghost-shell inspection, and callouts. */
export interface SubsystemDefinition {
  /** Stable identifier (e.g. `"mantle"`, `"pump-core"`, `"arm-chains"`). */
  readonly id: string;
  /** Short numbered display code (e.g. `"01"`, `"04"`). */
  readonly code: string;
  /** Human-readable subsystem title (e.g. `"ARM CHAINS"`). */
  readonly label: string;
  /** Optional subtitle/stat line (e.g. `"202 LINKS · 489 WHEELS"`). */
  readonly subtitle?: string | undefined;
  /** Accent hex color for UI pills and callout pins. */
  readonly accentColor?: string | undefined;
  /** Preferred explosion vector for hierarchy-aware explode views. */
  readonly explodeAxis?: Vec3 | undefined;
  /** Marks outer enclosure shells that become translucent in Ghost-Shell mode. */
  readonly defaultGhostable?: boolean | undefined;
  /** Optional 3D anchor point in model space for subsystem callout labels. */
  readonly calloutAnchor?: Vec3 | undefined;
}

/** A single part entry in a multi-part CAD {@link Assembly}. */
export interface PartEntry {
  /** Root CSG solid for this part. */
  readonly solid: Solid;
  /** Optional material identifier (e.g., `'Aluminum 6061'`). */
  readonly material?: string | undefined;
  /** Optional RGB display color `[r, g, b]` in `[0, 1]`. */
  readonly color?: Vec3 | undefined;
  /** Optional axis-aligned bounding box in world coordinates. */
  readonly boundingBox?:
    | {
        min: [number, number, number];
        max: [number, number, number];
      }
    | undefined;
  /** Optional subsystem identifier for isolation, ghosting, and part-count summaries. */
  readonly subsystemId?: string | undefined;
  /** Optional parent solid name for hierarchical forward kinematics and explode views. */
  readonly parentName?: string | undefined;
  /** Optional kinematic joint connecting this part to `parentName`. */
  readonly joint?: AssemblyJointDefinition | undefined;
  /** Optional explicit unit vector controlling explode displacement direction. */
  readonly explodeDirection?: Vec3 | undefined;
}

/** Named collection of {@link PartEntry} solids forming a multi-part CAD assembly. */
export interface Assembly {
  /** Assembly display name. */
  readonly name: string;
  /** Ordered list of constituent parts. */
  readonly parts: readonly PartEntry[];
  /** Optional structured subsystem definitions for hierarchical inspection and isolation. */
  readonly subsystems?: readonly SubsystemDefinition[] | undefined;
}

/** Resolved node inside a topological {@link AssemblyGraph}. */
export interface AssemblyGraphNode {
  /** Index into `assembly.parts`. */
  readonly partIndex: number;
  /** Solid name (`part.solid.name`). */
  readonly name: string;
  /** Resolved subsystem ID (defaults to `"default"` if unspecified). */
  readonly subsystemId: string;
  /** Parent node index in `AssemblyGraph.nodes`, or `-1` for root parts. */
  readonly parentIndex: number;
  /** Child node indices in `AssemblyGraph.nodes`. */
  readonly childIndices: readonly number[];
  /** Tree depth (`0` for roots). */
  readonly depth: number;
  /** Optional joint specification attaching to `parentIndex`. */
  readonly joint?: AssemblyJointDefinition | undefined;
  /** Resolved unit explode direction vector. */
  readonly explodeDirection: Vec3;
}

/** Precomputed hierarchical scene graph and subsystem summary for a CAD {@link Assembly}. */
export interface AssemblyGraph {
  readonly assemblyName: string;
  readonly nodes: readonly AssemblyGraphNode[];
  /** Indices into `nodes` ordered parent-before-child for single-pass forward kinematics. */
  readonly topologicalOrder: readonly number[];
  readonly nameToNodeIndex: ReadonlyMap<string, number>;
  readonly subsystems: readonly (SubsystemDefinition & { readonly partCount: number })[];
}

// ── Parameter metadata ───────────────────────────────────────────────────

/** Declaration options for a tunable parametric CAD dimension. */
export interface ParamOptions {
  /** Default numeric value of the parameter. */
  default: number;
  /** Optional lower bound for slider/optimization exploration. */
  min?: number | undefined;
  /** Optional upper bound for slider/optimization exploration. */
  max?: number | undefined;
  /** Optional engineering unit string (e.g., `'mm'`, `'deg'`). */
  unit?: string | undefined;
}

/** Resolved runtime metadata and current value for a parametric CAD variable. */
export interface ParamMeta {
  /** Parameter identifier name. */
  readonly name: string;
  /** Default value specified at declaration. */
  readonly defaultValue: number;
  /** Minimum allowed value. */
  readonly min: number;
  /** Maximum allowed value. */
  readonly max: number;
  /** Physical unit string. */
  readonly unit: string;
  /** Active value used during the current evaluation pass. */
  readonly currentValue: number;
}
