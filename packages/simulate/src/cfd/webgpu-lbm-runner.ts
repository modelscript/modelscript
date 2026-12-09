// SPDX-License-Identifier: AGPL-3.0-or-later

import { getDefaultWasmExports } from "@modelscript/runtime";
import {
  CfdFieldArena,
  D3Q19_CX as CX,
  D3Q19_CY as CY,
  D3Q19_CZ as CZ,
  D3Q19_OPP as OPP,
  D3Q7_CX as TCX,
  D3Q7_CY as TCY,
  D3Q7_CZ as TCZ,
  D3Q7_OPP as TOPP,
  D3Q7_WEIGHTS as TW,
  D3Q19_WEIGHTS as W,
} from "./cfd-arena.js";
import {
  type LbmDomainBoundaryMode,
  type LbmGridConfig,
  type LbmStepOptions,
  type LbmStepResult,
  LbmCellType,
} from "./lbm-types.js";
import { LBM_D3Q19_WGSL, LBM_THERMAL_D3Q7_WGSL } from "./shaders/lbm-d3q19.wgsl.js";

const REFL_X = new Int32Array([0, 2, 1, 3, 4, 5, 6, 10, 9, 8, 7, 14, 13, 12, 11, 15, 16, 17, 18]);
const REFL_Y = new Int32Array([0, 1, 2, 4, 3, 5, 6, 9, 10, 7, 8, 11, 12, 13, 14, 18, 17, 16, 15]);
const REFL_Z = new Int32Array([0, 1, 2, 3, 4, 6, 5, 7, 8, 9, 10, 13, 14, 11, 12, 17, 18, 15, 16]);

function resolveBoundaryCode(mode?: LbmDomainBoundaryMode): number {
  if (mode === "periodic") return 1;
  if (mode === "no-slip") return 2;
  return 0; // "free-slip" default when boundary cells are Fluid
}

function resolveAxisBoundaryModes(boundaryMode: LbmGridConfig["boundaryMode"]): [number, number, number] {
  if (!boundaryMode) return [0, 0, 0];
  if (typeof boundaryMode === "string") {
    const code = resolveBoundaryCode(boundaryMode);
    return [code, code, code];
  }
  return [
    resolveBoundaryCode(boundaryMode.x),
    resolveBoundaryCode(boundaryMode.y),
    resolveBoundaryCode(boundaryMode.z),
  ];
}

/**
 * Solves Spalding's universal algebraic law-of-the-wall:
 *   y+ = u+ + exp(-kappa * B) * (exp(kappa * u+) - 1 - ku - (ku)^2/2 - (ku)^3/6)
 * for friction velocity u_tau via Newton-Raphson iterations.
 */
export function solveSpaldingUtau(uTan: number, yWall: number, nuPhys: number, kappa = 0.41, B = 5.2): number {
  const uMag = Math.abs(uTan);
  if (uMag < 1e-9 || yWall <= 0 || nuPhys <= 0) return 0;
  // Initial guess from viscous sublayer / log-law blend
  let uTau = Math.max(Math.sqrt((nuPhys * uMag) / yWall), uMag * 0.04);
  const expNegKB = Math.exp(-kappa * B);

  for (let iter = 0; iter < 5; iter++) {
    const uPlus = uMag / Math.max(1e-9, uTau);
    const yPlus = (uTau * yWall) / nuPhys;
    const ku = Math.min(25.0, kappa * uPlus);
    const expKu = Math.exp(ku);
    const poly = 1.0 + ku + 0.5 * ku * ku + (ku * ku * ku) / 6.0;
    const fVal = uPlus + expNegKB * (expKu - poly) - yPlus;

    // df / duPlus = 1 + kappa * exp(-kB) * (exp(ku) - 1 - ku - (ku)^2/2)
    const dfDuPlus = 1.0 + kappa * expNegKB * (expKu - (1.0 + ku + 0.5 * ku * ku));
    // duPlus / duTau = -uPlus / uTau; dyPlus / duTau = yWall / nuPhys
    const dfDuTau = dfDuPlus * (-uPlus / Math.max(1e-9, uTau)) - yWall / nuPhys;
    if (Math.abs(dfDuTau) < 1e-12) break;
    const next = uTau - fVal / dfDuTau;
    if (next > 1e-9 && Number.isFinite(next)) {
      uTau = next;
    } else {
      uTau *= 0.5;
    }
  }
  return uTau;
}

/**
 * Lattice Boltzmann D3Q19 Fluid Simulator.
 * Provides accelerated WebGPU execution with automatic high-speed CPU fallback,
 * backed by the zero-copy Structure-of-Arrays (SoA) CfdFieldArena.
 */
export class WebGPULbmRunner {
  public readonly config: LbmGridConfig;
  public readonly cellTypes: Uint8Array | Uint32Array;
  public readonly totalCells: number;
  public readonly arena: CfdFieldArena;

  // Direct references to macroscopic fields from arena
  public rho: Float32Array;
  public vx: Float32Array;
  public vy: Float32Array;
  public vz: Float32Array;
  public readonly yPlusField: Float32Array | undefined;

  // Scratch buffers for steady-state convergence monitoring
  private prevVx: Float32Array | undefined;
  private prevVy: Float32Array | undefined;
  private prevVz: Float32Array | undefined;

  // Moving wall boundary velocity for 2-way dynamic aeroelastic FSI
  public movingWallVelocity: [number, number, number] = [0, 0, 0];

  // Ping-pong distribution tracking
  private currentPing: boolean = true;

  // WebGPU compute resources
  private gpuDevice: GPUDevice | null = null;
  private gpuPipeline: GPUComputePipeline | null = null;
  private gpuUniformBuffer: GPUBuffer | null = null;
  private gpuCellTypesBuffer: GPUBuffer | null = null;
  private gpuPingBuffer: GPUBuffer | null = null;
  private gpuPongBuffer: GPUBuffer | null = null;
  private gpuMacroBuffer: GPUBuffer | null = null;
  private gpuDeltaWallBuffer: GPUBuffer | null = null;
  private gpuDragOutputBuffer: GPUBuffer | null = null;
  private gpuBindGroup0: GPUBindGroup | null = null;
  private gpuBindGroup1: GPUBindGroup | null = null;
  private gpuThermalPipeline: GPUComputePipeline | null = null;
  private gpuThermalUniformBuffer: GPUBuffer | null = null;
  private gpuGPingBuffer: GPUBuffer | null = null;
  private gpuGPongBuffer: GPUBuffer | null = null;
  private gpuTempBuffer: GPUBuffer | null = null;
  private gpuThermalBindGroup0: GPUBindGroup | null = null;
  private gpuThermalBindGroup1: GPUBindGroup | null = null;
  private gpuInitialized: boolean = false;
  private hasWarnedMaLat: boolean = false;

  public setMovingWallVelocity(vel: [number, number, number]): void {
    this.movingWallVelocity = [vel[0], vel[1], vel[2]];
  }

  constructor(config: LbmGridConfig, cellTypes: Uint8Array | Uint32Array, arena?: CfdFieldArena) {
    this.config = config;
    this.cellTypes = cellTypes;
    this.totalCells = config.nx * config.ny * config.nz;

    this.arena = arena ?? new CfdFieldArena(config, cellTypes, { scheme: "two-buffer" });

    this.rho = this.arena.rho;
    this.vx = this.arena.vx;
    this.vy = this.arena.vy;
    this.vz = this.arena.vz;
    if (config.turbulenceModel === "wmles") {
      this.yPlusField = new Float32Array(this.totalCells);
    }
  }

  /**
   * Attempts to initialize the WebGPU compute pipeline.
   * Returns true if successful, false if WebGPU is not supported in this runtime.
   */
  public async initWebGPU(): Promise<boolean> {
    if (this.gpuInitialized) {
      return true;
    }
    const nav =
      typeof globalThis !== "undefined"
        ? (globalThis as { navigator?: { gpu?: GPU | undefined } | undefined }).navigator
        : undefined;
    if (!nav?.gpu) {
      return false;
    }

    try {
      const adapter = await nav.gpu.requestAdapter({ powerPreference: "high-performance" });
      if (!adapter) return false;

      this.gpuDevice = await adapter.requestDevice();
      const device = this.gpuDevice;

      const shaderModule = device.createShaderModule({
        label: "LBM D3Q19 Compute Shader",
        code: LBM_D3Q19_WGSL,
      });

      this.gpuPipeline = device.createComputePipeline({
        label: "LBM Compute Pipeline",
        layout: "auto",
        compute: { module: shaderModule, entryPoint: "cs_lbm_step" },
      });

      const n = this.totalCells;
      const q = 19;
      const fBytes = n * q * 4;

      // 1. Uniform buffer (32 * 4 = 128 bytes, 16-byte aligned)
      const uniformBufferSize = 128;
      this.gpuUniformBuffer = device.createBuffer({
        label: "LBM Uniforms",
        size: uniformBufferSize,
        usage: 0x0040 | 0x0008, // UNIFORM | COPY_DST
      });

      // 2. Cell types storage buffer
      this.gpuCellTypesBuffer = device.createBuffer({
        label: "LBM Cell Types",
        size: n * 4,
        usage: 0x0080 | 0x0008, // STORAGE | COPY_DST
      });
      device.queue.writeBuffer(this.gpuCellTypesBuffer, 0, this.arena.cellTypes as Uint32Array<ArrayBuffer>);

      // 3. Ping & Pong distribution storage buffers
      this.gpuPingBuffer = device.createBuffer({
        label: "LBM Ping SoA",
        size: fBytes,
        usage: 0x0080 | 0x0008 | 0x0004, // STORAGE | COPY_DST | COPY_SRC
      });
      device.queue.writeBuffer(this.gpuPingBuffer, 0, this.arena.f0 as Float32Array<ArrayBuffer>);

      this.gpuPongBuffer = device.createBuffer({
        label: "LBM Pong SoA",
        size: fBytes,
        usage: 0x0080 | 0x0008 | 0x0004, // STORAGE | COPY_DST | COPY_SRC
      });
      if (this.arena.f1) {
        device.queue.writeBuffer(this.gpuPongBuffer, 0, this.arena.f1 as Float32Array<ArrayBuffer>);
      }

      // 4. Macro fields storage buffer [vx, vy, vz, rho]
      this.gpuMacroBuffer = device.createBuffer({
        label: "LBM Macro Fields",
        size: n * 4 * 4,
        usage: 0x0080 | 0x0004, // STORAGE | COPY_SRC
      });

      // 5. DeltaWall buffer (if present)
      const deltaBytes = Math.max(fBytes, 64);
      this.gpuDeltaWallBuffer = device.createBuffer({
        label: "LBM Delta Wall",
        size: deltaBytes,
        usage: 0x0080 | 0x0008, // STORAGE | COPY_DST
      });
      if (this.arena.deltaWall) {
        device.queue.writeBuffer(this.gpuDeltaWallBuffer, 0, this.arena.deltaWall as Float32Array<ArrayBuffer>);
      }

      // 6. Drag output & macroscopic reduction storage buffer (fixed-point atomic<i32> [Fx, Fy, Fz] * 1e6)
      this.gpuDragOutputBuffer = device.createBuffer({
        label: "LBM Drag Output",
        size: 32, // 8 * sizeof(i32)
        usage: 0x0080 | 0x0004 | 0x0008, // STORAGE | COPY_SRC | COPY_DST
      });

      // 7. Temperature storage buffer (always bound for Boussinesq buoyancy binding 7)
      this.gpuTempBuffer = device.createBuffer({
        label: "LBM Temperature Field",
        size: Math.max(n * 4, 64),
        usage: 0x0080 | 0x0004 | 0x0008, // STORAGE | COPY_SRC | COPY_DST
      });
      if (this.arena.temperature) {
        device.queue.writeBuffer(this.gpuTempBuffer, 0, this.arena.temperature as Float32Array<ArrayBuffer>);
      }

      // Create BindGroups for ping-pong swapping
      const layout = this.gpuPipeline.getBindGroupLayout(0);
      this.gpuBindGroup0 = device.createBindGroup({
        layout,
        entries: [
          { binding: 0, resource: { buffer: this.gpuUniformBuffer } },
          { binding: 1, resource: { buffer: this.gpuCellTypesBuffer } },
          { binding: 2, resource: { buffer: this.gpuPingBuffer } },
          { binding: 3, resource: { buffer: this.gpuPongBuffer } },
          { binding: 4, resource: { buffer: this.gpuMacroBuffer } },
          { binding: 5, resource: { buffer: this.gpuDragOutputBuffer } },
          { binding: 6, resource: { buffer: this.gpuDeltaWallBuffer } },
          { binding: 7, resource: { buffer: this.gpuTempBuffer } },
        ],
      });

      this.gpuBindGroup1 = device.createBindGroup({
        layout,
        entries: [
          { binding: 0, resource: { buffer: this.gpuUniformBuffer } },
          { binding: 1, resource: { buffer: this.gpuCellTypesBuffer } },
          { binding: 2, resource: { buffer: this.gpuPongBuffer } },
          { binding: 3, resource: { buffer: this.gpuPingBuffer } },
          { binding: 4, resource: { buffer: this.gpuMacroBuffer } },
          { binding: 5, resource: { buffer: this.gpuDragOutputBuffer } },
          { binding: 6, resource: { buffer: this.gpuDeltaWallBuffer } },
          { binding: 7, resource: { buffer: this.gpuTempBuffer } },
        ],
      });

      // 8. Optional Double-Distribution D3Q7 Thermal Compute Pipeline
      if (this.config.thermal?.enabled) {
        const thermalShaderModule = device.createShaderModule({
          label: "LBM Thermal D3Q7 Compute Shader",
          code: LBM_THERMAL_D3Q7_WGSL,
        });

        this.gpuThermalPipeline = device.createComputePipeline({
          label: "LBM Thermal D3Q7 Compute Pipeline",
          layout: "auto",
          compute: { module: thermalShaderModule, entryPoint: "cs_lbm_thermal_step" },
        });

        // ThermalUniforms: 16 * 4 = 64 bytes (16-byte aligned)
        this.gpuThermalUniformBuffer = device.createBuffer({
          label: "LBM Thermal Uniforms",
          size: 64,
          usage: 0x0040 | 0x0008, // UNIFORM | COPY_DST
        });

        const gBytes = n * 7 * 4;
        this.gpuGPingBuffer = device.createBuffer({
          label: "LBM Thermal G Ping SoA",
          size: gBytes,
          usage: 0x0080 | 0x0008 | 0x0004, // STORAGE | COPY_DST | COPY_SRC
        });
        if (this.arena.g0) {
          device.queue.writeBuffer(this.gpuGPingBuffer, 0, this.arena.g0 as Float32Array<ArrayBuffer>);
        }

        this.gpuGPongBuffer = device.createBuffer({
          label: "LBM Thermal G Pong SoA",
          size: gBytes,
          usage: 0x0080 | 0x0008 | 0x0004, // STORAGE | COPY_DST | COPY_SRC
        });
        if (this.arena.g1) {
          device.queue.writeBuffer(this.gpuGPongBuffer, 0, this.arena.g1 as Float32Array<ArrayBuffer>);
        } else if (this.arena.g0) {
          device.queue.writeBuffer(this.gpuGPongBuffer, 0, this.arena.g0 as Float32Array<ArrayBuffer>);
        }

        const thermalLayout = this.gpuThermalPipeline.getBindGroupLayout(0);
        this.gpuThermalBindGroup0 = device.createBindGroup({
          layout: thermalLayout,
          entries: [
            { binding: 0, resource: { buffer: this.gpuThermalUniformBuffer } },
            { binding: 1, resource: { buffer: this.gpuCellTypesBuffer } },
            { binding: 2, resource: { buffer: this.gpuMacroBuffer } },
            { binding: 3, resource: { buffer: this.gpuGPingBuffer } },
            { binding: 4, resource: { buffer: this.gpuGPongBuffer } },
            { binding: 5, resource: { buffer: this.gpuTempBuffer } },
          ],
        });

        this.gpuThermalBindGroup1 = device.createBindGroup({
          layout: thermalLayout,
          entries: [
            { binding: 0, resource: { buffer: this.gpuThermalUniformBuffer } },
            { binding: 1, resource: { buffer: this.gpuCellTypesBuffer } },
            { binding: 2, resource: { buffer: this.gpuMacroBuffer } },
            { binding: 3, resource: { buffer: this.gpuGPongBuffer } },
            { binding: 4, resource: { buffer: this.gpuGPingBuffer } },
            { binding: 5, resource: { buffer: this.gpuTempBuffer } },
          ],
        });
      }

      this.gpuInitialized = true;
      return true;
    } catch {
      this.destroy();
      return false;
    }
  }

  private validateStability(uInletX: number, uInletY: number, uInletZ: number): string[] {
    const warnings: string[] = [];
    const { tau, strictStability } = this.config;
    if (!Number.isFinite(tau) || tau <= 0.5005) {
      throw new Error(
        `LBM stability gating rejected tau=${tau}: relaxation time must be > 0.5005 to prevent BGK instability.`,
      );
    }
    const maLat = Math.hypot(uInletX, uInletY, uInletZ) * Math.sqrt(3.0);
    if (!Number.isFinite(maLat) || maLat >= 0.2) {
      const msg = `LBM lattice Mach number Ma_lat=${maLat.toFixed(4)} >= 0.2 compressibility/stability limit.`;
      if (strictStability) {
        throw new Error(`LBM stability gating rejected configuration: ${msg}`);
      }
      warnings.push(msg);
      if (!this.hasWarnedMaLat) {
        this.hasWarnedMaLat = true;
        console.warn(`[WebGPULbmRunner] ${msg}`);
      }
    }
    return warnings;
  }

  /**
   * Dispatches GPU compute passes for WebGPU execution.
   */
  public async stepGpu(numSteps: number = 1): Promise<LbmStepResult> {
    if (!this.gpuInitialized) {
      const ok = await this.initWebGPU();
      if (!ok) {
        return this.step(numSteps);
      }
    }

    const { nx, ny, nz, dx, dt, tau, density } = this.config;
    const inletV = this.config.inletVelocity ?? [1.0, 0, 0];
    this.validateStability(inletV[0] * (dt / dx), inletV[1] * (dt / dx), inletV[2] * (dt / dx));
    const cs = this.config.smagorinskyConstant ?? 0.14;
    const turbModel = this.config.turbulenceModel ?? "laminar";
    const useLES = turbModel === "smagorinsky_les" || turbModel === "dynamic_smagorinsky" || turbModel === "wmles";
    const useWMLES = turbModel === "wmles";
    const useRegularized = this.config.collisionOperator === "regularized";
    const kappa = this.config.wallModel?.kappa ?? 0.41;
    const lawOfWallB = this.config.wallModel?.lawOfWallB ?? 5.2;
    const [bcX, bcY, bcZ] = resolveAxisBoundaryModes(this.config.boundaryMode);
    const thermalCfg = this.config.thermal;
    const tAmbient = thermalCfg?.ambientTempK ?? 288.15;
    const buoyBeta = thermalCfg?.enabled ? (thermalCfg.thermalExpansionBeta ?? 0) : 0;
    const gravity = thermalCfg?.gravity ?? [0, -9.81, 0];
    const buoyScaleFactor = buoyBeta !== 0 ? (-buoyBeta * (dt * dt)) / dx : 0;
    const device = this.gpuDevice!;

    // Update uniform buffer (32 * 4 = 128 bytes, 16-byte aligned)
    const uniformData = new ArrayBuffer(128);
    const uViewU32 = new Uint32Array(uniformData);
    const uViewF32 = new Float32Array(uniformData);

    uViewU32[0] = nx;
    uViewU32[1] = ny;
    uViewU32[2] = nz;
    uViewU32[3] = this.totalCells;
    uViewF32[4] = tau;
    uViewF32[5] = 1.0 / tau;
    uViewF32[6] = dt;
    uViewF32[7] = dx;
    uViewF32[8] = inletV[0];
    uViewF32[9] = inletV[1];
    uViewF32[10] = inletV[2];
    uViewF32[11] = cs * cs;
    uViewU32[12] = useLES ? 1 : 0;
    uViewU32[13] = this.config.curvedBoundary !== false && this.arena.deltaWall ? 1 : 0;
    uViewF32[14] = density;
    uViewF32[15] = this.movingWallVelocity[0];
    uViewF32[16] = this.movingWallVelocity[1];
    uViewF32[17] = this.movingWallVelocity[2];
    uViewU32[18] = this.currentPing ? 0 : 1;
    uViewU32[19] = useRegularized ? 1 : 0;
    uViewU32[20] = useWMLES ? 1 : 0;
    uViewF32[21] = kappa;
    uViewF32[22] = lawOfWallB;
    uViewF32[23] = tAmbient;
    uViewF32[24] = gravity[0] * buoyScaleFactor;
    uViewF32[25] = gravity[1] * buoyScaleFactor;
    uViewF32[26] = gravity[2] * buoyScaleFactor;
    uViewU32[27] = buoyBeta !== 0 ? 1 : 0;
    uViewU32[28] = bcX;
    uViewU32[29] = bcY;
    uViewU32[30] = bcZ;
    uViewU32[31] = 0;

    device.queue.writeBuffer(this.gpuUniformBuffer!, 0, uniformData);

    const useThermalGpu =
      thermalCfg?.enabled === true &&
      this.gpuThermalPipeline !== null &&
      this.gpuThermalUniformBuffer !== null &&
      this.gpuThermalBindGroup0 !== null &&
      this.gpuThermalBindGroup1 !== null;

    if (useThermalGpu && thermalCfg) {
      const prandtl = Math.max(0.05, thermalCfg.prandtl ?? 0.71);
      const cp = Math.max(1e-3, thermalCfg.specificHeatCp ?? thermalCfg.cp ?? 1005.0);
      const tauT = Math.max(0.51, 0.5 + ((4.0 / 3.0) * Math.max(1e-4, tau - 0.5)) / prandtl);
      const omegaT = 1.0 / tauT;
      const hasWallTemp = thermalCfg.wallTempK !== undefined;
      const tWall = thermalCfg.wallTempK ?? tAmbient;
      const nuPhys = (1.0 / 3.0) * Math.max(1e-4, tau - 0.5) * ((dx * dx) / dt);
      const heatFluxDeltaT =
        !hasWallTemp && thermalCfg.heatFluxW !== undefined
          ? (thermalCfg.heatFluxW * dx) / Math.max(1e-3, density * cp * (nuPhys / prandtl))
          : 0.0;

      const thermalUniformData = new ArrayBuffer(64);
      const tViewU32 = new Uint32Array(thermalUniformData);
      const tViewF32 = new Float32Array(thermalUniformData);
      tViewU32[0] = nx;
      tViewU32[1] = ny;
      tViewU32[2] = nz;
      tViewU32[3] = this.totalCells;
      tViewF32[4] = omegaT;
      tViewF32[5] = dt;
      tViewF32[6] = dx;
      tViewF32[7] = tAmbient;
      tViewF32[8] = tWall;
      tViewF32[9] = heatFluxDeltaT;
      tViewU32[10] = !hasWallTemp && thermalCfg.heatFluxW !== undefined ? 1 : 0;
      tViewU32[11] = bcX;
      tViewU32[12] = bcY;
      tViewU32[13] = bcZ;
      tViewU32[14] = 0;
      tViewU32[15] = 0;

      device.queue.writeBuffer(this.gpuThermalUniformBuffer!, 0, thermalUniformData);
    }

    // Zero fixed-point atomic drag buffer before dispatch
    device.queue.writeBuffer(this.gpuDragOutputBuffer!, 0, new Int32Array(8));

    const workgroupsX = Math.ceil(nx / 8);
    const workgroupsY = Math.ceil(ny / 8);
    const workgroupsZ = Math.ceil(nz / 4);

    const macroBytes = this.totalCells * 4 * 4;
    const readbackMacro = device.createBuffer({
      label: "LBM Macro Readback",
      size: macroBytes,
      usage: 0x0001 | 0x0008, // MAP_READ | COPY_DST
    });

    const dragBytes = 32;
    const readbackDrag = device.createBuffer({
      label: "LBM Drag Readback",
      size: dragBytes,
      usage: 0x0001 | 0x0008, // MAP_READ | COPY_DST
    });

    const tempBytes = this.totalCells * 4;
    const readbackTemp =
      useThermalGpu && this.gpuTempBuffer && this.arena.temperature
        ? device.createBuffer({
            label: "LBM Temperature Readback",
            size: tempBytes,
            usage: 0x0001 | 0x0008, // MAP_READ | COPY_DST
          })
        : null;

    const commandEncoder = device.createCommandEncoder();
    const canClearPerStep = typeof commandEncoder.clearBuffer === "function";
    for (let s = 0; s < numSteps; s++) {
      if (canClearPerStep) {
        commandEncoder.clearBuffer(this.gpuDragOutputBuffer!, 0, dragBytes);
      }

      const pass = commandEncoder.beginComputePass();
      pass.setPipeline(this.gpuPipeline!);
      pass.setBindGroup(0, this.currentPing ? this.gpuBindGroup0! : this.gpuBindGroup1!);
      pass.dispatchWorkgroups(workgroupsX, workgroupsY, workgroupsZ);
      pass.end();

      if (useThermalGpu) {
        const thermalPass = commandEncoder.beginComputePass();
        thermalPass.setPipeline(this.gpuThermalPipeline!);
        thermalPass.setBindGroup(0, this.currentPing ? this.gpuThermalBindGroup0! : this.gpuThermalBindGroup1!);
        thermalPass.dispatchWorkgroups(workgroupsX, workgroupsY, workgroupsZ);
        thermalPass.end();
      }

      this.currentPing = !this.currentPing;
    }

    commandEncoder.copyBufferToBuffer(this.gpuMacroBuffer!, 0, readbackMacro, 0, macroBytes);
    commandEncoder.copyBufferToBuffer(this.gpuDragOutputBuffer!, 0, readbackDrag, 0, dragBytes);
    if (readbackTemp && this.gpuTempBuffer) {
      commandEncoder.copyBufferToBuffer(this.gpuTempBuffer, 0, readbackTemp, 0, tempBytes);
    }
    device.queue.submit([commandEncoder.finish()]);

    let gpuDragLat: [number, number, number] | null = null;

    // Read back macroFields [vx, vy, vz, rho], fixed-point atomic drag, and optional temperature from GPU
    try {
      await readbackMacro.mapAsync(0x0001); // GPUMapMode.READ
      const macroData = new Float32Array(readbackMacro.getMappedRange());
      for (let i = 0; i < this.totalCells; i++) {
        const base = i * 4;
        this.vx[i] = macroData[base] ?? 0;
        this.vy[i] = macroData[base + 1] ?? 0;
        this.vz[i] = macroData[base + 2] ?? 0;
        this.rho[i] = macroData[base + 3] ?? 1;
      }
      readbackMacro.unmap();

      await readbackDrag.mapAsync(0x0001);
      const dragI32 = new Int32Array(readbackDrag.getMappedRange());
      const dragDiv = canClearPerStep ? 1e6 : 1e6 * Math.max(1, numSteps);
      gpuDragLat = [(dragI32[0] ?? 0) / dragDiv, (dragI32[1] ?? 0) / dragDiv, (dragI32[2] ?? 0) / dragDiv];
      readbackDrag.unmap();

      if (readbackTemp && this.arena.temperature) {
        await readbackTemp.mapAsync(0x0001);
        const tempData = new Float32Array(readbackTemp.getMappedRange());
        this.arena.temperature.set(tempData);
        readbackTemp.unmap();
      }
    } finally {
      readbackMacro.destroy();
      readbackDrag.destroy();
      readbackTemp?.destroy();
    }

    const result = this.step(0); // compute summary metrics from updated macro fields
    if (numSteps > 0 && gpuDragLat) {
      const forceScale = density * (Math.pow(dx, 4) / Math.pow(dt, 2));
      result.aerodynamicForceN = [gpuDragLat[0] * forceScale, gpuDragLat[1] * forceScale, gpuDragLat[2] * forceScale];
    }
    return result;
  }

  private static wasmLbmBuffers?:
    | {
        wasm: {
          memory: WebAssembly.Memory;
          __new: (bytes: number, id: number) => number;
          __pin?: ((ptr: number) => void) | undefined;
          __unpin?: ((ptr: number) => void) | undefined;
          lbm_d3q19_step_f32: (
            nx: number,
            ny: number,
            nz: number,
            cellTypesPtr: number,
            isCellTypesU32: number,
            srcPtr: number,
            dstPtr: number,
            rhoPtr: number,
            vxPtr: number,
            vyPtr: number,
            vzPtr: number,
            deltaWallPtr: number,
            forceOutPtr: number,
            dt: number,
            dx: number,
            omega0: number,
            tau: number,
            uInletX: number,
            uInletY: number,
            uInletZ: number,
            useLES: number,
            CsSq: number,
            useCurved: number,
          ) => void;
          lbm_d3q19_step_f32_ext?: (
            nx: number,
            ny: number,
            nz: number,
            cellTypesPtr: number,
            isCellTypesU32: number,
            srcPtr: number,
            dstPtr: number,
            rhoPtr: number,
            vxPtr: number,
            vyPtr: number,
            vzPtr: number,
            deltaWallPtr: number,
            forceOutPtr: number,
            dt: number,
            dx: number,
            omega0: number,
            tau: number,
            uInletX: number,
            uInletY: number,
            uInletZ: number,
            useLES: number,
            CsSq: number,
            useCurved: number,
            bcX: number,
            bcY: number,
            bcZ: number,
            useBuoyancy: number,
            tempPtr: number,
            ambientTempK: number,
            buoyScaleX: number,
            buoyScaleY: number,
            buoyScaleZ: number,
          ) => void;
        };
        capTotalCells: number;
        owner: WebGPULbmRunner | null;
        cellTypesPtr: number;
        f0Ptr: number;
        f1Ptr: number;
        rhoPtr: number;
        vxPtr: number;
        vyPtr: number;
        vzPtr: number;
        deltaWallPtr: number;
        forceOutPtr: number;
        tempPtr: number;
      }
    | undefined;

  private ensureWasmBuffers(): typeof WebGPULbmRunner.wasmLbmBuffers {
    const totalCells = this.totalCells;
    const wasm = getDefaultWasmExports() as
      | {
          memory: WebAssembly.Memory;
          __new?: ((bytes: number, id: number) => number) | undefined;
          __pin?: ((ptr: number) => void) | undefined;
          __unpin?: ((ptr: number) => void) | undefined;
          lbm_d3q19_step_f32?:
            NonNullable<typeof WebGPULbmRunner.wasmLbmBuffers>["wasm"]["lbm_d3q19_step_f32"] | undefined;
          lbm_d3q19_step_f32_ext?:
            NonNullable<typeof WebGPULbmRunner.wasmLbmBuffers>["wasm"]["lbm_d3q19_step_f32_ext"] | undefined;
        }
      | null
      | undefined;

    if (!wasm || typeof wasm.lbm_d3q19_step_f32 !== "function" || typeof wasm.__new !== "function" || totalCells <= 0) {
      return undefined;
    }

    const validWasm = wasm as NonNullable<typeof WebGPULbmRunner.wasmLbmBuffers>["wasm"];
    const prev = WebGPULbmRunner.wasmLbmBuffers;

    const needRealloc = !prev || prev.wasm !== validWasm || prev.capTotalCells < totalCells;

    if (needRealloc) {
      if (prev && prev.wasm === validWasm && typeof validWasm.__unpin === "function") {
        validWasm.__unpin(prev.cellTypesPtr);
        validWasm.__unpin(prev.f0Ptr);
        validWasm.__unpin(prev.f1Ptr);
        validWasm.__unpin(prev.rhoPtr);
        validWasm.__unpin(prev.vxPtr);
        validWasm.__unpin(prev.vyPtr);
        validWasm.__unpin(prev.vzPtr);
        validWasm.__unpin(prev.deltaWallPtr);
        validWasm.__unpin(prev.forceOutPtr);
        validWasm.__unpin(prev.tempPtr);
      }

      const capTotalCells = prev && prev.wasm === validWasm ? Math.max(prev.capTotalCells, totalCells) : totalCells;
      const alloc = (bytes: number): number => {
        const ptr = validWasm.__new(bytes, 0);
        if (typeof validWasm.__pin === "function") validWasm.__pin(ptr);
        return ptr;
      };

      WebGPULbmRunner.wasmLbmBuffers = {
        wasm: validWasm,
        capTotalCells,
        owner: null,
        cellTypesPtr: alloc(capTotalCells * 4),
        f0Ptr: alloc(19 * capTotalCells * 4),
        f1Ptr: alloc(19 * capTotalCells * 4),
        rhoPtr: alloc(capTotalCells * 4),
        vxPtr: alloc(capTotalCells * 4),
        vyPtr: alloc(capTotalCells * 4),
        vzPtr: alloc(capTotalCells * 4),
        deltaWallPtr: alloc(19 * capTotalCells * 4),
        forceOutPtr: alloc(3 * 8),
        tempPtr: alloc(capTotalCells * 4),
      };
    }

    const bufs = WebGPULbmRunner.wasmLbmBuffers!;
    const memBuf = validWasm.memory.buffer;

    if (bufs.owner !== this) {
      const isU32 = this.cellTypes instanceof Uint32Array;
      if (isU32) {
        new Uint32Array(memBuf, bufs.cellTypesPtr, totalCells).set(this.cellTypes as Uint32Array);
      } else {
        new Uint8Array(memBuf, bufs.cellTypesPtr, totalCells).set(this.cellTypes as Uint8Array);
      }

      if (this.arena.deltaWall) {
        new Float32Array(memBuf, bufs.deltaWallPtr, 19 * totalCells).set(this.arena.deltaWall);
      }
      if (this.arena.temperature) {
        new Float32Array(memBuf, bufs.tempPtr, totalCells).set(this.arena.temperature);
      }

      new Float32Array(memBuf, bufs.f0Ptr, 19 * totalCells).set(this.arena.f0);
      const f1 = this.arena.f1 ?? this.arena.f0;
      new Float32Array(memBuf, bufs.f1Ptr, 19 * totalCells).set(f1);
      new Float32Array(memBuf, bufs.rhoPtr, totalCells).set(this.rho);
      new Float32Array(memBuf, bufs.vxPtr, totalCells).set(this.vx);
      new Float32Array(memBuf, bufs.vyPtr, totalCells).set(this.vy);
      new Float32Array(memBuf, bufs.vzPtr, totalCells).set(this.vz);

      bufs.owner = this;
    }

    return bufs;
  }

  private computeVelocityChangeL2(prevVx: Float32Array, prevVy: Float32Array, prevVz: Float32Array): number {
    let diffSq = 0.0;
    let normSq = 0.0;
    for (let i = 0; i < this.totalCells; i++) {
      const cType = this.cellTypes[i];
      if (cType === LbmCellType.ObstacleSolid || cType === LbmCellType.ChannelWall) {
        continue;
      }
      const vxi = this.vx[i]!;
      const vyi = this.vy[i]!;
      const vzi = this.vz[i]!;
      const dvx = vxi - prevVx[i]!;
      const dvy = vyi - prevVy[i]!;
      const dvz = vzi - prevVz[i]!;
      diffSq += dvx * dvx + dvy * dvy + dvz * dvz;
      normSq += vxi * vxi + vyi * vyi + vzi * vzi;
    }
    return Math.sqrt(diffSq) / Math.max(Math.sqrt(normSq), 1e-12);
  }

  /**
   * Steps the LBM simulation forward by numSteps iterations (or until steady-state convergence if options.convergenceTol is set).
   * Performs collision, streaming, Bouzidi curved boundary interpolation, and momentum-exchange force integration.
   */
  public step(numSteps: number = 1, options?: LbmStepOptions): LbmStepResult {
    const { nx, ny, nz, dx, dt, tau, density } = this.config;
    const inletV = this.config.inletVelocity ?? [1.0, 0, 0];
    const uInletX = inletV[0] * (dt / dx);
    const uInletY = inletV[1] * (dt / dx);
    const uInletZ = inletV[2] * (dt / dx);
    const stabilityWarnings = this.validateStability(uInletX, uInletY, uInletZ);

    const omega0 = 1.0 / tau;
    const turbModel = this.config.turbulenceModel ?? "laminar";
    const useLES = turbModel === "smagorinsky_les" || turbModel === "dynamic_smagorinsky" || turbModel === "wmles";
    const useDynamicLes = turbModel === "dynamic_smagorinsky";
    const useWmles = turbModel === "wmles";
    const useRegularized = this.config.collisionOperator === "regularized";
    const thermalCfg = this.config.thermal;
    const useThermal =
      thermalCfg?.enabled === true && this.arena.g0 !== undefined && this.arena.temperature !== undefined;
    const tAmbient = thermalCfg?.ambientTempK ?? 288.15;
    const buoyBeta = useThermal ? (thermalCfg?.thermalExpansionBeta ?? 0) : 0;
    const useBuoyancy = useThermal && buoyBeta !== 0;
    const gravity = thermalCfg?.gravity ?? [0, -9.81, 0];
    const buoyScaleFactor = useBuoyancy ? (-buoyBeta * (dt * dt)) / dx : 0.0;
    const buoyScaleX = gravity[0] * buoyScaleFactor;
    const buoyScaleY = gravity[1] * buoyScaleFactor;
    const buoyScaleZ = gravity[2] * buoyScaleFactor;

    const Cs = this.config.smagorinskyConstant ?? 0.14;
    const CsSq = Cs * Cs;
    const kappa = this.config.wallModel?.kappa ?? 0.41;
    const lawOfWallB = this.config.wallModel?.lawOfWallB ?? 5.2;
    const nuPhys = (1.0 / 3.0) * Math.max(1e-4, tau - 0.5) * ((dx * dx) / dt);
    const deltaWall = this.arena.deltaWall;
    const useCurved = this.config.curvedBoundary !== false && deltaWall !== undefined;
    const [bcX, bcY, bcZ] = resolveAxisBoundaryModes(this.config.boundaryMode);
    const hasCustomBoundaryMode = bcX !== 0 || bcY !== 0 || bcZ !== 0;

    let dragLatX = 0.0;
    let dragLatY = 0.0;
    let dragLatZ = 0.0;

    const totalCells = this.totalCells;
    const f0 = this.arena.f0;
    const f1 = this.arena.f1 ?? this.arena.f0;

    const hasAdvancedPhysics = useDynamicLes || useWmles || useRegularized || useThermal;

    const executeChunk = (stepsToRun: number): void => {
      const bufs = this.ensureWasmBuffers();
      const canUseWasmExt = bufs && typeof bufs.wasm.lbm_d3q19_step_f32_ext === "function";
      const canUseWasmBase = bufs && typeof bufs.wasm.lbm_d3q19_step_f32 === "function";
      if (
        !hasAdvancedPhysics &&
        bufs &&
        (canUseWasmExt || (!hasCustomBoundaryMode && canUseWasmBase)) &&
        stepsToRun > 0 &&
        this.movingWallVelocity[0] === 0 &&
        this.movingWallVelocity[1] === 0 &&
        this.movingWallVelocity[2] === 0
      ) {
        const isU32 = this.cellTypes instanceof Uint32Array ? 1 : 0;
        const dWallPtr = useCurved ? bufs.deltaWallPtr : 0;
        const memBuf = bufs.wasm.memory.buffer;
        const forceView = new Float64Array(memBuf, bufs.forceOutPtr, 3);
        new Float32Array(memBuf, this.currentPing ? bufs.f0Ptr : bufs.f1Ptr, totalCells * 19).set(
          this.currentPing ? f0 : f1,
        );

        for (let s = 0; s < stepsToRun; s++) {
          const srcPtr = this.currentPing ? bufs.f0Ptr : bufs.f1Ptr;
          const dstPtr = this.currentPing ? bufs.f1Ptr : bufs.f0Ptr;

          if (canUseWasmExt) {
            bufs.wasm.lbm_d3q19_step_f32_ext!(
              nx,
              ny,
              nz,
              bufs.cellTypesPtr,
              isU32,
              srcPtr,
              dstPtr,
              bufs.rhoPtr,
              bufs.vxPtr,
              bufs.vyPtr,
              bufs.vzPtr,
              dWallPtr,
              bufs.forceOutPtr,
              dt,
              dx,
              omega0,
              tau,
              uInletX,
              uInletY,
              uInletZ,
              useLES ? 1 : 0,
              CsSq,
              useCurved ? 1 : 0,
              bcX,
              bcY,
              bcZ,
              0,
              0,
              tAmbient,
              0.0,
              0.0,
              0.0,
            );
          } else {
            bufs.wasm.lbm_d3q19_step_f32(
              nx,
              ny,
              nz,
              bufs.cellTypesPtr,
              isU32,
              srcPtr,
              dstPtr,
              bufs.rhoPtr,
              bufs.vxPtr,
              bufs.vyPtr,
              bufs.vzPtr,
              dWallPtr,
              bufs.forceOutPtr,
              dt,
              dx,
              omega0,
              tau,
              uInletX,
              uInletY,
              uInletZ,
              useLES ? 1 : 0,
              CsSq,
              useCurved ? 1 : 0,
            );
          }

          dragLatX = forceView[0]!;
          dragLatY = forceView[1]!;
          dragLatZ = forceView[2]!;
          this.currentPing = !this.currentPing;
        }

        this.rho.set(new Float32Array(memBuf, bufs.rhoPtr, totalCells));
        this.vx.set(new Float32Array(memBuf, bufs.vxPtr, totalCells));
        this.vy.set(new Float32Array(memBuf, bufs.vyPtr, totalCells));
        this.vz.set(new Float32Array(memBuf, bufs.vzPtr, totalCells));
        f0.set(new Float32Array(memBuf, bufs.f0Ptr, totalCells * 19));
        if (f1 !== f0) {
          f1.set(new Float32Array(memBuf, bufs.f1Ptr, totalCells * 19));
        }
      } else {
        const feqs = new Float64Array(19);
        const fPost = new Float64Array(19);

        for (let step = 0; step < stepsToRun; step++) {
          const src = this.currentPing ? f0 : f1;
          const dst = this.currentPing ? f1 : f0;

          dragLatX = 0.0;
          dragLatY = 0.0;
          dragLatZ = 0.0;

          // Pass 1: Local macroscopic moment recovery & BGK / Smagorinsky LES collision (in-place in src)
          for (let z = 0; z < nz; z++) {
            for (let y = 0; y < ny; y++) {
              for (let x = 0; x < nx; x++) {
                const cellIdx = x + y * nx + z * nx * ny;
                const cType = this.cellTypes[cellIdx];

                if (cType === LbmCellType.ObstacleSolid || cType === LbmCellType.ChannelWall) {
                  continue;
                }

                // 1. Macroscopic variables: rho and u (canonical D3Q19 indexing)
                const f0 = src[0 * totalCells + cellIdx]!;
                const f1 = src[1 * totalCells + cellIdx]!;
                const f2 = src[2 * totalCells + cellIdx]!;
                const f3 = src[3 * totalCells + cellIdx]!;
                const f4 = src[4 * totalCells + cellIdx]!;
                const f5 = src[5 * totalCells + cellIdx]!;
                const f6 = src[6 * totalCells + cellIdx]!;
                const f7 = src[7 * totalCells + cellIdx]!;
                const f8 = src[8 * totalCells + cellIdx]!;
                const f9 = src[9 * totalCells + cellIdx]!;
                const f10 = src[10 * totalCells + cellIdx]!;
                const f11 = src[11 * totalCells + cellIdx]!;
                const f12 = src[12 * totalCells + cellIdx]!;
                const f13 = src[13 * totalCells + cellIdx]!;
                const f14 = src[14 * totalCells + cellIdx]!;
                const f15 = src[15 * totalCells + cellIdx]!;
                const f16 = src[16 * totalCells + cellIdx]!;
                const f17 = src[17 * totalCells + cellIdx]!;
                const f18 = src[18 * totalCells + cellIdx]!;

                let rho =
                  f0 + f1 + f2 + f3 + f4 + f5 + f6 + f7 + f8 + f9 + f10 + f11 + f12 + f13 + f14 + f15 + f16 + f17 + f18;
                let jx = f1 - f2 + (f7 - f8 + f9 - f10) + (f11 - f12 + f13 - f14);
                let jy = f3 - f4 + (f7 - f8 - f9 + f10) + (f15 - f16 + f17 - f18);
                let jz = f5 - f6 + (f11 - f12 - f13 + f14) + (f15 - f16 - f17 + f18);

                let fxForce = 0.0;
                let fyForce = 0.0;
                let fzForce = 0.0;

                // Prescribe Zou-He velocity inlet or constant-pressure outlet
                if (cType === LbmCellType.VelocityInlet) {
                  const aheadType = x + 1 < nx ? this.cellTypes[cellIdx + 1] : LbmCellType.Fluid;
                  if (aheadType === LbmCellType.ObstacleSolid || aheadType === LbmCellType.ChannelWall) {
                    rho = 1.0;
                  } else {
                    const rho0 = f0 + f3 + f4 + f5 + f6 + f15 + f16 + f17 + f18;
                    const rhoM = f2 + f8 + f10 + f12 + f14;
                    rho = (rho0 + 2.0 * rhoM) / Math.max(0.1, 1.0 - uInletX);
                  }
                  jx = rho * uInletX;
                  jy = rho * uInletY;
                  jz = rho * uInletZ;
                } else {
                  if (cType === LbmCellType.PressureOutlet) {
                    rho = 1.0;
                  }
                  if (useBuoyancy && this.arena.temperature) {
                    const dT = this.arena.temperature[cellIdx]! - tAmbient;
                    fxForce = rho * buoyScaleX * dT;
                    fyForce = rho * buoyScaleY * dT;
                    fzForce = rho * buoyScaleZ * dT;
                    jx += 0.5 * fxForce;
                    jy += 0.5 * fyForce;
                    jz += 0.5 * fzForce;
                  }
                }

                const invRho = rho > 1e-12 ? 1.0 / rho : 1e12;
                const ux = jx * invRho;
                const uy = jy * invRho;
                const uz = jz * invRho;

                this.rho[cellIdx] = rho;
                this.vx[cellIdx] = ux * (dx / dt);
                this.vy[cellIdx] = uy * (dx / dt);
                this.vz[cellIdx] = uz * (dx / dt);

                const uSq = ux * ux + uy * uy + uz * uz;
                const oneMinus15uSq = 1.0 - 1.5 * uSq;

                // 2. Vectorized Equilibrium Distribution (canonical D3Q19 indexing)
                feqs[0] = (1.0 / 3.0) * rho * oneMinus15uSq;

                const rhoOver18 = (1.0 / 18.0) * rho;
                const qx = 4.5 * ux * ux,
                  cx3 = 3.0 * ux;
                const qy = 4.5 * uy * uy,
                  cy3 = 3.0 * uy;
                const qz = 4.5 * uz * uz,
                  cz3 = 3.0 * uz;
                feqs[1] = rhoOver18 * (oneMinus15uSq + qx + cx3);
                feqs[2] = rhoOver18 * (oneMinus15uSq + qx - cx3);
                feqs[3] = rhoOver18 * (oneMinus15uSq + qy + cy3);
                feqs[4] = rhoOver18 * (oneMinus15uSq + qy - cy3);
                feqs[5] = rhoOver18 * (oneMinus15uSq + qz + cz3);
                feqs[6] = rhoOver18 * (oneMinus15uSq + qz - cz3);

                const rhoOver36 = (1.0 / 36.0) * rho;
                const u_xy_p = ux + uy,
                  u_xy_m = ux - uy;
                const u_xz_p = ux + uz,
                  u_xz_m = ux - uz;
                const u_yz_p = uy + uz,
                  u_yz_m = uy - uz;

                // 7:(1,1,0), 8:(-1,-1,0), 9:(1,-1,0), 10:(-1,1,0)
                feqs[7] = rhoOver36 * (oneMinus15uSq + 4.5 * u_xy_p * u_xy_p + 3.0 * u_xy_p);
                feqs[8] = rhoOver36 * (oneMinus15uSq + 4.5 * u_xy_p * u_xy_p - 3.0 * u_xy_p);
                feqs[9] = rhoOver36 * (oneMinus15uSq + 4.5 * u_xy_m * u_xy_m + 3.0 * u_xy_m);
                feqs[10] = rhoOver36 * (oneMinus15uSq + 4.5 * u_xy_m * u_xy_m - 3.0 * u_xy_m);

                // 11:(1,0,1), 12:(-1,0,-1), 13:(1,0,-1), 14:(-1,0,1)
                feqs[11] = rhoOver36 * (oneMinus15uSq + 4.5 * u_xz_p * u_xz_p + 3.0 * u_xz_p);
                feqs[12] = rhoOver36 * (oneMinus15uSq + 4.5 * u_xz_p * u_xz_p - 3.0 * u_xz_p);
                feqs[13] = rhoOver36 * (oneMinus15uSq + 4.5 * u_xz_m * u_xz_m + 3.0 * u_xz_m);
                feqs[14] = rhoOver36 * (oneMinus15uSq + 4.5 * u_xz_m * u_xz_m - 3.0 * u_xz_m);

                // 15:(0,1,1), 16:(0,-1,-1), 17:(0,1,-1), 18:(0,-1,1)
                feqs[15] = rhoOver36 * (oneMinus15uSq + 4.5 * u_yz_p * u_yz_p + 3.0 * u_yz_p);
                feqs[16] = rhoOver36 * (oneMinus15uSq + 4.5 * u_yz_p * u_yz_p - 3.0 * u_yz_p);
                feqs[17] = rhoOver36 * (oneMinus15uSq + 4.5 * u_yz_m * u_yz_m + 3.0 * u_yz_m);
                feqs[18] = rhoOver36 * (oneMinus15uSq + 4.5 * u_yz_m * u_yz_m - 3.0 * u_yz_m);

                let omegaLoc = omega0;
                let piXX = 0.0,
                  piYY = 0.0,
                  piZZ = 0.0,
                  piXY = 0.0,
                  piZX = 0.0,
                  piYZ = 0.0;

                if (useLES || useRegularized) {
                  const fneq1 = f1 - feqs[1]!;
                  const fneq2 = f2 - feqs[2]!;
                  const fneq3 = f3 - feqs[3]!;
                  const fneq4 = f4 - feqs[4]!;
                  const fneq5 = f5 - feqs[5]!;
                  const fneq6 = f6 - feqs[6]!;
                  const fneq7 = f7 - feqs[7]!;
                  const fneq8 = f8 - feqs[8]!;
                  const fneq9 = f9 - feqs[9]!;
                  const fneq10 = f10 - feqs[10]!;
                  const fneq11 = f11 - feqs[11]!;
                  const fneq12 = f12 - feqs[12]!;
                  const fneq13 = f13 - feqs[13]!;
                  const fneq14 = f14 - feqs[14]!;
                  const fneq15 = f15 - feqs[15]!;
                  const fneq16 = f16 - feqs[16]!;
                  const fneq17 = f17 - feqs[17]!;
                  const fneq18 = f18 - feqs[18]!;

                  piXX = fneq1 + fneq2 + (fneq7 + fneq8 + fneq9 + fneq10) + (fneq11 + fneq12 + fneq13 + fneq14);
                  piYY = fneq3 + fneq4 + (fneq7 + fneq8 + fneq9 + fneq10) + (fneq15 + fneq16 + fneq17 + fneq18);
                  piZZ = fneq5 + fneq6 + (fneq11 + fneq12 + fneq13 + fneq14) + (fneq15 + fneq16 + fneq17 + fneq18);
                  piXY = fneq7 + fneq8 - fneq9 - fneq10;
                  piZX = fneq11 + fneq12 - fneq13 - fneq14;
                  piYZ = fneq15 + fneq16 - fneq17 - fneq18;

                  if (useLES) {
                    const piMag = Math.sqrt(
                      2 * (piXX * piXX + piYY * piYY + piZZ * piZZ + 2 * (piXY * piXY + piYZ * piYZ + piZX * piZX)),
                    );
                    let effCsSq = CsSq;

                    // Check wall proximity for dynamic wall damping or WMLES Spalding shear model
                    let isWallAdjacent = false;
                    let minWallDelta = 0.5;
                    if (useDynamicLes || useWmles) {
                      for (let d = 1; d <= 6; d++) {
                        const wx = x + CX[d]!;
                        const wy = y + CY[d]!;
                        const wz = z + CZ[d]!;
                        if (wx >= 0 && wx < nx && wy >= 0 && wy < ny && wz >= 0 && wz < nz) {
                          const wt = this.cellTypes[wx + wy * nx + wz * nx * ny];
                          if (wt === LbmCellType.ObstacleSolid || wt === LbmCellType.ChannelWall) {
                            isWallAdjacent = true;
                            if (deltaWall) {
                              const dw = deltaWall[d * totalCells + cellIdx]!;
                              if (dw < minWallDelta) minWallDelta = dw;
                            }
                          }
                        }
                      }
                    }

                    let deltaTauWall = 0.0;
                    if (useWmles && isWallAdjacent) {
                      const uMagPhys = Math.hypot(this.vx[cellIdx]!, this.vy[cellIdx]!, this.vz[cellIdx]!);
                      const yWallPhys = Math.max(0.1, minWallDelta) * dx;
                      const uTau = solveSpaldingUtau(uMagPhys, yWallPhys, nuPhys, kappa, lawOfWallB);
                      const tauW = density * uTau * uTau;
                      if (this.arena.wallShearStress) {
                        this.arena.wallShearStress[cellIdx] = tauW;
                      }
                      if (this.yPlusField) {
                        this.yPlusField[cellIdx] = (uTau * yWallPhys) / Math.max(nuPhys, 1e-12);
                      }
                      // Equivalent turbulent wall viscosity nu_t,w = max(0, u_tau^2 / (U / y_w) - nu)
                      const nuWallEff = uMagPhys > 1e-6 ? (uTau * uTau * yWallPhys) / uMagPhys : nuPhys;
                      const nuTurbWall = Math.max(0.0, nuWallEff - nuPhys);
                      deltaTauWall = 3.0 * nuTurbWall * (dt / (dx * dx));
                    } else if (useDynamicLes && isWallAdjacent) {
                      // Van Driest near-wall damping reduces Cs near solid boundaries
                      effCsSq = CsSq * 0.25;
                    }

                    const tau0 = tau;
                    const deltaTauSgs =
                      0.5 *
                      (Math.sqrt(tau0 * tau0 + 18.0 * Math.SQRT2 * effCsSq * (piMag / Math.max(1e-6, rho))) - tau0);
                    omegaLoc = 1.0 / (tau0 + Math.max(deltaTauSgs, deltaTauWall));
                  }
                }

                const hasCellForce = useBuoyancy && cType !== LbmCellType.VelocityInlet;
                const forceCoeff = 1.0 - 0.5 * omegaLoc;

                // Store post-collision distributions in src
                if (useRegularized) {
                  const oneMinusOmega = 1.0 - omegaLoc;
                  for (let i = 0; i < 19; i++) {
                    const cxi = CX[i]!;
                    const cyi = CY[i]!;
                    const czi = CZ[i]!;
                    const qPi =
                      (cxi * cxi - 1.0 / 3.0) * piXX +
                      (cyi * cyi - 1.0 / 3.0) * piYY +
                      (czi * czi - 1.0 / 3.0) * piZZ +
                      2.0 * (cxi * cyi * piXY + cyi * czi * piYZ + czi * cxi * piZX);
                    const f1Reg = 4.5 * W[i]! * qPi;
                    let fPostVal = feqs[i]! + oneMinusOmega * f1Reg;
                    if (hasCellForce) {
                      const cu = cxi * ux + cyi * uy + czi * uz;
                      const si =
                        W[i]! *
                        ((3.0 * (cxi - ux) + 9.0 * cu * cxi) * fxForce +
                          (3.0 * (cyi - uy) + 9.0 * cu * cyi) * fyForce +
                          (3.0 * (czi - uz) + 9.0 * cu * czi) * fzForce);
                      fPostVal += forceCoeff * si;
                    }
                    src[i * totalCells + cellIdx] = fPostVal;
                  }
                } else {
                  const fVals = [f0, f1, f2, f3, f4, f5, f6, f7, f8, f9, f10, f11, f12, f13, f14, f15, f16, f17, f18];
                  for (let i = 0; i < 19; i++) {
                    const fi = fVals[i]!;
                    let fPostVal = fi - omegaLoc * (fi - feqs[i]!);
                    if (hasCellForce) {
                      const cxi = CX[i]!;
                      const cyi = CY[i]!;
                      const czi = CZ[i]!;
                      const cu = cxi * ux + cyi * uy + czi * uz;
                      const si =
                        W[i]! *
                        ((3.0 * (cxi - ux) + 9.0 * cu * cxi) * fxForce +
                          (3.0 * (cyi - uy) + 9.0 * cu * cyi) * fyForce +
                          (3.0 * (czi - uz) + 9.0 * cu * czi) * fzForce);
                      fPostVal += forceCoeff * si;
                    }
                    src[i * totalCells + cellIdx] = fPostVal;
                  }
                }
              }
            }
          }

          // Pass 2: Streaming, Bouzidi curved wall interpolation (using genuine post-collision src), and momentum exchange
          for (let z = 0; z < nz; z++) {
            for (let y = 0; y < ny; y++) {
              for (let x = 0; x < nx; x++) {
                const cellIdx = x + y * nx + z * nx * ny;
                const cType = this.cellTypes[cellIdx];

                if (cType === LbmCellType.ObstacleSolid || cType === LbmCellType.ChannelWall) {
                  continue;
                }

                const rho = this.rho[cellIdx]!;
                const ux = this.vx[cellIdx]! * (dt / dx);
                const uy = this.vy[cellIdx]! * (dt / dx);
                const uz = this.vz[cellIdx]! * (dt / dx);
                const uSq = ux * ux + uy * uy + uz * uz;

                for (let i = 0; i < 19; i++) {
                  fPost[i] = src[i * totalCells + cellIdx]!;
                }

                for (let i = 0; i < 19; i++) {
                  const nxCoord = x + CX[i]!;
                  const nyCoord = y + CY[i]!;
                  const nzCoord = z + CZ[i]!;

                  // Handle domain boundary wrap, specular free-slip, no-slip, inlet, or outlet
                  if (nxCoord < 0 || nxCoord >= nx || nyCoord < 0 || nyCoord >= ny || nzCoord < 0 || nzCoord >= nz) {
                    const oppI = OPP[i]!;
                    if (nxCoord >= nx && cType === LbmCellType.PressureOutlet) {
                      const cuOpp = CX[oppI]! * ux + CY[oppI]! * uy + CZ[oppI]! * uz;
                      dst[oppI * totalCells + cellIdx] =
                        W[oppI]! * rho * (1.0 + 3.0 * cuOpp + 4.5 * cuOpp * cuOpp - 1.5 * uSq);
                    } else if (nxCoord < 0 && cType === LbmCellType.VelocityInlet) {
                      const uInSq = uInletX * uInletX + uInletY * uInletY + uInletZ * uInletZ;
                      const cuOpp = CX[oppI]! * uInletX + CY[oppI]! * uInletY + CZ[oppI]! * uInletZ;
                      dst[oppI * totalCells + cellIdx] =
                        W[oppI]! * rho * (1.0 + 3.0 * cuOpp + 4.5 * cuOpp * cuOpp - 1.5 * uInSq);
                    } else {
                      let tx = nxCoord;
                      let ty = nyCoord;
                      let tz = nzCoord;
                      let outDir = i;
                      let isNoSlip = false;

                      if (tx < 0 || tx >= nx) {
                        if (bcX === 1) {
                          tx = tx < 0 ? tx + nx : tx - nx;
                        } else if (bcX === 2) {
                          isNoSlip = true;
                        } else {
                          tx = x;
                          outDir = REFL_X[outDir]!;
                        }
                      }
                      if (!isNoSlip && (ty < 0 || ty >= ny)) {
                        if (bcY === 1) {
                          ty = ty < 0 ? ty + ny : ty - ny;
                        } else if (bcY === 2) {
                          isNoSlip = true;
                        } else {
                          ty = y;
                          outDir = REFL_Y[outDir]!;
                        }
                      }
                      if (!isNoSlip && (tz < 0 || tz >= nz)) {
                        if (bcZ === 1) {
                          tz = tz < 0 ? tz + nz : tz - nz;
                        } else if (bcZ === 2) {
                          isNoSlip = true;
                        } else {
                          tz = z;
                          outDir = REFL_Z[outDir]!;
                        }
                      }

                      if (isNoSlip) {
                        dst[oppI * totalCells + cellIdx] = fPost[i]!;
                      } else {
                        const tIdx = tx + ty * nx + tz * nx * ny;
                        const tType = this.cellTypes[tIdx];
                        if (tType === LbmCellType.ObstacleSolid || tType === LbmCellType.ChannelWall) {
                          let fRefl = fPost[i]!;
                          if (
                            tType === LbmCellType.ObstacleSolid &&
                            (this.movingWallVelocity[0] !== 0 ||
                              this.movingWallVelocity[1] !== 0 ||
                              this.movingWallVelocity[2] !== 0)
                          ) {
                            const uwx = this.movingWallVelocity[0] * (dt / dx);
                            const uwy = this.movingWallVelocity[1] * (dt / dx);
                            const uwz = this.movingWallVelocity[2] * (dt / dx);
                            const cuW = CX[i]! * uwx + CY[i]! * uwy + CZ[i]! * uwz;
                            fRefl -= 6.0 * W[i]! * rho * cuW;
                          }
                          dst[oppI * totalCells + cellIdx] = fRefl;
                          if (tType === LbmCellType.ObstacleSolid) {
                            const dP = fPost[i]! + fRefl;
                            dragLatX += dP * CX[i]!;
                            dragLatY += dP * CY[i]!;
                            dragLatZ += dP * CZ[i]!;
                          }
                        } else {
                          dst[outDir * totalCells + tIdx] = fPost[i]!;
                        }
                      }
                    }
                    continue;
                  }

                  const targetIdx = nxCoord + nyCoord * nx + nzCoord * nx * ny;
                  const targetType = this.cellTypes[targetIdx];

                  if (targetType === LbmCellType.ObstacleSolid || targetType === LbmCellType.ChannelWall) {
                    let fRefl = fPost[i]!;

                    // Bouzidi curved boundary interpolation using post-collision distributions from Pass 1
                    if (useCurved && targetType === LbmCellType.ObstacleSolid && deltaWall) {
                      const delta = deltaWall[i * totalCells + cellIdx]!;
                      if (delta < 0.5) {
                        const bx = x - CX[i]!;
                        const by = y - CY[i]!;
                        const bz = z - CZ[i]!;
                        if (bx >= 0 && bx < nx && by >= 0 && by < ny && bz >= 0 && bz < nz) {
                          const bIdx = bx + by * nx + bz * nx * ny;
                          if (
                            this.cellTypes[bIdx] !== LbmCellType.ObstacleSolid &&
                            this.cellTypes[bIdx] !== LbmCellType.ChannelWall
                          ) {
                            const fBPost = src[i * totalCells + bIdx]!;
                            fRefl = 2 * delta * fPost[i]! + (1 - 2 * delta) * fBPost;
                          } else {
                            fRefl = fPost[i]!;
                          }
                        } else {
                          fRefl = fPost[i]!;
                        }
                      } else {
                        const oppI = OPP[i]!;
                        fRefl = (1 / (2 * delta)) * fPost[i]! + ((2 * delta - 1) / (2 * delta)) * fPost[oppI]!;
                      }
                    }

                    // Moving wall momentum injection: deltaF = 6 * W[i] * rho * (c_i . u_wall_lattice)
                    if (
                      targetType === LbmCellType.ObstacleSolid &&
                      (this.movingWallVelocity[0] !== 0 ||
                        this.movingWallVelocity[1] !== 0 ||
                        this.movingWallVelocity[2] !== 0)
                    ) {
                      const uwx = this.movingWallVelocity[0] * (dt / dx);
                      const uwy = this.movingWallVelocity[1] * (dt / dx);
                      const uwz = this.movingWallVelocity[2] * (dt / dx);
                      const cuW = CX[i]! * uwx + CY[i]! * uwy + CZ[i]! * uwz;
                      const deltaF = 6.0 * W[i]! * rho * cuW;
                      fRefl -= deltaF;
                    }

                    dst[OPP[i]! * totalCells + cellIdx] = fRefl;

                    // Momentum exchange integration for aerodynamic drag on obstacle
                    if (targetType === LbmCellType.ObstacleSolid) {
                      const dP = fPost[i]! + fRefl;
                      dragLatX += dP * CX[i]!;
                      dragLatY += dP * CY[i]!;
                      dragLatZ += dP * CZ[i]!;
                    }
                  } else {
                    // Stream into neighbor fluid cell
                    dst[i * totalCells + targetIdx] = fPost[i]!;
                  }
                }
              }
            }
          }

          // Pass 3: Double-distribution D3Q7 Thermal Advection-Diffusion (when thermal.enabled)
          if (useThermal && thermalCfg && this.arena.g0 && this.arena.temperature) {
            const g0 = this.arena.g0;
            const g1 = this.arena.g1 ?? g0;
            const gSrc = this.currentPing ? g0 : g1;
            const gDst = this.currentPing ? g1 : g0;
            const tempArr = this.arena.temperature;
            const prandtl = Math.max(0.05, thermalCfg.prandtl ?? 0.71);
            const cp = Math.max(1e-3, thermalCfg.specificHeatCp ?? thermalCfg.cp ?? 1005.0);
            const tauT = Math.max(0.51, 0.5 + ((4.0 / 3.0) * Math.max(1e-4, tau - 0.5)) / prandtl);
            const omegaT = 1.0 / tauT;
            const hasWallTemp = thermalCfg.wallTempK !== undefined;
            const tWall = thermalCfg.wallTempK ?? tAmbient;
            // Thermal conductivity k = rho * cp * alpha; heatFluxDeltaT = q'' * dx / k
            const heatFluxDeltaT =
              !hasWallTemp && thermalCfg.heatFluxW !== undefined
                ? (thermalCfg.heatFluxW * dx) / Math.max(1e-3, density * cp * (nuPhys / prandtl))
                : 0.0;

            for (let z = 0; z < nz; z++) {
              for (let y = 0; y < ny; y++) {
                for (let x = 0; x < nx; x++) {
                  const cellIdx = x + y * nx + z * nx * ny;
                  const cType = this.cellTypes[cellIdx];
                  if (cType === LbmCellType.ObstacleSolid || cType === LbmCellType.ChannelWall) {
                    tempArr[cellIdx] = tWall;
                    continue;
                  }

                  const ux = this.vx[cellIdx]! * (dt / dx);
                  const uy = this.vy[cellIdx]! * (dt / dx);
                  const uz = this.vz[cellIdx]! * (dt / dx);

                  let T = 0.0;
                  const gIn = [0, 0, 0, 0, 0, 0, 0];
                  for (let q = 0; q < 7; q++) {
                    const sx = x - TCX[q]!;
                    const sy = y - TCY[q]!;
                    const sz = z - TCZ[q]!;
                    let pulled = 0.0;
                    if (sx >= nx && cType === LbmCellType.PressureOutlet) {
                      // Zero-gradient thermal boundary at PressureOutlet: match upstream (x - 1) incoming flux
                      const upX = x > 0 ? x - 1 : 0;
                      const upIdx = upX + y * nx + z * nx * ny;
                      const upType = this.cellTypes[upIdx];
                      pulled =
                        upType !== LbmCellType.ObstacleSolid && upType !== LbmCellType.ChannelWall
                          ? gSrc[q * totalCells + upIdx]!
                          : gSrc[q * totalCells + cellIdx]!;
                    } else if (sx < 0 && cType === LbmCellType.VelocityInlet) {
                      pulled = TW[q]! * tAmbient;
                    } else if (sx < 0 || sx >= nx || sy < 0 || sy >= ny || sz < 0 || sz >= nz) {
                      const wx = (sx < 0 || sx >= nx) && bcX === 1 ? (sx < 0 ? sx + nx : sx - nx) : sx;
                      const wy = (sy < 0 || sy >= ny) && bcY === 1 ? (sy < 0 ? sy + ny : sy - ny) : sy;
                      const wz = (sz < 0 || sz >= nz) && bcZ === 1 ? (sz < 0 ? sz + nz : sz - nz) : sz;
                      if (wx >= 0 && wx < nx && wy >= 0 && wy < ny && wz >= 0 && wz < nz) {
                        const upIdx = wx + wy * nx + wz * nx * ny;
                        const upType = this.cellTypes[upIdx];
                        if (upType === LbmCellType.ObstacleSolid || upType === LbmCellType.ChannelWall) {
                          pulled = gSrc[TOPP[q]! * totalCells + cellIdx]!;
                        } else {
                          pulled = gSrc[q * totalCells + upIdx]!;
                        }
                      } else {
                        pulled = gSrc[TOPP[q]! * totalCells + cellIdx]!;
                      }
                    } else {
                      const upIdx = sx + sy * nx + sz * nx * ny;
                      const upType = this.cellTypes[upIdx];
                      if (upType === LbmCellType.ObstacleSolid) {
                        const oppQ = TOPP[q]!;
                        if (hasWallTemp) {
                          pulled = 2.0 * TW[q]! * tWall - gSrc[oppQ * totalCells + cellIdx]!;
                        } else {
                          pulled = gSrc[oppQ * totalCells + cellIdx]! + TW[q]! * heatFluxDeltaT;
                        }
                      } else if (upType === LbmCellType.ChannelWall) {
                        pulled = gSrc[TOPP[q]! * totalCells + cellIdx]!;
                      } else {
                        pulled = gSrc[q * totalCells + upIdx]!;
                      }
                    }
                    gIn[q] = pulled;
                    T += pulled;
                  }

                  if (cType === LbmCellType.VelocityInlet) {
                    T = tAmbient;
                  }
                  tempArr[cellIdx] = T;

                  for (let q = 0; q < 7; q++) {
                    const cu = TCX[q]! * ux + TCY[q]! * uy + TCZ[q]! * uz;
                    const geq = TW[q]! * T * (1.0 + 4.0 * cu);
                    gDst[q * totalCells + cellIdx] = gIn[q]! - omegaT * (gIn[q]! - geq);
                  }
                }
              }
            }
          }

          this.currentPing = !this.currentPing;
        }
      }
    };

    const convergenceTol = options?.convergenceTol;
    let converged: boolean | undefined;
    let finalResidual: number | undefined;
    let stepsExecuted: number | undefined;

    if (convergenceTol !== undefined) {
      const checkInterval = Math.max(1, Math.floor(options?.checkInterval ?? 50));
      if (!this.prevVx || this.prevVx.length !== totalCells) {
        this.prevVx = new Float32Array(totalCells);
        this.prevVy = new Float32Array(totalCells);
        this.prevVz = new Float32Array(totalCells);
      }
      const prevVx = this.prevVx;
      const prevVy = this.prevVy!;
      const prevVz = this.prevVz!;
      stepsExecuted = 0;
      converged = false;

      while (stepsExecuted < numSteps) {
        prevVx.set(this.vx);
        prevVy.set(this.vy);
        prevVz.set(this.vz);
        const chunk = Math.min(checkInterval, numSteps - stepsExecuted);
        executeChunk(chunk);
        stepsExecuted += chunk;
        finalResidual = this.computeVelocityChangeL2(prevVx, prevVy, prevVz);
        if (!Number.isFinite(finalResidual)) {
          break;
        }
        if (finalResidual < convergenceTol) {
          converged = true;
          break;
        }
      }
    } else {
      executeChunk(numSteps);
    }

    // If numSteps === 0 (e.g. called after stepGpu macro readback), evaluate momentum exchange across obstacle links
    if (numSteps === 0) {
      const src = this.currentPing ? f0 : f1;
      for (let z = 0; z < nz; z++) {
        for (let y = 0; y < ny; y++) {
          for (let x = 0; x < nx; x++) {
            const cellIdx = x + y * nx + z * nx * ny;
            const cType = this.cellTypes[cellIdx];
            if (cType === LbmCellType.ObstacleSolid || cType === LbmCellType.ChannelWall) continue;
            const rho = this.rho[cellIdx] ?? 1.0;
            const ux = (this.vx[cellIdx] ?? 0) * (dt / dx);
            const uy = (this.vy[cellIdx] ?? 0) * (dt / dx);
            const uz = (this.vz[cellIdx] ?? 0) * (dt / dx);
            const uSq = ux * ux + uy * uy + uz * uz;
            for (let i = 1; i < 19; i++) {
              const nxCoord = x + CX[i]!;
              const nyCoord = y + CY[i]!;
              const nzCoord = z + CZ[i]!;
              if (nxCoord < 0 || nxCoord >= nx || nyCoord < 0 || nyCoord >= ny || nzCoord < 0 || nzCoord >= nz) {
                continue;
              }
              const targetIdx = nxCoord + nyCoord * nx + nzCoord * nx * ny;
              if (this.cellTypes[targetIdx] === LbmCellType.ObstacleSolid) {
                const fi = src[i * totalCells + cellIdx]!;
                const cu = CX[i]! * ux + CY[i]! * uy + CZ[i]! * uz;
                const feq = W[i]! * rho * (1.0 + 3.0 * cu + 4.5 * cu * cu - 1.5 * uSq);
                const fOut = fi > 0 ? fi - omega0 * (fi - feq) : feq;
                let fRefl = fOut;
                if (
                  this.movingWallVelocity[0] !== 0 ||
                  this.movingWallVelocity[1] !== 0 ||
                  this.movingWallVelocity[2] !== 0
                ) {
                  const uwx = this.movingWallVelocity[0] * (dt / dx);
                  const uwy = this.movingWallVelocity[1] * (dt / dx);
                  const uwz = this.movingWallVelocity[2] * (dt / dx);
                  const cuW = CX[i]! * uwx + CY[i]! * uwy + CZ[i]! * uwz;
                  fRefl -= 6.0 * W[i]! * rho * cuW;
                }
                const dP = fOut + fRefl;
                dragLatX += dP * CX[i]!;
                dragLatY += dP * CY[i]!;
                dragLatZ += dP * CZ[i]!;
              }
            }
          }
        }
      }
    }

    // Convert lattice force to physical Newtons: F_phys = F_lat * rho_phys * (dx^4 / dt^2)
    const forceScale = density * (Math.pow(dx, 4) / Math.pow(dt, 2));
    const fx = dragLatX * forceScale;
    const fy = dragLatY * forceScale;
    const fz = dragLatZ * forceScale;

    // Divergence detection (NaN / Inf / rho <= 0) and max velocity
    let maxVel = 0.0;
    let diverged = false;
    let divergenceReason: string | undefined;

    if (!Number.isFinite(fx) || !Number.isFinite(fy) || !Number.isFinite(fz)) {
      diverged = true;
      divergenceReason = `Non-finite aerodynamic force [${fx}, ${fy}, ${fz}]`;
    }

    for (let i = 0; i < this.totalCells; i++) {
      const cType = this.cellTypes[i];
      if (cType === LbmCellType.ObstacleSolid || cType === LbmCellType.ChannelWall) {
        continue;
      }
      const r = this.rho[i]!;
      const vxVal = this.vx[i]!;
      const vyVal = this.vy[i]!;
      const vzVal = this.vz[i]!;
      if (
        !Number.isFinite(r) ||
        r <= 0.0 ||
        !Number.isFinite(vxVal) ||
        !Number.isFinite(vyVal) ||
        !Number.isFinite(vzVal)
      ) {
        if (!diverged) {
          diverged = true;
          divergenceReason = `Cell ${i} diverged (rho=${r}, v=[${vxVal}, ${vyVal}, ${vzVal}])`;
        }
        continue;
      }
      const vMag = Math.hypot(vxVal, vyVal, vzVal);
      if (vMag > maxVel) maxVel = vMag;
    }

    if (diverged) {
      if (this.config.throwOnDivergence !== false) {
        throw new Error(`LBM simulation diverged: ${divergenceReason}`);
      }
      return {
        aerodynamicForceN: [fx, fy, fz],
        maxVelocity: Number.NaN,
        pressureDropPa: Number.NaN,
        diverged: true,
        divergenceReason,
        ...(converged !== undefined ? { converged } : {}),
        ...(finalResidual !== undefined ? { finalResidual } : {}),
        ...(stepsExecuted !== undefined ? { stepsExecuted } : {}),
        ...(stabilityWarnings.length > 0 ? { stabilityWarnings } : {}),
      };
    }

    // Cross-sectional inlet-to-outlet pressure drop: dP = (avgInletRho - avgOutletRho) * cs^2 * density * (dx/dt)^2
    let inletRhoSum = 0.0;
    let inletCount = 0;
    let outletRhoSum = 0.0;
    let outletCount = 0;
    for (let z = 0; z < nz; z++) {
      for (let y = 0; y < ny; y++) {
        const inIdx = 0 + y * nx + z * nx * ny;
        if (this.cellTypes[inIdx] !== LbmCellType.ObstacleSolid && this.cellTypes[inIdx] !== LbmCellType.ChannelWall) {
          inletRhoSum += this.rho[inIdx]!;
          inletCount++;
        }
        const outIdx = nx - 1 + y * nx + z * nx * ny;
        if (
          this.cellTypes[outIdx] !== LbmCellType.ObstacleSolid &&
          this.cellTypes[outIdx] !== LbmCellType.ChannelWall
        ) {
          outletRhoSum += this.rho[outIdx]!;
          outletCount++;
        }
      }
    }
    const avgInletRho = inletCount > 0 ? inletRhoSum / inletCount : this.rho[0]!;
    const avgOutletRho = outletCount > 0 ? outletRhoSum / outletCount : this.rho[nx - 1]!;

    const csSq = 1.0 / 3.0;
    const pressScale = csSq * density * Math.pow(dx / dt, 2);
    const pDrop = (avgInletRho - avgOutletRho) * pressScale;

    let meanWallTemperatureK: number | undefined;
    if (useThermal && this.arena.temperature) {
      let tSum = 0.0;
      let tCount = 0;
      for (let z = 1; z < nz - 1; z++) {
        for (let y = 1; y < ny - 1; y++) {
          for (let x = 1; x < nx - 1; x++) {
            const idx = x + y * nx + z * nx * ny;
            if (this.cellTypes[idx] !== LbmCellType.Fluid) continue;
            if (
              this.cellTypes[idx + 1] === LbmCellType.ObstacleSolid ||
              this.cellTypes[idx - 1] === LbmCellType.ObstacleSolid ||
              this.cellTypes[idx + nx] === LbmCellType.ObstacleSolid ||
              this.cellTypes[idx - nx] === LbmCellType.ObstacleSolid ||
              this.cellTypes[idx + nx * ny] === LbmCellType.ObstacleSolid ||
              this.cellTypes[idx - nx * ny] === LbmCellType.ObstacleSolid
            ) {
              tSum += this.arena.temperature[idx]!;
              tCount++;
            }
          }
        }
      }
      if (tCount > 0) meanWallTemperatureK = tSum / tCount;
    }

    let meanWallShearPa: number | undefined;
    if (useWmles && this.arena.wallShearStress) {
      let sSum = 0.0;
      let sCount = 0;
      for (let i = 0; i < totalCells; i++) {
        const sw = this.arena.wallShearStress[i]!;
        if (sw > 0) {
          sSum += sw;
          sCount++;
        }
      }
      if (sCount > 0) meanWallShearPa = sSum / sCount;
    }

    let minYPlus: number | undefined;
    let maxYPlus: number | undefined;
    let meanYPlus: number | undefined;
    if (useWmles && this.yPlusField) {
      let ySum = 0.0;
      let yMin = Number.POSITIVE_INFINITY;
      let yMax = 0.0;
      let yCount = 0;
      for (let i = 0; i < totalCells; i++) {
        const yp = this.yPlusField[i]!;
        if (yp > 0) {
          ySum += yp;
          if (yp < yMin) yMin = yp;
          if (yp > yMax) yMax = yp;
          yCount++;
        }
      }
      if (yCount > 0) {
        minYPlus = yMin;
        maxYPlus = yMax;
        meanYPlus = ySum / yCount;
      }
    }

    return {
      aerodynamicForceN: [fx, fy, fz],
      maxVelocity: maxVel,
      pressureDropPa: pDrop,
      ...(meanWallTemperatureK !== undefined ? { meanWallTemperatureK } : {}),
      ...(meanWallShearPa !== undefined ? { meanWallShearPa } : {}),
      ...(minYPlus !== undefined ? { minYPlus } : {}),
      ...(maxYPlus !== undefined ? { maxYPlus } : {}),
      ...(meanYPlus !== undefined ? { meanYPlus } : {}),
      ...(converged !== undefined ? { converged } : {}),
      ...(finalResidual !== undefined ? { finalResidual } : {}),
      ...(stepsExecuted !== undefined ? { stepsExecuted } : {}),
      ...(stabilityWarnings.length > 0 ? { stabilityWarnings } : {}),
    };
  }

  /**
   * Releases all allocated WebGPU storage/uniform buffers and destroys the GPU device.
   */
  public destroy(): void {
    this.gpuUniformBuffer?.destroy?.();
    this.gpuCellTypesBuffer?.destroy?.();
    this.gpuPingBuffer?.destroy?.();
    this.gpuPongBuffer?.destroy?.();
    this.gpuMacroBuffer?.destroy?.();
    this.gpuDeltaWallBuffer?.destroy?.();
    this.gpuDragOutputBuffer?.destroy?.();
    this.gpuThermalUniformBuffer?.destroy?.();
    this.gpuGPingBuffer?.destroy?.();
    this.gpuGPongBuffer?.destroy?.();
    this.gpuTempBuffer?.destroy?.();
    this.gpuDevice?.destroy?.();
    this.gpuUniformBuffer = null;
    this.gpuCellTypesBuffer = null;
    this.gpuPingBuffer = null;
    this.gpuPongBuffer = null;
    this.gpuMacroBuffer = null;
    this.gpuDeltaWallBuffer = null;
    this.gpuDragOutputBuffer = null;
    this.gpuBindGroup0 = null;
    this.gpuBindGroup1 = null;
    this.gpuPipeline = null;
    this.gpuThermalUniformBuffer = null;
    this.gpuGPingBuffer = null;
    this.gpuGPongBuffer = null;
    this.gpuTempBuffer = null;
    this.gpuThermalBindGroup0 = null;
    this.gpuThermalBindGroup1 = null;
    this.gpuThermalPipeline = null;
    this.gpuDevice = null;
    this.gpuInitialized = false;
  }
}
