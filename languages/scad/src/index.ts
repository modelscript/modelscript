// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  compileToStep,
  compileToUsd,
  compileToUsdz,
  ManifoldWorker,
  SolidKind,
  type Solid,
  type SolidSourceMetadata,
  type UsdExportOptions,
} from "@modelscript/cad";
import type { UnifiedWorkspace } from "@modelscript/runtime";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createWasmParser, type TreeSitterParser } from "../src-gen/bindings.js";
import { ScadErrorCode } from "./errors.js";
import {
  evaluateScad,
  parseScadSource,
  ScadEvaluator,
  type ScadEvaluationOptions,
  type ScadEvaluationResult,
  type ScadValue,
} from "./evaluator.js";
import { scadLanguage } from "./language.js";
import { lintScadCst, type ScadDiagnostic, type ScadLintOptions } from "./linter.js";
import { ScadPatcher, type ScadCstNode, type ScadCstTree } from "./patcher.js";

export { buildScadDiagramFromCst } from "./diagram-builder.js";
export {
  applyScadOperationOverrides,
  buildScadFeatureTreeFromCst,
  countScadFeatureNodes,
  EMPTY_SCAD_FEATURE_OVERRIDES,
  extractScadParametersFromCst,
  hasActiveScadOverrides,
  type ScadFeatureKind,
  type ScadFeatureNode,
  type ScadFeatureOverrides,
  type ScadModifierChar,
  type ScadParameterInfo,
} from "./feature-tree.js";
export * from "./indexing.js";
export * from "./interop.js";
export { evaluateScad, lintScadCst, parseScadSource, ScadErrorCode, ScadEvaluator, scadLanguage, ScadPatcher };
export type {
  ScadCstNode,
  ScadCstTree,
  ScadDiagnostic,
  ScadEvaluationOptions,
  ScadEvaluationResult,
  ScadLintOptions,
  ScadValue,
};

export interface ScadCadComponent {
  name: string;
  cad: {
    uri: string;
    position?: [number, number, number] | undefined;
    rotation?: [number, number, number] | undefined;
    scale?: [number, number, number] | undefined;
  };
  proceduralMesh: {
    vertices: number[];
    indices: number[];
    normals: number[];
    color?: [number, number, number, number] | undefined;
  };
  ports: {
    name: string;
    port: {
      feature: string;
      offsetPosition?: [number, number, number] | undefined;
    };
  }[];
  dynamicBindings: unknown[];
  sourceMetadata?: SolidSourceMetadata | undefined;
}

let cachedParser: TreeSitterParser | null = null;

function findFile(relativePaths: string[]): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  for (const rel of relativePaths) {
    const candidate = path.resolve(currentDir, rel);
    if (fs.existsSync(candidate)) return candidate;
  }
  return path.resolve(currentDir, relativePaths[0]!);
}

/**
 * Initializes or retrieves the singleton WebAssembly GLR parser for SCAD.
 */
export async function getScadParser(wasmUrlOrBytes?: Uint8Array | ArrayBuffer | string): Promise<TreeSitterParser> {
  if (cachedParser) return cachedParser;

  let wasmInput: Uint8Array | ArrayBuffer | string | undefined = wasmUrlOrBytes;
  if (!wasmInput || (typeof wasmInput !== "string" && "byteLength" in wasmInput && wasmInput.byteLength === 0)) {
    if (
      typeof fs?.readFileSync === "function" &&
      typeof import.meta?.url === "string" &&
      import.meta.url.startsWith("file:")
    ) {
      const wasmPath = findFile([
        "../parser.tables.bin",
        "../dist/parser.tables.bin",
        "../../dist/parser.tables.bin",
        "parser.tables.bin",
        "../parser.wasm",
        "../dist/parser.wasm",
        "../../dist/parser.wasm",
        "parser.wasm",
      ]);
      wasmInput = fs.readFileSync(wasmPath);
    } else {
      const serverBase = (globalThis as { serverDistBase?: string | undefined }).serverDistBase;
      wasmInput = serverBase ? `${serverBase.replace(/\/$/, "")}/scad.tables.bin` : "scad.tables.bin";
    }
  }

  const { parser } = await createWasmParser(wasmInput);
  cachedParser = parser;
  return parser;
}

/**
 * Parses and semantically lints OpenSCAD source code, returning diagnostics with narrow byte and line/column ranges.
 */
export async function lintScad(
  source: string,
  options?: ScadLintOptions | UnifiedWorkspace,
): Promise<ScadDiagnostic[]> {
  const parser = await getScadParser();
  const tree = parser.parse(source);
  if (!tree) return [];
  return lintScadCst(tree.rootNode, source, options);
}

/**
 * Parses and evaluates SCAD source code into a @modelscript/cad Solid CSG tree.
 */
export async function compileScadToSolid(source: string, options?: ScadEvaluationOptions): Promise<Solid | null> {
  const parser = await getScadParser();
  const tree = parser.parse(source);
  if (!tree) return null;
  const evaluator = new ScadEvaluator(options);
  return evaluator.evaluate(tree.rootNode);
}

function mergeDistributedMeta(
  outerMeta: SolidSourceMetadata | undefined,
  innerMeta: SolidSourceMetadata | undefined,
): SolidSourceMetadata | undefined {
  if (!outerMeta && !innerMeta) return undefined;
  return {
    ...outerMeta,
    ...innerMeta,
    color: innerMeta?.color ?? outerMeta?.color,
  };
}

function collectSelectableParts(solid: Solid, out: Solid[]): void {
  if (solid.kind === SolidKind.Union) {
    collectSelectableParts(solid.left, out);
    collectSelectableParts(solid.right, out);
    return;
  }
  if (solid.kind === SolidKind.Transform || solid.kind === SolidKind.TaggedPatch) {
    const innerParts: Solid[] = [];
    collectSelectableParts(solid.child, innerParts);
    if (innerParts.length > 1) {
      for (const childPart of innerParts) {
        out.push({
          ...solid,
          name: childPart.name || solid.name,
          child: childPart,
          sourceMetadata: mergeDistributedMeta(solid.sourceMetadata, childPart.sourceMetadata),
        });
      }
      return;
    }
  }
  out.push(solid);
}

/**
 * Evaluates SCAD source into interactive 3D `CadComponent` objects with procedural triangle meshes
 * and AST `sourceMetadata` for 3D gizmo manipulation in `CadViewerPanel`.
 */
export async function extractScadCadComponents(
  source: string,
  rootNode?: ScadCstNode | null,
  uri?: string,
  options?: ScadEvaluationOptions,
): Promise<ScadCadComponent[]> {
  let root = rootNode;
  if (!root) {
    const parser = await getScadParser();
    const tree = parser.parse(source);
    root = tree?.rootNode;
  }
  if (!root) return [];

  const evaluator = new ScadEvaluator(options);
  const topSolids = evaluator.evaluateParts(root);
  const parts: Solid[] = [];
  for (const s of topSolids) {
    collectSelectableParts(s, parts);
  }

  const components: ScadCadComponent[] = [];
  const GHOST_COLOR: [number, number, number, number] = [0.96, 0.28, 0.34, 0.38];

  const emitSolidComponent = (part: Solid, index: number, isGhost: boolean): void => {
    const mesh = ManifoldWorker.evaluateSolid(part);
    if (mesh.indices.length === 0) return;

    const meta = part.sourceMetadata ?? mesh.sourceMetadata;
    const userPos: [number, number, number] = meta?.translation
      ? [meta.translation[0], meta.translation[1], meta.translation[2]]
      : [0, 0, 0];

    // Shift vertices into the component's local frame so `<group position={userPos}>`
    // places the TransformControls gizmo at `userPos` without double-translating the mesh.
    const shiftedVerts = new Array<number>(mesh.vertices.length);
    for (let v = 0; v < mesh.vertices.length; v += 3) {
      shiftedVerts[v] = mesh.vertices[v]! - userPos[0];
      shiftedVerts[v + 1] = mesh.vertices[v + 1]! - userPos[1];
      shiftedVerts[v + 2] = mesh.vertices[v + 2]! - userPos[2];
    }

    const ports = isGhost
      ? []
      : mesh.tags.map((t, tagIdx) => {
          const rawOrigin = (t as { origin?: unknown }).origin;
          let offsetPosition: [number, number, number] = [0, 0, 0];
          if (Array.isArray(rawOrigin) && rawOrigin.length >= 3) {
            offsetPosition = [Number(rawOrigin[0]), Number(rawOrigin[1]), Number(rawOrigin[2])];
          } else if (mesh.faceTagIndices && mesh.faceTagIndices.length > 0) {
            const targetTagId = tagIdx + 1;
            let sx = 0;
            let sy = 0;
            let sz = 0;
            let count = 0;
            for (let f = 0; f < mesh.faceTagIndices.length; f++) {
              if (mesh.faceTagIndices[f] === targetTagId) {
                const i0 = mesh.indices[f * 3]! * 3;
                const i1 = mesh.indices[f * 3 + 1]! * 3;
                const i2 = mesh.indices[f * 3 + 2]! * 3;
                sx += (shiftedVerts[i0]! + shiftedVerts[i1]! + shiftedVerts[i2]!) / 3;
                sy += (shiftedVerts[i0 + 1]! + shiftedVerts[i1 + 1]! + shiftedVerts[i2 + 1]!) / 3;
                sz += (shiftedVerts[i0 + 2]! + shiftedVerts[i1 + 2]! + shiftedVerts[i2 + 2]!) / 3;
                count++;
              }
            }
            if (count > 0) {
              offsetPosition = [sx / count, sy / count, sz / count];
            }
          }
          return {
            name: t.portName,
            port: {
              feature: t.portType,
              offsetPosition,
            },
          };
        });

    const compName = isGhost ? `${part.name || "ghost"}_ghost_${index + 1}` : `${part.name || "part"}_${index + 1}`;
    const compUri = isGhost ? `scad://ghost/${compName}` : uri ? `${uri}#${compName}` : `scad://${compName}`;
    const compColor: [number, number, number, number] | undefined = isGhost
      ? [...GHOST_COLOR]
      : meta?.color
        ? [meta.color[0], meta.color[1], meta.color[2], meta.color[3]]
        : undefined;

    components.push({
      name: compName,
      cad: {
        uri: compUri,
        position: userPos,
        rotation: meta?.rotation ? [meta.rotation[0], meta.rotation[1], meta.rotation[2]] : [0, 0, 0],
        scale: meta?.scale ? [meta.scale[0], meta.scale[1], meta.scale[2]] : [1, 1, 1],
      },
      proceduralMesh: {
        vertices: shiftedVerts,
        indices: Array.from(mesh.indices),
        normals: Array.from(mesh.normals),
        color: compColor,
      },
      ports,
      dynamicBindings: [],
      sourceMetadata: isGhost ? { ...(meta ?? {}), color: [...GHOST_COLOR] } : meta,
    });
  };

  for (let i = 0; i < parts.length; i++) {
    emitSolidComponent(parts[i]!, i, false);
  }

  const ghostParts: Solid[] = [];
  for (const gs of evaluator.getGhostSolids()) {
    collectSelectableParts(gs, ghostParts);
  }
  for (let g = 0; g < ghostParts.length; g++) {
    emitSolidComponent(ghostParts[g]!, g, true);
  }

  return components;
}

/**
 * Parses and evaluates SCAD source code directly into a STEP Part 21 string.
 */
export async function compileScadToStep(source: string, options?: ScadEvaluationOptions): Promise<string> {
  const solid = await compileScadToSolid(source, options);
  if (!solid) {
    throw new Error("Failed to compile SCAD: no solid geometry generated");
  }
  return compileToStep(solid);
}

/**
 * Parses and evaluates SCAD source code directly into an OpenUSD (.usda) scene.
 */
export async function compileScadToUsd(
  source: string,
  options?: ScadEvaluationOptions & UsdExportOptions,
): Promise<string> {
  const solid = await compileScadToSolid(source, options);
  if (!solid) {
    throw new Error("Failed to compile SCAD: no solid geometry generated");
  }
  return compileToUsd(solid, options);
}

/**
 * Parses and evaluates SCAD source code directly into a 64-byte aligned USDZ package (.usdz).
 */
export async function compileScadToUsdz(
  source: string,
  options?: ScadEvaluationOptions & UsdExportOptions,
): Promise<Uint8Array> {
  const solid = await compileScadToSolid(source, options);
  if (!solid) {
    throw new Error("Failed to compile SCAD: no solid geometry generated");
  }
  return compileToUsdz(solid, options);
}

export * from "./lsp-providers.js";
export * from "./lsp-validator.js";
export * from "./ml/scad-rlvr-benchmark.js";
export * from "./step-compiler.js";
export * from "./workspace-lint.js";
