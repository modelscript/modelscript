// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { box } from "../src/primitives.js";
import { compileToStep, compileToStepAsync } from "../src/step-compiler.js";
import { CSGWorker, type OpenCascadeInstance, type TopoDS_Shape } from "../src/worker.js";

function createStepMockOc(options?: {
  omitModelTypeEnum?: boolean;
  omitWriter?: boolean;
  omitFs?: boolean;
  returnUint8Array?: boolean;
  failWrite?: boolean;
}) {
  const virtualFiles = new Map<string, string | Uint8Array>();
  const calls: string[] = [];
  let writerCreated = 0;
  let writerDeleted = 0;
  let shapeCreated = 0;
  let shapeDeleted = 0;
  let makeBoxDeleted = 0;
  let transferArgs: unknown[] = [];

  const createShape = (): TopoDS_Shape => {
    shapeCreated++;
    let deleted = false;
    return {
      delete() {
        if (!deleted) {
          deleted = true;
          shapeDeleted++;
        }
      },
    };
  };

  const stepBody = [
    "ISO-10303-21;",
    "HEADER;",
    "FILE_DESCRIPTION(('Open CASCADE Model'),'2;1');",
    "FILE_NAME('Open CASCADE Shape','2026-01-01T00:00:00',('Author'),('Org'),'OCCT','OCCT','');",
    "FILE_SCHEMA(('AUTOMOTIVE_DESIGN { 1 0 10303 214 1 1 1 1 }'));",
    "ENDSEC;",
    "DATA;",
    "#10=MANIFOLD_SOLID_BREP('box',#11);",
    "ENDSEC;",
    "END-ISO-10303-21;",
    "",
  ].join("\n");

  const oc = {
    BRepPrimAPI_MakeBox_1: class {
      constructor(
        public readonly w: number,
        public readonly l: number,
        public readonly h: number,
      ) {
        calls.push(`MakeBox(${w},${l},${h})`);
      }
      Solid() {
        return createShape();
      }
      delete() {
        makeBoxDeleted++;
      }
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
      More() {
        return false;
      }
      Current() {
        return createShape();
      }
      Next() {}
      delete() {}
    },
    TopAbs_ShapeEnum: { TopAbs_FACE: 1, TopAbs_SHAPE: 2 },
    TopoDS: {
      Face_1: (s: TopoDS_Shape) => s as TopoDS_Shape & { delete(): void },
    },
    TopLoc_Location_1: class {
      Transformation() {
        return null;
      }
      delete() {}
    },
    BRep_Tool: {
      Triangulation: () => ({
        IsNull: () => true,
        get: () => {
          throw new Error("unused");
        },
      }),
    },
    ...(options?.omitModelTypeEnum
      ? {}
      : {
          STEPControl_StepModelType: {
            STEPControl_AsIs: "STEPControl_AsIs_ENUM",
          },
        }),
    ...(options?.omitWriter
      ? {}
      : {
          STEPControl_Writer_1: class {
            constructor() {
              writerCreated++;
              calls.push("STEPControl_Writer_1");
            }
            Transfer(shape: TopoDS_Shape, mode: unknown, compgraph?: boolean) {
              transferArgs = [shape, mode, compgraph];
              calls.push(`Transfer(${String(mode)},${String(compgraph)})`);
              return 1;
            }
            Write(filename: string) {
              calls.push(`Write(${filename})`);
              if (options?.failWrite) {
                throw new Error("OCCT STEP write failure");
              }
              virtualFiles.set(filename, options?.returnUint8Array ? new TextEncoder().encode(stepBody) : stepBody);
              return 1;
            }
            delete() {
              writerDeleted++;
            }
          },
        }),
    ...(options?.omitFs
      ? {}
      : {
          FS: {
            readFile(path: string) {
              calls.push(`FS.readFile(${path})`);
              const val = virtualFiles.get(path);
              if (val === undefined) {
                throw new Error(`ENOENT: ${path}`);
              }
              return val;
            },
            unlink(path: string) {
              calls.push(`FS.unlink(${path})`);
              virtualFiles.delete(path);
            },
          },
        }),
  } as unknown as OpenCascadeInstance;

  return {
    oc,
    stepBody,
    calls,
    virtualFiles,
    getStats: () => ({
      writerCreated,
      writerDeleted,
      shapeCreated,
      shapeDeleted,
      makeBoxDeleted,
      transferArgs,
    }),
  };
}

const origWindowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");

function restoreWindow(): void {
  if (origWindowDescriptor) {
    Object.defineProperty(globalThis, "window", origWindowDescriptor);
  } else {
    delete (globalThis as Record<string, unknown>)["window"];
  }
}

describe("@modelscript/cad OCCT exact STEP export", () => {
  afterEach(() => {
    restoreWindow();
  });

  it("exports a Solid via STEPControl_Writer_1 and virtual FS, cleaning up writer, shape, and temp file", async () => {
    const mock = createStepMockOc();
    const worker = new CSGWorker(mock.oc);
    const solid = box({ width: 10, height: 20, depth: 30, name: "ExportBox" });

    const step = await worker.exportSolidToStep(solid);

    assert.equal(step, mock.stepBody);
    assert.equal(mock.virtualFiles.has("/tmp/modelscript_export.step"), false);
    assert.ok(mock.calls.includes("Transfer(STEPControl_AsIs_ENUM,true)"));
    assert.ok(mock.calls.includes("Write(/tmp/modelscript_export.step)"));
    assert.ok(mock.calls.includes("FS.readFile(/tmp/modelscript_export.step)"));
    assert.ok(mock.calls.includes("FS.unlink(/tmp/modelscript_export.step)"));

    const stats = mock.getStats();
    assert.equal(stats.writerCreated, 1);
    assert.equal(stats.writerDeleted, 1);
    assert.equal(stats.shapeCreated, 1);
    assert.equal(stats.shapeDeleted, 1);
    assert.equal(stats.makeBoxDeleted, 1);
  });

  it("supports Uint8Array FS.readFile output and numeric fallback when STEPControl_StepModelType is omitted", async () => {
    const mock = createStepMockOc({ omitModelTypeEnum: true, returnUint8Array: true });
    const worker = new CSGWorker(mock.oc);
    const step = await worker.exportSolidToStep(box({ width: 4, height: 5, depth: 6 }));

    assert.equal(step, mock.stepBody);
    assert.ok(mock.calls.includes("Transfer(0,true)"));
    const stats = mock.getStats();
    assert.equal(stats.writerDeleted, 1);
    assert.equal(stats.shapeDeleted, 1);
  });

  it("deletes writer and shape in finally even when STEP Write fails", async () => {
    const mock = createStepMockOc({ failWrite: true });
    const worker = new CSGWorker(mock.oc);

    await assert.rejects(
      () => worker.exportSolidToStep(box({ width: 2, height: 2, depth: 2 })),
      /OCCT STEP write failure/,
    );
    const stats = mock.getStats();
    assert.equal(stats.writerCreated, 1);
    assert.equal(stats.writerDeleted, 1);
    assert.equal(stats.shapeCreated, 1);
    assert.equal(stats.shapeDeleted, 1);
  });

  it("throws a clear error when STEPControl_Writer_1 or FS is unavailable", () => {
    const noWriter = createStepMockOc({ omitWriter: true });
    const workerNoWriter = new CSGWorker(noWriter.oc);
    assert.throws(() => workerNoWriter.exportShapeToStep({}), /STEPControl_Writer_1/);

    const noFs = createStepMockOc({ omitFs: true });
    const workerNoFs = new CSGWorker(noFs.oc);
    assert.throws(() => workerNoFs.exportShapeToStep({}), /FS\.readFile/);
  });

  it("compileToStepAsync uses occtWorker when preferOcct is true and falls back to compileToStep when OCCT fails", async () => {
    const mock = createStepMockOc();
    const worker = new CSGWorker(mock.oc);
    const solid = box({ width: 12, height: 8, depth: 5, name: "Bracket" });

    const occtStep = await compileToStepAsync(solid, {
      preferOcct: true,
      occtWorker: worker,
      timeStamp: "2026-01-01T00:00:00Z",
    });
    assert.equal(occtStep, mock.stepBody);

    const failingWorker = {
      async exportSolidToStep(): Promise<string> {
        throw new Error("Simulated OCCT crash");
      },
    };
    const fallbackOpts = {
      preferOcct: true,
      occtWorker: failingWorker,
      timeStamp: "2026-01-01T00:00:00Z",
    };
    const fallbackStep = await compileToStepAsync(solid, fallbackOpts);
    const expectedFallback = compileToStep(solid, undefined, fallbackOpts);
    assert.equal(fallbackStep, expectedFallback);
    assert.ok(fallbackStep.includes("ISO-10303-21;"));
    assert.ok(fallbackStep.includes("Bracket"));
  });

  it("compileToStepAsync skips OCCT when preferOcct is false or in browser without occtWorker", async () => {
    const solid = box({ width: 3, height: 4, depth: 5, name: "PlainBox" });
    let workerCalled = false;
    const spyWorker = {
      async exportSolidToStep(): Promise<string> {
        workerCalled = true;
        return "SHOULD_NOT_BE_USED";
      },
    };

    const opts = {
      preferOcct: false,
      occtWorker: spyWorker,
      timeStamp: "2026-01-01T00:00:00Z",
    };
    const directStep = await compileToStepAsync(solid, opts);
    assert.equal(workerCalled, false);
    assert.equal(directStep, compileToStep(solid, undefined, opts));

    Object.defineProperty(globalThis, "window", { value: {}, configurable: true, writable: true });
    const browserFallback = await compileToStepAsync(solid, {
      preferOcct: true,
      timeStamp: "2026-01-01T00:00:00Z",
    });
    assert.equal(browserFallback, compileToStep(solid, undefined, { timeStamp: "2026-01-01T00:00:00Z" }));
  });
});
