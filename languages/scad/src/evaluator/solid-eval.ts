// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  box,
  chamfer,
  computeSolidAABB,
  cylinder,
  fillet,
  intersect,
  linearExtrude,
  mirror,
  parseObjMesh,
  parseStlMesh,
  polyhedron,
  revolve,
  rotate,
  scale,
  SolidKind,
  sphere,
  subtract,
  tagPatch,
  torus,
  translate,
  union,
  type BoundaryPatchType,
  type Solid,
  type SolidSourceMetadata,
  type Vec3,
} from "@modelscript/cad";
import type { ScadModifierChar } from "../feature-tree.js";
import { ScadPatcher, type ScadCstNode } from "../patcher.js";
import { extractModifierChar, extractSlotVariable, findChildByType, findPrecedingModifier } from "./cst-helpers.js";
import { evaluateArgumentList, evaluateScadExpression, type ExprEvalContext } from "./expr-eval.js";
import {
  buildRotateExtrudeSolid,
  buildSurfaceSolid,
  computeConvexHull3D,
  extract2DProfile,
  extractSolidVertices,
  importSvgToSolid,
  loadedMeshToSolid,
  minkowskiPair,
  offsetPolygon2D,
  projectSolidToZ0,
} from "./geometry-helpers.js";
import { buildVectorTextSolid } from "./stroke-font.js";
import { applyEulerRotation, parseScadColor, Scope, withSolidColor, type ScadValue } from "./types.js";

export interface SolidEvalContext extends ExprEvalContext {
  readonly ghostSolids: Solid[];
  evaluateStatement(stmtNode: ScadCstNode, scope: Scope, outSolids: Solid[], modifier?: ScadModifierChar | null): void;
  resolveExternalFileContent(filename: string): string | undefined;
}

/**
 * Evaluates OpenSCAD `rotate` arguments supporting both Euler vector syntax (`rotate([rx, ry, rz])`)
 * and scalar/axis-angle syntax (`rotate(a)` or `rotate(a = 45, v = [0, 1, 0])`).
 */
export function applyScadRotation(
  target: Solid,
  args: { positional: ScadValue[]; named: Map<string, ScadValue> },
  sourceMeta?: SolidSourceMetadata,
): Solid {
  const aArg = args.positional[0] ?? args.named.get("a");
  const vArg = args.positional[1] ?? args.named.get("v");

  if (typeof aArg === "number") {
    const axis: Vec3 = Array.isArray(vArg)
      ? [Number(vArg[0] ?? 0), Number(vArg[1] ?? 0), Number(vArg[2] ?? 0)]
      : [0, 0, 1];
    const len = Math.hypot(axis[0], axis[1], axis[2]) || 1;
    const normAxis: Vec3 = [axis[0] / len, axis[1] / len, axis[2] / len];
    const eulerApprox: Vec3 = [normAxis[0] * aArg, normAxis[1] * aArg, normAxis[2] * aArg];
    const meta = sourceMeta ? { ...sourceMeta, rotation: eulerApprox } : { rotation: eulerApprox };
    return rotate(target, normAxis, aArg, meta);
  }

  const vecSource = Array.isArray(aArg) ? aArg : Array.isArray(vArg) ? vArg : [0, 0, 0];
  const vec: Vec3 = [Number(vecSource[0] ?? 0), Number(vecSource[1] ?? 0), Number(vecSource[2] ?? 0)];
  return applyEulerRotation(target, vec, sourceMeta ? { ...sourceMeta, rotation: vec } : { rotation: vec });
}

/**
 * Recursively updates 2D `ExtrusionSolid` leaf nodes inside boolean and transform CSG subtrees
 * with the target `linear_extrude` height, twist, and scale parameters.
 */
export function applyLinearExtrudeToTree(solid: Solid, height: number, twist?: number, scaleVal?: number): Solid {
  switch (solid.kind) {
    case SolidKind.Extrusion:
      return linearExtrude(solid.polygon, height, {
        twist: twist ?? solid.twist,
        scale: scaleVal ?? solid.scale,
        name: solid.name,
        sourceMetadata: solid.sourceMetadata,
      });
    case SolidKind.Union:
      return union(
        applyLinearExtrudeToTree(solid.left, height, twist, scaleVal),
        applyLinearExtrudeToTree(solid.right, height, twist, scaleVal),
      );
    case SolidKind.Subtract:
      return subtract(
        applyLinearExtrudeToTree(solid.left, height, twist, scaleVal),
        applyLinearExtrudeToTree(solid.right, height, twist, scaleVal),
      );
    case SolidKind.Intersect:
      return intersect(
        applyLinearExtrudeToTree(solid.left, height, twist, scaleVal),
        applyLinearExtrudeToTree(solid.right, height, twist, scaleVal),
      );
    case SolidKind.Transform:
      return Object.freeze({
        ...solid,
        child: applyLinearExtrudeToTree(solid.child, height, twist, scaleVal),
      }) as Solid;
    case SolidKind.TaggedPatch:
      return tagPatch(applyLinearExtrudeToTree(solid.child, height, twist, scaleVal), solid.tag);
    default:
      return solid;
  }
}

/**
 * Recursively offsets 2D/extruded profiles within a solid tree using edge-normal offsetting.
 */
export function applyOffsetToTree(solid: Solid, d: number): Solid {
  if (Math.abs(d) <= 1e-9) return solid;
  switch (solid.kind) {
    case SolidKind.Extrusion: {
      if (solid.polygon.length >= 3) {
        const offsetPoly = offsetPolygon2D(
          solid.polygon.map(([x, y]) => [x, y]),
          d,
        );
        return linearExtrude(offsetPoly, solid.height ?? 1.0, {
          twist: solid.twist,
          scale: solid.scale,
          name: solid.name,
          sourceMetadata: solid.sourceMetadata,
        });
      }
      return solid;
    }
    case SolidKind.Cylinder: {
      const newR = Math.max(1e-4, solid.radius + d);
      return cylinder({ radius: newR, height: solid.height, segments: solid.segments });
    }
    case SolidKind.Box: {
      return box({
        width: Math.max(1e-4, solid.width + 2 * d),
        height: solid.height,
        depth: Math.max(1e-4, solid.depth + 2 * d),
      });
    }
    case SolidKind.Transform:
      return Object.freeze({
        ...solid,
        child: applyOffsetToTree(solid.child, d),
      }) as Solid;
    case SolidKind.Union:
    case SolidKind.Subtract:
    case SolidKind.Intersect:
      return Object.freeze({
        ...solid,
        left: applyOffsetToTree(solid.left, d),
        right: applyOffsetToTree(solid.right, d),
      }) as Solid;
    case SolidKind.TaggedPatch:
      return tagPatch(applyOffsetToTree(solid.child, d), solid.tag);
    default:
      return solid;
  }
}

/**
 * Decomposes a 4x3 or 4x4 affine transformation matrix into scale, rotation (axis-angle),
 * mirror (if negative determinant), and translation.
 */
export function applyMultmatrix(
  target: Solid,
  args: { positional: ScadValue[]; named: Map<string, ScadValue> },
  sourceMeta?: SolidSourceMetadata,
): Solid {
  const m = args.positional[0] ?? args.named.get("m");
  if (!Array.isArray(m) || m.length < 3) return target;
  const r0 = Array.isArray(m[0]) ? m[0] : [1, 0, 0, 0];
  const r1 = Array.isArray(m[1]) ? m[1] : [0, 1, 0, 0];
  const r2 = Array.isArray(m[2]) ? m[2] : [0, 0, 1, 0];
  const m00 = Number(r0[0] ?? 1),
    m01 = Number(r0[1] ?? 0),
    m02 = Number(r0[2] ?? 0),
    tx = Number(r0[3] ?? 0);
  const m10 = Number(r1[0] ?? 0),
    m11 = Number(r1[1] ?? 1),
    m12 = Number(r1[2] ?? 0),
    ty = Number(r1[3] ?? 0);
  const m20 = Number(r2[0] ?? 0),
    m21 = Number(r2[1] ?? 0),
    m22 = Number(r2[2] ?? 1),
    tz = Number(r2[3] ?? 0);

  let sx = Math.hypot(m00, m10, m20) || 1;
  const sy = Math.hypot(m01, m11, m21) || 1;
  const sz = Math.hypot(m02, m12, m22) || 1;

  const det = m00 * (m11 * m22 - m12 * m21) - m01 * (m10 * m22 - m12 * m20) + m02 * (m10 * m21 - m11 * m20);
  if (det < 0) sx = -sx;

  const u00 = m00 / sx,
    u01 = m01 / sy,
    u02 = m02 / sz;
  const u10 = m10 / sx,
    u11 = m11 / sy,
    u12 = m12 / sz;
  const u20 = m20 / sx,
    u21 = m21 / sy,
    u22 = m22 / sz;

  const trace = u00 + u11 + u22;
  let qx = 0,
    qy = 0,
    qz = 0,
    qw = 1;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1.0);
    qw = 0.25 / s;
    qx = (u21 - u12) * s;
    qy = (u02 - u20) * s;
    qz = (u10 - u01) * s;
  } else if (u00 > u11 && u00 > u22) {
    const s = 2.0 * Math.sqrt(1.0 + u00 - u11 - u22);
    qw = (u21 - u12) / s;
    qx = 0.25 * s;
    qy = (u01 + u10) / s;
    qz = (u02 + u20) / s;
  } else if (u11 > u22) {
    const s = 2.0 * Math.sqrt(1.0 + u11 - u00 - u22);
    qw = (u02 - u20) / s;
    qx = (u01 + u10) / s;
    qy = 0.25 * s;
    qz = (u12 + u21) / s;
  } else {
    const s = 2.0 * Math.sqrt(1.0 + u22 - u00 - u11);
    qw = (u10 - u01) / s;
    qx = (u02 + u20) / s;
    qy = (u12 + u21) / s;
    qz = 0.25 * s;
  }
  const qLen = Math.hypot(qx, qy, qz, qw) || 1;
  qx /= qLen;
  qy /= qLen;
  qz /= qLen;
  qw /= qLen;

  let transformed = target;
  if (sx < 0) {
    transformed = mirror(transformed, [1, 0, 0], sourceMeta);
    sx = -sx;
  }
  if (Math.abs(sx - 1) > 1e-6 || Math.abs(sy - 1) > 1e-6 || Math.abs(sz - 1) > 1e-6) {
    transformed = scale(transformed, [sx, sy, sz], sourceMeta);
  }
  const rotAngleDeg = (2 * Math.acos(Math.min(1, Math.max(-1, qw))) * 180) / Math.PI;
  if (Math.abs(rotAngleDeg) > 1e-4 && Math.abs(rotAngleDeg - 360) > 1e-4) {
    const sinHalf = Math.hypot(qx, qy, qz);
    if (sinHalf > 1e-6) {
      transformed = rotate(transformed, [qx / sinHalf, qy / sinHalf, qz / sinHalf], rotAngleDeg, sourceMeta);
    }
  }
  if (Math.abs(tx) > 1e-9 || Math.abs(ty) > 1e-9 || Math.abs(tz) > 1e-9) {
    transformed = translate(transformed, [tx, ty, tz], {
      ...sourceMeta,
      translation: [tx, ty, tz],
    });
  }
  return transformed;
}

/**
 * Resizes a target solid to match `newsize = [x, y, z]` using bounding-box ratios and `auto` flags.
 */
export function applyResize(
  target: Solid,
  args: { positional: ScadValue[]; named: Map<string, ScadValue> },
  sourceMeta?: SolidSourceMetadata,
): Solid {
  const newSizeVal = args.positional[0] ?? args.named.get("newsize");
  if (!Array.isArray(newSizeVal)) return target;
  const autoVal = args.positional[1] ?? args.named.get("auto") ?? false;
  const autoFlags: [boolean, boolean, boolean] = Array.isArray(autoVal)
    ? [Boolean(autoVal[0]), Boolean(autoVal[1]), Boolean(autoVal[2])]
    : [Boolean(autoVal), Boolean(autoVal), Boolean(autoVal)];

  const targetSize: [number, number, number] = [
    Number(newSizeVal[0] ?? 0),
    Number(newSizeVal[1] ?? 0),
    Number(newSizeVal[2] ?? 0),
  ];

  const bbox = computeSolidAABB(target);
  const curSize: [number, number, number] = [
    Math.max(1e-6, bbox.max[0] - bbox.min[0]),
    Math.max(1e-6, bbox.max[1] - bbox.min[1]),
    Math.max(1e-6, bbox.max[2] - bbox.min[2]),
  ];

  let explicitRatio = 1.0;
  for (let i = 0; i < 3; i++) {
    if (targetSize[i]! > 0) {
      explicitRatio = targetSize[i]! / curSize[i]!;
      break;
    }
  }
  const vec: Vec3 = [
    targetSize[0] > 0 ? targetSize[0] / curSize[0] : autoFlags[0] ? explicitRatio : 1.0,
    targetSize[1] > 0 ? targetSize[1] / curSize[1] : autoFlags[1] ? explicitRatio : 1.0,
    targetSize[2] > 0 ? targetSize[2] / curSize[2] : autoFlags[2] ? explicitRatio : 1.0,
  ];
  return scale(target, vec, sourceMeta ? { ...sourceMeta, scale: vec } : { scale: vec });
}

/**
 * Applies a single fluent CAD transformation or feature operation (`fillet`, `chamfer`, `translate`,
 * `rotate`, `scale`, `resize`, `mirror`, `color`) to `target`.
 */
export function applyMethod(
  target: Solid,
  method: string,
  args: { positional: ScadValue[]; named: Map<string, ScadValue> },
  sourceMeta?: SolidSourceMetadata,
): Solid {
  switch (method) {
    case "fillet": {
      const r = typeof args.positional[0] === "number" ? args.positional[0] : Number(args.named.get("r") ?? 1.0);
      return fillet(target, r);
    }
    case "chamfer": {
      const d = typeof args.positional[0] === "number" ? args.positional[0] : Number(args.named.get("d") ?? 1.0);
      return chamfer(target, d);
    }
    case "translate": {
      const v = args.positional[0] ?? args.named.get("v") ?? [0, 0, 0];
      const vec: Vec3 = Array.isArray(v)
        ? [Number(v[0] ?? 0), Number(v[1] ?? 0), Number(v[2] ?? 0)]
        : [Number(v), 0, 0];
      return translate(target, vec, sourceMeta ? { ...sourceMeta, translation: vec } : { translation: vec });
    }
    case "rotate": {
      return applyScadRotation(target, args, sourceMeta);
    }
    case "scale": {
      const v = args.positional[0] ?? args.named.get("v") ?? [1, 1, 1];
      const vec: Vec3 = Array.isArray(v)
        ? [Number(v[0] ?? 1), Number(v[1] ?? 1), Number(v[2] ?? 1)]
        : [Number(v), Number(v), Number(v)];
      return scale(target, vec, sourceMeta ? { ...sourceMeta, scale: vec } : { scale: vec });
    }
    case "resize": {
      return applyResize(target, args, sourceMeta);
    }
    case "mirror": {
      const v = args.positional[0] ?? args.named.get("v") ?? [0, 0, 1];
      const vec: Vec3 = Array.isArray(v)
        ? [Number(v[0] ?? 0), Number(v[1] ?? 0), Number(v[2] ?? 1)]
        : [Number(v), 0, 0];
      return mirror(target, vec, sourceMeta);
    }
    case "color": {
      const cArg = args.positional[0] ?? args.named.get("c");
      const alphaArg = args.positional[1] ?? args.named.get("alpha");
      return withSolidColor(target, parseScadColor(cArg, alphaArg));
    }
    default:
      return target;
  }
}

/**
 * Evaluates a fluent method-chained solid expression (`cube(...).translate(...).fillet(...)`),
 * recording source byte ranges on each transformation step for interactive 3D gizmo writeback.
 */
export function evaluateChainedSolid(chainedNode: ScadCstNode, scope: Scope, ctx: SolidEvalContext): Solid | null {
  const primaryNode = findChildByType(chainedNode, "PrimarySolid");
  if (!primaryNode) return null;

  let currentSolid = evaluatePrimarySolid(primaryNode, scope, ctx);
  if (!currentSolid) return null;

  for (let i = 0; i < chainedNode.childCount; i++) {
    const c = chainedNode.child(i);
    if (!c || c.type !== "MethodCall") continue;

    const methodNameNode = findChildByType(c, "MethodName") ?? findChildByType(c, "IDENTIFIER");
    const argListNode = findChildByType(c, "ArgumentList");
    const methodName = methodNameNode ? methodNameNode.text.trim() : "";
    const args = evaluateArgumentList(argListNode, scope, ctx);
    const startOffset = c.startIndex ?? c.startOffset ?? 0;
    const endOffset = c.endIndex ?? c.endOffset ?? 0;

    const sourceMeta: SolidSourceMetadata = {
      transformMethod: methodName,
      argIndex: 0,
      startOffset,
      endOffset,
      translateRange: methodName === "translate" ? { startOffset, endOffset, isFluent: true } : undefined,
      rotateRange: methodName === "rotate" ? { startOffset, endOffset, isFluent: true } : undefined,
      scaleRange: methodName === "scale" ? { startOffset, endOffset, isFluent: true } : undefined,
    };

    currentSolid = applyMethod(currentSolid, methodName, args, sourceMeta);
  }

  return currentSolid;
}

/**
 * Unwraps a `PrimarySolid` CST node and evaluates its underlying primitive or module call.
 */
export function evaluatePrimarySolid(primaryNode: ScadCstNode, scope: Scope, ctx: SolidEvalContext): Solid | null {
  const inner = primaryNode.child(0);
  if (!inner) return null;
  return tryEvaluateSolid(inner, scope, ctx);
}

/**
 * Evaluates a prefix-style OpenSCAD operation (`linear_extrude`, `rotate_extrude`, `tag_port`,
 * `union`, `difference`, `intersection`, `hull`, `minkowski`, `translate`, `rotate`, `scale`,
 * `resize`, `mirror`, `multmatrix`, `color`, `offset`) applied to a child statement or block.
 */
export function evaluatePrefixSolid(prefixNode: ScadCstNode, scope: Scope, ctx: SolidEvalContext): Solid | null {
  const opNode =
    findChildByType(prefixNode, "TransformOp") ??
    findChildByType(prefixNode, "LinearExtrudeOp") ??
    findChildByType(prefixNode, "BooleanOp") ??
    findChildByType(prefixNode, "TagPortOp") ??
    findChildByType(prefixNode, "ModuleInstantiation");
  const childNode =
    findChildByType(prefixNode, "Statement") ??
    findChildByType(prefixNode, "OperatorChildStatement") ??
    findChildByType(prefixNode, "BlockStatement");

  if (!opNode || !childNode) return null;

  const childMod = findPrecedingModifier(prefixNode, childNode);

  if (opNode.type === "ModuleInstantiation") {
    if (childMod === "*") {
      return tryEvaluateSolid(opNode, scope, ctx);
    }
    return tryEvaluateSolid(opNode, scope, ctx, childNode);
  }

  const opText = opNode.text.trim();

  // 0. LinearExtrudeOp: linear_extrude(height, twist, scale, center)
  if (opText.startsWith("linear_extrude")) {
    const argListNode = findChildByType(opNode, "ArgumentList");
    const args = evaluateArgumentList(argListNode, scope, ctx);
    const height = Number(args.positional[0] ?? args.named.get("height") ?? 10);
    const twist = args.named.has("twist") ? Number(args.named.get("twist")) : undefined;
    const scaleVal = args.named.has("scale") ? Number(args.named.get("scale")) : undefined;
    const center = Boolean(args.named.get("center") ?? false);

    const childSolids: Solid[] = [];
    ctx.evaluateStatement(childNode, scope, childSolids, childMod);
    if (childSolids.length > 0) {
      let combined = childSolids[0]!;
      for (let i = 1; i < childSolids.length; i++) {
        combined = union(combined, childSolids[i]!);
      }
      const extruded = applyLinearExtrudeToTree(combined, height, twist, scaleVal);
      return center ? translate(extruded, [0, 0, -height / 2]) : extruded;
    }
    return null;
  }

  // 0b. RotateExtrudeOp: rotate_extrude(angle, $fn)
  if (opText.startsWith("rotate_extrude")) {
    const argListNode = findChildByType(opNode, "ArgumentList");
    const args = evaluateArgumentList(argListNode, scope, ctx);
    const angle = Number(args.positional[0] ?? args.named.get("angle") ?? 360);
    const fn = Math.max(8, Number(args.named.get("$fn") ?? scope.getVar("$fn") ?? 24));

    const childSolids: Solid[] = [];
    ctx.evaluateStatement(childNode, scope, childSolids, childMod);
    if (childSolids.length > 0) {
      const first = childSolids[0]!;
      const profile = extract2DProfile(first);
      if (profile && profile.length >= 3) {
        if (Math.abs(angle) >= 359.999 && profile.every(([r]) => r >= -1e-4)) {
          return revolve(profile, angle, { segments: fn });
        }
        const revolved = buildRotateExtrudeSolid(profile, angle, fn);
        if (revolved) return revolved;
      }
      return first;
    }
    return null;
  }

  // Collect child solids (recording ghost range so transforms also position nested #/% ghosts)
  const ghostStart = ctx.ghostSolids.length;
  const childSolids: Solid[] = [];
  ctx.evaluateStatement(childNode, scope, childSolids, childMod);

  // 1. TagPortOp: tag_port("name", "type", normal)
  if (opNode.type === "TagPortOp" || opText.startsWith("tag_port")) {
    if (childSolids.length === 0) return null;
    const argListNode = findChildByType(opNode, "ArgumentList");
    const args = evaluateArgumentList(argListNode, scope, ctx);
    const portName = String(args.positional[0] ?? args.named.get("name") ?? "port");
    const portType = (args.positional[1] ?? args.named.get("type") ?? "mechanical_flange") as BoundaryPatchType;
    const rawNorm = args.positional[2] ?? args.named.get("normal");
    const normal: Vec3 | undefined = Array.isArray(rawNorm)
      ? [Number(rawNorm[0] ?? 0), Number(rawNorm[1] ?? 0), Number(rawNorm[2] ?? 1)]
      : undefined;

    let combinedChild = childSolids[0]!;
    for (let i = 1; i < childSolids.length; i++) {
      combinedChild = union(combinedChild, childSolids[i]!);
    }
    return tagPatch(combinedChild, { portName, portType, normal });
  }

  // 2. BooleanOp: union, difference, intersection, hull, minkowski
  if (opNode.type === "BooleanOp" || /^(union|difference|intersection|hull|minkowski)/.test(opText)) {
    if (childSolids.length === 0) return null;
    if (opText.startsWith("union")) {
      let acc = childSolids[0]!;
      for (let i = 1; i < childSolids.length; i++) {
        acc = union(acc, childSolids[i]!);
      }
      return acc;
    }
    if (opText.startsWith("hull")) {
      const allVerts: Vec3[] = [];
      for (const s of childSolids) {
        allVerts.push(...extractSolidVertices(s));
      }
      const hullData = computeConvexHull3D(allVerts);
      if (hullData) {
        return polyhedron(hullData);
      }
      let acc = childSolids[0]!;
      for (let i = 1; i < childSolids.length; i++) {
        acc = union(acc, childSolids[i]!);
      }
      return acc;
    }
    if (opText.startsWith("minkowski")) {
      if (childSolids.length === 1) return childSolids[0]!;
      let acc = childSolids[0]!;
      for (let i = 1; i < childSolids.length; i++) {
        acc = minkowskiPair(acc, childSolids[i]!);
      }
      return acc;
    }
    if (opText.startsWith("difference")) {
      let acc = childSolids[0]!;
      for (let i = 1; i < childSolids.length; i++) {
        acc = subtract(acc, childSolids[i]!);
      }
      return acc;
    }
    if (opText.startsWith("intersection")) {
      let acc = childSolids[0]!;
      for (let i = 1; i < childSolids.length; i++) {
        acc = intersect(acc, childSolids[i]!);
      }
      return acc;
    }
  }

  // 3. TransformOp: translate, rotate, scale, resize, mirror, multmatrix, color, offset
  const hasNewGhosts = ctx.ghostSolids.length > ghostStart;
  if (childSolids.length === 0 && !hasNewGhosts) return null;

  const argListNode = findChildByType(opNode, "ArgumentList");
  const args = evaluateArgumentList(argListNode, scope, ctx);

  if (opText.startsWith("color")) {
    if (childSolids.length === 0) return null;
    let combinedChild = childSolids[0]!;
    for (let i = 1; i < childSolids.length; i++) {
      combinedChild = union(combinedChild, childSolids[i]!);
    }
    const cArg = args.positional[0] ?? args.named.get("c");
    const alphaArg = args.positional[1] ?? args.named.get("alpha");
    return withSolidColor(combinedChild, parseScadColor(cArg, alphaArg));
  }

  const startOffset = opNode.startIndex ?? opNode.startOffset ?? 0;
  const endOffset = opNode.endIndex ?? opNode.endOffset ?? 0;
  const transformMethod = opText.startsWith("translate")
    ? "translate"
    : opText.startsWith("rotate")
      ? "rotate"
      : opText.startsWith("scale")
        ? "scale"
        : opText.startsWith("mirror")
          ? "mirror"
          : opText.startsWith("multmatrix")
            ? "multmatrix"
            : undefined;

  const sourceMeta: SolidSourceMetadata = {
    transformMethod,
    argIndex: 0,
    startOffset,
    endOffset,
    translateRange: transformMethod === "translate" ? { startOffset, endOffset, isFluent: false } : undefined,
    rotateRange: transformMethod === "rotate" ? { startOffset, endOffset, isFluent: false } : undefined,
    scaleRange: transformMethod === "scale" ? { startOffset, endOffset, isFluent: false } : undefined,
  };

  const applyTransform = (target: Solid): Solid => {
    if (opText.startsWith("translate")) {
      const v = args.positional[0] ?? args.named.get("v") ?? [0, 0, 0];
      const vec: Vec3 = Array.isArray(v)
        ? [Number(v[0] ?? 0), Number(v[1] ?? 0), Number(v[2] ?? 0)]
        : [Number(v), 0, 0];
      return translate(target, vec, { ...sourceMeta, translation: vec });
    }
    if (opText.startsWith("rotate")) {
      return applyScadRotation(target, args, sourceMeta);
    }
    if (opText.startsWith("scale")) {
      const v = args.positional[0] ?? args.named.get("v") ?? [1, 1, 1];
      const vec: Vec3 = Array.isArray(v)
        ? [Number(v[0] ?? 1), Number(v[1] ?? 1), Number(v[2] ?? 1)]
        : [Number(v), Number(v), Number(v)];
      return scale(target, vec, { ...sourceMeta, scale: vec });
    }
    if (opText.startsWith("resize")) {
      return applyResize(target, args, sourceMeta);
    }
    if (opText.startsWith("mirror")) {
      const v = args.positional[0] ?? args.named.get("v") ?? [0, 0, 1];
      const vec: Vec3 = Array.isArray(v)
        ? [Number(v[0] ?? 0), Number(v[1] ?? 0), Number(v[2] ?? 1)]
        : [Number(v), 0, 0];
      return mirror(target, vec, sourceMeta);
    }
    if (opText.startsWith("multmatrix")) {
      return applyMultmatrix(target, args, sourceMeta);
    }
    if (opText.startsWith("offset")) {
      const d = Number(args.positional[0] ?? args.named.get("r") ?? args.named.get("delta") ?? 0);
      return applyOffsetToTree(target, d);
    }
    return target;
  };

  for (let g = ghostStart; g < ctx.ghostSolids.length; g++) {
    ctx.ghostSolids[g] = applyTransform(ctx.ghostSolids[g]!);
  }

  if (childSolids.length === 0) return null;
  let combinedChild = childSolids[0]!;
  for (let i = 1; i < childSolids.length; i++) {
    combinedChild = union(combinedChild, childSolids[i]!);
  }
  return applyTransform(combinedChild);
}

/**
 * Evaluates a 3D/2D primitive (`cube`, `cylinder`, `sphere`, `polyhedron`, `polygon`, `square`, `circle`)
 * or user-defined `ModuleInstantiation` into a `Solid` with attached source metadata.
 */
export function tryEvaluateSolid(
  node: ScadCstNode,
  scope: Scope,
  ctx: SolidEvalContext,
  externalChildStmt?: ScadCstNode | null,
): Solid | null {
  const type = node.type;

  if (type === "CubePrimitive") {
    const argListNode = findChildByType(node, "ArgumentList");
    const args = evaluateArgumentList(argListNode, scope, ctx);
    const size = args.positional[0] ?? args.named.get("size") ?? [1, 1, 1];
    const center = args.named.get("center") ?? false;
    const w = Number(Array.isArray(size) ? (size[0] ?? 1) : size);
    const h = Number(Array.isArray(size) ? (size[1] ?? 1) : size);
    const d = Number(Array.isArray(size) ? (size[2] ?? 1) : size);

    let paramName: string | undefined;
    let dimensionParams: [string | undefined, string | undefined, string | undefined] | undefined;
    if (argListNode) {
      const sizeArg = ScadPatcher.findArgumentByNameOrPos(argListNode, "size", 0);
      const vecNode = sizeArg ? ScadPatcher.findDescendantByTypeStatic(sizeArg, "VectorLiteral") : null;
      if (vecNode) {
        const elems = ScadPatcher.collectVectorElements(vecNode);
        const dx = extractSlotVariable(elems[0]);
        const dy = extractSlotVariable(elems[1]);
        const dz = extractSlotVariable(elems[2]);
        if (dx || dy || dz) {
          dimensionParams = [dx, dy, dz];
          paramName = dx ?? dy ?? dz;
        }
      } else if (sizeArg) {
        const expr = ScadPatcher.findArgumentExpression(sizeArg);
        const sideVar = extractSlotVariable(expr);
        if (sideVar) {
          paramName = sideVar;
          dimensionParams = [sideVar, sideVar, sideVar];
        }
      }
    }

    const startOffset = node.startIndex ?? node.startOffset;
    const endOffset = node.endIndex ?? node.endOffset;
    const sourceMeta: SolidSourceMetadata = {
      parameterName: paramName,
      dimensionParams,
      dimensions: [w, h, d],
      startOffset,
      endOffset,
      primitiveStartOffset: startOffset,
      primitiveEndOffset: endOffset,
    };

    const b = box({ width: w, height: h, depth: d, sourceMetadata: sourceMeta });
    if (center) return b;
    return translate(b, [w / 2, h / 2, d / 2]);
  }

  if (type === "CylinderPrimitive") {
    const argListNode = findChildByType(node, "ArgumentList");
    const args = evaluateArgumentList(argListNode, scope, ctx);
    const h = Number(args.positional[0] ?? args.named.get("h") ?? 1);
    const rDefault = Number(
      args.named.get("r") ?? (args.named.has("d") ? Number(args.named.get("d")) / 2 : (args.positional[1] ?? 1)),
    );
    const hasR1 = args.named.has("r1") || args.named.has("d1");
    const hasR2 = args.named.has("r2") || args.named.has("d2");
    const r1 = hasR1 ? Number(args.named.get("r1") ?? Number(args.named.get("d1")) / 2) : rDefault;
    const r2 = hasR2
      ? Number(args.named.get("r2") ?? Number(args.named.get("d2")) / 2)
      : args.positional[2] !== undefined
        ? Number(args.positional[2])
        : rDefault;
    const rAvg = (r1 + r2) / 2 || rDefault;

    const fn = args.named.get("$fn") ?? scope.getVar("$fn") ?? 24;
    const center = args.named.get("center") ?? false;

    let paramName: string | undefined;
    let dimensionParams: [string | undefined, string | undefined, string | undefined] | undefined;
    if (argListNode) {
      const hArg = ScadPatcher.findArgumentByNameOrPos(argListNode, "h", 0);
      const rArg =
        ScadPatcher.findArgumentByName(argListNode, "r") ??
        ScadPatcher.findArgumentByName(argListNode, "d") ??
        ScadPatcher.findArgumentByName(argListNode, "r1") ??
        ScadPatcher.findArgumentByName(argListNode, "d1") ??
        ScadPatcher.findArgumentByNameOrPos(argListNode, "r", 1);
      const hId = extractSlotVariable(hArg ? ScadPatcher.findArgumentExpression(hArg) : null);
      const rId = extractSlotVariable(rArg ? ScadPatcher.findArgumentExpression(rArg) : null);
      if (rId || hId) {
        dimensionParams = [rId, hId, rId];
        paramName = rId ?? hId;
      }
    }

    const startOffset = node.startIndex ?? node.startOffset;
    const endOffset = node.endIndex ?? node.endOffset;
    const sourceMeta: SolidSourceMetadata = {
      parameterName: paramName,
      dimensionParams,
      dimensions: [rAvg, h, rAvg],
      startOffset,
      endOffset,
      primitiveStartOffset: startOffset,
      primitiveEndOffset: endOffset,
    };

    const c = cylinder({
      radius: rAvg,
      radiusBottom: r1,
      radiusTop: r2,
      height: h,
      segments: Math.max(8, Number(fn)),
      sourceMetadata: sourceMeta,
    });
    if (center) return c;
    return translate(c, [0, 0, h / 2]);
  }

  if (type === "SpherePrimitive") {
    const argListNode = findChildByType(node, "ArgumentList");
    const args = evaluateArgumentList(argListNode, scope, ctx);
    const r = Number(
      args.positional[0] ?? args.named.get("r") ?? (args.named.has("d") ? Number(args.named.get("d")) / 2 : 1),
    );
    const fn = args.named.get("$fn") ?? scope.getVar("$fn") ?? 16;

    let paramName: string | undefined;
    if (argListNode) {
      const rArg =
        ScadPatcher.findArgumentByName(argListNode, "r") ??
        ScadPatcher.findArgumentByName(argListNode, "d") ??
        ScadPatcher.findArgumentByNameOrPos(argListNode, "r", 0);
      paramName = extractSlotVariable(rArg ? ScadPatcher.findArgumentExpression(rArg) : null);
    }

    const startOffset = node.startIndex ?? node.startOffset;
    const endOffset = node.endIndex ?? node.endOffset;
    const sourceMeta: SolidSourceMetadata = {
      parameterName: paramName,
      dimensionParams: paramName ? [paramName, paramName, paramName] : undefined,
      dimensions: [r, r, r],
      startOffset,
      endOffset,
      primitiveStartOffset: startOffset,
      primitiveEndOffset: endOffset,
    };

    return sphere({
      radius: r,
      widthSegments: Math.max(8, Number(fn)),
      heightSegments: Math.max(6, Math.floor(Number(fn) / 2)),
      sourceMetadata: sourceMeta,
    });
  }

  if (type === "PolyhedronPrimitive") {
    const argListNode = findChildByType(node, "ArgumentList");
    const args = evaluateArgumentList(argListNode, scope, ctx);
    const rawPoints = args.positional[0] ?? args.named.get("points") ?? [];
    const rawFaces = args.positional[1] ?? args.named.get("faces") ?? args.named.get("triangles") ?? [];

    const pts: Vec3[] = [];
    if (Array.isArray(rawPoints)) {
      for (const p of rawPoints) {
        if (Array.isArray(p) && p.length >= 3) {
          pts.push([Number(p[0] ?? 0), Number(p[1] ?? 0), Number(p[2] ?? 0)]);
        }
      }
    }
    const faces: number[][] = [];
    if (Array.isArray(rawFaces)) {
      for (const f of rawFaces) {
        if (Array.isArray(f) && f.length >= 3) {
          faces.push(f.map((idx) => Number(idx)));
        }
      }
    }

    const startOffset = node.startIndex ?? node.startOffset;
    const endOffset = node.endIndex ?? node.endOffset;
    return polyhedron({
      points: pts,
      faces,
      sourceMetadata: {
        startOffset,
        endOffset,
        primitiveStartOffset: startOffset,
        primitiveEndOffset: endOffset,
      },
    });
  }

  if (type === "PolygonPrimitive") {
    const args = evaluateArgumentList(findChildByType(node, "ArgumentList"), scope, ctx);
    const points = args.positional[0] ?? args.named.get("points") ?? [];
    const poly: [number, number][] = [];
    if (Array.isArray(points)) {
      for (const pt of points) {
        if (Array.isArray(pt) && pt.length >= 2) {
          poly.push([Number(pt[0] ?? 0), Number(pt[1] ?? 0)]);
        }
      }
    }
    if (poly.length < 3) {
      return null;
    }
    return linearExtrude(poly, 1.0);
  }

  if (type === "SquarePrimitive") {
    const args = evaluateArgumentList(findChildByType(node, "ArgumentList"), scope, ctx);
    const size = args.positional[0] ?? args.named.get("size") ?? [1, 1];
    const center = args.named.get("center") ?? false;
    const w = Array.isArray(size) ? Number(size[0] ?? 1) : Number(size);
    const h = Array.isArray(size) ? Number(size[1] ?? 1) : Number(size);
    const poly: [number, number][] = center
      ? [
          [-w / 2, -h / 2],
          [w / 2, -h / 2],
          [w / 2, h / 2],
          [-w / 2, h / 2],
        ]
      : [
          [0, 0],
          [w, 0],
          [w, h],
          [0, h],
        ];
    return linearExtrude(poly, 1.0);
  }

  if (type === "CirclePrimitive") {
    const args = evaluateArgumentList(findChildByType(node, "ArgumentList"), scope, ctx);
    const r = Number(
      args.named.get("r") ?? (args.named.has("d") ? Number(args.named.get("d")) / 2 : (args.positional[0] ?? 1)),
    );
    const fn = Math.max(8, Number(args.named.get("$fn") ?? scope.getVar("$fn") ?? 24));
    const poly: [number, number][] = [];
    for (let i = 0; i < fn; i++) {
      const th = (i / fn) * 2 * Math.PI;
      poly.push([r * Math.cos(th), r * Math.sin(th)]);
    }
    return linearExtrude(poly, 1.0);
  }

  if (type === "ModuleInstantiation") {
    const nameNode = findChildByType(node, "IDENTIFIER");
    if (!nameNode) return null;
    const modName = nameNode.text.trim();
    const argListNode = findChildByType(node, "ArgumentList");
    const args = evaluateArgumentList(argListNode, scope, ctx);

    // Evaluate any child statements attached to this module instantiation (`mod() { ... }`)
    const childStmt =
      externalChildStmt ??
      findChildByType(node, "Statement") ??
      findChildByType(node, "OperatorChildStatement") ??
      findChildByType(node, "BlockStatement");
    const evaluateAttachedChildren = (): Solid[] => {
      const instChildren: Solid[] = [];
      if (childStmt) {
        const unwrappedChild =
          childStmt.type === "Statement" || childStmt.type === "OperatorChildStatement"
            ? (childStmt.child(0) ?? childStmt)
            : childStmt;
        if (unwrappedChild.type === "BlockStatement") {
          let pendingMod: ScadModifierChar | null = null;
          for (let i = 0; i < unwrappedChild.childCount; i++) {
            const ch = unwrappedChild.child(i);
            if (!ch || ch.type === "{" || ch.type === "}") continue;
            const modChar = extractModifierChar(ch);
            if (modChar) {
              pendingMod = modChar;
              continue;
            }
            ctx.evaluateStatement(ch, scope, instChildren, pendingMod);
            pendingMod = null;
          }
        } else {
          ctx.evaluateStatement(childStmt, scope, instChildren);
        }
      }
      return instChildren;
    };

    // Built-in children() module inside user-defined modules
    if (modName === "children") {
      const childList = scope.getChildren();
      if (childList.length === 0) return null;
      if (args.positional.length > 0 && args.positional[0] !== undefined) {
        const rawIdx = args.positional[0];
        if (Array.isArray(rawIdx)) {
          const selected = rawIdx.map((idx) => childList[Number(idx)]).filter((s): s is Solid => s !== undefined);
          if (selected.length === 0) return null;
          let acc = selected[0]!;
          for (let i = 1; i < selected.length; i++) acc = union(acc, selected[i]!);
          return acc;
        }
        return childList[Number(rawIdx)] ?? null;
      }
      if (childList.length === 1) return childList[0]!;
      let acc = childList[0]!;
      for (let i = 1; i < childList.length; i++) {
        acc = union(acc, childList[i]!);
      }
      return acc;
    }

    if (modName === "echo") {
      return null;
    }

    if (modName === "assert") {
      if (!args.positional[0]) {
        throw new Error(String(args.positional[1] ?? "OpenSCAD assert() failed"));
      }
      const attached = evaluateAttachedChildren();
      if (attached.length === 0) return null;
      let acc = attached[0]!;
      for (let i = 1; i < attached.length; i++) acc = union(acc, attached[i]!);
      return acc;
    }

    if (modName === "render") {
      const attached = evaluateAttachedChildren();
      if (attached.length === 0) return null;
      let acc = attached[0]!;
      for (let i = 1; i < attached.length; i++) acc = union(acc, attached[i]!);
      return acc;
    }

    if (modName === "resize") {
      const attached = evaluateAttachedChildren();
      if (attached.length === 0) return null;
      let acc = attached[0]!;
      for (let i = 1; i < attached.length; i++) acc = union(acc, attached[i]!);
      return applyResize(acc, args);
    }

    if (modName === "projection") {
      const attached = evaluateAttachedChildren();
      if (attached.length === 0) return null;
      let acc = attached[0]!;
      for (let i = 1; i < attached.length; i++) acc = union(acc, attached[i]!);
      const cut = Boolean(args.positional[0] ?? args.named.get("cut") ?? false);
      return projectSolidToZ0(acc, cut);
    }

    if (modName === "text") {
      const txt = String(args.positional[0] ?? args.named.get("text") ?? "");
      if (!txt) return null;
      const size = Math.max(0.5, Number(args.positional[1] ?? args.named.get("size") ?? 10));
      const halign = String(args.named.get("halign") ?? "left");
      const valign = String(args.named.get("valign") ?? "baseline");
      const spacing = Number(args.named.get("spacing") ?? 1);
      const direction = String(args.named.get("direction") ?? "ltr");
      return buildVectorTextSolid(txt, size, halign, valign, Number.isFinite(spacing) ? spacing : 1, direction);
    }

    if (modName === "torus") {
      const R = Number(args.positional[0] ?? args.named.get("R") ?? args.named.get("majorRadius") ?? 10);
      const r = Number(args.positional[1] ?? args.named.get("r") ?? args.named.get("minorRadius") ?? 2);
      return torus({ major: R, minor: r });
    }

    if (modName === "import") {
      const file = String(args.positional[0] ?? args.named.get("file") ?? "").trim();
      const fileContent = ctx.resolveExternalFileContent(file);
      if (!fileContent) return null;
      const center = Boolean(args.named.get("center") ?? false);
      const scaleFactor = Number(args.named.get("scale") ?? 1);
      const ext = file.split(".").pop()?.toLowerCase() ?? "";
      const fn = Math.max(8, Number(args.named.get("$fn") ?? scope.getVar("$fn") ?? 24));
      if (ext === "stl" || (ext === "" && /^\s*solid\b/i.test(fileContent))) {
        return loadedMeshToSolid(parseStlMesh(fileContent), center, scaleFactor);
      }
      if (ext === "obj" || (ext === "" && /^\s*(?:v|vn|f)\s+/m.test(fileContent))) {
        return loadedMeshToSolid(parseObjMesh(fileContent), center, scaleFactor);
      }
      if (ext === "svg" || fileContent.trimStart().startsWith("<")) {
        const svgSolid = importSvgToSolid(fileContent, center, fn);
        if (svgSolid && Number.isFinite(scaleFactor) && scaleFactor > 0 && scaleFactor !== 1) {
          return scale(svgSolid, [scaleFactor, scaleFactor, 1]);
        }
        return svgSolid;
      }
      return null;
    }

    if (modName === "surface") {
      const file = String(args.positional[0] ?? args.named.get("file") ?? "").trim();
      const fileContent = ctx.resolveExternalFileContent(file);
      if (!fileContent) return null;
      const center = Boolean(args.positional[1] ?? args.named.get("center") ?? false);
      const invert = Boolean(args.positional[2] ?? args.named.get("invert") ?? false);
      return buildSurfaceSolid(fileContent, center, invert);
    }

    const modDef = scope.getModule(modName);
    if (!modDef) return null;
    if (ctx.callDepth >= ctx.maxCallDepth) {
      return null;
    }

    const instChildren = evaluateAttachedChildren();

    const modScope = new Scope(modDef.scope);
    modScope.childrenSolids = instChildren;
    modScope.setVar("$children", instChildren.length);
    for (let i = 0; i < modDef.params.length; i++) {
      const pName = modDef.params[i]!;
      let val = args.positional[i];
      if (val === undefined && args.named.has(pName)) val = args.named.get(pName);
      if (val === undefined && modDef.defaults.has(pName)) val = modDef.defaults.get(pName);
      const defExpr = modDef.defaultExprs?.get(pName);
      if (val === undefined && defExpr) {
        val = evaluateScadExpression(defExpr, modScope, ctx);
      }
      modScope.setVar(pName, val);
    }
    // Also allow special variables like $fn passed as named arguments to module calls
    for (const [k, v] of args.named.entries()) {
      if (k.startsWith("$") || !modDef.params.includes(k)) {
        modScope.setVar(k, v);
      }
    }

    const modSolids: Solid[] = [];
    ctx.callDepth++;
    try {
      ctx.evaluateStatement(modDef.bodyNode, modScope, modSolids);
    } finally {
      ctx.callDepth--;
    }
    if (modSolids.length === 0) return null;
    if (modSolids.length === 1) {
      const single = modSolids[0]!;
      return Object.freeze({ ...single, name: modName }) as Solid;
    }

    let acc = modSolids[0]!;
    for (let i = 1; i < modSolids.length; i++) {
      acc = union(acc, modSolids[i]!);
    }
    return Object.freeze({ ...acc, name: modName }) as Solid;
  }

  return null;
}
