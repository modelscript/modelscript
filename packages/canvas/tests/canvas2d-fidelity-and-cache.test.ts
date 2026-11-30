// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { CameraController } from "../src/core/camera.js";
import {
  SceneNodeFlags,
  SoaSceneGraph,
  UnifiedGraph,
  compileGlyphMarkup,
  paintGlyphToCanvas2D,
  type Canvas2DContextLike,
} from "../src/engine/index.js";
import {
  SCHEMATIC_NODE_WGSL,
  SCHEMATIC_WIRE_WGSL,
  WebGpuSchematicRenderer,
  packSceneForWebGpu,
} from "../src/renderers/index.js";

interface GradientStopRecord {
  offset: number;
  color: string;
}

interface MockGradient {
  kind: "linear" | "radial";
  args: number[];
  stops: GradientStopRecord[];
  addColorStop(offset: number, color: string): void;
}

interface PaintEvent {
  op: "fill" | "stroke" | "fillText";
  alpha: number;
  fillStyle: string | unknown;
  strokeStyle: string | unknown;
  lineCap?: string | undefined;
  lineJoin?: string | undefined;
  font?: string | undefined;
  text?: string | undefined;
  arg?: unknown;
}

function createFidelityCanvas2D(options: { supportGradients?: boolean; supportPatterns?: boolean } = {}) {
  const events: PaintEvent[] = [];
  const lineDashes: number[][] = [];
  const createdGradients: MockGradient[] = [];
  const createdPatterns: Array<{ image: unknown; repetition: string; token: unknown }> = [];
  const transforms: Array<[number, number, number, number, number, number]> = [];
  const roundRects: Array<{ x: number; y: number; w: number; h: number; r: number | number[] }> = [];
  const drawImages: unknown[][] = [];
  const moves: Array<{ x: number; y: number }> = [];
  const lines: Array<{ x: number; y: number }> = [];
  let closePathCount = 0;

  const ctx: Canvas2DContextLike = {
    fillStyle: "#000",
    strokeStyle: "#000",
    lineWidth: 1,
    globalAlpha: 1,
    font: "12px sans-serif",
    textAlign: "left",
    textBaseline: "middle",
    save: () => undefined,
    restore: () => undefined,
    translate: () => undefined,
    rotate: () => undefined,
    scale: () => undefined,
    transform: (a, b, c, d, e, f) => {
      transforms.push([a, b, c, d, e, f]);
    },
    beginPath: () => undefined,
    closePath: () => {
      closePathCount++;
    },
    moveTo: (x, y) => {
      moves.push({ x, y });
    },
    lineTo: (x, y) => {
      lines.push({ x, y });
    },
    rect: () => undefined,
    roundRect: (x, y, w, h, r) => {
      roundRects.push({ x, y, w, h, r });
    },
    arc: () => undefined,
    ellipse: () => undefined,
    fill: (path?: unknown) => {
      events.push({
        op: "fill",
        alpha: ctx.globalAlpha,
        fillStyle: ctx.fillStyle,
        strokeStyle: ctx.strokeStyle,
        lineCap: ctx.lineCap,
        lineJoin: ctx.lineJoin,
        arg: path,
      });
    },
    stroke: (path?: unknown) => {
      events.push({
        op: "stroke",
        alpha: ctx.globalAlpha,
        fillStyle: ctx.fillStyle,
        strokeStyle: ctx.strokeStyle,
        lineCap: ctx.lineCap,
        lineJoin: ctx.lineJoin,
        arg: path,
      });
    },
    fillText: (text, x, y) => {
      events.push({
        op: "fillText",
        alpha: ctx.globalAlpha,
        fillStyle: ctx.fillStyle,
        strokeStyle: ctx.strokeStyle,
        font: ctx.font,
        text,
        arg: { x, y, textAlign: ctx.textAlign, textBaseline: ctx.textBaseline },
      });
    },
    measureText: (text) => ({ width: text.length * 7 }),
    setLineDash: (segments) => {
      lineDashes.push([...segments]);
    },
    drawImage: (...args) => {
      drawImages.push(args);
    },
  };

  if (options.supportPatterns) {
    ctx.createPattern = (image, repetition) => {
      const token = { kind: "pattern", repetition, image };
      createdPatterns.push({ image, repetition, token });
      return token;
    };
  }

  if (options.supportGradients !== false) {
    ctx.createLinearGradient = (x0, y0, x1, y1) => {
      const grad: MockGradient = {
        kind: "linear",
        args: [x0, y0, x1, y1],
        stops: [],
        addColorStop(offset, color) {
          this.stops.push({ offset, color });
        },
      };
      createdGradients.push(grad);
      return grad;
    };
    ctx.createRadialGradient = (x0, y0, r0, x1, y1, r1) => {
      const grad: MockGradient = {
        kind: "radial",
        args: [x0, y0, r0, x1, y1, r1],
        stops: [],
        addColorStop(offset, color) {
          this.stops.push({ offset, color });
        },
      };
      createdGradients.push(grad);
      return grad;
    };
  }

  return {
    ctx,
    events,
    lineDashes,
    createdGradients,
    createdPatterns,
    transforms,
    roundRects,
    drawImages,
    moves,
    lines,
    getClosePathCount: () => closePathCount,
  };
}

describe("Canvas2D Fidelity (Gradients, Line Caps/Joins, Opacity, Font Style) & Edge Path2D Caching", () => {
  test("paintGlyphToCanvas2D resolves <defs> gradients, stroke-linecap/linejoin, fill/stroke-opacity, and font-style", () => {
    const glyph = compileGlyphMarkup([
      {
        tagName: "defs",
        children: [
          {
            tagName: "linearGradient",
            attrs: { id: "g1", x1: "0%", y1: "0%", x2: "100%", y2: "0%" },
            children: [
              { tagName: "stop", attrs: { offset: "0%", "stop-color": "#ff0000" } },
              { tagName: "stop", attrs: { offset: "100%", "stop-color": "#0000ff", "stop-opacity": 0.5 } },
            ],
          },
          {
            tagName: "radialGradient",
            attrs: { id: "rg1", cx: "50%", cy: "50%", r: "50%" },
            children: [
              { tagName: "stop", attrs: { offset: 0, "stop-color": "#10b981" } },
              { tagName: "stop", attrs: { offset: 1, "stop-color": "#0f172a" } },
            ],
          },
        ],
      },
      {
        tagName: "rect",
        attrs: {
          x: 10,
          y: 20,
          width: 100,
          height: 40,
          fill: "url(#g1)",
          stroke: "#112233",
          "stroke-width": 3,
          "stroke-linecap": "round",
          "stroke-linejoin": "bevel",
          "fill-opacity": 0.5,
          "stroke-opacity": 0.8,
        },
      },
      {
        tagName: "circle",
        attrs: { cx: 60, cy: 40, r: 15, fill: "url(#rg1)" },
      },
      {
        tagName: "text",
        attrs: {
          x: 60,
          y: 40,
          "font-style": "italic",
          "font-weight": "700",
          "font-size": 14,
          "font-family": "serif",
          fill: "#ffffff",
        },
        textContent: "Italic Label",
      },
    ]);

    const rec = createFidelityCanvas2D({ supportGradients: true });
    paintGlyphToCanvas2D(rec.ctx, glyph, 120, 80);

    assert.equal(rec.createdGradients.length, 2);
    const linear = rec.createdGradients[0]!;
    assert.equal(linear.kind, "linear");
    assert.deepEqual(linear.args, [10, 20, 110, 20]);
    assert.deepEqual(linear.stops, [
      { offset: 0, color: "#ff0000" },
      { offset: 1, color: "rgba(0, 0, 255, 0.5)" },
    ]);

    const radial = rec.createdGradients[1]!;
    assert.equal(radial.kind, "radial");
    assert.deepEqual(radial.args, [60, 40, 0, 60, 40, 15]);

    const rectFill = rec.events.find((e) => e.op === "fill" && e.fillStyle === linear);
    assert.ok(rectFill, "rect should fill using resolved linear CanvasGradient");
    assert.equal(rectFill.alpha, 0.5);
    assert.equal(rectFill.lineCap, "round");
    assert.equal(rectFill.lineJoin, "bevel");

    const rectStroke = rec.events.find((e) => e.op === "stroke");
    assert.ok(rectStroke, "rect should stroke");
    assert.equal(rectStroke.alpha, 0.8);
    assert.equal(rectStroke.strokeStyle, "#112233");

    const textEv = rec.events.find((e) => e.op === "fillText");
    assert.ok(textEv, "text should be drawn");
    assert.equal(textEv.font, "italic 700 14px serif");
    assert.equal(textEv.text, "Italic Label");
    assert.equal(rec.ctx.globalAlpha, 1, "globalAlpha should be restored to 1");

    // Fallback when context does not implement createLinearGradient / createRadialGradient
    const fallbackRec = createFidelityCanvas2D({ supportGradients: false });
    paintGlyphToCanvas2D(fallbackRec.ctx, glyph, 120, 80);
    const fallbackRectFill = fallbackRec.events.find((e) => e.op === "fill");
    assert.equal(fallbackRectFill?.fillStyle, "#ff0000");
  });

  test("paintSceneToCanvas2D caches Path2D per edge, applies/resets lineDash, renders markers, and frustum-culls offscreen edges", () => {
    const origPath2D = (globalThis as unknown as { Path2D?: unknown }).Path2D;
    const constructedPaths: string[] = [];

    class MockPath2D {
      public readonly d: string;
      constructor(d: string) {
        this.d = d;
        constructedPaths.push(d);
      }
    }

    (globalThis as unknown as { Path2D: unknown }).Path2D = MockPath2D;

    try {
      const graph = new UnifiedGraph({ width: 800, height: 600 });

      const n1 = graph.addNode({ id: "n1", x: 100, y: 100, width: 80, height: 40 });
      const n2 = graph.addNode({ id: "n2", x: 320, y: 100, width: 80, height: 40 });

      // Offscreen nodes far outside the viewport (800x600 at origin with 64px margin)
      graph.addNode({ id: "far1", x: 5000, y: 5000, width: 80, height: 40 });
      graph.addNode({ id: "far2", x: 5200, y: 5000, width: 80, height: 40 });

      // Visible dashed edge with both source and target arrowheads
      graph.addEdge({
        id: "e_vis",
        source: { cell: n1.id },
        target: { cell: n2.id },
        connector: "normal",
        attrs: {
          line: {
            stroke: "#38bdf8",
            strokeWidth: 2,
            strokeDasharray: "6, 4",
            sourceMarker: { name: "open", width: 10, height: 8 },
            targetMarker: { name: "block", width: 12, height: 10 },
          },
        },
      });

      // Offscreen edge that must be frustum-culled
      graph.addEdge({
        id: "e_offscreen",
        source: { cell: "far1" },
        target: { cell: "far2" },
        attrs: {
          line: {
            stroke: "#f43f5e",
            targetMarker: { name: "block" },
          },
        },
      });

      const rec1 = createFidelityCanvas2D();
      const res1 = graph.paintToCanvas2D(rec1.ctx);
      assert.equal(res1.drawnEdges, 1, "only visible edge should be drawn");
      assert.equal(constructedPaths.length, 1, "Path2D should be constructed once on frame 1");

      // Verify dashed stroke was applied and reset to []
      assert.deepEqual(rec1.lineDashes, [[6, 4], []]);

      // Verify edge stroke used the cached MockPath2D instance
      const edgeStroke = rec1.events.find((e) => e.op === "stroke" && e.arg instanceof MockPath2D);
      assert.ok(edgeStroke, "visible edge should be stroked with Path2D");
      const firstPathInstance = edgeStroke.arg;

      // Verify source (open triangle: 2 lineTos via stroke) and target (filled triangle: closePath + fill) markers painted
      assert.ok(
        rec1.events.some((e) => e.op === "fill" && e.fillStyle === "#38bdf8"),
        "target block arrowhead should fill with edge stroke color",
      );
      assert.ok(rec1.getClosePathCount() >= 1, "filled arrowhead should closePath");
      assert.ok(rec1.moves.length >= 2 && rec1.lines.length >= 4, "open + filled markers should emit segments");

      // Frame 2 with unchanged geometry: Path2D must be reused from cache
      const rec2 = createFidelityCanvas2D();
      const res2 = graph.paintToCanvas2D(rec2.ctx);
      assert.equal(res2.drawnEdges, 1);
      assert.equal(constructedPaths.length, 1, "Path2D constructor must NOT be called again for unchanged edge path");
      const edgeStroke2 = rec2.events.find((e) => e.op === "stroke" && e.arg instanceof MockPath2D);
      assert.equal(edgeStroke2?.arg, firstPathInstance, "cached Path2D instance should be reused across frames");

      // Frame 3 after moving n2: d changes, so Path2D cache must invalidate & rebuild once
      n2.position(360, 140);
      const rec3 = createFidelityCanvas2D();
      graph.paintToCanvas2D(rec3.ctx);
      assert.equal(constructedPaths.length, 2, "Path2D should be rebuilt when edge path string changes");
      const edgeStroke3 = rec3.events.find((e) => e.op === "stroke" && e.arg instanceof MockPath2D);
      assert.notEqual(edgeStroke3?.arg, firstPathInstance);

      graph.dispose();
    } finally {
      (globalThis as unknown as { Path2D?: unknown }).Path2D = origPath2D;
    }
  });

  test("paintGlyphToCanvas2D supports skewX/skewY transforms, <defs><pattern> fill & fallback, and <image> primitives", () => {
    const glyph = compileGlyphMarkup([
      {
        tagName: "defs",
        children: [
          {
            tagName: "pattern",
            attrs: { id: "hatch", width: 10, height: 10 },
            children: [{ tagName: "line", attrs: { x1: 0, y1: 0, x2: 10, y2: 10, stroke: "#38bdf8" } }],
          },
          {
            tagName: "pattern",
            attrs: { id: "dots", width: 8, height: 8 },
            children: [{ tagName: "circle", attrs: { cx: 4, cy: 4, r: 2, fill: "#10b981" } }],
          },
        ],
      },
      {
        tagName: "g",
        attrs: { transform: "skewX(30) skewY(-15)" },
        children: [
          { tagName: "rect", attrs: { x: 0, y: 0, width: 60, height: 30, fill: "url(#hatch)" } },
          { tagName: "rect", attrs: { x: 10, y: 10, width: 20, height: 10, fill: "url(#dots)" } },
          { tagName: "image", attrs: { x: 5, y: 5, width: 24, height: 24, href: "https://example.com/icon.png" } },
        ],
      },
    ]);

    // 1. Headless mode: skewX/skewY invoke ctx.transform, <pattern> falls back to first child color, <image> is safe no-op
    const headlessRec = createFidelityCanvas2D();
    paintGlyphToCanvas2D(headlessRec.ctx, glyph, 80, 40);

    assert.equal(headlessRec.transforms.length, 2);
    assert.ok(Math.abs(headlessRec.transforms[0]![2] - Math.tan((30 * Math.PI) / 180)) < 1e-6);
    assert.equal(headlessRec.transforms[0]![0], 1);
    assert.equal(headlessRec.transforms[0]![3], 1);
    assert.ok(Math.abs(headlessRec.transforms[1]![1] - Math.tan((-15 * Math.PI) / 180)) < 1e-6);

    const fills = headlessRec.events.filter((e) => e.op === "fill");
    assert.equal(fills.length, 2);
    assert.equal(fills[0]?.fillStyle, "#38bdf8");
    assert.equal(fills[1]?.fillStyle, "#10b981");
    assert.equal(headlessRec.drawImages.length, 0);

    // 2. Browser-like mode with mocked document.createElement('canvas') + Image: synthesizes pattern tile & draws image
    const origDoc = (globalThis as unknown as { document?: unknown }).document;
    const origImage = (globalThis as unknown as { Image?: unknown }).Image;
    const tileRec = createFidelityCanvas2D();
    const mockTileCanvas = {
      width: 0,
      height: 0,
      getContext: (id: string) => (id === "2d" ? tileRec.ctx : null),
    };
    (globalThis as unknown as { document: unknown }).document = {
      createElement: (tag: string) => (tag === "canvas" ? mockTileCanvas : null),
    };
    class MockImage {
      public src = "";
      public complete = true;
      public naturalWidth = 24;
    }
    (globalThis as unknown as { Image: unknown }).Image = MockImage;

    try {
      const browserRec = createFidelityCanvas2D({ supportPatterns: true });
      paintGlyphToCanvas2D(browserRec.ctx, glyph, 80, 40);
      assert.equal(browserRec.createdPatterns.length, 2);
      assert.equal(browserRec.createdPatterns[0]?.repetition, "repeat");
      const browserFills = browserRec.events.filter((e) => e.op === "fill");
      assert.equal(browserFills[0]?.fillStyle, browserRec.createdPatterns[0]?.token);
      assert.equal(browserFills[1]?.fillStyle, browserRec.createdPatterns[1]?.token);
      assert.ok(tileRec.lines.length >= 1, "pattern tile context should paint pattern child primitives");
      assert.equal(browserRec.drawImages.length, 1);
      assert.equal(browserRec.drawImages[0]![1], 5);
      assert.equal(browserRec.drawImages[0]![2], 5);
      assert.equal(browserRec.drawImages[0]![3], 24);
      assert.equal(browserRec.drawImages[0]![4], 24);
    } finally {
      (globalThis as unknown as { document?: unknown }).document = origDoc;
      (globalThis as unknown as { Image?: unknown }).Image = origImage;
    }
  });

  test("paintSceneToCanvas2D paints centered edge midpoint pill labels when zoom >= 0.35 and skips below 0.35", () => {
    const graph = new UnifiedGraph({ width: 800, height: 600 });
    const n1 = graph.addNode({ id: "src", x: 100, y: 100, width: 40, height: 40 });
    const n2 = graph.addNode({ id: "dst", x: 300, y: 100, width: 40, height: 40 });
    graph.addEdge({
      id: "e_lbl",
      source: { cell: n1.id },
      target: { cell: n2.id },
      labels: [{ attrs: { label: { text: "P = 42 MW" } } }],
    });

    // Zoom = 1 (>= 0.35): draws pill backdrop + centered label at midpoint (220, 120)
    const recVisible = createFidelityCanvas2D();
    graph.paintToCanvas2D(recVisible.ctx);
    const lblText = recVisible.events.find((e) => e.op === "fillText" && e.text === "P = 42 MW");
    assert.ok(lblText, "edge label text should be rendered when zoom >= 0.35");
    assert.deepEqual(lblText.arg, { x: 220, y: 120, textAlign: "center", textBaseline: "middle" });
    assert.ok(recVisible.roundRects.length >= 1, "rounded pill backdrop should be drawn behind edge label");
    const pill = recVisible.roundRects[0]!;
    assert.ok(Math.abs(pill.x + pill.w / 2 - 220) < 1e-6);
    assert.ok(Math.abs(pill.y + pill.h / 2 - 120) < 1e-6);

    // Zoom = 0.25 (< 0.35): skips edge label painting for LOD clarity
    graph.zoomTo(0.25);
    const recZoomedOut = createFidelityCanvas2D();
    graph.paintToCanvas2D(recZoomedOut.ctx);
    const hiddenLbl = recZoomedOut.events.find((e) => e.op === "fillText" && e.text === "P = 42 MW");
    assert.equal(hiddenLbl, undefined, "edge label should be culled when zoom < 0.35");

    graph.dispose();
  });

  test("WebGpuSchematicRenderer supports node rotation around center and per-instance border colors while preserving stride-8 instanceData", async () => {
    assert.ok(SCHEMATIC_NODE_WGSL.includes("cos(extra.x)") && SCHEMATIC_NODE_WGSL.includes("sin(extra.x)"));
    assert.ok(SCHEMATIC_NODE_WGSL.includes("borderColor"));

    const scene = new SoaSceneGraph(64);
    scene.upsertNode({
      id: "rot_sel",
      x: 100,
      y: 200,
      width: 80,
      height: 40,
      angleDeg: 90,
      flags: SceneNodeFlags.VISIBLE | SceneNodeFlags.SELECTED,
    });
    scene.upsertNode({
      id: "plain",
      x: 240,
      y: 200,
      width: 60,
      height: 30,
      angleDeg: 0,
      flags: SceneNodeFlags.VISIBLE,
    });

    const camera = new CameraController({ initial: { tx: 0, ty: 0, zoom: 1 } });
    const batch = packSceneForWebGpu(scene, camera, { width: 1200, height: 800 });

    assert.equal(batch.instanceCount, 2);
    assert.equal(batch.instanceData.length, 2 * 8, "instanceData remains stride 8 for backward compatibility");
    assert.equal(batch.instanceExtraData.length, 2 * 4, "instanceExtraData packs [angleRad, borderRGB] at stride 4");
    assert.ok(Math.abs(batch.instanceExtraData[0]! - Math.PI / 2) < 1e-5);
    assert.equal(batch.instanceExtraData[4], 0);

    // Selected node border color differs from plain node border color
    assert.ok(Math.abs(batch.instanceExtraData[1]! - 0.22) < 1e-5);
    assert.ok(Math.abs(batch.instanceExtraData[2]! - 0.74) < 1e-5);
    assert.ok(Math.abs(batch.instanceExtraData[3]! - 0.97) < 1e-5);
    assert.notEqual(batch.instanceExtraData[1], batch.instanceExtraData[5]);

    // Verify WebGpuSchematicRenderer binds both vertex buffers (slot 0 + slot 1) and disposes cleanly
    const vertexBufferBindings: Array<{ slot: number; label: string }> = [];
    const createdBuffers: Array<{ label: string; destroyed: boolean; destroy(): void }> = [];
    const renderer = new WebGpuSchematicRenderer();
    const ok = await renderer.initialize(
      {
        width: 800,
        height: 600,
        getContext: () => ({
          configure: () => undefined,
          getCurrentTexture: () => ({ createView: () => ({}) }),
        }),
      },
      {
        requestAdapter: async () => ({
          requestDevice: async () => ({
            queue: { writeBuffer: () => undefined, submit: () => undefined },
            createShaderModule: () => ({}),
            createRenderPipeline: () => ({ getBindGroupLayout: () => ({}) }),
            createBuffer: (desc) => {
              const b = {
                label: desc.label ?? "",
                destroyed: false,
                destroy() {
                  b.destroyed = true;
                },
              };
              createdBuffers.push(b);
              return b;
            },
            createBindGroup: () => ({}),
            createCommandEncoder: () => ({
              beginRenderPass: () => ({
                setPipeline: () => undefined,
                setBindGroup: () => undefined,
                setVertexBuffer: (slot, buf) => {
                  vertexBufferBindings.push({ slot, label: (buf as { label: string }).label });
                },
                draw: () => undefined,
                end: () => undefined,
              }),
              finish: () => ({}),
            }),
          }),
        }),
      },
    );
    assert.equal(ok, true);
    const res = renderer.renderFrame(scene, camera, { width: 800, height: 600 });
    assert.equal(res.rendered, true);
    assert.deepEqual(vertexBufferBindings, [
      { slot: 0, label: "schematic-node-instances" },
      { slot: 1, label: "schematic-node-extras" },
    ]);
    renderer.dispose();
    assert.ok(createdBuffers.every((b) => b.destroyed));
  });

  test("WebGpuSchematicRenderer packs wireExtraData and renders quad-expanded thick colored wires via triangle-list draw(6, N)", async () => {
    assert.ok(SCHEMATIC_WIRE_WGSL.includes("@location(1) wireExtra: vec4<f32>"));
    assert.ok(SCHEMATIC_WIRE_WGSL.includes("max(1.0, wireExtra.x) * 0.5"));
    assert.ok(SCHEMATIC_WIRE_WGSL.includes("vec4<f32>(wireExtra.yzw, 0.92)"));

    const scene = new SoaSceneGraph(64);
    scene.upsertNode({ id: "a", x: 10, y: 20, width: 40, height: 40, flags: SceneNodeFlags.VISIBLE });
    scene.upsertNode({ id: "b", x: 210, y: 20, width: 40, height: 40, flags: SceneNodeFlags.VISIBLE });
    scene.upsertEdge({
      id: "e_default",
      sourceNodeId: "a",
      targetNodeId: "b",
      vertices: [{ x: 120, y: 80 }],
      routePoints: [],
      zIndex: 0,
      flags: SceneNodeFlags.VISIBLE,
    });
    scene.upsertEdge({
      id: "e_styled",
      sourceNodeId: "a",
      targetNodeId: "b",
      vertices: [],
      routePoints: [],
      zIndex: 1,
      flags: SceneNodeFlags.VISIBLE,
      stroke: "#10b981",
      strokeWidth: 4.5,
    } as Parameters<SoaSceneGraph["upsertEdge"]>[0]);

    const camera = new CameraController({ initial: { tx: 0, ty: 0, zoom: 1 } });
    const batch = packSceneForWebGpu(scene, camera, { width: 1200, height: 800 });

    assert.equal(batch.wireSegmentCount, 3);
    assert.equal(batch.wireSegments.length, 3 * 4, "wireSegments stays stride 4 [x1, y1, x2, y2]");
    assert.equal(batch.wireExtraData.length, 3 * 4, "wireExtraData packs stride 4 [widthPx, r, g, b]");

    // Segment 0 & 1 come from e_default (default width 2.0, sky-cyan ~[0.22, 0.74, 0.97])
    assert.equal(batch.wireExtraData[0], 2.0);
    assert.ok(Math.abs(batch.wireExtraData[1]! - 0.22) < 1e-4);
    assert.ok(Math.abs(batch.wireExtraData[2]! - 0.74) < 1e-4);
    assert.ok(Math.abs(batch.wireExtraData[3]! - 0.97) < 1e-4);

    // Segment 2 comes from e_styled (#10b981, width 4.5)
    assert.equal(batch.wireExtraData[8], 4.5);
    assert.ok(Math.abs(batch.wireExtraData[9]! - 0x10 / 255) < 1e-4);
    assert.ok(Math.abs(batch.wireExtraData[10]! - 0xb9 / 255) < 1e-4);
    assert.ok(Math.abs(batch.wireExtraData[11]! - 0x81 / 255) < 1e-4);

    const pipelineDescriptors: Array<{ label: string; topology: string; bufferCount: number }> = [];
    const vertexBufferBindings: Array<{ slot: number; label: string }> = [];
    const drawCalls: Array<{ vertexCount: number; instanceCount?: number | undefined }> = [];
    const createdBuffers: Array<{ label: string; destroyed: boolean; destroy(): void }> = [];

    const renderer = new WebGpuSchematicRenderer();
    const ok = await renderer.initialize(
      {
        width: 800,
        height: 600,
        getContext: () => ({
          configure: () => undefined,
          getCurrentTexture: () => ({ createView: () => ({}) }),
        }),
      },
      {
        requestAdapter: async () => ({
          requestDevice: async () => ({
            queue: { writeBuffer: () => undefined, submit: () => undefined },
            createShaderModule: () => ({}),
            createRenderPipeline: (desc) => {
              const vertex = desc["vertex"] as { buffers?: unknown[] } | undefined;
              const primitive = desc["primitive"] as { topology?: string } | undefined;
              pipelineDescriptors.push({
                label: String(desc["label"] ?? ""),
                topology: String(primitive?.topology ?? ""),
                bufferCount: vertex?.buffers?.length ?? 0,
              });
              return { getBindGroupLayout: () => ({}) };
            },
            createBuffer: (desc) => {
              const b = {
                label: desc.label ?? "",
                destroyed: false,
                destroy() {
                  b.destroyed = true;
                },
              };
              createdBuffers.push(b);
              return b;
            },
            createBindGroup: () => ({}),
            createCommandEncoder: () => ({
              beginRenderPass: () => ({
                setPipeline: () => undefined,
                setBindGroup: () => undefined,
                setVertexBuffer: (slot, buf) => {
                  vertexBufferBindings.push({ slot, label: (buf as { label: string }).label });
                },
                draw: (vertexCount, instanceCount) => {
                  drawCalls.push({ vertexCount, instanceCount });
                },
                end: () => undefined,
              }),
              finish: () => ({}),
            }),
          }),
        }),
      },
    );
    assert.equal(ok, true);

    const wirePipe = pipelineDescriptors.find((p) => p.label === "schematic-wire-pipeline");
    assert.deepEqual(wirePipe, {
      label: "schematic-wire-pipeline",
      topology: "triangle-list",
      bufferCount: 2,
    });

    const res = renderer.renderFrame(scene, camera, { width: 800, height: 600 });
    assert.equal(res.rendered, true);
    assert.equal(res.wireSegmentCount, 3);
    assert.deepEqual(vertexBufferBindings, [
      { slot: 0, label: "schematic-wire-segments" },
      { slot: 1, label: "schematic-wire-extras" },
      { slot: 0, label: "schematic-node-instances" },
      { slot: 1, label: "schematic-node-extras" },
    ]);
    assert.deepEqual(drawCalls, [
      { vertexCount: 6, instanceCount: 3 },
      { vertexCount: 6, instanceCount: 2 },
    ]);

    const wireExtraBuf = createdBuffers.find((b) => b.label === "schematic-wire-extras");
    assert.ok(wireExtraBuf);
    renderer.dispose();
    assert.equal(wireExtraBuf.destroyed, true);
    assert.ok(createdBuffers.every((b) => b.destroyed));
  });
});
