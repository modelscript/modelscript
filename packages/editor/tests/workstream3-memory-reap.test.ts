// SPDX-License-Identifier: AGPL-3.0-or-later

import { box, compileToStep } from "@modelscript/cad";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildGlbDataUri, buildGlbObjectUrl, tessellateStepSource } from "../src/workbench/hooks/step-tessellation.js";
import { EdaTapeoutWorkerClient } from "../src/workbench/util/eda-tapeout-client.js";
import { WorkerPdkClient } from "../src/workbench/util/pdk-client.js";

class MockEventWorker {
  public readonly postedMessages: unknown[] = [];
  public terminated = false;
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>();

  public addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  public removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  public postMessage(msg: unknown): void {
    this.postedMessages.push(msg);
  }

  public terminate(): void {
    this.terminated = true;
  }

  public emitMessage(data: unknown): void {
    for (const listener of this.listeners.get("message") ?? []) {
      listener({ data });
    }
  }
}

describe("STEP GLB object URL generation", () => {
  const sampleMesh = {
    positions: [0, 0, 0, 1, 0, 0, 0, 1, 0],
    normals: [0, 0, 1, 0, 0, 1, 0, 0, 1],
  };

  it("keeps buildGlbDataUri returning Base64 data URIs while buildGlbObjectUrl uses Blob URLs with fallback", () => {
    assert.equal(buildGlbDataUri({ positions: [], normals: [] }), "");
    assert.equal(buildGlbObjectUrl({ positions: [], normals: [] }), "");

    const dataUri = buildGlbDataUri(sampleMesh, "Triangle");
    assert.ok(dataUri.startsWith("data:model/gltf-binary;base64,"), "buildGlbDataUri must always return a data: URI");

    const origCreateObjectURL = URL.createObjectURL;
    try {
      let createdMimeType = "";
      let createdByteLength = 0;
      URL.createObjectURL = ((blob: Blob) => {
        createdMimeType = blob.type;
        createdByteLength = blob.size;
        return "blob:mock/step-glb-1";
      }) as typeof URL.createObjectURL;

      const objUrl = buildGlbObjectUrl(sampleMesh, "Triangle");
      assert.equal(objUrl, "blob:mock/step-glb-1");
      assert.equal(createdMimeType, "model/gltf-binary");
      assert.ok(createdByteLength > 12);

      // Verify tessellateStepSource uses buildGlbObjectUrl for component CAD URIs
      const minimalStep = compileToStep(box({ width: 10, height: 10, depth: 10, name: "Bracket" }), "Bracket");
      const tessellated = tessellateStepSource(minimalStep);
      assert.equal(tessellated.components.length, 1);
      assert.equal(tessellated.components[0]?.cad?.uri, "blob:mock/step-glb-1");

      // Verify fallback when URL.createObjectURL is unavailable
      (URL as { createObjectURL?: unknown }).createObjectURL = undefined;
      const fallbackUrl = buildGlbObjectUrl(sampleMesh, "Triangle");
      assert.ok(fallbackUrl.startsWith("data:model/gltf-binary;base64,"));
    } finally {
      URL.createObjectURL = origCreateObjectURL;
    }
  });
});

describe("Auxiliary worker idle termination (45s)", () => {
  it("WorkerPdkClient terminates idle worker after 45s and respawns cleanly on next call", async (t) => {
    const globalAny = globalThis as { Worker?: unknown };
    const origWorker = globalAny.Worker;
    const workers: MockEventWorker[] = [];

    t.mock.timers.enable({ apis: ["setTimeout"] });
    globalAny.Worker = class {
      constructor() {
        const w = new MockEventWorker();
        workers.push(w);
        return w;
      }
    };

    const client = new WorkerPdkClient("sky130A");
    try {
      const p1 = client.getManifest();
      assert.equal(workers.length, 1);
      const w1 = workers[0]!;
      // Expect initial setPdk sync + getManifest
      assert.equal(w1.postedMessages.length, 2);
      const req1 = w1.postedMessages[1] as { id: number; op: string };
      assert.equal(req1.op, "getManifest");
      w1.emitMessage({ id: req1.id, ok: true, result: { id: "sky130A" } });
      await p1;

      // Advance 44.9s — worker must still be alive, then start a second request to reset the timer
      t.mock.timers.tick(44_900);
      assert.equal(w1.terminated, false);

      const p2 = client.getCacheStats();
      assert.equal(workers.length, 1);
      const req2 = w1.postedMessages[2] as { id: number; op: string };
      // Advancing past original 45s mark while request is in-flight must NOT kill worker
      t.mock.timers.tick(1_000);
      assert.equal(w1.terminated, false);

      w1.emitMessage({ id: req2.id, ok: true, result: { hits: 1 } });
      await p2;

      // Now idle for full 45s -> worker is terminated
      t.mock.timers.tick(44_999);
      assert.equal(w1.terminated, false);
      t.mock.timers.tick(1);
      assert.equal(w1.terminated, true);

      // Subsequent request spawns a fresh worker and re-syncs non-default PDK
      const p3 = client.getManifest();
      assert.equal(workers.length, 2);
      const w2 = workers[1]!;
      assert.equal(w2.postedMessages.length, 2);
      const syncReq = w2.postedMessages[0] as { op: string; pdkId: string };
      assert.equal(syncReq.op, "setPdk");
      assert.equal(syncReq.pdkId, "sky130A");
      const req3 = w2.postedMessages[1] as { id: number; op: string };
      w2.emitMessage({ id: req3.id, ok: true, result: { id: "sky130A" } });
      await p3;
    } finally {
      client.dispose();
      t.mock.timers.reset();
      if (origWorker === undefined) {
        delete globalAny.Worker;
      } else {
        globalAny.Worker = origWorker;
      }
    }
  });

  it("EdaTapeoutWorkerClient terminates idle worker after 45s only once studio pass 2 settles", async (t) => {
    const globalAny = globalThis as { Worker?: unknown };
    const origWorker = globalAny.Worker;
    const workers: MockEventWorker[] = [];

    t.mock.timers.enable({ apis: ["setTimeout"] });
    globalAny.Worker = class {
      constructor() {
        const w = new MockEventWorker();
        workers.push(w);
        return w;
      }
    };

    const client = new EdaTapeoutWorkerClient();
    try {
      const pass1Events: number[] = [];
      const studioPromise = client.runStudio({ rtlSource: "module top; endmodule", language: "verilog" }, (snap) => {
        if (snap.pass !== null) pass1Events.push(snap.pass);
      });
      assert.equal(workers.length, 1);
      const w1 = workers[0]!;
      const studioReq = w1.postedMessages.find((m) => (m as { op?: string }).op === "studio") as { id: number };
      assert.ok(studioReq);

      // Pass 1 keeps request pending -> must NOT schedule idle terminate
      w1.emitMessage({
        id: studioReq.id,
        ok: true,
        op: "studio",
        pass: 1,
        tapeout: null,
        sta: null,
        thermal: null,
        dieDataUrl: "",
      });
      t.mock.timers.tick(60_000);
      assert.equal(w1.terminated, false);
      assert.deepEqual(pass1Events, [1]);

      // Pass 2 settles request -> starts 45s idle timer
      w1.emitMessage({
        id: studioReq.id,
        ok: true,
        op: "studio",
        pass: 2,
        tapeout: null,
        sta: null,
        thermal: null,
        dieDataUrl: "data:image/png;base64,",
      });
      await studioPromise;

      t.mock.timers.tick(44_999);
      assert.equal(w1.terminated, false);
      t.mock.timers.tick(1);
      assert.equal(w1.terminated, true);

      // Subsequent scene3d request spawns a fresh worker
      const scenePromise = client.runScene3d({ rtlSource: "module next_top; endmodule", language: "verilog" });
      assert.equal(workers.length, 2);
      const w2 = workers[1]!;
      const sceneReq = w2.postedMessages.find((m) => (m as { op?: string }).op === "scene3d") as { id: number };
      w2.emitMessage({ id: sceneReq.id, ok: true, op: "scene3d", components: [], tour: null });
      const sceneRes = await scenePromise;
      assert.deepEqual(sceneRes, { components: [], tour: null });
    } finally {
      client.dispose();
      t.mock.timers.reset();
      if (origWorker === undefined) {
        delete globalAny.Worker;
      } else {
        globalAny.Worker = origWorker;
      }
    }
  });
});
