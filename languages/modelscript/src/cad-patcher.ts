// SPDX-License-Identifier: AGPL-3.0-or-later

import { unwrapNode, type ModelScriptCstNode } from "./queries.js";

export type ModelScriptCadEditKind =
  | "push_pull"
  | "fillet_edge"
  | "chamfer_edge"
  | "shell_face"
  | "delete_face"
  | "commit_sketch"
  | "linear_pattern"
  | "circular_pattern"
  | "toggle_suppress_feature"
  | "hole"
  | "mirror"
  | "draft"
  | "mate"
  | "base_flange"
  | "edge_flange"
  | "edit_feature"
  | "update_parameter";

export interface ModelScriptSketchCommitSpec {
  readonly planeKind: "datum" | "face";
  readonly datum?: "XY" | "XZ" | "YZ" | undefined;
  readonly faceId?: string | undefined;
  readonly profiles: readonly {
    readonly points: readonly (readonly [number, number])[];
    readonly isHole?: boolean | undefined;
  }[];
  readonly operation: "extrude" | "cut" | "revolve" | "sketch_only";
  readonly depth?: number | undefined;
  readonly angle?: number | undefined;
  readonly constraintCount?: number | undefined;
}

export interface ModelScriptPatternCommitSpec {
  readonly kind: "linear" | "circular";
  readonly axis: readonly [number, number, number];
  readonly spacing?: number | undefined;
  readonly totalAngleDeg?: number | undefined;
  readonly count: number;
}

export interface ModelScriptFeatureTimelineItem {
  readonly id: string;
  readonly name: string;
  readonly op: string;
  readonly line: number;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly suppressed: boolean;
  readonly dependencies: readonly string[];
}

export interface ModelScriptParameterDescriptor {
  readonly name: string;
  readonly value: number | boolean | string;
  readonly valueKind: "number" | "boolean" | "string";
  readonly line: number;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly min?: number | undefined;
  readonly max?: number | undefined;
  readonly step?: number | undefined;
  readonly unit?: string | undefined;
  readonly configOptions?: readonly string[] | undefined;
}

export interface ModelScriptCadDirectEdit {
  readonly kind: ModelScriptCadEditKind;
  readonly componentName?: string | undefined;
  readonly faceId?: string | undefined;
  readonly edgeIds?: readonly string[] | undefined;
  readonly distance?: number | undefined;
  readonly radius?: number | undefined;
  readonly thickness?: number | undefined;
  readonly normal?: readonly [number, number, number] | undefined;
  readonly centroid?: readonly [number, number, number] | undefined;
  readonly isDelta?: boolean | undefined;
  readonly sketch?: ModelScriptSketchCommitSpec | undefined;
  readonly pattern?: ModelScriptPatternCommitSpec | undefined;
  readonly featureId?: string | undefined;
  readonly diameter?: number | undefined;
  readonly depth?: number | undefined;
  readonly holeKind?: "simple" | "counterbore" | "countersink" | "tapped" | undefined;
  readonly mirrorPlane?: "XY" | "XZ" | "YZ" | undefined;
  readonly angleDeg?: number | undefined;
  readonly mateKind?: string | undefined;
  readonly partnerComponent?: string | undefined;
  readonly partnerFaceId?: string | undefined;
  readonly side?: "north" | "south" | "east" | "west" | undefined;
  readonly length?: number | undefined;
  readonly bendRadius?: number | undefined;
  readonly parameterName?: string | undefined;
  readonly parameterValue?: number | boolean | string | undefined;
  readonly updatedArgs?: Readonly<Record<string, number | boolean | string | readonly number[]>> | undefined;
}

export interface AffineInvertLike {
  readonly ok: boolean;
  readonly locked: boolean;
  readonly kind: string;
  readonly variableName?: string | undefined;
  readonly solvedValue?: number | undefined;
  readonly reason?: string | undefined;
  readonly variables?: readonly string[] | undefined;
}

export interface ModelScriptCadPatchResult {
  readonly applied: boolean;
  readonly updatedSource: string;
  readonly replacedRange?: { startOffset: number; endOffset: number } | undefined;
  readonly newText?: string | undefined;
  readonly locked?: boolean | undefined;
  readonly lockReason?: string | undefined;
  readonly invertedVariable?: string | undefined;
  readonly error?: string | undefined;
}

function fmtScalar(n: number): string {
  return Number(n.toFixed(4)).toString();
}

function isPlainNumber(text: string): boolean {
  return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text.trim());
}

/**
 * Built-in single-variable affine expression inverter (`a * x + b = target`) used
 * when an external inverter from `@modelscript/cad` is not injected.
 */
function fallbackInvertAffine(expr: string, target: number): AffineInvertLike {
  const trimmed = expr.trim();
  if (isPlainNumber(trimmed)) {
    return { ok: true, locked: false, kind: "literal", solvedValue: target };
  }
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed)) {
    return {
      ok: true,
      locked: false,
      kind: "single_var_affine",
      variableName: trimmed,
      solvedValue: target,
      variables: [trimmed],
    };
  }

  // Extract identifier tokens
  const idents = Array.from(new Set(trimmed.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []));
  if (idents.length > 1) {
    return {
      ok: false,
      locked: true,
      kind: "multi_variable",
      variables: idents,
      reason: `Locked: expression '${trimmed}' depends on multiple variables (${idents.join(", ")}).`,
    };
  }
  if (idents.length === 0) {
    return { ok: true, locked: false, kind: "literal", solvedValue: target };
  }

  const v = idents[0]!;
  // Support basic `k * v + c`, `v * k + c`, `v / k + c`, `v + c`, `v - c`
  const simpleMulAdd = new RegExp(
    `^(?:([+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+))\\s*\\*\\s*)?${v}(?:\\s*([*/])\\s*([+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)))?(?:\\s*([+-])\\s*([+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)))?$`,
  );
  const m = simpleMulAdd.exec(trimmed);
  if (!m) {
    return {
      ok: false,
      locked: true,
      kind: "non_affine",
      variables: idents,
      reason: `Locked: expression '${trimmed}' is non-affine and cannot be analytically inverted.`,
    };
  }

  let slope = 1;
  if (m[1]) slope *= Number.parseFloat(m[1]);
  if (m[2] && m[3]) {
    const rhs = Number.parseFloat(m[3]);
    if (m[2] === "*") slope *= rhs;
    else if (Math.abs(rhs) > 1e-12) slope /= rhs;
    else {
      return {
        ok: false,
        locked: true,
        kind: "degenerate_variable",
        variables: idents,
        reason: `Locked: division by zero in '${trimmed}'.`,
      };
    }
  }
  let intercept = 0;
  if (m[4] && m[5]) {
    const c = Number.parseFloat(m[5]);
    intercept = m[4] === "-" ? -c : c;
  }

  if (Math.abs(slope) <= 1e-12) {
    return {
      ok: false,
      locked: true,
      kind: "degenerate_variable",
      variables: idents,
      reason: `Locked: variable '${v}' has zero slope in '${trimmed}'.`,
    };
  }
  return {
    ok: true,
    locked: false,
    kind: "single_var_affine",
    variableName: v,
    solvedValue: Number(((target - intercept) / slope).toFixed(6)),
    variables: idents,
  };
}

interface VarDeclInfo {
  readonly node: ModelScriptCstNode;
  readonly name: string;
  readonly valueNode: ModelScriptCstNode | null;
}

interface ReturnInfo {
  readonly node: ModelScriptCstNode;
  readonly valueNode: ModelScriptCstNode | null;
}

interface CallInfo {
  readonly node: ModelScriptCstNode;
  readonly calleeName: string;
  readonly positionalArgs: readonly ModelScriptCstNode[];
  readonly namedArgs: ReadonlyMap<string, ModelScriptCstNode>;
}

function collectTopLevelDecls(rootNode: ModelScriptCstNode): {
  vars: VarDeclInfo[];
  lastReturn: ReturnInfo | null;
} {
  const vars: VarDeclInfo[] = [];
  let lastReturn: ReturnInfo | null = null;

  for (let i = 0; i < rootNode.childCount; i++) {
    const rawChild = rootNode.child(i);
    const stmt = unwrapNode(rawChild);
    if (!stmt) continue;
    if (stmt.type === "VariableDeclaration") {
      const nameNode = stmt.childForFieldName("name");
      const valueNode = stmt.childForFieldName("value");
      if (nameNode) {
        vars.push({ node: stmt, name: nameNode.text.trim(), valueNode });
      }
    } else if (stmt.type === "ReturnStatement") {
      lastReturn = { node: stmt, valueNode: stmt.childForFieldName("value") };
    }
  }

  return { vars, lastReturn };
}

function extractCallInfo(exprNode: ModelScriptCstNode | null): CallInfo | null {
  const unwrapped = unwrapNode(exprNode);
  if (!unwrapped || unwrapped.type !== "PostfixExpression") return null;
  const callee = unwrapped.childForFieldName("callee");
  if (!callee) return null;
  const calleeName = callee.text.trim();
  const argList = unwrapped.childForFieldName("arguments");
  const positionalArgs: ModelScriptCstNode[] = [];
  const namedArgs = new Map<string, ModelScriptCstNode>();

  if (argList) {
    for (let i = 0; i < argList.childCount; i++) {
      const child = argList.child(i);
      if (!child || child.type !== "Argument") continue;
      const argName = child.childForFieldName("name");
      const argVal = child.childForFieldName("value");
      if (argName && argVal) {
        namedArgs.set(argName.text.trim(), argVal);
      } else if (argVal) {
        positionalArgs.push(argVal);
      }
    }
  }

  return { node: unwrapped, calleeName, positionalArgs, namedArgs };
}

function patchCstRange(
  source: string,
  startOffset: number,
  endOffset: number,
  newText: string,
  extra?: Partial<ModelScriptCadPatchResult>,
): ModelScriptCadPatchResult {
  const updatedSource = source.slice(0, startOffset) + newText + source.slice(endOffset);
  return {
    applied: true,
    updatedSource,
    replacedRange: { startOffset, endOffset },
    newText,
    ...extra,
  };
}

function evaluateSimpleNumericNode(
  node: ModelScriptCstNode,
  varMap: ReadonlyMap<string, VarDeclInfo>,
  depth = 0,
): number | null {
  if (depth > 8) return null;
  const txt = node.text.trim();
  if (isPlainNumber(txt)) return Number.parseFloat(txt);
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(txt)) {
    const decl = varMap.get(txt);
    if (decl?.valueNode) return evaluateSimpleNumericNode(decl.valueNode, varMap, depth + 1);
  }
  return null;
}

function patchExpressionTarget(
  source: string,
  varsByName: ReadonlyMap<string, VarDeclInfo>,
  exprNode: ModelScriptCstNode,
  targetValue: number,
  invertFn: (expr: string, target: number) => AffineInvertLike,
  depth = 0,
): ModelScriptCadPatchResult {
  const start = exprNode.startIndex ?? 0;
  const end = exprNode.endIndex ?? 0;
  const exprText = source.slice(start, end).trim();

  if (isPlainNumber(exprText)) {
    return patchCstRange(source, start, end, fmtScalar(targetValue));
  }

  const inv = invertFn(exprText, targetValue);
  if (inv.locked) {
    return {
      applied: false,
      updatedSource: source,
      locked: true,
      lockReason: inv.reason ?? `Locked: expression '${exprText}' cannot be inverted.`,
    };
  }

  if (inv.kind === "single_var_affine" && inv.variableName && inv.solvedValue !== undefined) {
    if (depth >= 4) {
      return {
        applied: false,
        updatedSource: source,
        locked: true,
        lockReason: `Locked: affine inversion exceeded max depth at '${inv.variableName}'.`,
      };
    }
    const decl = varsByName.get(inv.variableName);
    if (!decl?.valueNode) {
      return {
        applied: false,
        updatedSource: source,
        locked: true,
        lockReason: `Locked: variable '${inv.variableName}' has no top-level declaration to patch.`,
      };
    }
    const upstream = patchExpressionTarget(source, varsByName, decl.valueNode, inv.solvedValue, invertFn, depth + 1);
    return {
      ...upstream,
      invertedVariable: upstream.invertedVariable ?? inv.variableName,
    };
  }

  return patchCstRange(source, start, end, fmtScalar(targetValue));
}

function generateUniqueVarName(prefix: string, existing: ReadonlyMap<string, VarDeclInfo>): string {
  let idx = 1;
  while (existing.has(`${prefix}_${idx}`)) {
    idx++;
  }
  return `${prefix}_${idx}`;
}

const CAD_FEATURE_OPS = new Set([
  "sketch",
  "extrude",
  "cut",
  "revolve",
  "box",
  "cylinder",
  "sphere",
  "torus",
  "fillet",
  "chamfer",
  "shell",
  "offsetFace",
  "deleteFaces",
  "sweep",
  "loft",
  "linearPattern",
  "circularPattern",
  "hole",
  "mirror",
  "draft",
  "mate",
  "baseFlange",
  "edgeFlange",
  "boundarySurface",
  "thicken",
  "importStep",
  "union",
  "subtract",
  "intersect",
]);

/**
 * Extracts top-level scalar variable declarations (`let`/`const x = ...;`) and any
 * adjacent `@range(min, max)` / `@config(...)` annotations for the Variable Studio drawer.
 */
export function extractModelScriptParameters(
  source: string,
  rootNode: ModelScriptCstNode,
): ModelScriptParameterDescriptor[] {
  const { vars } = collectTopLevelDecls(rootNode);
  const lines = source.split("\n");
  const out: ModelScriptParameterDescriptor[] = [];

  for (const v of vars) {
    const valNode = unwrapNode(v.valueNode);
    if (!valNode) continue;
    const raw = valNode.text.trim();
    let valueKind: "number" | "boolean" | "string" | null = null;
    let value: number | boolean | string | null = null;
    if (isPlainNumber(raw)) {
      valueKind = "number";
      value = Number.parseFloat(raw);
    } else if (raw === "true" || raw === "false") {
      valueKind = "boolean";
      value = raw === "true";
    } else if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
      valueKind = "string";
      value = raw.slice(1, -1);
    }
    if (valueKind === null || value === null) continue;

    const line = offsetToLine1Based(source, v.node.startIndex ?? 0);
    const prevLine = line >= 2 ? (lines[line - 2] ?? "") : "";
    const curLine = lines[line - 1] ?? "";
    const metaComment = `${prevLine}\n${curLine}`;
    const rangeMatch =
      /@range\(\s*([-+]?\d+(?:\.\d+)?)\s*,\s*([-+]?\d+(?:\.\d+)?)(?:\s*,\s*([-+]?\d+(?:\.\d+)?))?\s*\)/.exec(
        metaComment,
      );
    const cfgMatch = /@config\(\s*([^)]+)\s*\)/.exec(metaComment);

    out.push({
      name: v.name,
      value,
      valueKind,
      line,
      startOffset: valNode.startIndex ?? 0,
      endOffset: valNode.endIndex ?? 0,
      min: rangeMatch ? Number.parseFloat(rangeMatch[1]!) : undefined,
      max: rangeMatch ? Number.parseFloat(rangeMatch[2]!) : undefined,
      step: rangeMatch?.[3] ? Number.parseFloat(rangeMatch[3]) : undefined,
      configOptions: cfgMatch
        ? cfgMatch[1]!
            .split(",")
            .map((s) => s.trim().replace(/^["']|["']$/g, ""))
            .filter(Boolean)
        : undefined,
    });
  }

  return out;
}

function offsetToLine1Based(source: string, offset: number): number {
  let line = 1;
  const limit = Math.min(offset, source.length);
  for (let i = 0; i < limit; i++) {
    if (source.charCodeAt(i) === 10) line++;
  }
  return line;
}

/**
 * Extracts an ordered CAD Feature History Timeline from active `.msx` CST
 * declarations as well as `// @suppress` feature lines.
 */
export function extractModelScriptFeatureTimeline(
  source: string,
  rootNode: ModelScriptCstNode,
): ModelScriptFeatureTimelineItem[] {
  const { vars } = collectTopLevelDecls(rootNode);
  const items: ModelScriptFeatureTimelineItem[] = [];
  const declaredNames = new Set(vars.map((v) => v.name));

  for (const v of vars) {
    const call = extractCallInfo(v.valueNode);
    if (!call || !CAD_FEATURE_OPS.has(call.calleeName)) continue;
    const startOffset = v.node.startIndex ?? 0;
    const endOffset = v.node.endIndex ?? startOffset;
    const bodyText = v.valueNode?.text ?? "";
    const idents = Array.from(new Set(bodyText.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? [])).filter(
      (tok) => tok !== call.calleeName && declaredNames.has(tok),
    );
    items.push({
      id: v.name,
      name: v.name,
      op: call.calleeName,
      line: offsetToLine1Based(source, startOffset),
      startOffset,
      endOffset,
      suppressed: false,
      dependencies: idents,
    });
  }

  // Also recover suppressed feature declarations commented with // @suppress
  const suppressRe =
    /^([ \t]*\/\/\s*@suppress\s+(?:let|const)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([A-Za-z_][A-Za-z0-9_]*)\s*\([^;\n]*\)\s*;)/gm;
  let m: RegExpExecArray | null;
  while ((m = suppressRe.exec(source)) !== null) {
    const name = m[2]!;
    const op = m[3]!;
    if (!CAD_FEATURE_OPS.has(op)) continue;
    const startOffset = m.index;
    const endOffset = startOffset + m[1]!.length;
    items.push({
      id: name,
      name,
      op,
      line: offsetToLine1Based(source, startOffset),
      startOffset,
      endOffset,
      suppressed: true,
      dependencies: [],
    });
  }

  items.sort((a, b) => a.startOffset - b.startOffset);
  return items;
}

/**
 * CST-backed direct CAD edit patcher for unified `.msx` / `.modelscript` files.
 */
export class ModelScriptCadPatcher {
  public static applyDirectEdit(
    source: string,
    rootNode: ModelScriptCstNode,
    edit: ModelScriptCadDirectEdit,
    invertFn: (expr: string, target: number) => AffineInvertLike = fallbackInvertAffine,
  ): ModelScriptCadPatchResult {
    const { vars, lastReturn } = collectTopLevelDecls(rootNode);
    const varsByName = new Map<string, VarDeclInfo>();
    for (const v of vars) {
      varsByName.set(v.name, v);
    }

    if (edit.kind === "toggle_suppress_feature") {
      const targetId = edit.featureId ?? edit.componentName;
      if (!targetId) return { applied: false, updatedSource: source };
      const timeline = extractModelScriptFeatureTimeline(source, rootNode);
      const entry = timeline.find((item) => item.id === targetId || item.name === targetId);
      if (!entry) return { applied: false, updatedSource: source };

      const lineStart = source.lastIndexOf("\n", entry.startOffset) + 1;
      const lineEndIdx = source.indexOf("\n", entry.endOffset);
      const lineEnd = lineEndIdx >= 0 ? lineEndIdx : source.length;
      const lineText = source.slice(lineStart, lineEnd);

      const suppressMatch = /^([ \t]*)\/\/\s*@suppress\s+/.exec(lineText);
      const nextLine = suppressMatch
        ? `${suppressMatch[1]}${lineText.slice(suppressMatch[0].length)}`
        : lineText.replace(/^([ \t]*)/, "$1// @suppress ");
      return patchCstRange(source, lineStart, lineEnd, nextLine);
    }

    // Resolve target variable declaration (componentName > return ident > last var decl)
    let targetVar: VarDeclInfo | undefined = edit.componentName ? varsByName.get(edit.componentName) : undefined;
    if (!targetVar && lastReturn?.valueNode) {
      const retName = lastReturn.valueNode.text.trim();
      targetVar = varsByName.get(retName);
    }
    if (!targetVar && vars.length > 0) {
      targetVar = vars[vars.length - 1];
    }

    if (edit.kind === "update_parameter" && edit.parameterName && edit.parameterValue !== undefined) {
      const targetParam = varsByName.get(edit.parameterName);
      if (!targetParam?.valueNode) {
        return { applied: false, updatedSource: source, error: `Parameter '${edit.parameterName}' not found.` };
      }
      const start = targetParam.valueNode.startIndex ?? 0;
      const end = targetParam.valueNode.endIndex ?? start;
      const serialized =
        typeof edit.parameterValue === "number"
          ? fmtScalar(edit.parameterValue)
          : typeof edit.parameterValue === "boolean"
            ? String(edit.parameterValue)
            : `"${String(edit.parameterValue).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
      return patchCstRange(source, start, end, serialized);
    }

    if (edit.kind === "edit_feature" && edit.featureId && edit.updatedArgs) {
      const targetFeature = varsByName.get(edit.featureId);
      const call = targetFeature ? extractCallInfo(targetFeature.valueNode) : null;
      if (!call) {
        return { applied: false, updatedSource: source, error: `Feature '${edit.featureId}' call not found.` };
      }
      let curSource = source;
      const replacements: { start: number; end: number; text: string }[] = [];
      for (const [k, v] of Object.entries(edit.updatedArgs)) {
        const argNode = call.namedArgs.get(k);
        if (!argNode || argNode.startIndex === undefined || argNode.endIndex === undefined) continue;
        const txt = Array.isArray(v)
          ? `[${v.map((n) => fmtScalar(n)).join(", ")}]`
          : typeof v === "number"
            ? fmtScalar(v)
            : typeof v === "boolean"
              ? String(v)
              : `"${String(v)}"`;
        replacements.push({ start: argNode.startIndex, end: argNode.endIndex, text: txt });
      }
      if (replacements.length === 0) {
        return { applied: false, updatedSource: source, error: `No matching named arguments on '${edit.featureId}'.` };
      }
      replacements.sort((a, b) => b.start - a.start);
      for (const r of replacements) {
        curSource = curSource.slice(0, r.start) + r.text + curSource.slice(r.end);
      }
      return { applied: true, updatedSource: curSource };
    }

    // 1. Try in-place parameter patching when target feature matches the edit kind
    if (targetVar?.valueNode) {
      const call = extractCallInfo(targetVar.valueNode);
      if (call) {
        if (edit.kind === "push_pull" && (call.calleeName === "extrude" || call.calleeName === "offsetFace")) {
          const argNode =
            call.calleeName === "extrude"
              ? (call.namedArgs.get("depth") ?? call.positionalArgs[1])
              : (call.namedArgs.get("distance") ?? call.positionalArgs[2]);
          if (argNode) {
            const rawDelta = edit.distance ?? 0;
            let nextVal = rawDelta;
            if (edit.isDelta !== false) {
              const cur = evaluateSimpleNumericNode(argNode, varsByName);
              if (cur !== null) nextVal = cur + rawDelta;
            }
            return patchExpressionTarget(source, varsByName, argNode, nextVal, invertFn);
          }
        }

        if (edit.kind === "push_pull" && call.calleeName === "box") {
          const n = edit.normal ?? [0, 0, 1];
          const abs = [Math.abs(n[0]), Math.abs(n[1]), Math.abs(n[2])] as const;
          const argKey = abs[0] >= abs[1] && abs[0] >= abs[2] ? "width" : abs[1] >= abs[2] ? "height" : "depth";
          const argPos = argKey === "width" ? 0 : argKey === "height" ? 1 : 2;
          const argNode = call.namedArgs.get(argKey) ?? call.positionalArgs[argPos];
          if (argNode) {
            const rawDelta = edit.distance ?? 0;
            const cur = evaluateSimpleNumericNode(argNode, varsByName);
            const nextVal = edit.isDelta !== false && cur !== null ? cur + rawDelta : rawDelta;
            return patchExpressionTarget(source, varsByName, argNode, nextVal, invertFn);
          }
        }

        if (edit.kind === "fillet_edge" && call.calleeName === "fillet") {
          const argNode = call.namedArgs.get("radius") ?? call.positionalArgs[2] ?? call.positionalArgs[1];
          if (argNode) {
            return patchExpressionTarget(source, varsByName, argNode, edit.radius ?? 2.0, invertFn);
          }
        }

        if (edit.kind === "chamfer_edge" && call.calleeName === "chamfer") {
          const argNode = call.namedArgs.get("distance") ?? call.positionalArgs[2] ?? call.positionalArgs[1];
          if (argNode) {
            return patchExpressionTarget(source, varsByName, argNode, edit.distance ?? 1.5, invertFn);
          }
        }

        if (edit.kind === "shell_face" && call.calleeName === "shell") {
          const argNode = call.namedArgs.get("thickness") ?? call.positionalArgs[1];
          if (argNode) {
            return patchExpressionTarget(source, varsByName, argNode, edit.thickness ?? 2.0, invertFn);
          }
        }
      }
    }

    // 2. Append a new sequential feature step referencing targetVar (or return expression)
    const baseRef = targetVar?.name ?? lastReturn?.valueNode?.text.trim() ?? "body";
    let newVarName: string;
    let newStmt: string;

    if (edit.kind === "commit_sketch" && edit.sketch) {
      const skSpec = edit.sketch;
      const skName = generateUniqueVarName("sketch", varsByName);
      const planeArg =
        skSpec.planeKind === "face" ? `face: "${skSpec.faceId ?? "face_0"}"` : `plane: "${skSpec.datum ?? "XY"}"`;
      const primaryLoop = skSpec.profiles.find((p) => !p.isHole) ?? skSpec.profiles[0];
      const ptsStr = primaryLoop
        ? `[${primaryLoop.points.map(([u, v]) => `[${fmtScalar(u)}, ${fmtScalar(v)}]`).join(", ")}]`
        : "[]";
      const skStmt = `let ${skName} = sketch(${planeArg}, profile: ${ptsStr});`;

      if (skSpec.operation === "extrude") {
        newVarName = generateUniqueVarName("extrude", varsByName);
        newStmt = `${skStmt}\nlet ${newVarName} = extrude(${skName}, depth: ${fmtScalar(skSpec.depth ?? 10.0)});`;
      } else if (skSpec.operation === "cut") {
        newVarName = generateUniqueVarName("cut", varsByName);
        newStmt = `${skStmt}\nlet ${newVarName} = cut(${baseRef}, ${skName}, depth: ${fmtScalar(skSpec.depth ?? 8.0)});`;
      } else if (skSpec.operation === "revolve") {
        newVarName = generateUniqueVarName("revolve", varsByName);
        newStmt = `${skStmt}\nlet ${newVarName} = revolve(${skName}, angle: ${fmtScalar(skSpec.angle ?? 360.0)});`;
      } else {
        newVarName = skName;
        newStmt = skStmt;
      }

      if (lastReturn && lastReturn.node.startIndex !== undefined) {
        const retStart = lastReturn.node.startIndex;
        const retEnd = lastReturn.node.endIndex ?? retStart;
        const retIdent = lastReturn.valueNode?.text.trim();
        const replacement =
          skSpec.operation !== "sketch_only" && (retIdent === baseRef || !varsByName.has(retIdent ?? ""))
            ? `${newStmt}\nreturn ${newVarName};`
            : `${newStmt}\n${source.slice(retStart, retEnd)}`;
        return patchCstRange(source, retStart, retEnd, replacement);
      }

      const insertPos = source.length;
      const prefix = source.length > 0 && !source.endsWith("\n") ? "\n" : "";
      return patchCstRange(source, insertPos, insertPos, `${prefix}${newStmt}\n`);
    }

    if (edit.kind === "push_pull") {
      newVarName = generateUniqueVarName("offset", varsByName);
      const face = edit.faceId ?? "face_0";
      newStmt = `let ${newVarName} = offsetFace(${baseRef}, faces: ["${face}"], distance: ${fmtScalar(edit.distance ?? 5.0)});`;
    } else if (edit.kind === "fillet_edge") {
      newVarName = generateUniqueVarName("fillet", varsByName);
      const edges = (edit.edgeIds && edit.edgeIds.length > 0 ? edit.edgeIds : ["edge_0"])
        .map((e) => `"${e}"`)
        .join(", ");
      newStmt = `let ${newVarName} = fillet(${baseRef}, edges: [${edges}], radius: ${fmtScalar(edit.radius ?? 2.0)});`;
    } else if (edit.kind === "chamfer_edge") {
      newVarName = generateUniqueVarName("chamfer", varsByName);
      const edges = (edit.edgeIds && edit.edgeIds.length > 0 ? edit.edgeIds : ["edge_0"])
        .map((e) => `"${e}"`)
        .join(", ");
      newStmt = `let ${newVarName} = chamfer(${baseRef}, edges: [${edges}], distance: ${fmtScalar(edit.distance ?? 1.5)});`;
    } else if (edit.kind === "shell_face") {
      newVarName = generateUniqueVarName("shell", varsByName);
      const face = edit.faceId ?? "face_0";
      newStmt = `let ${newVarName} = shell(${baseRef}, thickness: ${fmtScalar(edit.thickness ?? 2.0)}, openFaces: ["${face}"]);`;
    } else if ((edit.kind === "linear_pattern" || edit.kind === "circular_pattern") && edit.pattern) {
      const p = edit.pattern;
      const ax = `[${fmtScalar(p.axis[0])}, ${fmtScalar(p.axis[1])}, ${fmtScalar(p.axis[2])}]`;
      if (p.kind === "linear" || edit.kind === "linear_pattern") {
        newVarName = generateUniqueVarName("linpat", varsByName);
        newStmt = `let ${newVarName} = linearPattern(${baseRef}, axis: ${ax}, spacing: ${fmtScalar(p.spacing ?? 25.0)}, count: ${Math.max(1, Math.floor(p.count))});`;
      } else {
        newVarName = generateUniqueVarName("circpat", varsByName);
        newStmt = `let ${newVarName} = circularPattern(${baseRef}, axis: ${ax}, count: ${Math.max(1, Math.floor(p.count))}, totalAngleDeg: ${fmtScalar(p.totalAngleDeg ?? 360)});`;
      }
    } else if (edit.kind === "hole") {
      newVarName = generateUniqueVarName("hole", varsByName);
      const pos = edit.centroid ?? [0, 0, 0];
      const posStr = `[${fmtScalar(pos[0])}, ${fmtScalar(pos[1])}, ${fmtScalar(pos[2])}]`;
      newStmt = `let ${newVarName} = hole(${baseRef}, position: ${posStr}, diameter: ${fmtScalar(edit.diameter ?? 5.0)}, depth: ${fmtScalar(edit.depth ?? 10.0)}, kind: "${edit.holeKind ?? "simple"}");`;
    } else if (edit.kind === "mirror") {
      newVarName = generateUniqueVarName("mirror", varsByName);
      newStmt = `let ${newVarName} = mirror(${baseRef}, plane: "${edit.mirrorPlane ?? "YZ"}");`;
    } else if (edit.kind === "draft") {
      newVarName = generateUniqueVarName("draft", varsByName);
      newStmt = `let ${newVarName} = draft(${baseRef}, angleDeg: ${fmtScalar(edit.angleDeg ?? 3.0)});`;
    } else if (edit.kind === "mate") {
      newVarName = generateUniqueVarName("mate", varsByName);
      newStmt = `let ${newVarName} = mate(${baseRef}, "${edit.faceId ?? "face_0"}", ${edit.partnerComponent ?? baseRef}, "${edit.partnerFaceId ?? "face_0"}", kind: "${edit.mateKind ?? "fastened"}");`;
    } else if (edit.kind === "base_flange") {
      newVarName = generateUniqueVarName("flange_base", varsByName);
      newStmt = `let ${newVarName} = baseFlange(width: ${fmtScalar(edit.distance ?? 40)}, height: ${fmtScalar(edit.length ?? 30)}, thickness: ${fmtScalar(edit.thickness ?? 2)});`;
    } else if (edit.kind === "edge_flange") {
      newVarName = generateUniqueVarName("flange", varsByName);
      newStmt = `let ${newVarName} = edgeFlange(${baseRef}, side: "${edit.side ?? "north"}", length: ${fmtScalar(edit.length ?? 15)}, angleDeg: ${fmtScalar(edit.angleDeg ?? 90)}, bendRadius: ${fmtScalar(edit.bendRadius ?? 2)});`;
    } else {
      newVarName = generateUniqueVarName("defeature", varsByName);
      const face = edit.faceId ?? "face_0";
      newStmt = `let ${newVarName} = deleteFaces(${baseRef}, faces: ["${face}"]);`;
    }

    if (lastReturn && lastReturn.node.startIndex !== undefined) {
      const retStart = lastReturn.node.startIndex;
      const retEnd = lastReturn.node.endIndex ?? retStart;
      const retIdent = lastReturn.valueNode?.text.trim();
      const replacement =
        retIdent === baseRef ? `${newStmt}\nreturn ${newVarName};` : `${newStmt}\n${source.slice(retStart, retEnd)}`;
      return patchCstRange(source, retStart, retEnd, replacement);
    }

    const insertPos = source.length;
    const prefix = source.length > 0 && !source.endsWith("\n") ? "\n" : "";
    return patchCstRange(source, insertPos, insertPos, `${prefix}${newStmt}\n`);
  }
}
