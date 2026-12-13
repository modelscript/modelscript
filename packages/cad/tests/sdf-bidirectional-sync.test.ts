// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BidirectionalCadSession, CadCommandBus, createSdfKernel, type DualContourMeshResult } from "../src/index.js";

function countBoundaryEdges(mesh: DualContourMeshResult): number {
  const { indices } = mesh;
  const directed = new Map<string, number>();
  const triCount = Math.floor(indices.length / 3);
  for (let t = 0; t < triCount; t++) {
    const a = indices[t * 3]!;
    const b = indices[t * 3 + 1]!;
    const c = indices[t * 3 + 2]!;
    for (const [u, v] of [
      [a, b],
      [b, c],
      [c, a],
    ] as const) {
      const k = `${u}:${v}`;
      directed.set(k, (directed.get(k) ?? 0) + 1);
    }
  }
  let boundary = 0;
  for (const key of directed.keys()) {
    const [u, v] = key.split(":");
    if ((directed.get(`${v}:${u}`) ?? 0) !== 1) boundary++;
  }
  return boundary;
}

const SAMPLE_BRACKET = `// Parametric mounting plate with procedural bolt pattern
param width = 24;
param height = 10;
param thickness = 4;
param holeR = 1.5;
param holeCount = 3;

feature plate = box(width, height, thickness);
feature holes = pattern_linear(holeCount, 6, 0, 0) { cylinder(holeR, 8) at(-6, 0, 0) };
feature final = subtract(plate, holes);
`;

describe("Procedural+Parametric CAD IR, Bidirectional 3D<->Code Sync & Command Bus", () => {
  it("tracks per-feature and per-loop-instance provenance and active driving parameters", async () => {
    const b = await createSdfKernel();
    const session = new BidirectionalCadSession(b, SAMPLE_BRACKET);

    // Pick on the +X wall of the plate (x = 12)
    const platePick = session.pickSurface([12, 0, 0]);
    assert.ok(Math.abs(platePick.distance) < 1e-9);
    assert.equal(platePick.provenance?.featureId, "plate");
    assert.equal(platePick.provenance?.kind, "box");
    assert.deepEqual(platePick.activeParams, ["width"]);

    // Pick on the 2nd hole instance (loopIndex = 1, centered at x = -6 + 6 = 0, radius = 1.5)
    const holePick = session.pickSurface([1.5, 0, 0]);
    assert.ok(Math.abs(holePick.distance) < 1e-9);
    assert.equal(holePick.provenance?.featureId, "holes");
    assert.equal(holePick.provenance?.kind, "cylinder");
    assert.equal(holePick.provenance?.loopIndex, 1);
    assert.equal(holePick.provenance?.loopCount, 3);
    assert.deepEqual(holePick.activeParams, ["holeR"]);
  });

  it("performs lossless 3D surface drag -> parameter inversion -> source code patching", async () => {
    const b = await createSdfKernel();
    const session = new BidirectionalCadSession(b, SAMPLE_BRACKET);

    // Drag +X plate wall from x = 12 (width = 24) to x = 15 (width = 30)
    const dragRes = session.drag3DToCode([12, 0, 0], [15, 0, 0]);
    assert.equal(dragRes.applied, true);
    assert.equal(dragRes.converged, true);
    assert.equal(dragRes.ambiguous, false);
    assert.ok(Math.abs(dragRes.updatedParams["width"]! - 30) < 1e-5);
    assert.ok(dragRes.updatedSource.includes("// Parametric mounting plate with procedural bolt pattern"));
    assert.ok(dragRes.updatedSource.includes("param width = 30;"));
    assert.ok(Math.abs(b.eval(session.getRootNode(), [15, 0, 0])) < 1e-6);

    // Drag the 2nd hole wall from r = 1.5 to r = 2.25
    const holeDrag = session.drag3DToCode([1.5, 0, 0], [2.25, 0, 0]);
    assert.equal(holeDrag.applied, true);
    assert.ok(Math.abs(holeDrag.updatedParams["holeR"]! - 2.25) < 1e-5);
    assert.ok(holeDrag.updatedSource.includes("param holeR = 2.25;"));
  });

  it("rejects unsafe 3D drags under SafeRegionGuard without mutating source", async () => {
    const b = await createSdfKernel();
    const session = new BidirectionalCadSession(b, SAMPLE_BRACKET);
    const before = session.getSource();

    const blocked = session.drag3DToCode([12, 0, 0], [20, 0, 0], {
      safeRegionGuard: {
        parameterBounds: {
          width: { min: 10, max: 32 },
        },
      },
    });

    assert.equal(blocked.applied, false);
    assert.ok(blocked.violations.length > 0);
    assert.equal(session.getSource(), before);
    assert.equal(session.getParams()["width"], 24);
  });

  it("supports structural 3D edits (subtract_hole, shell, pattern specialization) and produces watertight meshes", async () => {
    const b = await createSdfKernel();
    const session = new BidirectionalCadSession(b, SAMPLE_BRACKET);

    // Specialize only hole instance 1 (x = 0) radius from holeR to 2.4
    session.addFeatureFrom3D({
      kind: "specialize_pattern_param",
      pickPoint: [1.5, 0, 0],
      paramName: "holeR",
      newValue: 2.4,
      scope: "instance",
    });

    // Instance 1 at x=0 now has radius 2.4, while instance 0 at x=-6 keeps holeR=1.5
    assert.ok(Math.abs(b.eval(session.getRootNode(), [2.4, 0, 0])) < 1e-6, "specialized hole at r=2.4");
    assert.ok(Math.abs(b.eval(session.getRootNode(), [-6 + 1.5, 0, 0])) < 1e-6, "other hole stays at r=1.5");

    // Add a new 3D hole and shell
    session.addFeatureFrom3D({
      kind: "subtract_hole",
      at: [9, 3, 0],
      radius: 1.0,
      height: 8,
    });
    assert.ok(Math.abs(b.eval(session.getRootNode(), [10, 3, 0])) < 1e-6, "newly added hole wall at x=10,y=3");

    const mesh = b.extractDualContourMesh(session.getRootNode(), [-14, -8, -4], [14, 8, 4], 5);
    assert.ok(mesh.stats.triangleCount > 0);
    assert.equal(countBoundaryEdges(mesh), 0, "structurally edited mesh must remain watertight");
  });

  it("drives the full bidirectional workflow through CadCommandBus with undo/redo", async () => {
    const b = await createSdfKernel();
    const session = new BidirectionalCadSession(b);
    const bus = new CadCommandBus(session);

    assert.ok(bus.listCommands().includes("cad.drag_surface"));

    bus.execute({ id: "cad.load_source", source: SAMPLE_BRACKET });
    bus.execute({ id: "cad.set_param", name: "thickness", value: 6 });

    const paramsAfterSet = bus.execute({ id: "cad.get_params" });
    assert.equal(paramsAfterSet.id, "cad.get_params");
    assert.equal(paramsAfterSet.params["thickness"], 6);

    const dragOut = bus.execute({
      id: "cad.drag_surface",
      pickPoint: [12, 0, 0],
      targetPoint: [14, 0, 0],
    });
    assert.equal(dragOut.id, "cad.drag_surface");
    assert.equal(dragOut.result.applied, true);
    assert.ok(Math.abs(dragOut.result.updatedParams["width"]! - 28) < 1e-5);

    const wgslOut = bus.execute({ id: "cad.compile_wgsl" });
    assert.equal(wgslOut.id, "cad.compile_wgsl");
    assert.match(wgslOut.bundle.evalSdfWgsl, /fn eval_sdf/);

    const meshOut = bus.execute({
      id: "cad.extract_mesh",
      min: [-16, -8, -5],
      max: [16, 8, 5],
      depth: 4,
    });
    assert.equal(meshOut.id, "cad.extract_mesh");
    assert.ok(meshOut.mesh.stats.triangleCount > 0);

    // Undo drag -> width returns to 24
    const undo1 = bus.execute({ id: "cad.undo" });
    assert.equal(undo1.id, "cad.undo");
    assert.equal(undo1.applied, true);
    assert.equal(session.getParams()["width"], 24);

    // Redo drag -> width returns to 28
    const redo1 = bus.execute({ id: "cad.redo" });
    assert.equal(redo1.id, "cad.redo");
    assert.equal(redo1.applied, true);
    assert.ok(Math.abs(session.getParams()["width"]! - 28) < 1e-5);
  });
});
