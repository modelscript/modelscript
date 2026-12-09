// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { CompressibleFieldArena } from "../src/cfd/compressible-arena.js";
import { CompressibleDgSolver } from "../src/cfd/compressible-dg.js";
import {
  CompressibleDivergenceError,
  CompressibleFvmSolver,
  computeHllcFlux,
  computeRoeFlux,
  venkatakrishnanLimiter,
} from "../src/cfd/compressible-fvm.js";
import { extractFlowFeatures } from "../src/cfd/flow-features.js";
import { UnstructuredCompressibleFvmSolver } from "../src/cfd/unstructured-compressible-fvm.js";
import { WebGPUCompressibleRunner } from "../src/cfd/webgpu-compressible-runner.js";
import { Tet4Mesher } from "../src/fea/tet4-mesher.js";
import { BoundaryLayerExtruder } from "../src/meshing/boundary-layer-extruder.js";
import { PatchClassifier } from "../src/meshing/patch-classifier.js";
import { CfdPodSurrogate, CfdSnapshotCollector } from "../src/surrogates/index.js";

function signedTetDet(coords: Float32Array, a: number, b: number, c: number, d: number): number {
  const ax = coords[a * 3]!;
  const ay = coords[a * 3 + 1]!;
  const az = coords[a * 3 + 2]!;
  const ux = coords[b * 3]! - ax;
  const uy = coords[b * 3 + 1]! - ay;
  const uz = coords[b * 3 + 2]! - az;
  const vx = coords[c * 3]! - ax;
  const vy = coords[c * 3 + 1]! - ay;
  const vz = coords[c * 3 + 2]! - az;
  const wx = coords[d * 3]! - ax;
  const wy = coords[d * 3 + 1]! - ay;
  const wz = coords[d * 3 + 2]! - az;
  return ux * (vy * wz - vz * wy) + uy * (vz * wx - vx * wz) + uz * (vx * wy - vy * wx);
}

describe("Track 3: Compressible CFD, Meshing & POD Surrogate Hardening", () => {
  it("DG p=1..3 Sod shock tube stays strictly positive and finite via Zhang-Shu + TVB", () => {
    const nx = 60;
    const dx = 1.0 / nx;
    const tEnd = 0.2;

    for (const order of [1, 2, 3] as const) {
      const dg = new CompressibleDgSolver({
        nx,
        dx,
        order,
        gamma: 1.4,
        flux: "hllc",
        bcX: "extrapolation",
        cfl: 0.25,
      });

      dg.initFromFunction((x) => (x < 0.5 ? { rho: 1.0, u: 0.0, p: 1.0 } : { rho: 0.125, u: 0.0, p: 0.1 }));

      const { time } = dg.advanceToTime(tEnd, 50000);
      assert.ok(Math.abs(time - tEnd) < 1e-10, `p=${order} reached t=${time}`);

      const td = dg.totalDofs;
      const gm1 = dg.gamma - 1.0;
      let minRho = Infinity;
      let minP = Infinity;
      for (let dof = 0; dof < td; dof++) {
        const rho = dg.state[dof]!;
        const ru = dg.state[td + dof]!;
        const rv = dg.state[2 * td + dof]!;
        const rw = dg.state[3 * td + dof]!;
        const rE = dg.state[4 * td + dof]!;
        assert.ok(Number.isFinite(rho) && Number.isFinite(rE), `Non-finite DG state at p=${order}, dof=${dof}`);
        const p = gm1 * (rE - (0.5 * (ru * ru + rv * rv + rw * rw)) / rho);
        assert.ok(Number.isFinite(p), `Non-finite pressure at p=${order}, dof=${dof}`);
        if (rho < minRho) minRho = rho;
        if (p < minP) minP = p;
      }
      assert.ok(minRho > 0.05, `DG p=${order} Sod minRho=${minRho} must stay positive`);
      assert.ok(minP > 0.05, `DG p=${order} Sod minP=${minP} must stay positive`);
    }

    // Direct unit check on Zhang-Shu theta_1 / theta_2 scaling preserving cell average
    const dgUnit = new CompressibleDgSolver({
      nx: 1,
      dx: 1.0,
      order: 2,
      gamma: 1.4,
      shockCapturing: "none",
      positivityLimiting: true,
    });
    // Set nodal values with positive average (rhoBar=1.0, pBar=1.0) but negative nodal rho and p
    const td = dgUnit.totalDofs;
    // GLL p=2 weights: [1/3, 4/3, 1/3] -> normalized [1/6, 4/6, 1/6]
    dgUnit.state[0] = -0.5;
    dgUnit.state[1] = 1.3;
    dgUnit.state[2] = 0.7; // avg = (-0.5 + 5.2 + 0.7)/6 = 0.9 > 0
    dgUnit.state[4 * td + 0] = 2.5;
    dgUnit.state[4 * td + 1] = 2.5;
    dgUnit.state[4 * td + 2] = -0.2; // negative pressure at node 2
    const avgBefore = (dgUnit.state[0]! + 4 * dgUnit.state[1]! + dgUnit.state[2]!) / 6;
    dgUnit.applyLimiters();
    const avgAfter = (dgUnit.state[0]! + 4 * dgUnit.state[1]! + dgUnit.state[2]!) / 6;
    assert.ok(Math.abs(avgAfter - avgBefore) < 1e-14, "Zhang-Shu scaling must conserve cell average");
    for (let q = 0; q < 3; q++) {
      assert.ok(dgUnit.state[q]! > 0, `Zhang-Shu rho[${q}] must be > 0, got ${dgUnit.state[q]}`);
      assert.ok(dgUnit.state[4 * td + q]! > 0, `Zhang-Shu rE[${q}] must be > 0, got ${dgUnit.state[4 * td + q]}`);
    }
  });

  it("NaN positivity fail-fast throws structured CompressibleDivergenceError in structured, unstructured, and DG solvers", () => {
    // 1. Structured FVM (< 64 cells TS path and >= 64 cells WASM path)
    for (const nx of [10, 80]) {
      const arena = new CompressibleFieldArena({ nx, dx: 0.1 });
      arena.fillUniform(1.0, 0.0, 0.0, 0.0, 1.0);
      const solver = new CompressibleFvmSolver(arena, { reconstructionOrder: 1 });
      arena.rho[Math.floor(nx / 2)] = Number.NaN;
      assert.throws(
        () => solver.stepSspRk3(1e-4),
        (err: unknown) => err instanceof CompressibleDivergenceError && err.variable === "rho",
        `Expected CompressibleDivergenceError for structured FVM nx=${nx}`,
      );
    }

    // 2. Unstructured FVM (< 64 cells TS path and >= 64 cells WASM path)
    for (const nx of [2, 6]) {
      const mesh = Tet4Mesher.createBoxMesh({ width: 1, height: 1, depth: 1, nx, ny: 2, nz: 2 });
      const uSolver = new UnstructuredCompressibleFvmSolver(mesh);
      uSolver.fillUniform(1.0, 0.0, 0.0, 0.0, 1.0);
      uSolver.rhoE[0] = Number.NaN;
      assert.throws(
        () => uSolver.stepSspRk3(1e-4),
        (err: unknown) => err instanceof CompressibleDivergenceError && ["rho", "rhoE"].includes(err.variable),
        `Expected CompressibleDivergenceError for unstructured FVM numCells=${uSolver.numCells}`,
      );
    }

    // 3. Nodal DG
    const dg = new CompressibleDgSolver({ nx: 4, dx: 0.25, order: 1 });
    dg.initFromFunction(() => ({ rho: 1.0, u: 0.0, p: 1.0 }));
    dg.state[1] = Number.POSITIVE_INFINITY;
    assert.throws(
      () => dg.applyLimiters(),
      (err: unknown) => err instanceof CompressibleDivergenceError && err.variable === "rho",
    );
  });

  it("Implicit GMRES rejects unconverged updates without mutating state and uses component-wise scaled FD", () => {
    const arena = new CompressibleFieldArena({ nx: 12, dx: 0.1 });
    arena.initCustom((x) => ({
      rho: 1.225 * (1.0 + 0.1 * Math.sin((2 * Math.PI * x) / 1.2)),
      u: 50.0,
      p: 101325.0,
    }));
    const fvm = new CompressibleFvmSolver(arena, {
      flux: "hllc",
      reconstructionOrder: 1,
      bcX: "periodic",
    });

    const snapshot = new Float64Array(arena.stateBuffer);
    const unconverged = fvm.stepImplicitPseudoTime(0.05, { maxIter: 1, restart: 1, tol: 1e-14 });
    assert.equal(unconverged.converged, false, "1 GMRES iteration should not satisfy tol=1e-14");
    for (let i = 0; i < snapshot.length; i++) {
      assert.equal(arena.stateBuffer[i], snapshot[i], `Unconverged GMRES must not mutate stateBuffer[${i}]`);
    }

    // Now solve to convergence on high-ratio physical state (rho ~ 1.2, rhoE ~ 2.5e5)
    const converged = fvm.stepImplicitPseudoTime(1e-4, { maxIter: 120, restart: 30, tol: 1e-9 });
    assert.equal(converged.converged, true, `High-ratio implicit step failed: relRes=${converged.relativeResidual}`);
    assert.ok(arena.checkPositivity().valid);
  });

  it("MUSCL limiter: 'none' achieves ~2nd-order spatial accuracy on smooth vortex/density advection", () => {
    const runAdvection = (nx: number, limiter: "none" | "minmod", order: 1 | 2): number => {
      const arena = new CompressibleFieldArena({ nx, dx: 1.0 / nx, gamma: 1.4 });
      const u0 = 1.0;
      const p0 = 1.0;
      const rhoFn = (x: number) => 1.0 + 0.2 * Math.exp(-40.0 * (x - 0.5) * (x - 0.5));
      arena.initCustom((x) => ({ rho: rhoFn(x), u: u0, p: p0 }));

      const solver = new CompressibleFvmSolver(arena, {
        flux: "hllc",
        limiter,
        reconstructionOrder: order,
        bcX: "periodic",
        cfl: 0.3,
      });

      const tEnd = 0.25;
      solver.advanceToTime(tEnd);
      const dx = 1.0 / nx;
      let l2 = 0.0;
      for (let i = 0; i < nx; i++) {
        const x = (i + 0.5) * dx;
        const x0 = (((x - u0 * tEnd) % 1.0) + 1.0) % 1.0;
        const diff = arena.rho[i]! - rhoFn(x0);
        l2 += diff * diff * dx;
      }
      return Math.sqrt(l2);
    };

    const err1st = runAdvection(40, "minmod", 1);
    const errN40 = runAdvection(40, "none", 2);
    const errN80 = runAdvection(80, "none", 2);
    const orderObserved = Math.log2(errN40 / errN80);

    assert.ok(errN40 < err1st * 0.25, `2nd-order unlimited MUSCL (${errN40}) must beat 1st-order (${err1st})`);
    assert.ok(
      orderObserved > 1.75,
      `Expected ~2nd-order convergence for limiter='none', got ${orderObserved.toFixed(2)}`,
    );
  });

  it("Venkatakrishnan limiter preserves exact linear slopes (dp === dm => dm)", () => {
    for (const d of [1e-4, 0.05, 1.0, -0.75]) {
      for (const epsSq of [0.0, 1e-6, 1e-2]) {
        const limited = venkatakrishnanLimiter(d, d, epsSq);
        assert.ok(
          Math.abs(limited - d) < 1e-13,
          `venkatakrishnanLimiter(${d}, ${d}, ${epsSq}) returned ${limited}, expected ${d}`,
        );
      }
    }
    assert.equal(venkatakrishnanLimiter(1.0, -1.0), 0.0);
  });

  it("Roe excludes contact wave from Harten entropy fix and HLLC guards near-zero sL - sStar", () => {
    // Stationary contact discontinuity: rhoL != rhoR, uL = uR = 0, pL = pR = 1
    const uL = new Float64Array([1.0, 0.0, 0.0, 0.0, 2.5]);
    const uR = new Float64Array([0.25, 0.0, 0.0, 0.0, 2.5]);
    const out = new Float64Array(5);
    computeRoeFlux(uL, uR, 1, 0, 0, 1.4, out, 0.2);

    assert.ok(Math.abs(out[0]!) < 1e-14, `Stationary contact mass flux must be 0, got ${out[0]}`);
    assert.ok(Math.abs(out[1]! - 1.0) < 1e-14, `Stationary contact momentum flux must equal p=1, got ${out[1]}`);
    assert.ok(Math.abs(out[4]!) < 1e-14, `Stationary contact energy flux must be 0, got ${out[4]}`);

    // HLLC extreme near-vacuum/degenerate case should remain finite
    const uVac = new Float64Array([1e-12, 0.0, 0.0, 0.0, 2.5e-12]);
    const outHllc = new Float64Array(5);
    computeHllcFlux(uVac, uVac, 1, 0, 0, 1.4, outHllc);
    for (let m = 0; m < 5; m++) {
      assert.ok(Number.isFinite(outHllc[m]!), `HLLC flux[${m}] must be finite`);
    }
  });

  it("Navier-Stokes cross-derivatives preserve zero shear on rigid rotation, SA includes 3D grad(u) & cross-diffusion, and turbulent CFL accounts for muTurb/prandtlTurb", () => {
    // 1. Rigid-body rotation u = -y, v = x, w = 0 => symmetric strain S = 0 => zero interior viscous stress
    const arenaRot = new CompressibleFieldArena({ nx: 5, ny: 5, nz: 1, dx: 0.1, dy: 0.1 });
    arenaRot.initCustom((x, y) => ({
      rho: 1.2,
      u: -(y - 0.25),
      v: x - 0.25,
      w: 0.0,
      p: 101325.0,
    }));
    const viscousRot = new CompressibleFvmSolver(arenaRot, { viscous: true, reconstructionOrder: 1 });
    const inviscidRot = new CompressibleFvmSolver(arenaRot, { viscous: false, reconstructionOrder: 1 });
    const rhsVisc = new Float64Array(arenaRot.stateBuffer.length);
    const rhsInv = new Float64Array(arenaRot.stateBuffer.length);
    viscousRot.computeResidual(arenaRot.stateBuffer, rhsVisc);
    inviscidRot.computeResidual(arenaRot.stateBuffer, rhsInv);

    const centerCell = arenaRot.index(2, 2, 0);
    assert.ok(
      Math.abs(rhsVisc[arenaRot.totalCells + centerCell]! - rhsInv[arenaRot.totalCells + centerCell]!) < 1e-10,
      "Rigid-body rotation must have zero viscous shear stress in interior",
    );

    // 2. no_slip_wall BC + SA 3D velocity gradients + cross-diffusion + turbulent CFL
    const arenaSa = new CompressibleFieldArena({
      nx: 4,
      ny: 4,
      nz: 4,
      dx: 0.05,
      includeSpalartAllmaras: true,
    });
    arenaSa.initCustom((_x, y, z) => ({
      rho: 1.225,
      u: 10.0 * z, // pure Z-shear (du/dz)
      v: 0.0,
      w: 0.0,
      p: 101325.0,
      nuTilde: 1e-3 * (1.0 + y), // non-uniform nuTilde -> nonzero grad(nuTilde)
    }));

    const saHighPrt = new CompressibleFvmSolver(arenaSa, {
      viscous: true,
      turbulence: "spalart-allmaras",
      bcY: "no_slip_wall",
      prandtlTurb: 0.9,
    });
    const saLowPrt = new CompressibleFvmSolver(arenaSa, {
      viscous: true,
      turbulence: "spalart-allmaras",
      bcY: "no_slip_wall",
      prandtlTurb: 0.05, // much higher turbulent thermal diffusivity -> smaller dt
    });
    const dtHighPrt = saHighPrt.computeCflTimestep();
    const dtLowPrt = saLowPrt.computeCflTimestep();
    assert.ok(
      dtLowPrt < dtHighPrt,
      `Turbulent CFL must decrease for smaller prandtlTurb (${dtLowPrt} vs ${dtHighPrt})`,
    );

    saHighPrt.stepSspRk3();
    assert.ok(arenaSa.checkPositivity().valid);
  });

  it("BoundaryLayerExtruder produces conformal Dompierre tets with strictly positive det(J)", () => {
    // 2-triangle quad with intentionally mixed vertex orderings sharing diagonal (0, 2)
    const surfaceCoords = new Float32Array([
      0,
      0,
      0, // 0
      1,
      0,
      0, // 1
      1,
      1,
      0, // 2
      0,
      1,
      0, // 3
      2,
      0.5,
      0, // 4
    ]);
    // Triangles share edge (1, 2) with reversed traversal in adjacent triangles
    const surfaceTriangles = new Uint32Array([0, 1, 2, 0, 2, 3, 2, 1, 4]);

    const res = BoundaryLayerExtruder.extrude(surfaceCoords, surfaceTriangles, {
      firstLayerHeight: 0.01,
      numLayers: 2,
      growthRatio: 1.5,
    });

    // 1. Validate det(J) > 0 for every generated tet
    for (let e = 0; e < res.numElements; e++) {
      const a = res.elements[e * 4]!;
      const b = res.elements[e * 4 + 1]!;
      const c = res.elements[e * 4 + 2]!;
      const d = res.elements[e * 4 + 3]!;
      const detJ = signedTetDet(res.nodeCoords, a, b, c, d);
      assert.ok(detJ > 0.0, `Tet ${e} [${a},${b},${c},${d}] has non-positive det(J)=${detJ}`);
    }

    // 2. Verify conformality: no crossing diagonals on shared prism quad faces
    // Every triangle face in a conforming tet mesh either appears once (boundary) or twice (internal),
    // and no two edges across the same quad face may cross.
    const edgeSet = new Set<string>();
    const faceCount = new Map<string, number>();
    const localFaces = [
      [0, 1, 2],
      [0, 1, 3],
      [0, 2, 3],
      [1, 2, 3],
    ];
    for (let e = 0; e < res.numElements; e++) {
      const v = [res.elements[e * 4]!, res.elements[e * 4 + 1]!, res.elements[e * 4 + 2]!, res.elements[e * 4 + 3]!];
      for (const [ia, ib, ic] of localFaces) {
        const tri = [v[ia!]!, v[ib!]!, v[ic!]!].sort((x, y) => x - y);
        const key = `${tri[0]}_${tri[1]}_${tri[2]}`;
        faceCount.set(key, (faceCount.get(key) ?? 0) + 1);
      }
      for (let i = 0; i < 4; i++) {
        for (let j = i + 1; j < 4; j++) {
          const a = Math.min(v[i]!, v[j]!);
          const b = Math.max(v[i]!, v[j]!);
          edgeSet.add(`${a}_${b}`);
        }
      }
    }

    for (const [face, count] of faceCount.entries()) {
      assert.ok(count === 1 || count === 2, `Non-conformal face ${face} shared by ${count} tets`);
    }

    // Shared edge (1, 2) -> quad {1, 2, 5+1=6, 5+2=7}: Dompierre rule must use ONLY (1, 7), NEVER (2, 6)
    assert.ok(edgeSet.has("1_7"), "Expected Dompierre diagonal (1, 7) on shared quad (1, 2, 7, 6)");
    assert.equal(edgeSet.has("2_6"), false, "Crossing diagonal (2, 6) must not exist");
  });

  it("extractFlowFeatures computes exact gradients on anisotropic (dx, dy, dz) grids", () => {
    const nx = 6;
    const ny = 7;
    const nz = 5;
    const dx = 0.1;
    const dy = 0.025;
    const dz = 0.4;
    const n = nx * ny * nz;

    const vx = new Float64Array(n);
    const vy = new Float64Array(n);
    const vz = new Float64Array(n);
    const rho = new Float64Array(n);

    for (let z = 0; z < nz; z++) {
      for (let y = 0; y < ny; y++) {
        for (let x = 0; x < nx; x++) {
          const idx = (z * ny + y) * nx + x;
          const px = x * dx;
          const py = y * dy;
          const pz = z * dz;
          vx[idx] = 2.0 * px + 3.0 * py + 5.0 * pz;
          vy[idx] = 7.0 * px - 11.0 * py + 13.0 * pz;
          vz[idx] = -17.0 * px + 19.0 * py - 23.0 * pz;
          rho[idx] = 1.0 + 0.5 * px - 1.5 * py + 2.5 * pz;
        }
      }
    }

    const feat = extractFlowFeatures(nx, ny, nz, dx, vx, vy, vz, rho, 1e-20, dy, dz);
    assert.equal(feat.dy, dy);
    assert.equal(feat.dz, dz);

    const cIdx = (2 * ny + 3) * nx + 2;
    const gBase = cIdx * 9;
    const expectedG = [2, 3, 5, 7, -11, 13, -17, 19, -23];
    for (let m = 0; m < 9; m++) {
      assert.ok(
        Math.abs(feat.velocityGradient[gBase + m]! - expectedG[m]!) < 1e-10,
        `gradU[${m}] expected ${expectedG[m]}, got ${feat.velocityGradient[gBase + m]}`,
      );
    }
    assert.ok(Math.abs(feat.divergence[cIdx]! - (2 - 11 - 23)) < 1e-10);
    const expectedVort = Math.hypot(19 - 13, 5 - -17, 7 - 3);
    assert.ok(Math.abs(feat.vorticityMagnitude[cIdx]! - expectedVort) < 1e-10);
    assert.ok(Math.abs(feat.densityGradientMagnitude![cIdx]! - Math.hypot(0.5, -1.5, 2.5)) < 1e-10);
  });

  it("CfdPodSurrogate enforces required parameters, reports inDomain/extrapolationDistance, and converges TS jacobiEig via sweeps", () => {
    // 6 snapshots (< 8) exercises TS jacobiEig fallback directly on a correlated 2D parameter manifold
    const collector = new CfdSnapshotCollector(64);
    const samples: Array<[number, number]> = [
      [2.0, 2.0],
      [4.0, 4.0],
      [6.0, 6.0],
      [8.0, 8.0],
      [10.0, 10.0],
      [6.2, 5.8],
    ];
    for (const [U, alpha] of samples) {
      const field = new Float32Array(64);
      for (let i = 0; i < 64; i++) {
        field[i] = U * Math.sin(0.1 * i) + 0.5 * alpha * Math.cos(0.2 * i);
      }
      collector.record({ U, alpha }, field, 0, { drag: 0.1 * U * U + 0.05 * alpha });
    }

    const surrogate = CfdPodSurrogate.train(collector.toDataset(), {
      energyThreshold: 0.9999,
      maxModes: 4,
      polynomialDegree: 2,
    });

    // 1. Verify TS jacobiEig orthonormality
    for (let m1 = 0; m1 < surrogate.numModes; m1++) {
      for (let m2 = 0; m2 < surrogate.numModes; m2++) {
        let dot = 0.0;
        for (let i = 0; i < surrogate.numFeatures; i++) {
          dot +=
            surrogate.basisModes[m1 * surrogate.numFeatures + i]! *
            surrogate.basisModes[m2 * surrogate.numFeatures + i]!;
        }
        const expected = m1 === m2 ? 1.0 : 0.0;
        assert.ok(Math.abs(dot - expected) < 1e-8, `TS jacobiEig mode (${m1}, ${m2}) dot=${dot}`);
      }
    }

    // 2. Missing required parameter must throw
    assert.throws(() => surrogate.predict({ U: 6.0 }), /missing or non-finite required parameter 'alpha'/);

    // 3. In-domain point
    const pIn = surrogate.predict({ U: 6.0, alpha: 6.0 });
    assert.equal(pIn.inDomain, true);
    assert.equal(pIn.extrapolationDistance, 0.0);

    // 4. Out-of-box point
    const pOutBox = surrogate.predict({ U: 15.0, alpha: 15.0 });
    assert.equal(pOutBox.inDomain, false);
    assert.ok(pOutBox.extrapolationDistance > 0.0);

    // 5. Off-manifold "empty corner" inside 1D box [2, 10] x [2, 10] but outside correlated ellipsoid
    const pOffManifold = surrogate.predict({ U: 10.0, alpha: 2.0 });
    assert.equal(pOffManifold.inDomain, false);
    assert.ok(pOffManifold.extrapolationDistance > 0.0);
  });

  it("WebGPUCompressibleRunner refreshes dt per step and PatchClassifier supports CFD tags safely", async () => {
    // 1. PatchClassifier CFD mode and empty mesh safety
    const empty = PatchClassifier.classify([], [], { mode: "cfd" });
    assert.deepEqual(empty.boundingBox.center, [0, 0, 0]);
    const box = Tet4Mesher.createBoxMesh({ width: 1, height: 1, depth: 1, nx: 1, ny: 1, nz: 1 });
    const cfdPatches = PatchClassifier.classify(box.nodeCoords, new Uint32Array([0, 1, 2, 0, 2, 3]), { mode: "cfd" });
    assert.ok(cfdPatches.nodeSets.has("WALL_ZMIN"));

    // 2. WebGPUCompressibleRunner stepGpu(2) synchronizes per step and refreshes dt
    const arena = new CompressibleFieldArena({ nx: 8, ny: 2, nz: 2, dx: 0.1 });
    arena.fillUniform(1.0, 1.0, 0.0, 0.0, 1.0);
    const runner = new WebGPUCompressibleRunner(arena, { cfl: 0.4 });
    const dtInitial = runner.solver.computeCflTimestep();

    // Mock GPUDevice that simulates a higher-speed state written into the destination buffer
    let stepIndex = 0;
    const mockDevice = {
      createShaderModule: () => ({}),
      createComputePipeline: (desc: GPUComputePipelineDescriptor) => ({
        __entryPoint: desc.compute.entryPoint,
        getBindGroupLayout: () => ({}),
      }),
      createBuffer: (desc: GPUBufferDescriptor) => {
        const backing = new ArrayBuffer(Math.max(desc.size, 4));
        return {
          size: desc.size,
          __backing: backing,
          mapAsync: async () => {},
          getMappedRange: () => backing,
          unmap: () => {},
          destroy: () => {},
        };
      },
      createBindGroup: () => ({}),
      createCommandEncoder: () => ({
        beginComputePass: () => ({
          setPipeline: () => {},
          setBindGroup: () => {},
          dispatchWorkgroups: () => {},
          end: () => {},
        }),
        copyBufferToBuffer: (
          src: { __backing: ArrayBuffer },
          sOff: number,
          dst: { __backing: ArrayBuffer },
          dOff: number,
          len: number,
        ) => {
          new Uint8Array(dst.__backing, dOff, len).set(new Uint8Array(src.__backing, sOff, len));
          // On readback after step 0, inject higher velocity/energy so step 1 computes a smaller dt
          if (stepIndex === 0 && len === 5 * arena.totalCells * 4) {
            const f32 = new Float32Array(dst.__backing, dOff, 5 * arena.totalCells);
            let allZero = true;
            for (let i = 0; i < f32.length; i++) {
              if (f32[i] !== 0) {
                allZero = false;
                break;
              }
            }
            if (allZero) {
              for (let c = 0; c < arena.totalCells; c++) {
                f32[c] = 1.0;
                f32[arena.totalCells + c] = 10.0; // u = 10 >> u_0 = 1
                f32[4 * arena.totalCells + c] = 100.0;
              }
              stepIndex++;
            }
          }
        },
        finish: () => ({}),
      }),
      queue: {
        writeBuffer: (buf: { __backing: ArrayBuffer }, offset: number, data: ArrayBufferView | ArrayBuffer) => {
          const src =
            data instanceof ArrayBuffer
              ? new Uint8Array(data)
              : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
          new Uint8Array(buf.__backing, offset, src.byteLength).set(src);
        },
        submit: () => {},
      },
    } as unknown as GPUDevice;

    await runner.initWebGPU(mockDevice);
    const res = await runner.stepGpu(2, 0.4);
    assert.equal(res.backend, "webgpu");
    assert.equal(res.steps, 2);
    assert.ok(res.lastDt < dtInitial * 0.5, `Expected step 1 dt (${res.lastDt}) < 0.5 * t=0 dt (${dtInitial})`);
    runner.destroy();
  });
});
