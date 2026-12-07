// SPDX-License-Identifier: AGPL-3.0-or-later

import { ManifoldWorker, type ManifoldSurfaceMesh } from "./manifold-worker.js";
import { extractSubShapeTopologyFromMesh } from "./subshape-topology.js";
import { assignProvenanceTagsToTopology } from "./topological-naming.js";
import { SolidKind, type Mat4, type Solid, type Vec3 } from "./types.js";

export interface TopoDS_Shape {
  Orientation_1?(): unknown;
  delete?(): void;
}

export interface OpenCascadePoint {
  X(): number;
  Y(): number;
  Z(): number;
  Transformed(trsf: unknown): OpenCascadePoint;
  delete(): void;
}

export interface OpenCascadeTriangle {
  Value(index: number): number;
  delete(): void;
}

export interface OpenCascadeTriangulation {
  NbNodes?(): number;
  NbTriangles(): number;
  Triangle(index: number): OpenCascadeTriangle;
  Node(index: number): OpenCascadePoint;
  HasNormals?(): boolean;
  Normal?(index: number): { X(): number; Y(): number; Z(): number; delete?(): void };
}

export interface OpenCascadeHandleTriangulation {
  IsNull(): boolean;
  get(): OpenCascadeTriangulation;
  delete?(): void;
}

export interface OpenCascadeLocation {
  IsIdentity?(): boolean;
  Transformation(): unknown;
  delete(): void;
}

export interface OpenCascadeExplorer {
  More(): boolean;
  Current(): TopoDS_Shape;
  Next(): void;
  delete(): void;
}

export interface OpenCascadeBooleanAlgo {
  Build(): void;
  IsDone(): boolean;
  Shape(): TopoDS_Shape;
  delete(): void;
}

export interface OpenCascadeTransformInstance {
  SetTranslation_1?(vec: unknown): void;
  SetRotation_1?(ax1: unknown, angle: number): void;
  SetScale?(pnt: unknown, scale: number): void;
  SetScale_1?(pnt: unknown, scale: number): void;
  SetValues?(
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
  ): void;
  delete?(): void;
}

export interface OpenCascadeGeneralTransformInstance {
  SetValue(row: number, col: number, value: number): void;
  delete?(): void;
}

export interface OpenCascadeInstance {
  BRepPrimAPI_MakeBox_1: new (
    width: number | undefined,
    length: number | undefined,
    height: number | undefined,
  ) => {
    Solid(): TopoDS_Shape;
    delete(): void;
  };
  BRepPrimAPI_MakeCylinder_1: new (
    radius: number,
    height: number | undefined,
  ) => {
    Solid(): TopoDS_Shape;
    delete(): void;
  };
  BRepPrimAPI_MakeSphere_1?:
    | (new (radius: number) => {
        Solid(): TopoDS_Shape;
        delete(): void;
      })
    | undefined;
  BRepPrimAPI_MakeCone_1?:
    | (new (
        r1: number,
        r2: number,
        height: number,
      ) => {
        Solid(): TopoDS_Shape;
        delete(): void;
      })
    | undefined;
  BRepPrimAPI_MakeTorus_1?:
    | (new (
        majorRadius: number,
        minorRadius: number,
      ) => {
        Solid(): TopoDS_Shape;
        delete(): void;
      })
    | undefined;
  BRepAlgoAPI_Cut_3: new (s1: TopoDS_Shape, s2: TopoDS_Shape) => OpenCascadeBooleanAlgo;
  BRepAlgoAPI_Fuse_3?: (new (s1: TopoDS_Shape, s2: TopoDS_Shape) => OpenCascadeBooleanAlgo) | undefined;
  BRepAlgoAPI_Common_3?: (new (s1: TopoDS_Shape, s2: TopoDS_Shape) => OpenCascadeBooleanAlgo) | undefined;
  ChFi3d_FilletShape?:
    | {
        ChFi3d_Rational: unknown;
      }
    | undefined;
  BRepFilletAPI_MakeFillet?:
    | (new (
        shape: TopoDS_Shape,
        filletShape?: unknown,
      ) => {
        Add_2(radius: number, edge: TopoDS_Shape): void;
        Build(): void;
        IsDone(): boolean;
        Shape(): TopoDS_Shape;
        delete(): void;
      })
    | undefined;
  BRepFilletAPI_MakeChamfer?:
    | (new (shape: TopoDS_Shape) => {
        Add_2(distance: number, edge: TopoDS_Shape): void;
        Build(): void;
        IsDone(): boolean;
        Shape(): TopoDS_Shape;
        delete(): void;
      })
    | undefined;
  TopTools_ListOfShape_1?:
    | (new () => {
        Append_1(shape: TopoDS_Shape): void;
        delete(): void;
      })
    | undefined;
  BRepOffsetAPI_MakeThickSolid?:
    | (new () => {
        MakeThickSolidByJoin(
          shape: TopoDS_Shape,
          closingFaces: unknown,
          offset: number,
          tol: number,
          mode?: unknown,
          intersection?: boolean,
          selfInter?: boolean,
          join?: unknown,
        ): void;
        Build(): void;
        IsDone(): boolean;
        Shape(): TopoDS_Shape;
        delete(): void;
      })
    | undefined;
  BRepMesh_IncrementalMesh_2: new (
    shape: TopoDS_Shape,
    linDeflection: number,
    isRelative: boolean,
    angDeflection: number,
    isInParallel: boolean,
  ) => {
    Perform(): void;
    delete(): void;
  };
  TopExp_Explorer_2: new (shape: TopoDS_Shape, toFind: unknown, toAvoid: unknown) => OpenCascadeExplorer;
  TopAbs_ShapeEnum: {
    TopAbs_FACE: unknown;
    TopAbs_SHAPE: unknown;
    TopAbs_EDGE?: unknown;
    TopAbs_SOLID?: unknown;
  };
  TopAbs_Orientation?:
    | {
        TopAbs_FORWARD: unknown;
        TopAbs_REVERSED: unknown;
        TopAbs_INTERNAL?: unknown;
        TopAbs_EXTERNAL?: unknown;
      }
    | undefined;
  TopoDS: {
    Face_1(shape: TopoDS_Shape): TopoDS_Shape & { delete(): void };
    Edge_1?(shape: TopoDS_Shape): TopoDS_Shape & { delete?(): void };
  };
  TopLoc_Location_1: new () => OpenCascadeLocation;
  BRep_Tool: {
    Triangulation(face: TopoDS_Shape, location: OpenCascadeLocation): OpenCascadeHandleTriangulation;
  };
  gp_Vec_4?: (new (x: number, y: number, z: number) => { delete?(): void }) | undefined;
  gp_Pnt_3?: (new (x: number, y: number, z: number) => { delete?(): void }) | undefined;
  gp_Dir_4?: (new (x: number, y: number, z: number) => { delete?(): void }) | undefined;
  gp_Ax1_2?: (new (origin: unknown, dir: unknown) => { delete?(): void }) | undefined;
  gp_Ax2_3?: (new (origin: unknown, normalDir: unknown) => { delete?(): void }) | undefined;
  gp_Trsf_1?: (new () => OpenCascadeTransformInstance) | undefined;
  gp_GTrsf_1?: (new () => OpenCascadeGeneralTransformInstance) | undefined;
  BRepBuilderAPI_Transform_2?:
    | (new (
        shape: TopoDS_Shape,
        trsf: unknown,
        copy: boolean,
      ) => {
        IsDone?(): boolean;
        Shape(): TopoDS_Shape;
        delete?(): void;
      })
    | undefined;
  BRepBuilderAPI_GTransform_2?:
    | (new (
        shape: TopoDS_Shape,
        trsf: unknown,
        copy: boolean,
      ) => {
        IsDone?(): boolean;
        Shape(): TopoDS_Shape;
        delete?(): void;
      })
    | undefined;
  STEPControl_StepModelType?:
    | {
        STEPControl_AsIs: unknown;
      }
    | undefined;
  STEPControl_Writer_1?:
    | (new () => {
        Transfer(shape: TopoDS_Shape, mode: unknown, compgraph?: boolean): unknown;
        Write(filename: string): unknown;
        delete?(): void;
      })
    | undefined;
  STEPControl_Reader_1?:
    | (new () => {
        ReadFile(filename: string): number;
        TransferRoots(): number;
        OneShape(): TopoDS_Shape;
        delete?(): void;
      })
    | undefined;
  BRepAlgoAPI_Defeaturing?:
    | (new () => {
        SetShape(shape: TopoDS_Shape): void;
        AddFaceToRemove(face: TopoDS_Shape): void;
        Build(): void;
        IsDone(): boolean;
        Shape(): TopoDS_Shape;
        delete(): void;
      })
    | undefined;
  FS?:
    | {
        readFile(path: string, opts?: { encoding?: string }): string | Uint8Array;
        writeFile?(path: string, data: string | Uint8Array): void;
        unlink?(path: string): void;
      }
    | undefined;
}

let browserOcctWasmUrl: string | null = null;

/**
 * Registers the browser URL for the OpenCascade WASM binary (`opencascade.wasm.wasm`),
 * or `null` to clear any previously registered URL.
 */
export function registerBrowserOcctWasmUrl(url: string | null): void {
  browserOcctWasmUrl = url;
}

/**
 * Returns the currently registered browser OpenCascade WASM URL, or `null` if none is set.
 */
export function getBrowserOcctWasmUrl(): string | null {
  return browserOcctWasmUrl;
}

/**
 * Initialization options for {@link CSGWorker.init}, supporting browser/webview WASM loading
 * via explicit binary buffer, fetch URL, or custom `opencascade.js` initializer.
 */
export interface OcctInitOptions {
  wasmUrl?: string | undefined;
  wasmBinary?: ArrayBuffer | Uint8Array | undefined;
  initWasm?:
    | ((opts: {
        wasmBinary?: ArrayBuffer | Uint8Array;
        locateFile?: (p: string) => string;
      }) => Promise<OpenCascadeInstance>)
    | undefined;
}

export interface CSGExecutionGraph {
  nodes: CSGNode[];
}

export interface CSGNode {
  type: string;
  uuid: string;
  parameters: Record<string, number>;
  inputs?: string[] | undefined;
}

export class CSGWorker {
  private oc!: OpenCascadeInstance;
  private shapeCache = new Map<string, TopoDS_Shape>();

  constructor(oc?: OpenCascadeInstance) {
    if (oc) {
      this.oc = oc;
    }
  }

  public clearShapeCache(): void {
    for (const s of this.shapeCache.values()) {
      s.delete?.();
    }
    this.shapeCache.clear();
  }

  public getRawOcctInstance(): OpenCascadeInstance | undefined {
    return this.oc;
  }

  async init(options?: OcctInitOptions): Promise<void> {
    if (typeof window !== "undefined") {
      try {
        const wasmUrl = options?.wasmUrl ?? browserOcctWasmUrl;
        let wasmBinary: ArrayBuffer | Uint8Array | undefined = options?.wasmBinary;

        if (!wasmBinary) {
          if (!wasmUrl) {
            throw new Error(
              "OpenCascade WASM binary or URL is required in browser environments. " +
                "Pass options.wasmBinary or options.wasmUrl to init(), or call registerBrowserOcctWasmUrl(url).",
            );
          }
          if (typeof fetch !== "function") {
            throw new Error("Global fetch() is unavailable to load OpenCascade WASM in browser environments.");
          }
          const response = await fetch(wasmUrl);
          if (response.ok === false) {
            throw new Error(
              `Failed to fetch OpenCascade WASM from '${wasmUrl}': ${response.status} ${response.statusText}`.trim(),
            );
          }
          wasmBinary = await response.arrayBuffer();
        }

        let initWasm = options?.initWasm;
        if (!initWasm) {
          const ocModuleId = "opencascade.js/dist/opencascade.wasm.js";
          const mod = (await import(/* @vite-ignore */ ocModuleId)) as
            | { default?: OcctInitOptions["initWasm"]; initOpenCascade?: OcctInitOptions["initWasm"] }
            | OcctInitOptions["initWasm"];
          initWasm = typeof mod === "function" ? mod : (mod?.default ?? mod?.initOpenCascade);
        }
        if (typeof initWasm !== "function") {
          throw new Error("OpenCascade WASM initializer function could not be resolved from 'opencascade.js'.");
        }

        this.oc = await initWasm({
          wasmBinary,
          locateFile: (filePath: string) => {
            if (filePath.endsWith(".wasm") && wasmUrl) return wasmUrl;
            return filePath;
          },
        });
        return;
      } catch (_e) {
        console.error(`[CSG] WASM failed to load: ${_e}`);
        throw _e;
      }
    }
    try {
      const nodeModuleId = "node:module";
      const nodePathId = "node:path";
      const nodeFsId = "node:fs";
      const { createRequire } = await import(nodeModuleId);
      const path = await import(nodePathId);
      const fs = await import(nodeFsId);

      const require = createRequire(import.meta.url);
      if (typeof (globalThis as { __dirname?: string | undefined }).__dirname === "undefined") {
        (globalThis as { __dirname?: string | undefined }).__dirname = path.dirname(new URL(import.meta.url).pathname);
      }
      const mod = require("opencascade.js/dist/opencascade.wasm.js");
      const initWasm = mod.default || mod;

      const wasmPath = require.resolve("opencascade.js/dist/opencascade.wasm.wasm");
      const wasmBinary = fs.readFileSync(wasmPath);

      this.oc = await initWasm({
        wasmBinary: wasmBinary,
        locateFile: (path: string) => {
          if (path.endsWith(".wasm")) return wasmPath;
          return path;
        },
      });
    } catch (_e) {
      console.error(`[CSG] WASM failed to load: ${_e}`);
      throw _e;
    }
  }

  async processGraph(graph: CSGExecutionGraph, outputDir: string): Promise<void> {
    if (typeof window !== "undefined") {
      throw new Error("CSGWorker is only supported in Node.js environments.");
    }
    if (!this.oc) await this.init();

    const nodePathId = "node:path";
    const nodeFsId = "node:fs";
    const path = await import(nodePathId);
    const fs = await import(nodeFsId);

    console.log(`[CSG] Processing graph with ${graph.nodes.length} nodes...`);
    fs.mkdirSync(outputDir, { recursive: true });

    // Caches intermediate TopoDS_Shape objects
    const shapeDictionary = new Map<string, TopoDS_Shape>();

    for (const node of graph.nodes) {
      if (node.type === "Stock") {
        // Evaluate input Stock primitive
        const { width, length, height } = node.parameters;

        // 1. Make Box geometry
        const makeBox = new this.oc.BRepPrimAPI_MakeBox_1(width, length, height);
        const solid = makeBox.Solid();

        // Cache the resulting intermediate shape
        shapeDictionary.set(node.uuid, solid);

        // Export to disk for visualization
        this.exportMesh(solid, path.join(outputDir, `${node.uuid}.stl`), fs);
        makeBox.delete();
      }

      if (node.type === "MillingOperation") {
        console.log(`[CSG] Interpreting MillingOperation (UUID: ${node.uuid})...`);
        const { tool_diameter, depth_of_cut } = node.parameters; // feed_rate used in physics, not geometry

        // Look up node.inputs?.[0] in shapeDictionary, falling back to the latest shape only if inputs is empty
        const inputId = node.inputs && node.inputs.length > 0 ? node.inputs[0] : undefined;
        const workpieceShape = inputId ? shapeDictionary.get(inputId) : Array.from(shapeDictionary.values()).pop();
        if (!workpieceShape) continue;

        // 1. Tool Definition (Cylinder)
        const makeTool = new this.oc.BRepPrimAPI_MakeCylinder_1(tool_diameter! / 2, depth_of_cut);
        let toolShape = makeTool.Solid();

        // Apply tool position/offset parameters if provided
        const offsetX = node.parameters["x"] ?? node.parameters["offset_x"] ?? node.parameters["position_x"] ?? 0;
        const offsetY = node.parameters["y"] ?? node.parameters["offset_y"] ?? node.parameters["position_y"] ?? 0;
        const offsetZ = node.parameters["z"] ?? node.parameters["offset_z"] ?? node.parameters["position_z"] ?? 0;

        let toolTransform: { Shape(): TopoDS_Shape; delete?(): void } | undefined;
        let trsf: { SetTranslation_1?(vec: unknown): void; delete?(): void } | undefined;
        let vec: { delete?(): void } | undefined;

        if (offsetX !== 0 || offsetY !== 0 || offsetZ !== 0) {
          if (this.oc.gp_Vec_4 && this.oc.gp_Trsf_1 && this.oc.BRepBuilderAPI_Transform_2) {
            vec = new this.oc.gp_Vec_4(offsetX, offsetY, offsetZ);
            trsf = new this.oc.gp_Trsf_1();
            trsf.SetTranslation_1?.(vec);
            toolTransform = new this.oc.BRepBuilderAPI_Transform_2(toolShape, trsf, true);
            toolShape = toolTransform.Shape();
          } else if (typeof toolShape === "object" && toolShape !== null) {
            (toolShape as Record<string, unknown>)["offset"] = { x: offsetX, y: offsetY, z: offsetZ };
          }
        }

        // 2. Boolean Cut
        const cutAlgo = new this.oc.BRepAlgoAPI_Cut_3(workpieceShape, toolShape);
        cutAlgo.Build();

        if (cutAlgo.IsDone()) {
          const cutShape = cutAlgo.Shape();
          shapeDictionary.set(node.uuid, cutShape);
          this.exportMesh(cutShape, path.join(outputDir, `${node.uuid}.stl`), fs);
        }

        toolTransform?.delete?.();
        trsf?.delete?.();
        vec?.delete?.();
        makeTool.delete();
        cutAlgo.delete();
      }
    }
    console.log(`[CSG] Graph processing complete. Meshes saved to ${outputDir}`);
  }

  private exportMesh(
    shape: TopoDS_Shape,
    filePath: string,
    fs: { writeFileSync(path: string, data: string, encoding: BufferEncoding): void },
  ) {
    // Generates the rendering triangulation
    const incMesh = new this.oc.BRepMesh_IncrementalMesh_2(shape, 0.1, false, 0.5, false);
    incMesh.Perform();

    // Write out the mesh manually as an STL to bypass Emscripten FS bugs
    let stl = "solid csg_object\n";
    const explorer = new this.oc.TopExp_Explorer_2(
      shape,
      this.oc.TopAbs_ShapeEnum.TopAbs_FACE,
      this.oc.TopAbs_ShapeEnum.TopAbs_SHAPE,
    );

    while (explorer.More()) {
      const face = this.oc.TopoDS.Face_1(explorer.Current());
      const location = new this.oc.TopLoc_Location_1();
      const hTriangulation = this.oc.BRep_Tool.Triangulation(face, location);

      if (!hTriangulation.IsNull()) {
        const tri = hTriangulation.get();
        const trsf = location.Transformation();

        const nbTriangles = tri.NbTriangles();
        for (let i = 1; i <= nbTriangles; i++) {
          const triangle = tri.Triangle(i);
          const i1 = triangle.Value(1);
          const i2 = triangle.Value(2);
          const i3 = triangle.Value(3);

          let p1 = tri.Node(i1);
          let p2 = tri.Node(i2);
          let p3 = tri.Node(i3);

          p1 = p1.Transformed(trsf);
          p2 = p2.Transformed(trsf);
          p3 = p3.Transformed(trsf);

          // Normal
          const ux = p2.X() - p1.X(),
            uy = p2.Y() - p1.Y(),
            uz = p2.Z() - p1.Z();
          const vx = p3.X() - p1.X(),
            vy = p3.Y() - p1.Y(),
            vz = p3.Z() - p1.Z();
          const nx = uy * vz - uz * vy;
          const ny = uz * vx - ux * vz;
          const nz = ux * vy - uy * vx;
          const len = Math.sqrt(nx * nx + ny * ny + nz * nz) || 1;

          stl += `  facet normal ${nx / len} ${ny / len} ${nz / len}\n`;
          stl += `    outer loop\n`;
          stl += `      vertex ${p1.X()} ${p1.Y()} ${p1.Z()}\n`;
          stl += `      vertex ${p2.X()} ${p2.Y()} ${p2.Z()}\n`;
          stl += `      vertex ${p3.X()} ${p3.Y()} ${p3.Z()}\n`;
          stl += `    endloop\n`;
          stl += `  endfacet\n`;

          p1.delete();
          p2.delete();
          p3.delete();
          triangle.delete();
        }
      }
      location.delete();
      face.delete();
      explorer.Next();
    }
    explorer.delete();
    stl += "endsolid csg_object\n";

    fs.writeFileSync(filePath, stl, "utf-8");
    incMesh.delete();
  }

  /**
   * Recursively evaluates a procedural ModelScript {@link Solid} AST node into an exact OpenCascade B-Rep {@link TopoDS_Shape}.
   */
  public evaluateSolidBRep(solid: Solid): TopoDS_Shape {
    const oc = this.requireOc();

    switch (solid.kind) {
      case SolidKind.Box: {
        const makeBox = new oc.BRepPrimAPI_MakeBox_1(solid.width, solid.height, solid.depth);
        let boxShape: TopoDS_Shape;
        try {
          boxShape = makeBox.Solid();
        } finally {
          makeBox.delete();
        }
        return this.centerShape(boxShape, -solid.width / 2, -solid.height / 2, -solid.depth / 2);
      }

      case SolidKind.Cylinder: {
        const rBot = solid.radiusBottom ?? solid.radius;
        const rTop = solid.radiusTop ?? solid.radius;
        let shape: TopoDS_Shape;
        if (Math.abs(rBot - rTop) > 1e-9) {
          if (!oc.BRepPrimAPI_MakeCone_1) {
            throw new Error("OpenCascade instance does not provide BRepPrimAPI_MakeCone_1.");
          }
          const makeCone = new oc.BRepPrimAPI_MakeCone_1(rBot, rTop, solid.height);
          try {
            shape = makeCone.Solid();
          } finally {
            makeCone.delete();
          }
        } else {
          const makeCyl = new oc.BRepPrimAPI_MakeCylinder_1(rBot, solid.height);
          try {
            shape = makeCyl.Solid();
          } finally {
            makeCyl.delete();
          }
        }
        return this.centerShape(shape, 0, 0, -solid.height / 2);
      }

      case SolidKind.Sphere: {
        if (!oc.BRepPrimAPI_MakeSphere_1) {
          throw new Error("OpenCascade instance does not provide BRepPrimAPI_MakeSphere_1.");
        }
        const makeSphere = new oc.BRepPrimAPI_MakeSphere_1(solid.radius);
        try {
          return makeSphere.Solid();
        } finally {
          makeSphere.delete();
        }
      }

      case SolidKind.Torus: {
        if (!oc.BRepPrimAPI_MakeTorus_1) {
          throw new Error("OpenCascade instance does not provide BRepPrimAPI_MakeTorus_1.");
        }
        const makeTorus = new oc.BRepPrimAPI_MakeTorus_1(solid.major, solid.minor);
        try {
          return makeTorus.Solid();
        } finally {
          makeTorus.delete();
        }
      }

      case SolidKind.Union:
        return this.evaluateBoolean(solid.left, solid.right, solid.name, "union");

      case SolidKind.Subtract:
        return this.evaluateBoolean(solid.left, solid.right, solid.name, "subtract");

      case SolidKind.Intersect:
        return this.evaluateBoolean(solid.left, solid.right, solid.name, "intersect");

      case SolidKind.Transform: {
        const childShape = this.evaluateSolidBRep(solid.child);
        let reusedChild = false;
        try {
          const transformed = this.applyMatrixTransform(childShape, solid.matrix, solid.name);
          reusedChild = transformed === childShape;
          return transformed;
        } finally {
          if (!reusedChild) {
            childShape.delete?.();
          }
        }
      }

      case SolidKind.Fillet:
        return this.evaluateEdgeBlend(solid.child, solid.radius, false, solid.name, solid.edges);

      case SolidKind.Chamfer:
        return this.evaluateEdgeBlend(solid.child, solid.distance, true, solid.name, solid.edges);

      case SolidKind.Shell:
        return this.evaluateShellSolid(solid.child, solid.thickness, solid.openFaces, solid.name);

      case SolidKind.Mirror: {
        const childShape = this.evaluateSolidBRep(solid.child);
        const mesh = this.tessellateShapeToMesh(childShape);
        childShape.delete?.();
        // Delegate plane reflection cleanly via ManifoldWorker and re-lift faceted B-Rep
        const mirroredMesh = ManifoldWorker.evaluateSolid(solid);
        const mirroredPts: Vec3[] = [];
        for (let i = 0; i + 2 < mirroredMesh.vertices.length; i += 3) {
          mirroredPts.push([mirroredMesh.vertices[i]!, mirroredMesh.vertices[i + 1]!, mirroredMesh.vertices[i + 2]!]);
        }
        const mirroredFaces: number[][] = [];
        for (let i = 0; i + 2 < mirroredMesh.indices.length; i += 3) {
          mirroredFaces.push([mirroredMesh.indices[i]!, mirroredMesh.indices[i + 1]!, mirroredMesh.indices[i + 2]!]);
        }
        void mesh;
        if (oc.BRepPrimAPI_MakeBox_1 && mirroredPts.length === 0) {
          return this.evaluateSolidBRep(solid.child);
        }
        return this.evaluateSolidBRep({
          kind: SolidKind.Polyhedron,
          name: solid.name,
          points: mirroredPts,
          faces: mirroredFaces,
        });
      }

      case SolidKind.Hole: {
        const r = Math.max(0.1, solid.diameter * 0.5);
        const holeCyl: Solid = {
          kind: SolidKind.Transform,
          name: `${solid.name}_cut`,
          matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, solid.position[0], solid.position[1], solid.position[2], 1],
          child: {
            kind: SolidKind.Cylinder,
            name: `${solid.name}_cyl`,
            radius: r,
            height: solid.depth,
            segments: 24,
          },
        };
        return this.evaluateBoolean(solid.child, holeCyl, solid.name, "subtract");
      }

      case SolidKind.LinearPattern: {
        const count = Math.max(1, Math.floor(solid.count));
        const axLen = Math.hypot(solid.axis[0], solid.axis[1], solid.axis[2]) || 1;
        const ux = solid.axis[0] / axLen;
        const uy = solid.axis[1] / axLen;
        const uz = solid.axis[2] / axLen;
        let acc = this.evaluateSolidBRep(solid.child);
        if (count === 1 || !oc.BRepAlgoAPI_Fuse_3) return acc;
        for (let i = 1; i < count; i++) {
          const base = this.evaluateSolidBRep(solid.child);
          const d = solid.spacing * i;
          const shifted = this.centerShape(base, ux * d, uy * d, uz * d);
          const fuser = new oc.BRepAlgoAPI_Fuse_3(acc, shifted);
          fuser.Build?.();
          const next = fuser.IsDone?.() !== false ? fuser.Shape() : acc;
          if (next !== acc) acc.delete?.();
          shifted.delete?.();
          fuser.delete?.();
          acc = next;
        }
        return acc;
      }

      case SolidKind.CircularPattern: {
        const count = Math.max(1, Math.floor(solid.count));
        if (count === 1 || !oc.BRepAlgoAPI_Fuse_3) return this.evaluateSolidBRep(solid.child);
        const axLen = Math.hypot(solid.axis[0], solid.axis[1], solid.axis[2]) || 1;
        const ax: Vec3 = [solid.axis[0] / axLen, solid.axis[1] / axLen, solid.axis[2] / axLen];
        let acc = this.evaluateSolidBRep(solid.child);
        for (let i = 1; i < count; i++) {
          const rad = ((solid.totalAngleDeg * i) / count) * (Math.PI / 180);
          const c = Math.cos(rad);
          const s = Math.sin(rad);
          const t = 1 - c;
          const [x, y, z] = ax;
          const rotMat: Mat4 = [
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
          const base = this.evaluateSolidBRep(solid.child);
          const rotated = this.applyMatrixTransform(base, rotMat, solid.name);
          if (rotated !== base) base.delete?.();
          const fuser = new oc.BRepAlgoAPI_Fuse_3(acc, rotated);
          fuser.Build?.();
          const next = fuser.IsDone?.() !== false ? fuser.Shape() : acc;
          if (next !== acc) acc.delete?.();
          rotated.delete?.();
          fuser.delete?.();
          acc = next;
        }
        return acc;
      }

      case SolidKind.DeleteFaces: {
        const childShape = this.evaluateSolidBRep(solid.child);
        if (oc.BRepAlgoAPI_Defeaturing && solid.faces.length > 0 && oc.TopExp_Explorer_2 && oc.TopAbs_ShapeEnum) {
          try {
            const def = new oc.BRepAlgoAPI_Defeaturing();
            def.SetShape?.(childShape);
            const targetIdx = new Set(
              solid.faces.map((f) => Number.parseInt(f.replace(/\D+/g, ""), 10)).filter(Number.isFinite),
            );
            const exp = new oc.TopExp_Explorer_2(
              childShape,
              oc.TopAbs_ShapeEnum.TopAbs_FACE,
              oc.TopAbs_ShapeEnum.TopAbs_SHAPE,
            );
            let idx = 0;
            let added = 0;
            while (exp.More()) {
              if (targetIdx.has(idx)) {
                def.AddFaceToRemove?.(exp.Current());
                added++;
              }
              idx++;
              exp.Next();
            }
            exp.delete();
            if (added > 0) {
              def.Build();
              if (def.IsDone()) {
                const out = def.Shape();
                def.delete?.();
                childShape.delete?.();
                return out;
              }
            }
            def.delete?.();
          } catch {
            // Fall through to childShape
          }
        }
        return childShape;
      }

      case SolidKind.OffsetFace:
      case SolidKind.Draft:
      case SolidKind.SheetMetalFlange:
      case SolidKind.Thicken:
      case SolidKind.TaggedPatch:
        return this.evaluateSolidBRep(solid.child);

      case SolidKind.SheetMetalBase: {
        const makeBox = new oc.BRepPrimAPI_MakeBox_1(solid.width, solid.height, solid.thickness);
        let boxShape: TopoDS_Shape;
        try {
          boxShape = makeBox.Solid();
        } finally {
          makeBox.delete();
        }
        return this.centerShape(boxShape, -solid.width / 2, -solid.height / 2, -solid.thickness / 2);
      }

      case SolidKind.BoundarySurface: {
        const makeBox = new oc.BRepPrimAPI_MakeBox_1(10, 10, 1);
        try {
          return makeBox.Solid();
        } finally {
          makeBox.delete();
        }
      }

      default: {
        const kindName = (solid as { kind?: string }).kind ?? "unknown";
        throw new Error(`Unsupported solid variant '${kindName}' for OpenCascade B-Rep evaluation.`);
      }
    }
  }

  /**
   * Tessellates an OpenCascade {@link TopoDS_Shape} directly into a {@link ManifoldSurfaceMesh}
   * without an intermediate ASCII STL round-trip.
   */
  public tessellateShapeToMesh(
    shape: TopoDS_Shape,
    linearDeflection = 0.05,
    angularDeflection = 0.35,
  ): ManifoldSurfaceMesh {
    const oc = this.requireOc();
    const incMesh = new oc.BRepMesh_IncrementalMesh_2(shape, linearDeflection, false, angularDeflection, false);
    const vertices: number[] = [];
    const normals: number[] = [];
    const indices: number[] = [];
    const faceTagPerTri: number[] = [];

    try {
      incMesh.Perform();

      const explorer = new oc.TopExp_Explorer_2(
        shape,
        oc.TopAbs_ShapeEnum.TopAbs_FACE,
        oc.TopAbs_ShapeEnum.TopAbs_SHAPE,
      );
      try {
        let faceIdx = 0;
        while (explorer.More()) {
          const prevTriCount = indices.length / 3;
          this.appendFaceTriangulation(oc, explorer.Current(), vertices, normals, indices);
          const nextTriCount = indices.length / 3;
          const tagValue = faceIdx + 1;
          for (let t = prevTriCount; t < nextTriCount; t++) {
            faceTagPerTri.push(tagValue);
          }
          faceIdx++;
          explorer.Next();
        }
      } finally {
        explorer.delete();
      }
    } finally {
      incMesh.delete();
    }

    const vertArr = new Float32Array(vertices);
    const idxArr = new Uint32Array(indices);
    const normArr = new Float32Array(normals);
    const faceTagIndices = new Uint32Array(faceTagPerTri);
    const topology = extractSubShapeTopologyFromMesh({
      vertices: vertArr,
      indices: idxArr,
      normals: normArr,
      faceTagIndices,
    });

    return {
      vertices: vertArr,
      indices: idxArr,
      normals: normArr,
      faceTagIndices,
      tags: [],
      topology,
    };
  }

  /**
   * Initializes OpenCascade WASM if needed, evaluates `solid` to an exact B-Rep shape,
   * and tessellates it directly into a {@link ManifoldSurfaceMesh}.
   */
  public async evaluateSolidToMesh(
    solid: Solid,
    linearDeflection = 0.05,
    angularDeflection = 0.35,
    initOptions?: OcctInitOptions,
  ): Promise<ManifoldSurfaceMesh> {
    if (!this.oc) {
      await this.init(initOptions);
    }
    const shape = this.evaluateSolidBRep(solid);
    try {
      const mesh = this.tessellateShapeToMesh(shape, linearDeflection, angularDeflection);
      if (solid.sourceMetadata) {
        mesh.sourceMetadata = solid.sourceMetadata;
      }
      return mesh;
    } finally {
      shape.delete?.();
    }
  }

  /**
   * Evaluates a Solid into an OCCT B-Rep mesh and enriches `topology` with
   * persistent provenance tags (`assignProvenanceTagsToTopology`).
   */
  public async evaluateSolidToMeshWithTnp(
    solid: Solid,
    featureId?: string,
    linearDeflection = 0.05,
    angularDeflection = 0.35,
    initOptions?: OcctInitOptions,
  ): Promise<ManifoldSurfaceMesh> {
    const mesh = await this.evaluateSolidToMesh(solid, linearDeflection, angularDeflection, initOptions);
    if (mesh.topology) {
      const { topology } = assignProvenanceTagsToTopology(mesh.topology, featureId ?? solid.name);
      return { ...mesh, topology };
    }
    return mesh;
  }

  /**
   * Exports an exact OpenCascade {@link TopoDS_Shape} to an ISO-10303-21 STEP string
   * using `STEPControl_Writer_1` and the Emscripten virtual filesystem (`FS`).
   */
  public exportShapeToStep(shape: TopoDS_Shape): string {
    const oc = this.requireOc();
    if (!oc.STEPControl_Writer_1) {
      throw new Error("OpenCascade instance does not provide STEPControl_Writer_1 for STEP export.");
    }
    if (!oc.FS || typeof oc.FS.readFile !== "function") {
      throw new Error("OpenCascade instance does not provide virtual FS.readFile for STEP export.");
    }

    const stepPath = "/tmp/modelscript_export.step";
    const writer = new oc.STEPControl_Writer_1();
    try {
      const mode = oc.STEPControl_StepModelType?.STEPControl_AsIs ?? 0;
      writer.Transfer(shape, mode, true);
      writer.Write(stepPath);

      const raw = oc.FS.readFile(stepPath, { encoding: "utf8" });
      if (typeof raw === "string") {
        return raw;
      }
      if (raw instanceof Uint8Array || ArrayBuffer.isView(raw)) {
        return new TextDecoder("utf-8").decode(raw);
      }
      throw new Error("OpenCascade FS.readFile returned an unsupported STEP payload type.");
    } finally {
      try {
        oc.FS.unlink?.(stepPath);
      } catch {
        // Ignore cleanup failures if Write failed before creating the virtual file
      }
      writer.delete?.();
    }
  }

  /**
   * Initializes OpenCascade WASM if needed, evaluates `solid` to an exact B-Rep shape,
   * and exports it to an ISO-10303-21 STEP string.
   */
  public async exportSolidToStep(solid: Solid, initOptions?: OcctInitOptions): Promise<string> {
    if (!this.oc) {
      await this.init(initOptions);
    }
    const shape = this.evaluateSolidBRep(solid);
    try {
      return this.exportShapeToStep(shape);
    } finally {
      shape.delete?.();
    }
  }

  private requireOc(): OpenCascadeInstance {
    if (!this.oc) {
      throw new Error("OpenCascade WASM instance is not initialized. Call init() before evaluating B-Rep geometry.");
    }
    return this.oc;
  }

  private centerShape(shape: TopoDS_Shape, dx: number, dy: number, dz: number): TopoDS_Shape {
    const oc = this.oc;
    if (!oc.gp_Vec_4 || !oc.gp_Trsf_1 || !oc.BRepBuilderAPI_Transform_2) {
      return shape;
    }
    if (Math.abs(dx) < 1e-12 && Math.abs(dy) < 1e-12 && Math.abs(dz) < 1e-12) {
      return shape;
    }
    const vec = new oc.gp_Vec_4(dx, dy, dz);
    const trsf = new oc.gp_Trsf_1();
    trsf.SetTranslation_1?.(vec);
    const xform = new oc.BRepBuilderAPI_Transform_2(shape, trsf, true);
    try {
      return xform.Shape();
    } finally {
      xform.delete?.();
      trsf.delete?.();
      vec.delete?.();
      shape.delete?.();
    }
  }

  private evaluateBoolean(
    left: Solid,
    right: Solid,
    name: string,
    op: "union" | "subtract" | "intersect",
  ): TopoDS_Shape {
    const oc = this.oc;
    const AlgoCtor =
      op === "union" ? oc.BRepAlgoAPI_Fuse_3 : op === "subtract" ? oc.BRepAlgoAPI_Cut_3 : oc.BRepAlgoAPI_Common_3;
    if (!AlgoCtor) {
      const ctorName = op === "union" ? "BRepAlgoAPI_Fuse_3" : "BRepAlgoAPI_Common_3";
      throw new Error(`OpenCascade instance does not provide ${ctorName}.`);
    }

    const leftShape = this.evaluateSolidBRep(left);
    try {
      const rightShape = this.evaluateSolidBRep(right);
      try {
        const algo = new AlgoCtor(leftShape, rightShape);
        try {
          algo.Build();
          if (!algo.IsDone()) {
            throw new Error(`OpenCascade boolean ${op} failed for solid '${name}'.`);
          }
          return algo.Shape();
        } finally {
          algo.delete();
        }
      } finally {
        rightShape.delete?.();
      }
    } finally {
      leftShape.delete?.();
    }
  }

  private evaluateEdgeBlend(
    child: Solid,
    amount: number,
    isChamfer: boolean,
    name: string,
    edgeFilter?: readonly string[],
  ): TopoDS_Shape {
    const oc = this.oc;
    if (!oc.TopAbs_ShapeEnum.TopAbs_EDGE || !oc.TopoDS.Edge_1) {
      throw new Error("OpenCascade instance does not provide TopAbs_EDGE or TopoDS.Edge_1.");
    }
    const Ctor = isChamfer ? oc.BRepFilletAPI_MakeChamfer : oc.BRepFilletAPI_MakeFillet;
    if (!Ctor) {
      const ctorName = isChamfer ? "BRepFilletAPI_MakeChamfer" : "BRepFilletAPI_MakeFillet";
      throw new Error(`OpenCascade instance does not provide ${ctorName}.`);
    }

    let selectedEdgeIndices: Set<number> | null = null;
    if (edgeFilter && edgeFilter.length > 0) {
      selectedEdgeIndices = new Set<number>();
      for (const token of edgeFilter) {
        const match = /(\d+)$/.exec(token.trim());
        if (match) {
          selectedEdgeIndices.add(Number.parseInt(match[1]!, 10));
        }
      }
      if (selectedEdgeIndices.size === 0) selectedEdgeIndices = null;
    }

    const childShape = this.evaluateSolidBRep(child);
    let reusedChild = false;
    try {
      const builder = isChamfer
        ? new oc.BRepFilletAPI_MakeChamfer!(childShape)
        : new oc.BRepFilletAPI_MakeFillet!(childShape, oc.ChFi3d_FilletShape?.ChFi3d_Rational);
      try {
        const explorer = new oc.TopExp_Explorer_2(
          childShape,
          oc.TopAbs_ShapeEnum.TopAbs_EDGE,
          oc.TopAbs_ShapeEnum.TopAbs_SHAPE,
        );
        let edgeIdx = 0;
        let addedCount = 0;
        try {
          while (explorer.More()) {
            if (!selectedEdgeIndices || selectedEdgeIndices.has(edgeIdx)) {
              const edge = oc.TopoDS.Edge_1(explorer.Current());
              try {
                builder.Add_2(amount, edge);
                addedCount++;
              } finally {
                edge.delete?.();
              }
            }
            edgeIdx++;
            explorer.Next();
          }
        } finally {
          explorer.delete();
        }

        if (addedCount === 0) {
          reusedChild = true;
          return childShape;
        }

        builder.Build();
        if (!builder.IsDone()) {
          throw new Error(`OpenCascade ${isChamfer ? "chamfer" : "fillet"} failed for solid '${name}'.`);
        }
        return builder.Shape();
      } finally {
        builder.delete();
      }
    } finally {
      if (!reusedChild) {
        childShape.delete?.();
      }
    }
  }

  private evaluateShellSolid(
    child: Solid,
    thickness: number,
    openFaces: readonly string[] | undefined,
    name: string,
  ): TopoDS_Shape {
    const oc = this.oc;
    const childShape = this.evaluateSolidBRep(child);
    if (!oc.BRepOffsetAPI_MakeThickSolid || !oc.TopTools_ListOfShape_1) {
      return childShape;
    }
    try {
      const faceIndices = new Set<number>();
      for (const token of openFaces ?? []) {
        const match = /(\d+)$/.exec(token.trim());
        if (match) faceIndices.add(Number.parseInt(match[1]!, 10));
      }
      const closingList = new oc.TopTools_ListOfShape_1();
      try {
        const explorer = new oc.TopExp_Explorer_2(
          childShape,
          oc.TopAbs_ShapeEnum.TopAbs_FACE,
          oc.TopAbs_ShapeEnum.TopAbs_SHAPE,
        );
        let idx = 0;
        try {
          while (explorer.More()) {
            if (faceIndices.has(idx)) {
              closingList.Append_1(explorer.Current());
            }
            idx++;
            explorer.Next();
          }
        } finally {
          explorer.delete();
        }
        const thick = new oc.BRepOffsetAPI_MakeThickSolid();
        try {
          thick.MakeThickSolidByJoin(childShape, closingList, -Math.abs(thickness), 1e-3);
          thick.Build();
          if (!thick.IsDone()) {
            throw new Error(`OpenCascade shell failed for solid '${name}'.`);
          }
          const result = thick.Shape();
          childShape.delete?.();
          return result;
        } finally {
          thick.delete();
        }
      } finally {
        closingList.delete();
      }
    } catch {
      return childShape;
    }
  }

  private applyMatrixTransform(shape: TopoDS_Shape, m: Mat4, name: string): TopoDS_Shape {
    const oc = this.oc;
    const eps = 1e-9;

    const m0 = m[0],
      m1 = m[1],
      m2 = m[2],
      m4 = m[4],
      m5 = m[5],
      m6 = m[6],
      m8 = m[8],
      m9 = m[9],
      m10 = m[10],
      tx = m[12],
      ty = m[13],
      tz = m[14];

    const hasTranslation = Math.abs(tx) > eps || Math.abs(ty) > eps || Math.abs(tz) > eps;
    const isLinearIdentity =
      Math.abs(m0 - 1) <= eps &&
      Math.abs(m5 - 1) <= eps &&
      Math.abs(m10 - 1) <= eps &&
      Math.abs(m1) <= eps &&
      Math.abs(m2) <= eps &&
      Math.abs(m4) <= eps &&
      Math.abs(m6) <= eps &&
      Math.abs(m8) <= eps &&
      Math.abs(m9) <= eps;

    if (isLinearIdentity && !hasTranslation) {
      return shape;
    }

    // Check if the 3x3 linear block is a rigid rotation + positive uniform scale
    const n0 = m0 * m0 + m1 * m1 + m2 * m2;
    const n1 = m4 * m4 + m5 * m5 + m6 * m6;
    const n2 = m8 * m8 + m9 * m9 + m10 * m10;
    const d01 = m0 * m4 + m1 * m5 + m2 * m6;
    const d02 = m0 * m8 + m1 * m9 + m2 * m10;
    const d12 = m4 * m8 + m5 * m9 + m6 * m10;
    const det = m0 * (m5 * m10 - m6 * m9) - m4 * (m1 * m10 - m2 * m9) + m8 * (m1 * m6 - m2 * m5);

    const orthoTol = 1e-6;
    const isSimilarity =
      det > eps &&
      Math.abs(n0 - n1) <= orthoTol * Math.max(1, n0) &&
      Math.abs(n0 - n2) <= orthoTol * Math.max(1, n0) &&
      Math.abs(d01) <= orthoTol * Math.max(1, n0) &&
      Math.abs(d02) <= orthoTol * Math.max(1, n0) &&
      Math.abs(d12) <= orthoTol * Math.max(1, n0);

    if (isSimilarity && oc.gp_Trsf_1 && oc.BRepBuilderAPI_Transform_2) {
      const trsf = new oc.gp_Trsf_1();
      let vec: { delete?(): void } | undefined;
      let pnt: { delete?(): void } | undefined;
      let dir: { delete?(): void } | undefined;
      let ax1: { delete?(): void } | undefined;
      let xform: { IsDone?(): boolean; Shape(): TopoDS_Shape; delete?(): void } | undefined;
      try {
        const scale = Math.sqrt(n0);
        const isPureDiagScale =
          !hasTranslation &&
          Math.abs(m1) <= eps &&
          Math.abs(m2) <= eps &&
          Math.abs(m4) <= eps &&
          Math.abs(m6) <= eps &&
          Math.abs(m8) <= eps &&
          Math.abs(m9) <= eps &&
          Math.abs(m0 - scale) <= orthoTol &&
          Math.abs(m5 - scale) <= orthoTol &&
          Math.abs(m10 - scale) <= orthoTol;

        const isPureRotation = !hasTranslation && Math.abs(scale - 1) <= orthoTol && !isLinearIdentity;

        if (isLinearIdentity && oc.gp_Vec_4 && trsf.SetTranslation_1) {
          vec = new oc.gp_Vec_4(tx, ty, tz);
          trsf.SetTranslation_1(vec);
        } else if (isPureDiagScale && oc.gp_Pnt_3 && (trsf.SetScale || trsf.SetScale_1)) {
          pnt = new oc.gp_Pnt_3(0, 0, 0);
          if (trsf.SetScale) {
            trsf.SetScale(pnt, scale);
          } else {
            trsf.SetScale_1?.(pnt, scale);
          }
        } else if (isPureRotation && oc.gp_Pnt_3 && oc.gp_Dir_4 && oc.gp_Ax1_2 && trsf.SetRotation_1) {
          const { axis, angle } = extractAxisAngle(m0, m1, m2, m4, m5, m6, m8, m9, m10);
          pnt = new oc.gp_Pnt_3(0, 0, 0);
          dir = new oc.gp_Dir_4(axis[0], axis[1], axis[2]);
          ax1 = new oc.gp_Ax1_2(pnt, dir);
          trsf.SetRotation_1(ax1, angle);
        } else if (trsf.SetValues) {
          trsf.SetValues(m0, m4, m8, tx, m1, m5, m9, ty, m2, m6, m10, tz);
        } else {
          throw new Error(`OpenCascade gp_Trsf cannot represent composed transform for solid '${name}'.`);
        }

        xform = new oc.BRepBuilderAPI_Transform_2(shape, trsf, true);
        if (xform.IsDone && !xform.IsDone()) {
          throw new Error(`OpenCascade BRepBuilderAPI_Transform_2 failed for solid '${name}'.`);
        }
        return xform.Shape();
      } finally {
        xform?.delete?.();
        ax1?.delete?.();
        dir?.delete?.();
        pnt?.delete?.();
        vec?.delete?.();
        trsf.delete?.();
      }
    }

    if (!oc.gp_GTrsf_1 || !oc.BRepBuilderAPI_GTransform_2) {
      throw new Error(
        `OpenCascade instance does not provide gp_GTrsf_1 / BRepBuilderAPI_GTransform_2 for affine transform on '${name}'.`,
      );
    }

    const gtrsf = new oc.gp_GTrsf_1();
    let gxform: { IsDone?(): boolean; Shape(): TopoDS_Shape; delete?(): void } | undefined;
    try {
      gtrsf.SetValue(1, 1, m0);
      gtrsf.SetValue(1, 2, m4);
      gtrsf.SetValue(1, 3, m8);
      gtrsf.SetValue(1, 4, tx);
      gtrsf.SetValue(2, 1, m1);
      gtrsf.SetValue(2, 2, m5);
      gtrsf.SetValue(2, 3, m9);
      gtrsf.SetValue(2, 4, ty);
      gtrsf.SetValue(3, 1, m2);
      gtrsf.SetValue(3, 2, m6);
      gtrsf.SetValue(3, 3, m10);
      gtrsf.SetValue(3, 4, tz);

      gxform = new oc.BRepBuilderAPI_GTransform_2(shape, gtrsf, true);
      if (gxform.IsDone && !gxform.IsDone()) {
        throw new Error(`OpenCascade BRepBuilderAPI_GTransform_2 failed for solid '${name}'.`);
      }
      return gxform.Shape();
    } finally {
      gxform?.delete?.();
      gtrsf.delete?.();
    }
  }

  private appendFaceTriangulation(
    oc: OpenCascadeInstance,
    rawFace: TopoDS_Shape,
    vertices: number[],
    normals: number[],
    indices: number[],
  ): void {
    const face = oc.TopoDS.Face_1(rawFace);
    const location = new oc.TopLoc_Location_1();
    try {
      const hTriangulation = oc.BRep_Tool.Triangulation(face, location);
      try {
        if (hTriangulation.IsNull()) {
          return;
        }
        const tri = hTriangulation.get();
        const hasIdentityLoc = typeof location.IsIdentity === "function" && location.IsIdentity();
        const trsf = hasIdentityLoc ? undefined : location.Transformation();
        const isReversed =
          oc.TopAbs_Orientation !== undefined &&
          typeof face.Orientation_1 === "function" &&
          face.Orientation_1() === oc.TopAbs_Orientation.TopAbs_REVERSED;

        try {
          const nbTriangles = tri.NbTriangles();
          if (nbTriangles <= 0) return;

          if (typeof tri.NbNodes === "function") {
            const nbNodes = tri.NbNodes();
            if (nbNodes <= 0) return;

            const baseVertex = vertices.length / 3;
            for (let n = 1; n <= nbNodes; n++) {
              const rawNode = tri.Node(n);
              const pt = trsf ? rawNode.Transformed(trsf) : rawNode;
              vertices.push(pt.X(), pt.Y(), pt.Z());
              normals.push(0, 0, 0);
              if (pt !== rawNode) pt.delete();
              rawNode.delete();
            }

            for (let t = 1; t <= nbTriangles; t++) {
              const triangle = tri.Triangle(t);
              const i1 = triangle.Value(1);
              const rawI2 = triangle.Value(2);
              const rawI3 = triangle.Value(3);
              triangle.delete();

              const i2 = isReversed ? rawI3 : rawI2;
              const i3 = isReversed ? rawI2 : rawI3;
              const a = baseVertex + i1 - 1;
              const b = baseVertex + i2 - 1;
              const c = baseVertex + i3 - 1;
              indices.push(a, b, c);

              const ia = a * 3;
              const ib = b * 3;
              const ic = c * 3;
              const ux = (vertices[ib] ?? 0) - (vertices[ia] ?? 0);
              const uy = (vertices[ib + 1] ?? 0) - (vertices[ia + 1] ?? 0);
              const uz = (vertices[ib + 2] ?? 0) - (vertices[ia + 2] ?? 0);
              const vx = (vertices[ic] ?? 0) - (vertices[ia] ?? 0);
              const vy = (vertices[ic + 1] ?? 0) - (vertices[ia + 1] ?? 0);
              const vz = (vertices[ic + 2] ?? 0) - (vertices[ia + 2] ?? 0);
              const nx = uy * vz - uz * vy;
              const ny = uz * vx - ux * vz;
              const nz = ux * vy - uy * vx;

              normals[ia] = (normals[ia] ?? 0) + nx;
              normals[ia + 1] = (normals[ia + 1] ?? 0) + ny;
              normals[ia + 2] = (normals[ia + 2] ?? 0) + nz;
              normals[ib] = (normals[ib] ?? 0) + nx;
              normals[ib + 1] = (normals[ib + 1] ?? 0) + ny;
              normals[ib + 2] = (normals[ib + 2] ?? 0) + nz;
              normals[ic] = (normals[ic] ?? 0) + nx;
              normals[ic + 1] = (normals[ic + 1] ?? 0) + ny;
              normals[ic + 2] = (normals[ic + 2] ?? 0) + nz;
            }

            for (let n = 0; n < nbNodes; n++) {
              const idx = (baseVertex + n) * 3;
              const nx = normals[idx] ?? 0;
              const ny = normals[idx + 1] ?? 0;
              const nz = normals[idx + 2] ?? 0;
              const len = Math.hypot(nx, ny, nz);
              if (len > 1e-12) {
                normals[idx] = nx / len;
                normals[idx + 1] = ny / len;
                normals[idx + 2] = nz / len;
              } else {
                normals[idx] = 0;
                normals[idx + 1] = 0;
                normals[idx + 2] = 1;
              }
            }
          } else {
            for (let t = 1; t <= nbTriangles; t++) {
              const triangle = tri.Triangle(t);
              const i1 = triangle.Value(1);
              const rawI2 = triangle.Value(2);
              const rawI3 = triangle.Value(3);
              triangle.delete();

              const i2 = isReversed ? rawI3 : rawI2;
              const i3 = isReversed ? rawI2 : rawI3;

              const r1 = tri.Node(i1);
              const r2 = tri.Node(i2);
              const r3 = tri.Node(i3);
              const p1 = trsf ? r1.Transformed(trsf) : r1;
              const p2 = trsf ? r2.Transformed(trsf) : r2;
              const p3 = trsf ? r3.Transformed(trsf) : r3;

              const ux = p2.X() - p1.X();
              const uy = p2.Y() - p1.Y();
              const uz = p2.Z() - p1.Z();
              const vx = p3.X() - p1.X();
              const vy = p3.Y() - p1.Y();
              const vz = p3.Z() - p1.Z();
              const nxRaw = uy * vz - uz * vy;
              const nyRaw = uz * vx - ux * vz;
              const nzRaw = ux * vy - uy * vx;
              const len = Math.hypot(nxRaw, nyRaw, nzRaw) || 1;
              const nx = nxRaw / len;
              const ny = nyRaw / len;
              const nz = nzRaw / len;

              const base = vertices.length / 3;
              vertices.push(p1.X(), p1.Y(), p1.Z(), p2.X(), p2.Y(), p2.Z(), p3.X(), p3.Y(), p3.Z());
              normals.push(nx, ny, nz, nx, ny, nz, nx, ny, nz);
              indices.push(base, base + 1, base + 2);

              if (p1 !== r1) p1.delete();
              if (p2 !== r2) p2.delete();
              if (p3 !== r3) p3.delete();
              r1.delete();
              r2.delete();
              r3.delete();
            }
          }
        } finally {
          if (trsf && typeof (trsf as { delete?: () => void }).delete === "function") {
            (trsf as { delete: () => void }).delete();
          }
        }
      } finally {
        hTriangulation.delete?.();
      }
    } finally {
      location.delete();
      face.delete();
    }
  }
}

function extractAxisAngle(
  m0: number,
  m1: number,
  m2: number,
  m4: number,
  m5: number,
  m6: number,
  m8: number,
  m9: number,
  m10: number,
): { axis: [number, number, number]; angle: number } {
  const trace = m0 + m5 + m10;
  const cosTheta = Math.max(-1, Math.min(1, (trace - 1) / 2));
  const angle = Math.acos(cosTheta);

  if (angle < 1e-9) {
    return { axis: [0, 0, 1], angle: 0 };
  }

  if (Math.PI - angle < 1e-6) {
    let x = 0;
    let y = 0;
    let z = 0;
    if (m0 >= m5 && m0 >= m10) {
      x = Math.sqrt(Math.max(0, (m0 + 1) / 2));
      y = x > 1e-9 ? (m1 + m4) / (4 * x) : 0;
      z = x > 1e-9 ? (m2 + m8) / (4 * x) : 0;
    } else if (m5 >= m10) {
      y = Math.sqrt(Math.max(0, (m5 + 1) / 2));
      x = y > 1e-9 ? (m1 + m4) / (4 * y) : 0;
      z = y > 1e-9 ? (m6 + m9) / (4 * y) : 0;
    } else {
      z = Math.sqrt(Math.max(0, (m10 + 1) / 2));
      x = z > 1e-9 ? (m2 + m8) / (4 * z) : 0;
      y = z > 1e-9 ? (m6 + m9) / (4 * z) : 0;
    }
    const len = Math.hypot(x, y, z) || 1;
    return { axis: [x / len, y / len, z / len], angle };
  }

  const rx = m6 - m9;
  const ry = m8 - m2;
  const rz = m1 - m4;
  const len = Math.hypot(rx, ry, rz) || 1;
  return { axis: [rx / len, ry / len, rz / len], angle };
}
