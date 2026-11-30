// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import {
  box,
  chamfer,
  cylinder,
  fillet,
  intersect,
  linearExtrude,
  rotate,
  scale,
  sphere,
  subtract,
  tagPatch,
  torus,
  translate,
  union,
} from "../src/index.js";
import type { ManifoldSurfaceMesh } from "../src/manifold-worker.js";
import {
  CSGWorker,
  type OpenCascadeBooleanAlgo,
  type OpenCascadeInstance,
  type OpenCascadeLocation,
  type OpenCascadePoint,
  type OpenCascadeTriangle,
  type OpenCascadeTriangulation,
  type TopoDS_Shape,
} from "../src/worker.js";

// ── Mock OCCT Geometry & Allocation Tracker ─────────────────────────────

interface MockFaceSpec {
  readonly nodes: readonly [number, number, number][];
  readonly triangles: readonly [number, number, number][];
  readonly reversed: boolean;
  readonly locationOffset?: readonly [number, number, number];
}

interface MockShapeData {
  readonly kind: string;
  readonly faces: readonly MockFaceSpec[];
  readonly edgeCount: number;
  readonly transformMatrix: readonly number[]; // 16-element column-major
}

class AllocationTracker {
  readonly created = new Map<string, number>();
  readonly deleted = new Map<string, number>();
  readonly calls: string[] = [];

  recordCreate(kind: string): void {
    this.created.set(kind, (this.created.get(kind) ?? 0) + 1);
  }

  recordDelete(kind: string): void {
    this.deleted.set(kind, (this.deleted.get(kind) ?? 0) + 1);
  }

  recordCall(label: string): void {
    this.calls.push(label);
  }

  assertAllDeleted(kinds?: readonly string[]): void {
    const keys = kinds ?? Array.from(this.created.keys());
    for (const k of keys) {
      const c = this.created.get(k) ?? 0;
      const d = this.deleted.get(k) ?? 0;
      assert.equal(d, c, `Expected all ${k} instances (${c}) to be deleted, but ${d} were deleted`);
    }
  }
}

const IDENTITY_4X4: readonly number[] = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

function mulMat4(a: readonly number[], b: readonly number[]): number[] {
  const out = new Array<number>(16).fill(0);
  for (let col = 0; col < 4; col++) {
    for (let row = 0; row < 4; row++) {
      out[col * 4 + row] =
        (a[0 * 4 + row] ?? 0) * (b[col * 4 + 0] ?? 0) +
        (a[1 * 4 + row] ?? 0) * (b[col * 4 + 1] ?? 0) +
        (a[2 * 4 + row] ?? 0) * (b[col * 4 + 2] ?? 0) +
        (a[3 * 4 + row] ?? 0) * (b[col * 4 + 3] ?? 0);
    }
  }
  return out;
}

function applyMat4ToPoint(m: readonly number[], p: readonly [number, number, number]): [number, number, number] {
  return [
    (m[0] ?? 1) * p[0] + (m[4] ?? 0) * p[1] + (m[8] ?? 0) * p[2] + (m[12] ?? 0),
    (m[1] ?? 0) * p[0] + (m[5] ?? 1) * p[1] + (m[9] ?? 0) * p[2] + (m[13] ?? 0),
    (m[2] ?? 0) * p[0] + (m[6] ?? 0) * p[1] + (m[10] ?? 1) * p[2] + (m[14] ?? 0),
  ];
}

function makeUnitCubeFaces(w: number, h: number, d: number): MockFaceSpec[] {
  // Corner-based [0,w]x[0,h]x[0,d] to match OCCT BRepPrimAPI_MakeBox_1;
  // includes both FORWARD and REVERSED faces so orientation reversal is exercised.
  return [
    // +Z (z = d) FORWARD: CCW outward (+Z)
    {
      nodes: [
        [0, 0, d],
        [w, 0, d],
        [w, h, d],
        [0, h, d],
      ],
      triangles: [
        [1, 2, 3],
        [1, 3, 4],
      ],
      reversed: false,
    },
    // -Z (z = 0) REVERSED: nodes listed with +Z winding, reversed -> outward -Z
    {
      nodes: [
        [0, 0, 0],
        [w, 0, 0],
        [w, h, 0],
        [0, h, 0],
      ],
      triangles: [
        [1, 2, 3],
        [1, 3, 4],
      ],
      reversed: true,
    },
    // +X (x = w) FORWARD
    {
      nodes: [
        [w, 0, 0],
        [w, h, 0],
        [w, h, d],
        [w, 0, d],
      ],
      triangles: [
        [1, 2, 3],
        [1, 3, 4],
      ],
      reversed: false,
    },
    // -X (x = 0) REVERSED
    {
      nodes: [
        [0, 0, 0],
        [0, h, 0],
        [0, h, d],
        [0, 0, d],
      ],
      triangles: [
        [1, 2, 3],
        [1, 3, 4],
      ],
      reversed: true,
    },
    // +Y (y = h) REVERSED (winding in nodes has -Y normal, reversed -> +Y)
    {
      nodes: [
        [0, h, 0],
        [w, h, 0],
        [w, h, d],
        [0, h, d],
      ],
      triangles: [
        [1, 2, 3],
        [1, 3, 4],
      ],
      reversed: true,
    },
    // -Y (y = 0) FORWARD (winding in nodes has -Y normal)
    {
      nodes: [
        [0, 0, 0],
        [w, 0, 0],
        [w, 0, d],
        [0, 0, d],
      ],
      triangles: [
        [1, 2, 3],
        [1, 3, 4],
      ],
      reversed: false,
    },
  ];
}

function makeOctahedronFaces(r: number): MockFaceSpec[] {
  const px: [number, number, number] = [r, 0, 0];
  const nx: [number, number, number] = [-r, 0, 0];
  const py: [number, number, number] = [0, r, 0];
  const ny: [number, number, number] = [0, -r, 0];
  const pz: [number, number, number] = [0, 0, r];
  const nz: [number, number, number] = [0, 0, -r];
  return [
    { nodes: [pz, px, py], triangles: [[1, 2, 3]], reversed: false },
    { nodes: [pz, py, nx], triangles: [[1, 2, 3]], reversed: false },
    { nodes: [pz, nx, ny], triangles: [[1, 2, 3]], reversed: false },
    { nodes: [pz, ny, px], triangles: [[1, 2, 3]], reversed: false },
    { nodes: [nz, py, px], triangles: [[1, 2, 3]], reversed: false },
    { nodes: [nz, nx, py], triangles: [[1, 2, 3]], reversed: false },
    { nodes: [nz, ny, nx], triangles: [[1, 2, 3]], reversed: false },
    { nodes: [nz, px, ny], triangles: [[1, 2, 3]], reversed: false },
  ];
}

function createMockOpenCascade(options?: { failBoolean?: boolean; failBlend?: boolean }): {
  oc: OpenCascadeInstance;
  tracker: AllocationTracker;
} {
  const tracker = new AllocationTracker();
  const SHAPE_ENUM = {
    TopAbs_FACE: Symbol("TopAbs_FACE"),
    TopAbs_EDGE: Symbol("TopAbs_EDGE"),
    TopAbs_SOLID: Symbol("TopAbs_SOLID"),
    TopAbs_SHAPE: Symbol("TopAbs_SHAPE"),
  };
  const ORIENTATION_ENUM = {
    TopAbs_FORWARD: Symbol("TopAbs_FORWARD"),
    TopAbs_REVERSED: Symbol("TopAbs_REVERSED"),
  };
  const FILLET_SHAPE_ENUM = {
    ChFi3d_Rational: Symbol("ChFi3d_Rational"),
  };

  interface MockShape extends TopoDS_Shape {
    readonly __data: MockShapeData;
    readonly __faceSpec?: MockFaceSpec | undefined;
    readonly __kind: string;
    deleted: boolean;
  }

  function createShape(data: MockShapeData, kind = "TopoDS_Shape", faceSpec?: MockFaceSpec): MockShape {
    tracker.recordCreate(kind);
    const shape: MockShape = {
      __data: data,
      __faceSpec: faceSpec,
      __kind: kind,
      deleted: false,
      Orientation_1: () => (faceSpec?.reversed ? ORIENTATION_ENUM.TopAbs_REVERSED : ORIENTATION_ENUM.TopAbs_FORWARD),
      delete: () => {
        if (!shape.deleted) {
          shape.deleted = true;
          tracker.recordDelete(kind);
        }
      },
    };
    return shape;
  }

  function createPoint(x: number, y: number, z: number, kind = "gp_Pnt"): OpenCascadePoint {
    tracker.recordCreate(kind);
    let deleted = false;
    return {
      X: () => x,
      Y: () => y,
      Z: () => z,
      Transformed: (trsf: unknown) => {
        const mat = Array.isArray(trsf) ? (trsf as number[]) : IDENTITY_4X4;
        const [tx, ty, tz] = applyMat4ToPoint(mat, [x, y, z]);
        return createPoint(tx, ty, tz, "gp_Pnt_Transformed");
      },
      delete: () => {
        if (!deleted) {
          deleted = true;
          tracker.recordDelete(kind);
        }
      },
    };
  }

  function makeBooleanAlgo(opName: string, s1: TopoDS_Shape, s2: TopoDS_Shape): OpenCascadeBooleanAlgo {
    tracker.recordCreate(opName);
    tracker.recordCall(opName);
    let built = false;
    let deleted = false;
    const m1 = s1 as MockShape;
    const m2 = s2 as MockShape;
    return {
      Build: () => {
        built = true;
      },
      IsDone: () => built && !options?.failBoolean,
      Shape: () =>
        createShape({
          kind: opName,
          faces: [...m1.__data.faces, ...m2.__data.faces],
          edgeCount: m1.__data.edgeCount + m2.__data.edgeCount,
          transformMatrix: IDENTITY_4X4,
        }),
      delete: () => {
        if (!deleted) {
          deleted = true;
          tracker.recordDelete(opName);
        }
      },
    };
  }

  const oc: OpenCascadeInstance = {
    BRepPrimAPI_MakeBox_1: class {
      private deleted = false;
      private readonly w: number;
      private readonly h: number;
      private readonly d: number;
      constructor(width = 1, length = 1, height = 1) {
        tracker.recordCreate("BRepPrimAPI_MakeBox_1");
        tracker.recordCall(`MakeBox(${width},${length},${height})`);
        this.w = width;
        this.h = length;
        this.d = height;
      }
      Solid(): TopoDS_Shape {
        return createShape({
          kind: "Box",
          faces: makeUnitCubeFaces(this.w, this.h, this.d),
          edgeCount: 12,
          transformMatrix: IDENTITY_4X4,
        });
      }
      delete(): void {
        if (!this.deleted) {
          this.deleted = true;
          tracker.recordDelete("BRepPrimAPI_MakeBox_1");
        }
      }
    },

    BRepPrimAPI_MakeCylinder_1: class {
      private deleted = false;
      private readonly r: number;
      private readonly h: number;
      constructor(radius: number, height = 1) {
        tracker.recordCreate("BRepPrimAPI_MakeCylinder_1");
        tracker.recordCall(`MakeCylinder(${radius},${height})`);
        this.r = radius;
        this.h = height;
      }
      Solid(): TopoDS_Shape {
        return createShape({
          kind: "Cylinder",
          faces: makeUnitCubeFaces(this.r * 2, this.r * 2, this.h).map((f) => ({
            ...f,
            locationOffset: [-this.r, -this.r, 0] as const,
          })),
          edgeCount: 3,
          transformMatrix: IDENTITY_4X4,
        });
      }
      delete(): void {
        if (!this.deleted) {
          this.deleted = true;
          tracker.recordDelete("BRepPrimAPI_MakeCylinder_1");
        }
      }
    },

    BRepPrimAPI_MakeCone_1: class {
      private deleted = false;
      private readonly r1: number;
      private readonly r2: number;
      private readonly h: number;
      constructor(r1: number, r2: number, height: number) {
        tracker.recordCreate("BRepPrimAPI_MakeCone_1");
        tracker.recordCall(`MakeCone(${r1},${r2},${height})`);
        this.r1 = r1;
        this.r2 = r2;
        this.h = height;
      }
      Solid(): TopoDS_Shape {
        const r = Math.max(this.r1, this.r2, 0.5);
        return createShape({
          kind: "Cone",
          faces: makeUnitCubeFaces(r * 2, r * 2, this.h),
          edgeCount: 3,
          transformMatrix: IDENTITY_4X4,
        });
      }
      delete(): void {
        if (!this.deleted) {
          this.deleted = true;
          tracker.recordDelete("BRepPrimAPI_MakeCone_1");
        }
      }
    },

    BRepPrimAPI_MakeSphere_1: class {
      private deleted = false;
      private readonly r: number;
      constructor(radius: number) {
        tracker.recordCreate("BRepPrimAPI_MakeSphere_1");
        tracker.recordCall(`MakeSphere(${radius})`);
        this.r = radius;
      }
      Solid(): TopoDS_Shape {
        return createShape({
          kind: "Sphere",
          faces: makeOctahedronFaces(this.r),
          edgeCount: 2,
          transformMatrix: IDENTITY_4X4,
        });
      }
      delete(): void {
        if (!this.deleted) {
          this.deleted = true;
          tracker.recordDelete("BRepPrimAPI_MakeSphere_1");
        }
      }
    },

    BRepPrimAPI_MakeTorus_1: class {
      private deleted = false;
      private readonly major: number;
      private readonly minor: number;
      constructor(majorRadius: number, minorRadius: number) {
        tracker.recordCreate("BRepPrimAPI_MakeTorus_1");
        tracker.recordCall(`MakeTorus(${majorRadius},${minorRadius})`);
        this.major = majorRadius;
        this.minor = minorRadius;
      }
      Solid(): TopoDS_Shape {
        return createShape({
          kind: "Torus",
          faces: makeOctahedronFaces(this.major + this.minor),
          edgeCount: 2,
          transformMatrix: IDENTITY_4X4,
        });
      }
      delete(): void {
        if (!this.deleted) {
          this.deleted = true;
          tracker.recordDelete("BRepPrimAPI_MakeTorus_1");
        }
      }
    },

    BRepAlgoAPI_Cut_3: class {
      private readonly inner: OpenCascadeBooleanAlgo;
      constructor(s1: TopoDS_Shape, s2: TopoDS_Shape) {
        this.inner = makeBooleanAlgo("BRepAlgoAPI_Cut_3", s1, s2);
      }
      Build() {
        this.inner.Build();
      }
      IsDone() {
        return this.inner.IsDone();
      }
      Shape() {
        return this.inner.Shape();
      }
      delete() {
        this.inner.delete();
      }
    },

    BRepAlgoAPI_Fuse_3: class {
      private readonly inner: OpenCascadeBooleanAlgo;
      constructor(s1: TopoDS_Shape, s2: TopoDS_Shape) {
        this.inner = makeBooleanAlgo("BRepAlgoAPI_Fuse_3", s1, s2);
      }
      Build() {
        this.inner.Build();
      }
      IsDone() {
        return this.inner.IsDone();
      }
      Shape() {
        return this.inner.Shape();
      }
      delete() {
        this.inner.delete();
      }
    },

    BRepAlgoAPI_Common_3: class {
      private readonly inner: OpenCascadeBooleanAlgo;
      constructor(s1: TopoDS_Shape, s2: TopoDS_Shape) {
        this.inner = makeBooleanAlgo("BRepAlgoAPI_Common_3", s1, s2);
      }
      Build() {
        this.inner.Build();
      }
      IsDone() {
        return this.inner.IsDone();
      }
      Shape() {
        return this.inner.Shape();
      }
      delete() {
        this.inner.delete();
      }
    },

    ChFi3d_FilletShape: FILLET_SHAPE_ENUM,

    BRepFilletAPI_MakeFillet: class {
      private deleted = false;
      private built = false;
      private addedEdges = 0;
      private readonly child: MockShape;
      constructor(shape: TopoDS_Shape, _filletShape?: unknown) {
        tracker.recordCreate("BRepFilletAPI_MakeFillet");
        tracker.recordCall("MakeFillet");
        this.child = shape as MockShape;
      }
      Add_2(radius: number, _edge: TopoDS_Shape): void {
        this.addedEdges++;
        tracker.recordCall(`FilletAdd(${radius})`);
      }
      Build(): void {
        this.built = true;
      }
      IsDone(): boolean {
        return this.built && !options?.failBlend && this.addedEdges > 0;
      }
      Shape(): TopoDS_Shape {
        return createShape({
          kind: "Fillet",
          faces: this.child.__data.faces,
          edgeCount: this.child.__data.edgeCount,
          transformMatrix: this.child.__data.transformMatrix,
        });
      }
      delete(): void {
        if (!this.deleted) {
          this.deleted = true;
          tracker.recordDelete("BRepFilletAPI_MakeFillet");
        }
      }
    },

    BRepFilletAPI_MakeChamfer: class {
      private deleted = false;
      private built = false;
      private addedEdges = 0;
      private readonly child: MockShape;
      constructor(shape: TopoDS_Shape) {
        tracker.recordCreate("BRepFilletAPI_MakeChamfer");
        tracker.recordCall("MakeChamfer");
        this.child = shape as MockShape;
      }
      Add_2(distance: number, _edge: TopoDS_Shape): void {
        this.addedEdges++;
        tracker.recordCall(`ChamferAdd(${distance})`);
      }
      Build(): void {
        this.built = true;
      }
      IsDone(): boolean {
        return this.built && !options?.failBlend && this.addedEdges > 0;
      }
      Shape(): TopoDS_Shape {
        return createShape({
          kind: "Chamfer",
          faces: this.child.__data.faces,
          edgeCount: this.child.__data.edgeCount,
          transformMatrix: this.child.__data.transformMatrix,
        });
      }
      delete(): void {
        if (!this.deleted) {
          this.deleted = true;
          tracker.recordDelete("BRepFilletAPI_MakeChamfer");
        }
      }
    },

    BRepMesh_IncrementalMesh_2: class {
      private deleted = false;
      constructor(
        _shape: TopoDS_Shape,
        linDeflection: number,
        _isRelative: boolean,
        angDeflection: number,
        _isInParallel: boolean,
      ) {
        tracker.recordCreate("BRepMesh_IncrementalMesh_2");
        tracker.recordCall(`IncrementalMesh(${linDeflection},${angDeflection})`);
      }
      Perform(): void {
        tracker.recordCall("IncrementalMesh.Perform");
      }
      delete(): void {
        if (!this.deleted) {
          this.deleted = true;
          tracker.recordDelete("BRepMesh_IncrementalMesh_2");
        }
      }
    },

    TopExp_Explorer_2: class {
      private deleted = false;
      private index = 0;
      private readonly items: MockShape[];
      constructor(shape: TopoDS_Shape, toFind: unknown, _toAvoid: unknown) {
        tracker.recordCreate("TopExp_Explorer_2");
        const m = shape as MockShape;
        if (toFind === SHAPE_ENUM.TopAbs_FACE) {
          this.items = m.__data.faces.map((f) => createShape(m.__data, "ExplorerFace", f));
        } else if (toFind === SHAPE_ENUM.TopAbs_EDGE) {
          this.items = Array.from({ length: m.__data.edgeCount }, () => createShape(m.__data, "ExplorerEdge"));
        } else {
          this.items = [];
        }
      }
      More(): boolean {
        return this.index < this.items.length;
      }
      Current(): TopoDS_Shape {
        return this.items[this.index]!;
      }
      Next(): void {
        this.index++;
      }
      delete(): void {
        if (!this.deleted) {
          this.deleted = true;
          for (const item of this.items) {
            item.delete?.();
          }
          tracker.recordDelete("TopExp_Explorer_2");
        }
      }
    },

    TopAbs_ShapeEnum: SHAPE_ENUM,
    TopAbs_Orientation: ORIENTATION_ENUM,

    TopoDS: {
      Face_1: (shape: TopoDS_Shape) => {
        const m = shape as MockShape;
        const face = createShape(m.__data, "TopoDS_Face", m.__faceSpec);
        return face as TopoDS_Shape & { delete(): void };
      },
      Edge_1: (shape: TopoDS_Shape) => {
        const m = shape as MockShape;
        return createShape(m.__data, "TopoDS_Edge");
      },
    },

    TopLoc_Location_1: class {
      private deleted = false;
      public matrix: number[] = [...IDENTITY_4X4];
      constructor() {
        tracker.recordCreate("TopLoc_Location_1");
      }
      IsIdentity(): boolean {
        return this.matrix.every((v, i) => Math.abs(v - (IDENTITY_4X4[i] ?? 0)) < 1e-12);
      }
      Transformation(): unknown {
        const trsf = [...this.matrix] as number[] & { delete?: () => void };
        tracker.recordCreate("LocationTransformation");
        let tDeleted = false;
        trsf.delete = () => {
          if (!tDeleted) {
            tDeleted = true;
            tracker.recordDelete("LocationTransformation");
          }
        };
        return trsf;
      }
      delete(): void {
        if (!this.deleted) {
          this.deleted = true;
          tracker.recordDelete("TopLoc_Location_1");
        }
      }
    },

    BRep_Tool: {
      Triangulation: (face: TopoDS_Shape, location: OpenCascadeLocation) => {
        const m = face as MockShape;
        const spec = m.__faceSpec;
        const shapeMatrix = m.__data.transformMatrix;
        const locOff = spec?.locationOffset ?? [0, 0, 0];
        const locMatrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, locOff[0], locOff[1], locOff[2], 1];
        (location as unknown as { matrix: number[] }).matrix = mulMat4(shapeMatrix, locMatrix);

        tracker.recordCreate("Handle_Poly_Triangulation");
        let hDeleted = false;
        return {
          IsNull: () => !spec,
          get: (): OpenCascadeTriangulation => ({
            NbNodes: () => spec?.nodes.length ?? 0,
            NbTriangles: () => spec?.triangles.length ?? 0,
            Node: (idx: number) => {
              const p = spec!.nodes[idx - 1]!;
              return createPoint(p[0], p[1], p[2], "Poly_Node");
            },
            Triangle: (idx: number): OpenCascadeTriangle => {
              const t = spec!.triangles[idx - 1]!;
              tracker.recordCreate("Poly_Triangle");
              let tDeleted = false;
              return {
                Value: (k: number) => t[k - 1]!,
                delete: () => {
                  if (!tDeleted) {
                    tDeleted = true;
                    tracker.recordDelete("Poly_Triangle");
                  }
                },
              };
            },
          }),
          delete: () => {
            if (!hDeleted) {
              hDeleted = true;
              tracker.recordDelete("Handle_Poly_Triangulation");
            }
          },
        };
      },
    },

    gp_Vec_4: class {
      private deleted = false;
      readonly x: number;
      readonly y: number;
      readonly z: number;
      constructor(x: number, y: number, z: number) {
        tracker.recordCreate("gp_Vec_4");
        this.x = x;
        this.y = y;
        this.z = z;
      }
      delete(): void {
        if (!this.deleted) {
          this.deleted = true;
          tracker.recordDelete("gp_Vec_4");
        }
      }
    },

    gp_Pnt_3: class {
      private deleted = false;
      readonly x: number;
      readonly y: number;
      readonly z: number;
      constructor(x: number, y: number, z: number) {
        tracker.recordCreate("gp_Pnt_3");
        this.x = x;
        this.y = y;
        this.z = z;
      }
      delete(): void {
        if (!this.deleted) {
          this.deleted = true;
          tracker.recordDelete("gp_Pnt_3");
        }
      }
    },

    gp_Dir_4: class {
      private deleted = false;
      readonly x: number;
      readonly y: number;
      readonly z: number;
      constructor(x: number, y: number, z: number) {
        tracker.recordCreate("gp_Dir_4");
        const len = Math.hypot(x, y, z) || 1;
        this.x = x / len;
        this.y = y / len;
        this.z = z / len;
      }
      delete(): void {
        if (!this.deleted) {
          this.deleted = true;
          tracker.recordDelete("gp_Dir_4");
        }
      }
    },

    gp_Ax1_2: class {
      private deleted = false;
      readonly origin: unknown;
      readonly dir: { x: number; y: number; z: number };
      constructor(origin: unknown, dir: unknown) {
        tracker.recordCreate("gp_Ax1_2");
        this.origin = origin;
        this.dir = dir as { x: number; y: number; z: number };
      }
      delete(): void {
        if (!this.deleted) {
          this.deleted = true;
          tracker.recordDelete("gp_Ax1_2");
        }
      }
    },

    gp_Trsf_1: class {
      private deleted = false;
      public matrix: number[] = [...IDENTITY_4X4];
      constructor() {
        tracker.recordCreate("gp_Trsf_1");
      }
      SetTranslation_1(vec: unknown): void {
        const v = vec as { x: number; y: number; z: number };
        tracker.recordCall(`SetTranslation(${v.x},${v.y},${v.z})`);
        this.matrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, v.x, v.y, v.z, 1];
      }
      SetRotation_1(ax1: unknown, angle: number): void {
        const a = ax1 as { dir: { x: number; y: number; z: number } };
        const { x, y, z } = a.dir;
        tracker.recordCall(`SetRotation(${x.toFixed(3)},${y.toFixed(3)},${z.toFixed(3)},${angle.toFixed(4)})`);
        const c = Math.cos(angle);
        const s = Math.sin(angle);
        const t = 1 - c;
        this.matrix = [
          t * x * x + c,
          t * x * y + s * z,
          t * x * z - s * y,
          0,
          t * x * y - s * z,
          t * y * y + c,
          t * y * z + s * x,
          0,
          t * x * z + s * y,
          t * y * z - s * x,
          t * z * z + c,
          0,
          0,
          0,
          0,
          1,
        ];
      }
      SetScale(_pnt: unknown, s: number): void {
        tracker.recordCall(`SetScale(${s})`);
        this.matrix = [s, 0, 0, 0, 0, s, 0, 0, 0, 0, s, 0, 0, 0, 0, 1];
      }
      SetValues(
        a11: number,
        a12: number,
        a13: number,
        a14: number,
        a21: number,
        a22: number,
        a23: number,
        a24: number,
        a31: number,
        a32: number,
        a33: number,
        a34: number,
      ): void {
        tracker.recordCall("SetValues");
        this.matrix = [a11, a21, a31, 0, a12, a22, a32, 0, a13, a23, a33, 0, a14, a24, a34, 1];
      }
      delete(): void {
        if (!this.deleted) {
          this.deleted = true;
          tracker.recordDelete("gp_Trsf_1");
        }
      }
    },

    gp_GTrsf_1: class {
      private deleted = false;
      public matrix: number[] = [...IDENTITY_4X4];
      constructor() {
        tracker.recordCreate("gp_GTrsf_1");
        tracker.recordCall("gp_GTrsf_1");
      }
      SetValue(row: number, col: number, value: number): void {
        // 1-based row (1..3), col (1..4) -> column-major index (col-1)*4 + (row-1)
        this.matrix[(col - 1) * 4 + (row - 1)] = value;
      }
      delete(): void {
        if (!this.deleted) {
          this.deleted = true;
          tracker.recordDelete("gp_GTrsf_1");
        }
      }
    },

    BRepBuilderAPI_Transform_2: class {
      private deleted = false;
      private readonly child: MockShape;
      private readonly mat: number[];
      constructor(shape: TopoDS_Shape, trsf: unknown, _copy: boolean) {
        tracker.recordCreate("BRepBuilderAPI_Transform_2");
        tracker.recordCall("BRepBuilderAPI_Transform_2");
        this.child = shape as MockShape;
        this.mat = (trsf as { matrix: number[] }).matrix;
      }
      IsDone(): boolean {
        return true;
      }
      Shape(): TopoDS_Shape {
        return createShape({
          kind: `${this.child.__data.kind}_Transformed`,
          faces: this.child.__data.faces,
          edgeCount: this.child.__data.edgeCount,
          transformMatrix: mulMat4(this.mat, this.child.__data.transformMatrix),
        });
      }
      delete(): void {
        if (!this.deleted) {
          this.deleted = true;
          tracker.recordDelete("BRepBuilderAPI_Transform_2");
        }
      }
    },

    BRepBuilderAPI_GTransform_2: class {
      private deleted = false;
      private readonly child: MockShape;
      private readonly mat: number[];
      constructor(shape: TopoDS_Shape, trsf: unknown, _copy: boolean) {
        tracker.recordCreate("BRepBuilderAPI_GTransform_2");
        tracker.recordCall("BRepBuilderAPI_GTransform_2");
        this.child = shape as MockShape;
        this.mat = (trsf as { matrix: number[] }).matrix;
      }
      IsDone(): boolean {
        return true;
      }
      Shape(): TopoDS_Shape {
        return createShape({
          kind: `${this.child.__data.kind}_GTransformed`,
          faces: this.child.__data.faces,
          edgeCount: this.child.__data.edgeCount,
          transformMatrix: mulMat4(this.mat, this.child.__data.transformMatrix),
        });
      }
      delete(): void {
        if (!this.deleted) {
          this.deleted = true;
          tracker.recordDelete("BRepBuilderAPI_GTransform_2");
        }
      }
    },
  };

  return { oc, tracker };
}

function assertValidMesh(mesh: ManifoldSurfaceMesh): void {
  assert.ok(mesh.vertices instanceof Float32Array, "vertices must be Float32Array");
  assert.ok(mesh.normals instanceof Float32Array, "normals must be Float32Array");
  assert.ok(mesh.indices instanceof Uint32Array, "indices must be Uint32Array");
  assert.ok(mesh.faceTagIndices instanceof Uint32Array, "faceTagIndices must be Uint32Array");
  assert.ok(Array.isArray(mesh.tags), "tags must be an array");

  assert.ok(mesh.vertices.length > 0, "mesh must contain vertices");
  assert.equal(mesh.vertices.length % 3, 0, "vertices length must be divisible by 3");
  assert.equal(mesh.normals.length, mesh.vertices.length, "normals length must equal vertices length");
  assert.ok(mesh.indices.length > 0, "mesh must contain triangles");
  assert.equal(mesh.indices.length % 3, 0, "indices length must be divisible by 3");
  assert.equal(mesh.faceTagIndices.length, mesh.indices.length / 3, "faceTagIndices must match triangle count");

  const vertexCount = mesh.vertices.length / 3;
  for (let i = 0; i < mesh.indices.length; i++) {
    assert.ok(mesh.indices[i]! < vertexCount, `index ${mesh.indices[i]} out of bounds (${vertexCount})`);
  }
  for (let i = 0; i < mesh.normals.length; i += 3) {
    const len = Math.hypot(mesh.normals[i]!, mesh.normals[i + 1]!, mesh.normals[i + 2]!);
    assert.ok(Math.abs(len - 1) < 1e-4, `expected unit normal, got length ${len}`);
  }
}

function computeBoundingBox(mesh: ManifoldSurfaceMesh): {
  min: [number, number, number];
  max: [number, number, number];
} {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < mesh.vertices.length; i += 3) {
    const x = mesh.vertices[i]!;
    const y = mesh.vertices[i + 1]!;
    const z = mesh.vertices[i + 2]!;
    if (x < min[0]) min[0] = x;
    if (y < min[1]) min[1] = y;
    if (z < min[2]) min[2] = z;
    if (x > max[0]) max[0] = x;
    if (y > max[1]) max[1] = y;
    if (z > max[2]) max[2] = z;
  }
  return { min, max };
}

// ── Test Suite ──────────────────────────────────────────────────────────

describe("@modelscript/cad CSGWorker OCCT B-Rep Kernel", () => {
  let worker: CSGWorker;
  let tracker: AllocationTracker;

  beforeEach(() => {
    const mock = createMockOpenCascade();
    worker = new CSGWorker(mock.oc);
    tracker = mock.tracker;
  });

  it("throws clear descriptive errors when uninitialized or given an unsupported solid variant", () => {
    const uninitialized = new CSGWorker();
    const b = box({ width: 2, height: 2, depth: 2 });
    assert.throws(() => uninitialized.evaluateSolidBRep(b), /not initialized/i);
    assert.throws(() => uninitialized.tessellateShapeToMesh({}), /not initialized/i);

    const extrusion = linearExtrude(
      [
        [0, 0],
        [4, 0],
        [4, 4],
        [0, 4],
      ],
      5,
    );
    assert.throws(() => worker.evaluateSolidBRep(extrusion), /Unsupported solid variant 'extrusion'/i);
  });

  it("evaluates and tessellates Box centered at origin with outward normals on FORWARD and REVERSED faces", () => {
    const b = box({ width: 4, height: 6, depth: 10, name: "CenteredBox" });
    const shape = worker.evaluateSolidBRep(b);
    const mesh = worker.tessellateShapeToMesh(shape, 0.05, 0.35);
    shape.delete?.();

    assertValidMesh(mesh);
    assert.equal(mesh.indices.length / 3, 12);

    const bb = computeBoundingBox(mesh);
    assert.deepEqual(bb.min, [-2, -3, -5]);
    assert.deepEqual(bb.max, [2, 3, 5]);

    // Verify outward normals on all triangles (dot(centroid, normal) > 0 for centered box)
    for (let t = 0; t < mesh.indices.length; t += 3) {
      const i0 = mesh.indices[t]! * 3;
      const cx =
        (mesh.vertices[i0]! + mesh.vertices[mesh.indices[t + 1]! * 3]! + mesh.vertices[mesh.indices[t + 2]! * 3]!) / 3;
      const cy =
        (mesh.vertices[i0 + 1]! +
          mesh.vertices[mesh.indices[t + 1]! * 3 + 1]! +
          mesh.vertices[mesh.indices[t + 2]! * 3 + 1]!) /
        3;
      const cz =
        (mesh.vertices[i0 + 2]! +
          mesh.vertices[mesh.indices[t + 1]! * 3 + 2]! +
          mesh.vertices[mesh.indices[t + 2]! * 3 + 2]!) /
        3;
      const dot = cx * mesh.normals[i0]! + cy * mesh.normals[i0 + 1]! + cz * mesh.normals[i0 + 2]!;
      assert.ok(dot > 0, `Expected outward normal on box face, got dot=${dot}`);
    }

    assert.ok(tracker.calls.includes("MakeBox(4,6,10)"));
    assert.ok(tracker.calls.includes("IncrementalMesh(0.05,0.35)"));
    tracker.assertAllDeleted();
  });

  it("evaluates and tessellates Cylinder, Cone, Sphere, and Torus primitives", async () => {
    const cylMesh = await worker.evaluateSolidToMesh(cylinder({ radius: 3, height: 8 }));
    assertValidMesh(cylMesh);
    assert.ok(tracker.calls.includes("MakeCylinder(3,8)"));
    const cylBb = computeBoundingBox(cylMesh);
    assert.deepEqual(cylBb.min, [-3, -3, -4]);
    assert.deepEqual(cylBb.max, [3, 3, 4]);
    tracker.assertAllDeleted();

    const coneMesh = await worker.evaluateSolidToMesh(
      cylinder({ radius: 5, radiusBottom: 5, radiusTop: 2, height: 10 }),
    );
    assertValidMesh(coneMesh);
    assert.ok(tracker.calls.includes("MakeCone(5,2,10)"));
    tracker.assertAllDeleted();

    const sphereMesh = await worker.evaluateSolidToMesh(sphere({ radius: 7 }));
    assertValidMesh(sphereMesh);
    assert.ok(tracker.calls.includes("MakeSphere(7)"));
    const sphBb = computeBoundingBox(sphereMesh);
    assert.deepEqual(sphBb.min, [-7, -7, -7]);
    assert.deepEqual(sphBb.max, [7, 7, 7]);
    tracker.assertAllDeleted();

    const torusMesh = await worker.evaluateSolidToMesh(torus({ major: 10, minor: 2 }));
    assertValidMesh(torusMesh);
    assert.ok(tracker.calls.includes("MakeTorus(10,2)"));
    tracker.assertAllDeleted();
  });

  it("evaluates Union, Subtract, and Intersect booleans and deletes all intermediate builders and shapes", async () => {
    const a = box({ width: 4, height: 4, depth: 4 });
    const b = sphere({ radius: 3 });

    const unionMesh = await worker.evaluateSolidToMesh(union(a, b));
    assertValidMesh(unionMesh);
    assert.ok(tracker.calls.includes("BRepAlgoAPI_Fuse_3"));
    tracker.assertAllDeleted();

    const cutMesh = await worker.evaluateSolidToMesh(subtract(a, b));
    assertValidMesh(cutMesh);
    assert.ok(tracker.calls.includes("BRepAlgoAPI_Cut_3"));
    tracker.assertAllDeleted();

    const commonMesh = await worker.evaluateSolidToMesh(intersect(a, b));
    assertValidMesh(commonMesh);
    assert.ok(tracker.calls.includes("BRepAlgoAPI_Common_3"));
    tracker.assertAllDeleted();
  });

  it("cleans up builders and child shapes when a boolean operation fails", () => {
    const failing = createMockOpenCascade({ failBoolean: true });
    const failingWorker = new CSGWorker(failing.oc);
    assert.throws(
      () => failingWorker.evaluateSolidBRep(union(box({ width: 2, height: 2, depth: 2 }), sphere({ radius: 1 }))),
      /boolean union failed/i,
    );
    failing.tracker.assertAllDeleted();
  });

  it("evaluates Translate, Rotate, uniform Scale, non-uniform Scale (GTransform), and composed Transform", async () => {
    const base = box({ width: 2, height: 2, depth: 2 });

    // Translate
    const tMesh = await worker.evaluateSolidToMesh(translate(base, [10, 20, 30]));
    assertValidMesh(tMesh);
    assert.ok(tracker.calls.includes("SetTranslation(10,20,30)"));
    const tBb = computeBoundingBox(tMesh);
    assert.deepEqual(tBb.min, [9, 19, 29]);
    assert.deepEqual(tBb.max, [11, 21, 31]);
    tracker.assertAllDeleted();

    // Rotate 90 deg around Z
    const rMesh = await worker.evaluateSolidToMesh(
      rotate(translate(box({ width: 2, height: 2, depth: 2 }), [5, 0, 0]), [0, 0, 1], 90),
    );
    assertValidMesh(rMesh);
    assert.ok(tracker.calls.includes("SetValues"));
    const rBb = computeBoundingBox(rMesh);
    assert.ok(Math.abs(rBb.min[0] - -1) < 1e-4 && Math.abs(rBb.max[0] - 1) < 1e-4);
    assert.ok(Math.abs(rBb.min[1] - 4) < 1e-4 && Math.abs(rBb.max[1] - 6) < 1e-4);
    tracker.assertAllDeleted();

    // Pure Rotate (SetRotation_1)
    const pureRotMesh = await worker.evaluateSolidToMesh(rotate(base, [0, 0, 1], 90));
    assertValidMesh(pureRotMesh);
    assert.ok(tracker.calls.some((c) => c.startsWith("SetRotation(")));
    tracker.assertAllDeleted();

    // Uniform Scale (SetScale)
    const uScaleMesh = await worker.evaluateSolidToMesh(scale(base, 3));
    assertValidMesh(uScaleMesh);
    assert.ok(tracker.calls.includes("SetScale(3)"));
    const uBb = computeBoundingBox(uScaleMesh);
    assert.deepEqual(uBb.min, [-3, -3, -3]);
    assert.deepEqual(uBb.max, [3, 3, 3]);
    tracker.assertAllDeleted();

    // Non-uniform Scale (gp_GTrsf_1 + BRepBuilderAPI_GTransform_2)
    const nuScaleMesh = await worker.evaluateSolidToMesh(scale(base, [2, 0.5, 4]));
    assertValidMesh(nuScaleMesh);
    assert.ok(tracker.calls.includes("BRepBuilderAPI_GTransform_2"));
    const nuBb = computeBoundingBox(nuScaleMesh);
    assert.deepEqual(nuBb.min, [-2, -0.5, -4]);
    assert.deepEqual(nuBb.max, [2, 0.5, 4]);
    tracker.assertAllDeleted();
  });

  it("evaluates Fillet and Chamfer via TopExp_Explorer_2 edge iteration and deletes all intermediates", async () => {
    const base = tagPatch(box({ width: 6, height: 6, depth: 6 }), {
      portName: "mount",
      portType: "mechanical_flange",
    });

    const filletedMesh = await worker.evaluateSolidToMesh(fillet(base, 0.75));
    assertValidMesh(filletedMesh);
    assert.ok(tracker.calls.includes("MakeFillet"));
    assert.equal(tracker.calls.filter((c) => c === "FilletAdd(0.75)").length, 12);
    tracker.assertAllDeleted();

    const chamferedMesh = await worker.evaluateSolidToMesh(chamfer(base, 0.5));
    assertValidMesh(chamferedMesh);
    assert.ok(tracker.calls.includes("MakeChamfer"));
    assert.equal(tracker.calls.filter((c) => c === "ChamferAdd(0.5)").length, 12);
    tracker.assertAllDeleted();
  });

  it("preserves sourceMetadata in evaluateSolidToMesh and deletes root TopoDS_Shape", async () => {
    const solid = box({
      width: 2,
      height: 3,
      depth: 4,
      sourceMetadata: { parameterName: "housing_box", startOffset: 10, endOffset: 42 },
    });
    const mesh = await worker.evaluateSolidToMesh(solid);
    assertValidMesh(mesh);
    assert.deepEqual(mesh.sourceMetadata, solid.sourceMetadata);
    tracker.assertAllDeleted();
  });
});
