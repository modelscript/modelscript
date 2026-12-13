// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — Analytic B-Rep / STEP AP242 & Dual-Contour STL Export Bridge.
 *
 * Dual-track router for `CadProgramIR`:
 *   - Track B (`analytic_brep`): Lowers exact analytic primitives, CSG, shells,
 *     and patterns to `@modelscript/cad`'s `Solid` AST and compiles exact
 *     ISO-10303-21 STEP via `compileToStep`.
 *   - Track A (`hybrid_sdf`): Routes organic/lattice/smooth-blend/sketch models
 *     (e.g. `gyroid`, `smooth_union`, `capsule`, `extrude`, `revolve`) to
 *     interval-pruned Dual Contouring + ASCII STL export.
 */

import { intersect, subtract, union } from "../booleans.js";
import type { ManifoldSurfaceMesh } from "../manifold-worker.js";
import { exportMeshToAsciiStl } from "../orthographic-render.js";
import { box, cylinder, shell, sphere, torus } from "../primitives.js";
import { compileToStep, type StepCompileOptions } from "../step-compiler.js";
import { mirror, rotate, translate } from "../transforms.js";
import type { Solid } from "../types.js";
import type { BidirectionalCadSession } from "./bidirectional-sync.js";
import {
  evalCadCompare,
  evalCadNumericExpr,
  type CadFeatureNode,
  type CadFnDecl,
  type CadProgramIR,
  type CadTransform,
} from "./cad-ir.js";
import type { DualContourStats, Point3Tuple } from "./sdf-tape.js";

export type CadGeometryTrack = "analytic_brep" | "hybrid_sdf";

export interface CadTrackClassification {
  readonly track: CadGeometryTrack;
  readonly nonAnalyticFeatures: readonly string[];
}

export interface CadStepExportResult {
  readonly ok: boolean;
  readonly track: CadGeometryTrack;
  readonly stepText?: string | undefined;
  readonly nonAnalyticFeatures: readonly string[];
  readonly entityCount: number;
}

export interface CadStlExportResult {
  readonly stlText: string;
  readonly stats: DualContourStats;
}

function hasNonAnalyticNode(node: CadFeatureNode, fnMap: ReadonlyMap<string, CadFnDecl>): boolean {
  switch (node.kind) {
    case "gyroid":
    case "smooth_union":
    case "smooth_subtract":
    case "offset":
    case "capsule":
    case "extrude":
    case "revolve":
      return true;
    case "ref":
    case "box":
    case "sphere":
    case "cylinder":
    case "cone":
    case "torus":
      return false;
    case "call": {
      const fn = fnMap.get(node.fnName);
      return fn ? hasNonAnalyticNode(fn.body, fnMap) : true;
    }
    case "union":
    case "intersect":
      return node.items.some((n) => hasNonAnalyticNode(n, fnMap));
    case "subtract":
      return hasNonAnalyticNode(node.base, fnMap) || hasNonAnalyticNode(node.tool, fnMap);
    case "shell":
      return hasNonAnalyticNode(node.target, fnMap);
    case "if":
      return hasNonAnalyticNode(node.thenBranch, fnMap) || hasNonAnalyticNode(node.elseBranch, fnMap);
    case "pattern_linear":
    case "pattern_circular":
      return hasNonAnalyticNode(node.body, fnMap);
  }
}

/**
 * Classifies whether a `CadProgramIR` can be lowered cleanly to exact analytic
 * B-Rep STEP AP242 (`analytic_brep`) or requires the hybrid SDF mesh track (`hybrid_sdf`).
 */
export function classifyCadIrTrack(ir: CadProgramIR): CadTrackClassification {
  const fnMap = new Map<string, CadFnDecl>();
  for (const fn of ir.functions) {
    fnMap.set(fn.name, fn);
  }
  const nonAnalyticFeatures: string[] = [];
  for (const feat of ir.features) {
    if (hasNonAnalyticNode(feat.body, fnMap)) {
      nonAnalyticFeatures.push(feat.id);
    }
  }
  return {
    track: nonAnalyticFeatures.length === 0 ? "analytic_brep" : "hybrid_sdf",
    nonAnalyticFeatures,
  };
}

function applySolidTransforms(
  solid: Solid,
  transforms: readonly CadTransform[],
  params: ReadonlyMap<string, number>,
): Solid {
  let out = solid;
  for (const tr of transforms) {
    switch (tr.kind) {
      case "at":
        out = translate(out, [
          evalCadNumericExpr(tr.x, params),
          evalCadNumericExpr(tr.y, params),
          evalCadNumericExpr(tr.z, params),
        ]);
        break;
      case "rotX":
        out = rotate(out, [1, 0, 0], (evalCadNumericExpr(tr.angle, params) * 180) / Math.PI);
        break;
      case "rotY":
        out = rotate(out, [0, 1, 0], (evalCadNumericExpr(tr.angle, params) * 180) / Math.PI);
        break;
      case "rotZ":
        out = rotate(out, [0, 0, 1], (evalCadNumericExpr(tr.angle, params) * 180) / Math.PI);
        break;
      case "mirror":
        out = mirror(out, tr.axis === "x" ? "yz" : tr.axis === "y" ? "xz" : "xy");
        break;
    }
  }
  return out;
}

/**
 * Lowers an analytic-compatible {@link CadProgramIR} into `@modelscript/cad`'s
 * exact `Solid` AST for ISO-10303-21 STEP compilation.
 */
export function lowerCadIrToAnalyticSolid(ir: CadProgramIR, paramOverrides?: Record<string, number>): Solid {
  const params = new Map<string, number>();
  for (const p of ir.params) {
    params.set(p.name, p.value);
  }
  if (paramOverrides) {
    for (const [k, v] of Object.entries(paramOverrides)) {
      params.set(k, v);
    }
  }

  const fnMap = new Map<string, CadFnDecl>();
  for (const fn of ir.functions) {
    fnMap.set(fn.name, fn);
  }

  const featureSolids = new Map<string, Solid>();

  const lowerNode = (node: CadFeatureNode, featureId: string, scope: ReadonlyMap<string, number>): Solid => {
    let base: Solid;
    switch (node.kind) {
      case "ref": {
        const refSolid = featureSolids.get(node.name);
        if (!refSolid) {
          throw new Error(`Feature '${featureId}' referenced undefined feature '${node.name}'.`);
        }
        base = refSolid;
        break;
      }
      case "call": {
        const fn = fnMap.get(node.fnName);
        if (!fn) {
          throw new Error(`Feature '${featureId}' called undefined function '${node.fnName}'.`);
        }
        const localScope = new Map(scope);
        for (let i = 0; i < fn.params.length; i++) {
          localScope.set(fn.params[i]!, evalCadNumericExpr(node.args[i]!, scope));
        }
        base = lowerNode(fn.body, featureId, localScope);
        break;
      }
      case "box":
        base = box({
          width: evalCadNumericExpr(node.sx, scope),
          height: evalCadNumericExpr(node.sy, scope),
          depth: evalCadNumericExpr(node.sz, scope),
          name: featureId,
        });
        break;
      case "sphere":
        base = sphere({
          radius: evalCadNumericExpr(node.radius, scope),
          name: featureId,
        });
        break;
      case "cylinder":
        base = rotate(
          cylinder({
            radius: evalCadNumericExpr(node.radius, scope),
            height: evalCadNumericExpr(node.height, scope),
            name: featureId,
          }),
          [1, 0, 0],
          90,
        );
        break;
      case "cone": {
        const rBottom = evalCadNumericExpr(node.rBottom, scope);
        const rTop = evalCadNumericExpr(node.rTop, scope);
        base = rotate(
          cylinder({
            radius: Math.max(rBottom, rTop),
            radiusBottom: rBottom,
            radiusTop: rTop,
            height: evalCadNumericExpr(node.height, scope),
            name: featureId,
          }),
          [1, 0, 0],
          90,
        );
        break;
      }
      case "torus":
        base = rotate(
          torus({
            major: evalCadNumericExpr(node.majorR, scope),
            minor: evalCadNumericExpr(node.minorR, scope),
            name: featureId,
          }),
          [1, 0, 0],
          90,
        );
        break;
      case "union": {
        const children = node.items.map((it) => lowerNode(it, featureId, scope));
        base = children.length === 1 ? children[0]! : union(children[0]!, children[1]!, ...children.slice(2));
        break;
      }
      case "intersect": {
        let acc = lowerNode(node.items[0]!, featureId, scope);
        for (let i = 1; i < node.items.length; i++) {
          acc = intersect(acc, lowerNode(node.items[i]!, featureId, scope));
        }
        base = acc;
        break;
      }
      case "subtract":
        base = subtract(lowerNode(node.base, featureId, scope), lowerNode(node.tool, featureId, scope));
        break;
      case "shell":
        base = shell(lowerNode(node.target, featureId, scope), evalCadNumericExpr(node.value, scope));
        break;
      case "if": {
        const ok = evalCadCompare(evalCadNumericExpr(node.left, scope), node.op, evalCadNumericExpr(node.right, scope));
        base = lowerNode(ok ? node.thenBranch : node.elseBranch, featureId, scope);
        break;
      }
      case "pattern_linear": {
        const count = Math.max(1, Math.round(evalCadNumericExpr(node.count, scope)));
        const dx = evalCadNumericExpr(node.dx, scope);
        const dy = evalCadNumericExpr(node.dy, scope);
        const dz = evalCadNumericExpr(node.dz, scope);
        const instances: Solid[] = [];
        for (let i = 0; i < count; i++) {
          const item = lowerNode(node.body, `${featureId}_${i}`, scope);
          instances.push(i === 0 ? item : translate(item, [dx * i, dy * i, dz * i]));
        }
        base = instances.length === 1 ? instances[0]! : union(instances[0]!, instances[1]!, ...instances.slice(2));
        break;
      }
      case "pattern_circular": {
        const count = Math.max(1, Math.round(evalCadNumericExpr(node.count, scope)));
        const radius = evalCadNumericExpr(node.radius, scope);
        const instances: Solid[] = [];
        for (let i = 0; i < count; i++) {
          const theta = (2 * Math.PI * i) / count;
          const item = lowerNode(node.body, `${featureId}_${i}`, scope);
          instances.push(translate(item, [radius * Math.cos(theta), radius * Math.sin(theta), 0]));
        }
        base = instances.length === 1 ? instances[0]! : union(instances[0]!, instances[1]!, ...instances.slice(2));
        break;
      }
      case "gyroid":
      case "smooth_union":
      case "smooth_subtract":
      case "offset":
      case "capsule":
      case "extrude":
      case "revolve":
        throw new Error(
          `Feature '${featureId}' uses SDF-only operation '${node.kind}' which cannot be lowered to exact analytic STEP B-Rep.`,
        );
    }

    return applySolidTransforms(base, node.transforms, scope);
  };

  for (const feat of ir.features) {
    featureSolids.set(feat.id, lowerNode(feat.body, feat.id, params));
  }

  if (!ir.rootFeatureId) {
    throw new Error("CAD program has no root feature.");
  }
  const root = featureSolids.get(ir.rootFeatureId);
  if (!root) {
    throw new Error(`Root feature '${ir.rootFeatureId}' failed to lower.`);
  }
  return root;
}

/**
 * Exports a {@link BidirectionalCadSession} to exact ISO-10303-21 STEP when all
 * features lie on the `analytic_brep` track.
 */
export function exportCadSessionToStep(
  session: BidirectionalCadSession,
  productName?: string,
  options?: StepCompileOptions,
): CadStepExportResult {
  const ir = session.getIR();
  const classification = classifyCadIrTrack(ir);
  if (classification.track !== "analytic_brep") {
    return {
      ok: false,
      track: classification.track,
      nonAnalyticFeatures: classification.nonAnalyticFeatures,
      entityCount: 0,
    };
  }

  const solid = lowerCadIrToAnalyticSolid(ir, session.getParams());
  const stepText = compileToStep(solid, productName ?? ir.rootFeatureId ?? "modelscript_cad", options);
  const entityCount = (stepText.match(/^#\d+=/gm) ?? []).length;

  return {
    ok: true,
    track: "analytic_brep",
    stepText,
    nonAnalyticFeatures: [],
    entityCount,
  };
}

/**
 * Exports any {@link BidirectionalCadSession} (analytic or hybrid SDF) to ASCII STL
 * using interval-pruned Hermite Dual Contouring.
 */
export function exportCadSessionToStl(
  session: BidirectionalCadSession,
  min: Point3Tuple,
  max: Point3Tuple,
  depth = 4,
  name = "modelscript_cad",
): CadStlExportResult {
  const mesh = session.builder.extractDualContourMesh(session.getRootNode(), min, max, depth);
  const manifoldMesh: ManifoldSurfaceMesh = {
    vertices: mesh.vertices,
    indices: mesh.indices,
    normals: mesh.normals,
    faceTagIndices: new Uint32Array(mesh.stats.triangleCount),
    tags: [],
  };
  const stlText = exportMeshToAsciiStl(manifoldMesh, name);
  return { stlText, stats: mesh.stats };
}
