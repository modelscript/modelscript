// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * NIST Unit Manufacturing Process (UMP / ASTM E3012) to CFD Thermal-Fluid Bridge.
 *
 * Projects an as-machined pocket heightfield mesh and ASTM E3012 UMP evaluation
 * into a thermal-fluid SU2 boundary/heat-flux case deck with coolant jet inlet,
 * cutting-zone heat flux `Q_cut = heatPartitionRatio * P_cut`, pocket cavity
 * bounding volume, convective heat transfer coefficient, and nozzle reachability.
 */

/**
 * Structural match for `@modelscript/cad`'s `HeightfieldMeshExport` without coupling packages.
 */
export interface HeightfieldMeshExport {
  readonly vertices: Float32Array;
  readonly indices: Uint32Array;
  readonly normals: Float32Array;
  readonly vertexCount: number;
  readonly triangleCount: number;
}

/**
 * Structural match for `@modelscript/cad`'s `AstmE3012UmpResult` without coupling packages.
 */
export interface AstmE3012UmpLike {
  readonly standard?: string | undefined;
  readonly programName?: string | undefined;
  readonly format?: string | undefined;
  readonly material: {
    readonly id: string;
    readonly name: string;
    readonly densityKgPerM3: number;
    readonly specificCuttingEnergyJPerMm3: number;
  };
  readonly inputs?:
    | {
        readonly stockVolumeMm3: number;
        readonly stockMassKg: number;
        readonly coolantVolumeL?: number | undefined;
      }
    | undefined;
  readonly transformations: {
    readonly peakMrrCm3Min: number;
    readonly avgMrrCm3Min: number;
    readonly peakCuttingPowerKw: number;
    readonly peakCuttingForceN: number;
    readonly peakSpindleTorqueNm: number;
  };
  readonly outputs?:
    | {
        readonly cycleTimeSec?: number | undefined;
        readonly cuttingTimeSec?: number | undefined;
        readonly swarfVolumeMm3?: number | undefined;
        readonly removedVolumePct?: number | undefined;
      }
    | undefined;
  readonly operations?:
    | readonly {
        readonly opLabel: string;
        readonly toolId: number;
        readonly toolDiameterMm: number;
        readonly peakCuttingForceN: number;
        readonly peakSpindleTorqueNm: number;
      }[]
    | undefined;
  readonly telemetry?:
    | readonly {
        readonly time: number;
        readonly stepIndex: number;
        readonly x_mm: number;
        readonly y_mm: number;
        readonly z_mm: number;
        readonly feedrate_mm_min: number;
        readonly spindle_rpm: number;
        readonly mrr_cm3_min: number;
        readonly cutting_power_kW: number;
        readonly removed_volume_pct: number;
      }[]
    | undefined;
}

export type UmpCoolantMode = "flood" | "mql" | "dry";

export interface UmpCfdBridgeOptions {
  /** Coolant nozzle jet velocity in m/s (defaults by coolantMode: flood=12, mql=35, dry=1.5). */
  nozzleVelocityMS?: number | undefined;
  /** Coolant jet temperature in Kelvin (default: 293.15 K). */
  coolantTempK?: number | undefined;
  /** Ambient stock temperature in Kelvin (default: 298.15 K). */
  ambientTempK?: number | undefined;
  /** Fraction of cutting power entering the cutting zone in [0, 1] (default: 0.55). */
  heatPartitionRatio?: number | undefined;
  /** Cooling regime: flood emulsion, minimum-quantity lubrication (MQL), or dry air (default: "flood"). */
  coolantMode?: UmpCoolantMode | undefined;
}

export interface UmpCfdMetrics {
  readonly pocketDepthMm: number;
  readonly nozzleReachabilityScore: number;
  readonly peakCuttingZoneTempK: number;
  readonly convectiveHeatTransferCoeffWPerM2K: number;
  readonly heatFluxWPerM2: number;
  readonly coolantMode: UmpCoolantMode;
}

export interface UmpCfdProjectionResult {
  readonly caseDeckText: string;
  readonly metrics: UmpCfdMetrics;
}

function resolveMaterialThermalConductivity(materialId: string): number {
  const id = materialId.toUpperCase();
  if (id.includes("6061")) return 167.0;
  if (id.includes("7075")) return 130.0;
  if (id.includes("304") || id.includes("STEEL")) return 16.2;
  if (id.includes("TI")) return 6.7;
  if (id.includes("FR4") || id.includes("PCB")) return 0.35;
  return 120.0;
}

function formatNum(value: number, decimals = 4): string {
  if (!Number.isFinite(value)) return "0.0";
  const rounded = Number(value.toFixed(decimals));
  return Object.is(rounded, -0) ? "0" : String(rounded);
}

/**
 * Projects an as-machined pocket heightfield mesh and ASTM E3012 UMP evaluation
 * into a thermal-fluid CFD case deck and cooling/thermal performance metrics.
 */
export function projectMachinedPocketToCfd(
  mesh: HeightfieldMeshExport,
  ump: AstmE3012UmpLike,
  toolPosition: readonly [number, number, number],
  options: UmpCfdBridgeOptions = {},
): UmpCfdProjectionResult {
  const coolantMode: UmpCoolantMode = options.coolantMode ?? "flood";
  const defaultVel = coolantMode === "flood" ? 12.0 : coolantMode === "mql" ? 35.0 : 1.5;
  const nozzleVelocityMS = Math.max(0.05, options.nozzleVelocityMS ?? defaultVel);
  const coolantTempK = Math.max(200, options.coolantTempK ?? 293.15);
  const ambientTempK = Math.max(200, options.ambientTempK ?? 298.15);
  const heatPartitionRatio = Math.min(1.0, Math.max(0.01, options.heatPartitionRatio ?? 0.55));

  const count = Math.min(mesh.vertexCount, Math.floor(mesh.vertices.length / 3));
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;

  for (let i = 0; i < count; i++) {
    const x = mesh.vertices[i * 3]!;
    const y = mesh.vertices[i * 3 + 1]!;
    const z = mesh.vertices[i * 3 + 2]!;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }

  if (!Number.isFinite(minX) || count === 0) {
    minX = -25;
    maxX = 25;
    minY = -25;
    maxY = 25;
    minZ = -20;
    maxZ = 0;
  }

  const sizeX = Math.max(1e-3, maxX - minX);
  const sizeY = Math.max(1e-3, maxY - minY);
  const sizeZ = Math.max(1e-3, maxZ - minZ);
  const zFloorTol = Math.max(1e-4, sizeZ * 0.005);

  const hasNormals = mesh.normals.length >= count * 3;
  const topVertices: Array<{ x: number; y: number; z: number }> = [];
  for (let i = 0; i < count; i++) {
    const x = mesh.vertices[i * 3]!;
    const y = mesh.vertices[i * 3 + 1]!;
    const z = mesh.vertices[i * 3 + 2]!;
    const nz = hasNormals ? mesh.normals[i * 3 + 2]! : 0;
    if ((hasNormals && nz > -0.25) || z > minZ + zFloorTol) {
      topVertices.push({ x, y, z });
    }
  }
  if (topVertices.length === 0) {
    for (let i = 0; i < count; i++) {
      topVertices.push({
        x: mesh.vertices[i * 3]!,
        y: mesh.vertices[i * 3 + 1]!,
        z: mesh.vertices[i * 3 + 2]!,
      });
    }
  }

  const toolDiameterMm = Math.max(1.0, ump.operations?.[0]?.toolDiameterMm ?? 6.0);
  const pocketSearchRadiusMm = Math.max(toolDiameterMm * 1.5, Math.min(sizeX, sizeY) * 0.25);

  let stockTopZ = -Infinity;
  let globalMinTopZ = Infinity;
  let localMinTopZ = Infinity;

  for (let i = 0; i < topVertices.length; i++) {
    const v = topVertices[i]!;
    if (v.z > stockTopZ) stockTopZ = v.z;
    if (v.z < globalMinTopZ) globalMinTopZ = v.z;
    const dist = Math.hypot(v.x - toolPosition[0], v.y - toolPosition[1]);
    if (dist <= pocketSearchRadiusMm && v.z < localMinTopZ) {
      localMinTopZ = v.z;
    }
  }

  if (!Number.isFinite(stockTopZ)) stockTopZ = maxZ;
  if (!Number.isFinite(globalMinTopZ)) globalMinTopZ = stockTopZ;
  if (!Number.isFinite(localMinTopZ)) localMinTopZ = globalMinTopZ;

  // Compute pocket bounding box over depressed pocket region (z < stockTopZ - 0.1 mm).
  let pocketMinX = Infinity;
  let pocketMaxX = -Infinity;
  let pocketMinY = Infinity;
  let pocketMaxY = -Infinity;
  let pocketVertexCount = 0;
  for (let i = 0; i < topVertices.length; i++) {
    const v = topVertices[i]!;
    if (stockTopZ - v.z > 0.1) {
      pocketVertexCount++;
      if (v.x < pocketMinX) pocketMinX = v.x;
      if (v.x > pocketMaxX) pocketMaxX = v.x;
      if (v.y < pocketMinY) pocketMinY = v.y;
      if (v.y > pocketMaxY) pocketMaxY = v.y;
    }
  }

  const hasCarvedPocket = pocketVertexCount > 0;
  const cavityMinX = hasCarvedPocket ? pocketMinX : minX;
  const cavityMaxX = hasCarvedPocket ? pocketMaxX : maxX;
  const cavityMinY = hasCarvedPocket ? pocketMinY : minY;
  const cavityMaxY = hasCarvedPocket ? pocketMaxY : maxY;
  const cavitySpanMm = Math.max(
    toolDiameterMm * 1.5,
    Math.min(Math.max(1e-3, cavityMaxX - cavityMinX), Math.max(1e-3, cavityMaxY - cavityMinY)),
  );

  const localDepthMm = Math.max(0, stockTopZ - localMinTopZ);
  const globalDepthMm = Math.max(0, stockTopZ - globalMinTopZ);
  const pocketDepthMm = localDepthMm > 1e-3 ? localDepthMm : globalDepthMm;
  const cavityMinZ = stockTopZ - pocketDepthMm;

  // Nozzle reachability score in [0.05, 1.0]: decays with pocket aspect ratio, improves with jet velocity.
  const aspectRatio = pocketDepthMm / Math.max(1.0, cavitySpanMm);
  const velocityFactor = Math.min(1.0, Math.log1p(nozzleVelocityMS) / Math.log1p(15.0));
  const modeReachFactor = coolantMode === "dry" ? 0.55 : coolantMode === "mql" ? 0.92 : 1.0;
  const rawReachability = Math.exp(-0.42 * aspectRatio) * (0.4 + 0.6 * velocityFactor) * modeReachFactor;
  const nozzleReachabilityScore = Math.min(1.0, Math.max(0.05, rawReachability));

  // Convective heat transfer coefficient (W / (m^2 * K)).
  let baseHtc: number;
  let fluidDensityKgM3: number;
  let dynamicViscosityPaS: number;
  let speedOfSoundMS: number;

  if (coolantMode === "flood") {
    baseHtc = 4600 * Math.pow(nozzleVelocityMS / 10.0, 0.6);
    fluidDensityKgM3 = 998.0;
    dynamicViscosityPaS = 1.002e-3;
    speedOfSoundMS = 1482.0;
  } else if (coolantMode === "mql") {
    baseHtc = 680 * Math.pow(nozzleVelocityMS / 25.0, 0.6);
    fluidDensityKgM3 = 1.25;
    dynamicViscosityPaS = 1.85e-5;
    speedOfSoundMS = 343.0;
  } else {
    baseHtc = 35.0 + 18.0 * Math.sqrt(nozzleVelocityMS);
    fluidDensityKgM3 = 1.184;
    dynamicViscosityPaS = 1.849e-5;
    speedOfSoundMS = 346.0;
  }

  const convectiveHeatTransferCoeffWPerM2K = Math.max(5.0, baseHtc * (0.25 + 0.75 * nozzleReachabilityScore));

  // Active contact patch heat flux: Q_cut = heatPartitionRatio * P_cut.
  const cuttingPowerW = Math.max(0, ump.transformations.peakCuttingPowerKw) * 1000.0;
  const qCutW = heatPartitionRatio * cuttingPowerW;
  const contactPatchAreaMm2 = Math.max(1.0, Math.PI * Math.pow(toolDiameterMm * 0.5, 2) * 0.5);
  const contactPatchAreaM2 = contactPatchAreaMm2 * 1e-6;
  const heatFluxWPerM2 = qCutW / contactPatchAreaM2;

  // Thermal resistance network for peak cutting zone temperature (K).
  const kWorkWPerMK = resolveMaterialThermalConductivity(ump.material.id);
  const wettedAreaM2 = Math.max(contactPatchAreaM2 * 12.0, Math.PI * Math.pow(toolDiameterMm * 1e-3, 2));
  const convConductanceWPerK = convectiveHeatTransferCoeffWPerM2K * wettedAreaM2;
  const condConductanceWPerK = 2.0 * kWorkWPerMK * (toolDiameterMm * 1e-3);
  const chipAdvectionConductanceWPerK = 0.45;
  const sinkTempK = coolantMode === "dry" ? ambientTempK : coolantTempK;
  const totalConductanceWPerK = Math.max(
    1e-3,
    convConductanceWPerK + condConductanceWPerK + chipAdvectionConductanceWPerK,
  );
  const peakCuttingZoneTempK = sinkTempK + qCutW / totalConductanceWPerK;

  // Fluid dimensionless numbers and reference geometry for SU2 deck.
  const refLengthM = Math.max(1e-3, cavitySpanMm * 1e-3);
  const refAreaM2 = Math.max(
    1e-6,
    Math.max(1.0, cavityMaxX - cavityMinX) * Math.max(1.0, cavityMaxY - cavityMinY) * 1e-6,
  );
  const reynoldsNumber = Math.max(1.0, (fluidDensityKgM3 * nozzleVelocityMS * refLengthM) / dynamicViscosityPaS);
  const machNumber = Math.min(0.8, Math.max(1e-4, nozzleVelocityMS / speedOfSoundMS));
  const progLabel = (ump.programName ?? "UMP_Pocket_Case").replace(/[\r\n]+/g, " ");

  const deckLines: string[] = [
    `% ASTM E3012 UMP Thermal-Fluid CFD Case - ${progLabel} (${ump.material.name})`,
    `% Coolant Mode: ${coolantMode} | Pocket Depth: ${formatNum(pocketDepthMm, 3)} mm | Reachability: ${formatNum(nozzleReachabilityScore, 3)}`,
    `% Pocket Cavity Bounding Volume (mm): (${formatNum(cavityMinX, 2)}, ${formatNum(cavityMinY, 2)}, ${formatNum(cavityMinZ, 2)}) -> (${formatNum(cavityMaxX, 2)}, ${formatNum(cavityMaxY, 2)}, ${formatNum(stockTopZ, 2)})`,
    `% Active Tool Contact Patch (mm): (${formatNum(toolPosition[0], 3)}, ${formatNum(toolPosition[1], 3)}, ${formatNum(toolPosition[2], 3)}), Q_cut=${formatNum(qCutW, 2)} W`,
    `SOLVER= INC_RANS`,
    `MATH_PROBLEM= NAVIER_STOKES`,
    `KIND_TURB_MODEL= SST`,
    `MACH_NUMBER= ${formatNum(machNumber, 5)}`,
    `REYNOLDS_NUMBER= ${formatNum(reynoldsNumber, 2)}`,
    `CFL_NUMBER= 2.0`,
    `INC_DENSITY_INIT= ${formatNum(fluidDensityKgM3, 3)}`,
    `INC_VELOCITY_INIT= ( 0.0, 0.0, -${formatNum(nozzleVelocityMS, 3)} )`,
    `INC_TEMPERATURE_INIT= ${formatNum(sinkTempK, 2)}`,
    `MU_CONSTANT= ${dynamicViscosityPaS.toExponential(4)}`,
    `REF_AREA= ${refAreaM2.toExponential(4)}`,
    `REF_LENGTH= ${refLengthM.toExponential(4)}`,
    `CONVECTIVE_HTC_W_M2K= ${formatNum(convectiveHeatTransferCoeffWPerM2K, 2)}`,
    `MARKER_INLET= ( coolant_nozzle, ${formatNum(sinkTempK, 2)}, ${formatNum(nozzleVelocityMS, 3)}, 0.0, 0.0, -1.0 )`,
    `MARKER_OUTLET= ( pocket_outlet, 101325.0 )`,
    `MARKER_HEATFLUX= ( cutting_zone, ${formatNum(heatFluxWPerM2, 2)}, pocket_floor, 0.0, pocket_walls, 0.0 )`,
    `MARKER_ISOTHERMAL= ( stock_ambient_wall, ${formatNum(ambientTempK, 2)} )`,
    ``,
  ];

  return {
    caseDeckText: deckLines.join("\n"),
    metrics: {
      pocketDepthMm: Number(pocketDepthMm.toFixed(4)),
      nozzleReachabilityScore: Number(nozzleReachabilityScore.toFixed(4)),
      peakCuttingZoneTempK: Number(peakCuttingZoneTempK.toFixed(3)),
      convectiveHeatTransferCoeffWPerM2K: Number(convectiveHeatTransferCoeffWPerM2K.toFixed(3)),
      heatFluxWPerM2: Number(heatFluxWPerM2.toFixed(2)),
      coolantMode,
    },
  };
}
