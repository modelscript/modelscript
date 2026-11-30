// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { computeIncrementalStabilization, type NodePosition } from "../src/incremental-layout.js";
import { disposeLayoutWorker, runLayeredLayoutInWorker } from "../src/layout-worker.js";

function rectsOverlap(a: NodePosition, b: NodePosition): boolean {
  const dx = Math.abs(a.x + a.width / 2 - (b.x + b.width / 2));
  const dy = Math.abs(a.y + a.height / 2 - (b.y + b.height / 2));
  return dx < (a.width + b.width) / 2 && dy < (a.height + b.height) / 2;
}

describe("Incremental Layout Spatial Hash & Persistent Worker", () => {
  it("resolves 400 overlapping nodes cleanly with zero overlaps in <100ms", () => {
    const incoming: NodePosition[] = [];
    // 100 clusters of 4 mutually overlapping nodes (400 nodes total)
    for (let c = 0; c < 100; c++) {
      const cx = (c % 10) * 320;
      const cy = Math.floor(c / 10) * 220;
      for (let k = 0; k < 4; k++) {
        incoming.push({
          id: `n_${c}_${k}`,
          x: cx + (k % 2) * 20,
          y: cy + Math.floor(k / 2) * 10,
          width: 60,
          height: 30,
        });
      }
    }

    const t0 = performance.now();
    const resolved = computeIncrementalStabilization([], incoming, [], {
      padding: 12,
      iterations: 20,
    });
    const elapsedMs = performance.now() - t0;

    assert.strictEqual(resolved.length, 400);
    assert.ok(elapsedMs < 100, `Expected 400-node spatial layout to finish in <100ms, took ${elapsedMs.toFixed(2)}ms`);

    let overlapCount = 0;
    for (let i = 0; i < resolved.length; i++) {
      for (let j = i + 1; j < resolved.length; j++) {
        if (rectsOverlap(resolved[i]!, resolved[j]!)) {
          overlapCount++;
        }
      }
    }
    assert.strictEqual(overlapCount, 0, `Expected zero overlapping pairs after stabilization, got ${overlapCount}`);
  });

  it("preserves parent-child containment skip rules with spatial hash", () => {
    const incoming: NodePosition[] = [
      { id: "group", x: 0, y: 0, width: 200, height: 150 },
      { id: "child", x: 20, y: 20, width: 80, height: 40, parent: "group" },
    ];
    const resolved = computeIncrementalStabilization([], incoming, [], { padding: 20, iterations: 10 });
    const group = resolved.find((n) => n.id === "group")!;
    const child = resolved.find((n) => n.id === "child")!;
    assert.strictEqual(group.x, 0);
    assert.strictEqual(group.y, 0);
    assert.strictEqual(child.x, 20);
    assert.strictEqual(child.y, 20);
  });

  it("reuses a persistent mock Worker across sequential and concurrent calls and terminates on disposeLayoutWorker()", async () => {
    const OriginalWorker = globalThis.Worker;
    let createdCount = 0;
    let terminatedCount = 0;
    const postedIds: number[] = [];
    let activeWorkerInstance: MockWorker | null = null;
    const setActiveWorker = (instance: MockWorker) => {
      activeWorkerInstance = instance;
    };

    class MockWorker {
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: ((err: ErrorEvent) => void) | null = null;
      private respondMode: "normal" | "hangOnce" | "errorOnce" = "normal";

      constructor(_url: string | URL) {
        createdCount++;
        setActiveWorker(this);
      }

      setMode(mode: "normal" | "hangOnce" | "errorOnce") {
        this.respondMode = mode;
      }

      postMessage(payload: { id: number; model: { nodes: { id: string }[] } }) {
        postedIds.push(payload.id);
        if (this.respondMode === "hangOnce") {
          this.respondMode = "normal";
          return;
        }
        if (this.respondMode === "errorOnce") {
          this.respondMode = "normal";
          queueMicrotask(() => {
            this.onerror?.(new Error("Simulated worker crash") as unknown as ErrorEvent);
          });
          return;
        }
        queueMicrotask(() => {
          const nodes = payload.model.nodes.map((n, idx) => ({
            id: n.id,
            x: payload.id * 1000 + idx * 50,
            y: 10,
          }));
          this.onmessage?.({ data: { id: payload.id, ok: true, nodes } } as MessageEvent);
        });
      }

      terminate() {
        terminatedCount++;
      }
    }

    (globalThis as unknown as { Worker: unknown }).Worker = MockWorker;
    try {
      disposeLayoutWorker();

      // Sequential calls reuse the single worker
      const res1 = await runLayeredLayoutInWorker(
        { nodes: [{ id: "A", width: 80, height: 40 }], edges: [] },
        { rankdir: "LR" },
        () => ({ nodes: [{ id: "A", x: -1, y: -1 }] }),
      );
      assert.strictEqual(res1.usedWorker, true);
      assert.strictEqual(createdCount, 1);
      assert.strictEqual(terminatedCount, 0);

      const res2 = await runLayeredLayoutInWorker(
        { nodes: [{ id: "B", width: 80, height: 40 }], edges: [] },
        { rankdir: "LR" },
        () => ({ nodes: [{ id: "B", x: -1, y: -1 }] }),
      );
      assert.strictEqual(res2.usedWorker, true);
      assert.strictEqual(createdCount, 1);
      assert.strictEqual(terminatedCount, 0);

      // Concurrent calls share the same persistent worker and correlate via request id
      const [c1, c2] = await Promise.all([
        runLayeredLayoutInWorker(
          { nodes: [{ id: "C1", width: 80, height: 40 }], edges: [] },
          { rankdir: "LR" },
          () => ({ nodes: [{ id: "C1", x: -1, y: -1 }] }),
        ),
        runLayeredLayoutInWorker(
          { nodes: [{ id: "C2", width: 80, height: 40 }], edges: [] },
          { rankdir: "LR" },
          () => ({ nodes: [{ id: "C2", x: -1, y: -1 }] }),
        ),
      ]);
      assert.strictEqual(c1.usedWorker, true);
      assert.strictEqual(c2.usedWorker, true);
      assert.notStrictEqual(c1.nodes[0]!.x, c2.nodes[0]!.x);
      assert.strictEqual(createdCount, 1);
      assert.strictEqual(terminatedCount, 0);
      assert.strictEqual(postedIds.length, 4);

      // Timeout rejects only the timed-out request and keeps the persistent worker alive
      activeWorkerInstance!.setMode("hangOnce");
      const timedOutRes = await runLayeredLayoutInWorker(
        { nodes: [{ id: "T", width: 80, height: 40 }], edges: [] },
        { timeoutMs: 20 },
        () => ({ nodes: [{ id: "T", x: 99, y: 99 }] }),
      );
      assert.strictEqual(timedOutRes.usedWorker, false);
      assert.strictEqual(timedOutRes.nodes[0]!.x, 99);
      assert.strictEqual(terminatedCount, 0);

      const afterTimeoutRes = await runLayeredLayoutInWorker(
        { nodes: [{ id: "OK", width: 80, height: 40 }], edges: [] },
        { rankdir: "LR" },
        () => ({ nodes: [{ id: "OK", x: -1, y: -1 }] }),
      );
      assert.strictEqual(afterTimeoutRes.usedWorker, true);
      assert.strictEqual(createdCount, 1);

      // Worker onerror rejects pending request and resets worker cleanly
      activeWorkerInstance!.setMode("errorOnce");
      const erroredRes = await runLayeredLayoutInWorker(
        { nodes: [{ id: "E", width: 80, height: 40 }], edges: [] },
        { rankdir: "LR" },
        () => ({ nodes: [{ id: "E", x: 77, y: 77 }] }),
      );
      assert.strictEqual(erroredRes.usedWorker, false);
      assert.strictEqual(erroredRes.nodes[0]!.x, 77);
      assert.strictEqual(terminatedCount, 1);

      // Subsequent call creates a fresh worker after reset
      const recoveredRes = await runLayeredLayoutInWorker(
        { nodes: [{ id: "R", width: 80, height: 40 }], edges: [] },
        { rankdir: "LR" },
        () => ({ nodes: [{ id: "R", x: -1, y: -1 }] }),
      );
      assert.strictEqual(recoveredRes.usedWorker, true);
      assert.strictEqual(createdCount, 2);

      // Explicit disposal terminates the worker
      disposeLayoutWorker();
      assert.strictEqual(terminatedCount, 2);
    } finally {
      disposeLayoutWorker();
      (globalThis as unknown as { Worker: unknown }).Worker = OriginalWorker;
    }
  });
});
