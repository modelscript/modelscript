// SPDX-License-Identifier: AGPL-3.0-or-later

import { getDefaultWasmExports, setCachedWasmExports } from "@modelscript/runtime";
import assert from "node:assert";
import { describe, it } from "node:test";
import {
  LbmCellType,
  LbmVoxelizer,
  OctreeLbmRunner,
  WebGPULbmRunner,
  loadCfgToLbm,
  type LbmGridConfig,
} from "../src/cfd/index.js";

describe("Track 2: LBM CFD Hardening & Physics Verification", () => {
  it("converges to analytical planar Poiseuille parabolic profile, mass flux, and physical pressureDropPa", () => {
    const uInlet = 1.0;
    const cfg: LbmGridConfig = {
      nx: 32,
      ny: 13,
      nz: 3,
      dx: 0.005,
      dt: 1e-4,
      tau: 0.85,
      density: 1.225,
      inletVelocity: [uInlet, 0.0, 0.0],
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

    const runner = new WebGPULbmRunner(cfg, grid);
    const res = runner.step(600);

    const xSample = Math.floor((cfg.nx * 2) / 3);
    const zMid = 1;
    const yFluid = cfg.ny - 2;
    const uMaxAnalytical = 1.5 * uInlet;

    let sqErrSum = 0;
    let sampleFlux = 0;
    let inletFlux = 0;
    for (let y = 1; y < cfg.ny - 1; y++) {
      const idx = xSample + y * cfg.nx + zMid * cfg.nx * cfg.ny;
      const inIdx = 0 + y * cfg.nx + zMid * cfg.nx * cfg.ny;
      const yNorm = (y - 1 + 0.5) / yFluid;
      const uExact = 4.0 * uMaxAnalytical * yNorm * (1.0 - yNorm);
      const diff = runner.vx[idx]! - uExact;
      sqErrSum += diff * diff;
      sampleFlux += runner.rho[idx]! * runner.vx[idx]!;
      inletFlux += runner.rho[inIdx]! * runner.vx[inIdx]!;
    }

    const rmseNorm = Math.sqrt(sqErrSum / yFluid) / uMaxAnalytical;
    const fluxErr = Math.abs(sampleFlux - inletFlux) / inletFlux;

    // Verify pressureDropPa matches EOS dP = (rho_in - rho_out) * cs^2 * density * (dx/dt)^2
    let inRho = 0;
    let outRho = 0;
    let count = 0;
    for (let z = 0; z < cfg.nz; z++) {
      for (let y = 1; y < cfg.ny - 1; y++) {
        inRho += runner.rho[0 + y * cfg.nx + z * cfg.nx * cfg.ny]!;
        outRho += runner.rho[cfg.nx - 1 + y * cfg.nx + z * cfg.nx * cfg.ny]!;
        count++;
      }
    }
    const expectedPDrop = ((inRho - outRho) / count) * (1.0 / 3.0) * cfg.density * Math.pow(cfg.dx / cfg.dt, 2);

    assert.ok(rmseNorm < 0.03, `Poiseuille profile RMSE too high: ${rmseNorm.toFixed(4)}`);
    assert.ok(fluxErr < 0.01, `Poiseuille mass flux error too high: ${fluxErr.toFixed(4)}`);
    assert.ok(res.pressureDropPa > 0, `Expected positive Poiseuille pressure drop, got ${res.pressureDropPa}`);
    assert.ok(
      Math.abs(res.pressureDropPa - expectedPDrop) < 1e-3,
      `pressureDropPa mismatch: ${res.pressureDropPa} vs ${expectedPDrop}`,
    );
  });

  it("reproduces linear shear profile in Couette flow with moving top plate and periodic X/Z", () => {
    const nx = 12;
    const ny = 13;
    const nz = 3;
    const uTop = 1.5;
    const cfg: LbmGridConfig = {
      nx,
      ny,
      nz,
      dx: 0.005,
      dt: 1e-4,
      tau: 0.85,
      density: 1.225,
      inletVelocity: [0.0, 0.0, 0.0],
      boundaryMode: { x: "periodic", z: "periodic" },
    };

    const grid = new Uint8Array(nx * ny * nz);
    for (let z = 0; z < nz; z++) {
      for (let x = 0; x < nx; x++) {
        grid[x + 0 * nx + z * nx * ny] = LbmCellType.ChannelWall; // stationary bottom wall
        grid[x + (ny - 1) * nx + z * nx * ny] = LbmCellType.ObstacleSolid; // moving top plate
      }
    }

    const runner = new WebGPULbmRunner(cfg, grid);
    runner.setMovingWallVelocity([uTop, 0.0, 0.0]);
    runner.step(1500);

    const xMid = Math.floor(nx / 2);
    const zMid = 1;
    const yFluid = ny - 2;
    let sqErrSum = 0;
    for (let y = 1; y < ny - 1; y++) {
      const idx = xMid + y * nx + zMid * nx * ny;
      const yNorm = (y - 1 + 0.5) / yFluid;
      const uLinear = uTop * yNorm;
      const diff = runner.vx[idx]! - uLinear;
      sqErrSum += diff * diff;
    }
    const rmseNorm = Math.sqrt(sqErrSum / yFluid) / uTop;
    assert.ok(rmseNorm < 0.03, `Couette linear profile RMSE too high: ${rmseNorm.toFixed(4)}`);
  });

  it("enforces stability gating (tau <= 0.5005, Ma_lat >= 0.2) and refuses NaN/rho<=0 divergence", () => {
    const baseCfg: LbmGridConfig = {
      nx: 10,
      ny: 8,
      nz: 4,
      dx: 0.005,
      dt: 1e-4,
      tau: 0.65,
      density: 1.225,
      inletVelocity: [1.0, 0.0, 0.0],
    };
    const grid = LbmVoxelizer.voxelize(baseCfg, {});

    // 1. tau <= 0.5005 must throw
    const badTauRunner = new WebGPULbmRunner({ ...baseCfg, tau: 0.5 }, grid);
    assert.throws(() => badTauRunner.step(1), /stability gating/i);

    const badTauOctree = new OctreeLbmRunner({ ...baseCfg, tau: 0.5005 }, grid);
    assert.throws(() => badTauOctree.step(1), /stability gating/i);
    badTauOctree.destroy();

    // 2. strictStability throws on Ma_lat >= 0.2
    const highMachRunner = new WebGPULbmRunner({ ...baseCfg, inletVelocity: [8.0, 0, 0], strictStability: true }, grid);
    assert.throws(() => highMachRunner.step(1), /Ma_lat/);

    // 3. NaN injection throws by default instead of returning maxVelocity=0
    const nanRunner = new WebGPULbmRunner(baseCfg, grid);
    nanRunner.step(2);
    const fluidIdx = 3 + 3 * baseCfg.nx + 1 * baseCfg.nx * baseCfg.ny;
    nanRunner.arena.f0[fluidIdx] = Number.NaN;
    assert.throws(() => nanRunner.step(1), /diverged/i);

    // 4. With throwOnDivergence: false, returns diverged: true and non-zero/NaN maxVelocity
    const nonThrowRunner = new WebGPULbmRunner({ ...baseCfg, throwOnDivergence: false }, grid);
    nonThrowRunner.step(2); // 2 steps keeps active buffer at f0
    nonThrowRunner.arena.f0[fluidIdx] = -100.0; // forces rho <= 0
    const divRes = nonThrowRunner.step(1);
    assert.strictEqual(divRes.diverged, true);
    assert.ok(
      Number.isNaN(divRes.maxVelocity),
      `Expected NaN maxVelocity on diverged result, got ${divRes.maxVelocity}`,
    );

    // 5. OctreeLbmRunner divergence detection (throw & diverged: true)
    const octreeDiv = new OctreeLbmRunner({ ...baseCfg, throwOnDivergence: false }, grid);
    octreeDiv.coarseRunner.arena.f0[1 + 1 * baseCfg.nx + 1 * baseCfg.nx * baseCfg.ny] = Number.NaN;
    const octRes = octreeDiv.step(1);
    assert.strictEqual(octRes.diverged, true);
    octreeDiv.destroy();
  });

  it("maintains WASM-vs-TS parity for off-axis diagonal flow, Smagorinsky LES, and Bouzidi walls", () => {
    const cfg: LbmGridConfig = {
      nx: 16,
      ny: 10,
      nz: 10,
      dx: 0.005,
      dt: 5e-5,
      tau: 0.65,
      density: 1.225,
      inletVelocity: [2.0, 0.8, 0.5],
      turbulenceModel: "smagorinsky_les",
      smagorinskyConstant: 0.14,
      curvedBoundary: true,
    };
    const obstacles = {
      cylinders: [
        { center: [0.4, 0.5, 0.5] as [number, number, number], radius: 0.15, axis: "z" as const, length: 1.0 },
      ],
    };
    const grid = LbmVoxelizer.voxelize(cfg, obstacles);
    cfg.deltaWall = LbmVoxelizer.computeWallDistances(cfg, obstacles, grid);

    const origWasm = getDefaultWasmExports();
    assert.ok(
      origWasm && typeof (origWasm as { lbm_d3q19_step_f32_ext?: unknown }).lbm_d3q19_step_f32_ext === "function",
      "Expected rebuilt WASM runtime exporting lbm_d3q19_step_f32_ext",
    );

    const wasmRunner = new WebGPULbmRunner(cfg, grid);
    const wasmRes = wasmRunner.step(15);

    let tsRes;
    const tsRunner = new WebGPULbmRunner(cfg, grid);
    setCachedWasmExports(null);
    try {
      // Prevent lazy reload inside step() by stubbing empty exports without lbm_d3q19_step_f32
      setCachedWasmExports({ memory: origWasm.memory });
      tsRes = tsRunner.step(15);
    } finally {
      setCachedWasmExports(origWasm);
    }

    let maxVelDiff = 0;
    let maxRhoDiff = 0;
    for (let i = 0; i < wasmRunner.totalCells; i++) {
      const dv = Math.max(
        Math.abs(wasmRunner.vx[i]! - tsRunner.vx[i]!),
        Math.abs(wasmRunner.vy[i]! - tsRunner.vy[i]!),
        Math.abs(wasmRunner.vz[i]! - tsRunner.vz[i]!),
      );
      const dr = Math.abs(wasmRunner.rho[i]! - tsRunner.rho[i]!);
      if (dv > maxVelDiff) maxVelDiff = dv;
      if (dr > maxRhoDiff) maxRhoDiff = dr;
    }

    assert.ok(maxVelDiff < 1e-4, `WASM-vs-TS velocity mismatch: ${maxVelDiff}`);
    assert.ok(maxRhoDiff < 1e-5, `WASM-vs-TS density mismatch: ${maxRhoDiff}`);
    assert.ok(
      Math.abs(wasmRes.aerodynamicForceN[0] - tsRes.aerodynamicForceN[0]) < 1e-4,
      `WASM-vs-TS drag mismatch: ${wasmRes.aerodynamicForceN[0]} vs ${tsRes.aerodynamicForceN[0]}`,
    );
  });

  it("supports specular free-slip and periodic domain boundary modes when solidWalls flags are false", () => {
    const uIn = 2.0;
    const baseCfg: LbmGridConfig = {
      nx: 12,
      ny: 8,
      nz: 6,
      dx: 0.005,
      dt: 5e-5,
      tau: 0.7,
      density: 1.225,
      inletVelocity: [uIn, 0, 0],
    };
    const openGrid = LbmVoxelizer.voxelize(baseCfg, {
      solidWalls: { minY: false, maxY: false, minZ: false, maxZ: false },
    });

    const freeSlipRunner = new WebGPULbmRunner({ ...baseCfg, boundaryMode: "free-slip" }, openGrid);
    freeSlipRunner.step(20);

    const periodicRunner = new WebGPULbmRunner(
      { ...baseCfg, boundaryMode: { y: "periodic", z: "periodic" } },
      openGrid,
    );
    periodicRunner.step(20);

    // Neither free-slip nor periodic should introduce wall retardation on boundary cells
    for (let z = 0; z < baseCfg.nz; z++) {
      for (let y = 0; y < baseCfg.ny; y++) {
        const idx = 6 + y * baseCfg.nx + z * baseCfg.nx * baseCfg.ny;
        assert.ok(
          Math.abs(freeSlipRunner.vx[idx]! - uIn) < 1e-3,
          `Free-slip boundary altered plug velocity at (${y},${z}): ${freeSlipRunner.vx[idx]}`,
        );
        assert.ok(
          Math.abs(periodicRunner.vx[idx]! - uIn) < 1e-3,
          `Periodic boundary altered plug velocity at (${y},${z}): ${periodicRunner.vx[idx]}`,
        );
      }
    }
  });

  it("applies Guo (2002) Boussinesq buoyancy, configurable cp, and zero-gradient PressureOutlet", () => {
    const cfg: LbmGridConfig = {
      nx: 16,
      ny: 14,
      nz: 5,
      dx: 0.005,
      dt: 1e-4,
      tau: 0.7,
      density: 1.225,
      inletVelocity: [0.0, 0.0, 0.0],
      thermal: {
        enabled: true,
        prandtl: 0.71,
        ambientTempK: 300.0,
        wallTempK: 360.0,
        thermalExpansionBeta: 3.3e-3,
        gravity: [0.0, -9.81, 0.0],
        specificHeatCp: 2010.0,
      },
    };
    const obstacles = {
      boxes: [{ min: [0.4, 0.2, 0.0], max: [0.6, 0.35, 1.0] }],
    };
    const grid = LbmVoxelizer.voxelize(cfg, obstacles);
    const buoyantRunner = new WebGPULbmRunner(cfg, grid);
    buoyantRunner.step(30);

    let maxUpwardVy = 0;
    for (let i = 0; i < buoyantRunner.totalCells; i++) {
      if (buoyantRunner.vy[i]! > maxUpwardVy) maxUpwardVy = buoyantRunner.vy[i]!;
    }
    assert.ok(maxUpwardVy > 1e-4, `Expected upward Boussinesq buoyancy flow vy > 0, got ${maxUpwardVy}`);

    // Configurable cp check with Neumann heatFluxW: doubling cp halves wall heatFluxDeltaT
    const hfCfgLowCp: LbmGridConfig = {
      ...cfg,
      inletVelocity: [1.0, 0.0, 0.0],
      thermal: { enabled: true, ambientTempK: 300.0, heatFluxW: 5000.0, cp: 500.0 },
    };
    const hfCfgHighCp: LbmGridConfig = {
      ...hfCfgLowCp,
      thermal: { enabled: true, ambientTempK: 300.0, heatFluxW: 5000.0, cp: 2000.0 },
    };
    const rLow = new WebGPULbmRunner(hfCfgLowCp, grid).step(20);
    const rHigh = new WebGPULbmRunner(hfCfgHighCp, grid).step(20);
    assert.ok(
      (rLow.meanWallTemperatureK ?? 300) > (rHigh.meanWallTemperatureK ?? 300),
      `Lower cp should produce higher wall temperature rise: ${rLow.meanWallTemperatureK} vs ${rHigh.meanWallTemperatureK}`,
    );

    // Zero-gradient PressureOutlet check: outlet temperature advects above ambient when hot fluid reaches x = nx - 1
    const outCfg: LbmGridConfig = {
      nx: 12,
      ny: 7,
      nz: 3,
      dx: 0.005,
      dt: 1e-4,
      tau: 0.7,
      density: 1.225,
      inletVelocity: [4.0, 0.0, 0.0],
      thermal: { enabled: true, ambientTempK: 300.0, wallTempK: 400.0 },
    };
    const outObs = { boxes: [{ min: [0.2, 0.35, 0.0], max: [0.45, 0.65, 1.0] }] };
    const outGrid = LbmVoxelizer.voxelize(outCfg, outObs);
    const outRunner = new WebGPULbmRunner(outCfg, outGrid);
    outRunner.step(150);
    const outMidIdx = outCfg.nx - 1 + 3 * outCfg.nx + 1 * outCfg.nx * outCfg.ny;
    assert.ok(
      outRunner.arena.temperature![outMidIdx]! > 320.0,
      `Expected PressureOutlet zero-gradient to allow heated plume exit (>320 K), got ${outRunner.arena.temperature![outMidIdx]}`,
    );
  });

  it("propagates curvedBoundary/deltaWall and performs temporal interpolation in OctreeLbmRunner", () => {
    const cfg: LbmGridConfig = {
      nx: 24,
      ny: 14,
      nz: 10,
      dx: 0.005,
      dt: 5e-5,
      tau: 0.65,
      density: 1.225,
      inletVelocity: [1.5, 0.0, 0.0],
      curvedBoundary: true,
    };
    const obstacles = {
      cylinders: [
        { center: [0.4, 0.5, 0.5] as [number, number, number], radius: 0.15, axis: "z" as const, length: 1.0 },
      ],
    };
    const grid = LbmVoxelizer.voxelize(cfg, obstacles);
    cfg.deltaWall = LbmVoxelizer.computeWallDistances(cfg, obstacles, grid);

    const octree = new OctreeLbmRunner(cfg, grid, { refineFraction: 0.15 });
    assert.ok(octree.patches.length > 0);
    const patch = octree.patches[0]!;
    assert.strictEqual(patch.config.curvedBoundary, true);
    assert.ok(patch.config.deltaWall instanceof Float32Array);

    let nonDefaultFineDeltas = 0;
    for (let i = 0; i < patch.config.deltaWall!.length; i++) {
      if (Math.abs(patch.config.deltaWall![i]! - 0.5) > 1e-4) nonDefaultFineDeltas++;
    }
    assert.ok(nonDefaultFineDeltas > 0, "Expected propagated fine deltaWall fractions != 0.5");

    const res = octree.step(10);
    assert.ok(res.massConservationError < 0.01);
    assert.ok(Number.isFinite(res.aerodynamicForceN[0]) && res.aerodynamicForceN[0] > 0);
    octree.destroy();
  });

  it("records tauClamped, targetRe, and effectiveRe in loadCfgToLbm", () => {
    const lowViscCfg = `
MATH_PROBLEM= NAVIER_STOKES
FREESTREAM_VELOCITY= ( 20.0, 0.0, 0.0 )
FREESTREAM_DENSITY= 1.225
FREESTREAM_VISCOSITY= 1.8e-5
`;
    const clamped = loadCfgToLbm(lowViscCfg, { nx: 64, ny: 32, nz: 32, domainSizeMeters: [1.0, 0.5, 0.5] });
    assert.strictEqual(clamped.tauClamped, true);
    assert.strictEqual(clamped.tau, 0.505);
    assert.ok(clamped.targetRe !== undefined && clamped.effectiveRe !== undefined);
    assert.ok(
      clamped.effectiveRe! < clamped.targetRe!,
      `Expected effectiveRe (${clamped.effectiveRe}) < targetRe (${clamped.targetRe}) when tau hits floor`,
    );

    const highViscCfg = `
MATH_PROBLEM= NAVIER_STOKES
FREESTREAM_VELOCITY= ( 1.0, 0.0, 0.0 )
FREESTREAM_DENSITY= 1.0
FREESTREAM_VISCOSITY= 0.01
`;
    const unclamped = loadCfgToLbm(highViscCfg, { nx: 20, ny: 10, nz: 10, domainSizeMeters: [1.0, 0.5, 0.5] });
    assert.strictEqual(unclamped.tauClamped, false);
    assert.ok(
      Math.abs(unclamped.effectiveRe! - unclamped.targetRe!) / unclamped.targetRe! < 1e-9,
      `Expected effectiveRe == targetRe when unclamped: ${unclamped.effectiveRe} vs ${unclamped.targetRe}`,
    );
  });
});
