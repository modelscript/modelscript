// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createBrowserRolloutWorkerSource, RlvrWorkerPool, type RlvrWorkerTask } from "../src/index.js";

describe("RlvrWorkerPool", () => {
  it("executes normal tasks and parallel execBatch preserving exact input order", async () => {
    const pool = new RlvrWorkerPool({
      workers: 3,
      defaultTimeoutMs: 2500,
      maxMemoryMb: 128,
    });

    try {
      const single = await pool.exec<{ sum: number; id: string }>({
        id: "single-eval",
        kind: "eval-fn",
        payload: { a: 19, b: 23 },
        code: "return { sum: payload.a + payload.b, id: ctx.taskId };",
      });

      assert.equal(single.status, "ok");
      assert.deepEqual(single.result, { sum: 42, id: "single-eval" });
      assert.ok(single.elapsedMs >= 0);
      assert.ok(single.workerId >= 1);

      // Deliberately stagger sleep durations so later items finish earlier,
      // verifying execBatch still preserves exact input order.
      const batchTasks: RlvrWorkerTask[] = [
        { id: "b0", kind: "sleep", durationMs: 70, payload: "first" },
        { id: "b1", kind: "sleep", durationMs: 10, payload: "second" },
        { id: "b2", kind: "sleep", durationMs: 40, payload: "third" },
        {
          id: "b3",
          kind: "eval-fn",
          payload: 7,
          code: "return payload * payload;",
        },
        { id: "b4", kind: "echo", payload: { tag: "fifth" } },
      ];

      const results = await pool.execBatch<unknown>(batchTasks);
      assert.equal(results.length, 5);
      for (const r of results) {
        assert.equal(r.status, "ok");
      }
      assert.equal(results[0]?.result, "first");
      assert.equal(results[1]?.result, "second");
      assert.equal(results[2]?.result, "third");
      assert.equal(results[3]?.result, 49);
      assert.deepEqual(results[4]?.result, { tag: "fifth" });

      const stats = pool.getStats();
      assert.equal(stats.workers, 3);
      assert.equal(stats.activeTasks, 0);
      assert.equal(stats.completedTasks, 6);
      assert.equal(stats.timeouts, 0);
    } finally {
      await pool.shutdown();
    }
  });

  it("hard-preempts a synchronous while (true) {} infinite loop within ~150ms without freezing the host event loop and respawns a healthy worker", async () => {
    const pool = new RlvrWorkerPool({
      workers: 1,
      defaultTimeoutMs: 2500,
      maxMemoryMb: 128,
    });

    try {
      // Measure host event loop responsiveness while the worker is stuck in while (true) {}
      let hostTicks = 0;
      const heartbeat = setInterval(() => {
        hostTicks++;
      }, 20);

      const wallStart = performance.now();
      let stuckResult;
      try {
        stuckResult = await pool.exec(
          {
            id: "infinite-loop",
            kind: "eval-fn",
            code: "while (true) {}",
          },
          150,
        );
      } finally {
        clearInterval(heartbeat);
      }
      const wallElapsed = performance.now() - wallStart;

      assert.equal(stuckResult.status, "timed-out");
      assert.match(stuckResult.error ?? "", /exceeded hard timeout of 150ms/i);
      assert.ok(wallElapsed < 1000, `Expected hard preemption well under 1000ms, took ${wallElapsed.toFixed(1)}ms`);
      assert.ok(hostTicks >= 2, `Expected host event loop to stay responsive (>= 2 ticks), got ${hostTicks}`);

      const statsAfterTimeout = pool.getStats();
      assert.equal(statsAfterTimeout.timeouts, 1);
      assert.ok(statsAfterTimeout.respawns >= 1);
      assert.equal(statsAfterTimeout.activeTasks, 0);

      // The single-worker pool must immediately execute the next task on the freshly respawned worker
      const recovery = await pool.exec<number>({
        id: "post-preempt-recovery",
        kind: "eval-fn",
        payload: 21,
        code: "return payload * 2;",
      });

      assert.equal(recovery.status, "ok");
      assert.equal(recovery.result, 42);
      assert.notEqual(recovery.workerId, stuckResult.workerId, "Expected replacement worker to have a new workerId");
    } finally {
      await pool.shutdown();
    }
  });

  it("automatically recycles workers when maxRolloutsPerWorker is reached", async () => {
    const pool = new RlvrWorkerPool({
      workers: 1,
      defaultTimeoutMs: 2500,
      maxRolloutsPerWorker: 2,
    });

    try {
      const r1 = await pool.exec<number>({ kind: "echo", payload: 1 });
      const r2 = await pool.exec<number>({ kind: "echo", payload: 2 });
      const r3 = await pool.exec<number>({ kind: "echo", payload: 3 });
      const r4 = await pool.exec<number>({ kind: "echo", payload: 4 });

      assert.equal(r1.status, "ok");
      assert.equal(r1.recycled, false);
      assert.equal(r2.status, "ok");
      assert.equal(r2.recycled, true);
      assert.equal(r1.workerId, r2.workerId);

      assert.equal(r3.status, "ok");
      assert.notEqual(r3.workerId, r2.workerId);
      assert.equal(r3.recycled, false);

      assert.equal(r4.status, "ok");
      assert.equal(r4.workerId, r3.workerId);
      assert.equal(r4.recycled, true);

      const stats = pool.getStats();
      assert.equal(stats.completedTasks, 4);
      assert.ok(stats.recycles >= 2, `Expected recycles >= 2, got ${stats.recycles}`);
      assert.ok(stats.respawns >= 2, `Expected respawns >= 2, got ${stats.respawns}`);
    } finally {
      await pool.shutdown();
    }
  });

  it("handles task errors cleanly and supports shutdown + browser worker source generation", async () => {
    const browserSrc = createBrowserRolloutWorkerSource();
    assert.ok(browserSrc.includes("self.onmessage"));
    assert.ok(browserSrc.includes("self.postMessage"));
    assert.ok(browserSrc.includes("eval-fn"));

    const pool = new RlvrWorkerPool({ workers: 1, defaultTimeoutMs: 1000 });
    try {
      const failed = await pool.exec({
        kind: "eval-fn",
        code: 'throw new Error("boom-rollout");',
      });
      assert.equal(failed.status, "error");
      assert.match(failed.error ?? "", /boom-rollout/);
    } finally {
      await pool.shutdown();
    }

    const afterShutdown = await pool.exec({ kind: "echo", payload: "nope" });
    assert.equal(afterShutdown.status, "error");
    assert.equal(pool.getStats().workers, 0);
  });
});
