// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — Affine transformations.
 *
 * All transforms wrap the child solid in a {@link TransformSolid} node
 * carrying a 4×4 column-major matrix.  Transforms compose via matrix
 * multiplication when chained.
 */

import {
  IDENTITY,
  mat4Multiply,
  mirrorMatrix,
  rotationMatrix,
  scaleMatrix,
  translationMatrix,
} from "./math/transform.js";
import type { Mat4, Solid, SolidSourceMetadata, TransformSolid, Vec3 } from "./types.js";
import { SolidKind } from "./types.js";

// ── Matrix helpers ───────────────────────────────────────────────────────

export { IDENTITY, mat4Multiply, mirrorMatrix, rotationMatrix, scaleMatrix, translationMatrix };

// ── Transform constructors ───────────────────────────────────────────────

export function mergeSourceMetadata(
  inner?: SolidSourceMetadata,
  outer?: SolidSourceMetadata,
): SolidSourceMetadata | undefined {
  if (!inner && !outer) return undefined;
  if (!inner) {
    if (!outer) return undefined;
    return {
      ...outer,
      translateRange:
        outer.translateRange ??
        (outer.transformMethod === "translate" && outer.startOffset !== undefined && outer.endOffset !== undefined
          ? { startOffset: outer.startOffset, endOffset: outer.endOffset }
          : undefined),
      rotateRange:
        outer.rotateRange ??
        (outer.transformMethod === "rotate" && outer.startOffset !== undefined && outer.endOffset !== undefined
          ? { startOffset: outer.startOffset, endOffset: outer.endOffset }
          : undefined),
      scaleRange:
        outer.scaleRange ??
        (outer.transformMethod === "scale" && outer.startOffset !== undefined && outer.endOffset !== undefined
          ? { startOffset: outer.startOffset, endOffset: outer.endOffset }
          : undefined),
    };
  }
  if (!outer) return inner;

  const translateRange =
    outer.translateRange ??
    (outer.transformMethod === "translate" && outer.startOffset !== undefined && outer.endOffset !== undefined
      ? { startOffset: outer.startOffset, endOffset: outer.endOffset }
      : inner.translateRange);
  const rotateRange =
    outer.rotateRange ??
    (outer.transformMethod === "rotate" && outer.startOffset !== undefined && outer.endOffset !== undefined
      ? { startOffset: outer.startOffset, endOffset: outer.endOffset }
      : inner.rotateRange);
  const scaleRange =
    outer.scaleRange ??
    (outer.transformMethod === "scale" && outer.startOffset !== undefined && outer.endOffset !== undefined
      ? { startOffset: outer.startOffset, endOffset: outer.endOffset }
      : inner.scaleRange);

  const composedTranslation: Vec3 | undefined =
    outer.translation && inner.translation
      ? [
          inner.translation[0] + outer.translation[0],
          inner.translation[1] + outer.translation[1],
          inner.translation[2] + outer.translation[2],
        ]
      : (outer.translation ?? inner.translation);

  const composedScale: Vec3 | undefined =
    outer.scale && inner.scale
      ? [inner.scale[0] * outer.scale[0], inner.scale[1] * outer.scale[1], inner.scale[2] * outer.scale[2]]
      : (outer.scale ?? inner.scale);

  return {
    parameterName: outer.parameterName ?? inner.parameterName,
    dimensionParams: outer.dimensionParams ?? inner.dimensionParams,
    dimensions: outer.dimensions ?? inner.dimensions,
    transformMethod: outer.transformMethod ?? inner.transformMethod,
    argIndex: outer.argIndex ?? inner.argIndex,
    startOffset: outer.startOffset ?? inner.startOffset,
    endOffset: outer.endOffset ?? inner.endOffset,
    primitiveStartOffset: outer.primitiveStartOffset ?? inner.primitiveStartOffset,
    primitiveEndOffset: outer.primitiveEndOffset ?? inner.primitiveEndOffset,
    translateRange,
    rotateRange,
    scaleRange,
    translation: composedTranslation,
    rotation: outer.rotation ?? inner.rotation,
    scale: composedScale,
    color: outer.color ?? inner.color,
  };
}

function wrapTransform(
  child: Solid,
  matrix: Mat4,
  namePrefix: string,
  sourceMetadata?: SolidSourceMetadata,
): TransformSolid {
  const mergedMeta = mergeSourceMetadata(child.sourceMetadata, sourceMetadata);
  // If the child is already a transform, compose the matrices
  if (child.kind === SolidKind.Transform) {
    return Object.freeze({
      kind: SolidKind.Transform,
      name: child.name,
      child: child.child,
      matrix: mat4Multiply(matrix, child.matrix),
      sourceMetadata: mergedMeta,
    });
  }
  return Object.freeze({
    kind: SolidKind.Transform,
    name: `${namePrefix}_${child.name}`,
    child,
    matrix,
    sourceMetadata: mergedMeta,
  });
}

/**
 * Translate a solid by the given offset.
 *
 * @example
 * ```ts
 * const motorFR = translate(motor, [10, 1, 10]);
 * ```
 */
export function translate(solid: Solid, offset: Vec3, sourceMetadata?: SolidSourceMetadata): TransformSolid {
  return wrapTransform(solid, translationMatrix(offset), "Translate", sourceMetadata);
}

/**
 * Rotate a solid around an axis by an angle (in degrees).
 *
 * @example
 * ```ts
 * const tilted = rotate(arm, [0, 1, 0], 45);
 * ```
 */
export function rotate(
  solid: Solid,
  axis: Vec3,
  angleDeg: number,
  sourceMetadata?: SolidSourceMetadata,
): TransformSolid {
  return wrapTransform(solid, rotationMatrix(axis, (angleDeg * Math.PI) / 180), "Rotate", sourceMetadata);
}

/**
 * Scale a solid uniformly or non-uniformly.
 *
 * @example
 * ```ts
 * const big = scale(part, 2);          // uniform 2×
 * const flat = scale(part, [1, 0.5, 1]); // squash Y
 * ```
 */
export function scale(solid: Solid, factor: Vec3 | number, sourceMetadata?: SolidSourceMetadata): TransformSolid {
  return wrapTransform(solid, scaleMatrix(factor), "Scale", sourceMetadata);
}

/**
 * Mirror a solid across a named plane or custom normal.
 *
 * @example
 * ```ts
 * const motorFL = mirror(motorFR, "yz");
 * ```
 */
export function mirror(
  solid: Solid,
  plane: "xy" | "xz" | "yz" | Vec3,
  sourceMetadata?: SolidSourceMetadata,
): TransformSolid {
  let normal: Vec3;
  if (plane === "yz") normal = [1, 0, 0];
  else if (plane === "xz") normal = [0, 1, 0];
  else if (plane === "xy") normal = [0, 0, 1];
  else normal = plane;
  return wrapTransform(solid, mirrorMatrix(normal), "Mirror", sourceMetadata);
}
