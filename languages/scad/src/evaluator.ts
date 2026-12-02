// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @fileoverview OpenSCAD Language Evaluator & Constructive Solid Geometry (CSG) Engine.
 *
 * Academic Citations:
 * - Requicha, A. A. (1980). Representations for rigid solids: Theory, methods, and systems.
 *   ACM Computing Surveys, 12(4), 437-464. https://doi.org/10.1145/356827.356833
 * - Foley, J. D., Van Dam, A., Feiner, S. K., & Hughes, J. F. (1996). Computer Graphics:
 *   Principles and Practice (2nd ed.). Addison-Wesley. Chapter 12: Constructive Solid Geometry.
 * - Kienzle, M. (2009). OpenSCAD: The Programmers Solid 3D CAD Modeller. https://openscad.org
 *
 * ModelScript Architectural Rationale:
 * Cyber-physical systems (CPS) require tight co-design between 1D lumped-parameter dynamic models
 * (Modelica) and 3D geometric packaging (CAD/CFD). Physical properties such as mass, moments of inertia,
 * thermal dissipation area, and hydraulic flow restrictions depend directly on 3D geometry.
 * The SCAD evaluator executes declarative OpenSCAD models, resolving parametric modules, loops, and
 * mathematical transformations into normalized CSG solid trees (`@modelscript/cad`) for downstream
 * OpenCascade B-Rep evaluation, STEP (ISO 10303) export, and 3D CFD meshing.
 *
 * ModelScript Modifications:
 * - Augments geometric primitives with CFD boundary patch tags (`tagPatch`, `BoundaryPatchType`:
 *   inlet, outlet, wall, symmetry) to directly link 3D geometry with SU2/OpenFOAM CFD boundary conditions.
 * - Injects bidirectional parameter bindings between Modelica simulation parameters and SCAD variables.
 * - Preserves AST source mapping (`SolidSourceMetadata`) on generated solids for interactive visual picking in the 3D IDE.
 */

import {
  compileToStep,
  computeSolidAABB,
  ManifoldWorker,
  resetNameCounter,
  tagPatch,
  union,
  type AABB,
  type BoundaryPatchType,
  type ManifoldSurfaceMesh,
  type Solid,
  type Vec3,
} from "@modelscript/cad";
import type { UnifiedWorkspace } from "@modelscript/runtime";
import { extractModifierChar, findChildByType, findPrecedingModifier } from "./evaluator/cst-helpers.js";
import { evaluateArgumentList, evaluateScadExpression, parseParameters } from "./evaluator/expr-eval.js";
import { collectLeafPrimitives } from "./evaluator/geometry-helpers.js";
import { parseScadSource } from "./evaluator/parser.js";
import {
  evaluateChainedSolid,
  evaluatePrefixSolid,
  tryEvaluateSolid,
  type SolidEvalContext,
} from "./evaluator/solid-eval.js";
import { Scope, type ScadEvaluationOptions, type ScadEvaluationResult, type ScadValue } from "./evaluator/types.js";
import type { ScadModifierChar } from "./feature-tree.js";
import { resolveScadDependencyInfo } from "./indexing.js";
import type { ScadCstNode } from "./patcher.js";

export { parseScadSource } from "./evaluator/parser.js";
export type { ScadEvaluationOptions, ScadEvaluationResult, ScadValue } from "./evaluator/types.js";

/**
 * Interpreter that evaluates OpenSCAD CST nodes into `@modelscript/cad` CSG `Solid` trees.
 */
export class ScadEvaluator {
  private static readonly MAX_CALL_DEPTH = 64;
  /** Upper bound on elements produced by a single `[a:s:b]` range, guarding against runaway loops. */
  private static readonly MAX_RANGE_ELEMENTS = 256;
  private globalScope: Scope;
  private workspace?: UnifiedWorkspace | undefined;
  private currentUri?: string | undefined;
  private resolveFile?: ((filename: string) => string | undefined) | undefined;
  private activeDirectiveStack = new Set<string>();
  private isolatedSolids: Solid[] = [];
  private ghostSolids: Solid[] = [];
  private readonly evalContext: SolidEvalContext;

  constructor(options?: ScadEvaluationOptions) {
    this.globalScope = new Scope();
    this.workspace = options?.workspace ?? options?.workspaceIndex;
    this.currentUri = options?.uri;
    this.resolveFile = options?.resolveFile;
    if (options?.variables) {
      for (const [k, v] of Object.entries(options.variables)) {
        this.globalScope.setVar(k, v);
      }
    }
    this.evalContext = {
      callDepth: 0,
      maxCallDepth: ScadEvaluator.MAX_CALL_DEPTH,
      maxRangeElements: ScadEvaluator.MAX_RANGE_ELEMENTS,
      ghostSolids: this.ghostSolids,
      evaluateStatement: (stmtNode, scope, outSolids, modifier) =>
        this.evaluateStatement(stmtNode, scope, outSolids, modifier),
      resolveExternalFileContent: (filename) => this.resolveExternalFileContent(filename),
    };
  }

  /**
   * Returns a snapshot of all variables in the global scope.
   */
  public getVariables(): Record<string, ScadValue> {
    const out: Record<string, ScadValue> = {};
    for (const [k, v] of this.globalScope.variables.entries()) {
      out[k] = v;
    }
    return out;
  }

  /**
   * Returns debug (`#`) and background (`%`) ghost solids collected during the most recent evaluation.
   */
  public getGhostSolids(): Solid[] {
    return [...this.ghostSolids];
  }

  /**
   * Returns true if any `!` (root/isolate) modifier was encountered during the most recent evaluation.
   */
  public hasIsolatedRoot(): boolean {
    return this.isolatedSolids.length > 0;
  }

  /**
   * Evaluates a parsed SourceFile CST root node into a list of top-level Solid parts.
   */
  public evaluateParts(rootNode: ScadCstNode): Solid[] {
    this.isolatedSolids = [];
    this.ghostSolids.length = 0;
    const solids: Solid[] = [];
    this.evaluateStatements(rootNode, this.globalScope, solids);
    if (this.isolatedSolids.length > 0) {
      return [...this.isolatedSolids];
    }
    if (solids.length === 0 && this.ghostSolids.length === 0 && this.globalScope.modules.size > 0) {
      for (const [modName, modDef] of this.globalScope.modules) {
        const modScope = new Scope(modDef.scope);
        for (const pName of modDef.params) {
          let val = modDef.defaults.get(pName);
          const defExpr = modDef.defaultExprs?.get(pName);
          if (val === undefined && defExpr) {
            val = this.evaluateExpression(defExpr, modScope);
          }
          modScope.setVar(pName, val);
        }
        const modSolids: Solid[] = [];
        this.evaluateStatement(modDef.bodyNode, modScope, modSolids);
        if (this.isolatedSolids.length > 0) {
          return [...this.isolatedSolids];
        }
        for (const s of modSolids) {
          solids.push(s.name ? s : (Object.freeze({ ...s, name: modName }) as Solid));
        }
      }
    }
    return solids;
  }

  /**
   * Evaluates a parsed SourceFile CST root node into a combined Solid geometry tree.
   */
  public evaluate(rootNode: ScadCstNode): Solid | null {
    const solids = this.evaluateParts(rootNode);

    if (solids.length === 0) return null;
    if (solids.length === 1) return solids[0]!;

    // Combine multiple top-level solids via union
    let acc = solids[0]!;
    for (let i = 1; i < solids.length; i++) {
      acc = union(acc, solids[i]!);
    }
    return acc;
  }

  /**
   * Evaluates an OpenSCAD expression CST node (literals, vectors, ranges, arithmetic, conditionals,
   * built-in math/vector/string functions, and user-defined function calls) within `scope`.
   */
  public evaluateExpression(exprNode: ScadCstNode, scope: Scope): ScadValue {
    return evaluateScadExpression(exprNode, scope, this.evalContext);
  }

  private extractDirectiveTarget(stmtNode: ScadCstNode): string | null {
    const text = stmtNode.text.trim();
    const open = text.indexOf("<");
    const close = open !== -1 ? text.indexOf(">", open + 1) : -1;
    if (open !== -1 && close !== -1) {
      return text.slice(open + 1, close).trim();
    }
    return null;
  }

  private resolveDirectiveCst(targetPath: string): { uri: string; rootNode: ScadCstNode } | null {
    if (!this.workspace) return null;
    const depInfo = resolveScadDependencyInfo(this.workspace, targetPath, this.currentUri);
    if (!depInfo?.sourceText) return null;
    if (this.activeDirectiveStack.has(depInfo.uri)) return null;
    return {
      uri: depInfo.uri,
      rootNode: parseScadSource(depInfo.sourceText),
    };
  }

  private resolveExternalFileContent(filename: string): string | undefined {
    if (!filename) return undefined;
    if (this.resolveFile) {
      const resolved = this.resolveFile(filename);
      if (resolved !== undefined) return resolved;
    }
    if (this.workspace) {
      const direct = this.workspace.getDocument(filename)?.text;
      if (direct !== undefined) return direct;
      const depInfo = resolveScadDependencyInfo(this.workspace, filename, this.currentUri);
      if (depInfo?.sourceText !== undefined) return depInfo.sourceText;
    }
    return undefined;
  }

  /**
   * Evaluates all child statements of a block or root node in order, pre-scanning and hoisting
   * `use`/`include`, `function`, and `module` declarations before evaluating variables and geometry statements.
   */
  private evaluateStatements(containerNode: ScadCstNode, scope: Scope, outSolids: Solid[]): void {
    // Pass 1a: Hoist function and module declarations from `use <...>` and `include <...>` directives,
    // plus local `function` declarations so functions and module defaults can call them regardless of order
    for (let i = 0; i < containerNode.childCount; i++) {
      let stmt = containerNode.child(i);
      if (!stmt) continue;
      if (stmt.type === "Statement") stmt = stmt.child(0);
      if (!stmt) continue;

      if (stmt.type === "UseStatement") {
        const target = this.extractDirectiveTarget(stmt);
        const resolved = target ? this.resolveDirectiveCst(target) : null;
        if (resolved) {
          const prevUri = this.currentUri;
          this.currentUri = resolved.uri;
          this.activeDirectiveStack.add(resolved.uri);
          try {
            const useScope = new Scope();
            const discardedSolids: Solid[] = [];
            this.evaluateStatements(resolved.rootNode, useScope, discardedSolids);
            for (const [k, fnDef] of useScope.functions.entries()) {
              scope.functions.set(k, fnDef);
            }
            for (const [k, modDef] of useScope.modules.entries()) {
              scope.modules.set(k, modDef);
            }
          } finally {
            this.activeDirectiveStack.delete(resolved.uri);
            this.currentUri = prevUri;
          }
        }
      } else if (stmt.type === "IncludeStatement") {
        const target = this.extractDirectiveTarget(stmt);
        const resolved = target ? this.resolveDirectiveCst(target) : null;
        if (resolved) {
          for (let j = 0; j < resolved.rootNode.childCount; j++) {
            let incStmt = resolved.rootNode.child(j);
            if (incStmt?.type === "Statement") incStmt = incStmt.child(0);
            if (incStmt?.type === "FunctionDeclaration") {
              this.registerFunctionDeclaration(incStmt, scope);
            } else if (incStmt?.type === "ModuleDeclaration") {
              this.registerModuleDeclaration(incStmt, scope);
            }
          }
        }
      } else if (stmt.type === "FunctionDeclaration") {
        this.registerFunctionDeclaration(stmt, scope);
      }
    }

    // Pass 1b: Hoist module declarations before evaluating geometry statements
    for (let i = 0; i < containerNode.childCount; i++) {
      let stmt = containerNode.child(i);
      if (!stmt) continue;
      if (stmt.type === "Statement") stmt = stmt.child(0);
      if (stmt && stmt.type === "ModuleDeclaration") {
        this.registerModuleDeclaration(stmt, scope);
      }
    }

    // Pass 2: Evaluate variable assignments, include statements, control flow, and geometry statements in order
    const pendingPortTags: { portName: string; portType: BoundaryPatchType; normal?: Vec3 | undefined }[] = [];
    let pendingModifier: ScadModifierChar | null = null;
    for (let i = 0; i < containerNode.childCount; i++) {
      const stmt = containerNode.child(i);
      if (!stmt) continue;
      const modChar = extractModifierChar(stmt);
      if (modChar) {
        pendingModifier = modChar;
        continue;
      }
      if (
        stmt.type === "{" ||
        stmt.type === "}" ||
        stmt.type === "Comment" ||
        stmt.type === "LINE_COMMENT" ||
        stmt.type === "BLOCK_COMMENT"
      ) {
        continue;
      }
      const standaloneTag = this.tryExtractStandaloneTagPort(stmt, scope);
      if (standaloneTag) {
        pendingPortTags.push(standaloneTag);
        pendingModifier = null;
        continue;
      }
      const activeMod = pendingModifier;
      pendingModifier = null;
      const prevLen = outSolids.length;
      this.evaluateStatement(stmt, scope, outSolids, activeMod);
      if (pendingPortTags.length > 0 && outSolids.length > prevLen) {
        let tagged = outSolids[prevLen]!;
        for (const tag of pendingPortTags) {
          tagged = tagPatch(tagged, tag);
        }
        outSolids[prevLen] = tagged;
        pendingPortTags.length = 0;
      }
    }
    if (pendingPortTags.length > 0 && outSolids.length > 0) {
      const lastIdx = outSolids.length - 1;
      let tagged = outSolids[lastIdx]!;
      for (const tag of pendingPortTags) {
        tagged = tagPatch(tagged, tag);
      }
      outSolids[lastIdx] = tagged;
    }
  }

  /**
   * Detects a standalone `tag_port("name", "type");` statement (parsed as `PrefixSolid` with an
   * empty `;` child statement) so its boundary patch tag can be attached to the next solid in the block.
   */
  private tryExtractStandaloneTagPort(
    stmtNode: ScadCstNode,
    scope: Scope,
  ): { portName: string; portType: BoundaryPatchType; normal?: Vec3 | undefined } | null {
    const inner = stmtNode.type === "Statement" ? stmtNode.child(0) : stmtNode;
    if (!inner || inner.type !== "PrefixSolid") return null;
    const opNode = findChildByType(inner, "TagPortOp");
    if (!opNode) return null;
    const childNode = findChildByType(inner, "Statement") ?? findChildByType(inner, "BlockStatement");
    if (childNode && childNode.text.trim() !== ";") return null;

    const argListNode = findChildByType(opNode, "ArgumentList");
    const args = evaluateArgumentList(argListNode, scope, this.evalContext);
    const portName = String(args.positional[0] ?? args.named.get("name") ?? "port");
    const portType = (args.positional[1] ?? args.named.get("type") ?? "mechanical_flange") as BoundaryPatchType;
    const rawNorm = args.positional[2] ?? args.named.get("normal");
    const normal: Vec3 | undefined = Array.isArray(rawNorm)
      ? [Number(rawNorm[0] ?? 0), Number(rawNorm[1] ?? 0), Number(rawNorm[2] ?? 1)]
      : undefined;
    return { portName, portType, normal };
  }

  private registerModuleDeclaration(stmtNode: ScadCstNode, scope: Scope): void {
    const nameNode = findChildByType(stmtNode, "IDENTIFIER");
    const paramListNode = findChildByType(stmtNode, "ParameterList");
    const bodyNode = findChildByType(stmtNode, "Statement") ?? findChildByType(stmtNode, "BlockStatement");
    if (nameNode && bodyNode) {
      const { params, defaults, defaultExprs } = parseParameters(paramListNode, scope, this.evalContext);
      scope.modules.set(nameNode.text.trim(), { params, defaults, defaultExprs, bodyNode, scope });
    }
  }

  private registerFunctionDeclaration(stmtNode: ScadCstNode, scope: Scope): void {
    const nameNode = findChildByType(stmtNode, "IDENTIFIER");
    const paramListNode = findChildByType(stmtNode, "ParameterList");
    const exprNode = findChildByType(stmtNode, "Expression");
    if (nameNode && exprNode) {
      const { params, defaults, defaultExprs } = parseParameters(paramListNode, scope, this.evalContext);
      scope.functions.set(nameNode.text.trim(), { params, defaults, defaultExprs, bodyNode: exprNode, scope });
    }
  }

  /**
   * Dispatches evaluation for a single statement node (declarations, control flow, prefix or chained solids),
   * applying OpenSCAD modifier prefixes (`*`, `!`, `#`, `%`) when present.
   */
  private evaluateStatement(
    stmtNode: ScadCstNode,
    scope: Scope,
    outSolids: Solid[],
    modifier?: ScadModifierChar | null,
  ): void {
    if (extractModifierChar(stmtNode)) {
      return;
    }

    const type = stmtNode.type;

    if (type === "Statement" || type === "OperatorChildStatement") {
      let effectiveMod: ScadModifierChar | null = modifier ?? null;
      let inner: ScadCstNode | null = null;
      for (let i = 0; i < stmtNode.childCount; i++) {
        const ch = stmtNode.child(i);
        if (!ch) continue;
        const chMod = extractModifierChar(ch);
        if (chMod) {
          effectiveMod = chMod;
          continue;
        }
        if (!inner) {
          inner = ch;
        }
      }
      if (inner) this.evaluateStatement(inner, scope, outSolids, effectiveMod);
      return;
    }

    if (modifier === "*") {
      return;
    }

    if (modifier === "!" || modifier === "#" || modifier === "%") {
      const localSolids: Solid[] = [];
      this.evaluateStatementInner(stmtNode, scope, localSolids);
      if (modifier === "!") {
        this.isolatedSolids.push(...localSolids);
        outSolids.push(...localSolids);
      } else if (modifier === "#") {
        this.ghostSolids.push(...localSolids);
        outSolids.push(...localSolids);
      } else if (modifier === "%") {
        this.ghostSolids.push(...localSolids);
      }
      return;
    }

    this.evaluateStatementInner(stmtNode, scope, outSolids);
  }

  private evaluateStatementInner(stmtNode: ScadCstNode, scope: Scope, outSolids: Solid[]): void {
    const type = stmtNode.type;

    if (type === "UseStatement") {
      return;
    }

    if (type === "IncludeStatement") {
      const target = this.extractDirectiveTarget(stmtNode);
      const resolved = target ? this.resolveDirectiveCst(target) : null;
      if (resolved) {
        const prevUri = this.currentUri;
        this.currentUri = resolved.uri;
        this.activeDirectiveStack.add(resolved.uri);
        try {
          this.evaluateStatements(resolved.rootNode, scope, outSolids);
        } finally {
          this.activeDirectiveStack.delete(resolved.uri);
          this.currentUri = prevUri;
        }
      }
      return;
    }

    if (type === "VariableDeclaration") {
      const nameNode = findChildByType(stmtNode, "IDENTIFIER");
      const exprNode = findChildByType(stmtNode, "Expression");
      if (nameNode && exprNode) {
        const val = this.evaluateExpression(exprNode, scope);
        scope.setVar(nameNode.text.trim(), val);
      }
      return;
    }

    if (type === "ModuleDeclaration") {
      this.registerModuleDeclaration(stmtNode, scope);
      return;
    }

    if (type === "FunctionDeclaration") {
      this.registerFunctionDeclaration(stmtNode, scope);
      return;
    }

    if (type === "IfStatement") {
      const condNode = findChildByType(stmtNode, "Expression");
      const condVal = condNode ? this.evaluateExpression(condNode, scope) : false;
      const stmts: ScadCstNode[] = [];
      for (let i = 0; i < stmtNode.childCount; i++) {
        const c = stmtNode.child(i);
        if (c && (c.type === "Statement" || c.type === "BlockStatement")) stmts.push(c);
      }
      if (condVal && stmts[0]) {
        const branchMod = findPrecedingModifier(stmtNode, stmts[0]);
        this.evaluateStatement(stmts[0], scope, outSolids, branchMod);
      } else if (!condVal && stmts[1]) {
        const branchMod = findPrecedingModifier(stmtNode, stmts[1]);
        this.evaluateStatement(stmts[1], scope, outSolids, branchMod);
      }
      return;
    }

    if (type === "ForStatement") {
      const bindings: Array<{ varName: string; rangeNode: ScadCstNode }> = [];
      let bodyNode: ScadCstNode | null = null;
      let pendingIdent: string | null = null;
      for (let i = 0; i < stmtNode.childCount; i++) {
        const c = stmtNode.child(i);
        if (!c) continue;
        if (c.type === "Statement" || c.type === "BlockStatement") {
          bodyNode = c;
          break;
        }
        if (c.type === "IDENTIFIER") {
          pendingIdent = c.text.trim();
        } else if (pendingIdent && (c.type === "Expression" || c.type.endsWith("Expression"))) {
          bindings.push({ varName: pendingIdent, rangeNode: c });
          pendingIdent = null;
        }
      }
      if (bindings.length > 0 && bodyNode) {
        const bodyMod = findPrecedingModifier(stmtNode, bodyNode);
        const runLoop = (idx: number, currentScope: Scope): void => {
          if (idx >= bindings.length) {
            this.evaluateStatement(bodyNode, currentScope, outSolids, bodyMod);
            return;
          }
          const binding = bindings[idx]!;
          const rangeOrList = this.evaluateExpression(binding.rangeNode, currentScope);
          if (!Array.isArray(rangeOrList)) return;
          const nextScope = new Scope(currentScope);
          for (const item of rangeOrList) {
            nextScope.setVar(binding.varName, item);
            runLoop(idx + 1, nextScope);
          }
        };
        runLoop(0, scope);
      }
      return;
    }

    if (type === "BlockStatement") {
      const blockScope = new Scope(scope);
      this.evaluateStatements(stmtNode, blockScope, outSolids);
      return;
    }

    if (type === "ChainedSolidStatement") {
      const chained = findChildByType(stmtNode, "ChainedSolid");
      if (chained) {
        const solid = evaluateChainedSolid(chained, scope, this.evalContext);
        if (solid) outSolids.push(solid);
      }
      return;
    }

    if (type === "PrefixSolid") {
      const solid = evaluatePrefixSolid(stmtNode, scope, this.evalContext);
      if (solid) outSolids.push(solid);
      return;
    }

    // Direct primitive or solid
    const solid = tryEvaluateSolid(stmtNode, scope, this.evalContext);
    if (solid) outSolids.push(solid);
  }
}

/**
 * Synchronously parses (if given OpenSCAD source text) and evaluates an OpenSCAD model into
 * a CSG `Solid` augmented with lazy mesh, bounding-box, variable, and STEP export accessors.
 */
export function evaluateScad(
  sourceOrRoot: string | ScadCstNode,
  options?: ScadEvaluationOptions,
): ScadEvaluationResult {
  resetNameCounter();
  const rootNode = typeof sourceOrRoot === "string" ? parseScadSource(sourceOrRoot) : sourceOrRoot;
  const evaluator = new ScadEvaluator(options);
  const solids = evaluator.evaluateParts(rootNode);
  let combined: Solid | null = null;
  if (solids.length === 1) {
    combined = solids[0]!;
  } else if (solids.length > 1) {
    combined = solids[0]!;
    for (let i = 1; i < solids.length; i++) {
      combined = union(combined, solids[i]!);
    }
  }

  const variables = evaluator.getVariables();
  const primitives: Solid[] = [];
  for (const s of solids) collectLeafPrimitives(s, primitives);

  let cachedMesh: ManifoldSurfaceMesh | undefined;
  const getMesh = (): ManifoldSurfaceMesh => {
    if (!cachedMesh) {
      cachedMesh = combined
        ? ManifoldWorker.evaluateSolid(combined)
        : {
            vertices: new Float32Array(0),
            indices: new Uint32Array(0),
            normals: new Float32Array(0),
            faceTagIndices: new Uint32Array(0),
            tags: [],
          };
    }
    return cachedMesh;
  };

  let cachedBBox: AABB | undefined;
  const getBBox = (): AABB => {
    if (!cachedBBox) {
      cachedBBox = combined ? computeSolidAABB(combined) : { min: [0, 0, 0], max: [0, 0, 0] };
    }
    return cachedBBox;
  };

  const baseTarget: Record<string, unknown> = combined ? { ...combined } : { kind: "empty", name: "empty" };

  Object.defineProperties(baseTarget, {
    solid: { get: () => combined, enumerable: false },
    solids: { get: () => solids, enumerable: false },
    primitives: { get: () => primitives, enumerable: false },
    variables: { get: () => variables, enumerable: false },
    mesh: { get: getMesh, enumerable: false },
    vertices: { get: () => getMesh().vertices, enumerable: false },
    indices: { get: () => getMesh().indices, enumerable: false },
    normals: { get: () => getMesh().normals, enumerable: false },
    triangleCount: { get: () => Math.floor(getMesh().indices.length / 3), enumerable: false },
    boundingBox: { get: getBBox, enumerable: false },
    bounds: { get: getBBox, enumerable: false },
    toStep: {
      value: () => {
        if (!combined) throw new Error("No solid geometry generated");
        return compileToStep(combined);
      },
      enumerable: false,
    },
  });

  return baseTarget as unknown as ScadEvaluationResult;
}
