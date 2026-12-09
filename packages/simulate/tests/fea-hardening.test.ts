// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  FeaSolver,
  InvertedElementError,
  Tet10Element,
  Tet4Element,
  Tet4Mesher,
  WebGPUAmgFeaRunner,
  loadInpToFea,
  type CsrMatrix,
  type FeaBoundaryConditions,
  type MaterialProperties,
  type Tet4Mesh,
} from "../src/fea/index.js";

function computePotentialAndKineticEnergy(
  mesh: Tet4Mesh,
  mat: MaterialProperties,
  u: Float64Array,
  v: Float64Array,
): { potential: number; kinetic: number; total: number } {
  const isQuad = mesh.elementOrder === "quadratic" || mesh.nodesPerElement === 10;
  const npe = isQuad ? 10 : 4;
  const edof = npe * 3;
  const D = Tet4Element.computeConstitutiveMatrix(mat);
  const rho = mat.rho ?? 2700;
  const coords = mesh.nodeCoords64 ?? mesh.nodeCoords;

  let potential = 0.0;
  let kinetic = 0.0;
  const ue = new Float64Array(edof);
  const ve = new Float64Array(edof);

  for (let e = 0; e < mesh.numElements; e++) {
    const pts: [number, number, number][] = [];
    for (let i = 0; i < npe; i++) {
      const n = mesh.elements[e * npe + i]!;
      pts.push([coords[n * 3]!, coords[n * 3 + 1]!, coords[n * 3 + 2]!]);
      ue[i * 3 + 0] = u[n * 3 + 0]!;
      ue[i * 3 + 1] = u[n * 3 + 1]!;
      ue[i * 3 + 2] = u[n * 3 + 2]!;
      ve[i * 3 + 0] = v[n * 3 + 0]!;
      ve[i * 3 + 1] = v[n * 3 + 1]!;
      ve[i * 3 + 2] = v[n * 3 + 2]!;
    }

    const Ke = isQuad
      ? Tet10Element.computeElementStiffness(pts, D).Ke
      : Tet4Element.computeElementStiffness(pts[0]!, pts[1]!, pts[2]!, pts[3]!, D).Ke;
    const Me = isQuad
      ? Tet10Element.computeElementMass(pts, rho).Me
      : Tet4Element.computeElementMass(pts[0]!, pts[1]!, pts[2]!, pts[3]!, rho).Me;

    let uKu = 0.0;
    let vMv = 0.0;
    for (let r = 0; r < edof; r++) {
      let ku = 0.0;
      let mv = 0.0;
      for (let c = 0; c < edof; c++) {
        ku += Ke[r * edof + c]! * ue[c]!;
        mv += Me[r * edof + c]! * ve[c]!;
      }
      uKu += ue[r]! * ku;
      vMv += ve[r]! * mv;
    }
    potential += 0.5 * uKu;
    kinetic += 0.5 * vMv;
  }

  return { potential, kinetic, total: potential + kinetic };
}

describe("FEA Solver & INP Loader Hardening", () => {
  it("slender Tet10 beam rejects tight maxIters fail-closed, allows partial inspection when opted-in, and converges cleanly", () => {
    const L = 1.0;
    const w = 0.04;
    const h = 0.04;
    const E = 70e9;
    const nu = 0.33;
    const F = -400;

    const mesh = Tet4Mesher.createBoxMesh({
      width: L,
      height: h,
      depth: w,
      nx: 16,
      ny: 2,
      nz: 2,
      order: "quadratic",
      faceTags: { minX: "root", maxX: "tip" },
    });

    const fixedNodes = new Set(mesh.boundaryNodes.get("root") ?? []);
    const tipNodes = mesh.boundaryNodes.get("tip") ?? [];
    const nodalLoads = new Map<number, [number, number, number]>();
    for (const n of tipNodes) {
      nodalLoads.set(n, [0, F / tipNodes.length, 0]);
    }

    const solver = new FeaSolver(mesh, { E, nu, yieldStrength: 270e6 });
    const bcs: FeaBoundaryConditions = { fixedNodes, nodalLoads };

    // 1. Fail-closed rejection when maxIters is insufficient
    assert.throws(
      () => solver.step(bcs, 1e-7, 15),
      /failed to converge/i,
      "Under-budgeted PCG must throw instead of silently returning unconverged solution",
    );

    // 2. Opt-in partial inspection exposes converged=false and true relativeResidual
    const partial = solver.step({ ...bcs, allowUnconverged: true }, 1e-7, 15);
    assert.equal(partial.converged, false);
    assert.equal(partial.iterations, 15);
    assert.ok((partial.relativeResidual ?? 0) > 1e-7);

    // 3. Full convergence on slender Tet10 beam
    const convergedRes = solver.step({ ...bcs, resetDynamics: true }, 1e-7, 10000);
    assert.equal(convergedRes.converged, true);
    assert.ok((convergedRes.iterations ?? 0) > 0);
    assert.ok((convergedRes.relativeResidual ?? 1) <= 1e-7);

    const I = (w * Math.pow(h, 3)) / 12;
    const deltaAnalytical = Math.abs((F * Math.pow(L, 3)) / (3 * E * I));
    let tipDispSum = 0;
    for (const n of tipNodes) tipDispSum += convergedRes.displacements64![n * 3 + 1]!;
    const avgTipDisp = Math.abs(tipDispSum / tipNodes.length);
    const relErr = Math.abs(avgTipDisp - deltaAnalytical) / deltaAnalytical;
    assert.ok(relErr < 0.03, `Slender Tet10 bending error ${relErr.toFixed(4)} exceeds 3%`);
  });

  it("rejects unconstrained / underconstrained singular meshes and zero-diagonal DOFs", () => {
    const mesh = Tet4Mesher.createBoxMesh({
      width: 0.2,
      height: 0.1,
      depth: 0.1,
      nx: 2,
      ny: 1,
      nz: 1,
      order: "linear",
    });

    const solver = new FeaSolver(mesh, { E: 70e9, nu: 0.33 });
    const nodalLoads = new Map<number, [number, number, number]>([[mesh.numNodes - 1, [0, -100, 0]]]);

    // 0 constrained DOFs -> rigid-body error
    assert.throws(() => solver.step({ fixedNodes: new Set(), nodalLoads }), /Rigid-body \/ underconstrained/i);

    // Single pinned node (3 constrained DOFs < 6) -> rigid-body error
    assert.throws(() => solver.step({ fixedNodes: new Set([0]), nodalLoads }), /only 3 constrained DOFs/i);

    // Disconnected 2-component mesh where second component has < 6 DOFs -> rigid-body error
    const twoCompMesh: Tet4Mesh = {
      nodeCoords: new Float32Array([
        // Component 0: tet
        0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1,
        // Component 1: tet shifted in X
        5, 0, 0, 6, 0, 0, 5, 1, 0, 5, 0, 1,
      ]),
      elements: new Uint32Array([0, 1, 2, 3, 4, 5, 6, 7]),
      numNodes: 8,
      numElements: 2,
      boundaryNodes: new Map(),
    };
    const twoCompSolver = new FeaSolver(twoCompMesh, { E: 70e9, nu: 0.33 });
    assert.throws(
      () =>
        twoCompSolver.step({
          fixedNodes: new Set([0, 1, 4]), // comp 0 has 6 DOFs, comp 1 has only 3 DOFs
          nodalLoads: new Map([[7, [0, -10, 0]]]),
        }),
      /component 1.*only 3 constrained DOFs/i,
    );

    // Isolated unfixed node (zero diagonal) -> must throw rather than silently masking diagonal with 1.0
    const isolatedNodeMesh: Tet4Mesh = {
      nodeCoords: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 2, 2, 2]),
      elements: new Uint32Array([0, 1, 2, 3]),
      numNodes: 5,
      numElements: 1,
      boundaryNodes: new Map(),
    };
    const isoSolver = new FeaSolver(isolatedNodeMesh, { E: 70e9, nu: 0.33 });
    assert.throws(
      () =>
        isoSolver.step({
          fixedNodes: new Set([0, 1]), // node 4 is unconnected and unfixed -> diag = 0
          nodalLoads: new Map([[3, [0, -10, 0]]]),
        }),
      /Singular or non-positive stiffness diagonal/i,
    );
  });

  it("rejects inverted Tet4 & Tet10 elements with InvertedElementError and uses 11-point degree-4 exact Tet10 mass", () => {
    const D = Tet4Element.computeConstitutiveMatrix({ E: 70e9, nu: 0.33 });

    // 1. Inverted Tet4 (swapped p2 and p3 -> detJ < 0)
    assert.throws(
      () => Tet4Element.computeElementStiffness([0, 0, 0], [1, 0, 0], [0, 0, 1], [0, 1, 0], D),
      InvertedElementError,
    );
    assert.throws(
      () => Tet4Element.computeElementMass([0, 0, 0], [1, 0, 0], [0, 0, 1], [0, 1, 0], 2700),
      InvertedElementError,
    );

    // 2. Tet10 with positive corner detJ, but mid-edge node pulled past corner so detJ < 0 at a Gauss point
    const validTet10: [number, number, number][] = [
      [0, 0, 0],
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
      [0.5, 0, 0],
      [0.5, 0.5, 0],
      [0, 0.5, 0],
      [0, 0, 0.5],
      [0.5, 0, 0.5],
      [0, 0.5, 0.5],
    ];
    const distortedTet10 = validTet10.map((p) => [...p] as [number, number, number]);
    // Pull mid-edge node 4 (between corner 0 and 1) far past corner 1 -> flips Jacobian near corner 1 Gauss point
    distortedTet10[4] = [2.0, 0, 0];

    assert.throws(() => Tet10Element.computeElementStiffness(distortedTet10, D), InvertedElementError);
    assert.throws(() => Tet10Element.computeElementMass(distortedTet10, 2700), InvertedElementError);

    // 3. Straight-sided inverted Tet10 (swap corners 2 and 3 and recompute mid-edge nodes consistently)
    const invCorners: [number, number, number][] = [validTet10[0]!, validTet10[1]!, validTet10[3]!, validTet10[2]!];
    const mid = (a: number, b: number): [number, number, number] => [
      0.5 * (invCorners[a]![0] + invCorners[b]![0]),
      0.5 * (invCorners[a]![1] + invCorners[b]![1]),
      0.5 * (invCorners[a]![2] + invCorners[b]![2]),
    ];
    const invertedTet10: [number, number, number][] = [
      invCorners[0]!,
      invCorners[1]!,
      invCorners[2]!,
      invCorners[3]!,
      mid(0, 1),
      mid(1, 2),
      mid(2, 0),
      mid(0, 3),
      mid(1, 3),
      mid(2, 3),
    ];
    assert.throws(() => Tet10Element.computeElementStiffness(invertedTet10, D), InvertedElementError);

    // 4. Verify 11-point degree-4 exact mass matrix integrates total mass exactly (sum_i M_{3i, 3j} = rho * V)
    const rho = 2700;
    const { Me, volume } = Tet10Element.computeElementMass(validTet10, rho);
    assert.ok(Math.abs(volume - 1 / 6) < 1e-14);
    let totalMassX = 0;
    for (let i = 0; i < 10; i++) {
      for (let j = 0; j < 10; j++) {
        totalMassX += Me[(i * 3 + 0) * 30 + (j * 3 + 0)]!;
      }
    }
    assert.ok(
      Math.abs(totalMassX - rho * volume) / (rho * volume) < 1e-13,
      `Expected exact Tet10 total mass ${rho * volume}, got ${totalMassX}`,
    );

    // 5. Corotational det(F) <= 0 check rejects inverted deformed state
    const tet4Mesh: Tet4Mesh = {
      nodeCoords: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1]),
      elements: new Uint32Array([0, 1, 2, 3]),
      numNodes: 4,
      numElements: 1,
      boundaryNodes: new Map(),
    };
    const solver = new FeaSolver(tet4Mesh, { E: 70e9, nu: 0.33 });
    // Move node 3 through the (0,1,2) plane from z=1 to z=-1 -> u_3z = -2 -> det(F) = -1 < 0
    const uInverted = new Float64Array(12);
    uInverted[3 * 3 + 2] = -2.0;
    assert.throws(() => solver.postProcess(uInverted, true), InvertedElementError);
  });

  it("undamped Newmark defaults (alphaM=0, betaK=0) and consistent a_0 conserve mechanical energy", () => {
    const mesh = Tet4Mesher.createBoxMesh({
      width: 0.4,
      height: 0.05,
      depth: 0.05,
      nx: 6,
      ny: 1,
      nz: 1,
      order: "linear",
      faceTags: { minX: "root", maxX: "tip" },
    });

    const mat: MaterialProperties = { E: 70e9, nu: 0.33, rho: 2700, yieldStrength: 270e6 };
    const solver = new FeaSolver(mesh, mat);
    const fixedNodes = new Set(mesh.boundaryNodes.get("root") ?? []);
    const tipNodes = mesh.boundaryNodes.get("tip") ?? [];

    // Preload statically to u_0 != 0
    const preload = new Map<number, [number, number, number]>();
    for (const n of tipNodes) preload.set(n, [0, -200 / tipNodes.length, 0]);
    const staticRes = solver.step({ fixedNodes, nodalLoads: preload }, 1e-10, 5000);
    assert.equal(staticRes.converged, true);

    const e0 = computePotentialAndKineticEnergy(
      mesh,
      mat,
      staticRes.displacements64!,
      new Float64Array(mesh.numNodes * 3),
    );
    assert.ok(e0.total > 0, "Initial strain energy must be positive");

    // Release load -> free undamped Newmark-beta oscillation (dt = 0.1 ms, 30 steps)
    // With alphaM = 0, betaK = 0 and consistent a_0 = -M^{-1} K u_0, total energy is conserved!
    const dt = 0.0001;
    let maxRelEnergyDrift = 0;
    let maxKinetic = 0;
    for (let s = 0; s < 30; s++) {
      const res = solver.step({ fixedNodes, nodalLoads: new Map(), transient: true, dt }, 1e-10, 5000);
      assert.equal(res.converged, true);
      const en = computePotentialAndKineticEnergy(mesh, mat, res.displacements64!, res.velocities64!);
      if (en.kinetic > maxKinetic) maxKinetic = en.kinetic;
      const relDrift = Math.abs(en.total - e0.total) / e0.total;
      if (relDrift > maxRelEnergyDrift) maxRelEnergyDrift = relDrift;
    }

    assert.ok(maxKinetic > 0.1 * e0.total, "Structure must convert potential energy into kinetic energy");
    assert.ok(
      maxRelEnergyDrift < 1e-4,
      `Undamped Newmark energy drift ${maxRelEnergyDrift.toExponential(3)} must be < 1e-4`,
    );

    // Zero-stress safetyFactor must be Infinity (not 2.7e14)
    const zeroRes = solver.postProcess(new Float64Array(mesh.numNodes * 3), false);
    assert.equal(zeroRes.safetyFactor, Infinity);
  });

  it("postProcess averages 6-component nodal stress tensors before computing nodal von Mises", () => {
    // 2 Tet4 elements sharing nodes 0, 1, 2, 3 (one at +z, one at -z)
    // Apply opposing shear-like displacement so element 0 has +tau_xz and element 1 has -tau_xz
    const mesh: Tet4Mesh = {
      nodeCoords: new Float32Array([
        0,
        0,
        0, // 0
        1,
        0,
        0, // 1
        0,
        1,
        0, // 2
        0,
        0,
        1, // 3 (top)
        0,
        0,
        -1, // 4 (bottom)
      ]),
      elements: new Uint32Array([
        0,
        1,
        2,
        3, // +z tet
        0,
        2,
        1,
        4, // -z tet (oriented positive)
      ]),
      numNodes: 5,
      numElements: 2,
      boundaryNodes: new Map(),
    };
    const solver = new FeaSolver(mesh, { E: 70e9, nu: 0.33 });
    const u = new Float64Array(15);
    // ux = 0.001 at node 3 and ux = 0.001 at node 4 -> opposite du_x/dz shear in the two tets!
    u[3 * 3 + 0] = 0.001;
    u[4 * 3 + 0] = 0.001;

    const res = solver.postProcess(u, false);
    assert.ok(res.elementVonMises64![0]! > 1e6);
    assert.ok(res.elementVonMises64![1]! > 1e6);
    // At shared nodes 0, 1, 2, (+tau_xz) + (-tau_xz) = 0 in tensor averaging (whereas scalar averaging would give > 1e6!)
    assert.ok(
      res.nodalVonMises64![0]! < 1e-3,
      `Expected tensor-averaged nodal von Mises near 0, got ${res.nodalVonMises64![0]}`,
    );
  });

  it("inp-loader preserves per-DOF *BOUNDARY, respects *STEP NLGEOM, parses *DLOAD, and reports unsupportedCards", () => {
    const deckPerDof = `*HEADING
Per-DOF & DLOAD Test
*NODE
1, 0.0, 0.0, 0.0
2, 1.0, 0.0, 0.0
3, 0.0, 1.0, 0.0
4, 0.0, 0.0, 1.0
*ELEMENT, TYPE=C3D4, ELSET=EALL
1, 1, 2, 3, 4
*MATERIAL, NAME=AL
*ELASTIC
 70e9, 0.33
*DENSITY
 2700.0
*STEP
*STATIC
*BOUNDARY
 1, 1, 3
 2, 2, 2
 2, 3, 3
 3, 3, 3
*DLOAD
 1, P3, 1000.0
*END STEP
`;
    const setup = loadInpToFea(deckPerDof);
    assert.deepEqual(setup.unsupportedCards, []);
    assert.equal(setup.bcs.corotational, false, "corotational must be false without NLGEOM");
    assert.equal(setup.bcs.fixedNodes.has(0), true, "Node 1 (all 3 DOFs) should be in fixedNodes");
    assert.equal(setup.bcs.fixedNodes.has(1), false, "Node 2 (only DOFs 2,3) must NOT be collapsed into fixedNodes");
    assert.equal(setup.bcs.fixedNodes.has(2), false, "Node 3 (only DOF 3) must NOT be collapsed into fixedNodes");
    assert.ok(setup.bcs.fixedDofs?.has(1 * 3 + 1) && setup.bcs.fixedDofs?.has(1 * 3 + 2));
    assert.ok(!setup.bcs.fixedDofs?.has(1 * 3 + 0));
    assert.ok(setup.bcs.fixedDofs?.has(2 * 3 + 2));
    assert.ok(!setup.bcs.fixedDofs?.has(2 * 3 + 0));

    // *DLOAD P3 on face (2,3,4) applies inward (-X,-Y,-Z) pressure force on nodes 1, 2, 3 (free node 4 = idx 3)
    assert.ok((setup.bcs.nodalLoads.get(3)?.[0] ?? 0) < 0);
    // 6 constrained DOFs (node 0: 3, node 1: 2, node 2: 1) suppress all 6 rigid-body modes -> solvable!
    const res = setup.solver.step(setup.bcs);
    assert.equal(res.converged, true);
    assert.ok(res.maxDisplacement > 0);

    // Deck with NLGEOM=YES and unsupported cards
    const deckUnsupported = `*HEADING
Unsupported Cards Test
*NODE
1, 0, 0, 0
2, 1, 0, 0
3, 0, 1, 0
4, 0, 0, 1
*ELEMENT, TYPE=C3D4, ELSET=SOLID
1, 1, 2, 3, 4
*ELEMENT, TYPE=S4, ELSET=SHELL
2, 1, 2, 3, 4
*MATERIAL, NAME=M1
*ELASTIC
 210e9, 0.3
*PLASTIC
 250e6, 0.0
*MATERIAL, NAME=M2
*HYPERELASTIC
 1e6, 0.1
*CONTACT PAIR, INTERACTION=I1
S1, S2
*STEP, NLGEOM=YES
*FREQUENCY
*HEAT TRANSFER
*BOUNDARY
 1, 1, 3
 2, 2, 3
 3, 3, 3
*END STEP
`;
    const setupUnsup = loadInpToFea(deckUnsupported);
    assert.equal(setupUnsup.bcs.corotational, true, "NLGEOM=YES must enable corotational");
    for (const expected of [
      "*PLASTIC",
      "*CONTACT PAIR",
      "*FREQUENCY",
      "*HEAT TRANSFER",
      "*HYPERELASTIC",
      "*MATERIAL (multiple)",
      "*ELEMENT (shell)",
    ]) {
      assert.ok(
        setupUnsup.unsupportedCards.includes(expected),
        `Expected '${expected}' in unsupportedCards, got ${JSON.stringify(setupUnsup.unsupportedCards)}`,
      );
    }
  });

  it("WebGPUAmgFeaRunner reports cpu backend when solvePcgAmgCpu runs and destroys transient GPU buffers", async () => {
    const A: CsrMatrix = {
      n: 2,
      rowOffsets: new Int32Array([0, 2, 4]),
      colIndices: new Int32Array([0, 1, 0, 1]),
      values: new Float64Array([4, 1, 1, 3]),
    };
    const b = new Float64Array([1, 2]);

    const createdBuffers: Array<{ destroyed: boolean }> = [];
    const mockDevice = {
      createShaderModule: () => ({}),
      createComputePipeline: () => ({ getBindGroupLayout: () => ({}) }),
      createBuffer: () => {
        const buf = {
          destroyed: false,
          destroy() {
            this.destroyed = true;
          },
          mapAsync: async () => {},
          getMappedRange: () => new Float32Array(2).buffer,
          unmap: () => {},
        };
        createdBuffers.push(buf);
        return buf;
      },
      createBindGroup: () => ({}),
      createCommandEncoder: () => ({
        beginComputePass: () => ({
          setPipeline: () => {},
          setBindGroup: () => {},
          dispatchWorkgroups: () => {},
          end: () => {},
        }),
        copyBufferToBuffer: () => {},
        finish: () => ({}),
      }),
      queue: {
        writeBuffer: () => {},
        submit: () => {},
      },
    } as unknown as GPUDevice;

    const runner = new WebGPUAmgFeaRunner();
    await runner.initWebGPU(mockDevice);
    await runner.spmvGpu(A, b);
    await runner.dampedJacobiSmoothGpu(A, new Float64Array([0.25, 1 / 3]), b, b);
    assert.ok(createdBuffers.length > 0);
    assert.ok(
      createdBuffers.every((buf) => buf.destroyed),
      "Transient per-call GPU buffers must be destroyed immediately after readback",
    );

    const sol = runner.solvePcgAmg(A, b);
    assert.equal(sol.backend, "cpu", "solvePcgAmg executes solvePcgAmgCpu and must report backend: 'cpu'");
    assert.deepEqual(sol.pipelines, []);
    runner.destroy();
  });
});
