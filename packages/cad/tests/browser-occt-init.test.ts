// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { box } from "../src/primitives.js";
import { compileToStep, compileToStepAsync } from "../src/step-compiler.js";
import {
  CSGWorker,
  getBrowserOcctWasmUrl,
  registerBrowserOcctWasmUrl,
  type OcctInitOptions,
  type OpenCascadeInstance,
  type OpenCascadePoint,
  type TopoDS_Shape,
} from "../src/worker.js";

const origWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
const origFetchDescriptor = Object.getOwnPropertyDescriptor(globalThis, "fetch");

function restoreGlobals(): void {
  if (origWindowDescriptor) {
    Object.defineProperty(globalThis, "window", origWindowDescriptor);
  } else {
    delete (globalThis as Record<string, unknown>)["window"];
  }
  if (origFetchDescriptor) {
    Object.defineProperty(globalThis, "fetch", origFetchDescriptor);
  } else {
    delete (globalThis as Record<string, unknown>)["fetch"];
  }
  registerBrowserOcctWasmUrl(null);
}

function makeMockPoint(x: number, y: number, z: number): OpenCascadePoint {
  return {
    X: () => x,
    Y: () => y,
    Z: () => z,
    Transformed: () => makeMockPoint(x, y, z),
    delete: () => {},
  };
}

function createMockBrowserOcctInstance(): { oc: OpenCascadeInstance; expectedStep: string } {
  const virtualFiles = new Map<string, string>();
  const expectedStep = [
    "ISO-10303-21;",
    "HEADER;",
    "FILE_DESCRIPTION(('Browser OCCT Model'),'2;1');",
    "FILE_NAME('BrowserShape','2026-01-01T00:00:00',('Author'),('Org'),'OCCT','OCCT','');",
    "FILE_SCHEMA(('AUTOMOTIVE_DESIGN { 1 0 10303 214 1 1 1 1 }'));",
    "ENDSEC;",
    "DATA;",
    "#10=MANIFOLD_SOLID_BREP('BrowserBox',#11);",
    "ENDSEC;",
    "END-ISO-10303-21;",
    "",
  ].join("\n");

  const nodes: readonly [number, number, number][] = [
    [0, 0, 0],
    [10, 0, 0],
    [10, 20, 0],
    [0, 20, 0],
  ];
  const tris: readonly [number, number, number][] = [
    [1, 2, 3],
    [1, 3, 4],
  ];

  const createShape = (): TopoDS_Shape => ({
    Orientation_1: () => 0,
    delete: () => {},
  });

  const oc: OpenCascadeInstance = {
    BRepPrimAPI_MakeBox_1: class {
      Solid() {
        return createShape();
      }
      delete() {}
    },
    BRepPrimAPI_MakeCylinder_1: class {
      Solid() {
        return createShape();
      }
      delete() {}
    },
    BRepAlgoAPI_Cut_3: class {
      Build() {}
      IsDone() {
        return true;
      }
      Shape() {
        return createShape();
      }
      delete() {}
    },
    BRepMesh_IncrementalMesh_2: class {
      Perform() {}
      delete() {}
    },
    TopExp_Explorer_2: class {
      private visited = false;
      More() {
        return !this.visited;
      }
      Current() {
        return createShape();
      }
      Next() {
        this.visited = true;
      }
      delete() {}
    },
    TopAbs_ShapeEnum: { TopAbs_FACE: 1, TopAbs_SHAPE: 2 },
    TopAbs_Orientation: { TopAbs_FORWARD: 0, TopAbs_REVERSED: 1 },
    TopoDS: {
      Face_1: (s: TopoDS_Shape) => Object.assign(s, { delete: () => {} }),
    },
    TopLoc_Location_1: class {
      IsIdentity() {
        return true;
      }
      Transformation() {
        return null;
      }
      delete() {}
    },
    BRep_Tool: {
      Triangulation: () => ({
        IsNull: () => false,
        get: () => ({
          NbNodes: () => nodes.length,
          NbTriangles: () => tris.length,
          Triangle: (index: number) => {
            const [a, b, c] = tris[index - 1] ?? [1, 2, 3];
            return {
              Value: (idx: number) => (idx === 1 ? a : idx === 2 ? b : c),
              delete: () => {},
            };
          },
          Node: (index: number) => {
            const [x, y, z] = nodes[index - 1] ?? [0, 0, 0];
            return makeMockPoint(x, y, z);
          },
        }),
      }),
    },
    STEPControl_StepModelType: { STEPControl_AsIs: 0 },
    STEPControl_Writer_1: class {
      Transfer() {
        return 1;
      }
      Write(filename: string) {
        virtualFiles.set(filename, expectedStep);
        return 1;
      }
      delete() {}
    },
    FS: {
      readFile(path: string) {
        const content = virtualFiles.get(path);
        if (content === undefined) throw new Error(`ENOENT: ${path}`);
        return content;
      },
      unlink(path: string) {
        virtualFiles.delete(path);
      },
    },
  };

  return { oc, expectedStep };
}

describe("@modelscript/cad browser OCCT WASM loader", () => {
  it("fetches registered browser WASM URL, initializes OCCT, evaluates mesh, and exports STEP", async () => {
    const wasmUrl = "https://cdn.example.test/occt/opencascade.wasm.wasm";
    const dummyWasmBytes = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    const fetchedUrls: string[] = [];
    const initCalls: Array<{
      wasmBinary?: ArrayBuffer | Uint8Array;
      locateFile?: (p: string) => string;
    }> = [];
    const { oc, expectedStep } = createMockBrowserOcctInstance();

    try {
      assert.equal(getBrowserOcctWasmUrl(), null);
      registerBrowserOcctWasmUrl(wasmUrl);
      assert.equal(getBrowserOcctWasmUrl(), wasmUrl);

      Object.defineProperty(globalThis, "window", { value: {}, configurable: true, writable: true });
      Object.defineProperty(globalThis, "fetch", {
        value: async (input: string | URL | Request) => {
          fetchedUrls.push(String(input));
          return {
            ok: true,
            status: 200,
            statusText: "OK",
            arrayBuffer: async () => dummyWasmBytes.buffer.slice(0),
          };
        },
        configurable: true,
        writable: true,
      });

      const initWasm: NonNullable<OcctInitOptions["initWasm"]> = async (opts) => {
        initCalls.push(opts);
        return oc;
      };

      const worker = new CSGWorker();
      await worker.init({ initWasm });

      assert.deepEqual(fetchedUrls, [wasmUrl]);
      assert.equal(initCalls.length, 1);
      assert.ok(initCalls[0]?.wasmBinary instanceof ArrayBuffer);
      assert.deepEqual(new Uint8Array(initCalls[0].wasmBinary), dummyWasmBytes);
      assert.equal(initCalls[0]?.locateFile?.("opencascade.wasm.wasm"), wasmUrl);

      const solid = box({ width: 10, height: 20, depth: 5, name: "BrowserBox" });
      const mesh = await worker.evaluateSolidToMesh(solid);
      assert.ok(mesh.vertices instanceof Float32Array);
      assert.ok(mesh.indices instanceof Uint32Array);
      assert.equal(mesh.indices.length, 6);
      assert.ok(mesh.vertices.length > 0);

      const step = await compileToStepAsync(solid, {
        preferOcct: true,
        occtWorker: worker,
      });
      assert.equal(step, expectedStep);
    } finally {
      restoreGlobals();
    }
  });

  it("forwards direct Uint8Array wasmBinary through evaluateSolidToMesh and exportSolidToStep without fetch", async () => {
    const directBytes = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    const { oc, expectedStep } = createMockBrowserOcctInstance();
    let fetchCalled = false;
    let receivedBinary: ArrayBuffer | Uint8Array | undefined;

    try {
      Object.defineProperty(globalThis, "window", { value: {}, configurable: true, writable: true });
      Object.defineProperty(globalThis, "fetch", {
        value: async () => {
          fetchCalled = true;
          throw new Error("fetch should not be called when wasmBinary is provided");
        },
        configurable: true,
        writable: true,
      });

      const initWasm: NonNullable<OcctInitOptions["initWasm"]> = async (opts) => {
        receivedBinary = opts.wasmBinary;
        return oc;
      };

      const solid = box({ width: 4, height: 5, depth: 6, name: "DirectBinaryBox" });
      const meshWorker = new CSGWorker();
      const mesh = await meshWorker.evaluateSolidToMesh(solid, 0.05, 0.35, {
        wasmBinary: directBytes,
        initWasm,
      });
      assert.equal(fetchCalled, false);
      assert.equal(receivedBinary, directBytes);
      assert.equal(mesh.indices.length, 6);

      const stepWorker = new CSGWorker();
      const step = await stepWorker.exportSolidToStep(solid, {
        wasmBinary: directBytes.buffer,
        initWasm,
      });
      assert.equal(fetchCalled, false);
      assert.equal(receivedBinary, directBytes.buffer);
      assert.equal(step, expectedStep);
    } finally {
      restoreGlobals();
    }
  });

  it("throws a clear descriptive error in browser when neither wasmBinary nor URL is provided", async () => {
    try {
      registerBrowserOcctWasmUrl(null);
      Object.defineProperty(globalThis, "window", { value: {}, configurable: true, writable: true });

      const worker = new CSGWorker();
      await assert.rejects(() => worker.init(), /WASM binary or URL is required in browser environments/i);
    } finally {
      restoreGlobals();
    }
  });

  it("attempts OCCT export in compileToStepAsync when browser URL is registered and falls back cleanly on failure", async () => {
    const wasmUrl = "https://cdn.example.test/occt/unavailable.wasm";
    let fetchAttempted = false;

    try {
      registerBrowserOcctWasmUrl(wasmUrl);
      Object.defineProperty(globalThis, "window", { value: {}, configurable: true, writable: true });
      Object.defineProperty(globalThis, "fetch", {
        value: async () => {
          fetchAttempted = true;
          return { ok: false, status: 404, statusText: "Not Found", arrayBuffer: async () => new ArrayBuffer(0) };
        },
        configurable: true,
        writable: true,
      });

      const solid = box({ width: 3, height: 4, depth: 5, name: "FallbackBox" });
      const opts = { preferOcct: true, timeStamp: "2026-01-01T00:00:00Z" };
      const step = await compileToStepAsync(solid, opts);

      assert.equal(fetchAttempted, true);
      assert.equal(step, compileToStep(solid, undefined, opts));
    } finally {
      restoreGlobals();
    }
  });
});
