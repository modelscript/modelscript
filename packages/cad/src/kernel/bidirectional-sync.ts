// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — Bidirectional 3D ↔ Code Synchronization Engine.
 *
 * Bridges GPU/WASM surface picking and autodiff sensitivity gradients back
 * to lossless source edits via `ParameterInversionEngine`, safe-region guards,
 * loop-instance specialization, structural 3D feature insertion, and undo/redo.
 */

import { ParameterInversionEngine, type SafeRegionGuard } from "../parameter-inversion.js";
import {
  compileCadIrToTape,
  parseCadScript,
  type CadExpr,
  type CadFeatureDecl,
  type CadFeatureNode,
  type CadProgramIR,
  type CadTransform,
  type ProvenanceRecord,
} from "./cad-ir.js";
import type { Point3Tuple, SdfNodeId, SdfTapeBuilder } from "./sdf-tape.js";

export interface SurfacePickResult {
  readonly distance: number;
  readonly normal: readonly [number, number, number];
  readonly provenanceId: number;
  readonly provenance: ProvenanceRecord | null;
  readonly activeParams: readonly string[];
  readonly paramGrads: Record<string, number>;
}

export interface Drag3DOptions {
  readonly unlockedParams?: readonly string[] | undefined;
  readonly maxIterations?: number | undefined;
  readonly tolerance?: number | undefined;
  readonly damping?: number | undefined;
  readonly safeRegionGuard?: SafeRegionGuard | undefined;
}

export interface Drag3DSyncResult {
  readonly applied: boolean;
  readonly converged: boolean;
  readonly ambiguous: boolean;
  readonly candidateParams: readonly string[];
  readonly residual: number;
  readonly updatedParams: Record<string, number>;
  readonly updatedSource: string;
  readonly violations: readonly string[];
  readonly provenance: ProvenanceRecord | null;
}

export type AddFeature3DAction =
  | { readonly kind: "shell"; readonly thickness: number; readonly featureId?: string | undefined }
  | { readonly kind: "offset"; readonly distance: number; readonly featureId?: string | undefined }
  | {
      readonly kind: "subtract_hole";
      readonly at: Point3Tuple;
      readonly radius: number;
      readonly height: number;
      readonly featureId?: string | undefined;
    }
  | {
      readonly kind: "specialize_pattern_param";
      readonly pickPoint: Point3Tuple;
      readonly paramName: string;
      readonly newValue: number;
      readonly scope: "all" | "instance";
    };

function roundClean(v: number): number {
  const rounded = Math.round(v * 1e6) / 1e6;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function formatExpr(expr: CadExpr): string {
  switch (expr.kind) {
    case "number":
      return String(roundClean(expr.value));
    case "param":
      return expr.name;
    case "unary":
      return `-${formatExpr(expr.arg)}`;
    case "binary":
      return `(${formatExpr(expr.left)} ${expr.op} ${formatExpr(expr.right)})`;
  }
}

function formatTransforms(transforms: readonly CadTransform[]): string {
  if (transforms.length === 0) return "";
  return (
    " " +
    transforms
      .map((t) => {
        switch (t.kind) {
          case "at":
            return `at(${formatExpr(t.x)}, ${formatExpr(t.y)}, ${formatExpr(t.z)})`;
          case "rotX":
            return `rotX(${formatExpr(t.angle)})`;
          case "rotY":
            return `rotY(${formatExpr(t.angle)})`;
          case "rotZ":
            return `rotZ(${formatExpr(t.angle)})`;
          case "mirror":
            return `mirror${t.axis.toUpperCase()}`;
        }
      })
      .join(" ")
  );
}

function replaceParamInExpr(expr: CadExpr, paramName: string, replacement: number): CadExpr {
  switch (expr.kind) {
    case "number":
      return expr;
    case "param":
      return expr.name === paramName ? { kind: "number", value: replacement } : expr;
    case "unary":
      return { kind: "unary", op: "-", arg: replaceParamInExpr(expr.arg, paramName, replacement) };
    case "binary":
      return {
        kind: "binary",
        op: expr.op,
        left: replaceParamInExpr(expr.left, paramName, replacement),
        right: replaceParamInExpr(expr.right, paramName, replacement),
      };
  }
}

function replaceParamInFeature(node: CadFeatureNode, paramName: string, replacement: number): CadFeatureNode {
  const repExpr = (e: CadExpr): CadExpr => replaceParamInExpr(e, paramName, replacement);
  const repTransforms = node.transforms.map((t): CadTransform => {
    switch (t.kind) {
      case "at":
        return { kind: "at", x: repExpr(t.x), y: repExpr(t.y), z: repExpr(t.z) };
      case "rotX":
      case "rotY":
      case "rotZ":
        return { kind: t.kind, angle: repExpr(t.angle) };
      case "mirror":
        return t;
    }
  });

  switch (node.kind) {
    case "ref":
    case "revolve":
      return { ...node, transforms: repTransforms };
    case "call":
      return { ...node, args: node.args.map(repExpr), transforms: repTransforms };
    case "box":
      return { ...node, sx: repExpr(node.sx), sy: repExpr(node.sy), sz: repExpr(node.sz), transforms: repTransforms };
    case "sphere":
      return { ...node, radius: repExpr(node.radius), transforms: repTransforms };
    case "cylinder":
      return { ...node, radius: repExpr(node.radius), height: repExpr(node.height), transforms: repTransforms };
    case "cone":
      return {
        ...node,
        rBottom: repExpr(node.rBottom),
        rTop: repExpr(node.rTop),
        height: repExpr(node.height),
        transforms: repTransforms,
      };
    case "torus":
      return { ...node, majorR: repExpr(node.majorR), minorR: repExpr(node.minorR), transforms: repTransforms };
    case "capsule":
      return {
        ...node,
        ax: repExpr(node.ax),
        ay: repExpr(node.ay),
        az: repExpr(node.az),
        bx: repExpr(node.bx),
        by: repExpr(node.by),
        bz: repExpr(node.bz),
        radius: repExpr(node.radius),
        transforms: repTransforms,
      };
    case "gyroid":
      return { ...node, scale: repExpr(node.scale), thickness: repExpr(node.thickness), transforms: repTransforms };
    case "extrude":
      return { ...node, height: repExpr(node.height), transforms: repTransforms };
    case "union":
    case "intersect":
      return {
        ...node,
        items: node.items.map((it) => replaceParamInFeature(it, paramName, replacement)),
        transforms: repTransforms,
      };
    case "subtract":
      return {
        ...node,
        base: replaceParamInFeature(node.base, paramName, replacement),
        tool: replaceParamInFeature(node.tool, paramName, replacement),
        transforms: repTransforms,
      };
    case "smooth_union":
    case "smooth_subtract":
      return {
        ...node,
        a: replaceParamInFeature(node.a, paramName, replacement),
        b: replaceParamInFeature(node.b, paramName, replacement),
        k: repExpr(node.k),
        transforms: repTransforms,
      };
    case "shell":
    case "offset":
      return {
        ...node,
        target: replaceParamInFeature(node.target, paramName, replacement),
        value: repExpr(node.value),
        transforms: repTransforms,
      };
    case "if":
      return {
        ...node,
        left: repExpr(node.left),
        right: repExpr(node.right),
        thenBranch: replaceParamInFeature(node.thenBranch, paramName, replacement),
        elseBranch: replaceParamInFeature(node.elseBranch, paramName, replacement),
        transforms: repTransforms,
      };
    case "pattern_linear":
    case "pattern_circular":
      return { ...node, transforms: repTransforms };
  }
}

function formatFeatureNode(node: CadFeatureNode): string {
  const tr = formatTransforms(node.transforms);
  switch (node.kind) {
    case "ref":
      return `${node.name}${tr}`;
    case "call":
      return `${node.fnName}(${node.args.map(formatExpr).join(", ")})${tr}`;
    case "box":
      return `box(${formatExpr(node.sx)}, ${formatExpr(node.sy)}, ${formatExpr(node.sz)})${tr}`;
    case "sphere":
      return `sphere(${formatExpr(node.radius)})${tr}`;
    case "cylinder":
      return `cylinder(${formatExpr(node.radius)}, ${formatExpr(node.height)})${tr}`;
    case "cone":
      return `cone(${formatExpr(node.rBottom)}, ${formatExpr(node.rTop)}, ${formatExpr(node.height)})${tr}`;
    case "torus":
      return `torus(${formatExpr(node.majorR)}, ${formatExpr(node.minorR)})${tr}`;
    case "capsule":
      return `capsule(${formatExpr(node.ax)}, ${formatExpr(node.ay)}, ${formatExpr(node.az)}, ${formatExpr(node.bx)}, ${formatExpr(node.by)}, ${formatExpr(node.bz)}, ${formatExpr(node.radius)})${tr}`;
    case "gyroid":
      return `gyroid(${formatExpr(node.scale)}, ${formatExpr(node.thickness)})${tr}`;
    case "extrude":
      return `extrude(${node.sketchId}, ${formatExpr(node.height)})${tr}`;
    case "revolve":
      return `revolve(${node.sketchId})${tr}`;
    case "union":
      return `union(${node.items.map(formatFeatureNode).join(", ")})${tr}`;
    case "intersect":
      return `intersect(${node.items.map(formatFeatureNode).join(", ")})${tr}`;
    case "subtract":
      return `subtract(${formatFeatureNode(node.base)}, ${formatFeatureNode(node.tool)})${tr}`;
    case "smooth_union":
      return `smooth_union(${formatFeatureNode(node.a)}, ${formatFeatureNode(node.b)}, ${formatExpr(node.k)})${tr}`;
    case "smooth_subtract":
      return `smooth_subtract(${formatFeatureNode(node.a)}, ${formatFeatureNode(node.b)}, ${formatExpr(node.k)})${tr}`;
    case "shell":
      return `shell(${formatFeatureNode(node.target)}, ${formatExpr(node.value)})${tr}`;
    case "offset":
      return `offset(${formatFeatureNode(node.target)}, ${formatExpr(node.value)})${tr}`;
    case "if":
      return `if (${formatExpr(node.left)} ${node.op} ${formatExpr(node.right)}) { ${formatFeatureNode(node.thenBranch)} } else { ${formatFeatureNode(node.elseBranch)} }${tr}`;
    case "pattern_linear":
      return `pattern_linear(${formatExpr(node.count)}, ${formatExpr(node.dx)}, ${formatExpr(node.dy)}, ${formatExpr(node.dz)}) { ${formatFeatureNode(node.body)} }${tr}`;
    case "pattern_circular":
      return `pattern_circular(${formatExpr(node.count)}, ${formatExpr(node.radius)}) { ${formatFeatureNode(node.body)} }${tr}`;
  }
}

/**
 * Bidirectional 3D ↔ Code CAD Session built on `SdfTapeBuilder` and `ParameterInversionEngine`.
 */
export class BidirectionalCadSession {
  readonly builder: SdfTapeBuilder;
  private sourceText = "";
  private programIr!: CadProgramIR;
  private rootNode!: SdfNodeId;
  private provenanceRegistry = new Map<number, ProvenanceRecord>();
  private readonly undoStack: string[] = [];
  private readonly redoStack: string[] = [];

  constructor(builder: SdfTapeBuilder, initialSource?: string) {
    this.builder = builder;
    if (initialSource !== undefined) {
      this.loadSource(initialSource, false);
    }
  }

  /** Parses and compiles a procedural+parametric CAD script into WASM. */
  loadSource(source: string, recordUndo = true): void {
    const ir = parseCadScript(source);
    const compiled = compileCadIrToTape(ir, this.builder);
    if (recordUndo && this.sourceText !== "" && this.sourceText !== source) {
      this.undoStack.push(this.sourceText);
      this.redoStack.length = 0;
    }
    this.sourceText = source;
    this.programIr = ir;
    this.rootNode = compiled.rootNode;
    this.provenanceRegistry = compiled.provenanceRegistry;
  }

  getSource(): string {
    return this.sourceText;
  }

  getIR(): CadProgramIR {
    return this.programIr;
  }

  getRootNode(): SdfNodeId {
    return this.rootNode;
  }

  getParams(): Record<string, number> {
    return this.builder.getParams();
  }

  getProvenance(provenanceId: number): ProvenanceRecord | null {
    return this.provenanceRegistry.get(provenanceId) ?? null;
  }

  /** Updates a named parameter in source code and WASM without losing formatting/comments. */
  setParam(name: string, value: number, recordUndo = true): void {
    const clean = roundClean(value);
    const patched = ParameterInversionEngine.patchMcadSource(this.sourceText, { [name]: clean });
    if (patched.appliedUpdates.length === 0) {
      throw new Error(`Parameter '${name}' declaration not found in source.`);
    }
    if (recordUndo) {
      this.undoStack.push(this.sourceText);
      this.redoStack.length = 0;
    }
    this.sourceText = patched.updatedSource;
    this.programIr = parseCadScript(this.sourceText);
    this.builder.setParam(name, clean);

    // Recompile if parameter drives a discrete pattern count
    if (this.sourceText.includes("pattern_")) {
      const compiled = compileCadIrToTape(this.programIr, this.builder);
      this.rootNode = compiled.rootNode;
      this.provenanceRegistry = compiled.provenanceRegistry;
    }
  }

  /** Picks surface provenance, unit normal, and active driving parameters at `point`. */
  pickSurface(point: Point3Tuple): SurfacePickResult {
    const gradRes = this.builder.evalGrad(this.rootNode, point);
    const [gx, gy, gz] = gradRes.grad;
    const len = Math.hypot(gx, gy, gz) || 1;
    const normal: readonly [number, number, number] = [gx / len, gy / len, gz / len];

    const activeParams = Object.entries(gradRes.paramGrads)
      .filter(([, g]) => Math.abs(g) > 1e-6)
      .sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))
      .map(([name]) => name);

    return {
      distance: gradRes.distance,
      normal,
      provenanceId: gradRes.provenanceId,
      provenance: this.provenanceRegistry.get(gradRes.provenanceId) ?? null,
      activeParams,
      paramGrads: gradRes.paramGrads,
    };
  }

  /**
   * Drags a picked 3D surface point to `targetPoint`, solves exact parameter updates
   * via reverse-mode autodiff, validates against optional `safeRegionGuard`, and patches
   * the source script losslessly.
   */
  drag3DToCode(pickPoint: Point3Tuple, targetPoint: Point3Tuple, options: Drag3DOptions = {}): Drag3DSyncResult {
    const pick = this.pickSurface(pickPoint);
    const candidateParams = pick.activeParams;
    const ambiguous = candidateParams.length > 1 && options.unlockedParams === undefined;
    const unlockedParams = options.unlockedParams ?? (candidateParams.length > 0 ? candidateParams : undefined);

    const prevParams = this.builder.getParams();
    const dragRes = this.builder.solveSurfaceDrag(this.rootNode, targetPoint, {
      unlockedParams,
      maxIterations: options.maxIterations,
      tolerance: options.tolerance,
      damping: options.damping,
    });

    const updates: Record<string, number> = {};
    for (const [k, v] of Object.entries(dragRes.updatedParams)) {
      const clean = roundClean(v);
      if (Math.abs((prevParams[k] ?? 0) - clean) > 1e-9) {
        updates[k] = clean;
      }
    }

    if (!dragRes.converged || Object.keys(updates).length === 0) {
      // Restore previous WASM params
      for (const [k, v] of Object.entries(prevParams)) {
        this.builder.setParam(k, v);
      }
      return {
        applied: false,
        converged: dragRes.converged,
        ambiguous,
        candidateParams,
        residual: dragRes.residual,
        updatedParams: prevParams,
        updatedSource: this.sourceText,
        violations: dragRes.converged ? [] : ["Surface drag solver did not converge."],
        provenance: pick.provenance,
      };
    }

    if (options.safeRegionGuard) {
      const cert = ParameterInversionEngine.patchMcadSourceCertified(this.sourceText, updates, options.safeRegionGuard);
      if (!cert.isCertifiedSafe) {
        for (const [k, v] of Object.entries(prevParams)) {
          this.builder.setParam(k, v);
        }
        return {
          applied: false,
          converged: true,
          ambiguous,
          candidateParams,
          residual: dragRes.residual,
          updatedParams: prevParams,
          updatedSource: this.sourceText,
          violations: cert.violations,
          provenance: pick.provenance,
        };
      }
      this.undoStack.push(this.sourceText);
      this.redoStack.length = 0;
      this.loadSource(cert.updatedSource, false);
      return {
        applied: true,
        converged: true,
        ambiguous,
        candidateParams,
        residual: dragRes.residual,
        updatedParams: this.getParams(),
        updatedSource: this.sourceText,
        violations: [],
        provenance: pick.provenance,
      };
    }

    const patched = ParameterInversionEngine.patchMcadSource(this.sourceText, updates);
    this.undoStack.push(this.sourceText);
    this.redoStack.length = 0;
    this.loadSource(patched.updatedSource, false);

    return {
      applied: true,
      converged: true,
      ambiguous,
      candidateParams,
      residual: dragRes.residual,
      updatedParams: this.getParams(),
      updatedSource: this.sourceText,
      violations: [],
      provenance: pick.provenance,
    };
  }

  private nextUniqueFeatureId(prefix: string): string {
    const existing = new Set(this.programIr.features.map((f) => f.id));
    let n = 1;
    while (existing.has(`${prefix}_${n}`)) n++;
    return `${prefix}_${n}`;
  }

  /**
   * Performs a structural 3D edit (`shell`, `offset`, `subtract_hole`, or
   * `specialize_pattern_param`) by rewriting or appending to the CAD script.
   */
  addFeatureFrom3D(action: AddFeature3DAction): string {
    const rootId = this.programIr.rootFeatureId;
    if (!rootId) {
      throw new Error("Cannot add 3D feature to an empty CAD script.");
    }
    const rootDecl = this.programIr.features.find((f) => f.id === rootId);
    if (!rootDecl) {
      throw new Error(`Root feature '${rootId}' not found.`);
    }

    if (action.kind === "specialize_pattern_param") {
      if (action.scope === "all") {
        this.setParam(action.paramName, action.newValue);
        return this.sourceText;
      }
      const pick = this.pickSurface(action.pickPoint);
      if (!pick.provenance || pick.provenance.loopIndex === undefined) {
        throw new Error("Picked surface does not belong to a procedural pattern instance.");
      }
      const featDecl: CadFeatureDecl | undefined = this.programIr.features.find(
        (f) => f.id === pick.provenance!.featureId,
      );
      if (!featDecl || (featDecl.body.kind !== "pattern_linear" && featDecl.body.kind !== "pattern_circular")) {
        throw new Error(`Feature '${pick.provenance.featureId}' is not a pattern combinator.`);
      }
      const count = pick.provenance.loopCount ?? 1;
      const targetIdx = pick.provenance.loopIndex;
      const pat = featDecl.body;
      const instances: CadFeatureNode[] = [];
      for (let i = 0; i < count; i++) {
        const body =
          i === targetIdx ? replaceParamInFeature(pat.body, action.paramName, roundClean(action.newValue)) : pat.body;
        const extraTransform: CadTransform[] = [];
        if (pat.kind === "pattern_linear") {
          if (i > 0) {
            extraTransform.push({
              kind: "at",
              x: { kind: "binary", op: "*", left: pat.dx, right: { kind: "number", value: i } },
              y: { kind: "binary", op: "*", left: pat.dy, right: { kind: "number", value: i } },
              z: { kind: "binary", op: "*", left: pat.dz, right: { kind: "number", value: i } },
            });
          }
        } else {
          const theta = (2 * Math.PI * i) / count;
          extraTransform.push({
            kind: "at",
            x: { kind: "binary", op: "*", left: pat.radius, right: { kind: "number", value: Math.cos(theta) } },
            y: { kind: "binary", op: "*", left: pat.radius, right: { kind: "number", value: Math.sin(theta) } },
            z: { kind: "number", value: 0 },
          });
        }
        instances.push({ ...body, transforms: [...body.transforms, ...extraTransform] });
      }
      const unrolled: CadFeatureNode =
        instances.length === 1 ? instances[0]! : { kind: "union", items: instances, transforms: pat.transforms };
      const nextSource =
        this.sourceText.slice(0, featDecl.bodySpan.start) +
        formatFeatureNode(unrolled) +
        this.sourceText.slice(featDecl.bodySpan.end);
      this.loadSource(nextSource, true);
      return this.sourceText;
    }

    let stmt = "";
    switch (action.kind) {
      case "shell": {
        const id = action.featureId ?? this.nextUniqueFeatureId("shell");
        stmt = `\nfeature ${id} = shell(${rootId}, ${roundClean(action.thickness)});`;
        break;
      }
      case "offset": {
        const id = action.featureId ?? this.nextUniqueFeatureId("offset");
        stmt = `\nfeature ${id} = offset(${rootId}, ${roundClean(action.distance)});`;
        break;
      }
      case "subtract_hole": {
        const id = action.featureId ?? this.nextUniqueFeatureId("hole");
        const [x, y, z] = action.at;
        stmt = `\nfeature ${id} = subtract(${rootId}, cylinder(${roundClean(action.radius)}, ${roundClean(action.height)}) at(${roundClean(x)}, ${roundClean(y)}, ${roundClean(z)}));`;
        break;
      }
    }

    const insertPos = rootDecl.span.end;
    const nextSource = this.sourceText.slice(0, insertPos) + stmt + this.sourceText.slice(insertPos);
    this.loadSource(nextSource, true);
    return this.sourceText;
  }

  canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  undo(): boolean {
    const prev = this.undoStack.pop();
    if (prev === undefined) return false;
    this.redoStack.push(this.sourceText);
    this.loadSource(prev, false);
    return true;
  }

  redo(): boolean {
    const next = this.redoStack.pop();
    if (next === undefined) return false;
    this.undoStack.push(this.sourceText);
    this.loadSource(next, false);
    return true;
  }
}
