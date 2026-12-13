// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — Content-Addressed Incremental Feature DAG.
 *
 * Combines symbolic parameter tracking, memoized WASM 2D sketch solving,
 * zero-rebuild parameter-only updates when tape topology is unchanged,
 * content-addressed Dual Contour mesh caching, and bidirectional 3D surface drag.
 */

import { solveSketchWasm, type WasmSketchSolveResult, type WasmSketchSpec } from "./gcs-wasm.js";
import type {
  DualContourMeshResult,
  Point3Tuple,
  SdfNodeId,
  SdfTapeBuilder,
  SurfaceDragOptions,
  SurfaceDragResult,
} from "./sdf-tape.js";

export interface FeatureEvalContext {
  readonly builder: SdfTapeBuilder;
  readonly provenanceId: number;
  param(name: string): SdfNodeId;
  paramValue(name: string): number;
  sketch(id: string): WasmSketchSolveResult;
  feature(id: string): SdfNodeId;
}

export interface FeatureDagStats {
  readonly sketchCacheHits: number;
  readonly sketchRecomputes: number;
  readonly geometryRecomputes: number;
  readonly tapeRebuilt: boolean;
  readonly rootHash: string;
  readonly totalEvalMs: number;
}

export interface FeatureDagEvalResult {
  readonly rootNode: SdfNodeId;
  readonly stats: FeatureDagStats;
}

export interface DagSurfaceDragResult {
  readonly dragResult: SurfaceDragResult;
  readonly evalResult: FeatureDagEvalResult;
}

interface SketchFeatureDef {
  readonly kind: "sketch";
  readonly id: string;
  readonly deps: readonly string[];
  readonly buildSpec: (params: Record<string, number>) => WasmSketchSpec;
  readonly version: number;
}

interface GeometryFeatureDef {
  readonly kind: "geometry";
  readonly id: string;
  readonly deps: readonly string[];
  readonly provenanceId: number;
  readonly buildNode: (ctx: FeatureEvalContext) => SdfNodeId;
  readonly version: number;
}

type FeatureDef = SketchFeatureDef | GeometryFeatureDef;

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/**
 * Content-addressed incremental procedural+parametric feature DAG backed by
 * `SdfTapeBuilder` and the in-WASM 2D Geometric Constraint Solver.
 */
export class IncrementalCadGraph {
  readonly builder: SdfTapeBuilder;
  private readonly paramValues = new Map<string, number>();
  private readonly features = new Map<string, FeatureDef>();
  private readonly sketchCache = new Map<string, { inputHash: string; result: WasmSketchSolveResult }>();
  private readonly meshCache = new Map<string, DualContourMeshResult>();
  private versionCounter = 0;

  private lastRootId: string | null = null;
  private lastStructureHash: string | null = null;
  private lastRootNode: SdfNodeId | null = null;

  constructor(builder: SdfTapeBuilder) {
    this.builder = builder;
  }

  setParam(name: string, value: number): void {
    this.paramValues.set(name, value);
    // Keep live WASM parameter slot synchronized if already allocated on the active tape
    try {
      this.builder.setParam(name, value);
    } catch {
      // Parameter not yet allocated on the current tape; will be allocated on next tape build
    }
  }

  getParam(name: string): number {
    const val = this.paramValues.get(name);
    if (val === undefined) {
      throw new Error(`Unknown graph parameter '${name}'.`);
    }
    return val;
  }

  getParams(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [k, v] of this.paramValues) {
      out[k] = v;
    }
    return out;
  }

  addSketchFeature(
    id: string,
    deps: readonly string[],
    buildSpec: (params: Record<string, number>) => WasmSketchSpec,
  ): void {
    this.features.set(id, {
      kind: "sketch",
      id,
      deps: [...deps],
      buildSpec,
      version: ++this.versionCounter,
    });
    this.lastStructureHash = null;
  }

  addGeometryFeature(
    id: string,
    deps: readonly string[],
    provenanceId: number,
    buildNode: (ctx: FeatureEvalContext) => SdfNodeId,
  ): void {
    this.features.set(id, {
      kind: "geometry",
      id,
      deps: [...deps],
      provenanceId,
      buildNode,
      version: ++this.versionCounter,
    });
    this.lastStructureHash = null;
  }

  private topoOrder(rootFeatureId: string): FeatureDef[] {
    const order: FeatureDef[] = [];
    const state = new Map<string, "visiting" | "visited">();

    const visit = (id: string): void => {
      const s = state.get(id);
      if (s === "visited") return;
      if (s === "visiting") {
        throw new Error(`Cycle detected in CAD feature DAG at '${id}'.`);
      }
      const def = this.features.get(id);
      if (!def) {
        throw new Error(`Unknown CAD feature '${id}'.`);
      }
      state.set(id, "visiting");
      for (const dep of def.deps) {
        if (this.features.has(dep)) {
          visit(dep);
        }
      }
      state.set(id, "visited");
      order.push(def);
    };

    visit(rootFeatureId);
    return order;
  }

  /**
   * Incrementally evaluates `rootFeatureId`, memoizing 2D sketch solves by input hash
   * and skipping tape reconstruction when only symbolic `param()` values change.
   */
  evaluate(rootFeatureId: string): FeatureDagEvalResult {
    const t0 = performance.now();
    const ordered = this.topoOrder(rootFeatureId);
    const paramSnapshot = this.getParams();

    let sketchCacheHits = 0;
    let sketchRecomputes = 0;
    const sketchResults = new Map<string, WasmSketchSolveResult>();
    const structureParts: string[] = [];

    for (const def of ordered) {
      if (def.kind === "sketch") {
        const spec = def.buildSpec(paramSnapshot);
        const inputHash = fnv1aHex(JSON.stringify({ v: def.version, spec }));
        const cached = this.sketchCache.get(def.id);
        let result: WasmSketchSolveResult;
        if (cached && cached.inputHash === inputHash) {
          result = cached.result;
          sketchCacheHits++;
        } else {
          result = solveSketchWasm(this.builder, spec);
          this.sketchCache.set(def.id, { inputHash, result });
          sketchRecomputes++;
        }
        sketchResults.set(def.id, result);
        structureParts.push(`S:${def.id}:${inputHash}:${fnv1aHex(JSON.stringify(result))}`);
      } else {
        structureParts.push(`G:${def.id}:${def.version}:${def.provenanceId}`);
      }
    }

    const structureHash = fnv1aHex(structureParts.join("|"));
    const rootHash = fnv1aHex(`${structureHash}|${JSON.stringify(paramSnapshot)}`);

    let geometryRecomputes = 0;
    let tapeRebuilt = false;
    let rootNode: SdfNodeId;

    if (this.lastRootId === rootFeatureId && this.lastStructureHash === structureHash && this.lastRootNode !== null) {
      for (const [k, v] of this.paramValues) {
        this.builder.setParam(k, v);
      }
      rootNode = this.lastRootNode;
    } else {
      this.builder.reset();
      for (const [k, v] of this.paramValues) {
        this.builder.param(k, v);
      }
      const geomNodes = new Map<string, SdfNodeId>();

      for (const def of ordered) {
        if (def.kind !== "geometry") continue;
        const ctx: FeatureEvalContext = {
          builder: this.builder,
          provenanceId: def.provenanceId,
          param: (name: string) => {
            const val = this.paramValues.get(name);
            if (val === undefined) {
              throw new Error(`Feature '${def.id}' referenced unknown parameter '${name}'.`);
            }
            return this.builder.param(name, val);
          },
          paramValue: (name: string) => this.getParam(name),
          sketch: (id: string) => {
            const sk = sketchResults.get(id);
            if (!sk) {
              throw new Error(`Feature '${def.id}' referenced unknown or undeclared sketch '${id}'.`);
            }
            return sk;
          },
          feature: (id: string) => {
            const node = geomNodes.get(id);
            if (!node) {
              throw new Error(`Feature '${def.id}' referenced unknown or undeclared geometry '${id}'.`);
            }
            return node;
          },
        };
        geomNodes.set(def.id, def.buildNode(ctx));
        geometryRecomputes++;
      }

      const finalNode = geomNodes.get(rootFeatureId);
      if (!finalNode) {
        throw new Error(`Root feature '${rootFeatureId}' is not a geometry feature.`);
      }
      rootNode = finalNode;
      this.lastRootId = rootFeatureId;
      this.lastStructureHash = structureHash;
      this.lastRootNode = rootNode;
      tapeRebuilt = true;
    }

    return {
      rootNode,
      stats: {
        sketchCacheHits,
        sketchRecomputes,
        geometryRecomputes,
        tapeRebuilt,
        rootHash,
        totalEvalMs: performance.now() - t0,
      },
    };
  }

  /**
   * Extracts or retrieves a content-addressed Dual Contour mesh for `rootFeatureId`.
   */
  extractMesh(
    rootFeatureId: string,
    min: Point3Tuple,
    max: Point3Tuple,
    depth = 4,
  ): { mesh: DualContourMeshResult; evalResult: FeatureDagEvalResult; cacheHit: boolean } {
    const evalResult = this.evaluate(rootFeatureId);
    const meshKey = `${evalResult.stats.rootHash}:${min.join(",")}:${max.join(",")}:${depth}`;
    const cached = this.meshCache.get(meshKey);
    if (cached) {
      return { mesh: cached, evalResult, cacheHit: true };
    }
    const mesh = this.builder.extractDualContourMesh(evalResult.rootNode, min, max, depth);
    this.meshCache.set(meshKey, mesh);
    return { mesh, evalResult, cacheHit: false };
  }

  /**
   * Bidirectional 3D surface drag: updates graph parameters via exact autodiff
   * so the surface passes through `targetPoint`, then incrementally re-evaluates.
   */
  dragSurface(rootFeatureId: string, targetPoint: Point3Tuple, options: SurfaceDragOptions = {}): DagSurfaceDragResult {
    const initial = this.evaluate(rootFeatureId);
    const dragResult = this.builder.solveSurfaceDrag(initial.rootNode, targetPoint, options);
    for (const [k, v] of Object.entries(dragResult.updatedParams)) {
      this.paramValues.set(k, v);
    }
    const evalResult = this.evaluate(rootFeatureId);
    return { dragResult, evalResult };
  }
}
