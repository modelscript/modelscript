// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  rotate,
  type AABB,
  type ManifoldSurfaceMesh,
  type Solid,
  type SolidSourceMetadata,
  type Vec3,
} from "@modelscript/cad";
import type { UnifiedWorkspace } from "@modelscript/runtime";
import type { ScadCstNode } from "../patcher.js";

export type ScadValue = number | string | boolean | undefined | ScadValue[];

export interface ScadCallableDef {
  params: string[];
  defaults: Map<string, ScadValue>;
  defaultExprs?: Map<string, ScadCstNode> | undefined;
  bodyNode: ScadCstNode;
  scope: Scope;
}

/**
 * Options for configuring an OpenSCAD evaluation run, such as externally injected variables
 * and cross-file workspace resolution.
 */
export interface ScadEvaluationOptions {
  /** Optional map of initial variable bindings (e.g., synchronized from Modelica parameters). */
  variables?: Record<string, ScadValue> | undefined;
  /** Optional multi-file `UnifiedWorkspace` for resolving `include <...>` and `use <...>` directives. */
  workspace?: UnifiedWorkspace | undefined;
  /** Optional alias for `workspace` (`UnifiedWorkspace`) for resolving `include <...>` and `use <...>` directives. */
  workspaceIndex?: UnifiedWorkspace | undefined;
  /** Optional document URI for relative dependency resolution in `workspace`. */
  uri?: string | undefined;
  /** Optional synchronous file content resolver for `import(...)` and `surface(...)`. */
  resolveFile?: ((filename: string) => string | undefined) | undefined;
}

/**
 * Result of `evaluateScad`, combining the root CSG `Solid` properties with convenience
 * accessors for tessellated mesh data, bounding box, variables, and STEP export.
 */
export type ScadEvaluationResult = Solid & {
  /** The combined root CSG `Solid` (or `null` if the script produced no geometry). */
  readonly solid: Solid | null;
  /** Top-level `Solid` parts produced by the script. */
  readonly solids: Solid[];
  /** Leaf primitive `Solid` nodes collected across the CSG tree. */
  readonly primitives: Solid[];
  /** Evaluated global scope variables (`Record<string, ScadValue>`). */
  readonly variables: Record<string, ScadValue>;
  /** Lazily tessellated 2-manifold surface mesh (`vertices`, `indices`, `normals`, `tags`). */
  readonly mesh: ManifoldSurfaceMesh;
  /** Lazily tessellated vertex coordinates (`Float32Array`). */
  readonly vertices: Float32Array;
  /** Lazily tessellated triangle vertex indices (`Uint32Array`). */
  readonly indices: Uint32Array;
  /** Lazily tessellated vertex normals (`Float32Array`). */
  readonly normals: Float32Array;
  /** Number of triangles in the tessellated surface mesh. */
  readonly triangleCount: number;
  /** Axis-aligned bounding box `{ min: Vec3, max: Vec3 }`. */
  readonly boundingBox: AABB;
  /** Alias for `boundingBox`. */
  readonly bounds: AABB;
  /** Compiles the evaluated CSG solid into an ISO 10303-21 STEP B-Rep string. */
  toStep(): string;
};

/**
 * Standard named color palette mapped to normalized RGBA `[r, g, b, a]` tuples in `[0, 1]`.
 */
export const NAMED_COLORS: Record<string, [number, number, number, number]> = {
  red: [0.9, 0.2, 0.2, 1],
  green: [0.2, 0.8, 0.3, 1],
  blue: [0.2, 0.45, 0.95, 1],
  yellow: [0.95, 0.85, 0.2, 1],
  cyan: [0.2, 0.85, 0.9, 1],
  magenta: [0.9, 0.25, 0.85, 1],
  orange: [0.95, 0.55, 0.15, 1],
  white: [0.95, 0.95, 0.95, 1],
  gray: [0.6, 0.63, 0.68, 1],
  grey: [0.6, 0.63, 0.68, 1],
  silver: [0.75, 0.78, 0.82, 1],
  black: [0.15, 0.15, 0.18, 1],
  gold: [0.92, 0.75, 0.2, 1],
  steelblue: [0.27, 0.51, 0.71, 1],
};

/**
 * Parses an OpenSCAD `color()` argument (named color string, hex string, or RGB/RGBA array)
 * into a normalized `[r, g, b, a]` tuple with components clamped to `[0, 1]`.
 */
export function parseScadColor(arg0: ScadValue, alphaArg?: ScadValue): [number, number, number, number] | undefined {
  const alpha = typeof alphaArg === "number" ? Math.max(0, Math.min(1, alphaArg)) : undefined;
  if (typeof arg0 === "string") {
    const key = arg0.toLowerCase().trim();
    const named = NAMED_COLORS[key];
    if (named) {
      return [named[0], named[1], named[2], alpha ?? named[3]];
    }
    if (key.startsWith("#") && (key.length === 7 || key.length === 9)) {
      const r = parseInt(key.slice(1, 3), 16) / 255;
      const g = parseInt(key.slice(3, 5), 16) / 255;
      const b = parseInt(key.slice(5, 7), 16) / 255;
      const a = key.length === 9 ? parseInt(key.slice(7, 9), 16) / 255 : (alpha ?? 1);
      return [r, g, b, a];
    }
  }
  if (Array.isArray(arg0) && arg0.length >= 3) {
    let r = Number(arg0[0] ?? 0.7);
    let g = Number(arg0[1] ?? 0.7);
    let b = Number(arg0[2] ?? 0.7);
    const a = arg0[3] !== undefined ? Number(arg0[3]) : (alpha ?? 1);
    if (r > 1 || g > 1 || b > 1) {
      r /= 255;
      g /= 255;
      b /= 255;
    }
    return [
      Math.max(0, Math.min(1, r)),
      Math.max(0, Math.min(1, g)),
      Math.max(0, Math.min(1, b)),
      Math.max(0, Math.min(1, a)),
    ];
  }
  return undefined;
}

/**
 * Returns a shallow frozen copy of `solid` with an updated RGBA `color` attached to `sourceMetadata`.
 */
export function withSolidColor(solid: Solid, color?: [number, number, number, number]): Solid {
  if (!color) return solid;
  return Object.freeze({
    ...solid,
    sourceMetadata: {
      ...(solid.sourceMetadata ?? {}),
      color,
    },
  }) as Solid;
}

/**
 * Hierarchical lexical environment storing OpenSCAD variables, functions, and modules.
 */
export class Scope {
  public variables = new Map<string, ScadValue>();
  public functions = new Map<string, ScadCallableDef>();
  public modules = new Map<string, ScadCallableDef>();
  public childrenSolids?: Solid[] | undefined;

  constructor(public parent: Scope | null = null) {
    if (!parent) {
      this.initBuiltins();
    }
  }

  /**
   * Initializes OpenSCAD special variables (`$fn`, `$fa`, `$fs`, `$t`) and `PI` in the root scope.
   */
  private initBuiltins(): void {
    this.variables.set("$fn", 32);
    this.variables.set("$fa", 12);
    this.variables.set("$fs", 2);
    this.variables.set("$t", 0);
    this.variables.set("PI", Math.PI);
  }

  /**
   * Resolves a variable value by walking up the lexical scope chain.
   */
  getVar(name: string): ScadValue {
    if (this.variables.has(name)) return this.variables.get(name);
    if (this.parent) return this.parent.getVar(name);
    return undefined;
  }

  /**
   * Binds or updates a variable in the current scope.
   */
  setVar(name: string, val: ScadValue): void {
    this.variables.set(name, val);
  }

  /**
   * Resolves a user-defined function signature by walking up the scope chain.
   */
  getFunc(name: string): ScadCallableDef | undefined {
    if (this.functions.has(name)) return this.functions.get(name);
    if (this.parent) return this.parent.getFunc(name);
    return undefined;
  }

  /**
   * Resolves a user-defined module signature by walking up the scope chain.
   */
  getModule(name: string): ScadCallableDef | undefined {
    if (this.modules.has(name)) return this.modules.get(name);
    if (this.parent) return this.parent.getModule(name);
    return undefined;
  }

  /**
   * Resolves child solids passed to a user-defined module instantiation for `children()`.
   */
  getChildren(): Solid[] {
    if (this.childrenSolids !== undefined) return this.childrenSolids;
    if (this.parent) return this.parent.getChildren();
    return [];
  }
}

/**
 * Applies OpenSCAD intrinsic XYZ Euler angle rotations (`[rx, ry, rz]` in degrees) sequentially to a solid.
 */
export function applyEulerRotation(solid: Solid, rot: Vec3, sourceMeta?: SolidSourceMetadata): Solid {
  let s = solid;
  if (rot[0]) s = rotate(s, [1, 0, 0], rot[0], sourceMeta);
  if (rot[1]) s = rotate(s, [0, 1, 0], rot[1], sourceMeta);
  if (rot[2]) s = rotate(s, [0, 0, 1], rot[2], sourceMeta);
  if (!rot[0] && !rot[1] && !rot[2] && sourceMeta) {
    s = rotate(s, [0, 0, 1], 0, sourceMeta);
  }
  return s;
}
