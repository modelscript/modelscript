// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/usd — Language Server Protocol (LSP) Services Integration.
 */

import { getOrLoadLanguageWasmParser } from "@modelscript/dsl";
import { createWasmParserSync } from "@modelscript/usd/wasm-parser";
import { lintUsdStage } from "./lints/index.js";
import { parseUsd } from "./parser/index.js";
import type { UsdDiagnosticTag, UsdPrim, UsdRelatedLocation, UsdStage } from "./types.js";

export interface LspPosition {
  line: number;
  character: number;
}

export interface LspRange {
  start: LspPosition;
  end: LspPosition;
}

export interface LspLocation {
  uri: string;
  range: LspRange;
}

export interface LspTextEdit {
  range: LspRange;
  newText: string;
}

export interface LspWorkspaceEdit {
  changes: Record<string, LspTextEdit[]>;
}

export enum LspSymbolKind {
  File = 1,
  Module = 2,
  Namespace = 3,
  Package = 4,
  Class = 5,
  Method = 6,
  Property = 7,
  Field = 8,
  Constructor = 9,
  Enum = 10,
  Interface = 11,
  Function = 12,
  Variable = 13,
  Constant = 14,
  String = 15,
  Number = 16,
  Boolean = 17,
  Array = 18,
  Object = 19,
  Key = 20,
  Null = 21,
  EnumMember = 22,
  Struct = 23,
  Event = 24,
  Operator = 25,
  TypeParameter = 26,
}

export enum LspCompletionItemKind {
  Text = 1,
  Method = 2,
  Function = 3,
  Constructor = 4,
  Field = 5,
  Variable = 6,
  Class = 7,
  Interface = 8,
  Module = 9,
  Property = 10,
  Unit = 11,
  Value = 12,
  Enum = 13,
  Keyword = 14,
  Snippet = 15,
  Color = 16,
  File = 17,
  Reference = 18,
  Folder = 19,
  EnumMember = 20,
  Constant = 21,
  Struct = 22,
  Event = 23,
  Operator = 24,
  TypeParameter = 25,
}

export interface LspCompletionItem {
  label: string;
  kind: LspCompletionItemKind;
  detail?: string | undefined;
  documentation?: string | undefined;
  insertText?: string | undefined;
}

export interface LspDocumentSymbol {
  name: string;
  detail?: string | undefined;
  kind: LspSymbolKind;
  range: LspRange;
  selectionRange: LspRange;
  children?: LspDocumentSymbol[] | undefined;
}

export interface LspDiagnostic {
  range: LspRange;
  severity: 1 | 2 | 3 | 4; // 1 = Error, 2 = Warning, 3 = Info, 4 = Hint
  code?: string | number | undefined;
  rule?: string | undefined;
  source?: string | undefined;
  message: string;
  tags?: UsdDiagnosticTag[] | undefined;
  relatedInformation?: UsdRelatedLocation[] | undefined;
}

export interface LspCodeAction {
  title: string;
  kind: "quickfix" | "refactor" | "source";
  diagnostics?: LspDiagnostic[] | undefined;
  isPreferred?: boolean | undefined;
  edit: LspWorkspaceEdit;
}

export interface LspHover {
  contents: {
    kind: "markdown" | "plaintext";
    value: string;
  };
  range?: LspRange | undefined;
}

export const USD_SEMANTIC_TOKEN_TYPES = [
  "keyword",
  "type",
  "class",
  "variable",
  "parameter",
  "function",
  "string",
  "number",
  "operator",
  "comment",
  "namespace",
  "enumMember",
] as const;

export const USD_SEMANTIC_TOKEN_MODIFIERS = ["declaration", "readonly"] as const;

const TOKEN_TYPE = {
  keyword: 0,
  type: 1,
  class: 2,
  variable: 3,
  parameter: 4,
  function: 5,
  string: 6,
  number: 7,
  operator: 8,
  comment: 9,
  namespace: 10,
  enumMember: 11,
} as const;

const SCHEMA_DOCS: Record<string, string> = {
  PhysicsRigidBodyAPI:
    "**UsdPhysics.PhysicsRigidBodyAPI**\n\nApplies rigid-body simulation dynamics to a prim, enabling acceleration, mass tensor, and kinematic joint constraints in physics engines.",
  PhysicsMassAPI:
    "**UsdPhysics.PhysicsMassAPI**\n\nDefines explicit mass tensor properties: scalar mass (`physics:mass`), center of mass (`physics:centerOfMass`), and principal inertia (`physics:diagonalInertia`).",
  PhysicsCollisionAPI:
    "**UsdPhysics.PhysicsCollisionAPI**\n\nFlags geometry or primitive shapes as collision representation boundaries with contact filtering.",
  PhysicsRevoluteJoint:
    "**UsdPhysics.PhysicsRevoluteJoint**\n\nA single rotational degree of freedom joint between `physics:body0` and `physics:body1` along `physics:axis` ('X', 'Y', 'Z') with angular limits.",
  PhysicsPrismaticJoint:
    "**UsdPhysics.PhysicsPrismaticJoint**\n\nA single translational degree of freedom joint between two bodies along an axis with linear displacement limits.",
  PhysicsFixedJoint:
    "**UsdPhysics.PhysicsFixedJoint**\n\nA rigid 0-DOF constraint locking the relative 6D pose of two physics bodies.",
  Mesh: "**UsdGeom.Mesh**\n\nA polygonal boundary surface representation defined by `point3f[] points`, `int[] faceVertexIndices`, and `int[] faceVertexCounts`.",
  Xform:
    "**UsdGeom.Xform**\n\nA 3D affine coordinate frame defining local transformations via `xformOp:translate`, `xformOp:orient`, or `xformOp:transform`.",
  Cube: "**UsdGeom.Cube**\n\nAn axis-aligned rectilinear cube centered at the origin with edge length `double size` (default `2.0`).",
  Sphere: "**UsdGeom.Sphere**\n\nA sphere centered at the origin with `double radius` (default `1.0`).",
  Cylinder:
    "**UsdGeom.Cylinder**\n\nA cylinder centered at the origin with `double radius`, `double height`, and alignment `uniform token axis` ('X', 'Y', or 'Z').",
  Cone: "**UsdGeom.Cone**\n\nA cone centered at the origin with `double radius`, `double height`, and alignment `uniform token axis`.",
  Capsule:
    "**UsdGeom.Capsule**\n\nA capped cylinder (hemispherical ends) with `double radius`, `double height`, and `uniform token axis`.",
  Plane:
    "**UsdGeom.Plane**\n\nA planar finite quad defined by `double width`, `double length`, and normal `uniform token axis` ('X', 'Y', or 'Z').",
  PointInstancer:
    "**UsdGeom.PointInstancer**\n\nInstantiates `rel prototypes` at per-instance `positions`, `orientations`, `scales`, and `protoIndices`.",
  Material:
    "**UsdShade.Material**\n\nMaterial container binding surface/displacement shaders via `token outputs:surface.connect` and attached to geometry via `rel material:binding`.",
  Shader:
    "**UsdShade.Shader**\n\nShader node (such as `UsdPreviewSurface`) exposing PBR inputs (`inputs:diffuseColor`, `inputs:opacity`, `inputs:metallic`, `inputs:roughness`).",
  UsdPreviewSurface:
    "**UsdShade.UsdPreviewSurface**\n\nStandard physically-based surface shader supporting `inputs:diffuseColor`, `inputs:opacity`, `inputs:metallic`, and `inputs:roughness`.",
  "material:binding":
    "**UsdShade.MaterialBindingAPI (`material:binding`)**\n\nBinds a `UsdShade.Material` prim to a geometric prim or hierarchy.",
};

const USD_KEYWORDS = [
  "def",
  "over",
  "class",
  "rel",
  "uniform",
  "custom",
  "prepend",
  "append",
  "add",
  "delete",
  "reorder",
  "variantSet",
  "variants",
  "subLayers",
  "references",
  "payload",
  "inherits",
  "specializes",
  "defaultPrim",
  "upAxis",
  "metersPerUnit",
  "timeCodesPerSecond",
  "startTimeCode",
  "endTimeCode",
  "apiSchemas",
  "kind",
  "true",
  "false",
] as const;

const USD_SCHEMA_TYPES = [
  "Xform",
  "Mesh",
  "Cube",
  "Sphere",
  "Cylinder",
  "Cone",
  "Capsule",
  "Plane",
  "PointInstancer",
  "Material",
  "Shader",
  "Scope",
  "Camera",
  "DistantLight",
  "SphereLight",
  "PhysicsRigidBodyAPI",
  "PhysicsMassAPI",
  "PhysicsCollisionAPI",
  "PhysicsRevoluteJoint",
  "PhysicsPrismaticJoint",
  "PhysicsFixedJoint",
  "PhysicsScene",
  "UsdPreviewSurface",
] as const;

const USD_XFORM_AND_PROPERTIES = [
  { label: "xformOp:translate", detail: "double3 — 3D translation vector" },
  { label: "xformOp:orient", detail: "quatf/quatd — Orientation quaternion (w, x, y, z)" },
  { label: "xformOp:rotateXYZ", detail: "float3 — Euler XYZ rotation in degrees" },
  { label: "xformOp:rotateX", detail: "float — Rotation around X axis in degrees" },
  { label: "xformOp:rotateY", detail: "float — Rotation around Y axis in degrees" },
  { label: "xformOp:rotateZ", detail: "float — Rotation around Z axis in degrees" },
  { label: "xformOp:scale", detail: "float3 — Non-uniform 3D scale factors" },
  { label: "xformOp:transform", detail: "matrix4d — Explicit 4x4 row-major affine matrix" },
  { label: "xformOpOrder", detail: "uniform token[] — Ordered list of xformOp attributes" },
  { label: "physics:mass", detail: "float — Rigid body scalar mass (kg)" },
  { label: "physics:diagonalInertia", detail: "float3 — Principal moments of inertia (Ix, Iy, Iz)" },
  { label: "physics:centerOfMass", detail: "point3f — Local center of mass offset" },
  { label: "physics:rigidBodyEnabled", detail: "bool — Enable rigid-body dynamics" },
  { label: "physics:body0", detail: "rel — First body connected by joint" },
  { label: "physics:body1", detail: "rel — Second body connected by joint" },
  { label: "physics:axis", detail: "uniform token — Joint axis ('X', 'Y', or 'Z')" },
  { label: "physics:lowerLimit", detail: "float — Minimum joint limit" },
  { label: "physics:upperLimit", detail: "float — Maximum joint limit" },
  { label: "material:binding", detail: "rel — Bound UsdShade Material target" },
  { label: "primvars:displayColor", detail: "color3f[] — Preview display RGB color" },
  { label: "inputs:diffuseColor", detail: "color3f — UsdPreviewSurface albedo color" },
  { label: "inputs:opacity", detail: "float — UsdPreviewSurface opacity [0, 1]" },
  { label: "inputs:metallic", detail: "float — UsdPreviewSurface metallic factor [0, 1]" },
  { label: "inputs:roughness", detail: "float — UsdPreviewSurface roughness factor [0, 1]" },
  { label: "outputs:surface.connect", detail: "token — Material surface shader output connection" },
  { label: "prototypes", detail: "rel — PointInstancer prototype prim targets" },
  { label: "protoIndices", detail: "int[] — PointInstancer prototype index per instance" },
  { label: "positions", detail: "point3f[] — PointInstancer instance positions" },
  { label: "orientations", detail: "quath[] — PointInstancer instance quaternions" },
  { label: "scales", detail: "float3[] — PointInstancer instance scale vectors" },
] as const;

const USD_VALUE_TYPES = new Set([
  "bool",
  "uchar",
  "int",
  "uint",
  "int64",
  "uint64",
  "half",
  "float",
  "double",
  "timecode",
  "string",
  "token",
  "asset",
  "matrix2d",
  "matrix3d",
  "matrix4d",
  "quatd",
  "quatf",
  "quath",
  "double2",
  "float2",
  "half2",
  "int2",
  "double3",
  "float3",
  "half3",
  "int3",
  "double4",
  "float4",
  "half4",
  "int4",
  "point3d",
  "point3f",
  "point3h",
  "normal3d",
  "normal3f",
  "normal3h",
  "vector3d",
  "vector3f",
  "vector3h",
  "color3d",
  "color3f",
  "color3h",
  "color4d",
  "color4f",
  "color4h",
  "texCoord2f",
  "texCoord2d",
  "texCoord2h",
]);

const USD_KEYWORD_SET = new Set<string>([
  "def",
  "over",
  "class",
  "rel",
  "uniform",
  "custom",
  "prepend",
  "append",
  "add",
  "delete",
  "reorder",
  "explicit",
  "variantSet",
  "variants",
  "true",
  "false",
  "None",
]);

const USD_SCHEMA_SET = new Set<string>(USD_SCHEMA_TYPES);

const USD_METADATA_KEYS = new Set<string>([
  "defaultPrim",
  "upAxis",
  "metersPerUnit",
  "timeCodesPerSecond",
  "startTimeCode",
  "endTimeCode",
  "subLayers",
  "customLayerData",
  "apiSchemas",
  "kind",
  "references",
  "payload",
  "inherits",
  "specializes",
  "variantSets",
]);

// ── Position / Offset Utilities ──────────────────────────────────────────────

function offsetToPosition(content: string, offset: number): LspPosition {
  const clamped = Math.max(0, Math.min(offset, content.length));
  let line = 0;
  let lineStart = 0;
  for (let i = 0; i < clamped; i++) {
    if (content.charCodeAt(i) === 10) {
      line++;
      lineStart = i + 1;
    }
  }
  return { line, character: clamped - lineStart };
}

function positionToOffset(content: string, pos: LspPosition): number {
  let line = 0;
  let i = 0;
  while (i < content.length && line < pos.line) {
    if (content.charCodeAt(i) === 10) line++;
    i++;
  }
  const lineEnd = content.indexOf("\n", i);
  const maxChar = (lineEnd === -1 ? content.length : lineEnd) - i;
  return i + Math.max(0, Math.min(pos.character, maxChar));
}

function resolveOffset(content: string, offsetOrPos: number | LspPosition): number {
  if (typeof offsetOrPos === "number") {
    return Math.max(0, Math.min(offsetOrPos, content.length));
  }
  return positionToOffset(content, offsetOrPos);
}

function rangeFromOffsets(content: string, start: number, end: number): LspRange {
  return {
    start: offsetToPosition(content, start),
    end: offsetToPosition(content, end),
  };
}

function extractAngleBracketPathAt(
  content: string,
  offset: number,
): { rawPath: string; primPath: string; propName?: string | undefined; start: number; end: number } | null {
  // Search backwards on current line for '<' without hitting '>' or '\n'
  let openIdx = -1;
  for (let i = Math.min(offset, content.length - 1); i >= 0; i--) {
    const ch = content[i]!;
    if (ch === "\n") break;
    if (ch === ">" && i < offset) break;
    if (ch === "<") {
      openIdx = i;
      break;
    }
  }
  if (openIdx === -1) return null;

  let closeIdx = -1;
  for (let i = openIdx + 1; i < content.length; i++) {
    const ch = content[i]!;
    if (ch === "\n" || ch === "<") break;
    if (ch === ">") {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx === -1 || offset > closeIdx + 1) return null;

  const rawPath = content.slice(openIdx + 1, closeIdx).trim();
  if (!rawPath) return null;
  const dotIdx = rawPath.indexOf(".");
  const primPath = dotIdx >= 0 ? rawPath.slice(0, dotIdx) : rawPath;
  const propName = dotIdx >= 0 ? rawPath.slice(dotIdx + 1) : undefined;
  return { rawPath, primPath, propName, start: openIdx, end: closeIdx + 1 };
}

function primDeclarationRange(content: string, prim: UsdPrim): LspRange {
  const lines = content.split("\n");
  const line0 = Math.max(0, (prim.range?.startLine ?? 1) - 1);
  const lineText = lines[line0] ?? "";
  const quotedDouble = `"${prim.name}"`;
  const quotedSingle = `'${prim.name}'`;
  const qIdx = lineText.indexOf(quotedDouble) >= 0 ? lineText.indexOf(quotedDouble) : lineText.indexOf(quotedSingle);
  if (qIdx >= 0) {
    return {
      start: { line: line0, character: qIdx },
      end: { line: line0, character: qIdx + prim.name.length + 2 },
    };
  }
  const col0 = Math.max(0, (prim.range?.startColumn ?? 1) - 1);
  return {
    start: { line: line0, character: col0 },
    end: { line: line0, character: Math.max(col0 + prim.name.length, lineText.length) },
  };
}

function collectAllPrims(stage: UsdStage): UsdPrim[] {
  const out: UsdPrim[] = [];
  const seen = new Set<UsdPrim>();
  const walk = (p: UsdPrim) => {
    if (seen.has(p)) return;
    seen.add(p);
    out.push(p);
    for (const c of p.children.values()) walk(c);
  };
  for (const r of stage.rootPrims) walk(r);
  if (stage.overrides) {
    for (const o of stage.overrides) walk(o);
  }
  return out;
}

function scanLineDelimiters(line: string): { leadingCloses: number; opens: number; closes: number } {
  let leadingCloses = 0;
  let seenNonClose = false;
  let opens = 0;
  let closes = 0;

  let inQuote: string | null = null;
  let inPath = false;
  let inAsset = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;

    if (inQuote) {
      if (ch === "\\" && i + 1 < line.length) {
        i++;
        continue;
      }
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (inPath) {
      if (ch === ">") inPath = false;
      continue;
    }
    if (inAsset) {
      if (ch === "@") inAsset = false;
      continue;
    }

    if (ch === "#") break; // comment starts
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      seenNonClose = true;
      continue;
    }
    if (ch === "<") {
      inPath = true;
      seenNonClose = true;
      continue;
    }
    if (ch === "@") {
      inAsset = true;
      seenNonClose = true;
      continue;
    }

    if (ch === "{" || ch === "(" || ch === "[") {
      opens++;
      seenNonClose = true;
    } else if (ch === "}" || ch === ")" || ch === "]") {
      closes++;
      if (!seenNonClose) leadingCloses++;
    } else if (ch !== " " && ch !== "\t") {
      seenNonClose = true;
    }
  }

  return { leadingCloses, opens, closes };
}

export class UsdLspService {
  /** Validates an OpenUSD document and returns language server diagnostics. */
  public validate(content: string): LspDiagnostic[] {
    const lines = content.split(/\r?\n/);
    const syntaxDiags: LspDiagnostic[] = [];
    try {
      const tree = getOrLoadLanguageWasmParser("usd", import.meta.url, createWasmParserSync).parse(content);
      if (tree?.rootNode?.hasError) {
        interface SyntaxNodeLike {
          type?: string;
          isMissing?: boolean;
          startPosition?: { row?: number; column?: number };
          endPosition?: { row?: number; column?: number };
          children?: SyntaxNodeLike[];
        }
        const collectErrors = (node: SyntaxNodeLike | null | undefined) => {
          if (!node || syntaxDiags.length >= 20) return;
          if (node.type === "ERROR" || node.isMissing) {
            const startLine = node.startPosition?.row ?? 0;
            const startChar = node.startPosition?.column ?? 0;
            const endLine = node.endPosition?.row ?? startLine;
            let endChar = node.endPosition?.column ?? startChar + 1;
            if (endLine === startLine && endChar <= startChar) {
              endChar = Math.max(startChar + 1, (lines[startLine] ?? "").trimEnd().length);
            }
            syntaxDiags.push({
              range: {
                start: { line: startLine, character: startChar },
                end: { line: endLine, character: endChar },
              },
              severity: 1,
              code: "USD1001",
              rule: "usd-parse-error",
              source: "modelscript-usd",
              message: node.isMissing ? `Missing expected token '${node.type}'.` : "OpenUSD syntax error.",
            });
            return;
          }
          const children = node.children ?? [];
          for (let i = 0; i < children.length; i++) collectErrors(children[i]);
        };
        collectErrors(tree.rootNode);
      }
    } catch {
      // Fall back cleanly if WASM parser is unavailable
    }
    const stage = parseUsd(content);
    const diags = lintUsdStage(stage);

    const mapped: LspDiagnostic[] = diags.map((d) => {
      const line0 = Math.max(0, d.range.startLine - 1);
      const col0 = Math.max(0, d.range.startColumn - 1);
      const endLine0 = Math.max(line0, d.range.endLine - 1);
      let endCol0 = Math.max(0, d.range.endColumn - 1);
      if (endLine0 === line0 && endCol0 <= col0) {
        endCol0 = Math.max(col0 + 1, (lines[line0] ?? "").trimEnd().length);
      }

      return {
        range: {
          start: { line: line0, character: col0 },
          end: { line: endLine0, character: endCol0 },
        },
        severity: d.severity === "error" ? 1 : d.severity === "warning" ? 2 : 3,
        code: d.code,
        ...(d.rule ? { rule: d.rule } : {}),
        source: "modelscript-usd",
        message: d.message,
        ...(d.tags ? { tags: d.tags } : {}),
        ...(d.relatedInformation ? { relatedInformation: d.relatedInformation } : {}),
      };
    });
    const hasParserError = mapped.some((d) => d.code === "USD1001");
    // Only surface WASM CST syntax fallback when the primary `.usda` parser found no prims and reported no errors.
    return hasParserError || stage.rootPrims.length > 0 ? mapped : [...syntaxDiags, ...mapped];
  }

  /** Extracts document symbol hierarchy for outline view. */
  public getDocumentSymbols(content: string): LspDocumentSymbol[] {
    const stage = parseUsd(content);

    function buildPrimSymbol(prim: UsdPrim): LspDocumentSymbol {
      const line0 = Math.max(0, (prim.range?.startLine ?? 1) - 1);
      const col0 = Math.max(0, (prim.range?.startColumn ?? 1) - 1);
      const endLine0 = Math.max(0, (prim.range?.endLine ?? 1) - 1);
      const endCol0 = Math.max(0, (prim.range?.endColumn ?? 1) - 1);

      const r: LspRange = {
        start: { line: line0, character: col0 },
        end: { line: endLine0, character: endCol0 },
      };

      const children: LspDocumentSymbol[] = [];
      for (const child of prim.children.values()) {
        children.push(buildPrimSymbol(child));
      }

      // Attributes as fields
      for (const attr of prim.attributes.values()) {
        const aLine = Math.max(0, (attr.range?.startLine ?? 1) - 1);
        const aCol = Math.max(0, (attr.range?.startColumn ?? 1) - 1);
        children.push({
          name: attr.name,
          detail: attr.type,
          kind: LspSymbolKind.Field,
          range: { start: { line: aLine, character: aCol }, end: { line: aLine, character: aCol + attr.name.length } },
          selectionRange: {
            start: { line: aLine, character: aCol },
            end: { line: aLine, character: aCol + attr.name.length },
          },
        });
      }

      let kind = LspSymbolKind.Object;
      if (
        prim.typeName === "Mesh" ||
        prim.typeName === "Cube" ||
        prim.typeName === "Cylinder" ||
        prim.typeName === "Sphere" ||
        prim.typeName === "Cone" ||
        prim.typeName === "Capsule" ||
        prim.typeName === "Plane"
      )
        kind = LspSymbolKind.Struct;
      else if (prim.typeName.includes("Joint")) kind = LspSymbolKind.Operator;
      else if (prim.typeName === "Xform") kind = LspSymbolKind.Namespace;
      else if (prim.typeName === "Material" || prim.typeName === "Shader") kind = LspSymbolKind.Interface;

      return {
        name: prim.name,
        detail: `${prim.typeName || prim.specifier}${prim.apiSchemas.length > 0 ? ` (${prim.apiSchemas.join(", ")})` : ""}`,
        kind,
        range: r,
        selectionRange: r,
        children: children.length > 0 ? children : undefined,
      };
    }

    return stage.rootPrims.map(buildPrimSymbol);
  }

  /** Provides hover documentation for OpenUSD schemas and prim properties. */
  public getHover(content: string, position: LspPosition): LspHover | null {
    const lines = content.split("\n");
    const lineText = lines[position.line] ?? "";

    // Prefer token under cursor first, then fall back to line match
    const offset = positionToOffset(content, position);
    const pathHit = extractAngleBracketPathAt(content, offset);
    if (pathHit) {
      const stage = parseUsd(content);
      const target = stage.prims.get(pathHit.primPath);
      if (target) {
        const schemaNote = target.apiSchemas.length > 0 ? ` (${target.apiSchemas.join(", ")})` : "";
        return {
          contents: {
            kind: "markdown",
            value: `**${target.specifier} ${target.typeName || "Prim"} \`${target.path}\`**${schemaNote}`,
          },
          range: rangeFromOffsets(content, pathHit.start, pathHit.end),
        };
      }
    }

    for (const [key, doc] of Object.entries(SCHEMA_DOCS)) {
      if (lineText.includes(key)) {
        return {
          contents: {
            kind: "markdown",
            value: doc,
          },
        };
      }
    }

    if (lineText.includes("xformOp:")) {
      return {
        contents: {
          kind: "markdown",
          value:
            "**UsdGeom.XformOp**\n\nComponent affine transformation operation. Can be authored as static values or `.timeSamples` curves.",
        },
      };
    }

    return null;
  }

  /** Context-aware OpenUSD code completions: keywords, schemas, xformOp:*, and </Prim/Path> targets. */
  public getCompletions(content: string, offsetOrPos: number | LspPosition): LspCompletionItem[] {
    const offset = resolveOffset(content, offsetOrPos);
    const lineStart = content.lastIndexOf("\n", Math.max(0, offset - 1)) + 1;
    const beforeCursorOnLine = content.slice(lineStart, offset);

    // 1. Inside an open `<...>` path reference: complete existing prim paths
    const lastOpenAngle = beforeCursorOnLine.lastIndexOf("<");
    const lastCloseAngle = beforeCursorOnLine.lastIndexOf(">");
    if (lastOpenAngle >= 0 && lastOpenAngle > lastCloseAngle) {
      const pathPrefix = beforeCursorOnLine.slice(lastOpenAngle + 1).trim();
      const stage = parseUsd(content);
      const items: LspCompletionItem[] = [];
      for (const [path, prim] of stage.prims.entries()) {
        if (!pathPrefix || path.toLowerCase().startsWith(pathPrefix.toLowerCase())) {
          items.push({
            label: path,
            kind: LspCompletionItemKind.Reference,
            detail: `${prim.specifier} ${prim.typeName || "Prim"}`,
            documentation: prim.apiSchemas.length > 0 ? `API Schemas: ${prim.apiSchemas.join(", ")}` : undefined,
            insertText: path,
          });
        }
      }
      return items;
    }

    // 2. General identifier prefix completion (keywords, schema types, xformOp:*, properties)
    const prefixMatch = /[A-Za-z0-9_:-]*$/.exec(beforeCursorOnLine);
    const prefix = (prefixMatch?.[0] ?? "").toLowerCase();

    const candidates: LspCompletionItem[] = [];

    for (const kw of USD_KEYWORDS) {
      candidates.push({
        label: kw,
        kind: LspCompletionItemKind.Keyword,
        detail: "OpenUSD keyword",
      });
    }

    for (const schema of USD_SCHEMA_TYPES) {
      candidates.push({
        label: schema,
        kind: LspCompletionItemKind.Class,
        detail: "OpenUSD schema",
        documentation: SCHEMA_DOCS[schema],
      });
    }

    for (const prop of USD_XFORM_AND_PROPERTIES) {
      candidates.push({
        label: prop.label,
        kind: LspCompletionItemKind.Property,
        detail: prop.detail,
      });
    }

    if (!prefix) return candidates;
    return candidates.filter((item) => item.label.toLowerCase().includes(prefix));
  }

  /** Resolves `</Prim/Path>` relationship targets (or defaultPrim) to their prim declaration location. */
  public getDefinition(
    content: string,
    offsetOrPos: number | LspPosition,
    uri = "file:///stage.usda",
  ): LspLocation | null {
    const offset = resolveOffset(content, offsetOrPos);
    const stage = parseUsd(content);

    // 1. Check `<...>` path reference at cursor
    const pathHit = extractAngleBracketPathAt(content, offset);
    if (pathHit) {
      const targetPrim = stage.prims.get(pathHit.primPath);
      if (!targetPrim) return null;

      if (pathHit.propName) {
        const attr = targetPrim.attributes.get(pathHit.propName);
        if (attr?.range) {
          const aLine = Math.max(0, attr.range.startLine - 1);
          const aCol = Math.max(0, attr.range.startColumn - 1);
          return {
            uri,
            range: {
              start: { line: aLine, character: aCol },
              end: { line: aLine, character: aCol + attr.name.length },
            },
          };
        }
        const rel = targetPrim.relationships.get(pathHit.propName);
        if (rel?.range) {
          const rLine = Math.max(0, rel.range.startLine - 1);
          const rCol = Math.max(0, rel.range.startColumn - 1);
          return {
            uri,
            range: {
              start: { line: rLine, character: rCol },
              end: { line: rLine, character: rCol + rel.name.length },
            },
          };
        }
      }

      return {
        uri,
        range: primDeclarationRange(content, targetPrim),
      };
    }

    // 2. Check `defaultPrim = "PrimName"`
    const lineStart = content.lastIndexOf("\n", Math.max(0, offset - 1)) + 1;
    const lineEnd = content.indexOf("\n", offset);
    const lineText = content.slice(lineStart, lineEnd === -1 ? content.length : lineEnd);
    const defPrimMatch = /defaultPrim\s*=\s*["']([^"']+)["']/.exec(lineText);
    if (defPrimMatch?.[1]) {
      const target = stage.prims.get(`/${defPrimMatch[1]}`);
      if (target) {
        return { uri, range: primDeclarationRange(content, target) };
      }
    }

    return null;
  }

  /** Finds all references to the prim path under cursor across the stage document. */
  public getReferences(content: string, offsetOrPos: number | LspPosition, uri = "file:///stage.usda"): LspLocation[] {
    const offset = resolveOffset(content, offsetOrPos);
    const stage = parseUsd(content);
    const allPrims = collectAllPrims(stage);

    let targetPath: string | null = null;

    // 1. Cursor inside `<...>`
    const pathHit = extractAngleBracketPathAt(content, offset);
    if (pathHit) {
      targetPath = pathHit.primPath;
    }

    // 2. Cursor on a prim declaration line
    if (!targetPath) {
      const pos = offsetToPosition(content, offset);
      const line1 = pos.line + 1;
      const declPrim = allPrims.find((p) => p.range && p.range.startLine === line1);
      if (declPrim) {
        targetPath = declPrim.path;
      }
    }

    // 3. Cursor on `defaultPrim = "Name"`
    if (!targetPath) {
      const lineStart = content.lastIndexOf("\n", Math.max(0, offset - 1)) + 1;
      const lineEnd = content.indexOf("\n", offset);
      const lineText = content.slice(lineStart, lineEnd === -1 ? content.length : lineEnd);
      const defPrimMatch = /defaultPrim\s*=\s*["']([^"']+)["']/.exec(lineText);
      if (defPrimMatch?.[1]) {
        targetPath = `/${defPrimMatch[1]}`;
      }
    }

    if (!targetPath) return [];

    const locations: LspLocation[] = [];
    const seen = new Set<string>();
    const pushRange = (range: LspRange) => {
      const key = `${range.start.line}:${range.start.character}:${range.end.line}:${range.end.character}`;
      if (!seen.has(key)) {
        seen.add(key);
        locations.push({ uri, range });
      }
    };

    // a) All prim declarations matching targetPath (def, over, class)
    for (const prim of allPrims) {
      if (prim.path === targetPath) {
        pushRange(primDeclarationRange(content, prim));
      }
    }

    // b) All `<...>` path references targeting targetPath (or `<targetPath.prop>`)
    const angleRe = /<([^>]+)>/g;
    let m: RegExpExecArray | null;
    while ((m = angleRe.exec(content)) !== null) {
      const inner = m[1]!.trim();
      const dotIdx = inner.indexOf(".");
      const refPrimPath = dotIdx >= 0 ? inner.slice(0, dotIdx) : inner;
      if (refPrimPath === targetPath) {
        pushRange(rangeFromOffsets(content, m.index, m.index + m[0].length));
      }
    }

    // c) `defaultPrim = "RootName"` if targetPath is a root prim
    if (/^\/[^/]+$/.test(targetPath)) {
      const rootName = targetPath.slice(1);
      const defRe = new RegExp(`defaultPrim\\s*=\\s*(["']${rootName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["'])`, "g");
      let dm: RegExpExecArray | null;
      while ((dm = defRe.exec(content)) !== null) {
        const valStart = dm.index + dm[0].indexOf(dm[1]!);
        pushRange(rangeFromOffsets(content, valStart, valStart + dm[1]!.length));
      }
    }

    locations.sort((a, b) =>
      a.range.start.line !== b.range.start.line
        ? a.range.start.line - b.range.start.line
        : a.range.start.character - b.range.start.character,
    );

    return locations;
  }

  /** Clean 4-space indentation formatter for ASCII OpenUSD (`.usda`) documents. */
  public formatDocument(content: string): string {
    if (!content || !content.trim()) return "";

    const rawLines = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
    const out: string[] = [];
    let indentLevel = 0;
    let prevWasBlank = false;

    for (const rawLine of rawLines) {
      const trimmed = rawLine.trim();

      if (trimmed.length === 0) {
        if (out.length > 0 && !prevWasBlank) {
          out.push("");
          prevWasBlank = true;
        }
        continue;
      }

      prevWasBlank = false;

      if (trimmed.startsWith("#usda")) {
        out.push(trimmed);
        indentLevel = 0;
        continue;
      }

      const { leadingCloses, opens, closes } = scanLineDelimiters(trimmed);
      const lineIndent = Math.max(0, indentLevel - leadingCloses);
      out.push(`${"    ".repeat(lineIndent)}${trimmed}`);
      indentLevel = Math.max(0, indentLevel + opens - closes);
    }

    while (out.length > 0 && out[out.length - 1] === "") {
      out.pop();
    }

    return out.length > 0 ? `${out.join("\n")}\n` : "";
  }

  /** Generates quickfix code actions for USD1003, USD1004, and USD1006 diagnostics. */
  public getCodeActions(content: string, diagnostics: LspDiagnostic[], uri = "file:///stage.usda"): LspCodeAction[] {
    if (!Array.isArray(diagnostics) || diagnostics.length === 0) return [];

    const actions: LspCodeAction[] = [];
    const seenKeys = new Set<string>();
    const lines = content.split("\n");

    const addAction = (key: string, action: LspCodeAction) => {
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        actions.push(action);
      }
    };

    const getDiagLine0 = (diag: LspDiagnostic, fallback: number): number => {
      if (typeof diag?.range?.start?.line === "number") {
        return diag.range.start.line;
      }
      const rangeObj = diag?.range as (LspRange & { startLine?: number }) | undefined;
      if (typeof rangeObj?.startLine === "number") {
        return Math.max(0, rangeObj.startLine - 1);
      }
      return fallback;
    };

    for (const diag of diagnostics) {
      const code = String(diag?.code ?? "");

      // USD1003: Invalid stage upAxis -> "Z"
      if (code === "USD1003") {
        const match = /upAxis\s*=\s*(["'][^"']*["']|[A-Za-z_][A-Za-z0-9_]*)/.exec(content);
        if (match && match[1]) {
          const valStart = match.index + match[0].indexOf(match[1]);
          const valEnd = valStart + match[1].length;
          const editRange = rangeFromOffsets(content, valStart, valEnd);
          addAction(`USD1003:Z:${valStart}`, {
            title: 'Change stage upAxis to "Z"',
            kind: "quickfix",
            diagnostics: [diag],
            isPreferred: true,
            edit: {
              changes: {
                [uri]: [{ range: editRange, newText: '"Z"' }],
              },
            },
          });
          addAction(`USD1003:Y:${valStart}`, {
            title: 'Change stage upAxis to "Y"',
            kind: "quickfix",
            diagnostics: [diag],
            edit: {
              changes: {
                [uri]: [{ range: editRange, newText: '"Y"' }],
              },
            },
          });
        }
        continue;
      }

      // USD1004: Non-positive / negative mass -> 1.0
      if (code === "USD1004") {
        const diagLine0 = getDiagLine0(diag, -1);

        const searchLines =
          diagLine0 >= 0 && diagLine0 < lines.length
            ? [diagLine0, ...lines.map((_, idx) => idx).filter((idx) => idx !== diagLine0)]
            : lines.map((_, idx) => idx);

        for (const lineIdx of searchLines) {
          const lineText = lines[lineIdx] ?? "";
          const m = /physics:mass\s*=\s*([-+]?[0-9]*\.?[0-9]+(?:[eE][-+]?[0-9]+)?)/.exec(lineText);
          if (m && m[1]) {
            const numVal = Number(m[1]);
            if (Number.isFinite(numVal) && numVal <= 0) {
              const colStart = m.index + m[0].indexOf(m[1]);
              const colEnd = colStart + m[1].length;
              addAction(`USD1004:${lineIdx}:${colStart}`, {
                title: "Set physics:mass to 1.0",
                kind: "quickfix",
                diagnostics: [diag],
                isPreferred: true,
                edit: {
                  changes: {
                    [uri]: [
                      {
                        range: {
                          start: { line: lineIdx, character: colStart },
                          end: { line: lineIdx, character: colEnd },
                        },
                        newText: "1.0",
                      },
                    ],
                  },
                },
              });
              break;
            }
          }
        }
        continue;
      }

      // USD1006: Inverted joint limits -> swap lowerLimit and upperLimit
      if (code === "USD1006") {
        const diagLine0 = getDiagLine0(diag, 0);

        // Locate enclosing joint prim span to swap limits strictly within that joint
        const stage = parseUsd(content);
        const allPrims = collectAllPrims(stage);
        let spanStart = 0;
        let spanEnd = content.length;
        for (const prim of allPrims) {
          if (prim.typeName.startsWith("Physics") && prim.typeName.includes("Joint") && prim.range) {
            const pStart = Math.max(0, prim.range.startLine - 1);
            const pEnd = Math.max(pStart, prim.range.endLine - 1);
            if (diagLine0 >= pStart && diagLine0 <= pEnd) {
              spanStart = prim.range.startOffset ?? positionToOffset(content, { line: pStart, character: 0 });
              spanEnd = prim.range.endOffset ?? content.length;
              break;
            }
          }
        }

        const slice = content.slice(spanStart, spanEnd);
        const lowerMatch = /physics:lowerLimit\s*=\s*([-+]?[0-9]*\.?[0-9]+(?:[eE][-+]?[0-9]+)?)/.exec(slice);
        const upperMatch = /physics:upperLimit\s*=\s*([-+]?[0-9]*\.?[0-9]+(?:[eE][-+]?[0-9]+)?)/.exec(slice);

        if (lowerMatch?.[1] && upperMatch?.[1]) {
          const lowerStart = spanStart + lowerMatch.index + lowerMatch[0].indexOf(lowerMatch[1]);
          const lowerEnd = lowerStart + lowerMatch[1].length;
          const upperStart = spanStart + upperMatch.index + upperMatch[0].indexOf(upperMatch[1]);
          const upperEnd = upperStart + upperMatch[1].length;

          addAction(`USD1006:${lowerStart}:${upperStart}`, {
            title: "Swap physics:lowerLimit and physics:upperLimit",
            kind: "quickfix",
            diagnostics: [diag],
            isPreferred: true,
            edit: {
              changes: {
                [uri]: [
                  { range: rangeFromOffsets(content, lowerStart, lowerEnd), newText: upperMatch[1] },
                  { range: rangeFromOffsets(content, upperStart, upperEnd), newText: lowerMatch[1] },
                ],
              },
            },
          });
        }
      }
    }

    return actions;
  }

  /** Computes LSP delta-encoded semantic tokens (`[deltaLine, deltaChar, len, type, mod, ...]`). */
  public computeSemanticTokens(content: string): number[] {
    if (!content) return [];

    const data: number[] = [];
    const lines = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");

    let prevLine = 0;
    let prevChar = 0;

    const pushToken = (line: number, char: number, length: number, typeIdx: number, modBits = 0) => {
      if (length <= 0) return;
      const deltaLine = line - prevLine;
      const deltaChar = deltaLine === 0 ? char - prevChar : char;
      data.push(deltaLine, deltaChar, length, typeIdx, modBits);
      prevLine = line;
      prevChar = char;
    };

    for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
      const line = lines[lineIdx]!;
      let i = 0;
      const n = line.length;

      while (i < n) {
        const ch = line[i]!;

        // Whitespace
        if (ch === " " || ch === "\t") {
          i++;
          continue;
        }

        // Line comment (`#...` including `#usda 1.0`)
        if (ch === "#") {
          pushToken(lineIdx, i, n - i, TOKEN_TYPE.comment);
          break;
        }

        // String literal ("..." or '...')
        if (ch === '"' || ch === "'") {
          const quote = ch;
          const start = i;
          i++;
          while (i < n && line[i] !== quote) {
            if (line[i] === "\\" && i + 1 < n) i++;
            i++;
          }
          if (i < n && line[i] === quote) i++;
          pushToken(lineIdx, start, i - start, TOKEN_TYPE.string);
          continue;
        }

        // Asset path (`@...@`)
        if (ch === "@") {
          const start = i;
          i++;
          while (i < n && line[i] !== "@") i++;
          if (i < n && line[i] === "@") i++;
          pushToken(lineIdx, start, i - start, TOKEN_TYPE.string);
          continue;
        }

        // Prim/property path reference (`</...>`)
        if (ch === "<") {
          const start = i;
          i++;
          while (i < n && line[i] !== ">") i++;
          if (i < n && line[i] === ">") i++;
          pushToken(lineIdx, start, i - start, TOKEN_TYPE.namespace);
          continue;
        }

        // Number literal
        if (/[0-9]/.test(ch) || ((ch === "-" || ch === "+") && i + 1 < n && /[0-9.]/.test(line[i + 1]!))) {
          const start = i;
          if (ch === "-" || ch === "+") i++;
          while (i < n && /[0-9.]/.test(line[i]!)) i++;
          if (i < n && (line[i] === "e" || line[i] === "E")) {
            i++;
            if (i < n && (line[i] === "+" || line[i] === "-")) i++;
            while (i < n && /[0-9]/.test(line[i]!)) i++;
          }
          pushToken(lineIdx, start, i - start, TOKEN_TYPE.number);
          continue;
        }

        // Operator `=`
        if (ch === "=") {
          pushToken(lineIdx, i, 1, TOKEN_TYPE.operator);
          i++;
          continue;
        }

        // Identifier / keyword / schema / value type / namespaced attribute
        if (/[A-Za-z_]/.test(ch)) {
          const start = i;
          while (i < n) {
            const c = line[i]!;
            if (/[A-Za-z0-9_.]/.test(c)) {
              i++;
            } else if (c === ":" && i + 1 < n && /[A-Za-z0-9_]/.test(line[i + 1]!)) {
              i++;
            } else if (c === "[" && i + 1 < n && line[i + 1] === "]") {
              i += 2;
            } else {
              break;
            }
          }
          const word = line.slice(start, i);
          const baseType = word.endsWith("[]") ? word.slice(0, -2) : word;

          if (USD_KEYWORD_SET.has(word)) {
            pushToken(lineIdx, start, word.length, TOKEN_TYPE.keyword);
          } else if (USD_SCHEMA_SET.has(word)) {
            pushToken(lineIdx, start, word.length, TOKEN_TYPE.class);
          } else if (USD_VALUE_TYPES.has(baseType)) {
            pushToken(lineIdx, start, word.length, TOKEN_TYPE.type);
          } else if (USD_METADATA_KEYS.has(word)) {
            pushToken(lineIdx, start, word.length, TOKEN_TYPE.parameter);
          } else if (word.startsWith("inputs:") || word.startsWith("outputs:")) {
            pushToken(lineIdx, start, word.length, TOKEN_TYPE.parameter);
          } else {
            pushToken(lineIdx, start, word.length, TOKEN_TYPE.variable);
          }
          continue;
        }

        i++;
      }
    }

    return data;
  }
}

// ── Standalone Exported LSP Helpers ──────────────────────────────────────────

const defaultUsdLspService = new UsdLspService();

export function validateUsd(content: string): LspDiagnostic[] {
  return defaultUsdLspService.validate(content);
}

export function getUsdDocumentSymbols(content: string): LspDocumentSymbol[] {
  return defaultUsdLspService.getDocumentSymbols(content);
}

export function getUsdHover(content: string, position: LspPosition): LspHover | null {
  return defaultUsdLspService.getHover(content, position);
}

export function getUsdCompletions(content: string, offset: number | LspPosition): LspCompletionItem[] {
  return defaultUsdLspService.getCompletions(content, offset);
}

export function getUsdDefinition(content: string, offset: number | LspPosition, uri?: string): LspLocation | null {
  return defaultUsdLspService.getDefinition(content, offset, uri);
}

export function getUsdReferences(content: string, offset: number | LspPosition, uri?: string): LspLocation[] {
  return defaultUsdLspService.getReferences(content, offset, uri);
}

export function formatUsdDocument(content: string): string {
  return defaultUsdLspService.formatDocument(content);
}

export function getUsdCodeActions(content: string, diagnostics: LspDiagnostic[], uri?: string): LspCodeAction[] {
  return defaultUsdLspService.getCodeActions(content, diagnostics, uri);
}

export function computeUsdSemanticTokens(content: string): number[] {
  return defaultUsdLspService.computeSemanticTokens(content);
}
