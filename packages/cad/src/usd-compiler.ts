// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — OpenUSD (Universal Scene Description) & USDZ Compiler.
 *
 * Compiles {@link Solid} CSG geometry trees, watertight {@link ManifoldSurfaceMesh} meshes,
 * and multi-part {@link Assembly} hierarchies directly into:
 *  1. ASCII OpenUSD scenes (.usda) compliant with the Alliance for OpenUSD (AOUSD) specification.
 *  2. Standalone, zero-dependency, 64-byte aligned uncompressed USDZ packages (.usdz)
 *     for Apple Vision Pro / iOS AR Quick Look, NVIDIA Omniverse, and WebGL/WebXR viewers.
 */

import { ManifoldWorker } from "./manifold-worker.js";
import type { Assembly, Mat4, Solid } from "./types.js";
import { SolidKind } from "./types.js";
import { computeCrc32 } from "./utils/crc32.js";
import { createUsdzArchive } from "./utils/zip.js";

export { computeCrc32, createUsdzArchive };

// ── Public Types & Interfaces ────────────────────────────────────────────────

export interface UsdExportOptions {
  /** Name of the stage / default prim (default: "Root"). */
  stageName?: string | undefined;
  /** Coordinate up-axis: "Z" (engineering standard) or "Y" (graphics standard). Default: "Z". */
  upAxis?: "Y" | "Z" | undefined;
  /** Linear unit in meters. Default: 1.0 (meters). For millimeters, use 0.001. */
  metersPerUnit?: number | undefined;
  /** Authoring tool metadata string. Default: "ModelScript OpenUSD Compiler". */
  authoringTool?: string | undefined;
  /** Frames per second for time-sampled animations. Default: 60. */
  timeCodesPerSecond?: number | undefined;
  /** Start timecode for animation timeline. Default: 0. */
  startTimeCode?: number | undefined;
  /** End timecode for animation timeline. Default: 0. */
  endTimeCode?: number | undefined;
  /** Whether to serialize outward vertex normals. Default: true. */
  includeNormals?: boolean | undefined;
  /** Whether to serialize diffuse display colors. Default: true. */
  includeColors?: boolean | undefined;
}

// ── Number & Token Formatting Helpers ────────────────────────────────────────

function fmt(n: number): string {
  if (Object.is(n, -0)) return "0.0";
  if (Number.isInteger(n)) return `${n}.0`;
  const s = n.toFixed(6).replace(/\.?0+$/, "");
  return s.includes(".") ? s : `${s}.0`;
}

export function sanitizeUsdIdentifier(name: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9_]/g, "_");
  if (!cleaned || /^[0-9]/.test(cleaned)) {
    return `prim_${cleaned}`;
  }
  return cleaned;
}

// ── OpenUSD USDA Serializers ─────────────────────────────────────────────────

/**
 * Serializes a triangulated vertex/index buffer into an OpenUSD `UsdGeomMesh` prim block.
 */
export function formatUsdGeomMesh(
  meshName: string,
  vertices: Float32Array | number[],
  indices: Uint32Array | number[],
  normals?: Float32Array | number[] | undefined,
  color?: [number, number, number] | [number, number, number, number] | undefined,
  indent = "    ",
): string {
  const safeName = sanitizeUsdIdentifier(meshName);
  const numTriangles = Math.floor(indices.length / 3);
  const lines: string[] = [];

  lines.push(`${indent}def Mesh "${safeName}"`);
  lines.push(`${indent}{`);

  // 1. Face vertex counts (all 3 for triangulated meshes)
  const faceCounts = new Array(numTriangles).fill(3).join(", ");
  lines.push(`${indent}    int[] faceVertexCounts = [${faceCounts}]`);

  // 2. Face vertex indices
  const indexChunks: string[] = [];
  for (let i = 0; i < indices.length; i += 3) {
    indexChunks.push(`${indices[i]}, ${indices[i + 1]}, ${indices[i + 2]}`);
  }
  lines.push(`${indent}    int[] faceVertexIndices = [${indexChunks.join(", ")}]`);

  // 3. Vertex positions (points)
  const pointChunks: string[] = [];
  const numVertices = Math.floor(vertices.length / 3);
  for (let i = 0; i < numVertices; i++) {
    const x = vertices[i * 3] ?? 0;
    const y = vertices[i * 3 + 1] ?? 0;
    const z = vertices[i * 3 + 2] ?? 0;
    pointChunks.push(`(${fmt(x)}, ${fmt(y)}, ${fmt(z)})`);
  }
  lines.push(`${indent}    point3f[] points = [${pointChunks.join(", ")}]`);

  // 4. Vertex outward unit normals
  if (normals && normals.length >= vertices.length) {
    const normalChunks: string[] = [];
    for (let i = 0; i < numVertices; i++) {
      const nx = normals[i * 3] ?? 0;
      const ny = normals[i * 3 + 1] ?? 0;
      const nz = normals[i * 3 + 2] ?? 0;
      normalChunks.push(`(${fmt(nx)}, ${fmt(ny)}, ${fmt(nz)})`);
    }
    lines.push(`${indent}    normal3f[] normals = [${normalChunks.join(", ")}] (`);
    lines.push(`${indent}        interpolation = "vertex"`);
    lines.push(`${indent}    )`);
  }

  // 5. Subdivision scheme = "none" (rigid polygon boundary representation)
  lines.push(`${indent}    uniform token subdivisionScheme = "none"`);

  // 6. Diffuse display color
  if (color) {
    const r = color[0] ?? 0.8;
    const g = color[1] ?? 0.8;
    const b = color[2] ?? 0.8;
    lines.push(`${indent}    color3f[] primvars:displayColor = [(${fmt(r)}, ${fmt(g)}, ${fmt(b)})]`);
  }

  lines.push(`${indent}}`);
  return lines.join("\n");
}

/**
 * Compiles a 4×4 affine transformation matrix into an OpenUSD `xformOp:transform` matrix.
 * Note: ModelScript `Mat4` is column-major; OpenUSD `matrix4d` expects row tuples `(row0, row1, row2, row3)`.
 */
export function formatUsdMatrix4d(m: Mat4, indent = "    "): string {
  // m is column-major:
  // col 0: m[0], m[1], m[2], m[3]
  // col 1: m[4], m[5], m[6], m[7]
  // col 2: m[8], m[9], m[10], m[11]
  // col 3: m[12], m[13], m[14], m[15]
  const r0 = `(${fmt(m[0])}, ${fmt(m[1])}, ${fmt(m[2])}, ${fmt(m[3])})`;
  const r1 = `(${fmt(m[4])}, ${fmt(m[5])}, ${fmt(m[6])}, ${fmt(m[7])})`;
  const r2 = `(${fmt(m[8])}, ${fmt(m[9])}, ${fmt(m[10])}, ${fmt(m[11])})`;
  const r3 = `(${fmt(m[12])}, ${fmt(m[13])}, ${fmt(m[14])}, ${fmt(m[15])})`;

  return [
    `${indent}matrix4d xformOp:transform = ( ${r0}, ${r1}, ${r2}, ${r3} )`,
    `${indent}uniform token[] xformOpOrder = ["xformOp:transform"]`,
  ].join("\n");
}

/**
 * Compiles a single {@link Solid} CSG tree into a complete OpenUSD (.usda) scene.
 */
export function compileToUsd(solid: Solid, options?: UsdExportOptions): string {
  const stageName = sanitizeUsdIdentifier(options?.stageName ?? "Model");
  const upAxis = options?.upAxis ?? "Z";
  const metersPerUnit = options?.metersPerUnit ?? 1.0;
  const authoringTool = options?.authoringTool ?? "ModelScript OpenUSD Compiler";

  // Synthesize watertight manifold triangular mesh
  const mesh = ManifoldWorker.evaluateSolid(solid);

  const lines: string[] = [
    `#usda 1.0`,
    `(`,
    `    defaultPrim = "${stageName}"`,
    `    metersPerUnit = ${metersPerUnit}`,
    `    upAxis = "${upAxis}"`,
    `    customLayerData = {`,
    `        string creator = "${authoringTool}"`,
    `    }`,
    `)`,
    ``,
    `def Xform "${stageName}" (`,
    `    kind = "component"`,
    `)`,
    `{`,
    formatUsdGeomMesh(
      "geometry",
      mesh.vertices,
      mesh.indices,
      options?.includeNormals !== false ? mesh.normals : undefined,
      options?.includeColors !== false && mesh.sourceMetadata?.color
        ? [mesh.sourceMetadata.color[0], mesh.sourceMetadata.color[1], mesh.sourceMetadata.color[2]]
        : undefined,
      "    ",
    ),
    `}`,
    ``,
  ];

  return lines.join("\n");
}

/**
 * Compiles a multi-component {@link Assembly} into an OpenUSD (.usda) assembly scene.
 */
export function compileAssemblyToUsd(assembly: Assembly, options?: UsdExportOptions): string {
  const stageName = sanitizeUsdIdentifier(options?.stageName ?? "Assembly");
  const upAxis = options?.upAxis ?? "Z";
  const metersPerUnit = options?.metersPerUnit ?? 1.0;
  const authoringTool = options?.authoringTool ?? "ModelScript OpenUSD Compiler";

  const lines: string[] = [
    `#usda 1.0`,
    `(`,
    `    defaultPrim = "${stageName}"`,
    `    metersPerUnit = ${metersPerUnit}`,
    `    upAxis = "${upAxis}"`,
    `    customLayerData = {`,
    `        string creator = "${authoringTool}"`,
    `    }`,
    `)`,
    ``,
    `def Xform "${stageName}" (`,
    `    kind = "assembly"`,
    `)`,
    `{`,
  ];

  for (let i = 0; i < assembly.parts.length; i++) {
    const partEntry = assembly.parts[i]!;
    let solidToMesh = partEntry.solid;
    let transformMatrix: Mat4 | undefined = undefined;

    if (partEntry.solid.kind === SolidKind.Transform) {
      transformMatrix = partEntry.solid.matrix;
      solidToMesh = partEntry.solid.child;
    }

    const rawName =
      solidToMesh.name ||
      partEntry.solid.name ||
      (partEntry.solid.sourceMetadata as { name?: string } | undefined)?.name ||
      `part_${i + 1}`;
    const partName = sanitizeUsdIdentifier(rawName);
    const mesh = ManifoldWorker.evaluateSolid(solidToMesh);

    lines.push(`    def Xform "${partName}" (`);
    lines.push(`        kind = "component"`);
    lines.push(`    )`);
    lines.push(`    {`);

    // Affine transform
    if (transformMatrix) {
      lines.push(formatUsdMatrix4d(transformMatrix, "        "));
    }

    // Geometry mesh
    const partColor = partEntry.color ?? mesh.sourceMetadata?.color;
    lines.push(
      formatUsdGeomMesh(
        "mesh",
        mesh.vertices,
        mesh.indices,
        options?.includeNormals !== false ? mesh.normals : undefined,
        options?.includeColors !== false && partColor ? [partColor[0], partColor[1], partColor[2]] : undefined,
        "        ",
      ),
    );

    lines.push(`    }`);
    lines.push(``);
  }

  lines.push(`}`);
  lines.push(``);

  return lines.join("\n");
}

/**
 * Compiles a single {@link Solid} into a 64-byte aligned OpenUSD package (.usdz).
 */
export function compileToUsdz(solid: Solid, options?: UsdExportOptions): Uint8Array {
  const usdaText = compileToUsd(solid, options);
  const stageName = sanitizeUsdIdentifier(options?.stageName ?? "model");
  return createUsdzArchive({
    [`${stageName}.usda`]: usdaText,
  });
}

/**
 * Compiles an {@link Assembly} into a 64-byte aligned OpenUSD package (.usdz).
 */
export function compileAssemblyToUsdz(assembly: Assembly, options?: UsdExportOptions): Uint8Array {
  const usdaText = compileAssemblyToUsd(assembly, options);
  const stageName = sanitizeUsdIdentifier(options?.stageName ?? "assembly");
  return createUsdzArchive({
    [`${stageName}.usda`]: usdaText,
  });
}
