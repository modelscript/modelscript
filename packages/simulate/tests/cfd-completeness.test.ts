// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { CompressibleFieldArena } from "../src/cfd/compressible-arena.js";
import { CompressibleFvmSolver } from "../src/cfd/compressible-fvm.js";
import { LbmCellType, LbmVoxelizer, WebGPULbmRunner, type LbmGridConfig } from "../src/cfd/index.js";
import { UnstructuredCompressibleFvmSolver } from "../src/cfd/unstructured-compressible-fvm.js";
import { Tet4Mesher } from "../src/fea/tet4-mesher.js";

describe("CFD Completeness: Unstructured NS, SolidMask FVM, WMLES y+, LBM Convergence", () => {
  it("unstructured Navier-Stokes develops viscous Couette boundary-layer shear, wall drag, and isothermal wall heating", () => {
    const Lx = 1.0;
    const Ly = 0.4;
    const Lz = 0.2;
    const mesh = Tet4Mesher.createBoxMesh({
      width: Lx,
      height: Ly,
      depth: Lz,
      nx: 4,
      ny: 6,
      nz: 2,
      faceTags: {
        minX: "farfield",
        maxX: "farfield",
        minY: "no_slip_wall",
        maxY: "inlet",
        minZ: "slip_wall",
        maxZ: "slip_wall",
      },
    });

    const rhoInf = 1.225;
    const pInf = 101325.0;
    const uTop = 25.0;
    const tInit = pInf / (rhoInf * 287.05);
    const tWall = tInit + 60.0;

    // 1. Verify freestream preservation with viscous: true on uniform farfield mesh
    const freestreamMesh = Tet4Mesher.createBoxMesh({
      width: 1.0,
      height: 1.0,
      depth: 1.0,
      nx: 3,
      ny: 3,
      nz: 3,
      faceTags: {
        minX: "farfield",
        maxX: "farfield",
        minY: "farfield",
        maxY: "farfield",
        minZ: "farfield",
        maxZ: "farfield",
      },
    });
    const freeSolver = new UnstructuredCompressibleFvmSolver(freestreamMesh, {
      viscous: true,
      prandtl: 0.72,
      farfieldState: { rho: 1.0, u: 0.5, v: 0.0, w: 0.0, p: 1.0 },
    });
    freeSolver.fillUniform(1.0, 0.5, 0.0, 0.0, 1.0);
    assert.ok(
      freeSolver.computeMaxResidual() < 1e-11,
      `Viscous unstructured freestream residual too high: ${freeSolver.computeMaxResidual()}`,
    );

    // 2. Verify viscous CFL timestep includes diffusive stability rate
    const inviscidSolver = new UnstructuredCompressibleFvmSolver(mesh, { viscous: false });
    inviscidSolver.fillUniform(rhoInf, uTop, 0.0, 0.0, pInf);
    const dtInviscid = inviscidSolver.computeCflTimestep();

    const solver = new UnstructuredCompressibleFvmSolver(mesh, {
      viscous: true,
      prandtl: 0.72,
      wallTempK: tWall,
      sutherlandMuRef: 2.0,
      inletState: { rho: rhoInf, u: uTop, v: 0.0, w: 0.0, p: pInf },
    });
    solver.fillUniform(rhoInf, uTop, 0.0, 0.0, pInf);
    const dtViscous = solver.computeCflTimestep();
    assert.ok(dtViscous < dtInviscid, `Expected viscous CFL dt (${dtViscous}) < inviscid CFL dt (${dtInviscid})`);

    // 3. Advance Couette / boundary-layer flow and check shear profile, wall drag, and wall heating
    for (let step = 0; step < 200; step++) {
      solver.stepSspRk3();
    }

    let botUSum = 0.0;
    let botTSum = 0.0;
    let botCount = 0;
    let midUSum = 0.0;
    let midCount = 0;
    let topUSum = 0.0;
    let topTSum = 0.0;
    let topCount = 0;

    for (let i = 0; i < solver.numCells; i++) {
      const prim = solver.getCellPrimitive(i);
      assert.ok(Number.isFinite(prim.rho) && prim.rho > 0, `Non-positive density at cell ${i}`);
      assert.ok(Number.isFinite(prim.p) && prim.p > 0, `Non-positive pressure at cell ${i}`);
      const cy = solver.centroids[i * 3 + 1]!;
      if (cy < Ly / 6) {
        botUSum += prim.u;
        botTSum += prim.T;
        botCount++;
      } else if (cy > Ly / 3 && cy < (2 * Ly) / 3) {
        midUSum += prim.u;
        midCount++;
      } else if (cy > (5 * Ly) / 6) {
        topUSum += prim.u;
        topTSum += prim.T;
        topCount++;
      }
    }

    const uBot = botUSum / botCount;
    const uMid = midUSum / midCount;
    const uTopLayer = topUSum / topCount;
    const tBot = botTSum / botCount;
    const tTopLayer = topTSum / topCount;

    assert.ok(
      uBot < uMid && uMid < uTopLayer,
      `Expected monotonic viscous shear profile uBot=${uBot} < uMid=${uMid} < uTop=${uTopLayer}`,
    );
    assert.ok(uBot < 0.75 * uTop, `No-slip wall must decelerate adjacent fluid, got uBot=${uBot}`);
    assert.ok(
      tBot > tInit + 1.0 && tBot > tTopLayer,
      `Expected isothermal wall heating near bottom wall: tBot=${tBot}, tTop=${tTopLayer}, tInit=${tInit}`,
    );

    const [wallFx] = solver.computeWallForces();
    assert.ok(wallFx > 0, `Expected positive viscous shear drag Fx on no_slip_wall, got ${wallFx}`);
  });

  it("structured FVM solidMask deflects flow around obstacle and freezes solid cells (inviscid & viscous)", () => {
    const nx = 32;
    const ny = 16;
    const nz = 1;
    const solidMask = new Uint8Array(nx * ny * nz);

    // 4x4 solid block centered at i in [11..14], j in [6..9]
    for (let j = 6; j <= 9; j++) {
      for (let i = 11; i <= 14; i++) {
        solidMask[j * nx + i] = 1;
      }
    }

    for (const viscous of [false, true]) {
      const arena = new CompressibleFieldArena({ nx, ny, nz, dx: 0.05, dy: 0.05 });
      const rho0 = 1.225;
      const u0 = 80.0;
      const p0 = 101325.0;
      arena.fillUniform(rho0, u0, 0.0, 0.0, p0);

      // Write invalid sentinel state inside solid cells to verify they are never read or modified
      for (let idx = 0; idx < arena.totalCells; idx++) {
        if (solidMask[idx] === 1) {
          arena.rho[idx] = 0.0;
          arena.rhoU[idx] = 9999.0;
          arena.rhoV[idx] = -9999.0;
          arena.rhoW[idx] = 1234.0;
          arena.rhoE[idx] = -500.0;
        }
      }

      const solver = new CompressibleFvmSolver(arena, {
        flux: "hllc",
        reconstructionOrder: 2,
        limiter: "minmod",
        bcX: "extrapolation",
        bcY: "reflective",
        viscous,
        sutherlandMuRef: viscous ? 0.02 : 1.716e-5,
        cfl: 0.4,
        solidMask,
      });

      for (let step = 0; step < 35; step++) {
        const dt = solver.computeCflTimestep();
        assert.ok(Number.isFinite(dt) && dt > 0, `Invalid CFL dt=${dt}`);
        solver.stepSspRk3(dt);
      }

      // 1. Solid cells must remain bitwise-preserved at sentinel values
      for (let idx = 0; idx < arena.totalCells; idx++) {
        if (solidMask[idx] === 1) {
          assert.equal(arena.rho[idx], 0.0, `Solid cell ${idx} rho was modified`);
          assert.equal(arena.rhoU[idx], 9999.0, `Solid cell ${idx} rhoU was modified`);
          assert.equal(arena.rhoV[idx], -9999.0, `Solid cell ${idx} rhoV was modified`);
          assert.equal(arena.rhoW[idx], 1234.0, `Solid cell ${idx} rhoW was modified`);
          assert.equal(arena.rhoE[idx], -500.0, `Solid cell ${idx} rhoE was modified`);
        }
      }

      // 2. Fluid cells must remain positive/finite and show upward/downward flow deflection around obstacle
      let maxAbsV = 0.0;
      let vAbove = 0.0;
      let vBelow = 0.0;
      for (let j = 0; j < ny; j++) {
        for (let i = 0; i < nx; i++) {
          const idx = arena.index(i, j, 0);
          if (solidMask[idx] === 1) continue;
          const prim = arena.getPrimitive(idx);
          assert.ok(Number.isFinite(prim.rho) && prim.rho > 0, `Invalid fluid rho at (${i}, ${j})`);
          assert.ok(Number.isFinite(prim.p) && prim.p > 0, `Invalid fluid p at (${i}, ${j})`);
          const absV = Math.abs(prim.v);
          if (absV > maxAbsV) maxAbsV = absV;
          if (i >= 10 && i <= 12 && j === 10) vAbove = Math.max(vAbove, prim.v);
          if (i >= 10 && i <= 12 && j === 5) vBelow = Math.min(vBelow, prim.v);
        }
      }

      const upstreamPrim = arena.getPrimitive(arena.index(10, 7, 0));
      assert.ok(
        upstreamPrim.u < u0 * 0.9,
        `Expected stagnation slowdown upstream of obstacle, got u=${upstreamPrim.u}`,
      );
      assert.ok(maxAbsV > 5.0, `Expected transverse deflection |v| > 5 m/s around obstacle, got ${maxAbsV}`);
      assert.ok(
        vAbove > 2.0 && vBelow < -2.0,
        `Expected symmetric deflection vAbove=${vAbove} > 2, vBelow=${vBelow} < -2`,
      );
    }
  });

  it("WMLES stores yPlusField on runner and reports minYPlus, maxYPlus, and meanYPlus", () => {
    const config: LbmGridConfig = {
      nx: 24,
      ny: 14,
      nz: 8,
      dx: 0.005,
      dt: 1e-4,
      tau: 0.55,
      density: 1.225,
      inletVelocity: [6.0, 0.0, 0.0],
      turbulenceModel: "wmles",
      collisionOperator: "regularized",
      curvedBoundary: true,
    };

    const obstacles = {
      cylinders: [
        { center: [0.35, 0.5, 0.5] as [number, number, number], radius: 0.16, axis: "z" as const, length: 1.0 },
      ],
    };
    const grid = LbmVoxelizer.voxelize(config, obstacles);
    config.deltaWall = LbmVoxelizer.computeWallDistances(config, obstacles, grid);

    const runner = new WebGPULbmRunner(config, grid);
    const res = runner.step(30);

    assert.ok(runner.yPlusField instanceof Float32Array, "runner.yPlusField must be a Float32Array in WMLES mode");
    assert.equal(runner.yPlusField.length, runner.totalCells);
    assert.ok(res.minYPlus !== undefined && res.minYPlus > 0, `Expected positive minYPlus, got ${res.minYPlus}`);
    assert.ok(res.maxYPlus !== undefined && res.maxYPlus >= res.minYPlus, `Expected maxYPlus >= minYPlus`);
    assert.ok(
      res.meanYPlus !== undefined && res.meanYPlus >= res.minYPlus && res.meanYPlus <= res.maxYPlus,
      `Expected minYPlus (${res.minYPlus}) <= meanYPlus (${res.meanYPlus}) <= maxYPlus (${res.maxYPlus})`,
    );

    let activeCount = 0;
    for (let i = 0; i < runner.yPlusField.length; i++) {
      if (runner.yPlusField[i]! > 0) activeCount++;
    }
    assert.ok(activeCount > 0, "Expected non-zero y+ entries in runner.yPlusField for wall-adjacent cells");
  });

  it("LBM steady-state convergence stopping halts early when relative velocity residual < convergenceTol", () => {
    const cfg: LbmGridConfig = {
      nx: 24,
      ny: 11,
      nz: 3,
      dx: 0.005,
      dt: 1e-4,
      tau: 0.85,
      density: 1.225,
      inletVelocity: [1.0, 0.0, 0.0],
      collisionOperator: "regularized",
      boundaryMode: { z: "periodic" },
    };

    const grid = LbmVoxelizer.voxelize(cfg, {
      solidWalls: { minY: true, maxY: true, minZ: false, maxZ: false },
    });
    for (let z = 0; z < cfg.nz; z++) {
      grid[0 + 0 * cfg.nx + z * cfg.nx * cfg.ny] = LbmCellType.ChannelWall;
      grid[0 + (cfg.ny - 1) * cfg.nx + z * cfg.nx * cfg.ny] = LbmCellType.ChannelWall;
    }

    const maxSteps = 2000;
    const tol = 1e-4;
    const runner = new WebGPULbmRunner(cfg, grid);
    const res = runner.step(maxSteps, { convergenceTol: tol, checkInterval: 25 });

    assert.equal(
      res.converged,
      true,
      `Expected converged=true, got ${res.converged} (finalResidual=${res.finalResidual})`,
    );
    assert.ok(
      res.stepsExecuted !== undefined && res.stepsExecuted > 0 && res.stepsExecuted < maxSteps,
      `Expected early stop with stepsExecuted < ${maxSteps}, got ${res.stepsExecuted}`,
    );
    assert.ok(
      res.finalResidual !== undefined && res.finalResidual < tol,
      `Expected finalResidual < ${tol}, got ${res.finalResidual}`,
    );

    // Verify 100% backwards-compatible step(numSteps) without options
    const plainRunner = new WebGPULbmRunner(cfg, grid);
    const plainRes = plainRunner.step(10);
    assert.equal(plainRes.converged, undefined);
    assert.equal(plainRes.stepsExecuted, undefined);
    assert.ok(Number.isFinite(plainRes.maxVelocity) && plainRes.maxVelocity > 0);
  });
});
