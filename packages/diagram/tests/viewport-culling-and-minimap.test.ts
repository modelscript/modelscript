// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { exportGraphSvgString, type ExportableGraphLike } from "../src/grid-controls.js";
import { ensureMinimapHud, updateMinimapHud, type MinimapGraph } from "../src/minimap.js";
import {
  invalidateViewportCullingIndex,
  performViewportCulling,
  SpatialGridIndex,
  type ViewportCullingGraph,
} from "../src/viewport-culling.js";

describe("Viewport Culling Cache, Minimap DOM Reuse, and High-Scale SVG Export", () => {
  let origDocument: unknown;

  beforeEach(() => {
    origDocument = (globalThis as { document?: unknown }).document;
  });

  afterEach(() => {
    (globalThis as { document?: unknown }).document = origDocument;
  });

  it("reuses spatial index and diffs visibility across 300-node pans, and rebuilds when a node moves or is invalidated", () => {
    (globalThis as { document?: unknown }).document = {};

    const nodePositions = Array.from({ length: 300 }, (_, i) => ({
      x: i < 10 ? i * 50 : i < 20 ? 2000 + (i - 10) * 50 : 50000 + i * 100,
      y: 100,
    }));

    const views = new Map<string, { container: { style: { visibility: string } } }>();
    const nodes = nodePositions.map((pos, i) => {
      const id = `n_${i}`;
      views.set(id, { container: { style: { visibility: "" } } });
      return {
        id,
        getPosition: () => ({ x: pos.x, y: pos.y }),
        getSize: () => ({ width: 40, height: 40 }),
      };
    });

    let tx = 0;
    let ty = 0;
    let findViewCalls = 0;

    const graph: ViewportCullingGraph = {
      disposed: false,
      container: { clientWidth: 800, clientHeight: 600 },
      getNodes: () => nodes,
      getEdges: () => [],
      scale: () => ({ sx: 1, sy: 1 }),
      translate: () => ({ tx, ty }),
      findViewByCell: (cell) => {
        findViewCalls++;
        return views.get(cell.id) ?? null;
      },
    };

    const origInsert = SpatialGridIndex.prototype.insert;
    let insertCalls = 0;
    SpatialGridIndex.prototype.insert = function (item, bounds) {
      insertCalls++;
      return origInsert.call(this, item, bounds);
    };

    try {
      // Pass 1: initial build inserts all 300 nodes and hides offscreen ones
      performViewportCulling(graph);
      assert.strictEqual(insertCalls, 300);
      assert.strictEqual(views.get("n_0")?.container.style.visibility, "");
      assert.strictEqual(views.get("n_10")?.container.style.visibility, "hidden");
      assert.strictEqual(views.get("n_250")?.container.style.visibility, "hidden");

      // Pass 2: pan viewport to x=[2000..2800] without moving any node
      tx = -2000;
      findViewCalls = 0;
      performViewportCulling(graph);

      // Spatial index must NOT be rebuilt
      assert.strictEqual(insertCalls, 300);
      // Visibility transitions are updated accurately
      assert.strictEqual(views.get("n_0")?.container.style.visibility, "hidden");
      assert.strictEqual(views.get("n_10")?.container.style.visibility, "");
      assert.strictEqual(views.get("n_250")?.container.style.visibility, "hidden");
      // Diffing only touched entering/leaving cells (20 total), not all 300
      assert.ok(findViewCalls < 50, `Expected diffed DOM updates (<50), got ${findViewCalls}`);

      // Move node n_250 into the current viewport -> triggers rebuild
      nodePositions[250]!.x = 2200;
      performViewportCulling(graph);
      assert.strictEqual(insertCalls, 600);
      assert.strictEqual(views.get("n_250")?.container.style.visibility, "");

      // Explicit invalidation forces rebuild on next pass
      invalidateViewportCullingIndex(graph);
      performViewportCulling(graph);
      assert.strictEqual(insertCalls, 900);
    } finally {
      SpatialGridIndex.prototype.insert = origInsert;
    }
  });

  it("physically detaches offscreen SVG elements when >500 nodes and re-attaches on pan, invalidation, or <=250 nodes", () => {
    (globalThis as { document?: unknown }).document = {};

    interface DetachableMockEl {
      id: string;
      parentNode: DetachableMockParent | null;
      style: { visibility: string };
    }
    interface DetachableMockParent {
      children: DetachableMockEl[];
      removeChild(child: DetachableMockEl): DetachableMockEl;
      appendChild(child: DetachableMockEl): DetachableMockEl;
    }

    const svgLayer: DetachableMockParent = {
      children: [],
      removeChild(child) {
        const idx = this.children.indexOf(child);
        if (idx >= 0) this.children.splice(idx, 1);
        child.parentNode = null;
        return child;
      },
      appendChild(child) {
        if (!this.children.includes(child)) {
          this.children.push(child);
        }
        child.parentNode = this;
        return child;
      },
    };

    const views = new Map<string, { container: DetachableMockEl }>();
    const allNodes = Array.from({ length: 600 }, (_, i) => {
      const id = `n600_${i}`;
      const el: DetachableMockEl = { id, parentNode: svgLayer, style: { visibility: "" } };
      svgLayer.children.push(el);
      views.set(id, { container: el });
      const x = i < 10 ? i * 50 : i < 20 ? 3000 + (i - 10) * 50 : 60000 + i * 100;
      return {
        id,
        getPosition: () => ({ x, y: 100 }),
        getSize: () => ({ width: 40, height: 40 }),
      };
    });

    let activeNodes = allNodes;
    let tx = 0;

    const graph: ViewportCullingGraph = {
      disposed: false,
      container: { clientWidth: 800, clientHeight: 600 },
      getNodes: () => activeNodes,
      getEdges: () => [],
      scale: () => ({ sx: 1, sy: 1 }),
      translate: () => ({ tx, ty: 0 }),
      findViewByCell: (cell) => (views.get(cell.id) as unknown as { container?: unknown }) ?? null,
    };

    // Pass 1: 600 nodes -> offscreen elements are physically detached from svgLayer
    performViewportCulling(graph);
    assert.strictEqual(views.get("n600_0")?.container.parentNode, svgLayer);
    assert.strictEqual(views.get("n600_10")?.container.parentNode, null);
    assert.strictEqual(views.get("n600_599")?.container.parentNode, null);
    assert.strictEqual(svgLayer.children.length, 10);

    // Pass 2: pan to x=[3000..3800] -> n600_10 re-attaches, n600_0 detaches
    tx = -3000;
    performViewportCulling(graph);
    assert.strictEqual(views.get("n600_10")?.container.parentNode, svgLayer);
    assert.strictEqual(views.get("n600_10")?.container.style.visibility, "");
    assert.strictEqual(views.get("n600_0")?.container.parentNode, null);
    assert.strictEqual(svgLayer.children.length, 10);

    // Invalidating index re-attaches all remaining detached elements so none are lost
    invalidateViewportCullingIndex(graph);
    assert.strictEqual(svgLayer.children.length, 600);
    assert.strictEqual(views.get("n600_0")?.container.parentNode, svgLayer);
    assert.strictEqual(views.get("n600_599")?.container.parentNode, svgLayer);

    // Re-cull with detachment, then drop node count <= 250 -> re-attaches all detached elements
    performViewportCulling(graph);
    assert.strictEqual(views.get("n600_0")?.container.parentNode, null);
    activeNodes = allNodes.slice(0, 250);
    performViewportCulling(graph);
    assert.strictEqual(views.get("n600_0")?.container.parentNode, svgLayer);
    assert.strictEqual(views.get("n600_0")?.container.style.visibility, "");
    assert.strictEqual(svgLayer.children.length, 600);

    // With detachOffscreenDom: false, >500 nodes falls back to visibility: hidden without detaching
    activeNodes = allNodes;
    performViewportCulling(graph, { detachOffscreenDom: false });
    assert.strictEqual(views.get("n600_0")?.container.parentNode, svgLayer);
    assert.strictEqual(views.get("n600_0")?.container.style.visibility, "hidden");
    assert.strictEqual(svgLayer.children.length, 600);
  });

  it("reuses <g class='ms-minimap-scene'> DOM subtree across pan/zoom and updates viewfinder in place", () => {
    interface MockEl {
      tagName: string;
      nodeType: number;
      id: string;
      className: string;
      style: Record<string, string>;
      attrs: Record<string, string>;
      children: MockEl[];
      innerHTML: string;
      _textContent: string;
      textContent: string;
      viewBox: { baseVal: { x: number; y: number; width: number; height: number } };
      appendChild(child: MockEl): MockEl;
      querySelector(sel: string): MockEl | null;
      setAttribute(name: string, val: string): void;
      getAttribute(name: string): string | undefined;
      addEventListener(): void;
      getBoundingClientRect(): { left: number; top: number; width: number; height: number };
      setPointerCapture(): void;
      releasePointerCapture(): void;
    }

    const createMockNode = (tag: string, nodeType = 1): MockEl => {
      const attrs: Record<string, string> = {};
      const el: MockEl = {
        tagName: tag.toUpperCase(),
        nodeType,
        id: "",
        className: "",
        style: {},
        attrs,
        children: [],
        innerHTML: "",
        _textContent: "",
        get textContent() {
          return el._textContent;
        },
        set textContent(v: string) {
          el._textContent = v;
          if (v === "") el.children.length = 0;
        },
        viewBox: { baseVal: { x: 0, y: 0, width: 200, height: 150 } },
        appendChild(child: MockEl) {
          if (child.nodeType === 11) {
            for (const c of child.children) {
              el.children.push(c);
            }
            child.children.length = 0;
            return child;
          }
          el.children.push(child);
          return child;
        },
        querySelector(sel: string): MockEl | null {
          const match = (node: MockEl): boolean => {
            if (sel.startsWith("#")) return node.id === sel.slice(1);
            if (sel.startsWith(".")) {
              const cls = sel.slice(1);
              const nodeCls = node.attrs["class"] ?? node.className;
              return nodeCls.split(/\s+/).includes(cls);
            }
            return false;
          };
          for (const child of el.children) {
            if (match(child)) return child;
            const nested = child.querySelector(sel);
            if (nested) return nested;
          }
          return null;
        },
        setAttribute(name: string, val: string) {
          attrs[name] = val;
          if (name === "class") el.className = val;
        },
        getAttribute(name: string) {
          return attrs[name];
        },
        addEventListener() {},
        getBoundingClientRect() {
          return { left: 0, top: 0, width: 180, height: 120 };
        },
        setPointerCapture() {},
        releasePointerCapture() {},
      };
      return el;
    };

    (globalThis as { document?: unknown }).document = {
      createElement: (tag: string) => createMockNode(tag, 1),
      createElementNS: (_ns: string, tag: string) => createMockNode(tag, 1),
      createDocumentFragment: () => createMockNode("#fragment", 11),
    };

    const container = createMockNode("div") as unknown as HTMLElement;
    const hud = ensureMinimapHud(container, () => {});
    assert.ok(hud);

    let nodeAX = 20;
    let tx = 0;
    let ty = 0;
    let sx = 1;
    let sy = 1;

    const graph: MinimapGraph = {
      container,
      getWidth: () => 800,
      getHeight: () => 600,
      getNodes: () => [
        {
          id: "A",
          getPosition: () => ({ x: nodeAX, y: 30 }),
          getSize: () => ({ width: 80, height: 40 }),
          attr: () => "#38bdf8",
        },
        {
          id: "B",
          getPosition: () => ({ x: 300, y: 200 }),
          getSize: () => ({ width: 80, height: 40 }),
          attr: () => "#10b981",
        },
      ],
      getEdges: () => [
        {
          id: "E1",
          getSourcePoint: () => ({ x: nodeAX + 80, y: 50 }),
          getTargetPoint: () => ({ x: 300, y: 220 }),
        },
      ],
      scale: () => ({ sx, sy }),
      translate: () => ({ tx, ty }),
    };

    updateMinimapHud(hud, graph);

    const svg = hud.querySelector("#minimap-svg") as unknown as MockEl;
    const sceneBefore = svg.querySelector(".ms-minimap-scene");
    const vfBefore = svg.querySelector(".ms-minimap-viewfinder");
    assert.ok(sceneBefore, "Expected <g class='ms-minimap-scene'>");
    assert.ok(vfBefore, "Expected <rect class='ms-minimap-viewfinder'>");
    const childrenBefore = [...sceneBefore.children];
    assert.strictEqual(childrenBefore.length, 3); // 1 edge + 2 nodes
    const viewBoxBefore = svg.getAttribute("viewBox");

    // Pan & zoom without modifying nodes/edges
    tx = -400;
    ty = -250;
    sx = 2;
    sy = 2;
    updateMinimapHud(hud, graph);

    const sceneAfterPan = svg.querySelector(".ms-minimap-scene");
    const vfAfterPan = svg.querySelector(".ms-minimap-viewfinder");
    assert.strictEqual(sceneAfterPan, sceneBefore, "Scene <g> element must be reused on pan/zoom");
    assert.strictEqual(vfAfterPan, vfBefore, "Viewfinder <rect> element must be reused on pan/zoom");
    assert.deepStrictEqual(sceneAfterPan?.children, childrenBefore);
    assert.strictEqual(vfAfterPan?.getAttribute("x"), "200");
    assert.strictEqual(vfAfterPan?.getAttribute("y"), "125");
    assert.strictEqual(vfAfterPan?.getAttribute("width"), "400");
    assert.strictEqual(vfAfterPan?.getAttribute("height"), "300");
    assert.notStrictEqual(svg.getAttribute("viewBox"), viewBoxBefore);

    // Moving a node invalidates the scene signature and rebuilds the scene group
    nodeAX = 60;
    updateMinimapHud(hud, graph);
    const sceneAfterMove = svg.querySelector(".ms-minimap-scene");
    assert.ok(sceneAfterMove);
    assert.notStrictEqual(sceneAfterMove, sceneBefore);
  });

  it("synthesizes standalone SVG from getNodes/getEdges when SVG DOM layers are empty in Canvas2D/WebGPU mode", () => {
    const emptyNodesLayer = { children: [], childNodes: [] };
    const emptyEdgesLayer = { children: [], childNodes: [] };
    const mockSvg = {
      querySelector(sel: string) {
        if (sel === ".ms-graph-nodes") return emptyNodesLayer;
        if (sel === ".ms-graph-edges") return emptyEdgesLayer;
        return null;
      },
    };

    const graph: ExportableGraphLike = {
      container: {
        style: { backgroundColor: "#0f172a" } as CSSStyleDeclaration,
        querySelector(sel: string) {
          if (sel === "svg.ms-graph-svg" || sel === "svg") return mockSvg as unknown as Element;
          return null;
        },
      },
      getNodes: () => [
        {
          id: "r1",
          getPosition: () => ({ x: 100, y: 120 }),
          getSize: () => ({ width: 90, height: 50 }),
          attr: (path: string) => {
            if (path === "body/fill") return "#1e293b";
            if (path === "body/stroke") return "#38bdf8";
            if (path === "label/text") return "R1 <100 & Ohm>";
            return undefined;
          },
        },
        {
          id: "c1",
          getPosition: () => ({ x: 320, y: 120 }),
          getSize: () => ({ width: 80, height: 50 }),
          attr: (path: string) => {
            if (path === "body/stroke") return "#10b981";
            if (path === "label/text") return "C1";
            return undefined;
          },
        },
      ],
      getEdges: () => [
        {
          id: "wire_1",
          getSourcePoint: () => ({ x: 190, y: 145 }),
          getTargetPoint: () => ({ x: 320, y: 145 }),
          getVertices: () => [{ x: 255, y: 165 }],
          attr: (path: string) => (path === "line/stroke" ? "#f59e0b" : undefined),
        },
      ],
    };

    const svg = exportGraphSvgString(graph, { padding: 24 });
    assert.ok(svg.startsWith("<svg "), "Must start with <svg");
    assert.ok(svg.endsWith("</svg>"), "Must end with </svg>");
    assert.ok(svg.includes('xmlns="http://www.w3.org/2000/svg"'));
    // Content bounds: x=[100..400], y=[120..170] with 24px pad -> viewBox="76 96 348 98"
    assert.ok(svg.includes('viewBox="76 96 348 98"'), `Unexpected viewBox in ${svg}`);
    assert.ok(svg.includes('fill="#0f172a"'), "Must include container background rect");
    assert.ok(svg.includes('stroke="#38bdf8"'), "Must include node stroke");
    assert.ok(svg.includes("R1 &lt;100 &amp; Ohm&gt;"), "Must safely escape XML text");
    assert.ok(svg.includes('points="190,145 255,165 320,145"'), "Must render routed edge polyline");
    assert.ok(svg.includes('stroke="#f59e0b"'), "Must include edge stroke");
  });
});
