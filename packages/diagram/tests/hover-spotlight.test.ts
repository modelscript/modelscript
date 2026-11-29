// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ensureDiagramStyles } from "../src/drop-placeholder.js";
import {
  createComponentHoverSpotlight,
  type SpotlightCellLike,
  type SpotlightGraphLike,
} from "../src/hover-spotlight.js";

interface MockEl {
  tagName: string;
  id: string;
  textContent: string;
  attrs: Map<string, string>;
  classes: Set<string>;
  children: MockEl[];
  parentNode: MockEl | null;
  readonly firstChild: MockEl | null;
  setAttribute(k: string, v: string): void;
  getAttribute(k: string): string | null;
  appendChild(child: MockEl): MockEl;
  remove(): void;
  classList: {
    add(...cls: string[]): void;
    remove(...cls: string[]): void;
    contains(cls: string): boolean;
  };
}

function createMockEl(tagName: string, initialClasses: string[] = []): MockEl {
  const classes = new Set<string>(initialClasses);
  const attrs = new Map<string, string>();
  const children: MockEl[] = [];
  const el: MockEl = {
    tagName,
    id: "",
    textContent: "",
    attrs,
    classes,
    children,
    parentNode: null,
    get firstChild() {
      return children[0] ?? null;
    },
    setAttribute(k: string, v: string) {
      attrs.set(k, v);
      if (k === "class") {
        classes.clear();
        for (const c of v.split(/\s+/).filter(Boolean)) classes.add(c);
      }
    },
    getAttribute(k: string) {
      return attrs.get(k) ?? null;
    },
    appendChild(child: MockEl) {
      child.remove();
      child.parentNode = el;
      children.push(child);
      return child;
    },
    remove() {
      if (!el.parentNode) return;
      const siblings = el.parentNode.children;
      const idx = siblings.indexOf(el);
      if (idx >= 0) siblings.splice(idx, 1);
      el.parentNode = null;
    },
    classList: {
      add(...cls: string[]) {
        for (const c of cls) classes.add(c);
      },
      remove(...cls: string[]) {
        for (const c of cls) classes.delete(c);
      },
      contains(cls: string) {
        return classes.has(cls);
      },
    },
  };
  return el;
}

async function withMockDocument<T>(fn: (styleEl: MockEl) => T | Promise<T>): Promise<T> {
  const styleEl = createMockEl("style");
  const headEl = createMockEl("head");
  const prevDoc = (globalThis as Record<string, unknown>)["document"];
  (globalThis as Record<string, unknown>)["document"] = {
    getElementById(id: string) {
      return styleEl.id === id ? styleEl : null;
    },
    createElement(tag: string) {
      return tag === "style" ? styleEl : createMockEl(tag);
    },
    createElementNS(_ns: string, tag: string) {
      return createMockEl(tag);
    },
    head: {
      appendChild(child: MockEl) {
        return headEl.appendChild(child);
      },
    },
  };
  try {
    return await fn(styleEl);
  } finally {
    if (prevDoc === undefined) {
      delete (globalThis as Record<string, unknown>)["document"];
    } else {
      (globalThis as Record<string, unknown>)["document"] = prevDoc;
    }
  }
}

describe("Zero-chrome component hover optical spotlight", () => {
  it("defines zero-chrome optical spotlight rules without boxy frames or fat wire halos", async () => {
    await withMockDocument((styleEl) => {
      ensureDiagramStyles();
      assert.match(
        styleEl.textContent,
        /\.modelscript-spotlight-active \.ms-node:not\(\[data-cell-id="__diagram_background__"\]\)/,
      );
      assert.match(styleEl.textContent, /:not\(\[data-cell-id="__diagram_axes__"\]\)/);
      assert.match(styleEl.textContent, /\.modelscript-spotlight-transition \.ms-node/);
      assert.match(styleEl.textContent, /\.modelscript-spotlight-active \.ms-node\.modelscript-hover-neighbor/);
      assert.doesNotMatch(styleEl.textContent, /\.ms-edge\.modelscript-hover-connected \.ms-edge-halo/);
      assert.doesNotMatch(styleEl.textContent, /\.modelscript-hover-frame/);
    });
  });

  it("injects zero extra SVG chrome around icons, preserves row-gap continuity, and cleans up smoothly", async () => {
    await withMockDocument(async () => {
      const rootContainer = createMockEl("div");
      const r1El = createMockEl("g", ["ms-cell", "ms-node"]);
      const glyphEl = createMockEl("g", ["ms-node-glyph"]);
      r1El.appendChild(glyphEl);

      const c1El = createMockEl("g", ["ms-cell", "ms-node"]);
      const unrelatedEl = createMockEl("g", ["ms-cell", "ms-node"]);
      const dotConnectedEl = createMockEl("g", ["ms-cell", "ms-node"]);
      const dotUnrelatedEl = createMockEl("g", ["ms-cell", "ms-node"]);
      const e1El = createMockEl("g", ["ms-cell", "ms-edge"]);
      const e2El = createMockEl("g", ["ms-cell", "ms-edge"]);

      const cells = new Map<string, { cell: SpotlightCellLike; el: MockEl }>([
        ["R1", { cell: { id: "R1", isNode: () => true }, el: r1El }],
        ["C1", { cell: { id: "C1", isNode: () => true }, el: c1El }],
        ["L9", { cell: { id: "L9", isNode: () => true }, el: unrelatedEl }],
        [
          "solder_dot_wire_1_wire_9",
          { cell: { id: "solder_dot_wire_1_wire_9", isNode: () => true }, el: dotConnectedEl },
        ],
        [
          "solder_dot_wire_8_wire_9",
          { cell: { id: "solder_dot_wire_8_wire_9", isNode: () => true }, el: dotUnrelatedEl },
        ],
        [
          "wire_1",
          {
            cell: {
              id: "wire_1",
              isEdge: () => true,
              getSourceCellId: () => "R1",
              getTargetCellId: () => "C1",
            },
            el: e1El,
          },
        ],
        [
          "wire_2",
          {
            cell: {
              id: "wire_2",
              isEdge: () => true,
              getSourceCellId: () => "C1",
              getTargetCellId: () => "L9",
            },
            el: e2El,
          },
        ],
      ]);

      const graph: SpotlightGraphLike = {
        getCellById: (id) => cells.get(id)?.cell ?? null,
        findViewByCell: (cellOrId) => {
          const id = typeof cellOrId === "string" ? cellOrId : (cellOrId.id ?? "");
          const entry = cells.get(id);
          return entry ? { container: entry.el as unknown as Element } : null;
        },
        getNodes: () =>
          Array.from(cells.values())
            .map((v) => v.cell)
            .filter((c) => c.isNode?.()),
        getEdges: () =>
          Array.from(cells.values())
            .map((v) => v.cell)
            .filter((c) => c.isEdge?.()),
      };

      const spotlight = createComponentHoverSpotlight(() => ({
        container: rootContainer as unknown as HTMLElement,
        graph,
      }));

      // Unknown component ID must not dim the canvas
      spotlight.highlight("NonExistentComponent", { isDark: true });
      assert.equal(rootContainer.classList.contains("modelscript-spotlight-active"), false);

      // Highlight R1 in dark mode: zero extra DOM children injected around the icon
      spotlight.highlight("R1", { isDark: true });
      assert.equal(rootContainer.classList.contains("modelscript-spotlight-active"), true);
      assert.equal(rootContainer.classList.contains("modelscript-spotlight-dark"), true);
      assert.equal(rootContainer.classList.contains("modelscript-spotlight-transition"), true);
      assert.equal(r1El.classList.contains("modelscript-hover-halo"), true);
      assert.equal(r1El.children.length, 1);
      assert.equal(r1El.children[0], glyphEl);

      // Component spotlight dims all connections, solder dots, and other components so only the hovered component stands out
      assert.equal(e1El.classList.contains("modelscript-hover-connected"), false);
      assert.equal(dotConnectedEl.classList.contains("modelscript-hover-connected"), false);
      assert.equal(c1El.classList.contains("modelscript-hover-neighbor"), false);
      assert.equal(e2El.classList.contains("modelscript-hover-connected"), false);
      assert.equal(unrelatedEl.classList.contains("modelscript-hover-neighbor"), false);
      assert.equal(dotUnrelatedEl.classList.contains("modelscript-hover-connected"), false);

      // Simulate crossing a 2px vertical margin between sidebar rows (mouseleave R1 -> mouseenter C1 within grace window)
      spotlight.highlight(null, { leaveDelayMs: 60 });
      assert.equal(rootContainer.classList.contains("modelscript-spotlight-active"), true);
      spotlight.highlight("C1", { isDark: false });
      assert.equal(rootContainer.classList.contains("modelscript-spotlight-active"), true);
      assert.equal(rootContainer.classList.contains("modelscript-spotlight-dark"), false);
      assert.equal(r1El.classList.contains("modelscript-hover-halo"), false);
      assert.equal(c1El.classList.contains("modelscript-hover-halo"), true);

      // Immediate clear() removes all spotlight state synchronously
      spotlight.clear();
      assert.equal(rootContainer.classList.contains("modelscript-spotlight-active"), false);
      assert.equal(rootContainer.classList.contains("modelscript-spotlight-transition"), false);
      assert.equal(c1El.classList.contains("modelscript-hover-halo"), false);
      assert.equal(e1El.classList.contains("modelscript-hover-connected"), false);
      assert.equal(e2El.classList.contains("modelscript-hover-connected"), false);
    });
  });
});
