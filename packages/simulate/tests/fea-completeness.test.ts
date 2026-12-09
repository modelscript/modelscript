// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  FeaSolver,
  Tet4Element,
  Tet4Mesher,
  WebGPUAmgFeaRunner,
  solvePcgAmg,
  type CsrMatrix,
  type MaterialProperties,
  type Tet4Mesh,
} from "../src/fea/index.js";

/**
 * Assemble constrained 3D elasticity CSR matrix K and RHS b for a Tet4 mesh
 * (used to benchmark scalar SA-AMG vs block-3 6-mode rigid-body SA-AMG directly).
 */
function assembleElasticityCsr(
  mesh: Tet4Mesh,
  mat: MaterialProperties,
  fixedNodes: Set<number>,
  nodalLoads: Map<number, [number, number, number]>,
): { A: CsrMatrix; b: Float64Array } {
  const numNodes = mesh.numNodes;
  const n = numNodes * 3;
  const D = Tet4Element.computeConstitutiveMatrix(mat);
  const coords = mesh.nodeCoords;

  const fixedDofs = new Set<number>();
  for (const node of fixedNodes) {
    fixedDofs.add(node * 3 + 0);
    fixedDofs.add(node * 3 + 1);
    fixedDofs.add(node * 3 + 2);
  }

  const rows: Map<number, number>[] = Array.from({ length: n }, () => new Map<number, number>());
  for (let e = 0; e < mesh.numElements; e++) {
    const nodes = [
      mesh.elements[e * 4 + 0]!,
      mesh.elements[e * 4 + 1]!,
      mesh.elements[e * 4 + 2]!,
      mesh.elements[e * 4 + 3]!,
    ];
    const pts = nodes.map(
      (idx) => [coords[idx * 3 + 0]!, coords[idx * 3 + 1]!, coords[idx * 3 + 2]!] as [number, number, number],
    );
    const { Ke } = Tet4Element.computeElementStiffness(pts[0]!, pts[1]!, pts[2]!, pts[3]!, D);

    for (let i = 0; i < 4; i++) {
      for (let di = 0; di < 3; di++) {
        const r = nodes[i]! * 3 + di;
        if (fixedDofs.has(r)) continue;
        for (let j = 0; j < 4; j++) {
          for (let dj = 0; dj < 3; dj++) {
            const c = nodes[j]! * 3 + dj;
            if (fixedDofs.has(c)) continue;
            const v = Ke[(i * 3 + di) * 12 + (j * 3 + dj)]!;
            if (v !== 0) {
              rows[r]!.set(c, (rows[r]!.get(c) ?? 0) + v);
            }
          }
        }
      }
    }
  }

  for (const d of fixedDofs) {
    rows[d]!.set(d, 1.0);
  }

  const rowOffsets = new Int32Array(n + 1);
  const colList: number[] = [];
  const valList: number[] = [];
  for (let r = 0; r < n; r++) {
    const entries = Array.from(rows[r]!.entries()).sort((a, b) => a[0] - b[0]);
    for (const [c, v] of entries) {
      colList.push(c);
      valList.push(v);
    }
    rowOffsets[r + 1] = colList.length;
  }

  const b = new Float64Array(n);
  for (const [node, f] of nodalLoads) {
    for (let d = 0; d < 3; d++) {
      const dof = node * 3 + d;
      if (!fixedDofs.has(dof)) b[dof] = b[dof]! + f[d]!;
    }
  }

  return {
    A: { n, rowOffsets, colIndices: Int32Array.from(colList), values: Float64Array.from(valList) },
    b,
  };
}

/**
 * Create a closed triangulated sphere of radius R via recursive icosahedron/octahedron subdivision.
 */
function createSphereSurfaceMesh(radius: number, subdivisions = 2): { vertices: Float32Array; indices: Uint32Array } {
  const verts: [number, number, number][] = [
    [1, 0, 0],
    [-1, 0, 0],
    [0, 1, 0],
    [0, -1, 0],
    [0, 0, 1],
    [0, 0, -1],
  ];
  let tris: [number, number, number][] = [
    [0, 2, 4],
    [2, 1, 4],
    [1, 3, 4],
    [3, 0, 4],
    [2, 0, 5],
    [1, 2, 5],
    [3, 1, 5],
    [0, 3, 5],
  ];

  const midpoint = (a: number, b: number, cache: Map<string, number>): number => {
    const key = a < b ? `${a}_${b}` : `${b}_${a}`;
    const existing = cache.get(key);
    if (existing !== undefined) return existing;
    const va = verts[a]!;
    const vb = verts[b]!;
    const mx = 0.5 * (va[0] + vb[0]);
    const my = 0.5 * (va[1] + vb[1]);
    const mz = 0.5 * (va[2] + vb[2]);
    const len = Math.hypot(mx, my, mz);
    const idx = verts.length;
    verts.push([mx / len, my / len, mz / len]);
    cache.set(key, idx);
    return idx;
  };

  for (let s = 0; s < subdivisions; s++) {
    const cache = new Map<string, number>();
    const nextTris: [number, number, number][] = [];
    for (const [a, b, c] of tris) {
      const ab = midpoint(a, b, cache);
      const bc = midpoint(b, c, cache);
      const ca = midpoint(c, a, cache);
      nextTris.push([a, ab, ca], [b, bc, ab], [c, ca, bc], [ab, bc, ca]);
    }
    tris = nextTris;
  }

  const vertices = new Float32Array(verts.length * 3);
  for (let i = 0; i < verts.length; i++) {
    vertices[i * 3 + 0] = verts[i]![0] * radius;
    vertices[i * 3 + 1] = verts[i]![1] * radius;
    vertices[i * 3 + 2] = verts[i]![2] * radius;
  }
  const indices = new Uint32Array(tris.length * 3);
  for (let t = 0; t < tris.length; t++) {
    indices[t * 3 + 0] = tris[t]![0];
    indices[t * 3 + 1] = tris[t]![1];
    indices[t * 3 + 2] = tris[t]![2];
  }
  return { vertices, indices };
}

/**
 * Functional mock GPUDevice that executes `csr_spmv` and `damped_jacobi_smooth`
 * on Float32Array backing buffers during `queue.submit()`, while recording dispatches.
 */
function createFunctionalMockGpuDevice() {
  const dispatches: Array<{ entryPoint: string; x: number; y: number; z: number }> = [];
  const buffers: Array<{ destroyed: boolean }> = [];

  type MockBuf = GPUBuffer & { __backing: ArrayBuffer; __rec: { destroyed: boolean } };
  type MockPipe = GPUComputePipeline & { __entryPoint: string };
  type MockBg = GPUBindGroup & { __entries: Map<number, MockBuf> };

  const device = {
    createShaderModule(desc: GPUShaderModuleDescriptor) {
      return { label: desc.label } as unknown as GPUShaderModule;
    },
    createComputePipeline(desc: GPUComputePipelineDescriptor) {
      const entryPoint = desc.compute.entryPoint ?? "main";
      return {
        label: desc.label,
        __entryPoint: entryPoint,
        getBindGroupLayout(_index: number) {
          return {} as unknown as GPUBindGroupLayout;
        },
      } as unknown as MockPipe;
    },
    createBuffer(desc: GPUBufferDescriptor) {
      const rec = { destroyed: false };
      buffers.push(rec);
      const backing = new ArrayBuffer(Math.max(desc.size, 4));
      return {
        label: desc.label,
        size: desc.size,
        usage: desc.usage,
        __backing: backing,
        __rec: rec,
        async mapAsync(_mode: number) {},
        getMappedRange() {
          return backing;
        },
        unmap() {},
        destroy() {
          rec.destroyed = true;
        },
      } as unknown as MockBuf;
    },
    createBindGroup(desc: GPUBindGroupDescriptor) {
      const entries = new Map<number, MockBuf>();
      for (const e of desc.entries) {
        const res = e.resource as { buffer: MockBuf };
        entries.set(e.binding, res.buffer);
      }
      return { __entries: entries } as unknown as MockBg;
    },
    createCommandEncoder() {
      const queuedOps: Array<() => void> = [];
      let currentPipe: MockPipe | null = null;
      let currentBg: MockBg | null = null;

      return {
        beginComputePass() {
          return {
            setPipeline(pipe: MockPipe) {
              currentPipe = pipe;
            },
            setBindGroup(_idx: number, bg: MockBg) {
              currentBg = bg;
            },
            dispatchWorkgroups(x: number, y = 1, z = 1) {
              const pipe = currentPipe;
              const bg = currentBg;
              if (pipe && bg) {
                dispatches.push({ entryPoint: pipe.__entryPoint, x, y, z });
                queuedOps.push(() => {
                  const entries = bg.__entries;
                  if (pipe.__entryPoint === "csr_spmv") {
                    const params = new Uint32Array(entries.get(0)!.__backing);
                    const n = params[0]!;
                    const rowOffsets = new Uint32Array(entries.get(1)!.__backing);
                    const colIndices = new Uint32Array(entries.get(2)!.__backing);
                    const values = new Float32Array(entries.get(3)!.__backing);
                    const xVec = new Float32Array(entries.get(4)!.__backing);
                    const yVec = new Float32Array(entries.get(5)!.__backing);
                    for (let row = 0; row < n; row++) {
                      let sum = Math.fround(0);
                      const start = rowOffsets[row]!;
                      const end = rowOffsets[row + 1]!;
                      for (let k = start; k < end; k++) {
                        sum = Math.fround(sum + Math.fround(values[k]! * xVec[colIndices[k]!]!));
                      }
                      yVec[row] = sum;
                    }
                  } else if (pipe.__entryPoint === "damped_jacobi_smooth") {
                    const paramsView = new DataView(entries.get(0)!.__backing);
                    const n = paramsView.getUint32(0, true);
                    const omega = paramsView.getFloat32(4, true);
                    const rowOffsets = new Uint32Array(entries.get(1)!.__backing);
                    const colIndices = new Uint32Array(entries.get(2)!.__backing);
                    const values = new Float32Array(entries.get(3)!.__backing);
                    const invDiag = new Float32Array(entries.get(4)!.__backing);
                    const rhs = new Float32Array(entries.get(5)!.__backing);
                    const xIn = new Float32Array(entries.get(6)!.__backing);
                    const xOut = new Float32Array(entries.get(7)!.__backing);
                    for (let row = 0; row < n; row++) {
                      let ax = Math.fround(0);
                      const start = rowOffsets[row]!;
                      const end = rowOffsets[row + 1]!;
                      for (let k = start; k < end; k++) {
                        ax = Math.fround(ax + Math.fround(values[k]! * xIn[colIndices[k]!]!));
                      }
                      const residual = Math.fround(rhs[row]! - ax);
                      xOut[row] = Math.fround(xIn[row]! + Math.fround(omega * Math.fround(invDiag[row]! * residual)));
                    }
                  }
                });
              }
            },
            end() {},
          };
        },
        copyBufferToBuffer(src: MockBuf, srcOffset: number, dst: MockBuf, dstOffset: number, size: number) {
          queuedOps.push(() => {
            const len = Math.min(size, src.__backing.byteLength - srcOffset, dst.__backing.byteLength - dstOffset);
            if (len > 0) {
              new Uint8Array(dst.__backing, dstOffset, len).set(new Uint8Array(src.__backing, srcOffset, len));
            }
          });
        },
        finish() {
          return { __ops: queuedOps } as unknown as GPUCommandBuffer;
        },
      } as unknown as GPUCommandEncoder;
    },
    queue: {
      writeBuffer(buf: MockBuf, offset: number, data: BufferSource, dataOffset = 0, size?: number) {
        const src =
          data instanceof ArrayBuffer
            ? new Uint8Array(data, dataOffset, size ?? data.byteLength - dataOffset)
            : new Uint8Array(data.buffer, data.byteOffset + dataOffset, size ?? data.byteLength - dataOffset);
        const len = Math.min(src.byteLength, buf.__backing.byteLength - offset);
        if (len > 0) new Uint8Array(buf.__backing, offset, len).set(src.subarray(0, len));
      },
      submit(cmds: Iterable<GPUCommandBuffer & { __ops?: Array<() => void> }>) {
        for (const cmd of cmds) {
          if (cmd.__ops) {
            for (const op of cmd.__ops) op();
          }
        }
      },
    },
  } as unknown as GPUDevice;

  return { device, dispatches, buffers };
}

describe("Track B: FEA Completeness & True GPU AMG", () => {
  it("block-3 6-mode rigid-body SA-AMG converges faster than scalar AMG on 3D cantilever elasticity", () => {
    const mesh = Tet4Mesher.createBoxMesh({
      width: 1.0,
      height: 0.1,
      depth: 0.1,
      nx: 12,
      ny: 3,
      nz: 3,
      faceTags: { minX: "root", maxX: "tip" },
    });
    const fixedNodes = new Set(mesh.boundaryNodes.get("root") ?? []);
    const tipNodes = mesh.boundaryNodes.get("tip") ?? [];
    const nodalLoads = new Map<number, [number, number, number]>();
    for (const n of tipNodes) {
      nodalLoads.set(n, [0, -1000.0 / tipNodes.length, 0]);
    }
    const mat: MaterialProperties = { E: 70e9, nu: 0.33 };
    const { A, b } = assembleElasticityCsr(mesh, mat, fixedNodes, nodalLoads);

    const blockAmg = solvePcgAmg(A, b, {
      tolerance: 1e-8,
      maxIterations: 300,
      amg: { dofPerNode: 3, nodeCoords: mesh.nodeCoords },
    });
    const scalarAmg = solvePcgAmg(A, b, {
      tolerance: 1e-8,
      maxIterations: 300,
    });

    assert.equal(blockAmg.converged, true, "Block-3 rigid-body SA-AMG must converge");
    assert.ok(blockAmg.residualNorm < 1e-8);
    assert.ok(
      blockAmg.iterations < scalarAmg.iterations,
      `Expected block-3 6-mode SA-AMG (${blockAmg.iterations} iters) to outperform scalar AMG (${scalarAmg.iterations} iters)`,
    );

    // Also verify FeaSolver with preconditioner: "amg" uses block-3 SA-AMG cleanly
    const solver = new FeaSolver(mesh, mat);
    const feaRes = solver.solve({ fixedNodes, nodalLoads, preconditioner: "amg" }, 1e-8);
    assert.equal(feaRes.converged, true);
    assert.ok((feaRes.equilibriumResidual ?? 1) < 1e-6);

    console.log(
      `[Block-3 6-mode SA-AMG vs Scalar AMG on 3D Cantilever (${A.n} DOFs)] ` +
        `block3=${blockAmg.iterations} iters, scalar=${scalarAmg.iterations} iters`,
    );
  });

  it("computes reactionForces and equilibriumResidual < 1e-6 on linear, Tet10, and corotational static solves", () => {
    const mesh = Tet4Mesher.createBoxMesh({
      width: 0.6,
      height: 0.08,
      depth: 0.08,
      nx: 6,
      ny: 2,
      nz: 2,
      order: "quadratic",
      faceTags: { minX: "root", maxX: "tip" },
    });
    const fixedNodes = new Set(mesh.boundaryNodes.get("root") ?? []);
    const tipNodes = mesh.boundaryNodes.get("tip") ?? [];
    const totalF: [number, number, number] = [250.0, -800.0, 120.0];
    const nodalLoads = new Map<number, [number, number, number]>();
    for (const n of tipNodes) {
      nodalLoads.set(n, [totalF[0] / tipNodes.length, totalF[1] / tipNodes.length, totalF[2] / tipNodes.length]);
    }

    const solver = new FeaSolver(mesh, { E: 70e9, nu: 0.33, rho: 2700 });

    // 1. Static Tet10 solve
    const staticRes = solver.solve({ fixedNodes, nodalLoads });
    assert.equal(staticRes.converged, true);
    assert.ok(staticRes.reactionForces instanceof Float64Array);
    assert.equal(staticRes.reactionForces!.length, mesh.numNodes * 3);
    assert.ok(
      staticRes.equilibriumResidual !== undefined && staticRes.equilibriumResidual < 1e-6,
      `Expected equilibriumResidual < 1e-6, got ${staticRes.equilibriumResidual}`,
    );

    // Sum reaction vector across constrained root nodes must balance total applied load
    let sumRx = 0,
      sumRy = 0,
      sumRz = 0;
    for (const n of fixedNodes) {
      sumRx += staticRes.reactionForces![n * 3 + 0]!;
      sumRy += staticRes.reactionForces![n * 3 + 1]!;
      sumRz += staticRes.reactionForces![n * 3 + 2]!;
    }
    assert.ok(Math.abs(sumRx + totalF[0]) < 1e-3, `Fx + Rx mismatch: ${sumRx + totalF[0]}`);
    assert.ok(Math.abs(sumRy + totalF[1]) < 1e-3, `Fy + Ry mismatch: ${sumRy + totalF[1]}`);
    assert.ok(Math.abs(sumRz + totalF[2]) < 1e-3, `Fz + Rz mismatch: ${sumRz + totalF[2]}`);

    // Free DOFs must have zero reaction forces
    for (let n = 0; n < mesh.numNodes; n++) {
      if (!fixedNodes.has(n)) {
        assert.equal(staticRes.reactionForces![n * 3 + 0], 0);
        assert.equal(staticRes.reactionForces![n * 3 + 1], 0);
        assert.equal(staticRes.reactionForces![n * 3 + 2], 0);
      }
    }

    // 2. Corotational static solve
    const coroRes = solver.solve({ fixedNodes, nodalLoads, corotational: true, resetDynamics: true });
    assert.equal(coroRes.converged, true);
    assert.ok(
      coroRes.equilibriumResidual !== undefined && coroRes.equilibriumResidual < 1e-6,
      `Expected corotational equilibriumResidual < 1e-6, got ${coroRes.equilibriumResidual}`,
    );

    // 3. Transient step leaves reactionForces undefined
    const dynRes = solver.step({ fixedNodes, nodalLoads, transient: true, dt: 0.001, resetDynamics: true });
    assert.equal(dynRes.reactionForces, undefined);
    assert.equal(dynRes.equilibriumResidual, undefined);
  });

  it("wires orthotropic constitutive matrix (CFRP) into FeaSolver with directional stiffness", () => {
    const L = 0.4;
    const w = 0.04;
    const h = 0.04;
    const mesh = Tet4Mesher.createBoxMesh({
      width: L,
      height: h,
      depth: w,
      nx: 6,
      ny: 2,
      nz: 2,
      faceTags: { minX: "minX", maxX: "maxX", minY: "minY", maxY: "maxY" },
    });

    // IM7/8552 CFRP: fiber axis along X (E1 = 161 GPa) vs transverse Y (E2 = 11.4 GPa)
    const cfrp = {
      E1: 161e9,
      E2: 11.4e9,
      E3: 11.4e9,
      nu12: 0.32,
      nu23: 0.43,
      nu13: 0.32,
      G12: 5.17e9,
      G23: 3.98e9,
      G13: 5.17e9,
    };

    const solver = new FeaSolver(mesh, { E: 161e9, nu: 0.32, orthotropic: cfrp });

    // Uniaxial fiber-direction stretch (X) via prescribed displacements (exact patch test)
    const minXNodes = mesh.boundaryNodes.get("minX") ?? [];
    const maxXNodes = mesh.boundaryNodes.get("maxX") ?? [];
    const fixedDofsX = new Set<number>();
    const prescribedX = new Map<number, number>();
    const deltaX = 1e-4;
    for (const n of minXNodes) fixedDofsX.add(n * 3 + 0);
    for (const n of maxXNodes) prescribedX.set(n * 3 + 0, deltaX);
    // Minimal y/z pins to remove rigid-body modes while leaving Poisson contraction unconstrained
    fixedDofsX.add(minXNodes[0]! * 3 + 1);
    fixedDofsX.add(minXNodes[0]! * 3 + 2);
    fixedDofsX.add(minXNodes[minXNodes.length - 1]! * 3 + 1);

    const resX = solver.solve({
      fixedNodes: new Set(),
      fixedDofs: fixedDofsX,
      prescribedDisplacements: prescribedX,
      nodalLoads: new Map(),
    });
    assert.equal(resX.converged, true);
    let rxMaxX = 0;
    for (const n of maxXNodes) rxMaxX += resX.reactionForces![n * 3 + 0]!;
    const expectedRx = cfrp.E1 * (w * h) * (deltaX / L);
    assert.ok(
      Math.abs(rxMaxX - expectedRx) / expectedRx < 1e-4,
      `Axial fiber reaction ${rxMaxX} must match E1 prediction ${expectedRx}`,
    );

    // Transverse stretch (Y) via prescribed displacements (stiffness governed by E2 << E1)
    const minYNodes = mesh.boundaryNodes.get("minY") ?? [];
    const maxYNodes = mesh.boundaryNodes.get("maxY") ?? [];
    const fixedDofsY = new Set<number>();
    const prescribedY = new Map<number, number>();
    const deltaY = 1e-4;
    for (const n of minYNodes) fixedDofsY.add(n * 3 + 1);
    for (const n of maxYNodes) prescribedY.set(n * 3 + 1, deltaY);
    fixedDofsY.add(minYNodes[0]! * 3 + 0);
    fixedDofsY.add(minYNodes[0]! * 3 + 2);
    fixedDofsY.add(minYNodes[minYNodes.length - 1]! * 3 + 0);

    const resY = solver.solve({
      fixedNodes: new Set(),
      fixedDofs: fixedDofsY,
      prescribedDisplacements: prescribedY,
      nodalLoads: new Map(),
    });
    assert.equal(resY.converged, true);
    let ryMaxY = 0;
    for (const n of maxYNodes) ryMaxY += resY.reactionForces![n * 3 + 1]!;
    const expectedRy = cfrp.E2 * (L * w) * (deltaY / h);
    assert.ok(
      Math.abs(ryMaxY - expectedRy) / expectedRy < 1e-4,
      `Transverse reaction ${ryMaxY} must match E2 prediction ${expectedRy}`,
    );
    // Effective modulus ratio E_eff_X / E_eff_Y == E1 / E2
    const effRatio = rxMaxX / (w * h * (deltaX / L)) / (ryMaxY / (L * w * (deltaY / h)));
    assert.ok(Math.abs(effRatio - cfrp.E1 / cfrp.E2) < 1e-3);
  });

  it("wires J2 plasticity radial return-mapping Newton-Raphson with yield, hardening, and permanent unloading set", () => {
    const L = 0.2;
    const w = 0.05;
    const h = 0.05;
    const area = w * h;
    const E = 200e9;
    const nu = 0.3;
    const yieldStress = 250e6;
    const hardeningModulus = 10e9;

    const mesh = Tet4Mesher.createBoxMesh({
      width: L,
      height: h,
      depth: w,
      nx: 4,
      ny: 2,
      nz: 2,
      faceTags: { minX: "minX", maxX: "maxX" },
    });

    const minXNodes = mesh.boundaryNodes.get("minX") ?? [];
    const maxXNodes = mesh.boundaryNodes.get("maxX") ?? [];
    const fixedDofs = new Set<number>();
    for (const n of minXNodes) fixedDofs.add(n * 3 + 0);
    fixedDofs.add(minXNodes[0]! * 3 + 1);
    fixedDofs.add(minXNodes[0]! * 3 + 2);
    fixedDofs.add(minXNodes[minXNodes.length - 1]! * 3 + 1);

    const plasticSolver = new FeaSolver(mesh, {
      E,
      nu,
      plasticity: { yieldStress, hardeningModulus },
    });
    const elasticSolver = new FeaSolver(mesh, { E, nu });

    // Step 1: Elastic regime (sigma_xx = 100 MPa < 250 MPa)
    const fElastic = 100e6 * area;
    const loads1 = new Map<number, [number, number, number]>();
    for (const n of maxXNodes) loads1.set(n, [fElastic / maxXNodes.length, 0, 0]);
    const res1 = plasticSolver.step({ fixedNodes: new Set(), fixedDofs, nodalLoads: loads1 });
    assert.equal(res1.converged, true);
    assert.ok(res1.maxVonMisesStress < yieldStress);
    assert.ok((res1.equilibriumResidual ?? 1) < 1e-6);

    // Step 2: Over-yield regime (nominal sigma_xx = 400 MPa > 250 MPa)
    const fPlastic = 400e6 * area;
    const loads2 = new Map<number, [number, number, number]>();
    for (const n of maxXNodes) loads2.set(n, [fPlastic / maxXNodes.length, 0, 0]);
    const res2 = plasticSolver.step({ fixedNodes: new Set(), fixedDofs, nodalLoads: loads2 });
    const resElasticRef = elasticSolver.solve({ fixedNodes: new Set(), fixedDofs, nodalLoads: loads2 });

    assert.equal(res2.converged, true);
    assert.ok((res2.equilibriumResidual ?? 1) < 1e-6);
    // Plastic displacement must exceed purely elastic displacement
    assert.ok(
      res2.maxDisplacement > resElasticRef.maxDisplacement * 1.5,
      `Plastic displacement (${res2.maxDisplacement}) must substantially exceed elastic (${resElasticRef.maxDisplacement})`,
    );
    // Hardened stress is >= initial yieldStress and close to 400 MPa equilibrium stress (for uniaxial bar, sigma_xx = F/A = 400 MPa)
    assert.ok(res2.maxVonMisesStress >= yieldStress * 0.99);

    // Step 3: Unload to zero external force -> permanent plastic strain remains
    const res3 = plasticSolver.step({ fixedNodes: new Set(), fixedDofs, nodalLoads: new Map() });
    assert.equal(res3.converged, true);
    assert.ok(
      res3.maxDisplacement > 1e-5,
      `Expected permanent plastic set > 1e-5 m after unloading, got ${res3.maxDisplacement}`,
    );
  });

  it("snapToSurface projects boundary vertices onto surface triangles without inverting any tetrahedra", () => {
    const radius = 0.5;
    const { vertices, indices } = createSphereSurfaceMesh(radius, 2);

    const unsnapped = Tet4Mesher.createFromSurfaceMesh({
      vertices,
      indices,
      resolution: 8,
      snapToSurface: false,
    });
    const snapped = Tet4Mesher.createFromSurfaceMesh({
      vertices,
      indices,
      resolution: 8,
      snapToSurface: true,
    });

    assert.equal(snapped.numElements, unsnapped.numElements);

    // Validate detJ > 1e-18 for every element in snapped mesh
    const coords = snapped.nodeCoords;
    for (let e = 0; e < snapped.numElements; e++) {
      const n0 = snapped.elements[e * 4 + 0]!;
      const n1 = snapped.elements[e * 4 + 1]!;
      const n2 = snapped.elements[e * 4 + 2]!;
      const n3 = snapped.elements[e * 4 + 3]!;
      const x0 = coords[n0 * 3 + 0]!,
        y0 = coords[n0 * 3 + 1]!,
        z0 = coords[n0 * 3 + 2]!;
      const x21 = coords[n1 * 3 + 0]! - x0,
        y21 = coords[n1 * 3 + 1]! - y0,
        z21 = coords[n1 * 3 + 2]! - z0;
      const x31 = coords[n2 * 3 + 0]! - x0,
        y31 = coords[n2 * 3 + 1]! - y0,
        z31 = coords[n2 * 3 + 2]! - z0;
      const x41 = coords[n3 * 3 + 0]! - x0,
        y41 = coords[n3 * 3 + 1]! - y0,
        z41 = coords[n3 * 3 + 2]! - z0;
      const detJ = x21 * (y31 * z41 - y41 * z31) - y21 * (x31 * z41 - x41 * z31) + z21 * (x31 * y41 - x41 * y31);
      assert.ok(detJ > 1e-18, `Snapped element ${e} has invalid detJ = ${detJ}`);
    }

    // Exterior boundary nodes in snapped mesh should be significantly closer to R = 0.5 than stair-stepped voxels
    const measureBoundaryError = (mesh: Tet4Mesh): number => {
      const counts = new Map<string, number>();
      const verts = new Map<string, [number, number, number]>();
      const rec = (a: number, b: number, c: number) => {
        const s = [a, b, c].sort((u, v) => u - v) as [number, number, number];
        const key = `${s[0]}_${s[1]}_${s[2]}`;
        counts.set(key, (counts.get(key) ?? 0) + 1);
        verts.set(key, s);
      };
      for (let e = 0; e < mesh.numElements; e++) {
        const a = mesh.elements[e * 4 + 0]!,
          b = mesh.elements[e * 4 + 1]!,
          c = mesh.elements[e * 4 + 2]!,
          d = mesh.elements[e * 4 + 3]!;
        rec(a, b, c);
        rec(a, b, d);
        rec(a, c, d);
        rec(b, c, d);
      }
      const bNodes = new Set<number>();
      for (const [k, cnt] of counts.entries()) {
        if (cnt === 1) {
          for (const v of verts.get(k)!) bNodes.add(v);
        }
      }
      let errSum = 0;
      for (const v of bNodes) {
        const r = Math.hypot(mesh.nodeCoords[v * 3]!, mesh.nodeCoords[v * 3 + 1]!, mesh.nodeCoords[v * 3 + 2]!);
        errSum += Math.abs(r - radius);
      }
      return errSum / Math.max(1, bNodes.size);
    };

    const unsnappedErr = measureBoundaryError(unsnapped);
    const snappedErr = measureBoundaryError(snapped);
    assert.ok(
      snappedErr < unsnappedErr * 0.5,
      `Expected snapped mean radial error (${snappedErr.toFixed(4)}) < 0.5 * unsnapped (${unsnappedErr.toFixed(4)})`,
    );

    // Ensure FeaSolver instantiates cleanly without InvertedElementError on snapped mesh
    const solver = new FeaSolver(snapped, { E: 70e9, nu: 0.33 });
    assert.equal(solver.mesh.numElements, snapped.numElements);
  });

  it("WebGPUAmgFeaRunner.solvePcgAmgGpu dispatches csr_spmv and damped_jacobi_smooth and reports backend webgpu", async () => {
    const mesh = Tet4Mesher.createBoxMesh({
      width: 0.5,
      height: 0.1,
      depth: 0.1,
      nx: 6,
      ny: 2,
      nz: 2,
      faceTags: { minX: "root", maxX: "tip" },
    });
    const fixedNodes = new Set(mesh.boundaryNodes.get("root") ?? []);
    const tipNodes = mesh.boundaryNodes.get("tip") ?? [];
    const nodalLoads = new Map<number, [number, number, number]>();
    for (const n of tipNodes) nodalLoads.set(n, [0, -100 / tipNodes.length, 0]);
    const { A, b } = assembleElasticityCsr(mesh, { E: 70e9, nu: 0.33 }, fixedNodes, nodalLoads);

    const runner = new WebGPUAmgFeaRunner();

    // Uninitialized fallback reports cpu
    const cpuRes = await runner.solvePcgAmgGpu(A, b, { tolerance: 1e-7 });
    assert.equal(cpuRes.backend, "cpu");
    assert.deepEqual(cpuRes.pipelines, []);
    assert.equal(cpuRes.converged, true);

    // Initialized with functional mock GPUDevice dispatches both pipelines and reports webgpu
    const mock = createFunctionalMockGpuDevice();
    const initRes = await runner.initWebGPU(mock.device);
    assert.equal(initRes.backend, "webgpu");

    const gpuRes = await runner.solvePcgAmgGpu(A, b, {
      tolerance: 1e-8,
      maxIterations: 200,
      amg: { dofPerNode: 3, nodeCoords: mesh.nodeCoords },
    });
    assert.equal(gpuRes.backend, "webgpu");
    assert.deepEqual(gpuRes.pipelines, ["csr_spmv", "damped_jacobi_smooth"]);
    assert.equal(gpuRes.converged, true);
    assert.ok(gpuRes.residualNorm <= 1e-8, `Expected residual <= 1e-8, got ${gpuRes.residualNorm}`);

    const spmvCount = mock.dispatches.filter((d) => d.entryPoint === "csr_spmv").length;
    const jacobiCount = mock.dispatches.filter((d) => d.entryPoint === "damped_jacobi_smooth").length;
    assert.ok(spmvCount > 0, "Expected csr_spmv GPU dispatches");
    assert.ok(jacobiCount > 0, "Expected damped_jacobi_smooth GPU dispatches");

    // Synchronous solvePcgAmg still reports cpu
    const syncRes = runner.solvePcgAmg(A, b, { tolerance: 1e-8 });
    assert.equal(syncRes.backend, "cpu");
    assert.deepEqual(syncRes.pipelines, []);

    runner.destroy();
    assert.ok(mock.buffers.every((buf) => buf.destroyed));
  });
});
