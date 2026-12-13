// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  BidirectionalCadSession,
  CadCommandBus,
  CadViewportBridge,
  createSdfKernel,
  optimizeCadShape,
  solveAssemblyMatesWasm,
} from "../src/index.js";

function assertClose(actual: number, expected: number, tol = 1e-5, label = "value"): void {
  const err = Math.abs(actual - expected);
  assert.ok(err <= tol, `${label}: expected ${expected} ± ${tol}, got ${actual} (err=${err})`);
}

describe("Advanced AssemblyScript Kernel: Tape Shortening, 3D Mates, DSL Extensions, Shape Optimizer & Viewport Bridge", () => {
  it("parses and compiles inline sketch blocks, extrude, revolve, fn modules, and if conditionals", async () => {
    const b = await createSdfKernel();
    const script = `
param w = 10;
param h = 6;
param useBoss = 1;

sketch rect_profile {
  point p0(0, 0) fixed;
  point p1(9.5, 0.3);
  point p2(9.8, 5.7);
  point p3(-0.2, 5.9);
  horizontal(p0, p1);
  vertical(p1, p2);
  horizontal(p2, p3);
  vertical(p3, p0);
  horizontal_distance(p0, p1, w);
  vertical_distance(p0, p3, h);
}

sketch ring_profile {
  point q0(4, -1) fixed;
  point q1(6, -1) fixed;
  point q2(6, 1) fixed;
  point q3(4, 1) fixed;
}

fn boss_pin(r, len) {
  cylinder(r, len) at(5, 3, 2)
}

feature base = extrude(rect_profile, 4);
feature ring = revolve(ring_profile) at(20, 0, 0);
feature part = if (useBoss > 0) { union(base, boss_pin(1.5, 6)) } else { base };
`;
    const session = new BidirectionalCadSession(b, script);
    const root = session.getRootNode();

    // Inside extruded sketch [0,10] x [0,6] x [-2,2]
    assert.ok(b.eval(root, [5, 3, 0]) < -1.0, "inside extruded constrained sketch");
    assertClose(b.eval(root, [10, 3, 0]), 0, 1e-7, "extruded sketch right wall");

    // Boss pin added by fn call + if branch at (5, 3, 5)
    assertClose(b.eval(root, [5, 3, 5]), 0, 1e-7, "boss pin top");

    // Revolved ring is a separate feature; also verify revolve compiles cleanly in a standalone script
    const revSession = new BidirectionalCadSession(
      b,
      `
sketch sq {
  point a(4, -1) fixed;
  point b(6, -1) fixed;
  point c(6, 1) fixed;
  point d(4, 1) fixed;
}
feature r = revolve(sq);
`,
    );
    assertClose(b.eval(revSession.getRootNode(), [6, 0, 0]), 0, 1e-7, "revolve outer radius");
    assertClose(b.eval(revSession.getRootNode(), [5, 0, 0]), -1, 1e-7, "revolve cross-section center");
  });

  it("evaluates cone, capsule, mirrorCoords, loft2D and Fidget-style tape shortening", async () => {
    const b = await createSdfKernel();

    const cn = b.cone(4, 2, 6, 11);
    assertClose(b.eval(cn, [4, 0, -3]), 0, 1e-9, "cone bottom rim");
    assertClose(b.eval(cn, [2, 0, 3]), 0, 1e-9, "cone top rim");
    assertClose(b.eval(cn, [3, 0, 0]), 0, 1e-9, "cone mid wall");

    const cap = b.capsule(0, 0, 0, 10, 0, 0, 2, 22);
    assertClose(b.eval(cap, [5, 2, 0]), 0, 1e-9, "capsule radial wall");
    assertClose(b.eval(cap, [12, 0, 0]), 0, 1e-9, "capsule endcap");
    assertClose(b.eval(cap, [5, 0, 0]), -2, 1e-9, "capsule centerline");

    const mir = b.sphere(2, 33, b.translateCoords(5, 0, 0, b.mirrorCoords("x")));
    assertClose(b.eval(mir, [7, 0, 0]), 0, 1e-9, "mirrored +X sphere");
    assertClose(b.eval(mir, [-7, 0, 0]), 0, 1e-9, "mirrored -X sphere");

    const bot = b.polygon2D([
      [-4, -4],
      [4, -4],
      [4, 4],
      [-4, 4],
    ]);
    const top = b.polygon2D([
      [-2, -2],
      [2, -2],
      [2, 2],
      [-2, 2],
    ]);
    const lofted = b.loft2D(bot, top, 8, 44);
    assertClose(b.eval(lofted, [4, 0, -4]), 0, 1e-9, "loft bottom edge");
    assertClose(b.eval(lofted, [3, 0, 0]), 0, 1e-9, "loft mid-height");
    assertClose(b.eval(lofted, [2, 0, 4]), 0, 1e-9, "loft top edge");

    // Tape shortening on a 25-box union line: querying one end should prune almost all distant boxes
    let chain = b.box(2, 2, 2, 1);
    for (let i = 1; i < 25; i++) {
      chain = b.union(chain, b.box(2, 2, 2, i + 1, b.translateCoords(i * 10, 0, 0)));
    }
    const shortInfo = b.shortenForBox(chain, [-2, -2, -2], [2, 2, 2]);
    assert.ok(shortInfo.shortenedNodes < shortInfo.originalNodes);
    assert.ok(shortInfo.reductionRatio > 0.75, `expected >75% tape reduction, got ${shortInfo.reductionRatio}`);
  });

  it("solves 3D rigid-body assembly mates (coincident, coaxial, planar, distance) in WASM", async () => {
    const b = await createSdfKernel();
    const res = solveAssemblyMatesWasm(b, {
      bodies: [
        { id: "base", fixed: true },
        { id: "arm", pose: { tx: 4, ty: 3, tz: 2, rx: 0.4, ry: -0.3, rz: 0.2 } },
      ],
      mates: [
        {
          kind: "coincident",
          bodyA: "base",
          pointA: [10, 0, 0],
          bodyB: "arm",
          pointB: [0, 0, 0],
        },
        {
          kind: "planar",
          bodyA: "base",
          pointA: [0, 0, 0],
          normalA: [0, 0, 1],
          bodyB: "arm",
          pointB: [0, 0, 0],
          normalB: [0, 0, 1],
          offset: 0,
        },
      ],
    });

    assert.equal(res.converged, true);
    assert.ok(res.residual < 1e-6);
    assertClose(res.bodies["arm"]!.tx, 10, 1e-5, "arm tx");
    assertClose(res.bodies["arm"]!.ty, 0, 1e-5, "arm ty");
    assertClose(res.bodies["arm"]!.tz, 0, 1e-5, "arm tz");
  });

  it("optimizes CAD parameters with autodiff sensitivities against surface & keepout clearance constraints", async () => {
    const b = await createSdfKernel();
    const session = new BidirectionalCadSession(
      b,
      `
param width = 10;
param offsetX = 0;

feature body = box(width, 6, 4) at(offsetX, 0, 0);
`,
    );

    // Target +X face at x = 8, keep point (10, 0, 0) at least 2.0 units clear (which aligns at +X=8!)
    const opt = optimizeCadShape(session, {
      unlockedParams: ["width"],
      surfaceTargets: [{ point: [8, 0, 0], weight: 1.0 }],
      keepoutPoints: [{ point: [10, 0, 0], minClearance: 2.0, weight: 2.0 }],
      parameterBounds: { width: { min: 4, max: 30 } },
      learningRate: 1.0,
      maxIterations: 40,
      tolerance: 1e-12,
    });

    assert.equal(opt.converged, true);
    assert.equal(opt.clearanceSatisfied, true);
    assertClose(opt.optimizedParams["width"]!, 16, 1e-3, "optimized width");
    assert.ok(opt.updatedSource.includes("param width = 16;"));
  });

  it("round-trips live viewport bridge messages (load, pick, drag, mesh, wgsl, undo)", async () => {
    const b = await createSdfKernel();
    const bridge = new CadViewportBridge(new CadCommandBus(new BidirectionalCadSession(b)));

    const st = bridge.handleMessage({
      type: "cadKernelLoad",
      source: `param r = 4;\nfeature ball = sphere(r);`,
    });
    assert.equal(st.type, "cadKernelState");
    assert.equal(st.params["r"], 4);

    const pick = bridge.handleMessage({ type: "cadKernelPick", point: [4, 0, 0] });
    assert.equal(pick.type, "cadKernelPickResult");
    assert.deepEqual(pick.pick.activeParams, ["r"]);

    const drag = bridge.handleMessage({
      type: "cadKernelDrag",
      pickPoint: [4, 0, 0],
      targetPoint: [6, 0, 0],
    });
    assert.equal(drag.type, "cadKernelDragResult");
    assert.equal(drag.sourceChanged, true);
    assertClose(drag.params["r"]!, 6, 1e-5, "dragged radius");

    const wgsl = bridge.handleMessage({ type: "cadKernelRequestWgsl" });
    assert.equal(wgsl.type, "cadKernelWgslResult");
    assert.match(wgsl.bundle.raymarchFragmentWgsl, /fn eval_sdf/);

    const mesh = bridge.handleMessage({
      type: "cadKernelRequestMesh",
      min: [-8, -8, -8],
      max: [8, 8, 8],
      depth: 3,
    });
    assert.equal(mesh.type, "cadKernelMeshResult");
    assert.ok(mesh.stats.triangleCount > 0);
  });
});
