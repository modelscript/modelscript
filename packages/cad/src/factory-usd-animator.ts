// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — Time-Sampled OpenUSD Factory Animator & PointInstancer Exporter.
 *
 * Emits AOUSD-compliant ASCII OpenUSD (`.usda`) stages with time-sampled rigid
 * transforms (`xformOp:translate.timeSamples`, `xformOp:rotateXYZ.timeSamples`),
 * `UsdPreviewSurface` PBR materials, and `UsdGeom.PointInstancer` batches for
 * high-density factory digital twin playback.
 */

import { sanitizeUsdIdentifier } from "./usd-compiler.js";

export interface UsdTransformSample {
  timeSec: number;
  translateMm: [number, number, number];
  rotateDeg?: [number, number, number] | undefined;
}

export interface UsdTimeSampledTransform {
  primPath: string;
  pbrColorRgb?: [number, number, number] | undefined;
  metallic?: number | undefined;
  roughness?: number | undefined;
  samples: readonly UsdTransformSample[];
}

export interface UsdInstancedBatch {
  primPath: string;
  prototypePrimPath: string;
  positionsMm: readonly [number, number, number][];
  orientationsQuat?: readonly [number, number, number, number][] | undefined;
}

export interface FactoryUsdAnimationInput {
  stageName: string;
  fps?: number | undefined;
  durationSec: number;
  animatedPrims: readonly UsdTimeSampledTransform[];
  instancedBatches?: readonly UsdInstancedBatch[] | undefined;
}

interface UsdMaterialEntry {
  matName: string;
  colorRgb: [number, number, number];
  metallic: number;
  roughness: number;
}

interface SceneTreeNode {
  name: string;
  children: Map<string, SceneTreeNode>;
  animated?: UsdTimeSampledTransform | undefined;
  materialName?: string | undefined;
  instancedBatch?: UsdInstancedBatch | undefined;
}

const MM_TO_METERS = 0.001;

function fmtFloat(n: number): string {
  if (!Number.isFinite(n) || Object.is(n, -0)) return "0.0";
  if (Number.isInteger(n)) return `${n}.0`;
  const s = n.toFixed(6).replace(/\.?0+$/, "");
  return s.includes(".") ? s : `${s}.0`;
}

function fmtTimeCode(timeSec: number, fps: number): string {
  const tc = Math.round(timeSec * fps * 1_000_000) / 1_000_000;
  if (!Number.isFinite(tc) || Object.is(tc, -0)) return "0";
  return Number.isInteger(tc) ? String(tc) : String(tc);
}

function resolveRelativeSegments(rawPath: string, safeStageName: string): string[] {
  const segments = rawPath
    .split("/")
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .map((s) => sanitizeUsdIdentifier(s));
  if (segments.length > 1 && segments[0] === safeStageName) {
    return segments.slice(1);
  }
  return segments.length > 0 ? segments : ["Prim"];
}

function resolvePrototypeTargetPath(rawPath: string, safeStageName: string): string {
  const segments = rawPath
    .split("/")
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .map((s) => sanitizeUsdIdentifier(s));
  if (segments.length === 0) {
    return `/${safeStageName}/Prototype`;
  }
  if (rawPath.trim().startsWith("/")) {
    return `/${segments.join("/")}`;
  }
  return `/${safeStageName}/${segments.join("/")}`;
}

function getOrCreateNode(root: SceneTreeNode, segments: readonly string[]): SceneTreeNode {
  let curr = root;
  for (const seg of segments) {
    let next = curr.children.get(seg);
    if (!next) {
      next = { name: seg, children: new Map<string, SceneTreeNode>() };
      curr.children.set(seg, next);
    }
    curr = next;
  }
  return curr;
}

function emitAnimatedAttributes(
  lines: string[],
  indent: string,
  anim: UsdTimeSampledTransform,
  fps: number,
  safeStageName: string,
  materialName: string | undefined,
): void {
  if (materialName !== undefined) {
    lines.push(`${indent}rel material:binding = </${safeStageName}/Materials/${materialName}>`);
  }

  const sortedSamples = [...anim.samples].sort((a, b) => a.timeSec - b.timeSec);
  const hasRotations = sortedSamples.some((s) => s.rotateDeg !== undefined);

  if (sortedSamples.length > 0) {
    lines.push(`${indent}double3 xformOp:translate.timeSamples = {`);
    for (const sample of sortedSamples) {
      const tc = fmtTimeCode(sample.timeSec, fps);
      const x = fmtFloat(sample.translateMm[0] * MM_TO_METERS);
      const y = fmtFloat(sample.translateMm[1] * MM_TO_METERS);
      const z = fmtFloat(sample.translateMm[2] * MM_TO_METERS);
      lines.push(`${indent}    ${tc}: (${x}, ${y}, ${z}),`);
    }
    lines.push(`${indent}}`);
  }

  if (hasRotations) {
    lines.push(`${indent}float3 xformOp:rotateXYZ.timeSamples = {`);
    for (const sample of sortedSamples) {
      const rot = sample.rotateDeg ?? [0, 0, 0];
      const tc = fmtTimeCode(sample.timeSec, fps);
      lines.push(`${indent}    ${tc}: (${fmtFloat(rot[0])}, ${fmtFloat(rot[1])}, ${fmtFloat(rot[2])}),`);
    }
    lines.push(`${indent}}`);
  }

  if (sortedSamples.length > 0) {
    const ops = hasRotations ? `["xformOp:translate", "xformOp:rotateXYZ"]` : `["xformOp:translate"]`;
    lines.push(`${indent}uniform token[] xformOpOrder = ${ops}`);
  }
}

function emitPointInstancerLines(
  lines: string[],
  indent: string,
  batch: UsdInstancedBatch,
  safeStageName: string,
): void {
  const protoTarget = resolvePrototypeTargetPath(batch.prototypePrimPath, safeStageName);
  const count = batch.positionsMm.length;
  const protoIndices = new Array<number>(count).fill(0).join(", ");
  const posStrings: string[] = new Array<string>(count);

  for (let i = 0; i < count; i++) {
    const pos = batch.positionsMm[i]!;
    posStrings[i] =
      `(${fmtFloat(pos[0] * MM_TO_METERS)}, ${fmtFloat(pos[1] * MM_TO_METERS)}, ${fmtFloat(pos[2] * MM_TO_METERS)})`;
  }

  lines.push(`${indent}rel prototypes = [<${protoTarget}>]`);
  lines.push(`${indent}int[] protoIndices = [${protoIndices}]`);
  lines.push(`${indent}point3f[] positions = [${posStrings.join(", ")}]`);

  if (batch.orientationsQuat && batch.orientationsQuat.length > 0) {
    const quatStrings: string[] = [];
    for (const q of batch.orientationsQuat) {
      quatStrings.push(`(${fmtFloat(q[0])}, ${fmtFloat(q[1])}, ${fmtFloat(q[2])}, ${fmtFloat(q[3])})`);
    }
    lines.push(`${indent}quath[] orientations = [${quatStrings.join(", ")}]`);
  }
}

function emitTreeNode(lines: string[], node: SceneTreeNode, indent: string, fps: number, safeStageName: string): void {
  const innerIndent = `${indent}    `;

  if (node.instancedBatch !== undefined) {
    lines.push(`${indent}def PointInstancer "${node.name}"`);
    lines.push(`${indent}{`);
    emitPointInstancerLines(lines, innerIndent, node.instancedBatch, safeStageName);
    for (const child of node.children.values()) {
      emitTreeNode(lines, child, innerIndent, fps, safeStageName);
    }
    lines.push(`${indent}}`);
    return;
  }

  if (node.materialName !== undefined) {
    lines.push(`${indent}def Xform "${node.name}" (`);
    lines.push(`${indent}    prepend apiSchemas = ["MaterialBindingAPI"]`);
    lines.push(`${indent})`);
  } else {
    lines.push(`${indent}def Xform "${node.name}"`);
  }
  lines.push(`${indent}{`);

  if (node.animated !== undefined) {
    emitAnimatedAttributes(lines, innerIndent, node.animated, fps, safeStageName, node.materialName);
  }
  for (const child of node.children.values()) {
    emitTreeNode(lines, child, innerIndent, fps, safeStageName);
  }
  lines.push(`${indent}}`);
}

/**
 * Exports a time-sampled OpenUSD (`.usda`) factory animation stage with
 * `UsdPreviewSurface` PBR materials and `UsdGeom.PointInstancer` batches.
 * Coordinates in millimeters (`translateMm`, `positionsMm`) are converted to meters (`metersPerUnit = 1.0`).
 */
export function exportTimeSampledFactoryUsda(input: FactoryUsdAnimationInput): string {
  const fps = input.fps ?? 60;
  if (!Number.isFinite(fps) || fps <= 0) {
    throw new Error(`Invalid fps (${fps}); must be finite and > 0.`);
  }
  if (!Number.isFinite(input.durationSec) || input.durationSec < 0) {
    throw new Error(`Invalid durationSec (${input.durationSec}); must be finite and >= 0.`);
  }

  const safeStageName = sanitizeUsdIdentifier(input.stageName || "FactoryStage");
  const endTimeCode = fmtTimeCode(input.durationSec, fps);

  const root: SceneTreeNode = {
    name: safeStageName,
    children: new Map<string, SceneTreeNode>(),
  };
  const materials: UsdMaterialEntry[] = [];

  for (let i = 0; i < input.animatedPrims.length; i++) {
    const anim = input.animatedPrims[i]!;
    const segments = resolveRelativeSegments(anim.primPath, safeStageName);
    const node = getOrCreateNode(root, segments);
    node.animated = anim;

    const hasMaterial = anim.pbrColorRgb !== undefined || anim.metallic !== undefined || anim.roughness !== undefined;
    if (hasMaterial) {
      const leafName = segments[segments.length - 1] ?? `Prim_${i}`;
      const matName = sanitizeUsdIdentifier(`Mat_${i}_${leafName}`);
      node.materialName = matName;
      materials.push({
        matName,
        colorRgb: anim.pbrColorRgb ?? [0.8, 0.8, 0.8],
        metallic: anim.metallic ?? 0.0,
        roughness: anim.roughness ?? 0.5,
      });
    }
  }

  for (const batch of input.instancedBatches ?? []) {
    const segments = resolveRelativeSegments(batch.primPath, safeStageName);
    const node = getOrCreateNode(root, segments);
    node.instancedBatch = batch;
  }

  const lines: string[] = [
    `#usda 1.0`,
    `(`,
    `    defaultPrim = "${safeStageName}"`,
    `    startTimeCode = 0`,
    `    endTimeCode = ${endTimeCode}`,
    `    timeCodesPerSecond = ${fmtFloat(fps)}`,
    `    metersPerUnit = 1.0`,
    `    upAxis = "Z"`,
    `    customLayerData = {`,
    `        string creator = "ModelScript Factory OpenUSD Animator"`,
    `    }`,
    `)`,
    ``,
    `def Xform "${safeStageName}" (`,
    `    kind = "assembly"`,
    `)`,
    `{`,
  ];

  if (materials.length > 0) {
    lines.push(`    def Scope "Materials"`);
    lines.push(`    {`);
    for (const mat of materials) {
      lines.push(`        def Material "${mat.matName}"`);
      lines.push(`        {`);
      lines.push(
        `            token outputs:surface.connect = </${safeStageName}/Materials/${mat.matName}/PreviewSurface.outputs:surface>`,
      );
      lines.push(`            def Shader "PreviewSurface"`);
      lines.push(`            {`);
      lines.push(`                uniform token info:id = "UsdPreviewSurface"`);
      lines.push(
        `                color3f inputs:diffuseColor = (${fmtFloat(mat.colorRgb[0])}, ${fmtFloat(mat.colorRgb[1])}, ${fmtFloat(mat.colorRgb[2])})`,
      );
      lines.push(`                float inputs:metallic = ${fmtFloat(mat.metallic)}`);
      lines.push(`                float inputs:roughness = ${fmtFloat(mat.roughness)}`);
      lines.push(`                token outputs:surface`);
      lines.push(`            }`);
      lines.push(`        }`);
    }
    lines.push(`    }`);
    lines.push(``);
  }

  for (const child of root.children.values()) {
    emitTreeNode(lines, child, "    ", fps, safeStageName);
  }

  lines.push(`}`);
  lines.push(``);
  return lines.join("\n");
}
