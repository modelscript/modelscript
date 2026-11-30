// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { CameraController } from "../src/core/camera.js";
import { compileGlyphMarkup } from "../src/engine/glyph-compiler.js";
import { SceneNodeFlags, SoaSceneGraph } from "../src/engine/soa-scene.js";
import {
  SCHEMATIC_GLYPH_WGSL,
  SCHEMATIC_MSDF_TEXT_WGSL,
  WebGpuSchematicRenderer,
  buildBuiltinMsdfFontAtlas,
  getBuiltinMsdfFontAtlas,
  packGlyphPrimitivesForWebGpu,
  packMsdfTextQuadsForWebGpu,
  type GlyphCellSource,
  type GpuBindGroupLike,
  type GpuBufferLike,
  type GpuCanvasContextLike,
  type GpuDeviceLike,
  type GpuRenderPipelineLike,
  type GpuSamplerLike,
  type GpuTextureLike,
  type WebGpuCanvasLike,
  type WebGpuLike,
} from "../src/renderers/index.js";

interface RecordedGpuBuffer extends GpuBufferLike {
  readonly id: number;
  readonly label: string;
  readonly size: number;
  destroyed: boolean;
}

function createGlyphMockGpuHarness() {
  let nextBufferId = 1;
  const shaderModules: Array<{ label: string; code: string }> = [];
  const pipelines: Array<{ label: string; handle: GpuRenderPipelineLike }> = [];
  const buffers: RecordedGpuBuffer[] = [];
  const writes: Array<{ label: string; snapshot: Float32Array }> = [];
  const drawCalls: Array<{ pipelineLabel: string; vertexCount: number; instanceCount: number | undefined }> = [];

  const device: GpuDeviceLike = {
    queue: {
      writeBuffer(buffer, _offset, data) {
        const rec = buffer as RecordedGpuBuffer;
        const view =
          data instanceof ArrayBuffer
            ? new Float32Array(data.slice(0))
            : new Float32Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
        writes.push({ label: rec.label, snapshot: view });
      },
      submit() {},
    },
    createShaderModule(descriptor) {
      const label = descriptor.label ?? "unnamed";
      shaderModules.push({ label, code: descriptor.code });
      return { label };
    },
    createBindGroupLayout(descriptor) {
      return { label: String(descriptor["label"] ?? "bgl") };
    },
    createPipelineLayout(descriptor) {
      return { label: String(descriptor["label"] ?? "pl") };
    },
    createRenderPipeline(descriptor) {
      const label = String(descriptor["label"] ?? `pipeline_${pipelines.length}`);
      const handle: GpuRenderPipelineLike = {
        getBindGroupLayout: () => ({ label: `${label}:bgl0` }),
      };
      pipelines.push({ label, handle });
      return handle;
    },
    createBuffer(descriptor) {
      const rec: RecordedGpuBuffer = {
        id: nextBufferId++,
        label: descriptor.label ?? "unnamed",
        size: descriptor.size,
        destroyed: false,
        destroy() {
          rec.destroyed = true;
        },
      };
      buffers.push(rec);
      return rec;
    },
    createBindGroup(descriptor): GpuBindGroupLike {
      return { label: String(descriptor["label"] ?? "bg") };
    },
    createCommandEncoder() {
      return {
        beginRenderPass() {
          let activePipeline = "";
          return {
            setPipeline(pipeline) {
              activePipeline = pipelines.find((p) => p.handle === pipeline)?.label ?? "unknown";
            },
            setBindGroup() {},
            setVertexBuffer() {},
            draw(vertexCount, instanceCount) {
              drawCalls.push({ pipelineLabel: activePipeline, vertexCount, instanceCount });
            },
            end() {},
          };
        },
        finish() {
          return {};
        },
      };
    },
  };

  const gpuContext: GpuCanvasContextLike = {
    configure() {},
    getCurrentTexture() {
      return { createView: () => ({}) };
    },
    unconfigure() {},
  };

  const canvas: WebGpuCanvasLike = {
    width: 1280,
    height: 800,
    getContext(id) {
      return id === "webgpu" ? gpuContext : null;
    },
  };

  const gpu: WebGpuLike = {
    async requestAdapter() {
      return {
        async requestDevice() {
          return device;
        },
      };
    },
    getPreferredCanvasFormat: () => "bgra8unorm",
  };

  return { gpu, canvas, shaderModules, pipelines, buffers, writes, drawCalls };
}

describe("Track 15: 2D Full Vector SDF Glyph & MSDF Text WebGPU Pipeline", () => {
  test("SCHEMATIC_GLYPH_WGSL and SCHEMATIC_MSDF_TEXT_WGSL contain entry points, SDF primitives, and MSDF median-of-3 math", () => {
    // Vector SDF shader checks
    assert.ok(SCHEMATIC_GLYPH_WGSL.includes("@vertex"));
    assert.ok(SCHEMATIC_GLYPH_WGSL.includes("fn vs_main"));
    assert.ok(SCHEMATIC_GLYPH_WGSL.includes("@fragment"));
    assert.ok(SCHEMATIC_GLYPH_WGSL.includes("fn fs_main"));
    assert.ok(SCHEMATIC_GLYPH_WGSL.includes("fwidth("));
    assert.ok(SCHEMATIC_GLYPH_WGSL.includes("sdRoundedBox"));
    assert.ok(SCHEMATIC_GLYPH_WGSL.includes("sdEllipse"));
    assert.ok(SCHEMATIC_GLYPH_WGSL.includes("cos(angleRad)") && SCHEMATIC_GLYPH_WGSL.includes("sin(angleRad)"));

    // MSDF text shader checks
    assert.ok(SCHEMATIC_MSDF_TEXT_WGSL.includes("@vertex"));
    assert.ok(SCHEMATIC_MSDF_TEXT_WGSL.includes("fn vs_main"));
    assert.ok(SCHEMATIC_MSDF_TEXT_WGSL.includes("@fragment"));
    assert.ok(SCHEMATIC_MSDF_TEXT_WGSL.includes("fn fs_main"));
    assert.ok(SCHEMATIC_MSDF_TEXT_WGSL.includes("fwidth("));
    assert.ok(SCHEMATIC_MSDF_TEXT_WGSL.includes("textureSample("));
    assert.ok(SCHEMATIC_MSDF_TEXT_WGSL.includes("max(min(r, g), min(max(r, g), b))"));
  });

  test("packGlyphPrimitivesForWebGpu packs rect, circle, and ellipse primitives accurately with transforms and frustum culling", () => {
    const scene = new SoaSceneGraph(64);
    scene.upsertNode({
      id: "n_shapes",
      x: 100,
      y: 200,
      width: 120,
      height: 80,
      angleDeg: 0,
      opacity: 0.5,
      flags: SceneNodeFlags.VISIBLE,
    });
    scene.upsertNode({
      id: "n_rot",
      x: 300,
      y: 200,
      width: 80,
      height: 40,
      angleDeg: 90,
      opacity: 1,
      flags: SceneNodeFlags.VISIBLE,
    });
    scene.upsertNode({
      id: "n_offscreen",
      x: 5000,
      y: 5000,
      width: 80,
      height: 40,
      flags: SceneNodeFlags.VISIBLE,
    });

    const glyphShapes = compileGlyphMarkup([
      {
        tagName: "rect",
        selector: "body",
        attrs: {
          x: 10,
          y: 5,
          width: 100,
          height: 70,
          rx: 6,
          fill: "#ff0000",
          stroke: "#00ff00",
          "stroke-width": 2,
        },
      },
      {
        tagName: "circle",
        selector: "dot",
        attrs: {
          cx: 60,
          cy: 40,
          r: 15,
          fill: "rgb(0, 0, 255)",
          stroke: "none",
        },
      },
      {
        tagName: "ellipse",
        selector: "oval",
        attrs: {
          cx: 80,
          cy: 50,
          rx: 20,
          ry: 10,
          fill: "none",
          stroke: "#ffffff",
          strokeWidth: 3,
        },
      },
    ]);

    const glyphRot = compileGlyphMarkup([
      {
        tagName: "g",
        attrs: { transform: "translate(10, 0)" },
        children: [
          {
            tagName: "rect",
            attrs: { x: 0, y: 0, width: 20, height: 10, rx: 2, fill: "#38bdf8", stroke: "#0f172a", strokeWidth: 1.5 },
          },
        ],
      },
    ]);

    const glyphOffscreen = compileGlyphMarkup([{ tagName: "rect", attrs: { width: 80, height: 40, fill: "#ffffff" } }]);

    const cells = new Map<string, GlyphCellSource>([
      ["n_shapes", { getCompiledGlyph: () => glyphShapes }],
      ["n_rot", { getCompiledGlyph: () => glyphRot }],
      ["n_offscreen", { getCompiledGlyph: () => glyphOffscreen }],
    ]);

    const camera = new CameraController({ initial: { tx: 0, ty: 0, zoom: 1 } });
    const viewport = { width: 1024, height: 768 };

    // Empty/omitted cells yields empty batch
    const emptyBatch = packGlyphPrimitivesForWebGpu(scene, camera, viewport);
    assert.equal(emptyBatch.glyphCount, 0);
    assert.equal(emptyBatch.stride, 16);
    assert.equal(emptyBatch.glyphData.length, 0);

    const batch = packGlyphPrimitivesForWebGpu(scene, camera, viewport, cells);
    assert.equal(batch.stride, 16);
    assert.equal(batch.glyphCount, 4);
    assert.equal(batch.glyphData.length, 4 * 16);

    const d = batch.glyphData;

    // 0: rect inside n_shapes at (100+10+50, 200+5+35) = (160, 240), half=(50, 35)
    assert.ok(Math.abs(d[0]! - 160) < 1e-4);
    assert.ok(Math.abs(d[1]! - 240) < 1e-4);
    assert.ok(Math.abs(d[2]! - 50) < 1e-4);
    assert.ok(Math.abs(d[3]! - 35) < 1e-4);
    assert.ok(Math.abs(d[4]! - 0) < 1e-5); // angleRad
    assert.equal(d[5], 0); // kind = 0 (rect)
    assert.equal(d[6], 6); // cornerRadius
    assert.equal(d[7], 2); // strokeWidth
    assert.ok(Math.abs(d[8]! - 1) < 1e-4); // fillR
    assert.ok(Math.abs(d[9]! - 0) < 1e-4); // fillG
    assert.ok(Math.abs(d[10]! - 0) < 1e-4); // fillB
    assert.ok(Math.abs(d[11]! - 0.5) < 1e-4); // fillA * nodeOpacity
    assert.ok(Math.abs(d[12]! - 0) < 1e-4); // strokeR
    assert.ok(Math.abs(d[13]! - 1) < 1e-4); // strokeG
    assert.ok(Math.abs(d[14]! - 0) < 1e-4); // strokeB
    assert.ok(Math.abs(d[15]! - 0.5) < 1e-4); // strokeA * nodeOpacity

    // 1: circle inside n_shapes at (100+60, 200+40) = (160, 240), half=(15, 15), kind=1
    const o1 = 16;
    assert.ok(Math.abs(d[o1]! - 160) < 1e-4);
    assert.ok(Math.abs(d[o1 + 1]! - 240) < 1e-4);
    assert.ok(Math.abs(d[o1 + 2]! - 15) < 1e-4);
    assert.ok(Math.abs(d[o1 + 3]! - 15) < 1e-4);
    assert.equal(d[o1 + 5], 1); // kind = 1 (circle/ellipse)
    assert.equal(d[o1 + 7], 0); // stroke = "none" -> strokeWidth = 0
    assert.ok(Math.abs(d[o1 + 10]! - 1) < 1e-4); // blue fill
    assert.ok(Math.abs(d[o1 + 11]! - 0.5) < 1e-4);
    assert.equal(d[o1 + 15], 0); // strokeA = 0

    // 2: ellipse inside n_shapes at (100+80, 200+50) = (180, 250), half=(20, 10), kind=1
    const o2 = 32;
    assert.ok(Math.abs(d[o2]! - 180) < 1e-4);
    assert.ok(Math.abs(d[o2 + 1]! - 250) < 1e-4);
    assert.ok(Math.abs(d[o2 + 2]! - 20) < 1e-4);
    assert.ok(Math.abs(d[o2 + 3]! - 10) < 1e-4);
    assert.equal(d[o2 + 5], 1); // kind = 1
    assert.equal(d[o2 + 7], 3); // strokeWidth
    assert.equal(d[o2 + 11], 0); // fill = "none" -> fillA = 0
    assert.ok(Math.abs(d[o2 + 12]! - 1) < 1e-4); // white stroke
    assert.ok(Math.abs(d[o2 + 15]! - 0.5) < 1e-4);

    // 3: rotated rect inside n_rot (center 340, 220, size 80x40, angleDeg=90, translate(10,0) -> local (20, 5) vs center (40,20) = (-20, -15) -> rotated 90deg = (15, -20))
    const o3 = 48;
    assert.ok(Math.abs(d[o3]! - 355) < 1e-4);
    assert.ok(Math.abs(d[o3 + 1]! - 200) < 1e-4);
    assert.ok(Math.abs(d[o3 + 2]! - 10) < 1e-4);
    assert.ok(Math.abs(d[o3 + 3]! - 5) < 1e-4);
    assert.ok(Math.abs(d[o3 + 4]! - Math.PI / 2) < 1e-4);
    assert.equal(d[o3 + 5], 0);
  });

  test("packMsdfTextQuadsForWebGpu emits normalized UV character quads for <text> primitives", () => {
    const scene = new SoaSceneGraph(64);
    scene.upsertNode({
      id: "node_lbl",
      x: 100,
      y: 100,
      width: 120,
      height: 60,
      opacity: 0.8,
      flags: SceneNodeFlags.VISIBLE,
    });
    scene.upsertNode({
      id: "node_hidden",
      x: 9000,
      y: 9000,
      width: 80,
      height: 40,
      flags: SceneNodeFlags.VISIBLE,
    });

    const glyph = compileGlyphMarkup([
      { tagName: "rect", attrs: { width: 120, height: 60, fill: "#1e293b" } },
      {
        tagName: "text",
        selector: "label",
        attrs: {
          x: 60,
          y: 30,
          "font-size": 10,
          "text-anchor": "middle",
          "dominant-baseline": "central",
          fill: "#00ff80",
        },
        textContent: "R1 A",
      },
    ]);

    const cells = new Map<string, GlyphCellSource>([
      ["node_lbl", { getCompiledGlyph: () => glyph }],
      ["node_hidden", { getCompiledGlyph: () => glyph }],
    ]);

    const camera = new CameraController({ initial: { tx: 0, ty: 0, zoom: 1 } });
    const batch = packMsdfTextQuadsForWebGpu(scene, camera, { width: 800, height: 600 }, cells);

    // "R1 A" has 3 non-whitespace characters ('R', '1', 'A')
    assert.equal(batch.stride, 12);
    assert.equal(batch.quadCount, 3);
    assert.equal(batch.quadData.length, 3 * 12);

    const q = batch.quadData;
    const uvs: Array<[number, number, number, number]> = [];
    for (let i = 0; i < batch.quadCount; i++) {
      const off = i * 12;
      const w = q[off + 2]!;
      const h = q[off + 3]!;
      const u0 = q[off + 4]!;
      const v0 = q[off + 5]!;
      const u1 = q[off + 6]!;
      const v1 = q[off + 7]!;
      const r = q[off + 8]!;
      const g = q[off + 9]!;
      const b = q[off + 10]!;
      const a = q[off + 11]!;

      assert.ok(w > 0 && h === 10);
      assert.ok(u0 >= 0 && u0 < u1 && u1 <= 1, "u coordinates must be normalized in [0, 1]");
      assert.ok(v0 >= 0 && v0 < v1 && v1 <= 1, "v coordinates must be normalized in [0, 1]");
      assert.ok(Math.abs(r - 0) < 1e-4);
      assert.ok(Math.abs(g - 1) < 1e-4);
      assert.ok(Math.abs(b - 128 / 255) < 1e-3);
      assert.ok(Math.abs(a - 0.8) < 1e-4);
      uvs.push([u0, v0, u1, v1]);
    }

    // Characters advance monotonically from left to right
    assert.ok(q[0]! < q[12]! && q[12]! < q[24]!);
    // Distinct characters get distinct atlas UV cells
    assert.notDeepEqual(uvs[0], uvs[1]);
    assert.notDeepEqual(uvs[1], uvs[2]);
  });

  test("WebGpuSchematicRenderer supports optional glyphPipeline + glyphBuffer and destroys glyphBuffer on dispose", async () => {
    const harness = createGlyphMockGpuHarness();
    const renderer = new WebGpuSchematicRenderer();

    const ok = await renderer.initialize(harness.canvas, harness.gpu);
    assert.equal(ok, true);
    // Default initialization preserves exact 2 shader modules & 2 pipelines
    assert.equal(harness.shaderModules.length, 2);
    assert.equal(harness.pipelines.length, 2);

    const scene = new SoaSceneGraph(128);
    scene.upsertNode({ id: "g0", x: 40, y: 40, width: 60, height: 40, flags: SceneNodeFlags.VISIBLE });
    const glyph = compileGlyphMarkup([
      { tagName: "rect", attrs: { width: 60, height: 40, rx: 4, fill: "#1e293b", stroke: "#38bdf8", strokeWidth: 2 } },
      { tagName: "circle", attrs: { cx: 30, cy: 20, r: 8, fill: "#f59e0b" } },
    ]);
    const cells = new Map<string, GlyphCellSource>([["g0", { getCompiledGlyph: () => glyph }]]);

    const camera = new CameraController({ initial: { tx: 0, ty: 0, zoom: 1 } });
    const viewport = { width: 1280, height: 800 };

    const res1 = renderer.renderFrame(scene, camera, viewport, cells);
    assert.equal(res1.rendered, true);
    assert.equal(res1.glyphCount, 2);
    assert.ok(harness.pipelines.some((p) => p.label === "schematic-glyph-pipeline"));
    assert.ok(harness.writes.some((w) => w.label === "schematic-glyph-instances"));
    assert.ok(
      harness.drawCalls.some(
        (d) => d.pipelineLabel === "schematic-glyph-pipeline" && d.vertexCount === 6 && d.instanceCount === 2,
      ),
    );

    // Grow beyond initial 1024-byte glyphBuffer -> old buffer destroyed, new buffer created
    for (let i = 1; i < 30; i++) {
      const id = `g${i}`;
      scene.upsertNode({ id, x: 40 + i * 20, y: 40, width: 60, height: 40, flags: SceneNodeFlags.VISIBLE });
      cells.set(id, { getCompiledGlyph: () => glyph });
    }
    const prevGlyphBuf = harness.buffers.find((b) => b.label === "schematic-glyph-instances")!;
    const res2 = renderer.renderFrame(scene, camera, viewport, cells);
    assert.equal(res2.rendered, true);
    assert.equal(res2.glyphCount, 60);
    assert.equal(prevGlyphBuf.destroyed, true);

    renderer.dispose();
    assert.equal(renderer.isReady(), false);
    assert.ok(harness.buffers.every((b) => b.destroyed));
  });
});

interface RecordedGpuTexture extends GpuTextureLike {
  readonly label: string;
  readonly width: number;
  readonly height: number;
  readonly format: string;
  destroyed: boolean;
}

function createMsdfMockGpuHarness() {
  const base = createGlyphMockGpuHarness();
  const textures: RecordedGpuTexture[] = [];
  const samplers: Array<{ label: string; handle: GpuSamplerLike }> = [];
  const textureWrites: Array<{ label: string; bytes: number; width: number; height: number }> = [];
  const bindGroupCalls: Array<{ label: string; groupBindings: Array<{ slot: number; label: string }> }> = [];
  const renderPassDraws: Array<{
    pipelineLabel: string;
    vertexCount: number;
    instanceCount: number | undefined;
    bindGroups: Array<{ index: number; label: string }>;
  }> = [];

  const innerDevice = (() => {
    let resolved: GpuDeviceLike | null = null;
    return async () => {
      if (!resolved) {
        const adapter = await base.gpu.requestAdapter();
        resolved = await adapter!.requestDevice();
      }
      return resolved!;
    };
  })();

  const gpu: WebGpuLike = {
    async requestAdapter() {
      const baseDevice = await innerDevice();
      const device: GpuDeviceLike = {
        ...baseDevice,
        queue: {
          ...baseDevice.queue,
          writeTexture(destination, data, _dataLayout, size) {
            const rec = destination.texture as RecordedGpuTexture;
            const dims = Array.isArray(size)
              ? { width: size[0], height: size[1] }
              : (size as { width: number; height: number });
            const bytes = data instanceof ArrayBuffer ? data.byteLength : data.byteLength;
            textureWrites.push({ label: rec.label, bytes, width: dims.width, height: dims.height });
          },
        },
        createTexture(descriptor) {
          const dims = Array.isArray(descriptor.size)
            ? { width: descriptor.size[0], height: descriptor.size[1] }
            : (descriptor.size as { width: number; height: number });
          const rec: RecordedGpuTexture = {
            label: descriptor.label ?? "unnamed-texture",
            width: dims.width,
            height: dims.height,
            format: descriptor.format,
            destroyed: false,
            createView: () => ({ label: `${descriptor.label ?? "unnamed"}:view` }),
            destroy() {
              rec.destroyed = true;
            },
          };
          textures.push(rec);
          return rec;
        },
        createSampler(descriptor) {
          const label = String(descriptor?.["label"] ?? "unnamed-sampler");
          const handle: GpuSamplerLike = { label };
          samplers.push({ label, handle });
          return handle;
        },
        createBindGroup(descriptor) {
          const bg = baseDevice.createBindGroup(descriptor);
          const entries = (descriptor["entries"] as Array<{ binding: number; resource: { label?: string } }>) ?? [];
          bindGroupCalls.push({
            label: String(descriptor["label"] ?? "bg"),
            groupBindings: entries.map((e) => ({ slot: e.binding, label: String(e.resource?.label ?? "res") })),
          });
          return bg;
        },
        createCommandEncoder(descriptor) {
          const enc = baseDevice.createCommandEncoder(descriptor);
          return {
            beginRenderPass(passDesc) {
              const pass = enc.beginRenderPass(passDesc);
              let activePipeline = "";
              let activeBindGroups: Array<{ index: number; label: string }> = [];
              return {
                setPipeline(pipeline) {
                  pass.setPipeline(pipeline);
                  activePipeline = base.pipelines.find((p) => p.handle === pipeline)?.label ?? "unknown";
                },
                setBindGroup(index, bindGroup) {
                  pass.setBindGroup(index, bindGroup);
                  activeBindGroups.push({ index, label: bindGroup.label ?? "bg" });
                },
                setVertexBuffer(slot, buffer, offset, size) {
                  pass.setVertexBuffer(slot, buffer, offset, size);
                },
                draw(vertexCount, instanceCount, firstVertex, firstInstance) {
                  pass.draw(vertexCount, instanceCount, firstVertex, firstInstance);
                  renderPassDraws.push({
                    pipelineLabel: activePipeline,
                    vertexCount,
                    instanceCount,
                    bindGroups: [...activeBindGroups],
                  });
                  activeBindGroups = [];
                },
                end() {
                  pass.end();
                },
              };
            },
            finish() {
              return enc.finish();
            },
          };
        },
      };
      return {
        async requestDevice() {
          return device;
        },
      };
    },
    getPreferredCanvasFormat: base.gpu.getPreferredCanvasFormat,
  };

  return {
    ...base,
    gpu,
    textures,
    samplers,
    textureWrites,
    bindGroupCalls,
    renderPassDraws,
  };
}

describe("Track 19: Built-In Pre-Baked MSDF Font Atlas & Live GPU Text Pipeline", () => {
  test("getBuiltinMsdfFontAtlas produces deterministic 256x96 RGBA atlas with all 95 ASCII glyphs and inside/outside SDF values", () => {
    const atlas = getBuiltinMsdfFontAtlas();
    assert.equal(getBuiltinMsdfFontAtlas(), atlas, "getBuiltinMsdfFontAtlas must return memoized instance");
    const rebuilt = buildBuiltinMsdfFontAtlas();
    assert.deepEqual(rebuilt.pixels, atlas.pixels);

    assert.equal(atlas.width, 256);
    assert.equal(atlas.height, 96);
    assert.equal(atlas.cellSize, 16);
    assert.equal(atlas.pxRange, 4);
    assert.ok(atlas.pixels instanceof Uint8Array);
    assert.equal(atlas.pixels.length, 256 * 96 * 4);
    assert.equal(atlas.glyphs.size, 95);

    for (let code = 32; code <= 126; code++) {
      const ch = String.fromCharCode(code);
      const metric = atlas.glyphs.get(ch);
      assert.ok(metric, `Missing ASCII glyph metric for code ${code} (${ch})`);
      assert.equal(metric.char, ch);
      assert.equal(metric.code, code);
      assert.ok(metric.u0 >= 0 && metric.u0 < metric.u1 && metric.u1 <= 1);
      assert.ok(metric.v0 >= 0 && metric.v0 < metric.v1 && metric.v1 <= 1);
      assert.ok(metric.advance > 0);
      assert.ok(metric.width > 0);
      assert.ok(metric.height > 0);
    }

    // Verify RGBA invariants across entire atlas (R=G=B, A=255)
    for (let i = 0; i < atlas.pixels.length; i += 4) {
      assert.equal(atlas.pixels[i], atlas.pixels[i + 1]);
      assert.equal(atlas.pixels[i + 1], atlas.pixels[i + 2]);
      assert.equal(atlas.pixels[i + 3], 255);
    }

    const inspectCell = (code: number) => {
      const idx = code - 32;
      const col = idx % 16;
      const row = Math.floor(idx / 16);
      const cellX = col * 16;
      const cellY = row * 16;
      const sampleAt = (x: number, y: number) => atlas.pixels[((cellY + y) * atlas.width + (cellX + x)) * 4]!;
      let insideCount = 0;
      let outsideCount = 0;
      for (let y = 0; y < 16; y++) {
        for (let x = 0; x < 16; x++) {
          const v = sampleAt(x, y);
          if (v > 128) insideCount++;
          if (v < 128) outsideCount++;
        }
      }
      return { sampleAt, insideCount, outsideCount };
    };

    // 'A' (65): strokes + crossbar inside (> 128), corners & lower interior outside (< 128)
    const cellA = inspectCell(65);
    assert.ok(cellA.insideCount > 10, "Glyph 'A' should have inside (> 128) stroke pixels");
    assert.ok(cellA.outsideCount > 50, "Glyph 'A' should have outside (< 128) background pixels");
    assert.ok(cellA.sampleAt(8, 8) > 128, "Crossbar center of 'A' should be inside stroke (> 128)");
    assert.ok(cellA.sampleAt(0, 0) < 128, "Corner of 'A' cell should be outside (< 128)");
    assert.ok(cellA.sampleAt(8, 12) < 128, "Lower hollow of 'A' should be outside (< 128)");

    // '0' (48): perimeter loop inside (> 128), center hollow & corners outside (< 128)
    const cell0 = inspectCell(48);
    assert.ok(cell0.insideCount > 10, "Glyph '0' should have inside (> 128) stroke pixels");
    assert.ok(cell0.outsideCount > 50, "Glyph '0' should have outside (< 128) background pixels");
    assert.ok(cell0.sampleAt(8, 3) > 128, "Top arc of '0' should be inside stroke (> 128)");
    assert.ok(cell0.sampleAt(8, 8) < 128, "Center hollow of '0' should be outside (< 128)");
    assert.ok(cell0.sampleAt(0, 0) < 128, "Corner of '0' cell should be outside (< 128)");

    // ' ' (32): completely outside (< 128)
    const cellSpace = inspectCell(32);
    assert.equal(cellSpace.insideCount, 0);
    assert.equal(cellSpace.outsideCount, 256);
  });

  test("packMsdfTextQuadsForWebGpu uses exact atlas UVs and WebGpuSchematicRenderer manages MSDF GPU texture/buffer lifecycle", async () => {
    const atlas = getBuiltinMsdfFontAtlas();
    const scene = new SoaSceneGraph(64);
    scene.upsertNode({
      id: "n0",
      x: 50,
      y: 80,
      width: 140,
      height: 60,
      opacity: 1,
      flags: SceneNodeFlags.VISIBLE,
    });

    const textGlyph = compileGlyphMarkup([
      {
        tagName: "text",
        attrs: {
          x: 70,
          y: 30,
          "font-size": 12,
          "text-anchor": "middle",
          fill: "#e2e8f0",
        },
        textContent: "A0!",
      },
    ]);
    const cells = new Map<string, GlyphCellSource>([["n0", { getCompiledGlyph: () => textGlyph }]]);
    const camera = new CameraController({ initial: { tx: 0, ty: 0, zoom: 1 } });
    const viewport = { width: 1280, height: 800 };

    const packed = packMsdfTextQuadsForWebGpu(scene, camera, viewport, cells);
    assert.equal(packed.quadCount, 3);
    assert.equal(packed.stride, 12);

    const expectedChars = ["A", "0", "!"];
    for (let i = 0; i < expectedChars.length; i++) {
      const metric = atlas.glyphs.get(expectedChars[i]!)!;
      const off = i * 12;
      assert.ok(Math.abs(packed.quadData[off + 4]! - metric.u0) < 1e-6);
      assert.ok(Math.abs(packed.quadData[off + 5]! - metric.v0) < 1e-6);
      assert.ok(Math.abs(packed.quadData[off + 6]! - metric.u1) < 1e-6);
      assert.ok(Math.abs(packed.quadData[off + 7]! - metric.v1) < 1e-6);
    }

    const harness = createMsdfMockGpuHarness();
    const renderer = new WebGpuSchematicRenderer();
    assert.equal(renderer.ensureMsdfTextPipeline(), false, "Cannot ensure MSDF pipeline before initialize");

    const ok = await renderer.initialize(harness.canvas, harness.gpu);
    assert.equal(ok, true);
    assert.equal(renderer.msdfTextPipeline, null);
    assert.equal(renderer.msdfAtlasTexture, null);

    // prepareMsdfTextFrame delegates to atlas-backed packing
    const prepared = renderer.prepareMsdfTextFrame(scene, camera, viewport, cells);
    assert.deepEqual(prepared, packed);

    // ensureMsdfTextPipeline creates pipeline, 256x96 atlas texture, sampler, and bind group
    assert.equal(renderer.ensureMsdfTextPipeline(), true);
    assert.ok(renderer.msdfTextPipeline);
    assert.ok(renderer.msdfAtlasTexture);
    assert.ok(renderer.msdfSampler);
    assert.ok(renderer.msdfBindGroup);
    assert.equal(harness.textures.length, 1);
    assert.equal(harness.textures[0]!.width, 256);
    assert.equal(harness.textures[0]!.height, 96);
    assert.equal(harness.textures[0]!.format, "rgba8unorm");
    assert.equal(harness.textureWrites.length, 1);
    assert.equal(harness.textureWrites[0]!.bytes, 256 * 96 * 4);
    assert.equal(harness.samplers.length, 1);
    assert.ok(harness.pipelines.some((p) => p.label === "schematic-msdf-text-pipeline"));

    // Idempotent second call reuses texture/sampler/pipeline
    assert.equal(renderer.ensureMsdfTextPipeline(), true);
    assert.equal(harness.textures.length, 1);
    assert.equal(harness.samplers.length, 1);

    // renderFrame uploads msdfTextBuffer and issues draw(6, 3) with group 0 + group 1 bound
    const res1 = renderer.renderFrame(scene, camera, viewport, cells);
    assert.equal(res1.rendered, true);
    assert.equal(res1.textQuadCount, 3);
    assert.ok(renderer.msdfTextBuffer);
    assert.ok(harness.writes.some((w) => w.label === "schematic-msdf-text-quads"));
    const msdfDraw = harness.renderPassDraws.find((d) => d.pipelineLabel === "schematic-msdf-text-pipeline");
    assert.ok(msdfDraw);
    assert.equal(msdfDraw.vertexCount, 6);
    assert.equal(msdfDraw.instanceCount, 3);
    assert.equal(msdfDraw.bindGroups.length, 2);
    assert.equal(msdfDraw.bindGroups[0]!.index, 0);
    assert.equal(msdfDraw.bindGroups[1]!.index, 1);

    // Grow text quads past initial 1024-byte msdfTextBuffer -> previous buffer destroyed, new buffer allocated
    const longGlyph = compileGlyphMarkup([
      {
        tagName: "text",
        attrs: { x: 10, y: 20, "font-size": 10, fill: "#ffffff" },
        textContent: "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789",
      },
    ]);
    cells.set("n0", { getCompiledGlyph: () => longGlyph });
    const prevTextBuf = harness.buffers.find((b) => b.label === "schematic-msdf-text-quads")!;
    const res2 = renderer.renderFrame(scene, camera, viewport, cells);
    assert.equal(res2.rendered, true);
    assert.equal(res2.textQuadCount, 36);
    assert.equal(prevTextBuf.destroyed, true);

    // dispose destroys msdfTextBuffer + msdfAtlasTexture and resets all MSDF resources
    renderer.dispose();
    assert.equal(renderer.isReady(), false);
    assert.equal(renderer.msdfTextPipeline, null);
    assert.equal(renderer.msdfAtlasTexture, null);
    assert.equal(renderer.msdfSampler, null);
    assert.equal(renderer.msdfBindGroup, null);
    assert.equal(renderer.msdfTextBuffer, null);
    assert.ok(harness.buffers.every((b) => b.destroyed));
    assert.ok(harness.textures.every((t) => t.destroyed));
  });
});
