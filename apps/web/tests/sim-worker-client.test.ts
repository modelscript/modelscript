// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { disposeSimWorker, simulateInWasmWorker } from "../src/util/sim-worker-client.js";

class MockSimWorker {
  public onmessage: ((event: MessageEvent) => void) | null = null;
  public onerror: ((event: ErrorEvent) => void) | null = null;
  public terminated = false;
  public readonly postedMessages: unknown[] = [];

  public postMessage(msg: unknown): void {
    this.postedMessages.push(msg);
  }

  public terminate(): void {
    this.terminated = true;
  }

  public emitMessage(data: unknown): void {
    this.onmessage?.({ data } as MessageEvent);
  }
}

describe("sim-worker-client idle termination (45s)", () => {
  it("terminates idle simulation worker after 45s, cancels timer on new requests, and respawns cleanly", async (t) => {
    const globalAny = globalThis as { Worker?: unknown; window?: unknown };
    const origWorker = globalAny.Worker;
    const origWindow = globalAny.window;
    const workers: MockSimWorker[] = [];

    t.mock.timers.enable({ apis: ["setTimeout"] });
    globalAny.window = { location: { origin: "https://modelscript.test" } };
    globalAny.Worker = class {
      constructor() {
        const w = new MockSimWorker();
        workers.push(w);
        return w;
      }
    };

    try {
      const p1 = simulateInWasmWorker({
        libraryName: "Modelica",
        version: "4.0.0",
        className: "BouncingBall",
      });
      assert.equal(workers.length, 1);
      const w1 = workers[0]!;
      const req1 = w1.postedMessages[0] as { id: number };
      w1.emitMessage({ id: req1.id, ok: true, t: [0, 1], y: [[1], [0]], states: ["h"] });
      const res1 = await p1;
      assert.equal(res1.ok, true);

      // Advance 44.9s — still alive, then start a second request to cancel the idle timer
      t.mock.timers.tick(44_900);
      assert.equal(w1.terminated, false);

      const p2 = simulateInWasmWorker({
        libraryName: "Modelica",
        version: "4.0.0",
        className: "BouncingBall",
      });
      assert.equal(workers.length, 1);
      const req2 = w1.postedMessages[1] as { id: number };

      // Crossing the original 45s point while p2 is pending must not terminate the worker
      t.mock.timers.tick(1_000);
      assert.equal(w1.terminated, false);

      w1.emitMessage({ id: req2.id, ok: true, t: [0, 1], y: [[1], [0]], states: ["h"] });
      await p2;

      // Full 45s idle after p2 settles terminates w1
      t.mock.timers.tick(44_999);
      assert.equal(w1.terminated, false);
      t.mock.timers.tick(1);
      assert.equal(w1.terminated, true);

      // Subsequent simulation spawns a fresh worker
      const p3 = simulateInWasmWorker({
        libraryName: "Modelica",
        version: "4.0.0",
        className: "Pendulum",
      });
      assert.equal(workers.length, 2);
      const w2 = workers[1]!;
      const req3 = w2.postedMessages[0] as { id: number };
      w2.emitMessage({ id: req3.id, ok: true, t: [0], y: [[0]], states: ["phi"] });
      const res3 = await p3;
      assert.equal(res3.ok, true);
    } finally {
      disposeSimWorker();
      t.mock.timers.reset();
      if (origWorker === undefined) {
        delete globalAny.Worker;
      } else {
        globalAny.Worker = origWorker;
      }
      if (origWindow === undefined) {
        delete globalAny.window;
      } else {
        globalAny.window = origWindow;
      }
    }
  });
});
