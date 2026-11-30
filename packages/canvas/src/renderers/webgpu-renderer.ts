// SPDX-License-Identifier: AGPL-3.0-or-later

import type { CameraController, ViewportSize } from "../core/camera.js";
import type { CompiledGlyph, CompiledPrimitive } from "../engine/glyph-compiler.js";
import { SceneNodeFlags, type SoaNodeSummary, type SoaSceneGraph } from "../engine/soa-scene.js";
import {
  buildBuiltinMsdfFontAtlas,
  getBuiltinMsdfFontAtlas,
  type MsdfFontAtlas,
  type MsdfGlyphMetric,
} from "./msdf-font-atlas.js";

export { buildBuiltinMsdfFontAtlas, getBuiltinMsdfFontAtlas, type MsdfFontAtlas, type MsdfGlyphMetric };

/**
 * Optional WebGPU Instanced Schematic Renderer (Stage-2 High-Scale Backend).
 *
 * Designed for 50,000-500,000+ node schematics (e.g. continental PSS/E / CGMES
 * transmission grids or giant SysML v2 hierarchies) at 60-120 FPS by uploading
 * packed `Float32Array` instance buffers directly from `SoaSceneGraph` to WGSL
 * instanced shaders with zero per-node CPU draw calls.
 *
 * Automatically reports availability via `isWebGpuAvailable()` so callers fall
 * back seamlessly to the high-DPI Canvas2D backend when WebGPU is unavailable.
 */

export const SCHEMATIC_NODE_WGSL = /* wgsl */ `
struct CameraUniforms {
  viewport: vec2<f32>,
  pan: vec2<f32>,
  zoom: f32,
  _pad: f32,
};

@group(0) @binding(0) var<uniform> cam: CameraUniforms;

struct VertexOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) localUV: vec2<f32>,
  @location(1) color: vec4<f32>,
  @location(2) borderColor: vec4<f32>,
};

@vertex
fn vs_main(
  @builtin(vertex_index) vid: u32,
  @location(0) rect: vec4<f32>,
  @location(1) color: vec4<f32>,
  @location(2) extra: vec4<f32>,
) -> VertexOut {
  var corners = array<vec2<f32>, 6>(
    vec2<f32>(0.0, 0.0), vec2<f32>(1.0, 0.0), vec2<f32>(0.0, 1.0),
    vec2<f32>(1.0, 0.0), vec2<f32>(1.0, 1.0), vec2<f32>(0.0, 1.0)
  );
  let uv = corners[vid];
  let center = rect.xy + rect.zw * 0.5;
  let local = (uv - vec2<f32>(0.5, 0.5)) * rect.zw;
  let c = cos(extra.x);
  let s = sin(extra.x);
  let rotated = vec2<f32>(local.x * c - local.y * s, local.x * s + local.y * c);
  let world = center + rotated;
  let screen = world * cam.zoom + cam.pan;
  let ndc = vec2<f32>(
    (screen.x / max(1.0, cam.viewport.x)) * 2.0 - 1.0,
    1.0 - (screen.y / max(1.0, cam.viewport.y)) * 2.0
  );
  var out: VertexOut;
  out.pos = vec4<f32>(ndc, 0.0, 1.0);
  out.localUV = uv;
  out.color = color;
  out.borderColor = vec4<f32>(extra.yzw, color.a);
  return out;
}

@fragment
fn fs_main(in: VertexOut) -> @location(0) vec4<f32> {
  let edge = min(min(in.localUV.x, 1.0 - in.localUV.x), min(in.localUV.y, 1.0 - in.localUV.y));
  if (edge < 0.04) {
    return in.borderColor;
  }
  return in.color;
}
`;

export const SCHEMATIC_WIRE_WGSL = /* wgsl */ `
struct CameraUniforms {
  viewport: vec2<f32>,
  pan: vec2<f32>,
  zoom: f32,
  _pad: f32,
};

@group(0) @binding(0) var<uniform> cam: CameraUniforms;

struct WireVertexOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) color: vec4<f32>,
};

@vertex
fn vs_main(
  @builtin(vertex_index) vid: u32,
  @location(0) segment: vec4<f32>,
  @location(1) wireExtra: vec4<f32>,
) -> WireVertexOut {
  var offsets = array<vec2<f32>, 6>(
    vec2<f32>(0.0, -1.0), vec2<f32>(1.0, -1.0), vec2<f32>(0.0, 1.0),
    vec2<f32>(1.0, -1.0), vec2<f32>(1.0, 1.0), vec2<f32>(0.0, 1.0)
  );
  let uv = offsets[vid];
  let s0 = segment.xy * cam.zoom + cam.pan;
  let s1 = segment.zw * cam.zoom + cam.pan;
  let delta = s1 - s0;
  let len = length(delta);
  let dir = select(vec2<f32>(1.0, 0.0), delta / max(len, 1e-4), len > 1e-4);
  let normal = vec2<f32>(-dir.y, dir.x);
  let halfWidth = max(1.0, wireExtra.x) * 0.5;
  let screen = mix(s0, s1, uv.x) + normal * (uv.y * halfWidth);
  let ndc = vec2<f32>(
    (screen.x / max(1.0, cam.viewport.x)) * 2.0 - 1.0,
    1.0 - (screen.y / max(1.0, cam.viewport.y)) * 2.0
  );
  var out: WireVertexOut;
  out.pos = vec4<f32>(ndc, 0.0, 1.0);
  out.color = vec4<f32>(wireExtra.yzw, 0.92);
  return out;
}

@fragment
fn fs_main(in: WireVertexOut) -> @location(0) vec4<f32> {
  return in.color;
}
`;

export const SCHEMATIC_GLYPH_WGSL = /* wgsl */ `
struct CameraUniforms {
  viewport: vec2<f32>,
  pan: vec2<f32>,
  zoom: f32,
  _pad: f32,
};

@group(0) @binding(0) var<uniform> cam: CameraUniforms;

struct GlyphVertexOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) localPos: vec2<f32>,
  @location(1) halfSize: vec2<f32>,
  @location(2) params: vec4<f32>,
  @location(3) fillColor: vec4<f32>,
  @location(4) strokeColor: vec4<f32>,
};

@vertex
fn vs_main(
  @builtin(vertex_index) vid: u32,
  @location(0) geom: vec4<f32>,
  @location(1) params: vec4<f32>,
  @location(2) fillColor: vec4<f32>,
  @location(3) strokeColor: vec4<f32>,
) -> GlyphVertexOut {
  var corners = array<vec2<f32>, 6>(
    vec2<f32>(-1.0, -1.0), vec2<f32>(1.0, -1.0), vec2<f32>(-1.0, 1.0),
    vec2<f32>(1.0, -1.0), vec2<f32>(1.0, 1.0), vec2<f32>(-1.0, 1.0)
  );
  let corner = corners[vid];
  let pad = max(params.w, 0.0) * 0.5 + 2.0 / max(cam.zoom, 1e-4);
  let extent = geom.zw + vec2<f32>(pad, pad);
  let localPos = corner * extent;
  let angleRad = params.x;
  let c = cos(angleRad);
  let s = sin(angleRad);
  let rotated = vec2<f32>(localPos.x * c - localPos.y * s, localPos.x * s + localPos.y * c);
  let world = geom.xy + rotated;
  let screen = world * cam.zoom + cam.pan;
  let ndc = vec2<f32>(
    (screen.x / max(1.0, cam.viewport.x)) * 2.0 - 1.0,
    1.0 - (screen.y / max(1.0, cam.viewport.y)) * 2.0
  );
  var out: GlyphVertexOut;
  out.pos = vec4<f32>(ndc, 0.0, 1.0);
  out.localPos = localPos;
  out.halfSize = geom.zw;
  out.params = params;
  out.fillColor = fillColor;
  out.strokeColor = strokeColor;
  return out;
}

fn sdRoundedBox(p: vec2<f32>, b: vec2<f32>, r: f32) -> f32 {
  let cr = min(max(r, 0.0), min(b.x, b.y));
  let q = abs(p) - b + vec2<f32>(cr, cr);
  return length(max(q, vec2<f32>(0.0, 0.0))) + min(max(q.x, q.y), 0.0) - cr;
}

fn sdEllipse(p: vec2<f32>, ab: vec2<f32>) -> f32 {
  let r = max(ab, vec2<f32>(1e-4, 1e-4));
  let pn = p / r;
  let ln = length(pn);
  let gn = length(pn / r);
  return select(-min(r.x, r.y), (ln - 1.0) * ln / max(gn, 1e-5), ln > 1e-5);
}

@fragment
fn fs_main(in: GlyphVertexOut) -> @location(0) vec4<f32> {
  let kind = in.params.y;
  let cornerRadius = in.params.z;
  let strokeWidth = max(in.params.w, 0.0);
  let d = select(
    sdRoundedBox(in.localPos, in.halfSize, cornerRadius),
    sdEllipse(in.localPos, in.halfSize),
    kind >= 0.5
  );
  let aa = max(fwidth(d), 1e-4);
  let fillCov = 1.0 - smoothstep(-aa, aa, d);
  let halfSw = strokeWidth * 0.5;
  let strokeCov = select(0.0, 1.0 - smoothstep(halfSw - aa, halfSw + aa, abs(d)), strokeWidth > 0.0);
  let fillA = in.fillColor.a * fillCov;
  let strokeA = in.strokeColor.a * strokeCov;
  let outA = strokeA + fillA * (1.0 - strokeA);
  if (outA <= 1e-4) {
    discard;
  }
  let outRgb = (in.strokeColor.rgb * strokeA + in.fillColor.rgb * fillA * (1.0 - strokeA)) / outA;
  return vec4<f32>(outRgb, outA);
}
`;

export const SCHEMATIC_MSDF_TEXT_WGSL = /* wgsl */ `
struct CameraUniforms {
  viewport: vec2<f32>,
  pan: vec2<f32>,
  zoom: f32,
  _pad: f32,
};

@group(0) @binding(0) var<uniform> cam: CameraUniforms;
@group(1) @binding(0) var msdfSampler: sampler;
@group(1) @binding(1) var msdfAtlas: texture_2d<f32>;

struct MsdfVertexOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) color: vec4<f32>,
};

@vertex
fn vs_main(
  @builtin(vertex_index) vid: u32,
  @location(0) rect: vec4<f32>,
  @location(1) uvRect: vec4<f32>,
  @location(2) color: vec4<f32>,
) -> MsdfVertexOut {
  var corners = array<vec2<f32>, 6>(
    vec2<f32>(0.0, 0.0), vec2<f32>(1.0, 0.0), vec2<f32>(0.0, 1.0),
    vec2<f32>(1.0, 0.0), vec2<f32>(1.0, 1.0), vec2<f32>(0.0, 1.0)
  );
  let corner = corners[vid];
  let world = rect.xy + corner * rect.zw;
  let screen = world * cam.zoom + cam.pan;
  let ndc = vec2<f32>(
    (screen.x / max(1.0, cam.viewport.x)) * 2.0 - 1.0,
    1.0 - (screen.y / max(1.0, cam.viewport.y)) * 2.0
  );
  var out: MsdfVertexOut;
  out.pos = vec4<f32>(ndc, 0.0, 1.0);
  out.uv = mix(uvRect.xy, uvRect.zw, corner);
  out.color = color;
  return out;
}

fn median(r: f32, g: f32, b: f32) -> f32 {
  return max(min(r, g), min(max(r, g), b));
}

@fragment
fn fs_main(in: MsdfVertexOut) -> @location(0) vec4<f32> {
  let msd = textureSample(msdfAtlas, msdfSampler, in.uv).rgb;
  let sd = median(msd.r, msd.g, msd.b) - 0.5;
  let aa = max(fwidth(sd), 1e-4);
  let screenPxDistance = sd / aa;
  let alpha = clamp(screenPxDistance + 0.5, 0.0, 1.0) * in.color.a;
  if (alpha <= 1e-4) {
    discard;
  }
  return vec4<f32>(in.color.rgb, alpha);
}
`;

export interface GlyphCellSource {
  getCompiledGlyph?: () => CompiledGlyph | null | undefined;
}

export interface PackedGpuGlyphBatch {
  /**
   * Packed [cx, cy, halfW, halfH, angleRad, kind, cornerRadius, strokeWidth,
   *         fillR, fillG, fillB, fillA, strokeR, strokeG, strokeB, strokeA]
   * per visible SDF vector primitive (`kind`: 0 = rect, 1 = circle/ellipse), stride 16 floats.
   */
  glyphData: Float32Array;
  glyphCount: number;
  stride: 16;
}

export interface PackedGpuMsdfTextBatch {
  /**
   * Packed [x, y, w, h, u0, v0, u1, v1, r, g, b, a] per visible MSDF text glyph quad, stride 12 floats.
   */
  quadData: Float32Array;
  quadCount: number;
  stride: 12;
}

export interface PackedGpuInstanceBatch {
  /** Packed [x, y, width, height, r, g, b, a] per visible node instance (stride 8 floats). */
  instanceData: Float32Array;
  /** Packed [angleRad, borderR, borderG, borderB] per visible node instance (stride 4 floats). */
  instanceExtraData: Float32Array;
  instanceCount: number;
  /** Packed [x1, y1, x2, y2] per visible wire segment (stride 4 floats). */
  wireSegments: Float32Array;
  /** Packed [widthPx, r, g, b] per visible wire segment (stride 4 floats). */
  wireExtraData: Float32Array;
  wireSegmentCount: number;
}

export interface GpuBufferLike {
  readonly size?: number | undefined;
  destroy(): void;
}

export interface GpuShaderModuleLike {
  readonly label?: string | undefined;
}

export interface GpuBindGroupLayoutLike {
  readonly label?: string | undefined;
}

export interface GpuBindGroupLike {
  readonly label?: string | undefined;
}

export interface GpuRenderPipelineLike {
  getBindGroupLayout?(index: number): GpuBindGroupLayoutLike;
}

export interface GpuTextureViewLike {
  readonly label?: string | undefined;
}

export interface GpuTextureLike {
  createView(): GpuTextureViewLike;
  destroy?(): void;
}

export interface GpuSamplerLike {
  readonly label?: string | undefined;
}

export interface GpuRenderPassEncoderLike {
  setPipeline(pipeline: GpuRenderPipelineLike): void;
  setBindGroup(index: number, bindGroup: GpuBindGroupLike): void;
  setVertexBuffer(slot: number, buffer: GpuBufferLike, offset?: number, size?: number): void;
  draw(vertexCount: number, instanceCount?: number, firstVertex?: number, firstInstance?: number): void;
  end(): void;
}

export interface GpuCommandBufferLike {
  readonly label?: string | undefined;
}

export interface GpuCommandEncoderLike {
  beginRenderPass(descriptor: Record<string, unknown>): GpuRenderPassEncoderLike;
  finish(): GpuCommandBufferLike;
}

export interface GpuQueueLike {
  writeBuffer(
    buffer: GpuBufferLike,
    bufferOffset: number,
    data: ArrayBufferView | ArrayBuffer,
    dataOffset?: number,
    size?: number,
  ): void;
  writeTexture?(
    destination: { texture: GpuTextureLike; mipLevel?: number; origin?: { x?: number; y?: number; z?: number } },
    data: ArrayBufferView | ArrayBuffer,
    dataLayout: { offset?: number; bytesPerRow: number; rowsPerImage?: number },
    size: { width: number; height: number; depthOrArrayLayers?: number } | readonly [number, number, number?],
  ): void;
  submit(commandBuffers: GpuCommandBufferLike[]): void;
}

export interface GpuDeviceLike {
  readonly queue: GpuQueueLike;
  createShaderModule(descriptor: { label?: string; code: string }): GpuShaderModuleLike;
  createRenderPipeline(descriptor: Record<string, unknown>): GpuRenderPipelineLike;
  createBuffer(descriptor: { label?: string; size: number; usage: number }): GpuBufferLike;
  createTexture?(descriptor: {
    label?: string;
    size: { width: number; height: number; depthOrArrayLayers?: number } | readonly [number, number, number?];
    format: string;
    usage: number;
  }): GpuTextureLike;
  createSampler?(descriptor?: Record<string, unknown>): GpuSamplerLike;
  createBindGroup(descriptor: Record<string, unknown>): GpuBindGroupLike;
  createBindGroupLayout?(descriptor: Record<string, unknown>): GpuBindGroupLayoutLike;
  createPipelineLayout?(descriptor: Record<string, unknown>): unknown;
  createCommandEncoder(descriptor?: { label?: string }): GpuCommandEncoderLike;
  destroy?(): void;
}

export interface GpuAdapterLike {
  requestDevice(): Promise<GpuDeviceLike | null>;
}

export interface WebGpuLike {
  requestAdapter(): Promise<GpuAdapterLike | null>;
  getPreferredCanvasFormat?(): string;
}

export interface GpuCanvasContextLike {
  configure(configuration: { device: GpuDeviceLike; format: string; alphaMode?: string }): void;
  getCurrentTexture(): GpuTextureLike;
  unconfigure?(): void;
}

export interface WebGpuCanvasLike {
  getContext(contextId: string): GpuCanvasContextLike | null;
  width?: number | undefined;
  height?: number | undefined;
}

export interface WebGpuRenderResult {
  rendered: boolean;
  backend: "webgpu" | "fallback";
  instanceCount: number;
  wireSegmentCount: number;
  glyphCount?: number | undefined;
  textQuadCount?: number | undefined;
}

const GPU_BUFFER_USAGE = {
  COPY_DST: 0x0008,
  VERTEX: 0x0020,
  UNIFORM: 0x0040,
} as const;

const GPU_TEXTURE_USAGE = {
  COPY_DST: 0x0002,
  TEXTURE_BINDING: 0x0004,
} as const;

const GPU_SHADER_STAGE_VERTEX = 0x0001;
const GPU_SHADER_STAGE_FRAGMENT = 0x0002;
const CAMERA_UNIFORM_BYTES = 32; // 8 x f32 (viewport.xy, pan.xy, zoom, _pad[3])

/** Returns true if the current browser runtime exposes WebGPU (`navigator.gpu`). */
export function isWebGpuAvailable(): boolean {
  return (
    typeof navigator !== "undefined" &&
    "gpu" in navigator &&
    Boolean((navigator as unknown as { gpu?: { requestAdapter?: unknown } }).gpu?.requestAdapter)
  );
}

interface EdgeVisualStyleSource {
  flags?: number | undefined;
  stroke?: string | undefined;
  color?: string | undefined;
  strokeWidth?: number | undefined;
  width?: number | undefined;
  attrs?: { line?: { stroke?: string | undefined; strokeWidth?: number | undefined } | undefined } | undefined;
}

const NAMED_COLORS_RGBA: Record<string, [number, number, number, number]> = {
  black: [0, 0, 0, 1],
  white: [1, 1, 1, 1],
  red: [1, 0, 0, 1],
  green: [0, 0.5019608, 0, 1],
  blue: [0, 0, 1, 1],
  yellow: [1, 1, 0, 1],
  cyan: [0, 1, 1, 1],
  magenta: [1, 0, 1, 1],
  gray: [0.5019608, 0.5019608, 0.5019608, 1],
  grey: [0.5019608, 0.5019608, 0.5019608, 1],
  orange: [1, 0.6470588, 0, 1],
  purple: [0.5019608, 0, 0.5019608, 1],
  teal: [0, 0.5019608, 0.5019608, 1],
  navy: [0, 0, 0.5019608, 1],
  lime: [0, 1, 0, 1],
  silver: [0.7529412, 0.7529412, 0.7529412, 1],
  gold: [1, 0.8431373, 0, 1],
};

function parseColorRgba01(raw: string | undefined): [number, number, number, number] | null {
  if (!raw) return null;
  const s = raw.trim();
  if (!s) return null;
  const lower = s.toLowerCase();
  if (lower === "none" || lower === "transparent" || lower.startsWith("url(")) {
    return null;
  }
  const named = NAMED_COLORS_RGBA[lower];
  if (named) {
    return [named[0], named[1], named[2], named[3]];
  }
  if (s.startsWith("#")) {
    const hex = s.slice(1);
    if (hex.length === 3 || hex.length === 4) {
      const r = parseInt(hex[0]! + hex[0]!, 16);
      const g = parseInt(hex[1]! + hex[1]!, 16);
      const b = parseInt(hex[2]! + hex[2]!, 16);
      const a = hex.length === 4 ? parseInt(hex[3]! + hex[3]!, 16) : 255;
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b) && Number.isFinite(a)) {
        return [r / 255, g / 255, b / 255, a / 255];
      }
    } else if (hex.length === 6 || hex.length === 8) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) : 255;
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b) && Number.isFinite(a)) {
        return [r / 255, g / 255, b / 255, a / 255];
      }
    }
    return null;
  }
  const rgbMatch = s.match(/^rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)(?:\s*,\s*([0-9.]+%?))?\s*\)$/i);
  if (rgbMatch) {
    const r = Math.min(255, Math.max(0, Number(rgbMatch[1]))) / 255;
    const g = Math.min(255, Math.max(0, Number(rgbMatch[2]))) / 255;
    const b = Math.min(255, Math.max(0, Number(rgbMatch[3]))) / 255;
    let a = 1;
    if (rgbMatch[4] !== undefined) {
      a = rgbMatch[4].endsWith("%") ? Number(rgbMatch[4].slice(0, -1)) / 100 : Number(rgbMatch[4]);
    }
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b) && Number.isFinite(a)) {
      return [r, g, b, Math.min(1, Math.max(0, a))];
    }
  }
  return null;
}

function parseColorRgb01(raw: string | undefined): [number, number, number] | null {
  const rgba = parseColorRgba01(raw);
  return rgba ? [rgba[0], rgba[1], rgba[2]] : null;
}

function resolveEdgeWireExtra(edge: EdgeVisualStyleSource): [number, number, number, number] {
  const rawWidth = edge.strokeWidth ?? edge.width ?? edge.attrs?.line?.strokeWidth;
  const isSelected = ((edge.flags ?? 0) & SceneNodeFlags.SELECTED) !== 0;
  const isHovered = ((edge.flags ?? 0) & SceneNodeFlags.HOVERED) !== 0;
  const widthPx =
    typeof rawWidth === "number" && Number.isFinite(rawWidth) && rawWidth > 0 ? rawWidth : isSelected ? 3.0 : 2.0;

  const parsed = parseColorRgb01(edge.stroke ?? edge.color ?? edge.attrs?.line?.stroke);
  if (parsed) {
    return [widthPx, parsed[0], parsed[1], parsed[2]];
  }
  if (isSelected) {
    return [widthPx, 0.98, 0.749, 0.141];
  }
  if (isHovered) {
    return [widthPx, 0.49, 0.827, 0.988];
  }
  return [widthPx, 0.22, 0.74, 0.97];
}

/**
 * Packs frustum-culled `SoaSceneGraph` nodes and edges into contiguous GPU instance
 * buffers suitable for single-call `pass.draw(6, instanceCount)` WebGPU submission.
 */
export function packSceneForWebGpu(
  scene: SoaSceneGraph,
  camera: CameraController,
  viewport: ViewportSize,
): PackedGpuInstanceBatch {
  const visibleWorld = camera.getVisibleWorldBounds(viewport, 96);
  const visibleNodes = scene.queryVisibleNodes(visibleWorld);
  const instanceData = new Float32Array(visibleNodes.length * 8);
  const instanceExtraData = new Float32Array(visibleNodes.length * 4);

  for (let i = 0; i < visibleNodes.length; i++) {
    const n = visibleNodes[i]!;
    const off = i * 8;
    instanceData[off] = n.x;
    instanceData[off + 1] = n.y;
    instanceData[off + 2] = n.width;
    instanceData[off + 3] = n.height;
    // Domain-neutral slate fill RGBA
    instanceData[off + 4] = 0.118;
    instanceData[off + 5] = 0.161;
    instanceData[off + 6] = 0.231;
    instanceData[off + 7] = n.opacity;

    const eOff = i * 4;
    instanceExtraData[eOff] = (n.angleDeg * Math.PI) / 180;
    if ((n.flags & SceneNodeFlags.SELECTED) !== 0) {
      // Selected sky-cyan border
      instanceExtraData[eOff + 1] = 0.22;
      instanceExtraData[eOff + 2] = 0.74;
      instanceExtraData[eOff + 3] = 0.97;
    } else if ((n.flags & SceneNodeFlags.HOVERED) !== 0) {
      // Hovered light-cyan border
      instanceExtraData[eOff + 1] = 0.49;
      instanceExtraData[eOff + 2] = 0.827;
      instanceExtraData[eOff + 3] = 0.988;
    } else if ((n.flags & SceneNodeFlags.PORTAL) !== 0) {
      // 3D Portal violet border
      instanceExtraData[eOff + 1] = 0.659;
      instanceExtraData[eOff + 2] = 0.333;
      instanceExtraData[eOff + 3] = 0.969;
    } else {
      // Default slate border
      instanceExtraData[eOff + 1] = 0.392;
      instanceExtraData[eOff + 2] = 0.455;
      instanceExtraData[eOff + 3] = 0.545;
    }
  }

  const edges = scene.getAllEdges();
  let segTotal = 0;
  for (const e of edges) {
    const mid = e.routePoints && e.routePoints.length > 0 ? e.routePoints : (e.vertices ?? []);
    segTotal += mid.length + 1;
  }
  const wireSegments = new Float32Array(segTotal * 4);
  const wireExtraData = new Float32Array(segTotal * 4);
  let wIdx = 0;
  for (const e of edges) {
    const { source, target } = scene.resolveEdgeEndpoints(e);
    const [widthPx, wr, wg, wb] = resolveEdgeWireExtra(e as unknown as EdgeVisualStyleSource);
    const mid = e.routePoints && e.routePoints.length > 0 ? e.routePoints : (e.vertices ?? []);
    const pts = [source, ...mid, target];
    for (let j = 0; j < pts.length - 1; j++) {
      const a = pts[j]!;
      const b = pts[j + 1]!;
      const off = wIdx * 4;
      wireSegments[off] = a.x;
      wireSegments[off + 1] = a.y;
      wireSegments[off + 2] = b.x;
      wireSegments[off + 3] = b.y;
      wireExtraData[off] = widthPx;
      wireExtraData[off + 1] = wr;
      wireExtraData[off + 2] = wg;
      wireExtraData[off + 3] = wb;
      wIdx++;
    }
  }

  return {
    instanceData,
    instanceExtraData,
    instanceCount: visibleNodes.length,
    wireSegments,
    wireExtraData,
    wireSegmentCount: wIdx,
  };
}

function alignUp4(bytes: number): number {
  return (Math.max(4, Math.ceil(bytes)) + 3) & ~3;
}

const GLYPH_STRIDE = 16;
const MSDF_QUAD_STRIDE = 12;

const SKIPPED_GLYPH_TAGS = new Set([
  "defs",
  "lineargradient",
  "radialgradient",
  "pattern",
  "stop",
  "title",
  "desc",
  "metadata",
]);

type Affine2D = readonly [number, number, number, number, number, number];

function safeNum(raw: unknown, fallback = 0): number {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : fallback;
  if (typeof raw === "string") {
    const n = parseFloat(raw);
    return Number.isFinite(n) ? n : fallback;
  }
  return fallback;
}

function resolveGlyphDim(
  plain: string | number | undefined,
  ref: string | number | undefined,
  refSize: number,
): number | undefined {
  const resolveOne = (raw: string | number | undefined, allowFraction: boolean): number | undefined => {
    if (raw === undefined) return undefined;
    if (typeof raw === "number") {
      if (!Number.isFinite(raw)) return undefined;
      return allowFraction && raw > 0 && raw <= 1 ? raw * refSize : raw;
    }
    const trimmed = raw.trim();
    if (trimmed.endsWith("%")) {
      const pct = parseFloat(trimmed.slice(0, -1));
      return Number.isFinite(pct) ? (pct / 100) * refSize : undefined;
    }
    const n = parseFloat(trimmed);
    if (!Number.isFinite(n)) return undefined;
    return allowFraction && n > 0 && n <= 1 ? n * refSize : n;
  };
  if (plain !== undefined) return resolveOne(plain, false);
  if (ref !== undefined) return resolveOne(ref, true);
  return undefined;
}

function mulAffine(m1: Affine2D, m2: Affine2D): Affine2D {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

function applySvgTransformAttr(base: Affine2D, transform: string): Affine2D {
  let cur = base;
  const re = /(translate|scale|rotate|skewX|skewY|matrix)\s*\(([^)]+)\)/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(transform)) !== null) {
    const fn = match[1]!.toLowerCase();
    const nums = match[2]!
      .split(/[\s,]+/)
      .filter(Boolean)
      .map(Number);
    if (nums.some((n) => !Number.isFinite(n))) continue;
    if (fn === "translate") {
      cur = mulAffine(cur, [1, 0, 0, 1, nums[0] ?? 0, nums[1] ?? 0]);
    } else if (fn === "scale") {
      const sx = nums[0] ?? 1;
      const sy = nums[1] ?? sx;
      cur = mulAffine(cur, [sx, 0, 0, sy, 0, 0]);
    } else if (fn === "rotate") {
      const rad = ((nums[0] ?? 0) * Math.PI) / 180;
      const cx = nums[1] ?? 0;
      const cy = nums[2] ?? 0;
      const c = Math.cos(rad);
      const s = Math.sin(rad);
      if (cx !== 0 || cy !== 0) {
        cur = mulAffine(cur, [1, 0, 0, 1, cx, cy]);
      }
      cur = mulAffine(cur, [c, s, -s, c, 0, 0]);
      if (cx !== 0 || cy !== 0) {
        cur = mulAffine(cur, [1, 0, 0, 1, -cx, -cy]);
      }
    } else if (fn === "skewx") {
      const t = Math.tan(((nums[0] ?? 0) * Math.PI) / 180);
      cur = mulAffine(cur, [1, 0, t, 1, 0, 0]);
    } else if (fn === "skewy") {
      const t = Math.tan(((nums[0] ?? 0) * Math.PI) / 180);
      cur = mulAffine(cur, [1, t, 0, 1, 0, 0]);
    } else if (fn === "matrix" && nums.length >= 6) {
      cur = mulAffine(cur, [nums[0]!, nums[1]!, nums[2]!, nums[3]!, nums[4]!, nums[5]!]);
    }
  }
  return cur;
}

function buildNodeAffine(summary: SoaNodeSummary): Affine2D {
  const cx = summary.x + summary.width * 0.5;
  const cy = summary.y + summary.height * 0.5;
  const rad = (summary.angleDeg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const fx = summary.flipX ? -1 : 1;
  const fy = summary.flipY ? -1 : 1;
  let m: Affine2D = [c * fx, s * fx, -s * fy, c * fy, cx, cy];
  m = mulAffine(m, [1, 0, 0, 1, -summary.width * 0.5, -summary.height * 0.5]);
  return m;
}

function resolveAxisAngleRad(m: Affine2D): number {
  const det = m[0] * m[3] - m[1] * m[2];
  // When reflected (flipX/flipY), negate the X axis if reflected along X so unrotated symmetric shapes stay at 0
  if (det < 0 && m[0] < 0) {
    return Math.atan2(-m[1], -m[0]);
  }
  return Math.atan2(m[1], m[0]);
}

function visitCompiledGlyphPrimitives(
  scene: SoaSceneGraph,
  camera: CameraController,
  viewport: ViewportSize,
  cells: ReadonlyMap<string, GlyphCellSource> | undefined,
  onPrimitive: (
    prim: CompiledPrimitive,
    tag: string,
    matrix: Affine2D,
    refW: number,
    refH: number,
    effFill: string | undefined,
    effStroke: string | undefined,
    effOpacity: number,
  ) => void,
): void {
  if (!cells || cells.size === 0) return;
  const visibleWorld = camera.getVisibleWorldBounds(viewport, 96);
  const visibleNodes = scene.queryVisibleNodes(visibleWorld);

  const walk = (
    prim: CompiledPrimitive,
    matrix: Affine2D,
    refW: number,
    refH: number,
    inheritedFill: string | undefined,
    inheritedStroke: string | undefined,
    inheritedOpacity: number,
  ): void => {
    const tag = prim.tagName.toLowerCase();
    if (SKIPPED_GLYPH_TAGS.has(tag)) return;

    const attrs = prim.attrs;
    const style = prim.style;
    const rawOpacity = attrs["opacity"] ?? style["opacity"];
    const ownOpacity = rawOpacity !== undefined ? Math.max(0, Math.min(1, safeNum(rawOpacity, 1))) : 1;
    const effOpacity = inheritedOpacity * ownOpacity;
    if (effOpacity <= 0) return;

    let nextMatrix = matrix;
    if (typeof attrs["transform"] === "string" && attrs["transform"].length > 0) {
      nextMatrix = applySvgTransformAttr(nextMatrix, attrs["transform"]);
    }

    const rawFill = attrs["fill"] ?? style["fill"];
    const rawStroke = attrs["stroke"] ?? style["stroke"];
    const effFill = rawFill !== undefined ? String(rawFill) : inheritedFill;
    const effStroke = rawStroke !== undefined ? String(rawStroke) : inheritedStroke;

    if (tag === "svg") {
      const sx = resolveGlyphDim(attrs["x"], attrs["refX"], refW) ?? 0;
      const sy = resolveGlyphDim(attrs["y"], attrs["refY"], refH) ?? 0;
      const sw = resolveGlyphDim(attrs["width"], attrs["refWidth"], refW) ?? refW;
      const sh = resolveGlyphDim(attrs["height"], attrs["refHeight"], refH) ?? refH;
      if (sx !== 0 || sy !== 0) {
        nextMatrix = mulAffine(nextMatrix, [1, 0, 0, 1, sx, sy]);
      }
      let childW = refW;
      let childH = refH;
      if (typeof attrs["viewBox"] === "string") {
        const vb = attrs["viewBox"]
          .trim()
          .split(/[\s,]+/)
          .map(Number);
        if (vb.length === 4 && Number.isFinite(vb[2]) && Number.isFinite(vb[3]) && vb[2]! > 0 && vb[3]! > 0) {
          nextMatrix = mulAffine(nextMatrix, [sw / vb[2]!, 0, 0, sh / vb[3]!, 0, 0]);
          nextMatrix = mulAffine(nextMatrix, [1, 0, 0, 1, -vb[0]!, -vb[1]!]);
          childW = vb[2]!;
          childH = vb[3]!;
        }
      }
      for (const child of prim.children) {
        walk(child, nextMatrix, childW, childH, effFill, effStroke, effOpacity);
      }
      return;
    }

    if (tag === "g") {
      for (const child of prim.children) {
        walk(child, nextMatrix, refW, refH, effFill, effStroke, effOpacity);
      }
      return;
    }

    onPrimitive(prim, tag, nextMatrix, refW, refH, effFill, effStroke, effOpacity);
    for (const child of prim.children) {
      walk(child, nextMatrix, refW, refH, effFill, effStroke, effOpacity);
    }
  };

  for (let i = 0; i < visibleNodes.length; i++) {
    const summary = visibleNodes[i]!;
    const cell = cells.get(summary.id);
    const glyph = cell?.getCompiledGlyph?.();
    if (!glyph) continue;
    const nodeOpacity = Math.max(0, Math.min(1, summary.opacity));
    if (nodeOpacity <= 0) continue;
    const nodeMatrix = buildNodeAffine(summary);
    for (const root of glyph.roots) {
      walk(root, nodeMatrix, summary.width, summary.height, undefined, undefined, nodeOpacity);
    }
  }
}

/**
 * Packs visible `CompiledGlyph` vector primitives (`rect`, `circle`, `ellipse`) into a contiguous
 * `Float32Array` (stride 16) for `SCHEMATIC_GLYPH_WGSL` SDF rendering.
 */
export function packGlyphPrimitivesForWebGpu(
  scene: SoaSceneGraph,
  camera: CameraController,
  viewport: ViewportSize,
  cells?: ReadonlyMap<string, GlyphCellSource>,
): PackedGpuGlyphBatch {
  const packed: number[] = [];
  let glyphCount = 0;

  visitCompiledGlyphPrimitives(
    scene,
    camera,
    viewport,
    cells,
    (prim, tag, matrix, refW, refH, effFill, effStroke, effOpacity) => {
      if (tag !== "rect" && tag !== "circle" && tag !== "ellipse") {
        return;
      }

      const attrs = prim.attrs;
      const style = prim.style;
      const scaleX = Math.hypot(matrix[0], matrix[1]);
      const scaleY = Math.hypot(matrix[2], matrix[3]);
      const avgScale = (scaleX + scaleY) * 0.5;

      let localCx = 0;
      let localCy = 0;
      let localHalfW = 0;
      let localHalfH = 0;
      let kind = 0;
      let cornerRadius = 0;

      if (tag === "rect") {
        const rx = resolveGlyphDim(attrs["x"], attrs["refX"], refW) ?? 0;
        const ry = resolveGlyphDim(attrs["y"], attrs["refY"], refH) ?? 0;
        const rw = resolveGlyphDim(attrs["width"], attrs["refWidth"], refW) ?? refW;
        const rh = resolveGlyphDim(attrs["height"], attrs["refHeight"], refH) ?? refH;
        if (rw <= 0 || rh <= 0) return;
        localCx = rx + rw * 0.5;
        localCy = ry + rh * 0.5;
        localHalfW = rw * 0.5;
        localHalfH = rh * 0.5;
        kind = 0;
        cornerRadius = Math.max(0, safeNum(attrs["rx"] ?? attrs["ry"], 0)) * Math.min(scaleX, scaleY);
      } else if (tag === "circle") {
        const cx = attrs["cx"] !== undefined ? (resolveGlyphDim(attrs["cx"], attrs["refX"], refW) ?? 0) : 0;
        const cy = attrs["cy"] !== undefined ? (resolveGlyphDim(attrs["cy"], attrs["refY"], refH) ?? 0) : 0;
        const r = safeNum(attrs["r"], 0);
        if (r <= 0) return;
        localCx = cx;
        localCy = cy;
        localHalfW = r;
        localHalfH = r;
        kind = 1;
      } else {
        const cx = attrs["cx"] !== undefined ? (resolveGlyphDim(attrs["cx"], attrs["refX"], refW) ?? 0) : 0;
        const cy = attrs["cy"] !== undefined ? (resolveGlyphDim(attrs["cy"], attrs["refY"], refH) ?? 0) : 0;
        const rx = safeNum(attrs["rx"], 0);
        const ry = safeNum(attrs["ry"], 0);
        if (rx <= 0 || ry <= 0) return;
        localCx = cx;
        localCy = cy;
        localHalfW = rx;
        localHalfH = ry;
        kind = 1;
      }

      const fillRgba = parseColorRgba01(effFill);
      const strokeRgba = parseColorRgba01(effStroke);
      const fillOpacity = Math.max(
        0,
        Math.min(
          1,
          safeNum(attrs["fill-opacity"] ?? attrs["fillOpacity"] ?? style["fill-opacity"] ?? style["fillOpacity"], 1),
        ),
      );
      const strokeOpacity = Math.max(
        0,
        Math.min(
          1,
          safeNum(
            attrs["stroke-opacity"] ?? attrs["strokeOpacity"] ?? style["stroke-opacity"] ?? style["strokeOpacity"],
            1,
          ),
        ),
      );
      const rawStrokeWidth = safeNum(
        attrs["stroke-width"] ?? attrs["strokeWidth"] ?? style["stroke-width"] ?? style["strokeWidth"],
        1,
      );
      const strokeWidth = strokeRgba && rawStrokeWidth > 0 ? rawStrokeWidth * avgScale : 0;

      const fillA = fillRgba ? fillRgba[3] * effOpacity * fillOpacity : 0;
      const strokeA = strokeRgba && strokeWidth > 0 ? strokeRgba[3] * effOpacity * strokeOpacity : 0;
      if (fillA <= 0 && strokeA <= 0) return;

      const worldCx = matrix[0] * localCx + matrix[2] * localCy + matrix[4];
      const worldCy = matrix[1] * localCx + matrix[3] * localCy + matrix[5];
      const worldHalfW = localHalfW * scaleX;
      const worldHalfH = localHalfH * scaleY;
      const angleRad = resolveAxisAngleRad(matrix);

      packed.push(
        worldCx,
        worldCy,
        worldHalfW,
        worldHalfH,
        angleRad,
        kind,
        cornerRadius,
        strokeWidth,
        fillRgba ? fillRgba[0] : 0,
        fillRgba ? fillRgba[1] : 0,
        fillRgba ? fillRgba[2] : 0,
        fillA,
        strokeRgba ? strokeRgba[0] : 0,
        strokeRgba ? strokeRgba[1] : 0,
        strokeRgba ? strokeRgba[2] : 0,
        strokeA,
      );
      glyphCount++;
    },
  );

  return {
    glyphData: new Float32Array(packed),
    glyphCount,
    stride: GLYPH_STRIDE,
  };
}

/**
 * Packs visible `<text>` primitives from `CompiledGlyph`s into normalized UV character quads
 * (`[x, y, w, h, u0, v0, u1, v1, r, g, b, a]`, stride 12) for `SCHEMATIC_MSDF_TEXT_WGSL`
 * using real per-character UVs and advances from `getBuiltinMsdfFontAtlas()`.
 */
export function packMsdfTextQuadsForWebGpu(
  scene: SoaSceneGraph,
  camera: CameraController,
  viewport: ViewportSize,
  cells?: ReadonlyMap<string, GlyphCellSource>,
): PackedGpuMsdfTextBatch {
  const packed: number[] = [];
  let quadCount = 0;
  const atlas = getBuiltinMsdfFontAtlas();
  const spaceAdvance = atlas.glyphs.get(" ")?.advance ?? 0.52;
  const fallbackMetric = atlas.glyphs.get("?")!;

  visitCompiledGlyphPrimitives(
    scene,
    camera,
    viewport,
    cells,
    (prim, tag, matrix, refW, refH, effFill, _effStroke, effOpacity) => {
      if (tag !== "text") return;

      const attrs = prim.attrs;
      const style = prim.style;
      const rawText =
        prim.textContent ??
        (typeof attrs["text"] === "string" ? attrs["text"] : prim.children.map((c) => c.textContent ?? "").join(""));
      const text = rawText.replace(/\r\n?/g, "\n");
      if (text.length === 0) return;

      const fillOpacity = Math.max(
        0,
        Math.min(
          1,
          safeNum(attrs["fill-opacity"] ?? attrs["fillOpacity"] ?? style["fill-opacity"] ?? style["fillOpacity"], 1),
        ),
      );
      const parsedFill =
        effFill === undefined ? ([0.8862745, 0.9098039, 0.9411765, 1] as const) : parseColorRgba01(effFill);
      if (!parsedFill) return;
      const alpha = parsedFill[3] * effOpacity * fillOpacity;
      if (alpha <= 0) return;

      const tx = resolveGlyphDim(attrs["x"], attrs["refX"], refW) ?? 0;
      const ty = resolveGlyphDim(attrs["y"], attrs["refY"], refH) ?? 0;
      const fontSize = Math.max(
        1,
        safeNum(attrs["font-size"] ?? attrs["fontSize"] ?? style["font-size"] ?? style["fontSize"], 12),
      );
      const lineHeight = fontSize * 1.25;

      const anchor = String(
        attrs["text-anchor"] ?? attrs["textAnchor"] ?? style["text-anchor"] ?? "start",
      ).toLowerCase();
      const vAnchor = String(
        attrs["textVerticalAnchor"] ?? attrs["text-vertical-anchor"] ?? attrs["dominant-baseline"] ?? "middle",
      ).toLowerCase();

      const lines = text.split("\n");
      const firstLineTopY =
        vAnchor === "top" || vAnchor === "hanging" || vAnchor === "text-before-edge"
          ? ty
          : vAnchor === "bottom" || vAnchor === "alphabetic" || vAnchor === "text-after-edge"
            ? ty - (lines.length - 1) * lineHeight - fontSize
            : ty - ((lines.length - 1) * lineHeight) / 2 - fontSize * 0.5;

      const scaleX = Math.hypot(matrix[0], matrix[1]);
      const scaleY = Math.hypot(matrix[2], matrix[3]);

      for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
        const line = lines[lineIdx]!;
        let lineWidth = 0;
        for (let i = 0; i < line.length; i++) {
          const ch = line[i]!;
          if (ch === "\t") {
            lineWidth += spaceAdvance * 2 * fontSize;
          } else {
            const metric = atlas.glyphs.get(ch) ?? fallbackMetric;
            lineWidth += metric.advance * fontSize;
          }
        }
        const lineStartX =
          anchor === "middle" || anchor === "center"
            ? tx - lineWidth * 0.5
            : anchor === "end" || anchor === "right"
              ? tx - lineWidth
              : tx;
        const lineTopY = firstLineTopY + lineIdx * lineHeight;

        let cursorX = lineStartX;
        for (let charIdx = 0; charIdx < line.length; charIdx++) {
          const ch = line[charIdx]!;
          if (ch === " ") {
            cursorX += spaceAdvance * fontSize;
            continue;
          }
          if (ch === "\t") {
            cursorX += spaceAdvance * 2 * fontSize;
            continue;
          }

          const metric = atlas.glyphs.get(ch) ?? fallbackMetric;
          const charAdvancePx = metric.advance * fontSize;
          const quadW = metric.width * fontSize * scaleX;
          const quadH = metric.height * fontSize * scaleY;

          const localCenterX = cursorX + charAdvancePx * 0.5;
          const localCenterY = lineTopY + fontSize * 0.5;
          const worldCenterX = matrix[0] * localCenterX + matrix[2] * localCenterY + matrix[4];
          const worldCenterY = matrix[1] * localCenterX + matrix[3] * localCenterY + matrix[5];

          packed.push(
            worldCenterX - quadW * 0.5,
            worldCenterY - quadH * 0.5,
            quadW,
            quadH,
            metric.u0,
            metric.v0,
            metric.u1,
            metric.v1,
            parsedFill[0],
            parsedFill[1],
            parsedFill[2],
            alpha,
          );
          cursorX += charAdvancePx;
          quadCount++;
        }
      }
    },
  );

  return {
    quadData: new Float32Array(packed),
    quadCount,
    stride: MSDF_QUAD_STRIDE,
  };
}

export interface WebGpuInitializeOptions {
  enableGlyphPipeline?: boolean | undefined;
  enableMsdfTextPipeline?: boolean | undefined;
}

const ALPHA_BLEND = {
  color: {
    srcFactor: "src-alpha",
    dstFactor: "one-minus-src-alpha",
    operation: "add",
  },
  alpha: {
    srcFactor: "one",
    dstFactor: "one-minus-src-alpha",
    operation: "add",
  },
} as const;

/**
 * WebGPU Instanced Schematic Renderer with automatic Canvas2D fallback signal.
 */
export class WebGpuSchematicRenderer {
  public readonly wgslSource = SCHEMATIC_NODE_WGSL;
  public readonly wireWgslSource = SCHEMATIC_WIRE_WGSL;
  public readonly glyphWgslSource = SCHEMATIC_GLYPH_WGSL;
  public readonly msdfTextWgslSource = SCHEMATIC_MSDF_TEXT_WGSL;
  private initialized = false;
  private device: GpuDeviceLike | null = null;
  private context: GpuCanvasContextLike | null = null;
  private canvasFormat = "bgra8unorm";
  private sharedBindGroupLayout: GpuBindGroupLayoutLike | null = null;
  private pipelineLayout: unknown = "auto";
  private nodePipeline: GpuRenderPipelineLike | null = null;
  private wirePipeline: GpuRenderPipelineLike | null = null;
  private glyphPipeline: GpuRenderPipelineLike | null = null;
  public msdfTextPipeline: GpuRenderPipelineLike | null = null;
  private uniformBuffer: GpuBufferLike | null = null;
  private nodeBindGroup: GpuBindGroupLike | null = null;
  private wireBindGroup: GpuBindGroupLike | null = null;
  private glyphBindGroup: GpuBindGroupLike | null = null;
  private msdfCameraBindGroup: GpuBindGroupLike | null = null;
  public msdfAtlasTexture: GpuTextureLike | null = null;
  public msdfSampler: GpuSamplerLike | null = null;
  public msdfBindGroup: GpuBindGroupLike | null = null;
  private instanceBuffer: GpuBufferLike | null = null;
  private instanceBufferBytes = 0;
  private instanceExtraBuffer: GpuBufferLike | null = null;
  private instanceExtraBufferBytes = 0;
  private wireBuffer: GpuBufferLike | null = null;
  private wireBufferBytes = 0;
  private wireExtraBuffer: GpuBufferLike | null = null;
  private wireExtraBufferBytes = 0;
  private glyphBuffer: GpuBufferLike | null = null;
  private glyphBufferBytes = 0;
  public msdfTextBuffer: GpuBufferLike | null = null;
  private msdfTextBufferBytes = 0;
  private readonly uniformScratch = new Float32Array(8);

  public async initialize(
    canvas?: HTMLCanvasElement | WebGpuCanvasLike | null,
    gpuOverride?: WebGpuLike | null,
    options?: WebGpuInitializeOptions,
  ): Promise<boolean> {
    if (this.initialized) {
      this.dispose();
    }

    const gpu: WebGpuLike | null =
      gpuOverride ?? (isWebGpuAvailable() ? (navigator as unknown as { gpu: WebGpuLike }).gpu : null);

    if (!canvas || !gpu) {
      this.initialized = false;
      return false;
    }

    try {
      const adapter = await gpu.requestAdapter();
      if (!adapter) {
        this.initialized = false;
        return false;
      }

      const device = await adapter.requestDevice();
      if (!device) {
        this.initialized = false;
        return false;
      }

      const rawContext = (canvas as WebGpuCanvasLike).getContext("webgpu");
      if (
        !rawContext ||
        typeof rawContext.configure !== "function" ||
        typeof rawContext.getCurrentTexture !== "function"
      ) {
        this.initialized = false;
        return false;
      }

      const format = gpu.getPreferredCanvasFormat?.() ?? "bgra8unorm";
      rawContext.configure({
        device,
        format,
        alphaMode: "premultiplied",
      });

      const nodeModule = device.createShaderModule({
        label: "schematic-node-wgsl",
        code: SCHEMATIC_NODE_WGSL,
      });
      const wireModule = device.createShaderModule({
        label: "schematic-wire-wgsl",
        code: SCHEMATIC_WIRE_WGSL,
      });

      let sharedBindGroupLayout: GpuBindGroupLayoutLike | null = null;
      let pipelineLayout: unknown = "auto";
      if (typeof device.createBindGroupLayout === "function" && typeof device.createPipelineLayout === "function") {
        sharedBindGroupLayout = device.createBindGroupLayout({
          label: "schematic-camera-bgl",
          entries: [
            {
              binding: 0,
              visibility: GPU_SHADER_STAGE_VERTEX,
              buffer: { type: "uniform" },
            },
          ],
        });
        pipelineLayout = device.createPipelineLayout({
          label: "schematic-pipeline-layout",
          bindGroupLayouts: [sharedBindGroupLayout],
        });
      }

      const nodePipeline = device.createRenderPipeline({
        label: "schematic-node-pipeline",
        layout: pipelineLayout,
        vertex: {
          module: nodeModule,
          entryPoint: "vs_main",
          buffers: [
            {
              arrayStride: 32,
              stepMode: "instance",
              attributes: [
                { shaderLocation: 0, offset: 0, format: "float32x4" },
                { shaderLocation: 1, offset: 16, format: "float32x4" },
              ],
            },
            {
              arrayStride: 16,
              stepMode: "instance",
              attributes: [{ shaderLocation: 2, offset: 0, format: "float32x4" }],
            },
          ],
        },
        fragment: {
          module: nodeModule,
          entryPoint: "fs_main",
          targets: [{ format, blend: ALPHA_BLEND }],
        },
        primitive: {
          topology: "triangle-list",
        },
      });

      const wirePipeline = device.createRenderPipeline({
        label: "schematic-wire-pipeline",
        layout: pipelineLayout,
        vertex: {
          module: wireModule,
          entryPoint: "vs_main",
          buffers: [
            {
              arrayStride: 16,
              stepMode: "instance",
              attributes: [{ shaderLocation: 0, offset: 0, format: "float32x4" }],
            },
            {
              arrayStride: 16,
              stepMode: "instance",
              attributes: [{ shaderLocation: 1, offset: 0, format: "float32x4" }],
            },
          ],
        },
        fragment: {
          module: wireModule,
          entryPoint: "fs_main",
          targets: [{ format, blend: ALPHA_BLEND }],
        },
        primitive: {
          topology: "triangle-list",
        },
      });

      const uniformBuffer = device.createBuffer({
        label: "schematic-camera-uniforms",
        size: CAMERA_UNIFORM_BYTES,
        usage: GPU_BUFFER_USAGE.UNIFORM | GPU_BUFFER_USAGE.COPY_DST,
      });

      let nodeBindGroup: GpuBindGroupLike;
      let wireBindGroup: GpuBindGroupLike;
      if (sharedBindGroupLayout) {
        nodeBindGroup = device.createBindGroup({
          label: "schematic-camera-bg",
          layout: sharedBindGroupLayout,
          entries: [{ binding: 0, resource: { buffer: uniformBuffer } }],
        });
        wireBindGroup = nodeBindGroup;
      } else {
        const nodeLayout = nodePipeline.getBindGroupLayout?.(0) ?? {};
        nodeBindGroup = device.createBindGroup({
          label: "schematic-node-camera-bg",
          layout: nodeLayout,
          entries: [{ binding: 0, resource: { buffer: uniformBuffer } }],
        });
        if (typeof wirePipeline.getBindGroupLayout === "function") {
          wireBindGroup = device.createBindGroup({
            label: "schematic-wire-camera-bg",
            layout: wirePipeline.getBindGroupLayout(0),
            entries: [{ binding: 0, resource: { buffer: uniformBuffer } }],
          });
        } else {
          wireBindGroup = nodeBindGroup;
        }
      }

      this.device = device;
      this.context = rawContext;
      this.canvasFormat = format;
      this.sharedBindGroupLayout = sharedBindGroupLayout;
      this.pipelineLayout = pipelineLayout;
      this.nodePipeline = nodePipeline;
      this.wirePipeline = wirePipeline;
      this.uniformBuffer = uniformBuffer;
      this.nodeBindGroup = nodeBindGroup;
      this.wireBindGroup = wireBindGroup;
      this.initialized = true;
      if (options?.enableGlyphPipeline) {
        this.ensureGlyphPipeline();
      }
      if (options?.enableMsdfTextPipeline) {
        this.ensureMsdfTextPipeline();
      }
      return true;
    } catch {
      this.dispose();
      return false;
    }
  }

  /** Lazily compiles `SCHEMATIC_GLYPH_WGSL` and creates the optional SDF glyph render pipeline. */
  public ensureGlyphPipeline(): boolean {
    if (!this.initialized || !this.device || !this.uniformBuffer) {
      return false;
    }
    if (this.glyphPipeline && this.glyphBindGroup) {
      return true;
    }

    const glyphModule = this.device.createShaderModule({
      label: "schematic-glyph-wgsl",
      code: SCHEMATIC_GLYPH_WGSL,
    });
    const glyphPipeline = this.device.createRenderPipeline({
      label: "schematic-glyph-pipeline",
      layout: this.pipelineLayout,
      vertex: {
        module: glyphModule,
        entryPoint: "vs_main",
        buffers: [
          {
            arrayStride: GLYPH_STRIDE * 4,
            stepMode: "instance",
            attributes: [
              { shaderLocation: 0, offset: 0, format: "float32x4" },
              { shaderLocation: 1, offset: 16, format: "float32x4" },
              { shaderLocation: 2, offset: 32, format: "float32x4" },
              { shaderLocation: 3, offset: 48, format: "float32x4" },
            ],
          },
        ],
      },
      fragment: {
        module: glyphModule,
        entryPoint: "fs_main",
        targets: [
          {
            format: this.canvasFormat,
            blend: ALPHA_BLEND,
          },
        ],
      },
      primitive: {
        topology: "triangle-list",
      },
    });

    let glyphBindGroup: GpuBindGroupLike;
    if (this.sharedBindGroupLayout && this.nodeBindGroup) {
      glyphBindGroup = this.nodeBindGroup;
    } else if (typeof glyphPipeline.getBindGroupLayout === "function") {
      glyphBindGroup = this.device.createBindGroup({
        label: "schematic-glyph-camera-bg",
        layout: glyphPipeline.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer: this.uniformBuffer } }],
      });
    } else {
      glyphBindGroup = this.nodeBindGroup ?? {};
    }

    this.glyphPipeline = glyphPipeline;
    this.glyphBindGroup = glyphBindGroup;
    return true;
  }

  /**
   * Lazily compiles `SCHEMATIC_MSDF_TEXT_WGSL`, uploads the built-in 256×96 MSDF font atlas
   * texture + linear sampler, and creates bind groups for GPU MSDF text rendering.
   */
  public ensureMsdfTextPipeline(): boolean {
    if (!this.initialized || !this.device || !this.uniformBuffer) {
      return false;
    }
    if (
      this.msdfTextPipeline &&
      this.msdfAtlasTexture &&
      this.msdfSampler &&
      this.msdfBindGroup &&
      this.msdfCameraBindGroup
    ) {
      return true;
    }
    if (typeof this.device.createTexture !== "function" || typeof this.device.createSampler !== "function") {
      return false;
    }

    const atlas = getBuiltinMsdfFontAtlas();
    const msdfModule = this.device.createShaderModule({
      label: "schematic-msdf-text-wgsl",
      code: SCHEMATIC_MSDF_TEXT_WGSL,
    });

    let msdfTextureBindGroupLayout: GpuBindGroupLayoutLike | null = null;
    let msdfPipelineLayout: unknown = "auto";
    if (
      this.sharedBindGroupLayout &&
      typeof this.device.createBindGroupLayout === "function" &&
      typeof this.device.createPipelineLayout === "function"
    ) {
      msdfTextureBindGroupLayout = this.device.createBindGroupLayout({
        label: "schematic-msdf-atlas-bgl",
        entries: [
          {
            binding: 0,
            visibility: GPU_SHADER_STAGE_FRAGMENT,
            sampler: { type: "filtering" },
          },
          {
            binding: 1,
            visibility: GPU_SHADER_STAGE_FRAGMENT,
            texture: { sampleType: "float" },
          },
        ],
      });
      msdfPipelineLayout = this.device.createPipelineLayout({
        label: "schematic-msdf-pipeline-layout",
        bindGroupLayouts: [this.sharedBindGroupLayout, msdfTextureBindGroupLayout],
      });
    }

    const msdfTextPipeline = this.device.createRenderPipeline({
      label: "schematic-msdf-text-pipeline",
      layout: msdfPipelineLayout,
      vertex: {
        module: msdfModule,
        entryPoint: "vs_main",
        buffers: [
          {
            arrayStride: MSDF_QUAD_STRIDE * 4,
            stepMode: "instance",
            attributes: [
              { shaderLocation: 0, offset: 0, format: "float32x4" },
              { shaderLocation: 1, offset: 16, format: "float32x4" },
              { shaderLocation: 2, offset: 32, format: "float32x4" },
            ],
          },
        ],
      },
      fragment: {
        module: msdfModule,
        entryPoint: "fs_main",
        targets: [
          {
            format: this.canvasFormat,
            blend: ALPHA_BLEND,
          },
        ],
      },
      primitive: {
        topology: "triangle-list",
      },
    });

    const msdfAtlasTexture = this.device.createTexture({
      label: "schematic-msdf-atlas-texture",
      size: { width: atlas.width, height: atlas.height, depthOrArrayLayers: 1 },
      format: "rgba8unorm",
      usage: GPU_TEXTURE_USAGE.TEXTURE_BINDING | GPU_TEXTURE_USAGE.COPY_DST,
    });
    this.device.queue.writeTexture?.(
      { texture: msdfAtlasTexture },
      atlas.pixels,
      { bytesPerRow: atlas.width * 4, rowsPerImage: atlas.height },
      { width: atlas.width, height: atlas.height, depthOrArrayLayers: 1 },
    );

    const msdfSampler = this.device.createSampler({
      label: "schematic-msdf-sampler",
      magFilter: "linear",
      minFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
    });

    let msdfCameraBindGroup: GpuBindGroupLike;
    if (this.sharedBindGroupLayout && this.nodeBindGroup) {
      msdfCameraBindGroup = this.nodeBindGroup;
    } else if (typeof msdfTextPipeline.getBindGroupLayout === "function") {
      msdfCameraBindGroup = this.device.createBindGroup({
        label: "schematic-msdf-camera-bg",
        layout: msdfTextPipeline.getBindGroupLayout(0),
        entries: [{ binding: 0, resource: { buffer: this.uniformBuffer } }],
      });
    } else {
      msdfCameraBindGroup = this.nodeBindGroup ?? {};
    }

    const atlasBindGroupLayout = msdfTextureBindGroupLayout ?? msdfTextPipeline.getBindGroupLayout?.(1) ?? {};
    const msdfBindGroup = this.device.createBindGroup({
      label: "schematic-msdf-atlas-bg",
      layout: atlasBindGroupLayout,
      entries: [
        { binding: 0, resource: msdfSampler },
        { binding: 1, resource: msdfAtlasTexture.createView() },
      ],
    });

    this.msdfTextPipeline = msdfTextPipeline;
    this.msdfAtlasTexture = msdfAtlasTexture;
    this.msdfSampler = msdfSampler;
    this.msdfCameraBindGroup = msdfCameraBindGroup;
    this.msdfBindGroup = msdfBindGroup;
    return true;
  }

  public isReady(): boolean {
    return this.initialized;
  }

  /** Prepares GPU instance buffers directly from `SoaSceneGraph` (zero per-node JS allocations). */
  public prepareFrame(scene: SoaSceneGraph, camera: CameraController, viewport: ViewportSize): PackedGpuInstanceBatch {
    return packSceneForWebGpu(scene, camera, viewport);
  }

  /** Prepares packed SDF vector glyph primitives (stride 16) from visible compiled glyphs. */
  public prepareGlyphFrame(
    scene: SoaSceneGraph,
    camera: CameraController,
    viewport: ViewportSize,
    cells?: ReadonlyMap<string, GlyphCellSource>,
  ): PackedGpuGlyphBatch {
    return packGlyphPrimitivesForWebGpu(scene, camera, viewport, cells);
  }

  /** Prepares packed MSDF text character quads (stride 12) from visible compiled glyphs. */
  public prepareMsdfTextFrame(
    scene: SoaSceneGraph,
    camera: CameraController,
    viewport: ViewportSize,
    cells?: ReadonlyMap<string, GlyphCellSource>,
  ): PackedGpuMsdfTextBatch {
    return packMsdfTextQuadsForWebGpu(scene, camera, viewport, cells);
  }

  private uploadVertexBuffer(
    current: GpuBufferLike | null,
    currentBytes: number,
    minBytes: number,
    label: string,
    data: Float32Array,
  ): { buffer: GpuBufferLike; bytes: number } {
    const device = this.device!;
    const requiredBytes = alignUp4(data.byteLength);
    let buffer = current;
    let bytes = currentBytes;
    if (!buffer || bytes < requiredBytes) {
      buffer?.destroy();
      const nextCapacity = alignUp4(Math.max(requiredBytes, bytes * 2, minBytes));
      buffer = device.createBuffer({
        label,
        size: nextCapacity,
        usage: GPU_BUFFER_USAGE.VERTEX | GPU_BUFFER_USAGE.COPY_DST,
      });
      bytes = nextCapacity;
    }
    device.queue.writeBuffer(buffer, 0, data);
    return { buffer, bytes };
  }

  /**
   * Executes a full WebGPU instanced render pass for nodes, wire segments, optional SDF glyphs,
   * and optional MSDF text quads.
   * Returns `{ rendered: false, backend: "fallback", ... }` when WebGPU is not initialized.
   */
  public renderFrame(
    scene: SoaSceneGraph,
    camera: CameraController,
    viewport: ViewportSize,
    cells?: ReadonlyMap<string, GlyphCellSource>,
  ): WebGpuRenderResult {
    const batch = packSceneForWebGpu(scene, camera, viewport);
    const glyphBatch = cells ? packGlyphPrimitivesForWebGpu(scene, camera, viewport, cells) : null;
    const textBatch = cells ? packMsdfTextQuadsForWebGpu(scene, camera, viewport, cells) : null;
    if (
      !this.initialized ||
      !this.device ||
      !this.context ||
      !this.nodePipeline ||
      !this.wirePipeline ||
      !this.uniformBuffer ||
      !this.nodeBindGroup ||
      !this.wireBindGroup
    ) {
      const res: WebGpuRenderResult = {
        rendered: false,
        backend: "fallback",
        instanceCount: batch.instanceCount,
        wireSegmentCount: batch.wireSegmentCount,
      };
      if (glyphBatch) res.glyphCount = glyphBatch.glyphCount;
      if (textBatch) res.textQuadCount = textBatch.quadCount;
      return res;
    }

    try {
      const camState = camera.getState();
      this.uniformScratch[0] = Math.max(1, viewport.width);
      this.uniformScratch[1] = Math.max(1, viewport.height);
      this.uniformScratch[2] = camState.tx;
      this.uniformScratch[3] = camState.ty;
      this.uniformScratch[4] = camState.zoom;
      this.uniformScratch[5] = 0;
      this.uniformScratch[6] = 0;
      this.uniformScratch[7] = 0;
      this.device.queue.writeBuffer(this.uniformBuffer, 0, this.uniformScratch);

      if (batch.instanceCount > 0) {
        const inst = this.uploadVertexBuffer(
          this.instanceBuffer,
          this.instanceBufferBytes,
          1024,
          "schematic-node-instances",
          batch.instanceData,
        );
        this.instanceBuffer = inst.buffer;
        this.instanceBufferBytes = inst.bytes;

        const extra = this.uploadVertexBuffer(
          this.instanceExtraBuffer,
          this.instanceExtraBufferBytes,
          512,
          "schematic-node-extras",
          batch.instanceExtraData,
        );
        this.instanceExtraBuffer = extra.buffer;
        this.instanceExtraBufferBytes = extra.bytes;
      }

      if (batch.wireSegmentCount > 0) {
        const wire = this.uploadVertexBuffer(
          this.wireBuffer,
          this.wireBufferBytes,
          512,
          "schematic-wire-segments",
          batch.wireSegments,
        );
        this.wireBuffer = wire.buffer;
        this.wireBufferBytes = wire.bytes;

        const wireExtra = this.uploadVertexBuffer(
          this.wireExtraBuffer,
          this.wireExtraBufferBytes,
          512,
          "schematic-wire-extras",
          batch.wireExtraData,
        );
        this.wireExtraBuffer = wireExtra.buffer;
        this.wireExtraBufferBytes = wireExtra.bytes;
      }

      if (glyphBatch && glyphBatch.glyphCount > 0) {
        this.ensureGlyphPipeline();
        const glyph = this.uploadVertexBuffer(
          this.glyphBuffer,
          this.glyphBufferBytes,
          1024,
          "schematic-glyph-instances",
          glyphBatch.glyphData,
        );
        this.glyphBuffer = glyph.buffer;
        this.glyphBufferBytes = glyph.bytes;
      }

      if (textBatch && textBatch.quadCount > 0 && this.ensureMsdfTextPipeline()) {
        const textBuf = this.uploadVertexBuffer(
          this.msdfTextBuffer,
          this.msdfTextBufferBytes,
          1024,
          "schematic-msdf-text-quads",
          textBatch.quadData,
        );
        this.msdfTextBuffer = textBuf.buffer;
        this.msdfTextBufferBytes = textBuf.bytes;
      }

      const encoder = this.device.createCommandEncoder({ label: "schematic-frame-encoder" });
      const view = this.context.getCurrentTexture().createView();
      const pass = encoder.beginRenderPass({
        label: "schematic-render-pass",
        colorAttachments: [
          {
            view,
            loadOp: "clear",
            storeOp: "store",
            clearValue: { r: 0.043, g: 0.071, b: 0.125, a: 1.0 },
          },
        ],
      });

      if (batch.wireSegmentCount > 0 && this.wireBuffer && this.wireExtraBuffer) {
        pass.setPipeline(this.wirePipeline);
        pass.setBindGroup(0, this.wireBindGroup);
        pass.setVertexBuffer(0, this.wireBuffer);
        pass.setVertexBuffer(1, this.wireExtraBuffer);
        pass.draw(6, batch.wireSegmentCount);
      }

      if (batch.instanceCount > 0 && this.instanceBuffer && this.instanceExtraBuffer) {
        pass.setPipeline(this.nodePipeline);
        pass.setBindGroup(0, this.nodeBindGroup);
        pass.setVertexBuffer(0, this.instanceBuffer);
        pass.setVertexBuffer(1, this.instanceExtraBuffer);
        pass.draw(6, batch.instanceCount);
      }

      if (glyphBatch && glyphBatch.glyphCount > 0 && this.glyphPipeline && this.glyphBindGroup && this.glyphBuffer) {
        pass.setPipeline(this.glyphPipeline);
        pass.setBindGroup(0, this.glyphBindGroup);
        pass.setVertexBuffer(0, this.glyphBuffer);
        pass.draw(6, glyphBatch.glyphCount);
      }

      if (
        textBatch &&
        textBatch.quadCount > 0 &&
        this.msdfTextPipeline &&
        this.msdfCameraBindGroup &&
        this.msdfBindGroup &&
        this.msdfTextBuffer
      ) {
        pass.setPipeline(this.msdfTextPipeline);
        pass.setBindGroup(0, this.msdfCameraBindGroup);
        pass.setBindGroup(1, this.msdfBindGroup);
        pass.setVertexBuffer(0, this.msdfTextBuffer);
        pass.draw(6, textBatch.quadCount);
      }

      pass.end();
      this.device.queue.submit([encoder.finish()]);

      const res: WebGpuRenderResult = {
        rendered: true,
        backend: "webgpu",
        instanceCount: batch.instanceCount,
        wireSegmentCount: batch.wireSegmentCount,
      };
      if (glyphBatch) res.glyphCount = glyphBatch.glyphCount;
      if (textBatch) res.textQuadCount = textBatch.quadCount;
      return res;
    } catch {
      const res: WebGpuRenderResult = {
        rendered: false,
        backend: "fallback",
        instanceCount: batch.instanceCount,
        wireSegmentCount: batch.wireSegmentCount,
      };
      if (glyphBatch) res.glyphCount = glyphBatch.glyphCount;
      if (textBatch) res.textQuadCount = textBatch.quadCount;
      return res;
    }
  }

  /** Destroys all owned GPU buffers and textures and resets renderer state cleanly. */
  public dispose(): void {
    this.uniformBuffer?.destroy();
    this.instanceBuffer?.destroy();
    this.instanceExtraBuffer?.destroy();
    this.wireBuffer?.destroy();
    this.wireExtraBuffer?.destroy();
    this.glyphBuffer?.destroy();
    this.msdfTextBuffer?.destroy();
    this.msdfAtlasTexture?.destroy?.();
    this.context?.unconfigure?.();
    this.uniformBuffer = null;
    this.instanceBuffer = null;
    this.instanceBufferBytes = 0;
    this.instanceExtraBuffer = null;
    this.instanceExtraBufferBytes = 0;
    this.wireBuffer = null;
    this.wireBufferBytes = 0;
    this.wireExtraBuffer = null;
    this.wireExtraBufferBytes = 0;
    this.glyphBuffer = null;
    this.glyphBufferBytes = 0;
    this.msdfTextBuffer = null;
    this.msdfTextBufferBytes = 0;
    this.msdfAtlasTexture = null;
    this.msdfSampler = null;
    this.msdfCameraBindGroup = null;
    this.msdfBindGroup = null;
    this.nodeBindGroup = null;
    this.wireBindGroup = null;
    this.glyphBindGroup = null;
    this.nodePipeline = null;
    this.wirePipeline = null;
    this.glyphPipeline = null;
    this.msdfTextPipeline = null;
    this.sharedBindGroupLayout = null;
    this.pipelineLayout = "auto";
    this.context = null;
    this.device = null;
    this.initialized = false;
  }
}
