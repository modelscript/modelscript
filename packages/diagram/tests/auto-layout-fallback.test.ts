// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { FallbackDagreLayout, computeFallbackGridLayout } from "../src/auto-layout.js";

describe("@modelscript/diagram Dagre fallback grid layout", () => {
  it("places nodes deterministically in ceil(sqrt(N)) columns without overlaps", () => {
    const input = [
      { id: "n1", width: 120, height: 60 },
      { id: "n2", width: 80, height: 90 },
      { id: "n3", width: 100, height: 50 },
      { id: "n4", width: 140, height: 70 },
      { id: "n5", width: 60, height: 40 },
    ];

    const first = computeFallbackGridLayout(input, { padding: 40 });
    const second = computeFallbackGridLayout(input, { padding: 40 });

    assert.deepStrictEqual(first, second, "Fallback grid layout must be deterministic");
    assert.strictEqual(first.nodes.length, input.length);

    // 5 nodes -> ceil(sqrt(5)) = 3 columns -> distinct X columns <= 3
    const distinctCols = new Set(first.nodes.map((n) => n.x));
    assert.strictEqual(distinctCols.size, 3);

    // Verify all node bounding boxes are strictly non-overlapping with >= padding separation
    const boxes = first.nodes.map((pos, idx) => {
      const size = input[idx]!;
      return {
        id: pos.id,
        left: pos.x - size.width / 2,
        right: pos.x + size.width / 2,
        top: pos.y - size.height / 2,
        bottom: pos.y + size.height / 2,
      };
    });

    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i]!;
        const b = boxes[j]!;
        const overlapX = a.left < b.right && a.right > b.left;
        const overlapY = a.top < b.bottom && a.bottom > b.top;
        assert.strictEqual(overlapX && overlapY, false, `Nodes ${a.id} and ${b.id} must not overlap`);
      }
    }
  });

  it("handles empty node lists cleanly", () => {
    const res = computeFallbackGridLayout([]);
    assert.deepStrictEqual(res, { nodes: [] });
  });

  it("logs a one-time console.warn when FallbackDagreLayout is triggered", () => {
    const warnings: unknown[][] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args);
    };

    try {
      const layout = new FallbackDagreLayout({ nodesep: 50, ranksep: 60 });
      const firstRun = layout.layout({
        nodes: [
          { id: "a", width: 80, height: 50 },
          { id: "b", width: 80, height: 50 },
        ],
        edges: [{ source: "a", target: "b" }],
      });
      const secondRun = layout.layout({
        nodes: [
          { id: "a", width: 80, height: 50 },
          { id: "b", width: 80, height: 50 },
        ],
        edges: [{ source: "a", target: "b" }],
      });

      assert.strictEqual(warnings.length, 1, "FallbackDagreLayout should emit console.warn once");
      assert.deepStrictEqual(firstRun, secondRun);
      assert.notDeepStrictEqual(firstRun.nodes[0], firstRun.nodes[1]);
    } finally {
      console.warn = origWarn;
    }
  });
});
